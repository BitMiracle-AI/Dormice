import { and, asc, desc, eq, gte, isNotNull, lt, lte } from 'drizzle-orm';
import type { SandboxMetrics } from '../executor/executor';
import { bucketIndex } from '../history';
import type { HostSample } from '../host-metrics';
import type { Db } from './db';
import {
  type HostMetricsSampleRow,
  hostMetricsSamples,
  type SandboxMetricsSampleRow,
  sandboxMetricsSamples,
} from './schema';

/**
 * How long host samples live. Not a knob: the dashboard's widest range
 * (30 days) defines the need, and at one small row per tick the table
 * stays a few megabytes — nobody sizes an explanation window
 * (ACTIVITY_KEEP's reasoning). Per-sandbox samples DO get a knob
 * (DORMICE_METRICS_RETENTION_HOURS): their volume scales with fleet size.
 * (The fleet's state history lives at the gateway since the third cut,
 * under the same 30 days.)
 */
export const HOST_SAMPLE_KEEP_DAYS = 30;

export interface MetricsTickInput {
  /** ISO 8601 UTC — the tick's single timestamp, shared by every row. */
  at: string;
  host: HostSample;
  samples: Array<{ sandboxId: string; metrics: SandboxMetrics }>;
  retentionHours: number;
}

/** How many sample rows one insert statement carries (see insertMetricsTick). */
const SAMPLE_ROWS_PER_INSERT = 1000;

/**
 * Writes one sampler tick — the host sample, per-sandbox samples, and
 * both retention prunes — in a single synchronous transaction: a tick's
 * data is either fully visible or not at all. Sampling (async, ~1s per
 * container) happened before this call; better-sqlite3 transactions
 * cannot span an await, so "collect first, write once" is not a choice
 * but a law.
 *
 * The samples go in a thousand rows a statement: SQLite binds at most
 * 32,766 values in one, and a row is eleven — a tick of 2,979 sandboxes
 * in one statement was refused whole, the host's sample rolled back with
 * it and neither prune run, on every tick from then on (found by review,
 * 2026-11-18, before any node had that many running). A sandbox destroyed
 * while its reading was in flight leaves that one row behind it: nobody
 * can ask for it — ids are never reused — and the prune takes it.
 */
export function insertMetricsTick(db: Db, input: MetricsTickInput): void {
  const sampleCutoff = new Date(
    Date.parse(input.at) - input.retentionHours * 3600_000,
  ).toISOString();
  const hostCutoff = new Date(
    Date.parse(input.at) - HOST_SAMPLE_KEEP_DAYS * 86_400_000,
  ).toISOString();

  db.transaction((tx) => {
    tx.insert(hostMetricsSamples)
      .values({ at: input.at, ...input.host })
      .run();

    const rows = input.samples.map((s) => ({
      sandboxId: s.sandboxId,
      at: input.at,
      ...s.metrics,
    }));
    for (let i = 0; i < rows.length; i += SAMPLE_ROWS_PER_INSERT) {
      tx.insert(sandboxMetricsSamples)
        .values(rows.slice(i, i + SAMPLE_ROWS_PER_INSERT))
        .run();
    }

    tx.delete(sandboxMetricsSamples)
      .where(lt(sandboxMetricsSamples.at, sampleCutoff))
      .run();
    tx.delete(hostMetricsSamples)
      .where(lt(hostMetricsSamples.at, hostCutoff))
      .run();
  });
}

/**
 * The destroy cascade: a sandbox whose disk is gone has no owner for its
 * history. Host samples are untouched — they belong to no sandbox.
 */
export function deleteSandboxMetricsSamples(db: Db, sandboxId: string): void {
  db.delete(sandboxMetricsSamples)
    .where(eq(sandboxMetricsSamples.sandboxId, sandboxId))
    .run();
}

/** Ascending slice — ISO strings compare lexicographically as time. */
export function querySandboxSamples(
  db: Db,
  sandboxId: string,
  startIso: string,
  endIso: string,
): SandboxMetricsSampleRow[] {
  return db
    .select()
    .from(sandboxMetricsSamples)
    .where(
      and(
        eq(sandboxMetricsSamples.sandboxId, sandboxId),
        gte(sandboxMetricsSamples.at, startIso),
        lte(sandboxMetricsSamples.at, endIso),
      ),
    )
    .orderBy(asc(sandboxMetricsSamples.at))
    .all();
}

/** Ascending slice of host samples. */
export function queryHostSamples(
  db: Db,
  startIso: string,
  endIso: string,
): HostMetricsSampleRow[] {
  return db
    .select()
    .from(hostMetricsSamples)
    .where(
      and(
        gte(hostMetricsSamples.at, startIso),
        lte(hostMetricsSamples.at, endIso),
      ),
    )
    .orderBy(asc(hostMetricsSamples.at))
    .all();
}

/**
 * The window's host CPU peak, from raw rows so no bucketing can flatten
 * it: highest whole-machine percentage, and the earliest instant it was
 * observed. Null-CPU rows (the tick after a daemon start) don't compete.
 */
