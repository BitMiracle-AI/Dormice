/** What tryRun returns when the key was busy and the task never ran. */
export const SKIPPED: unique symbol = Symbol('skipped');

/** A wait past this many milliseconds gets its own warn line (#18): a long
 *  queue on a per-sandbox slot is a hidden latency source — the caller sees
 *  one slow verb where the truth is waiting for a neighbor's executor work. */
export const LOCK_WAIT_WARN_MS = 1000;

/**
 * The slice of the daemon logger the queue speaks through; absent (tests)
 * it stays silent, like the lifecycle verbs.
 */
export interface KeyedQueueLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

export interface KeyedQueueOptions {
  log?: KeyedQueueLogger;
  /** Overrides LOCK_WAIT_WARN_MS; production never passes it. */
  waitWarnMs?: number;
}

/**
 * The single serialization point for everything that operates on one
 * sandbox: acquire, destroy, the idle scanner's cooling moves and the
 * reconciler's repairs all take the sandbox's name slot before they
 * check-then-act. Each of those verbs has seconds of executor work between
 * its check and its act (create builds a disk, freeze can hold 45s in
 * memory.reclaim), and interleaving in that gap produced real corruption:
 * an acquire answering "ready" while the scanner was mid-freeze, two
 * destroys racing one removal into a 500.
 *
 * One in-memory map suffices because the daemon is single-process by
 * design; different keys never wait on each other.
 */
export class KeyedQueue {
  /** Per-key chain tails; entries are removed once a chain fully settles. */
  private readonly tails = new Map<string, Promise<void>>();
  private readonly log: KeyedQueueLogger | undefined;
  private readonly waitWarnMs: number;

  constructor(opts?: KeyedQueueOptions) {
    this.log = opts?.log;
    this.waitWarnMs = opts?.waitWarnMs ?? LOCK_WAIT_WARN_MS;
  }

  /**
   * Queues `task` behind everything already running under `key` and returns
   * its result. Rejections propagate to the caller and never block the
   * queue for the next task.
   *
   * Every run logs one line split into waitMs (from entering `run` to the
   * slot actually opening) and holdMs (holding the slot) — Dormice#18, so a
   * slow verb can be told apart from a queued one. The line carries the
   * logger's `seq` like every other line.
   */
  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const entered = Date.now();
    const prev = this.tails.get(key);
    const start = async (): Promise<T> => {
      const waitMs = Date.now() - entered;
      const holdStarted = Date.now();
      try {
        return await task();
      } finally {
        const holdMs = Date.now() - holdStarted;
        this.log?.info({ key, waitMs, holdMs }, 'locks.run');
        if (waitMs > this.waitWarnMs) {
          this.log?.warn({ key, waitMs, holdMs }, 'locks.wait');
        }
      }
    };
    // The stored tail never rejects (see below), so a plain then() chains.
    const next = prev === undefined ? start() : prev.then(start);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    tail.then(() => {
      // Only the last chain link cleans up — a newer task may have replaced
      // the tail while this one was still settling.
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    });
    return next;
  }

  /**
   * Runs `task` only when nothing holds the key right now; otherwise skips
   * and returns SKIPPED. For background actors (scanner, reconciler): a busy
   * key means the sandbox is mid-operation and any observation about it is
   * already stale — the honest move is to wait for the next tick, not to
   * queue up a stale decision behind the operation that invalidated it.
   */
  async tryRun<T>(
    key: string,
    task: () => Promise<T>,
  ): Promise<T | typeof SKIPPED> {
    if (this.tails.has(key)) {
      return SKIPPED;
    }
    return this.run(key, task);
  }
}
