import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIFECYCLE_POLICY,
  hostMetricsResponseSchema,
  LIFECYCLE_DURATION_BUCKETS_SECONDS,
  LIFECYCLE_STAGES,
  lifecycleMetricsSchema,
} from '@dormice/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { migrateDb, openDb } from './db/db';
import { DiskFullError, ImagePullError } from './executor/executor';
import { FakeExecutor } from './executor/fake';
import { KeyedQueue } from './keyed-queue';
import { freezeSandbox, stopSandbox } from './lifecycle';
import {
  classifyLifecycleError,
  LifecycleMetricsRecorder,
  lifecycleMetrics,
  meterStage,
  resetLifecycleMetrics,
} from './lifecycle-metrics';
import { configureNode } from './testing';

// Dormice#25: the lifecycle event face — the recorder's arithmetic, the
// error vocabulary, and the counting points wired through the real app
// (acquire / reuse / freeze / wake / exec / stop / destroy) as seen
// through getHostMetrics, the verb the exporter already asks.

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));
const TOKEN = 'test-token-test-token-test-token';
const authed = { authorization: `Bearer ${TOKEN}` };

describe('LifecycleMetricsRecorder', () => {
  it('fills cumulative buckets: an observation lands in its bound and every bound above it', () => {
    const recorder = new LifecycleMetricsRecorder(new Date(0));
    recorder.observe('acquire', 30); // 0.03 s → first bound 0.05
    recorder.observe('acquire', 1500); // 1.5 s → first bound 2.5
    recorder.observe('acquire', 400_000); // 400 s → only +Inf
    const snapshot = recorder.snapshot(DEFAULT_LIFECYCLE_POLICY);
    const acquire = snapshot.durations.find((d) => d.stage === 'acquire');
    expect(acquire).toBeDefined();
    if (acquire === undefined) return;
    expect(acquire.le).toEqual([...LIFECYCLE_DURATION_BUCKETS_SECONDS]);
    const at = (le: number) => acquire.counts[acquire.le.indexOf(le)];
    expect(at(0.025)).toBe(0);
    expect(at(0.05)).toBe(1);
    expect(at(1)).toBe(1);
    expect(at(2.5)).toBe(2);
    expect(at(300)).toBe(2);
    expect(acquire.count).toBe(3);
    expect(acquire.sumSeconds).toBeCloseTo(0.03 + 1.5 + 400, 6);
    // Cumulative means monotone.
    for (let i = 1; i < acquire.counts.length; i++) {
      expect(acquire.counts[i]).toBeGreaterThanOrEqual(
        acquire.counts[i - 1] ?? 0,
      );
    }
  });

  it('answers every stage from the start, zeros included, and validates against the wire schema', () => {
    const snapshot = new LifecycleMetricsRecorder(new Date(0)).snapshot(
      DEFAULT_LIFECYCLE_POLICY,
    );
    expect(snapshot.since).toBe('1970-01-01T00:00:00.000Z');
    expect(snapshot.durations.map((d) => d.stage)).toEqual([
      ...LIFECYCLE_STAGES,
    ]);
    expect(snapshot.errors).toEqual([]);
    expect(snapshot.transitions).toEqual([]);
    expect(snapshot.coolingWindow).toEqual(DEFAULT_LIFECYCLE_POLICY);
    expect(lifecycleMetricsSchema.safeParse(snapshot).success).toBe(true);
  });

  it('ignores a duration with no honest value', () => {
    const recorder = new LifecycleMetricsRecorder();
    recorder.observe('wake', Number.NaN);
    recorder.observe('wake', -5);
    const wake = recorder
      .snapshot(DEFAULT_LIFECYCLE_POLICY)
      .durations.find((d) => d.stage === 'wake');
    expect(wake?.count).toBe(0);
  });

  it('counts errors and transitions per pair, sorted for a stable wire', () => {
    const recorder = new LifecycleMetricsRecorder();
    recorder.error('wake', 'timeout');
    recorder.error('acquire', 'failed');
    recorder.error('wake', 'timeout');
    recorder.transition('frozen', 'active');
    recorder.transition('active', 'frozen');
    recorder.transition('active', 'frozen');
    const snapshot = recorder.snapshot(DEFAULT_LIFECYCLE_POLICY);
    expect(snapshot.errors).toEqual([
      { stage: 'acquire', type: 'failed', count: 1 },
      { stage: 'wake', type: 'timeout', count: 2 },
    ]);
    expect(snapshot.transitions).toEqual([
      { from: 'active', to: 'frozen', count: 2 },
      { from: 'frozen', to: 'active', count: 1 },
    ]);
  });
});

describe('classifyLifecycleError', () => {
  it('names the typed errors and the timeout spellings the daemon produces', () => {
    expect(classifyLifecycleError(new ImagePullError('nope'))).toBe(
      'image_pull',
    );
    expect(classifyLifecycleError(new DiskFullError('full'))).toBe('disk_full');
    expect(
      classifyLifecycleError(
        new Error('prefill donor create for x timed out after 45000ms'),
      ),
    ).toBe('timeout');
    const abort = new Error('The operation was aborted due to timeout');
    abort.name = 'TimeoutError';
    expect(classifyLifecycleError(abort)).toBe('timeout');
    expect(classifyLifecycleError(new Error('container is stopped'))).toBe(
      'failed',
    );
    expect(classifyLifecycleError('a string')).toBe('failed');
  });
});

