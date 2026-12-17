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

/**
 * How a task holds its key (#20). `exclusive` — the default, and what every
 * lifecycle verb takes — overlaps nothing on the key. `shared` overlaps
 * other shared tasks whose `paths` do not collide: the I/O verbs (file
 * reads and writes, the wake-free fast path of exec and the proxy) on a
 * sandbox already awake. A shared task still never overlaps an exclusive
 * one, so a destroy, freeze or rebuild still waits for in-flight file work
 * and file work still waits for them — the guarantees the single slot gave
 * are kept where they were load-bearing; only I/O stops queueing behind I/O.
 */
export type LockMode = 'exclusive' | 'shared';

/** Per-call options: who is asking, and (rarely) a wait ceiling of its own. */
export interface RunOptions {
  /** The operation's name — the holder's identity in the lock lines. */
  label?: string;
  /** Overrides the queue's maxWaitMs for this task; Infinity waits forever
   *  (for background commits that must not be abandoned halfway). */
  maxWaitMs?: number;
  /** Defaults to `exclusive`; see LockMode. */
  mode?: LockMode;
  /**
   * Shared tasks only: the normalized absolute sandbox paths (resolveSandboxPath
   * output) the task reads or writes. Two shared tasks collide when a path of
   * one equals or contains a path of the other ('/a' contains '/a/b'), and a
   * colliding pair runs in arrival order exactly like two exclusive tasks —
   * concurrent writes to one file would interleave their `cat >`. Empty or
   * absent: the task touches no file (a wake-only probe) and collides with
   * no shared task.
   */
  paths?: readonly string[];
}

const UNLABELED = 'unlabeled';

/** What a task asks of its key: the mode, and for shared tasks the paths. */
interface Claim {
  readonly mode: LockMode;
  readonly paths: readonly string[];
}

/** A task holding its key's slot (one of possibly several shared holders). */
interface Holder extends Claim {
  readonly label: string;
  readonly since: number;
}

