import { Readable } from 'node:stream';
import { resolveSandboxPath } from '@dormice/shared';
import { CappedBuffer } from './docker-streams';
import { NotAFileError, PermissionDeniedError } from './executor';
import type {
  FileToWrite,
  SandboxEntry,
  WatchEvent,
} from './executor';

/**
 * Messages for the structured permission refusal (exit PERMISSION_DENIED_EXIT).
 * The hint is the point: a model told "Permission denied" retries the same
 * root-level path forever — told where it can write, it recovers in one step.
 * The batch channel's error parser (below) composes with them.
 */
export function cannotWriteMessage(path: string): string {
  return `cannot write ${path}: the sandbox user lacks write permission there — use a workspace-relative path (lands under /home/user) or another user-writable absolute path`;
}

/**
 * Every script the DockerExecutor runs inside a sandbox, with the parsers
 * for their output. A script and its parser are one wire format — they
 * change together, which is why they share this file. No user input is
 * ever spliced into a script: arguments travel as positional shell
 * parameters ($1, $2, ...), set by the exec's argv.
 */

/**
 * In-container deadline for file operations, same mechanism as exec's
 * (host-side disconnects cannot kill an in-container process). Not a user
 * knob: 16 MiB on a local ext4 is subsecond work — this guard only exists
 * so a pathological target cannot hang the daemon's request forever.
 */
export const FILE_OP_TIMEOUT_SECONDS = 60;

/**
 * The file-op scripts talk back through exit codes of our choosing — private
 * numbers between the daemon and its own script, no user command runs inside.
 * They map 1:1 onto the typed file errors both executors must throw.
 */
export const NO_SUCH_FILE_EXIT = 44;
export const NOT_A_FILE_EXIT = 45;
export const TOO_LARGE_EXIT = 46;
export const NOT_A_DIR_EXIT = 47;
export const ALREADY_EXISTS_EXIT = 48;
export const PERMISSION_DENIED_EXIT = 49;
/** The alias guard's refusal (aliasGuarded, #20 r2) -> AliasedPathError. */
export const ALIASED_PATH_EXIT = 50;

/**
 * The alias guard (#20 r2) as one bash function: `canonical PATH [c]`
 * succeeds only when PATH is its own realpath, so no component of it is a
 * symlink. With the second argument (the content verbs), an existing
 * regular file must also have a single hard link. Any failure counts as
 * "may alias": realpath missing or not GNU (no -m), a symlink loop, a
 * component the user cannot traverse. The caller then takes the exclusive
 * slot, the pre-#20 behavior, so the guard can only cost concurrency,
 * never safety. `realpath -m` because the path may not exist yet (a
 * write); it still resolves every symlink in the existing prefix.
 * GNU-only, like the find/stat scripts below.
 *
 * Why the walk after the realpath check (#30): `realpath -m` does NOT
 * fail where it cannot resolve. GNU coreutils (gnulib canonicalize,
 * CAN_MISSING) answers two shapes with the input itself and exit 0:
 *   - a symlink loop (`l -> l`, `a -> b -> a`, and anything under one):
 *     the loop is detected and the link kept as a literal component;
 *   - a path under a directory the caller cannot search (mode 000): the
 *     lstat fails with EACCES, which -m reads as "missing", so a symlink
 *     in there is never seen.
 * Both pass a bare equality test, and two literal paths in such a place
 * held shared slots side by side (issue 20 verification, FAIL item 2).
 * The guard takes these forms the conservative way: the realpath exit
 * status is checked on its own, and the existing prefix is then walked
 * one component at a time. Every directory passed through must be
 * searchable (`-x`), so each lstat below it is a real answer, and no
 * component may be a symlink (`-L`, which a loop or a dangling link
 * still is). A walk that cannot see the whole path refuses, and the verb
 * redoes in the exclusive slot. The walk stops at the first component
 * that is not a directory (missing, or a file): nothing below it exists,
 * so nothing below it can alias. It runs only bash builtins, one test
 * per component, with no fork and no extra exec.
 *
 * The channel is GNU realpath(1) inside the container, not Node: the
 * runsc rootfs is invisible to the host. Node's fs.realpath and
 * fs.realpath.native (libc realpath(3)) differ here: they throw ELOOP,
 * EACCES or ENOENT where `realpath -m` answers the input with exit 0. So
 * GNU -m's silence was never proof that the path is canonical. The walk
 * checks for the failure that -m hides.
 */
