import { posix } from 'node:path';
import type { SandboxEntry, WatchEvent } from './executor';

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
  'mkdir -p -- "$(dirname -- "$1")" && exec cat > "$1"',
].join('\n');

/**
 * $1 = absolute path, $2 = size limit in bytes. Size gate before content: an over-limit file is refused, never truncated.
 *
 * -L: the size is the file's the cat below opens, as the two tests above
 * follow the path too. Without it a link was sized as the link — a few
 * dozen bytes, whatever it points at — and passed the gate: the whole
 * file was then pumped through the exec and dropped past the cap, and
 * one larger than a minute's pumping failed as the deadline's exit 137
 * (measured on a plain container, 2026-11-20: a link to a 40 GiB file,
 * 60 s and a 500 where the file itself is refused in 0.2 s).
 */
export const READ_FILE_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  `[ -f "$1" ] || exit ${NOT_A_FILE_EXIT}`,
  'size=$(stat -L -c %s -- "$1") || exit 1',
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
  'exec dd if="$1" iflag=skip_bytes,count_bytes skip="$2" count="$3" bs=65536 status=none',
].join('\n');

/**
 * $1 = absolute dir, $2 = depth. One NUL-terminated record per entry, tab
 * separated with the path last, so a path containing tabs still parses
 * (nothing else can contain a tab, and a path cannot contain a NUL).
 *
 * -H: the path asked about is followed when it is a link, as the two
 * tests above it follow it — without it a linked directory passed both
 * and then listed nothing: `/bin`, `/lib` and `/sbin` are links on the
 * stock image, and so is every package a pnpm install leaves in
 * node_modules. Links met below it are not followed (-H is the
 * command-line argument's alone), so a listing never walks out of the
 * tree it was asked for. Real envd lists the same way: the root
 * resolved, the walk not.
 *
 * %Y, not %y: an entry that is a link is typed by what it points at — as
 * STAT_SCRIPT types the same path, and as real envd's listing does —
 * while the walk still does not go through it. Typed as a link it was
 * neither file nor directory to anyone downstream, and both official
 * SDKs drop an entry of no type: `files.list('node_modules/.bin')` came
 * back empty, a venv's `bin` without its `python`, `/usr/bin` dozens
 * short (found by review, 2026-11-19). A link to nothing, or to itself,
 * stays untyped (%Y prints N, L).
 *
 * And a link says that it is one: %l, what it points at, a string of its
 * own after the record (a link's text may hold any byte a path may, the
 * tab included; empty for what is not a link). Typed by its target
 * alone, a linked directory is indistinguishable from a directory, and a
 * caller that walks a tree one listing at a time — the way every file
 * tree is drawn — cannot tell a link back to an ancestor from a
 * directory to descend into: one `self -> .` in a project turned a walk
 * of 6 listings into 288, two into one that had not ended after a
 * minute (measured 2026-11-20 with a product's own walker). Real envd
 * carries the same field (EntryInfo.symlink_target).
 */
export const LIST_DIR_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  `[ -d "$1" ] || exit ${NOT_A_DIR_EXIT}`,
  `exec find -H "$1" -mindepth 1 -maxdepth "$2" -printf '%Y\\t%s\\t%T@\\t%m\\t%u\\t%g\\t%p\\0%l\\0'`,
].join('\n');

/**
 * $1 = absolute path. --printf, not -c: only --printf interprets \t.
 *
 * -L: a link is what it points at, as it is to the test above and to
 * every script that opens the path — and to real envd, whose Stat types
 * a link by its target and whose download opens it. Without it a link
 * to a file was typed neither file nor directory and its download
 * refused as "not a regular file" (`/etc/os-release`, a venv's
 * `bin/python`), while the native readFile of the same path read it. A
 * link to nothing is still "no such file": the test above follows too.
 */
export const STAT_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  `exec stat -L --printf '%F\\t%s\\t%Y\\t%a\\t%U\\t%G' -- "$1"`,
].join('\n');

/** $1 = absolute path. Exists (whatever it is) -> "already there", else mkdir -p. */
export const MAKE_DIR_SCRIPT = [
  `[ ! -e "$1" ] || exit ${ALREADY_EXISTS_EXIT}`,
  'exec mkdir -p -- "$1"',
].join('\n');

/**
 * $1 = source, $2 = destination. -T = rename(2) semantics: never "move
 * into". The destination's directories are made first, as a write makes
 * its own and as real envd's Move does (move.go: EnsureDirs, then
 * os.Rename) — `rename('a.txt', 'archive/2026/a.txt')` is one call there.
 */
export const MOVE_SCRIPT = [
  `[ -e "$1" ] || exit ${NO_SUCH_FILE_EXIT}`,
  'mkdir -p -- "$(dirname -- "$2")" && exec mv -T -- "$1" "$2"',
].join('\n');

/**
 * $1 = absolute path. What is not there is removed already: real envd's
 * Remove is os.RemoveAll, which says nothing about a path that does not
 * exist, and the official SDK's own suite removes one and expects quiet.
 */
export const REMOVE_SCRIPT = 'exec rm -rf -- "$1"';

/**
 * A watcher may outlive any one request, but not the sandbox's day — the
 * same backstop as e2b-surface execs, physical cleanup only.
 */
export const WATCH_BACKSTOP_SECONDS = 24 * 60 * 60;

/**
 * The longest line a watcher may print, and the most it may say before
 * its watches stand, in characters as the parser holds them. A line of
 * inotifywait's is its event names, a bar and a path — under five
 * kilobytes at the longest path the kernel takes — and all it says while
 * setting up is a sentence.
 *
 * The program is run from the sandbox's own files, though, and a sandbox
 * has root: `inotifywait` there is whatever the sandbox made it. What it
 * prints is kept until a line ends, and one that never ended a line had
 * every byte kept, joined and searched again from the start at each
 * chunk — on the daemon's one thread, where every other sandbox's caller
 * then waited: a command that took 3 ms took 2 s half a minute into such
 * a watch, and 10 s a minute after its client had closed it and the
 * program had stepped out of the stop's signal; printed as long lines
 * into a watcher that is polled, the same program ran the daemon out of
 * memory (measured 2026-11-20: the official SDK's watchDir through the
 * gateway, the daemon's parser behind a stand-in dockerd). Past this the
 * output is not inotifywait's, and the watch ends saying so.
 */
export const WATCH_LINE_LIMIT_CHARS = 8 * 1024;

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

/**
 * One `find -printf` record and the link text that follows it (see
 * LIST_DIR_SCRIPT) -> entry.
 */
export function entryFromFindRecord(record: string, link = ''): SandboxEntry {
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
    // Where the link leads, as a path: its text read from the directory
    // it sits in. One step — real envd follows every further link to the
    // end, which costs a process per link here and tells a walker
    // nothing more.
    ...(link === ''
      ? {}
      : { symlinkTarget: posix.resolve(posix.dirname(path), link) }),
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
