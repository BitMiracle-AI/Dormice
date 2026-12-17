import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ESCALATE,
  KeyedQueue,
  LOCK_MAX_WAIT_MS,
  LockQueueTimeout,
  SKIPPED,
} from './keyed-queue';

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe('KeyedQueue.run', () => {
  it('serializes tasks on the same key: never two in flight at once', async () => {
    const queue = new KeyedQueue();
    let active = 0;
    let peak = 0;
    const task = async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    };
    await Promise.all([
      queue.run('k', task),
      queue.run('k', task),
      queue.run('k', task),
    ]);
    expect(peak).toBe(1);
  });

  it('runs tasks in the order they were queued', async () => {
    const queue = new KeyedQueue();
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3].map((n) =>
        queue.run('k', async () => {
          order.push(n);
        }),
      ),
    );
    expect(order).toEqual([1, 2, 3]);
  });

  it('lets different keys run concurrently', async () => {
    const queue = new KeyedQueue();
    const a = gate();
    let bRan = false;
    // a's task blocks until we open the gate; b must not wait for it.
    const aTask = queue.run('a', () => a.opened);
    await queue.run('b', async () => {
      bRan = true;
    });
    expect(bRan).toBe(true);
    a.open();
    await aTask;
  });

  it('returns the task result and propagates its rejection', async () => {
    const queue = new KeyedQueue();
    await expect(queue.run('k', async () => 42)).resolves.toBe(42);
    await expect(
      queue.run('k', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });

  it('a rejected task does not block the next one on the same key', async () => {
    const queue = new KeyedQueue();
    await queue
      .run('k', () => Promise.reject(new Error('boom')))
      .catch(() => {
        // The rejection belongs to this caller alone.
      });
    await expect(queue.run('k', async () => 'after')).resolves.toBe('after');
  });
});

describe('KeyedQueue.tryRun', () => {
  it('skips when the key is busy, runs once it is free again', async () => {
    const queue = new KeyedQueue();
    const busy = gate();
    const holder = queue.run('k', () => busy.opened);

    expect(await queue.tryRun('k', async () => 'ran')).toBe(SKIPPED);

    busy.open();
    await holder;
    expect(await queue.tryRun('k', async () => 'ran')).toBe('ran');
  });

  it('does not consider other keys busy', async () => {
    const queue = new KeyedQueue();
    const busy = gate();
    const holder = queue.run('a', () => busy.opened);
    expect(await queue.tryRun('b', async () => 'ran')).toBe('ran');
    busy.open();
    await holder;
  });
});

