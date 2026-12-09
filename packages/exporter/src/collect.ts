import type { HostMetricsResponse, NodeView } from '@dormice/shared';
import type {
  FleetOutcome,
  NodeListOutcome,
  NodeOutcome,
  Snapshot,
} from './convert';
import {
  GatewayError,
  getFleetMetrics,
  getHostMetrics,
  listNodes,
} from './gateway';

export interface CollectOptions {
  baseUrl: string;
  token: string;
  timeoutMs: number;
}

/** The error a node skipped for being unreachable carries — its text lands in the journal, never in the file's data. */
class NodeSkippedError extends Error {
  constructor() {
    super(
      'node is unreachable — not asked (listNodes says its check-in is overdue)',
    );
    this.name = 'NodeSkippedError';
  }
}

function errorText(err: unknown): string {
  if (err instanceof GatewayError) {
    return `${err.phase}: ${err.message}`;
  }
  if (err instanceof Error) {
    return `${err.name}: ${err.message}`;
  }
  return String(err);
}

function nodeOutcome(
  node: NodeView,
  settled: PromiseSettledResult<HostMetricsResponse> | undefined,
): NodeOutcome {
  const base = { nodeId: node.id, asked: node.reachable };
  if (settled === undefined) {
    // Cannot happen over an allSettled of the same length; stayed
    // defensive because noUncheckedIndexedAccess says the index may lie.
    return {
      ...base,
      metrics: null,
      error: 'internal: no settle result for node',
    };
  }
  return settled.status === 'fulfilled'
    ? { ...base, metrics: settled.value, error: null }
    : { ...base, metrics: null, error: errorText(settled.reason) };
}

/**
 * One scrape, top to bottom: fleet census and node roster in parallel
 * (neither needs the other), then one ask per reachable node, also in
 * parallel. Everything that can fail fails alone — a silent node costs
 * its own slice, never the fleet's figures, and a dead gateway costs
 * only the run (the exporter keeps no state to degrade).
 */
export async function collectSnapshot(
  options: CollectOptions,
): Promise<Snapshot> {
  const startedAtMs = Date.now();
  const [fleetSettled, nodesSettled] = await Promise.allSettled([
    getFleetMetrics(options),
    listNodes(options),
  ]);

  const fleet: FleetOutcome =
    fleetSettled.status === 'fulfilled'
      ? { ok: true, metrics: fleetSettled.value, error: null }
      : { ok: false, metrics: null, error: errorText(fleetSettled.reason) };

  const nodeList: NodeListOutcome =
    nodesSettled.status === 'fulfilled'
      ? { ok: true, error: null }
      : { ok: false, error: errorText(nodesSettled.reason) };

  const nodes: NodeOutcome[] =
    nodesSettled.status === 'fulfilled'
      ? await askReachableNodes(nodesSettled.value.nodes, options)
      : [];

  return {
    fleet,
    nodeList,
    nodes,
    startedAtEpochSeconds: Math.floor(startedAtMs / 1000),
    durationSeconds: (Date.now() - startedAtMs) / 1000,
  };
}

/**
 * One ask per reachable node, all at once; a node listNodes marks
 * unreachable is recorded as skipped without being asked — its answer
 * cannot come, and waiting on it would only spend the run's timeout.
 * A node that fails costs its own slice: the others' readings still
 * land, and the up=0 in the exporter's own family says which node went
 * missing.
 */
async function askReachableNodes(
  nodes: NodeView[],
  options: CollectOptions,
): Promise<NodeOutcome[]> {
  const settled = await Promise.allSettled(
    nodes.map((node) =>
      node.reachable
        ? getHostMetrics(options, node.id)
        : Promise.reject(new NodeSkippedError()),
    ),
  );
  return nodes.map((node, index) => nodeOutcome(node, settled[index]));
}
