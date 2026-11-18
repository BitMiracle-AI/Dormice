import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Docker from 'dockerode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DockerExecutor } from './docker';

/**
 * The disk-teardown semantics the contract cannot pin on a Mac dev box
 * (umount/mountpoint/losetup are Linux verbs): execa is stubbed per
 * command so each branch is reached on purpose, while the fs calls stay
 * real against a staged tmpdir — the assertions look at actual files,
 * not call logs. The two behaviors under test: a busy mount keeps its
 * image (no deleted-open leak), and a failed container teardown still
 * clears the disk without faking success.
 */

const calls: { file: string; args: string[] }[] = [];
const outcomes: Record<string, { exitCode: number; stdout?: string }> = {};

vi.mock('execa', () => ({
  execa: (file: string, args: string[]) => {
    calls.push({ file, args });
    const out = outcomes[file] ?? { exitCode: 0 };
    return Promise.resolve({
      exitCode: out.exitCode,
      stdout: out.stdout ?? '',
    });
  },
}));

/** A Docker client whose container exists, is exited, and removes on ask. */
function stubDocker(removeError?: Error): Docker {
  const docker = {
    getContainer(_ref: string) {
      return {
        async inspect() {
          return {
            Id: 'c0ffee',
            State: {
              Status: 'exited',
              OOMKilled: false,
              ExitCode: 0,
              Pid: 0,
              FinishedAt: '2026-11-18T03:00:00.000000000Z',
            },
            HostConfig: { NanoCpus: 1e9, PidsLimit: 4096 },
          };
        },
        async remove(_opts: { force: boolean }) {
          if (removeError) throw removeError;
          return {};
        },
      };
    },
  };
  return docker as unknown as Docker;
}

const roots: string[] = [];

async function stage(removeError?: Error): Promise<{
  img: string;
  mnt: string;
  logs: string[];
  destroy: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(tmpdir(), 'dormice-teardown-'));
  roots.push(root);
  const img = path.join(root, 'disks', 'sbx.img');
  const mnt = path.join(root, 'mnt', 'sbx');
  await mkdir(path.dirname(img), { recursive: true });
  await mkdir(mnt, { recursive: true });
  await writeFile(img, 'x');
  const logs: string[] = [];
  const executor = new DockerExecutor(
    {
      baseImage: () => 'unused',
      registry: { address: () => null, username: 'dormice', password: 'x' },
      dataDir: root,
      resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
      pidsLimit: () => 4096,
      reclaimTimeoutSeconds: 1,
      log: (msg: string) => logs.push(msg),
    },
    stubDocker(removeError),
  );
  return {
    img,
    mnt,
    logs,
    destroy: () => executor.destroy('sbx').then(() => undefined),
  };
}

describe('teardownDisk busy semantics and destroy best-effort', () => {
  afterEach(async () => {
    calls.length = 0;
    for (const key of Object.keys(outcomes)) delete outcomes[key];
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('an unmounted disk tears down clean: img and mnt gone, no loop asked', async () => {
    const t = await stage();
    outcomes['umount'] = { exitCode: 1 }; // nothing was mounted (post-reboot shape)
    outcomes['mountpoint'] = { exitCode: 1 };
    outcomes['losetup'] = { exitCode: 1 }; // no association
    await expect(t.destroy()).resolves.toBeUndefined();
    await expect(access(t.img)).rejects.toThrow();
    await expect(access(t.mnt)).rejects.toThrow();
    expect(calls.some((c) => c.file === 'losetup' && c.args[0] === '-d')).toBe(
      false,
    );
  });

  it('a busy mount keeps the image and reports clearly instead of leaking it deleted-open', async () => {
    const t = await stage();
    outcomes['umount'] = { exitCode: 1 };
    outcomes['mountpoint'] = { exitCode: 0 }; // still mounted: busy
    await expect(t.destroy()).rejects.toThrow(/disk busy: .* still mounted/);
    // The image survives — the whole point; a live holder keeps its backing
    // file addressable instead of orphaned as deleted-open.
    expect(await readFile(t.img, 'utf8')).toBe('x');
  });

  it('a surviving loop association is detached explicitly before the rm', async () => {
    const t = await stage();
    outcomes['umount'] = { exitCode: 1 };
    outcomes['mountpoint'] = { exitCode: 1 };
    outcomes['losetup'] = {
      exitCode: 0,
      stdout: `/dev/loop9: [64768]:123 (${t.img})\n`,
    };
    await expect(t.destroy()).resolves.toBeUndefined();
    expect(
      calls.some(
        (c) => c.file === 'losetup' && c.args.join(' ') === '-d /dev/loop9',
      ),
    ).toBe(true);
  });

  it('a failed container teardown still clears the disk, and the container error rethrows', async () => {
    const t = await stage(new Error('remove of c0ffee conflicted'));
    outcomes['umount'] = { exitCode: 1 };
    outcomes['mountpoint'] = { exitCode: 1 };
    outcomes['losetup'] = { exitCode: 1 };
    await expect(t.destroy()).rejects.toThrow('remove of c0ffee conflicted');
    // The disk path ran despite the container failure.
    expect(calls.some((c) => c.file === 'umount')).toBe(true);
    await expect(access(t.img)).rejects.toThrow();
    await expect(access(t.mnt)).rejects.toThrow();
  });

  it('a disk failure under the best-effort path lands in the log, never silent; the container error still wins', async () => {
    const t = await stage(new Error('remove of c0ffee conflicted'));
    outcomes['umount'] = { exitCode: 1 };
    outcomes['mountpoint'] = { exitCode: 0 }; // busy: the best-effort cleanup fails
    await expect(t.destroy()).rejects.toThrow('remove of c0ffee conflicted');
    expect(
      t.logs.some((m) =>
        m.includes('best-effort disk teardown for sbx failed'),
      ),
    ).toBe(true);
    expect(await readFile(t.img, 'utf8')).toBe('x');
  });
});
