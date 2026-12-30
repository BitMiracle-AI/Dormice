import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  access,
  chown,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  type Duplex,
  Readable,
  finished as streamFinished,
  type Writable,
} from 'node:stream';
import {
  EXEC_END_GRACE_SECONDS,
  EXEC_OUTPUT_LIMIT_BYTES,
  FILE_SIZE_LIMIT_BYTES,
  ROOTFS_LIMIT_GB,
  resolveSandboxPath,
} from '@dormice/shared';
import Docker from 'dockerode';
import { execa } from 'execa';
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
  ALREADY_EXISTS_EXIT,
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
  PTY_WRAPPER,
  parseInotifyLine,
  READ_FILE_RANGE_SCRIPT,
  READ_FILE_SCRIPT,
  READ_FILE_STREAM_SCRIPT,
  REMOVE_SCRIPT,
  SIGNAL_SCRIPT,
  STAT_SCRIPT,
  STREAM_FILE_IDLE_SECONDS,
  TOO_LARGE_EXIT,
  WATCH_BACKSTOP_SECONDS,
  WATCH_LINE_LIMIT_CHARS,
  WATCH_SCRIPT,
  WRITE_FILE_SCRIPT,
} from './docker-scripts';
import {
  CallbackSink,
  CappedBuffer,
  OutputDelivery,
  pumpMultiplexedStream,
  pumpRawStream,
} from './docker-streams';
import {
  type ByteRange,
  ContainerNotMeasurableError,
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
  type ImportDiskOptions,
  NotADirectoryError,
  NotAFileError,
  type PidsConvergence,
  type PtySize,
  type SandboxEntry,
  type SandboxMetrics,
  type SandboxResources,
  type ShellExit,
  type ShellLimits,
  type ShellOptions,
  type WatchDirHandle,
  type WatchDirOptions,
} from './executor';
import { readOnlyMounts } from './mounts';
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
   * The operator's read-only mount file (DORMICE_MOUNTS_FILE; mounts.ts
   * has the rules and why). Read at each birth — a new entry or a swapped
   * bundle link reaches the next shell without a daemon restart, and the
   * shells already born keep the binds they were born with. Undefined:
   * none configured, and a shell's binds are exactly what they always
   * were.
   */
  mountsFile?: string;
  log?: (msg: string) => void;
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

/** The cap a shell's overlay annotation names, bytes; null when it names none (a shell born before the cap). */
export function rootfsBytesOf(annotation: string | undefined): number | null {
  const size = annotation?.match(/(?:^|,)size=(\d+)g(?:,|$)/);
  return size ? Number(size[1]) * 1024 ** 3 : null;
}

/**
 * Whether an image reference names its registry — Docker's own rule: the
 * first path component is a host when it contains a dot or a colon, or is
 * `localhost`. `docker.io/library/python:3.12` and `ghcr.io/x/y` do; the
 * fleet's own `dormice-base:20260831` and `clawsgo_20260808_base:20260907`
 * do not (a bare reference; its colon is the tag's).
 */
