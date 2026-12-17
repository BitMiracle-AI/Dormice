import type http from 'node:http';
import { request as httpRequest } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import {
  isEnvdFilesForm,
  parseSandboxHost,
  sandboxDomainsInForce,
} from '@dormice/shared';
import type { Db } from './db/db';
import { findById, touch } from './db/ledger';
import type { SandboxRow } from './db/schema';
import { readRuntimeSettings } from './db/settings';
import { e2bView } from './e2b/view';
import type { WatcherTable } from './e2b/watcher-table';
import { startExecHeartbeat } from './exec-heartbeat';
import type { Executor } from './executor/executor';
import { type KeyedQueue, LockQueueTimeout } from './keyed-queue';
import { probeAwake, wakeSandbox } from './lifecycle';
import { runInUse } from './sandbox-use';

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
}

export interface SandboxProxy {
  /** Is this request sandbox traffic? Cheap: a Host header parse. */
  matches(req: http.IncomingMessage): boolean;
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
    // Shared with the sandbox's other I/O while it is already awake — a
    // dial touches no file path, so a long writeFiles no longer holds it
    // (#20) — and exclusive for a real wake.
    const row = await runInUse(
      locks,
      before.name,
      { label: 'proxy.resolveTarget' },
      {
        probe: async () => {
          const fresh = liveRow(parsed.sandboxId);
          const awake = await probeAwake(executor, fresh, watchers);
          return awake && touch(db, awake.id);
        },
        wake: async () => {
          const fresh = liveRow(parsed.sandboxId);
          const awake = await wakeSandbox(db, executor, fresh, watchers);
          return touch(db, awake.id);
        },
      },
      async (awake) => awake,
    );
    const target = await executor.resolvePortTarget(row.id, parsed.port);
    return { row, port: parsed.port, target };
  }

  function refuse(
    res: http.ServerResponse,
    message: string,
    status = 502,
  ): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const body = JSON.stringify({ message });
    res.writeHead(status, {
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

    handleRequest(req, res) {
      void (async () => {
        let resolved: Awaited<ReturnType<typeof resolveTarget>>;
        try {
          resolved = await resolveTarget(req);
        } catch (error) {
          if (error instanceof LockQueueTimeout) {
            refuse(res, error.message, error.statusCode);
            return;
          }
          refuse(
            res,
            error instanceof ProxyRefusal
              ? error.message
              : 'sandbox proxy failed',
          );
          return;
        }
        const { row, port, target } = resolved;
        // A proxied connection is activity: warmth lives exactly as long
        // as the connection, then the idle countdown restarts.
        const stopHeartbeat = startExecHeartbeat(
          db,
          row.id,
          row.freezeAfterSeconds,
        );
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          stopHeartbeat();
          try {
            touch(db, row.id);
          } catch {
            // Released mid-request; the connection's ending tells the story.
          }
        };
        // Host travels unrewritten — a transparent proxy, like E2B's edge;
        // upstream servers with host allowlists (vite) configure their own.
        const upstream = httpRequest({
          host: target.host,
          port: target.port,
          method: req.method,
          path: req.url,
          headers: req.headers,
        });
        req.pipe(upstream);
        upstream.on('response', (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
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
          // A queue wait past the ceiling (#21) is "busy, retry", the
          // same 503 the API answers — not the 502 of a dead target.
          const busy = error instanceof LockQueueTimeout;
          const message =
            error instanceof ProxyRefusal || busy
              ? error.message
              : 'sandbox proxy failed';
          socket.end(
            `HTTP/1.1 ${busy ? '503 Service Unavailable' : '502 Bad Gateway'}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${JSON.stringify({ message })}`,
          );
          return;
        }
        const { row, target } = resolved;
        const stopHeartbeat = startExecHeartbeat(
          db,
          row.id,
          row.freezeAfterSeconds,
        );
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          stopHeartbeat();
          try {
            touch(db, row.id);
          } catch {
            // Released mid-connection.
          }
        };
        const upstream = net.connect(target.port, target.host, () => {
          // Replay the upgrade request verbatim — rawHeaders keeps the
          // original casing and repetition the handshake may care about.
          let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
          for (let i = 0; i < req.rawHeaders.length; i += 2) {
            raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
          }
          upstream.write(`${raw}\r\n`);
          if (head.length > 0) upstream.write(head);
          socket.pipe(upstream);
          upstream.pipe(socket);
        });
        upstream.on('error', () => {
          settle();
          socket.destroy();
        });
        // No 'error' twin here: the listener above already destroys the
        // socket, and a destroyed socket always reaches 'close'.
        socket.on('close', () => {
          settle();
          upstream.destroy();
        });
        upstream.on('close', () => {
          settle();
          socket.destroy();
        });
      })();
    },
  };
}
