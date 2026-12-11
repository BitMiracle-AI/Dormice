import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogObservability } from '@dormice/shared';
import { destination, pino } from 'pino';
import { buildApp, fakeExecutorUnavailable } from './app';
import { Archiver } from './archive/archiver';
import { LedgerArchiveStore } from './archive/ledger-store';
import { CheckIn, readNodeReading } from './check-in';
import { type Config, ignoredEnvKeys, loadConfig } from './config';
import { migrateDb, openDb } from './db/db';
import { listSandboxes } from './db/ledger';
import { acquireSingleWriterLock } from './db/lock';
import {
  readConfigAppliedAt,
  readConfigVersion,
  readNodeConfig,
  readRuntimeSettings,
  readSwapTarget,
} from './db/settings';
import { resolveBaseImage } from './db/templates';
import { WatcherTable } from './e2b/watcher-table';
import { DockerExecutor } from './executor/docker';
import type { ContainerState, Executor } from './executor/executor';
import { FakeExecutor } from './executor/fake';
import { Heartbeat } from './heartbeat';
import { gib, HostDiskGrower } from './host-disk';
import { CpuSampler } from './host-metrics';
import { KeyedQueue } from './keyed-queue';
import { setLifecycleLogger } from './lifecycle';
import { sampleOnce } from './metrics-sampler';
import { applyConfig } from './node-config';
import { operationLogger } from './operation-log';
import { sweepPidsLimit } from './pids-sweep';
import { reconcile } from './reconciler';
import { closeWithGrace, trackConnections } from './shutdown';
import { locallyClaimedCount, startupGuard } from './startup-guard';
import { SwapManager } from './swap';
import { Updater } from './updater';
import { readBuildInfo } from './version';
import { Watchdog } from './watchdog';

// One logger, created before everything that needs it: the executor logs
// through it directly and Fastify adopts it as its own.
// Raft #198: seq on every line + a 60s `log.heartbeat` line, so a journal gap
// can be told apart from a line that was never logged. The destination is what
// pino() builds by default (async sonic-boom on stdout); only listeners are added.
const logObs = createLogObservability();
const logDest = destination({ dest: 1 });
logObs.watch(logDest);
const log = pino({ mixin: logObs.mixin }, logDest);
logObs.start(log);
setLifecycleLogger(log);

/** An operator mistake, not a bug: one honest line, no stack trace. */
function fatal(message: string): never {
  log.fatal(message);
  process.exit(1);
}

const config = loadConfig();

// The fleet's operator knobs left the node's environment for the gateway
// (config.ts MOVED_TO_GATEWAY). An env file that still carries them is a
// machine upgraded across the move: say so once, by name, rather than
// silently run on other values than the operator wrote.
const ignored = ignoredEnvKeys();
if (ignored.length > 0) {
  log.warn(
    { ignored },
    `${ignored.length} environment variable${ignored.length === 1 ? '' : 's'} moved to the gateway and ${ignored.length === 1 ? 'does' : 'do'} nothing on a node: ${ignored.join(', ')} — the fleet's settings are the gateway's (its env seeds them once; the console edits them); remove ${ignored.length === 1 ? 'it' : 'them'} from this node's env file`,
  );
}

// One ledger, one daemon — enforced, not assumed. A second instance would
// run its own destructive reconcile against sandboxes this one is still
// operating, well before it ever loses the race for the port. The handle
// is kept for the life of the process: better-sqlite3 closes a handle
// whose object is garbage collected, and a closed handle drops the file
// lock — with the return value discarded, a second daemon on the same
// ledger started fine seconds later (measured 2026-09-11, fake executor).
let ledgerLock: ReturnType<typeof acquireSingleWriterLock> | undefined;
if (config.DORMICE_DB_PATH !== ':memory:') {
  try {
    ledgerLock = acquireSingleWriterLock(config.DORMICE_DB_PATH);
  } catch (error) {
    fatal(error instanceof Error ? error.message : String(error));
  }
}

// Migrate on every boot: the daemon never runs against a schema it does not
// expect, and a fresh install needs no separate setup step.
const db = openDb(config.DORMICE_DB_PATH);
migrateDb(db, fileURLToPath(new URL('../drizzle', import.meta.url)));

