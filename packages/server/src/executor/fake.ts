import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  EXEC_OUTPUT_LIMIT_BYTES,
  FILE_SIZE_LIMIT_BYTES,
  L0_MOUNT_ROOT,
  MOUNT_PRIVATE_MAX_ENTRIES,
  MOUNT_PRIVATE_QUOTA_BYTES,
  ROOTFS_LIMIT_GB,
  resolveSandboxPath,
  type SandboxMounts,
  SESSIONS_MOUNT_TARGET,
} from '@dormice/shared';
import {
  AliasedPathError,
  aliasGuardActive,
  type ByteRange,
  type ContainerState,
  type CreateOptions,
  type DiskUsage,
  type ExecOptions,
  type ExecResult,
  type ExecStreamHandle,
  type ExecStreamOptions,
  type Executor,
  FileNotFoundError,
  FileTooLargeError,
  type FileToWrite,
  type ImportDiskOptions,
  MountStageError,
  NotADirectoryError,
  NotAFileError,
  type PidsConvergence,
  type PtySize,
  type SandboxEntry,
  type SandboxMetrics,
  type SandboxResources,
  type ShellExit,
  type ShellLimits,
  type ShellMounts,
  type ShellOptions,
  type StagedFile,
  type WatchDirHandle,
  type WatchDirOptions,
  type WatchEvent,
} from './executor';

/** The image the fake's shells boot from when no other image is asked for. */
export const FAKE_BASE_IMAGE = 'fake-base';

/** The fake's pids cap default when no live view is wired: the env seed's own default. */
const FAKE_PIDS_LIMIT = 4096;

/** The fake's own resource defaults — the numbers metrics has always reported — for daemons and tests that wire no live view. */
const FAKE_RESOURCES: SandboxResources = {
  cpus: 1,
  memoryGb: 2,
  diskSizeGb: 10,
};

/**
 * Directories every real sandbox is born with, with the owner and mode
 * reality gives them: the image's skeleton plus lost+found — the mkfs.ext4
 * artifact every disk carries in its root (/home/user), which a directory
 * listing must therefore show on the fake too. lost+found belongs to the
 * user because provisionDisk chowns it at disk birth.
 */
const BUILTIN_DIRS: Record<string, { owner: string; mode: number }> = {
  '/': { owner: 'root', mode: 0o755 },
  '/home': { owner: 'root', mode: 0o755 },
  '/home/user': { owner: 'user', mode: 0o755 },
  '/home/user/lost+found': { owner: 'user', mode: 0o700 },
  // fork#174: launchContainer creates these in the disk root (the backing
  // dirs of /workspace and /mnt/session/outputs), so a real listing shows
  // them at every depth.
  '/home/user/.dormice': { owner: 'user', mode: 0o755 },
  '/home/user/.dormice/workspace': { owner: 'user', mode: 0o755 },
  '/home/user/.dormice/session-outputs': { owner: 'user', mode: 0o755 },
  '/tmp': { owner: 'root', mode: 0o1777 },
};

/**
 * The fake disk's content: one node per path, directories materialized —
 * mkdir -p on a real disk leaves real directories behind, so the model
 * does too (an earlier implicit-directory model could not answer makeDir
 * on an empty directory or list one).
 */
type FakeNode =
  | { type: 'file'; content: Buffer; modifiedTime: string }
  | { type: 'dir'; modifiedTime: string };

function seededDisk(): Map<string, FakeNode> {
  const now = new Date().toISOString();
  return new Map(
    Object.keys(BUILTIN_DIRS).map((path) => [
      path,
      { type: 'dir' as const, modifiedTime: now },
    ]),
  );
}

/**
 * Disk usage computed from the file table — the one number the contract
 * can watch move (write a file, usage grows) on both executors. Shared by
 * metrics (one sandbox) and diskUsage (every disk on the host).
 */
function diskUsedBytes(files: Map<string, FakeNode>): number {
  let used = 0;
  for (const node of files.values()) {
    used += node.type === 'file' ? node.content.length : 4096;
  }
  return used;
}

/**
 * Node -> entry, with the metadata reality would report: files land as
 * uid 1000 with the default umask (644), created directories as 755, and
 * the built-in skeleton keeps the image's own owners and modes.
 */
function entryFor(path: string, node: FakeNode): SandboxEntry {
  const meta =
    node.type === 'dir'
      ? (BUILTIN_DIRS[path] ?? { owner: 'user', mode: 0o755 })
      : { owner: 'user', mode: 0o644 };
  return {
    name: path.slice(path.lastIndexOf('/') + 1) || '/',
    path,
    type: node.type,
    // 4096 = one ext4 block, what a real directory stats as.
    sizeBytes: node.type === 'file' ? node.content.length : 4096,
    modifiedTime: node.modifiedTime,
    mode: meta.mode,
    owner: meta.owner,
    group: meta.owner,
  };
}

/**
 * One live fake watcher: a subscription on the fake disk's mutation funnels.
 * Events chain through `queue` so a slow onEvent (backpressure) never
 * reorders deliveries — the same serialization the real executor gets from
 * reading inotifywait's pipe line by line.
 */
interface FakeWatcher {
  base: string;
  recursive: boolean;
  onEvent: (event: WatchEvent) => void | Promise<void>;
  onEnd: (error?: Error) => void;
  stopped: boolean;
  queue: Promise<void>;
}

/**
 * The live half of a fake process: a stdin mailbox and a kill switch. The
 * interpreter reads the mailbox (cat), sleeps interruptibly against the
 * kill promise, and the handle's verbs write into it — the same decoupling
 * of process from stream the real executor gets from the hijacked duplex.
 */
class FakeProcessIO {
  private queue: Buffer[] = [];
  private stdinClosed = false;
  private wakeups: Array<() => void> = [];
  killSignal: 'SIGTERM' | 'SIGKILL' | undefined;
  /** Present in PTY mode; resizePty rewrites it, `stty size` reads it. */
  ptySize?: PtySize;
  private killResolve!: (exitCode: number) => void;
  /** Settles with the signal's exit code (KILL 137, TERM 143) when killed. */
  readonly killed = new Promise<number>((resolve) => {
    this.killResolve = resolve;
  });

  pushStdin(data: Buffer): void {
    if (this.stdinClosed) throw new Error('stdin is closed');
    this.queue.push(data);
    this.wake();
  }

  closeStdin(): void {
    if (this.stdinClosed) throw new Error('stdin is closed');
    this.stdinClosed = true;
    this.wake();
  }

  kill(sig: 'SIGTERM' | 'SIGKILL'): void {
    if (this.killSignal) return;
    this.killSignal = sig;
    this.killResolve(sig === 'SIGKILL' ? 137 : 143);
    this.wake();
  }

  /** Next stdin chunk; null is EOF — closeStdin's or the kill's. */
  async nextStdin(): Promise<Buffer | null> {
    while (true) {
      const chunk = this.queue.shift();
      if (chunk) return chunk;
      if (this.stdinClosed || this.killSignal) return null;
      await new Promise<void>((resolve) => this.wakeups.push(resolve));
    }
  }

  /** Sleeps, but a kill cuts it short — a real sleep dies to SIGKILL too. */
  async sleep(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
      this.killed,
    ]);
    clearTimeout(timer);
  }

  private wake(): void {
    const pending = this.wakeups;
    this.wakeups = [];
    for (const resolve of pending) resolve();
  }
}

/**
 * The entries a fake private mount holds: its directory, every file and
 * every directory the files imply — the docker tree's count minus the
 * source root and `l0` (FAKE_SOURCE_LEVELS, counted once per sandbox).
 */
