import { randomUUID } from 'node:crypto';
import {
  acquireRequestSchema,
  acquireResponseSchema,
  destroySandboxRequestSchema,
  destroySandboxResponseSchema,
  execCommandRequestSchema,
  execCommandResponseSchema,
  expandDiskRequestSchema,
  expandDiskResponseSchema,
  getSandboxMetricsHistoryRequestSchema,
  getSandboxMetricsHistoryResponseSchema,
  getSandboxMetricsRequestSchema,
  getSandboxMetricsResponseSchema,
  type LifecyclePolicy,
  lifecyclePolicySchema,
  listSandboxesResponseSchema,
  listSandboxImagesRequestSchema,
  listSandboxImagesResponseSchema,
  listSandboxMetricsRequestSchema,
  listSandboxMetricsResponseSchema,
  READ_FILES_TOTAL_LIMIT_BYTES,
  readFileRequestSchema,
  readFileResponseSchema,
  readFilesRequestSchema,
  readFilesResponseSchema,
  rebuildSandboxRequestSchema,
  rebuildSandboxResponseSchema,
  resolveSandboxPath,
  type Sandbox,
  type SandboxMetadata,
  type SandboxMounts,
  type SandboxResourceDefaults,
  type SandboxSpecOverride,
  stageMountFilesErrorSchema,
  stageMountFilesRequestSchema,
  stageMountFilesResponseSchema,
  updateMetadataRequestSchema,
  updateMetadataResponseSchema,
  updateMountsRequestSchema,
  updateMountsResponseSchema,
  updatePolicyRequestSchema,
  updatePolicyResponseSchema,
  updateSpecRequestSchema,
  updateSpecResponseSchema,
  updateTemplateRequestSchema,
  updateTemplateResponseSchema,
  WRITE_FILES_BODY_LIMIT_BYTES,
  writeFileRequestSchema,
  writeFileResponseSchema,
  writeFilesRequestSchema,
  writeFilesResponseSchema,
} from '@dormice/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ZodError, z } from 'zod';
import type { Archiver, RestoreProgress } from '../archive/archiver';
import type { Config } from '../config';
import type { Db } from '../db/db';
import {
  createSandbox,
  findByName,
  listSandboxes,
  setDiskGb,
  touch,
  updateMetadata,
  updateMounts,
  updatePolicy,
  updateSpec,
  updateTemplate,
} from '../db/ledger';
import { bucketSamples, querySandboxSamples } from '../db/metrics';
import type { SandboxRow } from '../db/schema';
import { archiveEnabled, readRuntimeSettings } from '../db/settings';
import { findTemplate, resolveImage } from '../db/templates';
import type { WatcherTable } from '../e2b/watcher-table';
import { startExecHeartbeat } from '../exec-heartbeat';
import {
  type Executor,
  FileNotFoundError,
  FileTooLargeError,
  ImagePullError,
  MountPublishError,
  MountStageError,
  NotAFileError,
  PermissionDeniedError,
  type ShellMounts,
} from '../executor/executor';
import { resolveBucketSeconds, resolveWindow } from '../history';
import { httpError } from '../http-error';
import type { KeyedQueue } from '../keyed-queue';
import {
  destroySandbox,
  probeAwake,
  rebuildSandbox,
  wakeSandbox,
} from '../lifecycle';
import {
  classifyLifecycleError,
  lifecycleMetrics,
  meterStage,
} from '../lifecycle-metrics';
import {
  canonicalMounts,
  isEmptyMounts,
  l0Target,
  mountsEqual,
  mountsView,
  parseMounts,
  serializeMounts,
  unknownDatasets,
} from '../mounts';
import { logSandboxOperations } from '../operation-log';
import { ArchiveDisabledError, resolvePolicy } from '../policy';
import { runInUse } from '../sandbox-use';
import { resolveSpec } from '../spec';

export interface SandboxRoutesOptions {
  config: Config;
  db: Db;
  executor: Executor;
  locks: KeyedQueue;
  watchers: WatcherTable;
  /** Whether archiving is available is its enabled() — a live ledger read; absent equals disabled. */
  archiver?: Archiver;
}

/** What acquire's slot work resolves to — the wire union's two arms. */
type AcquireOutcome =
  /** `created` — names converge instead of erroring, so this flag is how a caller sees which happened. */
  | {
      status: 'ready';
      created: boolean;
      /** Whether this acquire ran the home prefill (only ever on create). */
      prefilled: boolean;
      row: SandboxRow;
      /** The shell's mounts reading, taken in the slot — only for a row with a declaration. */
      shell?: ShellMounts | null;
      /** The private sources' staged bytes, read in the slot — only for a row declaring one. */
      staged?: Record<string, number>;
    }
  | { status: 'restoring'; row: SandboxRow; progress: RestoreProgress };

/** The daemon answering: its node id and where it is dialled — the same for every row of its ledger. */
interface Self {
  nodeId: string;
  endpoint: string;
}

/**
 * Ledger row -> wire shape: nest the flat policy columns, attach who
 * answers, resolve the spec (NULL knobs collapse onto the global defaults
 * — the wire reports the values in force, never a two-source riddle).
 * `nodeId` is this daemon's DORMICE_NODE_ID, not the row's column: every
 * row of a ledger is this node's, and the column is the id the node had
 * when the row was born — a node renamed since (the test machine's, from
 * `node-1` to its hostname) would otherwise list its old sandboxes under a
 * node that no longer exists, and a fleet's merged list would show a
 * ghost node beside the real one (found by review, 2026-09-16).
 */
function toSandbox(
  row: SandboxRow,
  self: Self,
  defaults: SandboxResourceDefaults,
  shell?: ShellMounts | null,
  staged?: Record<string, number>,
): Sandbox {
  return {
    id: row.id,
    name: row.name,
    state: row.state,
    nodeId: self.nodeId,
    endpoint: self.endpoint,
    policy: {
      freezeAfterSeconds: row.freezeAfterSeconds,
      stopAfterSeconds: row.stopAfterSeconds,
      archiveAfterSeconds: row.archiveAfterSeconds,
    },
    spec: resolveSpec(row, defaults),
    template: row.template,
    metadata: row.metadata ? JSON.parse(row.metadata) : {},
    createdAt: row.createdAt,
    lastActiveAt: row.lastActiveAt,
    // The three columns are written together (recordShellDeath); reading
    // one as the sentinel for all is the same fact, not a guess.
    lastExit:
      row.lastExitAt !== null &&
      row.lastExitCode !== null &&
      row.lastExitCause !== null
        ? {
            at: row.lastExitAt,
            exitCode: row.lastExitCode,
            cause: row.lastExitCause,
          }
        : null,
    // Dormice#33: always present on a daemon that understands mounts — its
    // absence is how a caller tells an older node, which silently drops the
    // acquire key (design §1.6 #4).
    mounts: mountsView(row, shell, staged),
  };
}

