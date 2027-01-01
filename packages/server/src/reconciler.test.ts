import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIFECYCLE_POLICY, type SandboxState } from '@dormice/shared';
import { describe, expect, it, vi } from 'vitest';
import { MemStore } from './archive/mem-store';
import { objectKey } from './archive/store';
import { type Db, migrateDb, openDb } from './db/db';
import {
  createSandbox,
  findByName,
  overwriteState,
  setArchivePending,
  transition,
} from './db/ledger';
import type { SandboxRow } from './db/schema';
import { WatcherTable } from './e2b/watcher-table';
import { FakeExecutor } from './executor/fake';
import { KeyedQueue } from './keyed-queue';
import { reconcile } from './reconciler';

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));

const NONE = {
  repairedStates: 0,
  deletedRows: 0,
  destroyedOrphans: 0,
  removedDisks: 0,
  archivedSwept: 0,
  removedShells: 0,
  suspects: [],
  failures: [],
};

function setup() {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  return { db, executor: new FakeExecutor(), locks: new KeyedQueue() };
}

/**
 * A healthy sandbox: container running, row active. Drift is then staged by
 * calling the executor or the ledger directly — exactly the one-sided moves
 * a crash between "reality first" and "ledger second" leaves behind.
 */
async function seed(
  db: Db,
  executor: FakeExecutor,
  name: string,
): Promise<SandboxRow> {
  const id = randomUUID();
  await executor.create(id);
  return createSandbox(db, {
    id,
    name,
    nodeId: 'node-test',
    policy: DEFAULT_LIFECYCLE_POLICY,
  });
}

