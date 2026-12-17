import { spawn, spawnSync } from 'node:child_process';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  ALIASED_PATH_EXIT,
  aliasGuarded,
  buildWriteBatchTar,
  failingIndex,
  NOT_A_FILE_EXIT,
  PERMISSION_DENIED_EXIT,
  READ_FILE_RANGE_SCRIPT,
  READ_FILE_SCRIPT,
  READ_FILE_STREAM_SCRIPT,
  WRITE_BATCH_SCRIPT,
  WRITE_FILE_SCRIPT,
  writeBatchError,
  writeBatchScript,
  writtenBeforeFailure,
} from './docker-scripts';
import { CappedBuffer } from './docker-streams';
import type { FileToWrite } from './executor';
import { NotAFileError, PermissionDeniedError } from './executor';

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

/**
 * The batch write's two ends, exercised on the host the way the executor
 * runs them: the tar builder's output is checked byte-level and through
 * the host's own tar (bsdtar on a Mac, GNU on CI — both must accept it,
 * since the in-container consumer is GNU tar), and WRITE_BATCH_SCRIPT runs
 * under bash with the archive piped into its stdin. The happy paths live
 * here so the behavior is proven on a Mac dev box too; the gVisor/overlay
 * physics stay the executor contract's job on the Linux host.
 */

interface BatchRun {
  exit: number;
  stdout: string;
  stderr: string;
}

function runBatchScript(stdin: Buffer): Promise<BatchRun> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-c', WRITE_BATCH_SCRIPT, 'bash'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => errors.push(c));
    child.on('error', reject);
    child.on('exit', (code) =>
      resolve({
        exit: code ?? -1,
        stdout: Buffer.concat(chunks).toString('utf8'),
        stderr: Buffer.concat(errors).toString('utf8'),
      }),
    );
    child.stdin.end(stdin);
  });
}

/** Members of an ustar archive, read straight off the bytes. */
function tarMembers(archive: Buffer): Array<{ name: string; data: Buffer }> {
  const members: Array<{ name: string; data: Buffer }> = [];
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(
      header.subarray(124, 135).toString('utf8').replace(/^0+/, '') || '0',
      8,
    );
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const dataStart = offset + 512;
    members.push({
      name,
      data: Buffer.from(archive.subarray(dataStart, dataStart + size)),
    });
    offset = dataStart + size + ((512 - (size % 512)) % 512);
  }
  return members;
}

