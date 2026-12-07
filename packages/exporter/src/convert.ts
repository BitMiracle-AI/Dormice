import {
  type GetFleetMetricsResponse,
  type HostMetricsResponse,
  LIFECYCLE_ERROR_TYPES,
  LIFECYCLE_STAGES,
  type LifecycleMetrics,
} from '@dormice/shared';

/**
 * One gateway ask's outcome, kept whole even in failure — the exposition
 * renders a failed ask as a `dormice_exporter_up` of 0 instead of hiding
 * it: a textfile whose dead scrape looks like a live one is the worst of
 * both worlds, while an honest 0 is alertable.
 */
export interface FleetOutcome {
  ok: boolean;
  metrics: GetFleetMetricsResponse | null;
  error: string | null;
}

/** Whether listNodes answered — the exporter's only way to know the node roster. */
export interface NodeListOutcome {
  ok: boolean;
  error: string | null;
}

export interface NodeOutcome {
  nodeId: string;
  /** False for a node listNodes already marks unreachable — never asked, recorded as up=0. */
  asked: boolean;
  metrics: HostMetricsResponse | null;
  error: string | null;
}

export interface Snapshot {
  fleet: FleetOutcome;
  nodeList: NodeListOutcome;
  nodes: NodeOutcome[];
  /** When this scrape ran, epoch seconds — the textfile's staleness probe. */
  startedAtEpochSeconds: number;
  durationSeconds: number;
}

/** Lifecycle census order — the schema's five states, fixed so output never depends on key order. */
const STATES = [
  'active',
  'frozen',
  'stopped',
  'archived',
  'restoring',
] as const;

/** Text-format label values escape backslash, quote and newline. */
function escapeLabelValue(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('\n', '\\n')
    .replaceAll('"', '\\"');
}

/** HELP text escapes backslash and newline (a quote is fine there). */
function escapeHelpText(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');
}

/**
 * The value half of a sample line, or null when the number has no honest
 * spelling: NaN and infinities would poison the whole scrape at the
 * parser, so a metric with such a value is left out entirely — a hole
 * reads as a hole, never as a lie.
 */
function gaugeValue(value: number): string | null {
  return Number.isFinite(value) ? String(value) : null;
}

/** One sample line; nothing is written when the value cannot be spelled. */
function sample(
  out: string[],
  name: string,
  labels: Record<string, string>,
  value: number,
): void {
  const rendered = gaugeValue(value);
  if (rendered === null) return;
  const pairs = Object.entries(labels).map(
    ([key, val]) => `${key}="${escapeLabelValue(val)}"`,
  );
  out.push(
    pairs.length > 0
      ? `${name}{${pairs.join(',')}} ${rendered}`
      : `${name} ${rendered}`,
  );
}

/** HELP and TYPE once per family, immediately before its samples. */
function family(
  out: string[],
  name: string,
  help: string,
  type: 'gauge' | 'counter' | 'histogram' = 'gauge',
): void {
  out.push(`# HELP ${name} ${escapeHelpText(help)}`);
  out.push(`# TYPE ${name} ${type}`);
}

/** The exporter's own health: what answered and what did not. */
function renderExporterSelf(out: string[], snapshot: Snapshot): void {
  family(
    out,
    'dormice_exporter_up',
    '1 when the exporter ask behind this label succeeded; component=fleet is getFleetMetrics, component=nodes is listNodes, component=host is one node getHostMetrics. A 0 marks families above as absent — alert on it.',
  );
  sample(
    out,
    'dormice_exporter_up',
    { component: 'fleet' },
    snapshot.fleet.ok ? 1 : 0,
  );
  sample(
    out,
    'dormice_exporter_up',
    { component: 'nodes' },
    snapshot.nodeList.ok ? 1 : 0,
  );
  for (const node of snapshot.nodes) {
    sample(
      out,
      'dormice_exporter_up',
      { component: 'host', node: node.nodeId },
      node.metrics !== null ? 1 : 0,
    );
  }
  family(
    out,
    'dormice_exporter_scrape_duration_seconds',
    "How long this exporter run took, gateway asks included. Source: the exporter's own clock.",
  );
  sample(
    out,
    'dormice_exporter_scrape_duration_seconds',
    {},
    snapshot.durationSeconds,
  );
  family(
    out,
    'dormice_exporter_last_scrape_timestamp_seconds',
    'When this run started, epoch seconds — for a textfile consumer this is how staleness is seen: an old timestamp with a fresh scrape means the writer stopped.',
  );
  sample(
    out,
    'dormice_exporter_last_scrape_timestamp_seconds',
    {},
    snapshot.startedAtEpochSeconds,
  );
}