const CANONICAL_FN = [
  'canonical() {',
  '  local _r _q _t _c',
  '  _r=$(realpath -m -- "$1" 2>/dev/null) || return 1',
  '  [ "$_r" = "$1" ] || return 1',
  '  _q=/ _t=${1#/}',
  '  while [ -n "$_t" ] && [ -d "$_q" ]; do',
  '    [ -x "$_q" ] || return 1',
  '    _c=${_t%%/*}',
  '    if [ "$_c" = "$_t" ]; then _t=; else _t=${_t#*/}; fi',
  '    _q=${_q%/}/$_c',
  '    [ ! -L "$_q" ] || return 1',
  '  done',
  '  [ -z "$2" ] || [ ! -f "$1" ] || [ "$(stat -c %h -- "$1" 2>/dev/null)" = 1 ]',
  '}',
].join('\n');

/**
 * `script` with the alias guard in front (#20 r2): each of `params` (the
 * script's positional parameters naming paths, e.g. '$1') must be
 * canonical, or the script exits ALIASED_PATH_EXIT before its first line
 * runs. `content` adds the single-hard-link demand (readFile). Same exec,
 * same argv: the guard costs a realpath per path, not a round trip.
 */
export function aliasGuarded(
  script: string,
  params: readonly string[],
  content = false,
): string {
  const flag = content ? ' c' : '';
  return [
    CANONICAL_FN,
    ...params.map(
      (param) => `canonical "${param}"${flag} || exit ${ALIASED_PATH_EXIT}`,
    ),
    script,
  ].join('\n');
}

/**
 * $1 = absolute path. Refuses a target that exists but is not a regular
 * file (directory, FIFO — `cat >` into a FIFO would block forever), creates
 * the parents, then streams stdin into the file. Runs as uid 1000, so
 * in-sandbox permissions apply honestly, and path resolution — symlinks
 * included — happens inside the container, where there is no host to
 * escape to.
 */
export const WRITE_FILE_SCRIPT = [
  `[ ! -e "$1" ] || [ -f "$1" ] || exit ${NOT_A_FILE_EXIT}`,
  // Walk up to the nearest existing ancestor and demand write permission
  // there — that is the directory mkdir -p will actually create into (or
  // pass through). Root-level absolute paths (the caller's /svg/... land
  // on /) fail here with a structured refusal instead of mkdir's bare
  // "Permission denied"; a missing ancestor does not, since its nearest
  // existing parent may well be writable (that is the whole point of -p).
  'dir="$1"; while [ ! -d "$dir" ]; do dir="$(dirname -- "$dir")"; done',
  `[ -w "$dir" ] || exit ${PERMISSION_DENIED_EXIT}`,
  `[ ! -e "$1" ] || [ -w "$1" ] || exit ${PERMISSION_DENIED_EXIT}`,
  'mkdir -p -- "$(dirname -- "$1")" && exec cat > "$1"',
].join('\n');

