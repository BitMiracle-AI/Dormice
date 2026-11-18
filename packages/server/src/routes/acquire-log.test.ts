import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import { migrateDb, openDb } from '../db/db';
import { FakeExecutor } from '../executor/fake';
import { KeyedQueue } from '../keyed-queue';
import { configureNode } from '../testing';

// Dormice#2 follow-up: a successful /acquireSandbox leaves one info line
// `sandbox acquired` so the journal can be reconciled against creations.

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));
const TOKEN = 'test-token-test-token-test-token';

function harness() {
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
    executor: new FakeExecutor(),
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
});