function batchArchive(
  files: FileToWrite[],
  resolvedPaths: string[],
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    const stream = buildWriteBatchTar(files, resolvedPaths);
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

describe('the batch failure protocol: stdout index -> typed error', () => {
  function stdoutOf(text: string): CappedBuffer {
    const cap = new CappedBuffer(1024);
    cap.end(Buffer.from(text));
    return cap;
  }

  it('the bare number is the failing index — and the count of what got written', () => {
    expect(failingIndex(stdoutOf('1\n'))).toBe(1);
    expect(failingIndex(stdoutOf('noise\n0\n'))).toBe(0);
    expect(failingIndex(stdoutOf(''))).toBeUndefined();
    expect(failingIndex(stdoutOf('12 files\n'))).toBeUndefined();
    expect(writtenBeforeFailure(stdoutOf('2\n'), 5)).toBe(2);
    // An index past the batch maps to nothing claimed.
    expect(writtenBeforeFailure(stdoutOf('9\n'), 5)).toBe(0);
  });

  it('the private exit codes map onto the typed per-file errors, path named', () => {
    const paths = ['/home/user/a.txt', '/home/user', '/home/user/c.txt'];
    const notAFile = writeBatchError(
      NOT_A_FILE_EXIT,
      stdoutOf('1\n'),
      '',
      paths,
      'box',
    );
    expect(notAFile).toBeInstanceOf(NotAFileError);
    expect(notAFile.message).toBe('not a regular file: /home/user');

    const denied = writeBatchError(
      PERMISSION_DENIED_EXIT,
      stdoutOf('2\n'),
      '',
      paths,
      'box',
    );
    expect(denied).toBeInstanceOf(PermissionDeniedError);
    expect(denied.message).toBe(
      'cannot write /home/user/c.txt: the sandbox user lacks write permission there — use a workspace-relative path (lands under /home/user) or another user-writable absolute path',
    );
  });

  it('a refusal without an index degrades to the batch-level form, stderr as prose', () => {
    const error = writeBatchError(
      NOT_A_FILE_EXIT,
      stdoutOf(''),
      'tar: unexpected EOF in archive',
      ['/home/user/a.txt'],
      'box',
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NotAFileError);
    expect(error.message).toBe(
      'writing 1 files in box failed (exit 45): tar: unexpected EOF in archive',
    );
    // And a clean stderr stays out of the message entirely.
    expect(
      writeBatchError(1, stdoutOf('0\n'), '', ['/home/user/a.txt'], 'box')
        .message,
    ).toBe('writing /home/user/a.txt in box failed (exit 1)');
  });
});

describe('buildWriteBatchTar: the manifest-and-index ustar shape', () => {
  it('manifest first in array order, payload members named by index', async () => {
    const files: FileToWrite[] = [
      { path: 'a.txt', content: Buffer.from('aaa') },
      { path: 'deep/b.bin', content: Buffer.from([0, 255, 7, 128]) },
    ];
    const resolved = ['/home/user/a.txt', '/home/user/deep/b.bin'];
    const members = tarMembers(await batchArchive(files, resolved));
    expect(members).toHaveLength(3);
    expect(members[0]!.name).toBe('_m');
    expect(members[0]!.data.toString('utf8')).toBe(
      '/home/user/a.txt\0/home/user/deep/b.bin\0',
    );
    expect(members[1]!.name).toBe('0');
    expect(members[1]!.data.equals(files[0]!.content)).toBe(true);
    expect(members[2]!.name).toBe('1');
    // Binary rides byte-exact — the tar is a container, not a codec.
    expect(members[2]!.data.equals(files[1]!.content)).toBe(true);
  });

  it('the host tar accepts the archive and lists every member', async () => {
    const files: FileToWrite[] = [
      { path: 'x.txt', content: Buffer.from('x') },
      { path: 'y.bin', content: Buffer.alloc(4096, 9) },
    ];
    const archive = await batchArchive(files, ['/a', '/b']);
    const listing = await new Promise<string>((resolve, reject) => {
      const child = spawn('tar', ['-t', '-f', '-'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => out.push(c));
      child.on('error', reject);
      child.on('exit', (code) =>
        code === 0
          ? resolve(Buffer.concat(out).toString('utf8'))
          : reject(new Error(`host tar refused the archive (exit ${code})`)),
      );
      child.stdin.end(archive);
    });
    expect(listing.split('\n').filter((l) => l !== '')).toEqual([
      '_m',
      '0',
      '1',
    ]);
  });
});

/**
 * The happy paths end in `cat >`, WRITE_FILE_SCRIPT's own landing — and
 * every other ingredient (bash, mktemp, bsdtar/GNU tar, read -d '') runs
 * on a Mac dev box the same as in the Ubuntu sandbox, so the whole
 * behavioral exam runs here rather than behind a Linux gate. The
 * gVisor/overlay physics stay the executor contract's job on CI.
 */
describe('WRITE_BATCH_SCRIPT against a live bash', () => {
  const roots: string[] = [];

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await chmod(root, 0o755).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  async function stage(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'dormice-batch-'));
    roots.push(root);
    return root;
  }

  it('a stream that is not the archive fails without naming an index', async () => {
    const run = await runBatchScript(Buffer.from('this is not a tar'));
    expect(run.exit).not.toBe(0);
    expect(run.stdout).toBe('');
  });

  it('writes the whole batch: deep parents, overwrites, byte-exact content', async () => {
    const root = await stage();
    await writeFile(path.join(root, 'old.txt'), 'stale');
    const files: FileToWrite[] = [
      { path: 'one.txt', content: Buffer.from('first') },
      {
        path: `${root}/made/up/deep/two.bin`,
        content: Buffer.from([1, 2, 3, 0, 255]),
      },
      { path: `${root}/old.txt`, content: Buffer.from('fresh') },
    ];
    const run = await runBatchScript(
      await batchArchive(files, [
        `${root}/one.txt`,
        `${root}/made/up/deep/two.bin`,
        `${root}/old.txt`,
      ]),
    );
    expect(run.exit).toBe(0);
    expect(run.stdout).toBe('');
    expect(await readFile(path.join(root, 'one.txt'), 'utf8')).toBe('first');
    expect(await readFile(path.join(root, 'made/up/deep/two.bin'))).toEqual(
      Buffer.from([1, 2, 3, 0, 255]),
    );
    expect(await readFile(path.join(root, 'old.txt'), 'utf8')).toBe('fresh');
  });

  it('a symlinked target is written through, the link and its mode untouched', async () => {
    // The landing must stay `cat >`: a rename would swap the link itself
    // for a regular file and re-stamp the mode — a behavior the per-file
    // channel never had (Dormice#22 review, supervised).
    const root = await stage();
    const real = path.join(root, 'real.txt');
    await writeFile(real, 'before', { mode: 0o600 });
    const link = path.join(root, 'link.txt');
    await mkdir(path.join(root, 'out'));
    await writeFile(path.join(root, 'out', 'content.txt'), 'after');
    await symlink(real, link);
    const files: FileToWrite[] = [
      { path: link, content: Buffer.from('after') },
    ];
    const run = await runBatchScript(
      await batchArchive(
        files,
        files.map((f) => f.path),
      ),
    );
    expect(run.exit).toBe(0);
    // The link still links (lstat: stat would follow it); the pointed-to
    // file got the content and kept its own 0600 (a rename would have
    // left a fresh mode on a new file).
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect((await stat(real)).mode & 0o777).toBe(0o600);
    expect(await readFile(real, 'utf8')).toBe('after');
  });

  it('fails fast in array order: the earlier file stays written, the later never lands', async () => {
    const root = await stage();
    await mkdir(path.join(root, 'occupied'));
    const files: FileToWrite[] = [
      { path: `${root}/before.txt`, content: Buffer.from('landed') },
      { path: `${root}/occupied`, content: Buffer.from('x') },
      { path: `${root}/after.txt`, content: Buffer.from('never') },
    ];
    const run = await runBatchScript(
      await batchArchive(
        files,
        files.map((f) => f.path),
      ),
    );
    expect(run.exit).toBe(NOT_A_FILE_EXIT);
    expect(run.stdout).toBe('1\n');
    expect(await readFile(path.join(root, 'before.txt'), 'utf8')).toBe(
      'landed',
    );
    await expect(readFile(path.join(root, 'after.txt'))).rejects.toThrow();
  });

  it('a repeated path settles on the last content, like per-file writes', async () => {
    const root = await stage();
    const files: FileToWrite[] = [
      { path: `${root}/dup.txt`, content: Buffer.from('older') },
      { path: `${root}/dup.txt`, content: Buffer.from('newer') },
    ];
    const run = await runBatchScript(
      await batchArchive(
        files,
        files.map((f) => f.path),
      ),
    );
    expect(run.exit).toBe(0);
    expect(await readFile(path.join(root, 'dup.txt'), 'utf8')).toBe('newer');
  });

  it('an overwritten file keeps its own mode, like `cat >` would', async () => {
    // The staging member carries the umask's mode; the target's must
    // survive — the second of the two semantic drifts the review pinned.
    const root = await stage();
    const target = path.join(root, 'modes.txt');
    await writeFile(target, 'old', { mode: 0o640 });
    const files: FileToWrite[] = [
      { path: target, content: Buffer.from('new') },
    ];
    const run = await runBatchScript(
      await batchArchive(
        files,
        files.map((f) => f.path),
      ),
    );
    expect(run.exit).toBe(0);
    expect((await stat(target)).mode & 0o777).toBe(0o640);
    expect(await readFile(target, 'utf8')).toBe('new');
  });

  it('a manifest line whose member never unpacked is a failure, never a silent zero exit', async () => {
    // The audit pass is the count-and-path check: hand it a truncated
    // batch (two manifest records, one payload member) and the missing
    // file must stop the script with its index — not pass as success.
    const root = await stage();
    const archive = await batchArchive(
      [
        { path: `${root}/there.txt`, content: Buffer.from('y') },
        { path: `${root}/absent.txt`, content: Buffer.from('n') },
      ],
      [`${root}/there.txt`, `${root}/absent.txt`],
    );
    // Strip member "1": header (512) + its payload — everything after the
    // end of member "0" minus the archive's zero blocks.
    const members = tarMembers(archive);
    const truncated = archive.subarray(
      0,
      archive.length -
        512 -
        members[2]!.data.length -
        ((512 - (members[2]!.data.length % 512)) % 512) -
        1024,
    );
    const run = await runBatchScript(truncated);
    expect(run.exit).toBe(1);
    expect(run.stdout).toBe('1\n');
    expect(await readFile(path.join(root, 'there.txt'), 'utf8')).toBe('y');
    await expect(readFile(path.join(root, 'absent.txt'))).rejects.toThrow();
  });

  it.skipIf(isRoot)(
    'an unwritable existing target refuses with its index, nothing copied',
    async () => {
      const root = await stage();
      const frozen = path.join(root, 'frozen.txt');
      await writeFile(frozen, 'old');
      await chmod(frozen, 0o000);
      const files: FileToWrite[] = [
        { path: frozen, content: Buffer.from('new') },
      ];
      const run = await runBatchScript(
        await batchArchive(
          files,
          files.map((f) => f.path),
        ),
      );
      expect(run.exit).toBe(PERMISSION_DENIED_EXIT);
      expect(run.stdout).toBe('0\n');
      // Nothing landed: the old content is still the file's — readable
      // again once the test gives the mode back.
      await chmod(frozen, 0o644);
      expect(await readFile(frozen, 'utf8')).toBe('old');
    },
  );

  it.skipIf(isRoot)(
    'a target under an unwritable ancestor stops the batch with its index',
    async () => {
      const root = await stage();
      await mkdir(path.join(root, 'locked'), { recursive: true });
      await chmod(path.join(root, 'locked'), 0o555);
      const files: FileToWrite[] = [
        { path: `${root}/ok.txt`, content: Buffer.from('fine') },
        {
          path: `${root}/locked/inner/target.txt`,
          content: Buffer.from('refused'),
        },
      ];
      const run = await runBatchScript(
        await batchArchive(
          files,
          files.map((f) => f.path),
        ),
      );
      expect(run.exit).toBe(PERMISSION_DENIED_EXIT);
      expect(run.stdout).toBe('1\n');
      expect(await readFile(path.join(root, 'ok.txt'), 'utf8')).toBe('fine');
    },
  );
});

