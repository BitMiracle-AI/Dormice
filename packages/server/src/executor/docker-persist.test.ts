import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIFECYCLE_POLICY } from '@dormice/shared';
import type Docker from 'dockerode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrateDb, openDb } from '../db/db';
import { createSandbox } from '../db/ledger';
import { resolveBaseImage } from '../db/templates';
import { freezeSandbox, setLifecycleLogger, wakeSandbox } from '../lifecycle';
import { configureNode } from '../testing';
import { DockerExecutor } from './docker';

const chownCalls: string[] = [];
vi.mock('execa', () => ({ execa: async () => ({ exitCode: 0 }) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    // Not root here: record the call instead of failing with EPERM.
    chown: vi.fn(async (target: string) => {
      chownCalls.push(String(target));
    }),
  };
});

/**
 * fork#174: /workspace and /mnt/session/outputs are bound to directories on
 * the sandbox disk, so the container layer's loss at every rebuild no longer
 * takes them along. The real-engine half (write, rebuild, read back) is the
 * contract exam; this pins the host-side directory handling, which a stub
 * Docker can exercise: creation + ownership, adoption of existing
 * directories, and never following a planted symlink.
 */

const roots: string[] = [];
afterEach(async () => {
  setLifecycleLogger(undefined);
  chownCalls.length = 0;
  await Promise.all(
    roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
  );
});

async function setup(): Promise<{
  binds: () => Promise<string[]>;
  mnt: string;
  logs: string[];
}> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-persist-'));
  roots.push(dataDir);
  const mnt = path.join(dataDir, 'mnt', 'sb1');
  await mkdir(mnt, { recursive: true });
  const logs: string[] = [];
  const executor = new DockerExecutor(
    {
      baseImage: () => 'unused',
      registry: { address: () => null, username: 'dormice', password: 'x' },
      dataDir,
      resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
      pidsLimit: () => 4096,
      reclaimTimeoutSeconds: 1,
      log: (m: string) => logs.push(m),
    },
    {} as Docker,
  );
  return {
    binds: () =>
      (
        executor as unknown as {
          persistentBinds(id: string): Promise<string[]>;
        }
      ).persistentBinds('sb1'),
    mnt,
    logs,
  };
}

describe('persistentBinds (fork#174)', () => {
  it('creates the backing directories owned by uid 1000 and binds them to /workspace and /mnt/session/outputs', async () => {
    const { binds, mnt } = await setup();
    const result = await binds();
    expect(result).toEqual([
      `${mnt}/.dormice/workspace:/workspace`,
      `${mnt}/.dormice/session-outputs:/mnt/session/outputs`,
    ]);
    expect((await stat(`${mnt}/.dormice/workspace`)).isDirectory()).toBe(true);
    expect(chownCalls.sort()).toEqual([
      `${mnt}/.dormice`,
      `${mnt}/.dormice/session-outputs`,
      `${mnt}/.dormice/workspace`,
    ]);
  });

  it('a rebuild adopts existing directories as they are: same binds, nothing chowned, content kept', async () => {
    const { binds, mnt } = await setup();
    await binds();
    await writeFile(`${mnt}/.dormice/workspace/keep.txt`, 'kept');
    chownCalls.length = 0;
    expect(await binds()).toHaveLength(2);
    expect(chownCalls).toEqual([]);
    expect((await stat(`${mnt}/.dormice/workspace/keep.txt`)).size).toBe(4);
  });

  it('never follows a planted symlink: that mount is skipped, the other still works, no throw', async () => {
    const { binds, mnt, logs } = await setup();
    await mkdir(`${mnt}/.dormice`);
    await symlink('/etc', `${mnt}/.dormice/workspace`);
    const result = await binds();
    expect(result).toEqual([
      `${mnt}/.dormice/session-outputs:/mnt/session/outputs`,
    ]);
    expect(chownCalls).toEqual([`${mnt}/.dormice/session-outputs`]);
    expect(logs.join('\n')).toMatch(/\.dormice\/workspace is not a directory/);
  });

  it('a symlinked .dormice root skips every mount without touching the target', async () => {
    const { binds, mnt, logs } = await setup();
    const elsewhere = path.join(path.dirname(mnt), 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, `${mnt}/.dormice`);
    expect(await binds()).toEqual([]);
    expect(chownCalls).toEqual([]);
    expect(logs.join('\n')).toMatch(/not a directory/);
  });
});

