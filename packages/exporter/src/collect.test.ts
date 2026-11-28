import { afterEach, describe, expect, it } from 'vitest';
import { collectSnapshot } from './collect';
import {
  type MockGateway,
  SAMPLE_FLEET,
  SAMPLE_HOST_A02,
  sampleNodes,
  startMockGateway,
} from './test-support/mockGateway';

const OPTIONS = {
  baseUrl: 'placeholder',
  token: 't'.repeat(32),
  timeoutMs: 2_000,
};

describe('collectSnapshot', () => {
  let gateway: MockGateway | undefined;

  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
  });

  it('a green fleet: fleet census, roster, and one ask per reachable node', async () => {
    gateway = await startMockGateway({
      fleet: { status: 200, body: SAMPLE_FLEET },
      nodes: { status: 200, body: sampleNodes() },
      hostByNode: { a02: { status: 200, body: SAMPLE_HOST_A02 } },
    });
    const snapshot = await collectSnapshot({
      ...OPTIONS,
      baseUrl: gateway.url,
    });
    expect(snapshot.fleet.ok).toBe(true);
    expect(snapshot.fleet.metrics).toEqual(SAMPLE_FLEET);
    expect(snapshot.nodeList.ok).toBe(true);
    expect(snapshot.nodes).toHaveLength(2);
    const a02 = snapshot.nodes.find((node) => node.nodeId === 'a02');
    const cw = snapshot.nodes.find((node) => node.nodeId === 'cw');
    expect(a02?.metrics).toEqual(SAMPLE_HOST_A02);
    expect(a02?.asked).toBe(true);
    expect(a02?.error).toBeNull();
    expect(cw?.asked).toBe(false);
    expect(cw?.metrics).toBeNull();
    expect(cw?.error).toContain('unreachable');
    // Only the reachable node was asked; an unreachable one was recorded, not awaited.
    const hostAsks = gateway.requests.filter(
      (request) => request.path === '/getHostMetrics',
    );
    expect(hostAsks).toHaveLength(1);
    expect(snapshot.durationSeconds).toBeGreaterThanOrEqual(0);
    expect(snapshot.startedAtEpochSeconds).toBeGreaterThan(0);
  });

  it('a node that answers badly costs itself alone', async () => {
    gateway = await startMockGateway({
      fleet: { status: 200, body: SAMPLE_FLEET },
      nodes: {
        status: 200,
        body: {
          nodes: sampleNodes().nodes.filter((node) => node.id === 'a02'),
        },
      },
      hostByNode: {
        a02: { status: 502, body: { message: 'node did not answer' } },
      },
    });
    const snapshot = await collectSnapshot({
      ...OPTIONS,
      baseUrl: gateway.url,
    });
    expect(snapshot.fleet.ok).toBe(true);
    expect(snapshot.nodes[0]?.metrics).toBeNull();
    expect(snapshot.nodes[0]?.error).toContain('http-status');
    expect(snapshot.nodes[0]?.error).toContain('502');
  });

  it('a node whose answer lies about the schema costs itself alone', async () => {
    gateway = await startMockGateway({
      fleet: { status: 200, body: SAMPLE_FLEET },
      nodes: {
        status: 200,
        body: {
          nodes: sampleNodes().nodes.filter((node) => node.id === 'a02'),
        },
      },
      hostByNode: {
        a02: {
          status: 200,
          // undefined drops the key at JSON.stringify — the answer really misses the field.
          body: {
            ...SAMPLE_HOST_A02,
            host: { ...SAMPLE_HOST_A02.host, memTotalBytes: undefined },
          },
        },
      },
    });
    const snapshot = await collectSnapshot({
      ...OPTIONS,
      baseUrl: gateway.url,
    });
    expect(snapshot.nodes[0]?.metrics).toBeNull();
    expect(snapshot.nodes[0]?.error).toContain('schema');
  });

  it('a dead fleet census does not stop the roster or the hosts', async () => {
    gateway = await startMockGateway({
      fleet: { status: 500, body: { message: 'boom' } },
      nodes: { status: 200, body: sampleNodes() },
      hostByNode: { a02: { status: 200, body: SAMPLE_HOST_A02 } },
    });
    const snapshot = await collectSnapshot({
      ...OPTIONS,
      baseUrl: gateway.url,
    });
    expect(snapshot.fleet.ok).toBe(false);
    expect(snapshot.fleet.metrics).toBeNull();
    expect(snapshot.fleet.error).toContain('http-status');
    expect(snapshot.nodeList.ok).toBe(true);
    expect(snapshot.nodes[0]?.metrics).toEqual(SAMPLE_HOST_A02);
  });

  it('a dead roster leaves no hosts to ask, and says so', async () => {
    gateway = await startMockGateway({
      fleet: { status: 200, body: SAMPLE_FLEET },
      nodes: { status: 503, body: { message: 'gateway restarting' } },
    });
    const snapshot = await collectSnapshot({
      ...OPTIONS,
      baseUrl: gateway.url,
    });
    expect(snapshot.nodeList.ok).toBe(false);
    expect(snapshot.nodeList.error).toContain('503');
    expect(snapshot.nodes).toEqual([]);
    expect(snapshot.fleet.ok).toBe(true);
  });
});