/**
 * The alias guard (#20 r2), run on the host the way the executor runs it.
 * It needs GNU realpath -m and stat -c, which are native on the Linux CI
 * runner. On a Mac dev box the Homebrew coreutils (grealpath, gstat) are
 * shimmed in front of PATH under their GNU names. Without either, only
 * the fail-closed case runs.
 */
describe('alias guard scripts (#20 r2)', () => {
  const roots: string[] = [];
  let shimDir: string | undefined;

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    if (shimDir !== undefined)
      await rm(shimDir, { recursive: true, force: true });
  });

  function gnuWorks(env: NodeJS.ProcessEnv): boolean {
    const probe = spawnSync(
      'bash',
      ['-c', 'realpath -m -- /x/y >/dev/null && stat -c %h -- / >/dev/null'],
      { env, stdio: 'ignore' },
    );
    return probe.status === 0;
  }

  /** An env whose PATH resolves realpath/stat to the GNU tools, or undefined. */
  function gnuEnv(): NodeJS.ProcessEnv | undefined {
    if (gnuWorks(process.env)) return process.env;
    const g = spawnSync(
      'bash',
      ['-c', 'command -v grealpath && command -v gstat'],
      {
        encoding: 'utf8',
      },
    );
    if (g.status !== 0) return undefined;
    const [grealpath, gstat] = g.stdout.trim().split('\n');
    if (!grealpath || !gstat) return undefined;
    shimDir ??= (() => {
      const dir = spawnSync('mktemp', ['-d'], {
        encoding: 'utf8',
      }).stdout.trim();
      spawnSync('ln', ['-s', grealpath, `${dir}/realpath`]);
      spawnSync('ln', ['-s', gstat, `${dir}/stat`]);
      return dir;
    })();
    const env = { ...process.env, PATH: `${shimDir}:${process.env.PATH}` };
    return gnuWorks(env) ? env : undefined;
  }

  const env = gnuEnv();

  function run(
    script: string,
    args: string[],
    opts: { env?: NodeJS.ProcessEnv; stdin?: Buffer } = {},
  ): Promise<{ exit: number; stdout: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn('bash', ['-c', script, 'bash', ...args], {
        env: opts.env ?? env,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
      child.on('error', reject);
      child.on('exit', (code) =>
        resolve({
          exit: code ?? -1,
          stdout: Buffer.concat(chunks).toString('utf8'),
        }),
      );
      child.stdin.end(opts.stdin ?? Buffer.alloc(0));
    });
  }

  /** A canonical scratch root (macOS tmpdir is itself behind /var -> /private/var). */
  async function scratch(): Promise<string> {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'alias-')));
    roots.push(root);
    return root;
  }

  it.skipIf(env === undefined)(
    'a canonical path passes: the script body runs',
    async () => {
      const root = await scratch();
      await writeFile(path.join(root, 'f.txt'), 'x');
      const guarded = aliasGuarded('echo ran', ['$1'], true);
      expect(await run(guarded, [path.join(root, 'f.txt')])).toEqual({
        exit: 0,
        stdout: 'ran\n',
      });
      // Not yet existing (a write's target) is canonical too.
      expect((await run(guarded, [path.join(root, 'new', 'g.txt')])).exit).toBe(
        0,
      );
    },
  );

  it.skipIf(env === undefined)(
    'a symlink anywhere in the path refuses before the body runs',
    async () => {
      const root = await scratch();
      await mkdir(path.join(root, 'real'));
      await writeFile(path.join(root, 'real', 'f.txt'), 'x');
      await symlink(
        path.join(root, 'real', 'f.txt'),
        path.join(root, 'link.txt'),
      );
      await symlink(path.join(root, 'real'), path.join(root, 'dirlink'));
      const guarded = aliasGuarded('echo ran', ['$1']);
      for (const alias of [
        path.join(root, 'link.txt'),
        path.join(root, 'dirlink', 'f.txt'),
        // A write's target under a symlinked directory, not existing yet.
        path.join(root, 'dirlink', 'new.txt'),
      ]) {
        expect(await run(guarded, [alias])).toEqual({
          exit: ALIASED_PATH_EXIT,
          stdout: '',
        });
      }
      // Every named parameter is checked: move's destination too.
      const move = aliasGuarded('echo ran', ['$1', '$2']);
      expect(
        (
          await run(move, [
            path.join(root, 'real', 'f.txt'),
            path.join(root, 'dirlink', 'g'),
          ])
        ).exit,
      ).toBe(ALIASED_PATH_EXIT);
    },
  );

  it.skipIf(env === undefined)(
    'a hard-linked file refuses for the content verbs only',
    async () => {
      const root = await scratch();
      await writeFile(path.join(root, 'a.txt'), 'x');
      await link(path.join(root, 'a.txt'), path.join(root, 'b.txt'));
      const content = aliasGuarded('echo ran', ['$1'], true);
      expect((await run(content, [path.join(root, 'b.txt')])).exit).toBe(
        ALIASED_PATH_EXIT,
      );
      const meta = aliasGuarded('echo ran', ['$1']);
      expect((await run(meta, [path.join(root, 'b.txt')])).exit).toBe(0);
    },
  );

  /** GNU `realpath -m PATH`, exit status and stdout, under the shimmed env. */
  function realpathM(p: string): { status: number | null; out: string } {
    const r = spawnSync('bash', ['-c', 'realpath -m -- "$1"', 'bash', p], {
      env,
      encoding: 'utf8',
    });
    return { status: r.status, out: r.stdout.replace(/\n$/, '') };
  }

  it.skipIf(env === undefined)(
    'a symlink loop refuses, though realpath -m hands it back unchanged (#30)',
    async () => {
      const root = await scratch();
      await symlink('l', path.join(root, 'l'));
      await symlink('b', path.join(root, 'a'));
      await symlink('a', path.join(root, 'b'));
      const loops = [
        path.join(root, 'l'),
        path.join(root, 'l', 'x.txt'),
        path.join(root, 'a'),
        path.join(root, 'b'),
        path.join(root, 'a', 'x.txt'),
      ];
      // The verification probe's form: GNU -m answers a loop with the input
      // itself and exit 0, so a bare equality test let it through.
      for (const p of loops)
        expect(realpathM(p)).toEqual({ status: 0, out: p });
      for (const content of [false, true]) {
        const guarded = aliasGuarded('echo ran', ['$1'], content);
        for (const p of loops) {
          expect(await run(guarded, [p])).toEqual({
            exit: ALIASED_PATH_EXIT,
            stdout: '',
          });
        }
      }
      // Two literal loop paths, as move names them: refused, not shared.
      expect(
        (
          await run(aliasGuarded('echo ran', ['$1', '$2']), [
            path.join(root, 'a'),
            path.join(root, 'b'),
          ])
        ).exit,
      ).toBe(ALIASED_PATH_EXIT);
      // The batch pre-pass too: nothing lands.
      const archive = await batchArchive(
        [
          { path: 'ok.txt', content: Buffer.from('first') },
          { path: 'loop.txt', content: Buffer.from('second') },
        ],
        [path.join(root, 'ok.txt'), path.join(root, 'b')],
      );
      expect(
        (await run(writeBatchScript(true), [], { stdin: archive })).exit,
      ).toBe(ALIASED_PATH_EXIT);
      await expect(lstat(path.join(root, 'ok.txt'))).rejects.toThrow();
    },
  );

  it.skipIf(env === undefined || isRoot)(
    'a path under a directory the caller cannot search refuses (#30)',
    async () => {
      const root = await scratch();
      const locked = path.join(root, 'locked');
      await mkdir(locked);
      await writeFile(path.join(root, 'real.txt'), 'x');
      await symlink(path.join(root, 'real.txt'), path.join(locked, 'link'));
      await writeFile(path.join(locked, 'f.txt'), 'y');
      await chmod(locked, 0o000);
      try {
        const hidden = [
          // A symlink the caller cannot see: an alias of real.txt.
          path.join(locked, 'link'),
          path.join(locked, 'link', 'x'),
          path.join(locked, 'f.txt'),
          path.join(locked, 'missing', 'deep.txt'),
        ];
        // The probe's form again: EACCES reads as "missing" under -m.
        for (const p of hidden) {
          expect(realpathM(p)).toEqual({ status: 0, out: p });
        }
        for (const content of [false, true]) {
          const guarded = aliasGuarded('echo ran', ['$1'], content);
          for (const p of hidden) {
            expect((await run(guarded, [p])).exit).toBe(ALIASED_PATH_EXIT);
          }
        }
        // The directory itself is fully visible from its searchable parent.
        expect(
          (await run(aliasGuarded('echo ran', ['$1']), [locked])).exit,
        ).toBe(0);
      } finally {
        await chmod(locked, 0o700);
      }
    },
  );

  it.skipIf(env === undefined)(
    'the walk stays out of the way of canonical paths (#30)',
    async () => {
      const root = await scratch();
      await mkdir(path.join(root, 'a', 'b'), { recursive: true });
      await writeFile(path.join(root, 'a', 'b', 'f.txt'), 'x');
      await writeFile(path.join(root, 'file'), 'x');
      const guarded = aliasGuarded('echo ran', ['$1'], true);
      for (const p of [
        '/',
        root,
        path.join(root, 'a', 'b', 'f.txt'),
        path.join(root, 'a', 'b', 'new', 'deeper', 'g.txt'),
        // Under a regular file: nothing there exists, nothing can alias.
        path.join(root, 'file', 'x'),
      ]) {
        expect(await run(guarded, [p])).toEqual({ exit: 0, stdout: 'ran\n' });
      }
      // Not lexically canonical (a trailing slash, a dot): refused as before.
      for (const p of [`${root}/a/`, `${root}/./a`, 'relative.txt']) {
        expect((await run(guarded, [p])).exit).toBe(ALIASED_PATH_EXIT);
      }
    },
  );

  it.skipIf(env === undefined)(
    'the guarded batch refuses an aliased manifest path before landing anything',
    async () => {
      const root = await scratch();
      await mkdir(path.join(root, 'real'));
      await symlink(path.join(root, 'real'), path.join(root, 'dirlink'));
      const files: FileToWrite[] = [
        { path: 'ok.txt', content: Buffer.from('first') },
        { path: 'aliased.txt', content: Buffer.from('second') },
      ];
      const paths = [
        path.join(root, 'ok.txt'),
        path.join(root, 'dirlink', 'aliased.txt'),
      ];
      const archive = await batchArchive(files, paths);
      const guarded = await run(writeBatchScript(true), [], { stdin: archive });
      expect(guarded.exit).toBe(ALIASED_PATH_EXIT);
      // Nothing landed — not even the canonical file ahead of the alias.
      await expect(lstat(path.join(root, 'ok.txt'))).rejects.toThrow();
      // Unguarded (the exclusive redo), the same batch writes through.
      const plain = await run(writeBatchScript(false), [], { stdin: archive });
      expect(plain.exit).toBe(0);
      expect(
        await readFile(path.join(root, 'real', 'aliased.txt'), 'utf8'),
      ).toBe('second');
      expect(writeBatchScript(false)).toBe(WRITE_BATCH_SCRIPT);
    },
  );

  it('fails closed without GNU realpath: refused, never treated as canonical', async () => {
    const root = await scratch();
    const empty = await mkdtemp(path.join(tmpdir(), 'nopath-'));
    roots.push(empty);
    // bash by absolute path; nothing else resolvable on PATH.
    const bash = spawnSync('bash', ['-c', 'command -v bash'], {
      encoding: 'utf8',
    }).stdout.trim();
    const result = await new Promise<number>((resolve, reject) => {
      const child = spawn(
        bash,
        ['-c', aliasGuarded('echo ran', ['$1']), 'bash', path.join(root, 'f')],
        { env: { PATH: empty }, stdio: 'ignore' },
      );
      child.on('exit', (code) => resolve(code ?? -1));
      child.on('error', reject);
    });
    expect(result).toBe(ALIASED_PATH_EXIT);
  });
});
