import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { migrateDb, openDb } from './db/db';
import { findById } from './db/ledger';
import { FakeExecutor } from './executor/fake';
import { KeyedQueue } from './keyed-queue';
import {
  freezeSandbox,
  setLifecycleLogger,
  stopSandbox,
  wakeSandbox,
} from './lifecycle';
import { configureNode } from './testing';

// Raft #198 / Dormice#2: freeze / stop / resume each log one
// `sandbox.transition` info line: sandbox id, from -> to, trigger.

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));
const TOKEN = 'test-token-test-token-test-token';

function harness() {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  const config = loadConfig({
    DORMICE_DB_PATH: ':memory:',
    DORMICE_API_TOKEN: TOKEN,
  });
  configureNode(db);
  const executor = new FakeExecutor();
  const app = buildApp({
    config,
    db,
    executor,
    locks: new KeyedQueue(),
    logger: false,
  });
  return { app, db, executor };
}

async function acquire(app: ReturnType<typeof harness>['app'], name: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/acquireSandbox',
    headers: { authorization: `Bearer ${TOKEN}` },
    payload: { name },
  });
  expect(res.statusCode).toBe(200);
  return res.json().sandbox as { id: string };
}

// One module-level capture: setLifecycleLogger is process-global, so a
// second describe setting its own would silence this one (the last setter
// wins). Both describes below share this array and clear it afterEach.
const lines: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
setLifecycleLogger({
  info: (obj, msg) =>
    lines.push({ obj: obj as Record<string, unknown>, msg }),
});

describe('sandbox.transition log lines', () => {
  afterEach(() => {
    lines.length = 0;
  });

  it('logs freeze, stop and resume with sandbox id, from -> to and trigger', async () => {
    const { app, db, executor } = harness();
    const sb = await acquire(app, 'logged');
    lines.length = 0;

    await freezeSandbox(db, executor, sb.id, 'idle_reclaim');
    await stopSandbox(db, executor, sb.id, undefined, 'idle_reclaim');
    await wakeSandbox(
      db,
      executor,
      findById(db, sb.id)!,
      undefined,
      'api_request',
    );

    expect(lines.map((l) => l.msg)).toEqual([
      'sandbox.transition',
      'sandbox.transition',
      'sandbox.wake', // #18: the wake speaks too — its own describe below.
      'sandbox.transition',
    ]);
    expect(lines.filter((l) => l.msg === 'sandbox.transition').map((l) => l.obj)).toEqual([
      {
        sandboxId: sb.id,
        from: 'active',
        to: 'frozen',
        trigger: 'idle_reclaim',
      },
      {
        sandboxId: sb.id,
        from: 'frozen',
        to: 'stopped',
        trigger: 'idle_reclaim',
      },
      {
        sandboxId: sb.id,
        from: 'stopped',
        to: 'active',
        trigger: 'api_request',
      },
    ]);
  });

  it('defaults the trigger to api_request', async () => {
    const { app, db, executor } = harness();
    const sb = await acquire(app, 'default-trigger');
    lines.length = 0;
    await freezeSandbox(db, executor, sb.id);
    expect(lines[0]?.obj.trigger).toBe('api_request');
  });
});

describe('sandbox.wake log lines (#18)', () => {
  afterEach(() => {
    lines.length = 0;
  });

  it('a stopped wake logs branch=stopped with its executor steps and the total', async () => {
    const { app, db, executor } = harness();
    const sb = await acquire(app, 'wake-stopped');
    await freezeSandbox(db, executor, sb.id, 'idle_reclaim');
    await stopSandbox(db, executor, sb.id, undefined, 'idle_reclaim');
    lines.length = 0;
    await wakeSandbox(
      db,
      executor,
      findById(db, sb.id)!,
      undefined,
      'api_request',
    );

    const wakes = lines.filter((l) => l.msg === 'sandbox.wake');
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.obj).toMatchObject({
      sandboxId: sb.id,
      branch: 'stopped',
    });
    // After a stop the shell is gone: imageOf answers null (no limits
    // consult, no rebuild swap) and start builds the shell back.
    const steps = wakes[0]?.obj.steps as Record<string, number>;
    expect(Object.keys(steps).sort()).toEqual(['imageOf', 'start']);
    for (const ms of Object.values(steps)) {
      expect(typeof ms).toBe('number');
    }
    expect(typeof wakes[0]?.obj.totalMs).toBe('number');
  });

  it('an already-active wake logs one light line', async () => {
    const { app, db, executor } = harness();
    const sb = await acquire(app, 'wake-active');
    lines.length = 0;
    await wakeSandbox(
      db,
      executor,
      findById(db, sb.id)!,
      undefined,
      'api_request',
    );

    const wakes = lines.filter((l) => l.msg === 'sandbox.wake');
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.obj).toMatchObject({
      sandboxId: sb.id,
      branch: 'active',
      steps: { exitOf: expect.any(Number) },
    });
    expect(typeof wakes[0]?.obj.totalMs).toBe('number');
  });

  it('a frozen wake logs branch=frozen with the unfreeze step', async () => {
    const { app, db, executor } = harness();
    const sb = await acquire(app, 'wake-frozen');
    await freezeSandbox(db, executor, sb.id, 'idle_reclaim');
    lines.length = 0;
    await wakeSandbox(
      db,
      executor,
      findById(db, sb.id)!,
      undefined,
      'api_request',
    );

    const wakes = lines.filter((l) => l.msg === 'sandbox.wake');
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.obj).toMatchObject({
      sandboxId: sb.id,
      branch: 'frozen',
    });
    // The shell matches image and spec: limitsOf consults, unfreeze wakes
    // it — the millisecond path the wake line must keep honest.
    const steps = wakes[0]?.obj.steps as Record<string, number>;
    expect(Object.keys(steps).sort()).toEqual([
      'imageOf',
      'limitsOf',
      'unfreeze',
    ]);
  });
});