/**
 * The batch write's wire format, both ends in this file: buildWriteBatchTar
 * (the daemon side) produces the tar this script consumes. One exec carries
 * the whole batch — the per-file shape (WRITE_FILE_SCRIPT per file) costs
 * one gVisor exec each (~2.5s under runsc), which turned a 10-file skill
 * upload into 25s of pure exec tax (Dormice#22, Case#26).
 *
 * The tar arrives on stdin and is unpacked straight into a private tmp
 * directory — no tar file on disk, the pipe never becomes a heap-sized
 * buffer on either side. Member zero is `_m`, the manifest: one NUL-
 * terminated record per file, in array order, record body the absolute
 * target path. Members 1..N are named by their index ("0", "1", ...) —
 * names are indices precisely so no path ever becomes a member name,
 * which caps the ustar name field's 99-byte ceiling out of the protocol
 * (paths live in the manifest, size-unbounded). The script walks the
 * manifest in order and copies member n into manifest line n's path with
 * `cat >` — the very writer the per-file channel uses — so a symlinked
 * target is written through (not replaced) and an overwritten file keeps
 * its own mode (not the staging umask); a repeated path just copies
 * again, last content winning.
 *
 * Error semantics are the per-file channel's, preserved line for line:
 * files land in array order, each one passing the very checks
 * WRITE_FILE_SCRIPT makes before the first byte of the next is touched —
 * a failure stops the loop with the same private exit code, and the files
 * before it stay written (the batch is a round-trip saver, not a
 * transaction — the protocol documents it). The failing index goes to
 * stdout as one bare number, the last line there: the daemon reads it to
 * name the offending path and to count what got written (the index is
 * exactly the count of files before it). stdout carries the protocol and
 * nothing else, so the daemon never has to grep it out of stderr noise —
 * bash and tar complaints keep flowing to stderr, where the daemon only
 * reads them as prose for the error message.
 *
 * After the loop a final pass re-checks every manifest path is now a
 * regular file: the count-and-path audit the batch channel owes the
 * caller before it may claim success — a manifest line whose member never
 * unpacked cannot slip through as a silent zero exit.
 */
export function writeBatchScript(guard: boolean): string {
  return [
    ...(guard ? [CANONICAL_FN] : []),
    'w=$(mktemp -d) || exit 1',
    'trap \'rm -rf -- "$w"\' EXIT',
    'mkdir -- "$w/p" || exit 1',
    // --no-same-owner/--no-same-permissions: the archive's uid/gid/mode are
    // packaging dust — extracted staging files get the running user's and
    // the umask, and the real mode semantics stay with the target, decided
    // by the `cat >` below exactly as the per-file channel decides them.
    'tar -x -f - --no-same-owner --no-same-permissions -C "$w/p" || exit 1',
    'm="$w/p/_m"',
    '[ -f "$m" ] || exit 1',
    // The alias guard (#20 r2) is a pass of its own, before the first
    // landing: a refusal must leave nothing written, because the exclusive
    // redo writes the whole batch again.
    ...(guard
      ? [
          "while IFS= read -r -d '' p; do",
          `  canonical "$p" c || exit ${ALIASED_PATH_EXIT}`,
          'done < "$m"',
        ]
      : []),
    'n=0',
    "while IFS= read -r -d '' p; do",
    '  src="$w/p/$n"',
    // Member names are indices, so a repeated path unpacks twice — the
    // second line simply copies the later member over the target again,
    // and the last content wins, exactly what per-file writes would leave.
    '  if [ -e "$src" ]; then',
    `    [ ! -e "$p" ] || [ -f "$p" ] || { printf '%s\\n' "$n"; exit ${NOT_A_FILE_EXIT}; }`,
    '    d="$p"; while [ ! -d "$d" ]; do d="$(dirname -- "$d")"; done',
    `    [ -w "$d" ] || { printf '%s\\n' "$n"; exit ${PERMISSION_DENIED_EXIT}; }`,
    `    [ ! -e "$p" ] || [ -w "$p" ] || { printf '%s\\n' "$n"; exit ${PERMISSION_DENIED_EXIT}; }`,
    '    mkdir -p -- "$(dirname -- "$p")" || { printf \'%s\\n\' "$n"; exit 1; }',
    // The landing itself is WRITE_FILE_SCRIPT's landing, byte for byte:
    // `cat >` writes through a symlink and keeps an overwritten file's
    // mode, where a rename would swap the link and re-stamp the mode.
    '    cat > "$p" < "$src" || { printf \'%s\\n\' "$n"; exit 1; }',
    '  fi',
    '  n=$((n+1))',
    'done < "$m"',
    'v=0',
    "while IFS= read -r -d '' p; do",
    '  [ -f "$p" ] || { printf \'%s\\n\' "$v"; exit 1; }',
    '  v=$((v+1))',
    'done < "$m"',
    '[ "$v" -eq "$n" ] || exit 1',
    'exit 0',
  ].join('\n');
}

