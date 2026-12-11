import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { migrateDb, openDb } from './db/db';
import { findById } from './db/ledger';
import { getOrCreateSigningSecret } from './db/secrets';
import { mintEnvdToken } from './e2b/protocol';
import { FakeExecutor } from './executor/fake';
import { KeyedQueue, LOCK_BUSY_HEADER } from './keyed-queue';
import { configureNode } from './testing';

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));
const TOKEN = 'test-token-test-token-test-token';
const authed = { authorization: `Bearer ${TOKEN}` };
const apiKey = { 'x-api-key': `e2b_${TOKEN}` };

/**
 * #21: a request that queues on its sandbox's key slot past the ceiling
 * answers 503 — busy, retry — on every door, naming the key and the wait.
 * The ceiling is tiny here; the hold is a test-held slot that never opens
 * until the request has given up.
 */
function testApp() {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  const config = loadConfig({
    DORMICE_DB_PATH: ':memory:',
    DORMICE_NODE_ID: 'node-test',
    DORMICE_API_TOKEN: TOKEN,
  });
  configureNode(db, {});
  const locks = new KeyedQueue({ maxWaitMs: 50 });
  const app = buildApp({
    config,
    db,
    executor: new FakeExecutor(),
    locks,
    logger: false,
  });
  return { app, db, locks };
}

/** Holds `key`'s slot until the returned release is called. */
function hold(locks: KeyedQueue, key: string) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const done = locks.run(key, () => held, { label: 'test.holder' });
  return async () => {
    release();
    await done;
  };
}

describe('LockQueueTimeout over HTTP (#21)', () => {
  it('native API: 503 with the key, the wait and the holder', async () => {
    const t = testApp();
    const name = 'lock-guard-native';
    const acquired = await t.app.inject({
      method: 'POST',
      url: '/acquireSandbox',
      headers: authed,
      payload: { name },
    });
    expect(acquired.statusCode).toBe(200);

    const release = hold(t.locks, name);
    const res = await t.app.inject({
      method: 'POST',
      url: '/readFile',
      headers: authed,
      payload: { name, path: 'x.txt' },
    });
    await release();

    expect(res.statusCode).toBe(503);
    // The marker a relay (the gateway) reads as "the node answered: busy".
    expect(res.headers[LOCK_BUSY_HEADER]).toBe('1');
    const { message } = res.json() as { message: string };
    expect(message).toContain(name);
    expect(message).toMatch(/waited \d+ms/);
    expect(message).toContain('test.holder');
    // Released, the same verb is served again.
    const after = await t.app.inject({
      method: 'POST',
      url: '/writeFiles',
      headers: authed,
      payload: { name, files: [{ path: 'x.txt', contentBase64: 'aGk=' }] },
    });
    expect(after.statusCode).toBe(200);
  });

  it('E2B control API: 503 in its { code, message } dialect', async () => {
    const t = testApp();
    const created = await t.app.inject({
      method: 'POST',
      url: '/e2b/api/sandboxes',
      headers: apiKey,
      payload: { timeout: 3600 },
    });
    expect(created.statusCode).toBe(201);
    const { sandboxID } = created.json() as { sandboxID: string };
    const name = findById(t.db, sandboxID)?.name;
    if (name === undefined) throw new Error('no sandbox row');

    const release = hold(t.locks, name);
    const res = await t.app.inject({
      method: 'POST',
      url: `/e2b/api/sandboxes/${sandboxID}/pause`,
      headers: apiKey,
      payload: {},
    });
    await release();

    expect(res.statusCode).toBe(503);
    expect(res.headers[LOCK_BUSY_HEADER]).toBe('1');
    expect(res.json()).toMatchObject({ code: 503 });
    expect((res.json() as { message: string }).message).toContain(name);
  });

  /**
   * #21 r2: the envd faces answer the busy slot in the one dialect the
   * official SDK (e2b 2.31.0) reads as "retry later": Connect
   * `resource_exhausted` / HTTP 429 -> RateLimitError. `unavailable` (the
   * r1 answer) is what the SDK reads as a dead sandbox — TimeoutError on a
   * unary RPC, SandboxNotFoundError on a stream's first frame.
   */
  async function envdSandbox(t: ReturnType<typeof testApp>) {
    const created = await t.app.inject({
      method: 'POST',
      url: '/e2b/api/sandboxes',
      headers: apiKey,
      payload: { timeout: 3600 },
    });
    const { sandboxID } = created.json() as { sandboxID: string };
    const name = findById(t.db, sandboxID)?.name;
    if (name === undefined) throw new Error('no sandbox row');
    const headers = {
      'e2b-sandbox-id': sandboxID,
      'x-access-token': mintEnvdToken(getOrCreateSigningSecret(t.db), sandboxID),
    };
    return { sandboxID, name, headers };
  }

  /** Decodes a Connect streaming body into its JSON frames. */
  function frames(body: Buffer): Array<{ flags: number; json: unknown }> {
    const out: Array<{ flags: number; json: unknown }> = [];
    let at = 0;
    while (at + 5 <= body.length) {
      const flags = body.readUInt8(at);
      const len = body.readUInt32BE(at + 1);
      out.push({
        flags,
        json: JSON.parse(body.subarray(at + 5, at + 5 + len).toString('utf8')),
      });
      at += 5 + len;
    }
    return out;
  }

  it('envd unary: 429 resource_exhausted, never the SDK-fatal unavailable', async () => {
    const t = testApp();
    const { name, headers } = await envdSandbox(t);
    const release = hold(t.locks, name);
    const res = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/Stat',
      headers,
      payload: { path: '/home/user' },
    });
    await release();

    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ code: 'resource_exhausted' });
    expect((res.json() as { message: string }).message).toContain(name);
    expect((res.json() as { message: string }).message).toContain('busy');
  });

  it('envd stream: the end frame carries resource_exhausted, not unavailable', async () => {
    const t = testApp();
    const { name, headers } = await envdSandbox(t);
    const message = Buffer.from(
      JSON.stringify({
        process: { cmd: '/bin/bash', args: ['-l', '-c', 'true'], envs: {} },
      }),
    );
    const head = Buffer.alloc(5);
    head.writeUInt32BE(message.length, 1);
    const release = hold(t.locks, name);
    const res = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/process.Process/Start',
      headers: { ...headers, 'content-type': 'application/connect+json' },
      payload: Buffer.concat([head, message]),
    });
    await release();

    // Streams answer 200 + an end-stream frame (the Connect stream dialect).
    expect(res.statusCode).toBe(200);
    const all = frames(res.rawPayload);
    expect(all).toHaveLength(1);
    expect(all[0]?.flags).toBe(0x02);
    const end = all[0]?.json as { error: { code: string; message: string } };
    expect(end.error.code).toBe('resource_exhausted');
    expect(end.error.message).toContain(name);
  });

  it('envd /files: HTTP 429 — the SDK files face reads it as RateLimitError too', async () => {
    const t = testApp();
    const { name, headers } = await envdSandbox(t);
    const release = hold(t.locks, name);
    const res = await t.app.inject({
      method: 'GET',
      url: '/e2b/envd/files?path=x.txt',
      headers,
    });
    await release();

    expect(res.statusCode).toBe(429);
    expect((res.json() as { message: string }).message).toContain(name);
  });
});