function fakeEntries(paths: Iterable<string>): number {
  const dirs = new Set<string>();
  let files = 0;
  for (const p of paths) {
    files++;
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join('/'));
  }
  return 1 + files + dirs.size;
}

/** The docker tree's mounts/<id> and l0: two entries once a sandbox has any private source (review F6, r4). */
const FAKE_SOURCE_LEVELS = 2;

/** The container targets a declaration names: /mnt/l0/<name> per readonly entry, then the sessions target. */
function declaredTargets(declared: SandboxMounts | null): string[] {
  return [
    ...(declared?.readonly ?? []).map((m) => `${L0_MOUNT_ROOT}/${m.name}`),
    ...(declared?.sessions === true ? [SESSIONS_MOUNT_TARGET] : []),
  ];
}

/**
 * In-memory stand-in for the Docker+gVisor executor. Not a throwaway: it is
 * the permanent test double — unit tests and local development run on it;
 * only the e2e suite on a Linux machine exercises the real one.
 *
 * Deliberately strict: every method checks the state a real container would
 * have to be in, so a caller that would break against Docker breaks against
 * the fake too.
 */
export class FakeExecutor implements Executor {
  /**
   * Live view of the resource knobs, the docker executor's own contract:
   * read at each birth, so a ledger edit reaches the next shell and disk.
   * Without it (constants), a moved global default made every cold wake of
   * an unpinned sandbox rebuild forever — born at the constant, compared
   * against the ledger — where the real executor converges in one rebuild.
   * The default serves the daemons and tests that never move the knobs.
   */
  constructor(
    private readonly resources: () => SandboxResources = () => FAKE_RESOURCES,
    /**
     * Live view of the pids cap, the docker executor's second knob closure:
     * read at each birth and at each wake's convergence. The default serves
     * the daemons and tests that never move it.
     */
    private readonly pidsLimit: () => number = () => FAKE_PIDS_LIMIT,
    /**
     * Live view of the fleet's base image, the docker executor's third
     * closure (main.ts wires the copy with the env fallback): what a birth
     * that names no image boots. The default serves the suites, whose
     * copies mostly name none.
     */
    private readonly base: () => string = () => FAKE_BASE_IMAGE,
  ) {}

  baseImage(): string {
    return this.base();
  }

  /**
   * Images "on this host", the docker executor's image store: the base
   * image is always there (install.sh builds it), and whatever ensureImage
   * pulled. A birth does not consult it — the fake plays whatever image it
   * is asked to, and the suites name images freely — so the store exists
   * for ensureImage's word alone.
   */
  private readonly present = new Set<string>();
  /** Every image ensureImage pulled, in order — the prefetch's footprint, for the suites. */
  readonly pulled: string[] = [];

  async ensureImage(image: string): Promise<'present' | 'pulled'> {
    if (image === this.base() || this.present.has(image)) return 'present';
    this.present.add(image);
    this.pulled.push(image);
    return 'pulled';
  }

  /** ShellOptions -> the limits a shell is born with, the docker rounding rules. */
  private bornLimits(opts?: ShellOptions): ShellLimits {
    return {
      nanoCpus: Math.round((opts?.cpus ?? this.resources().cpus) * 1e9),
      memoryBytes: Math.round(
        (opts?.memoryGb ?? this.resources().memoryGb) * 1024 ** 3,
      ),
      rootfsBytes: ROOTFS_LIMIT_GB * 1024 ** 3,
    };
  }

  /** The disk's promised size at birth, the docker truncate size. */
  private bornDiskBytes(diskGb?: number): number {
    return Math.round((diskGb ?? this.resources().diskSizeGb) * 1024 ** 3);
  }
  private readonly containers = new Map<string, ContainerState>();
  private readonly disks = new Set<string>();
  /**
   * Every removeContainer, in order: the shell swaps a wake made (the one
   * way a live sandbox loses its container but keeps its disk). Public so
   * a test can assert a rebuild happened — or, on the fast path, that
   * none did — now that no activity ring records it.
   */
  readonly removedShells: string[] = [];
  /**
   * The image each shell was born from. Keyed like containers, not disks:
   * an image is a property of the shell, set at its birth and gone with it
   * — that is what lets a rebuilt shell boot a different image over the
   * same disk.
   */
  private readonly images = new Map<string, string>();
  /**
   * Which limits each shell was born with — keyed like images, and like
   * them a property of the shell: gone when the container goes, so a
   * rebuilt shell honestly gets whatever the next birth names.
   */
  private readonly limits = new Map<string, ShellLimits>();
  /**
   * The mounts declaration each shell was born for (null: born without
   * one) — keyed like images, a property of the shell, gone with it. The
   * docker executor's mounts label.
   */
  private readonly shellMounts = new Map<string, SandboxMounts | null>();
  /** The declared targets each shell actually binds — the docker executor's Binds tuples. */
  private readonly carriedMounts = new Map<string, Set<string>>();
  /** The declared targets each shell's birth could not prepare — the docker executor's unprepared label. */
  private readonly unpreparedMounts = new Map<string, Set<string>>();
  /**
   * Bytes staged into each sandbox's private mount sources, per mount then
   * per relative path — the docker executor's dataDir/mounts/<id>/l0 tree.
   * Keyed like disks: the sources are sandbox state, gone with the disk.
   */
  private readonly mountFiles = new Map<
    string,
    Map<string, Map<string, Buffer>>
  >();
  /**
   * The private-source quota stageMountFiles enforces — the constant by
   * default; a suite lowers it to exercise the refusal without staging
   * gigabytes.
   */
  mountQuotaBytes = MOUNT_PRIVATE_QUOTA_BYTES;
  /** Test knob: the private-sources entry limit (review F6). */
  mountMaxEntries = MOUNT_PRIVATE_MAX_ENTRIES;
  /**
   * How each exited shell's processes ended — the docker executor's
   * State.ExitCode/OOMKilled. Written by the crashContainer hook alone: a
   * death the daemon did not order is the one way an exited shell exists,
   * stop() removing its own. Gone when the shell runs again or goes, so a
   * live shell never reports a stale death.
   */
  private readonly exits = new Map<string, ShellExit>();
  /**
   * The pids cap each shell currently carries — the docker executor's
   * HostConfig.PidsLimit. Set at birth, moved by the wake's convergence and
   * by convergePidsLimit, gone with the shell. Keyed like images: a
   * property of the shell, not the disk.
   */
  private readonly pids = new Map<string, number>();
  /**
   * Each disk's promised size in bytes — the docker executor's truncate
   * size. Keyed like disks; born at create/importDisk, grown by growDisk,
   * gone with the disk.
   */
  private readonly diskNominal = new Map<string, number>();
  /**
   * Live processes per sandbox. stop/destroy/vanish kill them — on the real
   * executor the container's death takes every exec with it, and the fake
   * must conduct the same physics or the process table above it would leak.
   */
  private readonly procs = new Map<string, Set<FakeProcessIO>>();
  /**
   * Lazy per-sandbox upstream servers behind resolvePortTarget — the fake's
   * only real socket, and the price of exercising the sandbox proxy end to
   * end without Docker. Each echoes what it received as JSON; upgrades get
   * a bare 101 and their bytes echoed back.
   */
  private readonly upstreams = new Map<string, http.Server>();
  /**
   * Keyed like disks, not containers: files are the disk's content, so they
   * survive stop, start, and a vanished container object, and die only when
   * the disk does. That is the "the disk is the sandbox's body" invariant,
   * modeled where it physically lives.
   */
  private readonly fs = new Map<string, Map<string, FakeNode>>();
  /**
   * Live watchers per sandbox. Keyed like processes, not disks: a watcher
   * is a running inotifywait on the real executor, so the container's death
   * ends it even though the files it watched survive.
   */
  private readonly watchers = new Map<string, Set<FakeWatcher>>();
  /**
   * Symlinks per sandbox, link -> target (both normalized, absolute): the
   * model of `ln -s` run by the sandbox's own processes (#20 r2). They exist
   * for path resolution only. A path through a link reads and writes the
   * target, and under withAliasGuard the path verbs refuse it with
   * AliasedPathError, as the docker executor's guard does. Links are not
   * disk nodes (listings do not show them) and hard links are not modeled.
   */
  private readonly links = new Map<string, Map<string, string>>();

