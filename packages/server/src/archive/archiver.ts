import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/db';
import { findById, setArchivePending, touch, transition } from '../db/ledger';
import type { SandboxRow } from '../db/schema';
import { resolveImage } from '../db/templates';
import type { WatcherTable } from '../e2b/watcher-table';
import type { Executor } from '../executor/executor';
import type { KeyedQueue } from '../keyed-queue';
import { awaken, clearArchiveCopy, refuseWhileDraining } from '../lifecycle';
import { shellSpecOf } from '../spec';
import { type ArchiveStore, objectKey } from './store';

/** What acquire reports while a sandbox is coming back from the archive. */
export interface RestoreProgress {
  phase: 'downloading' | 'extracting';
  percent: number;
}

interface RestoreEntry {
  /** Mutated in place by the running task; read through progressOf. */
  progress: RestoreProgress;
  /** Settles when the restore finishes — active on success, archived on failure. */
  done: Promise<void>;
}

export interface ArchiverDeps {
  db: Db;
  executor: Executor;
  locks: KeyedQueue;
  /**
   * Where the store comes from, asked per transfer — the ledger settings
   * can swap the S3 target at runtime (archive/ledger-store.ts), and a
   * transfer must run start to finish against the store it began with.
   * null = archiving is off right now.
   */
  store: ArchiveStoreProvider;
  /**
   * Where transfer temp files stage. No default on purpose: every
   * construction site chooses, so a unit test can never land in
   * /var/lib/dormice by omission. Production uses <DORMICE_DATA_DIR>/tmp —
   * the same filesystem as the disks (temp archives are disk-sized, and
   * /tmp may be RAM).
   */
  tmpDir: string;
  log?: (msg: string) => void;
  watchers?: WatcherTable;
}

export interface ArchiveStoreProvider {
  current(): ArchiveStore | null;
}

function clampPercent(fraction: number): number {
  return Math.max(0, Math.min(100, Math.round(fraction * 100)));
}

/**
 * Pulses onPulse while the file at filePath keeps growing — sampled, not
 * evented, because the writer (tar) offers no progress hooks and a growing
 * output file IS its progress. Only actual growth pulses: a wedged writer
 * goes silent, and the archive loop's watchdog hears exactly that. A file not
 * born yet is no growth either. stop() ends the sampling for good: a stat
 * already in flight when it is called delivers nothing — clearing the
 * interval alone let that last sample pulse after stop() whenever the
 * file had grown meanwhile (seen as a flaky test under a full parallel
 * run, 2026-09-16).
 */