/** The fleet-wide figures that add up — only when getFleetMetrics answered. */
function renderFleet(out: string[], fleet: GetFleetMetricsResponse): void {
  family(
    out,
    'dormice_fleet_nodes',
    'Nodes the gateway knows, by kind: total, reachable (checked in within two of their own intervals), reported (have a reading — the sandbox sums cover exactly these). Source: getFleetMetrics.',
  );
  sample(out, 'dormice_fleet_nodes', { kind: 'total' }, fleet.nodes.total);
  sample(
    out,
    'dormice_fleet_nodes',
    { kind: 'reachable' },
    fleet.nodes.reachable,
  );
  sample(
    out,
    'dormice_fleet_nodes',
    { kind: 'reported' },
    fleet.nodes.reported,
  );

  family(
    out,
    'dormice_fleet_sandboxes',
    'Sandboxes in the fleet by lifecycle state. Source: getFleetMetrics.',
  );
  for (const state of STATES) {
    sample(
      out,
      'dormice_fleet_sandboxes',
      { state },
      fleet.sandboxes.byState[state],
    );
  }
  family(
    out,
    'dormice_fleet_sandboxes_total',
    'Total sandboxes in the fleet. Source: getFleetMetrics.',
  );
  sample(out, 'dormice_fleet_sandboxes_total', {}, fleet.sandboxes.total);

  family(
    out,
    'dormice_fleet_sandbox_disks',
    'How many sandbox disks the fleet runs. Source: getFleetMetrics.',
  );
  sample(out, 'dormice_fleet_sandbox_disks', {}, fleet.sandboxDisks.count);
  family(
    out,
    'dormice_fleet_sandbox_disk_nominal_bytes',
    "Summed promised sizes of the fleet's sandbox disks; the gap to the actual figure is the overcommit an operator watches. Source: getFleetMetrics.",
  );
  sample(
    out,
    'dormice_fleet_sandbox_disk_nominal_bytes',
    {},
    fleet.sandboxDisks.nominalBytes,
  );
  family(
    out,
    'dormice_fleet_sandbox_disk_actual_bytes',
    "What the fleet's sparse sandbox images really occupy. Source: getFleetMetrics.",
  );
  sample(
    out,
    'dormice_fleet_sandbox_disk_actual_bytes',
    {},
    fleet.sandboxDisks.actualBytes,
  );
}

