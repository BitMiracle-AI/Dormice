import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Docker from 'dockerode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DockerExecutor } from './docker';

vi.mock('execa', () => ({ execa: async () => ({ exitCode: 0 }) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  // Not root here: chown is a no-op instead of EPERM.
  return { ...original, chown: vi.fn(async () => {}) };
});

/**
 * Dormice#23: the launch segment's step lines. A stub dockerd stands in
 * for the engine — what is pinned is the shape of the journal (one
 * `sandbox.launch.step` per step in order, one `sandbox.launch` summary
 * with totalMs), also when a step throws; the timings themselves are the
 * production journal's to report.
 */

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
  );
});

type Line = { msg: string; fields: Record<string, unknown> };
const last = (lines: Line[]): Line => lines[lines.length - 1] as Line;

async function setup(
  opts: { startFails?: boolean; logThrows?: boolean; events?: string[] } = {},
) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-launch-'));
  roots.push(dataDir);
  const lines: Line[] = [];
  const notFound = () =>
    Promise.reject(Object.assign(new Error('missing'), { statusCode: 404 }));
  const docker = {
    getContainer: () => ({ inspect: notFound }),
    getImage: () => ({ inspect: async () => ({}) }),
    createContainer: async () => ({
      id: 'c0ffee',
      start: async () => {
        if (opts.startFails) throw new Error('runsc: boot failed');
      },
    }),
  } as unknown as Docker;
  const executor = new DockerExecutor(
    {
      baseImage: () => 'base:1',
      registry: { address: () => null, username: 'dormice', password: 'x' },
      dataDir,
      resources: () => {
        opts.events?.push('resources');
        return { diskSizeGb: 1, cpus: 1, memoryGb: 1 };
      },
      pidsLimit: () => {
        opts.events?.push('pidsLimit');
        return 4096;
      },
      reclaimTimeoutSeconds: 1,
      log: (msg, fields) => {
        if (!msg.startsWith('sandbox.launch')) return;
        lines.push({ msg, fields: fields as Record<string, unknown> });
        const step = (fields as { step?: string }).step;
        opts.events?.push(step ? `step:${step}` : msg);
        if (opts.logThrows) throw new Error('log sink down');
      },
    },
    docker,
    dataDir,
  );
  return { executor, lines, dataDir };
}

const LAUNCH_STEPS = [
  'image',
  'binds',
  'container_create',
  'container_start',
  'oom_group',
];

