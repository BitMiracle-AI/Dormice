import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ContractContext } from './index';

/** Container lifecycle, the disk as the sandbox's body, and state gates. */
export function lifecycleTests(ctx: ContractContext) {
  const { timeoutMs } = ctx;

  describe('lifecycle and disks', () => {
    it(
      'walks the full container lifecycle',
      async () => {
        const id = await ctx.fresh();
        expect(await ctx.stateOf(id)).toBe('running');
        await ctx.executor.freeze(id);
        expect(await ctx.stateOf(id)).toBe('paused');
        await ctx.executor.unfreeze(id);
        expect(await ctx.stateOf(id)).toBe('running');
        await ctx.executor.freeze(id);
        await ctx.executor.stop(id);
        // A stopped sandbox is its disk alone: stop() removes the shell,
        // so no exited container is left for every list to carry.
        expect(await ctx.stateOf(id)).toBeUndefined();
        expect(await ctx.executor.listDisks()).toContain(id);
        await ctx.executor.start(id);
        expect(await ctx.stateOf(id)).toBe('running');
      },
      timeoutMs,
    );

    it(
      'containerState reads one container as it is now, and null without one',
      async () => {
        const id = await ctx.fresh();
        expect(await ctx.executor.containerState(id)).toBe('running');
        await ctx.executor.freeze(id);
        expect(await ctx.executor.containerState(id)).toBe('paused');
        await ctx.executor.stop(id);
        expect(await ctx.executor.containerState(id)).toBeNull();
        const exited = await ctx.freshExited();
        expect(await ctx.executor.containerState(exited)).toBe('stopped');
        expect(await ctx.executor.containerState(randomUUID())).toBeNull();
      },
      timeoutMs,
    );

    it(
      'rejects creating the same container twice',
      async () => {
        const id = await ctx.fresh();
        await expect(ctx.executor.create(id)).rejects.toThrow(/already exists/);
      },
      timeoutMs,
    );

    it(
      'rejects operations from the wrong state',
      async () => {
        const id = await ctx.fresh();
        await expect(ctx.executor.unfreeze(id)).rejects.toThrow(
          /expected paused/,
        );
        await expect(ctx.executor.stop(id)).rejects.toThrow(/expected paused/);
        await expect(ctx.executor.start(id)).rejects.toThrow(
          /expected stopped/,
        );
      },
      timeoutMs,
    );

    it(
      'rejects operations on absent containers',
      async () => {
        await expect(ctx.executor.freeze(randomUUID())).rejects.toThrow(
          /absent/,
        );
      },
      timeoutMs,
    );

    it(
      'destroys a container from any state',
      async () => {
        const running = await ctx.fresh();
        await ctx.executor.destroy(running);
        expect(await ctx.stateOf(running)).toBeUndefined();

        const paused = await ctx.fresh();
        await ctx.executor.freeze(paused);
        await ctx.executor.destroy(paused);
        expect(await ctx.stateOf(paused)).toBeUndefined();

        // Stopped: the disk alone, and destroy takes it.
        const stopped = await ctx.freshStopped();
        await ctx.executor.destroy(stopped);
        expect(await ctx.executor.listDisks()).not.toContain(stopped);

        const exited = await ctx.freshExited();
        await ctx.executor.destroy(exited);
        expect(await ctx.stateOf(exited)).toBeUndefined();
        expect(await ctx.executor.listDisks()).not.toContain(exited);
      },
      timeoutMs,
    );

    it(
      'rejects destroying an absent container',
      async () => {
        // The ledger says it exists, reality disagrees: worth hearing, not
        // a silent success — vanished containers are the reconciler's case.
        await expect(ctx.executor.destroy(randomUUID())).rejects.toThrow(
          /absent/,
        );
      },
      timeoutMs,
    );

    it(
      'start rebuilds the container from a surviving disk',
      async () => {
        const id = await ctx.freshExited();
        // The exited container a death left is removed behind the daemon's
        // back — exactly what a routine `docker container prune` does. The
        // disk, which is the sandbox's actual data, stays.
        await ctx.subject.vanishContainer(id);
        expect(await ctx.stateOf(id)).toBeUndefined();
        expect(await ctx.executor.listDisks()).toContain(id);

        await ctx.executor.start(id);
        expect(await ctx.stateOf(id)).toBe('running');
        expect(await ctx.executor.listDisks()).toContain(id);
      },
      timeoutMs,
    );

    it(
      'destroy of a vanished container still takes the leftover disk',
      async () => {
        const id = await ctx.freshExited();
        await ctx.subject.vanishContainer(id);

        await ctx.executor.destroy(id);
        expect(await ctx.executor.listDisks()).not.toContain(id);
      },
      timeoutMs,
    );

    it(
      'rejects starting a sandbox that has no disk',
      async () => {
        // No container AND no disk: there is nothing to rebuild from.
        await expect(ctx.executor.start(randomUUID())).rejects.toThrow(
          /disk .+ is absent, cannot start/,
        );
      },
      timeoutMs,
    );

    it(
      'removeContainer swaps the shell: container gone, disk kept, start rebuilds with data intact',
      async () => {
        const id = await ctx.fresh();
        await ctx.executor.writeFiles(id, [
          { path: 'keep.txt', content: Buffer.from('survives the rebuild') },
        ]);

        await ctx.executor.removeContainer(id);
        expect(await ctx.stateOf(id)).toBeUndefined();
        expect(await ctx.executor.listDisks()).toContain(id);

        await ctx.executor.start(id);
        expect(await ctx.stateOf(id)).toBe('running');
        expect((await ctx.executor.readFile(id, 'keep.txt')).toString()).toBe(
          'survives the rebuild',
        );
      },
      timeoutMs,
    );

    it(
      'fork#174: /workspace and /mnt/session/outputs survive a rebuild (removeContainer -> start)',
      async () => {
        const id = await ctx.fresh();
        await ctx.executor.writeFiles(id, [
          {
            path: '/workspace/proj/a.txt',
            content: Buffer.from('workspace kept'),
          },
          {
            path: '/mnt/session/outputs/out.txt',
            content: Buffer.from('output kept'),
          },
        ]);

        await ctx.executor.removeContainer(id);
        await ctx.executor.start(id);

        expect(
          (await ctx.executor.readFile(id, '/workspace/proj/a.txt')).toString(),
        ).toBe('workspace kept');
        expect(
          (
            await ctx.executor.readFile(id, '/mnt/session/outputs/out.txt')
          ).toString(),
        ).toBe('output kept');
      },
      timeoutMs,
    );

    it(
      'fork#174: /workspace files survive freeze -> stop -> start (the wake rebuilds the shell)',
      async () => {
        const id = await ctx.fresh();
        await ctx.executor.writeFiles(id, [
          { path: '/workspace/a.txt', content: Buffer.from('before stop') },
        ]);

        await ctx.executor.freeze(id);
        await ctx.executor.stop(id);
        await ctx.executor.start(id);

        expect(await ctx.stateOf(id)).toBe('running');
        expect(
          (await ctx.executor.readFile(id, '/workspace/a.txt')).toString(),
        ).toBe('before stop');
        // Born owned by the sandbox user, so the agent can write there.
        await ctx.executor.writeFiles(id, [
          { path: '/workspace/b.txt', content: Buffer.from('after wake') },
        ]);
        expect(
          (await ctx.executor.readFile(id, '/workspace/b.txt')).toString(),
        ).toBe('after wake');
      },
      timeoutMs,
    );

    it(
      'removeContainer takes the container down from any state',
      async () => {
        const paused = await ctx.fresh();
        await ctx.executor.freeze(paused);
        await ctx.executor.removeContainer(paused);
        expect(await ctx.stateOf(paused)).toBeUndefined();
        expect(await ctx.executor.listDisks()).toContain(paused);

        const exited = await ctx.freshExited();
        await ctx.executor.removeContainer(exited);
        expect(await ctx.stateOf(exited)).toBeUndefined();
        expect(await ctx.executor.listDisks()).toContain(exited);
      },
      timeoutMs,
    );

    it(
      'removeContainer: an absent container is the goal state beside a disk, a complaint without one',
      async () => {
        // Stopped: stop() took the shell already — removing it again is a
        // no-op, and the disk stays.
        const id = await ctx.freshStopped();
        await ctx.executor.removeContainer(id);
        expect(await ctx.executor.listDisks()).toContain(id);

        await expect(
          ctx.executor.removeContainer(randomUUID()),
        ).rejects.toThrow(/absent, cannot remove/);
      },
      timeoutMs,
    );

    it(
      'the disk lives with the container: born on create, kept through stop, gone on destroy',
      async () => {
        const id = await ctx.fresh();
        expect(await ctx.executor.listDisks()).toContain(id);
        await ctx.executor.freeze(id);
        await ctx.executor.stop(id);
        // "The processes die, the disk stays."
        expect(await ctx.executor.listDisks()).toContain(id);
        await ctx.executor.destroy(id);
        expect(await ctx.executor.listDisks()).not.toContain(id);
      },
      timeoutMs,
    );

    it(
      'removeDisk is idempotent: an absent disk already is the goal state',
      async () => {
        await expect(
          ctx.executor.removeDisk(randomUUID()),
        ).resolves.toBeUndefined();
      },
      timeoutMs,
    );

    it(
      'lists every container as an observation, not a live reference',
      async () => {
        const a = await ctx.fresh();
        const b = await ctx.fresh();
        await ctx.executor.freeze(b);

        const observed = await ctx.executor.listContainers();
        expect(observed.get(a)).toBe('running');
        expect(observed.get(b)).toBe('paused');
        // Mutating the observation must not mutate reality.
        observed.delete(a);
        expect(await ctx.stateOf(a)).toBe('running');
      },
      timeoutMs,
    );

    it(
      'resolvePortTarget answers for a running sandbox and refuses the wrong state',
      async () => {
        const id = await ctx.fresh();
        const target = await ctx.executor.resolvePortTarget(id, 8000);
        expect(target.host).not.toBe('');
        expect(target.port).toBeGreaterThan(0);
        await ctx.executor.freeze(id);
        await expect(ctx.executor.resolvePortTarget(id, 8000)).rejects.toThrow(
          `container ${id} is paused, expected running`,
        );
      },
      timeoutMs,
    );

    it(
      'exitOf reads how a shell that died on its own ended, and nothing for a live, stopped or absent one',
      async () => {
        const id = await ctx.fresh();
        expect(await ctx.executor.exitOf(id)).toBeNull();
        await ctx.executor.freeze(id);
        expect(await ctx.executor.exitOf(id)).toBeNull();
        // An ordered stop removes the shell: it leaves no exit to read —
        // the one exit the reconciler must never take for a death.
        await ctx.executor.stop(id);
        expect(await ctx.executor.exitOf(id)).toBeNull();

        const dead = await ctx.fresh();
        const before = Date.now();
        await ctx.subject.crashContainer(dead);
        // A SIGKILL from outside: 137 by the shell convention, and not an
        // OOM. finishedAt is the runtime's own clock on the death,
        // millisecond ISO like every other timestamp the ledger keeps.
        const exit = await ctx.executor.exitOf(dead);
        expect(exit).toEqual({
          exitCode: 137,
          oomKilled: false,
          runtimeDied: false,
          finishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*\.\d{3}Z$/),
        });
        expect(Date.parse(exit?.finishedAt ?? '')).toBeGreaterThanOrEqual(
          before,
        );
        expect(Date.parse(exit?.finishedAt ?? '')).toBeLessThanOrEqual(
          Date.now(),
        );
        await ctx.executor.start(dead);
        expect(await ctx.executor.exitOf(dead)).toBeNull();
        await ctx.subject.crashContainer(dead);
        await ctx.subject.vanishContainer(dead);
        expect(await ctx.executor.exitOf(dead)).toBeNull();
      },
      timeoutMs,
    );

    it(
      "convergePidsLimit touches a running shell only — paused, stopped, exited and absent are the wake's business",
      async () => {
        const id = await ctx.fresh();
        // Born under the configured cap: nothing to do, and said so.
        expect(await ctx.executor.convergePidsLimit(id)).toBe('in-force');
        await ctx.executor.freeze(id);
        expect(await ctx.executor.convergePidsLimit(id)).toBe('skipped');
        await ctx.executor.stop(id);
        expect(await ctx.executor.convergePidsLimit(id)).toBe('skipped');
        const exited = await ctx.freshExited();
        expect(await ctx.executor.convergePidsLimit(exited)).toBe('skipped');
      },
      timeoutMs,
    );
  });
}
