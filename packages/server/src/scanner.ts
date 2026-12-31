import type { Archiver } from './archive/archiver';
import type { Db } from './db/db';
import { findById, listSandboxes } from './db/ledger';
import type { SandboxRow } from './db/schema';
import { readDraining } from './db/settings';
import { e2bView } from './e2b/view';
import type { WatcherTable } from './e2b/watcher-table';
import { hasExecHeartbeat } from './exec-heartbeat';
import type { Executor } from './executor/executor';
import type { KeyedQueue } from './keyed-queue';
import { destroySandbox, freezeSandbox, stopSandbox } from './lifecycle';

export interface ScanResult {
  frozen: number;
  stopped: number;
  /** Disks shipped to S3 and freed locally this sweep. */
  archived: number;
  /** E2B deadlines whose action was kill, enforced this sweep: sandbox destroyed. */
  expiredKilled: number;
  /** Sandboxes whose transition failed this sweep; the caller logs them. */
  failures: Array<{ sandboxId: string; message: string }>;
}

/**
 * The E2B deadline rule. Unlike the idle rules it is an absolute clock —
 * E2B kills a sandbox at its deadline even mid-command; activity does not
 * extend it, only create/connect/setTimeout do. What the deadline has made
 * of a sandbox is e2bView's to say, and the physical move follows it: a
 * sandbox the wire calls dead is destroyed, from any state (destroy
 * handles them all); one it calls paused is frozen while it is still
 * active — colder states already satisfy it, and a filesystem-only pause
 * must also stop an already-frozen shell. A sandbox its user paused is
 * never dead by a deadline (view.ts has what reading the deadline here a
 * second time, the other way round, cost).
 */
function dueDeadline(
  row: SandboxRow,
  now: Date,
): 'kill' | 'pause' | 'stop' | null {
  if (row.state === 'restoring') {
    // A kill mid-restore would race the restore task over the half-built
    // disk. Deferred one sweep: the task's finish makes the row active (or
    // archived on failure) and the kill then lands clean — meanwhile the
    // logical view already reports the expired deadline as dead.
    return null;
  }
  const view = e2bView(row, now);
  if (view === 'dead') return 'kill';
  if (view !== 'paused') return null;
  if (!row.pausedByUser && !row.autoPauseMemory) {
    // A filesystem-only pause lets the memory go too: stop, not freeze.
    return row.state === 'active' || row.state === 'frozen' ? 'stop' : null;
  }
  return row.state === 'active' ? 'pause' : null;
}

/**
 * Which one-rung-colder move a row is due for, if any. One rung per sweep,
 * mirroring ALLOWED_TRANSITIONS — a long-dead sandbox freezes on this sweep
 * and stops on the next; nothing ever skips a state.
 */
function dueTransition(
  row: SandboxRow,
  now: Date,
): 'freeze' | 'stop' | 'archive' | null {
  const idleSeconds = (now.getTime() - Date.parse(row.lastActiveAt)) / 1000;
  if (row.state === 'active' && idleSeconds >= row.freezeAfterSeconds) {
    return 'freeze';
  }
  if (
    row.state === 'frozen' &&
    row.stopAfterSeconds !== null &&
    idleSeconds >= row.stopAfterSeconds
  ) {
    // The null check is load-bearing: in JS, `idle >= null` reads null as 0
    // and would stop every never-stop sandbox on its first frozen sweep.
    return 'stop';
  }
  if (
    row.state === 'stopped' &&
    row.archiveAfterSeconds !== null &&
    idleSeconds >= row.archiveAfterSeconds
  ) {
    // Same load-bearing null check as stop's.
    return 'archive';
  }
  return null;
}

/**
 * One sweep of the idle scanner: measures every sandbox's idle time from
 * lastActiveAt against its own policy and moves it one rung colder when a
 * threshold has passed.
 *
 * `now` is injected so tests can travel in time instead of sleeping.
 *
 * Every move happens inside the sandbox's per-key queue slot, after
 * re-reading the row there: a freeze holds the executor for up to 45s of
 * memory.reclaim, and without the slot an acquire on the same key would
 * slip into that gap, answer "ready", and leave the caller holding a paused
 * sandbox. A key that is already busy is skipped — whatever is running
 * there has fresher knowledge than this sweep's snapshot — and the re-read
 * catches rows that were destroyed or woken between the snapshot and the
 * slot.
 *
 * The production heartbeat schedules cooling separately from the slow
 * archive loop. scanOnce keeps the one-snapshot API for manual sweeps.
 *
 * One sandbox's failure must not punish the rest: a vanished container (a
 * gVisor box exits whole on OOM) would otherwise block every row behind it
 * on every sweep, and cooling — the product's core promise — would silently
 * stall. Failures are collected per row and reported in the result; the
 * ledger is only written after reality moved, so a failed row was not
 * recorded as changed and stays visible to reconciliation.
 */