describe('KeyedQueue wait/hold logging (#18)', () => {
  interface Line {
    obj: Record<string, unknown>;
    msg?: string;
    level: 'info' | 'warn' | 'debug';
  }

  function loggedQueue(waitWarnMs?: number, maxWaitMs?: number) {
    const lines: Line[] = [];
    const queue = new KeyedQueue({
      waitWarnMs,
      maxWaitMs,
      log: {
        debug: (obj, msg) =>
          lines.push({
            obj: obj as Record<string, unknown>,
            msg,
            level: 'debug',
          }),
        info: (obj, msg) =>
          lines.push({
            obj: obj as Record<string, unknown>,
            msg,
            level: 'info',
          }),
        warn: (obj, msg) =>
          lines.push({
            obj: obj as Record<string, unknown>,
            msg,
            level: 'warn',
          }),
      },
    });
    return { queue, lines };
  }

  it('logs one wait/hold line per run, split so a queued task shows its wait', async () => {
    const { queue, lines } = loggedQueue();
    // The first run takes the empty slot at once; the second queues behind
    // it and must account its wait for the first's hold, not its own work.
    const first = queue.run('k', () => new Promise((r) => setTimeout(r, 40)));
    const second = queue.run('k', async () => 'second');
    await first;
    await expect(second).resolves.toBe('second');

    const runs = lines.filter((l) => l.msg === 'locks.run');
    expect(runs).toHaveLength(2);
    const fast = runs[0]?.obj as { waitMs: number; holdMs: number };
    const queued = runs[1]?.obj as { waitMs: number; holdMs: number };
    expect(fast).toMatchObject({ key: 'k' });
    expect(queued).toMatchObject({ key: 'k' });
    expect(fast.waitMs).toBeLessThan(queued.waitMs);
    expect(queued.waitMs).toBeGreaterThanOrEqual(30);
    // The queued task itself did almost nothing while holding the slot.
    expect(queued.holdMs).toBeLessThan(20);
  });

  it('warns on its own line once a wait passes the threshold', async () => {
    const { queue, lines } = loggedQueue(20);
    const first = queue.run('k', () => new Promise((r) => setTimeout(r, 40)));
    const second = queue.run('k', async () => 'second');
    await first;
    await second;

    const warns = lines.filter((l) => l.level === 'warn');
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toBe('locks.wait');
    expect(warns[0]?.obj).toMatchObject({ key: 'k' });
    expect(warns[0]?.obj.waitMs as number).toBeGreaterThan(20);
    // The infos still say what the warn warns about.
    expect(
      lines.filter((l) => l.level === 'info' && l.msg === 'locks.run'),
    ).toHaveLength(2);
  });

  it('a failing task still logs its hold, and the rejection propagates', async () => {
    const { queue, lines } = loggedQueue();
    await expect(
      queue.run('k', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(lines.map((l) => l.msg)).toEqual(['locks.acquire', 'locks.run']);
    expect(lines[1]?.obj).toMatchObject({ key: 'k' });
    expect(typeof lines[1]?.obj.holdMs).toBe('number');
    expect(typeof lines[1]?.obj.waitMs).toBe('number');
  });

  describe('holder visibility (#21)', () => {
    it('logs locks.acquire the moment the slot opens, paired with its locks.run', async () => {
      const { queue, lines } = loggedQueue();
      const held = gate();
      const first = queue.run('k', () => held.opened, { label: 'writeFiles' });
      const second = queue.run('k', async () => 'second', { label: 'exec' });
      await new Promise((r) => setTimeout(r, 10));

      // Mid-hold: the holder is on record, its release is not — the
      // journal query "last acquire with no run after it" names it.
      expect(lines.map((l) => [l.msg, l.obj.label])).toEqual([
        ['locks.acquire', 'writeFiles'],
      ]);
      expect(lines[0]?.obj).toMatchObject({ key: 'k' });
      expect(typeof lines[0]?.obj.waitMs).toBe('number');

      held.open();
      await first;
      await second;
      expect(lines.map((l) => [l.msg, l.obj.label])).toEqual([
        ['locks.acquire', 'writeFiles'],
        ['locks.run', 'writeFiles'],
        ['locks.acquire', 'exec'],
        ['locks.run', 'exec'],
      ]);
      // The pair agrees on the wait it reports.
      expect(lines[3]?.obj.waitMs).toBe(lines[2]?.obj.waitMs);
    });

    it('labels an unlabeled run as such, and carries tryRun labels through', async () => {
      const { queue, lines } = loggedQueue();
      await queue.run('k', async () => undefined);
      await queue.tryRun('k', async () => undefined, { label: 'scanner.cool' });
      expect(lines.map((l) => l.obj.label)).toEqual([
        'unlabeled',
        'unlabeled',
        'scanner.cool',
        'scanner.cool',
      ]);
    });

    it('a skipped tryRun leaves a debug line naming the holder', async () => {
      const { queue, lines } = loggedQueue();
      const held = gate();
      const holding = queue.run('k', () => held.opened, { label: 'wake' });
      await expect(
        queue.tryRun('k', async () => 'never', { label: 'reconciler.repair' }),
      ).resolves.toBe(SKIPPED);
      const skipped = lines.find((l) => l.msg === 'locks.skipped');
      expect(skipped?.level).toBe('debug');
      expect(skipped?.obj).toMatchObject({
        key: 'k',
        label: 'reconciler.repair',
        holder: 'wake',
      });
      held.open();
      await holding;
    });
  });
});

describe('KeyedQueue queue-wait ceiling (#21)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A task that holds the slot for `ms` of (fake) time. */
  const holdFor = (ms: number) => () =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  it('defaults to 60s — above the 25.5s writeFiles hold seen in production', () => {
    expect(LOCK_MAX_WAIT_MS).toBe(60_000);
  });

  it('a task queued past maxWaitMs fails fast with LockQueueTimeout and never runs', async () => {
    vi.useFakeTimers();
    const warns: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
    const queue = new KeyedQueue({
      log: {
        info: () => {},
        warn: (obj, msg) =>
          warns.push({ obj: obj as Record<string, unknown>, msg }),
      },
    });
    const holder = queue.run('oma-0fc847', holdFor(120_000), {
      label: 'writeFiles',
    });
    let ran = false;
    const waiter = queue.run(
      'oma-0fc847',
      async () => {
        ran = true;
      },
      { label: 'exec' },
    );
    const outcome = waiter.then(
      () => undefined,
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(59_999);
    expect(ran).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(error).toBeInstanceOf(LockQueueTimeout);
    const timeout = error as LockQueueTimeout;
    expect(timeout).toMatchObject({
      key: 'oma-0fc847',
      label: 'exec',
      waitMs: 60_000,
      queueDepth: 2,
      holder: 'writeFiles',
      holderMs: 60_000,
      statusCode: 503,
    });
    expect(timeout.message).toContain('oma-0fc847');
    expect(timeout.message).toContain('60000ms');
    expect(warns.find((w) => w.msg === 'locks.timeout')?.obj).toMatchObject({
      key: 'oma-0fc847',
      label: 'exec',
      waitMs: 60_000,
      holder: 'writeFiles',
    });

    await vi.advanceTimersByTimeAsync(60_000);
    await holder;
    // Gave up means gave up: the slot opening later does not run it.
    expect(ran).toBe(false);
  });

  it('a 25s hold does not trip the 60s ceiling — the legitimate long op stays served', async () => {
    vi.useFakeTimers();
    const queue = new KeyedQueue();
    const holder = queue.run('k', holdFor(25_000), { label: 'writeFiles' });
    const waiter = queue.run('k', async () => 'served', { label: 'exec' });
    await vi.advanceTimersByTimeAsync(25_000);
    await holder;
    await expect(waiter).resolves.toBe('served');
  });

  it('the wait is per task: each waiter behind a short chain stays under the ceiling', async () => {
    vi.useFakeTimers();
    const queue = new KeyedQueue({ maxWaitMs: 1_000 });
    const results = [
      queue.run('k', holdFor(600)),
      queue.run('k', holdFor(300)),
      queue.run('k', async () => 'third'),
    ];
    await vi.advanceTimersByTimeAsync(900);
    await expect(Promise.all(results)).resolves.toEqual([
      undefined,
      undefined,
      'third',
    ]);
  });

  it('a timed-out waiter keeps its place: the task behind it still waits for the holder', async () => {
    vi.useFakeTimers();
    const queue = new KeyedQueue({ maxWaitMs: 1_000 });
    let active = 0;
    let peak = 0;
    const tracked = (ms: number) => async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, ms));
      active -= 1;
    };
    const holder = queue.run('k', tracked(3_000));
    const doomed = queue.run('k', tracked(10)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    // Enters later, so its own clock starts later — it outlives `doomed`.
    const behind = queue.run('k', tracked(10), { maxWaitMs: 10_000 });
    await vi.advanceTimersByTimeAsync(600);
    expect(await doomed).toBeInstanceOf(LockQueueTimeout);
    await vi.advanceTimersByTimeAsync(2_000);
    await holder;
    await behind;
    expect(peak).toBe(1);
  });

  it('maxWaitMs: Infinity waits as long as it takes', async () => {
    vi.useFakeTimers();
    const queue = new KeyedQueue({ maxWaitMs: 1_000 });
    const holder = queue.run('k', holdFor(300_000));
    const patient = queue.run('k', async () => 'committed', {
      maxWaitMs: Number.POSITIVE_INFINITY,
    });
    await vi.advanceTimersByTimeAsync(300_000);
    await holder;
    await expect(patient).resolves.toBe('committed');
  });

  it('an empty slot never times out, whatever the ceiling', async () => {
    const queue = new KeyedQueue({ maxWaitMs: 1 });
    await expect(
      queue.run('k', () => new Promise((r) => setTimeout(() => r('ok'), 20))),
    ).resolves.toBe('ok');
  });
});

