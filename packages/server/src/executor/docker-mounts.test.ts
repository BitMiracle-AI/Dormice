import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SandboxMounts } from '@dormice/shared';
import type Docker from 'dockerode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import { migrateDb, openDb } from '../db/db';
import { createSandbox, updateMounts } from '../db/ledger';
import { resolveBaseImage } from '../db/templates';
import { KeyedQueue } from '../keyed-queue';
import { freezeSandbox, setLifecycleLogger, wakeSandbox } from '../lifecycle';
import { serializeMounts } from '../mounts';
import { configureNode } from '../testing';
import { DockerExecutor, SANDBOX_LABEL } from './docker';
import {
  declaredBinds,
  MOUNTS_LABEL,
  realDirChain,
  stagePrivateFiles,
  UNPREPARED_LABEL,
  UnsafeMountSourceError,
} from './docker-mounts';
import { MountPublishError, MountStageError } from './executor';

/**
 * The host's mount table, for the tests that need one (review F3 part 1:
 * a host reboot). Unset (the default), nothing is ever mounted here:
 * mountpoint and losetup answer "no", so ensureMounted mounts (a no-op)
 * and teardown finds plain directories.
 */
const disk = vi.hoisted(() => ({
  mounted: null as Set<string> | null,
  onMount: undefined as ((target: string) => Promise<void>) | undefined,
}));
vi.mock('execa', () => ({
  execa: async (cmd: string, args: string[] = []) => {
    const last = args[args.length - 1] ?? '';
    if (cmd === 'mountpoint') {
      return { exitCode: disk.mounted?.has(last) ? 0 : 1, stdout: '' };
    }
    if (cmd === 'losetup') return { exitCode: 1, stdout: '' };
    if (cmd === 'mount') {
      await disk.onMount?.(last);
      disk.mounted?.add(last);
    }
    if (cmd === 'umount') disk.mounted?.delete(last);
    return { exitCode: 0, stdout: '' };
  },
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  // Not root here: chown becomes a no-op instead of EPERM. rename, lstat,
  // mkdir, open, rm and rmdir are the real ones, spied so a test can fail
  // one call (review F5 part 2; F3 part 2 and F5, r4).
  return {
    ...original,
    chown: vi.fn(async () => {}),
    rename: vi.fn(original.rename),
    lstat: vi.fn(original.lstat),
    mkdir: vi.fn(original.mkdir),
    open: vi.fn(original.open),
    rm: vi.fn(original.rm),
    rmdir: vi.fn(original.rmdir),
  };
});

/**
 * Declared mounts, docker half (Dormice#33; design
 * scripts/audit/31-s3-mount-binds-design.md §1.3–§1.6, §2.1) against a
 * stub Docker: the exact Binds and Labels a birth hands createContainer,
 * the P5 guarantee that a birth without a declaration hands over exactly
 * what it always did, the wake convergence through the label, host-side
 * staging and teardown. Visibility inside a real runsc sandbox is the
 * Linux-only docker-real exam (docker-mounts.real.test.ts).
 */

const roots: string[] = [];
afterEach(async () => {
  setLifecycleLogger(undefined);
  disk.mounted = null;
  disk.onMount = undefined;
  vi.mocked(chown).mockReset();
  vi.mocked(rename).mockReset();
  vi.mocked(lstat).mockReset();
  vi.mocked(mkdir).mockReset();
  vi.mocked(open).mockReset();
  vi.mocked(rm).mockReset();
  vi.mocked(rmdir).mockReset();
  await Promise.all(
    roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
  );
});

const ATTACHMENTS: SandboxMounts = {
  readonly: [{ name: 'attachments', source: { kind: 'private' } }],
};

/** Every path below `dir`, sorted — a whole tree compared before and after. */
const treeOf = async (dir: string): Promise<string[]> =>
  (await readdir(dir, { recursive: true })).map(String).sort();

async function harness(opts: { mountMaxEntries?: number } = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-mounts-'));
  roots.push(dataDir);
  const db = openDb(':memory:');
  migrateDb(db, fileURLToPath(new URL('../../drizzle', import.meta.url)));
  configureNode(db, { memoryGb: 1 });
  const lines: Array<{ msg: string; fields?: object | undefined }> = [];
  let status = 'absent';
  let oldShellStarts = 0;
  let config: Docker.ContainerCreateOptions | undefined;
  const created: Docker.ContainerCreateOptions[] = [];
  const container = {
    inspect: async () => {
      if (status === 'absent' || config === undefined) {
        throw Object.assign(new Error('missing'), { statusCode: 404 });
      }
      return {
        Id: 'shell',
        Config: { Image: config.Image, Labels: config.Labels },
        State: {
          Status: status,
          ExitCode: 137,
          FinishedAt: '2026-12-22T00:00:00.000000000Z',
        },
        HostConfig: config.HostConfig,
      };
    },
    pause: async () => {
      status = 'paused';
    },
    unpause: async () => {
      status = 'running';
    },
    kill: async () => {
      status = 'exited';
    },
    wait: async () => ({}),
    // The surviving shell's own start (getContainer(id).start) — a fresh
    // shell is started through createContainer's answer instead.
    start: async () => {
      oldShellStarts++;
      status = 'running';
    },
    update: async () => ({}),
    remove: async () => {
      status = 'absent';
    },
  };
  const docker = {
    getContainer: () => container,
    getImage: () => ({ inspect: async () => ({}) }),
    createContainer: async (options: Docker.ContainerCreateOptions) => {
      config = options;
      created.push(options);
      return {
        id: 'shell',
        start: async () => {
          status = 'running';
        },
      };
    },
  } as unknown as Docker;
  const executor = new DockerExecutor(
    {
      baseImage: () => resolveBaseImage(db, 'base'),
      registry: { address: () => null, username: 'dormice', password: 'x' },
      dataDir,
      resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
      pidsLimit: () => 4096,
      reclaimTimeoutSeconds: 1,
      ...(opts.mountMaxEntries === undefined
        ? {}
        : { mountMaxEntries: opts.mountMaxEntries }),
      log: (msg, fields) => lines.push({ msg, fields }),
    },
    docker,
    dataDir,
  );
  const mnt = path.join(dataDir, 'mnt', 'sb1');
  const stock = [
    `${mnt}:/home/user`,
    `${mnt}/.dormice/workspace:/workspace`,
    `${mnt}/.dormice/session-outputs:/mnt/session/outputs`,
  ];
  /** The shell's processes died on their own (OOM, crash): an exited container survives. */
  const crash = () => {
    status = 'exited';
  };
  /** Rewrites the surviving shell's Binds as docker holds them — a drifted tuple under an unchanged label. */
  const editBinds = (edit: (binds: string[]) => string[]) => {
    if (config?.HostConfig) {
      config.HostConfig.Binds = edit(config.HostConfig.Binds ?? []);
    }
  };
  return {
    dataDir,
    db,
    executor,
    created,
    lines,
    mnt,
    stock,
    crash,
    editBinds,
    oldShellStarts: () => oldShellStarts,
  };
}

/** The ledger row for the harness's sb1, carrying a declaration. */
function rowFor(
  db: Awaited<ReturnType<typeof harness>>['db'],
  mounts: SandboxMounts,
) {
  return createSandbox(db, {
    id: 'sb1',
    name: 'userbox',
    nodeId: 'node-test',
    policy: {
      freezeAfterSeconds: 60,
      stopAfterSeconds: 120,
      archiveAfterSeconds: null,
    },
    mounts: serializeMounts(mounts),
  });
}

/** One idle freeze and the cold wake after it. */
async function freezeAndWake(
  db: Awaited<ReturnType<typeof harness>>['db'],
  executor: DockerExecutor,
) {
  const row = await freezeSandbox(db, executor, 'sb1', 'idle_reclaim');
  return wakeSandbox(db, executor, row);
}

describe('declared binds at birth', () => {
  it('P5: no declaration — Binds and Labels exactly the stock set, no mounts directory', async () => {
    const { executor, created, stock, dataDir } = await harness();
    await executor.create('sb1');
    expect(created).toHaveLength(1);
    expect(created[0]?.HostConfig?.Binds).toEqual(stock);
    expect(created[0]?.Labels).toEqual({ [SANDBOX_LABEL]: 'sb1' });
    await expect(stat(path.join(dataDir, 'mounts'))).rejects.toThrow(/ENOENT/);
    expect(await executor.mountsOf('sb1')).toEqual({
      declared: null,
      targets: {},
    });
  });

  it('appends private (:ro) and sessions (rw) after the stock binds, labelled with the canonical declaration', async () => {
    const { executor, created, stock, dataDir, mnt, lines } = await harness();
    const mounts: SandboxMounts = { sessions: true, ...ATTACHMENTS };
    await executor.create('sb1', { mounts });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    expect(created[0]?.HostConfig?.Binds).toEqual([
      ...stock,
      `${source}:/mnt/l0/attachments:ro`,
      `${mnt}/.dormice/sessions:/mnt/session/sessions`,
    ]);
    expect(created[0]?.Labels).toEqual({
      [SANDBOX_LABEL]: 'sb1',
      [MOUNTS_LABEL]: serializeMounts(mounts),
    });
    expect((await lstat(source)).isDirectory()).toBe(true);
    expect((await lstat(`${mnt}/.dormice/sessions`)).isDirectory()).toBe(true);
    expect(await executor.mountsOf('sb1')).toEqual({
      declared: { ...ATTACHMENTS, sessions: true },
      targets: {
        '/mnt/l0/attachments': 'mounted',
        '/mnt/session/sessions': 'mounted',
      },
    });
    // The journal lines themselves are pinned in 'journal under runsc'.
    expect(lines.some((l) => l.msg === 'sandbox.mount_skipped')).toBe(false);
  });

  it('a planted sessions symlink skips that bind with a warning, never followed, never a failed birth', async () => {
    const { executor, created, stock, mnt, lines } = await harness();
    await mkdir(`${mnt}/.dormice`, { recursive: true });
    const elsewhere = path.join(path.dirname(mnt), 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, `${mnt}/.dormice/sessions`);
    await executor.create('sb1', { mounts: { sessions: true } });
    expect(created[0]?.HostConfig?.Binds).toEqual(stock);
    expect(await readdir(elsewhere)).toEqual([]);
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_skipped')?.fields,
    ).toMatchObject({
      sandboxId: 'sb1',
      mountPath: '/mnt/session/sessions',
    });
    // Born for sessions, not carrying it: the view reports skipped.
    expect(await executor.mountsOf('sb1')).toEqual({
      declared: { sessions: true },
      targets: { '/mnt/session/sessions': 'skipped' },
    });
  });

  it('a dataset mount fails the birth loudly (stage 1b stub — the routes refuse it first)', async () => {
    const { executor, created } = await harness();
    await expect(
      executor.create('sb1', {
        mounts: {
          readonly: [
            {
              name: 'skills',
              source: { kind: 'dataset', dataset: 'skills-v1' },
            },
          ],
        },
      }),
    ).rejects.toThrow(/dataset snapshots are not implemented/);
    expect(created).toHaveLength(0);
  });

  it('strip pin: extra fields on a declaration (a mode, a host path) change neither the Binds nor the label', async () => {
    const clean: SandboxMounts = { sessions: true, ...ATTACHMENTS };
    const a = await harness();
    await a.executor.create('sb1', { mounts: clean });
    const b = await harness();
    const dirty = {
      readonly: [
        {
          name: 'attachments',
          mode: 'rw',
          hostPath: '/etc',
          source: { kind: 'private', path: '/etc', mode: 'rw' },
        },
      ],
      sessions: true,
      source: '/',
    } as unknown as SandboxMounts;
    await b.executor.create('sb1', { mounts: dirty });
    const relative = (binds: string[] | undefined, dataDir: string) =>
      (binds ?? []).map((bind) => bind.split(dataDir).join('<dataDir>'));
    expect(relative(b.created[0]?.HostConfig?.Binds, b.dataDir)).toEqual(
      relative(a.created[0]?.HostConfig?.Binds, a.dataDir),
    );
    expect(b.created[0]?.HostConfig?.Binds?.join(' ')).not.toMatch(/\/etc|:rw/);
    expect(b.created[0]?.Labels).toEqual({
      [SANDBOX_LABEL]: 'sb1',
      [MOUNTS_LABEL]: serializeMounts(clean),
    });
  });

  it('mountsOf is null with no container object', async () => {
    const { executor } = await harness();
    expect(await executor.mountsOf('sb1')).toBeNull();
  });
});

