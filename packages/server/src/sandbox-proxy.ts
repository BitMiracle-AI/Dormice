import type http from 'node:http';
import { request as httpRequest } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import {
  isEnvdFilesForm,
  isSandboxWebSocket,
  parseSandboxHost,
  sandboxDomainsInForce,
} from '@dormice/shared';
import type { Archiver } from './archive/archiver';
import type { Db } from './db/db';
import { findById, touch } from './db/ledger';
import type { SandboxRow } from './db/schema';
import { readRuntimeSettings } from './db/settings';
import { e2bView } from './e2b/view';
import type { WatcherTable } from './e2b/watcher-table';
import { startExecHeartbeat } from './exec-heartbeat';
import type { Executor } from './executor/executor';
import type { KeyedQueue } from './keyed-queue';
import { wakeSandbox } from './lifecycle';
import {
  OF_ITS_CONNECTION,
  refuseUpgrade,
  relayUpgrade,
} from './upgrade-relay';

/**
 * The sandbox port proxy: the server half of E2B's getHost(). A request
 * whose Host header reads `<port>-<sandboxId>.<domain>` is dialed straight
 * into that sandbox's port; a frozen sandbox wakes on traffic first — the
 * autoResume semantics, and the product thesis (idle is free, waking is
 * 50ms) applied to web traffic.
 *
 * The daemon still binds 127.0.0.1 only: public TLS and wildcard DNS are
 * the operator's reverse proxy's job (Caddy with `flush_interval -1`,
 * measured on the predecessor system — without it streaming responses
 * buffer into one lump), and since 2026-09-14 that proxy points at the
 * gateway, whose proxy face forwards a sandbox host to the node holding
 * the sandbox — this code, one hop later.
 *
 * Sandbox traffic is deliberately unauthenticated, like E2B's: a preview
 * URL exists to be opened by whoever it is shared with. What the proxy
 * reaches is only ever the sandbox's own ports.
 */

/**
 * The Host grammar — parseSandboxHost, the domain group in force, and
 * the browser-direct file form isEnvdFilesForm — lives in @dormice/shared
 * (sandbox-host.ts): the gateway's proxy face reads the same header to
 * find the node holding the sandbox and forwards the request here whole,
 * Host kept, so a host names the same sandbox at both doors and the same
 * form is browser-direct at both.
 */

export interface SandboxProxyDeps {
  db: Db;
  executor: Executor;
  locks: KeyedQueue;
  watchers: WatcherTable;
  archiver?: Archiver;
}

export interface SandboxProxy {
  /** Is this request sandbox traffic? Cheap: a Host header parse. */
  matches(req: http.IncomingMessage): boolean;
  /** Is this offer of an upgrade one the proxy takes — a sandbox's WebSocket handshake? */
  takesUpgrade(req: http.IncomingMessage): boolean;
  handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void;
  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void;
}

class ProxyRefusal extends Error {}

