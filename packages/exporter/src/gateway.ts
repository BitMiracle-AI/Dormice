import {
  type GetFleetMetricsResponse,
  getFleetMetricsResponseSchema,
  type HostMetricsResponse,
  hostMetricsResponseSchema,
  type ListNodesResponse,
  listNodesResponseSchema,
} from '@dormice/shared';

/**
 * Where a gateway ask failed, named so the exposition (and the journal)
 * can say which kind of nothing happened:
 * - unreachable — fetch itself threw (connection refused, timeout): the
 *   gateway answered nothing;
 * - http-status — a well-formed HTTP answer that is not 2xx (401 for a
 *   stale token, 502 for a node that did not answer its forward);
 * - schema — an HTTP 200 whose body does not match the shared schema (an
 *   older gateway, a truncated answer, a proxy in the middle).
 */
export type GatewayFailurePhase = 'unreachable' | 'http-status' | 'schema';

export class GatewayError extends Error {
  constructor(
    readonly phase: GatewayFailurePhase,
    readonly status: number | null,
    message: string,
    options?: { cause: unknown },
  ) {
    super(message, options);
    this.name = 'GatewayError';
  }
}

export interface GatewayOptions {
  /** Gateway origin, no trailing slash — where the JSON verbs live. */
  baseUrl: string;
  /** The env token every node and the gateway share (DORMICE_API_TOKEN). */
  token: string;
  timeoutMs: number;
}

/** The one-line cause for a journal line: the error's name and message, or the string itself. */
function summarize(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.message === ''
      ? cause.name
      : `${cause.name}: ${cause.message}`;
  }
  return String(cause);
}

/**
 * One POST with the Bearer credential the API gate expects, answered as
 * parsed JSON — or a GatewayError naming exactly how the ask failed.
 * The observation verbs' request schemas are empty objects, and Fastify
 * refuses a POST with no JSON body at all, so the body is always
 * spelled out (getHostMetrics carries the nodeId it forwards).
 */
async function postJson(
  path: string,
  body: unknown,
  options: GatewayOptions,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${options.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (cause) {
    throw new GatewayError(
      'unreachable',
      null,
      `gateway did not answer ${path}: ${summarize(cause)}`,
      { cause },
    );
  }
  if (!response.ok) {
    const snippet = (await response.text()).slice(0, 200);
    throw new GatewayError(
      'http-status',
      response.status,
      `gateway answered ${path} with HTTP ${response.status}: ${snippet}`,
    );
  }
  try {
    return await response.json();
  } catch (cause) {
    throw new GatewayError(
      'schema',
      response.status,
      `gateway ${path} body is not JSON`,
      { cause },
    );
  }
}

/** Parse-or-GatewayError wrapper: an HTTP 200 whose body lies is a schema failure. */
async function parseBody<T>(
  path: string,
  schema: {
    safeParse(
      data: unknown,
    ): { success: true; data: T } | { success: false; error: unknown };
  },
  raw: unknown,
): Promise<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new GatewayError(
      'schema',
      200,
      `gateway ${path} body does not match its schema`,
      { cause: parsed.error },
    );
  }
  return parsed.data;
}

/** getFleetMetrics — the fleet's figures that add up (no node is asked). */
export async function getFleetMetrics(
  options: GatewayOptions,
): Promise<GetFleetMetricsResponse> {
  const raw = await postJson('/getFleetMetrics', {}, options);
  return parseBody('/getFleetMetrics', getFleetMetricsResponseSchema, raw);
}

/** listNodes — the node roster, with each node's reachability. */
export async function listNodes(
  options: GatewayOptions,
): Promise<ListNodesResponse> {
  const raw = await postJson('/listNodes', {}, options);
  return parseBody('/listNodes', listNodesResponseSchema, raw);
}

/**
 * getHostMetrics(nodeId) — one node machine's reading. The verb names its
 * node in the body: at a fleet of several the gateway refuses an unnamed
 * ask (shared host.ts has the rule), so the exporter always names one.
 */
export async function getHostMetrics(
  options: GatewayOptions,
  nodeId: string,
): Promise<HostMetricsResponse> {
  const raw = await postJson('/getHostMetrics', { nodeId }, options);
  return parseBody('/getHostMetrics', hostMetricsResponseSchema, raw);
}
