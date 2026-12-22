import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  access,
  chown,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { type Duplex, Readable, Transform, type Writable } from 'node:stream';
import {
  EXEC_END_GRACE_SECONDS,
  EXEC_OUTPUT_LIMIT_BYTES,
  FILE_SIZE_LIMIT_BYTES,
  MOUNT_PRIVATE_QUOTA_BYTES,
  namesRegistry,
  ROOTFS_LIMIT_GB,
  resolveSandboxPath,
} from '@dormice/shared';
import Docker from 'dockerode';
import { execa } from 'execa';
import { classifyLifecycleError, lifecycleMetrics } from '../lifecycle-metrics';
import {
  deadline,
  EXEC_END_SILENCE_SECONDS,
  EXIT_SETTLE_SECONDS,
  LIST_DEADLINE_SECONDS,
  QUERY_DEADLINE_SECONDS,
  VERB_DEADLINE_SECONDS,
  WAIT_DEADLINE_SECONDS,
} from './deadline';
import {
  declaredBinds,
  declaredLabels,
  isDeclaredTarget,
  prepareDeclaredTarget,
  readShellMounts,
  removePrivateMounts,
  stagedBytesOf,
  stagePrivateFiles,
  unprovenDeclaredBinds,
} from './docker-mounts';
import {
  ALIASED_PATH_EXIT,
  ALREADY_EXISTS_EXIT,
  aliasGuarded,
  buildWriteBatchTar,
  cannotWriteMessage,
  entryFromFindRecord,
  entryFromStatLine,
  execStreamWrapper,
  FILE_OP_TIMEOUT_SECONDS,
  LIST_DIR_SCRIPT,
  LIST_OUTPUT_LIMIT_BYTES,
  MAKE_DIR_SCRIPT,
  MOVE_SCRIPT,
  NO_SUCH_FILE_EXIT,
  NOT_A_DIR_EXIT,
  NOT_A_FILE_EXIT,
  PERMISSION_DENIED_EXIT,
  PTY_WRAPPER,
  parseInotifyLine,
  READ_FILE_RANGE_SCRIPT,
  READ_FILE_SCRIPT,
  READ_FILE_STREAM_SCRIPT,
  REMOVE_SCRIPT,
  SIGNAL_SCRIPT,
  STAT_SCRIPT,
  STREAM_FILE_OP_TIMEOUT_SECONDS,
  TOO_LARGE_EXIT,
  WATCH_BACKSTOP_SECONDS,
  WATCH_SCRIPT,
  WRITE_FILE_SCRIPT,
  writeBatchError,
  writeBatchScript,
  writtenBeforeFailure,
} from './docker-scripts';
import {
  CallbackSink,
  CappedBuffer,
  OutputDelivery,
  pumpMultiplexedStream,
  pumpRawStream,
} from './docker-streams';
import {
  AliasedPathError,
  aliasGuardActive,
  type ByteRange,
  type ContainerState,
  type CreateOptions,
  DiskFullError,
  type DiskUsage,
  type ExecOptions,
  type ExecResult,
  type ExecStreamHandle,
  type ExecStreamOptions,
  type Executor,
  FileNotFoundError,
  FileTooLargeError,
  type FileToWrite,
  ImagePullError,
  type ImportDiskOptions,
  NotADirectoryError,
  NotAFileError,
  PermissionDeniedError,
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
  withoutAliasGuard,
} from './executor';
import { WatchProcessLifecycle } from './watch-lifecycle';

/**
 * Label that marks a container as ours, holding the sandbox id. Listing by
 * this label is how reconciliation claims Dormice's containers and ignores
 * whatever else runs on the machine.
 */
export const SANDBOX_LABEL = 'dormice.sandbox';

/**
 * Where a node pulls an image its host lacks (ensureImage): the fleet's
 * registry, live from the copy — null while the fleet runs none — and
 * the credential it takes, the fleet token as the password (one secret
 * for the whole fleet, design record #34; install.sh writes the same
 * pair into the registry's htpasswd). Presented per pull, never written
 * to any file on the node.
 */
export interface ImageRegistry {
  address: () => string | null;
  username: string;
  password: string;
}

/** How long one pull may take: an hour — a template of tens of GiB over an intranet is minutes, a registry that hangs must still be given up on. */
export const PULL_DEADLINE_SECONDS = 3600;

export interface DockerExecutorOptions {
  /**
   * Live view of the fleet's base image (db/templates.ts resolveBaseImage,
   * wired in main.ts), read at each birth that names no image and by the
   * wake's staleness verdict — a fleet setting since the fourth cut, so a
   * console re-point reaches the next birth without a restart. Same shape
   * and reason as resources below.
   */
  baseImage: () => string;
  registry: ImageRegistry;
  /** Sparse disk images and their mount points live under this directory. */
  dataDir: string;
  /**
   * Live view of the resource knobs, read at each birth — a disk's at
   * provisioning, a container's at launch — so a console edit applies to
   * the next birth without a restart. Deliberately not three captured
   * numbers: the knobs live in the ledger now (runtime settings), and the
   * executor holding a stale copy would be a second truth.
   */
  resources: () => SandboxResources;
  /**
   * Live view of the pids cap, read at each container birth and at each
   * wake's convergence — a ledger knob since 2026-09-08, same reasoning as
   * resources: the executor holding a copy would be a second truth.
   */
  pidsLimit: () => number;
  /** How long one memory.reclaim write may take before its subprocess is killed. */
  reclaimTimeoutSeconds: number;
  /**
   * The OCI runtime for container births. Optional because every caller
   * wants the production default (runsc, a gVisor host) — only a host
   * without runsc (the docker e2e box) passes runc. The gVisor overlay
   * annotation is inert under other runtimes, so nothing else switches.
   */
  containerRuntime?: string;
  /**
   * The total budget, seconds, one home prefill may spend across its three
   * waits (donor create, archive read, tar). Optional because every caller
   * wants the default; the config knob DORMICE_HOME_PREFILL_BUDGET_SECONDS
   * feeds it.
   */
  prefillBudgetSeconds?: number;
  /**
   * Birth home prefill as an overlay copy-on-write mount instead of a true
   * copy (fork#211 方案②, OMA issue #217): the template's /home/user is
   * extracted once per image digest into a node-shared read-only snapshot
   * (dataDir/home-templates), and each sandbox's HOME is an overlay with
   * that snapshot as lowerdir and the sandbox's own ext4 disk as
   * upper/work — the ≈517MB-per-sandbox static copy disappears, the disk
   * only ever holds the session's delta. Default off: the mount is a host
   * overlayfs bound into a runsc container, which a gVisor host must
   * validate first (the a02 window); a birth where it fails falls back to
   * the true copy below, never to a broken home.
   */
  homeOverlay?: boolean;
  /**
   * The private sources' entry limit — MOUNT_PRIVATE_MAX_ENTRIES unless a
   * test lowers it to reach the edge with a handful of directories.
   */
  mountMaxEntries?: number;
  log?: (msg: string, fields?: object) => void;
}

/**
 * Dormice#23: millisecond timing of a shell launch, the same pattern as
 * #18's writeFiles lines — one `sandbox.launch.step` line per step as it
 * ends (a failing step is logged as outcome 'error' before its throw goes on),
 * then one `sandbox.launch` summary with every step, totalMs and
 * unattributedMs (totalMs minus the steps' sum: the glue between steps —
 * image-name evaluation, HostConfig assembly, the mount journal line, the
 * awaits' own hops — so a slow sample reconciles to the millisecond).
 * Lines go through the executor's log, whose daemon wiring stamps the
 * monotonic seq.
 *
 * Measures only: the step's own outcome passes through untouched, and a log
 * callback that throws is swallowed here — timing must never replace an
 * operation's result or its original error (codex review of !52, 0a5d9af).
 */
export class LaunchTimer {
  private readonly started = Date.now();
  private readonly steps: Record<string, number> = {};

  constructor(
    private readonly log: (msg: string, fields?: object) => void,
    private readonly sandboxId: string,
    private readonly trigger: 'create' | 'start',
  ) {}

  /**
   * The whole launch under one summary: whatever `run` does — its steps and
   * the glue between them — lands in exactly one `sandbox.launch` line, ok
   * or error, and the operation's own result or throw passes through.
   */
  async run<T>(run: (timer: LaunchTimer) => Promise<T>): Promise<T> {
    let ok = false;
    try {
      const result = await run(this);
      ok = true;
      return result;
    } finally {
      this.finish(ok ? 'ok' : 'error');
    }
  }

  async step<T>(step: string, run: () => Promise<T>): Promise<T> {
    const stepStarted = Date.now();
    let ok = false;
    try {
      const result = await run();
      ok = true;
      return result;
    } finally {
      const durationMs = Date.now() - stepStarted;
      this.steps[step] = durationMs;
      this.emit('sandbox.launch.step', {
        sandboxId: this.sandboxId,
        trigger: this.trigger,
        step,
        durationMs,
        outcome: ok ? 'ok' : 'error',
      });
    }
  }

  private finish(outcome: 'ok' | 'error'): void {
    const totalMs = Date.now() - this.started;
    const stepsMs = Object.values(this.steps).reduce((a, b) => a + b, 0);
    this.emit('sandbox.launch', {
      sandboxId: this.sandboxId,
      trigger: this.trigger,
      steps: { ...this.steps },
      totalMs,
      unattributedMs: totalMs - stepsMs,
      outcome,
    });
  }

  private emit(msg: string, fields: object): void {
    try {
      this.log(msg, fields);
    } catch {
      // Timing is a bystander: a broken log sink must not alter the launch.
    }
  }
}

export function containerName(sandboxId: string): string {
  return `sbx-${sandboxId}`;
}

/**
 * Where runsc takes a container's rootfs overlay configuration from: a
 * per-container override of its --overlay2 flag, one runsc admits without
 * --allow-flag-override for the `self` medium (runsc/config/flags.go,
 * overrideAllowlist). `root:self` is runsc's own default — the container
 * layer is a file beside the image layers, on the host's root disk —
 * with `size` its cap (ROOTFS_LIMIT_GB).
 */
const OVERLAY_ANNOTATION = 'dev.gvisor.flag.overlay2';

/** Prefill is bounded: a stuck archive stream or a wedged tar must not stall a birth (fork#148-style hangs live on these channels). The three waits share one budget (DORMICE_HOME_PREFILL_BUDGET_SECONDS, default 45s) so the worst case stays inside the OMA adapter's 90s acquire timeout and the fallback to a cold install happens while the caller is still waiting. */
const DEFAULT_PREFILL_BUDGET_SECONDS = 45;

/**
 * Race a promise against a deadline. The loser keeps running in the
 * background (its own cleanup applies); only the timer is retired here, so
 * a settled race can never fire an unhandled rejection later. budgetMs is
 * whatever is left of the prefill budget at call time; Node fires a
 * non-positive timer immediately, so an exhausted budget rejects at once.
 */
function withTimeout<T>(
  promise: Promise<T>,
  what: string,
  budgetMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${what} timed out after ${budgetMs}ms`)),
        budgetMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The cap a shell's overlay annotation names, bytes; null when it names none (a shell born before the cap). */
export function rootfsBytesOf(annotation: string | undefined): number | null {
  const size = annotation?.match(/(?:^|,)size=(\d+)g(?:,|$)/);
  return size ? Number(size[1]) * 1024 ** 3 : null;
}

/**
 * Whether an image reference names its registry lives in @dormice/shared
 * now: the gateway's registration pre-check must split references exactly
 * as the pull does (bare under the fleet credential, registry-naming
 * without). Re-exported for the executor's own callers and tests.
 */
export { namesRegistry };

// cannotWriteMessage moved next to the scripts and their parsers it
// belongs with (docker-scripts.ts) — the batch error parser composes it.

/** The guarded script's ALIASED_PATH_EXIT, as the typed refusal (#20 r2). */
function aliasedPath(paths: readonly string[]): AliasedPathError {
  return new AliasedPathError(
    `not canonical (symlink or hard link): ${paths.join(', ')}`,
  );
}

function cannotReadMessage(path: string): string {
  return `cannot read ${path}: the sandbox user lacks read permission there — read a file the sandbox user can access`;
}

/**
 * A bare reference split for `docker tag`: repository and tag, `latest`
 * when none is written. A digest reference cannot be re-tagged under a
 * name and is refused — templates are named by tag here.
 */
export function splitRepoTag(image: string): { repo: string; tag: string } {
  if (image.includes('@')) {
    throw new Error(
      `image ${image} is pinned by digest — the fleet's images are named by tag (repository:tag), which the registry pull tags back under`,
    );
  }
  const lastSlash = image.lastIndexOf('/');
  const colon = image.lastIndexOf(':');
  return colon > lastSlash
    ? { repo: image.slice(0, colon), tag: image.slice(colon + 1) }
    : { repo: image, tag: 'latest' };
}

/**
 * HostConfig as this executor writes and reads it: @types/dockerode's
 * type predates Annotations (Docker API 1.43).
 */
type ContainerHostConfig = Docker.HostConfig & {
  Annotations?: Record<string, string>;
};

/** One `docker inspect`, reduced to what the executor's verbs decide on. */
interface Inspected {
  id: string;
  status: string;
  runtime?: string | undefined;
  binds?: string[] | null | undefined;
  nanoCpus: number;
  pidsLimit: number;
  exitCode: number;
  oomKilled: boolean;
  /** State.FinishedAt as Docker writes it (RFC 3339 with nanoseconds). */
  finishedAt: string;
  /** State.Pid: the host pid of the container's init (the sentry under runsc); 0 once exited. */
  pid: number;
}

/**
 * Whether a host process Docker reports — a container's init, an exec's
 * process — is still a live process. A zombie counts as dead: it has
 * exited and only awaits its reaper. Reads /proc, which presumes the daemon
 * shares dockerd's pid namespace — true of the systemd unit install.sh
 * writes, and of any host that can mount loop disks at all. Off Linux, and
 * for a pid Docker has already cleared, it says "alive" and callers fall
 * back to Docker's own word. A daemon in a foreign pid namespace would read
 * every init as gone and pay exitOf's bounded wait on every wake: slow,
 * never wrong.
 */
async function hostProcessAlive(pid: number): Promise<boolean> {
  if (process.platform !== 'linux' || pid <= 0) return true;
  let stat: string;
  try {
    stat = await readFile(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return false;
  }
  // "pid (comm) S ...": comm may contain spaces and parentheses, so the
  // state letter is the first field after the last ')'.
  const state = stat.slice(stat.lastIndexOf(')') + 2).trimStart()[0];
  return state !== 'Z' && state !== 'X';
}

/** One counter out of a cgroup-v2 events file ("key N" per line); 0 if absent. */
export function cgroupCounter(events: string, key: string): number {
  const match = new RegExp(`^${key} (\\d+)$`, 'm').exec(events);
  return match ? Number(match[1]) : 0;
}

/**
 * Docker reports seven statuses; the executor's contract knows three. With
 * RestartPolicy "no" a container never restarts on its own, so everything
 * that is not running or paused is some flavor of "processes are dead,
 * disk remains" — exactly what the contract calls stopped.
 */
export function containerStateFromDocker(status: string): ContainerState {
  if (status === 'running') return 'running';
  if (status === 'paused') return 'paused';
  return 'stopped';
}

/** The daemon runs as root; refuse to rm anything that escaped dataDir. */
export function assertInside(base: string, target: string): void {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`refusing to touch ${target}: outside ${base}`);
  }
}

interface DockerApiError {
  statusCode: number;
}

function isDockerApiError(err: unknown): err is DockerApiError {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as DockerApiError).statusCode === 'number'
  );
}

/**
 * fork#174: directories on the sandbox disk that back paths outside HOME.
 * The directory name is hidden inside HOME (the disk root).
 */
const PERSIST_DIR = '.dormice';
const PERSISTED_MOUNTS = [
  { sub: 'workspace', target: '/workspace' },
  { sub: 'session-outputs', target: '/mnt/session/outputs' },
] as const;

