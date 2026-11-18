import { fileURLToPath } from 'node:url';
import { count } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { migrateDb, openDb } from './db/db';
import { HOST_SAMPLE_KEEP_DAYS, insertMetricsTick } from './db/metrics';
import { hostMetricsSamples, sandboxMetricsSamples } from './db/schema';
import { FakeExecutor } from './executor/fake';
import { CpuSampler, type HostSample } from './host-metrics';
import { KeyedQueue } from './keyed-queue';
import { freezeSandbox, stopSandbox } from './lifecycle';
import { sampleOnce } from './metrics-sampler';
import { configureNode } from './testing';

// The sampler, unit-level: one tick's writes, the measurable-states gate,
// the vanished-container skip, retention pruning and the destroy cascade.
// Time is injected (`now`), never slept on — the scanner's rule.

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));
const TOKEN = 'test-token-test-token-test-token';
const authed = { authorization: `Bearer ${TOKEN}` };

// One tick's non-sandbox inputs. A fresh CpuSampler per call is fine: its
// delta-less first reading is an honest null — exactly what the tick after
// a daemon start writes. The data dir doesn't exist, so disk is null too.
function tickOpts() {
  return {
    retentionHours: 168,
    hostCpu: new CpuSampler(),
    dataDir: '/nowhere/dormice-metrics-test',
  };
}

// A fixed host reading for straight-to-the-writer tests.
const HOST: HostSample = {
  cpuUsedPct: 12,
  memTotalBytes: 4096,
  memAvailableBytes: 2048,
  swapTotalBytes: null,
  swapUsedBytes: null,
  diskTotalBytes: null,
  diskUsedBytes: null,
  diskAvailableBytes: null,
};

function harness() {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  const config = loadConfig({
    DORMICE_DB_PATH: ':memory:',
    DORMICE_API_TOKEN: TOKEN,
  });
  configureNode(db);
  const executor = new FakeExecutor();
  const locks = new KeyedQueue();
  const app = buildApp({ config, db, executor, locks, logger: false });
  return { app, db, executor, locks };
}

type App = ReturnType<typeof harness>['app'];

async function acquire(app: App, name: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/acquireSandbox',
    headers: authed,
    payload: { name },
  });
  expect(res.statusCode).toBe(200);
  return res.json().sandbox as { id: string };
}

function sampleRows(db: ReturnType<typeof harness>['db']) {
  return db.select().from(sandboxMetricsSamples).all();
}

function hostRows(db: ReturnType<typeof harness>['db']) {
  return db.select().from(hostMetricsSamples).all();
}

