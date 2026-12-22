import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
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
import { migrateDb, openDb } from '../db/db';
import { createSandbox, updateMounts } from '../db/ledger';
import { resolveBaseImage } from '../db/templates';
import { freezeSandbox, setLifecycleLogger, wakeSandbox } from '../lifecycle';
import { serializeMounts } from '../mounts';
import { configureNode } from '../testing';
import { DockerExecutor, SANDBOX_LABEL } from './docker';
import {
  MOUNTS_LABEL,
  realDirChain,
  stagePrivateFiles,
  UnsafeMountSourceError,
} from './docker-mounts';
import { MountStageError } from './executor';

vi.mock('execa', () => ({
  // Nothing is ever mounted here: mountpoint and losetup answer "no", so
  // ensureMounted mounts (a no-op) and teardown finds plain directories.
  execa: async (cmd: string) => ({
    exitCode: cmd === 'mountpoint' || cmd === 'losetup' ? 1 : 0,
    stdout: '',
  }),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  // Not root here: chown becomes a no-op instead of EPERM.
  return { ...original, chown: vi.fn(async () => {}) };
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
  await Promise.all(
    roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
  );
});

const ATTACHMENTS: SandboxMounts = {
  readonly: [{ name: 'attachments', source: { kind: 'private' } }],
};

async function harness() {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-mounts-'));
  roots.push(dataDir);
  const db = openDb(':memory:');
  migrateDb(db, fileURLToPath(new URL('../../drizzle', import.meta.url)));
  configureNode(db, { memoryGb: 1 });
  const lines: Array<{ msg: string; fields?: object | undefined }> = [];
  let status = 'absent';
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
        State: { Status: status },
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
    start: async () => {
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
    const stage = (bytes: number) =>
      stagePrivateFiles({
        dataDir,
        sandboxId: 'sb1',
        mount: 'attachments',
        files: [{ path: 'a', content: Buffer.alloc(bytes) }],
        quotaBytes: 10,
        log: () => {},
      });
    expect(await stage(6)).toEqual({ stagedBytes: 6 });
    // 6 held + 6 incoming = 12 at the moment before the rename.
    const refused = stage(6);
    await expect(refused).rejects.toMatchObject({ reason: 'quota' });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    expect((await stat(path.join(source, 'a'))).size).toBe(6);
    // 6 + 4 = 10 fits; afterwards only the 4 remain.
    expect(await stage(4)).toEqual({ stagedBytes: 4 });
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
    // Held: l0, attachments = 2. Batch: 2 new directories + 2 files = 6.
    await expect(stage(['d/e/f', 'g'], 5)).rejects.toMatchObject({
      reason: 'quota',
    });
    expect(await stage(['d/e/f', 'g'], 6)).toEqual({ stagedBytes: 0 });
    // Held 6; overwriting g needs its temp alongside: 7.
    await expect(stage(['g'], 6)).rejects.toMatchObject({ reason: 'quota' });
    expect(await stage(['g'], 7)).toEqual({ stagedBytes: 0 });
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
      await expect(refused).rejects.toMatchObject({ reason: 'conflict' });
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
    const { executor, created, stock, mnt, lines, crash, dataDir } =
      await harness();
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
    const { executor, created, stock, crash, dataDir, lines } = await harness();
    await executor.create('sb1', { mounts: ATTACHMENTS });
    const source = path.join(dataDir, 'mounts', 'sb1', 'l0', 'attachments');
    const elsewhere = path.join(dataDir, 'elsewhere');
    await mkdir(elsewhere);
    await rm(source, { recursive: true });
    await symlink(elsewhere, source);
    crash();
    await executor.start('sb1', { mounts: ATTACHMENTS });
    expect(created).toHaveLength(2);
    expect(created[1]?.HostConfig?.Binds).toEqual(stock);
    expect(lines.some((l) => l.msg === 'sandbox.mount_reverify_failed')).toBe(
      true,
    );
  });

  it('sources still proven: the surviving shell is started as it is, nothing logged', async () => {
    const { executor, created, crash, lines } = await harness();
    await executor.create('sb1', {
      mounts: { ...ATTACHMENTS, sessions: true },
    });
    crash();
    await executor.start('sb1', {
      mounts: { ...ATTACHMENTS, sessions: true },
    });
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
