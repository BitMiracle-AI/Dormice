import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { refuseUpgrade } from '@dormice/server/upgrade-relay';
import { isEnvdFilesForm, type SignedFileLookup } from '@dormice/shared';
import type { Logger } from 'pino';
import {
  type Classified,
  isOriginForm,
  ORIGIN_FORM_REQUIRED,
  takesUpgrade,
} from './classify';
import {
  type Dialect,
  type RenderedError,
  relay,
  renderError,
  sendPreflight,
} from './errors';
import type { Finder, Found } from './find';
import type { NodeState } from './fleet';
import { forwardStream, forwardUpgrade } from './forward';

export interface RawFacesDeps {
  finder: Finder;
  token: string;
  log: Logger;
}

/** How long a caller refused with "a node did not answer" may wait before asking again — one check-in interval. */
export const RETRY_AFTER_SECONDS = 15;

type ProxyFace = Extract<Classified, { face: 'proxy' }>;
type KeyedFace = Exclude<Classified, { face: 'fastify' }>['face'];

/** What a keyed face learned of the sandbox it was asked for: the node to forward to (and the id the sandbox goes by), or the refusal to answer with. */
type Located = { node: NodeState; id: string } | { refusal: RenderedError };

/**
 * What a keyed face is looking for, in the words its refusals use: how
 * the sentences name it, and what "no node holds it" means on that face.
 */
interface Subject {
  label: string;
  none: RenderedError;
}

/** A sandbox id nobody holds: it may have been destroyed — the daemon's own proxy says "not found" for one it lacks. */
const byId = (id: string): Subject => ({
  label: `sandbox "${id}"`,
  none: {
    status: 502,
    connectCode: 'unavailable',
    message: `sandbox "${id}" is on no node — it may have been destroyed`,
  },
});

/**
 * A signature no node's live sandbox signed is exactly what the door
 * itself calls "invalid signature": a forged one and a destroyed
 * sandbox's read the same at either door (the node's signing.ts skips
 * dead rows), and a browser-direct upload must be able to read the
 * refusal — the door's own 401, its own words.
 */
const bySignature: Subject = {
  label: "the signed URL's sandbox",
  none: {
    status: 401,
    connectCode: 'unauthenticated',
    message: 'invalid signature',
  },
};

/**
 * The faces Fastify never sees — keyed on a header on any path, or on a
 * signature — judged on the raw request the serverFactory hands over:
 *   proxy       the sandbox port proxy, keyed by the Host label (E2B's
 *               getHost() URL, classify.ts): the node holding the id is
 *               found and the request goes there whole — Host kept, since
 *               the node's own proxy keys on it and dials the container
 *               (and on 49983 /files its signed file door pins the sandbox
 *               by it), no credential added, since sandbox traffic is
 *               unauthenticated, as E2B's is: a preview URL exists to be
 *               opened by whoever it is shared with. The node wakes a
 *               frozen sandbox on traffic and answers "not listening" for
 *               a port nobody serves; the gateway adds only where it is.
 *               WebSocket upgrades ride the same way (forwardUpgrade).
 *               The one exception is the browser-direct file form's
 *               preflight, answered at the door (handleRequest below).
 *   envd        E2B's in-sandbox API, keyed by E2b-Sandbox-Id; forwarded
 *               with no credential change (the access token is the node's
 *               own HMAC). Preflights are answered here: the node answers
 *               them without auth, and a preflight that came back 401
 *               without CORS would fail every browser-direct upload.
 *   signedRoot  the bare signed-URL form, `/files?…signature=…` at the
 *               root — what the SDK's uploadUrl/downloadUrl mint off the
 *               API origin they were given, whatever domain is in force,
 *               and what a browser or a curl then opens with nothing but
 *               the query. No sandbox id anywhere in it: the signature is
 *               the identity, and only the secret of the node that minted
 *               it can read it — so every node is asked whose it is
 *               (finder.bySignature) and the request goes whole to the one
 *               whose live sandbox signed it, for its door to judge the
 *               query again in full. Preflights are answered here, as the
 *               envd face's are.
 *
 * Nobody has authenticated to the gateway on these faces — the node
 * judges the credential, after the gateway has picked it — so what the
 * gateway says here describes the sandbox's state and never the fleet: no
 * node id, no endpoint. A sandbox id is handed to browsers in every
 * getHost URL, and the daemon's own proxy says only "not found" for one
 * it lacks. The detail an operator needs goes to the log; the
 * authenticated faces and listNodes name nodes freely.
 *
 * Each face's refusals wear that face's dialect (errors.ts): connect for
 * envd and the signed form (the node's signed door speaks it), and for
 * the proxy the daemon's proxy answer — { message }, 502 — so a caller
 * reads one shape from either door.
 */