  /** Test hook: plant a symlink `link` -> `target` in the sandbox (#20 r2). */
  symlink(sandboxId: string, link: string, target: string): void {
    const links = this.links.get(sandboxId) ?? new Map<string, string>();
    links.set(resolveSandboxPath(link), resolveSandboxPath(target));
    this.links.set(sandboxId, links);
  }

  /**
   * Directories per sandbox that uid 1000 cannot search (mode 000), as the
   * alias guard sees them (#30). Only the guard models them: under
   * withAliasGuard a path strictly below one refuses, the way the docker
   * guard's `-x` walk refuses. Outside the guard nothing changes, because
   * the fake does not model permissions.
   */
  private readonly unsearchableDirs = new Map<string, Set<string>>();

  /** Test hook: mark `dir` unsearchable for the alias guard (#30). */
  unsearchable(sandboxId: string, dir: string): void {
    const dirs = this.unsearchableDirs.get(sandboxId) ?? new Set<string>();
    dirs.add(resolveSandboxPath(dir));
    this.unsearchableDirs.set(sandboxId, dirs);
  }

  /** `resolved` with every symlink in it followed: the fake's realpath. */
  private realpathOf(sandboxId: string, resolved: string): string {
    const links = this.links.get(sandboxId);
    if (links === undefined) return resolved;
    let path = resolved;
    // 40: the kernel's ELOOP bound; a loop past it just stops resolving.
    for (let hops = 0; hops < 40; hops++) {
      let next: string | undefined;
      for (const [link, target] of links) {
        if (path === link || path.startsWith(`${link}/`)) {
          next = target + path.slice(link.length);
          break;
        }
      }
      if (next === undefined) return path;
      path = next;
    }
    return path;
  }

  /**
   * Whether the guard must take `resolved` as a possible alias (#20 r2,
   * #30). That is so when the path goes through a symlink, or lies below an
   * unsearchable directory. The test is "some component is a link", not
   * "realpath differs". A loop (`a -> b -> a`) can resolve back onto its
   * own input, as GNU `realpath -m` does, and must still refuse.
   */
  private mayAlias(sandboxId: string, resolved: string): boolean {
    const under = (prefix: string) =>
      resolved === prefix || resolved.startsWith(`${prefix}/`);
    for (const link of this.links.get(sandboxId)?.keys() ?? []) {
      if (under(link)) return true;
    }
    for (const dir of this.unsearchableDirs.get(sandboxId) ?? []) {
      if (resolved !== dir && under(dir)) return true;
    }
    return false;
  }

  /**
   * A path verb's path: normalized, symlinks followed, and under
   * withAliasGuard refused when it may alias (#20 r2, #30).
   */
  protected pathOf(sandboxId: string, path: string): string {
    const resolved = resolveSandboxPath(path);
    if (aliasGuardActive() && this.mayAlias(sandboxId, resolved)) {
      throw new AliasedPathError(
        `not canonical (symlink or hard link): ${resolved}`,
      );
    }
    return this.realpathOf(sandboxId, resolved);
  }

  /** Test hook: what does "reality" say about this sandbox? */
  stateOf(sandboxId: string): ContainerState | undefined {
    return this.containers.get(sandboxId);
  }

  /**
   * The image the sandbox's current shell was born from; null when no
   * shell exists. Reads the images map — keyed like containers, so a
   * vanished or removed shell honestly has no image.
   */
  async imageOf(sandboxId: string): Promise<string | null> {
    return this.images.get(sandboxId) ?? null;
  }

  /**
   * The limits the shell was born with — imageOf's sibling, same rules:
   * a property of the shell, honestly null when no shell exists.
   */
  async limitsOf(sandboxId: string): Promise<ShellLimits | null> {
    const found = this.limits.get(sandboxId);
    return found ? { ...found } : null;
  }

  /**
   * imageOf's sibling for mounts, the docker executor's verdict rules: a
   * declared target the shell carries is mounted; one it does not carry is
   * skipped while its source is unusable (unusableMountSources) and drifted
   * once it is usable again — or when a test dropped the bind
   * (dropMountBind) from an otherwise current shell. A target the birth
   * could not prepare (unpreparableMountSources) is unprepared until a
   * `converge` read finds the failure gone, then drifted (review F3
   * part 2).
   */
  async mountsOf(
    sandboxId: string,
    opts?: { converge?: boolean },
  ): Promise<ShellMounts | null> {
    if (!this.shellMounts.has(sandboxId)) return null;
    const declared = this.shellMounts.get(sandboxId) ?? null;
    const carried = this.carriedMounts.get(sandboxId) ?? new Set<string>();
    const unprepared =
      this.unpreparedMounts.get(sandboxId) ?? new Set<string>();
    const targets: ShellMounts['targets'] = {};
    for (const target of declaredTargets(declared)) {
      const key = `${sandboxId}:${target}`;
      targets[target] = carried.has(target)
        ? 'mounted'
        : this.unusableMountSources.has(key)
          ? 'skipped'
          : unprepared.has(target) &&
              (!opts?.converge || this.unpreparableMountSources.has(key))
            ? 'unprepared'
            : 'drifted';
    }
    return { declared, targets };
  }

  /**
   * Test hook: `${sandboxId}:${target}` sources whose preparation fails
   * (a host error — the docker executor's chown refused): a birth skips
   * them recorded unprepared, and the shell is not swapped for them until
   * the failure is gone.
   */
  readonly unpreparableMountSources = new Set<string>();

  /**
   * Test hook: `${sandboxId}:${target}` sources that cannot be used — a
   * birth skips them (the docker executor's planted-link case), and a
   * shell not carrying them reads skipped, not drifted.
   */
  readonly unusableMountSources = new Set<string>();

  /** Test hook: the shell loses a declared bind its label still names — actual tuples drifted. */
  dropMountBind(sandboxId: string, target: string): void {
    this.carriedMounts.get(sandboxId)?.delete(target);
  }

  /** The declared targets a birth actually binds: every declared one whose source is usable. */
  private bornMounts(sandboxId: string, opts?: ShellOptions): void {
    const declared = opts?.mounts ?? null;
    const failed = (t: string) =>
      this.unusableMountSources.has(`${sandboxId}:${t}`) ||
      this.unpreparableMountSources.has(`${sandboxId}:${t}`);
    this.shellMounts.set(sandboxId, declared);
    this.carriedMounts.set(
      sandboxId,
      new Set(declaredTargets(declared).filter((t) => !failed(t))),
    );
    this.unpreparedMounts.set(
      sandboxId,
      new Set(
        declaredTargets(declared).filter((t) =>
          this.unpreparableMountSources.has(`${sandboxId}:${t}`),
        ),
      ),
    );
  }