describe('sampleOnce', () => {
  it('writes one host row and one sample per measurable sandbox', async () => {
    const { app, db, executor } = harness();
    await acquire(app, 'hot');
    const napping = await acquire(app, 'napping');
    await freezeSandbox(db, executor, napping.id);
    const cold = await acquire(app, 'cold');
    await freezeSandbox(db, executor, cold.id);
    await stopSandbox(db, executor, cold.id);

    const now = new Date('2026-07-15T10:00:00.000Z');
    const result = await sampleOnce(db, executor, now, tickOpts());

    // Active and frozen are measured; stopped has no container and is not.
    expect(result).toEqual({ sampled: 2, skipped: 0 });
    const samples = sampleRows(db);
    expect(samples).toHaveLength(2);
    for (const row of samples) {
      expect(row.at).toBe(now.toISOString());
      expect(row.memTotalBytes).toBeGreaterThan(0);
    }
    // The machine's own reading lands on the same tick: real memory, and
    // honest nulls for what this run cannot read (a data dir that doesn't
    // exist, a CPU delta the fresh sampler doesn't have yet).
    const host = hostRows(db);
    expect(host).toHaveLength(1);
    expect(host[0]?.at).toBe(now.toISOString());
    expect(host[0]?.memTotalBytes).toBeGreaterThan(0);
    expect(host[0]?.memAvailableBytes).toBeGreaterThan(0);
    expect(host[0]?.diskTotalBytes).toBe(null);
    // Observation is not activity: the frozen sandbox is still frozen.
    expect((await executor.listContainers()).get(napping.id)).toBe('paused');
  });

  it('skips a vanished container without failing the tick', async () => {
    const { app, db, executor } = harness();
    await acquire(app, 'alive');
    const doomed = await acquire(app, 'doomed');
    // The container dies physically, past the ledger (gVisor OOM does this
    // for real) — the row still says active, the reading throws.
    await executor.freeze(doomed.id);
    await executor.stop(doomed.id);

    const now = new Date('2026-07-15T10:00:00.000Z');
    const result = await sampleOnce(db, executor, now, tickOpts());
    expect(result).toEqual({ sampled: 1, skipped: 1 });
    expect(sampleRows(db)).toHaveLength(1);
    // The host row still lands: the machine's reading does not depend on
    // what happened to be measurable.
    expect(hostRows(db)).toHaveLength(1);
  });

  it('prunes samples past retention and host rows past 30 days', async () => {
    const { app, db, executor } = harness();
    await acquire(app, 'steady');

    const early = new Date('2026-07-01T00:00:00.000Z');
    await sampleOnce(db, executor, early, tickOpts());

    // One retention window plus a minute later: the early sample must fall,
    // the early host row (well within 30 days) must survive.
    const later = new Date(early.getTime() + 168 * 3600_000 + 60_000);
    await sampleOnce(db, executor, later, tickOpts());
    expect(sampleRows(db).map((r) => r.at)).toEqual([later.toISOString()]);
    expect(hostRows(db).map((r) => r.at)).toEqual([
      early.toISOString(),
      later.toISOString(),
    ]);

    // Past the host table's own 30-day window the early row falls too.
    const ancientCutoff = new Date(
      early.getTime() + (HOST_SAMPLE_KEEP_DAYS * 24 + 1) * 3600_000,
    );
    await sampleOnce(db, executor, ancientCutoff, tickOpts());
    expect(hostRows(db).map((r) => r.at)).toEqual([
      later.toISOString(),
      ancientCutoff.toISOString(),
    ]);
  });

  it("destroy cascades to the sandbox's samples and nobody else's", async () => {
    const { app, db, executor } = harness();
    const victim = await acquire(app, 'victim');
    await acquire(app, 'bystander');
    await sampleOnce(
      db,
      executor,
      new Date('2026-07-15T10:00:00.000Z'),
      tickOpts(),
    );
    expect(sampleRows(db)).toHaveLength(2);

    const res = await app.inject({
      method: 'POST',
      url: '/destroySandbox',
      headers: authed,
      payload: { name: 'victim' },
    });
    expect(res.statusCode).toBe(200);

    const remaining = sampleRows(db);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.sandboxId).not.toBe(victim.id);
    // Host samples belong to no sandbox: untouched.
    expect(hostRows(db)).toHaveLength(1);
  });

  it('a tick of three thousand sandboxes lands whole: more than one statement can bind', () => {
    const { db } = harness();
    // Straight to the writer. SQLite binds 32,766 values a statement and a
    // sample row is eleven: 2,979 rows in one insert were refused, and the
    // host's sample went with them.
    const samples = Array.from({ length: 3000 }, (_, i) => ({
      sandboxId: `sandbox-${i}`,
      metrics: {
        cpuCount: 1,
        cpuUsedPct: 0,
        memUsedBytes: 1,
        memTotalBytes: 2,
        memCacheBytes: 0,
        swapUsedBytes: 0,
        swapTotalBytes: 2048,
        diskUsedBytes: 1,
        diskTotalBytes: 2,
      },
    }));
    insertMetricsTick(db, {
      at: '2026-07-15T10:00:00.000Z',
      host: HOST,
      samples,
      retentionHours: 168,
    });
    const total = db
      .select({ n: count() })
      .from(sandboxMetricsSamples)
      .get() as { n: number };
    expect(total.n).toBe(3000);
    expect(hostRows(db)).toHaveLength(1);
  });
});