export function namesRegistry(image: string): boolean {
  const slash = image.indexOf('/');
  if (slash === -1) return false;
  const first = image.slice(0, slash);
  return first.includes('.') || first.includes(':') || first === 'localhost';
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
  networks: Docker.ContainerInspectInfo['NetworkSettings']['Networks'];
  status: string;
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
 * The real executor: Docker + gVisor for isolation, one loopback-mounted
 * sparse image per sandbox for disk quota. Linux-only and needs root (mount,
 * cgroup writes); everything else in the daemon keeps running against
 * FakeExecutor, which this class must behave identically to — both pass the
 * same contract test suite, including error messages.
 */
export class DockerExecutor implements Executor {
  private readonly docker: Docker;
  private readonly opts: DockerExecutorOptions;
  private readonly log: (msg: string) => void;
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
      throw new Error(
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
          this.docker.modem.followProgress(
            stream,
            (err: Error | null, lines: Array<{ error?: string }> | null) => {
              // A pull that fails once it has begun fails inside the
              // stream: dockerd has answered 200 by then, and says so in
              // a line of its own — which is no error to the modem. Read
              // as a success, its cause (a full disk, a layer the
              // registry lost) was nowhere: a pull through the fleet
              // registry went on to the tag below and failed there with
              // a bare "no such image", and one from a named registry
              // was logged "pulled" and failed at the container's
              // creation, as an image that had vanished (found by
              // review, 2026-11-17).
              const failed = err?.message ?? lines?.find((l) => l.error)?.error;
              if (failed === undefined) resolve();
              else reject(new Error(failed));
            },
          );
        }),
        PULL_DEADLINE_SECONDS,
        `pull of ${source}`,
      );
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(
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
    if ((await this.inspect(sandboxId)) !== null) {
      throw new Error(`container ${sandboxId} already exists`);
    }
    // The image before the disk: a pull can take minutes (a large
    // template, up to PULL_DEADLINE_SECONDS), and a disk with neither a
    // container nor a row is what the runtime reconciler removes as an
    // orphan on its second pass — under a birth still waiting on its
    // pull. A pull that fails then leaves nothing behind either.
    await this.ensureImage(opts?.image ?? this.opts.baseImage());
    await this.provisionDisk(sandboxId, opts?.diskGb);
    let shell: Docker.Container | undefined;
    try {
      shell = await this.createShell(sandboxId, opts);
      await this.startShell(sandboxId, shell);
    } catch (error) {
      // Only this call's new shell and disk belong to the failed birth.
      // A name collision must never remove the container that won the race.
      if (shell) {
        await deadline(
          shell.remove({ force: true }),
          VERB_DEADLINE_SECONDS,
          `remove failed shell of ${sandboxId}`,
        );
      }
      await this.teardownDisk(sandboxId);
      throw error;
    }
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
      // The container object is gone — a routine `docker container prune`
      // eats exited containers — but the disk survives, and the disk is the
      // sandbox's data. Rebuild the replaceable shell around it.
      if (!(await this.diskExists(sandboxId))) {
        throw new Error(`disk ${sandboxId} is absent, cannot start`);
      }
      await this.ensureMounted(sandboxId);
      const shell = await this.createShell(sandboxId, opts);
      await this.startShell(sandboxId, shell);
      return;
    }
    const actual = containerStateFromDocker(found.status);
    if (actual !== 'stopped') {
      throw new Error(`container ${sandboxId} is ${actual}, expected stopped`);
    }
    // Loop mounts live in kernel memory and are gone after a host reboot,
    // while the image file and the stopped container survive on disk.
    await this.ensureMounted(sandboxId);
    // Before start: on an exited container the update rewrites HostConfig
    // and the new cap is what the container starts under.
    await this.convergeAtWake(found, sandboxId, 'before start');
    await deadline(
      this.docker.getContainer(found.id).start(),
      VERB_DEADLINE_SECONDS,
      `start of ${sandboxId}`,
    );
    // A fresh cgroup every start: the knob does not survive the exit.
    await this.setOomGroup(found.id, sandboxId);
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
    await this.takeContainerDown(found);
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
    // tree has to be mounted to be read.
    await this.ensureMounted(sandboxId);
    // The mounted tree, not the raw image: the container is dead, so the
    // tree is quiescent, and importDisk provisioning a fresh disk is what
    // lets the restored sandbox follow the current size configuration.
    // tar does not follow symlinks, so a link planted by the sandbox is
    // archived as a link, never chased by the root-running daemon.
    //
    // --sparse, because a file's holes are not the disk's to pay for and
    // must not become the archive's: without it tar reads every hole as
    // zeros and the restore writes them back as real blocks. A sparse file
    // larger than the disk — `truncate -s 1G` on a 256 MiB one, any VM
    // image or preallocated download — archived without a word and then
    // failed every restore with "No space left on device", the sandbox
    // gone for good; and the zeros are read and compressed at about
    // 300 MiB/s, so one free 15 TiB file would hold the serial archive
    // phase, and with it all cooling on the node, for hours (measured
    // 2026-11-18 on a loopback ext4 disk, GNU tar 1.35: 16 GiB of holes
    // 54 s without the flag, 0.1 s with it).
    // The flag tells holes by SEEK_HOLE and the restore recreates them; it
    // takes a file with no blocks at all for all hole, which ext4 never
    // reports of a file holding data — blocks of a write still in memory
    // are counted (measured the same day, files archived unsynced).
    // Archives made before the flag restore as before: only a sandbox
    // whose archive already holds more zeros than its disk stays lost.
    //
    // --numeric-owner, here and at the import: the owners in this tree are
    // the sandbox's — numbers its image gives names to — and the names
    // this host's passwd happens to have for the same numbers are nothing
    // of the sandbox's. tar records the host's name beside each number
    // and, unpacking as root, goes by the name wherever the host knows it:
    // an archive unpacked on a host where that name is another number — a
    // node replaced, an archive restored on another node — came back with
    // every file owned by someone else, the sandbox's own home not its
    // user's to write (measured on GNU tar 1.35, 2026-11-20). The import's
    // half covers the archives made before the flag.
    await execa('tar', [
      '--sparse',
      '--numeric-owner',
      '-I',
      'zstd -T0',
      '-cf',
      destPath,
      '-C',
      this.mountDir(sandboxId),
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
      // A failed host read must reject extraction and reach disk cleanup.
      // Count bytes on the same stream tar reads so it also sees the error.
      async function* archiveBytes() {
        let consumed = 0;
        for await (const chunk of createReadStream(srcPath)) {
          consumed += chunk.length;
          onProgress?.(size > 0 ? consumed / size : 1);
          yield chunk;
        }
      }
      // -p as root restores the recorded owners — uid-1000 files stay
      // uid 1000 (measured in the predecessor system) — by number, never
      // by this host's name for it (exportDisk has why).
      await execa(
        'tar',
        [
          '--numeric-owner',
          '-I',
          'zstd',
          '-xpf',
          '-',
          '-C',
          this.mountDir(sandboxId),
        ],
        { input: Readable.from(archiveBytes(), { objectMode: false }) },
      );
      onProgress?.(1);
    } catch (err) {
      // Leave no half-disk behind the verb's own failure.
      await this.teardownDisk(sandboxId);
      throw err;
    }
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
    const { networks } = await this.expectState(sandboxId, 'running');
    // The bridge address: icc:false only blocks container-to-container
    // traffic, host-to-container stays open (measured on the test machine).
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
      // string createShell wrote, not a resolved digest.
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
      // HostConfig echoes exactly what createShell wrote — integer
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
      throw new ContainerNotMeasurableError(
        `container ${sandboxId} is ${actual ?? 'absent'}, expected running or paused`,
      );
    }
    // stream:false makes the engine take two samples a beat apart so the
    // CPU delta below has a denominator; one reading costs about a second.
    const stats = await deadline(
      this.docker.getContainer(found.id).stats({ stream: false }),
      QUERY_DEADLINE_SECONDS,
      `stats of ${sandboxId}`,
    ).catch((error: unknown) => {
      if (isDockerApiError(error) && error.statusCode === 404) {
        throw new ContainerNotMeasurableError(
          `container ${sandboxId} vanished during stats`,
        );
      }
      throw error;
    });
    const cpuDelta =
      (stats.cpu_stats?.cpu_usage?.total_usage ?? 0) -
      (stats.precpu_stats?.cpu_usage?.total_usage ?? 0);
    const systemDelta =
      (stats.cpu_stats?.system_cpu_usage ?? 0) -
      (stats.precpu_stats?.system_cpu_usage ?? 0);
    const resources = this.opts.resources();
    // The shell's own allowance, read from what createShell wrote —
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
        // The home, as startInContainer has it.
        WorkingDir: opts.cwd ?? '/home/user',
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
    // Its failure is wait()'s to tell, once there is a handle to wait on;
    // until then — and for good, when the resize below fails — it must
    // not be a rejection nobody handles, which ends the daemon.
    delivered.catch(() => {});
    // The engine takes the size only after start — the terminal is born
    // 0x0 otherwise, and a shell that stats it misbehaves. A terminal that
    // cannot be sized is not handed over, and its stream is let go: the
    // daemon keeps nothing of it. The shell may live on in the sandbox —
    // closing the host side of an exec kills nothing in the container —
    // until the sandbox next stops.
    try {
      await deadline(
        exec.resize({ h: size.rows, w: size.cols }),
        VERB_DEADLINE_SECONDS,
        `exec resize in ${sandboxId}`,
      );
    } catch (err) {
      stream.destroy();
      throw err;
    }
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
    // In array order, failing fast — the batch saves round-trips, it is not
    // a transaction; earlier files stay written, as the protocol documents.
    for (const file of files) {
      const path = resolveSandboxPath(file.path, user);
      const run = await this.runInContainer(container, sandboxId, {
        cmd: ['bash', '-c', WRITE_FILE_SCRIPT, 'bash', path],
        timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
        outputCap: EXEC_OUTPUT_LIMIT_BYTES,
        stdin: file.content,
        user,
      });
      this.checkWriteResult(sandboxId, path, run.exitCode, run.stderr);
    }
  }

  async readFile(
    sandboxId: string,
    path: string,
    user?: string,
  ): Promise<Buffer> {
    const resolved = resolveSandboxPath(path, user);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const run = await this.runInContainer(container, sandboxId, {
      cmd: [
        'bash',
        '-c',
        READ_FILE_SCRIPT,
        'bash',
        resolved,
        String(FILE_SIZE_LIMIT_BYTES),
      ],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: FILE_SIZE_LIMIT_BYTES,
      user,
    });
    if (run.exitCode === NO_SUCH_FILE_EXIT) {
      throw new FileNotFoundError(`no such file: ${resolved}`);
    }
    if (run.exitCode === NOT_A_FILE_EXIT) {
      throw new NotAFileError(`not a regular file: ${resolved}`);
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
    const resolved = resolveSandboxPath(path, user);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const stderr = new CappedBuffer(EXEC_OUTPUT_LIMIT_BYTES);
    const started = await this.startInContainer(container, sandboxId, {
      cmd: [
        'bash',
        '-c',
        range ? READ_FILE_RANGE_SCRIPT : READ_FILE_STREAM_SCRIPT,
        'bash',
        resolved,
        ...(range ? [String(range.offset), String(range.length)] : []),
      ],
      deadlineSeconds: null,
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
    const resolved = resolveSandboxPath(path, user);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const stderr = new CappedBuffer(EXEC_OUTPUT_LIMIT_BYTES);
    const started = await this.startInContainer(container, sandboxId, {
      cmd: ['bash', '-c', WRITE_FILE_SCRIPT, 'bash', resolved],
      deadlineSeconds: null,
      stdout: new CappedBuffer(0),
      stderr,
      stdin: content,
      user,
    });
    this.checkWriteResult(sandboxId, resolved, await started.wait(), stderr);
  }

  private checkWriteResult(
    sandboxId: string,
    resolved: string,
    exitCode: number,
    stderr: CappedBuffer,
  ): void {
    if (exitCode === NOT_A_FILE_EXIT) {
      throw new NotAFileError(`not a regular file: ${resolved}`);
    }
    if (exitCode !== 0) {
      const message = stderr.text().trim();
      if (/no space left/i.test(message)) {
        throw new DiskFullError(`no space left on device: ${resolved}`);
      }
      throw new Error(
        `writing ${resolved} in ${sandboxId} failed (exit ${exitCode}): ${message}`,
      );
    }
  }

  async listDir(
    sandboxId: string,
    path: string,
    depth: number,
    user?: string,
  ): Promise<SandboxEntry[]> {
    const resolved = resolveSandboxPath(path, user);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const run = await this.runInContainer(container, sandboxId, {
      cmd: ['bash', '-c', LIST_DIR_SCRIPT, 'bash', resolved, String(depth)],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: LIST_OUTPUT_LIMIT_BYTES,
      user,
    });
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
    // Two strings an entry: its record, then its link text
    // (LIST_DIR_SCRIPT).
    const parts = run.stdout.bytes().toString('utf8').split('\0');
    const entries: SandboxEntry[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      entries.push(entryFromFindRecord(parts[i] as string, parts[i + 1]));
    }
    return entries.sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
  }

  async statEntry(
    sandboxId: string,
    path: string,
    user?: string,
  ): Promise<SandboxEntry> {
    const resolved = resolveSandboxPath(path, user);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const run = await this.runInContainer(container, sandboxId, {
      cmd: ['bash', '-c', STAT_SCRIPT, 'bash', resolved],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      user,
    });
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
    const resolved = resolveSandboxPath(path, user);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const run = await this.runInContainer(container, sandboxId, {
      cmd: ['bash', '-c', MAKE_DIR_SCRIPT, 'bash', resolved],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      user,
    });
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
    const source = resolveSandboxPath(from, user);
    const destination = resolveSandboxPath(to, user);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const run = await this.runInContainer(container, sandboxId, {
      cmd: ['bash', '-c', MOVE_SCRIPT, 'bash', source, destination],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      user,
    });
    if (run.exitCode === NO_SUCH_FILE_EXIT) {
      throw new FileNotFoundError(`no such file: ${source}`);
    }
    if (run.exitCode !== 0) {
      throw new Error(
        `moving ${source} to ${destination} in ${sandboxId} failed (exit ${run.exitCode}): ${run.stderr.text().trim()}`,
      );
    }
    return this.statEntry(sandboxId, destination, user);
  }

  async remove(sandboxId: string, path: string, user?: string): Promise<void> {
    const resolved = resolveSandboxPath(path, user);
    const { id: containerId } = await this.expectState(sandboxId, 'running');
    const container = this.docker.getContainer(containerId);
    const run = await this.runInContainer(container, sandboxId, {
      cmd: ['bash', '-c', REMOVE_SCRIPT, 'bash', resolved],
      timeoutSeconds: FILE_OP_TIMEOUT_SECONDS,
      outputCap: EXEC_OUTPUT_LIMIT_BYTES,
      user,
    });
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
    const resolved = resolveSandboxPath(opts.path, opts.user);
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
        // The program printing here is the sandbox's own file, and what it
        // prints is kept until a line ends, or until the watch stands
        // (WATCH_LINE_LIMIT_CHARS has what keeping all of it cost). The
        // throw ends the pump, and with it the reading.
        if (
          (eol === -1 ? pending.length : eol) > WATCH_LINE_LIMIT_CHARS ||
          setupText.length > WATCH_LINE_LIMIT_CHARS
        ) {
          pending = '';
          throw new Error(
            `the watcher on ${resolved} printed more than ${WATCH_LINE_LIMIT_CHARS} characters ${
              established ? 'without ending a line' : 'before its watches stood'
            } — not inotifywait's output`,
          );
        }
        if (eol === -1) return;
        const line = pending.slice(0, eol);
        pending = pending.slice(eol + 1);
        if (!established) {
          if (line.includes('Watches established.')) {
            established = true;
            setupText = '';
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
      user: opts.user,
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
      // A watcher whose stream broke has no exit code to report: what
      // broke it is the reason.
      throw new Error(
        `starting watcher on ${resolved} in ${sandboxId} failed (${
          outcome.error?.message ?? `exit ${outcome.exitCode}`
        }): ${`${setupText}${stderr.text()}`.trim().slice(0, 2048)}`,
      );
    }

    lifecycle = new WatchProcessLifecycle({
      exit: exitInfo,
      stopProcess: () =>
        this.signalProcess(container, sandboxId, pidfile, 'SIGKILL', opts.user),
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
   * after start is the wait's business. Commands have an in-container
   * deadline. Streaming files have no fixed duration, only an idle limit.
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
      /** Seconds for a bounded command. Streaming file transfers use an idle clock. */
      deadlineSeconds: number | null;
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
        // A command given no directory runs in the home — the sandbox's
        // disk, and the base relative file paths resolve against
        // (resolveSandboxPath). Left to the engine it was the image's
        // WORKDIR: the same place on the stock image, and wherever a
        // template's Dockerfile last pointed it on any other — a command
        // there wrote its relative paths into the container layer, gone
        // at the shell's next birth, where the file verbs then looked for
        // them in the home (measured on a plain container, 2026-11-20).
        WorkingDir: spec.workingDir ?? '/home/user',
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
    let idle: NodeJS.Timeout | undefined;
    const progress = () => idle?.refresh();
    const output = new OutputDelivery(
      this.endProbe(exec),
      spec.deadlineSeconds === null ? progress : undefined,
    );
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
        // pipe() forwards the source's end as the exec's stdin EOF, and
        // only its end. Any other fate of the source is the exec's too —
        // an error, or a close without an end and with no error at all,
        // which is how an upload its client abandoned mid-part ended
        // under @fastify/multipart 10.0.0 (it destroyed the part's stream
        // bare; 10.1.9 destroys it with the request's error): left to
        // pipe(), the in-container reader then waited out its deadline,
        // an hour for an upload, the sandbox held awake under it (Hong
        // Kong, since 2026-09-07: one to twelve a day; on a test machine,
        // 2026-11-18: the writer still there 40 s after the cut).
        // stream.finished says so whenever the fate was met, before this
        // line too — a body that was not the gzip it claimed fails while
        // the exec is still being made, where a listener attached now
        // would never hear of it. Destroying the stream surfaces the
        // failure at once.
        streamFinished(spec.stdin, (err) => {
          if (err) stream.destroy(err);
        });
        spec.stdin.pipe(stream);
      }
    }
    let finished: Promise<number>;
    if (spec.deadlineSeconds === null) {
      // A large transfer can take hours. Count incoming upload bytes and
      // delivered download chunks, including a buffered tail after exit.
      const source =
        spec.stdin && spec.stdin !== 'open' && !Buffer.isBuffer(spec.stdin)
          ? spec.stdin
          : undefined;
      const stalled = new Promise<never>((_, reject) => {
        idle = setTimeout(() => {
          const error = new Error(
            `file transfer in ${sandboxId} made no progress for ${STREAM_FILE_IDLE_SECONDS}s`,
          );
          stream.destroy();
          output.abort(error);
          reject(error);
        }, STREAM_FILE_IDLE_SECONDS * 1000);
        idle.unref();
      });
      source?.on('data', progress);
      finished = Promise.race([
        this.awaitExitCode(exec, delivered, sandboxId),
        stalled,
      ]).finally(() => {
        clearTimeout(idle);
        idle = undefined;
        source?.off('data', progress);
      });
    } else {
      finished = this.waitForEnd(
        exec,
        stream,
        delivered,
        output,
        sandboxId,
        spec.deadlineSeconds,
      );
    }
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

  private async diskExists(sandboxId: string): Promise<boolean> {
    try {
      await access(this.imagePath(sandboxId));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Creates the sandbox's container around its already-mounted
   * disk — the shell half of a sandbox, shared by create() (first birth)
   * and start() (rebuild after the container object was lost). The single
   * point where an image becomes a container.
   */
  private async createShell(
    sandboxId: string,
    opts?: ShellOptions,
  ): Promise<Docker.Container> {
    const image = opts?.image ?? this.opts.baseImage();
    // The operator's read-only mounts, resolved at each birth (mounts.ts
    // has the rules): a broken mounts file fails the birth by name, and
    // each source's symlinks are followed now — a bundle `current` link
    // swapped from v1 to v2 reaches the shells born after the swap only.
    // They ride HostConfig.Binds as `:ro`: the kernel's read-only, which
    // even container root cannot undo.
    const mounts = this.opts.mountsFile
      ? await readOnlyMounts(this.opts.mountsFile)
      : [];
    // The image first, so a host that lacks it pulls it here rather than
    // failing the birth: one image inspect per birth (a millisecond on the
    // local socket) buys a node that needs no image staged by hand. Slow
    // when it pulls — a first sandbox of a large template waits — and the
    // prefetch (node-config.ts) is what makes that rare.
    await this.ensureImage(image);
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
      Runtime: 'runsc',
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
      Binds: [
        `${this.mountDir(sandboxId)}:/home/user`,
        ...mounts.map((mount) => `${mount.source}:${mount.target}:ro`),
      ],
      // Life and death belong to the daemon's state machine; Docker
      // must not resurrect anything on its own.
      RestartPolicy: { Name: 'no' },
    };
    try {
      return await deadline(
        this.docker.createContainer({
          name: containerName(sandboxId),
          Image: image,
          Cmd: ['sleep', 'infinity'],
          Labels: { [SANDBOX_LABEL]: sandboxId },
          HostConfig: hostConfig,
        }),
        VERB_DEADLINE_SECONDS,
        `create of ${sandboxId}`,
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
  }

  private async startShell(
    sandboxId: string,
    container: Docker.Container,
  ): Promise<void> {
    await deadline(
      container.start(),
      VERB_DEADLINE_SECONDS,
      `start of ${sandboxId}`,
    );
    await this.setOomGroup(container.id, sandboxId);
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
    const file = await open(img, 'wx');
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
    // Each inside its own directory, not merely under dataDir: the id comes
    // off a file name (listDisks), and the ids "" and "." — a stray file
    // named `.img` or `..img` beside the disks — make the mount point
    // `mnt/` itself, the parent of every sandbox's mount: the rm below
    // then went through each mounted disk as root (staged on a temp
    // directory, 2026-11-20: the startup reconcile took both sandboxes'
    // files with the stray).
    assertInside(path.join(this.opts.dataDir, 'disks'), img);
    assertInside(path.join(this.opts.dataDir, 'mnt'), mnt);
    // Unmount may fail because nothing is mounted (e.g. after a reboot);
    // that is fine — the goal is only that rm below removes a plain dir.
    await execa('umount', [mnt], { reject: false });
    await rm(img, { force: true });
    await rm(mnt, { recursive: true, force: true });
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
        networks: info.NetworkSettings?.Networks ?? {},
        status: info.State.Status,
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