function buildExecutor(
  cfg: Config,
  log: (msg: string, fields?: object) => void,
): Executor {
  // Live from the ledger: a console edit reaches the next birth directly.
  // Both executors get the same view — the fake on constants would diverge
  // from the wake convergence the moment the defaults move (executor.ts's
  // SandboxResources tells the story).
  const resources = () => {
    const { sandboxDefaults } = readRuntimeSettings(db);
    return {
      diskSizeGb: sandboxDefaults.diskGb,
      cpus: sandboxDefaults.cpus,
      memoryGb: sandboxDefaults.memoryGb,
    };
  };
  // Live too: a console edit reaches the next birth and the next wake's
  // in-place convergence without a restart.
  const pidsLimit = () => readRuntimeSettings(db).pidsLimit;
  // Live, the same way: the fleet's base image from the copy, this node's
  // DORMICE_BASE_IMAGE while the fleet names none (db/templates.ts
  // resolveBaseImage has the rule; the boot log below says which is in
  // force).
  const baseImage = () => resolveBaseImage(db, cfg.DORMICE_BASE_IMAGE);
  if (cfg.DORMICE_EXECUTOR === 'fake') {
    return new FakeExecutor(resources, pidsLimit, baseImage);
  }
  return new DockerExecutor({
    baseImage,
    // Where an image this host lacks comes from: the fleet registry named
    // in the copy, under the fleet token — the one credential of the fleet
    // (design record #34), doubling as the registry's password.
    registry: {
      address: () => readRuntimeSettings(db).registryAddress,
      username: 'dormice',
      password: cfg.DORMICE_API_TOKEN,
    },
    dataDir: cfg.DORMICE_DATA_DIR,
    containerRuntime: cfg.DORMICE_DOCKER_RUNTIME,
    prefillBudgetSeconds: cfg.DORMICE_HOME_PREFILL_BUDGET_SECONDS,
    homeOverlay: cfg.DORMICE_HOME_OVERLAY,
    resources,
    pidsLimit,
    reclaimTimeoutSeconds: cfg.DORMICE_RECLAIM_TIMEOUT_SECONDS,
    log,
  });
}

const executor = buildExecutor(config, (msg, fields) => {
  const logger = operationLogger.getStore() ?? log;
  if (fields === undefined) logger.info(msg);
  else logger.info(fields, msg);
});

// The boot sequence's dead-man switch (see watchdog.ts for the 2026-08-13
// incident that earned it), started here, before the boot's own awaits:
// the startup list, the startup reconcile, the wait for a gateway and the
// pids sweep beat it as they progress, while an await that silently never
// settles — the failure mode per-call deadlines may have missed — is
// bitten within the stall limit. The bite is a crash-only exit: systemd
// restarts the daemon, and the ledger already holds every row the stuck
// step completed — nothing is lost. Stopped once the daemon listens: from
// then on each lifecycle loop runs under a switch of its own
// (heartbeat.ts), and nothing else's progress may vouch for them — the
// metrics ticker staying alive is exactly what masked the 08-13 death.
const STALL_AFTER_MS = 30 * 60 * 1000;
const bootWatchdog = new Watchdog({
  stallAfterMs: STALL_AFTER_MS,
  checkEveryMs: 60 * 1000,
  onStall: (stalledForMs) => {
    log.fatal(
      { stalledForMs },
      'daemon boot made no progress within the stall limit — crash-only exit, systemd brings us back',
    );
    process.exit(1);
  },
});
bootWatchdog.start();
const beat = () => bootWatchdog.beat();

// One queue for the whole daemon: HTTP verbs and the heartbeat's actors
// must share the same per-sandbox slots or the serialization means nothing.
// #18: the queue logs its wait/hold split through the daemon logger.
const locks = new KeyedQueue({
  log,
  maxWaitMs: config.DORMICE_LOCK_MAX_WAIT_MS,
});
const watchers = new WatcherTable();

// One Archiver for the daemon's whole life — its restore tracker is daemon
// memory and must survive configuration changes; whether archiving is
// available is the store provider's live answer from the copy, not a boot
// fact. Temp transfers stage next to the disks (same filesystem — they are
// disk-sized, and /tmp may be RAM).
const archiver = new Archiver({
  db,
  executor,
  locks,
  store: new LedgerArchiveStore(db),
  tmpDir: path.join(config.DORMICE_DATA_DIR, 'tmp'),
  log: (msg) => log.info(msg),
  watchers,
});

