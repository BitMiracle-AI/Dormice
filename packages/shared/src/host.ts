import { z } from 'zod';

/**
 * The machine's own readings — the `host` half of getHostMetrics and of a
 * node's check-in (gateway.ts nodeReadingSchema), one schema so the two
 * never disagree on a field.
 *
 * Readings a platform cannot produce are null, honestly — never zero, never
 * invented: swap and /proc are Linux facts.
 */
export const hostReadingSchema = z.object({
  cpuCount: z.number().int().positive(),
  /**
   * Percent of the whole machine, 0-100. Null until the sampler has two
   * samples to take a delta between — the first request after daemon
   * start reports "don't know yet", not a made-up 0.
   */
  cpuUsedPct: z.number().nullable(),
  memTotalBytes: z.number(),
  /**
   * What could still be allocated without swapping — /proc/meminfo's
   * MemAvailable (counts reclaimable page cache), not the naive "free".
   */
  memAvailableBytes: z.number(),
  /**
   * Swap is the freeze mechanism's fuel: frozen sandboxes live there, and
   * a full swap means "idle is free" stops being true. totalBytes of 0 is
   * an honest reading of a machine with no swap configured (doctor warns
   * about it); null means the platform offers no reading at all.
   */
  swap: z
    .object({
      totalBytes: z.number(),
      usedBytes: z.number(),
    })
    .nullable(),
  /**
   * Whether the host says it must be rebooted to finish an update —
   * /var/run/reboot-required exists (written by Ubuntu's needrestart and
   * by the package manager after a kernel or libc upgrade). The operator
   * decides what to do about it; the maintenance window (draining) is
   * where that happens. Optional on the wire for sandboxDisks' reason: a
   * node on a build before this field reports without it.
   */
  rebootRequired: z.boolean().optional(),
});

export type HostReading = z.infer<typeof hostReadingSchema>;

/**
 * The filesystem holding DORMICE_DATA_DIR — where sandbox disks live. A
 * full data disk is the real capacity ceiling (past it, even the ledger
 * cannot write). Readers get null when the directory does not exist (fake
 * executor, fresh install).
 */
export const dataDiskSchema = z.object({
  path: z.string(),
  totalBytes: z.number(),
  usedBytes: z.number(),
  availableBytes: z.number(),
});

export type DataDisk = z.infer<typeof dataDiskSchema>;

/** The ledger's census by lifecycle state. */
export const sandboxStateCountsSchema = z.object({
  active: z.number().int(),
  frozen: z.number().int(),
  stopped: z.number().int(),
  archived: z.number().int(),
  restoring: z.number().int(),
});

export type SandboxStateCounts = z.infer<typeof sandboxStateCountsSchema>;

/**
 * What the sandbox disks cost, from the executor: nominal is the summed
 * promised sizes, actual is what the sparse images really occupy. The gap
 * is the overcommit — the number an operator watches close as the host
 * fills, because nothing else caps it. A node's figure in getHostMetrics
 * and in its check-in reading (gateway.ts); the fleet's sum in
 * getFleetMetrics.
 */
export const sandboxDisksSchema = z.object({
  count: z.number().int(),
  nominalBytes: z.number(),
  actualBytes: z.number(),
});

export type SandboxDisks = z.infer<typeof sandboxDisksSchema>;

/**
 * getHostMetrics({ nodeId? }) — the observation window into the machine
 * itself: is the host healthy, and what do the sandboxes collectively cost
 * it? A single point-in-time snapshot; for the machine's past see
 * getHostMetricsHistory below. Observation never wakes a sandbox and never
 * touches lifecycle.
 *
 * A machine's reading is one machine's: N nodes' CPU percentages add up
 * to nothing, so at the gateway this verb names its node — `nodeId`, as
 * listNodes lists them — and is forwarded there whole. A fleet of one
 * needs no name (the single-machine install, unchanged); a fleet of
 * several refuses an unnamed request (400) rather than pick a machine.
 * A node ignores the field. The fleet's figures that do add up — the
 * sandbox census, the disks' bill — are getFleetMetrics (gateway.ts).
 */
export const getHostMetricsRequestSchema = z.object({
  /** Which node's machine. Required at the gateway once the fleet has more than one node; ignored by a node. */
  nodeId: z.string().min(1).optional(),
});

