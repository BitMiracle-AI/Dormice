import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/**
 * `dor doctor` answers one question: can this host run the Dormice daemon?
 *
 * Every check below encodes a fact measured on a real machine (the pit
 * list), not a hypothesis. Two disciplines:
 *
 * - Read-only. Doctor names the fix but never applies it — a checker that
 *   quietly mutates the system is the "silent self-healing" the design
 *   rules forbid. Fixing is install.sh's job.
 * - Effective values over config files. The lesson: some clouds ship
 *   vm.swappiness=0 in their own sysctl.d file, so "our config file
 *   exists" proves nothing. Wherever the live value is readable, read it.
 */

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Everything a check may touch, injected so tests can fake a whole host.
 * Same discipline as FakeExecutor: the fake is the permanent test double,
 * the real machine is the final judge.
 */
export interface DoctorContext {
  platform: string;
  nodeVersion: string;
  uid: number | undefined;
  env: Record<string, string | undefined>;
  run(
    cmd: string,
    args: string[],
    opts?: { timeoutMs?: number },
  ): Promise<RunResult>;
  /** undefined when the file is missing or unreadable. */
  readTextFile(path: string): Promise<string | undefined>;
}

export function realDoctorContext(): DoctorContext {
  return {
    platform: process.platform,
    nodeVersion: process.version,
    uid: process.getuid?.(),
    env: process.env,
    run: (cmd, args, opts) =>
      new Promise((resolve) => {
        execFile(
          cmd,
          args,
          // SIGKILL on timeout: a hung dockerd must not hang doctor too.
          {
            timeout: opts?.timeoutMs ?? 10_000,
            killSignal: 'SIGKILL',
            maxBuffer: 1024 * 1024,
          },
          (error, stdout, stderr) => {
            resolve({
              ok: error === null,
              stdout,
              stderr: stderr || (error ? error.message : ''),
            });
          },
        );
      }),
    readTextFile: async (path) => {
      try {
        return await readFile(path, 'utf8');
      } catch {
        return undefined;
      }
    },
  };
}

export type CheckStatus = 'pass' | 'fail' | 'warn' | 'skip';

export interface CheckResult {
  status: CheckStatus;
  detail: string;
  fix?: string;
}

interface DoctorCheck {
  id: string;
  title: string;
  /** Checks that must pass first; otherwise this one is skipped. */
  needs?: string[];
  /** Starts a real container — skipped by --quick. */
  probe?: boolean;
  run(ctx: DoctorContext): Promise<CheckResult>;
}

const pass = (detail: string): CheckResult => ({ status: 'pass', detail });
const fail = (detail: string, fix?: string): CheckResult => ({
  status: 'fail',
  detail,
  fix,
});
const warn = (detail: string, fix?: string): CheckResult => ({
  status: 'warn',
  detail,
  fix,
});
const skip = (detail: string): CheckResult => ({ status: 'skip', detail });

const DAEMON_JSON = '/etc/docker/daemon.json';
const RULES_V4 = '/etc/iptables/rules.v4';
const FIREWALL_UNIT = '/etc/systemd/system/dormice-metadata-firewall.service';
const METADATA_IP = '100.100.100.200';
const METADATA_RANGE = '169.254.0.0/16';
const SYSCTL_FILE = '/etc/sysctl.d/99-dormice.conf';
// Mirrors the daemon's default (packages/server/src/config.ts
// DORMICE_MOUNTS_FILE) and the resolution in executor/mounts.ts by hand —
// the published CLI cannot import the private server package. The daemon
// re-reads the file at every sandbox birth and binds each entry `:ro`; a
// missing file means no mounts are configured.
const MOUNTS_FILE_DEFAULT = '/etc/dormice/mounts.json';
const NEEDRESTART_CONF = '/etc/needrestart/conf.d/99-dormice.conf';
const CONTAINERD_DROPIN =
  '/etc/systemd/system/containerd.service.d/10-dormice-timeout.conf';
// Floor, mirrored from install.sh's sysctl block: each running sandbox's
// shim needs one inotify instance to watch its cgroup for OOM events, and
// that watch is how Docker's State.OOMKilled gets set at all. The distro
// default of 128 is exhausted by a few hundred sandboxes, and then OOMs are
// silently misrecorded as plain exits.
const INOTIFY_INSTANCES_FLOOR = 8192;
// Not on PATH; same probe as install.sh — /usr/lib first, then /lib for
// hosts without a merged /usr.
const SYSTEMD_SYSCTL_PATHS = [
  '/usr/lib/systemd/systemd-sysctl',
  '/lib/systemd/systemd-sysctl',
];

/**
 * The file whose value for `key` wins when `content` is replayed in
 * order — last setter wins. `systemd-sysctl --cat-config` opens each file
 * with a `# /path` marker: a comment that IS a path and nothing else; a
 * comment merely starting with `# /` (the stock sysctl.conf header is one)
 * is skipped like any other. Plain /etc/sysctl.conf content carries no
 * markers, so callers name it via `initialFile`. Kept in sync by hand with
 * the awk program in deploy/install.sh.
 */
