import { z } from 'zod';

/**
 * Dormice#25: the lifecycle *event* face of a node — how fast sandboxes
 * move between states, how long each lifecycle stage takes, and how stages
 * fail — beside the point-in-time census getHostMetrics already answers.
 * It rides getHostMetrics as the optional `lifecycle` field (host.ts), so
 * the metrics exporter's existing per-node ask carries it with no new verb,
 * no new port and no new scrape target.
 *
 * Accumulation is the daemon's, in process memory, Prometheus-style:
 * everything here is cumulative since `since` (the daemon's start). A
 * daemon restart resets every figure to zero — the same counter-reset
 * semantics rate()/increase() already handle, which is why nothing here
 * is persisted (crash-only: a restart is always safe, and so is a reset).
 *
 * Vocabulary is closed and small so the series count stays bounded:
 * stages, error types and transition endpoints are the enums below, never
 * free text from an error message.
 */

/**
 * The lifecycle stages a duration is observed for:
 * - acquire — one acquireSandbox call that answered `ready`, queue wait
 *   included (the `acquireMs` of the daemon's `sandbox acquired` line);
 * - prewarm_acquire — the subset of acquire served by an existing sandbox
 *   (`created: false` on that line: a warm or frozen box reused, no birth);
 *   its count over acquire's is the reuse hit rate;
 * - prewarm_materialize — one HOME prefill at birth (overlay or true copy;
 *   the `prefill …ms` part of the executor's create line);
 * - wake — one cold wake of a frozen or stopped sandbox (the `totalMs` of a
 *   `sandbox.wake` line whose branch is frozen|stopped);
 * - freeze / stop / destroy — the executor action plus its ledger write;
 * - exec — one command run, start to exit (native execCommand and the E2B
 *   process surface alike), wake excluded.
 */
export const LIFECYCLE_STAGES = [
  'acquire',
  'prewarm_acquire',
  'prewarm_materialize',
  'wake',
  'freeze',
  'stop',
  'destroy',
  'exec',
] as const;

export const lifecycleStageSchema = z.enum(LIFECYCLE_STAGES);

export type LifecycleStage = z.infer<typeof lifecycleStageSchema>;

/**
 * Why a stage failed, from the error the daemon actually saw:
 * - timeout — a bounded wait ran out (the executor's `… timed out after`
 *   budget, an AbortSignal/TimeoutError);
 * - image_pull — the template's registry would not serve the image;
 * - disk_full — the sandbox disk refused the write;
 * - failed — everything else.
 */
export const LIFECYCLE_ERROR_TYPES = [
  'timeout',
  'image_pull',
  'disk_full',
  'failed',
] as const;

export const lifecycleErrorTypeSchema = z.enum(LIFECYCLE_ERROR_TYPES);

export type LifecycleErrorType = z.infer<typeof lifecycleErrorTypeSchema>;

/**
 * Transition endpoints: the five ledger states plus the two edges of a
 * life — `none` (a birth comes from nowhere) and `destroyed` (a release
 * goes nowhere).
 */
export const LIFECYCLE_TRANSITION_ENDPOINTS = [
  'none',
  'active',
  'frozen',
  'stopped',
  'archived',
  'restoring',
  'destroyed',
] as const;

export const lifecycleTransitionEndpointSchema = z.enum(
  LIFECYCLE_TRANSITION_ENDPOINTS,
);

export type LifecycleTransitionEndpoint = z.infer<
  typeof lifecycleTransitionEndpointSchema
>;

/**
 * Histogram upper bounds, seconds. One fixed set for every stage: it spans
 * a ~50 ms unfreeze, a seconds-long cold start, a 45 s prefill budget and a
 * minutes-long command, and a shared set keeps every stage's quantile
 * comparable on one panel. +Inf is implicit (count).
 */
export const LIFECYCLE_DURATION_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300,
] as const;

/** One stage's cumulative histogram: counts[i] is observations <= le[i]. */
export const lifecycleDurationHistogramSchema = z.object({
  stage: lifecycleStageSchema,
  /** Upper bounds, ascending, +Inf excluded — carried so a reader never assumes the daemon's version. */
  le: z.array(z.number()),
  /** Cumulative counts, one per bound in `le`. */
  counts: z.array(z.number().int().nonnegative()),
  /** All observations, the +Inf bucket. */
  count: z.number().int().nonnegative(),
  /** Sum of observed seconds. */
  sumSeconds: z.number().nonnegative(),
});

export type LifecycleDurationHistogram = z.infer<
  typeof lifecycleDurationHistogramSchema
>;

export const lifecycleMetricsSchema = z.object({
  /** ISO 8601 — when accumulation began (daemon start): every figure counts from here. */
  since: z.string(),
  /** Every stage, always present (zero counts before its first observation). */
  durations: z.array(lifecycleDurationHistogramSchema),
  /** Only the (stage, type) pairs that happened — absence means zero. */
  errors: z.array(
    z.object({
      stage: lifecycleStageSchema,
      type: lifecycleErrorTypeSchema,
      count: z.number().int().nonnegative(),
    }),
  ),
  /** Only the (from, to) pairs that happened — absence means zero. */
  transitions: z.array(
    z.object({
      from: lifecycleTransitionEndpointSchema,
      to: lifecycleTransitionEndpointSchema,
      count: z.number().int().nonnegative(),
    }),
  ),
  /**
   * The cooling window in force for new sandboxes: the node's default
   * lifecycle policy (idle seconds until each colder rung). A null rung
   * is "never" — the exporter leaves it out rather than invent a number.
   */
  coolingWindow: z.object({
    freezeAfterSeconds: z.number().int().positive(),
    stopAfterSeconds: z.number().int().positive().nullable(),
    archiveAfterSeconds: z.number().int().positive().nullable(),
  }),
});

export type LifecycleMetrics = z.infer<typeof lifecycleMetricsSchema>;