/** One node's machine reading — only when its getHostMetrics answered. */
function renderHost(out: string[], node: NodeOutcome): void {
  const metrics = node.metrics;
  if (metrics === null) return;
  const labels = { node: node.nodeId };

  family(
    out,
    'dormice_host_cpu_count',
    "The node machine's logical CPUs. Source: getHostMetrics.",
  );
  sample(out, 'dormice_host_cpu_count', labels, metrics.host.cpuCount);
  family(
    out,
    'dormice_host_cpu_used_percent',
    "Whole-machine CPU used, 0-100. Absent until the node's sampler has two samples to take a delta between — an honest null, never a made-up zero. Source: getHostMetrics.",
  );
  if (metrics.host.cpuUsedPct !== null) {
    sample(
      out,
      'dormice_host_cpu_used_percent',
      labels,
      metrics.host.cpuUsedPct,
    );
  }
  family(
    out,
    'dormice_host_mem_total_bytes',
    'The node machine physical memory. Source: getHostMetrics.',
  );
  sample(
    out,
    'dormice_host_mem_total_bytes',
    labels,
    metrics.host.memTotalBytes,
  );
  family(
    out,
    'dormice_host_mem_available_bytes',
    'Memory still allocatable without swapping (/proc/meminfo MemAvailable — counts reclaimable page cache), not the naive free. Source: getHostMetrics.',
  );
  sample(
    out,
    'dormice_host_mem_available_bytes',
    labels,
    metrics.host.memAvailableBytes,
  );

  // Swap readings are a pair: both series appear, or neither does —
  // null (no reading on this platform) earns no family at all, while a
  // configured swap of 0 bytes is written as a real 0.
  if (metrics.host.swap !== null) {
    family(
      out,
      'dormice_host_swap_total_bytes',
      'Swap on the node machine — the freeze mechanism fuel: frozen sandboxes live there. Absent entirely when the platform offers no reading at all; a configured 0 is written as a real 0. Source: getHostMetrics.',
    );
    sample(
      out,
      'dormice_host_swap_total_bytes',
      labels,
      metrics.host.swap.totalBytes,
    );
    family(
      out,
      'dormice_host_swap_used_bytes',
      'Swap in use — a full swap means "idle is free" stops being true. Source: getHostMetrics.',
    );
    sample(
      out,
      'dormice_host_swap_used_bytes',
      labels,
      metrics.host.swap.usedBytes,
    );
  }

  if (metrics.dataDisk !== null) {
    const diskLabels = { ...labels, path: metrics.dataDisk.path };
    family(
      out,
      'dormice_host_data_disk_bytes',
      'The filesystem holding DORMICE_DATA_DIR, where sandbox disks live — a full data disk is the real capacity ceiling. kind=total|used|available. Source: getHostMetrics.',
    );
    sample(
      out,
      'dormice_host_data_disk_bytes',
      { ...diskLabels, kind: 'total' },
      metrics.dataDisk.totalBytes,
    );
    sample(
      out,
      'dormice_host_data_disk_bytes',
      { ...diskLabels, kind: 'used' },
      metrics.dataDisk.usedBytes,
    );
    sample(
      out,
      'dormice_host_data_disk_bytes',
      { ...diskLabels, kind: 'available' },
      metrics.dataDisk.availableBytes,
    );
  }

  family(
    out,
    'dormice_node_sandboxes',
    "Sandboxes the node's daemon believes it is running, by lifecycle state. Source: getHostMetrics.",
  );
  for (const state of STATES) {
    sample(
      out,
      'dormice_node_sandboxes',
      { ...labels, state },
      metrics.sandboxes.byState[state],
    );
  }
  family(
    out,
    'dormice_node_sandboxes_total',
    "Total sandboxes the node's daemon believes it is running. Source: getHostMetrics.",
  );
  sample(out, 'dormice_node_sandboxes_total', labels, metrics.sandboxes.total);

  family(
    out,
    'dormice_node_sandbox_disks',
    'How many sandbox disks sit on this node. Source: getHostMetrics.',
  );
  sample(out, 'dormice_node_sandbox_disks', labels, metrics.sandboxDisks.count);
  family(
    out,
    'dormice_node_sandbox_disk_nominal_bytes',
    "Summed promised sizes of this node's sandbox disks. Source: getHostMetrics.",
  );
  sample(
    out,
    'dormice_node_sandbox_disk_nominal_bytes',
    labels,
    metrics.sandboxDisks.nominalBytes,
  );
  family(
    out,
    'dormice_node_sandbox_disk_actual_bytes',
    "What this node's sparse sandbox images really occupy. Source: getHostMetrics.",
  );
  sample(
    out,
    'dormice_node_sandbox_disk_actual_bytes',
    labels,
    metrics.sandboxDisks.actualBytes,
  );
}