describe('startup reconcile', () => {
  it('touches nothing when ledger and reality agree', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    expect(await reconcile(db, executor, locks)).toEqual(NONE);
    expect(findByName(db, 'alice')?.state).toBe('active');
    expect(executor.stateOf(row.id)).toBe('running');
  });

  it('records a freeze the ledger missed', async () => {
    const { db, executor, locks } = setup();
    // Crash between executor.freeze() and transition(): reality moved alone.
    const row = await seed(db, executor, 'alice');
    await executor.freeze(row.id);

    const result = await reconcile(db, executor, locks);
    expect(result).toEqual({ ...NONE, repairedStates: 1 });
    expect(findByName(db, 'alice')?.state).toBe('frozen');
  });

  it('records how a container died when it stopped on its own', async () => {
    const { db, executor, locks } = setup();
    // Two deaths the daemon never ordered: the kernel's OOM killer, and
    // the pids cgroup taking down gVisor's sentry (exit 2, no OOM flag —
    // the signature measured on the test machine 2026-09-08).
    const oom = await seed(db, executor, 'alice');
    executor.crashContainer(oom.id, {
      exitCode: 137,
      oomKilled: true,
      runtimeDied: false,
    });
    const pids = await seed(db, executor, 'bob');
    executor.crashContainer(pids.id, {
      exitCode: 2,
      oomKilled: false,
      runtimeDied: true,
    });

    const result = await reconcile(db, executor, locks);
    expect(result).toEqual({ ...NONE, repairedStates: 2 });
    // The verdict lands on the row as lastExit — the wire's copy of the
    // death, for the client whose stream just ended in EOF.
    expect(findByName(db, 'alice')).toMatchObject({
      state: 'stopped',
      lastExitCode: 137,
      lastExitCause: 'oom-killed',
    });
    expect(findByName(db, 'bob')).toMatchObject({
      state: 'stopped',
      lastExitCode: 2,
      lastExitCause: 'runtime-died',
    });
    expect(findByName(db, 'alice')?.lastExitAt).toMatch(/^\d{4}-/);
  });

  it('a stopped shell revived under the slot is left alone — the wake is the fresher observer', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    executor.crashContainer(row.id, {
      exitCode: 137,
      oomKilled: true,
      runtimeDied: false,
    });
    // Between this pass's snapshot and its repair, an acquire took the slot,
    // recorded the death and cold-started the shell. Staged by reviving the
    // container before reconcile runs while the ledger already reads active
    // again — the state the snapshot decided on. The repair must re-read
    // reality inside the slot and see a live shell, not stamp a second
    // death over a running sandbox.
    const stale = await executor.listContainers();
    expect(stale.get(row.id)).toBe('stopped');
    await executor.start(row.id);

    const result = await reconcile(db, executor, locks);
    expect(result).toEqual(NONE);
    expect(findByName(db, 'alice')).toMatchObject({
      state: 'active',
      lastExitAt: null,
    });
  });

  it('a stop the daemon ordered itself is recorded as a stop, never as a death', async () => {
    const { db, executor, locks } = setup();
    // Crash between executor.stop() and transition(): our own kill, which
    // took the shell with it — no exited container is left to be read as
    // a death the daemon did not order.
    const row = await seed(db, executor, 'alice');
    await executor.freeze(row.id);
    transition(db, row.id, 'frozen');
    await executor.stop(row.id);

    expect(await reconcile(db, executor, locks)).toEqual({
      ...NONE,
      repairedStates: 1,
    });
    expect(findByName(db, 'alice')).toMatchObject({
      state: 'stopped',
      lastExitAt: null,
      lastExitCode: null,
      lastExitCause: null,
    });
  });

  it('repairs across rungs and drops ownership when reality is stopped', async () => {
    const { db, executor, locks } = setup();
    // Ledger says active, container is fully stopped — a two-rung gap that
    // transition() would reject. The reconciler records facts, not moves.
    const row = await seed(db, executor, 'alice');
    const watchers = new WatcherTable();
    await watchers.create({
      executor,
      sandboxId: row.id,
      path: '/home/user',
      recursive: false,
    });
    await executor.freeze(row.id);
    await executor.stop(row.id);

    const result = await reconcile(db, executor, locks, { watchers });
    expect(result).toEqual({ ...NONE, repairedStates: 1 });
    expect(findByName(db, 'alice')?.state).toBe('stopped');
    expect(watchers.count(row.id)).toBe(0);
  });

  it('keeps the row of a pruned container: the disk is the sandbox', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    // The container object is removed behind the daemon's back (a routine
    // `docker container prune` does this to every exited container) while
    // the disk — the sandbox's actual data — stays.
    executor.vanishContainer(row.id);

    const result = await reconcile(db, executor, locks);
    // Not a death: the sandbox is recorded as stopped, its row keeps the
    // name, and the next acquire rebuilds the container from the disk.
    expect(result).toEqual({ ...NONE, repairedStates: 1 });
    expect(findByName(db, 'alice')?.state).toBe('stopped');
    expect(await executor.listDisks()).toContain(row.id);
  });

  it('deletes the row only when container and disk are both gone', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    // The end state of a release that crashed after the executor's work but
    // before the ledger's delete: nothing of the sandbox physically remains.
    executor.vanishContainer(row.id);
    await executor.removeDisk(row.id);

    const result = await reconcile(db, executor, locks);
    expect(result).toEqual({ ...NONE, deletedRows: 1 });
    expect(findByName(db, 'alice')).toBeUndefined();
  });

  it('destroys a container no row points at', async () => {
    const { db, executor, locks } = setup();
    // Crash between executor.create() and createSandbox(): a container was
    // born but never entered the ledger, so no name can ever reach it.
    await executor.create('orphan');

    const result = await reconcile(db, executor, locks);
    expect(result).toEqual({ ...NONE, destroyedOrphans: 1 });
    expect(executor.stateOf('orphan')).toBeUndefined();
  });

  it('sweeps the stale local copy of an archived row', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    // A crash between the archive's ledger write and its local cleanup:
    // the transition to archived IS the upload confirmation, so whatever is
    // still here is a stale copy — the sweep resumes the interrupted job.
    // The copy here is a whole one, the exited shell a death left beside
    // the disk.
    executor.crashContainer(row.id, {
      exitCode: 137,
      oomKilled: true,
      runtimeDied: false,
    });
    transition(db, row.id, 'frozen');
    transition(db, row.id, 'stopped');
    transition(db, row.id, 'archived');

    expect(await reconcile(db, executor, locks)).toEqual({
      ...NONE,
      archivedSwept: 1,
    });
    expect(findByName(db, 'alice')?.state).toBe('archived');
    expect(executor.stateOf(row.id)).toBeUndefined();
    expect(await executor.listDisks()).not.toContain(row.id);
  });

  it('sweeps an archived row whose container is gone but disk remains', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    // stop() took the shell: the disk is all the interrupted cleanup left.
    await executor.freeze(row.id);
    await executor.stop(row.id);
    transition(db, row.id, 'frozen');
    transition(db, row.id, 'stopped');
    transition(db, row.id, 'archived');

    expect(await reconcile(db, executor, locks)).toEqual({
      ...NONE,
      archivedSwept: 1,
    });
    expect(findByName(db, 'alice')?.state).toBe('archived');
    expect(await executor.listDisks()).not.toContain(row.id);
  });

  it('leaves a fully-archived row alone — its body is in S3', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    await executor.freeze(row.id);
    await executor.stop(row.id);
    transition(db, row.id, 'frozen');
    transition(db, row.id, 'stopped');
    transition(db, row.id, 'archived');
    await executor.destroy(row.id);

    // Nothing local, and crucially NOT deletedRows: an archived row with no
    // local remains is the normal state, not drift.
    expect(await reconcile(db, executor, locks)).toEqual(NONE);
    expect(findByName(db, 'alice')?.state).toBe('archived');
  });

  it('reverts a restoring zombie with no live task to archived', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    // A crash mid-restore: the row says restoring, a half-extracted disk
    // exists, no container yet — and the tracker (daemon memory) is empty.
    await executor.freeze(row.id);
    await executor.stop(row.id);
    transition(db, row.id, 'frozen');
    transition(db, row.id, 'stopped');
    transition(db, row.id, 'archived');
    await executor.destroy(row.id);
    executor.plantDiskResidue(row.id);
    transition(db, row.id, 'restoring');

    const result = await reconcile(db, executor, locks);
    // The disk is the task's garbage; the S3 object is intact, so archived
    // makes the next acquire a clean retry.
    expect(result).toEqual({ ...NONE, repairedStates: 1 });
    expect(findByName(db, 'alice')?.state).toBe('archived');
    expect(await executor.listDisks()).not.toContain(row.id);
  });

  it('reverts a restoring zombie to archived beside a shell too: a shell is no proof the disk is whole', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    // An earlier attempt's start failed after dockerd had created the
    // container, and the daemon went down while the next attempt was
    // still extracting: a shell that never ran, beside half a disk. Read
    // as a finished restore, the row would turn stopped with half its
    // files, and the scanner would then archive that half over the only
    // whole copy.
    executor.crashContainer(row.id, {
      exitCode: 128,
      oomKilled: false,
      runtimeDied: false,
    });
    transition(db, row.id, 'frozen');
    transition(db, row.id, 'stopped');
    transition(db, row.id, 'archived');
    transition(db, row.id, 'restoring');

    const result = await reconcile(db, executor, locks);
    expect(result).toEqual({ ...NONE, repairedStates: 1 });
    expect(findByName(db, 'alice')?.state).toBe('archived');
    expect(executor.stateOf(row.id)).toBeUndefined();
    expect(await executor.listDisks()).not.toContain(row.id);
  });

  it('reverts a restoring zombie whose container runs to archived as well', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    // A crash between the restore's start() and its ledger write. The
    // disk may well be whole, but nothing on this host says so, and the
    // object is still in the bucket (it goes only after the ledger says
    // active): the restore runs again. The shell goes with the disk —
    // never the disk from under a live container.
    await executor.freeze(row.id);
    await executor.stop(row.id);
    transition(db, row.id, 'frozen');
    transition(db, row.id, 'stopped');
    transition(db, row.id, 'archived');
    transition(db, row.id, 'restoring');
    await executor.start(row.id);

    const result = await reconcile(db, executor, locks);
    expect(result).toEqual({ ...NONE, repairedStates: 1 });
    expect(findByName(db, 'alice')?.state).toBe('archived');
    expect(executor.stateOf(row.id)).toBeUndefined();
    expect(await executor.listDisks()).not.toContain(row.id);
    // The object is the only whole copy left; the revert must not touch it,
    // even when a store is configured and reconciliation runs again.
    const removed: string[] = [];
    const store = new MemStore();
    store.delete = async (key) => {
      removed.push(key);
    };
    await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
      archiver: { hasLiveRestore: () => false, currentStore: () => store },
    });
    expect(removed).toEqual([]);
    expect(findByName(db, 'alice')?.archivePending).toBe(false);
  });

  it('leaves a restoring row with a live task untouched', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    await executor.freeze(row.id);
    await executor.stop(row.id);
    transition(db, row.id, 'frozen');
    transition(db, row.id, 'stopped');
    transition(db, row.id, 'archived');
    await executor.destroy(row.id);
    // Mid-restore: the task has built half a disk and is still running.
    executor.plantDiskResidue(row.id);
    transition(db, row.id, 'restoring');

    const result = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
      archiver: { hasLiveRestore: () => true },
    });
    expect(result).toEqual(NONE);
    expect(findByName(db, 'alice')?.state).toBe('restoring');
    // The mid-flight disk also dodges the orphan pass: the row owns it.
    expect(await executor.listDisks()).toContain(row.id);
  });

  it('repairs every sandbox in one pass', async () => {
    const { db, executor, locks } = setup();
    const healthy = await seed(db, executor, 'healthy');
    const drifted = await seed(db, executor, 'drifted');
    const pruned = await seed(db, executor, 'pruned');
    const dead = await seed(db, executor, 'dead');
    await executor.freeze(drifted.id);
    executor.vanishContainer(pruned.id);
    executor.vanishContainer(dead.id);
    await executor.removeDisk(dead.id);
    await executor.create('orphan');

    expect(await reconcile(db, executor, locks)).toEqual({
      ...NONE,
      // drifted -> frozen, pruned -> stopped (its disk keeps it alive).
      repairedStates: 2,
      deletedRows: 1,
      destroyedOrphans: 1,
    });
    expect(findByName(db, 'healthy')?.state).toBe('active');
    expect(findByName(db, 'drifted')?.state).toBe('frozen');
    expect(findByName(db, 'pruned')?.state).toBe('stopped');
    expect(findByName(db, 'dead')).toBeUndefined();
    expect(executor.stateOf(healthy.id)).toBe('running');
    expect(executor.stateOf('orphan')).toBeUndefined();
  });
});

