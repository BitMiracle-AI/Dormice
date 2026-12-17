import type { SandboxRow } from './db/schema';
import { AliasedPathError, withAliasGuard } from './executor/executor';
import { ESCALATE, type KeyedQueue } from './keyed-queue';

/** The two halves of a use verb's wake, each run under its own slot mode. */
export interface UseSteps {
  /**
   * Under the SHARED slot: the fresh row, touched, when the sandbox is
   * awake as is (lifecycle.probeAwake); undefined when it needs a real
   * wake. Throws for the verb's refusals (unknown name, archived, ...).
   * Must change no lifecycle state — shared holders run side by side.
   */
  probe: () => Promise<SandboxRow | undefined>;
  /** Under the EXCLUSIVE slot: the full wake (wakeSandbox + touch). */
  wake: () => Promise<SandboxRow>;
}

/**
 * The slot discipline of every use verb — file reads and writes, exec's
 * wake, the proxy's dial, envd's wakes (#20). The common case, a sandbox
 * already awake, holds the name's slot SHARED: I/O no longer queues behind
 * I/O (G3: a 25.5s writeFiles held every readFile and exec of its sandbox
 * for 25.5s), while every lifecycle verb — exclusive — still waits for it
 * and it for them, so a destroy can never remove the container under an
 * in-flight write. `paths` are the normalized sandbox paths `work` touches:
 * two use verbs on one path (or a path and its ancestor) still run in
 * arrival order. A cold sandbox escalates: the old path runs whole under
 * the exclusive slot, wake and work together, and the two holds never
 * nest (the queue is not reentrant). The escalation is one queue move
 * (KeyedQueue.runEscalating, #20 r2): the exclusive claim keeps the verb's
 * original place in line. Releasing the shared slot and then queueing
 * again would let a same-path verb that arrived later write first.
 *
 * Path strings are not files (#20 r2): a symlink and its target, or two
 * hard links, are two strings naming one file, and two shared holds keyed
 * on them would overlap on it. So the shared `work` runs under the
 * executor's alias guard (withAliasGuard). A path verb named with a
 * non-canonical path refuses (AliasedPathError) before touching anything,
 * and the verb escalates exactly like a cold sandbox: the whole verb
 * re-runs under the exclusive slot, which collides with everything. Only
 * canonical paths ever hold shared, and two canonical paths naming one
 * file are the same string, so they collide. The check runs inside the
 * verb's own exec, so it costs no extra round trip. A sandbox whose paths
 * are mostly aliased (say a symlinked HOME) just loses the concurrency and
 * keeps the pre-#20 behavior.
 */
export async function runInUse<T>(
  locks: KeyedQueue,
  key: string,
  opts: { label: string; paths?: readonly string[] },
  steps: UseSteps,
  work: (row: SandboxRow) => Promise<T>,
): Promise<T> {
  return locks.runEscalating<T>(
    key,
    async () => {
      const row = await steps.probe();
      if (row === undefined) return ESCALATE;
      try {
        return await withAliasGuard(() => work(row));
      } catch (error) {
        if (error instanceof AliasedPathError) return ESCALATE;
        throw error;
      }
    },
    async () => work(await steps.wake()),
    { label: opts.label, paths: opts.paths ?? [] },
  );
}
