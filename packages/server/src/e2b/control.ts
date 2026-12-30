import { randomUUID } from 'node:crypto';
import {
  compareListed,
  decodeListCursor,
  encodeListCursor,
} from '@dormice/shared';
import type { FastifyError } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  createSandbox,
  findById,
  findByName,
  listSandboxes,
  setDeadline,
  setPausedByUser,
  touch,
} from '../db/ledger';
import { bucketSamples, querySandboxSamples } from '../db/metrics';
import type { SandboxRow } from '../db/schema';
import {
  archiveEnabled,
  type NodeSettings,
  readRuntimeSettings,
} from '../db/settings';
import { findTemplate, resolveImage } from '../db/templates';
import { resolveBucketSeconds, resolveWindow } from '../history';
import { statusOf } from '../http-error';
import {
  destroySandbox,
  freezeSandbox,
  provisionSandbox,
  stopSandbox,
  wakeSandbox,
} from '../lifecycle';
import { resolvePolicy } from '../policy';
import { resolveSpec } from '../spec';
import { type E2bDeps, joinRestore } from './deps';
import {
  apiError,
  E2bError,
  ENVD_VERSION,
  isApiKey,
  mintEnvdToken,
} from './protocol';
import { e2bView } from './view';

/**
 * The E2B control plane: what the official SDK calls api.e2b.app for.
 * Mounted under /e2b/api; the SDK reaches it through its `apiUrl` option.
 * Faithful by default — timeouts kill, kill destroys. What Dormice adds is
 * opt-in: metadata.name makes create idempotent (it lifts no deadline),
 * autoPause parks a sandbox at its deadline where it would be killed.
 */

/** The Dormice extension key: metadata.name makes create idempotent. */
const SANDBOX_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

/** Seconds; E2B's default sandbox TTL. */
const DEFAULT_TIMEOUT_SECONDS = 300;

const timeoutSchema = z
  .number()
  .int()
  .positive()
  .max(30 * 24 * 60 * 60);

// .loose(): the v2 SDK sends fields we deliberately ignore (secure,
// autoResume, network, ...) — tolerating them is what "two URLs and it
// works" requires; acting on them is tracked feature by feature. Except
// where ignoring one would leave the caller without what was asked for
// (unservedOption, below).
const createBodySchema = z
  .object({
    templateID: z.string().optional(),
    timeout: timeoutSchema.optional(),
    metadata: z.record(z.string(), z.string()).optional(),
    envVars: z.record(z.string(), z.string()).optional(),
    autoPause: z.boolean().optional(),
    autoPauseMemory: z.boolean().optional(),
    // The client exposes a mount map but sends an array of mount descriptors.
    volumeMounts: z
      .array(z.object({ path: z.string(), name: z.string() }))
      .optional(),
  })
  .loose();

/**
 * What a create asked for that this layer cannot give, by the SDK option's
 * name — or null. Tolerating an option we do not act on is right while the
 * caller loses nothing by it; these three are the ones that take something
 * away when ignored, without a word: a sandbox asked to have no internet
 * access, or to reach only some hosts, had all of it; a preview URL asked
 * to be closed to the public was open (found by review, 2026-11-17).
 * Refused instead, by name; volumeMounts has its own 501 in the create
 * route (a feature this executor does not have, not a bad request).
 * The SDK's defaults — allow_internet_access true, no network block — ask
 * for nothing and pass.
 */
function unservedOption(body: Record<string, unknown>): string | null {
  if (body.allow_internet_access === false) return 'allowInternetAccess: false';
  const network = (body.network ?? {}) as Record<string, unknown>;
  for (const rule of ['allowOut', 'denyOut'] as const) {
    const hosts = network[rule];
    if (Array.isArray(hosts) && hosts.length > 0) return `network.${rule}`;
  }
  if (network.allowPublicTraffic === false) {
    return 'network.allowPublicTraffic: false';
  }
  return null;
}

const timeoutBodySchema = z.object({ timeout: timeoutSchema }).loose();

// A body is optional on both, and "none" comes in two shapes: no body at
// all (the /v2 connect's contract) and a JSON null (what e2b 2.28's
// static pause sends).
const connectBodySchema = z
  .object({ timeout: timeoutSchema.optional() })
  .loose()
  .nullish();

const pauseBodySchema = z
  .object({ memory: z.boolean().optional() })
  .loose()
  .nullish();