export type GetHostMetricsRequest = z.infer<typeof getHostMetricsRequestSchema>;

export const hostMetricsResponseSchema = z.object({
  host: hostReadingSchema,
  dataDisk: dataDiskSchema.nullable(),
  /** Ledger aggregates: what the daemon believes it is running. */
  sandboxes: z.object({
    total: z.number().int(),
    byState: sandboxStateCountsSchema,
  }),
  sandboxDisks: sandboxDisksSchema,
});

export type HostMetricsResponse = z.infer<typeof hostMetricsResponseSchema>;

/**
 * getHostMetricsHistory(start?, end?) — the machine's sampled past: the
 * host-level sibling of getSandboxMetricsHistory, written by the same
 * background sampler tick and kept a fixed 30 days. This verb exists
 * because the original "host trends belong to Prometheus" ruling was
 * overturned (2026-07-21): on a self-hosted single box nobody runs
 * Prometheus, and the platform's own capacity story — overcommit by
 * observation — needs a CPU peak to observe.
 *
 * Wire honesty follows the sibling verbs:
 * - start/end are ISO 8601. Defaults: end = now, start = end - 24h (the
 *   fleet timeline's window, not the per-sandbox verb's 1h — both feed the
 *   same dashboard).
 * - Raw rows up to 360 points, bucketed past that (bucketSeconds says how
 *   wide). Buckets keep a per-field envelope of the WORST case: max for
 *   usage fields, min for the "available" fields — a memory-pressure spike
 *   is a low point of MemAvailable, and averaging (or a max) would erase
 *   exactly what the reader came for. Bucket timestamps are synthetic
 *   (the bucket's start).
 * - The window's CPU peak is computed from raw rows and travels beside the
 *   points, immune to bucketing. Null when the window holds no CPU reading.
 * - Gaps are real: a daemon that was down sampled nothing. Nulls inside a
 *   point are platform gaps (no swap on this box, no data dir yet, no CPU
 *   delta on the first tick after a start), never zeros.
 */
export const hostTimelinePointSchema = z.object({
  /** ISO 8601 UTC — sample time, or the bucket's start once bucketed. */
  at: z.string(),
  /** Percent of the whole machine, 0-100. */
  cpuUsedPct: z.number().nullable(),
  memTotalBytes: z.number(),
  memAvailableBytes: z.number(),
  swap: z
    .object({
      totalBytes: z.number(),
      usedBytes: z.number(),
    })
    .nullable(),
  dataDisk: z
    .object({
      totalBytes: z.number(),
      usedBytes: z.number(),
      availableBytes: z.number(),
    })
    .nullable(),
});

export type HostTimelinePoint = z.infer<typeof hostTimelinePointSchema>;

/**
 * A parseable timestamp, rejected at the door — the one rule for every
 * history window (this file, metrics.ts, gateway.ts): a malformed
 * start/end must 400, never become NaN arithmetic.
 */
export const isoTimestampSchema = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: 'must be an ISO 8601 timestamp',
  });

export const getHostMetricsHistoryRequestSchema = z.object({
  /** Which node's machine — getHostMetricsRequestSchema has the rule. */
  nodeId: z.string().min(1).optional(),
  /** ISO 8601; defaults to 24 hours before `end`. */
  start: isoTimestampSchema.optional(),
  /** ISO 8601; defaults to now. */
  end: isoTimestampSchema.optional(),
});

export type GetHostMetricsHistoryRequest = z.infer<
  typeof getHostMetricsHistoryRequestSchema
>;

export const getHostMetricsHistoryResponseSchema = z.object({
  /** Ascending by timestamp. */
  points: z.array(hostTimelinePointSchema),
  /** Null when raw samples were returned unbucketed. */
  bucketSeconds: z.number().int().positive().nullable(),
  /**
   * Highest whole-machine CPU percentage in the window, from raw rows (not
   * buckets), with the earliest instant it was observed. Null when the
   * window holds no CPU reading at all.
   */
  peak: z
    .object({
      cpuUsedPct: z.number(),
      at: z.string(),
    })
    .nullable(),
});

export type GetHostMetricsHistoryResponse = z.infer<
  typeof getHostMetricsHistoryResponseSchema
>;