describe('journal under runsc', () => {
  it('declared binds log as declared_bind with their mode; the stock line is unchanged', async () => {
    // The harness leaves containerRuntime unset: runsc, the production default.
    const { executor, lines } = await harness();
    await executor.create('sb1', {
      mounts: { ...ATTACHMENTS, sessions: true },
    });
    const mountLines = lines
      .filter((l) => l.msg === 'sandbox.mount')
      .map((l) => l.fields as Record<string, unknown>);
    expect(mountLines.map((f) => [f.mountPath, f.source, f.mode])).toEqual([
      ['/mnt/session/outputs', 'docker_bind', undefined],
      ['/mnt/l0/attachments', 'declared_bind', 'ro'],
      ['/mnt/session/sessions', 'declared_bind', 'rw'],
    ]);
    expect(Object.keys(mountLines[0] ?? {})).not.toContain('mode');
  });
});

describe('the wake convergence through the label', () => {
  it('a ledger change rebuilds the shell with the new binds; an unchanged one unpauses', async () => {
    const { db, executor, created, dataDir, stock } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    createSandbox(db, {
      id: 'sb1',
      name: 'userbox',
      nodeId: 'node-test',
      policy: {
        freezeAfterSeconds: 60,
        stopAfterSeconds: 120,
        archiveAfterSeconds: null,
      },
      mounts: serializeMounts(ATTACHMENTS),
    });
    let row = await freezeSandbox(db, executor, 'sb1', 'idle_reclaim');
    row = await wakeSandbox(db, executor, row);
    expect(created).toHaveLength(1);

    updateMounts(db, 'sb1', serializeMounts({ sessions: true }));
    row = await freezeSandbox(db, executor, 'sb1', 'idle_reclaim');
    row = await wakeSandbox(db, executor, row);
    expect(row.state).toBe('active');
    expect(created).toHaveLength(2);
    expect(created[1]?.HostConfig?.Binds).toEqual([
      ...stock,
      `${path.join(dataDir, 'mnt', 'sb1')}/.dormice/sessions:/mnt/session/sessions`,
    ]);
    expect(created[1]?.Labels?.[MOUNTS_LABEL]).toBe('{"sessions":true}');
  });

  it('P5: a never-declared row with a never-declared shell is never asked and never rebuilt', async () => {
    const { db, executor, created } = await harness();
    await executor.create('sb1');
    createSandbox(db, {
      id: 'sb1',
      name: 'userbox',
      nodeId: 'node-test',
      policy: {
        freezeAfterSeconds: 60,
        stopAfterSeconds: 120,
        archiveAfterSeconds: null,
      },
    });
    const mountsOf = vi.spyOn(executor, 'mountsOf');
    const row = await freezeSandbox(db, executor, 'sb1', 'idle_reclaim');
    await wakeSandbox(db, executor, row);
    expect(mountsOf).not.toHaveBeenCalled();
    expect(created).toHaveLength(1);
  });
});

describe('the wake convergence through the actual Binds tuples (review F3)', () => {
  const SOURCE = (dataDir: string) =>
    path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');

  it('label unchanged but the private tuple is missing: drifted, one rebuild restores it', async () => {
    const { db, executor, created, dataDir, editBinds } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    rowFor(db, ATTACHMENTS);
    editBinds((b) => b.filter((x) => !x.includes('/mnt/l0/')));
    expect((await executor.mountsOf('sb1'))?.targets).toEqual({
      '/mnt/l0/attachments': 'drifted',
    });
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
    expect(created[1]?.HostConfig?.Binds).toContain(
      `${SOURCE(dataDir)}:/mnt/l0/attachments:ro`,
    );
    expect((await executor.mountsOf('sb1'))?.targets).toEqual({
      '/mnt/l0/attachments': 'mounted',
    });
    // Converged: the next wake is the unpause path again.
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
  });

  it.each([
    ['a rw mode', (src: string) => `${src}:/mnt/l0/attachments`],
    ['a foreign source', () => '/etc:/mnt/l0/attachments:ro'],
  ])('label unchanged but the tuple carries %s: drifted, rebuilt', async (_, bad) => {
    const { db, executor, created, dataDir, editBinds } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    rowFor(db, ATTACHMENTS);
    editBinds((b) =>
      b.map((x) => (x.includes('/mnt/l0/') ? bad(SOURCE(dataDir)) : x)),
    );
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
  });

  it('a declared-target bind the label does not account for is drift', async () => {
    const { db, executor, created, editBinds } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    rowFor(db, ATTACHMENTS);
    editBinds((b) => [...b, '/tmp:/mnt/session/sessions']);
    expect((await executor.mountsOf('sb1'))?.targets).toMatchObject({
      '/mnt/session/sessions': 'drifted',
    });
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
  });

  it('a safe skip never loops: the link still there, wake after wake unpauses the same shell', async () => {
    const { db, executor, created, mnt, dataDir } = await harness();
    await mkdir(`${mnt}/.dormice`, { recursive: true });
    const elsewhere = path.join(dataDir, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, `${mnt}/.dormice/sessions`);
    await executor.create('sb1', { mounts: { sessions: true } });
    rowFor(db, { sessions: true });
    expect((await executor.mountsOf('sb1'))?.targets).toEqual({
      '/mnt/session/sessions': 'skipped',
    });
    await freezeAndWake(db, executor);
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(1);
  });

  it('a skipped source that became usable again is realized by exactly one rebuild', async () => {
    const { db, executor, created, mnt, dataDir } = await harness();
    await mkdir(`${mnt}/.dormice`, { recursive: true });
    const elsewhere = path.join(dataDir, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, `${mnt}/.dormice/sessions`);
    await executor.create('sb1', { mounts: { sessions: true } });
    rowFor(db, { sessions: true });
    await rm(`${mnt}/.dormice/sessions`);
    expect((await executor.mountsOf('sb1'))?.targets).toEqual({
      '/mnt/session/sessions': 'drifted',
    });
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
    expect(created[1]?.HostConfig?.Binds).toContain(
      `${mnt}/.dormice/sessions:/mnt/session/sessions`,
    );
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
  });
});

