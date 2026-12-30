import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Docker from 'dockerode';
import { afterAll, describe, expect, it } from 'vitest';
import { describeExecutorContract } from './contract';
import { EXEC_END_SILENCE_SECONDS } from './deadline';
import { containerName, DockerExecutor } from './docker';
import { END_PROBE_MS } from './docker-streams';

/**
 * The exam's second image name: the base image tagged under an alias.
 * Physically identical to the base — the image chapter asks which *name*
 * a shell records, not what is inside.
 */
const ALT_IMAGE = 'dormice-contract-alt:latest';

/**
 * The real-machine half of the executor contract. Needs a Linux host with
 * Docker + gVisor, the base image built, and root (loop mounts, cgroups) —
 * so it only runs when explicitly armed:
 *
 *   DORMICE_DOCKER_CONTRACT=1 DORMICE_DOCKER_CONTRACT_IMAGE=dormice-base:<date> \
 *     pnpm --filter @dormice/server test docker.contract
 *
 * Everywhere else (Mac dev, CI without gVisor) it reports itself as skipped
 * instead of failing or silently passing.
 */
const image = process.env.DORMICE_DOCKER_CONTRACT_IMAGE;

if (process.env.DORMICE_DOCKER_CONTRACT === '1' && image) {
  describeExecutorContract(
    'DockerExecutor',
    async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const executor = new DockerExecutor({
        baseImage: () => image,
        // No fleet registry on the exam host: every image the contract
        // names is present (the base, and its alias tag below).
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        // Small and fast: the contract exercises lifecycle, not capacity.
        // A static closure, not a ledger read: the contract exam runs the
        // executor bare, without a daemon or its settings row.
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
        pidsLimit: () => 256,
        reclaimTimeoutSeconds: 45,
      });
      // Idempotent: re-tagging the same target is a no-op, and the tag is
      // removed once after the whole file (afterAll below).
      await new Docker()
        .getImage(image)
        .tag({ repo: 'dormice-contract-alt', tag: 'latest' });
      return {
        executor,
        // The prune analog: remove the container object straight through
        // the engine, leaving the disk behind.
        vanishContainer: async (sandboxId: string) => {
          await new Docker()
            .getContainer(containerName(sandboxId))
            .remove({ force: true });
        },
        // The unordered-death analog: a SIGKILL straight through the
        // engine, the exited container left as the runtime leaves it.
        crashContainer: async (sandboxId: string) => {
          const container = new Docker().getContainer(containerName(sandboxId));
          await container.kill();
          await container.wait({ condition: 'not-running' });
        },
        baseImage: image,
        altImage: ALT_IMAGE,
        imageOf: async (sandboxId: string) => {
          const info = await new Docker()
            .getContainer(containerName(sandboxId))
            .inspect();
          return info.Config.Image;
        },
      };
    },
    // Real containers under gVisor take seconds per operation.
    { timeoutMs: 120_000 },
  );

  /**
   * Docker-only: the pids cap is a host-side cgroup value; the fake models
   * the number but not the physics. Several executors over one data dir
   * play "the operator changed pidsLimit in settings" (a live read in
   * production; closures here); the container stays the same object
   * throughout — the point is that no rebuild happens.
   */
  describe('DockerExecutor: an existing shell follows the configured pids cap', () => {
    it('the sweep verb moves a running shell in place; unpause and start bring HostConfig and the live cgroup to the cap', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const withCap = (pidsLimit: number) =>
        new DockerExecutor({
          baseImage: () => image,
          registry: { address: () => null, username: 'dormice', password: 'x' },
          dataDir,
          resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
          pidsLimit: () => pidsLimit,
          reclaimTimeoutSeconds: 45,
        });
      const id = randomUUID();
      const container = () => new Docker().getContainer(containerName(id));
      const hostConfigCap = async () =>
        (await container().inspect()).HostConfig.PidsLimit;
      const cgroupCap = async () => {
        const info = await container().inspect();
        return (
          await readFile(
            `/sys/fs/cgroup/system.slice/docker-${info.Id}.scope/pids.max`,
            'utf8',
          )
        ).trim();
      };
      // The executor's other cgroup write: an OOM kills the box as a unit.
      const oomGroup = async () => {
        const info = await container().inspect();
        return (
          await readFile(
            `/sys/fs/cgroup/system.slice/docker-${info.Id}.scope/memory.oom.group`,
            'utf8',
          )
        ).trim();
      };
      const born = withCap(256);
      try {
        await born.create(id);
        expect(await hostConfigCap()).toBe(256);
        expect(await cgroupCap()).toBe('256');
        expect(await oomGroup()).toBe('1');

        // The sweep's verb: a running shell moves in place — same
        // container, its processes untouched — and a second pass finds
        // the cap in force.
        expect(await withCap(4096).convergePidsLimit(id)).toBe('updated');
        expect(await hostConfigCap()).toBe(4096);
        expect(await cgroupCap()).toBe('4096');
        expect(await withCap(4096).convergePidsLimit(id)).toBe('in-force');
        // The update names the pids cap alone. Docker re-sends the shell's
        // stored CPU and memory limits to the runtime alongside it — the
        // same numbers it was born with, so a pids move is never a
        // resource change in disguise.
        const resources = (await container().inspect()).HostConfig;
        expect(resources.NanoCpus).toBe(1e9);
        expect(resources.Memory).toBe(1024 ** 3);

        // Paused: runsc refuses the update, so the verb does not try; the
        // wake converges instead — still a plain unpause of the same
        // container, processes alive.
        await born.freeze(id);
        expect(await withCap(512).convergePidsLimit(id)).toBe('skipped');
        expect(await hostConfigCap()).toBe(4096);
        await withCap(512).unfreeze(id);
        expect(await hostConfigCap()).toBe(512);
        expect(await cgroupCap()).toBe('512');

        // An exited shell — what a death the daemon did not order leaves
        // behind (stop() removes its own), and what the wake after such a
        // death starts: the verb leaves it alone, the update lands before
        // start, and the started container runs under the new cap.
        const lowered = withCap(1024);
        await container().kill();
        await container().wait({ condition: 'not-running' });
        expect(await lowered.convergePidsLimit(id)).toBe('skipped');
        await lowered.start(id);
        // Set again on the warm start — the cgroup was recreated with it.
        expect(await oomGroup()).toBe('1');
        expect(await hostConfigCap()).toBe(1024);
        expect(await cgroupCap()).toBe('1024');
      } finally {
        await withCap(1024).destroy(id);
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  /**
   * Docker-only: the lag between a sandbox's death and Docker recording
   * it. The fake's deaths are instantaneous; only a real runtime shows
   * the 100-300ms in which State.Status still says running while the
   * sentry is a zombie (and, for an OOM, State.OOMKilled is already set).
   * A consumer learns of the death from its own exec stream's EOF and
   * asks at once — exitOf must answer with the death, not null. Both
   * signatures the fleet has actually died of: the memory cgroup, and the
   * pids cap refusing the sentry a thread.
   */
  describe('DockerExecutor: exitOf sees a death before Docker has marked the shell exited', () => {
    const dyingShell = async (memoryGb: number) => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const executor = new DockerExecutor({
        baseImage: () => image,
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb }),
        pidsLimit: () => 256,
        reclaimTimeoutSeconds: 45,
      });
      const id = randomUUID();
      await executor.create(id);
      return {
        executor,
        id,
        // The killer's exec ends with the sandbox; however it surfaces, the
        // question is what exitOf says the instant afterwards.
        die: (command: string) =>
          executor
            .exec(id, { command, timeoutSeconds: 60 })
            .catch(() => undefined),
        cleanup: async () => {
          await executor.destroy(id);
          await rm(dataDir, { recursive: true, force: true });
        },
      };
    };

    it('a memory-cgroup OOM kill reads as oom-killed the instant the exec stream ends', async () => {
      const shell = await dyingShell(0.5);
      try {
        await shell.die(
          "node -e 'const a=[];for(;;){const b=Buffer.allocUnsafe(64<<20);b.fill(1);a.push(b);}'",
        );
        const exit = await shell.executor.exitOf(shell.id);
        expect(exit).toMatchObject({
          exitCode: 137,
          oomKilled: true,
          runtimeDied: false,
        });
      } finally {
        await shell.cleanup();
      }
    }, 120_000);

    it('a pids-cap hit reads as runtime-died the instant the exec stream ends', async () => {
      const shell = await dyingShell(1);
      try {
        // Lowered behind the executor's back, as an operator's `docker
        // update` would: 64 is below the sentry's own thread budget.
        await new Docker()
          .getContainer(containerName(shell.id))
          .update({ PidsLimit: 64 });
        await shell.die('for i in $(seq 1 200); do sleep 300 & done; wait');
        const exit = await shell.executor.exitOf(shell.id);
        expect(exit).toMatchObject({
          exitCode: 2,
          oomKilled: false,
          runtimeDied: true,
        });
      } finally {
        await shell.cleanup();
      }
    }, 120_000);
  });

  /**
   * Docker-only: importDisk's source is a file on the host and its sink is
   * tar — two real streams, where the fake's archive is one JSON read.
   * What is pinned is the source's two bad ends (docker.ts importDisk): an
   * archive that cannot be read fails the verb and not the process, and
   * an archive tar refuses is closed, not held open.
   */
  describe('DockerExecutor: a failed import lets go of its archive', () => {
    it('an archive that cannot be read fails the import, one tar refuses is closed, and neither leaves a disk', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const executor = new DockerExecutor({
        baseImage: () => image,
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
        pidsLimit: () => 256,
        reclaimTimeoutSeconds: 45,
      });
      try {
        // A directory opens and then fails its first read: a read error
        // with no failing disk to stage it on.
        const unreadable = randomUUID();
        await expect(executor.importDisk(unreadable, dataDir)).rejects.toThrow(
          /EISDIR/,
        );
        expect(await executor.listDisks()).not.toContain(unreadable);

        // 64 MiB that is no archive: zstd refuses it at its first bytes,
        // with nearly all of the file still to be read.
        const refused = path.join(dataDir, 'not-an-archive');
        const file = await open(refused, 'w');
        await file.truncate(64 * 1024 ** 2);
        await file.close();
        const id = randomUUID();
        await expect(executor.importDisk(id, refused)).rejects.toThrow(
          /exit code \d+: tar /,
        );
        expect(await executor.listDisks()).not.toContain(id);
        // No descriptor of this process is on the archive. The archiver
        // deletes it next, and a file deleted while open keeps its blocks
        // on the data disk for as long as the daemon runs.
        const held = async () => {
          const links = await Promise.all(
            (await readdir('/proc/self/fd')).map((fd) =>
              readlink(`/proc/self/fd/${fd}`).catch(() => ''),
            ),
          );
          return links.filter((link) => link === refused).length;
        };
        const deadline = Date.now() + 5_000;
        while ((await held()) > 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(await held()).toBe(0);
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  /**
   * Docker-only: moby #53614 is dockerd's own physics — its handling of an
   * exec's exit waits, under the exec's lock, for the exec's output to be
   * read, and one container's exits are handled one at a time — and the
   * pump's answer to it leans on the runtime's: the pid dockerd names for
   * an exec is the host's runsc-exec, gone the moment the process in the
   * sandbox is (docker.ts endProbe). A Docker or runsc that changed that
   * would leave the fake and the stubs green and this red.
   */
  describe('DockerExecutor: an exec that ends with its output unread does not park the container', () => {
    it("the container's next exec is served within a probe period plus dockerd's silence, the reader still holding its first chunk", async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const executor = new DockerExecutor({
        baseImage: () => image,
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
        pidsLimit: () => 256,
        reclaimTimeoutSeconds: 45,
      });
      const id = randomUUID();
      let resume = () => {};
      const resumed = new Promise<void>((resolve) => {
        resume = resolve;
      });
      try {
        await executor.create(id);
        let chunks = 0;
        const handle = await executor.execStream(id, {
          command: 'yes',
          timeoutSeconds: 600,
          // A reader that stops at its first chunk: every pipe behind it
          // fills, dockerd's included, and `yes` blocks on its write.
          onStdout: async () => {
            chunks += 1;
            if (chunks === 1) await resumed;
          },
          onStderr: () => {},
        });
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const t0 = Date.now();
        // The process ends with its output unread. The kill is an exec of
        // its own, whose end dockerd reports only after this exit's.
        await handle.signal('SIGKILL');
        const next = await executor.exec(id, {
          command: 'echo ok',
          timeoutSeconds: 60,
        });
        expect(next).toMatchObject({ exitCode: 0, stdout: 'ok\n' });
        // Not the 90s a file operation's bound would fail the kill at.
        expect(Date.now() - t0).toBeLessThan(
          END_PROBE_MS + (EXEC_END_SILENCE_SECONDS + 10) * 1000,
        );
        // The rest, read into memory meanwhile, still reaches the reader.
        resume();
        await expect(handle.wait()).resolves.toEqual({ exitCode: 137 });
      } finally {
        resume();
        await executor.destroy(id);
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  /**
   * Docker-only: a hole is the filesystem's physics — a file larger than
   * the blocks it holds — and the fake's archive is JSON, with no blocks
   * to count. What is pinned is tar's side of it (docker.ts exportDisk):
   * an archive that turned holes into zeros would fill the fresh disk and
   * fail the import.
   */
  describe("DockerExecutor: an archive keeps a file's holes", () => {
    it('a sparse file larger than its disk comes back from export and import, still sparse, beside the data', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const executor = new DockerExecutor({
        baseImage: () => image,
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
        pidsLimit: () => 256,
        reclaimTimeoutSeconds: 45,
      });
      const id = randomUUID();
      try {
        await executor.create(id);
        // Three gibibytes of nothing on a one-gibibyte disk, and a file
        // that is all data.
        const made = await executor.exec(id, {
          command:
            'truncate -s 3G /home/user/vm.img && echo kept > /home/user/kept.txt',
          timeoutSeconds: 60,
        });
        expect(made.exitCode).toBe(0);
        const before = await executor.metrics(id);
        await executor.freeze(id);
        await executor.stop(id);
        const archive = path.join(dataDir, 'disk.archive');
        await executor.exportDisk(id, archive);
        // The archive is now the only copy — the archiver's world.
        await executor.destroy(id);
        await executor.importDisk(id, archive);
        await executor.start(id);
        const back = await executor.exec(id, {
          command: 'stat -c %s /home/user/vm.img; cat /home/user/kept.txt',
          timeoutSeconds: 60,
        });
        // Its size, and the data beside it.
        expect(back.stdout).toBe(`${3 * 1024 ** 3}\nkept\n`);
        // And the disk holds what it held. Read off the host's filesystem,
        // because a guest cannot tell: gVisor answers stat with blocks
        // counted from the file's size, so `du` inside the sandbox reports
        // every hole as data (measured 2026-11-18, a 1 GiB hole: 0 blocks
        // on the host and under runc, 2,097,152 under runsc).
        const after = await executor.metrics(id);
        expect(
          Math.abs(after.diskUsedBytes - before.diskUsedBytes),
        ).toBeLessThan(16 * 1024 ** 2);
      } finally {
        try {
          await executor.destroy(id);
        } catch {
          // Never created, or the import's own failure already tore it down.
        }
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  /**
   * Docker-only: the fake's file tree has no links — a path there is the
   * node itself. What is pinned is the scripts' side (docker-scripts.ts
   * STAT_SCRIPT, LIST_DIR_SCRIPT): the path asked about is followed, as
   * every script that opens it follows it.
   */
  describe('DockerExecutor: a path that is a link is what it points at', () => {
    it('a linked file stats and streams as a file, a linked directory lists its entries, a link inside a listing is typed by what it points at, a link to nothing is no such file', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const executor = new DockerExecutor({
        baseImage: () => image,
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
        pidsLimit: () => 256,
        reclaimTimeoutSeconds: 45,
      });
      const id = randomUUID();
      try {
        await executor.create(id);
        const made = await executor.exec(id, {
          command: [
            'cd /home/user',
            'mkdir real && echo inner > real/inner.txt',
            'ln -s real linked-dir',
            'ln -s real/inner.txt linked-file',
            'ln -s nowhere dangling',
          ].join(' && '),
          timeoutSeconds: 60,
        });
        expect(made.exitCode).toBe(0);

        expect(await executor.statEntry(id, 'linked-file')).toMatchObject({
          type: 'file',
          sizeBytes: 6,
        });
        expect(await executor.statEntry(id, 'linked-dir')).toMatchObject({
          type: 'dir',
        });
        const chunks: Buffer[] = [];
        await executor.readFileStream(id, 'linked-file', (chunk) => {
          chunks.push(chunk);
        });
        expect(Buffer.concat(chunks).toString()).toBe('inner\n');
        // The entries of the directory the link points at, under the path
        // that was asked for.
        expect(
          (await executor.listDir(id, 'linked-dir', 1)).map((e) => e.path),
        ).toEqual(['/home/user/linked-dir/inner.txt']);
        // A link met inside a listed directory is typed by what it
        // points at — an entry of no type is dropped by both official
        // SDKs — and the walk does not go through it.
        const home = await executor.listDir(id, '/home/user', 2);
        const typeOf = (name: string) =>
          home.find((e) => e.path === `/home/user/${name}`)?.type;
        expect(typeOf('linked-file')).toBe('file');
        expect(typeOf('linked-dir')).toBe('dir');
        expect(typeOf('dangling')).toBe('other');
        // …and a link says that it is one, and where it leads: a caller
        // walking the tree cannot otherwise tell it from a directory.
        const targetOf = (name: string) =>
          home.find((e) => e.path === `/home/user/${name}`)?.symlinkTarget;
        expect(targetOf('linked-dir')).toBe('/home/user/real');
        expect(targetOf('linked-file')).toBe('/home/user/real/inner.txt');
        expect(targetOf('dangling')).toEqual(expect.any(String));
        expect(targetOf('real')).toBeUndefined();
        const paths = home.map((e) => e.path);
        expect(paths).toContain('/home/user/real/inner.txt');
        expect(paths).not.toContain('/home/user/linked-dir/inner.txt');
        // The buffered read's size gate measures the file, not the link
        // to it: refused by its size, at once, never pumped to be dropped.
        const sized = await executor.exec(id, {
          command:
            'cd /home/user && truncate -s 17M over-limit && ln -s over-limit linked-over-limit',
          timeoutSeconds: 60,
        });
        expect(sized.exitCode).toBe(0);
        await expect(
          executor.readFile(id, 'linked-over-limit'),
        ).rejects.toThrow(
          `file too large: /home/user/linked-over-limit is ${17 * 1024 ** 2} bytes`,
        );
        // On the stock image /bin is a link to usr/bin.
        expect((await executor.listDir(id, '/bin', 1)).length).toBeGreaterThan(
          10,
        );
        await expect(executor.statEntry(id, 'dangling')).rejects.toThrow(
          /no such file/i,
        );
      } finally {
        await executor.destroy(id);
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  /**
   * Docker-only: the operator's read-only bundle mounts (executor/mounts.ts,
   * DORMICE_MOUNTS_FILE). The fake has no filesystem physics to prove the
   * `:ro` — the kernel's answer on a real runtime is the truth worth
   * pinning, and under gVisor the container's root is a real uid-0 request
   * against the mount. Also pinned: the symlink is resolved at the birth,
   * so a swapped `current` link reaches only shells born after the swap.
   */
  describe('DockerExecutor: operator read-only mounts', () => {
    const withMounts = (
      dataDir: string,
      mountsFile: string | undefined,
    ): DockerExecutor =>
      new DockerExecutor({
        baseImage: () => image,
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
        pidsLimit: () => 256,
        reclaimTimeoutSeconds: 45,
        mountsFile,
      });

    it('a configured directory reads inside, refuses the sandbox root write, and a swapped current link only reaches shells born after it', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const bundles = await mkdtemp(path.join(tmpdir(), 'dormice-bundles-'));
      const mountsFile = path.join(bundles, 'mounts.json');
      await mkdir(path.join(bundles, 'v1'));
      await mkdir(path.join(bundles, 'v2'));
      await writeFile(path.join(bundles, 'v1', 'VERSION'), 'v1\n');
      await writeFile(path.join(bundles, 'v2', 'VERSION'), 'v2\n');
      await symlink('v1', path.join(bundles, 'current'));
      await writeFile(
        mountsFile,
        JSON.stringify([
          {
            source: path.join(bundles, 'current'),
            target: '/opt/blocks/math',
          },
        ]),
      );
      const executor = withMounts(dataDir, mountsFile);
      const first = randomUUID();
      const second = randomUUID();
      try {
        await executor.create(first);
        // The bind names the resolved target of `current`, not the link:
        // resolution happened at this birth.
        const inspected = await new Docker()
          .getContainer(containerName(first))
          .inspect();
        expect(inspected.HostConfig.Binds).toContain(
          `${await realpath(path.join(bundles, 'v1'))}:/opt/blocks/math:ro`,
        );

        const read = await executor.exec(first, {
          command: 'cat /opt/blocks/math/VERSION',
          timeoutSeconds: 60,
        });
        expect(read.exitCode).toBe(0);
        expect(read.stdout).toBe('v1\n');

        // Container root included: the read-only is the kernel's, not a
        // permission bit's.
        const write = await executor.exec(first, {
          command: 'id -u && echo changed > /opt/blocks/math/VERSION',
          timeoutSeconds: 60,
          user: 'root',
        });
        expect(write.stdout.trim().split('\n')[0]).toBe('0');
        expect(write.exitCode).not.toBe(0);
        const still = await executor.exec(first, {
          command: 'cat /opt/blocks/math/VERSION',
          timeoutSeconds: 60,
        });
        expect(still.stdout).toBe('v1\n');

        // The swap: the next birth resolves `current` afresh, the shell
        // born before it keeps what it was born with.
        await rm(path.join(bundles, 'current'));
        await symlink('v2', path.join(bundles, 'current'));
        await executor.create(second);
        const later = await executor.exec(second, {
          command: 'cat /opt/blocks/math/VERSION',
          timeoutSeconds: 60,
        });
        expect(later.stdout).toBe('v2\n');
        const older = await executor.exec(first, {
          command: 'cat /opt/blocks/math/VERSION',
          timeoutSeconds: 60,
        });
        expect(older.stdout).toBe('v1\n');
      } finally {
        await executor.destroy(first).catch(() => {});
        await executor.destroy(second).catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
        await rm(bundles, { recursive: true, force: true });
      }
    }, 120_000);

    it('without a mounts file the directory simply does not exist', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const executor = withMounts(dataDir, undefined);
      const id = randomUUID();
      try {
        await executor.create(id);
        const probe = await executor.exec(id, {
          command:
            'test -d /opt/blocks/math && echo PRESENT || echo ABSENT; mount | grep -c /opt/blocks || true',
          timeoutSeconds: 60,
        });
        expect(probe.stdout.trim().split('\n')[0]).toBe('ABSENT');
        expect(probe.stdout).toContain('0');
      } finally {
        await executor.destroy(id).catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);

    it('an entry whose source does not resolve fails the birth, naming it', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const bundles = await mkdtemp(path.join(tmpdir(), 'dormice-bundles-'));
      const mountsFile = path.join(bundles, 'mounts.json');
      const gone = path.join(bundles, 'gone', 'current');
      await writeFile(
        mountsFile,
        JSON.stringify([{ source: gone, target: '/opt/blocks/math' }]),
      );
      const executor = withMounts(dataDir, mountsFile);
      const id = randomUUID();
      try {
        // One birth, both facts: the mounts loader's refusal names the
        // entry, and create()'s catch tears the provisioned disk back
        // down — the failed birth leaves nothing behind.
        const error = await executor
          .create(id)
          .then(() => undefined)
          .catch((thrown: unknown) => thrown as Error);
        expect(error).toBeInstanceOf(Error);
        expect(error?.message).toMatch(/entry 1/);
        expect(error?.message).toContain(gone);
      } finally {
        await executor.destroy(id).catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
        await rm(bundles, { recursive: true, force: true });
      }
    }, 120_000);
  });

  afterAll(async () => {
    try {
      await new Docker().getImage(ALT_IMAGE).remove();
    } catch {
      // Never tagged (suite failed before makeSubject) — nothing to clean.
    }
  });
} else {
  describe.skip('executor contract: DockerExecutor (set DORMICE_DOCKER_CONTRACT=1 and DORMICE_DOCKER_CONTRACT_IMAGE on a Linux docker host)', () => {});
}
