import http from 'node:http';
import nodePath from 'node:path';
import {
  GATEWAY_ONLY_VERBS,
  type LifecycleHealth,
  lifecycleHealthSchema,
} from '@dormice/shared';
import fastify, {
  type FastifyError,
  type FastifyServerFactory,
  LogController,
} from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { type Logger, pino } from 'pino';
import { z } from 'zod';
import type { Archiver } from './archive/archiver';
import { requireApiAuth, tokensEqual } from './auth';
import type { Config } from './config';
import type { Db } from './db/db';
import { getOrCreateSigningSecret } from './db/secrets';
import { registerE2bCompat } from './e2b';
import { ProcessTable } from './e2b/process-table';
import { WatcherTable } from './e2b/watcher-table';
import type { Executor } from './executor/executor';
import { statusOf } from './http-error';
import type { KeyedQueue } from './keyed-queue';
import { envdTokenRoutes } from './routes/envd-token';
import { hostRoutes } from './routes/host';
import { lookupRoutes } from './routes/lookup';
import { sandboxRoutes } from './routes/sandboxes';
import { templateUsersRoutes } from './routes/template-users';
import { upgradeRoutes } from './routes/upgrade';
import { createSandboxProxy } from './sandbox-proxy';
import { Updater } from './updater';
import { readBuildInfo } from './version';

export interface AppDeps {
  config: Config;
  /** The ledger, holding a configuration copy (db/settings.ts applyNodeConfig) — main.ts waits for one before building the app; tests apply one. */
  db: Db;
  executor: Executor;
  /**
   * The per-sandbox serialization point, shared with the heartbeat's
   * scanner and reconciler — one instance for the whole daemon, or the
   * serialization silently splits into parallel universes.
   */
  locks: KeyedQueue;
  /**
   * Tests turn logging off with `false`; the daemon passes its own pino
   * instance, which it also hands to the executor — one logger, created
   * before anything that needs it.
   */
  logger?: boolean | Logger;
  /** Tests may inspect the one daemon-wide watcher registry. */
  watchers?: WatcherTable;
  /**
   * The archive/restore engine. Whether archiving is AVAILABLE is not its
   * presence but its enabled() — a live read of the copy's S3 settings,
   * so a bundle that turns archiving on applies without a restart.
   * Optional purely as a test convenience: many app tests exercise no
   * archive path, and to them an absent archiver equals a disabled one
   * (both make archiveEnabled(db) the sole adjudicator refuse).
   */
  archiver?: Archiver;
  /**
   * The daemon's own upgrade window. main.ts injects one that knows the
   * checkout the daemon runs from; the default knows no checkout, so
   * checkUpgrade answers an honest checkError instead of comparing (or
   * fetching over) whatever repository the process happens to sit in —
   * tests must never reach the network by accident.
   */
  updater?: Updater;
  /**
   * The two lifecycle loops' health (heartbeat.ts), which /healthz answers
   * alongside its "ok". The daemon wires its Heartbeat; a test without one
   * gets the plain "ok" the probe has always answered.
   */
  lifecycleHealth?: () => LifecycleHealth;
}

/**
 * Builds the Fastify instance with zod wired in as validator and serializer:
 * route schemas are plain zod schemas (the same ones @dormice/shared
 * exports), so request validation, TypeScript types and — later — OpenAPI
 * docs all derive from a single definition.
 *
 * The node's face (design record #22, 2026-09-14): the sandbox verbs, the
 * host's observation verbs, its own upgrade, and the two read-only
 * questions its gateway asks on its own account (lookupSandbox,
 * templateUsers) — behind one credential, the fleet token. Everything
 * that configures the fleet (settings, templates, API keys, domains, the
 * console and its sessions) is the gateway's; a key a caller presents is
 * judged there, and toward this node the gateway speaks the fleet token.
 *
 * Building the app is separate from listening so tests can inject requests
 * without opening a port.
 */
/**
 * The daemon's own reason one-click is off: an upgrade is a real
 * install's move (install.sh, systemd, a Docker host), never a test
 * double's — an e2e daemon on the fake executor must not be able to
 * re-run install.sh on a developer's machine.
 */
export function fakeExecutorUnavailable(
  executor: 'fake' | 'docker',
): string | undefined {
  return executor === 'docker'
    ? undefined
    : 'one-click upgrade is for a real install (docker executor) — this daemon runs the fake executor';
}

