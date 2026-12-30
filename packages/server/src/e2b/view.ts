import type { SandboxRow } from '../db/schema';

export type E2bState = 'running' | 'paused' | 'dead';

/**
 * The single arbiter of what the E2B surface says about a sandbox.
 *
 * It reports the LOGICAL state, never the physical one: a sandbox the idle
 * scanner froze behind the caller's back is still `running` here — passive
 * freezing is Dormice's implementation detail (50ms wake, invisible to the
 * caller), and protocol-wise the sandbox is alive until its deadline says
 * otherwise. `paused` is reserved for what E2B means by it: an explicit
 * pause, or an expired deadline whose action is pause. An expired kill-type
 * deadline reports `dead` — the sandbox is protocol-gone the moment the
 * deadline passes; the scanner's physical teardown follows on its own beat
 * (scanner.ts dueDeadline, which asks this function and nothing else).
 *
 * The explicit pause is judged first: a paused sandbox is not ended by
 * its timeout. The deadline is the running sandbox's — E2B ends what runs
 * at it, and what pause() put away stays until it is killed or connected
 * to. Judged the other way round, a sandbox created with the SDK's
 * defaults (five minutes, kill) and then paused was destroyed, disk and
 * all, five minutes after its creation: `pause()` followed by `connect()`
 * the next morning found nothing (found by review, 2026-11-17). The
 * pause takes the deadline off the row as well, and so does its lifting
 * (ledger.ts setPausedByUser); a paused row that carries one all the
 * same was paused by an older build, and reads paused here.
 */
export function e2bView(
  row: Pick<SandboxRow, 'deadlineAt' | 'onDeadline' | 'pausedByUser'>,
  now: Date,
): E2bState {
  if (row.pausedByUser) return 'paused';
  if (row.deadlineAt !== null && Date.parse(row.deadlineAt) <= now.getTime()) {
    return row.onDeadline === 'pause' ? 'paused' : 'dead';
  }
  return 'running';
}
