import { monitorEventLoopDelay } from 'node:perf_hooks';

/**
 * The gateway's own HTTP metrics, hand-rolled to the Prometheus text
 * exposition format (issue 17, option B): one counter of requests by
 * route/method/status, one duration histogram in milliseconds, and the
 * process gauges an operator reads beside them. No dependencies — the
 * exporter's convert.ts spells the same format for the fleet-level
 * families; this is the gateway's own per-request face of it.
 *
 * The module knows nothing about Fastify: app.ts's onResponse hook feeds
 * observe() and the /metrics route serves render().
 */

/**
 * Cumulative duration buckets, milliseconds — coarse enough to stay cheap,
 * fine enough to find a 51s acquire. The tail past 10s is what issue 17
 * exists for: the 72s case's acquire spent 51.3s in prepare, and with 10s
 * as the widest finite bound every such request fell into +Inf alone, so
 * histogram_quantile pinned p95 at 10s whatever the real wait. 15/30/60/120s
 * give the slow-acquire band finite edges (51.3s → le=60000, 72s →
 * le=120000); beyond 2 minutes +Inf is honest.
 */
const DURATION_BUCKETS_MS = [
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 15000, 30000, 60000,
  120000,
];

/** One label combination's counts: the counter value and the histogram behind it. */
interface Series {
  route: string;
  method: string;
  status: number;
  requests: number;
  /** Per-bucket increments; render() sums them into the cumulative _bucket lines. */
  durations: number[];
  durationSumMs: number;
}

/** A value exposition cannot spell (NaN from an empty delay histogram) — its line is simply absent. */
function renderable(value: number): string | null {
  return Number.isFinite(value) ? String(value) : null;
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function escapeHelpText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function sample(
  out: string[],
  name: string,
  labels: Array<[string, string]>,
  value: number,
): void {
  const rendered = renderable(value);
  if (rendered === null) return;
  const pairs = labels
    .map(([key, val]) => `${key}="${escapeLabelValue(val)}"`)
    .join(',');
  out.push(pairs.length > 0 ? `${name}{${pairs}} ${rendered}` : `${name} ${rendered}`);
}

/** HELP and TYPE once per family, immediately before its samples. */
function family(
  out: string[],
  name: string,
  help: string,
  type: 'gauge' | 'counter' | 'histogram',
): void {
  out.push(`# HELP ${name} ${escapeHelpText(help)}`);
  out.push(`# TYPE ${name} ${type}`);
}

export interface GatewayMetrics {
  /** Counts one finished HTTP request; durationMs comes from reply.elapsedTime. */
  observe(route: string, method: string, status: number, durationMs: number): void;
  /** The full exposition, one scrape's worth, final newline included. */
  render(): string;
  /** Stops the event-loop delay monitor (the onClose hook; a closed app must leave no timers behind). */
  stop(): void;
}

export function createGatewayMetrics(): GatewayMetrics {
  const series = new Map<string, Series>();
  // Nanosecond-resolution delay samples of the one thing a gateway's own
  // work shares with every forwarded request: the event loop. Cumulative
  // on purpose — a scrape reads where it stands, rate() is nobody's job.
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();

  // The key joins the labels with a separator no route template or method
  // can contain, so one Map holds every series and insertion order is the
  // render order — deterministic for tests and for scrapes alike.
  const keyOf = (route: string, method: string, status: number) =>
    `${route}\u0000${method}\u0000${status}`;

  const nsToMs = (ns: number) => ns / 1e6;

  return {
    observe(route, method, status, durationMs) {
      const key = keyOf(route, method, status);
      let one = series.get(key);
      if (one === undefined) {
        one = {
          route,
          method,
          status,
          requests: 0,
          durations: DURATION_BUCKETS_MS.map(() => 0),
          durationSumMs: 0,
        };
        series.set(key, one);
      }
      one.requests += 1;
      one.durationSumMs += durationMs;
      const bucket = DURATION_BUCKETS_MS.findIndex((bound) => durationMs <= bound);
      if (bucket >= 0) one.durations[bucket] = (one.durations[bucket] ?? 0) + 1;
    },

    render() {
      const out: string[] = [];

      family(
        out,
        'dormice_gateway_http_requests_total',
        'HTTP requests answered by this gateway, by matched route template (unmatched when none matched — a 404), method and response status. Source: the onResponse hook.',
        'counter',
      );
      for (const one of series.values()) {
        sample(
          out,
          'dormice_gateway_http_requests_total',
          [
            ['route', one.route],
            ['method', one.method],
            ['status', String(one.status)],
          ],
          one.requests,
        );
      }

      family(
        out,
        'dormice_gateway_http_request_duration_ms',
        'How long this gateway took to answer, milliseconds, request arrival to response sent — the whole of what the caller waited, forwarding time included. Same labels as dormice_gateway_http_requests_total. Source: reply.elapsedTime.',
        'histogram',
      );
      for (const one of series.values()) {
        const labels: Array<[string, string]> = [
          ['route', one.route],
          ['method', one.method],
          ['status', String(one.status)],
        ];
        let cumulative = 0;
        DURATION_BUCKETS_MS.forEach((bound, index) => {
          cumulative += one.durations[index] ?? 0;
          sample(
            out,
            'dormice_gateway_http_request_duration_ms_bucket',
            [...labels, ['le', String(bound)]],
            cumulative,
          );
        });
        sample(
          out,
          'dormice_gateway_http_request_duration_ms_bucket',
          [...labels, ['le', '+Inf']],
          one.requests,
        );
        sample(out, 'dormice_gateway_http_request_duration_ms_sum', labels, one.durationSumMs);
        sample(out, 'dormice_gateway_http_request_duration_ms_count', labels, one.requests);
      }

      family(
        out,
        'dormice_gateway_process_memory_bytes',
        'The gateway process\'s own memory, kind=rss | heapUsed | external, read at scrape time. Source: process.memoryUsage.',
        'gauge',
      );
      const memory = process.memoryUsage();
      sample(out, 'dormice_gateway_process_memory_bytes', [['kind', 'rss']], memory.rss);
      sample(out, 'dormice_gateway_process_memory_bytes', [['kind', 'heapUsed']], memory.heapUsed);
      sample(out, 'dormice_gateway_process_memory_bytes', [['kind', 'external']], memory.external);

      family(
        out,
        'dormice_gateway_process_eventloop_lag_ms',
        'How far behind the event loop runs, milliseconds, cumulative since boot: quantile=mean | p99 | max. A spike that outlives a slow node means this process, not the fleet, is the bottleneck. Source: perf_hooks.monitorEventLoopDelay.',
        'gauge',
      );
      sample(
        out,
        'dormice_gateway_process_eventloop_lag_ms',
        [['quantile', 'mean']],
        nsToMs(loopDelay.mean),
      );
      sample(
        out,
        'dormice_gateway_process_eventloop_lag_ms',
        [['quantile', 'p99']],
        nsToMs(loopDelay.percentile(99)),
      );
      sample(
        out,
        'dormice_gateway_process_eventloop_lag_ms',
        [['quantile', 'max']],
        nsToMs(loopDelay.max),
      );

      return `${out.join('\n')}\n`;
    },

    stop() {
      loopDelay.disable();
    },
  };
}