describe('launch step timing (#23)', () => {
  it('a birth logs one line per launch step in order, then a summary with every step and totalMs', async () => {
    const { executor, lines } = await setup();
    await executor.create('sb1');

    const steps = lines.filter((l) => l.msg === 'sandbox.launch.step');
    expect(steps.map((l) => l.fields.step)).toEqual(LAUNCH_STEPS);
    for (const { fields } of steps) {
      expect(fields).toMatchObject({
        sandboxId: 'sb1',
        trigger: 'create',
        outcome: 'ok',
      });
      expect(fields.durationMs).toEqual(expect.any(Number));
    }

    const summary = last(lines);
    expect(summary.msg).toBe('sandbox.launch');
    expect(summary.fields).toMatchObject({
      sandboxId: 'sb1',
      trigger: 'create',
      outcome: 'ok',
    });
    expect(Object.keys(summary.fields.steps as object)).toEqual(LAUNCH_STEPS);
    expect(summary.fields.totalMs).toEqual(expect.any(Number));
    expect(lines).toHaveLength(LAUNCH_STEPS.length + 1);
  });

  it('a failing runtime start is logged as that step’s error, the summary still lands, and the throw goes on', async () => {
    const { executor, lines } = await setup({ startFails: true });
    await expect(executor.create('sb1')).rejects.toThrow('runsc: boot failed');

    expect(lines.map((l) => [l.msg, l.fields.step, l.fields.outcome])).toEqual([
      ['sandbox.launch.step', 'image', 'ok'],
      ['sandbox.launch.step', 'binds', 'ok'],
      ['sandbox.launch.step', 'container_create', 'ok'],
      ['sandbox.launch.step', 'container_start', 'error'],
      ['sandbox.launch', undefined, 'error'],
    ]);
    expect(Object.keys(last(lines).fields.steps as object)).toEqual([
      'image',
      'binds',
      'container_create',
      'container_start',
    ]);
  });

  it('the summary carries unattributedMs = totalMs minus the steps’ sum', async () => {
    const { executor, lines } = await setup();
    await executor.create('sb1');
    const { steps, totalMs, unattributedMs } = last(lines).fields as {
      steps: Record<string, number>;
      totalMs: number;
      unattributedMs: number;
    };
    const sum = Object.values(steps).reduce((a, b) => a + b, 0);
    expect(unattributedMs).toBe(totalMs - sum);
    expect(unattributedMs).toBeGreaterThanOrEqual(0);
  });

  it('the live CPU/memory/PID limits are read before the binds are prepared, as before the timing', async () => {
    const events: string[] = [];
    const { executor } = await setup({ events });
    await executor.create('sb1');
    // Only the launch's own reads count: those after the image step.
    const launch = events.slice(events.indexOf('step:image'));
    const binds = launch.indexOf('step:binds');
    const reads = launch
      .map((e, i) => [e, i] as const)
      .filter(([e]) => e === 'resources' || e === 'pidsLimit');
    expect(reads.length).toBeGreaterThan(0);
    for (const [, i] of reads) expect(i).toBeLessThan(binds);
  });

  it('a log sink that throws changes neither a launch’s success nor its original error', async () => {
    const ok = await setup({ logThrows: true });
    await expect(ok.executor.create('sb1')).resolves.toBeUndefined();
    expect(last(ok.lines).fields.outcome).toBe('ok');

    const bad = await setup({ logThrows: true, startFails: true });
    await expect(bad.executor.create('sb1')).rejects.toThrow(
      'runsc: boot failed',
    );
    expect(last(bad.lines).fields.outcome).toBe('error');
  });

  it('a rebuild around a surviving disk times its disk steps into the same summary', async () => {
    const { executor, lines, dataDir } = await setup();
    await mkdir(path.join(dataDir, 'disks'), { recursive: true });
    await writeFile(path.join(dataDir, 'disks', 'sb1.img'), '');
    await mkdir(path.join(dataDir, 'mnt', 'sb1'), { recursive: true });
    await executor.start('sb1');

    const steps = lines
      .filter((l) => l.msg === 'sandbox.launch.step')
      .map((l) => l.fields.step);
    expect(steps).toEqual(['disk_mount', 'home_overlay', ...LAUNCH_STEPS]);
    const summary = last(lines);
    expect(summary.msg).toBe('sandbox.launch');
    expect(summary.fields).toMatchObject({ trigger: 'start', outcome: 'ok' });
    expect(Object.keys(summary.fields.steps as object)).toEqual(steps);
  });

  for (const failing of ['disk_mount', 'home_overlay'] as const) {
    it(`a rebuild whose ${failing} throws still lands one error summary, and the throw goes on`, async () => {
      const { executor, lines, dataDir } = await setup();
      await mkdir(path.join(dataDir, 'disks'), { recursive: true });
      await writeFile(path.join(dataDir, 'disks', 'sb1.img'), '');
      const method =
        failing === 'disk_mount'
          ? 'ensureMounted'
          : 'ensureHomeOverlayForStart';
      vi.spyOn(
        executor as unknown as Record<string, () => Promise<void>>,
        method,
      ).mockRejectedValue(new Error(`${failing} injected`));
      if (failing === 'home_overlay')
        vi.spyOn(
          executor as unknown as Record<string, () => Promise<void>>,
          'ensureMounted',
        ).mockResolvedValue(undefined);

      await expect(executor.start('sb1')).rejects.toThrow(
        `${failing} injected`,
      );

      const expected: [string, unknown, unknown][] =
        failing === 'disk_mount'
          ? [['sandbox.launch.step', 'disk_mount', 'error']]
          : [
              ['sandbox.launch.step', 'disk_mount', 'ok'],
              ['sandbox.launch.step', 'home_overlay', 'error'],
            ];
      expected.push(['sandbox.launch', undefined, 'error']);
      expect(
        lines.map((l) => [l.msg, l.fields.step, l.fields.outcome]),
      ).toEqual(expected);
      const summary = last(lines).fields;
      expect(summary).toMatchObject({ sandboxId: 'sb1', trigger: 'start' });
      expect(summary.totalMs).toEqual(expect.any(Number));
      expect(summary.unattributedMs).toEqual(expect.any(Number));
    });
  }
});