describe('runtime reconcile (two-strike orphans)', () => {
  it('only suspects a first-time orphan, destroys it on the second pass', async () => {
    const { db, executor, locks } = setup();
    // At runtime this container could be an acquire still in flight — its
    // row lands right after create returns. Killing it on sight would
    // sabotage the very request creating it.
    await executor.create('maybe-in-flight');

    const first = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
    });
    expect(first).toEqual({ ...NONE, suspects: ['maybe-in-flight'] });
    expect(executor.stateOf('maybe-in-flight')).toBe('running');

    // Still no row one interval later: genuinely unreachable, put it down.
    const second = await reconcile(db, executor, locks, {
      priorSuspects: new Set(first.suspects),
    });
    expect(second).toEqual({ ...NONE, destroyedOrphans: 1 });
    expect(executor.stateOf('maybe-in-flight')).toBeUndefined();
  });

  it('clears a suspect whose row landed in the meantime', async () => {
    const { db, executor, locks } = setup();
    await executor.create('in-flight');
    const first = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
    });
    expect(first.suspects).toEqual(['in-flight']);

    // The acquire finished: the row is in the ledger now.
    createSandbox(db, {
      id: 'in-flight',
      name: 'alice',
      nodeId: 'node-test',
      policy: DEFAULT_LIFECYCLE_POLICY,
    });

    const second = await reconcile(db, executor, locks, {
      priorSuspects: new Set(first.suspects),
    });
    expect(second).toEqual(NONE);
    expect(executor.stateOf('in-flight')).toBe('running');
    expect(findByName(db, 'alice')?.state).toBe('active');
  });

  it('still repairs and buries on every runtime pass, not only at boot', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    executor.vanishContainer(row.id);
    await executor.removeDisk(row.id);

    const result = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
    });
    expect(result).toEqual({ ...NONE, deletedRows: 1 });
    expect(findByName(db, 'alice')).toBeUndefined();
  });

  it('records a death on one pass and removes its exited shell on the next, the disk kept', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    executor.crashContainer(row.id, {
      exitCode: 137,
      oomKilled: true,
      runtimeDied: false,
    });

    // The death first: the shell is the only witness of how it died.
    const first = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
    });
    expect(first).toEqual({ ...NONE, repairedStates: 1 });
    expect(findByName(db, 'alice')).toMatchObject({
      state: 'stopped',
      lastExitCause: 'oom-killed',
    });
    expect(executor.stateOf(row.id)).toBe('stopped');

    // On record now, so the shell goes; the sandbox is its disk.
    const second = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
    });
    expect(second).toEqual({ ...NONE, removedShells: 1 });
    expect(executor.stateOf(row.id)).toBeUndefined();
    expect(await executor.listDisks()).toContain(row.id);
    expect(findByName(db, 'alice')).toMatchObject({
      state: 'stopped',
      lastExitCause: 'oom-killed',
    });

    // Nothing left to do: a shell-less stopped row is healthy.
    expect(
      await reconcile(db, executor, locks, { priorSuspects: new Set() }),
    ).toEqual(NONE);
  });

  it('leaves exited shells under stopped rows to the runtime passes at startup', async () => {
    const { db, executor, locks } = setup();
    // An earlier build's stop: the row stopped, its exited shell kept.
    const row = await seed(db, executor, 'alice');
    executor.crashContainer(row.id, {
      exitCode: 137,
      oomKilled: false,
      runtimeDied: false,
    });
    transition(db, row.id, 'frozen');
    transition(db, row.id, 'stopped');

    expect(await reconcile(db, executor, locks)).toEqual(NONE);
    expect(executor.stateOf(row.id)).toBe('stopped');
    expect(
      await reconcile(db, executor, locks, { priorSuspects: new Set() }),
    ).toEqual({ ...NONE, removedShells: 1 });
    expect(executor.stateOf(row.id)).toBeUndefined();
  });

  it('skips a row whose key is busy instead of repairing from a stale view', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    // Reality drifted (paused, ledger says active)...
    await executor.freeze(row.id);
    // ...but alice's slot is held — an acquire or release is mid-operation
    // and knows more about this sandbox than our snapshot does.
    let release!: () => void;
    const holder = locks.run(
      'alice',
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const result = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
    });
    expect(result.repairedStates).toBe(0);
    expect(findByName(db, 'alice')?.state).toBe('active');

    release();
    await holder;
    // Next tick, with the key free, the repair lands.
    const next = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
    });
    expect(next).toEqual({ ...NONE, repairedStates: 1 });
    expect(findByName(db, 'alice')?.state).toBe('frozen');
  });
});

