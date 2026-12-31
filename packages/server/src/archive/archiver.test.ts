import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIFECYCLE_POLICY } from '@dormice/shared';
import { describe, expect, it, vi } from 'vitest';
import { type Db, migrateDb, openDb } from '../db/db';
import {
  countPendingArchives,
  createSandbox,
  findByName,
  transition,
} from '../db/ledger';
import type { SandboxRow } from '../db/schema';
import { WatcherTable } from '../e2b/watcher-table';
import type { Executor, ShellOptions } from '../executor/executor';
import { FakeExecutor } from '../executor/fake';
import { KeyedQueue } from '../keyed-queue';
import { destroySandbox } from '../lifecycle';
import { reconcile } from '../reconciler';
import { configureNode, TEST_S3 } from '../testing';
import { Archiver, pulseFileGrowth } from './archiver';
import { MemStore } from './mem-store';
import { objectKey } from './store';

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));

function setup() {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  // The node always holds a configuration copy before anything runs (the
  // daemon does not listen without one); beginRestore reads draining from it.
  configureNode(db);
  const executor = new FakeExecutor();
  const locks = new KeyedQueue();
  const store = new MemStore();
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'dormice-archiver-'));
  const watchers = new WatcherTable();
  const archiver = new Archiver({
    db,
    executor,
    locks,
    store,
    tmpDir,
    watchers,
  });
  return { db, executor, locks, store, tmpDir, watchers, archiver };
}

/** A stopped sandbox with a marker file — the archiver's raw material. */
async function seedStopped(
  db: Db,
  executor: FakeExecutor,
  name: string,
): Promise<SandboxRow> {
  const id = randomUUID();
  await executor.create(id);
  await executor.writeFiles(id, [
    { path: 'kept.txt', content: Buffer.from(`data of ${name}`) },
  ]);
  createSandbox(db, {
    id,
    name,
    nodeId: 'node-test',
    policy: DEFAULT_LIFECYCLE_POLICY,
  });
  await executor.freeze(id);
  await executor.stop(id);
  transition(db, id, 'frozen');
  return transition(db, id, 'stopped');
}