describe('the wake convergence across a host reboot and a failing preparation (review F3, r3)', () => {
  const DIGEST = 'a'.repeat(64);

  it('保留 exited 壳的 overlay 冷唤醒（重启前盘未挂载场景）: the disk is mounted before the tuples are judged — the overlay tuple stays correct, the old shell is started', async () => {
    const {
      db,
      executor,
      created,
      mnt,
      dataDir,
      lines,
      crash,
      oldShellStarts,
    } = await harness();
    disk.mounted = new Set();
    // An overlay-backed disk: marker on the disk root, a snapshot on the
    // host. create() leaves both in place; the overlay attaches at launch.
    await mkdir(mnt, { recursive: true });
    await writeFile(
      path.join(mnt, 'home-overlay.json'),
      JSON.stringify({ version: 1, image: 'tpl:1', digest: DIGEST }),
    );
    await mkdir(path.join(dataDir, 'home-templates', DIGEST, 'home'), {
      recursive: true,
    });
    const mounts: SandboxMounts = { sessions: true };
    await executor.create('sb1', { mounts });
    const sessionsBind = `${mnt}/upper/.dormice/sessions:/mnt/session/sessions`;
    expect(created[0]?.HostConfig?.Binds).toContain(sessionsBind);
    const row = rowFor(db, mounts);
    // The sandbox dies, then the host reboots: loop and overlay mounts are
    // kernel memory — gone; the disk's content is back only once mounted.
    crash();
    const image = path.join(dataDir, 'disk-content');
    await rename(mnt, image);
    await mkdir(mnt);
    disk.mounted.clear();
    disk.onMount = async (target) => {
      if (target === mnt && !disk.mounted?.has(mnt)) {
        await rm(mnt, { recursive: true });
        await rename(image, mnt);
      }
    };
    lines.length = 0;
    const woken = await wakeSandbox(db, executor, row);
    expect(woken.state).toBe('active');
    expect(created).toHaveLength(1);
    expect(oldShellStarts()).toBe(1);
    expect(lines.some((l) => l.msg === 'sandbox.mount_reverify_failed')).toBe(
      false,
    );
    expect((await executor.mountsOf('sb1'))?.targets).toEqual({
      '/mnt/session/sessions': 'mounted',
    });
  });

  it('chown 失败持续 N 次冷唤醒不换壳→修复条件后收敛: a sessions source the host cannot prepare is unprepared, retried each wake, swapped exactly once after it succeeds', async () => {
    const { db, executor, created, mnt, stock, lines } = await harness();
    disk.mounted = new Set();
    const sessionsDir = `${mnt}/.dormice/sessions`;
    const refuse = async (p: unknown) => {
      if (String(p) === sessionsDir) {
        throw Object.assign(new Error(`EPERM: chown ${String(p)}`), {
          code: 'EPERM',
        });
      }
    };
    vi.mocked(chown).mockImplementation(refuse);
    const mounts: SandboxMounts = { sessions: true };
    await executor.create('sb1', { mounts });
    rowFor(db, mounts);
    expect(created[0]?.HostConfig?.Binds).toEqual(stock);
    expect(created[0]?.Labels?.[UNPREPARED_LABEL]).toBe(
      '["/mnt/session/sessions"]',
    );
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_skipped')?.fields,
    ).toMatchObject({
      mountPath: '/mnt/session/sessions',
      cause: 'unprepared',
    });
    // A read is read-only: unprepared, nothing retried.
    expect((await executor.mountsOf('sb1'))?.targets).toEqual({
      '/mnt/session/sessions': 'unprepared',
    });
    lines.length = 0;
    for (let i = 0; i < 3; i++) await freezeAndWake(db, executor);
    expect(created).toHaveLength(1);
    const failed = lines.filter(
      (l) => l.msg === 'sandbox.mount_prepare_failed',
    );
    expect(failed).toHaveLength(3);
    for (const l of failed) {
      expect(l.fields).toMatchObject({
        mountPath: '/mnt/session/sessions',
        reason: expect.stringMatching(/EPERM/),
      });
    }
    await expect(lstat(sessionsDir)).rejects.toThrow(/ENOENT/);
    // The host recovers: the next cold wake prepares it and swaps once.
    vi.mocked(chown).mockImplementation(async () => {});
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
    expect(created[1]?.HostConfig?.Binds).toEqual([
      ...stock,
      `${sessionsDir}:/mnt/session/sessions`,
    ]);
    expect(created[1]?.Labels?.[UNPREPARED_LABEL]).toBeUndefined();
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
  });

  it('review F3 part 2 (r4): a persistent probe error (lstat EIO) on a recorded-unprepared source never aborts the cold wake — the frozen shell is kept, and swapped exactly once after the host recovers', async () => {
    const { db, executor, created, mnt, stock, lines } = await harness();
    disk.mounted = new Set();
    const sessionsDir = `${mnt}/.dormice/sessions`;
    const real = (
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      )
    ).lstat;
    const eio = ((p: Parameters<typeof real>[0]) =>
      String(p) === sessionsDir
        ? Promise.reject(
            Object.assign(new Error(`EIO: i/o error, lstat '${sessionsDir}'`), {
              code: 'EIO',
            }),
          )
        : real(p)) as typeof real;
    vi.mocked(lstat).mockImplementation(eio);
    const mounts: SandboxMounts = { sessions: true };
    await executor.create('sb1', { mounts });
    const row = rowFor(db, mounts);
    expect(created[0]?.HostConfig?.Binds).toEqual(stock);
    expect(created[0]?.Labels?.[UNPREPARED_LABEL]).toBe(
      '["/mnt/session/sessions"]',
    );
    // A plain read answers too — the same error, the same verdict.
    expect((await executor.mountsOf('sb1'))?.targets).toEqual({
      '/mnt/session/sessions': 'unprepared',
    });
    lines.length = 0;
    for (let i = 0; i < 3; i++) {
      const woken = await freezeAndWake(db, executor);
      expect(woken.state).toBe('active');
      expect(woken.id).toBe(row.id);
    }
    expect(created).toHaveLength(1);
    expect(
      lines.filter((l) => l.msg === 'sandbox.mount_probe_failed'),
    ).toHaveLength(3);
    const failed = lines.filter(
      (l) => l.msg === 'sandbox.mount_prepare_failed',
    );
    expect(failed).toHaveLength(3);
    for (const l of failed) {
      expect(l.fields).toMatchObject({
        mountPath: '/mnt/session/sessions',
        backingDir: sessionsDir,
        reason: expect.stringMatching(/EIO/),
      });
    }
    // The host recovers: the next cold wake prepares it and swaps once.
    vi.mocked(lstat).mockImplementation(real);
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
    expect(created[1]?.HostConfig?.Binds).toEqual([
      ...stock,
      `${sessionsDir}:/mnt/session/sessions`,
    ]);
    expect(created[1]?.Labels?.[UNPREPARED_LABEL]).toBeUndefined();
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
    expect((await executor.mountsOf('sb1'))?.targets).toEqual({
      '/mnt/session/sessions': 'mounted',
    });
  });

  it('review F3 part 2 (r4): a probe error on a target the birth did NOT record unprepared stays an error — no shell is swapped on an unexplained host error', async () => {
    const { executor, created, mnt, editBinds } = await harness();
    // Born with the bind, which then goes missing — not a recorded failure.
    await executor.create('sb1', { mounts: { sessions: true } });
    editBinds((b) => b.filter((x) => !x.endsWith(':/mnt/session/sessions')));
    const sessionsDir = `${mnt}/.dormice/sessions`;
    const real = (
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      )
    ).lstat;
    vi.mocked(lstat).mockImplementation(((p: Parameters<typeof real>[0]) =>
      String(p) === sessionsDir
        ? Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }))
        : real(p)) as typeof real);
    await expect(executor.mountsOf('sb1')).rejects.toThrow(/EIO/);
    expect(created).toHaveLength(1);
  });
});