describe('disk reconcile', () => {
  it('leaves the disks of living sandboxes alone', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    expect(
      await reconcile(db, executor, locks, { priorSuspects: new Set() }),
    ).toEqual(NONE);
    expect(await executor.listDisks()).toContain(row.id);
  });

  it('removes a disk nothing owns on two strikes at runtime', async () => {
    const { db, executor, locks } = setup();
    // Crash between provisioning the disk and creating the container.
    executor.plantDiskResidue('half-created');

    const first = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
    });
    expect(first).toEqual({ ...NONE, suspects: ['half-created'] });
    expect(await executor.listDisks()).toContain('half-created');

    const second = await reconcile(db, executor, locks, {
      priorSuspects: new Set(first.suspects),
    });
    expect(second).toEqual({ ...NONE, removedDisks: 1 });
    expect(await executor.listDisks()).not.toContain('half-created');
  });

  it('removes unowned disks immediately at startup', async () => {
    const { db, executor, locks } = setup();
    executor.plantDiskResidue('leftover');
    expect(await reconcile(db, executor, locks)).toEqual({
      ...NONE,
      removedDisks: 1,
    });
    expect(await executor.listDisks()).not.toContain('leftover');
  });

  it('protects the disk of a suspected orphan container', async () => {
    const { db, executor, locks } = setup();
    // An acquire possibly still in flight: container and disk, no row yet.
    await executor.create('maybe-in-flight');

    const first = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
    });
    // Suspected once, as a container — not doubly as its disk.
    expect(first.suspects).toEqual(['maybe-in-flight']);
    expect(await executor.listDisks()).toContain('maybe-in-flight');

    // Second strike: destroy takes container and disk down together.
    const second = await reconcile(db, executor, locks, {
      priorSuspects: new Set(first.suspects),
    });
    expect(second).toEqual({ ...NONE, destroyedOrphans: 1 });
    expect(await executor.listDisks()).not.toContain('maybe-in-flight');
  });
});