describe('KeyedQueue keeps no dead waiters (#21 r2)', () => {
  /** A full, forced GC — vitest does not start node with --expose-gc. */
  function forceGc(): () => void {
    setFlagsFromString('--expose-gc');
    return runInNewContext('gc') as () => void;
  }

  it('timed-out waiters leave the line: depth falls back to the holder alone', async () => {
    const queue = new KeyedQueue({ maxWaitMs: 5 });
    const held = gate();
    const holder = queue.run('k', () => held.opened, { label: 'stuck' });
    for (let batch = 0; batch < 3; batch++) {
      const outcomes = await Promise.allSettled(
        Array.from({ length: 1000 }, () => queue.run('k', async () => 'never')),
      );
      expect(outcomes.every((o) => o.status === 'rejected')).toBe(true);
      expect(queue.depth('k')).toBe(1);
    }
    held.open();
    await holder;
    expect(queue.depth('k')).toBe(0);
  });

  it('nothing a 503d waiter left behind stays reachable while the holder is stuck', async () => {
    const gc = forceGc();
    const queue = new KeyedQueue({ maxWaitMs: 5 });
    const held = gate();
    const holder = queue.run('k', () => held.opened, { label: 'stuck' });
    const refs: WeakRef<object>[] = [];
    for (let batch = 0; batch < 3; batch++) {
      await Promise.all(
        Array.from({ length: 1000 }, () =>
          queue
            .run('k', async () => 'never')
            .catch((error: object) => {
              // The rejection reason is what a promise-chain link holding the
              // dead task would keep alive; the caller drops it right here.
              refs.push(new WeakRef(error));
            }),
        ),
      );
    }
    expect(refs).toHaveLength(3000);
    for (let i = 0; i < 3; i++) {
      gc();
      await new Promise((r) => setTimeout(r, 0));
    }
    const alive = refs.filter((r) => r.deref() !== undefined).length;
    // Held open on purpose: the holder still stands, as in the review repro.
    expect(alive).toBe(0);
    held.open();
    await holder;
  });
});

