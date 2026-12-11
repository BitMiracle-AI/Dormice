/** What tryRun returns when the key was busy and the task never ran. */
export const SKIPPED: unique symbol = Symbol('skipped');

/** A wait past this many milliseconds gets its own warn line (#18): a long
 *  queue on a per-sandbox slot is a hidden latency source — the caller sees
 *  one slow verb where the truth is waiting for a neighbor's executor work. */
export const LOCK_WAIT_WARN_MS = 1000;

/** The queue-wait ceiling when neither the options nor the env name one
 *  (#21): above writeFiles' measured worst legitimate hold (25.5s, ten
 *  files, oma-4c5a7d 2026-12-05) with room to spare, far below the 1.5h a
 *  batch script's curl once sat behind one busy sandbox. */
export const LOCK_MAX_WAIT_MS = 60_000;

/**
 * A queued task gave up waiting for its key (#21): the slot stayed held
 * past maxWaitMs, and the task never ran. Carries statusCode 503 so every
 * error handler that reads `statusCode` answers "busy, retry" without a
 * special case — the sandbox is fine, it is just occupied.
 */
export class LockQueueTimeout extends Error {
  readonly statusCode = 503;
  constructor(
    readonly key: string,
    readonly label: string,
    readonly waitMs: number,
    /** Tasks on the key when the wait gave up: the holder, the waiters, this one. */
    readonly queueDepth: number,
    /** Who held the slot at that moment, and for how long. */
    readonly holder: string | undefined,
    readonly holderMs: number | undefined,
  ) {
    super(
      `sandbox ${key} is busy: ${label} waited ${waitMs}ms for its slot` +
        (holder !== undefined
          ? ` (held by ${holder} for ${holderMs}ms`
          : ' (') +
        `, ${queueDepth} queued) — retry later`,
    );
    this.name = 'LockQueueTimeout';
  }
}

/**
 * The slice of the daemon logger the queue speaks through; absent (tests)
 * it stays silent, like the lifecycle verbs.
 */
export interface KeyedQueueLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  debug?(obj: object, msg?: string): void;
}

export interface KeyedQueueOptions {
  log?: KeyedQueueLogger;
  /** Overrides LOCK_WAIT_WARN_MS; production never passes it. */
  waitWarnMs?: number;
  /** Queue-wait ceiling before a task fails fast with LockQueueTimeout;
   *  production passes DORMICE_LOCK_MAX_WAIT_MS (default LOCK_MAX_WAIT_MS). */
  maxWaitMs?: number;
}

/** Per-call options: who is asking, and (rarely) a wait ceiling of its own. */
export interface RunOptions {
  /** The operation's name — the holder's identity in the lock lines. */
  label?: string;
  /** Overrides the queue's maxWaitMs for this task; Infinity waits forever
   *  (for background commits that must not be abandoned halfway). */
  maxWaitMs?: number;
}

const UNLABELED = 'unlabeled';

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
  /** Tasks entered and not yet settled, per key (holder + waiters). */
  private readonly depth = new Map<string, number>();
  /** Who holds each key's slot right now, and since when. */
  private readonly holders = new Map<
    string,
    { label: string; since: number }
  >();
  private readonly log: KeyedQueueLogger | undefined;
  private readonly waitWarnMs: number;
  private readonly maxWaitMs: number;

  constructor(opts?: KeyedQueueOptions) {
    this.log = opts?.log;
    this.waitWarnMs = opts?.waitWarnMs ?? LOCK_WAIT_WARN_MS;
    this.maxWaitMs = opts?.maxWaitMs ?? LOCK_MAX_WAIT_MS;
  }

  /**
   * Queues `task` behind everything already running under `key` and returns
   * its result. Rejections propagate to the caller and never block the
   * queue for the next task.
   *
   * Two lines per run (#18, #21): `locks.acquire` the moment the slot opens
   * and `locks.run` when it is released, both carrying the caller's label.
   * A held slot is therefore visible in the journal while it is held — the
   * last acquire for a key with no run after it names the holder. waitMs
   * runs from entering `run` to the slot opening, holdMs is the hold; both
   * lines carry the logger's `seq` like every other line.
   *
   * A task still waiting after maxWaitMs rejects with LockQueueTimeout and
   * never runs; its place in the chain is kept until the tasks ahead of it
   * settle, so the ones behind it still never overlap the holder.
   */
  async run<T>(
    key: string,
    task: () => Promise<T>,
    opts?: RunOptions,
  ): Promise<T> {
    const label = opts?.label ?? UNLABELED;
    const maxWaitMs = opts?.maxWaitMs ?? this.maxWaitMs;
    const entered = Date.now();
    const prev = this.tails.get(key);
    this.depth.set(key, (this.depth.get(key) ?? 0) + 1);

    const start = async (): Promise<T> => {
      const waitMs = Date.now() - entered;
      const holdStarted = Date.now();
      this.holders.set(key, { label, since: holdStarted });
      this.log?.info({ key, label, waitMs }, 'locks.acquire');
      try {
        return await task();
      } finally {
        this.holders.delete(key);
        const holdMs = Date.now() - holdStarted;
        this.log?.info({ key, label, waitMs, holdMs }, 'locks.run');
        if (waitMs > this.waitWarnMs) {
          this.log?.warn({ key, label, waitMs, holdMs }, 'locks.wait');
        }
      }
    };

    let next: Promise<T>;
    if (prev === undefined) {
      next = start();
    } else if (!Number.isFinite(maxWaitMs)) {
      // The stored tail never rejects (see below), so a plain then() chains.
      next = prev.then(start);
    } else {
      next = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const waitMs = Date.now() - entered;
          const holder = this.holders.get(key);
          const error = new LockQueueTimeout(
            key,
            label,
            waitMs,
            this.depth.get(key) ?? 0,
            holder?.label,
            holder === undefined ? undefined : Date.now() - holder.since,
          );
          this.log?.warn(
            {
              key,
              label,
              waitMs,
              queueDepth: error.queueDepth,
              holder: error.holder,
              holderMs: error.holderMs,
            },
            'locks.timeout',
          );
          reject(error);
        }, maxWaitMs);
        void prev.then(() => {
          clearTimeout(timer);
          resolve();
        });
      }).then(start);
    }

    // The tail settles only after `prev` does: a task that timed out
    // rejects early, but whoever queues behind it must still wait for the
    // tasks ahead of it. Never rejects, so the next link chains on it.
    const tail = (prev === undefined ? next : prev.then(() => next)).then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void next.then(
      () => this.leave(key),
      () => this.leave(key),
    );
    void tail.then(() => {
      // Only the last chain link cleans up — a newer task may have replaced
      // the tail while this one was still settling.
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    });
    return next;
  }

  private leave(key: string): void {
    const left = (this.depth.get(key) ?? 1) - 1;
    if (left <= 0) this.depth.delete(key);
    else this.depth.set(key, left);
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
    opts?: { label?: string },
  ): Promise<T | typeof SKIPPED> {
    if (this.tails.has(key)) {
      this.log?.debug?.(
        {
          key,
          label: opts?.label ?? UNLABELED,
          holder: this.holders.get(key)?.label,
        },
        'locks.skipped',
      );
      return SKIPPED;
    }
    return this.run(key, task, opts);
  }
}