  async stageMountFiles(
    sandboxId: string,
    mount: string,
    files: StagedFile[],
  ): Promise<{ stagedBytes: number }> {
    if (!this.disks.has(sandboxId)) {
      throw new Error(`disk ${sandboxId} is absent, cannot stage`);
    }
    let byMount = this.mountFiles.get(sandboxId);
    if (!byMount) {
      byMount = new Map();
      this.mountFiles.set(sandboxId, byMount);
    }
    const current = byMount.get(mount) ?? new Map<string, Buffer>();
    // The docker executor's batch contract (review F7): each path once,
    // none running through another of the batch.
    const batch = new Set<string>();
    for (const f of files) {
      if (batch.has(f.path)) {
        throw new MountStageError(
          `mount ${mount}: ${f.path} appears more than once in the batch`,
          'conflict',
        );
      }
      batch.add(f.path);
    }
    // Its conflict rule: a path that runs through a file of the batch or
    // of the source, or lands where a directory already is, is refused,
    // whole batch.
    for (const p of batch) {
      for (const other of [...batch, ...current.keys()]) {
        if (
          p.startsWith(`${other}/`) ||
          (current.has(other) && other.startsWith(`${p}/`))
        ) {
          throw new MountStageError(
            `mount ${mount}: ${p} conflicts with ${other}`,
            'conflict',
          );
        }
      }
    }
    // Its quota, at the peak (review F6): replaced files and their
    // replacements coexist until the renames.
    let held = 0;
    let entries = 0;
    for (const m of byMount.values()) {
      for (const b of m.values()) held += b.length;
      entries += fakeEntries(m.keys());
    }
    // A file already holding exactly its incoming bytes is left as it is
    // — no temp, no quota (r4: the batch retried whole converges).
    const changed = files.filter(
      (f) => !current.get(f.path)?.equals(f.content),
    );
    let incoming = 0;
    for (const f of changed) incoming += f.content.length;
    if (held + incoming > this.mountQuotaBytes) {
      throw new MountStageError(
        `staging needs ${held + incoming} bytes at its peak, quota ${this.mountQuotaBytes}`,
        'quota',
      );
    }
    const next = new Map(current);
    for (const f of files) next.set(f.path, f.content);
    const peakEntries =
      FAKE_SOURCE_LEVELS +
      entries -
      (byMount.has(mount) ? fakeEntries(current.keys()) : 0) +
      fakeEntries(next.keys()) +
      changed.filter((f) => current.has(f.path)).length;
    if (peakEntries > this.mountMaxEntries) {
      throw new MountStageError(
        `staging needs ${peakEntries} entries at its peak, limit ${this.mountMaxEntries}`,
        'quota',
      );
    }
    byMount.set(mount, next);
    return { stagedBytes: this.stagedBytesTotal(sandboxId) };
  }