// The lifecycle work once the daemon serves: idle cooling and
// reconciliation as two loops that never wait on each other, each under a
// dead-man switch of its own (heartbeat.ts has the 2026-10-09 incident
// that split them). Built here so the check-in and /healthz report its
// health from their first answer; started once the daemon listens.
const heartbeat = new Heartbeat({
  db,
  executor,
  locks,
  archiver,
  watchers,
  intervalSeconds: config.DORMICE_SCAN_INTERVAL_SECONDS,
  stallAfterMs: STALL_AFTER_MS,
  onStall: (loop, stalledForMs) => {
    log.fatal(
      { loop, stalledForMs },
      `the ${loop} pass made no progress within the stall limit — crash-only exit, systemd brings us back`,
    );
    process.exit(1);
  },
  log,
});

// Managed swap exists exactly where the daemon can honor it: a Linux host
// (swapon is the kernel's) running the docker executor (the fake executor
// is a test double — e2e boots real daemons with it, and those must never
// touch the host's swap). Built here, reconciled below once the target is
// known: the target is this node's row of the fleet configuration (the
// gateway's updateNodeSettings), and the reading the check-in carries
// says whether this daemon manages swap at all — null here is how the
// gateway knows to refuse a target for this node.
let swap: SwapManager | undefined;
if (config.DORMICE_EXECUTOR === 'docker' && process.platform === 'linux') {
  swap = new SwapManager({
    dir: path.join(config.DORMICE_DATA_DIR, 'swap'),
    log: (msg) => log.info(msg),
  });
} else {
  log.info('managed swap unavailable: requires Linux + the docker executor');
}

// The build identity, for the check-in and the upgrade window below.
const build = readBuildInfo();

// This node's check-in with its gateway (check-in.ts): its readings, its
// build, where it can be reached, and which configuration version it
// runs — and the fleet's configuration comes back with the answer. Every
// daemon is a node of a gateway (design record #22: a single machine is a
// fleet of one, the gateway on 127.0.0.1:3677 by default). The CpuSampler
// is its own — a delta spans "since this instance's last sample", and the
// route's and the metrics ticker's windows must not be stolen
// (host-metrics.ts). Not primed: the first check-in then reports
// cpuUsedPct null — "no interval yet" — which placement lets through as
// unknown; a sample a few milliseconds before it would make that first
// reading a percentage over the sliver in between, near 0 or near 100 by
// luck (found by review, 2026-09-14).
// The daemon's own upgrade window compares the commit baked into this
// build against the checkout it runs from — main.js sits at
// packages/server/dist (src/main.ts at packages/server/src: same depth),
// so three hops up is the repo root either way. No checkout (a dist
// copied elsewhere) means checking is honestly unavailable, not guessed.
// Built before the check-in: the check-in reports whether this node can
// upgrade itself, and runs the upgrade when the gateway says so.
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const updater = new Updater({
  repoDir: existsSync(path.join(repoRoot, '.git')) ? repoRoot : null,
  build,
  statusDir: path.join(config.DORMICE_DATA_DIR, 'upgrade'),
  unavailable: fakeExecutorUnavailable(config.DORMICE_EXECUTOR),
});

const nodeEndpoint =
  config.DORMICE_NODE_ENDPOINT ?? `http://127.0.0.1:${config.DORMICE_PORT}`;
const checkInCpu = new CpuSampler();
const checkIn = new CheckIn({
  gateway: config.DORMICE_GATEWAY_ENDPOINT,
  token: config.DORMICE_API_TOKEN,
  nodeId: config.DORMICE_NODE_ID,
  endpoint: nodeEndpoint,
  intervalSeconds: config.DORMICE_CHECK_IN_INTERVAL_SECONDS,
  build,
  readReading: () =>
    readNodeReading(
      db,
      checkInCpu,
      config.DORMICE_DATA_DIR,
      executor,
      swap,
      heartbeat.health(),
    ),
  configVersion: () => readConfigVersion(db),
  // The boot switch's beat rides along for the bundle's pids sweep: it
  // guards a bundle applied while the daemon boots (untilConfigured), and
  // beats a stopped switch once it serves — a check-in's progress must not
  // vouch for the lifecycle loops.
  applyConfig: (bundle) =>
    applyConfig(bundle, {
      db,
      executor,
      locks,
      swap,
      log,
      beat,
      baseImageFallback: config.DORMICE_BASE_IMAGE,
    }),
  selfUpgrade: async () => {
    const reason = await updater.availability();
    return {
      available: reason === null,
      reason,
      // Asked of systemd at every check-in; spared where nothing could be
      // running (no systemd, no checkout, the fake executor).
      running: reason === null && (await updater.running()),
    };
  },
  applyUpgrade: () => updater.apply(),
  log,
});
log.info(
  build
    ? `dormice build ${build.commit} (${build.title})`
    : 'dormice build: no version identity (built outside a git checkout)',
);