// RULES/协议.md「对账真值表」: a runtime reconcile pass over ledger state ×
// container shape × disk, one cell per row. The table is the spec — this
// pins every cell so a change to reconciler.ts either matches it or shows
// up here first. Healthy cells must come out as NONE: the reconciler
// touches nothing that already agrees.
type Shell = 'running' | 'paused' | 'stopped' | 'absent';

interface Cell {
  ledger: SandboxState;
  shell: Shell;
  disk: boolean;
  after: {
    /** null = the row is deleted and the name is free again. */
    ledger: SandboxState | null;
    shell: Shell;
    disk: boolean;
    /** The pass records a death on the row (lastExit, cause oom-killed). */
    death?: boolean;
    counts?: Partial<
      Pick<
        typeof NONE,
        'repairedStates' | 'deletedRows' | 'removedShells' | 'archivedSwept'
      >
    >;
  };
}

const CELLS: readonly Cell[] = [
  // active
  {
    ledger: 'active',
    shell: 'running',
    disk: true,
    after: { ledger: 'active', shell: 'running', disk: true },
  },
  // A live shell with no disk is still healthy: the check never looks at
  // the disk while the container is alive (hole 5 in the section).
  {
    ledger: 'active',
    shell: 'running',
    disk: false,
    after: { ledger: 'active', shell: 'running', disk: false },
  },
  {
    ledger: 'active',
    shell: 'paused',
    disk: true,
    after: {
      ledger: 'frozen',
      shell: 'paused',
      disk: true,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'active',
    shell: 'paused',
    disk: false,
    after: {
      ledger: 'frozen',
      shell: 'paused',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  // A death the daemon did not order: state and cause recorded on the row,
  // the exited shell left for the next pass to remove.
  {
    ledger: 'active',
    shell: 'stopped',
    disk: true,
    after: {
      ledger: 'stopped',
      shell: 'stopped',
      disk: true,
      death: true,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'active',
    shell: 'stopped',
    disk: false,
    after: {
      ledger: 'stopped',
      shell: 'stopped',
      disk: false,
      death: true,
      counts: { repairedStates: 1 },
    },
  },
  // Shell gone, disk kept: stopped, never deleted — the disk is the sandbox.
  {
    ledger: 'active',
    shell: 'absent',
    disk: true,
    after: {
      ledger: 'stopped',
      shell: 'absent',
      disk: true,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'active',
    shell: 'absent',
    disk: false,
    after: {
      ledger: null,
      shell: 'absent',
      disk: false,
      counts: { deletedRows: 1 },
    },
  },
  // frozen
  {
    ledger: 'frozen',
    shell: 'running',
    disk: true,
    after: {
      ledger: 'active',
      shell: 'running',
      disk: true,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'frozen',
    shell: 'running',
    disk: false,
    after: {
      ledger: 'active',
      shell: 'running',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'frozen',
    shell: 'paused',
    disk: true,
    after: { ledger: 'frozen', shell: 'paused', disk: true },
  },
  {
    ledger: 'frozen',
    shell: 'paused',
    disk: false,
    after: { ledger: 'frozen', shell: 'paused', disk: false },
  },
  {
    ledger: 'frozen',
    shell: 'stopped',
    disk: true,
    after: {
      ledger: 'stopped',
      shell: 'stopped',
      disk: true,
      death: true,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'frozen',
    shell: 'stopped',
    disk: false,
    after: {
      ledger: 'stopped',
      shell: 'stopped',
      disk: false,
      death: true,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'frozen',
    shell: 'absent',
    disk: true,
    after: {
      ledger: 'stopped',
      shell: 'absent',
      disk: true,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'frozen',
    shell: 'absent',
    disk: false,
    after: {
      ledger: null,
      shell: 'absent',
      disk: false,
      counts: { deletedRows: 1 },
    },
  },
  // stopped
  {
    ledger: 'stopped',
    shell: 'running',
    disk: true,
    after: {
      ledger: 'active',
      shell: 'running',
      disk: true,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'stopped',
    shell: 'running',
    disk: false,
    after: {
      ledger: 'active',
      shell: 'running',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'stopped',
    shell: 'paused',
    disk: true,
    after: {
      ledger: 'frozen',
      shell: 'paused',
      disk: true,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'stopped',
    shell: 'paused',
    disk: false,
    after: {
      ledger: 'frozen',
      shell: 'paused',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  // An exited shell under a stopped row is removed at runtime; the disk stays.
  {
    ledger: 'stopped',
    shell: 'stopped',
    disk: true,
    after: {
      ledger: 'stopped',
      shell: 'absent',
      disk: true,
      counts: { removedShells: 1 },
    },
  },
  {
    ledger: 'stopped',
    shell: 'stopped',
    disk: false,
    after: {
      ledger: 'stopped',
      shell: 'absent',
      disk: false,
      counts: { removedShells: 1 },
    },
  },
  // A stopped sandbox normally is its disk alone: healthy.
  {
    ledger: 'stopped',
    shell: 'absent',
    disk: true,
    after: { ledger: 'stopped', shell: 'absent', disk: true },
  },
  {
    ledger: 'stopped',
    shell: 'absent',
    disk: false,
    after: {
      ledger: null,
      shell: 'absent',
      disk: false,
      counts: { deletedRows: 1 },
    },
  },
  // archived: the row claims S3; anything local is an interrupted cleanup.
  {
    ledger: 'archived',
    shell: 'running',
    disk: true,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { archivedSwept: 1 },
    },
  },
  {
    ledger: 'archived',
    shell: 'running',
    disk: false,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { archivedSwept: 1 },
    },
  },
  {
    ledger: 'archived',
    shell: 'paused',
    disk: true,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { archivedSwept: 1 },
    },
  },
  {
    ledger: 'archived',
    shell: 'paused',
    disk: false,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { archivedSwept: 1 },
    },
  },
  {
    ledger: 'archived',
    shell: 'stopped',
    disk: true,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { archivedSwept: 1 },
    },
  },
  {
    ledger: 'archived',
    shell: 'stopped',
    disk: false,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { archivedSwept: 1 },
    },
  },
  {
    ledger: 'archived',
    shell: 'absent',
    disk: true,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { archivedSwept: 1 },
    },
  },
  // Fully archived: nothing local is the normal state, not drift.
  {
    ledger: 'archived',
    shell: 'absent',
    disk: false,
    after: { ledger: 'archived', shell: 'absent', disk: false },
  },
  // restoring with no live restore task is a crash zombie: revert to
  // archived, whatever is local goes (the S3 object is the whole copy).
  {
    ledger: 'restoring',
    shell: 'running',
    disk: true,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'restoring',
    shell: 'running',
    disk: false,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'restoring',
    shell: 'paused',
    disk: true,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'restoring',
    shell: 'paused',
    disk: false,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'restoring',
    shell: 'stopped',
    disk: true,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'restoring',
    shell: 'stopped',
    disk: false,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'restoring',
    shell: 'absent',
    disk: true,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
  {
    ledger: 'restoring',
    shell: 'absent',
    disk: false,
    after: {
      ledger: 'archived',
      shell: 'absent',
      disk: false,
      counts: { repairedStates: 1 },
    },
  },
];

describe('truth table: ledger × container × disk (RULES/协议.md「对账真值表」)', () => {
  it('covers all five ledger states × four shell shapes × two disk states', () => {
    const keys = CELLS.map((c) => `${c.ledger} × ${c.shell} × ${c.disk}`);
    expect(keys).toHaveLength(5 * 4 * 2);
    // 40 distinct cells drawn from a 40-cell space: all of it, none twice.
    expect(new Set(keys).size).toBe(5 * 4 * 2);
  });

  for (const cell of CELLS) {
    const title = `${cell.ledger} × ${cell.shell} × ${cell.disk ? 'disk' : 'no disk'}`;
    it(title, async () => {
      const { db, executor, locks } = setup();
      const row = await seed(db, executor, 'alice');
      // Stage the cell: the ledger directly (the reconciler's own write,
      // bypassing the planned-move table), reality through the executor.
      overwriteState(db, row.id, cell.ledger);
      if (cell.shell === 'paused') await executor.freeze(row.id);
      if (cell.shell === 'stopped') {
        executor.crashContainer(row.id, {
          exitCode: 137,
          oomKilled: true,
          runtimeDied: false,
        });
      }
      if (cell.shell === 'absent') executor.vanishContainer(row.id);
      if (!cell.disk) await executor.removeDisk(row.id);

      const result = await reconcile(db, executor, locks, {
        priorSuspects: new Set(),
      });

      expect(result).toEqual({ ...NONE, ...cell.after.counts });
      const after = findByName(db, 'alice');
      if (cell.after.ledger === null) {
        expect(after).toBeUndefined();
      } else {
        expect(after?.state).toBe(cell.after.ledger);
        // lastExit is written exactly when the pass records a death.
        expect(after?.lastExitCause ?? null).toBe(
          cell.after.death ? 'oom-killed' : null,
        );
      }
      expect(executor.stateOf(row.id) ?? 'absent').toBe(cell.after.shell);
      expect((await executor.listDisks()).includes(row.id)).toBe(
        cell.after.disk,
      );
    });
  }
});

describe('the archivePending crash windows at reconcile', () => {
  it('resumes an interrupted archive cleanup: deletes the uploaded object and clears the flag', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    // Crash between the upload and the ledger's confirmation: the stop
    // happened, the upload may have landed, the row still carries pending.
    await executor.freeze(row.id);
    await executor.stop(row.id);
    overwriteState(db, row.id, 'stopped');
    setArchivePending(db, row.id, true);
    const store = new MemStore();
    const del = vi.spyOn(store, 'delete');

    const result = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
      archiver: { hasLiveRestore: () => false, currentStore: () => store },
    });
    // A cleanup, not a row repair: the stopped row with its disk is the
    // normal shape.
    expect(result).toEqual(NONE);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith(objectKey(row.id));
    expect(findByName(db, 'alice')).toMatchObject({
      state: 'stopped',
      archivePending: false,
    });
  });

  it('keeps the row and reports the deferral when the local disk is gone (hole 4)', async () => {
    const { db, executor, locks } = setup();
    const row = await seed(db, executor, 'alice');
    // No local copy to trust: the remote object must not be deleted, and
    // the row stays pinned rather than deleted with its name released.
    await executor.freeze(row.id);
    await executor.stop(row.id);
    await executor.removeDisk(row.id);
    overwriteState(db, row.id, 'stopped');
    setArchivePending(db, row.id, true);

    const result = await reconcile(db, executor, locks, {
      priorSuspects: new Set(),
    });
    expect(result.failures).toEqual([
      {
        sandboxId: row.id,
        message: expect.stringContaining(
          `archive cleanup deferred: no local disk for ${row.id}`,
        ),
      },
    ]);
    expect(result.deletedRows).toBe(0);
    expect(findByName(db, 'alice')).toMatchObject({
      state: 'stopped',
      archivePending: true,
    });
  });
});