/**
 * Label map -> column value. An empty set is stored as NULL, not "{}": the
 * column has meant "no labels = NULL" since the E2B surface introduced it,
 * and the view normalizes both spellings to {} anyway.
 */
function serializeMetadata(
  metadata: SandboxMetadata | undefined,
): string | null {
  return metadata && Object.keys(metadata).length > 0
    ? JSON.stringify(metadata)
    : null;
}

export const sandboxRoutes: FastifyPluginAsyncZod<
  SandboxRoutesOptions
> = async (app, { config, db, executor, locks, watchers, archiver }) => {
  logSandboxOperations(app, config.DORMICE_API_TOKEN);

  // Who answers for every row of this ledger: this node, at its own
  // loopback address (a caller through the gateway keeps using the
  // gateway's address; the field's honest limits are in shared sandbox.ts).
  const self: Self = {
    nodeId: config.DORMICE_NODE_ID,
    endpoint: `http://127.0.0.1:${config.DORMICE_PORT}`,
  };

  // The single-row view: defaults read live so a console edit shows in the
  // very next response. List responses read the defaults once instead.
  const view = (
    row: SandboxRow,
    shell?: ShellMounts | null,
    staged?: Record<string, number>,
  ) =>
    toSandbox(
      row,
      self,
      readRuntimeSettings(db).sandboxDefaults,
      shell,
      staged,
    );

  // The acquire answer's mounts reading: a pure observation of the shell,
  // taken only for a row that declared something — a row without a
  // declaration never costs an inspect (P5).
  const shellMountsFor = async (row: SandboxRow) =>
    row.mounts !== null ? executor.mountsOf(row.id) : undefined;

  // Review decision ⑦: the acquire answer also reads how much each
  // private source holds — the sources are a cache an archive drops, so a
  // restored sandbox answers 0 and its caller knows to stage again. Only
  // for a row declaring a private mount (P5); a read that fails costs the
  // answer its stagedBytes, never the acquire.
  const stagedFor = async (
    row: SandboxRow,
  ): Promise<Record<string, number> | undefined> => {
    const declared = parseMounts(row.mounts);
    if (!declared?.readonly?.some((m) => m.source.kind === 'private')) {
      return undefined;
    }
    try {
      return await executor.stagedBytesOf(row.id);
    } catch (error) {
      app.log.warn(
        { id: row.id, err: error },
        'sandbox.staged_bytes_unreadable',
      );
      return undefined;
    }
  };

  // Both verbs run inside the key's queue slot (see KeyedQueue): each is a
  // check followed by an act with seconds of executor work in between, and
  // the scanner's cooling moves share the same slots. Serialization is also
  // what makes acquire idempotent under parallel retries — agent frameworks
  // retry the same key concurrently as a matter of course: the second
  // request queues, finds the row the first one wrote, and comes back with
  // the same sandbox instead of racing a duplicate create.
  async function findOrCreate(
    name: string,
    policy: LifecyclePolicy,
    template: string | null,
    metadata: string | null,
    spec: SandboxSpecOverride | undefined,
    mounts: SandboxMounts | undefined,
    reqId: string,
  ): Promise<AcquireOutcome> {
    const existing = findByName(db, name);
    if (existing?.state === 'archived' || existing?.state === 'restoring') {
      // The protocol's promise: acquire never blocks on a slow wake-up. An
      // archived sandbox starts its restore and answers `restoring` with
      // progress at once; the caller polls acquire until it flips to ready.
      if (!archiver?.enabled()) {
        throw httpError(
          503,
          `sandbox "${name}" is ${existing.state} but no S3 archive store is configured — restore is impossible until one is configured in the console settings`,
        );
      }
      if (existing.state === 'archived') {
        archiver.beginRestore(existing);
      }
      const restoring = findByName(db, name);
      if (!restoring) {
        throw httpError(500, `sandbox "${name}" vanished mid-slot`);
      }
      return {
        status: 'restoring',
        row: restoring,
        // The fallback covers the crash-zombie instant before the next
        // reconcile flips the row back to archived; at runtime a restoring
        // row always has a live task.
        progress: archiver.progressOf(existing.id) ?? {
          phase: 'downloading',
          percent: 0,
        },
      };
    }
    if (existing) {
      // Wake whatever cold state it is in (a single jump back to active),
      // then refresh the idle clock — an acquire is what "activity" means.
      // Requested template and metadata are not applied: like policy, they
      // take effect only when this acquire creates the sandbox (metadata
      // has its own update verb, updateMetadata). Mounts likewise: a
      // declaration lands only at birth; updateMounts is its update verb.
      const awake = await wakeSandbox(db, executor, existing, watchers);
      const row = touch(db, awake.id);
      return {
        status: 'ready',
        created: false,
        prefilled: false,
        row,
        shell: await shellMountsFor(row),
        staged: await stagedFor(row),
      };
    }

    // No count-based cap: a ledger row is not a resource (design record
    // #23 — stopped rows cost only disk, archived ones nothing local), and
    // the physical ceilings each have their own reading: the data disk's
    // free space and the host's CPU and memory, which the gateway places
    // by and the operator watches through getHostMetrics.

    // Reality first, ledger second: bring the container up, then record
    // it. If create fails, no row was written — the next acquire retries
    // from a clean slate.
    //
    // UUID, never an autoincrement (ids must survive sharding); its
    // alphabet is safe everywhere an id will land — Docker names, file
    // names, DNS labels.
    const id = randomUUID();
    // The override's pinned knobs travel; absent knobs stay absent so the
    // executor's live default (resources()) is the single fallback — and
    // the row stores NULL, keeping the sandbox on the fleet-wide knob.
    const prefillHome =
      template !== null &&
      config.DORMICE_HOME_PREFILL_TEMPLATES.includes(template);
    // Dormice#33: an empty declaration is no declaration — the executor is
    // asked exactly what it always was, and the row stores NULL (P5).
    const declared =
      mounts !== undefined && !isEmptyMounts(mounts)
        ? canonicalMounts(mounts)
        : undefined;
    await executor.create(id, {
      image: resolveImage(db, template),
      prefillHome,
      ...spec,
      ...(declared ? { mounts: declared } : {}),
      // The phases inside the executor log against the ledger name and
      // this request, not the bare id — a 30s birth must be readable as
      // pull vs prefill vs launch from the journal alone (Dormice#4).
      origin: { name, reqId },
    });
    const row = createSandbox(db, {
      id,
      name,
      nodeId: config.DORMICE_NODE_ID,
      policy,
      template,
      metadata,
      spec,
      mounts: declared ? serializeMounts(declared) : null,
    });
    return {
      status: 'ready',
      created: true,
      prefilled: prefillHome,
      row,
      shell: await shellMountsFor(row),
      staged: await stagedFor(row),
    };
  }

  // The gate every verb that uses an existing sandbox (exec, file ops)
  // passes first: 404 for an unknown key — these verbs are not creators, an
  // unknown key is more likely a typo than an intent to build a sandbox as
  // a side effect — and 409 for one only acquire can bring back.
  function usableRow(name: string): SandboxRow {
    const existing = findByName(db, name);
    if (!existing) {
      throw httpError(404, `no sandbox named "${name}" — acquire it first`);
    }
    if (existing.state === 'archived' || existing.state === 'restoring') {
      // The native restore path is acquire's poll loop; a use verb neither
      // blocks for minutes nor starts restores on the side.
      throw httpError(
        409,
        `sandbox "${name}" is ${existing.state} — call acquireSandbox and poll until it is ready`,
      );
    }
    return existing;
  }

  // Wakes whatever cold state the sandbox is in and refreshes its idle
  // clock. Must be called while holding the key's slot EXCLUSIVELY.
  async function wakeForUse(name: string): Promise<SandboxRow> {
    const awake = await wakeSandbox(db, executor, usableRow(name), watchers);
    return touch(db, awake.id);
  }

  // Runs a use verb's `work` on the awake sandbox under runInUse's slot
  // discipline (#20): SHARED with the sandbox's other I/O while it is
  // already awake — colliding only on `paths` — and escalated to the
  // exclusive slot (wakeForUse) when it needs a real wake. Lifecycle verbs
  // hold the slot exclusively, so neither half ever overlaps a destroy,
  // freeze or rebuild.
  function inUse<T>(
    name: string,
    label: string,
    paths: readonly string[],
    work: (row: SandboxRow) => Promise<T>,
  ): Promise<T> {
    return runInUse(
      locks,
      name,
      { label, paths },
      {
        probe: async () => {
          const awake = await probeAwake(executor, usableRow(name), watchers);
          return awake && touch(db, awake.id);
        },
        wake: () => wakeForUse(name),
      },
      work,
    );
  }

  // Native API convention: RPC style — every operation is a POST to a
  // camelCase verb route, input and output entirely in the body, route name
  // identical to the SDK method name. By construction this can never collide
  // with the E2B compatibility surface (/sandboxes/:id, /filesystem.*, ...).
  app.post(
    '/acquireSandbox',
    {
      schema: {
        body: acquireRequestSchema,
        response: {
          200: acquireResponseSchema,
          400: z.object({ message: z.string() }),
          502: z.object({ message: z.string() }),
        },
      },
    },
    async (request, reply) => {
      const {
        name,
        policy: override,
        template,
        metadata,
        spec,
        mounts,
      } = request.body;

      // Validate the policy before taking the key's slot, so a queued
      // rejection can only come from the work itself, never from another
      // request's bad input. Also validates on the wake path: an invalid
      // override is the caller's mistake even when it would not apply, and
      // deserves a 400, not a silent ignore.
      let policy: LifecyclePolicy;
      try {
        policy = resolvePolicy(
          override,
          readRuntimeSettings(db).defaultPolicy,
          archiveEnabled(db),
        );
      } catch (error) {
        if (error instanceof ZodError) {
          // The override passed shape validation but the merged policy broke
          // the ordering rule — the caller's mistake, reported as such.
          return reply.code(400).send({
            message: `invalid lifecycle policy: ${error.issues
              .map((issue) => issue.message)
              .join('; ')}`,
          });
        }
        if (error instanceof ArchiveDisabledError) {
          return reply.code(400).send({
            message: `invalid lifecycle policy: ${error.message}`,
          });
        }
        throw error;
      }

      // Same placement as the policy check: an unknown template is the
      // caller's mistake and answers 400 before the slot, on the wake path
      // too — never silently ignored.
      if (template !== undefined && !findTemplate(db, template)) {
        return reply.code(400).send({
          message: `unknown template '${template}' — register it first`,
        });
      }

      // Same placement again (Dormice#33): shape errors are the schema's
      // 400; an unknown dataset is this check's — on the wake path too,
      // where the declaration would not apply.
      const unknown = unknownDatasets(mounts);
      if (unknown.length > 0) {
        return reply.code(400).send({
          message: `unknown dataset '${unknown[0]}' — dataset mounts need the dataset registered on this node (not available yet)`,
        });
      }

      // Queue wait vs slot work split at the task's own first line: the
      // wait is contention on the name's slot (a retry held behind a slow
      // birth reads as wait, not work), the rest is provisioning. Both
      // numbers ride the acquired line — Dormice#4's phases decompose the
      // work; this decomposes the wait from it.
      const enqueuedAt = Date.now();
      let queueMs = 0;
      const outcome = await locks.run(
        name,
        async () => {
          queueMs = Date.now() - enqueuedAt;
          try {
            return await findOrCreate(
              name,
              policy,
              template ?? null,
              serializeMetadata(metadata),
              spec,
              mounts,
              request.id,
            );
          } catch (error) {
            // Dormice#25: classified before the HTTP mapping below turns an
            // ImagePullError into a plain 502.
            lifecycleMetrics().error('acquire', classifyLifecycleError(error));
            // A template whose registry will not serve it fails the create,
            // not the caller: 502, upstream, naming the source. The wake
            // path lands in the same catch — a cold sandbox of a stale
            // template cannot be woken either.
            if (error instanceof ImagePullError) {
              throw httpError(502, error.message);
            }
            throw error;
          }
        },
        { label: 'acquireSandbox' },
      );
      if (outcome.status === 'restoring') {
        return {
          status: 'restoring' as const,
          // Only an already-archived sandbox restores — never a fresh one.
          created: false,
          sandbox: view(outcome.row),
          progress: outcome.progress,
        };
      }
      // One success line per acquire, so a journal can be reconciled against
      // creations (without it a created sandbox leaves no trace and reads
      // as a dropped line). `created` tells new from reused; queueMs and
      // acquireMs say where the time went at this layer — the executor's
      // create-phase lines (same reqId) decompose the rest.
      const acquireMs = Date.now() - enqueuedAt;
      request.log.info(
        {
          id: outcome.row.id,
          template: outcome.row.template,
          created: outcome.created,
          prefilled: outcome.prefilled,
          queueMs,
          acquireMs,
        },
        'sandbox acquired',
      );
      // Dormice#25: the same acquireMs, summed — `acquire` for every ready
      // answer, `prewarm_acquire` for the reused ones (created: false).
      lifecycleMetrics().observe('acquire', acquireMs);
      if (!outcome.created) {
        lifecycleMetrics().observe('prewarm_acquire', acquireMs);
      }
      return {
        status: 'ready' as const,
        created: outcome.created,
        sandbox: view(outcome.row, outcome.shell, outcome.staged),
      };
    },
  );

  // The observation window: every sandbox with its current lifecycle state.
  // No input; the caller filters.
  app.post(
    '/listSandboxes',
    {
      schema: {
        response: { 200: listSandboxesResponseSchema },
      },
    },
    async () => {
      // One defaults read for the whole listing, not one per row.
      const defaults = readRuntimeSettings(db).sandboxDefaults;
      return {
        sandboxes: listSandboxes(db).map((row) =>
          toSandbox(row, self, defaults),
        ),
      };
    },
  );

  // One sandbox's point-in-time resource reading — the native twin of the
  // E2B metrics endpoint. Observation never wakes anything: a frozen
  // sandbox is measured as it sleeps (its cgroup accounting stays
  // readable); with no running container there is nothing to measure and
  // the answer is an honest null. The past lives one verb down, in
  // getSandboxMetricsHistory.
  app.post(
    '/getSandboxMetrics',
    {
      schema: {
        body: getSandboxMetricsRequestSchema,
        response: { 200: getSandboxMetricsResponseSchema },
      },
    },
    async (request) => {
      const { name } = request.body;
      const row = findByName(db, name);
      if (!row) {
        throw httpError(404, `no sandbox named "${name}" — acquire it first`);
      }
      if (row.state !== 'active' && row.state !== 'frozen') {
        return { sample: null };
      }
      const m = await executor.metrics(row.id);
      return { sample: { timestamp: new Date().toISOString(), ...m } };
    },
  );

  // The sampled past of one sandbox, sliced by an optional ISO window
  // (default: the last hour) and bucketed past 360 points — each bucket
  // reporting per-field maxima, because history readers hunt spikes and
  // averages erase them. An unsampled window answers an empty array; the
  // native face never takes a live reading to fill silence (the E2B face
  // does, as compatibility politeness — the asymmetry is deliberate).
  // History is keyed by the sandbox id under the hood, so it survives rebuilds.
  app.post(
    '/getSandboxMetricsHistory',
    {
      schema: {
        body: getSandboxMetricsHistoryRequestSchema,
        response: { 200: getSandboxMetricsHistoryResponseSchema },
      },
    },
    async (request) => {
      const { name, start, end } = request.body;
      const row = findByName(db, name);
      if (!row) {
        throw httpError(404, `no sandbox named "${name}" — acquire it first`);
      }
      const { startIso, endIso, startMs, endMs } = resolveWindow(
        start,
        end,
        3600_000,
        new Date(),
      );
      const rows = querySandboxSamples(db, row.id, startIso, endIso);
      const bucketSeconds = resolveBucketSeconds(rows.length, startMs, endMs);
      const sliced =
        bucketSeconds === null
          ? rows
          : bucketSamples(rows, startMs, bucketSeconds);
      return {
        samples: sliced.map(({ sandboxId: _, at, ...metrics }) => ({
          timestamp: at,
          ...metrics,
        })),
        bucketSeconds,
      };
    },
  );

  // Every measurable sandbox in one answer: the list view's food. Readings
  // run in parallel because one docker-stats sample costs about a second —
  // serial would scale the answer with the fleet. Presence means measured:
  // colder states are absent (same honesty as getSandboxMetrics's null),
  // and a container that vanishes mid-reading is skipped, not invented —
  // any code must expect containers to disappear at any moment.
  app.post(
    '/listSandboxMetrics',
    {
      schema: {
        body: listSandboxMetricsRequestSchema,
        response: { 200: listSandboxMetricsResponseSchema },
      },
    },
    async () => {
      const rows = listSandboxes(db).filter(
        (row) => row.state === 'active' || row.state === 'frozen',
      );
      const samples = await Promise.all(
        rows.map(async (row) => {
          try {
            const m = await executor.metrics(row.id);
            return {
              sandboxName: row.name,
              sandboxId: row.id,
              sample: { timestamp: new Date().toISOString(), ...m },
            };
          } catch {
            return null;
          }
        }),
      );
      return { samples: samples.filter((s) => s !== null) };
    },
  );

  // Every sandbox's image lineage in one answer: which image the current
  // shell was born from, next to what the next shell would boot. The born
  // image is a property of the shell and deliberately not a ledger column,
  // so it is read from reality on demand — in parallel, like the metrics
  // batch above. Rows that cannot have a container (archived, restoring)
  // skip the executor call outright; for the rest a vanished container
  // reads as null, not a guess. Observation never wakes anything.
  app.post(
    '/listSandboxImages',
    {
      schema: {
        body: listSandboxImagesRequestSchema,
        response: { 200: listSandboxImagesResponseSchema },
      },
    },
    async () => {
      const images = await Promise.all(
        listSandboxes(db).map(async (row) => {
          // resolveImage is the one arbiter of template -> image; undefined
          // means the fleet's base image, which the executor resolves live
          // (its baseImage view over the copy, main.ts).
          const nextImage =
            resolveImage(db, row.template) ?? executor.baseImage();
          let image: string | null = null;
          if (row.state !== 'archived' && row.state !== 'restoring') {
            try {
              image = await executor.imageOf(row.id);
            } catch {
              // Reading failed mid-vanish: no shell to report, same as null.
              image = null;
            }
          }
          return {
            sandboxName: row.name,
            sandboxId: row.id,
            image,
            nextImage,
            // A row without a shell is not upgradable: its very next boot
            // resolves the current image by itself. rebuildSandbox is the
            // front door for the rest.
            upgradable: image !== null && image !== nextImage,
          };
        }),
      );
      return { images };
    },
  );

  app.post(
    '/execCommand',
    {
      schema: {
        body: execCommandRequestSchema,
        response: { 200: execCommandResponseSchema },
      },
    },
    async (request) => {
      const { name, command, timeoutSeconds, cwd, env } = request.body;

      // Only the wake takes the key's queue slot — shared while the
      // sandbox is already awake (no file paths: it collides with no other
      // I/O, #20), exclusive when it needs a real wake, the same
      // serialization story as acquire. The exec itself runs OUTSIDE the
      // slot: a command may legally run for hours, and holding the slot
      // would block destroy and every other verb for its whole duration.
      // The heartbeat keeps the scanner away; a concurrent destroy mid-exec
      // removes the container and this exec fails with the executor's
      // honest error — accepted, not defended against.
      const row = await inUse(name, 'execCommand', [], async (awake) => awake);

      const stopHeartbeat = startExecHeartbeat(
        db,
        row.id,
        row.freezeAfterSeconds,
      );
      try {
        return await meterStage('exec', () =>
          executor.exec(row.id, {
            command,
            timeoutSeconds,
            cwd,
            env,
          }),
        );
      } finally {
        stopHeartbeat();
        try {
          // The command itself was the activity: the idle countdown starts
          // when it ends, not when it started.
          touch(db, row.id);
        } catch {
          // Released mid-exec; the exec's own result or error tells the story.
        }
      }
    },
  );

  // Maps the executor's typed file errors onto HTTP, message untouched.
  function throwFileHttpError(error: unknown): never {
    if (error instanceof FileNotFoundError) throw httpError(404, error.message);
    if (error instanceof NotAFileError) throw httpError(400, error.message);
    if (error instanceof FileTooLargeError) throw httpError(413, error.message);
    if (error instanceof PermissionDeniedError)
      throw httpError(403, error.message);
    throw error;
  }

  // The file verbs run ENTIRELY inside the key's queue slot, unlike exec:
  // a file operation's work is bounded (48 MiB against a local ext4 —
  // seconds at worst), so holding the slot is cheap and buys the same
  // guarantees acquire enjoys — the scanner cannot freeze the sandbox
  // mid-write and a concurrent destroy queues up behind us instead of
  // removing the container under our feet. No heartbeat needed. The slot
  // is held SHARED (inUse, #20): file verbs on other paths and exec's wake
  // run alongside instead of queueing behind a long write; two verbs on one
  // path — or a path and its ancestor — still run in arrival order.
  app.post(
    '/writeFiles',
    {
      // The one total gate for a batch; per-file size is the schema's job.
      bodyLimit: WRITE_FILES_BODY_LIMIT_BYTES,
      schema: {
        body: writeFilesRequestSchema,
        response: { 200: writeFilesResponseSchema },
      },
    },
    async (request) => {
      const { name, files } = request.body;
      return inUse(
        name,
        'writeFiles',
        files.map((file) => resolveSandboxPath(file.path)),
        async (row) => {
          try {
            await executor.writeFiles(
              row.id,
              files.map((file) => ({
                path: file.path,
                content: Buffer.from(file.contentBase64, 'base64'),
              })),
            );
          } catch (error) {
            throwFileHttpError(error);
          }
          touch(db, row.id);
          return {
            files: files.map((file) => ({
              path: resolveSandboxPath(file.path),
            })),
          };
        },
      );
    },
  );

  // The single-file form of writeFiles: same slot, same executor call, no
  // array ceremony. The transport gate is shared with the batch — the
  // schema's per-file cap is the real limit.
  app.post(
    '/writeFile',
    {
      bodyLimit: WRITE_FILES_BODY_LIMIT_BYTES,
      schema: {
        body: writeFileRequestSchema,
        response: { 200: writeFileResponseSchema },
      },
    },
    async (request) => {
      const { name, path, contentBase64 } = request.body;
      return inUse(
        name,
        'writeFile',
        [resolveSandboxPath(path)],
        async (row) => {
          try {
            await executor.writeFiles(row.id, [
              { path, content: Buffer.from(contentBase64, 'base64') },
            ]);
          } catch (error) {
            throwFileHttpError(error);
          }
          touch(db, row.id);
          return { path: resolveSandboxPath(path) };
        },
      );
    },
  );

  app.post(
    '/readFile',
    {
      schema: {
        body: readFileRequestSchema,
        response: { 200: readFileResponseSchema },
      },
    },
    async (request) => {
      const { name, path } = request.body;
      return inUse(
        name,
        'readFile',
        [resolveSandboxPath(path)],
        async (row) => {
          let content: Buffer;
          try {
            content = await executor.readFile(row.id, path);
          } catch (error) {
            throwFileHttpError(error);
          }
          touch(db, row.id);
          return {
            path: resolveSandboxPath(path),
            contentBase64: content.toString('base64'),
          };
        },
      );
    },
  );

  // Batch reads are all or nothing (see readFilesRequestSchema): the first
  // failing path aborts the call through throwFileHttpError, and the running
  // total is gated so a broad glob cannot buffer the daemon into the ground.
  app.post(
    '/readFiles',
    {
      schema: {
        body: readFilesRequestSchema,
        response: { 200: readFilesResponseSchema },
      },
    },
    async (request) => {
      const { name, paths } = request.body;
      return inUse(
        name,
        'readFiles',
        paths.map((path) => resolveSandboxPath(path)),
        async (row) => {
          const files: { path: string; contentBase64: string }[] = [];
          let totalBytes = 0;
          for (const path of paths) {
            let content: Buffer;
            try {
              content = await executor.readFile(row.id, path);
            } catch (error) {
              throwFileHttpError(error);
            }
            totalBytes += content.length;
            if (totalBytes > READ_FILES_TOTAL_LIMIT_BYTES) {
              throw httpError(
                413,
                `readFiles batch exceeds the ${READ_FILES_TOTAL_LIMIT_BYTES}-byte total limit at "${resolveSandboxPath(path)}" — split it into smaller calls`,
              );
            }
            files.push({
              path: resolveSandboxPath(path),
              contentBase64: content.toString('base64'),
            });
          }
          touch(db, row.id);
          return { files };
        },
      );
    },
  );

  app.post(
    '/rebuildSandbox',
    {
      schema: {
        body: rebuildSandboxRequestSchema,
        response: { 200: rebuildSandboxResponseSchema },
      },
    },
    async (request) => {
      const { name } = request.body;
      // The whole verb holds the key's slot, like the file verbs: seconds of
      // executor work at worst, and the slot keeps the scanner and a
      // concurrent destroy from moving the sandbox under our feet.
      return locks.run(
        name,
        async () => {
          const existing = findByName(db, name);
          if (!existing) {
            // Not a creator and not a destroyer: an unknown key is a typo,
            // not a goal state — same manners as exec.
            throw httpError(
              404,
              `no sandbox named "${name}" — acquire it first`,
            );
          }
          if (existing.state === 'archived' || existing.state === 'restoring') {
            // An archived sandbox has no container to swap; it already meets
            // rebuild's promise (its next wake builds from the current image).
            throw httpError(
              409,
              `sandbox "${name}" is ${existing.state} — it has no container to rebuild`,
            );
          }
          const row = await rebuildSandbox(db, executor, existing, watchers);
          request.log.info({ sandbox: name, id: row.id }, 'sandbox rebuilt');
          return { sandbox: view(row) };
        },
        { label: 'rebuildSandbox' },
      );
    },
  );

  app.post(
    '/updatePolicy',
    {
      schema: {
        body: updatePolicyRequestSchema,
        response: {
          200: updatePolicyResponseSchema,
          400: z.object({ message: z.string() }),
        },
      },
    },
    async (request, reply) => {
      const { name, policy: patch } = request.body;
      // Unlike acquire, the merge base is the STORED policy, so validation
      // must wait for the row — it runs inside the slot, which also keeps a
      // concurrent destroy from deleting the row between check and write.
      const outcome = await locks.run<{ error: string } | { row: SandboxRow }>(
        name,
        async () => {
          const existing = findByName(db, name);
          if (!existing) {
            // Not a creator: an unknown key is a typo, same manners as rebuild.
            throw httpError(
              404,
              `no sandbox named "${name}" — acquire it first`,
            );
          }
          // Legal in every state: policy is a ledger attribute, not a container
          // one — even an archived sandbox's thresholds matter after restore.
          const merged = lifecyclePolicySchema.safeParse({
            freezeAfterSeconds:
              patch.freezeAfterSeconds ?? existing.freezeAfterSeconds,
            stopAfterSeconds:
              patch.stopAfterSeconds !== undefined
                ? patch.stopAfterSeconds
                : existing.stopAfterSeconds,
            archiveAfterSeconds:
              patch.archiveAfterSeconds !== undefined
                ? patch.archiveAfterSeconds
                : existing.archiveAfterSeconds,
          });
          if (!merged.success) {
            return {
              error: `invalid lifecycle policy: ${merged.error.issues
                .map((issue) => issue.message)
                .join('; ')}`,
            };
          }
          if (!archiveEnabled(db) && merged.data.archiveAfterSeconds !== null) {
            return {
              error:
                'invalid lifecycle policy: archiving requires an S3 archive store — configure one in the console settings first',
            };
          }
          const before = {
            freezeAfterSeconds: existing.freezeAfterSeconds,
            stopAfterSeconds: existing.stopAfterSeconds,
            archiveAfterSeconds: existing.archiveAfterSeconds,
          } as const;
          const changed = (
            [
              'freezeAfterSeconds',
              'stopAfterSeconds',
              'archiveAfterSeconds',
            ] as const
          ).filter((knob) => before[knob] !== merged.data[knob]);
          if (changed.length === 0) {
            // The goal state already holds; a no-op writes no history.
            return { row: existing };
          }
          const row = updatePolicy(db, existing.id, merged.data);
          const fmt = (seconds: number | null) =>
            seconds === null ? 'never' : `${seconds}s`;
          request.log.info(
            { sandbox: name, id: row.id, policy: merged.data },
            `sandbox policy changed: ${changed
              .map(
                (knob) =>
                  `${knob.replace('AfterSeconds', '')} ${fmt(before[knob])} -> ${fmt(merged.data[knob])}`,
              )
              .join(', ')}`,
          );
          return { row };
        },
      );
      if ('error' in outcome) {
        return reply.code(400).send({ message: outcome.error });
      }
      return { sandbox: view(outcome.row) };
    },
  );

  app.post(
    '/updateSpec',
    {
      schema: {
        body: updateSpecRequestSchema,
        response: { 200: updateSpecResponseSchema },
      },
    },
    async (request) => {
      const { name, spec: patch } = request.body;
      // updatePolicy's manners: merge over the STORED columns, inside the
      // slot so a concurrent destroy cannot delete the row between check
      // and write. A pure ledger write — no container work, no wake, no
      // touch; the next cold wake converges the shell (lifecycle.ts).
      const row = await locks.run(
        name,
        async () => {
          const existing = findByName(db, name);
          if (!existing) {
            // Not a creator: an unknown key is a typo, same manners as rebuild.
            throw httpError(
              404,
              `no sandbox named "${name}" — acquire it first`,
            );
          }
          // Legal in every state: spec is a ledger attribute, not a container
          // one — an archived sandbox's spec matters after restore. Omitted
          // knobs keep their stored value; null pins back to "follow the
          // global default". No cross-field rule, so the schema's positive
          // check is the whole validation.
          const merged = {
            cpus: patch.cpus !== undefined ? patch.cpus : existing.cpus,
            memoryGb:
              patch.memoryGb !== undefined ? patch.memoryGb : existing.memoryGb,
          };
          if (
            merged.cpus === existing.cpus &&
            merged.memoryGb === existing.memoryGb
          ) {
            // The goal state already holds; a no-op writes no history.
            return existing;
          }
          const updated = updateSpec(db, existing.id, merged);
          const fmt = (value: number | null) =>
            value === null ? 'default' : String(value);
          const changed = [
            ...(merged.cpus !== existing.cpus
              ? [`cpus ${fmt(existing.cpus)} -> ${fmt(merged.cpus)}`]
              : []),
            ...(merged.memoryGb !== existing.memoryGb
              ? [
                  `memoryGb ${fmt(existing.memoryGb)} -> ${fmt(merged.memoryGb)}`,
                ]
              : []),
          ];
          request.log.info(
            { sandbox: name, id: updated.id, spec: merged },
            `sandbox spec changed: ${changed.join(', ')}; applies at the next cold wake`,
          );
          return updated;
        },
        { label: 'updateSpec' },
      );
      return { sandbox: view(row) };
    },
  );

  // Dormice#33: the declaration's update verb — updateSpec's manners. A
  // pure ledger write (replace, not merge): no container work, no wake, no
  // touch; the next cold wake's convergence swaps the shell, and
  // rebuildSandbox is the "now" door. Legal in every state: like spec, the
  // declaration is a ledger attribute an archived sandbox carries across
  // its restore.
  app.post(
    '/updateMounts',
    {
      schema: {
        body: updateMountsRequestSchema,
        response: {
          200: updateMountsResponseSchema,
          400: z.object({ message: z.string() }),
        },
      },
    },
    async (request, reply) => {
      const { name, mounts } = request.body;
      // acquire's placement: needs no row, answers before the slot.
      const unknown = unknownDatasets(mounts);
      if (unknown.length > 0) {
        return reply.code(400).send({
          message: `unknown dataset '${unknown[0]}' — dataset mounts need the dataset registered on this node (not available yet)`,
        });
      }
      const row = await locks.run(
        name,
        async () => {
          const existing = findByName(db, name);
          if (!existing) {
            throw httpError(
              404,
              `no sandbox named "${name}" — acquire it first`,
            );
          }
          const current = parseMounts(existing.mounts);
          if (mountsEqual(current, mounts)) {
            // The goal state already holds; a no-op writes no history.
            return existing;
          }
          // A row that never declared anything and is asked for nothing
          // stays NULL (caught above); one that did and is cleared keeps a
          // non-NULL "{}", so its next wake still asks the shell and swaps
          // the declared binds away.
          const updated = updateMounts(
            db,
            existing.id,
            serializeMounts(mounts),
          );
          request.log.info(
            {
              sandbox: name,
              id: updated.id,
              from: existing.mounts,
              to: updated.mounts,
            },
            'sandbox mounts changed; applies at the next cold wake',
          );
          return updated;
        },
        { label: 'updateMounts' },
      );
      return { sandbox: view(row) };
    },
  );

  // Dormice#33: host-side staging into a private read-only mount (design
  // §2.1 stage 1a). Never enters the container — any container state, or
  // none, will do — so it neither wakes nor touches: staging is not the
  // sandbox's activity. Exclusive slot: it must not race a destroy or an
  // archive removing the sources, and two batches into one sandbox's
  // quota must not interleave.
  app.post(
    '/stageMountFiles',
    {
      // writeFiles' body ceiling: a batch of base64 files is the same shape.
      bodyLimit: WRITE_FILES_BODY_LIMIT_BYTES,
      schema: {
        body: stageMountFilesRequestSchema,
        response: {
          200: stageMountFilesResponseSchema,
          400: z.object({ message: z.string() }),
          409: z.object({ message: z.string() }),
          413: z.object({ message: z.string() }),
          500: stageMountFilesErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const { name, mount, files } = request.body;
      return locks.run(
        name,
        async () => {
          const existing = usableRow(name);
          const declared = parseMounts(existing.mounts);
          const entry = declared?.readonly?.find((m) => m.name === mount);
          if (entry?.source.kind !== 'private') {
            throw httpError(
              400,
              `sandbox "${name}" declares no private read-only mount "${mount}" — declare it (acquire or updateMounts) first`,
            );
          }
          let stagedBytes: number;
          try {
            ({ stagedBytes } = await executor.stageMountFiles(
              existing.id,
              mount,
              files.map((f) => ({
                path: f.path,
                content: Buffer.from(f.contentBase64, 'base64'),
              })),
            ));
          } catch (error) {
            if (error instanceof MountStageError) {
              throw httpError(
                error.reason === 'quota' ? 413 : 400,
                error.message,
              );
            }
            if (error instanceof MountPublishError) {
              // Review F5 part 2: a host error mid-publish — or before it,
              // with a take-back the host refused (r5) — is ours (5xx).
              // Each file holds its old or its new bytes, never torn; the
              // body names which, path by path as the request gave them
              // (r4), and the batch retried whole converges: leftover
              // temps are tried again for removal before the retry's quota
              // check (r5). Its unpublished paths alone only when the
              // message offers them (r6): not when `unpublished` is empty
              // (a directory fsync failed after every rename), nor when a
              // directory fsync failed too, nor after a failure before
              // publishing (r7: no directory synced at all).
              request.log.error(
                {
                  err: error,
                  sandbox: name,
                  mount,
                  published: error.published.length,
                  unpublished: error.unpublished.length,
                },
                'request failed',
              );
              return reply.code(500).send({
                message: error.message,
                published: error.published,
                unpublished: error.unpublished,
              });
            }
            throw error;
          }
          return {
            files: files.map((f) => ({ path: `${l0Target(mount)}/${f.path}` })),
            stagedBytes,
          };
        },
        { label: 'stageMountFiles' },
      );
    },
  );

  app.post(
    '/updateTemplate',
    {
      schema: {
        body: updateTemplateRequestSchema,
        response: {
          200: updateTemplateResponseSchema,
          400: z.object({ message: z.string() }),
        },
      },
    },
    async (request, reply) => {
      const { name, template } = request.body;
      // Same placement as acquire's template check — needs no row, so it
      // answers 400 before the slot; an unknown template is the caller's
      // mistake, never silently ignored. null needs no check: detaching to
      // the base image is always legal.
      if (template !== null && !findTemplate(db, template)) {
        return reply.code(400).send({
          message: `unknown template '${template}' — register it first`,
        });
      }
      // updateSpec's manners: inside the slot so a concurrent destroy
      // cannot delete the row between check and write. A pure ledger write
      // — no container work, no wake, no touch; the next cold wake
      // converges the shell (lifecycle.ts).
      const row = await locks.run(
        name,
        async () => {
          const existing = findByName(db, name);
          if (!existing) {
            // Not a creator: an unknown key is a typo, same manners as rebuild.
            throw httpError(
              404,
              `no sandbox named "${name}" — acquire it first`,
            );
          }
          // Legal in every state: template is a ledger attribute, not a
          // container one — an archived sandbox's template matters after
          // restore, when its next wake resolves the boot image.
          if (existing.template === template) {
            // The goal state already holds; a no-op writes no history.
            return existing;
          }
          const updated = updateTemplate(db, existing.id, template);
          const fmt = (t: string | null) => (t === null ? 'base image' : t);
          request.log.info(
            { sandbox: name, id: updated.id, template },
            `sandbox template changed: ${fmt(existing.template)} -> ${fmt(template)}; applies at the next cold wake`,
          );
          return updated;
        },
        { label: 'updateTemplate' },
      );
      return { sandbox: view(row) };
    },
  );

  app.post(
    '/expandDisk',
    {
      schema: {
        body: expandDiskRequestSchema,
        response: {
          200: expandDiskResponseSchema,
          400: z.object({ message: z.string() }),
        },
      },
    },
    async (request, reply) => {
      const { name, diskGb } = request.body;
      // The whole verb holds the key's slot: the grow is bounded physical
      // work (seconds — sparse image truncate + filesystem grow), and the
      // slot keeps the scanner and a concurrent destroy away mid-resize.
      const outcome = await locks.run<{ error: string } | { row: SandboxRow }>(
        name,
        async () => {
          const existing = findByName(db, name);
          if (!existing) {
            throw httpError(
              404,
              `no sandbox named "${name}" — acquire it first`,
            );
          }
          if (existing.state === 'restoring') {
            // The restore task owns the half-built disk; growing under it
            // would race the extraction — same dent as destroy's.
            throw httpError(
              409,
              'sandbox is restoring; retry when it finishes',
            );
          }
          const current = resolveSpec(
            existing,
            readRuntimeSettings(db).sandboxDefaults,
          ).diskGb;
          if (diskGb < current) {
            return {
              error: `expandDisk only grows: requested ${diskGb} GiB is below the ${current} GiB in force — a smaller filesystem cannot promise the bytes already on it survive`,
            };
          }
          if (diskGb === current && existing.diskGb !== null) {
            // The goal state already holds; a no-op writes no history.
            // (An equal request on a NULL row still falls through: it pins
            // the size, so a later cut to the global default cannot shrink
            // this sandbox's entitlement on paper.)
            return { row: existing };
          }
          if (existing.state !== 'archived') {
            // Reality first, ledger second. An archived sandbox has no
            // local disk — only the ledger moves, and the restore opens
            // the disk at the recorded size (archiver.runRestore).
            await executor.growDisk(existing.id, diskGb);
          }
          const row = setDiskGb(db, existing.id, diskGb);
          // The equal-size pin deserves its own words: "10 GiB -> 10 GiB"
          // reads like nothing happened, but something did — the sandbox
          // left the fleet-wide knob for a size of its own.
          request.log.info(
            { sandbox: name, id: row.id, diskGb },
            `sandbox ${
              diskGb === current
                ? `disk pinned at ${diskGb} GiB (was following the global default)`
                : `disk ${current} GiB -> ${diskGb} GiB`
            }${
              existing.state === 'archived'
                ? ' (ledger only — the restore opens the disk at the recorded size)'
                : ''
            }`,
          );
          return { row };
        },
      );
      if ('error' in outcome) {
        return reply.code(400).send({ message: outcome.error });
      }
      return { sandbox: view(outcome.row) };
    },
  );

  app.post(
    '/updateMetadata',
    {
      schema: {
        body: updateMetadataRequestSchema,
        response: { 200: updateMetadataResponseSchema },
      },
    },
    async (request) => {
      const { name, metadata } = request.body;
      const serialized = serializeMetadata(metadata);
      // Inside the slot for the same reason as updatePolicy: a concurrent
      // destroy must not delete the row between check and write.
      const row = await locks.run(
        name,
        async () => {
          const existing = findByName(db, name);
          if (!existing) {
            // Not a creator: an unknown key is a typo, same manners as rebuild.
            throw httpError(
              404,
              `no sandbox named "${name}" — acquire it first`,
            );
          }
          if ((existing.metadata ?? null) === serialized) {
            // The goal state already holds; a no-op writes no history.
            return existing;
          }
          const updated = updateMetadata(db, existing.id, serialized);
          request.log.info(
            { sandbox: name, id: updated.id, metadata },
            'sandbox metadata replaced',
          );
          return updated;
        },
        { label: 'updateMetadata' },
      );
      return { sandbox: view(row) };
    },
  );

  app.post(
    '/destroySandbox',
    {
      schema: {
        body: destroySandboxRequestSchema,
        response: { 200: destroySandboxResponseSchema },
      },
    },
    async (request) => {
      const { name } = request.body;
      // Same slot as acquire and the scanner: two parallel destroys of one
      // key queue up — the first destroys, the second re-checks and reports
      // the goal state honestly instead of tripping over a half-destroyed
      // sandbox.
      return locks.run(
        name,
        async () => {
          const existing = findByName(db, name);
          if (!existing) {
            // Idempotent like acquire: the desired end state — no sandbox
            // under this key — already holds.
            return { destroyed: false };
          }
          if (existing.state === 'restoring') {
            // The one documented dent in destroy's idempotence: tearing the
            // half-built disk down would race the restore task over it. The
            // task finishes in seconds to minutes; retry then.
            throw httpError(
              409,
              'sandbox is restoring; retry when it finishes',
            );
          }
          await destroySandbox(
            db,
            executor,
            existing.id,
            archiver?.currentStore() ?? null,
            watchers,
          );
          request.log.info(
            { sandbox: name, id: existing.id },
            'sandbox destroyed',
          );
          return { destroyed: true };
        },
        { label: 'destroySandbox' },
      );
    },
  );
};