export function createRawFaces({ finder, token, log }: RawFacesDeps) {
  /** The one sentence per finding on these faces — generic on purpose (above). */
  function sentence(
    subject: Subject,
    found: Exclude<Found, { kind: 'one' }>,
  ): RenderedError {
    switch (found.kind) {
      case 'conflict':
        return {
          status: 502,
          connectCode: 'unavailable',
          message: `${subject.label} is held by more than one node — routing resumes once an operator destroys one copy (listNodes and the gateway log name them)`,
        };
      case 'none':
        return subject.none;
      case 'unsure':
        return {
          status: 503,
          connectCode: 'unavailable',
          message: `${subject.label}: a node did not answer, so its whereabouts cannot be settled — retry`,
          retryAfterSeconds: RETRY_AFTER_SECONDS,
        };
    }
  }

  /**
   * Finds the sandbox, or the refusal to answer with — the one
   * adjudication both halves of a keyed face make, each writing a refusal
   * in its own medium (a response; a status line on an upgrade's socket).
   * A value, not an exception: the refusal is an answer, not a failure.
   * The lookup itself failing (not a node's silence — the gateway's own
   * bug) is a 500 that sends the operator to the log.
   */
  async function locate(
    subject: Subject,
    find: () => Promise<Found>,
    what: string,
  ): Promise<Located> {
    let found: Found;
    try {
      found = await find();
    } catch (error) {
      log.error(error, `${what}: the lookup itself failed`);
      return {
        refusal: {
          status: 500,
          message:
            'the gateway failed while locating the sandbox — see its log',
        },
      };
    }
    return found.kind === 'one'
      ? { node: found.node, id: found.id }
      : { refusal: sentence(subject, found) };
  }

  /**
   * Finds the sandbox and forwards, or answers the refusal — the one path
   * every keyed face takes. Nothing here may throw: no framework stands
   * behind a raw face, so an escaped rejection would be the process's,
   * not the request's (errors.ts relay answers instead).
   */
  async function route(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    face: KeyedFace,
    subject: Subject,
    find: () => Promise<Found>,
    cors: boolean,
  ): Promise<void> {
    const dialect: Dialect = face === 'proxy' ? 'native' : 'connect';
    const located = await locate(subject, find, `${face} face`);
    if ('refusal' in located) {
      renderError(res, dialect, { ...located.refusal, cors });
      return;
    }
    const { node, id } = located;
    await relay(
      res,
      dialect,
      log,
      async () => {
        await forwardStream(req, res, {
          target: { endpoint: node.endpoint, token },
          credential: 'none',
          preserveHost: face === 'proxy',
        });
      },
      (error) => {
        log.warn(
          {
            sandboxId: id,
            nodeId: node.id,
            endpoint: node.endpoint,
            why: error.why,
          },
          `${face} face: the sandbox's node did not answer`,
        );
        // On E2B's two faces a 502 is one sentence — the sandbox is not
        // running — and both official SDKs act on it without reading
        // further: isRunning() returns false. A node that did not
        // answer says nothing about its sandboxes (it restarts on every
        // upgrade), so it is the 503 the same silence earns when the
        // sandbox had to be asked for (sentence, above) — E2B's own
        // proxy keeps 502 for "was not found" and answers 503 for what
        // passes. The port proxy keeps the daemon's 502.
        return face === 'proxy'
          ? {
              status: 502,
              message: `${subject.label}: its node did not answer (${error.why}) — retry`,
              cors,
            }
          : {
              status: 503,
              connectCode: 'unavailable',
              message: `${subject.label}: its node did not answer (${error.why}) — retry`,
              retryAfterSeconds: RETRY_AFTER_SECONDS,
              cors,
            };
      },
      cors,
    );
  }

  /**
   * The upgrade half of the proxy face: found the same way, then the
   * daemon's own replay (forwardUpgrade). A refusal is a bare status line
   * on the socket — there is no response object on an upgrade — in the
   * same words as the request half's.
   */
  async function upgrade(
    kind: ProxyFace,
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const located = await locate(
      byId(kind.sandboxId),
      () => finder.byId(kind.sandboxId),
      'proxy face (upgrade)',
    );
    // The client left while its sandbox was being found (a lookup round
    // is up to two seconds): nothing to dial the node for.
    if (socket.destroyed) return;
    if ('refusal' in located) {
      refuse(socket, located.refusal);
      return;
    }
    forwardUpgrade(req, socket, head, {
      endpoint: located.node.endpoint,
      token,
    });
  }

  return {
    handleRequest(
      kind: Exclude<Classified, { face: 'fastify' }>,
      req: http.IncomingMessage,
      res: http.ServerResponse,
    ): void {
      switch (kind.face) {
        case 'proxy': {
          // The browser-direct file form (49983 /files, the daemon's
          // signed door) promises CORS on every answer, refusals included,
          // or the browser could not read them; the daemon's proxy answers
          // carry none, and neither do the gateway's for any other host.
          // Its preflight is answered here, as the envd face's is: a
          // preflight is credential-less and asks nothing of the sandbox,
          // and the node would answer it in this very shape (its cors.ts).
          // Forwarded instead, an id on no node earned it the 502 below —
          // which no browser reads on a preflight: it drops the real
          // request, and the readable refusal is never seen (found by
          // review, 2026-09-14). Every other sandbox host's OPTIONS is the
          // sandbox's own: the app inside decides its CORS.
          const direct = isEnvdFilesForm(kind.port, req.url);
          if (direct && req.method === 'OPTIONS') {
            sendPreflight(req, res);
            return;
          }
          const { sandboxId } = kind;
          void route(
            req,
            res,
            'proxy',
            byId(sandboxId),
            () => finder.byId(sandboxId),
            direct,
          );
          return;
        }
        case 'envd': {
          if (req.method === 'OPTIONS') {
            sendPreflight(req, res);
            return;
          }
          const header = req.headers['e2b-sandbox-id'];
          const id = Array.isArray(header) ? header[0] : header;
          if (!id) {
            renderError(res, 'connect', {
              status: 401,
              connectCode: 'unauthenticated',
              message: 'missing E2b-Sandbox-Id header',
              cors: true,
            });
            return;
          }
          void route(req, res, 'envd', byId(id), () => finder.byId(id), true);
          return;
        }
        case 'signedRoot': {
          if (req.method === 'OPTIONS') {
            sendPreflight(req, res);
            return;
          }
          // The door's first rule, applied first here too: without a
          // signature there is nobody to ask for — every node would say
          // no — and the answer is the door's own (signing.ts, in
          // validateSigning order: missing before invalid).
          const signed = signedFileLookupOf(req);
          if (signed === null) {
            renderError(res, 'connect', {
              status: 401,
              connectCode: 'unauthenticated',
              message: 'missing signature query parameter',
              cors: true,
            });
            return;
          }
          void route(
            req,
            res,
            'signedRoot',
            bySignature,
            () => finder.bySignature(signed),
            true,
          );
          return;
        }
      }
    },

    handleUpgrade(
      kind: Classified,
      req: http.IncomingMessage,
      socket: Duplex,
      head: Buffer,
    ): void {
      // First, before anything else: http.Server drops its own error
      // listener from the socket before emitting 'upgrade', so a client
      // that resets here would raise an uncaught ECONNRESET and take the
      // whole gateway down — from an unauthenticated face (the daemon's
      // sandbox-proxy.ts handleUpgrade has the same first line).
      socket.on('error', () => socket.destroy());
      // The request path's first rule (classify.ts isOriginForm), in this
      // path's medium — a status line, there being no response object.
      // Judged ahead of the face: an absolute-form handshake on a sandbox
      // host was replayed into the sandbox verbatim, the gateway and the
      // node reading two different requests (found by review, 2026-09-14,
      // reproduced on the test machine).
      if (!isOriginForm(req)) {
        refuseUpgrade(socket, 400, ORIGIN_FORM_REQUIRED);
        return;
      }
      // Only the proxy face takes upgrades, and of them one: a sandbox's
      // WebSocket handshake (a dev server's HMR, a notebook). The server
      // hands over nothing else (app.ts shouldUpgradeCallback); what an
      // older Node hands over regardless is cut.
      if (!takesUpgrade(kind, req)) {
        socket.destroy();
        return;
      }
      void upgrade(kind, req, socket, head);
    },
  };
}

/**
 * The question a bare signed file request turns into — the query as it
 * arrived, for the node to read beside its own door (the gateway reads
 * none of it but the one key that says whether there is a question at
 * all), and the door's operation: GET and HEAD read, POST writes, the
 * signed door's two routes (the node's signed-files.ts). Null when the
 * request carries no signature.
 */
function signedFileLookupOf(
  req: http.IncomingMessage,
): SignedFileLookup | null {
  const url = req.url ?? '';
  const q = url.indexOf('?');
  const query = q === -1 ? '' : url.slice(q + 1);
  if (!new URLSearchParams(query).has('signature')) return null;
  return { operation: req.method === 'POST' ? 'write' : 'read', query };
}

/** A refusal on an upgrade, before any handshake was replayed: the daemon's one way of saying it (upgrade-relay.ts). */
function refuse(socket: Duplex, error: RenderedError): void {
  refuseUpgrade(socket, error.status, error.message, error.retryAfterSeconds);
}