/** writeBatchScript without the alias guard: the exclusive slot's batch. */
export const WRITE_BATCH_SCRIPT = writeBatchScript(false);

/**
 * The ustar writer behind WRITE_BATCH_SCRIPT. Streams — the whole batch
 * never exists as one buffer: each chunk is yielded across the exec's
 * stdin pipe as it is produced, the file contents themselves ride as the
 * caller's own Buffer references (zero copies — the daemon's peak heap
 * gain is one 512-byte header and the manifest, not the batch). The
 * consumer end is the in-container tar, so the format is plain ustar:
 * the header fields GNU tar must accept, nothing else.
 *
 * resolvedPaths must be resolveSandboxPath's output for files[i] — the
 * manifest and the member indices are correct only under that contract
 * (absolute, no `..`, no NUL; a NUL is impossible by schema, and it would
 * truncate the manifest record the same way it truncates any path).
 */
export function buildWriteBatchTar(
  files: FileToWrite[],
  resolvedPaths: string[],
): Readable {
  // Records are NUL-terminated, one per file, in array order — read(1)
  // with -d '' consumes them verbatim, newline-in-path included.
  const manifest = Buffer.from(
    resolvedPaths.map((path) => `${path}\0`).join(''),
    'utf8',
  );
  const mtime = Math.floor(Date.now() / 1000);
  function* chunks(): Generator<Buffer> {
    yield ustarHeader('_m', manifest.length, mtime);
    yield manifest;
    yield pad512(manifest.length);
    for (const [index, file] of files.entries()) {
      yield ustarHeader(String(index), file.content.length, mtime);
      yield file.content;
      yield pad512(file.content.length);
    }
    yield BATCH_TAR_EOF;
  }
  const source = chunks();
  return new Readable({
    read(this: Readable) {
      // One chunk per push until the pipe pushes back — the contents are
      // references into files[], so an eager push would only queue
      // pointers, but the pacing stays the pipe's.
      let more = true;
      while (more) {
        const step = source.next();
        if (step.done) {
          this.push(null);
          more = false;
        } else {
          more = this.push(step.value);
        }
      }
    },
  });
}

/** The two zero blocks every tar stream ends with. */
const BATCH_TAR_EOF = Buffer.alloc(1024);

/** 512-alignment padding for a payload of n bytes. */
function pad512(n: number): Buffer {
  return Buffer.alloc((512 - (n % 512)) % 512);
}

/**
 * One POSIX ustar header: index-sized name (the manifest trick above
 * keeps every name short), mode/uid/gid that --no-same-* throws away,
 * the payload size, and the checksum the consumer validates. The size
 * field holds 11 octal digits — 8 GiB, an order past the 16 MiB per-file
 * schema cap.
 */
function ustarHeader(name: string, size: number, mtime: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000666\0', 100, 'utf8');
  header.write('0000000\0', 108, 'utf8');
  header.write('0000000\0', 116, 'utf8');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'utf8');
  header.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 'utf8');
  // The checksum field reads as spaces while the checksum is computed.
  header.write('        ', 148, 8, 'utf8');
  header.write('0', 156, 'utf8');
  header.write('ustar\0', 257, 'utf8');
  header.write('00', 263, 'utf8');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'utf8');
  return header;
}

/** $1 = absolute path, $2 = size limit in bytes. Size gate before content: an over-limit file is refused, never truncated. */
export const READ_FILE_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  `[ -f "$1" ] || exit ${NOT_A_FILE_EXIT}`,
  `[ -r "$1" ] || exit ${PERMISSION_DENIED_EXIT}`,
  'size=$(stat -c %s -- "$1") || exit 1',
  `[ "$size" -le "$2" ] || { echo "$size" >&2; exit ${TOO_LARGE_EXIT}; }`,
  'exec cat -- "$1"',
].join('\n');

