import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogObservability } from '../../shared/src/log-heartbeat';

function setup() {
  const lines: Array<Record<string, unknown>> = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(JSON.parse(chunk.toString()));
      cb();
    },
  });
  const obs = createLogObservability();
  const log = pino({ mixin: obs.mixin }, sink);
  return { lines, obs, log };
}

describe('log observability (Raft #198)', () => {
  afterEach(() => vi.useRealTimers());

  it('stamps every line with a strictly increasing seq', () => {
    const { lines, log } = setup();
    log.info('a');
    log.warn({ x: 1 }, 'b');
    log.error('c');
    log.debug('filtered out, not produced');
    expect(lines.map((l) => l.seq)).toEqual([1, 2, 3]);
  });

  it('emits log.heartbeat every interval with seq/emitted/errors/drops', () => {
    vi.useFakeTimers();
    const { lines, obs, log } = setup();
    const stop = obs.start(log, 60_000);
    log.info('one');
    log.info('two');
    vi.advanceTimersByTime(60_000);
    const hb = lines.find((l) => l.msg === 'log.heartbeat');
    expect(hb).toMatchObject({ emitted: 2, errors: 0, drops: 0, seq: 3 });
    vi.advanceTimersByTime(60_000);
    const hbs = lines.filter((l) => l.msg === 'log.heartbeat');
    expect(hbs).toHaveLength(2);
    // the first heartbeat counts as an emitted line in the second one
    expect(hbs[1]).toMatchObject({ emitted: 3, seq: 4 });
    stop();
    vi.advanceTimersByTime(120_000);
    expect(lines.filter((l) => l.msg === 'log.heartbeat')).toHaveLength(2);
  });

  it('counts stream error/drop events without swallowing them', () => {
    vi.useFakeTimers();
    const { lines, obs, log } = setup();
    const stream = new EventEmitter();
    obs.watch(stream as never);
    const other = vi.fn();
    stream.on('error', other);
    stream.emit('error', new Error('boom'));
    stream.emit('drop', 'line');
    stream.emit('drop', 'line');
    expect(other).toHaveBeenCalledTimes(1);
    obs.start(log, 1000);
    vi.advanceTimersByTime(1000);
    expect(lines.find((l) => l.msg === 'log.heartbeat')).toMatchObject({
      errors: 1,
      drops: 2,
    });
  });
});
