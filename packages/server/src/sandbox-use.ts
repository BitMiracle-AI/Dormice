import type { SandboxRow } from './db/schema';
import type { KeyedQueue } from './keyed-queue';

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

const ESCALATE: unique symbol = Symbol('escalate');

/**
 * The slot discipline of every use verb — file reads and writes, exec's
 * wake, the proxy's dial, envd's wakes (#20). The common case, a sandbox
 * already awake, holds the name's slot SHARED: I/O no longer queues behind
 * I/O (G3: a 25.5s writeFiles held every readFile and exec of its sandbox
 * for 25.5s), while every lifecycle verb — exclusive — still waits for it
 * and it for them, so a destroy can never remove the container under an
 * in-flight write. `paths` are the normalized sandbox paths `work` touches:
 * two use verbs on one path (or a path and its ancestor) still run in
 * arrival order. A cold sandbox escalates: the shared slot is released
 * first (never nested — the queue is not reentrant), then the old path
 * runs whole under the exclusive slot, wake and work together.
 */
export async function runInUse<T>(
  locks: KeyedQueue,
  key: string,
  opts: { label: string; paths?: readonly string[] },
  steps: UseSteps,
  work: (row: SandboxRow) => Promise<T>,
): Promise<T> {
  const fast = await locks.run<T | typeof ESCALATE>(
    key,
    async () => {
      const row = await steps.probe();
      return row === undefined ? ESCALATE : work(row);
    },
    { label: opts.label, mode: 'shared', paths: opts.paths ?? [] },
  );
  if (fast !== ESCALATE) return fast;
  return locks.run(key, async () => work(await steps.wake()), {
    label: opts.label,
  });
}