describe('session mount journal', () => {
  it('records the runsc bind on birth, unpause and replacement on wake', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-mount-log-'));
    roots.push(dataDir);
    const db = openDb(':memory:');
    migrateDb(db, fileURLToPath(new URL('../../drizzle', import.meta.url)));
    configureNode(db, { memoryGb: 1 });
    const lines: Array<{ msg?: string | undefined; fields: object }> = [];
    setLifecycleLogger({
      info: (fields, msg) => lines.push({ msg, fields }),
    });
    let status = 'absent';
    let containerId = '';
    let config: Docker.ContainerCreateOptions;
    const container = {
      inspect: async () => {
        if (status === 'absent')
          throw Object.assign(new Error('missing'), { statusCode: 404 });
        return {
          Id: containerId,
          Config: { Image: config.Image },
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
      remove: async () => {
        status = 'absent';
      },
    };
    const docker = {
      getContainer: () => container,
      getImage: () => ({ inspect: async () => ({}) }),
      createContainer: async (options: Docker.ContainerCreateOptions) => {
        config = options;
        containerId = 'shell-' + options.Image;
        return {
          id: containerId,
          start: async () => {
            status = 'running';
          },
        };
      },
    } as unknown as Docker;
    const executor = new DockerExecutor(
      {
        baseImage: () => resolveBaseImage(db, 'original'),
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
        pidsLimit: () => 4096,
        reclaimTimeoutSeconds: 1,
        log: (msg, fields) => {
          if (fields !== undefined) lines.push({ msg, fields });
        },
      },
      docker,
      dataDir,
    );
    const id = 'sb1';
    try {
      await executor.create(id);
      createSandbox(db, {
        id,
        name: 'userbox',
        nodeId: 'node-test',
        policy: DEFAULT_LIFECYCLE_POLICY,
      });
      const first = await freezeSandbox(db, executor, id, 'idle_reclaim');
      expect((await wakeSandbox(db, executor, first)).state).toBe('active');

      const second = await freezeSandbox(db, executor, id, 'idle_reclaim');
      configureNode(db, { baseImage: 'replacement' });
      expect((await wakeSandbox(db, executor, second)).state).toBe('active');

      const mount = {
        sandboxId: id,
        filesystem: '9p',
        mountPath: '/mnt/session/outputs',
        backingDir: path.join(
          dataDir,
          'mnt',
          id,
          '.dormice',
          'session-outputs',
        ),
        source: 'docker_bind',
      };
      const transition = (from: string, to: string, trigger: string) => ({
        msg: 'sandbox.transition',
        fields: { sandboxId: id, from, to, trigger },
      });
      expect(
        lines.filter(
          ({ msg }) =>
            msg !== 'sandbox.wake' && !msg?.startsWith('sandbox.launch'),
        ),
      ).toEqual([
        {
          msg: 'sandbox.mount',
          fields: {
            ...mount,
            containerId: 'shell-original',
            trigger: 'create',
            mountState: 'mounted',
          },
        },
        transition('active', 'frozen', 'idle_reclaim'),
        {
          msg: 'sandbox.mount',
          fields: {
            ...mount,
            containerId: 'shell-original',
            trigger: 'unpause',
            mountState: 'retained',
          },
        },
        transition('frozen', 'active', 'api_request'),
        transition('active', 'frozen', 'idle_reclaim'),
        {
          msg: 'sandbox.remount',
          fields: {
            ...mount,
            containerId: 'shell-replacement',
            trigger: 'start',
            mountState: 'mounted',
          },
        },
        transition('stopped', 'active', 'api_request'),
      ]);
    } finally {
      db.$client.close();
    }
  });
});

describe('copy-up emptiness check vs ~/.dormice (fork#174)', () => {
  async function prefillOutcome(
    files: string[],
  ): Promise<'copied' | 'skipped'> {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-persist-'));
    roots.push(dataDir);
    const mnt = path.join(dataDir, 'mnt', 'sb1');
    await mkdir(mnt, { recursive: true });
    for (const name of files) await mkdir(path.join(mnt, name));
    const logs: string[] = [];
    // The donor create is the first thing past the emptiness check.
    const docker = {
      createContainer: async () => {
        throw new Error('donor-reached');
      },
    } as unknown as Docker;
    const executor = new DockerExecutor(
      {
        baseImage: () => 'unused',
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
        pidsLimit: () => 4096,
        reclaimTimeoutSeconds: 1,
        log: (m: string) => logs.push(m),
      },
      docker,
    );
    try {
      await executor.prefillHomeFromImage('sb1', 'img');
    } catch (err) {
      if (err instanceof Error && /donor-reached/.test(err.message))
        return 'copied';
      throw err;
    }
    expect(logs.join('\n')).toMatch(/disk is not empty/);
    return 'skipped';
  }

  it('a disk holding only lost+found and the .dormice launch dirs still counts as empty', async () => {
    expect(await prefillOutcome(['lost+found', '.dormice'])).toBe('copied');
  });

  it('any other entry still makes the disk non-empty', async () => {
    expect(await prefillOutcome(['lost+found', '.dormice', 'stray'])).toBe(
      'skipped',
    );
  });
});