describe('Archiver.archive', () => {
  it('uploads, records archived, and frees the local copy', async () => {
    const { db, executor, store, tmpDir, archiver } = setup();
    const row = await seedStopped(db, executor, 'alice');

    await archiver.archive(row);

    expect(store.has(objectKey(row.id))).toBe(true);
    expect(findByName(db, 'alice')?.state).toBe('archived');
    // "Local copy freed" includes the shell: destroy, not just the disk.
    expect(executor.stateOf(row.id)).toBeUndefined();
    expect(await executor.listDisks()).not.toContain(row.id);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it('pulses the caller while the transfer moves', async () => {
    // The scanner hands its watchdog beat down here: a transfer that moves
    // must pulse at least once (MemStore pulses per completed put; S3
    // pulses per delivered part — the store contract pins both).
    const { db, executor, archiver } = setup();
    const row = await seedStopped(db, executor, 'pulsed');
    let pulses = 0;
    await archiver.archive(row, () => {
      pulses += 1;
    });
    expect(pulses).toBeGreaterThan(0);
  });

  it('uploads before recording, records before destroying', async () => {
    // The order IS the crash safety: flip any two steps and some crash
    // window loses data (upload after transition -> a crash strands an
    // archived row with no object; destroy before transition -> the
    // reconciler deletes the "stopped" row whose reality vanished). Each
    // observed step records the ledger state at its own moment, so the
    // transition is pinned BETWEEN them, not merely somewhere.
    const { db, tmpDir } = setup();
    const events: string[] = [];
    const watchingStore = new (class extends MemStore {
      override async put(key: string, filePath: string): Promise<void> {
        events.push(`put while ${findByName(db, 'alice')?.state}`);
        await super.put(key, filePath);
      }
    })();
    const watchingExecutor = new (class extends FakeExecutor {
      override async destroy(sandboxId: string): Promise<void> {
        events.push(`destroy while ${findByName(db, 'alice')?.state}`);
        await super.destroy(sandboxId);
      }
    })();
    const archiver = new Archiver({
      db,
      executor: watchingExecutor,
      locks: new KeyedQueue(),
      store: watchingStore,
      tmpDir,
    });
    const row = await seedStopped(db, watchingExecutor, 'alice');

    await archiver.archive(row);

    expect(events).toEqual(['put while stopped', 'destroy while archived']);
  });

  it('a failed upload leaves a retryable stopped sandbox', async () => {
    const { db, executor, tmpDir } = setup();
    const failingStore = new (class extends MemStore {
      override async put(): Promise<void> {
        throw new Error('the bucket said no');
      }
    })();
    const archiver = new Archiver({
      db,
      executor,
      locks: new KeyedQueue(),
      store: failingStore,
      tmpDir,
    });
    const row = await seedStopped(db, executor, 'alice');

    await expect(archiver.archive(row)).rejects.toThrow('the bucket said no');
    // The invariant as behavior: disk still present <=> upload unconfirmed,
    // so the row stays stopped and the next sweep retries the whole thing.
    expect(findByName(db, 'alice')?.state).toBe('stopped');
    expect(await executor.listDisks()).toContain(row.id);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it('refuses a row that is not stopped', async () => {
    const { db, executor, archiver } = setup();
    const id = randomUUID();
    await executor.create(id);
    const row = createSandbox(db, {
      id,
      name: 'alice',
      nodeId: 'node-test',
      policy: DEFAULT_LIFECYCLE_POLICY,
    });
    await expect(archiver.archive(row)).rejects.toThrow(
      `sandbox ${id} is active, expected stopped`,
    );
  });
});

describe('Archiver.beginRestore', () => {
  it('flips to restoring at once and lands active with the data back', async () => {
    const { db, executor, store, tmpDir, archiver } = setup();
    const row = await seedStopped(db, executor, 'alice');
    await archiver.archive(row);
    const archived = findByName(db, 'alice');
    if (!archived) throw new Error('row vanished');

    let entry: ReturnType<Archiver['beginRestore']> | undefined;
    await new KeyedQueue().run('alice', async () => {
      entry = archiver.beginRestore(archived);
    });
    // Non-blocking: the row is restoring the moment beginRestore returns.
    expect(findByName(db, 'alice')?.state).toBe('restoring');
    expect(archiver.hasLiveRestore(row.id)).toBe(true);
    expect(entry?.progress.phase).toBe('downloading');

    await archiver.restoreJoin(row.id);

    expect(findByName(db, 'alice')?.state).toBe('active');
    expect(executor.stateOf(row.id)).toBe('running');
    expect((await executor.readFile(row.id, 'kept.txt')).toString()).toBe(
      'data of alice',
    );
    expect(archiver.hasLiveRestore(row.id)).toBe(false);
    // The object goes with the restore: from here "an object exists" means
    // "the row is archived" — release never chases stale copies.
    expect(store.has(objectKey(row.id))).toBe(false);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it('reaps deferred watcher cleanup before restored user work resumes', async () => {
    const { db, executor, watchers, archiver } = setup();
    const row = await seedStopped(db, executor, 'alice');
    await archiver.archive(row);
    const stop = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('cleanup deferred'))
      .mockResolvedValueOnce(undefined);
    const watcherExecutor = {
      watchDir: vi.fn().mockResolvedValue({ stop }),
    } as unknown as Executor;
    const watcherId = await watchers.create({
      executor: watcherExecutor,
      sandboxId: row.id,
      path: '/home/user',
      recursive: false,
    });
    await expect(
      watchers.removeGoal(row.id, watcherId, { runnable: true }),
    ).rejects.toThrow('cleanup deferred');

    await archiver.restoreJoin(row.id);

    expect(stop).toHaveBeenCalledTimes(2);
    expect(watchers.count(row.id)).toBe(0);
  });

  it('a missing archive object reverts the row to archived', async () => {
    const { db, executor, store, tmpDir, archiver } = setup();
    const row = await seedStopped(db, executor, 'alice');
    await archiver.archive(row);
    await store.delete(objectKey(row.id));
    const archived = findByName(db, 'alice');
    if (!archived) throw new Error('row vanished');

    archiver.beginRestore(archived);
    await expect(archiver.restoreJoin(row.id)).rejects.toThrow(
      `archive object ${objectKey(row.id)} is not in bucket`,
    );

    // The S3 object is the only copy; with it gone the honest state is
    // archived-and-failing, retried on every acquire, loudly.
    expect(findByName(db, 'alice')?.state).toBe('archived');
    expect(await executor.listDisks()).not.toContain(row.id);
    expect(archiver.hasLiveRestore(row.id)).toBe(false);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it('a start that fails after its shell was built leaves nothing local, and the retry is clean', async () => {
    // dockerd creates the container and then fails to start it (its
    // networking, a stale containerd task): the verb throws and the shell
    // stays. Archived means no local copy, shell included — a shell kept
    // is the one the next attempt starts instead of building its own.
    const { db, store, tmpDir } = setup();
    let failing = true;
    const executor = new (class extends FakeExecutor {
      override async start(
        sandboxId: string,
        opts?: ShellOptions,
      ): Promise<void> {
        await super.start(sandboxId, opts);
        if (failing) throw new Error('failed to set up container networking');
      }
    })();
    const archiver = new Archiver({
      db,
      executor,
      locks: new KeyedQueue(),
      store,
      tmpDir,
    });
    const row = await seedStopped(db, executor, 'alice');
    await archiver.archive(row);

    await expect(archiver.restoreJoin(row.id)).rejects.toThrow(
      'failed to set up container networking',
    );

    expect(findByName(db, 'alice')?.state).toBe('archived');
    expect(executor.stateOf(row.id)).toBeUndefined();
    expect(await executor.listDisks()).not.toContain(row.id);
    expect(store.has(objectKey(row.id))).toBe(true);
    expect(readdirSync(tmpDir)).toEqual([]);

    failing = false;
    await archiver.restoreJoin(row.id);

    expect(findByName(db, 'alice')?.state).toBe('active');
    expect((await executor.readFile(row.id, 'kept.txt')).toString()).toBe(
      'data of alice',
    );
  });

  it('calling beginRestore twice joins the same task', async () => {
    const { db, executor, archiver } = setup();
    const row = await seedStopped(db, executor, 'alice');
    await archiver.archive(row);
    const archived = findByName(db, 'alice');
    if (!archived) throw new Error('row vanished');

    const first = archiver.beginRestore(archived);
    const again = archiver.beginRestore(findByName(db, 'alice') as SandboxRow);
    expect(again).toBe(first);
    await archiver.restoreJoin(row.id);
    expect(findByName(db, 'alice')?.state).toBe('active');
  });
});

describe('Archiver.restoreJoin', () => {
  it('is a no-op for a sandbox that is not archived', async () => {
    const { db, executor, archiver } = setup();
    const id = randomUUID();
    await executor.create(id);
    createSandbox(db, {
      id,
      name: 'alice',
      nodeId: 'node-test',
      policy: DEFAULT_LIFECYCLE_POLICY,
    });
    await archiver.restoreJoin(id);
    expect(findByName(db, 'alice')?.state).toBe('active');
  });

  it('starts the restore itself when the row is archived', async () => {
    const { db, executor, archiver } = setup();
    const row = await seedStopped(db, executor, 'alice');
    await archiver.archive(row);

    await archiver.restoreJoin(row.id);

    expect(findByName(db, 'alice')?.state).toBe('active');
    expect(executor.stateOf(row.id)).toBe('running');
  });
});

describe('the swappable store provider', () => {
  it('enabled() is the provider answer, live', () => {
    const { db, executor, locks, tmpDir } = setup();
    let current: MemStore | null = null;
    const archiver = new Archiver({
      db,
      executor,
      locks,
      store: { current: () => current },
      tmpDir,
    });
    expect(archiver.enabled()).toBe(false);
    expect(archiver.currentStore()).toBeNull();
    current = new MemStore();
    expect(archiver.enabled()).toBe(true);
    expect(archiver.currentStore()).toBe(current);
  });

  it('pins a store through export, a failed delete and cleanup on a later pass', async () => {
    const { db, executor, locks, store, archiver } = setup();
    configureNode(db, { s3: TEST_S3 });
    const move = () =>
      configureNode(db, { s3: { ...TEST_S3, bucket: 'other' } });
    const row = await seedStopped(db, executor, 'move');
    const put = store.put.bind(store);
    store.put = async (...args) => {
      expect(countPendingArchives(db)).toBe(1);
      expect(move).toThrow(/store change deferred/);
      await put(...args);
    };
    await archiver.archive(row);
    expect(move).toThrow(/store change deferred/);
    expect(countPendingArchives(db)).toBe(0);
    const drop = vi
      .spyOn(store, 'delete')
      .mockRejectedValue(new Error('offline'));
    await archiver.restoreJoin(row.id);
    expect(findByName(db, 'move')?.state).toBe('active');
    expect(countPendingArchives(db)).toBe(1);
    expect(move).toThrow(/store change deferred/);
    await expect(destroySandbox(db, executor, row.id, store)).rejects.toThrow(
      'offline',
    );
    expect(await executor.readFile(row.id, 'kept.txt')).toEqual(
      Buffer.from('data of move'),
    );
    expect(store.has(objectKey(row.id))).toBe(true);
    drop.mockRestore();
    const pass = await reconcile(db, executor, locks, {
      archiver,
      priorSuspects: new Set(),
    });
    expect(pass.failures).toEqual([]);
    expect(store.has(objectKey(row.id))).toBe(false);
    expect(countPendingArchives(db)).toBe(0);
    expect(move().settings.s3?.bucket).toBe('other');
    await destroySandbox(db, executor, row.id, store);
    expect(findByName(db, 'move')).toBeUndefined();
  });

  it('destroys an active sandbox only after removing the remote copy left by a failed delete', async () => {
    const { db, executor, store, archiver } = setup();
    const row = await seedStopped(db, executor, 'pending');
    await archiver.archive(row);
    vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('offline'));
    await archiver.restoreJoin(row.id);
    expect(countPendingArchives(db)).toBe(1);
    await destroySandbox(db, executor, row.id, store);
    expect(store.size).toBe(0);
    expect(findByName(db, 'pending')).toBeUndefined();
    expect(await executor.listDisks()).toEqual([]);
  });

  it('a transfer keeps the store it began with across a provider switch', async () => {
    const { db, executor, locks, tmpDir } = setup();
    const storeA = new MemStore();
    const storeB = new MemStore();
    let current: MemStore = storeA;
    const archiver = new Archiver({
      db,
      executor,
      locks,
      store: { current: () => current },
      tmpDir,
    });
    const row = await seedStopped(db, executor, 'alice');
    await archiver.archive(row);
    expect(storeA.has(objectKey(row.id))).toBe(true);

    // The restore's download hangs on a gate; the provider switches to B
    // mid-flight (a credentials rotation — the moving-store guard forbids
    // changing endpoint/bucket while rows are archived, so in production
    // A and B would address the same objects).
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const innerGet = storeA.get.bind(storeA);
    storeA.get = async (key, dest, onProgress) => {
      await gate;
      return innerGet(key, dest, onProgress);
    };
    const archived = findByName(db, 'alice');
    if (!archived) throw new Error('row vanished');
    archiver.beginRestore(archived);
    current = storeB;
    release();
    await archiver.restoreJoin(row.id);

    // The task ran start to finish against A: object downloaded from A and
    // deleted from A; B never heard of it.
    expect(findByName(db, 'alice')?.state).toBe('active');
    expect(storeA.has(objectKey(row.id))).toBe(false);
    expect(storeB.size).toBe(0);
  });
});

describe('pulseFileGrowth', () => {
  it('pulses only on actual growth, and stop() ends the sampling', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dormice-growth-'));
    const file = path.join(dir, 'out.bin');
    let pulses = 0;
    const sampler = pulseFileGrowth(
      file,
      () => {
        pulses += 1;
      },
      10,
    );
    // Not born yet: stat fails, no growth, no pulse.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(pulses).toBe(0);
    writeFileSync(file, 'x');
    await vi.waitFor(() => expect(pulses).toBe(1));
    // Alive but not growing is NOT progress — a wedged tar must go silent.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(pulses).toBe(1);
    writeFileSync(file, 'xy');
    await vi.waitFor(() => expect(pulses).toBe(2));
    sampler.stop();
    writeFileSync(file, 'xyz');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(pulses).toBe(2);
  });
});