const app = buildApp({
  config,
  db,
  executor,
  locks,
  logger: log,
  archiver,
  updater,
  watchers,
  lifecycleHealth: () => heartbeat.health(),
});

// Reality, read once for the two boot steps that need all of it: the
// container list is the one Docker read whose cost grows with the fleet
// (LIST_DEADLINE_SECONDS: 88s for 2,600 containers on Beijing production,
// 2026-10-09), and a boot that listed twice paid for it twice. Not
// reading it fails the boot: the guard below must see reality before
// anything destructive runs. The list's deadline is minutes, not the
// 30s that once failed every boot of a loaded host into a restart loop.
let reality: {
  containers: Map<string, ContainerState>;
  disks: string[];
};
try {
  reality = {
    containers: await executor.listContainers(),
    disks: await executor.listDisks(),
  };
} catch (error) {
  fatal(
    `cannot read this host's sandboxes — ${error instanceof Error ? error.message : String(error)}; the startup guard and reconciliation need the full container list, and systemd retries the boot`,
  );
}
beat();

// Before trusting the pairing of this ledger and this reality, check it:
// reconciliation destroys whatever the ledger disowns, so a daemon booted
// against the wrong ledger, executor or data dir must refuse to start
// instead of erasing sandboxes it merely cannot see.
const refusal = startupGuard({
  ledgerCount: locallyClaimedCount(listSandboxes(db)),
  containers: reality.containers,
  disks: reality.disks,
  executor: config.DORMICE_EXECUTOR,
});
if (refusal !== null) {
  fatal(refusal);
}

// Repair ledger/reality drift left by a crash — before serving traffic, so
// every request runs against a ledger that reflects what actually exists —
// over the reality the guard has just read: before listen nothing inserts
// a row, so the guard's reading serves this pass too, and nothing in it
// needs the configuration copy the steps below may wait for. A daemon that
// cannot read reality does not pretend to manage it: a failed read failed
// the boot above. A repair that fails is logged and left to the runtime
// passes — one bad container must not keep a whole node from serving. The
// archiver's restore tracker is empty at boot, so this pass is also what
// repairs restoring zombies — before listen, so no request ever observes
// one.
const repaired = await reconcile(db, executor, locks, {
  archiver,
  watchers,
  onProgress: beat,
  reality,
});
for (const failure of repaired.failures) {
  log.error(failure, 'startup reconcile: sandbox repair failed');
}
log.info(repaired, 'startup reconcile');