describe('KeyedQueue re-checks the ceiling at grant time (#21 r2)', () => {
  it('a waiter past its ceiling when the slot opens fails, even if its timer has not fired', async () => {
    // A blocked event loop: the clock moved past the ceiling but the timer
    // callback never got its turn before the holder's release ran.
    let clock = 0;
    const warns: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
    const queue = new KeyedQueue({
      maxWaitMs: 60_000,
      now: () => clock,
      log: {
        info: () => {},
        warn: (obj, msg) =>
          warns.push({ obj: obj as Record<string, unknown>, msg }),
      },
    });
    const held = gate();
    const holder = queue.run('k', () => held.opened, { label: 'writeFiles' });
    let ran = false;
    const late = queue
      .run(
        'k',
        async () => {
          ran = true;
        },
        { label: 'exec' },
      )
      .catch((error: unknown) => error);
    const patient = queue.run('k', async () => 'committed', {
      label: 'archive.commit',
      maxWaitMs: Number.POSITIVE_INFINITY,
    });

    clock = 61_000;
    held.open();
    await holder;
    const error = await late;
    expect(error).toBeInstanceOf(LockQueueTimeout);
    expect(error).toMatchObject({ label: 'exec', waitMs: 61_000 });
    expect(ran).toBe(false);
    expect(warns.find((w) => w.msg === 'locks.timeout')?.obj).toMatchObject({
      label: 'exec',
      waitMs: 61_000,
    });
    // The line moves on: the task behind it, with no ceiling, is served.
    await expect(patient).resolves.toBe('committed');
    expect(queue.depth('k')).toBe(0);
  });

  it('a waiter still within its ceiling at grant time is served', async () => {
    let clock = 0;
    const queue = new KeyedQueue({ maxWaitMs: 60_000, now: () => clock });
    const held = gate();
    const holder = queue.run('k', () => held.opened);
    const waiter = queue.run('k', async () => 'served');
    clock = 59_999;
    held.open();
    await holder;
    await expect(waiter).resolves.toBe('served');
  });
});

