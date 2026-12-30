import type { SandboxState } from '@dormice/shared';
import type { ContainerState } from './executor/executor';

/**
 * The identity check between "this ledger" and "this reality", run once at
 * boot before the first reconcile. Reconciliation trusts that the ledger it
 * reads and the reality it observes belong together, and destroys whatever
 * the ledger disowns — so the two mistakes that break the pairing itself
 * must refuse the boot instead of reconciling. Both are judged by which
 * sandboxes, not by how many:
 *
 * - No row claims a sandbox on this machine, and sandboxes are here that
 *   no row knows. That is almost never a fresh install. It is a daemon
 *   started in the wrong directory (a relative DORMICE_DB_PATH opened a
 *   brand-new ledger) or with the wrong executor. Reconciling would
 *   destroy every sandbox on the machine as an orphan — user data
 *   physically erased by one operations typo.
 * - Rows claim sandboxes on this machine, and the disk of not one of
 *   them is here: the daemon cannot see the sandboxes it owns — wrong
 *   DORMICE_DATA_DIR, a data disk not mounted, wrong machine, another
 *   fleet's ledger. Reconciling would erase those rows, and the next
 *   correctly-configured boot would then destroy the real sandboxes as
 *   orphans. The fake executor is exempt — its reality lives in memory
 *   and is legitimately empty on every boot.
 *
 * A row claims this machine unless it is archived or restoring: those
 * claim S3, and a ledger of nothing but archived sandboxes legitimately
 * faces an empty machine — or one holding what a restore cut short left
 * of them, which the reconciler clears.
 *
 * The disk is what is asked for, because the disk is the sandbox: every
 * row that claims this machine has one — short of a destroy cut between
 * its disk and its row — and a stopped sandbox has nothing else (stop
 * removes the shell). Until 2026-11-19 this asked whether anything at
 * all was here, and on a data directory with no disks in it one running
 * sandbox's shell was reality enough to pass: the reconcile that
 * followed deleted the row of every stopped sandbox, and the next boot,
 * on the right directory, removed their disks as orphans (found by
 * review, on the stand-in executor: three stopped sandboxes gone in two
 * boots).
 *
 * - Two populated sides still have to agree on an identity. A ledger
 *   consisting entirely of archived or restoring rows may face its own
 *   interrupted cleanup, even when no row requires a local disk.
 *
 * Returns the refusal message, or null when the pairing looks sane.
 */
export function startupGuard(input: {
  rows: readonly { id: string; state: SandboxState }[];
  containers: ReadonlyMap<string, ContainerState>;
  disks: readonly string[];
  executor: 'fake' | 'docker';
}): string | null {
  const { rows, containers, disks, executor } = input;

  const found = new Set([...containers.keys(), ...disks]);
  const claimed = rows.filter(
    (row) => row.state !== 'archived' && row.state !== 'restoring',
  );
  const known = new Set(rows.map((row) => row.id));
  const strangers = [...found].filter((id) => !known.has(id));

  if (claimed.length === 0 && strangers.length > 0) {
    const preview = strangers.slice(0, 3).join(', ');
    return (
      `refusing to start: the ledger claims no sandbox on this machine, but ${strangers.length} it does not know exist here (${preview}${strangers.length > 3 ? ', …' : ''}). ` +
      'That usually means the wrong DORMICE_DB_PATH or DORMICE_EXECUTOR — reconciling would destroy every one of these sandboxes as an orphan. ' +
      'Point the daemon at the ledger that owns them; if they are truly abandoned, remove them yourself first ' +
      '(docker ps -a --filter label=dormice.sandbox; docker rm -f <ids>; delete their images under <DORMICE_DATA_DIR>/disks).'
    );
  }

  const here = new Set(disks);
  if (
    executor === 'docker' &&
    claimed.length > 0 &&
    !claimed.some((row) => here.has(row.id))
  ) {
    return (
      `refusing to start: the ledger knows ${claimed.length} sandbox(es) on this machine, and the disk of not one of them is here (${disks.length} disk(s) are, under DORMICE_DATA_DIR) — this daemon cannot see the sandboxes it owns. ` +
      'That usually means the wrong DORMICE_DATA_DIR, a data disk that is not mounted, or the wrong machine. Starting anyway would erase the ledger and leave the real sandboxes to be destroyed as orphans later.'
    );
  }

  if (found.size > 0) {
    if (claimed.length === 0) {
      // Only known residue is recoverable. Do not sweep an unrelated
      // fleet merely because one old restore also left a disk behind.
      if (strangers.length > 0) {
        return 'refusing to start: local resources do not belong to the archived or restoring sandboxes in this ledger. Check DORMICE_DB_PATH and DORMICE_DATA_DIR before reconciliation.';
      }
    } else if (!claimed.some((row) => found.has(row.id))) {
      return 'refusing to start: no local sandbox ID in the ledger matches a container or disk on this host. Check DORMICE_DB_PATH, DORMICE_DATA_DIR and the Docker socket before reconciliation.';
    }
  }
  return null;
}
