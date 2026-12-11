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
 * Set on every HTTP answer a LockQueueTimeout produced (#21 r2): the
 * daemon's — and the gateway's own — "this name's slot is busy, nothing
 * was done, retry". A relay in front reads it to tell a node's busy slot
 * (the node answered; it built nothing) from a 503 some hop invented
 * (the node may never have heard the request).
 */
export const LOCK_BUSY_HEADER = 'x-dormice-lock-busy';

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
  /** Monotonic milliseconds; defaults to performance.now(). Tests inject a
   *  clock to stage a blocked event loop. */
  now?: () => number;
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

/** A task waiting for its key's slot. */
interface Waiter {
  readonly label: string;
  readonly entered: number;
  readonly maxWaitMs: number;
  /** Hands the slot over: the task starts on the next microtask. */
  readonly grant: () => void;
  readonly fail: (error: LockQueueTimeout) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** One key's state: who holds the slot, and who waits for it, in order. */
interface Slot {
  holder: { label: string; since: number } | undefined;
  /** Insertion-ordered; a waiter that gives up is deleted from it in O(1). */
  readonly waiters: Set<Waiter>;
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
 *
 * The waiters are an explicit FIFO per key, not a promise chain (#21 r2):
 * a chain keeps every link a timed-out task left behind until the holder
 * releases — thousands of retried-and-503'd requests piled up as live
 * promises behind one stuck holder. A waiter that gives up is deleted
 * from its key's set and nothing in the queue references it afterwards.
 */
export class KeyedQueue {
  /** Per-key state; an entry exists exactly while the key is held. */
  private readonly slots = new Map<string, Slot>();
  private readonly log: KeyedQueueLogger | undefined;
  private readonly waitWarnMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;

  constructor(opts?: KeyedQueueOptions) {
    this.log = opts?.log;
    this.waitWarnMs = opts?.waitWarnMs ?? LOCK_WAIT_WARN_MS;
    this.maxWaitMs = opts?.maxWaitMs ?? LOCK_MAX_WAIT_MS;
    this.now = opts?.now ?? (() => performance.now());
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
   * never runs — whether its timer fired or the slot reached it late (an
   * event loop blocked past the deadline lets the release run before the
   * timer: the grant re-checks the monotonic clock). The tasks behind it
   * still never overlap the holder: exclusivity is the slot, not the line.
   */
  async run<T>(
    key: string,
    task: () => Promise<T>,
    opts?: RunOptions,
  ): Promise<T> {
    const label = opts?.label ?? UNLABELED;
    const maxWaitMs = opts?.maxWaitMs ?? this.maxWaitMs;
    const entered = this.now();
    const slot = this.slots.get(key);
    if (slot === undefined) {
      // An empty slot is taken at once, synchronously: nothing can slip in
      // between this check and the take.
      this.slots.set(key, {
        holder: { label, since: entered },
        waiters: new Set(),
      });
    } else {
      await this.wait(key, slot, label, entered, maxWaitMs);
    }
    return this.hold(key, label, entered, task);
  }

  /** Parks a task in `slot`'s line until it is handed the slot or gives up. */
  private wait(
    key: string,
    slot: Slot,
    label: string,
    entered: number,
    maxWaitMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        label,
        entered,
        maxWaitMs,
        grant: resolve,
        fail: reject,
        timer: undefined,
      };
      slot.waiters.add(waiter);
      if (Number.isFinite(maxWaitMs)) {
        waiter.timer = setTimeout(() => {
          this.giveUp(key, slot, waiter);
        }, maxWaitMs);
      }
    });
  }

  /** The waiter's ceiling passed: out of the line, rejected, never run. */
  private giveUp(key: string, slot: Slot, waiter: Waiter): void {
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    waiter.timer = undefined;
    const now = this.now();
    const waitMs = Math.round(now - waiter.entered);
    const holder = slot.holder;
    const error = new LockQueueTimeout(
      key,
      waiter.label,
      waitMs,
      // The holder, the waiters, this one (still in the set here).
      (holder === undefined ? 0 : 1) + slot.waiters.size,
      holder?.label,
      holder === undefined ? undefined : Math.round(now - holder.since),
    );
    slot.waiters.delete(waiter);
    this.log?.warn(
      {
        key,
        label: waiter.label,
        waitMs,
        queueDepth: error.queueDepth,
        holder: error.holder,
        holderMs: error.holderMs,
      },
      'locks.timeout',
    );
    waiter.fail(error);
  }

  /** Runs `task` as the key's holder, then hands the slot on. */
  private async hold<T>(
    key: string,
    label: string,
    entered: number,
    task: () => Promise<T>,
  ): Promise<T> {
    const holdStarted = this.now();
    const waitMs = Math.round(holdStarted - entered);
    this.log?.info({ key, label, waitMs }, 'locks.acquire');
    try {
      return await task();
    } finally {
      const holdMs = Math.round(this.now() - holdStarted);
      this.log?.info({ key, label, waitMs, holdMs }, 'locks.run');
      if (waitMs > this.waitWarnMs) {
        this.log?.warn({ key, label, waitMs, holdMs }, 'locks.wait');
      }
      this.release(key);
    }
  }

  /**
   * The holder is done: the slot goes to the first waiter still within its
   * ceiling. One past it is failed here even if its timer has not fired —
   * a blocked event loop can run this release first, and a task that
   * waited longer than it agreed to must not start late (#21 r2).
   */
  private release(key: string): void {
    const slot = this.slots.get(key);
    if (slot === undefined) return;
    slot.holder = undefined;
    for (const waiter of slot.waiters) {
      const now = this.now();
      if (now - waiter.entered >= waiter.maxWaitMs) {
        this.giveUp(key, slot, waiter);
        continue;
      }
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      slot.waiters.delete(waiter);
      // Taken now, synchronously — tryRun and new runs see it held.
      slot.holder = { label: waiter.label, since: now };
      waiter.grant();
      return;
    }
    this.slots.delete(key);
  }

  /** Tasks on `key` right now: the holder plus its waiters (0 when free). */
  depth(key: string): number {
    const slot = this.slots.get(key);
    if (slot === undefined) return 0;
    return (slot.holder === undefined ? 0 : 1) + slot.waiters.size;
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
    const slot = this.slots.get(key);
    if (slot !== undefined) {
      this.log?.debug?.(
        {
          key,
          label: opts?.label ?? UNLABELED,
          holder: slot.holder?.label,
        },
        'locks.skipped',
      );
      return SKIPPED;
    }
    return this.run(key, task, opts);
  }
}