/**
 * Streaming file transfers have no size cap, so their in-container deadline
 * must fit a quota-sized file crawling to a slow client — generous, but
 * still a bound so a wedged transfer cannot hold an exec forever.
 */
export const STREAM_FILE_OP_TIMEOUT_SECONDS = 3600;

/** Ceiling for one directory listing; past it the listing errors instead of silently losing entries. */
export const LIST_OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;

/** $1 = absolute path. READ_FILE_SCRIPT without the size gate — the streaming read is the uncapped path. */
export const READ_FILE_STREAM_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  `[ -f "$1" ] || exit ${NOT_A_FILE_EXIT}`,
  `[ -r "$1" ] || exit ${PERMISSION_DENIED_EXIT}`,
  'exec cat -- "$1"',
].join('\n');

/**
 * $1 = absolute path, $2 = byte offset, $3 = byte count — the Range slice.
 * dd is the one tool that takes both bounds in bytes and streams (bs-sized
 * blocks, no buffering); a tail|head pipeline would work but dies by
 * SIGPIPE races. GNU-only flags, like the find/stat scripts above.
 */
export const READ_FILE_RANGE_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  `[ -f "$1" ] || exit ${NOT_A_FILE_EXIT}`,
  `[ -r "$1" ] || exit ${PERMISSION_DENIED_EXIT}`,
  'exec dd if="$1" iflag=skip_bytes,count_bytes skip="$2" count="$3" bs=65536 status=none',
].join('\n');

/**
 * $1 = absolute dir, $2 = depth. One NUL-terminated record per entry, tab
 * separated with the path last, so a path containing tabs still parses
 * (nothing else can contain a tab, and a path cannot contain a NUL).
 */
export const LIST_DIR_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  `[ -d "$1" ] || exit ${NOT_A_DIR_EXIT}`,
  `exec find "$1" -mindepth 1 -maxdepth "$2" -printf '%y\\t%s\\t%T@\\t%m\\t%u\\t%g\\t%p\\0'`,
].join('\n');

/** $1 = absolute path. --printf, not -c: only --printf interprets \t. */
export const STAT_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  `exec stat --printf '%F\\t%s\\t%Y\\t%a\\t%U\\t%G' -- "$1"`,
].join('\n');

/** $1 = absolute path. Exists (whatever it is) -> "already there", else mkdir -p. */
export const MAKE_DIR_SCRIPT = [
  `[ ! -e "$1" ] || exit ${ALREADY_EXISTS_EXIT}`,
  'exec mkdir -p -- "$1"',
].join('\n');

/** $1 = source, $2 = destination. -T = rename(2) semantics: never "move into". */
export const MOVE_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  'exec mv -T -- "$1" "$2"',
].join('\n');

export const REMOVE_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  'exec rm -rf -- "$1"',
].join('\n');

/**
 * A watcher may outlive any one request, but not the sandbox's day — the
 * same backstop as e2b-surface execs, physical cleanup only.
 */
export const WATCH_BACKSTOP_SECONDS = 24 * 60 * 60;

/**
 * $1 = pidfile, $2 = recursive flag (`-r` or empty), $3 = watched dir.
 * The existence checks run in-script: one round trip, no gap for the path
 * to change under a separate stat. Readiness is inotifywait's own
 * "Watches established." — measured under gVisor 2026-07-10, along with -r
 * picking up directories created after the watch began. inotifywait says
 * it on stderr; the script folds stderr into stdout so it travels the pipe
 * the events travel, where it always comes first — on two pipes dockerd
 * forwards each on its own and an event can overtake it (docker.ts
 * watchDir has what that cost).
 */