/** A task waiting for its key's slot. */
interface Waiter extends Claim {
  readonly label: string;
  readonly entered: number;
  readonly maxWaitMs: number;
  /** Hands the slot over: the task starts on the next microtask. */
  readonly grant: (holder: Holder) => void;
  readonly fail: (error: LockQueueTimeout) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * One key's state: who holds the slot — one exclusive task, or any number
 * of mutually compatible shared ones — and who waits for it, in order.
 */
interface Slot {
  /** Insertion-ordered: the first is the longest-standing holder. */
  readonly holders: Set<Holder>;
  /** Insertion-ordered; a waiter that gives up is deleted from it in O(1). */
  readonly waiters: Set<Waiter>;
}

/** `path` equals `dir` or lies beneath it; both normalized and absolute. */
function within(path: string, dir: string): boolean {
  return dir === '/' || path === dir || path.startsWith(`${dir}/`);
}

/** Whether two claims may not hold the same key at the same time. */
function collides(a: Claim, b: Claim): boolean {
  if (a.mode === 'exclusive' || b.mode === 'exclusive') return true;
  for (const pa of a.paths) {
    for (const pb of b.paths) {
      if (within(pa, pb) || within(pb, pa)) return true;
    }
  }
  return false;
}

function collidesWithAny(claim: Claim, others: Iterable<Claim>): boolean {
  for (const other of others) {
    if (collides(claim, other)) return true;
  }
  return false;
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
 *
 * Two modes (#20): the single slot made I/O queue behind I/O — a 25.5s
 * writeFiles held every readFile and exec on the same sandbox for 25.5s
 * (G3: wait(n+1) ≈ hold(n), Case#26). Shared tasks now hold the key side
 * by side when their paths do not collide; exclusive tasks still hold it
 * alone. The line stays strictly FIFO: a waiter is granted only when it
 * collides with no holder AND no waiter ahead of it, so a shared stream
 * never starves a queued destroy, and two writes to one path still land
 * in arrival order.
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
   * Queues `task` behind everything already running under `key` that it
   * collides with (everything, for an exclusive task) and returns its
   * result. Rejections propagate to the caller and never block the queue
   * for the next task.
   *
   * Two lines per run (#18, #21): `locks.acquire` the moment the slot opens
   * and `locks.run` when it is released, both carrying the caller's label.
   * A held slot is therefore visible in the journal while it is held — the
   * last acquire for a key with no run after it names the holder. waitMs
   * runs from entering `run` to the slot opening, holdMs is the hold; both
   * lines carry the logger's `seq` like every other line. A shared task's
   * two lines also carry `mode: 'shared'` (#20) — an exclusive task's lines
   * are unchanged, so several open acquires on one key read as concurrent
   * shared holders, never as a lost run line.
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
    const mode = opts?.mode ?? 'exclusive';
    const claim: Claim = {
      mode,
      paths: mode === 'shared' ? (opts?.paths ?? []) : [],
    };
    const entered = this.now();
    const slot = this.slots.get(key);
    let holder: Holder;
    if (slot === undefined) {
      // An empty slot is taken at once, synchronously: nothing can slip in
      // between this check and the take.
      holder = { ...claim, label, since: entered };
      this.slots.set(key, { holders: new Set([holder]), waiters: new Set() });
    } else if (
      slot.waiters.size === 0 &&
      !collidesWithAny(claim, slot.holders)
    ) {
      // Joins compatible shared holders at once — but only with nobody in
      // line: a waiter ahead (a queued destroy) keeps its turn.
      holder = { ...claim, label, since: entered };
      slot.holders.add(holder);
    } else {
      holder = await this.wait(key, slot, claim, label, entered, maxWaitMs);
    }
    return this.hold(key, holder, entered, task);
  }

  /** Parks a task in `slot`'s line until it is handed the slot or gives up. */
  private wait(
    key: string,
    slot: Slot,
    claim: Claim,
    label: string,
    entered: number,
    maxWaitMs: number,
  ): Promise<Holder> {
    return new Promise<Holder>((resolve, reject) => {
      const waiter: Waiter = {
        ...claim,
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
          // The line moved: a shared waiter stuck behind this one may now
          // join the shared holders.
          this.dispatch(key, slot);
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
    // The longest-standing holder names the slot's occupant.
    const holder = slot.holders.values().next().value;
    const error = new LockQueueTimeout(
      key,
      waiter.label,
      waitMs,
      // The holders, the waiters, this one (still in the set here).
      slot.holders.size + slot.waiters.size,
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

  /** Runs `task` as one of the key's holders, then hands the slot on. */
  private async hold<T>(
    key: string,
    holder: Holder,
    entered: number,
    task: () => Promise<T>,
  ): Promise<T> {
    const { label } = holder;
    const shared = holder.mode === 'shared' ? { mode: 'shared' } : {};
    const holdStarted = this.now();
    const waitMs = Math.round(holdStarted - entered);
    this.log?.info({ key, label, waitMs, ...shared }, 'locks.acquire');
    try {
      return await task();
    } finally {
      const holdMs = Math.round(this.now() - holdStarted);
      this.log?.info({ key, label, waitMs, holdMs, ...shared }, 'locks.run');
      if (waitMs > this.waitWarnMs) {
        this.log?.warn({ key, label, waitMs, holdMs, ...shared }, 'locks.wait');
      }
      this.release(key, holder);
    }
  }

  /** A holder is done: it leaves the slot, and the line moves. */
  private release(key: string, holder: Holder): void {
    const slot = this.slots.get(key);
    if (slot === undefined) return;
    slot.holders.delete(holder);
    this.dispatch(key, slot);
  }

  /**
   * Grants, in line order, every waiter that collides with no holder and
   * no waiter still ahead of it; stops at the first exclusive waiter it
   * cannot grant (everything behind collides with it). One past its
   * ceiling is failed here even if its timer has not fired — a blocked
   * event loop can run this first, and a task that waited longer than it
   * agreed to must not start late (#21 r2). Drops the key once nothing
   * holds or waits.
   */
  private dispatch(key: string, slot: Slot): void {
    if (this.slots.get(key) !== slot) return;
    const ahead: Waiter[] = [];
    for (const waiter of slot.waiters) {
      const now = this.now();
      if (now - waiter.entered >= waiter.maxWaitMs) {
        this.giveUp(key, slot, waiter);
        continue;
      }
      if (
        !collidesWithAny(waiter, slot.holders) &&
        !collidesWithAny(waiter, ahead)
      ) {
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        slot.waiters.delete(waiter);
        // Taken now, synchronously — tryRun and new runs see it held.
        const holder: Holder = {
          mode: waiter.mode,
          paths: waiter.paths,
          label: waiter.label,
          since: now,
        };
        slot.holders.add(holder);
        waiter.grant(holder);
        if (waiter.mode === 'exclusive') break;
        continue;
      }
      if (waiter.mode === 'exclusive') break;
      ahead.push(waiter);
    }
    if (slot.holders.size === 0 && slot.waiters.size === 0) {
      this.slots.delete(key);
    }
  }

  /** Tasks on `key` right now: the holders plus the waiters (0 when free). */
  depth(key: string): number {
    const slot = this.slots.get(key);
    if (slot === undefined) return 0;
    return slot.holders.size + slot.waiters.size;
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
          holder: slot.holders.values().next().value?.label,
        },
        'locks.skipped',
      );
      return SKIPPED;
    }
    return this.run(key, task, opts);
  }
}
