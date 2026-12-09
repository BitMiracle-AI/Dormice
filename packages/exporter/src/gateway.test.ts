import { afterEach, describe, expect, it } from 'vitest';
import {
  GatewayError,
  type GatewayOptions,
  getFleetMetrics,
  getHostMetrics,
  listNodes,
} from './gateway';
import {
  type MockGateway,
  SAMPLE_FLEET,
  SAMPLE_HOST_A02,
  sampleNodes,
  startMockGateway,
} from './test-support/mockGateway';

const TOKEN = 't'.repeat(32);

describe('gateway client', () => {
  let gateway: MockGateway | undefined;
  const options = (url: string, timeoutMs = 2_000): GatewayOptions => ({
    baseUrl: url,
    token: TOKEN,
    timeoutMs,
  });

  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
  });

  it('asks with the Bearer credential and an empty-object body, and hands back parsed data', async () => {
    gateway = await startMockGateway({
      fleet: { status: 200, body: SAMPLE_FLEET },
    });
    const fleet = await getFleetMetrics(options(gateway.url));
    expect(fleet).toEqual(SAMPLE_FLEET);
    expect(gateway.requests).toHaveLength(1);
    expect(gateway.requests[0]?.path).toBe('/getFleetMetrics');
    expect(gateway.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(gateway.requests[0]?.body).toBe('{}');
  });

  it('names the node in the getHostMetrics body', async () => {
    gateway = await startMockGateway({
      hostByNode: { a02: { status: 200, body: SAMPLE_HOST_A02 } },
    });
    const host = await getHostMetrics(options(gateway.url), 'a02');
    expect(host).toEqual(SAMPLE_HOST_A02);
    expect(gateway.requests[0]?.body).toBe('{"nodeId":"a02"}');
  });

  it('parses the roster', async () => {
    gateway = await startMockGateway({
      nodes: { status: 200, body: sampleNodes() },
    });
    const nodes = await listNodes(options(gateway.url));
    expect(nodes.nodes.map((node) => node.id)).toEqual(['a02', 'cw']);
    expect(nodes.nodes[0]?.reachable).toBe(true);
    expect(nodes.nodes[1]?.reachable).toBe(false);
  });

  it('a non-2xx answer is an http-status failure carrying the code', async () => {
    gateway = await startMockGateway({
      fleet: { status: 401, body: { message: 'missing or invalid API token' } },
    });
    const err = await getFleetMetrics(options(gateway.url)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GatewayError);
    const gatewayError = err as GatewayError;
    expect(gatewayError.phase).toBe('http-status');
    expect(gatewayError.status).toBe(401);
    expect(gatewayError.message).toContain('401');
  });

  it('an HTTP 200 whose body misses a schema field is a schema failure', async () => {
    gateway = await startMockGateway({
      fleet: {
        status: 200,
        body: { nodes: SAMPLE_FLEET.nodes }, // sandboxes and sandboxDisks missing
      },
    });
    const err = await getFleetMetrics(options(gateway.url)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).phase).toBe('schema');
  });

  it('a refused connection is unreachable, with no status at all', async () => {
    // Port 1 on loopback: nothing listens there in the test environment.
    const err = await getFleetMetrics(options('http://127.0.0.1:1')).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GatewayError);
    const gatewayError = err as GatewayError;
    expect(gatewayError.phase).toBe('unreachable');
    expect(gatewayError.status).toBeNull();
  });

  it('a gateway that hangs costs the timeout, not the run', async () => {
    gateway = await startMockGateway({ hangMs: 3_000 });
    const startedAt = Date.now();
    const err = await getFleetMetrics(options(gateway.url, 100)).then(
      () => null,
      (e: unknown) => e,
    );
    const elapsed = Date.now() - startedAt;
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).phase).toBe('unreachable');
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(2_000);
  });
});
