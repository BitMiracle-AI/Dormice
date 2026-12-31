import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readOnlyMounts } from './mounts';

/**
 * The loader is pure host filesystem — no Docker, so these run everywhere
 * (the real-host half of the question is docker.contract.test.ts).
 */
describe('readOnlyMounts', () => {
  let scratchDir: string | undefined;
  const scratch = async (): Promise<string> => {
    scratchDir = await mkdtemp(path.join(tmpdir(), 'dormice-mounts-'));
    return scratchDir;
  };
  afterEach(async () => {
    if (scratchDir !== undefined) {
      await rm(scratchDir, { recursive: true, force: true });
      scratchDir = undefined;
    }
  });

  const writeMounts = async (
    dir: string,
    entries: unknown,
  ): Promise<string> => {
    const file = path.join(dir, 'mounts.json');
    await writeFile(
      file,
      typeof entries === 'string' ? entries : JSON.stringify(entries),
    );
    return file;
  };

  it('a missing file is none configured — the default install never creates it', async () => {
    const dir = await scratch();
    expect(await readOnlyMounts(path.join(dir, 'absent.json'))).toEqual([]);
  });

  it('an empty array is configured-and-empty, the same no-op', async () => {
    const dir = await scratch();
    const file = await writeMounts(dir, []);
    expect(await readOnlyMounts(file)).toEqual([]);
  });

  it('resolves each source through its symlinks', async () => {
    const dir = await scratch();
    await mkdir(path.join(dir, 'v1'));
    await symlink('v1', path.join(dir, 'current'));
    // realpath on the expectation side too: on macOS the tmpdir itself is
    // a symlinked path (/var → /private/var), and the loader resolves
    // every hop, including that one.
    const realV1 = await realpath(path.join(dir, 'v1'));
    const file = await writeMounts(dir, [
      { source: path.join(dir, 'current'), target: '/opt/blocks/math' },
    ]);
    expect(await readOnlyMounts(file)).toEqual([
      { source: realV1, target: '/opt/blocks/math' },
    ]);
  });

  it('refuses a file that is not valid JSON, naming the file', async () => {
    const dir = await scratch();
    const file = await writeMounts(dir, '[{ "source": ');
    await expect(readOnlyMounts(file)).rejects.toThrow(
      new RegExp(`read-only mounts: ${file} is not valid JSON`),
    );
  });

  it('refuses a document that is not an array of entries', async () => {
    const dir = await scratch();
    const file = await writeMounts(dir, { source: '/srv/x', target: '/opt/x' });
    await expect(readOnlyMounts(file)).rejects.toThrow(/must be a JSON array/);
  });

  it('refuses an entry missing its fields, naming the entry', async () => {
    const dir = await scratch();
    const file = await writeMounts(dir, [{ source: '/srv/x' }]);
    await expect(readOnlyMounts(file)).rejects.toThrow(
      new RegExp(`${file} entry 1 needs non-empty string`),
    );
  });

  it('refuses a relative path', async () => {
    const dir = await scratch();
    await mkdir(path.join(dir, 'v1'));
    const file = await writeMounts(dir, [
      { source: 'v1', target: '/opt/blocks/math' },
    ]);
    await expect(readOnlyMounts(file)).rejects.toThrow(/must be absolute/);
  });

  it('refuses a source that does not resolve, naming the entry and both paths', async () => {
    const dir = await scratch();
    const gone = path.join(dir, 'gone', 'current');
    const file = await writeMounts(dir, [
      { source: gone, target: '/opt/blocks/math' },
    ]);
    await expect(readOnlyMounts(file)).rejects.toThrow(
      new RegExp(
        `${file} entry 1 \\(${gone} → /opt/blocks/math\\): source ${gone} does not resolve`,
      ),
    );
  });

  it('refuses a source that resolves to a file, not a directory', async () => {
    const dir = await scratch();
    await writeFile(path.join(dir, 'bundle.tgz'), 'x');
    const file = await writeMounts(dir, [
      { source: path.join(dir, 'bundle.tgz'), target: '/opt/blocks/math' },
    ]);
    await expect(readOnlyMounts(file)).rejects.toThrow(/not a directory/);
  });

  it('refuses duplicate targets', async () => {
    const dir = await scratch();
    await mkdir(path.join(dir, 'a'));
    await mkdir(path.join(dir, 'b'));
    const file = await writeMounts(dir, [
      { source: path.join(dir, 'a'), target: '/opt/blocks/math' },
      { source: path.join(dir, 'b'), target: '/opt/blocks/math' },
    ]);
    await expect(readOnlyMounts(file)).rejects.toThrow(
      /entry 2 .*already mounted/,
    );
  });

  it('refuses a target that would take the sandbox root or its disk mount over', async () => {
    const dir = await scratch();
    await mkdir(path.join(dir, 'a'));
    for (const target of ['/', '/home/user', '/home/user/blocks']) {
      const file = await writeMounts(dir, [
        { source: path.join(dir, 'a'), target },
      ]);
      await expect(readOnlyMounts(file)).rejects.toThrow(/take .* over/);
    }
  });

  it("refuses a colon in a path — Docker separates a bind's fields on it", async () => {
    const dir = await scratch();
    await mkdir(path.join(dir, 'a'));
    const file = await writeMounts(dir, [
      { source: path.join(dir, 'a'), target: '/opt/blocks/a:b' },
    ]);
    await expect(readOnlyMounts(file)).rejects.toThrow(/must not contain ':'/);
  });

  it("refuses '..' segments", async () => {
    const dir = await scratch();
    await mkdir(path.join(dir, 'a'));
    const file = await writeMounts(dir, [
      { source: path.join(dir, 'a'), target: '/opt/../etc' },
    ]);
    await expect(readOnlyMounts(file)).rejects.toThrow(/'\.\.' segments/);
  });
});