const listQuerySchema = z.object({
  metadata: z.string().optional(),
  state: z.string().optional(),
  limit: z.coerce.number().int().positive().max(1000).default(100),
  nextToken: z.string().optional(),
});

const notFound = (sandboxId: string) =>
  apiError(404, `sandbox "${sandboxId}" not found`);

export const e2bControlRoutes: FastifyPluginAsyncZod<E2bDeps> = async (
  app,
  {
    config,
    db,
    executor,
    locks,
    watchers,
    archiver,
    envdSigningSecret,
    isCredential,
  },
) => {
  const restoreFailed = (message: string) => apiError(502, message);
  app.addHook('onRequest', async (request, reply) => {
    const presented = request.headers['x-api-key'];
    const key = Array.isArray(presented) ? presented[0] : presented;
    if (!isApiKey(isCredential, key)) {
      await reply.code(401).send({ code: 401, message: 'invalid API key' });
    }
  });

  // The E2B error dialect: every non-2xx body is { code, message } — the
  // SDK's handleApiError reads both. Scoped here; the native { message }
  // dialect stays untouched outside /e2b.
  app.setErrorHandler((error: FastifyError | E2bError, request, reply) => {
    if (error instanceof E2bError) {
      return reply
        .code(error.statusCode)
        .send({ code: error.code, message: error.message });
    }
    const status = statusOf(error);
    if (status >= 500) {
      request.log.error(error, 'e2b control request failed');
    }
    // openapi shape: the body's code mirrors the numeric status.
    return reply.code(status).send({ code: status, message: error.message });
  });
  // A call this control plane does not serve is 501, never 404: on this
  // face 404 has one meaning, and the SDK reads it — `updateNetwork()` and
  // `createSnapshot()` on a running sandbox threw SandboxNotFoundError
  // (measured with e2b 2.31, 2026-11-19), which a caller answers by
  // making a new sandbox and leaving the live one. Every route that is
  // served answers its own 404 for a sandbox that is not there.
  app.setNotFoundHandler((request, reply) => {
    reply.code(501).send({
      code: 501,
      message: `${request.method} ${request.url} is not implemented by Dormice`,
    });
  });

  // getHost()'s raw material: the SDK builds <port>-<sandboxId>.<domain>
  // from this field. Present only while a wildcard domain is in force —
  // read from the ledger per response (the console can set and clear it
  // live); an unconfigured feature is honestly absent, never guessed at.
  function domainField(sandboxDomain: string | null) {
    return sandboxDomain ? { domain: sandboxDomain } : {};
  }

  // What the views report as the sandbox's template. E2B's alias is the
  // template's human name — present only when a registered template was
  // used; a base sandbox echoes the base image's name as its templateID,
  // the honest pre-templates behavior kept for round-trips (the fleet's
  // base image, resolved live — the executor's view over the copy).
  function templateFields(row: SandboxRow) {
    return {
      templateID: row.template ?? executor.baseImage(),
      ...(row.template ? { alias: row.template } : {}),
    };
  }

  /** What create and connect answer with. */
  function sessionView(row: SandboxRow) {
    return {
      sandboxID: row.id,
      // The node identity. The JS SDK never reads this field, but the
      // Python SDK's generated models hard-require it on every sandbox
      // response — its absence is a KeyError before user code runs
      // (measured 2026-07-10: the whole Python suite died on create).
      clientID: row.nodeId,
      ...templateFields(row),
      envdVersion: ENVD_VERSION,
      envdAccessToken: mintEnvdToken(envdSigningSecret, row.id),
      ...domainField(readRuntimeSettings(db).sandboxDomain),
    };
  }

  /** What getInfo and list answer with. */
  function infoView(
    row: SandboxRow,
    state: 'running' | 'paused',
    { sandboxDefaults, sandboxDomain }: NodeSettings,
  ) {
    // The ledger's live knobs, not the env seeds — CPU/memory apply at
    // each container launch, so the current values are what a sandbox
    // actually runs (or will run) with; the domain rides the same read.
    // Resolved per sandbox: a pinned spec wins, NULL follows the defaults.
    const spec = resolveSpec(row, sandboxDefaults);
    return {
      sandboxID: row.id,
      // Required by the Python SDK's models, like clientID above.
      clientID: row.nodeId,
      ...templateFields(row),
      metadata: row.metadata ? JSON.parse(row.metadata) : {},
      state,
      startedAt: row.createdAt,
      // No deadline (a natively-acquired immortal sandbox) reports a year
      // out, so SDK-side "expired?" arithmetic never trips.
      endAt:
        row.deadlineAt ??
        new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      cpuCount: spec.cpus,
      memoryMB: Math.round(spec.memoryGb * 1024),
      diskSizeMB: Math.round(spec.diskGb * 1024),
      envdVersion: ENVD_VERSION,
      ...domainField(sandboxDomain),
    };
  }

  /**
   * Looks a sandbox up as the protocol sees it. A row whose kill-deadline
   * has passed is protocol-dead — 404, exactly what the SDK expects of a
   * timed-out sandbox — even while the scanner's physical teardown is still
   * a sweep away.
   */
  function findLive(sandboxId: string): {
    row: SandboxRow;
    state: 'running' | 'paused';
  } {
    const row = findById(db, sandboxId);
    if (!row) throw notFound(sandboxId);
    const state = e2bView(row, new Date());
    if (state === 'dead') throw notFound(sandboxId);
    return { row, state };
  }

  /**
   * connect's TTL rule: only ever extended, never shortened. And only for
   * sandboxes the E2B surface created (they always carry onDeadline):
   * a natively-acquired sandbox is immortal by its owner's choice, and the
   * compat surface must not quietly impose a deadline on it.
   */
  function extendDeadline(row: SandboxRow, timeoutSeconds: number): void {
    if (row.onDeadline === null) return;
    const candidate = Date.now() + timeoutSeconds * 1000;
    const current = row.deadlineAt ? Date.parse(row.deadlineAt) : 0;
    if (candidate > current) {
      setDeadline(db, row.id, {
        deadlineAt: new Date(candidate).toISOString(),
        onDeadline: row.onDeadline,
      });
    }
  }

  // A connect may beat the scanner to an expired filesystem-only pause.
  // Drop in-memory work before extending the deadline in that case too.
  async function resume(row: SandboxRow): Promise<SandboxRow> {
    if (
      row.onDeadline === 'pause' &&
      !row.autoPauseMemory &&
      row.deadlineAt !== null &&
      Date.parse(row.deadlineAt) <= Date.now()
    ) {
      if (row.state === 'active')
        row = await freezeSandbox(db, executor, row.id);
      if (row.state === 'frozen') {
        row = await stopSandbox(db, executor, row.id, watchers);
      }
    }
    return wakeSandbox(db, executor, row, watchers);
  }

  // Two spellings of one route: e2b ≤ 2.50 creates on /sandboxes, and
  // from 2.51 on /v2/sandboxes — the same body less the SDK's own
  // defaults, which this handler has always supplied (the timeout, kill
  // at the deadline). Unserved, the package "straight from npm" failed
  // at its first call (measured with e2b 2.64.0, 2026-11-20).
  for (const url of ['/sandboxes', '/v2/sandboxes'])
    app.post(
      url,
      { schema: { body: createBodySchema } },
      async (request, reply) => {
        const body = request.body;
        // Refuse before a new disk or an idempotent wake can be mistaken
        // for a mount: a volume the caller asked for is a feature this
        // executor does not have, not a bad request.
        if (body.volumeMounts?.length) {
          throw apiError(
            501,
            'volumeMounts requires persistent volumes, which this executor does not support',
          );
        }
        const unserved = unservedOption(body);
        if (unserved !== null) {
          throw apiError(
            400,
            `${unserved} is not implemented by Dormice — the sandbox would be created without it, so it is not created; see "Not implemented" in the E2B differences page`,
          );
        }
        const timeoutSeconds = body.timeout ?? DEFAULT_TIMEOUT_SECONDS;
        const requestedKey = body.metadata?.name;
        if (
          requestedKey !== undefined &&
          !SANDBOX_NAME_PATTERN.test(requestedKey)
        ) {
          throw apiError(
            400,
            `invalid metadata.name "${requestedKey}": expected 1-64 chars of [a-zA-Z0-9._-]`,
          );
        }
        const name = requestedKey ?? `e2b-${randomUUID()}`;

        // The name-reuse path may find an archived sandbox; the join
        // brings it back before the slot work below wakes it as usual.
        if (requestedKey !== undefined) {
          await joinRestore(
            archiver,
            findByName(db, requestedKey),
            restoreFailed,
          );
        }

        // templateID resolution: a registered name wins; 'base', the base
        // image's own name (we have always echoed it as templateID, so it must
        // round-trip) and absence mean the base image; anything else is 404 —
        // the SDK default is the literal string 'base', so `Sandbox.create()`
        // with no template lands on the base image by name, not by fallback.
        let template: string | null = null;
        if (body.templateID !== undefined) {
          if (findTemplate(db, body.templateID)) {
            template = body.templateID;
          } else if (
            body.templateID !== 'base' &&
            body.templateID !== executor.baseImage()
          ) {
            throw apiError(404, `template '${body.templateID}' not found`);
          }
        }

        const row = await locks.run(name, async () => {
          const existing = findByName(db, name);
          if (existing && e2bView(existing, new Date()) !== 'dead') {
            // The Dormice extension: same key, same sandbox — an acquire in
            // E2B clothes. Stored metadata/envs stay (same principle as the
            // native policy's "override applies at creation only"); the
            // deadline is extended like a connect.
            const awake = await resume(existing);
            extendDeadline(awake, timeoutSeconds);
            return touch(db, awake.id);
          }
          if (existing) {
            // Protocol-dead but not yet reaped: E2B semantics say it is gone,
            // so finish the job and build fresh under the same key.
            await destroySandbox(
              db,
              executor,
              existing.id,
              archiver?.currentStore() ?? null,
              watchers,
            );
            request.log.info(
              { sandbox: name, id: existing.id },
              'protocol-dead sandbox reaped by E2B create',
            );
          }

          return provisionSandbox(
            db,
            executor,
            template,
            { image: resolveImage(db, template) },
            (id) =>
              createSandbox(db, {
                id,
                name,
                nodeId: config.DORMICE_NODE_ID,
                policy: resolvePolicy(
                  undefined,
                  readRuntimeSettings(db).defaultPolicy,
                  archiveEnabled(db),
                ),
                template,
                metadata:
                  body.metadata && Object.keys(body.metadata).length > 0
                    ? JSON.stringify(body.metadata)
                    : null,
                e2b: {
                  envs:
                    body.envVars && Object.keys(body.envVars).length > 0
                      ? JSON.stringify(body.envVars)
                      : null,
                  deadlineAt: new Date(
                    Date.now() + timeoutSeconds * 1000,
                  ).toISOString(),
                  // Faithful default: E2B kills at the deadline unless the caller
                  // opted into pause (lifecycle.onTimeout='pause' on the wire).
                  onDeadline: body.autoPause ? 'pause' : 'kill',
                  autoPauseMemory: body.autoPauseMemory,
                },
              }),
          );
        });
        return reply.code(201).send(sessionView(row));
      },
    );

  // connect moved with create (above).
  for (const url of ['/sandboxes/:id/connect', '/v2/sandboxes/:id/connect'])
    app.post(
      url,
      { schema: { body: connectBodySchema } },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const before = findLive(id);
        // An archived sandbox resumes through the archiver first — connect
        // then finds it active and the wake below is a no-op. Blocking is the
        // faithful behavior: E2B's connect returns a live sandbox, period.
        await joinRestore(archiver, before.row, restoreFailed);
        const row = await locks.run(before.row.name, async () => {
          const fresh = findById(db, id);
          if (!fresh || e2bView(fresh, new Date()) === 'dead') {
            throw notFound(id);
          }
          const awake = await resume(fresh);
          extendDeadline(
            awake,
            request.body?.timeout ?? DEFAULT_TIMEOUT_SECONDS,
          );
          return touch(db, awake.id);
        });
        // 200 = it was already running, 201 = this connect resumed it.
        return reply
          .code(before.state === 'running' ? 200 : 201)
          .send(sessionView(row));
      },
    );

  app.get('/sandboxes/:id', async (request) => {
    const { id } = request.params as { id: string };
    const { row, state } = findLive(id);
    return infoView(row, state, readRuntimeSettings(db));
  });

  // The SDK sends start/end (unix seconds) to slice a metrics history, and
  // since the sampler landed we have one — the slice is answered from the
  // ledger's samples, bucketed past 360 points like the native history
  // verb (per-field maxima; one ceiling for every consumer). Unix seconds
  // are this surface's dialect: translated to ISO here at the boundary,
  // never inside. loose() still admits the query fields we ignore.
  //
  // A sandbox created moments ago has no samples yet; when the window comes
  // back empty and the sandbox is physically measurable, we take one live
  // reading — real E2B answers data within seconds of creation, and an
  // empty array would read as breakage. The native verb deliberately does
  // NOT do this: the native face reports silence as silence, the fallback
  // is this compatibility surface's politeness alone.
  app.get(
    '/sandboxes/:id/metrics',
    {
      schema: {
        querystring: z
          .object({
            // Bounded to what a JS Date can represent (±8.64e15 ms, so
            // ±8.64e12 s): past it new Date().toISOString() throws, and
            // garbage input deserves a 400 at the door, never a 500 — the
            // same rejection the native verbs get from isoTimestampSchema.
            start: z.coerce
              .number()
              .int()
              .gte(-8_640_000_000_000)
              .lte(8_640_000_000_000)
              .optional(),
            end: z.coerce
              .number()
              .int()
              .gte(-8_640_000_000_000)
              .lte(8_640_000_000_000)
              .optional(),
          })
          .loose(),
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const { start, end } = request.query as {
        start?: number;
        end?: number;
      };
      const { row } = findLive(id);
      const measurable = row.state === 'active' || row.state === 'frozen';

      const now = new Date();
      const { startIso, endIso, startMs, endMs } = resolveWindow(
        start === undefined
          ? row.createdAt
          : new Date(start * 1000).toISOString(),
        end === undefined ? undefined : new Date(end * 1000).toISOString(),
        0, // E2B always has a start, even when the caller omits it.
        now,
      );
      const rows = querySandboxSamples(db, row.id, startIso, endIso);
      const bucketSeconds = resolveBucketSeconds(rows.length, startMs, endMs);
      const sliced =
        bucketSeconds === null
          ? rows
          : bucketSamples(rows, startMs, bucketSeconds);

      if (sliced.length > 0) {
        return sliced.map((sample) => ({
          timestamp: sample.at,
          timestampUnix: Math.floor(Date.parse(sample.at) / 1000),
          cpuCount: sample.cpuCount,
          cpuUsedPct: sample.cpuUsedPct,
          memUsed: sample.memUsedBytes,
          memTotal: sample.memTotalBytes,
          memCache: sample.memCacheBytes,
          diskUsed: sample.diskUsedBytes,
          diskTotal: sample.diskTotalBytes,
        }));
      }

      // Physical stopped/archived with no history in the window: nothing is
      // running to measure, and measuring must never wake a sandbox
      // (observation is not activity — the same principle that keeps list
      // from waking). [] is the honest answer, and a legal one to the SDK.
      // The live fallback also only applies when the window reaches "now" —
      // a reading taken now must not answer for an explicitly past window.
      const windowIncludesNow =
        now.getTime() >= startMs && now.getTime() <= endMs;
      if (!measurable || !windowIncludesNow) return [];
      const m = await executor.metrics(row.id);
      return [
        {
          timestamp: now.toISOString(),
          timestampUnix: Math.floor(now.getTime() / 1000),
          cpuCount: m.cpuCount,
          cpuUsedPct: m.cpuUsedPct,
          memUsed: m.memUsedBytes,
          memTotal: m.memTotalBytes,
          memCache: m.memCacheBytes,
          diskUsed: m.diskUsedBytes,
          diskTotal: m.diskTotalBytes,
        },
      ];
    },
  );

  app.delete('/sandboxes/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    // kill = destroy, for real: container, disk and row gone. Persistence
    // on the E2B surface is "don't kill" (autoPause / metadata.name), never a
    // kill that secretly keeps data.
    const { row } = findLive(id);
    if (row.state === 'restoring') {
      // A mid-restore teardown would race the task over the half-built
      // disk; join it first. The outcome is irrelevant — we are deleting
      // either way, and a failed restore parks the row back on archived,
      // whose destroy below deletes the S3 object.
      await archiver?.restoreJoin(id).catch(() => {});
    }
    await locks.run(row.name, async () => {
      const fresh = findById(db, id);
      if (!fresh) throw notFound(id);
      await destroySandbox(
        db,
        executor,
        fresh.id,
        archiver?.currentStore() ?? null,
        watchers,
      );
      request.log.info(
        { sandbox: fresh.name, id: fresh.id },
        'sandbox destroyed via E2B kill',
      );
    });
    return reply.code(204).send();
  });

  app.post(
    '/sandboxes/:id/timeout',
    { schema: { body: timeoutBodySchema } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { row } = findLive(id);
      // A sandbox its user paused has no clock to set — the pause took
      // it off (ledger.ts setPausedByUser) — and the connect that
      // resumes it gives it one.
      if (row.pausedByUser) {
        throw apiError(
          409,
          'sandbox is paused — connect resumes it, and sets its timeout',
        );
      }
      // setTimeout overwrites in both directions, measured from now — but
      // only for E2B-created sandboxes; native ones stay immortal.
      if (row.onDeadline !== null) {
        setDeadline(db, row.id, {
          deadlineAt: new Date(
            Date.now() + request.body.timeout * 1000,
          ).toISOString(),
          onDeadline: row.onDeadline,
        });
      }
      return reply.code(204).send();
    },
  );

  app.post(
    '/sandboxes/:id/pause',
    { schema: { body: pauseBodySchema } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const before = findLive(id);
      if (before.state === 'paused') {
        // The SDK reads a 409 as "already paused" and answers false.
        throw apiError(409, 'sandbox is already paused');
      }
      // The restore finishes under the same key. Wait outside it so the
      // completion cannot undo a pause we have already acknowledged.
      if (before.row.state === 'restoring') {
        await joinRestore(archiver, before.row, restoreFailed);
      }
      await locks.run(before.row.name, async () => {
        const { row: fresh, state } = findLive(id);
        if (state === 'paused')
          throw apiError(409, 'sandbox is already paused');
        if (fresh.state === 'restoring') {
          throw apiError(503, 'sandbox restore is in progress');
        }
        let current = fresh;
        if (current.state === 'active') {
          current = await freezeSandbox(db, executor, current.id);
        }
        // keepMemory:false maps to stopped: filesystem only, cold boot on
        // resume — physically exactly what E2B promises for it.
        if (request.body?.memory === false && current.state === 'frozen') {
          await stopSandbox(db, executor, current.id, watchers);
        }
        setPausedByUser(db, fresh.id, true);
      });
      return reply.code(204).send();
    },
  );

  app.get(
    '/v2/sandboxes',
    { schema: { querystring: listQuerySchema } },
    async (request, reply) => {
      const { metadata, state, limit, nextToken } = request.query;
      const wanted = new Set(
        (state ? state.split(',') : ['running', 'paused']).map((s) => s.trim()),
      );
      // The filter arrives as a query string inside a query parameter —
      // and each key and value in it percent-encoded once more: both
      // official SDKs encode the pairs themselves before building the
      // string (the JavaScript one's encodeURIComponent, then
      // URLSearchParams; the Python one's quote, then urlencode), and the
      // real control plane takes that layer off as well. Without it a
      // value was compared with its own escapes still on, and a filter
      // on anything but letters and digits — an email, a path, a space —
      // found nothing, silently. A part that is no valid encoding is
      // taken as written.
      const plain = (part: string) => {
        try {
          return decodeURIComponent(part);
        } catch {
          return part;
        }
      };
      const filters = [...new URLSearchParams(metadata ?? '')].map(
        ([key, value]) => [plain(key), plain(value)] as const,
      );

      const now = new Date();
      const all = listSandboxes(db)
        .map((row) => ({ row, state: e2bView(row, now) }))
        .filter(
          (item): item is { row: SandboxRow; state: 'running' | 'paused' } => {
            if (item.state === 'dead' || !wanted.has(item.state)) return false;
            if (filters.length === 0) return true;
            const meta: Record<string, string> = item.row.metadata
              ? JSON.parse(item.row.metadata)
              : {};
            return filters.every(([key, value]) => meta[key] === value);
          },
        )
        .map((item) => ({
          ...item,
          sandboxID: item.row.id,
          startedAt: item.row.createdAt,
        }))
        .sort(compareListed);

      // The page after the sandbox the cursor names (shared e2b-list.ts
      // has why it is a sandbox and not an offset).
      const after =
        nextToken === undefined || nextToken === ''
          ? null
          : decodeListCursor(nextToken);
      if (nextToken !== undefined && nextToken !== '' && after === null) {
        throw apiError(
          400,
          'invalid nextToken — pass back the x-next-token of the previous page unchanged',
        );
      }
      const from =
        after === null
          ? 0
          : all.findIndex((item) => compareListed(item, after) > 0);
      const page = from === -1 ? [] : all.slice(from, from + limit);
      const last = page.at(-1);
      if (from !== -1 && from + limit < all.length && last !== undefined) {
        // The v2 pagination protocol: the cursor lives in this header; its
        // absence is what means "no next page".
        reply.header('x-next-token', encodeListCursor(last));
      }
      const settings = readRuntimeSettings(db);
      return page.map((item) => infoView(item.row, item.state, settings));
    },
  );
};
