import type { Db } from './db/db';
import { touch } from './db/ledger';
import type { SandboxRow } from './db/schema';

/**
 * Keeps a sandbox's idle clock fresh while it is in use — an exec, a file
 * stream, an attached process stream, a proxied connection — so the
 * scanner never freezes a container that is mid-command. Half the freeze
 * threshold (never above 10s) lands at least one touch inside every scan
 * window, down to the schema's minimum freezeAfterSeconds of 1. A vanished
 * row (destroyed mid-exec) stops the timer — the exec itself will fail
 * with its own honest error; an unhandled throw inside setInterval would
 * take the daemon down instead.
 *
 * What it returns ends the use, once: the timer stops and the clock is
 * touched a last time — the use itself was the activity, so the idle
 * countdown starts when it ends, not when it started. A row released
 * meanwhile is left to the use's own result or error to tell.
 */
export function startExecHeartbeat(
  db: Db,
  row: Pick<SandboxRow, 'id' | 'freezeAfterSeconds'>,
): () => void {
  const intervalMs = Math.min((row.freezeAfterSeconds * 1000) / 2, 10_000);
  const timer = setInterval(() => {
    try {
      touch(db, row.id);
    } catch {
      clearInterval(timer);
    }
  }, intervalMs);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    try {
      touch(db, row.id);
    } catch {
      // Released mid-use.
    }
  };
}