/**
 * The transition edges a lifecycle can take (the daemon ledger's
 * ALLOWED_TRANSITIONS, plus a birth from none, a death to stopped and a
 * release to destroyed). Rendered at 0 until they happen, so a counter's
 * first increment is a visible step from 0 and not a series born at 1
 * that rate() cannot see. An edge outside this list is still rendered
 * once the daemon reports it.
 */
const SEEDED_TRANSITIONS: ReadonlyArray<readonly [string, string]> = [
  ['none', 'active'],
  ['active', 'frozen'],
  ['active', 'stopped'],
  ['frozen', 'active'],
  ['frozen', 'stopped'],
  ['stopped', 'active'],
  ['stopped', 'archived'],
  ['archived', 'restoring'],
  ['restoring', 'active'],
  ['restoring', 'archived'],
  ['active', 'destroyed'],
  ['frozen', 'destroyed'],
  ['stopped', 'destroyed'],
  ['archived', 'destroyed'],
];

/** The nodes whose reading carried the lifecycle face (Dormice#25), with it. */
function lifecycleNodes(
  nodes: NodeOutcome[],
): Array<{ nodeId: string; lifecycle: LifecycleMetrics }> {
  const reported: Array<{ nodeId: string; lifecycle: LifecycleMetrics }> = [];
  for (const node of nodes) {
    const lifecycle = node.metrics?.lifecycle;
    if (lifecycle !== undefined) {
      reported.push({ nodeId: node.nodeId, lifecycle });
    }
  }
  return reported;
}

/** Bucket bound as the `le` label spells it. */
function leLabel(bound: number): string {
  return String(bound);
}

/**
 * Dormice#25: the lifecycle event face, every family declared once and
 * its samples grouped across nodes. Only nodes whose daemon reported the
 * face appear — an older daemon is absent, never a row of zeros. All
 * counts are cumulative since the node daemon started: a daemon restart
 * is a counter reset, which rate()/increase() read as such.
 */
