import { describe, expect, it } from 'vitest';
import { KeyedQueue, SKIPPED } from './keyed-queue';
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
    level: 'info' | 'warn';
  }

  function loggedQueue(waitWarnMs?: number) {
    const lines: Line[] = [];
    const queue = new KeyedQueue({
      waitWarnMs,
      log: {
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

    expect(lines.map((l) => l.msg)).toEqual(['locks.run', 'locks.run']);
    const fast = lines[0]?.obj as { waitMs: number; holdMs: number };
    const queued = lines[1]?.obj as { waitMs: number; holdMs: number };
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
    expect(lines.filter((l) => l.level === 'info')).toHaveLength(2);
  });

  it('a failing task still logs its hold, and the rejection propagates', async () => {
    const { queue, lines } = loggedQueue();
    await expect(
      queue.run('k', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(lines).toHaveLength(1);
    expect(lines[0]?.obj).toMatchObject({ key: 'k' });
    expect(typeof lines[0]?.obj.holdMs).toBe('number');
    expect(typeof lines[0]?.obj.waitMs).toBe('number');
  });
});