export function pulseFileGrowth(
  filePath: string,
  onPulse: () => void,
  everyMs = 15_000,
): { stop(): void } {
  let lastSize = -1;
  let stopped = false;
  const timer = setInterval(() => {
    void stat(filePath).then(
      ({ size }) => {
        if (!stopped && size > lastSize) {
          lastSize = size;
          onPulse();
        }
      },
      () => {},
    );
  }, everyMs);
  // Sampling must never be what keeps the process alive.
  timer.unref();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/**
 * The archive/restore state machine: stopped -> archived (the scanner's
 * move) and archived -> restoring -> active (acquire's). The restore
 * tracker is daemon memory, like the process table — a restart empties it,
 * and the startup reconcile repairs any restoring zombies before listen,
 * so at runtime a restoring row always has a live entry here.
 *
 * Constructed unconditionally and alive for the daemon's whole life, even
 * with archiving off: the tracker must survive an S3 settings change (a
 * fresh instance would make the reconciler call a running restore a
 * zombie), so it is the store that swaps, never the Archiver.
 */
export class Archiver {
  private readonly storeProvider: ArchiveStoreProvider;
  private readonly db: Db;
  private readonly executor: Executor;
  private readonly locks: KeyedQueue;
  private readonly tmpDir: string;
  private readonly log: (msg: string) => void;
  private readonly watchers: WatcherTable | undefined;
  private readonly restores = new Map<string, RestoreEntry>();

  constructor(deps: ArchiverDeps) {
    this.db = deps.db;
    this.executor = deps.executor;
    this.locks = deps.locks;
    this.storeProvider = deps.store;
    this.tmpDir = deps.tmpDir;
    this.log = deps.log ?? (() => {});
    this.watchers = deps.watchers;
  }

  /** The one adjudication of "is archiving available", asked live. */
  enabled(): boolean {
    return this.storeProvider.current() !== null;
  }

  /**
   * The store in force right now — for one-shot object work (destroy's
   * cleanup). Transfers don't use this: they capture the store once at
   * entry and keep it for the whole task.
   */
  currentStore(): ArchiveStore | null {
    return this.storeProvider.current();
  }

  /**
   * Every transfer starts here: the store it will use start to finish. The
   * throw is a wiring guard — the scanner and every route gate on
   * enabled() first, so reaching this with archiving off is a bug, not a
   * user error.
   */
  private requireStore(): ArchiveStore {
    const store = this.storeProvider.current();
    if (!store) {
      throw new Error(
        'no archive store is configured — the caller must gate on enabled()',
      );
    }
    return store;
  }

  /**
   * Boot sweep: everything under tmpDir is a half of some interrupted
   * transfer — the crash-recovery story never depends on temp files, so
   * they are plain garbage here. Run only when archiving is on (with it
   * off, DATA_DIR may not even be writable on a dev machine); each
   * transfer mkdirs its own tmpDir, so archiving switched on at runtime
   * needs no init.
   */
  async init(): Promise<void> {
    await rm(this.tmpDir, { recursive: true, force: true });
    await mkdir(this.tmpDir, { recursive: true });
  }

  /**
   * stopped -> archived. The caller holds the key slot and has re-read the
   * row inside it; the state check here guards the destructive tail.
   *
   * The order IS the crash safety: local disk present <=> upload
   * unconfirmed => every crash before the transition simply re-archives on
   * a later sweep (put overwrites the same key). The transition is the
   * confirmation; from there the local copy is cleanup — destroy, not
   * removeDisk, because a stopped row may still own an exited container
   * (a death's, before the reconciler removed it), and "local copy freed"
   * includes the shell (the next restore then rebuilds from the
   * template's current image).
   *
   * onPulse feeds the archive loop's watchdog. A disk on a slow uplink
   * can legitimately outlast the watchdog's stall limit. Pulses carry real
   * progress only — tar's output growing, upload parts landing — so a
   * genuinely stuck transfer still goes silent and gets bitten.
   */
  async archive(row: SandboxRow, onPulse?: () => void): Promise<void> {
    if (row.state !== 'stopped') {
      throw new Error(
        `sandbox ${row.id} is ${row.state}, expected stopped — only a stopped sandbox can archive`,
      );
    }
    const store = this.requireStore();
    // Pin the target before the first await. A crash after PUT but before
    // publication leaves a local disk and a durable cleanup obligation.
    setArchivePending(this.db, row.id, true);
    const startedAt = Date.now();
    const tmp = path.join(this.tmpDir, `${row.id}.archive.tar.zst`);
    await mkdir(this.tmpDir, { recursive: true });
    try {
      const growth = onPulse ? pulseFileGrowth(tmp, onPulse) : undefined;
      try {
        await this.executor.exportDisk(row.id, tmp);
      } finally {
        growth?.stop();
      }
      await store.put(objectKey(row.id), tmp, onPulse);
      this.db.transaction(() => {
        transition(this.db, row.id, 'archived');
        setArchivePending(this.db, row.id, false);
      });
      await this.executor.destroy(row.id);
    } finally {
      await rm(tmp, { force: true });
    }
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    this.log(`archived ${row.id} (${row.name}) in ${seconds}s`);
  }

  /**
   * archived -> restoring, task fired, returns immediately — acquire's
   * non-blocking half of the protocol's restoring promise. The caller holds
   * the key slot. Calling again while a restore runs joins the same task.
   */
  beginRestore(row: SandboxRow): { progress: RestoreProgress } {
    const existing = this.restores.get(row.id);
    if (existing) return existing;
    if (row.state !== 'archived') {
      throw new Error(
        `sandbox ${row.id} is ${row.state}, expected archived — beginRestore is the move on archived rows`,
      );
    }
    // A restore ends in a started container, so it is one of the starts the
    // maintenance window refuses (lifecycle.ts). Joining a restore that is
    // already running is still allowed — above — because it is finishing a
    // start that predates the window.
    refuseWhileDraining(this.db);
    transition(this.db, row.id, 'restoring');
    this.log(`restoring ${row.id} (${row.name}) from S3`);
    // Captured here, kept for the whole task: a settings edit mid-restore
    // must not switch clients under a running download (the moving-store
    // guard in updateSettings means only credentials can change here, and
    // finishing on the credentials the task began with is the honest run).
    const store = this.requireStore();
    const progress: RestoreProgress = { phase: 'downloading', percent: 0 };
    const done = this.runRestore(row, progress, store).finally(() => {
      this.restores.delete(row.id);
    });
    // Native acquire never awaits this — a failure with no joiner must not
    // crash the daemon as an unhandled rejection. Joiners still observe the
    // rejection through the same promise.
    done.catch(() => {});
    const entry: RestoreEntry = { progress, done };
    this.restores.set(row.id, entry);
    return entry;
  }

  /** The live progress of a running restore; undefined when none runs. */
  progressOf(sandboxId: string): RestoreProgress | undefined {
    const entry = this.restores.get(sandboxId);
    return entry ? { ...entry.progress } : undefined;
  }

  /** The reconciler's question: is this restoring row a live task or a zombie? */
  hasLiveRestore(sandboxId: string): boolean {
    return this.restores.has(sandboxId);
  }

  /**
   * Blocks until the sandbox is out of the archive — the E2B surface's
   * primitive (that protocol has no restoring concept, so its verbs wait).
   * The key slot is held only to start or find the task; the wait itself
   * happens outside any lock — KeyedQueue is not reentrant, and the task's
   * own finish needs the slot.
   */
  async restoreJoin(sandboxId: string): Promise<void> {
    const row = findById(this.db, sandboxId);
    if (!row || (row.state !== 'archived' && row.state !== 'restoring')) {
      return;
    }
    const entry = await this.locks.run(row.name, async () => {
      const fresh = findById(this.db, sandboxId);
      if (fresh?.state === 'archived') {
        return this.beginRestore(fresh) as RestoreEntry;
      }
      if (fresh?.state === 'restoring') {
        return this.restores.get(sandboxId);
      }
      // Released or already woken while we queued — nothing to join.
      return undefined;
    });
    if (entry) await entry.done;
  }

  /**
   * The restore task. Runs WITHOUT the key lock through the slow middle —
   * the restoring state is the guard (acquire polls answer progress,
   * destroy answers 409, the scanner and reconciler skip) — and takes the
   * slot only for the finish. On failure everything local goes — the
   * half-built disk, and the shell of a start that failed — and the row
   * reverts to archived: the S3 object is untouched, so the next acquire
   * is a clean retry.
   */
  private async runRestore(
    row: SandboxRow,
    progress: RestoreProgress,
    store: ArchiveStore,
  ): Promise<void> {
    const { id: sandboxId, name } = row;
    const tmp = path.join(this.tmpDir, `${sandboxId}.restore.tar.zst`);
    await mkdir(this.tmpDir, { recursive: true });
    try {
      await store.get(objectKey(sandboxId), tmp, (fraction) => {
        progress.percent = clampPercent(fraction);
      });
      progress.phase = 'extracting';
      progress.percent = 0;
      await this.executor.importDisk(sandboxId, tmp, {
        // The sandbox's own recorded size, so a grown disk comes back at
        // the size it was promised — the row's diskGb is stable for the
        // whole task (expandDisk answers 409 on a restoring sandbox);
        // NULL keeps the old behavior: the executor's live default, which
        // is how an unpinned sandbox picks up a raised global quota.
        ...(row.diskGb !== null ? { diskGb: row.diskGb } : {}),
        onProgress: (fraction) => {
          progress.percent = clampPercent(fraction);
        },
      });
      await this.locks.run(name, async () => {
        const fresh = findById(this.db, sandboxId);
        if (fresh?.state !== 'restoring') {
          // Nothing legal moves a restoring row but this task; hearing
          // otherwise is a bug report. The disk just built is task-owned.
          await this.executor.removeDisk(sandboxId);
          throw new Error(
            `sandbox ${sandboxId} became ${fresh?.state ?? 'destroyed'} mid-restore — the restoring state belongs to the restore task alone`,
          );
        }
        await this.executor.start(sandboxId, {
          image: resolveImage(this.db, fresh.template),
          ...shellSpecOf(fresh),
        });
        await this.watchers?.reapDeferred(sandboxId);
        // The ledger side of every wake: without its lifting of the pause
        // mark, an autoPause-archived row would restore into a
        // logically-paused sandbox no one can reach. The pending archive
        // copy is marked in the same transaction: a crash after this point
        // leaves a durable cleanup obligation the reconciler finishes.
        this.db.transaction(() => {
          awaken(this.db, fresh);
          setArchivePending(this.db, sandboxId, true);
          touch(this.db, sandboxId);
        });
        this.log(`restored ${sandboxId} (${name}): disk back from S3, active`);
        // Keep the name slot through deletion. Otherwise a later archive
        // could overwrite this key just before the old delete arrives.
        try {
          await clearArchiveCopy(this.db, sandboxId, store);
        } catch (error) {
          this.log(
            `archive cleanup pending for ${sandboxId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      });
    } catch (err) {
      this.log(
        `restore of ${sandboxId} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      await this.locks.run(name, async () => {
        const fresh = findById(this.db, sandboxId);
        if (fresh?.state !== 'restoring') return;
        // Archived means no local copy, and until the ledger says active
        // everything local is this task's: the half-built disk, and the
        // shell a start leaves when dockerd creates the container and then
        // fails to start it. destroy, not removeDisk, as in archive() —
        // a shell kept here is the one the next attempt would start, and
        // what a daemon stopped during that attempt leaves beside half a
        // disk. Best effort: nothing local is the usual case and destroy's
        // one complaint, and what does stay is the reconciler's sweep.
        await this.executor.destroy(sandboxId).catch(() => {});
        transition(this.db, sandboxId, 'archived');
      });
      throw err;
    } finally {
      await rm(tmp, { force: true });
    }
  }
}