function renderLifecycle(out: string[], nodes: NodeOutcome[]): void {
  const reported = lifecycleNodes(nodes);
  if (reported.length === 0) return;

  family(
    out,
    'dormice_lifecycle_duration_seconds',
    'How long each lifecycle stage took, seconds. stage=acquire (acquireMs of the daemon acquired line, queue wait included) | prewarm_acquire (acquires served by an existing sandbox, created=false) | prewarm_materialize (HOME prefill at birth) | wake (cold wake from frozen or stopped) | freeze | stop | destroy | exec (one command, start to exit). Source: getHostMetrics.lifecycle.',
    'histogram',
  );
  for (const { nodeId, lifecycle } of reported) {
    for (const histogram of lifecycle.durations) {
      const labels = { node: nodeId, stage: histogram.stage };
      histogram.le.forEach((bound, index) => {
        sample(
          out,
          'dormice_lifecycle_duration_seconds_bucket',
          { ...labels, le: leLabel(bound) },
          histogram.counts[index] ?? Number.NaN,
        );
      });
      sample(
        out,
        'dormice_lifecycle_duration_seconds_bucket',
        { ...labels, le: '+Inf' },
        histogram.count,
      );
      sample(
        out,
        'dormice_lifecycle_duration_seconds_sum',
        labels,
        histogram.sumSeconds,
      );
      sample(
        out,
        'dormice_lifecycle_duration_seconds_count',
        labels,
        histogram.count,
      );
    }
  }

  family(
    out,
    'dormice_lifecycle_errors_total',
    'Lifecycle stage failures by stage and type: timeout (a bounded wait ran out) | image_pull (registry would not serve the template) | disk_full | failed (everything else). Every stage x type is written, 0 until it happens. A failed HOME prefill (stage=prewarm_materialize) falls back to a cold install and does not fail the birth. Source: getHostMetrics.lifecycle.',
    'counter',
  );
  for (const { nodeId, lifecycle } of reported) {
    for (const stage of LIFECYCLE_STAGES) {
      for (const type of LIFECYCLE_ERROR_TYPES) {
        const reportedCount =
          lifecycle.errors.find((e) => e.stage === stage && e.type === type)
            ?.count ?? 0;
        sample(
          out,
          'dormice_lifecycle_errors_total',
          { node: nodeId, stage, type },
          reportedCount,
        );
      }
    }
  }

  family(
    out,
    'dormice_lifecycle_transitions_total',
    'Sandbox state changes by edge, from -> to: the ledger states plus none (a birth) and destroyed (a release); a shell death the daemon observed counts as -> stopped. Source: getHostMetrics.lifecycle.',
    'counter',
  );
  for (const { nodeId, lifecycle } of reported) {
    const edges = new Map<
      string,
      { from: string; to: string; count: number }
    >();
    for (const [from, to] of SEEDED_TRANSITIONS) {
      edges.set(`${from}>${to}`, { from, to, count: 0 });
    }
    for (const edge of lifecycle.transitions) {
      edges.set(`${edge.from}>${edge.to}`, { ...edge });
    }
    for (const edge of edges.values()) {
      sample(
        out,
        'dormice_lifecycle_transitions_total',
        { node: nodeId, from: edge.from, to: edge.to },
        edge.count,
      );
    }
  }

  family(
    out,
    'dormice_lifecycle_since_timestamp_seconds',
    'When the node daemon began counting the lifecycle families above, epoch seconds (its start): a jump marks a counter reset. Source: getHostMetrics.lifecycle.since.',
  );
  for (const { nodeId, lifecycle } of reported) {
    sample(
      out,
      'dormice_lifecycle_since_timestamp_seconds',
      { node: nodeId },
      Date.parse(lifecycle.since) / 1000,
    );
  }

  family(
    out,
    'dormice_prewarm_cooling_window_seconds',
    "The node's default cooling window: idle seconds until a sandbox moves one rung colder, rung=freeze (active -> frozen) | stop (frozen -> stopped) | archive (stopped -> archived). A rung set to never is absent, not 0. Source: getHostMetrics.lifecycle.coolingWindow.",
  );
  for (const { nodeId, lifecycle } of reported) {
    const window = lifecycle.coolingWindow;
    sample(
      out,
      'dormice_prewarm_cooling_window_seconds',
      { node: nodeId, rung: 'freeze' },
      window.freezeAfterSeconds,
    );
    if (window.stopAfterSeconds !== null) {
      sample(
        out,
        'dormice_prewarm_cooling_window_seconds',
        { node: nodeId, rung: 'stop' },
        window.stopAfterSeconds,
      );
    }
    if (window.archiveAfterSeconds !== null) {
      sample(
        out,
        'dormice_prewarm_cooling_window_seconds',
        { node: nodeId, rung: 'archive' },
        window.archiveAfterSeconds,
      );
    }
  }
}

/**
 * The whole scrape as Prometheus exposition text (text format 0.0.4 —
 * what vmagent scrapes): each family once with its HELP and TYPE, then
 * its samples. A failed ask contributes no samples for its slice, only
 * the exporter's own up=0 — absence plus a marked cause, never a
 * fabricated zero.
 */
export function renderExposition(snapshot: Snapshot): string {
  const out: string[] = [];
  renderExporterSelf(out, snapshot);
  if (snapshot.fleet.metrics !== null) {
    renderFleet(out, snapshot.fleet.metrics);
  }
  for (const node of snapshot.nodes) {
    renderHost(out, node);
  }
  renderLifecycle(out, snapshot.nodes);
  return `${out.join('\n')}\n`;
}