describe('KeyedQueue shared mode (#20)', () => {
  /** Yields enough microtask turns for granted waiters to start. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  /** A task that records it started and holds until its gate opens. */
  function held(started: string[], name: string) {
    const g = gate();
    return {
      ...g,
      task: async () => {
        started.push(name);
        await g.opened;
        return name;
      },
    };
  }

  it('shared tasks without paths hold the key side by side', async () => {
    const queue = new KeyedQueue();
    const started: string[] = [];
    const a = held(started, 'a');
    const b = held(started, 'b');
    const pa = queue.run('k', a.task, { mode: 'shared', label: 'exec' });
    const pb = queue.run('k', b.task, { mode: 'shared', label: 'readFile' });
    await settle();
    expect(started).toEqual(['a', 'b']);
    expect(queue.depth('k')).toBe(2);
    a.open();
    b.open();
    await expect(Promise.all([pa, pb])).resolves.toEqual(['a', 'b']);
    expect(queue.depth('k')).toBe(0);
  });

  it('the Case#26 shape: a long writeFiles no longer holds a readFile of another path', async () => {
    const queue = new KeyedQueue();
    const started: string[] = [];
    const write = held(started, 'write');
    const pw = queue.run('oma-4c5a7d', write.task, {
      mode: 'shared',
      label: 'writeFiles',
      paths: ['/home/user/a.txt', '/home/user/b.txt'],
    });
    const read = await queue.run('oma-4c5a7d', async () => 'read', {
      mode: 'shared',
      label: 'readFile',
      paths: ['/home/user/c.txt'],
    });
    expect(read).toBe('read');
    expect(started).toEqual(['write']);
    write.open();
    await pw;
  });

  it('shared tasks on one path — or a path and its ancestor — run in arrival order', async () => {
    const queue = new KeyedQueue();
    const started: string[] = [];
    const first = held(started, 'first');
    const second = held(started, 'second');
    const third = held(started, 'third');
    const p1 = queue.run('k', first.task, {
      mode: 'shared',
      paths: ['/home/user/x'],
    });
    const p2 = queue.run('k', second.task, {
      mode: 'shared',
      paths: ['/home/user/x'],
    });
    // An ancestor directory collides with everything beneath it.
    const p3 = queue.run('k', third.task, {
      mode: 'shared',
      paths: ['/home'],
    });
    await settle();
    expect(started).toEqual(['first']);
    first.open();
    await p1;
    await settle();
    expect(started).toEqual(['first', 'second']);
    second.open();
    await p2;
    await settle();
    expect(started).toEqual(['first', 'second', 'third']);
    third.open();
    await p3;
  });

  it('a sibling path that only shares a name prefix does not collide', async () => {
    const queue = new KeyedQueue();
    const started: string[] = [];
    const a = held(started, 'a');
    const pa = queue.run('k', a.task, {
      mode: 'shared',
      paths: ['/home/user/a'],
    });
    await queue.run('k', async () => started.push('ab'), {
      mode: 'shared',
      paths: ['/home/user/ab'],
    });
    expect(started).toEqual(['a', 'ab']);
    a.open();
    await pa;
  });

  it('an exclusive task waits for every shared holder, then holds the key alone', async () => {
    const queue = new KeyedQueue();
    const started: string[] = [];
    const a = held(started, 'a');
    const b = held(started, 'b');
    const pa = queue.run('k', a.task, { mode: 'shared' });
    const pb = queue.run('k', b.task, { mode: 'shared' });
    let destroyRan = false;
    const destroy = queue.run(
      'k',
      async () => {
        destroyRan = true;
      },
      { label: 'destroySandbox' },
    );
    await settle();
    a.open();
    await pa;
    await settle();
    // One shared holder left: still not alone.
    expect(destroyRan).toBe(false);
    b.open();
    await pb;
    await destroy;
    expect(destroyRan).toBe(true);
  });

  it('a shared task arriving behind a queued exclusive one waits its turn — no starvation', async () => {
    const queue = new KeyedQueue();
    const order: string[] = [];
    const a = held(order, 'shared-1');
    const pa = queue.run('k', a.task, { mode: 'shared' });
    const destroy = queue.run('k', async () => {
      order.push('destroy');
    });
    // Compatible with the holder, but the destroy is ahead in line.
    const late = queue.run('k', async () => order.push('shared-2'), {
      mode: 'shared',
    });
    await settle();
    expect(order).toEqual(['shared-1']);
    a.open();
    await Promise.all([pa, destroy, late]);
    expect(order).toEqual(['shared-1', 'destroy', 'shared-2']);
  });

  it('shared tasks wait behind an exclusive holder, then are granted together', async () => {
    const queue = new KeyedQueue();
    const started: string[] = [];
    const lifecycle = gate();
    const pl = queue.run('k', () => lifecycle.opened, {
      label: 'acquireSandbox',
    });
    const r1 = held(started, 'r1');
    const r2 = held(started, 'r2');
    const p1 = queue.run('k', r1.task, { mode: 'shared', paths: ['/a'] });
    const p2 = queue.run('k', r2.task, { mode: 'shared', paths: ['/b'] });
    await settle();
    expect(started).toEqual([]);
    lifecycle.open();
    await pl;
    await settle();
    expect(started).toEqual(['r1', 'r2']);
    r1.open();
    r2.open();
    await Promise.all([p1, p2]);
  });

  it('tryRun skips while a shared task holds the key', async () => {
    const queue = new KeyedQueue();
    const g = gate();
    const p = queue.run('k', () => g.opened, { mode: 'shared' });
    await expect(queue.tryRun('k', async () => 'ran')).resolves.toBe(SKIPPED);
    g.open();
    await p;
    await expect(queue.tryRun('k', async () => 'ran')).resolves.toBe('ran');
  });

  it('a timed-out exclusive waiter lets the shared waiters behind it join the holders', async () => {
    vi.useFakeTimers();
    try {
      const queue = new KeyedQueue({ maxWaitMs: 1_000 });
      const g = gate();
      const holder = queue.run('k', () => g.opened, { mode: 'shared' });
      const destroy = queue
        .run('k', async () => 'destroyed')
        .catch((error: unknown) => error);
      let joined = false;
      const reader = queue.run(
        'k',
        async () => {
          joined = true;
        },
        { mode: 'shared', maxWaitMs: Number.POSITIVE_INFINITY },
      );
      await vi.advanceTimersByTimeAsync(999);
      expect(joined).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await destroy).toBeInstanceOf(LockQueueTimeout);
      await reader;
      // Joined while the first shared holder still holds.
      expect(joined).toBe(true);
      expect(queue.depth('k')).toBe(1);
      g.open();
      await holder;
      expect(queue.depth('k')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a timeout behind shared holders names the longest-standing one', async () => {
    vi.useFakeTimers();
    try {
      const queue = new KeyedQueue({ maxWaitMs: 1_000 });
      const g = gate();
      const h1 = queue.run('k', () => g.opened, {
        mode: 'shared',
        label: 'writeFiles',
      });
      await vi.advanceTimersByTimeAsync(10);
      const h2 = queue.run('k', () => g.opened, {
        mode: 'shared',
        label: 'readFile',
      });
      const destroy = queue
        .run('k', async () => undefined, { label: 'destroySandbox' })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await destroy).toMatchObject({
        label: 'destroySandbox',
        holder: 'writeFiles',
        queueDepth: 3,
      });
      g.open();
      await Promise.all([h1, h2]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shared lock lines carry mode: shared; exclusive lines keep their #21 shape', async () => {
    const lines: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
    const queue = new KeyedQueue({
      log: {
        info: (obj, msg) =>
          lines.push({ obj: obj as Record<string, unknown>, msg }),
        warn: () => {},
      },
    });
    await queue.run('k', async () => undefined, {
      label: 'readFile',
      mode: 'shared',
      paths: ['/x'],
    });
    await queue.run('k', async () => undefined, { label: 'destroySandbox' });
    expect(lines.map((l) => [l.msg, l.obj.label, l.obj.mode])).toEqual([
      ['locks.acquire', 'readFile', 'shared'],
      ['locks.run', 'readFile', 'shared'],
      ['locks.acquire', 'destroySandbox', undefined],
      ['locks.run', 'destroySandbox', undefined],
    ]);
    // Byte-identical field set for the exclusive pair.
    expect(Object.keys(lines[2]?.obj ?? {})).toEqual([
      'key',
      'label',
      'waitMs',
    ]);
    expect(Object.keys(lines[3]?.obj ?? {})).toEqual([
      'key',
      'label',
      'waitMs',
      'holdMs',
    ]);
  });

  it('paths on an exclusive task are ignored: it still holds the key alone', async () => {
    const queue = new KeyedQueue();
    const started: string[] = [];
    const ex = held(started, 'ex');
    const pe = queue.run('k', ex.task, { paths: ['/a'] });
    const ps = queue.run('k', async () => started.push('s'), {
      mode: 'shared',
      paths: ['/b'],
    });
    await settle();
    expect(started).toEqual(['ex']);
    ex.open();
    await Promise.all([pe, ps]);
    expect(started).toEqual(['ex', 's']);
  });
});

describe('KeyedQueue.runEscalating (#20 r2)', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  function held(started: string[], name: string) {
    const g = gate();
    return {
      ...g,
      task: async () => {
        started.push(name);
        await g.opened;
        return name;
      },
    };
  }

  it('without ESCALATE it is a shared run: the result, one shared pair of lines', async () => {
    const lines: { msg?: string; mode?: unknown }[] = [];
    const record = (obj: object, msg?: string) =>
      lines.push({ msg, mode: (obj as { mode?: unknown }).mode });
    const queue = new KeyedQueue({ log: { info: record, warn: record } });
    const value = await queue.runEscalating(
      'k',
      async () => 'fast',
      async () => 'slow',
      { label: 'readFile', paths: ['/a'] },
    );
    expect(value).toBe('fast');
    expect(lines).toEqual([
      { msg: 'locks.acquire', mode: 'shared' },
      { msg: 'locks.run', mode: 'shared' },
    ]);
    expect(queue.depth('k')).toBe(0);
  });

  it('a throwing shared step propagates and frees the key', async () => {
    const queue = new KeyedQueue();
    await expect(
      queue.runEscalating(
        'k',
        async () => {
          throw new Error('boom');
        },
        async () => 'slow',
      ),
    ).rejects.toThrow('boom');
    expect(queue.depth('k')).toBe(0);
    await expect(queue.run('k', async () => 'next')).resolves.toBe('next');
  });

  it('ESCALATE alone on the key: the exclusive step runs at once, shared lines then exclusive lines', async () => {
    const lines: { msg?: string; mode?: unknown }[] = [];
    const record = (obj: object, msg?: string) =>
      lines.push({ msg, mode: (obj as { mode?: unknown }).mode });
    const queue = new KeyedQueue({ log: { info: record, warn: record } });
    const value = await queue.runEscalating(
      'k',
      async () => ESCALATE,
      async () => 'slow',
      { label: 'writeFile', paths: ['/a'] },
    );
    expect(value).toBe('slow');
    expect(lines).toEqual([
      { msg: 'locks.acquire', mode: 'shared' },
      { msg: 'locks.run', mode: 'shared' },
      { msg: 'locks.acquire', mode: undefined },
      { msg: 'locks.run', mode: undefined },
    ]);
    expect(queue.depth('k')).toBe(0);
  });

  it('the review reorder: a same-path write queued behind an exclusive never overtakes the escalation', async () => {
    // A (shared, /f) is probing when an exclusive X (an acquire) and then a
    // same-path write B queue up. A escalates. Releasing and re-queueing
    // would put A's exclusive claim BEHIND B: X, then B writes /f, then A
    // writes /f — two writes to one file landing out of arrival order. The
    // hand-over keeps A's seq, so A's exclusive step goes first.
    const queue = new KeyedQueue();
    const order: string[] = [];
    const probe = gate();
    const pa = queue.runEscalating(
      'k',
      async () => {
        await probe.opened;
        return ESCALATE;
      },
      async () => {
        order.push('A:write /f');
        return 'A';
      },
      { label: 'writeFile', paths: ['/f'] },
    );
    await settle();
    const px = queue.run('k', async () => {
      order.push('X:acquire');
    });
    const pb = queue.run(
      'k',
      async () => {
        order.push('B:write /f');
      },
      { mode: 'shared', paths: ['/f'] },
    );
    await settle();
    expect(order).toEqual([]);
    probe.open();
    await Promise.all([pa, px, pb]);
    expect(order).toEqual(['A:write /f', 'X:acquire', 'B:write /f']);
  });

  it('a later arrival granted beside the escalating task runs first; the exclusive step then holds the key alone', async () => {
    const queue = new KeyedQueue();
    const started: string[] = [];
    const probe = gate();
    const pa = queue.runEscalating(
      'k',
      async () => {
        await probe.opened;
        return ESCALATE;
      },
      async () => {
        started.push('A:slow');
        return 'A';
      },
      { paths: ['/a'] },
    );
    // Another path, arrived later: joins A as a shared holder at once.
    const other = held(started, 'other');
    const po = queue.run('k', other.task, { mode: 'shared', paths: ['/b'] });
    await settle();
    probe.open();
    await settle();
    // A's exclusive claim waits for the shared holder still in flight...
    expect(started).toEqual(['other']);
    // ...and nothing that arrives now overtakes it, not even a free path.
    const late: string[] = [];
    const pl = queue.run('k', async () => late.push('late'), {
      mode: 'shared',
      paths: ['/c'],
    });
    await settle();
    expect(late).toEqual([]);
    other.open();
    await Promise.all([pa, po, pl]);
    expect(started).toEqual(['other', 'A:slow']);
    expect(late).toEqual(['late']);
  });

  it('an earlier arrival still waiting on a path collision keeps its place ahead of the escalation', async () => {
    const queue = new KeyedQueue();
    const order: string[] = [];
    const h1 = held(order, 'H1:/x');
    const h2 = held(order, 'H2:/z');
    const p1 = queue.run('k', h1.task, { mode: 'shared', paths: ['/x'] });
    const p2 = queue.run('k', h2.task, { mode: 'shared', paths: ['/z'] });
    // W (/x) waits on H1; A (/y) queues behind W.
    const pw = queue.run('k', async () => order.push('W:/x'), {
      mode: 'shared',
      paths: ['/x'],
    });
    const probe = gate();
    const pa = queue.runEscalating(
      'k',
      async () => {
        order.push('A:probe');
        await probe.opened;
        return ESCALATE;
      },
      async () => {
        order.push('A:slow');
        return 'A';
      },
      { paths: ['/y'] },
    );
    await settle();
    // H2 leaves: A (no collision) is granted past W (still blocked by H1).
    h2.open();
    await p2;
    await settle();
    expect(order).toEqual(['H1:/x', 'H2:/z', 'A:probe']);
    probe.open();
    await settle();
    // A's exclusive claim re-entered BEHIND W, its elder.
    h1.open();
    await Promise.all([p1, pw, pa]);
    expect(order).toEqual(['H1:/x', 'H2:/z', 'A:probe', 'W:/x', 'A:slow']);
  });

  it('the escalated claim times out like any waiter, and frees its place', async () => {
    const queue = new KeyedQueue({ maxWaitMs: 20 });
    const started: string[] = [];
    const other = held(started, 'other');
    const po = queue.run('k', other.task, { mode: 'shared', paths: ['/b'] });
    const pa = queue.runEscalating(
      'k',
      async () => ESCALATE,
      async () => 'slow',
      { label: 'writeFile', paths: ['/a'] },
    );
    await expect(pa).rejects.toBeInstanceOf(LockQueueTimeout);
    expect(queue.depth('k')).toBe(1);
    other.open();
    await po;
    expect(queue.depth('k')).toBe(0);
  });
});
