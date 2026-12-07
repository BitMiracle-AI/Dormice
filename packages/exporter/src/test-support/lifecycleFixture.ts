import {
  LIFECYCLE_DURATION_BUCKETS_SECONDS,
  LIFECYCLE_STAGES,
  type LifecycleMetrics,
} from '@dormice/shared';
import type { Snapshot } from '../convert';
import { SAMPLE_FLEET, SAMPLE_HOST_A02, SAMPLE_HOST_CW } from './mockGateway';

/**
 * Dormice#25 fixtures: a node daemon's lifecycle face (getHostMetrics
 * .lifecycle) and a scrape where a02 reports it while cw (an older
 * daemon) does not.
 */
export const BOUNDS = [...LIFECYCLE_DURATION_BUCKETS_SECONDS];

/** A node that saw three acquires (0.03 s, 1.5 s, 400 s), one reused, and a few moves. */
export function sampleLifecycle(): LifecycleMetrics {
  return {
    since: '2026-12-06T00:00:00.000Z',
    durations: LIFECYCLE_STAGES.map((stage) => {
      if (stage === 'acquire') {
        return {
          stage,
          le: BOUNDS,
          counts: BOUNDS.map((le) => [0.03, 1.5].filter((s) => s <= le).length),
          count: 3,
          sumSeconds: 401.53,
        };
      }
      if (stage === 'prewarm_acquire') {
        return {
          stage,
          le: BOUNDS,
          counts: BOUNDS.map((le) => (0.03 <= le ? 1 : 0)),
          count: 1,
          sumSeconds: 0.03,
        };
      }
      return {
        stage,
        le: BOUNDS,
        counts: BOUNDS.map(() => 0),
        count: 0,
        sumSeconds: 0,
      };
    }),
    errors: [
      { stage: 'wake', type: 'timeout', count: 2 },
      { stage: 'prewarm_materialize', type: 'failed', count: 1 },
    ],
    transitions: [
      { from: 'none', to: 'active', count: 2 },
      { from: 'active', to: 'frozen', count: 5 },
    ],
    coolingWindow: {
      freezeAfterSeconds: 600,
      stopAfterSeconds: 259_200,
      archiveAfterSeconds: null,
    },
  };
}

export function lifecycleSnapshot(
  lifecycle: LifecycleMetrics | undefined,
): Snapshot {
  const a02 = structuredClone(
    SAMPLE_HOST_A02,
  ) as Snapshot['nodes'][number]['metrics'];
  if (a02 !== null && lifecycle !== undefined) {
    a02.lifecycle = lifecycle;
  }
  return {
    fleet: { ok: true, metrics: structuredClone(SAMPLE_FLEET), error: null },
    nodeList: { ok: true, error: null },
    nodes: [
      { nodeId: 'a02', asked: true, metrics: a02, error: null },
      // cw runs an older daemon: no lifecycle field at all.
      {
        nodeId: 'cw',
        asked: true,
        metrics: structuredClone(SAMPLE_HOST_CW),
        error: null,
      },
    ],
    startedAtEpochSeconds: 1_764_300_000,
    durationSeconds: 0.184,
  };
}
