import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DockerExecutor } from './docker';

/**
 * fork#211 方案② (OMA issue #217): the overlay copy-on-write home prefill.
 * The real-engine half (mount + runsc bind, merged reads, copy-up writes)
 * is the a02 deployment exam; this pins the host-side orchestration a stub
 * Docker and stubbed execa can exercise — same split as
 * docker-teardown.test.ts. The behaviors under test: the snapshot is built
 * once per image digest and shared, the marker is what makes a disk
 * overlay-shaped (binds, persist dirs, teardown, export all follow it),
 * and every overlay failure falls back to the true copy — never to a
 * broken or silently-changed home.
 */

const chownCalls: string[] = [];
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

type Outcome = { exitCode: number; stdout?: string };

const calls: { file: string; args: string[] }[] = [];
const outcomes: Record<string, Outcome | ((args: string[]) => Outcome)> = {};

function outcomeFor(file: string, args: string[]): Outcome {
  const out = outcomes[file] ?? { exitCode: 0 };
  return typeof out === 'function' ? out(args) : out;
}

vi.mock('execa', () => ({
  execa: (file: string, args: string[], _opts?: unknown) => {
    calls.push({ file, args });
    const out = outcomeFor(file, args);
    return Promise.resolve({
      exitCode: out.exitCode,
      stdout: out.stdout ?? '',
    });
  },
}));

const DIGEST = 'a'.repeat(64);

/** A Docker stub: resolvable image identity, a donor that streams an unread archive. */
function overlayDocker(
  opts: { donorError?: Error; imageMissing?: boolean } = {},
): Docker & { donorCount: () => number } {
  let donorCount = 0;
  const docker = {
    createContainer: async (_cfg: { Image: string }) => {
      if (opts.donorError) throw opts.donorError;
      donorCount++;
      return {
        id: `donor-${donorCount}`,
        // The archive body is never read: execa is stubbed, so nothing
        // consumes the stream the real tar would.
        async getArchive(_p: { path: string }) {
          return new PassThrough();
        },
      };
    },
    getImage: (_ref: string) => ({
      inspect: async () => {
        if (opts.imageMissing) {
          throw Object.assign(new Error('no such image'), { statusCode: 404 });
        }
        return { Id: `sha256:${DIGEST}` };
      },
    }),
    getContainer: (_id: string) => ({ remove: async () => ({}) }),
  };
  return Object.assign(docker as unknown as Docker, {
    donorCount: () => donorCount,
  });
}

/** A Docker stub whose one container exists, is exited, and removes on ask. */
function inspectableDocker(): Docker {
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
              FinishedAt: '2026-11-26T00:00:00.000000000Z',
            },
            HostConfig: { NanoCpus: 1e9, PidsLimit: 4096 },
          };
        },
        async remove(_opts: { force: boolean }) {
          return {};
        },
      };
    },
  };
  return docker as unknown as Docker;
}

const logs: string[] = [];
const roots: string[] = [];

function makeExecutor(
  dataDir: string,
  docker: Docker,
  homeOverlay = true,
): DockerExecutor {
  return new DockerExecutor(
    {
      baseImage: () => 'base:1',
      registry: { address: () => null, username: 'dormice', password: 'x' },
      dataDir,
      resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
      pidsLimit: () => 4096,
      reclaimTimeoutSeconds: 1,
      homeOverlay,
      log: (m: string) => {
        logs.push(m);
      },
    },
    docker,
  );
}

async function stage(
  docker: Docker,
  homeOverlay = true,
): Promise<{ dataDir: string; mnt: string; exec: DockerExecutor }> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-overlay-'));
  roots.push(dataDir);
  const mnt = path.join(dataDir, 'mnt', 'sb1');
  await mkdir(mnt, { recursive: true });
  return { dataDir, mnt, exec: makeExecutor(dataDir, docker, homeOverlay) };
}

function callsOf(file: string): { file: string; args: string[] }[] {
  return calls.filter((c) => c.file === file);
}

/** The single call of a verb, failing the test loudly when the count is off. */
function oneCall(file: string): { file: string; args: string[] } {
  const found = callsOf(file);
  if (found.length !== 1 || found[0] === undefined) {
    throw new Error(`expected exactly one ${file} call, got ${found.length}`);
  }
  return found[0];
}

/**
 * Privates reached the way docker-persist.test.ts reaches its own: the
 * instance cast to the member shape, so the call site reads as
 * `asExecutorPrivate<IFace>(exec, 'method').method(…)`. The cast must be of
 * the INSTANCE — indexing `Record<string, T>[name]` instead extracts the
 * bare method function, and the dot-call below would read a property off a
 * function and blow up at runtime with "… is not a function" (review of
 * MR !16; the type lie hid it from tsc until the helper also tripped TS2322).
 */