/**
 * fork#211 方案② (OMA issue #217): overlay copy-on-write home prefill.
 * When a birth opts in (homeOverlay), the template's /home/user is
 * extracted once per image digest into a node-shared read-only snapshot
 * and the sandbox's HOME is an overlay mount: lowerdir = the snapshot,
 * upper/work = two directories on the sandbox's own ext4 disk. The
 * container binds the overlay mount where it used to bind the disk root,
 * so HOME still reads and writes like a plain tree — reads fall through
 * to the snapshot, writes copy up into the disk, and the per-sandbox
 * static copy (≈517MB measured) never happens.
 *
 * The overlay mount lives in kernel memory: a host reboot (or daemon
 * start on a foreign disk) drops it while the disk survives, so every
 * wake re-attaches it from the marker before any container binds it.
 */
const HOME_OVERLAY_VERSION = 1;
/** Marker on the ext4 disk root naming the lower layer a disk's HOME overlays. */
const HOME_OVERLAY_MARKER = 'home-overlay.json';
/** Overlay mountpoint per sandbox: dataDir/home/<id>, bound to /home/user. */
const HOME_OVERLAY_MOUNT_ROOT = 'home';
/** Node-shared read-only template homes: dataDir/home-templates/<digest>/home. */
const HOME_TEMPLATE_ROOT = 'home-templates';

/** What the marker on an overlay-backed disk records: how to rebuild the lower layer. */
interface HomeOverlayMarker {
  version: typeof HOME_OVERLAY_VERSION;
  /** Image reference the birth ran with — the snapshot rebuild's donor. */
  image: string;
  /** Digest (sha256 hex) the snapshot was extracted from — the cache key. */
  digest: string;
}

/**
 * The real executor: Docker + gVisor for isolation, one loopback-mounted
 * sparse image per sandbox for disk quota. Linux-only and needs root (mount,
 * cgroup writes); everything else in the daemon keeps running against
 * FakeExecutor, which this class must behave identically to — both pass the
 * same contract test suite, including error messages.
 */
export class DockerExecutor implements Executor {
  private readonly docker: Docker;
  private readonly opts: DockerExecutorOptions;
  private readonly log: NonNullable<DockerExecutorOptions['log']>;
  private readonly cgroupRoot: string;

