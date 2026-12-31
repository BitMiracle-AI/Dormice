import http from 'node:http';
import { inject } from 'vitest';

/**
 * What every suite that talks to a gateway needs, black-box: a POST in the
 * native dialect, a poll, and the one question the configuration move
 * (2026-09-14) makes every write ask — has my change reached the node yet?
 * The gateway answers it itself: getConfig carries the fleet configuration
 * version, listNodes carries the version each node last said it runs.
 */

/** Polls until the probe answers something — nodes check in on their own clock, not ours. */
export async function until<T>(
  probe: () => Promise<T | undefined>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('condition never became true');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * A GET at `via` with a spoofed Host header — exactly what traffic from a
 * wildcard-DNS reverse proxy looks like, no DNS needed (fetch refuses to
 * set Host, so this speaks node:http directly). Both doors key on the
 * Host: the daemon's port proxy dials the sandbox, the gateway's proxy
 * face forwards to the node holding it.
 */
export function spoofHost(
  via: string,
  host: string,
  path = '/',
): Promise<{ status: number; body: string }> {
  const endpoint = new URL(via);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: endpoint.hostname, port: endpoint.port, path, headers: { host } },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

export async function rpc(
  endpoint: string,
  path: string,
  payload: unknown = {},
  bearer: string,
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const res = await fetch(`${endpoint}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? JSON.parse(text) : null,
    headers: res.headers,
  };
}

export interface ListedNode {
  id: string;
  endpoint: string;
  reachable: boolean;
  configVersion: number | null;
  swapGb: number;
  draining: boolean;
  lastCheckInAt: string | null;
  build: { commit: string } | null;
  reading: {
    sandboxes: {
      byState: {
        active: number;
        frozen: number;
        stopped: number;
        archived: number;
        restoring: number;
      };
    };
  } | null;
  placedSinceCheckIn: number;
}

export async function listNodes(
  gateway: string,
  token: string,
): Promise<ListedNode[]> {
  const { status, body } = await rpc(gateway, '/listNodes', {}, token);
  if (status !== 200) throw new Error(`listNodes answered ${status}`);
  return (body as { nodes: ListedNode[] }).nodes;
}

/**
 * Waits until every node of the gateway runs the configuration version
 * the gateway had when this was called, or a later one — a write made
 * before the call has then reached the nodes' copies (the exam's nodes
 * check in every second, and report the version they run a beat after
 * taking it). The version is read once: the suites write to one gateway
 * side by side, and a wait for "the gateway's current version" chased
 * every write another suite made meanwhile — three writes in a row held
 * one waiter for three and a half seconds, and a test with three such
 * waits ran out its fifteen.
 */
export async function configSettled(
  gateway: string,
  token: string,
): Promise<number> {
  const { status, body } = await rpc(gateway, '/getConfig', {}, token);
  if (status !== 200) throw new Error(`getConfig answered ${status}`);
  const version = (body as { configVersion: number }).configVersion;
  await until(async () => {
    const nodes = await listNodes(gateway, token);
    const there =
      nodes.length > 0 &&
      nodes.every(
        (n) => n.configVersion !== null && n.configVersion >= version,
      );
    return there ? true : undefined;
  });
  return version;
}

/** Node A's own gateway (a fleet of one) — where the fleet's configuration verbs answer in every mode. */
export const door = () => inject('dormiceGatewayEndpoint');

/** A write at node A's gateway, then the wait for node A to run it. */
export async function settled(): Promise<number> {
  return configSettled(door(), inject('dormiceToken'));
}
