import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import Docker from 'dockerode';
import { afterAll, describe, expect, it } from 'vitest';
import { describeExecutorContract } from './contract';
import { EXEC_END_SILENCE_SECONDS } from './deadline';
import { containerName, DockerExecutor } from './docker';
import { END_PROBE_MS } from './docker-streams';
import {
  FileNotFoundError,
  PermissionDeniedError,
} from './executor';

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

  afterAll(async () => {
    try {
      await new Docker().getImage(ALT_IMAGE).remove();
    } catch {
      // Never tagged (suite failed before makeSubject) — nothing to clean.
    }
  });

  /**
   * Docker-only: real permission physics. The fake models no permission
   * system (its executor deliberately accepts every path), so the
   * structured refusal — the typed error with its workspace hint, in place
   * of mkdir's bare "Permission denied" — is only observable under real
   * sandbox uids. The root-level write is the production failure this
   * pins: a model that wrote /svg/diagram.svg got an opaque wall of
   * stderr and retried it forever.
   */
  describe('DockerExecutor: permission refusals are structured errors with a hint', () => {
    it('writeFiles to a root-level path throws PermissionDeniedError naming a writable alternative', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-perm-'));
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
        const error = await executor
          .writeFiles(id, [
            { path: '/svg/diagram.svg', content: Buffer.from('<svg/>') },
          ])
          .catch((e) => e);
        expect(error).toBeInstanceOf(PermissionDeniedError);
        expect(error.message).toBe(
          'cannot write /svg/diagram.svg: the sandbox user lacks write permission there — use a workspace-relative path (lands under /home/user) or another user-writable absolute path',
        );
        // The hinted alternative actually works — the hint is a recovery
        // step, not decoration.
        await executor.writeFiles(id, [
          { path: 'svg/diagram.svg', content: Buffer.from('<svg/>') },
        ]);
        expect(
          (
            await executor.readFile(id, '/home/user/svg/diagram.svg')
          ).toString(),
        ).toBe('<svg/>');
      } finally {
        await executor.destroy(id).catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);

    it('writeFiles keeps the per-file refusal in a mixed batch: earlier files stay written (#22 batch channel)', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-perm-'));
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
        // One tar, one exec — and the mid-batch root-level path still
        // refuses with the per-file message, the file before it on the
        // disk, the file after it nowhere.
        const error = await executor
          .writeFiles(id, [
            { path: 'good.txt', content: Buffer.from('landed') },
            { path: '/svg/diagram.svg', content: Buffer.from('<svg/>') },
            { path: 'skipped.txt', content: Buffer.from('never') },
          ])
          .catch((e) => e);
        expect(error).toBeInstanceOf(PermissionDeniedError);
        expect(error.message).toBe(
          'cannot write /svg/diagram.svg: the sandbox user lacks write permission there — use a workspace-relative path (lands under /home/user) or another user-writable absolute path',
        );
        expect(
          (await executor.readFile(id, '/home/user/good.txt')).toString(),
        ).toBe('landed');
        await expect(
          executor.readFile(id, '/home/user/skipped.txt'),
        ).rejects.toThrow(FileNotFoundError);
      } finally {
        await executor.destroy(id).catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);

    it('readFile of an unreadable file throws PermissionDeniedError; a writable one still reads', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-perm-'));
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
        await executor.writeFiles(id, [
          { path: 'sealed.txt', content: Buffer.from('root-only') },
        ]);
        // Strip readability from inside the sandbox: the file runs as the
        // same uid that reads it, so chmod 000 is the honest way to stage
        // "a file the sandbox user cannot read".
        await executor.exec(id, {
          command: 'chmod 000 sealed.txt',
          timeoutSeconds: 60,
        });
        const error = await executor
          .readFile(id, '/home/user/sealed.txt')
          .catch((e) => e);
        expect(error).toBeInstanceOf(PermissionDeniedError);
        expect(error.message).toBe(
          'cannot read /home/user/sealed.txt: the sandbox user lacks read permission there — read a file the sandbox user can access',
        );
      } finally {
        await executor.destroy(id).catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  /**
   * Docker-only: the busy-mount semantics of teardownDisk need a real
   * loop mount and a real holder process — the fake has no mount to hold
   * busy. One exam, all four physical layers: the image file survives a
   * busy destroy (no deleted-open leak), the mount stays, the loop stays
   * associated; once the holder is gone, a retry clears every layer and
   * detaches the loop explicitly.
   */
  describe('DockerExecutor: teardownDisk keeps a busy mount intact and clears all four layers once freed', () => {
    it('a live holder under the mount makes destroy report busy with the image untouched; a retry after it exits leaves no layer behind', async () => {
      const dataDir = await mkdtemp(
        path.join(tmpdir(), 'dormice-teardown-contract-'),
      );
      const executor = new DockerExecutor({
        baseImage: () => image,
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
        pidsLimit: () => 256,
        reclaimTimeoutSeconds: 45,
      });
      const id = randomUUID();
      const img = path.join(dataDir, 'disks', `${id}.img`);
      const mnt = path.join(dataDir, 'mnt', id);
      try {
        await executor.create(id);
        // A holder whose cwd lives under the mount: umount cannot get past
        // it (EBUSY), the exact shape a leaked sandbox leaves behind.
        const holder = spawn('sleep', ['120'], { cwd: mnt, stdio: 'ignore' });
        try {
          await expect(executor.destroy(id)).rejects.toThrow(
            /disk busy: .+ still mounted/,
          );
          expect(existsSync(img)).toBe(true);
          expect(
            (await execa('mountpoint', ['-q', mnt], { reject: false }))
              .exitCode,
          ).toBe(0);
          expect(
            (await execa('losetup', ['-j', img], { reject: false })).exitCode,
          ).toBe(0);
        } finally {
          holder.kill('SIGKILL');
        }
        // Freed: the retry clears all four layers — image, mount, and the
        // loop association, swept from the full loop list (the ledger row
        // is lifecycle's exam, via listDisks). losetup -j cannot be the
        // judge here: with the backing file gone it exits 0 regardless.
        await executor.destroy(id);
        expect(existsSync(img)).toBe(false);
        expect(
          (await execa('mountpoint', ['-q', mnt], { reject: false })).exitCode,
        ).not.toBe(0);
        const allLoops = (
          await execa('losetup', ['-a'], { reject: false })
        ).stdout;
        expect(allLoops).not.toContain(id);
      } finally {
        await executor.destroy(id).catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  /**
   * Docker-only: the create-phase timing lines (Dormice#4). The fake has
   * no phases to time — the lines name pull/disk/prefill/launch, all
   * docker mechanics — so the journal contract is asserted only where the
   * phases physically exist.
   */
  describe('DockerExecutor: create logs its phases with the caller name and request id', () => {
    it('one birth reads as image, disk, prefill and launch, each in ms', async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-contract-'));
      const logs: string[] = [];
      const executor = new DockerExecutor({
        baseImage: () => image,
        registry: { address: () => null, username: 'dormice', password: 'x' },
        dataDir,
        resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
        pidsLimit: () => 256,
        reclaimTimeoutSeconds: 45,
        log: (msg) => logs.push(msg),
      });
      const id = randomUUID();
      try {
        await executor.create(id, {
          origin: { name: 'phase-log', reqId: 'req-42' },
        });
        const journal = logs.join('\n');
        expect(journal).toMatch(
          /create phase-log \[req req-42\]: image ready in \d+ms \((present|pulled)\)/,
        );
        expect(journal).toMatch(
          /create phase-log \[req req-42\]: ready in \d+ms — image \d+ms \((present|pulled)\), disk \d+ms, prefill skipped, launch \d+ms/,
        );
        // The bare id never fronts an origin-carrying birth's lines — the
        // name + request id pair is the journal's join key.
        expect(journal).not.toContain(`create ${id}:`);
      } finally {
        await executor.destroy(id).catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 120_000);
  });
} else {
  describe.skip('executor contract: DockerExecutor (set DORMICE_DOCKER_CONTRACT=1 and DORMICE_DOCKER_CONTRACT_IMAGE on a Linux docker host)', () => {});
}