export const WATCH_SCRIPT = [
  'echo "$$" > "$1"',
  `[ -e "$3" ] || exit ${NO_SUCH_FILE_EXIT}`,
  `[ -d "$3" ] || exit ${NOT_A_DIR_EXIT}`,
  // $2 rides unquoted on purpose: empty must vanish, not become an argument.
  `exec timeout --signal=KILL ${WATCH_BACKSTOP_SECONDS} inotifywait -m $2 -e create,modify,delete,move,attrib --format '%e|%w%f' -- "$3" 2>&1`,
].join('\n');

/**
 * One inotifywait line -> wire events. A line reads `OPS|/abs/path` with
 * OPS comma-separated; `ISDIR` and anything unmapped fall through silently.
 * MOVED_FROM/MOVED_TO land as rename/create — fsnotify's reading, which is
 * what the E2B wire speaks. Events on the watched directory itself (empty
 * name) are dropped, like real envd's "." edge.
 */
export function parseInotifyLine(line: string, base: string): WatchEvent[] {
  const cut = line.indexOf('|');
  if (cut === -1) return [];
  const eventPath = line.slice(cut + 1);
  const prefix = base === '/' ? '/' : `${base}/`;
  if (!eventPath.startsWith(prefix) || eventPath.length === prefix.length) {
    return [];
  }
  const name = eventPath.slice(prefix.length);
  const events: WatchEvent[] = [];
  for (const op of line.slice(0, cut).split(',')) {
    const type =
      op === 'CREATE' || op === 'MOVED_TO'
        ? ('create' as const)
        : op === 'MODIFY'
          ? ('write' as const)
          : op === 'DELETE'
            ? ('remove' as const)
            : op === 'MOVED_FROM'
              ? ('rename' as const)
              : op === 'ATTRIB'
                ? ('chmod' as const)
                : undefined;
    if (type) events.push({ name, type });
  }
  return events;
}

/**
 * Wrapper every execStream command runs under, so the handle can signal it
 * later. $1 = pidfile, $2 = timeout seconds, $3 = the user's command.
 * The exec chain keeps the pid stable: the recorded $$ is the bash that
 * becomes `timeout`, and GNU timeout itself (without --foreground) calls
 * setpgid(0,0) — that same pid becomes a fresh process-group leader, so
 * one `kill -- -pid` reaps the command and all its descendants.
 * Deliberately NOT setsid --wait for the group: measured 2026-07-10,
 * setsid reports a signal-killed child as the raw signal number (9/15)
 * where the shell convention — and E2B — speak 128+N; timeout's own
 * signal propagation (it re-raises on itself) preserves 137/143.
 */
export function execStreamWrapper(loginShell: boolean): string {
  const shell = loginShell ? 'bash -l -c' : 'bash -c';
  return [
    'echo "$$" > "$1"',
    `exec timeout --signal=KILL "$2" ${shell} "$3"`,
  ].join('\n');
}

/**
 * $1 = pidfile, $2 = signal name (SIGKILL/SIGTERM). The brief wait covers
 * the honest race of a signal arriving before the wrapper's first line has
 * written the pidfile. Group kill first; a leader that already died with
 * children lingering still gets the single-pid fallback.
 */
export const SIGNAL_SCRIPT = [
  'for _ in $(seq 1 40); do [ -s "$1" ] && break; sleep 0.05; done',
  'p=$(cat "$1") || exit 1',
  '[ -n "$p" ] || exit 1',
  'kill -s "$2" -- "-$p" 2>/dev/null || exec kill -s "$2" "$p"',
].join('\n');

/**
 * $1 = pidfile. The PTY session: an interactive login shell, nothing else.
 * Deliberately no timeout wrapper (GNU timeout puts the child in its own
 * process group, which wrecks interactive job control with SIGTTIN) and no
 * setsid (a Tty exec is born session leader holding the controlling
 * terminal; setsid would take the terminal away). The shell's own group is
 * what the pidfile kill reaps; foreground jobs follow the closing pty
 * master via SIGHUP. Lifetime is bounded by the sandbox's own.
 */