describe('private source directories under the entry limit at birth (review F6, r3)', () => {
  const NOTES: SandboxMounts = {
    readonly: [
      { name: 'attachments', source: { kind: 'private' } },
      { name: 'notes', source: { kind: 'private' } },
    ],
  };

  it('a birth with no room for a new source skips it recorded unprepared — nothing made, the birth goes on', async () => {
    const { executor, dataDir, mnt } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const l0 = path.join(dataDir, 'mounts', 'sb1', 'l0');
    const lines: Array<{ msg: string; fields?: object }> = [];
    // Held: the root sb1, l0, attachments = 3 (r4: the root counts);
    // `notes` would make it 4.
    const out = await declaredBinds('sb1', NOTES, {
      dataDir,
      homeRoot: async () => mnt,
      ensureOwnDir: async () => true,
      log: (msg, fields) => lines.push({ msg, fields }),
      maxEntries: 3,
    });
    expect(out).toEqual({
      binds: [`${l0}/attachments:/mnt/l0/attachments:ro`],
      unprepared: ['/mnt/l0/notes'],
    });
    expect(await readdir(l0)).toEqual(['attachments']);
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_skipped')?.fields,
    ).toMatchObject({ mountPath: '/mnt/l0/notes', cause: 'unprepared' });
  });

  it('a birth reclaims the sources of names the declaration no longer carries — a name switch never strands the old directory', async () => {
    const { db, executor, created, dataDir, lines } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    rowFor(db, ATTACHMENTS);
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'big', content: Buffer.from('payload') },
    ]);
    const l0 = path.join(dataDir, 'mounts', 'sb1', 'l0');
    const notesOnly: SandboxMounts = {
      readonly: [{ name: 'notes', source: { kind: 'private' } }],
    };
    updateMounts(db, 'sb1', serializeMounts(notesOnly));
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
    expect(created[1]?.HostConfig?.Binds).toContain(
      `${l0}/notes:/mnt/l0/notes:ro`,
    );
    expect(await readdir(l0)).toEqual(['notes']);
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_source_reclaimed')?.fields,
    ).toMatchObject({ sandboxId: 'sb1', mount: 'attachments' });
    expect(await executor.stagedBytesOf('sb1')).toEqual({ notes: 0 });
  });

  const THREE_NEW: SandboxMounts = {
    readonly: ['notes', 'refs', 'logs'].map((name) => ({
      name,
      source: { kind: 'private' as const },
    })),
  };

  it('r4: a first birth whose sources do not fit makes none of them — not even the source root; every name recorded unprepared', async () => {
    const { executor, dataDir, created } = await harness({
      mountMaxEntries: 4,
    });
    // The root sb1, l0 and three names = 5 entries, limit 4.
    await executor.create('sb1', { mounts: THREE_NEW });
    expect(await readdir(dataDir)).not.toContain('mounts');
    expect(JSON.parse(created[0]?.Labels?.[UNPREPARED_LABEL] ?? '[]')).toEqual([
      '/mnt/l0/logs',
      '/mnt/l0/notes',
      '/mnt/l0/refs',
    ]);
  });

  it('r4: a birth planned whole — keeping one full source and adding three names past the limit reclaims nothing and makes nothing; the kept name still binds', async () => {
    const { executor, dataDir, mnt } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'big', content: Buffer.from('payload') },
    ]);
    const mounts = path.join(dataDir, 'mounts');
    const l0 = path.join(mounts, 'sb1', 'l0');
    // A leftover of an earlier name: reclaimable, but the plan as a whole
    // (5 held, 1 reclaimable, 3 new = 7) is past 6 — so it stays too.
    await mkdir(path.join(l0, 'old'));
    const before = await treeOf(mounts);
    const lines: Array<{ msg: string; fields?: object }> = [];
    const out = await declaredBinds(
      'sb1',
      {
        readonly: [
          { name: 'attachments', source: { kind: 'private' } },
          ...(THREE_NEW.readonly ?? []),
        ],
      },
      {
        dataDir,
        homeRoot: async () => mnt,
        ensureOwnDir: async () => true,
        log: (msg, fields) => lines.push({ msg, fields }),
        maxEntries: 6,
      },
    );
    expect(out).toEqual({
      binds: [`${l0}/attachments:/mnt/l0/attachments:ro`],
      unprepared: ['/mnt/l0/notes', '/mnt/l0/refs', '/mnt/l0/logs'],
    });
    expect(await treeOf(mounts)).toEqual(before);
    expect(
      lines.find((l) => l.msg === 'sandbox.mounts_prepare_refused')?.fields,
    ).toMatchObject({ held: 5, reclaimable: 1, adds: 3, limit: 6 });
    expect(lines.some((l) => l.msg === 'sandbox.mount_source_reclaimed')).toBe(
      false,
    );
  });

  it('r4: what a birth reclaims is counted in its plan — a switch that fits only once the old cache goes reclaims it and makes every new name', async () => {
    const { executor, dataDir, mnt } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'big', content: Buffer.from('payload') },
    ]);
    const l0 = path.join(dataDir, 'mounts', 'sb1', 'l0');
    // 4 held − 2 reclaimed (attachments, big) + 3 new = 5.
    const out = await declaredBinds('sb1', THREE_NEW, {
      dataDir,
      homeRoot: async () => mnt,
      ensureOwnDir: async () => true,
      log: () => {},
      maxEntries: 5,
    });
    expect(out.unprepared).toEqual([]);
    expect((await readdir(l0)).sort()).toEqual(['logs', 'notes', 'refs']);
  });

  it('r4: a private name switched through HTTP updateMounts, past the limit at the cold wake — the whole tree unchanged, the new names unprepared, the old cache kept; wake after wake keeps the shell', async () => {
    const { db, executor, created, dataDir, lines } = await harness({
      mountMaxEntries: 4,
    });
    rowFor(db, ATTACHMENTS);
    await executor.create('sb1', { mounts: ATTACHMENTS });
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'big', content: Buffer.from('payload') },
    ]);
    const config = loadConfig({
      DORMICE_DB_PATH: ':memory:',
      DORMICE_NODE_ID: 'node-test',
      DORMICE_API_TOKEN: 'test-token-test-token-test-token',
    });
    const app = buildApp({
      config,
      db,
      executor,
      locks: new KeyedQueue(),
      logger: false,
    });
    const res = await app.inject({
      method: 'POST',
      url: '/updateMounts',
      headers: { authorization: 'Bearer test-token-test-token-test-token' },
      payload: { name: 'userbox', mounts: THREE_NEW },
    });
    expect(res.statusCode).toBe(200);
    const mounts = path.join(dataDir, 'mounts');
    const before = await treeOf(mounts);
    // 4 held (sb1, l0, attachments, big) − 2 reclaimable + 3 new = 5 > 4.
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
    expect(await treeOf(mounts)).toEqual(before);
    expect(JSON.parse(created[1]?.Labels?.[UNPREPARED_LABEL] ?? '[]')).toEqual([
      '/mnt/l0/logs',
      '/mnt/l0/notes',
      '/mnt/l0/refs',
    ]);
    expect(
      (created[1]?.HostConfig?.Binds ?? []).some((b) => b.includes('/mnt/l0/')),
    ).toBe(false);
    // The retry each cold wake only plans: still no room, nothing made,
    // the shell kept.
    await freezeAndWake(db, executor);
    expect(created).toHaveLength(2);
    expect(await treeOf(mounts)).toEqual(before);
    expect(
      lines.filter((l) => l.msg === 'sandbox.mount_prepare_failed'),
    ).toHaveLength(3);
    expect(await executor.mountsOf('sb1')).toMatchObject({
      targets: {
        '/mnt/l0/notes': 'unprepared',
        '/mnt/l0/refs': 'unprepared',
        '/mnt/l0/logs': 'unprepared',
      },
    });
    await app.close();
  });

  it('r5: a cold wake that keeps the private name and only adds sessions never scans the kept cache — an lstat EIO on an old cached file still births the new shell with both binds', async () => {
    const { db, executor, created, dataDir, mnt, stock } = await harness();
    rowFor(db, ATTACHMENTS);
    await executor.create('sb1', { mounts: ATTACHMENTS });
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'cached/old', content: Buffer.from('payload') },
    ]);
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const cached = path.join(source, 'cached', 'old');
    const real = (
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      )
    ).lstat;
    vi.mocked(lstat).mockImplementation(((p: Parameters<typeof real>[0]) =>
      String(p) === cached
        ? Promise.reject(
            Object.assign(new Error(`EIO: i/o error, lstat '${cached}'`), {
              code: 'EIO',
            }),
          )
        : real(p)) as typeof real);
    const withSessions: SandboxMounts = { ...ATTACHMENTS, sessions: true };
    updateMounts(db, 'sb1', serializeMounts(withSessions));
    const woken = await freezeAndWake(db, executor);
    expect(woken.state).toBe('active');
    // The old shell removed, the new one built — nothing made or counted
    // for the kept name, so the unreadable cache never came into it.
    expect(created).toHaveLength(2);
    expect(created[1]?.HostConfig?.Binds).toEqual([
      ...stock,
      `${source}:/mnt/l0/attachments:ro`,
      `${mnt}/.dormice/sessions:/mnt/session/sessions`,
    ]);
    expect(created[1]?.Labels?.[UNPREPARED_LABEL]).toBeUndefined();
    expect(
      vi.mocked(lstat).mock.calls.some(([p]) => String(p) === cached),
    ).toBe(false);
    vi.mocked(lstat).mockImplementation(real);
    expect(await readFile(cached, 'utf8')).toBe('payload');
    expect(await executor.mountsOf('sb1')).toEqual({
      declared: withSessions,
      targets: {
        '/mnt/l0/attachments': 'mounted',
        '/mnt/session/sessions': 'mounted',
      },
    });
  });

  it('r5: a birth that adds a name still counts the whole tree first — the kept cache included', async () => {
    const { executor, dataDir, mnt } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'big', content: Buffer.from('payload') },
    ]);
    const mounts = path.join(dataDir, 'mounts');
    const before = await treeOf(mounts);
    const lines: Array<{ msg: string; fields?: object }> = [];
    // Held: sb1, l0, attachments, big = 4; `notes` makes 5, limit 4.
    const out = await declaredBinds(
      'sb1',
      {
        readonly: [
          { name: 'attachments', source: { kind: 'private' } },
          { name: 'notes', source: { kind: 'private' } },
        ],
      },
      {
        dataDir,
        homeRoot: async () => mnt,
        ensureOwnDir: async () => true,
        log: (msg, fields) => lines.push({ msg, fields }),
        maxEntries: 4,
      },
    );
    expect(out.unprepared).toEqual(['/mnt/l0/notes']);
    expect(await treeOf(mounts)).toEqual(before);
    expect(
      lines.find((l) => l.msg === 'sandbox.mounts_prepare_refused')?.fields,
    ).toMatchObject({ held: 4, reclaimable: 0, adds: 1, limit: 4 });
  });

  it('a reclaim never follows a link planted among the sources', async () => {
    const { executor, dataDir, mnt } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const l0 = path.join(dataDir, 'mounts', 'sb1', 'l0');
    const elsewhere = path.join(dataDir, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, 'precious'), 'x');
    await symlink(elsewhere, path.join(l0, 'planted'));
    await declaredBinds('sb1', ATTACHMENTS, {
      dataDir,
      homeRoot: async () => mnt,
      ensureOwnDir: async () => true,
      log: () => {},
    });
    expect(await readdir(l0)).toEqual(['attachments']);
    expect(await readdir(elsewhere)).toEqual(['precious']);
  });
});

