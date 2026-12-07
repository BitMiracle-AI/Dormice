import {
  LIFECYCLE_DURATION_BUCKETS_SECONDS,
  LIFECYCLE_STAGES,
  type LifecycleErrorType,
  type LifecycleMetrics,
  type LifecyclePolicy,
  type LifecycleStage,
  type LifecycleTransitionEndpoint,
} from '@dormice/shared';
import { DiskFullError, ImagePullError } from './executor/executor';

/**
 * Dormice#25: the daemon's in-process accumulator for the lifecycle event
 * face (shared lifecycle-metrics.ts has the vocabulary). Cumulative since
 * construction, never persisted: a restart is a counter reset, which every
 * rate() already reads correctly — the same crash-only stance as the rest
 * of the daemon.
 *
 * It only counts: no logging here. Every action it counts already has its
 * reconcilable journal line (the acquired line, sandbox.transition,
 * sandbox.wake, the executor's create line) — this is the same fact
 * summed, not a second story.
 */
export class LifecycleMetricsRecorder {
  private readonly since: Date;
  private readonly histograms = new Map<
    LifecycleStage,
    { counts: number[]; count: number; sumSeconds: number }
  >();
  private readonly errors = new Map<string, number>();
  private readonly transitions = new Map<string, number>();

  constructor(now: Date = new Date()) {
    this.since = now;
    for (const stage of LIFECYCLE_STAGES) {
      this.histograms.set(stage, {
        counts: LIFECYCLE_DURATION_BUCKETS_SECONDS.map(() => 0),
        count: 0,
        sumSeconds: 0,
      });
    }
  }

  /** One completed stage, its duration in milliseconds (the journal's unit). */
  observe(stage: LifecycleStage, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const seconds = durationMs / 1000;
    const histogram = this.histograms.get(stage);
    if (histogram === undefined) return;
    LIFECYCLE_DURATION_BUCKETS_SECONDS.forEach((le, index) => {
      if (seconds <= le) {
        histogram.counts[index] = (histogram.counts[index] ?? 0) + 1;
      }
    });
    histogram.count += 1;
    histogram.sumSeconds += seconds;
  }

  /** One failed stage, its error classified (classifyLifecycleError). */
  error(stage: LifecycleStage, type: LifecycleErrorType): void {
    const key = `${stage}\u0000${type}`;
    this.errors.set(key, (this.errors.get(key) ?? 0) + 1);
  }

  /** One state change that happened (reality and ledger both moved). */
  transition(
    from: LifecycleTransitionEndpoint,
    to: LifecycleTransitionEndpoint,
  ): void {
    const key = `${from}\u0000${to}`;
    this.transitions.set(key, (this.transitions.get(key) ?? 0) + 1);
  }

  /** The wire form, ordered so the same counts always serialize the same. */
  snapshot(coolingWindow: LifecyclePolicy): LifecycleMetrics {
    return {
      since: this.since.toISOString(),
      durations: LIFECYCLE_STAGES.map((stage) => {
        const histogram = this.histograms.get(stage) ?? {
          counts: LIFECYCLE_DURATION_BUCKETS_SECONDS.map(() => 0),
          count: 0,
          sumSeconds: 0,
        };
        return {
          stage,
          le: [...LIFECYCLE_DURATION_BUCKETS_SECONDS],
          counts: [...histogram.counts],
          count: histogram.count,
          sumSeconds: histogram.sumSeconds,
        };
      }),
      errors: [...this.errors.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, count]) => {
          const [stage, type] = key.split('\u0000') as [
            LifecycleStage,
            LifecycleErrorType,
          ];
          return { stage, type, count };
        }),
      transitions: [...this.transitions.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, count]) => {
          const [from, to] = key.split('\u0000') as [
            LifecycleTransitionEndpoint,
            LifecycleTransitionEndpoint,
          ];
          return { from, to, count };
        }),
      coolingWindow: {
        freezeAfterSeconds: coolingWindow.freezeAfterSeconds,
        stopAfterSeconds: coolingWindow.stopAfterSeconds,
        archiveAfterSeconds: coolingWindow.archiveAfterSeconds,
      },
    };
  }
}

/**
 * The error's type, from what it is rather than from a guess: the typed
 * executor errors first, then the timeout spellings the daemon actually
 * produces (docker.ts withTimeout's "… timed out after Nms", fetch's
 * AbortSignal.timeout TimeoutError/AbortError), and `failed` for the rest.
 */
export function classifyLifecycleError(error: unknown): LifecycleErrorType {
  if (error instanceof ImagePullError) return 'image_pull';
  if (error instanceof DiskFullError) return 'disk_full';
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return 'timeout';
    }
    if (/timed out/i.test(error.message)) return 'timeout';
  }
  return 'failed';
}

/**
 * The daemon's one recorder, shared by every call site the way the
 * lifecycle logger is (lifecycle.ts setLifecycleLogger): the counting
 * points are spread across routes, the ledger and the executor, and
 * threading an instance through each would touch every constructor for
 * a side channel. Tests read deltas or call resetLifecycleMetrics().
 */
let recorder = new LifecycleMetricsRecorder();

export function lifecycleMetrics(): LifecycleMetricsRecorder {
  return recorder;
}

/** Tests only: start a fresh accumulation. */
export function resetLifecycleMetrics(now?: Date): LifecycleMetricsRecorder {
  recorder = new LifecycleMetricsRecorder(now);
  return recorder;
}

/**
 * Times one stage around `run`: a resolve observes the duration, a
 * rejection counts a classified error and rethrows untouched — the
 * caller's error handling never sees the metering.
 */
export async function meterStage<T>(
  stage: LifecycleStage,
  run: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  try {
    const result = await run();
    recorder.observe(stage, Date.now() - started);
    return result;
  } catch (error) {
    recorder.error(stage, classifyLifecycleError(error));
    throw error;
  }
}