// A node without a configuration copy has nothing to build a sandbox from
// — no defaults, no templates, no archive store — so it does not listen
// until it holds one: one check-in now, then one per interval, until the
// gateway answers with the bundle. After the startup guard on purpose: a
// daemon that will refuse to start must not first register itself with
// the fleet. A first install waits for its gateway here (install.sh
// starts the gateway first); a machine upgraded across the move
// (2026-09-14) has its old single-machine settings in the row but no
// copy, and takes the gateway's bundle the same way. The check-ins sent
// meanwhile report "no configuration", which keeps the gateway from
// placing sandboxes here before the port is open (gateway placement.ts):
// listNodes shows such a node with configVersion null until its first
// check-in after listen. A node that already holds a copy runs it, stale
// or not, and takes the current one at that check-in — a node whose
// gateway is away still serves; that is what the copy is for.
if (readConfigVersion(db) === null) {
  log.info(
    `no configuration copy in the ledger — asking gateway ${config.DORMICE_GATEWAY_ENDPOINT} before anything else (retrying every ${config.DORMICE_CHECK_IN_INTERVAL_SECONDS}s until it answers)`,
  );
  // The wait beats the watchdog per attempt (check-in.ts untilConfigured);
  // the ticker started after listen is handed no beat, for the reason the
  // metrics ticker is not (the watchdog's comment above).
  await checkIn.untilConfigured(beat);
}
{
  const copy = readNodeConfig(db);
  log.info(
    {
      version: copy.version,
      appliedAt: readConfigAppliedAt(db),
      templates: copy.templates.length,
      pidsLimit: copy.settings.pidsLimit,
      swapGb: copy.node.swapGb,
      sandboxDomain: copy.settings.sandboxDomain,
    },
    copy.settings.s3 === null
      ? `running configuration v${copy.version}; archiver disabled: no S3 store in the fleet settings (configure one in the console)`
      : `running configuration v${copy.version}; archiver enabled: bucket ${copy.settings.s3.bucket} at ${copy.settings.s3.endpoint}`,
  );
  // Which base image is in force, and where it came from: the fleet's
  // (the knob's home since the fourth cut), or this node's own env while
  // the fleet names none — said at boot, once, so a node running on the
  // fallback is never a surprise (db/templates.ts resolveBaseImage).
  if (copy.settings.baseImage !== null) {
    if (config.DORMICE_BASE_IMAGE !== undefined) {
      log.info(
        `base image ${copy.settings.baseImage} (the fleet's setting); DORMICE_BASE_IMAGE in this node's env is a fallback only and can be removed`,
      );
    }
  } else if (config.DORMICE_BASE_IMAGE !== undefined) {
    log.warn(
      `the fleet settings name no base image — template-less sandboxes on this node boot DORMICE_BASE_IMAGE=${config.DORMICE_BASE_IMAGE} from its env; set baseImage at the gateway (console › settings) so every node shares one`,
    );
  } else {
    log.warn(
      'the fleet settings name no base image and DORMICE_BASE_IMAGE is not set — a template-less sandbox cannot be built here until baseImage is set at the gateway (console › settings)',
    );
  }
}
if (archiver.enabled()) {
  await archiver.init();
}

// The boot swap reconcile is what makes shrink-by-reboot converge and puts
// grown blocks back after a restart; its failure is loud but not fatal —
// swap is capacity, not correctness. Later moves of the target arrive
// with a bundle (node-config.ts).
if (swap !== undefined) {
  try {
    await swap.reconcile(readSwapTarget(db));
  } catch (error) {
    log.error(error, 'boot swap reconcile failed');
  }
}

// Same eligibility as managed swap, same reasoning: the data-disk auto-grow
// touches the host, so only a real deployment (Linux + docker executor)
// gets one — e2e daemons on the fake executor must never run resize2fs on
// a developer's machine. Within that gate host-disk.ts judges the layout
// itself and declines anything it cannot fully reason about.
const diskGrower =
  config.DORMICE_EXECUTOR === 'docker' && process.platform === 'linux'
    ? new HostDiskGrower({
        dataDir: config.DORMICE_DATA_DIR,
        log: (msg) => log.info(msg),
      })
    : undefined;

// Running shells born under another cap follow the ledger now, in place.
// Boot is one of the two moments the cap in force can differ from what a
// running shell carries (the other is updateSettings, which sweeps itself):
// the upgrade that moved the default from 512 to 4096 lands exactly here,
// and the sandboxes at risk of the cap are the busy, running ones — waiting
// for their next wake would have cost each of them one more death.
const swept = await sweepPidsLimit(db, executor, locks, beat);
app.log.info(swept, 'startup pids cap sweep');
app.log.info(
  {
    executor: config.DORMICE_EXECUTOR,
    reconcile: repaired,
    pidsLimit: readRuntimeSettings(db).pidsLimit,
    pidsSweep: { updated: swept.updated, refused: swept.failures.length },
  },
  'daemon started',
);

// Red line: the daemon binds to loopback only, and the host is deliberately
// not configurable — a knob would be one typo away from 0.0.0.0. Exposing
// the daemon to the outside world is a reverse proxy's job.
await app.listen({ host: '127.0.0.1', port: config.DORMICE_PORT });

// Booted: the boot switch hands over to the loops' own (heartbeat.ts),
// whose first passes run one interval from now — the startup reconcile
// has just run.
bootWatchdog.stop();
heartbeat.start();

// The check-in ticker starts after listen on purpose: a check-in names
// where the gateway may forward to and, from now on, reports a
// configuration copy — placement's cue that this node is open for
// business — so that door must be open before the gateway hears it.
checkIn.start();
log.info(
  `node ${config.DORMICE_NODE_ID} checks in with gateway ${config.DORMICE_GATEWAY_ENDPOINT} every ${config.DORMICE_CHECK_IN_INTERVAL_SECONDS}s, reachable at ${nodeEndpoint}`,
);