function asExecutorPrivate<T extends object>(
  exec: DockerExecutor,
  _name: string,
): T {
  void _name;
  return exec as unknown as T;
}

async function markOverlay(mnt: string): Promise<void> {
  await writeFile(
    path.join(mnt, 'home-overlay.json'),
    JSON.stringify({ version: 1, image: 'tpl:1', digest: DIGEST }),
  );
}

afterEach(async () => {
  logs.length = 0;
  chownCalls.length = 0;
  calls.length = 0;
  for (const key of Object.keys(outcomes)) delete outcomes[key];
  await Promise.all(
    roots.splice(0).map((r) => rm(r, { recursive: true, force: true })),
  );
});

describe('overlay home prefill (fork#211 方案②)', () => {
  it('mounts the sandbox home copy-on-write: shared snapshot lower, disk upper, marker last', async () => {
    const { dataDir, mnt, exec } = await stage(overlayDocker());
    await exec.prefillHomeFromImage('sb1', 'tpl:1');
    const mount = oneCall('mount');
    expect(mount.args.slice(0, 4)).toEqual(['-t', 'overlay', 'overlay', '-o']);
    expect(mount.args[4]).toBe(
      `lowerdir=${path.join(dataDir, 'home-templates', DIGEST, 'home')},upperdir=${path.join(mnt, 'upper')},workdir=${path.join(mnt, 'work')}`,
    );
    expect(mount.args[5]).toBe(path.join(dataDir, 'home', 'sb1'));
    // The marker names the rebuild recipe and lands only after the mount.
    const marker = JSON.parse(
      await readFile(path.join(mnt, 'home-overlay.json'), 'utf8'),
    );
    expect(marker).toEqual({ version: 1, image: 'tpl:1', digest: DIGEST });
    // The snapshot was published atomically: no tmp dirs left behind.
    expect(await readdir(path.join(dataDir, 'home-templates'))).toEqual([
      DIGEST,
    ]);
    expect(
      (
        await stat(path.join(dataDir, 'home-templates', DIGEST, 'home'))
      ).isDirectory(),
    ).toBe(true);
    expect(
      JSON.parse(
        await readFile(
          path.join(dataDir, 'home-templates', DIGEST, 'meta.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({ image: 'tpl:1', digest: DIGEST });
    // The merged root presents the upper layer's owner: the sandbox user.
    expect(chownCalls).toContain(path.join(mnt, 'upper'));
    // The extraction went into the snapshot, never into the disk.
    expect(oneCall('tar').args).not.toContain(mnt);
    // Dormice#4: the journal reads the seed — the start marker rides ahead
    // of the flavor branches, and the overlay's own line is ms-grained
    // under the caller's label.
    expect(logs.join('\n')).toMatch(/prefill started for sb1 from tpl:1/);
    expect(logs.join('\n')).toMatch(
      /overlay-prefilled sb1 \/home\/user from tpl:1 \([0-9a-f]{12}\) in \d+ms — copy-on-write/,
    );
  });

  it('a second birth of the same image shares the snapshot: no second donor', async () => {
    const docker = overlayDocker();
    const { dataDir, exec } = await stage(docker);
    await exec.prefillHomeFromImage('sb1', 'tpl:1');
    await mkdir(path.join(dataDir, 'mnt', 'sb2'), { recursive: true });
    await makeExecutor(dataDir, docker, true).prefillHomeFromImage(
      'sb2',
      'tpl:1',
    );
    expect(docker.donorCount()).toBe(1);
    expect(callsOf('mount')).toHaveLength(2);
    const lower = `lowerdir=${path.join(dataDir, 'home-templates', DIGEST, 'home')}`;
    for (const m of callsOf('mount')) {
      expect(m.args[4]).toContain(lower);
    }
  });

  it('a mount failure falls back to the true copy: disk rebuilt, legacy seed runs', async () => {
    // The overlay mount itself fails; the loop mounts of the fallback's
    // re-provision must keep succeeding — the two shapes share the verb.
    outcomes['mount'] = (args: string[]) =>
      args[0] === '-t' ? { exitCode: 1 } : { exitCode: 0 };
    outcomes['umount'] = { exitCode: 1 };
    outcomes['mountpoint'] = { exitCode: 1 };
    outcomes['losetup'] = { exitCode: 1 };
    const { mnt, exec } = await stage(
      overlayDocker({ donorError: new Error('donor-reached') }),
    );
    await expect(exec.prefillHomeFromImage('sb1', 'tpl:1')).rejects.toThrow(
      /donor-reached/,
    );
    expect(logs.join('\n')).toMatch(/falling back to a true copy/);
    // The legacy seed's error handler tears the half-seeded disk down, the
    // same contract as before this change; create() rebuilds it empty.
    await expect(stat(path.join(mnt, 'home-overlay.json'))).rejects.toThrow();
    expect(callsOf('mkfs.ext4')).toHaveLength(1);
  });

  it('an image Docker cannot resolve to a digest is refused, not guessed — fallback engages', async () => {
    outcomes['mount'] = (args: string[]) =>
      args[0] === '-t' ? { exitCode: 1 } : { exitCode: 0 };
    outcomes['umount'] = { exitCode: 1 };
    outcomes['mountpoint'] = { exitCode: 1 };
    outcomes['losetup'] = { exitCode: 1 };
    const { exec } = await stage(
      overlayDocker({
        donorError: new Error('donor-reached'),
        imageMissing: true,
      }),
    );
    await expect(exec.prefillHomeFromImage('sb1', 'tpl:1')).rejects.toThrow(
      /donor-reached/,
    );
    expect(logs.join('\n')).toMatch(/falling back to a true copy/);
    expect(callsOf('mount')).toHaveLength(1); // the fallback's loop mount only
  });

  it('the knob off keeps the legacy true copy exactly: no mount, no snapshot, no marker', async () => {
    const docker = overlayDocker({ donorError: new Error('donor-reached') });
    const { exec } = await stage(docker, false);
    await expect(exec.prefillHomeFromImage('sb1', 'tpl:1')).rejects.toThrow(
      /donor-reached/,
    );
    expect(callsOf('mount')).toHaveLength(0);
    expect(logs.join('\n')).not.toMatch(/overlay/);
  });

  it('a non-empty disk is skipped before any overlay work', async () => {
    const docker = overlayDocker();
    const { mnt, exec } = await stage(docker);
    await mkdir(path.join(mnt, 'stray'));
    await exec.prefillHomeFromImage('sb1', 'tpl:1');
    expect(docker.donorCount()).toBe(0);
    expect(callsOf('mount')).toHaveLength(0);
    expect(logs.join('\n')).toMatch(/disk is not empty/);
  });
});

describe('the marker drives the wake paths', () => {
  it('start re-attaches a dropped overlay from the marker, idempotently', async () => {
    const { dataDir, mnt, exec } = await stage(overlayDocker());
    // Stage a disk that was born overlay-backed, its mount since dropped.
    await mkdir(path.join(mnt, 'upper'), { recursive: true });
    await mkdir(path.join(dataDir, 'home-templates', DIGEST, 'home'), {
      recursive: true,
    });
    await markOverlay(mnt);
    outcomes['mountpoint'] = { exitCode: 1 };
    const ensure = () =>
      asExecutorPrivate<{
        ensureHomeOverlayForStart(id: string): Promise<void>;
      }>(exec, 'ensureHomeOverlayForStart').ensureHomeOverlayForStart('sb1');
    await ensure();
    expect(callsOf('mount')).toHaveLength(1);
    // Second wake: still mounted, nothing to do.
    outcomes['mountpoint'] = { exitCode: 0 };
    await ensure();
    expect(callsOf('mount')).toHaveLength(1);
  });

  it('a missing snapshot is rebuilt from the recorded image', async () => {
    const docker = overlayDocker();
    const { dataDir, mnt, exec } = await stage(docker);
    await mkdir(path.join(mnt, 'upper'), { recursive: true });
    await markOverlay(mnt);
    outcomes['mountpoint'] = { exitCode: 1 };
    await asExecutorPrivate<{
      ensureHomeOverlayForStart(id: string): Promise<void>;
    }>(exec, 'ensureHomeOverlayForStart').ensureHomeOverlayForStart('sb1');
    expect(docker.donorCount()).toBe(1);
    expect(
      (
        await stat(path.join(dataDir, 'home-templates', DIGEST, 'home'))
      ).isDirectory(),
    ).toBe(true);
    expect(callsOf('mount')).toHaveLength(1);
  });

  it('a missing snapshot over a missing image is a hard stop, never a bare bind', async () => {
    const { mnt, exec } = await stage(overlayDocker({ imageMissing: true }));
    await markOverlay(mnt);
    outcomes['mountpoint'] = { exitCode: 1 };
    await expect(
      asExecutorPrivate<{
        ensureHomeOverlayForStart(id: string): Promise<void>;
      }>(exec, 'ensureHomeOverlayForStart').ensureHomeOverlayForStart('sb1'),
    ).rejects.toThrow(/cannot be rebuilt/);
    expect(callsOf('mount')).toHaveLength(0);
  });

  it('activeHomeMount binds the overlay mountpoint for a marked disk and the disk root otherwise', async () => {
    const { dataDir, mnt, exec } = await stage(overlayDocker());
    const active = () =>
      asExecutorPrivate<{ activeHomeMount(id: string): Promise<string> }>(
        exec,
        'activeHomeMount',
      ).activeHomeMount('sb1');
    expect(await active()).toBe(mnt);
    await markOverlay(mnt);
    await mkdir(path.join(dataDir, 'home-templates', DIGEST, 'home'), {
      recursive: true,
    });
    outcomes['mountpoint'] = { exitCode: 0 };
    expect(await active()).toBe(path.join(dataDir, 'home', 'sb1'));
  });

  it('persistent binds move into the upper layer so /home/user/.dormice stays the merged view', async () => {
    const { mnt, exec } = await stage(overlayDocker());
    await markOverlay(mnt);
    // Production invariant: the marker lands after attachHomeOverlay, which
    // mkdirs upper — recreate that state here (ensureOwnDir's mkdir is
    // deliberately non-recursive, it adopts, never builds, parent trees).
    await mkdir(path.join(mnt, 'upper'), { recursive: true });
    const binds = await asExecutorPrivate<{
      persistentBinds(id: string): Promise<string[]>;
    }>(exec, 'persistentBinds').persistentBinds('sb1');
    expect(binds).toEqual([
      `${path.join(mnt, 'upper', '.dormice', 'workspace')}:/workspace`,
      `${path.join(mnt, 'upper', '.dormice', 'session-outputs')}:/mnt/session/outputs`,
    ]);
  });

  it('a half-built snapshot cleans its temp tree instead of leaking it into home-templates', async () => {
    const { dataDir, exec } = await stage(
      overlayDocker({ donorError: new Error('donor wedged') }),
    );
    outcomes['umount'] = { exitCode: 1 };
    outcomes['mountpoint'] = { exitCode: 1 };
    outcomes['losetup'] = { exitCode: 1 };
    await expect(exec.prefillHomeFromImage('sb1', 'tpl:1')).rejects.toThrow(
      /donor wedged/,
    );
    expect(await readdir(path.join(dataDir, 'home-templates'))).toEqual([]);
  });
});

describe('overlay disks at the edges', () => {
  it('teardown unmounts the overlay before the ext4 disk and removes the mountpoint dir', async () => {
    const { dataDir, mnt, exec } = await stage(inspectableDocker());
    const overlayMnt = path.join(dataDir, 'home', 'sb1');
    await mkdir(overlayMnt, { recursive: true });
    outcomes['umount'] = { exitCode: 1 };
    outcomes['mountpoint'] = { exitCode: 1 };
    outcomes['losetup'] = { exitCode: 1 };
    await exec.destroy('sb1');
    expect(callsOf('umount').map((c) => c.args[0])).toEqual([overlayMnt, mnt]);
    await expect(stat(overlayMnt)).rejects.toThrow();
    await expect(
      stat(path.join(dataDir, 'disks', 'sb1.img')),
    ).rejects.toThrow();
  });

  it('a busy overlay mount keeps the disk and says so', async () => {
    const { dataDir, exec } = await stage(inspectableDocker());
    const overlayMnt = path.join(dataDir, 'home', 'sb1');
    await mkdir(overlayMnt, { recursive: true });
    outcomes['umount'] = { exitCode: 1 };
    outcomes['mountpoint'] = { exitCode: 0 };
    await expect(exec.destroy('sb1')).rejects.toThrow(
      /disk busy: .* still mounted/,
    );
    expect((await stat(overlayMnt)).isDirectory()).toBe(true);
  });

  it('export tars the merged view, not the raw disk root', async () => {
    const { dataDir, mnt, exec } = await stage(inspectableDocker());
    const img = path.join(dataDir, 'disks', 'sb1.img');
    await mkdir(path.dirname(img), { recursive: true });
    await writeFile(img, 'x');
    await markOverlay(mnt);
    await mkdir(path.join(dataDir, 'home-templates', DIGEST, 'home'), {
      recursive: true,
    });
    outcomes['mountpoint'] = { exitCode: 0 };
    const dest = path.join(dataDir, 'export.tar.zst');
    await exec.exportDisk('sb1', dest);
    expect(oneCall('tar').args).toContain(path.join(dataDir, 'home', 'sb1'));
  });

  it('export of a legacy disk stays on the disk root', async () => {
    const { dataDir, mnt, exec } = await stage(inspectableDocker());
    const img = path.join(dataDir, 'disks', 'sb1.img');
    await mkdir(path.dirname(img), { recursive: true });
    await writeFile(img, 'x');
    outcomes['mountpoint'] = { exitCode: 0 };
    const dest = path.join(dataDir, 'export.tar.zst');
    await exec.exportDisk('sb1', dest);
    expect(oneCall('tar').args).toContain(mnt);
  });
});