describe('stageMountFiles (host side)', () => {
  it('publishes regular files atomically under the private source, parents created, no temp left behind', async () => {
    const { executor, dataDir, lines } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const result = await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'a.txt', content: Buffer.from('alpha') },
      { path: 'deep/er/b.bin', content: Buffer.from([1, 2, 3]) },
    ]);
    expect(result).toEqual({ stagedBytes: 8 });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    expect(await readFile(path.join(source, 'a.txt'), 'utf8')).toBe('alpha');
    expect([...(await readFile(path.join(source, 'deep/er/b.bin')))]).toEqual([
      1, 2, 3,
    ]);
    expect((await readdir(source)).sort()).toEqual(['a.txt', 'deep']);
    // Overwrite counts the replaced bytes out, not twice.
    expect(
      await executor.stageMountFiles('sb1', 'attachments', [
        { path: 'a.txt', content: Buffer.from('a') },
      ]),
    ).toEqual({ stagedBytes: 4 });
    expect(lines.filter((l) => l.msg === 'sandbox.mount_staged')).toHaveLength(
      2,
    );
  });

  it('a path running through a file, onto a directory, or through a symlink is a conflict — nothing written', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'f', content: Buffer.from('x') },
      { path: 'd/inner', content: Buffer.from('x') },
    ]);
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const outside = path.join(dataDir, 'outside');
    await mkdir(outside);
    await symlink(outside, path.join(source, 'link'));
    for (const p of ['f/x', 'd', 'link/escape']) {
      await expect(
        executor.stageMountFiles('sb1', 'attachments', [
          { path: 'ok-first', content: Buffer.from('x') },
          { path: p, content: Buffer.from('x') },
        ]),
      ).rejects.toThrow(MountStageError);
    }
    expect(await readdir(outside)).toEqual([]);
    await expect(stat(path.join(source, 'ok-first'))).rejects.toThrow(/ENOENT/);
  });

  it('a batch past the quota is refused whole; every private mount counts', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const stage = (
      mount: string,
      p: string,
      bytes: number,
      quotaBytes: number,
    ) =>
      stagePrivateFiles({
        dataDir,
        sandboxId: 'sb1',
        mount,
        files: [{ path: p, content: Buffer.alloc(bytes) }],
        quotaBytes,
        log: () => {},
      });
    await stage('one', 'a', 6, 10);
    const refused = stage('two', 'b', 5, 10);
    await expect(refused).rejects.toThrow(MountStageError);
    await expect(refused).rejects.toMatchObject({ reason: 'quota' });
    expect(await stage('two', 'b', 4, 10)).toEqual({ stagedBytes: 10 });
  });

  it('review F6: the quota holds at the staging peak — an overwrite needs room for old and new together', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const stage = (bytes: number, fill: number) =>
      stagePrivateFiles({
        dataDir,
        sandboxId: 'sb1',
        mount: 'attachments',
        files: [{ path: 'a', content: Buffer.alloc(bytes, fill) }],
        quotaBytes: 10,
        log: () => {},
      });
    expect(await stage(6, 1)).toEqual({ stagedBytes: 6 });
    // 6 held + 6 incoming = 12 at the moment before the rename.
    const refused = stage(6, 2);
    await expect(refused).rejects.toMatchObject({ reason: 'quota' });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    expect((await stat(path.join(source, 'a'))).size).toBe(6);
    // The very bytes it holds cost nothing: not rewritten (r4).
    expect(await stage(6, 1)).toEqual({ stagedBytes: 6 });
    // 6 + 4 = 10 fits; afterwards only the 4 remain.
    expect(await stage(4, 3)).toEqual({ stagedBytes: 4 });
    expect(await readdir(source)).toEqual(['a']);
  });

  it('review F6: entries are bounded too — empty files and directories cost no bytes but are counted, at the peak', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const stage = (paths: string[], maxEntries: number) =>
      stagePrivateFiles({
        dataDir,
        sandboxId: 'sb1',
        mount: 'attachments',
        files: paths.map((p) => ({ path: p, content: Buffer.alloc(0) })),
        quotaBytes: 10,
        maxEntries,
        log: () => {},
      });
    // Held: the root, l0, attachments = 3 (r4). Batch: 2 new directories
    // + 2 files = 7.
    await expect(stage(['d/e/f', 'g'], 6)).rejects.toMatchObject({
      reason: 'quota',
    });
    expect(await stage(['d/e/f', 'g'], 7)).toEqual({ stagedBytes: 0 });
    // Held 7; overwriting g (with other bytes) needs its temp alongside: 8.
    const overwrite = (maxEntries: number) =>
      stagePrivateFiles({
        dataDir,
        sandboxId: 'sb1',
        mount: 'attachments',
        files: [{ path: 'g', content: Buffer.from('x') }],
        quotaBytes: 10,
        maxEntries,
        log: () => {},
      });
    await expect(overwrite(7)).rejects.toMatchObject({ reason: 'quota' });
    expect(await overwrite(8)).toEqual({ stagedBytes: 1 });
    // The bytes g already holds need no temp: 7 held is enough (r4).
    expect(await overwrite(7)).toEqual({ stagedBytes: 1 });
  });

  it('review F5: names that merely start with dots stage like any name; a NAME_MAX segment stages (the temp name is short); one byte more is a conflict, never ENAMETOOLONG', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const longest = 'n'.repeat(255);
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: '..notes', content: Buffer.from('1') },
      { path: '...', content: Buffer.from('2') },
      { path: '.hidden/..x', content: Buffer.from('3') },
      { path: longest, content: Buffer.from('4') },
      // Multi-byte: 85 × 3 bytes = 255.
      { path: `d/${'€'.repeat(85)}`, content: Buffer.from('5') },
    ]);
    expect(await readFile(path.join(source, '..notes'), 'utf8')).toBe('1');
    expect(await readFile(path.join(source, '...'), 'utf8')).toBe('2');
    expect(await readFile(path.join(source, '.hidden', '..x'), 'utf8')).toBe(
      '3',
    );
    expect(await readFile(path.join(source, longest), 'utf8')).toBe('4');
    expect((await readdir(source)).sort()).toEqual(
      ['...', '..notes', '.hidden', 'd', longest].sort(),
    );
    for (const p of ['n'.repeat(256), `d/${'€'.repeat(85)}x`, 'a/../b']) {
      const refused = executor.stageMountFiles('sb1', 'attachments', [
        { path: p, content: Buffer.from('x') },
      ]);
      await expect(refused).rejects.toThrow(MountStageError);
      await expect(refused).rejects.toMatchObject({ reason: 'invalid' });
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    'review F5: two phases — a write failing midway publishes nothing and leaves no temp behind',
    async () => {
      const { executor, dataDir } = await harness();
      await executor.create('sb1', { mounts: ATTACHMENTS });
      const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
      await executor.stageMountFiles('sb1', 'attachments', [
        { path: 'keep', content: Buffer.from('old') },
        { path: 'locked/seed', content: Buffer.from('s') },
      ]);
      await chmod(path.join(source, 'locked'), 0o555);
      try {
        await expect(
          executor.stageMountFiles('sb1', 'attachments', [
            { path: 'keep', content: Buffer.from('new') },
            { path: 'fresh', content: Buffer.from('f') },
            { path: 'locked/denied', content: Buffer.from('d') },
          ]),
        ).rejects.toThrow(/EACCES/);
      } finally {
        await chmod(path.join(source, 'locked'), 0o755);
      }
      expect(await readFile(path.join(source, 'keep'), 'utf8')).toBe('old');
      expect((await readdir(source)).sort()).toEqual(['keep', 'locked']);
      expect(await readdir(path.join(source, 'locked'))).toEqual(['seed']);
    },
  );

  /** Every path below dir, relative — the whole tree, to assert a refusal left it as it was. */
  /** A relative path whose staging spells a host path of exactly `bytes` bytes (the target itself the longest). */
  const pathOfBytes = (mountDir: string, bytes: number): string => {
    const segs: string[] = [];
    let remaining = bytes - Buffer.byteLength(mountDir) - 1;
    while (remaining > 250) {
      segs.push('d'.repeat(150));
      remaining -= 151;
    }
    segs.push('f'.repeat(remaining));
    return segs.join('/');
  };

  it('review F5 (r3): a path whose full host path passes PATH_MAX is refused up front — ASCII or multibyte, many segments each legal — nothing made', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const before = await treeOf(path.join(dataDir, 'mounts'));
    for (const p of [
      pathOfBytes(source, 4096),
      Array.from({ length: 30 }, () => 's'.repeat(200)).join('/'),
      // 1402 JS characters, 4162 UTF-8 bytes: every segment 180 bytes.
      Array.from({ length: 23 }, () => '€'.repeat(60)).join('/'),
    ]) {
      const refused = executor.stageMountFiles('sb1', 'attachments', [
        { path: 'ok', content: Buffer.from('x') },
        { path: p, content: Buffer.from('x') },
      ]);
      await expect(refused).rejects.toThrow(MountStageError);
      await expect(refused).rejects.toMatchObject({ reason: 'invalid' });
    }
    expect(await treeOf(path.join(dataDir, 'mounts'))).toEqual(before);
  });

  it.skipIf(process.platform !== 'linux')(
    'review F5 (r3): a host path of exactly MOUNT_PATH_MAX_BYTES stages; one byte more is refused',
    async () => {
      const { executor, dataDir } = await harness();
      await executor.create('sb1', { mounts: ATTACHMENTS });
      const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
      const p = pathOfBytes(source, 4095);
      await executor.stageMountFiles('sb1', 'attachments', [
        { path: p, content: Buffer.from('edge') },
      ]);
      expect(await readFile(path.join(source, p), 'utf8')).toBe('edge');
      await expect(
        executor.stageMountFiles('sb1', 'attachments', [
          { path: pathOfBytes(source, 4096), content: Buffer.from('x') },
        ]),
      ).rejects.toMatchObject({ reason: 'invalid' });
    },
  );

  it('review F5 part 1 (r4): a target within the limit whose TEMP alone passes it is refused up front — nothing made', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const before = await treeOf(path.join(dataDir, 'mounts'));
    // The directory spells 4080 bytes: the target `x` 4082 (fits), its
    // 27-byte temp beside it 4108 (does not).
    const rel = `${pathOfBytes(source, 4080)}/x`;
    expect(Buffer.byteLength(path.join(source, rel))).toBeLessThanOrEqual(4095);
    const refused = executor.stageMountFiles('sb1', 'attachments', [
      { path: rel, content: Buffer.from('x') },
    ]);
    await expect(refused).rejects.toThrow(MountStageError);
    await expect(refused).rejects.toMatchObject({
      reason: 'invalid',
      message: expect.stringMatching(/4108-byte host path/),
    });
    expect(await treeOf(path.join(dataDir, 'mounts'))).toEqual(before);
  });

  /** An errno error as node:fs answers it. */
  const errno = (code: string) =>
    Object.assign(new Error(`${code}: injected`), { code });
  const actualFs = () =>
    vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

  it.each([
    ['a directory of the batch (mkdir), after levels were made', 'mkdir'],
    ['the temp (open)', 'open'],
    ['the first rename, nothing published yet', 'rename'],
    ['the quota scan (lstat)', 'lstat'],
  ] as const)('review F5 part 1 (r4): a host answering ENAMETOOLONG at %s is a 400 — the new source directory and every level this call made taken back, the tree exactly as it was', async (_, step) => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'held', content: Buffer.from('h') },
    ]);
    const mounts = path.join(dataDir, 'mounts');
    const before = await treeOf(mounts);
    const fs = await actualFs();
    const notes = path.join(mounts, 'sb1', 'l0', 'notes');
    if (step === 'mkdir') {
      // notes, notes/a, notes/a/b made; notes/a/b/c refused.
      vi.mocked(mkdir).mockImplementation((async (
        p: Parameters<typeof fs.mkdir>[0],
        o?: Parameters<typeof fs.mkdir>[1],
      ) => {
        if (String(p) === path.join(notes, 'a', 'b', 'c')) {
          throw errno('ENAMETOOLONG');
        }
        return fs.mkdir(p, o);
      }) as typeof fs.mkdir);
    } else if (step === 'open') {
      vi.mocked(open).mockImplementation((async (
        p: Parameters<typeof fs.open>[0],
        ...rest: unknown[]
      ) => {
        if (String(p).includes('.stage-')) throw errno('ENAMETOOLONG');
        return (fs.open as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.open);
    } else if (step === 'rename') {
      vi.mocked(rename).mockImplementationOnce(async () => {
        throw errno('ENAMETOOLONG');
      });
    } else {
      const held = path.join(mounts, 'sb1', 'l0', 'attachments', 'held');
      vi.mocked(lstat).mockImplementation(((
        p: Parameters<typeof fs.lstat>[0],
      ) =>
        String(p) === held
          ? Promise.reject(errno('ENAMETOOLONG'))
          : fs.lstat(p)) as typeof fs.lstat);
    }
    const refused = executor.stageMountFiles('sb1', 'notes', [
      { path: 'top', content: Buffer.from('t') },
      { path: 'a/b/c/deep', content: Buffer.from('d') },
    ]);
    await expect(refused).rejects.toThrow(MountStageError);
    await expect(refused).rejects.toMatchObject({ reason: 'invalid' });
    expect(await treeOf(mounts)).toEqual(before);
  });

  it.each([
    ['the first rename (ENAMETOOLONG) and the rm of a temp (EIO)', 'rename'],
    ['the temp (ENAMETOOLONG) and the rmdir of the new source (EIO)', 'open'],
  ] as const)('review F5 part 1 (r5): a host failing at %s — the take-back refused, the tree NOT as it was: a 500 naming nothing published, never a 400; the retry after the host recovers converges', async (_, step) => {
    const { executor, dataDir, lines } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const mounts = path.join(dataDir, 'mounts');
    const before = await treeOf(mounts);
    const fs = await actualFs();
    const notes = path.join(mounts, 'sb1', 'l0', 'notes');
    if (step === 'rename') {
      vi.mocked(rename).mockImplementationOnce(async () => {
        throw errno('ENAMETOOLONG');
      });
      vi.mocked(rm).mockImplementationOnce(async () => {
        throw errno('EIO');
      });
    } else {
      vi.mocked(open).mockImplementationOnce(async () => {
        throw errno('ENAMETOOLONG');
      });
      vi.mocked(rmdir).mockImplementation((async (
        p: Parameters<typeof fs.rmdir>[0],
      ) => {
        if (String(p) === notes) throw errno('EIO');
        return fs.rmdir(p);
      }) as typeof fs.rmdir);
    }
    const batch = [
      { path: 'top', content: Buffer.from('t') },
      { path: 'a/b/c/deep', content: Buffer.from('d') },
    ];
    const failed = executor.stageMountFiles('sb1', 'notes', batch);
    await expect(failed).rejects.toThrow(MountPublishError);
    await expect(failed).rejects.toMatchObject({
      published: [],
      unpublished: ['top', 'a/b/c/deep'],
      message: expect.stringMatching(
        /ENAMETOOLONG.*1 temp\(s\) or directories it made could not be removed.*retry the batch whole/,
      ),
    });
    // Honest: the tree did change — what the host refused is still there.
    const after = await treeOf(mounts);
    expect(after).not.toEqual(before);
    expect(after).toContain(path.join('sb1', 'l0', 'notes'));
    const cleanup = lines.find((l) => l.msg === 'sandbox.mount_cleanup_failed')
      ?.fields as { left: Array<{ path: string }> };
    expect(cleanup.left.map((l) => l.path)).toEqual([
      step === 'rename' ? expect.stringMatching(/notes\/\.stage-/) : notes,
    ]);
    // The host recovers: the same batch converges, no temp left anywhere.
    vi.mocked(rmdir).mockImplementation(fs.rmdir);
    expect(await executor.stageMountFiles('sb1', 'notes', batch)).toEqual({
      stagedBytes: 2,
    });
    expect(await treeOf(notes)).toEqual([
      'a',
      path.join('a', 'b'),
      path.join('a', 'b', 'c'),
      path.join('a', 'b', 'c', 'deep'),
      'top',
    ]);
  });

  it('r7: a failure before publishing with a refused take-back offers the batch whole alone — no directory was synced, so the already-identical file listed as published may still be unsynced, and the unpublished ones alone would not sync it', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const nested = path.join(source, 'nested');
    const fs = await actualFs();
    const batch = [
      { path: 'a', content: Buffer.from('a') },
      { path: 'nested/b', content: Buffer.from('b') },
      { path: 'nested/c', content: Buffer.from('c') },
    ];
    // The r6 reproduction's first try: `a` renamed, nested/b's rename and
    // then the root's fsync failing — `a` in place, its directory unsynced.
    vi.mocked(rename)
      .mockImplementationOnce(fs.rename)
      .mockImplementationOnce(async () => {
        throw errno('EIO');
      });
    let dirOpens: string[] = [];
    let failRootSync = true;
    // Armed for the second try: nested/b's temp opens, nested/c's fails.
    let nestedTemps: number | null = null;
    vi.mocked(open).mockImplementation((async (
      p: Parameters<typeof fs.open>[0],
      flags?: unknown,
      ...rest: unknown[]
    ) => {
      if (flags === 'r') {
        dirOpens.push(String(p));
        if (failRootSync && String(p) === source) throw errno('EIO');
      }
      if (
        nestedTemps !== null &&
        String(p).startsWith(path.join(nested, '.stage-')) &&
        ++nestedTemps === 2
      ) {
        throw errno('EIO');
      }
      return (fs.open as (...a: unknown[]) => unknown)(p, flags, ...rest);
    }) as typeof fs.open);
    await expect(
      executor.stageMountFiles('sb1', 'attachments', batch),
    ).rejects.toMatchObject({
      published: ['a'],
      message: expect.stringMatching(/durable failed too/),
    });
    // The batch whole again: nested/c's temp open fails and nested/b's
    // temp cannot be removed — before anything was published.
    failRootSync = false;
    nestedTemps = 0;
    vi.mocked(rm).mockImplementationOnce(async () => {
      throw errno('EIO');
    });
    dirOpens = [];
    const failed = executor.stageMountFiles('sb1', 'attachments', batch);
    await expect(failed).rejects.toThrow(MountPublishError);
    await expect(failed).rejects.toMatchObject({
      published: ['a'],
      unpublished: ['nested/b', 'nested/c'],
      message: expect.stringMatching(
        /before anything was published.*could not be removed.*retry the batch whole.*staging only the unpublished ones would not sync the directories of those listed as published, whose durability this try never confirmed$/,
      ),
    });
    await expect(failed).rejects.not.toMatchObject({
      message: expect.stringMatching(/or stage the unpublished ones/),
    });
    // Why the subset is not offered: this path synced no directory…
    expect(dirOpens).toEqual([]);
    nestedTemps = null;
    // …the unpublished ones alone sync only their own directory…
    await executor.stageMountFiles('sb1', 'attachments', batch.slice(1));
    expect(dirOpens).toEqual([nested]);
    // …the batch whole syncs every directory it lands in, the root too.
    dirOpens = [];
    expect(await executor.stageMountFiles('sb1', 'attachments', batch)).toEqual(
      { stagedBytes: 3 },
    );
    expect(dirOpens.sort()).toEqual([source, nested]);
  });

  it.skipIf(process.platform !== 'darwin')(
    "review F5 part 1 (r4): macOS's own PATH_MAX (1024) is shorter than MOUNT_PATH_MAX_BYTES — a 2000-byte path into a new source is a 400 and leaves no source directory behind",
    async () => {
      const { executor, dataDir } = await harness();
      await executor.create('sb1', { mounts: ATTACHMENTS });
      const mounts = path.join(dataDir, 'mounts');
      const before = await treeOf(mounts);
      const notes = path.join(mounts, 'sb1', 'l0', 'notes');
      const refused = executor.stageMountFiles('sb1', 'notes', [
        { path: pathOfBytes(notes, 2000), content: Buffer.from('x') },
      ]);
      await expect(refused).rejects.toThrow(MountStageError);
      await expect(refused).rejects.toMatchObject({ reason: 'invalid' });
      expect(await treeOf(mounts)).toEqual(before);
    },
  );

  it('review F5 part 2 (r3): a rename failing midway publishes file by file — published ones new, the rest old, every unpublished temp and made directory removed; the retry converges', async () => {
    const { executor, dataDir, lines } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'keep', content: Buffer.from('old') },
    ]);
    const real = (
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      )
    ).rename;
    vi.mocked(rename)
      .mockImplementationOnce(real)
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('EIO: i/o error, rename'), {
          code: 'EIO',
        });
      });
    const batch = [
      { path: 'a', content: Buffer.from('new-a') },
      { path: 'keep', content: Buffer.from('new') },
      { path: 'sub/dir/c', content: Buffer.from('new-c') },
    ];
    const failed = executor.stageMountFiles('sb1', 'attachments', batch);
    await expect(failed).rejects.toThrow(MountPublishError);
    await expect(failed).rejects.toMatchObject({
      published: ['a'],
      unpublished: ['keep', 'sub/dir/c'],
      message: expect.stringMatching(/retry the batch/),
    });
    expect(await readFile(path.join(source, 'a'), 'utf8')).toBe('new-a');
    expect(await readFile(path.join(source, 'keep'), 'utf8')).toBe('old');
    // No temp anywhere, and the directories only the unpublished file
    // needed are gone with it.
    expect(await treeOf(source)).toEqual(['a', 'keep']);
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_publish_failed')?.fields,
    ).toMatchObject({ sandboxId: 'sb1', published: 1, unpublished: 2 });
    // The batch is idempotent: retried whole, it converges.
    expect(await executor.stageMountFiles('sb1', 'attachments', batch)).toEqual(
      { stagedBytes: 13 },
    );
    expect(await readFile(path.join(source, 'keep'), 'utf8')).toBe('new');
    expect(await readFile(path.join(source, 'sub/dir/c'), 'utf8')).toBe(
      'new-c',
    );
  });

  it('review F5 part 2 (r4): the batch retried whole converges at the quota edge — what the failed try published costs nothing the second time', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const fs = await actualFs();
    // Held: the root, l0, attachments = 3 entries, 0 bytes. The batch's
    // peak: 2 bytes, 3 + 2 temps = 5 entries — exactly the limits.
    const stage = () =>
      stagePrivateFiles({
        dataDir,
        sandboxId: 'sb1',
        mount: 'attachments',
        files: [
          { path: 'a', content: Buffer.from('a') },
          { path: 'b', content: Buffer.from('b') },
        ],
        quotaBytes: 2,
        maxEntries: 5,
        log: () => {},
      });
    vi.mocked(rename)
      .mockImplementationOnce(fs.rename)
      .mockImplementationOnce(async () => {
        throw errno('EIO');
      });
    await expect(stage()).rejects.toMatchObject({
      published: ['a'],
      unpublished: ['b'],
    });
    // Now held: 1 byte, 4 entries. Counting `a` again would need 3 bytes
    // and 6 entries — the original batch could never be retried.
    expect(await stage()).toEqual({ stagedBytes: 2 });
    expect(await readFile(path.join(source, 'a'), 'utf8')).toBe('a');
    expect(await readFile(path.join(source, 'b'), 'utf8')).toBe('b');
    expect(await treeOf(source)).toEqual(['a', 'b']);
  });

  it('review F5 part 2 (r4): a directory fsync failing after every rename is a 500 with nothing unpublished; the batch retried whole at the exact quota syncs the directories again and succeeds', async () => {
    const { executor, dataDir, lines } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const fs = await actualFs();
    const stage = () =>
      stagePrivateFiles({
        dataDir,
        sandboxId: 'sb1',
        mount: 'attachments',
        files: [
          { path: 'a', content: Buffer.from('aa') },
          { path: 'sub/b', content: Buffer.from('bb') },
        ],
        quotaBytes: 4,
        log: (msg, fields) => lines.push({ msg, fields }),
      });
    let dirOpens: string[] = [];
    vi.mocked(open).mockImplementation((async (
      p: Parameters<typeof fs.open>[0],
      flags?: unknown,
      ...rest: unknown[]
    ) => {
      if (flags === 'r') {
        dirOpens.push(String(p));
        if (String(p) === source) throw errno('EIO');
      }
      return (fs.open as (...a: unknown[]) => unknown)(p, flags, ...rest);
    }) as typeof fs.open);
    const failed = stage();
    await expect(failed).rejects.toThrow(MountPublishError);
    await expect(failed).rejects.toMatchObject({
      published: ['a', 'sub/b'],
      unpublished: [],
      message: expect.stringMatching(
        /durable failed.*retry the batch whole.*no subset to stage/,
      ),
    });
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_publish_failed')?.fields,
    ).toMatchObject({ published: 2, unpublished: 0 });
    // Retried whole with 4 bytes held and a quota of 4: nothing is
    // rewritten, every directory it lands in is synced again.
    vi.mocked(open).mockImplementation((async (
      p: Parameters<typeof fs.open>[0],
      flags?: unknown,
      ...rest: unknown[]
    ) => {
      if (flags === 'r') dirOpens.push(String(p));
      return (fs.open as (...a: unknown[]) => unknown)(p, flags, ...rest);
    }) as typeof fs.open);
    dirOpens = [];
    expect(await stage()).toEqual({ stagedBytes: 4 });
    expect(dirOpens.sort()).toEqual([source, path.join(source, 'sub')]);
    expect(
      vi.mocked(open).mock.calls.filter(([p]) => String(p).includes('.stage-')),
    ).toHaveLength(2); // the first try's temps only
    expect(
      lines.filter((l) => l.msg === 'sandbox.mount_staged').at(-1)?.fields,
    ).toMatchObject({ files: 2, unchanged: 2, bytes: 0, stagedBytes: 4 });
  });

  it('r6: a rename failing and then a directory fsync failing too offers the batch whole alone — the unpublished ones land elsewhere and would not sync the published one again', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const fs = await actualFs();
    vi.mocked(rename)
      .mockImplementationOnce(fs.rename)
      .mockImplementationOnce(async () => {
        throw errno('EIO');
      });
    let dirOpens: string[] = [];
    let failSync = true;
    vi.mocked(open).mockImplementation((async (
      p: Parameters<typeof fs.open>[0],
      flags?: unknown,
      ...rest: unknown[]
    ) => {
      if (flags === 'r') {
        dirOpens.push(String(p));
        if (failSync && String(p) === source) throw errno('EIO');
      }
      return (fs.open as (...a: unknown[]) => unknown)(p, flags, ...rest);
    }) as typeof fs.open);
    const batch = [
      { path: 'a', content: Buffer.from('a') },
      { path: 'sub/b', content: Buffer.from('b') },
    ];
    const failed = executor.stageMountFiles('sb1', 'attachments', batch);
    await expect(failed).rejects.toMatchObject({
      published: ['a'],
      unpublished: ['sub/b'],
      message: expect.stringMatching(
        /durable failed too.*retry the batch whole.*staging only the unpublished ones would not sync the published ones again$/,
      ),
    });
    await expect(failed).rejects.not.toMatchObject({
      message: expect.stringMatching(/or stage the unpublished ones/),
    });
    failSync = false;
    // The unpublished one alone syncs only its own directory…
    dirOpens = [];
    await executor.stageMountFiles('sb1', 'attachments', [
      batch[1] as (typeof batch)[1],
    ]);
    expect(dirOpens).toEqual([path.join(source, 'sub')]);
    // …the batch whole syncs every directory it lands in.
    dirOpens = [];
    expect(await executor.stageMountFiles('sb1', 'attachments', batch)).toEqual(
      { stagedBytes: 2 },
    );
    expect(dirOpens.sort()).toEqual([source, path.join(source, 'sub')]);
  });

  it('review F5 part 2 (r4): a temp or directory the cleanup cannot remove is logged and named in the 500, never swallowed', async () => {
    const { executor, dataDir, lines } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const fs = await actualFs();
    vi.mocked(rename)
      .mockImplementationOnce(fs.rename)
      .mockImplementationOnce(async () => {
        throw errno('EIO');
      });
    vi.mocked(rm).mockImplementation(async () => {
      throw errno('EBUSY');
    });
    vi.mocked(rmdir).mockImplementation(async () => {
      throw errno('EACCES');
    });
    const failed = executor.stageMountFiles('sb1', 'attachments', [
      { path: 'a', content: Buffer.from('a') },
      { path: 'sub/b', content: Buffer.from('b') },
    ]);
    await expect(failed).rejects.toThrow(MountPublishError);
    await expect(failed).rejects.toMatchObject({
      published: ['a'],
      unpublished: ['sub/b'],
      message: expect.stringMatching(
        /2 leftover temp\(s\) or directories could not be removed/,
      ),
    });
    const cleanup = lines.find((l) => l.msg === 'sandbox.mount_cleanup_failed')
      ?.fields as { left: Array<{ path: string; reason: string }> };
    expect(cleanup).toMatchObject({ sandboxId: 'sb1', mount: 'attachments' });
    expect(cleanup.left.map((l) => l.path)).toEqual([
      expect.stringMatching(/sub\/\.stage-/),
      path.join(source, 'sub'),
    ]);
    expect(cleanup.left.map((l) => l.reason)).toEqual([
      expect.stringMatching(/EBUSY/),
      expect.stringMatching(/EACCES/),
    ]);
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_publish_failed')?.fields,
    ).toMatchObject({ leftover: 2 });
  });

  it.each([
    ['the batch whole', ['a', 'b']],
    ['the unpublished ones only', ['b']],
  ] as const)('review F5 part 2 (r5): a cleanup that failed once never strands the retry — at both peak limits (bytes and entries), %s converges; the leftover temp is removed before the quota check', async (_, retried) => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const fs = await actualFs();
    const lines: Array<{ msg: string; fields?: object }> = [];
    const content: Record<string, Buffer> = {
      a: Buffer.from('a'),
      b: Buffer.from('b'),
    };
    // Held: the root, l0, attachments = 3 entries, 0 bytes. The first
    // try's peak: 2 bytes, 3 + 2 temps = 5 entries — exactly the limits.
    const stage = (paths: readonly string[]) =>
      stagePrivateFiles({
        dataDir,
        sandboxId: 'sb1',
        mount: 'attachments',
        files: paths.map((p) => ({ path: p, content: content[p] as Buffer })),
        quotaBytes: 2,
        maxEntries: 5,
        log: (msg, fields) => lines.push({ msg, fields }),
      });
    vi.mocked(rename)
      .mockImplementationOnce(fs.rename)
      .mockImplementationOnce(async () => {
        throw errno('EIO');
      });
    vi.mocked(rm).mockImplementationOnce(async () => {
      throw errno('EBUSY');
    });
    await expect(stage(['a', 'b'])).rejects.toMatchObject({
      published: ['a'],
      unpublished: ['b'],
      message: expect.stringMatching(
        /1 leftover.*the next staging into this sandbox tries again to remove leftover temps before its quota check — one the host still refuses stays counted.*or stage the unpublished ones/,
      ),
    });
    // What the failure left: `a` published, b's temp still there — held
    // now 2 bytes and 5 entries. Counted, b's retry would need 3 and 6.
    const left = (await treeOf(source)).filter((p) => p !== 'a');
    expect(left).toEqual([
      expect.stringMatching(/^\.stage-[0-9a-f]{16}\.tmp$/),
    ]);
    expect(await stage(retried)).toEqual({ stagedBytes: 2 });
    expect(await treeOf(source)).toEqual(['a', 'b']);
    expect(await readFile(path.join(source, 'b'), 'utf8')).toBe('b');
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_temps_swept')?.fields,
    ).toEqual({
      sandboxId: 'sb1',
      mount: 'attachments',
      swept: [path.join(source, left[0] as string)],
    });
  });

  it('review F5 part 2 (r5): a leftover temp the host still refuses to remove stays counted — a 413, logged; the retry after the host recovers converges', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const lines: Array<{ msg: string; fields?: object }> = [];
    const stale = path.join(source, '.stage-0123456789abcdef.tmp');
    await writeFile(stale, 'x');
    const stage = () =>
      stagePrivateFiles({
        dataDir,
        sandboxId: 'sb1',
        mount: 'attachments',
        files: [{ path: 'a', content: Buffer.from('a') }],
        quotaBytes: 1,
        log: (msg, fields) => lines.push({ msg, fields }),
      });
    vi.mocked(rm).mockImplementationOnce(async () => {
      throw errno('EBUSY');
    });
    await expect(stage()).rejects.toMatchObject({ reason: 'quota' });
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_cleanup_failed')?.fields,
    ).toMatchObject({
      left: [{ path: stale, reason: expect.stringMatching(/EBUSY/) }],
    });
    expect(await stage()).toEqual({ stagedBytes: 1 });
    expect(await treeOf(source)).toEqual(['a']);
  });

  it('review F5 part 2 (r5): the daemon refuses a segment spelled like its own temp, as the schema does — nothing made', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const mounts = path.join(dataDir, 'mounts');
    const before = await treeOf(mounts);
    const refused = executor.stageMountFiles('sb1', 'attachments', [
      { path: 'x/.stage-0123456789abcdef.tmp', content: Buffer.from('x') },
    ]);
    await expect(refused).rejects.toThrow(MountStageError);
    await expect(refused).rejects.toMatchObject({ reason: 'invalid' });
    expect(await treeOf(mounts)).toEqual(before);
  });

  it("review F6 (r3): a new mount's own source directories are counted before any is made — a refusal leaves the tree exactly as it was", async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const mounts = path.join(dataDir, 'mounts');
    const before = await treeOf(mounts);
    // Held: the root, l0, attachments = 3. Staging one file into the
    // not-yet-made `notes` source: its directory + the file = 2 more.
    const stage = (maxEntries: number) =>
      stagePrivateFiles({
        dataDir,
        sandboxId: 'sb1',
        mount: 'notes',
        files: [{ path: 'n', content: Buffer.alloc(0) }],
        quotaBytes: 10,
        maxEntries,
        log: () => {},
      });
    await expect(stage(4)).rejects.toMatchObject({ reason: 'quota' });
    expect(await treeOf(mounts)).toEqual(before);
    expect(await stage(5)).toEqual({ stagedBytes: 0 });
    expect(await readdir(path.join(mounts, 'sb1', 'l0'))).toEqual(
      expect.arrayContaining(['attachments', 'notes']),
    );
  });

  it('review F7: a path given twice, or running through another path of the same batch, is a conflict — nothing written', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    for (const batch of [
      ['a', 'b', 'a'],
      ['x/y', 'x'],
      ['x', 'x/y/z'],
    ]) {
      const refused = executor.stageMountFiles(
        'sb1',
        'attachments',
        batch.map((p) => ({ path: p, content: Buffer.from(p) })),
      );
      await expect(refused).rejects.toMatchObject({ reason: 'conflict' });
    }
    expect(await readdir(source)).toEqual([]);
  });

  it('review decision ⑦: stagedBytesOf reads bytes per private source, creates nothing, and refuses an unproven chain', async () => {
    const { executor, dataDir } = await harness();
    expect(await executor.stagedBytesOf('sb1')).toEqual({});
    await expect(lstat(path.join(dataDir, 'mounts'))).rejects.toThrow(/ENOENT/);
    await executor.create('sb1', {
      mounts: {
        readonly: [
          { name: 'attachments', source: { kind: 'private' } },
          { name: 'refs', source: { kind: 'private' } },
        ],
      },
    });
    await executor.stageMountFiles('sb1', 'refs', [
      { path: 'a', content: Buffer.alloc(3) },
      { path: 'd/b', content: Buffer.alloc(4) },
    ]);
    expect(await executor.stagedBytesOf('sb1')).toEqual({
      attachments: 0,
      refs: 7,
    });
    await rm(path.join(dataDir, 'mounts', 'sb1'), { recursive: true });
    const elsewhere = path.join(dataDir, 'elsewhere');
    await mkdir(path.join(elsewhere, 'l0', 'x'), { recursive: true });
    await symlink(elsewhere, path.join(dataDir, 'mounts', 'sb1'));
    await expect(executor.stagedBytesOf('sb1')).rejects.toThrow(
      UnsafeMountSourceError,
    );
  });

  it('refuses when the disk is gone', async () => {
    const { executor } = await harness();
    await expect(
      executor.stageMountFiles('sb1', 'attachments', [
        { path: 'a', content: Buffer.from('x') },
      ]),
    ).rejects.toThrow(/disk sb1 is absent, cannot stage/);
  });
});

