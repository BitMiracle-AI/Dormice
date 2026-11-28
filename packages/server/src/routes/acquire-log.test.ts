import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import { migrateDb, openDb } from '../db/db';
import type { CreateOptions } from '../executor/executor';
import { FakeExecutor } from '../executor/fake';
import { KeyedQueue } from '../keyed-queue';
import { configureNode } from '../testing';

// Dormice#2 follow-up: a successful /acquireSandbox leaves one info line
// `sandbox acquired` so the journal can be reconciled against creations.
// Dormice#4: the line carries the wait and the total (queueMs / acquireMs),
// and a create tells the executor who it answers to — name + request id —
// so the executor's create-phase lines join the same journal by reqId.

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));
const TOKEN = 'test-token-test-token-test-token';

class RecordingExecutor extends FakeExecutor {
  readonly createCalls: Array<{ id: string; opts?: CreateOptions }> = [];

  async create(sandboxId: string, opts?: CreateOptions): Promise<void> {
    this.createCalls.push({ id: sandboxId, opts });
    return super.create(sandboxId, opts);
  }
}

function harness(executor: FakeExecutor = new FakeExecutor()) {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  configureNode(db);
  const lines: Array<Record<string, unknown>> = [];
  const logger = pino(
    { level: 'info' },
    {
      write: (chunk: string) => {
        lines.push(JSON.parse(chunk));
      },
    },
  );
  const app = buildApp({
    config: loadConfig({
      DORMICE_DB_PATH: ':memory:',
      DORMICE_API_TOKEN: TOKEN,
    }),
    db,
    executor,
    locks: new KeyedQueue(),
    logger,
  });
  const acquire = (name: string) =>
    app.inject({
      method: 'POST',
      url: '/acquireSandbox',
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { name },
    });
  return { acquire, lines };
}

describe('sandbox acquired log line', () => {
  it('logs name, id, template, created and prefilled; created=false on reuse', async () => {
    const { acquire, lines } = harness();
    const first = await acquire('log-me');
    expect(first.statusCode).toBe(200);
    const id = first.json().sandbox.id as string;
    const second = await acquire('log-me');
    expect(second.statusCode).toBe(200);

    const acquired = lines.filter((l) => l.msg === 'sandbox acquired');
    expect(acquired).toHaveLength(2);
    expect(acquired[0]).toMatchObject({
      level: 30,
      sandbox: 'log-me',
      id,
      template: null,
      created: true,
      prefilled: false,
    });
    expect(acquired[1]).toMatchObject({
      sandbox: 'log-me',
      id,
      created: false,
      prefilled: false,
    });
  });

  it('carries the wait and the total, and a create tells the executor its name and request id', async () => {
    const executor = new RecordingExecutor();
    const { acquire, lines } = harness(executor);
    const first = await acquire('timed');
    expect(first.statusCode).toBe(200);
    const second = await acquire('timed');
    expect(second.statusCode).toBe(200);

    const acquired = lines.filter((l) => l.msg === 'sandbox acquired');
    expect(acquired).toHaveLength(2);
    for (const line of acquired) {
      // Both numbers exist on the reuse path too — the wait is the slot's,
      // not the create's.
      expect(line.queueMs).toBeTypeOf('number');
      expect(line.queueMs as number).toBeGreaterThanOrEqual(0);
      expect(line.acquireMs).toBeTypeOf('number');
      expect(line.acquireMs as number).toBeGreaterThanOrEqual(
        line.queueMs as number,
      );
      // Fastify binds the request id onto every request-scoped line — the
      // join key the executor's phase lines repeat.
      expect(line.reqId).toBeTypeOf('string');
    }

    // The birth names who it answers to; the reuse adds no create.
    expect(executor.createCalls).toHaveLength(1);
    expect(executor.createCalls[0]?.opts?.origin).toEqual({
      name: 'timed',
      reqId: acquired[0]?.reqId,
    });
  });
});