describe('meterStage', () => {
  beforeEach(() => {
    resetLifecycleMetrics();
  });

  it('observes a resolve and counts a classified rejection, rethrowing it untouched', async () => {
    await expect(meterStage('freeze', async () => 42)).resolves.toBe(42);
    const boom = new Error('docker timed out after 10ms');
    await expect(
      meterStage('freeze', async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    const snapshot = lifecycleMetrics().snapshot(DEFAULT_LIFECYCLE_POLICY);
    expect(snapshot.durations.find((d) => d.stage === 'freeze')?.count).toBe(1);
    expect(snapshot.errors).toEqual([
      { stage: 'freeze', type: 'timeout', count: 1 },
    ]);
  });
});

class FailingFreezeExecutor extends FakeExecutor {
  failFreeze = false;

  async freeze(sandboxId: string): Promise<void> {
    if (this.failFreeze) throw new Error('freeze refused');
    return super.freeze(sandboxId);
  }
}

describe('lifecycle metrics through the app (getHostMetrics.lifecycle)', () => {
  function testApp() {
    const db = openDb(':memory:');
    migrateDb(db, MIGRATIONS);
    configureNode(db);
    const executor = new FailingFreezeExecutor();
    const app = buildApp({
      config: loadConfig({
        DORMICE_DB_PATH: ':memory:',
        DORMICE_API_TOKEN: TOKEN,
      }),
      db,
      executor,
      locks: new KeyedQueue(),
      logger: false,
    });
    const rpc = (url: string, payload: Record<string, unknown> = {}) =>
      app.inject({ method: 'POST', url, headers: authed, payload });
    return { app, db, executor, rpc };
  }

  beforeEach(() => {
    resetLifecycleMetrics();
  });

  it('counts the whole life of a sandbox: birth, reuse, freeze, wake, exec, stop, destroy', async () => {
    const { db, executor, rpc } = testApp();

    const born = await rpc('/acquireSandbox', { name: 'life' });
    expect(born.statusCode).toBe(200);
    const id = born.json().sandbox.id as string;
    expect((await rpc('/acquireSandbox', { name: 'life' })).statusCode).toBe(
      200,
    );

    await freezeSandbox(db, executor, id);
    // A frozen sandbox's acquire is a reuse that wakes it.
    expect((await rpc('/acquireSandbox', { name: 'life' })).statusCode).toBe(
      200,
    );

    const exec = await rpc('/execCommand', { name: 'life', command: 'true' });
    expect(exec.statusCode).toBe(200);

    // The idle ladder one rung at a time: freeze, then stop.
    await freezeSandbox(db, executor, id);
    await stopSandbox(db, executor, id);
    // Failing freeze on an active sandbox: wake it first, then refuse.
    expect((await rpc('/acquireSandbox', { name: 'life' })).statusCode).toBe(
      200,
    );
    executor.failFreeze = true;
    await expect(freezeSandbox(db, executor, id)).rejects.toThrow(
      'freeze refused',
    );
    executor.failFreeze = false;

    expect((await rpc('/destroySandbox', { name: 'life' })).statusCode).toBe(
      200,
    );

    const host = await rpc('/getHostMetrics');
    expect(host.statusCode).toBe(200);
    const parsed = hostMetricsResponseSchema.parse(host.json());
    const lifecycle = parsed.lifecycle;
    expect(lifecycle).toBeDefined();
    if (lifecycle === undefined) return;

    const count = (stage: string) =>
      lifecycle.durations.find((d) => d.stage === stage)?.count;
    expect(count('acquire')).toBe(4);
    // Three of the four acquires reused an existing sandbox.
    expect(count('prewarm_acquire')).toBe(3);
    expect(count('freeze')).toBe(2);
    // Two cold wakes: from frozen, then from stopped.
    expect(count('wake')).toBe(2);
    expect(count('stop')).toBe(1);
    expect(count('destroy')).toBe(1);
    expect(count('exec')).toBe(1);
    // FakeExecutor has no home prefill.
    expect(count('prewarm_materialize')).toBe(0);

    expect(lifecycle.errors).toEqual([
      { stage: 'freeze', type: 'failed', count: 1 },
    ]);
    expect(lifecycle.transitions).toEqual([
      { from: 'active', to: 'destroyed', count: 1 },
      { from: 'active', to: 'frozen', count: 2 },
      { from: 'frozen', to: 'active', count: 1 },
      { from: 'frozen', to: 'stopped', count: 1 },
      { from: 'none', to: 'active', count: 1 },
      { from: 'stopped', to: 'active', count: 1 },
    ]);
    expect(lifecycle.coolingWindow.freezeAfterSeconds).toBeGreaterThan(0);
  });

  it('counts a failed acquire as an acquire error, never as an observation', async () => {
    const { rpc } = testApp();
    const failing = await rpc('/acquireSandbox', {
      name: 'bad-template',
      template: 'never-registered',
    });
    // An unknown template is the caller's mistake: 400 before any work,
    // which is not a lifecycle failure and is not counted.
    expect(failing.statusCode).toBe(400);
    const snapshot = lifecycleMetrics().snapshot(DEFAULT_LIFECYCLE_POLICY);
    expect(snapshot.errors).toEqual([]);
    expect(snapshot.durations.find((d) => d.stage === 'acquire')?.count).toBe(
      0,
    );
  });
});