describe('restart of an exited shell re-proves declared sources (review F1)', () => {
  it('a sessions link planted while running: the old shell is never started — a fresh one is built without it, reported', async () => {
    const {
      executor,
      created,
      stock,
      mnt,
      lines,
      crash,
      dataDir,
      oldShellStarts,
    } = await harness();
    const mounts: SandboxMounts = { ...ATTACHMENTS, sessions: true };
    await executor.create('sb1', { mounts });
    // The sandbox, running, swaps its sessions directory for a link to a
    // host path, then dies: Docker would re-resolve the bind at start.
    const elsewhere = path.join(dataDir, 'host-secrets');
    await mkdir(elsewhere);
    await rm(`${mnt}/.dormice/sessions`, { recursive: true });
    await symlink(elsewhere, `${mnt}/.dormice/sessions`);
    crash();
    lines.length = 0;
    await executor.start('sb1', { mounts });
    // Spied directly: the old shell's own start was never called — not
    // even briefly — the fresh shell started through its create answer.
    expect(oldShellStarts()).toBe(0);
    expect(created).toHaveLength(2);
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    expect(created[1]?.HostConfig?.Binds).toEqual([
      ...stock,
      `${source}:/mnt/l0/attachments:ro`,
    ]);
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_reverify_failed')?.fields,
    ).toMatchObject({
      sandboxId: 'sb1',
      unproven: [
        {
          bind: `${mnt}/.dormice/sessions:/mnt/session/sessions`,
          reason: expect.stringMatching(/symlink/),
        },
      ],
    });
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_skipped')?.fields,
    ).toMatchObject({ mountPath: '/mnt/session/sessions' });
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it('a private source swapped for a link between exit and restart is refused the same way', async () => {
    const { executor, created, stock, crash, dataDir, lines, oldShellStarts } =
      await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const elsewhere = path.join(dataDir, 'elsewhere');
    await mkdir(elsewhere);
    await rm(source, { recursive: true });
    await symlink(elsewhere, source);
    crash();
    await executor.start('sb1', { mounts: ATTACHMENTS });
    expect(oldShellStarts()).toBe(0);
    expect(created).toHaveLength(2);
    expect(created[1]?.HostConfig?.Binds).toEqual(stock);
    expect(lines.some((l) => l.msg === 'sandbox.mount_reverify_failed')).toBe(
      true,
    );
  });

  it('sources still proven: the surviving shell is started as it is, nothing logged', async () => {
    const { executor, created, crash, lines, oldShellStarts } = await harness();
    await executor.create('sb1', {
      mounts: { ...ATTACHMENTS, sessions: true },
    });
    crash();
    await executor.start('sb1', {
      mounts: { ...ATTACHMENTS, sessions: true },
    });
    expect(oldShellStarts()).toBe(1);
    expect(created).toHaveLength(1);
    expect(lines.some((l) => l.msg === 'sandbox.mount_reverify_failed')).toBe(
      false,
    );
  });

  it('P5: a shell without declared binds is never re-proven — the restart path is what it always was', async () => {
    const { executor, created, crash, lines, mnt, dataDir } = await harness();
    await executor.create('sb1');
    const elsewhere = path.join(dataDir, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, `${mnt}/.dormice/sessions`);
    crash();
    await executor.start('sb1');
    expect(created).toHaveLength(1);
    expect(lines.some((l) => l.msg === 'sandbox.mount_reverify_failed')).toBe(
      false,
    );
  });
});

