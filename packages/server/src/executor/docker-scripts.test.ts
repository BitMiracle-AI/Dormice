import { spawn } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PERMISSION_DENIED_EXIT,
  READ_FILE_RANGE_SCRIPT,
  READ_FILE_SCRIPT,
  READ_FILE_STREAM_SCRIPT,
  WRITE_FILE_SCRIPT,
} from './docker-scripts';

/**
 * The permission-refusal branch of the file-op scripts, run the way the
 * executor runs them (bash -c SCRIPT bash <path>) straight on the host.
 * Only the refusal paths live here — they exit before any GNU-only tool
 * (stat -c, dd iflag) so the suite is honest on a Mac dev box too; the
 * scripts' happy paths are the executor contract's job, under real
 * sandbox permissions on the Linux host.
 *
 * Skipped as root (CI runners execute as root): POSIX permission bits
 * simply don't apply to uid 0, so the refusal premise never fires there.
 */
const isRoot = process.getuid?.() === 0;
function runScript(script: string, ...args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-c', script, 'bash', ...args], {
      stdio: 'ignore',
    });
    child.on('exit', (code) => resolve(code ?? -1));
    child.on('error', reject);
  });
}

describe.skipIf(isRoot)('file-op scripts: permission refusal exit', () => {
  const roots: string[] = [];

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      // Undo the restrictive modes first: rm needs the very permissions
      // the test just took away.
      await chmod(root, 0o755).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  async function stage(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'dormice-scripts-'));
    roots.push(root);
    return root;
  }

  it('WRITE_FILE_SCRIPT refuses a target under an unwritable ancestor', async () => {
    const root = await stage();
    // The ancestor exists and is read-only: the nearest existing directory
    // of /locked/inner/target.txt is /locked itself.
    await mkdir(path.join(root, 'locked'), { recursive: true });
    await chmod(path.join(root, 'locked'), 0o555);
    const exit = await runScript(
      WRITE_FILE_SCRIPT,
      path.join(root, 'locked', 'inner', 'target.txt'),
    );
    expect(exit).toBe(PERMISSION_DENIED_EXIT);
  });

  it('WRITE_FILE_SCRIPT refuses overwriting an unwritable existing file', async () => {
    const root = await stage();
    const target = path.join(root, 'frozen.txt');
    await writeFile(target, 'old');
    await chmod(target, 0o000);
    const exit = await runScript(WRITE_FILE_SCRIPT, target);
    expect(exit).toBe(PERMISSION_DENIED_EXIT);
  });

  it('WRITE_FILE_SCRIPT creates parents under a writable ancestor and streams content', async () => {
    // The negative space of the refusal: a root-level-shaped path (missing
    // intermediate directories) whose nearest existing ancestor IS
    // writable goes through — the walk-up must not mistake a missing
    // directory for an unwritable one, or -p's whole job would be gone.
    const root = await stage();
    const target = path.join(root, 'made/up/deep/target.txt');
    const exit = await runScript(WRITE_FILE_SCRIPT, target);
    expect(exit).toBe(0);
    expect(await readFile(target, 'utf8')).toBe('');
  });

  it('READ_FILE_SCRIPT refuses an unreadable file', async () => {
    const root = await stage();
    const target = path.join(root, 'sealed.txt');
    await writeFile(target, 'secret');
    await chmod(target, 0o000);
    // Exits at the readability gate, before the GNU-only size gate.
    const exit = await runScript(READ_FILE_SCRIPT, target, '1048576');
    expect(exit).toBe(PERMISSION_DENIED_EXIT);
  });

  it('READ_FILE_STREAM_SCRIPT refuses an unreadable file', async () => {
    const root = await stage();
    const target = path.join(root, 'sealed.txt');
    await writeFile(target, 'secret');
    await chmod(target, 0o000);
    const exit = await runScript(READ_FILE_STREAM_SCRIPT, target);
    expect(exit).toBe(PERMISSION_DENIED_EXIT);
  });

  it('READ_FILE_RANGE_SCRIPT refuses an unreadable file', async () => {
    const root = await stage();
    const target = path.join(root, 'sealed.txt');
    await writeFile(target, 'secret');
    await chmod(target, 0o000);
    // Exits at the readability gate, before the GNU-only dd slice.
    const exit = await runScript(READ_FILE_RANGE_SCRIPT, target, '0', '4');
    expect(exit).toBe(PERMISSION_DENIED_EXIT);
  });
});
