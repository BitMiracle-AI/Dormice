import { afterEach, describe, expect, it } from 'vitest';
import { createGatewayMetrics } from './metrics';

/**
 * A strict-enough reader of the Prometheus text format, for the tests —
 * the exporter's test-support/expositionCheck.ts, inlined: what this
 * rejects, a scrape target parser would reject too. Inlined rather than
 * imported so the gateway takes no dependency on the exporter's internals.
 */
const NAME = '[a-zA-Z_:][a-zA-Z0-9_:]*';
const LABEL = `${NAME}="([^"\\\\]|\\\\.)*"`;
const VALUE = '-?(\\d+(\\.\\d+)?|\\.\\d+)([eE][+-]?\\d+)?';
const SAMPLE_LINE = new RegExp(
  `^${NAME}(\\{${LABEL}(,${LABEL})*\\})? ${VALUE}$`,
);
const METADATA_LINE = new RegExp(
  `^# (HELP ${NAME} .*|TYPE ${NAME} (counter|gauge|histogram|summary|untyped))$`,
);

function expositionViolations(text: string): string[] {
  const violations: string[] = [];
  if (!text.endsWith('\n')) violations.push('missing final newline');
  const lines = text.split('\n').slice(0, -1);
  lines.forEach((line, index) => {
    if (line === '') {
      violations.push(`line ${index + 1} is empty`);
    } else if (!SAMPLE_LINE.test(line) && !METADATA_LINE.test(line)) {
      violations.push(`line ${index + 1} is not valid text format: ${line}`);
    }
  });
  return violations;
}

describe('the gateway metrics module', () => {
  const stoppers: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stoppers.splice(0)) stop();
  });

  function fresh() {
    const metrics = createGatewayMetrics();
    stoppers.push(metrics.stop);
    return metrics;
  }

  it('renders every request as a counter line keyed by route, method and status', () => {
    const metrics = fresh();
    metrics.observe('/healthz', 'GET', 200, 1);
    metrics.observe('/healthz', 'GET', 200, 2);
    metrics.observe('/destroySandbox', 'POST', 200, 3);
    const text = metrics.render();
    expect(text.split('\n')).toContain(
      'dormice_gateway_http_requests_total{route="/healthz",method="GET",status="200"} 2',
    );
    expect(text.split('\n')).toContain(
      'dormice_gateway_http_requests_total{route="/destroySandbox",method="POST",status="200"} 1',
    );
  });

  it('names every family under the dormice_gateway_ prefix the issue 17 queries use', () => {
    const metrics = fresh();
    metrics.observe('/healthz', 'GET', 200, 1);
    const names = metrics
      .render()
      .split('\n')
      .filter((line) => line.startsWith('# TYPE '))
      .map((line) => line.split(' ')[2]);
    expect(names).toEqual([
      'dormice_gateway_http_requests_total',
      'dormice_gateway_http_request_duration_ms',
      'dormice_gateway_process_memory_bytes',
      'dormice_gateway_process_eventloop_lag_ms',
    ]);
  });

  it('matches a sample line whole: a count of 10 is not a count of 1', () => {
    const metrics = fresh();
    for (let i = 0; i < 10; i += 1) metrics.observe('/healthz', 'GET', 200, 1);
    const lines = metrics.render().split('\n');
    const line = 'dormice_gateway_http_requests_total{route="/healthz",method="GET",status="200"}';
    expect(lines).toContain(`${line} 10`);
    // A bare substring check would have passed on the 10 line.
    expect(lines).not.toContain(`${line} 1`);
  });

  it('buckets durations cumulatively, with the +Inf line the parser requires', () => {
    const metrics = fresh();
    // 10ms lands in the le="10" bucket, 25ms in le="25"; every wider
    // bucket carries both.
    metrics.observe('/findSandbox', 'GET', 200, 10);
    metrics.observe('/findSandbox', 'GET', 200, 25);
    const text = metrics.render();
    expect(text.split('\n')).toContain(
      'dormice_gateway_http_request_duration_ms_bucket{route="/findSandbox",method="GET",status="200",le="10"} 1',
    );
    expect(text.split('\n')).toContain(
      'dormice_gateway_http_request_duration_ms_bucket{route="/findSandbox",method="GET",status="200",le="25"} 2',
    );
    expect(text.split('\n')).toContain(
      'dormice_gateway_http_request_duration_ms_bucket{route="/findSandbox",method="GET",status="200",le="+Inf"} 2',
    );
    expect(text.split('\n')).toContain(
      'dormice_gateway_http_request_duration_ms_sum{route="/findSandbox",method="GET",status="200"} 35',
    );
    expect(text.split('\n')).toContain(
      'dormice_gateway_http_request_duration_ms_count{route="/findSandbox",method="GET",status="200"} 2',
    );
  });

  it('renders process gauges and an exposition a scrape parser accepts', () => {
    const metrics = fresh();
    metrics.observe('/healthz', 'GET', 200, 0.5);
    const text = metrics.render();
    expect(text).toMatch(/^# HELP dormice_gateway_process_memory_bytes /m);
    expect(text).toMatch(/^dormice_gateway_process_memory_bytes\{kind="rss"\} \d+$/m);
    expect(expositionViolations(text)).toEqual([]);
  });

  it('escapes the characters a label value may not carry verbatim', () => {
    const metrics = fresh();
    // No real route template contains these, but an unmatched label or a
    // future route must not be able to bend a series out of shape.
    metrics.observe('route"\\x', 'GET', 200, 1);
    expect(metrics.render()).toContain('route="route\\"\\\\x"');
  });
});
