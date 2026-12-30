import multipart from '@fastify/multipart';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { findById } from '../../db/ledger';
import { statusOf } from '../../http-error';
import { allowCorsOrigin } from '../cors';
import type { E2bDeps } from '../deps';
import { E2bError, verifyEnvdToken } from '../protocol';
import { authenticateSignedQuery, type SignedFileQuery } from '../signing';
import { e2bView } from '../view';
import { registerFileRoutes } from './files';
import { registerFilesystemRoutes } from './filesystem';
import { registerProcessRoutes } from './process';
import {
  createEnvdContext,
  sandboxIdOf,
  UPLOAD_PARSER_OPTIONS,
} from './shared';
import { registerWatchRoutes } from './watch';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** An envd route that answers without the sandbox's access token. /health is the only one. */
    open?: boolean;
    /**
     * An envd route a browser comes to with a signed URL: the URL's query
     * may stand in for the access token, and the answers carry CORS. The
     * /files routes (files.ts).
     */
    signedUrl?: boolean;
  }
}

/**
 * The envd surface: what the official SDK reaches through its `sandboxUrl`
 * option. One origin serves every sandbox — the SDK attaches an
 * E2b-Sandbox-Id header to every request, so no wildcard DNS is needed.
 * Connect RPC rides the JSON codec (the SDK sets useBinaryFormat: false);
 * files ride plain HTTP. The daemon itself plays the role of envd — there
 * is no agent inside the container.
 *
 * This file owns the surface-wide machinery (parsers, auth, error dialect,
 * /health); each protocol face lives in its own route file.
 */
export const e2bEnvdRoutes: FastifyPluginAsyncZod<E2bDeps> = async (
  app,
  deps,
) => {
  const { db } = deps;
  await app.register(multipart, UPLOAD_PARSER_OPTIONS);

  // Connect streaming requests arrive enveloped; keep the raw bytes.
  app.addContentTypeParser(
    'application/connect+json',
    { parseAs: 'buffer' },
    (_request, payload, done) => done(null, payload),
  );
  // Octet-stream uploads pass through as a stream: nothing materializes.
  app.addContentTypeParser(
    'application/octet-stream',
    (_request, payload, done) => done(null, payload),
  );

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof E2bError) {
      return reply
        .code(error.statusCode)
        .send({ code: error.code, message: error.message });
    }
    const status = statusOf(error);
    if (status >= 500) {
      request.log.error(error, 'e2b envd request failed');
    }
    return reply.code(status).send({
      code: status === 400 ? 'invalid_argument' : 'internal',
      message: (error as Error).message,
    });
  });
  // A route this face does not serve is `unimplemented`, never
  // `not_found`: on this face not_found is about a file or a process, and
  // both official SDKs act on it — files.exists() answered false for a
  // file that was there and commands.kill() false for a process that was
  // running, when the route itself was the thing missing (measured with
  // e2b 2.31, 2026-11-20). The control plane's 501, for the same reason
  // (control.ts).
  app.setNotFoundHandler((request, reply) => {
    reply.code(501).send({
      code: 'unimplemented',
      message: `${request.method} ${request.url} is not implemented by Dormice`,
    });
  });

  // The file face is the routes that say so (config.signedUrl), as /health
  // says it is open: which route a request is, the router decides, once.
  // A hook that read the URL's text for itself ended the path at the
  // first '?', where the router ends it at the first '?' or '#' — so
  // `POST /process.Process/Start#/files?…&signature=…` was a file request
  // to the hook and a process start to the router, and a signed upload
  // URL, minted to write one path, opened every POST route of its sandbox
  // to whoever held it, wherever a '#' reaches this server unescaped
  // (found by review, 2026-11-18).
  //
  // CORS rides in FRONT of auth on the file face (hooks run in
  // registration order): a browser must be able to read the 401, or every
  // refusal collapses into an opaque "CORS error" (see cors.ts).
  app.addHook('onRequest', async (request, reply) => {
    if (request.routeOptions.config.signedUrl === true) allowCorsOrigin(reply);
  });

  // Auth: X-Access-Token must be the HMAC minted for exactly this sandbox.
  // /health stays open like real envd's — it is how isRunning() probes —
  // and says so itself, on its own route (config.open below): the route
  // the request matched is asked, never the URL.
  // The URL carries the query, and a hook that let through whatever
  // ended in "/health" let through `GET /files?path=…&x=/health` — any
  // file of any sandbox, read as any user, by whoever knew its id, which
  // every preview URL spells out (found by review, 2026-11-17; in since
  // the surface's first day). Preflights pass by necessity: browsers send
  // them credential-less, so there is nothing to judge — the actual
  // request is.
  app.addHook('onRequest', async (request) => {
    if (request.routeOptions.config.open === true) return;
    if (request.method === 'OPTIONS') return;
    const sandboxId = sandboxIdOf(request);
    const header = request.headers['x-access-token'];
    const token = Array.isArray(header) ? header[0] : header;
    if (!token) {
      // Real envd's file routes accept either credential; token-less file
      // requests may present the signed-URL query instead, judged against
      // exactly the header's sandbox (the pin — a signature minted for
      // another sandbox opens nothing here).
      const query = request.query as SignedFileQuery;
      if (request.routeOptions.config.signedUrl === true && query.signature) {
        authenticateSignedQuery({
          db,
          signingSecret: deps.envdSigningSecret,
          query,
          operation: request.method === 'GET' ? 'read' : 'write',
          pinnedSandboxId: sandboxId,
        });
        return;
      }
      throw new E2bError(401, 'unauthenticated', 'invalid envd access token');
    }
    if (!verifyEnvdToken(deps.envdSigningSecret, sandboxId, token)) {
      throw new E2bError(401, 'unauthenticated', 'invalid envd access token');
    }
  });

  app.get('/health', { config: { open: true } }, async (request, reply) => {
    // No auth, no wake — a probe must stay cheap and honest. 502 = not
    // running, the exact signal isRunning() keys on.
    const header = request.headers['e2b-sandbox-id'];
    const id = Array.isArray(header) ? header[0] : header;
    const row = id ? findById(db, id) : undefined;
    if (!row || e2bView(row, new Date()) !== 'running') {
      return reply
        .code(502)
        .send({ code: 'unavailable', message: 'sandbox is not running' });
    }
    return reply.code(204).send();
  });

  const ctx = createEnvdContext(deps);
  registerFileRoutes(app, ctx);
  registerFilesystemRoutes(app, ctx);
  registerWatchRoutes(app, ctx);
  registerProcessRoutes(app, ctx);
};