export async function scanOnce(
  db: Db,
  executor: Executor,
  locks: KeyedQueue,
  now: Date,
  archiver?: Archiver,
  watchers?: WatcherTable,
  onProgress?: () => void,
): Promise<ScanResult> {
  const rows = listSandboxes(db);
  const result = await coolOnce(
    db,
    executor,
    locks,
    now,
    archiver,
    watchers,
    onProgress,
    rows,
  );
  if (archiver) {
    const archived = await archiveOnce(
      db,
      locks,
      () => now,
      archiver,
      onProgress,
      rows,
    );
    result.archived = archived.archived;
    result.failures.push(...archived.failures);
  }
  return result;
}

/** Enforce deadlines and run idle freezes and stops. Never waits for an upload. */
export async function coolOnce(
  db: Db,
  executor: Executor,
  locks: KeyedQueue,
  now: Date,
  archiver?: Archiver,
  watchers?: WatcherTable,
  onProgress?: () => void,
  rows = listSandboxes(db),
): Promise<ScanResult> {
  const result: ScanResult = {
    frozen: 0,
    stopped: 0,
    archived: 0,
    expiredKilled: 0,
    failures: [],
  };
  // Maintenance window: while the node drains, every shell it holds is
  // due 'stop' — the operator is waiting for a quiesced host to reboot or
  // upgrade. Read once to skip the sweep's rows, and again inside each
  // slot: the flag can flip (bundle applied) at any moment, and leaving
  // maintenance must win over a stale snapshot.
  const draining = readDraining(db);
  for (const row of rows) {
    onProgress?.();
    const due = dueTransition(row, now);
    const drainDue =
      draining && (row.state === 'active' || row.state === 'frozen');
    if (
      dueDeadline(row, now) === null &&
      !drainDue &&
      (due === null || due === 'archive')
    ) {
      continue;
    }
    try {
      await locks.tryRun(row.name, async () => {
        const fresh = findById(db, row.id);
        if (!fresh) {
          return; // Released since the sweep's snapshot.
        }
        // The deadline outranks idle cooling: a row due for both dies (or
        // parks) by its deadline, not one rung colder.
        const deadline = dueDeadline(fresh, now);
        if (deadline === 'kill') {
          await destroySandbox(
            db,
            executor,
            fresh.id,
            archiver?.currentStore() ?? null,
            watchers,
          );
          result.expiredKilled += 1;
          return;
        }
        // The maintenance window outranks idle cooling and a deadline
        // pause: a shell still holding memory or processes goes all the way
        // to stopped, on the deadline 'stop' arm's path (the executor's
        // stop wants the container paused, hence freeze first). A row mid-
        // restore is left alone — it becomes active (or archived) and the
        // next sweep stops it. An exec heartbeat does not hold it back: the
        // operator asked for a quiet node, and the disk survives the stop.
        if (readDraining(db)) {
          if (fresh.state === 'active' || fresh.state === 'frozen') {
            if (fresh.state === 'active')
              await freezeSandbox(db, executor, fresh.id);
            await stopSandbox(db, executor, fresh.id, watchers);
            result.stopped += 1;
          }
          return;
        }
        if (deadline === 'stop') {
          if (fresh.state === 'active')
            await freezeSandbox(db, executor, fresh.id);
          await stopSandbox(db, executor, fresh.id, watchers);
          result.stopped += 1;
          return;
        }
        if (deadline === 'pause') {
          await freezeSandbox(db, executor, fresh.id);
          result.frozen += 1;
          return;
        }
        const freshDue = dueTransition(fresh, now);
        if (freshDue === 'freeze' && !hasExecHeartbeat(db, fresh.id)) {
          await freezeSandbox(db, executor, fresh.id);
          result.frozen += 1;
        } else if (freshDue === 'stop') {
          await stopSandbox(db, executor, fresh.id, watchers);
          result.stopped += 1;
        }
      });
    } catch (error) {
      result.failures.push({
        sandboxId: row.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}

/** One serialized pass over stopped disks. Check deadlines with a fresh
 * clock in the slot, since an earlier upload can have taken minutes. */
export async function archiveOnce(
  db: Db,
  locks: KeyedQueue,
  clock: () => Date,
  archiver: Archiver,
  onProgress?: () => void,
  rows = listSandboxes(db),
): Promise<Pick<ScanResult, 'archived' | 'failures'>> {
  const result: Pick<ScanResult, 'archived' | 'failures'> = {
    archived: 0,
    failures: [],
  };
  const started = clock();
  for (const row of rows) {
    onProgress?.();
    if (dueTransition(row, started) !== 'archive') continue;
    if (!archiver.enabled()) break;
    try {
      await locks.tryRun(row.name, async () => {
        const fresh = findById(db, row.id);
        const now = clock();
        // An acquire, a destroy or a deadline can invalidate the snapshot.
        if (
          !fresh ||
          dueDeadline(fresh, now) !== null ||
          dueTransition(fresh, now) !== 'archive'
        ) {
          return;
        }
        // onProgress rides along: a single archive (tar + upload) can
        // legitimately outlast the watchdog's stall limit, and the archiver
        // pulses it on real progress so slow is distinguishable from stuck.
        await archiver.archive(fresh, onProgress);
        result.archived += 1;
      });
    } catch (error) {
      result.failures.push({
        sandboxId: row.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