export function buildApp({
  config,
  db,
  executor,
  locks,
  logger = true,
  watchers = new WatcherTable(),
  archiver,
  updater = new Updater({
    repoDir: null,
    build: readBuildInfo(),
    statusDir: nodePath.join(config.DORMICE_DATA_DIR, 'upgrade'),
    unavailable: fakeExecutorUnavailable(config.DORMICE_EXECUTOR),
  }),
  lifecycleHealth,
}: AppDeps) {
  // Always a pino instance (booleans are normalized into one): two fastify()
  // call shapes would give the instance two different types.
  const loggerInstance =
    typeof logger === 'boolean' ? pino({ enabled: logger }) : logger;
  // Process and watcher tables are per-daemon state. The watcher table is
  // also the single deferred-cleanup registry every wake path consults.
  const processes = new ProcessTable();

  // The sandbox port proxy sits in front of routing — it triages by Host
  // header, so it must see the request before Fastify's router 404s a
  // wildcard host's arbitrary path. Mounted unconditionally: the domain is
  // a live setting of the copy, so the proxy must already be in the path
  // when a bundle sets one — with no domain in force, matches() is
  // constantly false and the upgrade hook destroys non-matching sockets
  // exactly as stock Fastify (which never handles upgrades) would.
  // app.inject() bypasses the factory, so the proxy is exercised over real
  // sockets only.
  const proxy = createSandboxProxy({ db, executor, locks, watchers, archiver });
  const serverFactory: FastifyServerFactory = (handler) => {
    const server = http.createServer(
      {
        // Only a sandbox's WebSocket handshake is an upgrade here: any
        // other request that offers one (h2c, from the JDK's HttpClient
        // or `curl --http2`) is answered as the request it is — by the
        // proxy for a sandbox host, by the router otherwise — not cut
        // with no reply (the gateway's app.ts has the finding).
        shouldUpgradeCallback: (req) => proxy.takesUpgrade(req),
      },
      (req, res) => {
        if (proxy.matches(req)) proxy.handleRequest(req, res);
        else handler(req, res);
      },
    );
    // Sandbox WebSockets (dev servers' HMR, notebooks) are the proxy's;
    // what an older Node hands over regardless of the option is cut.
    server.on('upgrade', (req, socket, head) => {
      if (proxy.takesUpgrade(req)) proxy.handleUpgrade(req, socket, head);
      else socket.destroy();
    });
    // No limit on how long a request may take to arrive: Fastify's own
    // default, which it writes only onto a server it made itself — one a
    // factory made keeps Node's, 300 seconds for the whole request, body
    // included. An upload still arriving then was answered 408 and cut,
    // however steadily its bytes came, and every retry died at the same
    // mark: any file that takes a client more than five minutes to send,
    // through the envd face, a signed URL or a sandbox's own port
    // (measured 2026-11-18: a steady upload cut at the limit's first
    // check). What an upload may cost is the disk's to say, and how long
    // one may hang, the in-container deadline's (docker-scripts.ts
    // STREAM_FILE_OP_TIMEOUT_SECONDS); a request's head is still due in
    // Node's sixty seconds.
    server.requestTimeout = 0;
    return server;
  };
  const app = fastify({
    loggerInstance,
    serverFactory,
    // Fastify's two lines per request ("incoming request", "request
    // completed") are off; the onResponse hook below says what a request
    // is worth saying.
    logController: new LogController({ disableRequestLogging: true }),
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // The long-lived streams — attached process streams, streaming WatchDir
  // requests — never end on their own, and Fastify's close waits for every
  // in-flight request. preClose ends them first, each with an honest
  // `unavailable` end-frame (retry after the restart — not `internal`,
  // which says something broke), bounded: a client that has stopped
  // reading cannot hold the restart. The processes themselves are not
  // signaled — they keep running in the sandbox, as they would across any
  // daemon restart; the watchers are stopped, and not resumed. What
  // is still open afterwards (a native execCommand mid-run, a proxied
  // request, an upgraded WebSocket) is the caller's business in main.ts,
  // which cuts the sockets when its grace period ends.
  app.addHook('preClose', async () => {
    await Promise.all([processes.shutdown(), watchers.shutdown()]);
  });

  // The single arbiter for the wire's error shape: every non-2xx body is
  // { message }, whoever produced the error. Without this, Fastify's own
  // validation failures leak its native multi-field shape on routes that
  // declare no error schema — two error dialects on one API.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = statusOf(error);
    if (status >= 500) {
      // 4xx name the caller's mistake and are expected traffic; 5xx are ours.
      request.log.error(error, 'request failed');
    }
    reply.code(status).send({ message: error.message });
  });

  // One line per request that ended in an error status, none for the
  // rest: a healthy daemon's log is what happened to it, not every poll
  // it answered (with Fastify's own two lines per request the Beijing
  // node wrote 74 a second and journald kept 22 hours, measured
  // 2026-09-15; they are off above). A 4xx names the caller's mistake
  // (info); a 5xx is ours (warn) — its error and stack are the error
  // handler's line, this one carries what that line lacks with the
  // request logging off: which request. The path without its query: a
  // signed URL's signature and an envd access token travel there
  // (security rule 5). Nothing about slow requests, on purpose: an
  // execCommand or an attached process stream is legitimately long, and
  // a Docker that hangs surfaces as a 5xx through the deadlines
  // (executor/deadline.ts).
  app.addHook('onResponse', async (request, reply) => {
    const status = reply.statusCode;
    if (status < 400) return;
    request.log[status >= 500 ? 'warn' : 'info'](
      {
        method: request.method,
        path: request.url.split('?')[0],
        statusCode: status,
        elapsedMs: Math.round(reply.elapsedTime),
      },
      'request ended in an error status',
    );
  });
  // A verb that answers at the gateway alone, asked of a node: the 404
  // names the door. The emergency path is ssh to a node and curl its
  // loopback with the fleet token, and an operator on it asking for the
  // keys or the settings should be sent to where they live, not left
  // with a plain "not found" (shared GATEWAY_ONLY_VERBS; the console too,
  // which a node has not served since the second cut).
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0] ?? request.url;
    const atGateway =
      (GATEWAY_ONLY_VERBS as readonly string[]).includes(path.slice(1)) ||
      path === '/console' ||
      path.startsWith('/console/');
    reply.code(404).send({
      message: atGateway
        ? `${path} answers at the gateway (${config.DORMICE_GATEWAY_ENDPOINT}), not on a node`
        : `route ${request.method} ${request.url} not found`,
    });
  });

  // Liveness probe: open by design (probes have no secrets), everything
  // else lives behind the token. 200 means "the daemon serves"; how its
  // lifecycle loops are doing rides along as data, never as the status:
  // an install.sh or systemd watching this probe must not read a
  // reconciliation slowed by a busy dockerd as a dead daemon and restart
  // it — the restart would only add a boot's container list to the load.
  app.get(
    '/healthz',
    {
      schema: {
        response: {
          200: z.object({
            status: z.literal('ok'),
            lifecycle: lifecycleHealthSchema.optional(),
          }),
        },
      },
    },
    async () => ({
      status: 'ok' as const,
      ...(lifecycleHealth ? { lifecycle: lifecycleHealth() } : {}),
    }),
  );

  // The one adjudication of "does this bare credential open the door":
  // the fleet token, constant-time compared — the only credential a node
  // knows (auth.ts). Minted API keys are the gateway's to judge; it
  // forwards under this token. Both faces — the native Bearer header and
  // the E2B X-API-KEY hook — feed this same closure: one truth, two
  // dialects.
  const isCredential = (bare: string): boolean =>
    tokensEqual(bare, config.DORMICE_API_TOKEN);
  const apiAuth = requireApiAuth(isCredential);

  // The envd/signed-URL derivation base. Captured once — unlike a session
  // secret there is no verb that rotates it (see db/secrets.ts) — and NOT
  // the API token: the two credentials must rotate independently.
  const envdSigningSecret = getOrCreateSigningSecret(db);

  app.register(async (api) => {
    api.addHook('onRequest', apiAuth);
    await api.register(sandboxRoutes, {
      config,
      db,
      executor,
      locks,
      watchers,
      archiver,
    });
    await api.register(lookupRoutes, { db, locks, envdSigningSecret });
    await api.register(templateUsersRoutes, { db });
    await api.register(hostRoutes, { config, db, executor });
    await api.register(upgradeRoutes, { updater });
    await api.register(envdTokenRoutes, { envdSigningSecret });
  });

  // The E2B compatibility surface lives beside the native API with its own
  // auth (X-API-KEY / X-Access-Token) and its own error dialect.
  app.register(async (compat) => {
    await registerE2bCompat(compat, {
      config,
      db,
      executor,
      locks,
      processes,
      watchers,
      archiver,
      envdSigningSecret,
      isCredential,
    });
  });

  return app;
}
