import { describe, expect, it } from 'vitest';
import { describeExecutorContract } from './contract';
import { AliasedPathError, withAliasGuard } from './executor';
import { FAKE_BASE_IMAGE, FakeExecutor } from './fake';

describeExecutorContract('FakeExecutor', () => {
  const executor = new FakeExecutor();
  return {
    executor,
    vanishContainer: async (sandboxId: string) =>
      executor.vanishContainer(sandboxId),
    // What `docker kill` leaves on the real engine: 137, no OOM verdict.
    crashContainer: async (sandboxId: string) =>
      executor.crashContainer(sandboxId, {
        exitCode: 137,
        oomKilled: false,
        runtimeDied: false,
      }),
    baseImage: FAKE_BASE_IMAGE,
    // Any string: the fake plays whatever image it is asked to.
    altImage: 'fake-alt-image',
    imageOf: async (sandboxId: string) => {
      const image = await executor.imageOf(sandboxId);
      if (image === null) {
        throw new Error(`no shell for ${sandboxId}`);
      }
      return image;
    },
  };
});

describe('FakeExecutor test hooks', () => {
  it('exposes container state via stateOf', async () => {
    const executor = new FakeExecutor();
    await executor.create('a');
    expect(executor.stateOf('a')).toBe('running');
    expect(executor.stateOf('ghost')).toBeUndefined();
  });

  it('boots the live base image when a birth names none, and ensureImage pulls an image once and answers present after', async () => {
    let base = 'base:1';
    const executor = new FakeExecutor(undefined, undefined, () => base);
    await executor.create('a');
    expect(await executor.imageOf('a')).toBe('base:1');
    base = 'base:2';
    expect(executor.baseImage()).toBe('base:2');
    await executor.create('b');
    expect(await executor.imageOf('b')).toBe('base:2');
    // The base is always on the host; anything else is pulled once.
    expect(await executor.ensureImage('base:2')).toBe('present');
    expect(await executor.ensureImage('tpl:1')).toBe('pulled');
    expect(await executor.ensureImage('tpl:1')).toBe('present');
    expect(executor.pulled).toEqual(['tpl:1']);
  });
});

describe('FakeExecutor symlinks and the alias guard (#20 r2)', () => {
  it('a path through a link reaches the target; under the guard every path verb refuses it untouched', async () => {
    const executor = new FakeExecutor();
    await executor.create('s');
    executor.symlink('s', '/home/user/dl', '/home/user/real');
    await executor.writeFiles('s', [
      { path: 'dl/f.txt', content: Buffer.from('through') },
    ]);
    expect(
      (await executor.readFile('s', '/home/user/real/f.txt')).toString(),
    ).toBe('through');

    const refusals: Array<() => Promise<unknown>> = [
      () =>
        executor.writeFiles('s', [
          { path: 'ok.txt', content: Buffer.from('x') },
          { path: 'dl/g.txt', content: Buffer.from('y') },
        ]),
      () => executor.readFile('s', 'dl/f.txt'),
      () => executor.statEntry('s', 'dl/f.txt'),
      () => executor.listDir('s', 'dl', 1),
      () => executor.makeDir('s', 'dl/sub'),
      () => executor.move('s', 'real/f.txt', 'dl/h.txt'),
      () => executor.remove('s', 'dl/f.txt'),
    ];
    for (const verb of refusals) {
      await expect(withAliasGuard(verb)).rejects.toBeInstanceOf(
        AliasedPathError,
      );
    }
    // Refused before anything landed: not even the canonical file ahead.
    await expect(executor.statEntry('s', 'ok.txt')).rejects.toThrow(
      'no such file',
    );
    // Canonical paths pass the guard as usual.
    await expect(
      withAliasGuard(() => executor.readFile('s', 'real/f.txt')),
    ).resolves.toEqual(Buffer.from('through'));
  });
});

describe('FakeExecutor alias guard boundary forms (#30)', () => {
  it('a symlink loop refuses under the guard even where it resolves back onto itself', async () => {
    const executor = new FakeExecutor();
    await executor.create('s');
    // a -> b -> a: the 40-hop bound lands back on the input (even hops),
    // as GNU realpath -m hands a loop back unchanged.
    executor.symlink('s', '/home/user/a', '/home/user/b');
    executor.symlink('s', '/home/user/b', '/home/user/a');
    executor.symlink('s', '/home/user/l', '/home/user/l');
    for (const p of ['a', 'b', 'l', 'a/x.txt', 'l/x.txt']) {
      await expect(
        withAliasGuard(() =>
          executor.writeFiles('s', [{ path: p, content: Buffer.from('x') }]),
        ),
      ).rejects.toBeInstanceOf(AliasedPathError);
      await expect(
        withAliasGuard(() => executor.statEntry('s', p)),
      ).rejects.toBeInstanceOf(AliasedPathError);
    }
    // A sibling that merely shares a prefix string is not under the link.
    await expect(
      withAliasGuard(() =>
        executor.writeFiles('s', [
          { path: 'ab.txt', content: Buffer.from('y') },
        ]),
      ),
    ).resolves.toBeUndefined();
  });

  it('a path below an unsearchable directory refuses under the guard; the directory itself does not', async () => {
    const executor = new FakeExecutor();
    await executor.create('s');
    await executor.makeDir('s', 'locked');
    executor.unsearchable('s', '/home/user/locked');
    for (const p of ['locked/f.txt', 'locked/deep/g.txt']) {
      await expect(
        withAliasGuard(() =>
          executor.writeFiles('s', [{ path: p, content: Buffer.from('x') }]),
        ),
      ).rejects.toBeInstanceOf(AliasedPathError);
    }
    await expect(
      withAliasGuard(() => executor.statEntry('s', 'locked')),
    ).resolves.toMatchObject({ type: 'dir' });
    await expect(
      withAliasGuard(() =>
        executor.writeFiles('s', [
          { path: 'lockedx.txt', content: Buffer.from('y') },
        ]),
      ),
    ).resolves.toBeUndefined();
  });
});