export const PTY_WRAPPER = ['echo "$$" > "$1"', 'exec bash -i -l'].join('\n');

/** One `find -printf` record (see LIST_DIR_SCRIPT) -> entry. */
export function entryFromFindRecord(record: string): SandboxEntry {
  const fields = record.split('\t');
  const [kind = '', size = '', mtime = '', mode = '', owner = '', group = ''] =
    fields;
  // The path is everything after the sixth tab — its own tabs survive.
  const path = fields.slice(6).join('\t');
  return {
    name: path.slice(path.lastIndexOf('/') + 1) || '/',
    path,
    type: kind === 'f' ? 'file' : kind === 'd' ? 'dir' : 'other',
    sizeBytes: Number(size),
    modifiedTime: new Date(Number(mtime) * 1000).toISOString(),
    mode: Number.parseInt(mode, 8),
    owner,
    group,
  };
}

/** One `stat --printf` line (see STAT_SCRIPT) -> entry. */
export function entryFromStatLine(
  resolved: string,
  line: string,
): SandboxEntry {
  const [kind = '', size = '', mtime = '', mode = '', owner = '', group = ''] =
    line.split('\t');
  return {
    name: resolved.slice(resolved.lastIndexOf('/') + 1) || '/',
    path: resolved,
    // %F says "regular file" or "regular empty file" — both are files.
    type: kind.startsWith('regular')
      ? 'file'
      : kind === 'directory'
        ? 'dir'
        : 'other',
    sizeBytes: Number(size),
    modifiedTime: new Date(Number(mtime) * 1000).toISOString(),
    mode: Number.parseInt(mode, 8),
    owner,
    group,
  };
}

/**
 * The batch write's one stdout protocol line: on failure WRITE_BATCH_SCRIPT
 * prints the failing manifest index there before it exits — the last
 * non-empty stdout line, a bare number. Anything else (or a line out of
 * range) reads as "no index", which maps to the batch-level error form.
 */
export function failingIndex(stdout: CappedBuffer): number | undefined {
  const lines = stdout
    .text()
    .split('\n')
    .filter((line) => line.trim() !== '');
  const last = lines.at(-1)?.trim();
  const index =
    last !== undefined && /^\d+$/.test(last) ? Number(last) : undefined;
  return index;
}

/**
 * How many files the fail-fast batch got written before the throw: the
 * failing index, when the script could name one — everything before it
 * moved into place. Without a nameable index nothing is claimed.
 */
export function writtenBeforeFailure(
  stdout: CappedBuffer,
  batchLength: number,
): number {
  const index = failingIndex(stdout);
  return index !== undefined && index < batchLength ? index : 0;
}

/**
 * The typed error a failed batch write throws — the per-file channel's
 * vocabulary, kept intact: the private exit codes map 1:1 (NOT_A_FILE_EXIT
 * -> NotAFile, PERMISSION_DENIED_EXIT -> PermissionDenied), and the message
 * names the offending path the way the per-file exec would have. A refusal
 * whose index the script did not report (a mangled stream, a broken
 * manifest) degrades to the batch-level form rather than guessing a path.
 */
export function writeBatchError(
  exitCode: number,
  stdout: CappedBuffer,
  stderrText: string,
  paths: string[],
  sandboxId: string,
): Error {
  const index = failingIndex(stdout);
  const path =
    index !== undefined && index < paths.length ? paths[index] : undefined;
  if (exitCode === NOT_A_FILE_EXIT && path !== undefined) {
    return new NotAFileError(`not a regular file: ${path}`);
  }
  if (exitCode === PERMISSION_DENIED_EXIT && path !== undefined) {
    return new PermissionDeniedError(cannotWriteMessage(path));
  }
  const target = path ?? `${paths.length} files`;
  return new Error(
    `writing ${target} in ${sandboxId} failed (exit ${exitCode})${stderrText ? `: ${stderrText}` : ''}`,
  );
}