  async stagedBytesOf(sandboxId: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const [mount, m] of this.mountFiles.get(sandboxId) ?? []) {
      let total = 0;
      for (const b of m.values()) total += b.length;
      out[mount] = total;
    }
    return out;
  }

  private stagedBytesTotal(sandboxId: string): number {
    let total = 0;
    for (const m of this.mountFiles.get(sandboxId)?.values() ?? []) {
      for (const b of m.values()) total += b.length;
    }
    return total;
  }

  /** Test hook: the bytes staged at a path of a private mount, or undefined. */
  mountFileOf(
    sandboxId: string,
    mount: string,
    path: string,
  ): Buffer | undefined {
    return this.mountFiles.get(sandboxId)?.get(mount)?.get(path);
  }

  async exitOf(sandboxId: string): Promise<ShellExit | null> {
    if (this.containers.get(sandboxId) !== 'stopped') return null;
    const found = this.exits.get(sandboxId);
    return found ? { ...found } : null;
  }

  async convergePidsLimit(sandboxId: string): Promise<PidsConvergence> {
    if (this.containers.get(sandboxId) !== 'running') return 'skipped';
    const want = this.pidsLimit();
    if (this.pids.get(sandboxId) === want) return 'in-force';
    this.pids.set(sandboxId, want);
    return 'updated';
  }

  /** Test hook: the pids cap a shell currently carries, null without a shell. */
  pidsLimitOf(sandboxId: string): number | null {
    return this.pids.get(sandboxId) ?? null;
  }

  /**
   * Test hook: the container dies on its own — the kernel's OOM killer, or
   * the pids cgroup refusing gVisor's sentry a thread — and leaves an
   * exited shell carrying the given signature. The one death the fake
   * cannot produce by actually running out of anything.
   */
  crashContainer(sandboxId: string, exit: Omit<ShellExit, 'finishedAt'>): void {
    const actual = this.containers.get(sandboxId);
    if (actual !== 'running' && actual !== 'paused') {
      throw new Error(
        `container ${sandboxId} is ${actual ?? 'absent'}, cannot crash`,
      );
    }
    this.containers.set(sandboxId, 'stopped');
    // The death is now: the runtime's record of the exit is the crash itself.
    this.exits.set(sandboxId, {
      ...exit,
      finishedAt: new Date().toISOString(),
    });
    this.killProcesses(sandboxId);
  }

  /**
   * Test hook: the shell was born by a build before the container-layer
   * cap existed — every production shell on the day that build shipped.
   * A drift of the shell's birth, not of anything the fake can do to it.
   */
  plantUncappedShell(sandboxId: string): void {
    const limits = this.limits.get(sandboxId);
    if (!limits) throw new Error(`no shell for ${sandboxId}`);
    this.limits.set(sandboxId, { ...limits, rootfsBytes: null });
  }

  /**
   * Test hook: the container disappears, the disk stays — a removal behind
   * the daemon's back, or a crash in the middle of destroy. The one-sided
   * drift the fake cannot produce by crashing for real.
   */
  vanishContainer(sandboxId: string): void {
    if (!this.containers.delete(sandboxId)) {
      throw new Error(`container ${sandboxId} is absent, cannot vanish`);
    }
    this.images.delete(sandboxId);
    this.limits.delete(sandboxId);
    this.shellMounts.delete(sandboxId);
    this.carriedMounts.delete(sandboxId);
    this.unpreparedMounts.delete(sandboxId);
    this.exits.delete(sandboxId);
    this.pids.delete(sandboxId);
    this.killProcesses(sandboxId);
  }

  /**
   * Test hook: a disk with no container and no row — a crash between
   * provisioning the disk and creating the container.
   */
  plantDiskResidue(sandboxId: string): void {
    this.disks.add(sandboxId);
  }

  async create(sandboxId: string, opts?: CreateOptions): Promise<void> {
    if (this.containers.has(sandboxId)) {
      throw new Error(`container ${sandboxId} already exists`);
    }
    this.disks.add(sandboxId);
    this.diskNominal.set(sandboxId, this.bornDiskBytes(opts?.diskGb));
    this.fs.set(sandboxId, seededDisk());
    this.containers.set(sandboxId, 'running');
    this.images.set(sandboxId, opts?.image ?? this.base());
    this.limits.set(sandboxId, this.bornLimits(opts));
    this.bornMounts(sandboxId, opts);
    this.pids.set(sandboxId, this.pidsLimit());
  }

  async freeze(sandboxId: string): Promise<void> {
    this.expect(sandboxId, 'running');
    this.containers.set(sandboxId, 'paused');
  }

  async unfreeze(sandboxId: string): Promise<void> {
    this.expect(sandboxId, 'paused');
    this.containers.set(sandboxId, 'running');
    // The wake's convergence, as the docker executor does after unpause.
    this.pids.set(sandboxId, this.pidsLimit());
  }

  async stop(sandboxId: string): Promise<void> {
    this.expect(sandboxId, 'paused');
    // What the real stop leaves behind: the disk alone — the shell goes
    // with its processes (docker.ts stop has why).
    this.containers.delete(sandboxId);
    this.images.delete(sandboxId);
    this.limits.delete(sandboxId);
    this.shellMounts.delete(sandboxId);
    this.carriedMounts.delete(sandboxId);
    this.unpreparedMounts.delete(sandboxId);
    this.exits.delete(sandboxId);
    this.pids.delete(sandboxId);
    this.killProcesses(sandboxId);
  }

  async start(sandboxId: string, opts?: ShellOptions): Promise<void> {
    const actual = this.containers.get(sandboxId);
    if (actual === undefined) {
      // No container object — stop() removed it, or something behind the
      // daemon's back did — but the disk survives, and the disk is the
      // sandbox's data, the container just a replaceable shell. Build one
      // around the disk.
      if (!this.disks.has(sandboxId)) {
        throw new Error(`disk ${sandboxId} is absent, cannot start`);
      }
      this.containers.set(sandboxId, 'running');
      this.images.set(sandboxId, opts?.image ?? this.base());
      this.limits.set(sandboxId, this.bornLimits(opts));
      this.bornMounts(sandboxId, opts);
      this.pids.set(sandboxId, this.pidsLimit());
      this.exits.delete(sandboxId);
      return;
    }
    this.expect(sandboxId, 'stopped');
    // The existing shell keeps the image and limits it was born with —
    // start only starts; opts applies to the rebuild path above. The pids
    // cap is the one thing that follows the value in force (the docker
    // executor's convergence before start).
    this.containers.set(sandboxId, 'running');
    this.pids.set(sandboxId, this.pidsLimit());
    this.exits.delete(sandboxId);
  }

  async destroy(sandboxId: string): Promise<void> {
    // Any state is fine, and so is a container that is already gone as long
    // as the disk remains (a pruned stopped sandbox): destroy promises
    // "container and disk gone", and half-gone still needs the other half.
    // Both absent means the ledger and reality disagree — a bug worth
    // hearing.
    const hadContainer = this.containers.delete(sandboxId);
    const hadDisk = this.disks.delete(sandboxId);
    this.images.delete(sandboxId);
    this.limits.delete(sandboxId);
    this.shellMounts.delete(sandboxId);
    this.carriedMounts.delete(sandboxId);
    this.unpreparedMounts.delete(sandboxId);
    this.exits.delete(sandboxId);
    this.pids.delete(sandboxId);
    this.diskNominal.delete(sandboxId);
    this.fs.delete(sandboxId);
    this.mountFiles.delete(sandboxId);
    this.killProcesses(sandboxId);
    this.closeUpstream(sandboxId);
    if (!hadContainer && !hadDisk) {
      throw new Error(`container ${sandboxId} is absent, cannot destroy`);
    }
  }

  async removeContainer(sandboxId: string): Promise<void> {
    // Any state goes; an already-gone container is the goal state as long
    // as the disk remains. Both absent is destroy's same complaint: the
    // ledger points at nothing. The disk — and with it the files — stays
    // untouched: that is the entire point of the verb.
    const hadContainer = this.containers.delete(sandboxId);
    if (!hadContainer && !this.disks.has(sandboxId)) {
      throw new Error(`container ${sandboxId} is absent, cannot remove`);
    }
    this.removedShells.push(sandboxId);
    this.images.delete(sandboxId);
    this.limits.delete(sandboxId);
    this.shellMounts.delete(sandboxId);
    this.carriedMounts.delete(sandboxId);
    this.unpreparedMounts.delete(sandboxId);
    this.exits.delete(sandboxId);
    this.pids.delete(sandboxId);
    // The container's death takes every process and watcher with it, same
    // physics as stop and vanish.
    this.killProcesses(sandboxId);
  }

  async listContainers(): Promise<Map<string, ContainerState>> {
    // A copy: reality is observed, not handed out by reference.
    return new Map(this.containers);
  }

  async containerState(sandboxId: string): Promise<ContainerState | null> {
    return this.containers.get(sandboxId) ?? null;
  }

  async listDisks(): Promise<string[]> {
    return [...this.disks];
  }

  async removeDisk(sandboxId: string): Promise<void> {
    // Idempotent by contract: an absent disk already is the goal state.
    this.disks.delete(sandboxId);
    this.diskNominal.delete(sandboxId);
    this.fs.delete(sandboxId);
    this.mountFiles.delete(sandboxId);
    this.closeUpstream(sandboxId);
  }

  async exportDisk(sandboxId: string, destPath: string): Promise<void> {
    const state = this.containers.get(sandboxId);
    if (state === 'running' || state === 'paused') {
      throw new Error(
        `container ${sandboxId} is ${state}, expected stopped or absent`,
      );
    }
    if (!this.disks.has(sandboxId)) {
      throw new Error(`disk ${sandboxId} is absent, cannot export`);
    }
    // A real file on purpose (precedent: the proxy's real upstream socket):
    // the archiver uploads whatever exportDisk wrote, so the fake writing
    // real bytes is what lets the whole archive pipeline — store, daemon,
    // e2e — run without Docker. The format is the fake's own; only the
    // importDisk round-trip is the contract.
    const files = [...this.disk(sandboxId)].map(([path, node]) => ({
      path,
      type: node.type,
      modifiedTime: node.modifiedTime,
      ...(node.type === 'file'
        ? { contentBase64: node.content.toString('base64') }
        : {}),
    }));
    await writeFile(destPath, JSON.stringify({ version: 1, files }));
  }

  async importDisk(
    sandboxId: string,
    srcPath: string,
    opts?: ImportDiskOptions,
  ): Promise<void> {
    const onProgress = opts?.onProgress;
    if (this.disks.has(sandboxId)) {
      throw new Error(`disk ${sandboxId} already exists, cannot import`);
    }
    const parsed = JSON.parse(await readFile(srcPath, 'utf8')) as {
      files: Array<{
        path: string;
        type: 'file' | 'dir';
        modifiedTime: string;
        contentBase64?: string;
      }>;
    };
    const disk = new Map<string, FakeNode>();
    for (const entry of parsed.files) {
      disk.set(
        entry.path,
        entry.type === 'file'
          ? {
              type: 'file',
              content: Buffer.from(entry.contentBase64 ?? '', 'base64'),
              modifiedTime: entry.modifiedTime,
            }
          : { type: 'dir', modifiedTime: entry.modifiedTime },
      );
    }
    this.disks.add(sandboxId);
    this.diskNominal.set(sandboxId, this.bornDiskBytes(opts?.diskGb));
    this.fs.set(sandboxId, disk);
    onProgress?.(1);
  }

  async growDisk(sandboxId: string, diskGb: number): Promise<void> {
    if (!this.disks.has(sandboxId)) {
      throw new Error(`disk ${sandboxId} is absent, cannot grow`);
    }
    const targetBytes = Math.round(diskGb * 1024 ** 3);
    // Physical grow-only, same rule as the real executor: at-or-above
    // target is the goal state already.
    const current = this.diskNominal.get(sandboxId) ?? this.bornDiskBytes();
    if (current >= targetBytes) return;
    this.diskNominal.set(sandboxId, targetBytes);
  }

  async resolvePortTarget(
    sandboxId: string,
    port: number,
  ): Promise<{ host: string; port: number }> {
    this.expect(sandboxId, 'running');
    let server = this.upstreams.get(sandboxId);
    if (!server) {
      const upstream = http.createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            sandboxId,
            method: req.method,
            path: req.url,
            host: req.headers.host ?? null,
          }),
        );
      });
      upstream.on('upgrade', (_req, socket) => {
        // The echo pipe's destination is this socket, so a reset reaching
        // it would re-emit 'error' with no listener and take the daemon
        // down — the real executor's upstream is another process and
        // cannot do that, so without this the fake is deadlier than what
        // it stands in for.
        socket.on('error', () => socket.destroy());
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
        );
        socket.pipe(socket);
      });
      await new Promise<void>((resolve) =>
        upstream.listen(0, '127.0.0.1', resolve),
      );
      this.upstreams.set(sandboxId, upstream);
      server = upstream;
    }
    // One echo server stands in for every in-sandbox port: which port was
    // asked for still travels in the Host header the proxy preserves.
    void port;
    return { host: '127.0.0.1', port: (server.address() as AddressInfo).port };
  }

  private closeUpstream(sandboxId: string): void {
    this.upstreams.get(sandboxId)?.close();
    this.upstreams.delete(sandboxId);
  }

  async metrics(sandboxId: string): Promise<SandboxMetrics> {
    const actual = this.containers.get(sandboxId);
    if (actual !== 'running' && actual !== 'paused') {
      throw new Error(
        `container ${sandboxId} is ${actual ?? 'absent'}, expected running or paused`,
      );
    }
    // Per-shell truth, like the real executor's inspect-backed reading.
    const limits = this.limits.get(sandboxId) ?? this.bornLimits();
    return {
      cpuCount: limits.nanoCpus / 1e9,
      cpuUsedPct: 0,
      memUsedBytes: 64 * 1024 ** 2,
      memTotalBytes: limits.memoryBytes,
      memCacheBytes: 0,
      // Docker's default: a swap allowance equal to the memory limit.
      swapUsedBytes: 0,
      swapTotalBytes: limits.memoryBytes,
      diskUsedBytes: diskUsedBytes(this.disk(sandboxId)),
      diskTotalBytes: this.diskNominal.get(sandboxId) ?? this.bornDiskBytes(),
    };
  }

  async diskUsage(): Promise<DiskUsage> {
    // Keyed off the disks set, not containers: a stopped or vanished shell
    // still has a disk, and the disk is what costs the host.
    let actualBytes = 0;
    let nominalBytes = 0;
    for (const sandboxId of this.disks) {
      const files = this.fs.get(sandboxId);
      if (files) actualBytes += diskUsedBytes(files);
      nominalBytes += this.diskNominal.get(sandboxId) ?? this.bornDiskBytes();
    }
    return {
      count: this.disks.size,
      nominalBytes,
      actualBytes,
    };
  }

  async exec(sandboxId: string, opts: ExecOptions): Promise<ExecResult> {
    const stdout = new CappedText(EXEC_OUTPUT_LIMIT_BYTES);
    const stderr = new CappedText(EXEC_OUTPUT_LIMIT_BYTES);
    const handle = await this.execStream(sandboxId, {
      command: opts.command,
      timeoutSeconds: opts.timeoutSeconds,
      cwd: opts.cwd,
      env: opts.env,
      user: opts.user,
      onStdout: (chunk) => stdout.push(chunk),
      onStderr: (chunk) => stderr.push(chunk),
    });
    const { exitCode } = await handle.wait();
    return {
      exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
    };
  }

  async execStream(
    sandboxId: string,
    opts: ExecStreamOptions,
  ): Promise<ExecStreamHandle> {
    this.expect(sandboxId, 'running');
    const command = opts.command;
    if (opts.pty === undefined && command === undefined) {
      throw new Error('execStream needs a command unless pty is set');
    }
    const io = new FakeProcessIO();
    if (opts.pty) io.ptySize = { ...opts.pty };
    this.trackProcess(sandboxId, io);
    // The timeout and the kill switch race the interpreter, same outcomes
    // as the real executor's in-container `timeout --signal=KILL` and the
    // handle's signal(): 137/143. Chunks delivered before the kill stay
    // delivered — an emitted chunk cannot be unsent — and the flag silences
    // anything the losing interpreter emits afterwards.
    let silenced = false;
    const emit = {
      stdout: (text: string) => {
        if (!silenced) opts.onStdout(Buffer.from(text, 'utf8'));
      },
      stderr: (text: string) => {
        if (!silenced) opts.onStderr(Buffer.from(text, 'utf8'));
      },
    };
    let finished = false;
    const done = (async () => {
      // One macrotask of quiet: no output before execStream itself resolves
      // — the interface's promise to callers, which the real executor keeps
      // physically (I/O events cannot preempt the awaiting caller) and the
      // interpreter's synchronous first verb would otherwise break.
      await new Promise((resolve) => setImmediate(resolve));
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<number>((resolve) => {
        timer = setTimeout(() => {
          silenced = true;
          resolve(137);
        }, opts.timeoutSeconds * 1000);
      });
      const killed = io.killed.then((exitCode) => {
        silenced = true;
        return exitCode;
      });
      try {
        const run = opts.pty
          ? ptySession(opts, emit, io)
          : interpret(
              {
                command: command as string,
                cwd: opts.cwd,
                env: opts.env,
                user: opts.user,
              },
              emit,
              io,
            );
        return {
          exitCode: await Promise.race([run, deadline, killed]),
        };
      } finally {
        clearTimeout(timer);
        this.untrackProcess(sandboxId, io);
        finished = true;
      }
    })();
    // A failure before anyone calls wait must not become an unhandled
    // rejection; wait() still observes it through the same promise.
    done.catch(() => {});
    return {
      wait: () => done,
      sendStdin: async (data) => {
        // A PTY implies an open stdin: the terminal IS an input channel.
        if (!opts.stdin && !opts.pty) {
          throw new Error('process was started without stdin');
        }
        io.pushStdin(data);
      },
      closeStdin: async () => {
        if (!opts.stdin && !opts.pty) {
          throw new Error('process was started without stdin');
        }
        io.closeStdin();
      },
      signal: async (sig) => {
        if (finished) throw new Error('process already exited');
        io.kill(sig);
      },
      resizePty: async (size) => {
        if (!opts.pty) throw new Error('process has no PTY');
        io.ptySize = { ...size };
      },
    };
  }

  private trackProcess(sandboxId: string, io: FakeProcessIO): void {
    const set = this.procs.get(sandboxId) ?? new Set();
    set.add(io);
    this.procs.set(sandboxId, set);
  }

  private untrackProcess(sandboxId: string, io: FakeProcessIO): void {
    this.procs.get(sandboxId)?.delete(io);
  }

  private killProcesses(sandboxId: string): void {
    const set = this.procs.get(sandboxId);
    if (set) for (const io of set) io.kill('SIGKILL');
    this.endWatchers(sandboxId);
  }

  /** The container died under the watchers — conduct it, like processes. */
  private endWatchers(sandboxId: string): void {
    const set = this.watchers.get(sandboxId);
    if (!set) return;
    this.watchers.delete(sandboxId);
    for (const watcher of set) {
      if (watcher.stopped) continue;
      watcher.stopped = true;
      watcher.onEnd(new Error('watcher stopped: its container died'));
    }
  }

  /** The mutation funnels report here; each watcher filters and enqueues. */
  private emitWatch(
    sandboxId: string,
    path: string,
    type: WatchEvent['type'],
  ): void {
    const set = this.watchers.get(sandboxId);
    if (!set) return;
    for (const watcher of set) {
      if (watcher.stopped) continue;
      const prefix = watcher.base === '/' ? '/' : `${watcher.base}/`;
      if (!path.startsWith(prefix)) continue;
      const name = path.slice(prefix.length);
      if (!watcher.recursive && name.includes('/')) continue;
      watcher.queue = watcher.queue.then(async () => {
        if (watcher.stopped) return;
        await watcher.onEvent({ name, type });
      });
      // A throwing onEvent must not silence the watcher or crash anything;
      // the real pipe reader shrugs the same way.
      watcher.queue = watcher.queue.catch(() => {});
    }
  }

  async watchDir(
    sandboxId: string,
    opts: WatchDirOptions,
  ): Promise<WatchDirHandle> {
    this.expect(sandboxId, 'running');
    const base = resolveSandboxPath(opts.path);
    const node = this.disk(sandboxId).get(base);
    if (!node) throw new FileNotFoundError(`no such file: ${base}`);
    if (node.type !== 'dir') {
      throw new NotADirectoryError(`not a directory: ${base}`);
    }
    const watcher: FakeWatcher = {
      base,
      recursive: opts.recursive,
      onEvent: opts.onEvent,
      onEnd: opts.onEnd,
      stopped: false,
      queue: Promise.resolve(),
    };
    const set = this.watchers.get(sandboxId) ?? new Set();
    set.add(watcher);
    this.watchers.set(sandboxId, set);
    return {
      stop: async () => {
        watcher.stopped = true;
        set.delete(watcher);
      },
    };
  }

  // The file verbs deliberately omit the interface's trailing `user`
  // parameter (fewer params is structurally sound TS): the fake models no
  // permission system, so identity could change nothing here. It reaches
  // the pocket interpreter's identity verbs only; real permission outcomes
  // (root reading /root, ownership of written files) are the docker
  // executor's physics, pinned by the docker-only e2e questions.
  async writeFiles(sandboxId: string, files: FileToWrite[]): Promise<void> {
    this.expect(sandboxId, 'running');
    const disk = this.disk(sandboxId);
    // Every path first: a guard refusal lands nothing, like the script's.
    const paths = files.map((file) => this.pathOf(sandboxId, file.path));
    files.forEach((file, i) => {
      // Copy on the way in: the caller's buffer is theirs to reuse.
      this.writeNode(
        sandboxId,
        disk,
        paths[i] as string,
        Buffer.from(file.content),
      );
    });
  }

  async readFile(sandboxId: string, path: string): Promise<Buffer> {
    const node = this.fileNode(sandboxId, this.pathOf(sandboxId, path));
    if (node.content.length > FILE_SIZE_LIMIT_BYTES) {
      throw new FileTooLargeError(
        `file too large: ${resolveSandboxPath(path)} is ${node.content.length} bytes, limit ${FILE_SIZE_LIMIT_BYTES}`,
      );
    }
    return Buffer.from(node.content);
  }

  async readFileStream(
    sandboxId: string,
    path: string,
    onChunk: (chunk: Buffer) => void | Promise<void>,
    _user?: string,
    range?: ByteRange,
  ): Promise<void> {
    // The uncapped path: no size gate, one chunk (the fake has no reason to
    // slice into chunks; chunking is the real pipe's business, not the
    // contract's). The range IS the contract: exact bytes or nothing.
    const node = this.fileNode(sandboxId, resolveSandboxPath(path));
    const body = range
      ? node.content.subarray(range.offset, range.offset + range.length)
      : node.content;
    await onChunk(Buffer.from(body));
  }

  async writeFileStream(
    sandboxId: string,
    path: string,
    content: NodeJS.ReadableStream,
  ): Promise<void> {
    this.expect(sandboxId, 'running');
    const disk = this.disk(sandboxId);
    const resolved = resolveSandboxPath(path);
    const chunks: Buffer[] = [];
    for await (const chunk of content) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    this.writeNode(sandboxId, disk, resolved, Buffer.concat(chunks));
  }

  async listDir(
    sandboxId: string,
    path: string,
    depth: number,
  ): Promise<SandboxEntry[]> {
    this.expect(sandboxId, 'running');
    const disk = this.disk(sandboxId);
    const base = this.pathOf(sandboxId, path);
    const node = disk.get(base);
    if (!node) throw new FileNotFoundError(`no such file: ${base}`);
    if (node.type !== 'dir') {
      throw new NotADirectoryError(`not a directory: ${base}`);
    }
    const prefix = base === '/' ? '/' : `${base}/`;
    const entries: SandboxEntry[] = [];
    for (const [p, n] of disk) {
      if (p === base || !p.startsWith(prefix)) continue;
      if (p.slice(prefix.length).split('/').length > depth) continue;
      entries.push(entryFor(p, n));
    }
    return entries.sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
  }

  async statEntry(sandboxId: string, path: string): Promise<SandboxEntry> {
    this.expect(sandboxId, 'running');
    const resolved = this.pathOf(sandboxId, path);
    const node = this.disk(sandboxId).get(resolved);
    if (!node) throw new FileNotFoundError(`no such file: ${resolved}`);
    return entryFor(resolved, node);
  }

  async makeDir(sandboxId: string, path: string): Promise<boolean> {
    this.expect(sandboxId, 'running');
    const disk = this.disk(sandboxId);
    const resolved = this.pathOf(sandboxId, path);
    if (disk.has(resolved)) return false;
    const now = new Date().toISOString();
    this.ensureParents(sandboxId, disk, resolved);
    disk.set(resolved, { type: 'dir', modifiedTime: now });
    this.emitWatch(sandboxId, resolved, 'create');
    return true;
  }

  async move(
    sandboxId: string,
    from: string,
    to: string,
  ): Promise<SandboxEntry> {
    this.expect(sandboxId, 'running');
    const disk = this.disk(sandboxId);
    const source = this.pathOf(sandboxId, from);
    const destination = this.pathOf(sandboxId, to);
    const node = disk.get(source);
    if (!node) throw new FileNotFoundError(`no such file: ${source}`);
    if (BUILTIN_DIRS[source]) {
      // Reality refuses too (mount points, root-owned); wording untested.
      throw new Error(`moving ${source} failed: built-in directory`);
    }
    const destNode = disk.get(destination);
    if (destNode && (node.type === 'dir' || destNode.type === 'dir')) {
      // rename(2) only replaces a file with a file; everything else errors
      // on the real executor too (mv wording differs, untested by contract).
      throw new Error(
        `moving ${source} to ${destination} failed: destination exists`,
      );
    }
    const oldPrefix = `${source}/`;
    for (const [p, n] of [...disk]) {
      if (p !== source && !p.startsWith(oldPrefix)) continue;
      disk.delete(p);
      disk.set(destination + p.slice(source.length), n);
    }
    // inotify's move pair: RENAME fires on the old path, CREATE on the new
    // one (fsnotify's reading of MOVED_FROM/MOVED_TO); children move along
    // silently, exactly like the kernel's.
    this.emitWatch(sandboxId, source, 'rename');
    this.emitWatch(sandboxId, destination, 'create');
    return entryFor(destination, node);
  }

  async remove(sandboxId: string, path: string): Promise<void> {
    this.expect(sandboxId, 'running');
    const disk = this.disk(sandboxId);
    const resolved = this.pathOf(sandboxId, path);
    const node = disk.get(resolved);
    if (!node) throw new FileNotFoundError(`no such file: ${resolved}`);
    if (BUILTIN_DIRS[resolved]) {
      // rm refuses / outright and cannot rmdir root-owned mount points;
      // wording differs from the real stderr, untested by contract.
      throw new Error(`removing ${resolved} failed: built-in directory`);
    }
    const prefix = `${resolved}/`;
    const deleted: string[] = [];
    for (const p of [...disk.keys()]) {
      if (p === resolved || p.startsWith(prefix)) {
        disk.delete(p);
        deleted.push(p);
      }
    }
    // rm -rf works depth-first, so inotify reports children before their
    // directory; deepest-first reproduces that order.
    deleted.sort((a, b) => b.length - a.length);
    for (const p of deleted) this.emitWatch(sandboxId, p, 'remove');
  }

  private disk(sandboxId: string): Map<string, FakeNode> {
    const disk = this.fs.get(sandboxId) ?? seededDisk();
    this.fs.set(sandboxId, disk);
    return disk;
  }

  /** The write path shared by buffered and streaming writes. */
  private writeNode(
    sandboxId: string,
    disk: Map<string, FakeNode>,
    resolved: string,
    content: Buffer,
  ): void {
    const existing = disk.get(resolved);
    if (existing?.type === 'dir') {
      throw new NotAFileError(`not a regular file: ${resolved}`);
    }
    this.ensureParents(sandboxId, disk, resolved);
    disk.set(resolved, {
      type: 'file',
      content,
      modifiedTime: new Date().toISOString(),
    });
    // A new file is CREATE then MODIFY through inotify; an overwrite is
    // MODIFY only (the real cat > truncates in place).
    if (!existing) this.emitWatch(sandboxId, resolved, 'create');
    this.emitWatch(sandboxId, resolved, 'write');
  }

  /** mkdir -p leaves real directories behind; so does the fake. */
  private ensureParents(
    sandboxId: string,
    disk: Map<string, FakeNode>,
    resolved: string,
  ): void {
    const segments = resolved.split('/').filter((s) => s !== '');
    let parent = '';
    for (const segment of segments.slice(0, -1)) {
      parent += `/${segment}`;
      const node = disk.get(parent);
      if (node === undefined) {
        disk.set(parent, {
          type: 'dir',
          modifiedTime: new Date().toISOString(),
        });
        this.emitWatch(sandboxId, parent, 'create');
      } else if (node.type !== 'dir') {
        // mkdir -p over a file fails on the real executor too (its stderr
        // wording differs; the contract does not pin this path).
        throw new Error(
          `cannot create parent directory ${parent} in ${sandboxId}: not a directory`,
        );
      }
    }
  }

  /** Node with the running-state and is-a-file checks every read shares. */
  private fileNode(
    sandboxId: string,
    resolved: string,
  ): Extract<FakeNode, { type: 'file' }> {
    this.expect(sandboxId, 'running');
    const node = this.disk(sandboxId).get(resolved);
    if (!node) throw new FileNotFoundError(`no such file: ${resolved}`);
    if (node.type !== 'file') {
      throw new NotAFileError(`not a regular file: ${resolved}`);
    }
    return node;
  }

  private expect(sandboxId: string, wanted: ContainerState): void {
    const actual = this.containers.get(sandboxId);
    if (actual !== wanted) {
      throw new Error(
        `container ${sandboxId} is ${actual ?? 'absent'}, expected ${wanted}`,
      );
    }
  }
}

