import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { migrateDb, openDb } from './db/db';
import { findById } from './db/ledger';
import { getOrCreateSigningSecret } from './db/secrets';
import { mintEnvdToken } from './e2b/protocol';
import { FakeExecutor } from './executor/fake';
import { KeyedQueue } from './keyed-queue';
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
    expect(res.json()).toMatchObject({ code: 503 });
    expect((res.json() as { message: string }).message).toContain(name);
  });

  it('envd: 503 with the Connect code unavailable', async () => {
    const t = testApp();
    const created = await t.app.inject({
      method: 'POST',
      url: '/e2b/api/sandboxes',
      headers: apiKey,
      payload: { timeout: 3600 },
    });
    const { sandboxID } = created.json() as { sandboxID: string };
    const name = findById(t.db, sandboxID)?.name;
    if (name === undefined) throw new Error('no sandbox row');

    const release = hold(t.locks, name);
    const res = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/Stat',
      headers: {
        'e2b-sandbox-id': sandboxID,
        'x-access-token': mintEnvdToken(
          getOrCreateSigningSecret(t.db),
          sandboxID,
        ),
      },
      payload: { path: '/home/user' },
    });
    await release();

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'unavailable' });
    expect((res.json() as { message: string }).message).toContain(name);
  });
});
