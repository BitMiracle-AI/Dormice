import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A canned gateway for the exporter's tests: the three verbs the
 * exporter asks, each answering what the test scripted (or a plain
 * 404), plus every request it received — the tests assert what was
 * sent (the Bearer header, the `{}` and nodeId bodies) as much as what
 * came back.
 */

export interface CannedRoute {
  status: number;
  body: unknown;
}

export interface MockGatewayOptions {
  fleet?: CannedRoute;
  nodes?: CannedRoute;
  /** Keyed by nodeId; an unlisted node earns a 404 like the real gateway. */
  hostByNode?: Record<string, CannedRoute>;
  /** Delay before answering, so a client timeout can fire mid-request. */
  hangMs?: number;
}

export interface MockGatewayRequest {
  path: string;
  authorization: string | undefined;
  body: string;
}

export interface MockGateway {
  url: string;
  requests: MockGatewayRequest[];
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startMockGateway(
  options: MockGatewayOptions = {},
): Promise<MockGateway> {
  const requests: MockGatewayRequest[] = [];
  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    requests.push({
      path: request.url ?? '',
      authorization: request.headers.authorization,
      body,
    });
    if (options.hangMs !== undefined) {
      await sleep(options.hangMs);
      // Hanging is meant to outlast the client's timeout; whatever
      // happens, this canned gateway never owes a real answer here.
      response.destroy();
      return;
    }
    const route =
      request.url === '/getFleetMetrics'
        ? options.fleet
        : request.url === '/listNodes'
          ? options.nodes
          : request.url === '/getHostMetrics'
            ? options.hostByNode?.[JSON.parse(body || '{}').nodeId]
            : undefined;
    const status = route?.status ?? 404;
    const payload = route?.body ?? { message: 'no such verb on the mock' };
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      // The hanging-request case leaves a live socket behind; close()
      // alone waits on it, so the connections go first.
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/* ---- canned payloads matching the shared schemas ---- */

export const SAMPLE_FLEET = {
  nodes: { total: 3, reachable: 2, reported: 2 },
  sandboxes: {
    total: 7,
    byState: { active: 3, frozen: 2, stopped: 1, archived: 1, restoring: 0 },
  },
  sandboxDisks: {
    count: 7,
    nominalBytes: 700_000_000_000,
    actualBytes: 210_000_000_000,
  },
};

/** One readable node, readings full. */
export const SAMPLE_HOST_A02 = {
  host: {
    cpuCount: 32,
    cpuUsedPct: 12.5,
    memTotalBytes: 256_000_000_000,
    memAvailableBytes: 128_000_000_000,
    swap: { totalBytes: 68_000_000_000, usedBytes: 4_000_000_000 },
  },
  dataDisk: {
    path: '/opt/dormice',
    totalBytes: 4_000_000_000_000,
    usedBytes: 900_000_000_000,
    availableBytes: 3_100_000_000_000,
  },
  sandboxes: {
    total: 4,
    byState: { active: 2, frozen: 1, stopped: 1, archived: 0, restoring: 0 },
  },
  sandboxDisks: {
    count: 4,
    nominalBytes: 400_000_000_000,
    actualBytes: 130_000_000_000,
  },
};

/** One node that checked in but has honest nulls everywhere null is allowed. */
export const SAMPLE_HOST_CW = {
  host: {
    cpuCount: 8,
    cpuUsedPct: null,
    memTotalBytes: 16_000_000_000,
    memAvailableBytes: 8_000_000_000,
    swap: null,
  },
  dataDisk: null,
  sandboxes: {
    total: 0,
    byState: { active: 0, frozen: 0, stopped: 0, archived: 0, restoring: 0 },
  },
  sandboxDisks: { count: 0, nominalBytes: 0, actualBytes: 0 },
};

export function sampleNodes(): {
  nodes: {
    id: string;
    endpoint: string;
    addedAt: string;
    swapGb: number;
    configVersion: number | null;
    lastCheckInAt: string | null;
    intervalSeconds: number | null;
    reachable: boolean;
    build: null;
    reading: null;
    placedSinceCheckIn: number;
  }[];
} {
  return {
    nodes: [
      {
        id: 'a02',
        endpoint: 'http://100.64.0.2:3677',
        addedAt: '2026-01-01T00:00:00.000Z',
        swapGb: 64,
        configVersion: 3,
        lastCheckInAt: '2026-11-28T12:00:00.000Z',
        intervalSeconds: 5,
        reachable: true,
        build: null,
        reading: null,
        placedSinceCheckIn: 0,
      },
      {
        id: 'cw',
        endpoint: 'http://100.64.0.3:3677',
        addedAt: '2026-02-01T00:00:00.000Z',
        swapGb: 8,
        configVersion: null,
        lastCheckInAt: null,
        intervalSeconds: null,
        reachable: false,
        build: null,
        reading: null,
        placedSinceCheckIn: 0,
      },
    ],
  };
}