describe('private source root anchored at dataDir (review F2)', () => {
  it('a planted link at dataDir/mounts/<id> skips the bind and reports it — nothing made through it, the birth goes on', async () => {
    const { executor, created, stock, dataDir, lines } = await harness();
    const elsewhere = path.join(dataDir, 'elsewhere');
    await mkdir(elsewhere);
    await mkdir(path.join(dataDir, 'mounts'));
    await symlink(elsewhere, path.join(dataDir, 'mounts', 'sb1'));
    await executor.create('sb1', { mounts: ATTACHMENTS });
    expect(created[0]?.HostConfig?.Binds).toEqual(stock);
    expect(await readdir(elsewhere)).toEqual([]);
    expect(
      lines.find((l) => l.msg === 'sandbox.mount_skipped')?.fields,
    ).toMatchObject({ sandboxId: 'sb1', mountPath: '/mnt/l0/attachments' });
  });

  it.each([
    ['dataDir/mounts', ['mounts']],
    ['dataDir/mounts/<id>', ['mounts', 'sb1']],
    ['dataDir/mounts/<id>/l0', ['mounts', 'sb1', 'l0']],
    ['dataDir/mounts/<id>/l0/<name>', ['mounts', 'sb1', 'l0', 'attachments']],
  ])('staging refuses a link at %s — nothing written outside', async (_, segs) => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1');
    const outside = path.join(dataDir, 'outside');
    await mkdir(outside);
    const at = path.join(dataDir, ...segs);
    await mkdir(path.dirname(at), { recursive: true });
    await symlink(outside, at);
    await expect(
      executor.stageMountFiles('sb1', 'attachments', [
        { path: 'a.txt', content: Buffer.from('x') },
      ]),
    ).rejects.toThrow(UnsafeMountSourceError);
    expect(await readdir(outside)).toEqual([]);
  });

  it('a non-directory in the chain is refused too', async () => {
    const { executor, dataDir } = await harness();
    await executor.create('sb1');
    await mkdir(path.join(dataDir, 'mounts', 'sb1'), { recursive: true });
    await writeFile(path.join(dataDir, 'mounts', 'sb1', 'l0'), 'file');
    await expect(
      executor.stageMountFiles('sb1', 'attachments', [
        { path: 'a.txt', content: Buffer.from('x') },
      ]),
    ).rejects.toThrow(/not a real directory/);
  });

  it('teardown refuses a linked source root with a line — the link target survives, teardown still completes', async () => {
    const { executor, dataDir, lines } = await harness();
    await executor.create('sb1');
    const outside = path.join(dataDir, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'precious'), 'keep');
    await mkdir(path.join(dataDir, 'mounts'));
    await symlink(outside, path.join(dataDir, 'mounts', 'sb1'));
    await executor.removeDisk('sb1');
    expect(await readdir(outside)).toEqual(['precious']);
    expect(
      lines.find((l) => l.msg === 'sandbox.mounts_remove_refused')?.fields,
    ).toMatchObject({ sandboxId: 'sb1' });
    expect(lines.some((l) => l.msg === 'sandbox.mounts_removed')).toBe(false);
  });

  it('realDirChain: absent without create, made level by level with it, a trusted anchor may itself be a link', async () => {
    const { dataDir } = await harness();
    const real = path.join(dataDir, 'real-anchor');
    await mkdir(real);
    const anchor = path.join(dataDir, 'anchor-link');
    await symlink(real, anchor);
    expect(await realDirChain(anchor, ['a', 'b'])).toBe('absent');
    const made: string[] = [];
    expect(
      await realDirChain(anchor, ['a', 'b'], {
        from: 0,
        make: async (d) => {
          made.push(path.relative(anchor, d));
          await mkdir(d);
        },
      }),
    ).toBe('ok');
    expect(made).toEqual(['a', path.join('a', 'b')]);
    await expect(realDirChain(anchor, ['..', 'x'])).rejects.toThrow(
      UnsafeMountSourceError,
    );
  });
});

describe('teardown', () => {
  it('removeDisk takes dataDir/mounts/<id> along and says so; a sandbox without sources logs nothing', async () => {
    const { executor, dataDir, lines } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    await executor.stageMountFiles('sb1', 'attachments', [
      { path: 'a', content: Buffer.from('x') },
    ]);
    await writeFile(path.join(dataDir, 'keep'), '');
    await executor.removeDisk('sb1');
    await expect(stat(path.join(dataDir, 'mounts', 'sb1'))).rejects.toThrow(
      /ENOENT/,
    );
    expect(lines.filter((l) => l.msg === 'sandbox.mounts_removed')).toEqual([
      {
        msg: 'sandbox.mounts_removed',
        fields: {
          sandboxId: 'sb1',
          backingDir: path.join(dataDir, 'mounts', 'sb1'),
        },
      },
    ]);
    lines.length = 0;
    await executor.removeDisk('sb1');
    expect(lines.some((l) => l.msg === 'sandbox.mounts_removed')).toBe(false);
  });
});
