import {
  hostMetricsResponseSchema,
  LIFECYCLE_ERROR_TYPES,
  LIFECYCLE_STAGES,
} from '@dormice/shared';
import { describe, expect, it } from 'vitest';
import { renderExposition } from './convert';
import { expositionViolations } from './test-support/expositionCheck';
import {
  BOUNDS,
  sampleLifecycle,
  lifecycleSnapshot as snapshot,
} from './test-support/lifecycleFixture';
import { SAMPLE_HOST_A02 } from './test-support/mockGateway';

// Dormice#25: the lifecycle event face as exposition — histogram buckets,
// counters, the cooling-window gauge — and the promise that it only adds:
// the resource-face families render byte-for-byte as before.

function linesOf(text: string, prefix: string): string[] {
  return text.split('\n').filter((line) => line.startsWith(prefix));
}

describe('renderExposition — lifecycle face (Dormice#25)', () => {
  it('the fixture is a valid wire answer (shared schema)', () => {
    const parsed = hostMetricsResponseSchema.safeParse({
      ...SAMPLE_HOST_A02,
      lifecycle: sampleLifecycle(),
    });
    expect(parsed.success).toBe(true);
  });

  it('is valid text format and declares each lifecycle family once, with its type', () => {
    const text = renderExposition(snapshot(sampleLifecycle()));
    expect(expositionViolations(text)).toEqual([]);
    for (const [name, type] of [
      ['dormice_lifecycle_duration_seconds', 'histogram'],
      ['dormice_lifecycle_errors_total', 'counter'],
      ['dormice_lifecycle_transitions_total', 'counter'],
      ['dormice_lifecycle_since_timestamp_seconds', 'gauge'],
      ['dormice_prewarm_cooling_window_seconds', 'gauge'],
    ] as const) {
      expect(linesOf(text, `# TYPE ${name} `)).toEqual([
        `# TYPE ${name} ${type}`,
      ]);
      expect(linesOf(text, `# HELP ${name} `)).toHaveLength(1);
    }
  });

  it('renders the histogram cumulatively: every bound, +Inf = count, _sum and _count', () => {
    const text = renderExposition(snapshot(sampleLifecycle()));
    const acquireBuckets = linesOf(
      text,
      'dormice_lifecycle_duration_seconds_bucket{node="a02",stage="acquire",',
    );
    // One line per bound plus +Inf.
    expect(acquireBuckets).toHaveLength(BOUNDS.length + 1);
    expect(text).toContain(
      'dormice_lifecycle_duration_seconds_bucket{node="a02",stage="acquire",le="0.025"} 0',
    );
    expect(text).toContain(
      'dormice_lifecycle_duration_seconds_bucket{node="a02",stage="acquire",le="0.05"} 1',
    );
    expect(text).toContain(
      'dormice_lifecycle_duration_seconds_bucket{node="a02",stage="acquire",le="2.5"} 2',
    );
    expect(text).toContain(
      'dormice_lifecycle_duration_seconds_bucket{node="a02",stage="acquire",le="300"} 2',
    );
    expect(text).toContain(
      'dormice_lifecycle_duration_seconds_bucket{node="a02",stage="acquire",le="+Inf"} 3',
    );
    expect(text).toContain(
      'dormice_lifecycle_duration_seconds_sum{node="a02",stage="acquire"} 401.53',
    );
    expect(text).toContain(
      'dormice_lifecycle_duration_seconds_count{node="a02",stage="acquire"} 3',
    );
    expect(text).toContain(
      'dormice_lifecycle_duration_seconds_count{node="a02",stage="prewarm_acquire"} 1',
    );
    // Bucket values never decrease along le.
    const values = acquireBuckets.map((line) => Number(line.split(' ').pop()));
    for (let i = 1; i < values.length; i++) {
      expect(values[i]).toBeGreaterThanOrEqual(values[i - 1] ?? 0);
    }
    // Every stage is present from the start, zero or not.
    for (const stage of LIFECYCLE_STAGES) {
      expect(text).toContain(
        `dormice_lifecycle_duration_seconds_count{node="a02",stage="${stage}"} `,
      );
    }
  });

  it('writes every stage x type error counter, 0 until it happens', () => {
    const text = renderExposition(snapshot(sampleLifecycle()));
    expect(linesOf(text, 'dormice_lifecycle_errors_total{')).toHaveLength(
      LIFECYCLE_STAGES.length * LIFECYCLE_ERROR_TYPES.length,
    );
    expect(text).toContain(
      'dormice_lifecycle_errors_total{node="a02",stage="wake",type="timeout"} 2',
    );
    expect(text).toContain(
      'dormice_lifecycle_errors_total{node="a02",stage="prewarm_materialize",type="failed"} 1',
    );
    expect(text).toContain(
      'dormice_lifecycle_errors_total{node="a02",stage="acquire",type="image_pull"} 0',
    );
  });

  it('seeds the known transition edges at 0 and renders reported counts', () => {
    const text = renderExposition(snapshot(sampleLifecycle()));
    expect(text).toContain(
      'dormice_lifecycle_transitions_total{node="a02",from="none",to="active"} 2',
    );
    expect(text).toContain(
      'dormice_lifecycle_transitions_total{node="a02",from="active",to="frozen"} 5',
    );
    expect(text).toContain(
      'dormice_lifecycle_transitions_total{node="a02",from="frozen",to="stopped"} 0',
    );
    expect(text).toContain(
      'dormice_lifecycle_transitions_total{node="a02",from="stopped",to="archived"} 0',
    );
  });

  it('renders an edge outside the seeded list once the daemon reports it', () => {
    const lifecycle = sampleLifecycle();
    lifecycle.transitions.push({
      from: 'restoring',
      to: 'destroyed',
      count: 1,
    });
    const text = renderExposition(snapshot(lifecycle));
    expect(text).toContain(
      'dormice_lifecycle_transitions_total{node="a02",from="restoring",to="destroyed"} 1',
    );
  });

  it('renders the cooling window as a gauge, leaving a never rung out', () => {
    const text = renderExposition(snapshot(sampleLifecycle()));
    expect(text).toContain(
      'dormice_prewarm_cooling_window_seconds{node="a02",rung="freeze"} 600',
    );
    expect(text).toContain(
      'dormice_prewarm_cooling_window_seconds{node="a02",rung="stop"} 259200',
    );
    expect(text).not.toContain('rung="archive"');
    expect(text).toContain(
      'dormice_lifecycle_since_timestamp_seconds{node="a02"} 1796515200',
    );
  });

  it('leaves a node without the field (older daemon) out of every lifecycle family', () => {
    const text = renderExposition(snapshot(sampleLifecycle()));
    expect(text).not.toMatch(/dormice_lifecycle_\w+\{node="cw"/);
    expect(text).not.toMatch(/dormice_prewarm_\w+\{node="cw"/);
  });

  it('only adds: the resource-face text is unchanged, and no node reporting means no lifecycle family at all', () => {
    const before = renderExposition(snapshot(undefined));
    expect(before).not.toContain('dormice_lifecycle_');
    expect(before).not.toContain('dormice_prewarm_');
    const after = renderExposition(snapshot(sampleLifecycle()));
    // Lifecycle families come after everything the exporter wrote before.
    expect(after.startsWith(before)).toBe(true);
  });
});