export function createSandboxProxy(deps: SandboxProxyDeps): SandboxProxy {
  const { db, executor, locks, watchers } = deps;
  // Read per request, not captured: the domain group is a ledger setting
  // now (console domains page), and the proxy instance is mounted for the
  // daemon's whole life — a getter is what makes an edit apply to the
  // very next request.
  const domains = () => sandboxDomainsInForce(readRuntimeSettings(db));

  function liveRow(sandboxId: string): SandboxRow {
    const row = findById(db, sandboxId);
    if (!row || e2bView(row, new Date()) !== 'running') {
      throw new ProxyRefusal(
        !row || e2bView(row, new Date()) === 'dead'
          ? `sandbox ${sandboxId} not found`
          : `sandbox ${sandboxId} is paused`,
      );
    }
    // Traffic wakes what a wake can bring back in its own time. An
    // archive is minutes of restore, and what comes back is a cold start
    // with nothing listening yet — so traffic does not begin one, and
    // says why, where the wake's own refusal of an archived row read as
    // "sandbox proxy failed".
    if (row.state === 'archived' || row.state === 'restoring') {
      throw new ProxyRefusal(
        `sandbox ${sandboxId} is archived — acquire it to restore it, then start what serves this port`,
      );
    }
    return row;
  }

  /**
   * Host -> a dialable target, waking the sandbox under its key slot like
   * every other verb (physical wake-ups must not race the scanner or a
   * destroy). Throws ProxyRefusal for everything that deserves a 502.
   */
  async function resolveTarget(req: http.IncomingMessage): Promise<{
    row: SandboxRow;
    port: number;
    target: { host: string; port: number };
  }> {
    const parsed = parseSandboxHost(req.headers.host, domains());
    if (!parsed) throw new ProxyRefusal('not sandbox traffic');
    const before = liveRow(parsed.sandboxId);
    const row = await locks.run(before.name, async () => {
      const fresh = liveRow(parsed.sandboxId);
      const awake = await wakeSandbox(db, executor, fresh, watchers);
      return touch(db, awake.id);
    });
    const target = await executor.resolvePortTarget(row.id, parsed.port);
    return { row, port: parsed.port, target };
  }

  function refuse(res: http.ServerResponse, message: string): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const body = JSON.stringify({ message });
    // The reason spelled out: a writeHead that threw (handleRequest's, on
    // an answer HTTP cannot carry) may have left one on `res` before it
    // did — Node's own for the status the app gave — and Node keeps the
    // first: after an unchunked 200 with a Trailer, the status line read
    // "502 OK".
    res.writeHead(502, 'Bad Gateway', {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
    });
    res.end(body);
  }

  return {
    matches(req) {
      const parsed = parseSandboxHost(req.headers.host, domains());
      if (!parsed) return false;
      // The browser-direct file form on envd's fixed port belongs to
      // Fastify's signed door, not to a dial into the container.
      return !isEnvdFilesForm(parsed.port, req.url);
    },

    takesUpgrade(req) {
      const parsed = parseSandboxHost(req.headers.host, domains());
      return parsed !== null && isSandboxWebSocket(parsed.port, req);
    },

    handleRequest(req, res) {
      void (async () => {
        let resolved: Awaited<ReturnType<typeof resolveTarget>>;
        try {
          resolved = await resolveTarget(req);
        } catch (error) {
          refuse(
            res,
            error instanceof ProxyRefusal
              ? error.message
              : 'sandbox proxy failed',
          );
          return;
        }
        const { row, port, target } = resolved;
        // The client left while its sandbox woke: its 'close' has been
        // and gone, the listener below would wait on it for good — and
        // the heartbeat with it, the sandbox never idle again until the
        // app dropped a connection nobody was on (found by review,
        // 2026-11-17).
        if (res.destroyed) return;
        // A proxied connection is activity: warmth lives exactly as long
        // as the connection, then the idle countdown restarts.
        const settle = startExecHeartbeat(db, row);
        // An offer of an upgrade that was not taken (takesUpgrade) is a
        // plain request by the time it is here and travels as one: with
        // the offer still on it the app could accept, a 101 this path
        // has nobody to hand to.
        const { upgrade: _declined, ...headers } = req.headers;
        // Host travels unrewritten — a transparent proxy, like E2B's edge;
        // upstream servers with host allowlists (vite) configure their own.
        const upstream = httpRequest({
          host: target.host,
          port: target.port,
          method: req.method,
          path: req.url,
          headers,
        });
        req.pipe(upstream);
        upstream.on('response', (upRes) => {
          // The answer is the sandbox's to write, any bytes at all, and
          // one this server cannot repeat must not throw here: an
          // exception in a listener is the daemon's end, and every other
          // sandbox's streams with it. Node reads "HTTP/1.1 099" as a
          // response and then refuses to write status 99 (measured
          // 2026-11-17: one such answer from inside a sandbox took the
          // process down). The app's failure is a 502, like a port
          // nobody listens on; closing `res` lets go of the upstream.
          // What the app says of its connection is about the one it
          // answered on, and is not passed on: the connection this
          // answer leaves on is this server's, shared by every sandbox
          // of the node, and its caller — the gateway's pool — keeps it
          // for as long as the answer says. An app that said `Keep-Alive:
          // timeout=60` had the pool hold on past the six seconds this
          // server closes an idle connection at, and a request sent as
          // it closed — anyone's — was lost to a reset (10 of 120 at
          // that moment, none with the app silent; measured 2026-11-20).
          const headers = Object.fromEntries(
            Object.entries(upRes.headers).filter(
              ([name]) => !OF_ITS_CONNECTION.has(name),
            ),
          );
          try {
            res.writeHead(upRes.statusCode ?? 502, headers);
          } catch {
            refuse(
              res,
              `sandbox ${row.id} answered on port ${port} with a response HTTP cannot carry (status ${upRes.statusCode})`,
            );
            return;
          }
          // The head goes out now, not with the first byte of the body:
          // an event stream's first byte may be minutes away, and its
          // reader is told it is open by the head (the gateway's rule —
          // its forward.ts has the measurement — which a head held here
          // made moot for every sandbox port: 2 s to an app's first
          // event was 2 s to its head through either door, 2026-11-19).
          // An empty write, not flushHeaders(), which writes the head
          // as UTF-8 and so re-encodes a header value the app sent as
          // bytes.
          res.write(Buffer.alloc(0));
          upRes.pipe(res);
          // An answer the app did not finish — it crashed, it was
          // restarted — is over for the client too: pipe() ends `res`
          // only on a clean end, and a stream left open tells a browser
          // nothing (an EventSource on it never reconnects).
          upRes.on('close', () => {
            if (!upRes.complete) res.destroy();
          });
        });
        upstream.on('error', () => {
          settle();
          refuse(res, `sandbox ${row.id} is not listening on port ${port}`);
        });
        res.on('close', () => {
          settle();
          upstream.destroy();
        });
      })();
    },

    handleUpgrade(req, socket, head) {
      // The http server drops its own socket error handler before emitting
      // 'upgrade', so until this line the socket is one reset away from
      // throwing a listener-less 'error' and taking the daemon with it —
      // and resolveTarget below can wait seconds on a cold wake. This is
      // what handleRequest gets for free from its ServerResponse.
      socket.on('error', () => socket.destroy());
      void (async () => {
        let resolved: Awaited<ReturnType<typeof resolveTarget>>;
        try {
          resolved = await resolveTarget(req);
        } catch (error) {
          const message =
            error instanceof ProxyRefusal
              ? error.message
              : 'sandbox proxy failed';
          refuseUpgrade(socket, 502, message);
          return;
        }
        const { row, target } = resolved;
        // The client left while its sandbox woke (handleRequest's rule).
        if (socket.destroyed) return;
        // The relay ends both connections (below); the heartbeat stops
        // with the client's.
        socket.once('close', startExecHeartbeat(db, row));
        // The handshake goes to the app as it came, and the two are
        // joined only if the app switches protocols (upgrade-relay.ts
        // has what joining them unasked cost).
        relayUpgrade(req, socket, head, net.connect(target.port, target.host));
      })();
    },
  };
}