function sysctlBootWinner(
  content: string,
  key: string,
  initialFile = 'unknown',
): { file: string; value: string } | undefined {
  let file = initialFile;
  let winner: { file: string; value: string } | undefined;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (/^# \/\S+$/.test(line)) {
      file = line.slice(2);
      continue;
    }
    if (/^\s*[#;]/.test(line)) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line
      .slice(0, eq)
      .replace(/\s+/g, '')
      .replace(/^-/, '')
      .replaceAll('/', '.');
    if (k === key) winner = { file, value: line.slice(eq + 1).trim() };
  }
  return winner;
}

/**
 * Two replays can overwrite a sysctl after install.sh sets it:
 * systemd-sysctl at boot (a global sort across the sysctl.d dirs), and
 * procps `sysctl --system`, which reads /etc/sysctl.conf LAST — even
 * without the Debian 99-sysctl.conf symlink. Both must end with the wanted
 * value. Judged by value, not file: an operator file that sets the same
 * value is agreement, not a conflict.
 */
async function sysctlReplayVerdict(
  ctx: DoctorContext,
  key: string,
  want: string,
): Promise<
  | { kind: 'unreadable' }
  | { kind: 'conflict'; file: string; value: string; order: 'boot' | 'procps' }
  | { kind: 'agrees'; file?: string }
> {
  let catConfig: string | undefined;
  for (const path of SYSTEMD_SYSCTL_PATHS) {
    const res = await ctx.run(path, ['--cat-config']);
    if (res.ok) {
      catConfig = res.stdout;
      break;
    }
  }
  if (catConfig === undefined) return { kind: 'unreadable' };
  const boot = sysctlBootWinner(catConfig, key);
  if (boot !== undefined && boot.value !== want) {
    return { kind: 'conflict', ...boot, order: 'boot' };
  }
  const conf = await ctx.readTextFile('/etc/sysctl.conf');
  const last =
    conf === undefined
      ? undefined
      : sysctlBootWinner(conf, key, '/etc/sysctl.conf');
  if (last !== undefined && last.value !== want) {
    return { kind: 'conflict', ...last, order: 'procps' };
  }
  return { kind: 'agrees', file: boot?.file };
}

async function daemonJson(
  ctx: DoctorContext,
): Promise<Record<string, unknown> | undefined> {
  const text = await ctx.readTextFile(DAEMON_JSON);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const baseImage = (ctx: DoctorContext) => ctx.env.DORMICE_BASE_IMAGE;

const CHECKS: DoctorCheck[] = [
  {
    id: 'os-linux',
    title: 'operating system',
    run: async (ctx) =>
      ctx.platform === 'linux'
        ? pass('Linux')
        : fail(
            `the daemon needs Linux (loop mounts, cgroups, gVisor) — found "${ctx.platform}"`,
          ),
  },
  {
    id: 'node-version',
    title: 'Node.js version',
    run: async (ctx) => {
      const major = Number(ctx.nodeVersion.replace(/^v/, '').split('.')[0]);
      return major >= 22
        ? pass(`${ctx.nodeVersion} (>= 22)`)
        : fail(`${ctx.nodeVersion} is below the required Node 22`);
    },
  },
  {
    id: 'root',
    title: 'running as root',
    needs: ['os-linux'],
    run: async (ctx) =>
      ctx.uid === 0
        ? pass('uid 0')
        : fail(
            `running as uid ${ctx.uid ?? 'unknown'} — loop mounts, mkfs and cgroup writes need root`,
            'run doctor and the daemon as root',
          ),
  },
  {
    id: 'cgroup-v2',
    title: 'cgroup v2 memory controller',
    needs: ['os-linux'],
    run: async (ctx) => {
      const controllers = await ctx.readTextFile(
        '/sys/fs/cgroup/cgroup.controllers',
      );
      if (controllers === undefined) {
        return fail(
          'cgroup v2 unified hierarchy is not mounted — freezing needs memory.reclaim, a cgroup v2 file',
          'boot with systemd.unified_cgroup_hierarchy=1 (default on Ubuntu 22.04+)',
        );
      }
      return controllers.includes('memory')
        ? pass('memory controller available')
        : fail('cgroup v2 is mounted but the memory controller is missing');
    },
  },
  {
    id: 'docker-daemon',
    title: 'Docker daemon',
    needs: ['os-linux'],
    run: async (ctx) => {
      const res = await ctx.run('docker', [
        'version',
        '--format',
        '{{.Server.Version}}',
      ]);
      return res.ok
        ? pass(`server ${res.stdout.trim()}`)
        : fail(
            `dockerd is unreachable: ${res.stderr.trim()}`,
            'install Docker and start dockerd (https://docs.docker.com/engine/install/)',
          );
    },
  },
  {
    id: 'gvisor-runtime',
    title: 'gVisor runtime (runsc)',
    needs: ['docker-daemon'],
    run: async (ctx) => {
      const res = await ctx.run('docker', [
        'info',
        '--format',
        '{{json .Runtimes}}',
      ]);
      if (!res.ok) return fail(`docker info failed: ${res.stderr.trim()}`);
      return res.stdout.includes('"runsc"')
        ? pass('runsc registered as a Docker runtime')
        : fail(
            'runsc is not a registered Docker runtime — sandboxes would share the host kernel',
            'install gVisor, then `runsc install` and restart docker (https://gvisor.dev/docs/user_guide/install/)',
          );
    },
  },
  {
    id: 'gvisor-allow-suid',
    title: 'gVisor allows setuid (sudo)',
    needs: ['gvisor-runtime'],
    run: async (ctx) => {
      const config = await daemonJson(ctx);
      const runsc = (
        config?.runtimes as
          | Record<string, { runtimeArgs?: string[] }>
          | undefined
      )?.runsc;
      return runsc?.runtimeArgs?.includes('--allow-suid')
        ? pass('runsc runs with --allow-suid')
        : warn(
            'runsc runs without --allow-suid, so SUID bits are ignored — sandboxes work, but sudo inside them fails',
            `re-run deploy/install.sh (it verifies runsc supports the flag first), or on gVisor release-20250813+ add "--allow-suid" to runtimes.runsc.runtimeArgs in ${DAEMON_JSON} and restart docker`,
          );
    },
  },
  {
    id: 'icc-disabled',
    title: 'inter-container traffic off',
    needs: ['os-linux'],
    run: async (ctx) => {
      const config = await daemonJson(ctx);
      if (config === undefined) {
        return fail(
          `${DAEMON_JSON} is missing or not valid JSON — Docker defaults to icc: true, so one sandbox can scan another`,
          `set "icc": false in ${DAEMON_JSON} and restart docker`,
        );
      }
      return config.icc === false
        ? pass(`"icc": false in ${DAEMON_JSON}`)
        : fail(
            `"icc" is not false in ${DAEMON_JSON} — one sandbox can scan another`,
            `set "icc": false in ${DAEMON_JSON} and restart docker`,
          );
    },
  },
  {
    id: 'log-rotation',
    title: 'container log rotation',
    needs: ['os-linux'],
    run: async (ctx) => {
      const config = await daemonJson(ctx);
      const logOpts = config?.['log-opts'] as
        | Record<string, unknown>
        | undefined;
      // The "local" driver rotates by default; json-file needs max-size.
      if (config?.['log-driver'] === 'local' || logOpts?.['max-size']) {
        return pass(
          logOpts?.['max-size']
            ? `max-size ${logOpts['max-size']}`
            : 'log-driver "local" rotates by default',
        );
      }
      return fail(
        'container stdout logs grow without bound — a long-lived sandbox fills the disk over months',
        `set "log-driver": "json-file", "log-opts": {"max-size": "10m", "max-file": "3"} in ${DAEMON_JSON} and restart docker`,
      );
    },
  },
  {
    id: 'host-policy',
    title: 'host policy (package upgrades never restart the fleet)',
    needs: ['os-linux'],
    run: async (ctx) => {
      // install.sh writes all three (2026-12-25 Beijing: unattended-upgrades
      // -> needrestart restarted containerd, whose restart exceeded the
      // default 90-second start timeout and left the gateway answering 503
      // for two hours forty-five minutes). Read-only: doctor names what is
      // missing and points at the installer.
      const missing: string[] = [];
      const needrestart = await ctx.readTextFile(NEEDRESTART_CONF);
      if (
        needrestart === undefined ||
        !needrestart.includes('qr(^dormice)') ||
        !needrestart.includes('qr(^containerd)') ||
        !needrestart.includes('qr(^docker)')
      ) {
        missing.push(
          `${NEEDRESTART_CONF} does not exclude dormice, containerd and docker from needrestart`,
        );
      }
      const holds = await ctx.run('apt-mark', ['showhold']);
      const held = new Set(
        holds.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== ''),
      );
      const unheld = ['containerd.io', 'docker-ce', 'docker-ce-cli'].filter(
        (pkg) => !held.has(pkg),
      );
      if (unheld.length > 0) {
        missing.push(
          `${unheld.join(', ')} not held by apt-mark — an apt upgrade would restart the container runtime`,
        );
      }
      const dropin = await ctx.readTextFile(CONTAINERD_DROPIN);
      if (dropin === undefined || !dropin.includes('TimeoutStartSec=600')) {
        missing.push(
          `${CONTAINERD_DROPIN} is missing — containerd keeps the 90 s default start timeout`,
        );
      }
      if (missing.length === 0) {
        return pass(
          'needrestart excludes the fleet units, the Docker packages are held, containerd start timeout 600 s',
        );
      }
      return fail(
        missing.join('; '),
        're-run deploy/install.sh — it writes the needrestart exclusion, the apt holds and the containerd drop-in',
      );
    },
  },
  {
    id: 'swap',
    title: 'swap present',
    needs: ['os-linux'],
    run: async (ctx) => {
      const meminfo = (await ctx.readTextFile('/proc/meminfo')) ?? '';
      const kb = Number(/^SwapTotal:\s*(\d+) kB/m.exec(meminfo)?.[1] ?? 0);
      return kb > 0
        ? pass(`${(kb / 1024 / 1024).toFixed(1)} GiB`)
        : fail(
            'no swap — freezing has nowhere to push sandbox memory (measured: 0 bytes reclaimed without it)',
            "fallocate -l 16G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile, then add '/swapfile none swap sw 0 0' to /etc/fstab",
          );
    },
  },
  {
    id: 'swappiness',
    title: 'vm.swappiness = 100',
    needs: ['os-linux'],
    run: async (ctx) => {
      // The live value first, on purpose: some clouds ship swappiness=0 in
      // their own sysctl.d file, so a config file existing proves nothing.
      const raw = await ctx.readTextFile('/proc/sys/vm/swappiness');
      const value = raw?.trim();
      if (value === undefined)
        return fail('cannot read /proc/sys/vm/swappiness');
      if (value !== '100') {
        return fail(
          `effective value is ${value} — below 100 the kernel refuses to swap gVisor's shmem-held sandbox memory (measured at 60: 0 bytes reclaimed)`,
          `re-run install.sh — it persists 100 in ${SYSCTL_FILE}, applies it scoped, and verifies nothing later in the sysctl boot order overrides it`,
        );
      }
      const verdict = await sysctlReplayVerdict(ctx, 'vm.swappiness', '100');
      if (verdict.kind === 'conflict') {
        return warn(
          verdict.order === 'boot'
            ? `100 now, but ${verdict.file} sets ${verdict.value} at boot — after the next reboot, freezing reclaims nothing`
            : `100 now, but ${verdict.file} sets ${verdict.value} — procps sysctl --system applies that file last, so the next config replay drops it and freezing reclaims nothing`,
          `drop vm.swappiness from ${verdict.file}, or re-run install.sh and let it verify the boot order`,
        );
      }
      // An unreadable boot config still passes here, unlike ip_forward:
      // nothing masks swappiness drift — a boot config saying otherwise
      // surfaces in this live value after the next reboot.
      return pass('100 (effective value)');
    },
  },
  {
    id: 'ip-forward',
    title: 'net.ipv4.ip_forward = 1',
    needs: ['os-linux'],
    run: async (ctx) => {
      const raw = await ctx.readTextFile('/proc/sys/net/ipv4/ip_forward');
      const value = raw?.trim();
      if (value === undefined)
        return fail('cannot read /proc/sys/net/ipv4/ip_forward');
      if (value !== '1') {
        return fail(
          `effective value is ${value} — bridge networking is off, every sandbox is cut from the network right now`,
          `re-run install.sh — it persists 1 in ${SYSCTL_FILE}, applies it, and verifies the sysctl boot order`,
        );
      }
      // 1 now proves little: dockerd flips it on at every daemon start. The
      // hazard is a boot config that says 0 — the next config replay (some
      // other installer's `sysctl --system`) re-applies it and cuts sandbox
      // networking until dockerd restarts. Unlike swappiness, whose drift
      // surfaces in the effective value after a reboot, this one can stay
      // masked forever — so this check alone reads the boot config in both
      // orders that can replay it, and an unreadable boot config is a
      // warn, not a pass: the live value cannot expose this hazard.
      const verdict = await sysctlReplayVerdict(
        ctx,
        'net.ipv4.ip_forward',
        '1',
      );
      if (verdict.kind === 'unreadable') {
        return warn(
          `1 now, but the boot config cannot be verified — systemd-sysctl --cat-config failed at both ${SYSTEMD_SYSCTL_PATHS.join(' and ')}; a boot config saying 0 stays masked by dockerd until the next sysctl replay cuts every sandbox's networking`,
        );
      }
      if (verdict.kind === 'conflict') {
        return warn(
          verdict.order === 'boot'
            ? `1 now, but ${verdict.file} sets ${verdict.value} at boot — the next sysctl config replay cuts every sandbox's networking`
            : `1 now, but ${verdict.file} sets ${verdict.value} — procps sysctl --system applies that file last, so the next config replay cuts every sandbox's networking`,
          `drop net.ipv4.ip_forward from ${verdict.file}, or re-run install.sh and let it verify the boot order`,
        );
      }
      return pass(
        verdict.file === undefined
          ? '1 (effective value; no boot config sets it — dockerd re-enables it at every start)'
          : `1 (effective value, persisted by ${verdict.file})`,
      );
    },
  },
  {
    id: 'inotify-instances',
    title: `fs.inotify.max_user_instances ≥ ${INOTIFY_INSTANCES_FLOOR}`,
    needs: ['os-linux'],
    run: async (ctx) => {
      // Each running sandbox's containerd shim opens one inotify instance to
      // watch its cgroup for OOM events — the mechanism that sets Docker's
      // State.OOMKilled, the only kernel OOM verdict that survives the
      // container's death. Once the limit is exhausted, new shims fail that
      // watch silently ("failed to create inotify fd: too many open files")
      // and every OOM on them is misrecorded as a plain exit. A floor, not
      // an exact match: more is only better, and sandboxes cannot consume
      // host instances (gVisor virtualizes their inotify in the sentry).
      const raw = await ctx.readTextFile(
        '/proc/sys/fs/inotify/max_user_instances',
      );
      const value = Number(raw?.trim());
      if (!Number.isFinite(value))
        return fail('cannot read /proc/sys/fs/inotify/max_user_instances');
      if (value < INOTIFY_INSTANCES_FLOOR) {
        return fail(
          `effective value is ${value} — a host running more than that many sandboxes runs out of OOM watchers, and their OOM kills are silently recorded as plain exits`,
          `re-run install.sh — it persists ${INOTIFY_INSTANCES_FLOOR} in ${SYSCTL_FILE}, applies it, and verifies the sysctl boot order`,
        );
      }
      return pass(`${value} (effective value)`);
    },
  },
  {
    id: 'metadata-firewall',
    title: 'cloud metadata firewall',
    needs: ['root', 'docker-daemon'],
    run: async (ctx) => {
      const res = await ctx.run('iptables', ['-S', 'DOCKER-USER']);
      if (!res.ok) {
        return fail(`cannot read the DOCKER-USER chain: ${res.stderr.trim()}`);
      }
      const dropped = (needle: string) =>
        res.stdout
          .split('\n')
          .some(
            (line) => line.includes(`-d ${needle}`) && line.includes('-j DROP'),
          );
      const missing = [
        !dropped(METADATA_RANGE) && METADATA_RANGE,
        !dropped(METADATA_IP) && !dropped(`${METADATA_IP}/32`) && METADATA_IP,
      ].filter(Boolean);
      return missing.length === 0
        ? pass(`DROP rules for ${METADATA_RANGE} and ${METADATA_IP}`)
        : fail(
            `no DROP rule for ${missing.join(' or ')} — a sandbox can steal cloud credentials from the metadata service`,
            `iptables -I DOCKER-USER -d ${METADATA_RANGE} -j DROP && iptables -I DOCKER-USER -d ${METADATA_IP} -j DROP`,
          );
    },
  },
  {
    id: 'metadata-persisted',
    title: 'firewall rules persisted',
    needs: ['metadata-firewall'],
    run: async (ctx) => {
      const enabled = await ctx.run('systemctl', [
        'is-enabled',
        'dormice-metadata-firewall',
      ]);
      // Exit 0 alone is not the fact we need: is-enabled also exits 0 for
      // enabled-runtime, static, alias and generated — states that do not
      // start this unit at the next boot. Only the word "enabled" does.
      if (enabled.stdout.trim() === 'enabled') {
        const unitText = await ctx.readTextFile(FIREWALL_UNIT);
        const missingTargets = [METADATA_RANGE, METADATA_IP].filter(
          (target) => !unitText?.includes(target),
        );
        if (unitText === undefined) {
          return warn(
            `the unit is enabled but ${FIREWALL_UNIT} is missing or unreadable — what it re-adds at boot cannot be verified`,
            're-run install.sh (it rewrites the dormice-metadata-firewall systemd unit)',
          );
        }
        if (missingTargets.length > 0) {
          return warn(
            `the unit is enabled but ${FIREWALL_UNIT} does not drop ${missingTargets.join(' or ')} — the next boot re-adds an incomplete firewall`,
            're-run install.sh (it rewrites the dormice-metadata-firewall systemd unit)',
          );
        }
        // A failed last run means the boot-time insert path is broken —
        // the rules present now came from install time, not from the unit.
        const active = await ctx.run('systemctl', [
          'is-active',
          'dormice-metadata-firewall',
        ]);
        if (!active.ok) {
          return warn(
            'the unit is enabled but its last run failed — the next boot may come up without the rules',
            're-run install.sh (`journalctl -u dormice-metadata-firewall` has why the run failed)',
          );
        }
        return pass(
          'dormice-metadata-firewall.service re-adds the rules after docker starts',
        );
      }
      // Pre-unit installs persisted via iptables-persistent — still real
      // persistence, not drift to repair.
      const rules = await ctx.readTextFile(RULES_V4);
      if (rules?.includes(METADATA_IP) && rules.includes('169.254')) {
        return pass(`both rules in ${RULES_V4} (iptables-persistent)`);
      }
      if (enabled.ok) {
        return warn(
          `systemctl calls the unit "${enabled.stdout.trim()}", not "enabled" — that state does not re-add the rules at the next boot`,
          're-run install.sh (it enables the dormice-metadata-firewall systemd unit)',
        );
      }
      return warn(
        'the DROP rules live only in memory — a reboot silently drops them',
        're-run install.sh (it writes the dormice-metadata-firewall systemd unit)',
      );
    },
  },
  {
    id: 'api-token',
    title: 'DORMICE_API_TOKEN',
    run: async (ctx) => {
      const token = ctx.env.DORMICE_API_TOKEN;
      if (token === undefined || token === '') {
        return warn(
          'not set in this shell — the daemon refuses to start without it',
          'export DORMICE_API_TOKEN=$(openssl rand -hex 32)',
        );
      }
      return token.length >= 32
        ? pass(`set (${token.length} characters)`)
        : fail(
            `set but only ${token.length} characters — the daemon requires at least 32`,
            'export DORMICE_API_TOKEN=$(openssl rand -hex 32)',
          );
    },
  },
  {
    id: 's3-config',
    title: 'S3 archive configuration',
    run: async (ctx) => {
      // The S3 variables are the gateway's first-boot seeds now (the
      // fleet's settings live in the gateway's table, edited from the
      // console; a node takes them from its check-in). Doctor stays an
      // offline preflight (env, files, commands — never a process), so it
      // reports on the seed in the environment it was given — the
      // gateway's env file on the machine that runs the gateway — and
      // points at the console for the value in force.
      const wanted = [
        'DORMICE_S3_ENDPOINT',
        'DORMICE_S3_BUCKET',
        'DORMICE_S3_ACCESS_KEY_ID',
        'DORMICE_S3_SECRET_ACCESS_KEY',
      ];
      const missing = wanted.filter((name) => !ctx.env[name]);
      if (missing.length === wanted.length) {
        return skip(
          "DORMICE_S3_* not set in this environment — no first-boot seed for the gateway; archiving can be switched on from the console settings at any time (a node never reads these: they are the gateway's)",
        );
      }
      if (missing.length > 0) {
        // The daemon's config schema refuses this too; naming it here saves
        // one failed boot.
        return fail(
          `partial S3 set: ${missing.join(', ')} missing — the gateway refuses a half-configured seed`,
          'set all four DORMICE_S3_* variables (endpoint, bucket, key id, secret) in the gateway env, or none',
        );
      }
      return pass(
        "all four DORMICE_S3_* variables set — the gateway's first-boot seed; once it has started, its settings table (console settings) rules",
      );
    },
  },
  {
    id: 'zstd',
    title: 'zstd available',
    run: async (ctx) => {
      // Only the docker executor shells out to tar/zstd; the archiver runs
      // `tar -I zstd` on the host at every archive and restore. Not gated
      // on s3-config: archiving can be switched on from the console at any
      // moment, so a docker host should have zstd ready — a missing binary
      // is fatal only when an env seed says archiving starts at boot.
      if (ctx.env.DORMICE_EXECUTOR !== 'docker') {
        return skip('only the docker executor archives with host tar+zstd');
      }
      const res = await ctx.run('zstd', ['--version']);
      if (res.ok) {
        return pass(res.stdout.trim().split('\n')[0] ?? 'present');
      }
      const seeded = ctx.env.DORMICE_S3_ENDPOINT !== undefined;
      return seeded
        ? fail(
            'zstd is not installed — every archive attempt will fail at tar',
            'apt-get install -y zstd',
          )
        : warn(
            'zstd is not installed — archiving can be switched on from the console at any time, and every attempt would then fail at tar',
            'apt-get install -y zstd',
          );
    },
  },
  {
    id: 'ingress',
    title: 'ingress (Caddy)',
    run: async (ctx) => {
      const file = ctx.env.DORMICE_INGRESS_FILE;
      if (!file) {
        return skip(
          "DORMICE_INGRESS_FILE not set in this environment — no managed reverse proxy; it is the gateway's variable (the gateway rewrites the file on setIngress), bind domains by editing your proxy config directly",
        );
      }
      const caddy = await ctx.run('caddy', ['version']);
      if (!caddy.ok) {
        return fail(
          'DORMICE_INGRESS_FILE is set but the caddy binary is missing — setIngress cannot reload anything',
          're-run install.sh (it installs Caddy), or unset DORMICE_INGRESS_FILE',
        );
      }
      const active = await ctx.run('systemctl', ['is-active', 'caddy']);
      if (!active.ok) {
        return fail(
          'the caddy service is not active — nothing proxies the outside world to the gateway',
          'systemctl start caddy (and `journalctl -u caddy` for why it stopped)',
        );
      }
      const content = await ctx.readTextFile(file);
      if (content === undefined) {
        // Not a failure: setIngress creates the file on the first bind.
        return warn(`${file} does not exist yet — created on the first bind`);
      }
      if (!content.includes('Managed by Dormice')) {
        return warn(
          `${file} was not written by Dormice — setIngress refuses to overwrite it, so web domain binding is effectively off`,
          'move your config elsewhere and re-run install.sh, or point DORMICE_INGRESS_FILE at a file the gateway may own',
        );
      }
      // The generated shape puts site addresses at column 0; every
      // non-:80 one is a bound domain.
      const domains = content
        .split('\n')
        .map((line) => /^([^\s#:{][^\s{]*)\s*\{/.exec(line)?.[1])
        .filter((match) => match !== undefined);
      return pass(
        `caddy ${caddy.stdout.trim().split(' ')[0]} active; ${
          domains.length
            ? `domain${domains.length > 1 ? 's' : ''} ${domains.join(', ')}`
            : 'no domain bound (IP access only)'
        }`,
      );
    },
  },
  {
    id: 'base-image',
    title: 'base image available',
    needs: ['docker-daemon'],
    run: async (ctx) => {
      // The base image is the fleet's setting since the fourth cut
      // (2026-09-15): the gateway's env seeds it, the console edits it,
      // a node takes it at check-in and pulls it from the fleet registry
      // when the host lacks it. Doctor stays an offline preflight and
      // reads the environment it was given: install.sh loads the
      // gateway's env on the gateway's machine, and on a node machine
      // tells doctor the value it learned from the gateway for this run.
      const image = baseImage(ctx);
      if (!image) {
        return skip(
          "DORMICE_BASE_IMAGE is not set in this environment — the base image is the fleet's setting (console › settings; the gateway's env seeds it), and a node pulls it from the fleet registry when it lacks it; export DORMICE_BASE_IMAGE=<the fleet's> to check the image here and enable the container probes",
        );
      }
      const res = await ctx.run('docker', ['image', 'inspect', image]);
      return res.ok
        ? pass(`${image} is present locally`)
        : fail(
            `${image} is not present locally`,
            ctx.env.DORMICE_REGISTRY_ADDRESS
              ? `pull it from the fleet registry: docker pull ${ctx.env.DORMICE_REGISTRY_ADDRESS}/${image} && docker tag ${ctx.env.DORMICE_REGISTRY_ADDRESS}/${image} ${image} (the daemon does this on its own at its next configuration bundle) — doctor never pulls images itself`
              : 'build it from images/Dockerfile — doctor never pulls images itself',
          );
    },
  },
  {
    id: 'registry',
    title: 'fleet image registry reachable',
    run: async (ctx) => {
      // The fleet's image store (install.sh runs one beside the gateway,
      // TLS with a self-signed certificate Docker trusts through
      // /etc/docker/certs.d). Reachable and asking for the credential is
      // the whole check: a 401 from /v2/ proves the address, the TLS trust
      // and that a registry answers — without a credential on any command
      // line. The pull itself is the daemon's, per image.
      const address = ctx.env.DORMICE_REGISTRY_ADDRESS;
      if (!address) {
        return skip(
          "DORMICE_REGISTRY_ADDRESS not set in this environment — no fleet registry (the gateway's variable; without one every node must have its images staged by hand)",
        );
      }
      const ca = `/etc/docker/certs.d/${address}/ca.crt`;
      if ((await ctx.readTextFile(ca)) === undefined) {
        return fail(
          `${ca} is missing — docker cannot trust the registry's certificate, so every pull from ${address} fails`,
          "re-run install.sh: on the gateway's machine it writes the certificate there; on a node it pins the gateway's on first sight",
        );
      }
      const res = await ctx.run('curl', [
        '-sS',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        '--cacert',
        ca,
        `https://${address}/v2/`,
      ]);
      const code = res.stdout.trim();
      if (!res.ok) {
        return fail(
          `https://${address}/v2/ did not answer: ${res.stderr.trim() || 'no reason given'}`,
          "on the gateway's machine: systemctl status dormice-registry; on a node: is :5000 on the gateway machine open to this one?",
        );
      }
      return code === '401' || code === '200'
        ? pass(
            `https://${address}/v2/ answers ${code} — reachable over TLS${code === '401' ? ', asks for the fleet credential' : ''}`,
          )
        : fail(
            `https://${address}/v2/ answered ${code}, not the 401 a registry gives without a credential`,
            'journalctl -u dormice-registry on the gateway machine',
          );
    },
  },
  {
    id: 'absolute-paths',
    title: 'docker-mode paths absolute',
    run: async (ctx) => {
      if (ctx.env.DORMICE_EXECUTOR !== 'docker') {
        return skip('DORMICE_EXECUTOR is not "docker"');
      }
      // Same resolution the daemon does: unset falls back to the default,
      // and the default DB path is relative — which docker mode refuses.
      const paths = {
        DORMICE_DB_PATH: ctx.env.DORMICE_DB_PATH ?? 'data/dormice.db',
        DORMICE_DATA_DIR: ctx.env.DORMICE_DATA_DIR ?? '/var/lib/dormice',
      };
      const relative = Object.entries(paths)
        .filter(([, value]) => !isAbsolute(value))
        .map(([name, value]) => `${name}=${value}`);
      return relative.length === 0
        ? pass('DORMICE_DB_PATH and DORMICE_DATA_DIR are absolute')
        : fail(
            `${relative.join(', ')} — a relative path depends on the start directory, and a wrong start directory opens an empty ledger next to real sandboxes`,
            'export DORMICE_DB_PATH=/var/lib/dormice/dormice.db (or another absolute path)',
          );
    },
  },
  {
    id: 'read-only-mounts',
    title: 'read-only mounts (DORMICE_MOUNTS_FILE)',
    run: async (ctx) => {
      // The daemon re-reads this file at every sandbox birth, resolves
      // each source through its symlinks and binds it `:ro` (mounts.ts
      // in the server package has the rules). The check repeats the
      // resolution here, by hand — the published CLI cannot import the
      // private server package — because a broken entry fails every
      // birth on this node, and the operator should learn that before
      // the first acquire pays for it.
      const file = ctx.env.DORMICE_MOUNTS_FILE ?? MOUNTS_FILE_DEFAULT;
      const text = await ctx.readTextFile(file);
      if (text === undefined) {
        return skip(
          `${file} does not exist — no read-only mounts configured, and sandboxes boot exactly as they always have`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        return fail(
          `${file} is not valid JSON: ${(error as Error).message}`,
          'fix the file — the daemon refuses every sandbox birth while it cannot read it',
        );
      }
      if (!Array.isArray(parsed)) {
        return fail(
          `${file} must be a JSON array of {"source": "<host path>", "target": "<container path>"}`,
          'fix the file — the daemon refuses every sandbox birth while it cannot read it',
        );
      }
      const problems: string[] = [];
      const targets: string[] = [];
      for (const [index, raw] of parsed.entries()) {
        const where = `${file} entry ${index + 1}`;
        const source = (raw as { source?: unknown } | null)?.source;
        const target = (raw as { target?: unknown } | null)?.target;
        if (typeof source !== 'string' || source === '') {
          problems.push(`${where}: needs a non-empty string "source"`);
          continue;
        }
        if (typeof target === 'string') targets.push(target);
        // -e: only an existing path resolves, so a dangling bundle link
        // is a failure here rather than a path that merely looks fine.
        const resolved = await ctx.run('realpath', ['-e', '--', source]);
        if (!resolved.ok) {
          problems.push(
            `${where}: ${source} does not resolve: ${resolved.stderr.trim() || 'realpath failed'}`,
          );
          continue;
        }
        const real = resolved.stdout.trim();
        if (!(await ctx.run('test', ['-d', real])).ok) {
          problems.push(`${where}: ${source} resolves to a non-directory`);
          continue;
        }
        if (!(await ctx.run('test', ['-r', real])).ok) {
          problems.push(`${where}: ${real} is not readable`);
        }
      }
      if (problems.length > 0) {
        return fail(
          problems.join('; '),
          'restore the missing bundle directories or fix the file — the daemon refuses every sandbox birth while an entry does not resolve',
        );
      }
      return pass(
        parsed.length === 0
          ? `${file} names no mounts; every shell boots as it always has`
          : `${file}: ${parsed.length === 1 ? '1 mount' : `${parsed.length} mounts`} resolve and are readable${targets.length > 0 ? ` → ${targets.join(', ')}` : ''}`,
      );
    },
  },
  {
    id: 'disk-space',
    title: 'free disk space',
    needs: ['os-linux'],
    run: async (ctx) => {
      const dir = ctx.env.DORMICE_DATA_DIR ?? '/var/lib/dormice';
      let res = await ctx.run('df', ['-Pk', dir]);
      let note = '';
      if (!res.ok) {
        // The data dir may not exist before the first daemon start; the
        // root filesystem is the honest stand-in.
        res = await ctx.run('df', ['-Pk', '/']);
        note = ` (${dir} does not exist yet; measured /)`;
      }
      const kb = Number(res.stdout.trim().split('\n').at(-1)?.split(/\s+/)[3]);
      if (!res.ok || Number.isNaN(kb)) {
        return warn(`cannot measure free space: ${res.stderr.trim()}`);
      }
      const gib = kb / 1024 / 1024;
      return gib >= 10
        ? pass(`${gib.toFixed(1)} GiB free for ${dir}${note}`)
        : warn(
            `only ${gib.toFixed(1)} GiB free for ${dir}${note} — a full disk means even the ledger cannot write`,
          );
    },
  },
  {
    id: 'probe-gvisor',
    title: 'probe: gVisor fake kernel',
    needs: ['gvisor-runtime', 'base-image'],
    probe: true,
    run: async (ctx) => {
      const image = baseImage(ctx) as string;
      const res = await ctx.run(
        'docker',
        ['run', '--rm', '--runtime=runsc', image, 'uname', '-r'],
        { timeoutMs: 60_000 },
      );
      if (!res.ok)
        return fail(`the probe container failed: ${res.stderr.trim()}`);
      const kernel = res.stdout.trim();
      return kernel.includes('gvisor')
        ? pass(`sandbox kernel: ${kernel}`)
        : fail(
            `sandbox reports kernel "${kernel}" — that is a real kernel, gVisor is not isolating`,
            'reinstall gVisor (`runsc install`) and restart docker',
          );
    },
  },
  {
    id: 'probe-metadata',
    title: 'probe: metadata blocked inside',
    needs: ['gvisor-runtime', 'base-image'],
    probe: true,
    run: async (ctx) => {
      const res = await ctx.run(
        'docker',
        [
          'run',
          '--rm',
          '--runtime=runsc',
          baseImage(ctx) as string,
          'bash',
          '-c',
          `timeout 3 bash -c "</dev/tcp/${METADATA_IP}/80" && echo LEAK || echo BLOCKED`,
        ],
        { timeoutMs: 60_000 },
      );
      if (res.stdout.includes('BLOCKED')) {
        return pass('metadata service unreachable from inside a sandbox');
      }
      if (res.stdout.includes('LEAK')) {
        return fail(
          `a sandbox reached ${METADATA_IP} — cloud credentials are stealable`,
          `iptables -I DOCKER-USER -d ${METADATA_RANGE} -j DROP && iptables -I DOCKER-USER -d ${METADATA_IP} -j DROP`,
        );
      }
      return fail(`the probe container failed: ${res.stderr.trim()}`);
    },
  },
  {
    id: 'probe-image-user',
    title: 'probe: image runs as uid 1000',
    needs: ['gvisor-runtime', 'base-image'],
    probe: true,
    run: async (ctx) => {
      const res = await ctx.run(
        'docker',
        [
          'run',
          '--rm',
          '--runtime=runsc',
          baseImage(ctx) as string,
          'id',
          '-u',
        ],
        { timeoutMs: 60_000 },
      );
      if (!res.ok)
        return fail(`the probe container failed: ${res.stderr.trim()}`);
      const uid = res.stdout.trim();
      return uid === '1000'
        ? pass('uid 1000 (non-root)')
        : fail(
            `the image runs as uid ${uid} — sandboxes must run as a non-root uid-1000 user`,
            'rebuild the image with a uid-1000 user (see images/Dockerfile)',
          );
    },
  },
  {
    id: 'probe-image-sudo',
    title: 'probe: passwordless sudo elevates',
    needs: ['gvisor-runtime', 'base-image'],
    probe: true,
    run: async (ctx) => {
      // The live verdict over config reading: this succeeds only when both
      // host gates are open — sudo + sudoers baked into the image, and
      // runsc started with --allow-suid. (The executor's own containers add
      // the third condition by omitting no-new-privileges.)
      const res = await ctx.run(
        'docker',
        [
          'run',
          '--rm',
          '--runtime=runsc',
          baseImage(ctx) as string,
          'sudo',
          '-n',
          'true',
        ],
        { timeoutMs: 60_000 },
      );
      return res.ok
        ? pass('sudo -n true succeeds as uid 1000')
        : warn(
            `sudo failed inside the probe container: ${res.stderr.trim() || res.stdout.trim() || 'no output'} — sandboxes work, but cannot elevate`,
            'an image built before 2026-08-31 lacks sudo (rebuild from images/Dockerfile); if "gVisor allows setuid (sudo)" warned above, fix that first',
          );
    },
  },
  {
    id: 'probe-image-inotify',
    title: 'probe: image has inotify-tools',
    needs: ['gvisor-runtime', 'base-image'],
    probe: true,
    run: async (ctx) => {
      const res = await ctx.run(
        'docker',
        [
          'run',
          '--rm',
          '--runtime=runsc',
          baseImage(ctx) as string,
          'bash',
          '-c',
          'command -v inotifywait || echo MISSING',
        ],
        { timeoutMs: 60_000 },
      );
      if (!res.ok)
        return fail(`the probe container failed: ${res.stderr.trim()}`);
      // A warn, not a fail: everything except E2B watch works without it,
      // and images built before 2026-07-10 honestly refuse watch at runtime.
      return res.stdout.includes('MISSING')
        ? warn(
            'inotifywait is missing — E2B directory watching will refuse to start',
            "rebuild the sandbox image from images/Dockerfile (it installs inotify-tools), push it to the fleet registry and re-point the fleet's base image at the new tag (console › settings) — an env file's DORMICE_BASE_IMAGE is only a first-boot seed",
          )
        : pass('inotifywait present — directory watching works');
    },
  },
];

const ICONS: Record<CheckStatus, string> = {
  pass: '✔',
  fail: '✖',
  warn: '⚠',
  skip: '·',
};

export interface DoctorReport {
  results: Record<string, CheckResult>;
  report: string;
  failed: boolean;
}

export async function runDoctor(
  ctx: DoctorContext,
  opts: { quick?: boolean } = {},
): Promise<DoctorReport> {
  const results: Record<string, CheckResult> = {};
  const titles: Record<string, string> = {};
  for (const check of CHECKS) titles[check.id] = check.title;

  for (const check of CHECKS) {
    if (opts.quick && check.probe) {
      results[check.id] = skip('container probes skipped (--quick)');
      continue;
    }
    const blocker = check.needs?.find((id) => results[id]?.status !== 'pass');
    if (blocker !== undefined) {
      results[check.id] = skip(`needs "${titles[blocker]}" to pass first`);
      continue;
    }
    results[check.id] = await check.run(ctx);
  }

  const width = Math.max(...CHECKS.map((check) => check.title.length));
  const lines = [
    'Dormice doctor — can this host run the daemon? (read-only, fixes are named, never applied)',
    '',
  ];
  for (const check of CHECKS) {
    const result = results[check.id] as CheckResult;
    lines.push(
      `${ICONS[result.status]} ${check.title.padEnd(width)}  ${result.detail}`,
    );
    if (result.fix && result.status !== 'pass') {
      lines.push(`  ${' '.repeat(width)}  fix: ${result.fix}`);
    }
  }

  const count = (status: CheckStatus) =>
    Object.values(results).filter((result) => result.status === status).length;
  const failed = count('fail') > 0;
  lines.push(
    '',
    `${count('pass')} passed, ${count('fail')} failed, ${count('warn')} warnings, ${count('skip')} skipped.`,
  );
  lines.push(
    failed
      ? 'Not ready — fix the ✖ items above and run doctor again.'
      : count('warn') > 0
        ? 'No failures — review the ⚠ items above.'
        : 'This host looks ready to run the Dormice daemon.',
  );

  return { results, report: lines.join('\n'), failed };
}