// systemd stops the daemon with SIGTERM. Shutdown is bounded on purpose
// (shutdown.ts has the measurements): close the app — preClose ends the
// long-lived streams with honest end-frames, the listener stops — give
// in-flight short work SHUTDOWN_GRACE_MS, cut what is still connected, and
// exit. The exit is explicit: an exec attached to dockerd (a background
// process someone started) keeps the event loop alive for as long as the
// process runs, and a daemon that "finished closing" but never exits is
// exactly the 90s-into-SIGKILL stop this replaces. Crash-only makes the
// explicit exit safe — every step is reality-first, the ledger's writes are
// synchronous, and the next boot's reconcile repairs whatever a cut split.
// 10s: an order of magnitude above the longest short step (a cold start,
// a large write) and well under systemd's default TimeoutStopSec of 90s,
// which stays the backstop for a process that cannot even run this code.
// The first signal owns shutdown; a second one still has the platform's
// default behavior instead of leaving a wedged process forever.
const SHUTDOWN_GRACE_MS = 10_000;
const connections = trackConnections(app.server);
let closing = false;
let metricsTimer: NodeJS.Timeout | undefined;
const close = async (signal: NodeJS.Signals) => {
  if (closing) return;
  closing = true;
  process.removeListener('SIGTERM', onSigterm);
  process.removeListener('SIGINT', onSigint);
  clearTimeout(metricsTimer);
  checkIn.stop();
  heartbeat.stop();
  app.log.info(
    `${signal} received — shutting down (grace ${SHUTDOWN_GRACE_MS}ms)`,
  );
  try {
    const cut = await closeWithGrace(app, connections, SHUTDOWN_GRACE_MS);
    if (cut > 0) {
      app.log.warn(
        { cut },
        'connections still open at the end of the grace period were cut',
      );
    }
  } catch (error) {
    app.log.error(error, `graceful shutdown after ${signal} failed`);
    process.exitCode = 1;
  }
  ledgerLock?.close();
  process.exit(process.exitCode ?? 0);
};
const onSigterm = () => void close('SIGTERM');
const onSigint = () => void close('SIGINT');
process.once('SIGTERM', onSigterm);
process.once('SIGINT', onSigint);

// The metrics sampler's own chained ticker — deliberately not a passenger
// on a lifecycle loop, whose passes legitimately run 45s+ (memory.reclaim)
// and would turn the sampling cadence into jitter. The first shot fires
// immediately: a restart's gap in the curves should equal the downtime, not
// downtime plus one interval. Same failure stance as the lifecycle loops:
// log, never fatal, next tick retries.
//
// The ticker's private CpuSampler, primed here so even the immediate first
// tick has a (short) interval to report on. Private because a CPU delta
// spans "since this instance's last sample": the getHostMetrics route owns
// a separate instance, and sharing would let console polls steal windows.
const hostCpu = new CpuSampler();
hostCpu.sample();
async function metricsTick() {
  try {
    await sampleOnce(db, executor, new Date(), {
      retentionHours: config.DORMICE_METRICS_RETENTION_HOURS,
      hostCpu,
      dataDir: config.DORMICE_DATA_DIR,
    });
    // The data-disk auto-grow rides this ticker, deliberately AFTER the
    // sample: the pre-grow reading lands in history, so the curves show
    // the step instead of hiding it. check() spawns resize2fs only when
    // the device's size actually changed (host-disk.ts), so a tick is
    // normally a few /proc + /sys reads. It never throws; the sampler
    // itself stays pure observation.
    const growth = await diskGrower?.check();
    if (growth?.outcome === 'grown') {
      app.log.info(
        { fromGib: gib(growth.fromBytes), toGib: gib(growth.toBytes) },
        'data disk device grew; filesystem resized to fill it',
      );
    }
  } catch (error) {
    app.log.error(error, 'metrics sampler tick failed');
  } finally {
    if (!closing) {
      metricsTimer = setTimeout(
        metricsTick,
        config.DORMICE_METRICS_SAMPLE_INTERVAL_SECONDS * 1000,
      );
    }
  }
}
metricsTimer = setTimeout(metricsTick, 0);