export function queryHostCpuPeak(
  db: Db,
  startIso: string,
  endIso: string,
): { cpuUsedPct: number; at: string } | null {
  const row = db
    .select({
      cpuUsedPct: hostMetricsSamples.cpuUsedPct,
      at: hostMetricsSamples.at,
    })
    .from(hostMetricsSamples)
    .where(
      and(
        gte(hostMetricsSamples.at, startIso),
        lte(hostMetricsSamples.at, endIso),
        isNotNull(hostMetricsSamples.cpuUsedPct),
      ),
    )
    .orderBy(desc(hostMetricsSamples.cpuUsedPct), asc(hostMetricsSamples.at))
    .limit(1)
    .get();
  return row && row.cpuUsedPct !== null
    ? { cpuUsedPct: row.cpuUsedPct, at: row.at }
    : null;
}

/**
 * Buckets per-sandbox samples by per-field max: someone reading history is
 * hunting for spikes, and averaging erases exactly what they came for. Each
 * metric is charted alone (never sharing an axis), so an independent
 * per-field envelope is honest within every chart. The bucket's timestamp
 * is its start — a synthetic instant, which callers' copy must say.
 */
export function bucketSamples(
  rows: SandboxMetricsSampleRow[],
  startMs: number,
  bucketSeconds: number,
): SandboxMetricsSampleRow[] {
  const buckets = new Map<number, SandboxMetricsSampleRow>();
  for (const row of rows) {
    const idx = bucketIndex(row.at, startMs, bucketSeconds);
    const seen = buckets.get(idx);
    if (!seen) {
      buckets.set(idx, {
        ...row,
        at: new Date(startMs + idx * bucketSeconds * 1000).toISOString(),
      });
      continue;
    }
    seen.cpuCount = Math.max(seen.cpuCount, row.cpuCount);
    seen.cpuUsedPct = Math.max(seen.cpuUsedPct, row.cpuUsedPct);
    seen.memUsedBytes = Math.max(seen.memUsedBytes, row.memUsedBytes);
    seen.memTotalBytes = Math.max(seen.memTotalBytes, row.memTotalBytes);
    seen.memCacheBytes = Math.max(seen.memCacheBytes, row.memCacheBytes);
    seen.swapUsedBytes = extremeNullable(
      Math.max,
      seen.swapUsedBytes,
      row.swapUsedBytes,
    );
    seen.swapTotalBytes = extremeNullable(
      Math.max,
      seen.swapTotalBytes,
      row.swapTotalBytes,
    );
    seen.diskUsedBytes = Math.max(seen.diskUsedBytes, row.diskUsedBytes);
    seen.diskTotalBytes = Math.max(seen.diskTotalBytes, row.diskTotalBytes);
  }
  return [...buckets.entries()].sort(([a], [b]) => a - b).map(([, row]) => row);
}

/** Per-field extreme where either side may be an honest null. */
function extremeNullable(
  pick: (a: number, b: number) => number,
  a: number | null,
  b: number | null,
): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return pick(a, b);
}

/**
 * Buckets host samples the per-sandbox way — a per-field envelope, because
 * a reader of host history is hunting spikes. Each field keeps its own
 * WORST case, which is max for usage but MIN for the "available" fields: a
 * memory-pressure spike is a low point of MemAvailable, and a max would
 * erase exactly what the reader came for. Nullable fields aggregate over
 * non-null readings and stay null only when the whole bucket had nothing
 * to say.
 */
export function bucketHostSamples(
  rows: HostMetricsSampleRow[],
  startMs: number,
  bucketSeconds: number,
): HostMetricsSampleRow[] {
  const max = extremeNullable.bind(null, Math.max);
  const min = extremeNullable.bind(null, Math.min);
  const buckets = new Map<number, HostMetricsSampleRow>();
  for (const row of rows) {
    const idx = bucketIndex(row.at, startMs, bucketSeconds);
    const seen = buckets.get(idx);
    if (!seen) {
      buckets.set(idx, {
        ...row,
        at: new Date(startMs + idx * bucketSeconds * 1000).toISOString(),
      });
      continue;
    }
    seen.cpuUsedPct = max(seen.cpuUsedPct, row.cpuUsedPct);
    seen.memTotalBytes = Math.max(seen.memTotalBytes, row.memTotalBytes);
    seen.memAvailableBytes = Math.min(
      seen.memAvailableBytes,
      row.memAvailableBytes,
    );
    seen.swapTotalBytes = max(seen.swapTotalBytes, row.swapTotalBytes);
    seen.swapUsedBytes = max(seen.swapUsedBytes, row.swapUsedBytes);
    seen.diskTotalBytes = max(seen.diskTotalBytes, row.diskTotalBytes);
    seen.diskUsedBytes = max(seen.diskUsedBytes, row.diskUsedBytes);
    seen.diskAvailableBytes = min(
      seen.diskAvailableBytes,
      row.diskAvailableBytes,
    );
  }
  return [...buckets.entries()].sort(([a], [b]) => a - b).map(([, row]) => row);
}