/**
 * Truncation lives in this single sink so the buffered exec obeys the
 * protocol cap however the interpreter chunks its output. The interpreter
 * only ever emits ASCII, so string length equals byte length and slice()
 * is an honest byte cap.
 */
class CappedText {
  text = '';
  truncated = false;

  constructor(private readonly cap: number) {}

  push(chunk: Buffer): void {
    const s = chunk.toString('utf8');
    const room = this.cap - this.text.length;
    if (room > 0) this.text += s.slice(0, room);
    if (s.length > room) this.truncated = true;
  }
}

interface Emit {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/**
 * The fake terminal: echoes input raw (a real tty with echo on does), cuts
 * lines on \r or \n, feeds each line to the pocket interpreter with stderr
 * merged into stdout (a terminal is one stream). `exit` ends the session;
 * `stty size` reads the size resizePty last wrote — the resize contract's
 * observation window. No fabricated prompt: real bash brings PS1 and
 * escape sequences, so the contract asserts with contains, never equals.
 */
async function ptySession(
  opts: { cwd?: string; env?: Record<string, string>; user?: string },
  emit: Emit,
  io: FakeProcessIO,
): Promise<number> {
  const merged: Emit = { stdout: emit.stdout, stderr: emit.stdout };
  let line = '';
  while (true) {
    const chunk = await io.nextStdin();
    if (chunk === null) return 0;
    const text = chunk.toString('utf8');
    emit.stdout(text);
    line += text;
    while (true) {
      const cut = line.search(/[\r\n]/);
      if (cut === -1) break;
      const commandLine = line.slice(0, cut).trim();
      line = line.slice(cut + 1);
      if (commandLine === '') continue;
      if (commandLine === 'exit') return 0;
      if (commandLine === 'stty size') {
        const size = io.ptySize ?? { cols: 80, rows: 24 };
        emit.stdout(`${size.rows} ${size.cols}\n`);
        continue;
      }
      await interpret(
        { command: commandLine, cwd: opts.cwd, env: opts.env, user: opts.user },
        merged,
        io,
      );
    }
  }
}

/**
 * A pocket bash: the identity-aware verbs plus `;` sequencing — exactly
 * what the contract exam and the e2e suite need to exercise exec through
 * the same questions the real executor answers, nothing more. Each verb's
 * output is its own live chunk (the contract's streaming questions time the
 * gaps). Not a shell — an unknown verb gets bash's honest 127 and, like
 * bash, the sequence carries on; `exit` ends it. If the real bash's wording
 * ever proves different on the test machine, this string yields: reality
 * wins.
 */
async function interpret(
  opts: {
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    user?: string;
  },
  emit: Emit,
  io: FakeProcessIO,
): Promise<number> {
  let exitCode = 0;
  for (const segment of opts.command.split(';')) {
    const command = segment.trim();
    if (command === '') continue;
    const exited = command.match(/^exit (\d+)$/)?.[1];
    if (exited !== undefined) return Number(exited);
    exitCode = await interpretVerb(command, opts, emit, io);
  }
  return exitCode;
}

async function interpretVerb(
  command: string,
  opts: { cwd?: string; env?: Record<string, string>; user?: string },
  emit: Emit,
  io: FakeProcessIO,
): Promise<number> {
  const echoed = command.match(/^echo (.*)$/s)?.[1];
  if (echoed !== undefined) {
    emit.stdout(`${echoed}\n`);
    return 0;
  }
  const napSeconds = command.match(/^sleep (\d+(?:\.\d+)?)$/)?.[1];
  if (napSeconds !== undefined) {
    // A real timer on purpose: e2e races this against the daemon's
    // wall-clock idle scanner to prove the exec heartbeat works, and the
    // contract's streaming questions time the chunk gap it creates.
    // Interruptible, because a real sleep dies to the handle's SIGKILL.
    await io.sleep(Number(napSeconds) * 1000);
    return 0;
  }
  if (command === 'cat') {
    // The stdin verb: echoes the mailbox chunk by chunk until EOF — the
    // whole sendStdin/closeStdin contract observable through one command.
    while (true) {
      const chunk = await io.nextStdin();
      if (chunk === null) return 0;
      emit.stdout(chunk.toString('utf8'));
    }
  }
  if (command === 'pwd') {
    emit.stdout(`${opts.cwd ?? '/home/user'}\n`);
    return 0;
  }
  // The identity verbs answer from the exec's user option — the fake's
  // window into who a command runs as (the real image has exactly these
  // two users; permission outcomes are the real executor's business).
  if (command === 'whoami') {
    emit.stdout(`${opts.user ?? 'user'}\n`);
    return 0;
  }
  if (command === 'id -u') {
    emit.stdout(opts.user === 'root' ? '0\n' : '1000\n');
    return 0;
  }
  if (command === 'id') {
    emit.stdout(
      opts.user === 'root'
        ? 'uid=0(root) gid=0(root) groups=0(root)\n'
        : 'uid=1000(user) gid=1000(user) groups=1000(user)\n',
    );
    return 0;
  }
  const envKey = command.match(/^printenv (\w+)$/)?.[1];
  if (envKey !== undefined) {
    const value = opts.env?.[envKey];
    if (value === undefined) return 1;
    emit.stdout(`${value}\n`);
    return 0;
  }
  const seqEnd = command.match(/^seq 1 (\d+)$/)?.[1];
  if (seqEnd !== undefined) {
    let out = '';
    for (let i = 1; i <= Number(seqEnd); i++) out += `${i}\n`;
    emit.stdout(out);
    return 0;
  }
  const verb = command.split(/\s/)[0];
  emit.stderr(`bash: line 1: ${verb}: command not found\n`);
  return 127;
}