  constructor(
    opts: DockerExecutorOptions,
    docker?: Docker,
    cgroupRoot = '/sys/fs/cgroup',
  ) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
    // The local socket only. Red line: this socket is the daemon's alone and
    // must never be mounted into any container.
    this.docker = docker ?? new Docker({ socketPath: '/var/run/docker.sock' });
    // Where the container's cgroup lives on this host (Docker under the
    // systemd cgroup driver). Injectable so a unit test can stage the
    // kernel's own counter files; production never passes it.
    this.cgroupRoot = cgroupRoot;
  }

  /** The container's cgroup-v2 directory: the kernel's own view of the box. */
  private scopeDir(containerId: string): string {
    return `${this.cgroupRoot}/system.slice/docker-${containerId}.scope`;
  }

  /**
   * The kernel's own death counters for a running container, read straight
   * from its cgroup: memory.events `oom_kill` (the memory cgroup killed
   * something in it) and pids.events `max` (the pids cap refused a fork).
   * Both are written by the kernel at the moment of the event, before the
   * dying process has torn anything down — so they are readable in the
   * window where Docker still says running. Null when the cgroup cannot be
   * read (torn down already, or a host whose cgroup layout differs):
   * unknown, not a verdict either way.
   */
  private async cgroupEvents(
    containerId: string,
  ): Promise<{ oomKills: number; forksRejected: number } | null> {
    const dir = this.scopeDir(containerId);
    try {
      const [memory, pids] = await Promise.all([
        readFile(`${dir}/memory.events`, 'utf8'),
        readFile(`${dir}/pids.events`, 'utf8'),
      ]);
      return {
        oomKills: cgroupCounter(memory, 'oom_kill'),
        forksRejected: cgroupCounter(pids, 'max'),
      };
    } catch {
      return null;
    }
  }

  baseImage(): string {
    return this.opts.baseImage();
  }

  /** Pulls in flight, by image: a birth and the prefetch asking for the same image share one pull. */
  private readonly pulls = new Map<string, Promise<void>>();

  async ensureImage(image: string): Promise<'present' | 'pulled'> {
    if (await this.imagePresent(image)) return 'present';
    let pull = this.pulls.get(image);
    if (pull === undefined) {
      pull = this.pullImage(image).finally(() => this.pulls.delete(image));
      this.pulls.set(image, pull);
    }
    await pull;
    return 'pulled';
  }

  private async imagePresent(image: string): Promise<boolean> {
    try {
      await deadline(
        this.docker.getImage(image).inspect(),
        QUERY_DEADLINE_SECONDS,
        `inspect of image ${image}`,
      );
      return true;
    } catch (err) {
      if (isDockerApiError(err) && err.statusCode === 404) return false;
      throw err;
    }
  }

  /**
   * The pull behind ensureImage. A bare reference comes from the fleet's
   * registry as `<address>/<image>` under the fleet credential and is
   * tagged back under the bare name: the shell is born from the bare name
   * (Config.Image), the same name a locally built image carries, so the
   * wake's staleness verdict and listSandboxImages keep comparing names
   * and the fleet's move onto a registry re-marks no existing shell as
   * upgradable. The registry-prefixed tag stays beside it — it says where
   * the image came from, and costs nothing. A reference naming its own
   * registry is pulled as written, no credential: a public image is a
   * template like any other. No registry and a bare image the host lacks
   * is a refusal that says both ways out.
   */
  private async pullImage(image: string): Promise<void> {
    const registry = this.opts.registry.address();
    const fromFleet = !namesRegistry(image);
    if (fromFleet && registry === null) {
      throw new ImagePullError(
        `image ${image} is not on this host and the fleet has no registry — build or docker pull it under that name on this host, or run the fleet registry (install.sh runs one beside the gateway) and push it there`,
      );
    }
    const source = fromFleet ? `${registry}/${image}` : image;
    this.log(`pulling image ${source}`);
    const started = Date.now();
    try {
      const stream = await deadline(
        this.docker.pull(
          source,
          fromFleet
            ? {
                authconfig: {
                  username: this.opts.registry.username,
                  password: this.opts.registry.password,
                  serveraddress: registry,
                },
              }
            : {},
        ),
        QUERY_DEADLINE_SECONDS,
        `pull of ${source}`,
      );
      await deadline(
        new Promise<void>((resolve, reject) => {
          this.docker.modem.followProgress(stream, (err: Error | null) =>
            err ? reject(err) : resolve(),
          );
        }),
        PULL_DEADLINE_SECONDS,
        `pull of ${source}`,
      );
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new ImagePullError(
        fromFleet
          ? `image ${image} is not on this host, and pulling ${source} from the fleet registry failed: ${why} — push it from a machine that has it: docker login ${registry} -u dormice (the password is the fleet token), then docker tag ${image} ${source} && docker push ${source}`
          : `image ${image} is not on this host, and pulling it failed: ${why}`,
      );
    }
    if (fromFleet) {
      const { repo, tag } = splitRepoTag(image);
      await deadline(
        this.docker.getImage(source).tag({ repo, tag }),
        QUERY_DEADLINE_SECONDS,
        `tag of ${source}`,
      );
    }
    this.log(
      `pulled image ${source} in ${Math.round((Date.now() - started) / 1000)}s${fromFleet ? `, tagged ${image}` : ''}`,
    );
  }

  async create(sandboxId: string, opts?: CreateOptions): Promise<void> {
    // The log label leads with the ledger name and the request id when the
    // caller carries one (acquire's birth — Dormice#4), so a journal reads
    // every phase line back to the request; a bare create stays on the id.
    const label = opts?.origin
      ? `${opts.origin.name} [req ${opts.origin.reqId}]`
      : sandboxId;
    const started = Date.now();
    if ((await this.inspect(sandboxId)) !== null) {
      throw new Error(`container ${sandboxId} already exists`);
    }
    // The image before the disk: a pull can take minutes (a large
    // template, up to PULL_DEADLINE_SECONDS), and a disk with neither a
    // container nor a row is what the runtime reconciler removes as an
    // orphan on its second pass — under a birth still waiting on its
    // pull. A pull that fails then leaves nothing behind either.
    const image = opts?.image ?? this.opts.baseImage();
    const imageStarted = Date.now();
    const imageState = await this.ensureImage(image);
    const imageMs = Date.now() - imageStarted;
    this.log(`create ${label}: image ready in ${imageMs}ms (${imageState})`);
    const diskStarted = Date.now();
    await this.provisionDisk(sandboxId, opts?.diskGb);
    const diskMs = Date.now() - diskStarted;
    let prefillMs: number | null = null;
    if (opts?.prefillHome) {
      const prefillStarted = Date.now();
      try {
        await this.prefillHomeFromImage(sandboxId, image, opts?.diskGb, label);
        prefillMs = Date.now() - prefillStarted;
        // Dormice#25: the prefill the create line reports, summed.
        lifecycleMetrics().observe('prewarm_materialize', prefillMs);
      } catch (err) {
        // Prefill is an acceleration, never a gate: rebuild the empty disk
        // and let the birth proceed — the first install just runs cold.
        // A failure here is a provisioning problem on our side (the image
        // reached ensureImage fine), so the birth itself stays alive.
        prefillMs = Date.now() - prefillStarted;
        lifecycleMetrics().error(
          'prewarm_materialize',
          classifyLifecycleError(err),
        );
        this.log(
          `prefill failed for ${label} after ${prefillMs}ms, falling back to a cold first install: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        await this.provisionDisk(sandboxId, opts?.diskGb);
      }
    }
    const launchStarted = Date.now();
    await this.launchContainer(sandboxId, opts);
    const launchMs = Date.now() - launchStarted;
    this.log(
      `create ${label}: ready in ${Date.now() - started}ms — image ${imageMs}ms (${imageState}), disk ${diskMs}ms, prefill ${
        prefillMs === null ? 'skipped' : `${prefillMs}ms`
      }, launch ${launchMs}ms`,
    );
  }

  async freeze(sandboxId: string): Promise<void> {
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    await deadline(
      this.docker.getContainer(containerId).pause(),
      VERB_DEADLINE_SECONDS,
      `pause of ${sandboxId}`,
    );
    await this.reclaimMemory(containerId);
  }

  async unfreeze(sandboxId: string): Promise<void> {
    const found = await this.expectState(sandboxId, 'paused');
    // Milliseconds; memory swaps back in lazily, on demand.
    await deadline(
      this.docker.getContainer(found.id).unpause(),
      VERB_DEADLINE_SECONDS,
      `unpause of ${sandboxId}`,
    );
    this.logSessionMounts(sandboxId, found, 'unpause');
    // After, not before: runsc refuses resource updates on a paused
    // container ("cannot set resources … in state paused", measured
    // 2026-09-08), and accepts them on a running one.
    await this.convergeAtWake(found, sandboxId, 'after unpause');
  }

  async stop(sandboxId: string): Promise<void> {
    const found = await this.expectState(sandboxId, 'paused');
    // SIGKILL, no grace period: the sandbox has nothing to shut down
    // cleanly (crash-only — code must survive the container vanishing
    // anyway), and the disk's consistency is the ext4 journal's job.
    await this.killContainer(found);
    // The shell goes with its processes: a stopped sandbox is its disk
    // alone, and its next start builds a fresh shell around it. A kept
    // exited shell saved that start one create and nothing else — gVisor's
    // container layer does not survive a start anyway (measured 2026-09-30:
    // /tmp and /opt come back empty) — while dockerd resolves an image for
    // every container it lists: 1,900 exited shells were most of the 2,600
    // containers whose list took 88s on Beijing production (2026-10-09).
    // Best effort: the stop has happened once the processes are dead. A
    // removal refused or answered late leaves an exited shell under a
    // stopped row, which the reconciler's next pass removes; failing the
    // stop over it would leave the row frozen over a dead shell, recorded
    // later as a death the daemon did not order.
    try {
      await deadline(
        this.docker.getContainer(found.id).remove({ force: true }),
        VERB_DEADLINE_SECONDS,
        `remove of ${sandboxId}`,
      );
    } catch (err) {
      this.log(
        `stopped ${sandboxId}; its exited shell stays until the reconciler removes it — ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async start(sandboxId: string, opts?: ShellOptions): Promise<void> {
    const found = await this.inspect(sandboxId);
    if (found === null) {
      await this.rebuildShell(sandboxId, opts);
      return;
    }
    const actual = containerStateFromDocker(found.status);
    if (actual !== 'stopped') {
      throw new Error(`container ${sandboxId} is ${actual}, expected stopped`);
    }
    // Loop mounts live in kernel memory and are gone after a host reboot,
    // while the image file and the stopped container survive on disk.
    await this.ensureMounted(sandboxId);
    // The home overlay rides the same kernel-memory mount family: a
    // surviving container still binds its mountpoint, so the merged view
    // must exist again before the start, not after.
    await this.ensureHomeOverlayForStart(sandboxId);
    // Dormice#33 review F1: Docker re-resolves bind sources at every start,
    // and the sandbox ran since this shell's birth checked its declared
    // sources. One that cannot be proven safe again is never handed to
    // Docker: the shell goes, and a fresh one is built from the derived
    // sources — the birth's checks skip (and report) what is still unsafe.
    // A shell without declared binds is never looked at (P5).
    const unproven = await unprovenDeclaredBinds(sandboxId, found.binds, {
      dataDir: this.opts.dataDir,
      homeRoot: () => this.homeRootOf(sandboxId),
    });
    if (unproven.length > 0) {
      this.log('sandbox.mount_reverify_failed', {
        sandboxId,
        containerId: found.id,
        unproven,
      });
      await deadline(
        this.docker.getContainer(found.id).remove({ force: true }),
        VERB_DEADLINE_SECONDS,
        `remove of ${sandboxId}`,
      );
      await this.rebuildShell(sandboxId, opts);
      return;
    }
    // Before start: on an exited container the update rewrites HostConfig
    // and the new cap is what the container starts under.
    await this.convergeAtWake(found, sandboxId, 'before start');
    await deadline(
      this.docker.getContainer(found.id).start(),
      VERB_DEADLINE_SECONDS,
      `start of ${sandboxId}`,
    );
    this.logSessionMounts(sandboxId, found, 'start');
    // A fresh cgroup every start: the knob does not survive the exit.
    await this.setOomGroup(found.id, sandboxId);
  }

  /**
   * start() without a usable container object: the container is gone — a
   * routine `docker container prune` eats exited containers — or was just
   * removed because a declared source could not be proven again; the disk
   * survives, and the disk is the sandbox's data. Rebuild the replaceable
   * shell around it.
   */
  private async rebuildShell(
    sandboxId: string,
    opts: ShellOptions | undefined,
  ): Promise<void> {
    if (!(await this.diskExists(sandboxId))) {
      throw new Error(`disk ${sandboxId} is absent, cannot start`);
    }
    // Dormice#23: the rebuild's own disk steps ride the launch's timing,
    // inside the same run — so its one summary covers everything between
    // "no shell" and "running", a disk step that throws included.
    await new LaunchTimer(this.log, sandboxId, 'start').run(async (timer) => {
      await timer.step('disk_mount', () => this.ensureMounted(sandboxId));
      await timer.step('home_overlay', () =>
        this.ensureHomeOverlayForStart(sandboxId),
      );
      await this.launchSteps(sandboxId, opts, 'start', timer);
    });
  }

  /** The HOME root on the disk — legacy: the mountpoint; overlay: upper (persistentBinds' derivation). */
  private async homeRootOf(sandboxId: string): Promise<string> {
    return (await this.readHomeOverlayMarker(sandboxId)) === null
      ? this.mountDir(sandboxId)
      : this.overlayUpperDir(sandboxId);
  }

  /**
   * Brings a surviving shell's pids cap to the configured value. The cap is
   * fixed into HostConfig at create time, so without this an operator
   * raising the pids cap (console settings; DORMICE_SANDBOX_PIDS_LIMIT is
   * only its first-boot seed) would reach only newborn shells
   * while every existing sandbox kept dying at the old number. Unlike the
   * CPU/memory limits (which gVisor reads once at boot for the guest's CPU
   * count and MemTotal, so changing them honestly needs a new shell), the
   * pids cap is invisible to the guest and a pure host-side cgroup value:
   * `docker update` changes it in place, so no rebuild and no cold start
   * for a frozen fleet. Applied at the two wake points — before start() on
   * an exited container, after unpause() on a paused one — because runsc
   * accepts the update in the running and exited states and refuses it
   * while paused (measured 2026-09-08). A shell already at the cap is left
   * alone: no update call, no log line, `false`. Throws when Docker refuses
   * or times out — the caller decides what that costs.
   */
  private async applyPidsLimit(
    found: Inspected,
    sandboxId: string,
  ): Promise<boolean> {
    const want = this.opts.pidsLimit();
    if (found.pidsLimit === want) return false;
    await deadline(
      this.docker.getContainer(found.id).update({ PidsLimit: want }),
      VERB_DEADLINE_SECONDS,
      `pids-limit update of ${sandboxId}`,
    );
    this.log(`pids limit of ${sandboxId}: ${found.pidsLimit} -> ${want}`);
    return true;
  }

  /**
   * The wake points' convergence: best effort, never the wake's failure.
   * After an upgrade every surviving shell differs from the new cap, so a
   * runtime that refused the update would otherwise fail every wake in the
   * fleet; and after unpause the wake has physically happened, so throwing
   * would only manufacture ledger drift (row frozen, container running)
   * over a secondary concern. The shell keeps its old cap, the log says so
   * with the cause, and the next wake tries again.
   */
  private async convergeAtWake(
    found: Inspected,
    sandboxId: string,
    when: string,
  ): Promise<void> {
    try {
      await this.applyPidsLimit(found, sandboxId);
    } catch (err) {
      this.log(
        `pids limit of ${sandboxId} stays ${found.pidsLimit}: update ${when} failed, retried at its next wake — ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async destroy(sandboxId: string): Promise<void> {
    const found = await this.inspect(sandboxId);
    if (found === null) {
      // Half-gone still needs the other half: a pruned container leaves its
      // disk behind, and destroy promises "container and disk gone". Both
      // already absent means the ledger and reality disagree — a bug worth
      // hearing, same contract as the fake. Vanished-with-disk sandboxes
      // are otherwise the reconciler's case, not a silent success here.
      if (!(await this.diskExists(sandboxId))) {
        throw new Error(`container ${sandboxId} is absent, cannot destroy`);
      }
      await this.teardownDisk(sandboxId);
      return;
    }
    // Container-side failure must not strand the disk: the teardown still
    // runs best-effort. Disk errors there are logged and swallowed (the
    // reconciler and a later destroy can retry them), but the original
    // container error rethrows — a half-removed container must not look
    // like a successful destroy.
    try {
      await this.takeContainerDown(found);
    } catch (err) {
      try {
        await this.teardownDisk(sandboxId);
      } catch (diskErr) {
        this.log(
          `best-effort disk teardown for ${sandboxId} failed after the container teardown error — ${
            diskErr instanceof Error ? diskErr.message : String(diskErr)
          }`,
        );
      }
      throw err;
    }
    await this.teardownDisk(sandboxId);
  }

  async removeContainer(sandboxId: string): Promise<void> {
    const found = await this.inspect(sandboxId);
    if (found === null) {
      // Already gone is the goal state — but only alongside a surviving
      // disk. Both absent means the ledger points at nothing, worth hearing
      // (destroy's contract, same message shape).
      if (!(await this.diskExists(sandboxId))) {
        throw new Error(`container ${sandboxId} is absent, cannot remove`);
      }
      return;
    }
    await this.takeContainerDown(found);
  }

  /**
   * Walks a container down from any state and removes it, ourselves instead
   * of leaning on remove's force-kill: dockerd cannot deliver a signal into
   * a paused gVisor sandbox and burns a hard-coded 10s wait before
   * escalating (measured 2026-07-09, sometimes erroring "PID is zombie").
   * Unpause so the kill lands, then wait for the actual exit before removing.
   */
  private async takeContainerDown(found: {
    id: string;
    status: string;
  }): Promise<void> {
    await this.killContainer(found);
    await deadline(
      this.docker.getContainer(found.id).remove({ force: true }),
      VERB_DEADLINE_SECONDS,
      `remove of ${found.id}`,
    );
  }

  /**
   * takeContainerDown's first half, stop()'s whole: unpause a paused
   * container (a signal cannot be delivered into a paused gVisor sandbox —
   * its guest kernel is stopped along with everything else), SIGKILL it,
   * and wait for the exit Docker records a beat later, so the caller
   * observes the processes dead the moment this resolves. A container
   * already exited is left as it is.
   */
  private async killContainer(found: {
    id: string;
    status: string;
  }): Promise<void> {
    const container = this.docker.getContainer(found.id);
    if (found.status === 'paused') {
      await deadline(
        container.unpause(),
        VERB_DEADLINE_SECONDS,
        `unpause of ${found.id}`,
      );
    }
    if (found.status === 'paused' || found.status === 'running') {
      try {
        await deadline(
          container.kill(),
          VERB_DEADLINE_SECONDS,
          `kill of ${found.id}`,
        );
      } catch (err) {
        // Died between inspect and kill — the goal state, not a failure.
        if (!isDockerApiError(err) || err.statusCode !== 409) throw err;
      }
      await deadline(
        container.wait({ condition: 'not-running' }),
        WAIT_DEADLINE_SECONDS,
        `wait(not-running) of ${found.id}`,
      );
    }
  }

  async listContainers(): Promise<Map<string, ContainerState>> {
    // A list given up on is aborted, not abandoned: the request's socket
    // closes, dockerd cancels the request's context, and the image lookups
    // still queued for it fail fast instead of running on for a caller who
    // left — with a deadline shorter than the list, each heartbeat used to
    // start a new list on top of the ones still running.
    const abort = new AbortController();
    let containers: Docker.ContainerInfo[];
    try {
      containers = await deadline(
        this.docker.listContainers({
          all: true,
          filters: { label: [SANDBOX_LABEL] },
          abortSignal: abort.signal,
        }),
        LIST_DEADLINE_SECONDS,
        'listContainers',
      );
    } catch (err) {
      abort.abort();
      throw err;
    }
    const observed = new Map<string, ContainerState>();
    for (const c of containers) {
      const sandboxId = c.Labels[SANDBOX_LABEL];
      if (sandboxId) {
        observed.set(sandboxId, containerStateFromDocker(c.State));
      }
    }
    return observed;
  }

  async containerState(sandboxId: string): Promise<ContainerState | null> {
    const found = await this.inspect(sandboxId);
    return found === null ? null : containerStateFromDocker(found.status);
  }

  async listDisks(): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(path.join(this.opts.dataDir, 'disks'));
    } catch (err) {
      // No disks directory yet — no sandbox has ever been created here.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    return entries
      .filter((name) => name.endsWith('.img'))
      .map((name) => name.slice(0, -'.img'.length));
  }

  async removeDisk(sandboxId: string): Promise<void> {
    // Idempotent by contract: teardown already treats "nothing mounted"
    // and "no such file" as the goal state.
    await this.teardownDisk(sandboxId);
  }

  async exportDisk(sandboxId: string, destPath: string): Promise<void> {
    const found = await this.inspect(sandboxId);
    if (found !== null) {
      const actual = containerStateFromDocker(found.status);
      if (actual !== 'stopped') {
        throw new Error(
          `container ${sandboxId} is ${actual}, expected stopped or absent`,
        );
      }
    }
    if (!(await this.diskExists(sandboxId))) {
      throw new Error(`disk ${sandboxId} is absent, cannot export`);
    }
    // A host reboot drops loop mounts while the image file survives; the
    // tree has to be mounted to be read. Same for the home overlay: the
    // export must be the merged view the container actually saw — a raw
    // tar of an overlay disk's root would archive layer directories and
    // miss the template home the sandbox showed.
    await this.ensureMounted(sandboxId);
    let homeRoot = this.mountDir(sandboxId);
    if ((await this.readHomeOverlayMarker(sandboxId)) !== null) {
      await this.ensureHomeOverlayForStart(sandboxId);
      homeRoot = this.overlayMountDir(sandboxId);
    }
    // The mounted tree, not the raw image: the container is dead, so the
    // tree is quiescent, and importDisk provisioning a fresh disk is what
    // lets the restored sandbox follow the current size configuration.
    // tar does not follow symlinks, so a link planted by the sandbox is
    // archived as a link, never chased by the root-running daemon.
    await execa('tar', [
      '-I',
      'zstd -T0',
      '-cf',
      destPath,
      '-C',
      homeRoot,
      '.',
    ]);
  }

  async importDisk(
    sandboxId: string,
    srcPath: string,
    opts?: ImportDiskOptions,
  ): Promise<void> {
    const onProgress = opts?.onProgress;
    if (await this.diskExists(sandboxId)) {
      throw new Error(`disk ${sandboxId} already exists, cannot import`);
    }
    await this.provisionDisk(sandboxId, opts?.diskGb);
    try {
      const { size } = await stat(srcPath);
      let consumed = 0;
      // The archive is fed through a byte-counting stream into tar's stdin,
      // so progress is what actually reached the extractor — not a guess.
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          consumed += chunk.length;
          onProgress?.(size > 0 ? consumed / size : 1);
          callback(null, chunk);
        },
      });
      createReadStream(srcPath).pipe(meter);
      // -p as root restores the recorded owners — uid-1000 files stay
      // uid 1000 (measured in the predecessor system).
      await execa(
        'tar',
        ['-I', 'zstd', '-xpf', '-', '-C', this.mountDir(sandboxId)],
        { input: meter },
      );
      onProgress?.(1);
    } catch (err) {
      // Leave no half-disk behind the verb's own failure.
      await this.teardownDisk(sandboxId);
      throw err;
    }
  }

  /**
   * Seed a freshly provisioned, still-empty disk from the image's
   * /home/user — the docker named-volume first-mount copy-up, spelled by
   * hand: the disk is a loop-mounted ext4 tree, not a volume, so nothing
   * copies it for us. The donor is created, never started: it exists only
   * so the archive API can read its rootfs, and carries a label so a
   * crashed birth's leftovers stay identifiable. tar -p as root restores
   * the recorded owners — uid-1000 files stay uid 1000, the same contract
   * importDisk relies on. Any failure tears the half-filled disk down, so
   * a birth retries on a clean slate instead of booting a partial HOME.
   *
   * fork#211 方案② (OMA issue #217): with homeOverlay the same seed mounts
   * the template home as a read-only overlay lower layer instead of
   * extracting it into the disk — the static per-sandbox copy disappears
   * and the disk only holds the session's writes. The snapshot build and
   * the mount are accelerations like the copy itself: any failure falls
   * back to the true copy (and only a copy failure to the cold install),
   * never to a birth without its template home.
   */
  async prefillHomeFromImage(
    sandboxId: string,
    image: string,
    diskGb?: number,
    label: string = sandboxId,
  ): Promise<void> {
    const mnt = this.mountDir(sandboxId);
    const entries = await readdir(mnt);
    // PERSIST_DIR is ours (launchContainer creates it): its presence must
    // not turn a fresh disk into "not empty", whichever order the two run in
    // (fork#174) — otherwise a launch before the copy-up silently loses it.
    if (
      !entries.every((name) => name === 'lost+found' || name === PERSIST_DIR)
    ) {
      this.log(`prefill skipped for ${label}: disk is not empty`);
      return;
    }
    const started = Date.now();
    // The start marker, not just the end: a prefill can hold the birth for
    // the whole budget (minutes), and a journal watching it live needs the
    // point the wait began, not only when it ended. It rides ahead of the
    // overlay branch — the marker and the clock cover the overlay flavor
    // and the true copy alike (Dormice#4).
    this.log(`prefill started for ${label} from ${image}`);
    // The waits share one deadline: whatever a stage leaves of the
    // budget is all the next one gets, so the worst case is the budget
    // itself, never the sum of three caps. An exhausted budget rejects at
    // once (a non-positive timer fires immediately) and the birth falls
    // back to a cold install below.
    const deadline = this.prefillDeadline();
    if (this.opts.homeOverlay === true) {
      try {
        await this.prefillHomeOverlay(sandboxId, image, deadline, label);
        return;
      } catch (err) {
        // The overlay is an acceleration like the copy: rebuild the empty
        // disk and take the true copy instead — an overlay-less host (the
        // kernel or runsc refusing the mount) keeps births working, at the
        // old per-sandbox cost, until the host is fixed.
        this.log(
          `overlay home prefill failed for ${label} after ${Date.now() - started}ms, falling back to a true copy: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        await this.teardownDisk(sandboxId).catch(() => {});
        await this.provisionDisk(sandboxId, diskGb);
      }
    }
    // The donor is created, never started: it exists only so the archive
    // API can read its rootfs, and carries a label so a crashed birth's
    // leftovers stay identifiable. The create call itself is raced — a
    // wedged dockerd answer must not stall the birth either.
    const donor = await withTimeout(
      this.docker.createContainer({
        Image: image,
        Labels: { 'dormice.prefill-donor': sandboxId },
      }),
      `prefill donor create for ${sandboxId}`,
      deadline - Date.now(),
    );
    try {
      // Reading the archive runs the risk fork#148 exposed on exec
      // channels: a stream that never answers. The race retires the wait;
      // the archive read loses quietly in the background (its donor is
      // removed by the finally once docker lets go of the stream, and the
      // label marks it for manual cleanup until then).
      const archive = await withTimeout(
        donor.getArchive({ path: '/home/user' }),
        `prefill archive read for ${sandboxId}`,
        deadline - Date.now(),
      );
      // The archive's top entry is user/, so strip it: HOME itself is the
      // disk root. dockerode types the body as a bare NodeJS.ReadableStream;
      // Readable.from hands tar a proper Readable over the same bytes. tar
      // gets its own SIGKILL deadline — a wedged stream deadlocks a plain
      // tar on stdin, and back-pressure stops the docker side with it. The
      // floor of 1ms matters: execa reads timeout 0 as "no timeout", and a
      // budget spent by the two waits above must kill tar, not free it.
      await execa('tar', ['-xpf', '-', '--strip-components=1', '-C', mnt], {
        input: Readable.from(archive),
        timeout: Math.max(1, deadline - Date.now()),
        killSignal: 'SIGKILL',
      });
      this.log(
        `prefilled ${label} /home/user from ${image} in ${Date.now() - started}ms`,
      );
    } catch (err) {
      // A failed or timed-out prefill can leave half a HOME on the disk:
      // tear it down and let create() rebuild it empty (cold-install
      // fallback), never fail the birth over a seed.
      await this.teardownDisk(sandboxId).catch(() => {});
      throw err;
    } finally {
      await this.docker
        .getContainer(donor.id)
        .remove({ force: true })
        .catch(() => {});
    }
  }

  /**
   * The overlay flavor of the seed: mount the template home read-only as
   * the sandbox's HOME lower layer, leave the disk holding only the
   * upper/work pair, and record the rebuild recipe on the disk. Ordered so
   * the marker lands last — a disk wearing a marker always has a mounted
   * overlay to show for it, whatever failed above.
   */
  private async prefillHomeOverlay(
    sandboxId: string,
    image: string,
    deadline: number,
    label: string = sandboxId,
  ): Promise<void> {
    // The digest is the share key: two sandboxes may overlay the same
    // snapshot only when the bytes under them are provably identical. An
    // image Docker cannot resolve to an identity is refused, not guessed.
    const digest = await this.resolveImageDigest(image);
    if (digest === null) {
      throw new Error(`image ${image} has no resolvable digest`);
    }
    const started = Date.now();
    const lower = await this.ensureHomeTemplateSnapshot(
      image,
      digest,
      deadline,
    );
    await this.attachHomeOverlay(sandboxId, lower);
    await writeFile(
      this.homeOverlayMarkerPath(sandboxId),
      JSON.stringify({
        version: HOME_OVERLAY_VERSION,
        image,
        digest,
      } satisfies HomeOverlayMarker),
    );
    this.log(
      `overlay-prefilled ${label} /home/user from ${image} (${digest.slice(0, 12)}) in ${Date.now() - started}ms — copy-on-write, no per-sandbox copy`,
    );
  }

  /** The one deadline every home-prefill wait hangs off (prefillHomeFromImage). */
  private prefillDeadline(): number {
    return (
      Date.now() +
      (this.opts.prefillBudgetSeconds ?? DEFAULT_PREFILL_BUDGET_SECONDS) * 1000
    );
  }

  /**
   * The image's content identity: the sha256 hex Docker addresses the
   * image's config by (inspect's Id). Tags move under template rebuilds —
   * keying snapshots on a name would feed a new template's home to
   * sandboxes born for the old one — while the Id moves with the bytes.
   */
  private async resolveImageDigest(image: string): Promise<string | null> {
    try {
      const info = await this.docker.getImage(image).inspect();
      const id = typeof info.Id === 'string' ? info.Id : '';
      const hex = id.replace(/^sha256:/, '');
      return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
    } catch {
      return null;
    }
  }

  private homeOverlayMarkerPath(sandboxId: string): string {
    return path.join(this.mountDir(sandboxId), HOME_OVERLAY_MARKER);
  }

  private overlayMountDir(sandboxId: string): string {
    return path.join(this.opts.dataDir, HOME_OVERLAY_MOUNT_ROOT, sandboxId);
  }

  private overlayUpperDir(sandboxId: string): string {
    return path.join(this.mountDir(sandboxId), 'upper');
  }

  private overlayWorkDir(sandboxId: string): string {
    return path.join(this.mountDir(sandboxId), 'work');
  }

  private homeTemplateDir(digest: string): string {
    return path.join(this.opts.dataDir, HOME_TEMPLATE_ROOT, digest);
  }

  /**
   * The marker a disk carries when its HOME is an overlay, or null. A
   * marker the disk cannot produce a well-formed version of reads as
   * absent — a legacy disk must never be mistaken for an overlay one.
   */
  private async readHomeOverlayMarker(
    sandboxId: string,
  ): Promise<HomeOverlayMarker | null> {
    try {
      const raw = await readFile(this.homeOverlayMarkerPath(sandboxId), 'utf8');
      const parsed = JSON.parse(raw) as Partial<HomeOverlayMarker>;
      if (
        parsed.version === HOME_OVERLAY_VERSION &&
        typeof parsed.image === 'string' &&
        parsed.image.length > 0 &&
        typeof parsed.digest === 'string' &&
        /^[0-9a-f]{64}$/.test(parsed.digest)
      ) {
        return {
          version: HOME_OVERLAY_VERSION,
          image: parsed.image,
          digest: parsed.digest,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * The node-shared, read-only extraction of one image's /home/user, keyed
   * by its digest — the overlay lower layer every same-digest sandbox
   * shares. Built once (donor + tar, same waits and budget as the copy
   * prefill), published by a single rename so a concurrent birth either
   * sees the finished tree or loses the rename and uses the winner's.
   * There is no automatic reclaim: snapshots accumulate one per template
   * version (meta.json records what each is); node maintenance removes a
   * retired template's directory while no disk overlays it.
   */
  private async ensureHomeTemplateSnapshot(
    image: string,
    digest: string,
    deadline: number,
  ): Promise<string> {
    const dir = this.homeTemplateDir(digest);
    const home = path.join(dir, 'home');
    try {
      if ((await stat(home)).isDirectory()) return home;
    } catch {
      // Not built yet — extract it below.
    }
    const started = Date.now();
    const tmp = path.join(
      this.opts.dataDir,
      HOME_TEMPLATE_ROOT,
      `.tmp-${digest.slice(0, 12)}-${randomUUID()}`,
    );
    const tmpHome = path.join(tmp, 'home');
    await mkdir(tmpHome, { recursive: true });
    // Donor creation sits inside the try: a refused create must still clean
    // the half-built temp tree below (review of MR !16 — the pre-fix shape
    // leaked it on exactly that path).
    let donor: Docker.Container | undefined;
    try {
      donor = await withTimeout(
        this.docker.createContainer({
          Image: image,
          Labels: { 'dormice.template-donor': digest.slice(0, 24) },
        }),
        `template snapshot donor create for ${image}`,
        deadline - Date.now(),
      );
      const archive = await withTimeout(
        donor.getArchive({ path: '/home/user' }),
        `template snapshot archive read for ${image}`,
        deadline - Date.now(),
      );
      await execa('tar', ['-xpf', '-', '--strip-components=1', '-C', tmpHome], {
        input: Readable.from(archive),
        timeout: Math.max(1, deadline - Date.now()),
        killSignal: 'SIGKILL',
      });
      await writeFile(
        path.join(tmp, 'meta.json'),
        JSON.stringify({
          version: 1,
          image,
          digest,
          createdAt: new Date().toISOString(),
        }),
      );
      try {
        await rename(tmp, dir);
      } catch (err) {
        // Lost the publish race — the winner's tree is the snapshot.
        if (
          (err as NodeJS.ErrnoException).code === 'ENOTEMPTY' ||
          (err as NodeJS.ErrnoException).code === 'EEXIST'
        ) {
          await rm(tmp, { recursive: true, force: true });
        } else {
          throw err;
        }
      }
    } catch (err) {
      // A build that never published leaves its half-extracted tree in the
      // way of nothing, but on the host's disk: remove it. The fallback to
      // the true copy then proceeds from a clean dataDir.
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      if (donor) {
        await this.docker
          .getContainer(donor.id)
          .remove({ force: true })
          .catch(() => {});
      }
    }
    this.log(
      `template home snapshot ${digest.slice(0, 12)} ready for ${image} in ${Math.round((Date.now() - started) / 1000)}s`,
    );
    return home;
  }

  /**
   * Mounts the sandbox's HOME overlay at its mountpoint: lower = the
   * shared template snapshot, upper/work = the sandbox's own disk, so
   * every copy-up and every byte of session delta lands in the sparse
   * image the disk quota already counts. Idempotent at the caller's
   * mountpoint check; the mount itself is the host's one overlayfs
   * competence question (runsc binds the merged tree as a plain
   * directory, which is exactly what the a02 validation watches).
   */
  private async attachHomeOverlay(
    sandboxId: string,
    lowerdir: string,
  ): Promise<void> {
    const upper = this.overlayUpperDir(sandboxId);
    const work = this.overlayWorkDir(sandboxId);
    const overlayMnt = this.overlayMountDir(sandboxId);
    await mkdir(upper, { recursive: true });
    await mkdir(work, { recursive: true });
    await mkdir(overlayMnt, { recursive: true });
    // The merged /home/user presents the upper root as its own: the
    // sandbox user must own it, same contract as a plain disk's root
    // (provisionDisk). The workdir stays root-owned — the kernel's alone.
    await chown(upper, 1000, 1000);
    await execa('mount', [
      '-t',
      'overlay',
      'overlay',
      '-o',
      `lowerdir=${lowerdir},upperdir=${upper},workdir=${work}`,
      overlayMnt,
    ]);
  }

  private async isMounted(dir: string): Promise<boolean> {
    return (
      (await execa('mountpoint', ['-q', dir], { reject: false })).exitCode === 0
    );
  }

  /**
   * Re-establishes an overlay-backed disk's HOME mount after a host reboot
   * or on a disk that arrived mounted-less (loop mounts live in kernel
   * memory; the marker and the ext4 disk survive). A snapshot that went
   * missing is rebuilt from the recorded image; an image that went missing
   * too is a hard stop — binding the raw disk root would show the sandbox
   * its own layer directories as HOME, which no fallback may do quietly.
   */
  private async ensureHomeOverlayForStart(sandboxId: string): Promise<void> {
    const marker = await this.readHomeOverlayMarker(sandboxId);
    if (marker === null) return;
    if (await this.isMounted(this.overlayMountDir(sandboxId))) return;
    if (!(await this.imagePresent(marker.image))) {
      throw new Error(
        `home overlay for ${sandboxId} cannot be rebuilt: template snapshot ${marker.digest.slice(0, 12)} is gone and image ${marker.image} is absent on this host — pull the image, or remove the disk`,
      );
    }
    const lower = await this.ensureHomeTemplateSnapshot(
      marker.image,
      marker.digest,
      this.prefillDeadline(),
    );
    await this.attachHomeOverlay(sandboxId, lower);
    this.log(
      `re-attached home overlay for ${sandboxId} (${marker.digest.slice(0, 12)})`,
    );
  }

  /**
   * What /home/user binds for this sandbox: the overlay mountpoint when
   * the disk was born copy-on-write (re-attached first), the disk root for
   * every legacy shape. The raw ext4 root of an overlay disk — upper/work
   * and the marker — is daemon-internal and must never reach a container.
   */
  private async activeHomeMount(sandboxId: string): Promise<string> {
    if ((await this.readHomeOverlayMarker(sandboxId)) === null) {
      return this.mountDir(sandboxId);
    }
    await this.ensureHomeOverlayForStart(sandboxId);
    return this.overlayMountDir(sandboxId);
  }

  async growDisk(sandboxId: string, diskGb: number): Promise<void> {
    if (!(await this.diskExists(sandboxId))) {
      throw new Error(`disk ${sandboxId} is absent, cannot grow`);
    }
    const img = this.imagePath(sandboxId);
    const targetBytes = Math.round(diskGb * 1024 ** 3);
    const mnt = this.mountDir(sandboxId);
    const mounted =
      (await execa('mountpoint', ['-q', mnt], { reject: false })).exitCode ===
      0;
    // The file layer is grow-only: at-or-above target skips the truncate
    // (a truncate downward would destroy the filesystem's tail; a disk may
    // also have been born bigger than the ledger believes). It does NOT
    // skip the resize below: "grown" means the filesystem caught up with
    // the file, and judging by file size alone left a trap — a resize
    // failure after a successful truncate made the retry a silent no-op
    // that pinned the ledger over a still-small filesystem. The resize is
    // idempotent, so every call converges the filesystem to the file.
    if ((await stat(img)).size < targetBytes) {
      // 'r+', never 'w': open(…, 'w') truncates the image to zero on open.
      const file = await open(img, 'r+');
      try {
        await file.truncate(targetBytes);
      } finally {
        await file.close();
      }
    }
    if (mounted) {
      // Online: the loop device's capacity was fixed at losetup time, so
      // -c re-reads the grown backing file; ext4 then grows under the live
      // mount (its own supported path — no unmount, no container restart,
      // processes keep running).
      const { stdout } = await execa('losetup', ['-j', img]);
      const device = stdout.split('\n')[0]?.split(':')[0];
      if (!device) {
        throw new Error(
          `disk ${sandboxId} is mounted but owns no loop device — losetup -j found nothing`,
        );
      }
      await execa('losetup', ['-c', device]);
      await execa('resize2fs', [device]);
    } else {
      // Offline: resize2fs insists on a clean filesystem first. -f forces
      // the check e2fsck would skip on a journal-clean image, -p repairs
      // without questions; exit 1 = errors corrected, still a pass.
      const fsck = await execa('e2fsck', ['-fp', img], { reject: false });
      if ((fsck.exitCode ?? 2) > 1) {
        throw new Error(
          `e2fsck on disk ${sandboxId} failed (exit ${fsck.exitCode}): ${
            fsck.stderr || fsck.stdout
          }`,
        );
      }
      await execa('resize2fs', [img]);
    }
  }

  async diskUsage(): Promise<DiskUsage> {
    const disksDir = path.join(this.opts.dataDir, 'disks');
    let entries: string[];
    try {
      entries = await readdir(disksDir);
    } catch (err) {
      // No disks directory yet — no sandbox has ever been created here.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { count: 0, nominalBytes: 0, actualBytes: 0 };
      }
      throw err;
    }
    const usage: DiskUsage = { count: 0, nominalBytes: 0, actualBytes: 0 };
    for (const name of entries) {
      if (!name.endsWith('.img')) continue;
      let s: Awaited<ReturnType<typeof stat>>;
      try {
        s = await stat(path.join(disksDir, name));
      } catch (err) {
        // Torn down by a concurrent destroy between readdir and stat —
        // a snapshot simply does not count what is no longer there.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      usage.count += 1;
      // size is what truncate promised; blocks (always 512-byte units) is
      // what the sparse image really occupies. Their gap is the overcommit.
      usage.nominalBytes += s.size;
      usage.actualBytes += s.blocks * 512;
    }
    return usage;
  }

  async resolvePortTarget(
    sandboxId: string,
    port: number,
  ): Promise<{ host: string; port: number }> {
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const info = await deadline(
      this.docker.getContainer(containerId).inspect(),
      QUERY_DEADLINE_SECONDS,
      `inspect of ${sandboxId}`,
    );
    // The bridge address: icc:false only blocks container-to-container
    // traffic, host-to-container stays open (measured on the test machine).
    const networks = info.NetworkSettings?.Networks ?? {};
    const ip = Object.values(networks)
      .map((n) => n?.IPAddress)
      .find((addr) => !!addr);
    if (!ip) {
      throw new Error(`container ${sandboxId} has no network address`);
    }
    return { host: ip, port };
  }

  async imageOf(sandboxId: string): Promise<string | null> {
    try {
      const info = await deadline(
        this.docker.getContainer(containerName(sandboxId)).inspect(),
        QUERY_DEADLINE_SECONDS,
        `inspect of ${sandboxId}`,
      );
      // Config.Image is the name the shell was created with — the same
      // string launchContainer wrote, not a resolved digest.
      return info.Config.Image;
    } catch (err) {
      if (isDockerApiError(err) && err.statusCode === 404) return null;
      throw err;
    }
  }

  async limitsOf(sandboxId: string): Promise<ShellLimits | null> {
    try {
      const info = await deadline(
        this.docker.getContainer(containerName(sandboxId)).inspect(),
        QUERY_DEADLINE_SECONDS,
        `inspect of ${sandboxId}`,
      );
      // HostConfig echoes exactly what launchContainer wrote — integer
      // physical units, so the ledger comparison is drift-free.
      const hostConfig = info.HostConfig as ContainerHostConfig | undefined;
      return {
        nanoCpus: hostConfig?.NanoCpus ?? 0,
        memoryBytes: hostConfig?.Memory ?? 0,
        rootfsBytes: rootfsBytesOf(
          hostConfig?.Annotations?.[OVERLAY_ANNOTATION],
        ),
      };
    } catch (err) {
      if (isDockerApiError(err) && err.statusCode === 404) return null;
      throw err;
    }
  }

  async mountsOf(
    sandboxId: string,
    opts?: { converge?: boolean },
  ): Promise<ShellMounts | null> {
    try {
      const info = await deadline(
        this.docker.getContainer(containerName(sandboxId)).inspect(),
        QUERY_DEADLINE_SECONDS,
        `inspect of ${sandboxId}`,
      );
      // Review F3 part 1: the HOME root a sessions tuple is held to is the
      // disk's own word — its overlay marker. After a host reboot an
      // exited shell's disk is not mounted, the marker unreadable, and the
      // root would read as the legacy one: a correct overlay tuple judged
      // drifted, a healthy shell swapped. So the convergence mounts a
      // shell's disk first when the shell is not running — start()'s own
      // first step, idempotent; a running or paused shell's disk is
      // mounted already. A plain read mounts nothing.
      if (
        opts?.converge === true &&
        containerStateFromDocker(info.State?.Status ?? '') === 'stopped' &&
        (await this.diskExists(sandboxId))
      ) {
        await this.ensureMounted(sandboxId);
      }
      const ctx = {
        dataDir: this.opts.dataDir,
        homeRoot: () => this.homeRootOf(sandboxId),
        ensureOwnDir: (dir: string) => this.ensureOwnDir(dir),
        maxEntries: this.opts.mountMaxEntries,
      };
      return await readShellMounts(
        sandboxId,
        info.Config?.Labels,
        info.HostConfig?.Binds,
        {
          ...ctx,
          log: this.log,
          reprepare: opts?.converge
            ? async (target, declared) => {
                // Never make a sessions directory on the bare host
                // directory a disk that failed to mount leaves behind.
                if (!(await this.isMounted(this.mountDir(sandboxId)))) {
                  throw new Error(`disk ${sandboxId} is not mounted`);
                }
                await prepareDeclaredTarget(sandboxId, target, declared, ctx);
              }
            : undefined,
        },
      );
    } catch (err) {
      if (isDockerApiError(err) && err.statusCode === 404) return null;
      throw err;
    }
  }

  async stageMountFiles(
    sandboxId: string,
    mount: string,
    files: StagedFile[],
  ): Promise<{ stagedBytes: number }> {
    if (!(await this.diskExists(sandboxId))) {
      throw new Error(`disk ${sandboxId} is absent, cannot stage`);
    }
    return stagePrivateFiles({
      dataDir: this.opts.dataDir,
      sandboxId,
      mount,
      files,
      quotaBytes: MOUNT_PRIVATE_QUOTA_BYTES,
      maxEntries: this.opts.mountMaxEntries,
      log: this.log,
    });
  }

  stagedBytesOf(sandboxId: string): Promise<Record<string, number>> {
    return stagedBytesOf(this.opts.dataDir, sandboxId);
  }

  async exitOf(sandboxId: string): Promise<ShellExit | null> {
    let found = await this.inspect(sandboxId);
    if (found === null) return null;
    // The kernel's verdict read at the source, while the cgroup still
    // exists. Docker's State.OOMKilled is the same verdict relayed by the
    // container's shim through an inotify watch — and a big host runs out
    // of inotify instances (the distro default is 128; install.sh raises
    // it), after which new shims lose the watch silently and every OOM on
    // them arrives as a plain exit 137. The counter does not depend on the
    // relay. Nothing to read once the cgroup is torn down: then the relay
    // is all that survives, which is why the floor is enforced too.
    let kernelOomKilled = false;
    if (containerStateFromDocker(found.status) === 'running') {
      const events = await this.cgroupEvents(found.id);
      kernelOomKilled = (events?.oomKills ?? 0) > 0;
      const dying =
        found.oomKilled ||
        kernelOomKilled ||
        (events?.forksRejected ?? 0) > 0 ||
        !(await hostProcessAlive(found.pid));
      if (dying) {
        // Docker's status lags the kernel. After a memcg OOM or a sentry
        // crash the counters above are already written and the init
        // process is dead or dying, while State.Status still says running —
        // measured 2026-09-09 at 100-300ms (small box) to ~900ms (a loaded
        // 16 GiB box) between an exec stream's EOF and the `exited`
        // status. A consumer that learns of the death from its own stream
        // and asks at once lands inside that window every time, and a
        // status-only read would call the corpse alive. So such a shell is
        // treated as ending: wait, bounded, for the runtime to record the
        // exit, then read again. Still running afterwards means alive after
        // all, and the second read says so.
        await this.docker
          .getContainer(found.id)
          .wait({
            condition: 'not-running',
            abortSignal: AbortSignal.timeout(EXIT_SETTLE_SECONDS * 1000),
          })
          .catch(() => {});
        found = await this.inspect(sandboxId);
        if (found === null) return null;
      }
    }
    if (containerStateFromDocker(found.status) !== 'stopped') return null;
    // State.ExitCode is the init process's. The OOM verdict is the kernel's
    // either way — its own counter read above, or Docker's relay of the
    // same memcg event. Exit 2 without it is the Go runtime's fatal-error
    // code: the sentry died on its own (the pids cap refusing it a thread,
    // measured 2026-09-08) — `sleep infinity` under tini cannot produce a
    // 2 itself.
    const oomKilled = found.oomKilled || kernelOomKilled;
    return {
      exitCode: found.exitCode,
      oomKilled,
      runtimeDied: found.exitCode === 2 && !oomKilled,
      // Docker keeps nanoseconds; the ledger's clock is millisecond ISO
      // everywhere else, and a consumer parsing dates should meet one shape.
      finishedAt: new Date(found.finishedAt).toISOString(),
    };
  }

  async convergePidsLimit(sandboxId: string): Promise<PidsConvergence> {
    const found = await this.inspect(sandboxId);
    if (
      found === null ||
      containerStateFromDocker(found.status) !== 'running'
    ) {
      return 'skipped';
    }
    return (await this.applyPidsLimit(found, sandboxId))
      ? 'updated'
      : 'in-force';
  }

  async metrics(sandboxId: string): Promise<SandboxMetrics> {
    const found = await this.inspect(sandboxId);
    const actual =
      found === null ? undefined : containerStateFromDocker(found.status);
    if (found === null || (actual !== 'running' && actual !== 'paused')) {
      throw new Error(
        `container ${sandboxId} is ${actual ?? 'absent'}, expected running or paused`,
      );
    }
    // stream:false makes the engine take two samples a beat apart so the
    // CPU delta below has a denominator; one reading costs about a second.
    const stats = await deadline(
      this.docker.getContainer(found.id).stats({ stream: false }),
      QUERY_DEADLINE_SECONDS,
      `stats of ${sandboxId}`,
    );
    const cpuDelta =
      (stats.cpu_stats?.cpu_usage?.total_usage ?? 0) -
      (stats.precpu_stats?.cpu_usage?.total_usage ?? 0);
    const systemDelta =
      (stats.cpu_stats?.system_cpu_usage ?? 0) -
      (stats.precpu_stats?.system_cpu_usage ?? 0);
    const resources = this.opts.resources();
    // The shell's own allowance, read from what launchContainer wrote —
    // per-sandbox truth; the global default only covers a shell born
    // before limits existed.
    const cpuCount = found.nanoCpus > 0 ? found.nanoCpus / 1e9 : resources.cpus;
    const onlineCpus = stats.cpu_stats?.online_cpus || cpuCount;
    // cgroup v2 calls the page cache inactive_file; v1 calls it cache.
    const memStats = (stats.memory_stats?.stats ?? {}) as Record<
      string,
      number
    >;
    const disk = await statfs(this.mountDir(sandboxId));
    const swap = await this.cgroupSwap(found.id);
    return {
      cpuCount,
      cpuUsedPct:
        systemDelta > 0 && cpuDelta > 0
          ? (cpuDelta / systemDelta) * onlineCpus * 100
          : 0,
      memUsedBytes: stats.memory_stats?.usage ?? 0,
      memTotalBytes:
        stats.memory_stats?.limit || Math.round(resources.memoryGb * 1024 ** 3),
      memCacheBytes: memStats.cache ?? memStats.inactive_file ?? 0,
      swapUsedBytes: swap.used,
      swapTotalBytes: swap.total,
      diskUsedBytes: (disk.blocks - disk.bfree) * disk.bsize,
      diskTotalBytes: disk.blocks * disk.bsize,
    };
  }

  /**
   * The container's swap accounting, read from its cgroup: Docker's stats
   * endpoint carries no swap figure on cgroup v2. Both null when the files
   * cannot be read; a cap of "max" is unlimited, reported as null.
   */
  private async cgroupSwap(
    containerId: string,
  ): Promise<{ used: number | null; total: number | null }> {
    const dir = this.scopeDir(containerId);
    try {
      const [current, max] = await Promise.all([
        readFile(`${dir}/memory.swap.current`, 'utf8'),
        readFile(`${dir}/memory.swap.max`, 'utf8'),
      ]);
      const cap = max.trim();
      return {
        used: Number(current.trim()),
        total: cap === 'max' ? null : Number(cap),
      };
    } catch {
      return { used: null, total: null };
    }
  }

  async exec(sandboxId: string, opts: ExecOptions): Promise<ExecResult> {
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const run = await this.runInContainer(container, sandboxId, {
      cmd: ['bash', '-c', opts.command],
      timeoutSeconds: opts.timeoutSeconds,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      workingDir: opts.cwd,
      env: opts.env,
      user: opts.user,
    });
    return {
      exitCode: run.exitCode,
      stdout: run.stdout.text(),
      stderr: run.stderr.text(),
      stdoutTruncated: run.stdout.truncated,
      stderrTruncated: run.stderr.truncated,
    };
  }

  async execStream(
    sandboxId: string,
    opts: ExecStreamOptions,
  ): Promise<ExecStreamHandle> {
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    // The pidfile is the handle's way back to the process: /tmp is the
    // sandbox's own, so a leftover file is the sandbox's own garbage — it
    // is deliberately not removed on kill, or a TERM that the process
    // survives would strand the follow-up KILL.
    const pidfile = `/tmp/.dormice-exec-${randomUUID()}.pid`;
    if (opts.pty) {
      return this.startPtySession(
        container,
        sandboxId,
        pidfile,
        opts,
        opts.pty,
      );
    }
    if (opts.command === undefined) {
      throw new Error('execStream needs a command unless pty is set');
    }
    const started = await this.startInContainer(container, sandboxId, {
      cmd: [
        'bash',
        '-c',
        execStreamWrapper(opts.loginShell ?? false),
        'bash',
        pidfile,
        String(opts.timeoutSeconds),
        opts.command,
      ],
      deadlineSeconds: opts.timeoutSeconds,
      stdout: new CallbackSink(opts.onStdout),
      stderr: new CallbackSink(opts.onStderr),
      stdin: opts.stdin ? 'open' : undefined,
      workingDir: opts.cwd,
      env: opts.env,
      user: opts.user,
    });
    let finished = false;
    const done = started.wait().then((exitCode) => {
      finished = true;
      return { exitCode };
    });
    done.catch(() => {
      finished = true;
    });
    const stdinStream = started.stdinStream;
    return {
      wait: () => done,
      sendStdin: async (data) => {
        if (!stdinStream) {
          throw new Error('process was started without stdin');
        }
        if (stdinStream.writableEnded) {
          throw new Error('stdin is closed');
        }
        await new Promise<void>((resolve, reject) => {
          stdinStream.write(data, (err) => (err ? reject(err) : resolve()));
        });
      },
      closeStdin: async () => {
        if (!stdinStream) {
          throw new Error('process was started without stdin');
        }
        if (stdinStream.writableEnded) {
          throw new Error('stdin is closed');
        }
        await new Promise<void>((resolve) => {
          stdinStream.end(resolve);
        });
      },
      signal: async (sig) => {
        if (finished) {
          throw new Error('process already exited');
        }
        await this.signalProcess(container, sandboxId, pidfile, sig, opts.user);
      },
      resizePty: async () => {
        throw new Error('process has no PTY');
      },
    };
  }

  /**
   * Delivers a signal to an execStream'd process group via its pidfile —
   * as the same user the process runs as: uid 1000 cannot signal a root
   * process group, and root needs no help signaling anyone.
   */
  private async signalProcess(
    container: Docker.Container,
    sandboxId: string,
    pidfile: string,
    sig: 'SIGTERM' | 'SIGKILL',
    user?: string,
  ): Promise<void> {
    const run = await this.runInContainer(container, sandboxId, {
      cmd: ['bash', '-c', SIGNAL_SCRIPT, 'bash', pidfile, sig],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      user,
    });
    if (run.exitCode !== 0) {
      throw new Error(
        `signaling process in ${sandboxId} failed (exit ${run.exitCode}): ${run.stderr.text().trim()}`,
      );
    }
  }

  /**
   * The PTY path: `docker exec` with Tty on — one merged raw byte stream
   * (nothing to demux; stdout and stderr are the same terminal), resize via
   * the engine's own exec resize, input over the same hijacked duplex.
   */
  private async startPtySession(
    container: Docker.Container,
    sandboxId: string,
    pidfile: string,
    opts: ExecStreamOptions,
    size: PtySize,
  ): Promise<ExecStreamHandle> {
    const exec = await deadline(
      container.exec({
        Cmd: ['bash', '-c', PTY_WRAPPER, 'bash', pidfile],
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        WorkingDir: opts.cwd,
        Env: opts.env
          ? Object.entries(opts.env).map(([key, value]) => `${key}=${value}`)
          : undefined,
        // The PTY twin of startInContainer's identity point.
        User: opts.user ?? 'user',
      }),
      VERB_DEADLINE_SECONDS,
      `exec create in ${sandboxId}`,
    );
    // Only the handshake is bounded: a terminal session runs under no
    // in-container deadline (its lifetime is the sandbox's), so the wait for
    // its end has none to add a grace to (waitForEnd). Its readers are
    // bounded where they are — at the client (writeToClient).
    const stream = await deadline(
      exec.start({ hijack: true, stdin: true, Tty: true }),
      VERB_DEADLINE_SECONDS,
      `exec start in ${sandboxId}`,
      (late) => late.destroy(),
    );
    const delivered = pumpRawStream(
      stream,
      new CallbackSink(opts.onStdout),
      new OutputDelivery(this.endProbe(exec)),
    );
    // The engine takes the size only after start — the terminal is born
    // 0x0 otherwise, and a shell that stats it misbehaves.
    await deadline(
      exec.resize({ h: size.rows, w: size.cols }),
      VERB_DEADLINE_SECONDS,
      `exec resize in ${sandboxId}`,
    );
    const finished = this.awaitExitCode(exec, delivered, sandboxId);
    let finishedFlag = false;
    const done = finished.then((exitCode) => {
      finishedFlag = true;
      return { exitCode };
    });
    done.catch(() => {
      finishedFlag = true;
    });
    return {
      wait: () => done,
      sendStdin: async (data) => {
        if (stream.writableEnded) {
          throw new Error('stdin is closed');
        }
        await new Promise<void>((resolve, reject) => {
          stream.write(data, (err) => (err ? reject(err) : resolve()));
        });
      },
      closeStdin: async () => {
        if (stream.writableEnded) {
          throw new Error('stdin is closed');
        }
        await new Promise<void>((resolve) => {
          stream.end(resolve);
        });
      },
      signal: async (sig) => {
        if (finishedFlag) {
          throw new Error('process already exited');
        }
        await this.signalProcess(container, sandboxId, pidfile, sig, opts.user);
      },
      resizePty: async (next) => {
        await deadline(
          exec.resize({ h: next.rows, w: next.cols }),
          VERB_DEADLINE_SECONDS,
          `exec resize in ${sandboxId}`,
        );
      },
    };
  }

  /**
   * Output delivered, exit code out: the completion signal is the pump's
   * promise — every byte handed to its sink — NOT the raw stream's 'end'.
   * The distinction is the whole bug it closes: 'end' fires when the
   * in-container process finishes writing, which for a fast cat against a
   * slow consumer is megabytes before the sink has passed them on; callers
   * acting on wait() then finished responses under the undelivered tail
   * (the silent large-download truncation, Beijing face, 2026-08-08).
   * The engine records the code a beat after the stream ends — the same
   * measured lag as kill vs exited in stop(). Never rejects into the void:
   * callers hold the promise through wait().
   */
  private async awaitExitCode(
    exec: Docker.Exec,
    delivered: Promise<void>,
    sandboxId: string,
  ): Promise<number> {
    await delivered;
    const inspectExec = () =>
      deadline(
        exec.inspect(),
        QUERY_DEADLINE_SECONDS,
        `exec inspect in ${sandboxId}`,
      );
    let info = await inspectExec();
    for (let i = 0; info.Running || info.ExitCode === null; i++) {
      if (i >= 20) {
        throw new Error(
          `exec on ${sandboxId} ended but no exit code was recorded`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      info = await inspectExec();
    }
    return info.ExitCode;
  }

  /**
   * Whether an exec's process has ended — asked by the pump while output
   * waits on its reader (OutputDelivery).
   *
   * Once dockerd has named the exec's pid, the host's process table alone
   * answers. The pid is the shim's runsc-exec, which lives exactly as long
   * as the process in the sandbox (measured 2026-10-01: a `sleep`'s pid was
   * runsc-exec under the container's shim, gone once the sleep ended), and
   * dockerd records an exit only after the shim has reaped it. So no word
   * from dockerd is needed — whose handling of this exit may wait behind
   * another exec's: dockerd handles one container's events one at a time
   * (moby #53614), and several stuck streams in one sandbox would
   * otherwise be let go one after another, each waiting out the one
   * before — and dockerd is not asked every few seconds about every
   * stream with output in flight.
   *
   * Until then dockerd answers: by its record of the exit, by naming the
   * pid, or by its silence (EXEC_END_SILENCE_SECONDS) — the lock an exec
   * inspect waits on is held by the handling of that very exit, the case
   * of a process that ended before it was ever asked about. Any other
   * failure to answer is not known to be an end. A pid the host reuses
   * within a probe period reads as alive, and so does every pid off Linux
   * (hostProcessAlive): such a stream is left to its end bound
   * (waitForEnd) — slow, never wrong. A daemon in a foreign pid namespace
   * reads every pid as gone: each stream behind a slow reader is read
   * TAIL_LIMIT_BYTES ahead, then at its reader's pace — memory, never the
   * stream.
   */
  private endProbe(exec: Docker.Exec): () => Promise<boolean> {
    let pid = 0;
    return async () => {
      if (pid > 0) return !(await hostProcessAlive(pid));
      let timer: NodeJS.Timeout | undefined;
      const silence = new Promise<'silent'>((resolve) => {
        timer = setTimeout(
          () => resolve('silent'),
          EXEC_END_SILENCE_SECONDS * 1000,
        );
      });
      try {
        const info = await Promise.race([
          exec.inspect().catch(() => undefined),
          silence,
        ]);
        if (info === 'silent') return true;
        if (info === undefined) return false;
        if (!info.Running) return true;
        pid = info.Pid;
        return !(await hostProcessAlive(pid));
      } finally {
        clearTimeout(timer);
      }
    };
  }

  /**
   * awaitExitCode, bounded. The process cannot outlive the in-container
   * deadline it runs under, so its end is due EXEC_END_GRACE_SECONDS after
   * that at the latest — the end as dockerd reports it, which dockerd can
   * lose for good (see the constant). Past the bound the stream is
   * destroyed — our side of the attach, and with it anything of ours
   * dockerd was blocked on — nothing more of the output reaches its sinks,
   * and the wait rejects, saying what it found.
   */
  private waitForEnd(
    exec: Docker.Exec,
    stream: Duplex,
    delivered: Promise<void>,
    output: OutputDelivery,
    sandboxId: string,
    deadlineSeconds: number,
  ): Promise<number> {
    const boundSeconds = deadlineSeconds + EXEC_END_GRACE_SECONDS;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const overdue = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void this.overdueEnd(
          exec,
          output.undelivered,
          sandboxId,
          boundSeconds,
        ).then((error) => {
          // The end may have come in while dockerd was being asked.
          if (settled) return;
          stream.destroy();
          output.abort(error);
          reject(error);
        });
      }, boundSeconds * 1000);
      // A bound, never a reason for the process to stay up.
      timer.unref();
    });
    return Promise.race([
      this.awaitExitCode(exec, delivered, sandboxId),
      overdue,
    ]).finally(() => {
      settled = true;
      clearTimeout(timer);
    });
  }

  /**
   * What an overdue end means, found out and said. Output still on its way
   * to a sink is the whole answer: the reader is behind, whatever dockerd
   * would say — so dockerd is not asked, and the answer is not held up by
   * an inspect that may be waiting on that very output (endProbe). The
   * pump's own record, not the sinks': after the process ended, its tail
   * waits in the pump, not in a sink (OutputDelivery). Otherwise the answer
   * is dockerd's record of the exec against the host's view of its
   * process. Logged under the exec's id, the handle `docker exec inspect`
   * and dockerd's goroutine dump answer to.
   */
  private async overdueEnd(
    exec: Docker.Exec,
    delivering: boolean,
    sandboxId: string,
    waitedSeconds: number,
  ): Promise<Error> {
    let found: string;
    if (delivering) {
      found =
        'its output was still being delivered — its reader takes it slower than the deadline allows';
    } else {
      try {
        const info = await deadline(
          exec.inspect(),
          QUERY_DEADLINE_SECONDS,
          `exec inspect in ${sandboxId}`,
        );
        if (!info.Running) {
          found = `dockerd recorded its exit (${info.ExitCode}) but never closed its stream`;
        } else if (await hostProcessAlive(info.Pid)) {
          found = `its process (host pid ${info.Pid}) is still running past its in-container deadline`;
        } else {
          found = `its process (host pid ${info.Pid}) is gone and dockerd never recorded the exit — the container's exec events are stuck behind an exec whose output nobody reads (moby #53614)`;
        }
      } catch (error) {
        found = `dockerd did not answer an inspect of it either (${error instanceof Error ? error.message : String(error)})`;
      }
    }
    this.log(
      `exec ${exec.id} in ${sandboxId} reported no end within ${waitedSeconds}s: ${found}`,
    );
    return new Error(
      `exec in ${sandboxId} reported no end within ${waitedSeconds}s: ${found}`,
    );
  }

  async writeFiles(
    sandboxId: string,
    files: FileToWrite[],
    user?: string,
  ): Promise<void> {
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    // Dormice#18: batch timing — the prepare segment of a cold start lands
    // here and one line per batch tells a slow write from many writes.
    // Dormice#22: the batch used to be N per-file execs, each paying the
    // ~2.5s gVisor exec tax (10 files = 25.5s of pure tax, Case#26); it is
    // one exec now, the whole batch crossing as a single tar stream
    // (buildWriteBatchTar <-> WRITE_BATCH_SCRIPT, one wire format) — the
    // per-file log lines went with the per-file execs, the summary line
    // keeps carrying totalFiles/totalBytes/totalMs.
    const batchStarted = Date.now();
    let written = 0;
    // The script walks the manifest in array order and stops at the
    // first refusal — so the index it reports is exactly the count of
    // files already written, and those stay written: the batch saves
    // round-trips, it is not a transaction, as the protocol documents.
    const paths = files.map((file) => resolveSandboxPath(file.path));
    const guard = aliasGuardActive();
    try {
      const run = await this.runInContainer(container, sandboxId, {
        cmd: ['bash', '-c', writeBatchScript(guard)],
        timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
        outputCap: EXEC_OUTPUT_LIMIT_BYTES,
        stdin: buildWriteBatchTar(files, paths),
        user,
      });
      if (guard && run.exitCode === ALIASED_PATH_EXIT) {
        throw aliasedPath(paths);
      }
      if (run.exitCode !== 0) {
        written = writtenBeforeFailure(run.stdout, files.length);
        throw writeBatchError(
          run.exitCode,
          run.stdout,
          run.stderr.text().trim(),
          paths,
          sandboxId,
        );
      }
      written = files.length;
    } finally {
      // Even a fail-fast batch reports what it got done before the throw.
      this.log(
        `writeFiles ${sandboxId}: ${written}/${files.length} files, ${files
          .slice(0, written)
          .reduce(
            (sum, file) => sum + file.content.length,
            0,
          )} bytes in ${Date.now() - batchStarted}ms`,
      );
    }
  }

  async readFile(
    sandboxId: string,
    path: string,
    user?: string,
  ): Promise<Buffer> {
    const resolved = resolveSandboxPath(path);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const guard = aliasGuardActive();
    const run = await this.runInContainer(container, sandboxId, {
      cmd: [
        'bash',
        '-c',
        guard ? aliasGuarded(READ_FILE_SCRIPT, ['$1'], true) : READ_FILE_SCRIPT,
        'bash',
        resolved,
        String(FILE_SIZE_LIMIT_BYTES),
      ],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: FILE_SIZE_LIMIT_BYTES,
      user,
    });
    if (guard && run.exitCode === ALIASED_PATH_EXIT) {
      throw aliasedPath([resolved]);
    }
    if (run.exitCode === NO_SUCH_FILE_EXIT) {
      throw new FileNotFoundError(`no such file: ${resolved}`);
    }
    if (run.exitCode === NOT_A_FILE_EXIT) {
      throw new NotAFileError(`not a regular file: ${resolved}`);
    }
    if (run.exitCode === PERMISSION_DENIED_EXIT) {
      throw new PermissionDeniedError(cannotReadMessage(resolved));
    }
    if (run.exitCode === TOO_LARGE_EXIT) {
      const size = Number(run.stderr.text().trim());
      throw new FileTooLargeError(
        `file too large: ${resolved} is ${size} bytes, limit ${FILE_SIZE_LIMIT_BYTES}`,
      );
    }
    if (run.exitCode !== 0) {
      throw new Error(
        `reading ${resolved} in ${sandboxId} failed (exit ${run.exitCode}): ${run.stderr.text().trim()}`,
      );
    }
    if (run.stdout.truncated) {
      // The size gate passed but the file grew past the cap before cat
      // finished — rare, but delivering a silently cut file is never right.
      throw new FileTooLargeError(
        `file too large: ${resolved} exceeds limit ${FILE_SIZE_LIMIT_BYTES}`,
      );
    }
    return run.stdout.bytes();
  }

  async readFileStream(
    sandboxId: string,
    path: string,
    onChunk: (chunk: Buffer) => void | Promise<void>,
    user?: string,
    range?: ByteRange,
  ): Promise<void> {
    const resolved = resolveSandboxPath(path);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const stderr = new CappedBuffer(EXEC_OUTPUT_LIMIT_BYTES);
    const started = await this.startInContainer(container, sandboxId, {
      cmd: [
        'timeout',
        '--signal=KILL',
        String(STREAM_FILE_OP_TIMEOUT_SECONDS),
        'bash',
        '-c',
        range ? READ_FILE_RANGE_SCRIPT : READ_FILE_STREAM_SCRIPT,
        'bash',
        resolved,
        ...(range ? [String(range.offset), String(range.length)] : []),
      ],
      deadlineSeconds: STREAM_FILE_OP_TIMEOUT_SECONDS,
      stdout: new CallbackSink(onChunk),
      stderr,
      user,
    });
    const exitCode = await started.wait();
    if (exitCode === NO_SUCH_FILE_EXIT) {
      throw new FileNotFoundError(`no such file: ${resolved}`);
    }
    if (exitCode === NOT_A_FILE_EXIT) {
      throw new NotAFileError(`not a regular file: ${resolved}`);
    }
    if (exitCode === PERMISSION_DENIED_EXIT) {
      throw new PermissionDeniedError(cannotReadMessage(resolved));
    }
    if (exitCode !== 0) {
      throw new Error(
        `reading ${resolved} in ${sandboxId} failed (exit ${exitCode}): ${stderr.text().trim()}`,
      );
    }
  }

  async writeFileStream(
    sandboxId: string,
    path: string,
    content: NodeJS.ReadableStream,
    user?: string,
  ): Promise<void> {
    const resolved = resolveSandboxPath(path);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const run = await this.runInContainer(container, sandboxId, {
      cmd: ['bash', '-c', WRITE_FILE_SCRIPT, 'bash', resolved],
      timeoutSeconds: STREAM_FILE_OP_TIMEOUT_SECONDS,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      stdin: content,
      user,
    });
    if (run.exitCode === NOT_A_FILE_EXIT) {
      throw new NotAFileError(`not a regular file: ${resolved}`);
    }
    if (run.exitCode === PERMISSION_DENIED_EXIT) {
      throw new PermissionDeniedError(cannotWriteMessage(resolved));
    }
    if (run.exitCode !== 0) {
      const message = run.stderr.text().trim();
      if (/no space left/i.test(message)) {
        throw new DiskFullError(`no space left on device: ${resolved}`);
      }
      throw new Error(
        `writing ${resolved} in ${sandboxId} failed (exit ${run.exitCode}): ${message}`,
      );
    }
  }

  async listDir(
    sandboxId: string,
    path: string,
    depth: number,
    user?: string,
  ): Promise<SandboxEntry[]> {
    const resolved = resolveSandboxPath(path);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const guard = aliasGuardActive();
    const run = await this.runInContainer(container, sandboxId, {
      cmd: [
        'bash',
        '-c',
        guard ? aliasGuarded(LIST_DIR_SCRIPT, ['$1']) : LIST_DIR_SCRIPT,
        'bash',
        resolved,
        String(depth),
      ],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: LIST_OUTPUT_LIMIT_BYTES,
      user,
    });
    if (guard && run.exitCode === ALIASED_PATH_EXIT) {
      throw aliasedPath([resolved]);
    }
    if (run.exitCode === NO_SUCH_FILE_EXIT) {
      throw new FileNotFoundError(`no such file: ${resolved}`);
    }
    if (run.exitCode === NOT_A_DIR_EXIT) {
      throw new NotADirectoryError(`not a directory: ${resolved}`);
    }
    if (run.exitCode !== 0) {
      throw new Error(
        `listing ${resolved} in ${sandboxId} failed (exit ${run.exitCode}): ${run.stderr.text().trim()}`,
      );
    }
    if (run.stdout.truncated) {
      // Losing entries silently would make the listing a lie.
      throw new Error(
        `listing ${resolved} in ${sandboxId} exceeded ${LIST_OUTPUT_LIMIT_BYTES} bytes — use a smaller depth`,
      );
    }
    return run.stdout
      .bytes()
      .toString('utf8')
      .split('\0')
      .filter((record) => record.length > 0)
      .map(entryFromFindRecord)
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  async statEntry(
    sandboxId: string,
    path: string,
    user?: string,
  ): Promise<SandboxEntry> {
    const resolved = resolveSandboxPath(path);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const guard = aliasGuardActive();
    const run = await this.runInContainer(container, sandboxId, {
      cmd: [
        'bash',
        '-c',
        guard ? aliasGuarded(STAT_SCRIPT, ['$1']) : STAT_SCRIPT,
        'bash',
        resolved,
      ],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      user,
    });
    if (guard && run.exitCode === ALIASED_PATH_EXIT) {
      throw aliasedPath([resolved]);
    }
    if (run.exitCode === NO_SUCH_FILE_EXIT) {
      throw new FileNotFoundError(`no such file: ${resolved}`);
    }
    if (run.exitCode !== 0) {
      throw new Error(
        `stat ${resolved} in ${sandboxId} failed (exit ${run.exitCode}): ${run.stderr.text().trim()}`,
      );
    }
    return entryFromStatLine(resolved, run.stdout.text());
  }

  async makeDir(
    sandboxId: string,
    path: string,
    user?: string,
  ): Promise<boolean> {
    const resolved = resolveSandboxPath(path);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const guard = aliasGuardActive();
    const run = await this.runInContainer(container, sandboxId, {
      cmd: [
        'bash',
        '-c',
        guard ? aliasGuarded(MAKE_DIR_SCRIPT, ['$1']) : MAKE_DIR_SCRIPT,
        'bash',
        resolved,
      ],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      user,
    });
    if (guard && run.exitCode === ALIASED_PATH_EXIT) {
      throw aliasedPath([resolved]);
    }
    if (run.exitCode === ALREADY_EXISTS_EXIT) {
      return false;
    }
    if (run.exitCode !== 0) {
      throw new Error(
        `mkdir ${resolved} in ${sandboxId} failed (exit ${run.exitCode}): ${run.stderr.text().trim()}`,
      );
    }
    return true;
  }

  async move(
    sandboxId: string,
    from: string,
    to: string,
    user?: string,
  ): Promise<SandboxEntry> {
    const source = resolveSandboxPath(from);
    const destination = resolveSandboxPath(to);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const guard = aliasGuardActive();
    const run = await this.runInContainer(container, sandboxId, {
      cmd: [
        'bash',
        '-c',
        guard ? aliasGuarded(MOVE_SCRIPT, ['$1', '$2']) : MOVE_SCRIPT,
        'bash',
        source,
        destination,
      ],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      user,
    });
    if (guard && run.exitCode === ALIASED_PATH_EXIT) {
      throw aliasedPath([source, destination]);
    }
    if (run.exitCode === NO_SUCH_FILE_EXIT) {
      throw new FileNotFoundError(`no such file: ${source}`);
    }
    if (run.exitCode !== 0) {
      throw new Error(
        `moving ${source} to ${destination} in ${sandboxId} failed (exit ${run.exitCode}): ${run.stderr.text().trim()}`,
      );
    }
    // The closing stat is not part of the claim: the guard passed both
    // paths before the move, and the redo-under-exclusive it could trigger
    // would find the source already gone.
    return withoutAliasGuard(() =>
      this.statEntry(sandboxId, destination, user),
    );
  }

  async remove(sandboxId: string, path: string, user?: string): Promise<void> {
    const resolved = resolveSandboxPath(path);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const guard = aliasGuardActive();
    const run = await this.runInContainer(container, sandboxId, {
      cmd: [
        'bash',
        '-c',
        guard ? aliasGuarded(REMOVE_SCRIPT, ['$1']) : REMOVE_SCRIPT,
        'bash',
        resolved,
      ],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      user,
    });
    if (guard && run.exitCode === ALIASED_PATH_EXIT) {
      throw aliasedPath([resolved]);
    }
    if (run.exitCode === NO_SUCH_FILE_EXIT) {
      throw new FileNotFoundError(`no such file: ${resolved}`);
    }
    if (run.exitCode !== 0) {
      throw new Error(
        `removing ${resolved} in ${sandboxId} failed (exit ${run.exitCode}): ${run.stderr.text().trim()}`,
      );
    }
  }

  async watchDir(
    sandboxId: string,
    opts: WatchDirOptions,
  ): Promise<WatchDirHandle> {
    const resolved = resolveSandboxPath(opts.path);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const pidfile = `/tmp/.dormice-exec-${randomUUID()}.pid`;

    // Readiness ("Watches established.") and events share one pipe
    // (WATCH_SCRIPT), so readiness is always delivered before the first
    // event — and must be: a caller's onEvent may wait on what the caller
    // does once this call returns (the E2B stream's start frame), and this
    // call returns on readiness. With readiness on stderr, dockerd could
    // hand over an event first; the pump then waited on that event, which
    // waited on the start frame, which waited on the readiness line stuck
    // behind the event. The watch never started and its exec's output was
    // never read again (found 2026-09-29, accounting for exec streams the
    // Beijing daemon had stopped reading with no client behind them).
    let lifecycle: WatchProcessLifecycle | undefined;
    let established = false;
    // What inotifywait said before its watches stood up: the failure message.
    let setupText = '';
    let markReady = () => {};
    const ready = new Promise<'ready'>((resolve) => {
      markReady = () => resolve('ready');
    });
    let pending = '';
    const onStdout = async (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      while (true) {
        const eol = pending.indexOf('\n');
        if (eol === -1) return;
        const line = pending.slice(0, eol);
        pending = pending.slice(eol + 1);
        if (!established) {
          if (line.includes('Watches established.')) {
            established = true;
            markReady();
          } else {
            setupText += `${line}\n`;
          }
          continue;
        }
        for (const event of parseInotifyLine(line, resolved)) {
          // Awaited: backpressure travels through to inotifywait's pipe.
          if (lifecycle?.delivering !== false) await opts.onEvent(event);
        }
      }
    };
    // Only the script's own shell can still speak here (a pidfile it could
    // not write), before inotifywait takes over the pipe.
    const stderr = new CappedBuffer(EXEC_OUTPUT_LIMIT_BYTES);

    const started = await this.startInContainer(container, sandboxId, {
      cmd: [
        'bash',
        '-c',
        WATCH_SCRIPT,
        'bash',
        pidfile,
        opts.recursive ? '-r' : '',
        resolved,
      ],
      deadlineSeconds: WATCH_BACKSTOP_SECONDS,
      stdout: new CallbackSink(onStdout),
      stderr,
    });
    const exitInfo = started.wait().then(
      (exitCode) => ({ exitCode, error: undefined as Error | undefined }),
      (error) => ({
        exitCode: -1,
        error: error instanceof Error ? error : new Error(String(error)),
      }),
    );

    const outcome = await Promise.race([ready, exitInfo]);
    if (outcome !== 'ready') {
      // The script spoke through its exit code before the watch stood up.
      if (outcome.exitCode === NO_SUCH_FILE_EXIT) {
        throw new FileNotFoundError(`no such file: ${resolved}`);
      }
      if (outcome.exitCode === NOT_A_DIR_EXIT) {
        throw new NotADirectoryError(`not a directory: ${resolved}`);
      }
      if (outcome.exitCode === 127) {
        throw new Error(
          `inotifywait is not in this sandbox's image — rebuild it from images/Dockerfile (it installs inotify-tools) to enable watch`,
        );
      }
      throw new Error(
        `starting watcher on ${resolved} in ${sandboxId} failed (exit ${outcome.exitCode}): ${`${setupText}${stderr.text()}`.trim()}`,
      );
    }

    lifecycle = new WatchProcessLifecycle({
      exit: exitInfo,
      stopProcess: () =>
        this.signalProcess(container, sandboxId, pidfile, 'SIGKILL'),
      classifyFailedStop: async () => {
        try {
          const { State: state } = await deadline(
            container.inspect(),
            QUERY_DEADLINE_SECONDS,
            `inspect of ${sandboxId}`,
          );
          // A paused watcher still exists and becomes signalable after the
          // next legitimate unfreeze. Only proved death releases ownership.
          return state.Running ? 'retry' : 'terminal';
        } catch (error) {
          if (isDockerApiError(error) && error.statusCode === 404) {
            return 'terminal';
          }
          // Unknown is not gone: retain ownership so a later reap can retry.
          throw error;
        }
      },
      onNaturalEnd: ({ exitCode, error }) => {
        opts.onEnd(
          error ?? new Error(`watcher on ${resolved} exited with ${exitCode}`),
        );
      },
    });

    return { stop: () => lifecycle?.stop() ?? Promise.resolve() };
  }

  /**
   * The buffered face of the exec pipeline: capped sinks, awaited to the
   * end. Every command here runs under an in-container deadline written
   * here — GNU timeout, SIGKILL on expiry, 137: closing the host-side
   * stream cannot kill an in-container process (measured in the
   * predecessor system); only an in-container SIGKILL can. One number for
   * the process's bound and the wait for its end (startInContainer).
   */
  private async runInContainer(
    container: Docker.Container,
    sandboxId: string,
    spec: {
      cmd: string[];
      timeoutSeconds: number;
      outputCap: number;
      stdin?: Buffer | NodeJS.ReadableStream;
      workingDir?: string;
      env?: Record<string, string>;
      user?: string;
    },
  ): Promise<{ exitCode: number; stdout: CappedBuffer; stderr: CappedBuffer }> {
    const stdout = new CappedBuffer(spec.outputCap);
    const stderr = new CappedBuffer(spec.outputCap);
    const started = await this.startInContainer(container, sandboxId, {
      cmd: [
        'timeout',
        '--signal=KILL',
        String(spec.timeoutSeconds),
        ...spec.cmd,
      ],
      deadlineSeconds: spec.timeoutSeconds,
      stdout,
      stderr,
      stdin: spec.stdin,
      workingDir: spec.workingDir,
      env: spec.env,
      user: spec.user,
    });
    return { exitCode: await started.wait(), stdout, stderr };
  }

  /**
   * The one exec pipeline: start, pump into the caller's sinks (delivery-
   * gated while the process runs, the rest read at once after it ended —
   * see OutputDelivery), optionally feed
   * stdin (ending the stream is what delivers EOF to the in-container
   * reader), then — inside the returned wait — wait for full delivery and
   * poll for the exit code: the engine records it a beat after the stream
   * ends, the same measured lag as kill vs exited in stop(). Tty stays off:
   * the multiplexed stream is what the pump can split back into distinct
   * stdout and stderr. Resolving means the command has started; everything
   * after start is the wait's business — bounded by `deadlineSeconds`, the
   * in-container deadline the command runs under (waitForEnd).
   *
   * stdin comes in three shapes: bytes (written and ended — EOF now), a
   * source stream (piped, its end is the EOF), or 'open' — the hijacked
   * duplex is handed back as stdinStream for the caller to write and
   * half-close at will (measured with writeFiles: output keeps flowing
   * after the write side ends).
   */
  private async startInContainer(
    container: Docker.Container,
    sandboxId: string,
    spec: {
      cmd: string[];
      /** The in-container deadline the command runs under — its own `timeout --signal=KILL`. */
      deadlineSeconds: number;
      stdout: Writable;
      stderr: Writable;
      stdin?: Buffer | NodeJS.ReadableStream | 'open';
      workingDir?: string;
      env?: Record<string, string>;
      user?: string;
    },
  ): Promise<{ wait: () => Promise<number>; stdinStream?: Duplex }> {
    const exec = await deadline(
      container.exec({
        Cmd: spec.cmd,
        AttachStdin: spec.stdin !== undefined,
        AttachStdout: true,
        AttachStderr: true,
        WorkingDir: spec.workingDir,
        Env: spec.env
          ? Object.entries(spec.env).map(([key, value]) => `${key}=${value}`)
          : undefined,
        // One of the two physical points where identity is decided (the PTY
        // exec is the other). Root here is root inside gVisor's guest kernel,
        // nothing more.
        User: spec.user ?? 'user',
      }),
      VERB_DEADLINE_SECONDS,
      `exec create in ${sandboxId}`,
    );
    // A start that answers after its deadline still hands back a live
    // attach stream — one nobody here will read, which is what dockerd
    // blocks on (see waitForEnd): it is let go the moment it lands.
    const stream = await deadline(
      exec.start(spec.stdin !== undefined ? { hijack: true, stdin: true } : {}),
      VERB_DEADLINE_SECONDS,
      `exec start in ${sandboxId}`,
      (late) => late.destroy(),
    );
    // Not modem.demuxStream: stock demux has no backpressure, and completion
    // must mean "delivered", not "read" — see pumpMultiplexedStream.
    const output = new OutputDelivery(this.endProbe(exec));
    const delivered = pumpMultiplexedStream(
      stream,
      spec.stdout,
      spec.stderr,
      output,
    );
    if (spec.stdin !== undefined && spec.stdin !== 'open') {
      if (Buffer.isBuffer(spec.stdin)) {
        stream.end(spec.stdin);
      } else {
        // pipe() forwards the source's end as the exec's stdin EOF. A source
        // error would otherwise leave the in-container reader waiting for
        // the timeout wrapper to kill it — destroying the stream surfaces
        // the failure now instead.
        spec.stdin.on('error', (err) => stream.destroy(err));
        spec.stdin.pipe(stream);
      }
    }
    const finished = this.waitForEnd(
      exec,
      stream,
      delivered,
      output,
      sandboxId,
      spec.deadlineSeconds,
    );
    // A failure before anyone calls wait must not crash the daemon as an
    // unhandled rejection; wait() still observes it through the same promise.
    finished.catch(() => {});
    return {
      wait: () => finished,
      stdinStream: spec.stdin === 'open' ? stream : undefined,
    };
  }

  private imagePath(sandboxId: string): string {
    return path.join(this.opts.dataDir, 'disks', `${sandboxId}.img`);
  }

  private mountDir(sandboxId: string): string {
    return path.join(this.opts.dataDir, 'mnt', sandboxId);
  }

  /**
   * Binds that put the OMA working directories on the sandbox's own disk.
   * The container layer under gVisor does not survive a start (measured
   * 2026-09-30), so /workspace and /mnt/session/outputs — where the agent
   * stack installs environments, keeps memory and leaves results — vanished
   * with every rebuild (fork#174). Their backing directories live in the
   * disk root under PERSIST_DIR (a hidden dir of HOME: the disk root *is*
   * HOME, and the disk is the one thing that already follows the sandbox
   * through export, import and destroy).
   *
   * Runs at every launch — birth and rebuild alike — so a sandbox born
   * before this existed gains the directories at its next rebuild (what it
   * had in the old layer was lost by that very rebuild). Only after the
   * disk-root emptiness check of prefillHomeFromImage, which create() runs
   * first. launchContainer runs only while no container exists, so nothing
   * races these checks. Disk content is sandbox-controlled: an entry that
   * is not a real directory (a planted symlink) is never followed or
   * chowned — that mount is skipped with a warning, never a failed birth.
   * Directories made here are chowned to uid 1000 like the disk root;
   * existing ones are left as the sandbox owns them.
   *
   * On an overlay-backed disk the persist directories live in the overlay
   * upper layer (the mountpoint is what the container sees as /home/user,
   * and the merged view shows upper's entries): same contract — hidden
   * directory of HOME, backed by the sandbox's own disk, following it
   * through export, import and destroy.
   */
  private async persistentBinds(sandboxId: string): Promise<string[]> {
    const homeRoot =
      (await this.readHomeOverlayMarker(sandboxId)) === null
        ? this.mountDir(sandboxId)
        : this.overlayUpperDir(sandboxId);
    const root = path.join(homeRoot, PERSIST_DIR);
    const binds: string[] = [];
    try {
      if (!(await this.ensureOwnDir(root))) {
        this.log(
          `${sandboxId}: ${PERSIST_DIR} on the disk is not a directory; /workspace stays in the container layer`,
        );
        return binds;
      }
      for (const { sub, target } of PERSISTED_MOUNTS) {
        const dir = path.join(root, sub);
        if (await this.ensureOwnDir(dir)) {
          binds.push(`${dir}:${target}`);
        } else {
          this.log(
            `${sandboxId}: ${PERSIST_DIR}/${sub} is not a directory; ${target} stays in the container layer`,
          );
        }
      }
    } catch (err) {
      // A seed of durability, never a gate on the birth.
      this.log(
        `${sandboxId}: persistent directories not set up (${
          err instanceof Error ? err.message : String(err)
        })`,
      );
    }
    return binds;
  }

  /** True when `dir` is (now) a real directory; creates and owns it when absent, never follows a symlink. */
  private async ensureOwnDir(dir: string): Promise<boolean> {
    try {
      return (await lstat(dir)).isDirectory();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await mkdir(dir, { mode: 0o755 });
    try {
      await chown(dir, 1000, 1000);
    } catch (err) {
      // Never leave a root-owned directory for the next launch to adopt.
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    return true;
  }

  private async diskExists(sandboxId: string): Promise<boolean> {
    try {
      await access(this.imagePath(sandboxId));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Creates and starts the sandbox's container around its already-mounted
   * disk — the shell half of a sandbox, shared by create() (first birth)
   * and start() (rebuild after the container object was lost). The single
   * point where an image becomes a container.
   */
  private async launchContainer(
    sandboxId: string,
    opts?: ShellOptions,
    trigger: 'create' | 'start' = 'create',
  ): Promise<void> {
    // Dormice#23: the launch segment of a birth (6.3–8.9s on production,
    // 2026-12-05, against ~100ms for image/disk/prefill) had no inner
    // decomposition — one line per step, one summary with totalMs and
    // unattributedMs, also when a step throws. Pure logging: the steps run
    // as they always did, in the same order.
    await new LaunchTimer(this.log, sandboxId, trigger).run((timer) =>
      this.launchSteps(sandboxId, opts, trigger, timer),
    );
  }

  private async launchSteps(
    sandboxId: string,
    opts: ShellOptions | undefined,
    trigger: 'create' | 'start',
    timer: LaunchTimer,
  ): Promise<void> {
    const image = opts?.image ?? this.opts.baseImage();
    // The image first, so a host that lacks it pulls it here rather than
    // failing the birth: one image inspect per birth (a millisecond on the
    // local socket) buys a node that needs no image staged by hand. Slow
    // when it pulls — a first sandbox of a large template waits — and the
    // prefetch (node-config.ts) is what makes that rare.
    await timer.step('image', () => this.ensureImage(image));
    // Dormice#33 review F3 part 2: the declared targets whose source this
    // birth could not prepare, recorded on the shell (UNPREPARED_LABEL).
    let unprepared: string[] = [];
    const hostConfig: ContainerHostConfig = {
      // The security set: gVisor keeps sandbox code off the real
      // kernel, Init reaps zombies, PidsLimit bounds the sandbox's
      // host-side footprint so a fork bomb kills only its own sandbox
      // (under gVisor it is not a guest process count — see
      // config.ts, and applyPidsLimit / convergePidsLimit for how
      // existing shells follow a changed value). The image defaults to uid 1000
      // (user). Deliberately NO
      // no-new-privileges (2026-08-31): it would veto the setuid
      // elevation that passwordless sudo needs (the E2B convention,
      // baked into the base image), and container root was never what
      // that flag defended here — the host kernel (gVisor), the Docker
      // socket (never mounted), the metadata block (host-side
      // DOCKER-USER chain) and the resource caps (this HostConfig)
      // are all out of a container root's reach, and the E2B face
      // already hands root out via user:'root'. The gVisor half of
      // the same decision is runsc's --allow-suid, registered by
      // install.sh — without it the sentry ignores SUID bits and sudo
      // stays dead no matter what this HostConfig says.
      Runtime: this.opts.containerRuntime ?? 'runsc',
      Init: true,
      NanoCpus: Math.round((opts?.cpus ?? this.opts.resources().cpus) * 1e9),
      Memory: Math.round(
        (opts?.memoryGb ?? this.opts.resources().memoryGb) * 1024 ** 3,
      ),
      PidsLimit: this.opts.pidsLimit(),
      // The container layer's cap (ROOTFS_LIMIT_GB has why): the one
      // resource of a shell that lives on the host's root disk.
      Annotations: {
        [OVERLAY_ANNOTATION]: `root:self,size=${ROOTFS_LIMIT_GB}g`,
      },
      // The home mount and the persist directories (host-side lstat/mkdir/
      // chown on the loop-mounted disk) — the binds the shell is born with.
      // Kept inside the literal, after the CPU/memory/PID reads above: the
      // live limits are read before the binds' awaits, as they always were,
      // so a config change landing mid-binds cannot reach this birth.
      Binds: await timer.step('binds', async () => [
        `${await this.activeHomeMount(sandboxId)}:/home/user`,
        ...(await this.persistentBinds(sandboxId)),
        // Dormice#33: the declared mounts, appended — no declaration, no
        // entry, the two lines above byte-for-byte what they were (P5).
        ...(await declaredBinds(sandboxId, opts?.mounts, {
          dataDir: this.opts.dataDir,
          homeRoot: () => this.homeRootOf(sandboxId),
          ensureOwnDir: (dir) => this.ensureOwnDir(dir),
          log: this.log,
          maxEntries: this.opts.mountMaxEntries,
        }).then((d) => {
          unprepared = d.unprepared;
          return d.binds;
        })),
      ]),
      // Life and death belong to the daemon's state machine; Docker
      // must not resurrect anything on its own.
      RestartPolicy: { Name: 'no' },
    };
    let container: Docker.Container;
    try {
      // dockerd alone: the container object and its rootfs layer. runsc is
      // not invoked until the start below.
      container = await timer.step('container_create', () =>
        deadline(
          this.docker.createContainer({
            name: containerName(sandboxId),
            Image: image,
            Cmd: ['sleep', 'infinity'],
            Labels: {
              [SANDBOX_LABEL]: sandboxId,
              ...declaredLabels(opts?.mounts, unprepared),
            },
            HostConfig: hostConfig,
          }),
          VERB_DEADLINE_SECONDS,
          `create of ${sandboxId}`,
        ),
      );
    } catch (err) {
      // Name collision race between our inspect and createContainer.
      if (isDockerApiError(err) && err.statusCode === 409) {
        throw new Error(`container ${sandboxId} already exists`);
      }
      // ensureImage just saw the image; a 404 here is an image removed in
      // the milliseconds between (an operator's prune). Named — dockerode's
      // own 404 would otherwise leak out as this API's "sandbox not found"
      // status — and the retry pulls it again.
      if (isDockerApiError(err) && err.statusCode === 404) {
        throw new Error(
          `image ${image} vanished from this host between the check and the container's creation — retry`,
        );
      }
      throw err;
    }
    // containerd-shim → `runsc create` (gofer + sentry boot, bind and
    // rootfs-overlay mounts) → `runsc start`: the runtime's whole share.
    await timer.step('container_start', () =>
      deadline(
        container.start(),
        VERB_DEADLINE_SECONDS,
        `start of ${sandboxId}`,
      ),
    );
    this.logSessionMounts(
      sandboxId,
      {
        id: container.id,
        runtime: hostConfig.Runtime,
        binds: hostConfig.Binds,
      },
      trigger,
    );
    await timer.step('oom_group', () =>
      this.setOomGroup(container.id, sandboxId),
    );
  }

  private logSessionMounts(
    sandboxId: string,
    shell: Pick<Inspected, 'id' | 'runtime' | 'binds'>,
    trigger: 'create' | 'start' | 'unpause',
  ): void {
    if (shell.runtime !== 'runsc') return;
    // runsc exposes Docker bind mounts as gofer filesystems named 9p.
    // Docker supplies the backing directory at launch and in its existing
    // inspect reply at wake. Unpause resumes the same mount namespace.
    for (const bind of shell.binds ?? []) {
      const [backingDir, mountPath, mode] = bind.split(':');
      if (!backingDir || !mountPath) continue;
      // Dormice#33: declared binds (/mnt/l0/*, /mnt/session/sessions) are
      // named as such, with their mode; the stock lines stay as they were.
      const declared = isDeclaredTarget(mountPath);
      if (!declared && !mountPath.startsWith('/mnt/session/')) continue;
      this.log(trigger === 'start' ? 'sandbox.remount' : 'sandbox.mount', {
        sandboxId,
        containerId: shell.id,
        trigger,
        mountState: trigger === 'unpause' ? 'retained' : 'mounted',
        filesystem: '9p',
        mountPath,
        backingDir,
        source: declared ? 'declared_bind' : 'docker_bind',
        ...(declared ? { mode: mode === 'ro' ? 'ro' : 'rw' } : {}),
      });
    }
  }

  /**
   * Kill the whole sandbox as a unit when the memory cgroup OOMs, not one
   * process at a time. Under gVisor the cgroup holds only the sentry, the
   * gofer and the systrap stubs — all essential — so a single-process OOM
   * kill (the cgroup-v2 default, memory.oom.group=0) still fells the box,
   * but not at once: measured 2026-09-09, the sentry's own thread group
   * lingers in state S for hundreds of milliseconds after the kill while
   * Docker still reports the container running. A consumer that re-acquires
   * on its stream's EOF meets a corpse that reads alive (init not yet a
   * zombie, and — if the shim's OOM relay is starved — no OOMKilled flag
   * either). oom.group=1 makes the kill atomic: the sentry goes to Z within
   * ~10ms, so exitOf's liveness check is a dependable death signal even
   * when State.OOMKilled never arrives. Best effort and cgroup-v2 only:
   * a host without the knob loses this sharpening, not correctness.
   */
  private async setOomGroup(
    containerId: string,
    sandboxId: string,
  ): Promise<void> {
    try {
      await writeFile(`${this.scopeDir(containerId)}/memory.oom.group`, '1');
    } catch (err) {
      this.log(
        `memory.oom.group not set for ${sandboxId} (a whole-box OOM kill stays best-effort): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * The sandbox disk: a sparse file (promises diskSizeGb, occupies what is
   * actually written — the physical basis of overselling) formatted as ext4
   * and loop-mounted. Benchmarked 2026-07-08: worst-case tax ≈ 0.
   */
  private async provisionDisk(
    sandboxId: string,
    diskGb?: number,
  ): Promise<void> {
    const img = this.imagePath(sandboxId);
    const mnt = this.mountDir(sandboxId);
    await mkdir(path.dirname(img), { recursive: true });
    await mkdir(mnt, { recursive: true });
    const file = await open(img, 'w');
    try {
      await file.truncate(
        Math.round((diskGb ?? this.opts.resources().diskSizeGb) * 1024 ** 3),
      );
    } finally {
      await file.close();
    }
    // -F: the target is a regular file, not a block device — skip the
    // interactive "proceed anyway?" prompt no one is there to answer.
    await execa('mkfs.ext4', ['-q', '-F', img]);
    await execa('mount', ['-o', 'loop,discard', img, mnt]);
    // Born fully owned by the in-container user (uid 1000): the fs root and
    // mkfs's lost+found — root:0700 otherwise, which uid-1000 file plumbing
    // cannot descend into (find at depth ≥ 2 exits 1). Only safe at birth;
    // once a sandbox has run, disk content is sandbox-controlled and the
    // host must not touch it (ensureMounted deliberately never chowns).
    await chown(mnt, 1000, 1000);
    await chown(path.join(mnt, 'lost+found'), 1000, 1000);
  }

  /** Idempotent: mounts the sandbox disk unless it already is mounted. */
  private async ensureMounted(sandboxId: string): Promise<void> {
    const mnt = this.mountDir(sandboxId);
    await mkdir(mnt, { recursive: true });
    const check = await execa('mountpoint', ['-q', mnt], { reject: false });
    if (check.exitCode !== 0) {
      await execa('mount', [
        '-o',
        'loop,discard',
        this.imagePath(sandboxId),
        mnt,
      ]);
    }
  }

  private async teardownDisk(sandboxId: string): Promise<void> {
    const img = this.imagePath(sandboxId);
    const mnt = this.mountDir(sandboxId);
    const overlayMnt = this.overlayMountDir(sandboxId);
    assertInside(this.opts.dataDir, img);
    assertInside(this.opts.dataDir, mnt);
    assertInside(this.opts.dataDir, overlayMnt);
    // The home overlay first: its upper/work live on the ext4 disk, so an
    // overlay still mounted would make the ext4 umount below read as busy.
    // Both umounts may fail because nothing is mounted (post-reboot
    // shape); that is fine — the goal is only that rm below removes plain
    // dirs, and the increment layer goes with the image it lives on.
    await execa('umount', [overlayMnt], { reject: false });
    const overlayMounted = await execa('mountpoint', ['-q', overlayMnt], {
      reject: false,
    });
    if (overlayMounted.exitCode === 0) {
      throw new Error(`disk busy: ${overlayMnt} still mounted`);
    }
    // Unmount may fail because nothing is mounted (e.g. after a reboot);
    // that is fine — the goal is only that rm below removes a plain dir.
    await execa('umount', [mnt], { reject: false });
    // A mount that survived umount is busy (live processes under mnt), a
    // different beast: deleting the img under it would orphan the loop's
    // backing file as deleted-open and leak the space until the holder
    // exits. Keep the image intact and say so — the caller can retry once
    // the holder is gone.
    const mounted = await execa('mountpoint', ['-q', mnt], { reject: false });
    if (mounted.exitCode === 0) {
      throw new Error(`disk busy: ${mnt} still mounted`);
    }
    // Detach the loop device explicitly instead of trusting the umount
    // path's utab cleanup (older util-linux / raw umount flows don't get
    // it). Idempotent: no association is the normal post-umount state.
    const loop = await execa('losetup', ['-j', img], { reject: false });
    if (loop.exitCode === 0) {
      const device = loop.stdout.trim().split('\n')[0]?.split(':')[0];
      if (device) {
        await execa('losetup', ['-d', device], { reject: false });
      }
    }
    await rm(img, { force: true });
    await rm(mnt, { recursive: true, force: true });
    // The mountpoint dir itself: kernel memory held the mount, this dir is
    // the plain leftover (session delta died with the img above).
    await rm(overlayMnt, { recursive: true, force: true });
    // Dormice#33: the private mount sources are sandbox state kept off the
    // disk (cache semantics, design §2.1) — they go with it.
    await removePrivateMounts({
      dataDir: this.opts.dataDir,
      sandboxId,
      log: this.log,
    });
  }

  /**
   * Looks the sandbox's container up by name. Returns the container id
   * (needed for cgroup paths, which want the full id, not the name),
   * Docker's raw status and the shell's CPU allowance (metrics reports it
   * per sandbox), or null if no such container exists.
   */
  private async inspect(sandboxId: string): Promise<Inspected | null> {
    try {
      const info = await deadline(
        this.docker.getContainer(containerName(sandboxId)).inspect(),
        QUERY_DEADLINE_SECONDS,
        `inspect of ${sandboxId}`,
      );
      return {
        id: info.Id,
        status: info.State.Status,
        runtime: info.HostConfig?.Runtime,
        binds: info.HostConfig?.Binds,
        nanoCpus: info.HostConfig?.NanoCpus ?? 0,
        pidsLimit: info.HostConfig?.PidsLimit ?? 0,
        exitCode: info.State.ExitCode,
        oomKilled: info.State.OOMKilled,
        finishedAt: info.State.FinishedAt,
        pid: info.State.Pid,
      };
    } catch (err) {
      if (isDockerApiError(err) && err.statusCode === 404) return null;
      throw err;
    }
  }

  /**
   * Verifies the container is in the state the operation needs and hands
   * the inspection back, throwing the same message the fake throws — the
   * two implementations must be indistinguishable to callers, and the
   * contract tests hold them to it.
   */
  private async expectState(
    sandboxId: string,
    wanted: ContainerState,
  ): Promise<Inspected> {
    const found = await this.inspect(sandboxId);
    const actual =
      found === null ? undefined : containerStateFromDocker(found.status);
    if (found === null || actual !== wanted) {
      throw new Error(
        `container ${sandboxId} is ${actual ?? 'absent'}, expected ${wanted}`,
      );
    }
    return found;
  }

  /**
   * Squeezes the paused container's memory out to swap — the second half of
   * freezing, what makes idle actually free.
   *
   * The number-one trap (measured 2026-07-07, kernel 6.8): writing more than
   * is actually reclaimable makes the kernel retry-scan for minutes with the
   * writer stuck unkillable. Two safety nets, both mandatory: write the
   * observed memory.current value (never a blind large number), and write
   * from a subprocess with a SIGKILL timeout — Node's own fs.writeFile would
   * wedge a thread-pool thread that nothing can kill. Hitting the timeout is
   * expected, not an error: the bulk is squeezed out within seconds and the
   * tail was never reclaimable to begin with.
   */
  private async reclaimMemory(containerId: string): Promise<void> {
    const dir = this.scopeDir(containerId);
    try {
      await access(dir);
    } catch {
      this.log(`cgroup dir missing, skipping memory reclaim: ${dir}`);
      return;
    }
    const current = Number(
      (await readFile(`${dir}/memory.current`, 'utf8')).trim(),
    );
    if (!Number.isFinite(current) || current < 16 * 1024 * 1024) {
      return; // Less than 16MB is not worth squeezing.
    }
    try {
      await execa('sh', ['-c', `echo ${current} > ${dir}/memory.reclaim`], {
        timeout: this.opts.reclaimTimeoutSeconds * 1000,
        killSignal: 'SIGKILL',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`memory.reclaim cut short (expected): ${msg}`);
    }
    try {
      const after = Number(
        (await readFile(`${dir}/memory.current`, 'utf8')).trim(),
      );
      this.log(
        `reclaimed: ${(current / 1024 ** 2).toFixed(1)}MiB -> ${(after / 1024 ** 2).toFixed(1)}MiB`,
      );
    } catch {
      // Only a log line; unreadable is fine.
    }
  }
}
