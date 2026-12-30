import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSandboxHost } from '@dormice/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app';
import { Archiver } from './archive/archiver';
import { MemStore } from './archive/mem-store';
import { loadConfig } from './config';
import { migrateDb, openDb } from './db/db';
import { findById } from './db/ledger';
import { sandboxes } from './db/schema';
import { getOrCreateSigningSecret } from './db/secrets';
import { mintEnvdToken } from './e2b/protocol';
import { FakeExecutor } from './executor/fake';
import { KeyedQueue } from './keyed-queue';
import { freezeSandbox, stopSandbox } from './lifecycle';
import { scanOnce } from './scanner';
import { configureNode } from './testing';

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));
const TOKEN = 'test-token-test-token-test-token';
const DOMAIN = 'sbx.dormice.test';

/**
 * The proxy triages by Host header in front of Fastify's router, so
 * app.inject() never reaches it — these tests listen on a real port and
 * speak raw HTTP with a spoofed Host, which is exactly how traffic from a
 * wildcard-DNS reverse proxy looks.
 */
describe('sandbox port proxy', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  async function listeningApp(opts: { domain?: string | null } = {}) {
    const db = openDb(':memory:');
    migrateDb(db, MIGRATIONS);
    // domain: null boots with no sandbox domain at all in the copy.
    configureNode(db, {
      sandboxDomain: opts.domain === undefined ? DOMAIN : opts.domain,
    });
    const config = loadConfig({
      DORMICE_DB_PATH: ':memory:',
      DORMICE_NODE_ID: 'node-test',
      DORMICE_API_TOKEN: TOKEN,
    });
    const executor = new FakeExecutor();
    const locks = new KeyedQueue();
    const archiver = new Archiver({
      db,
      executor,
      locks,
      store: new MemStore(),
      tmpDir: mkdtempSync(join(tmpdir(), 'dormice-proxy-')),
    });
    const app = buildApp({
      config,
      db,
      executor,
      locks,
      logger: false,
      archiver,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(() => app.close());
    const address = app.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('no port');
    }
    return { app, db, executor, locks, archiver, port: address.port };
  }

  /** Raw request with an explicit Host header (fetch refuses to set one). */
  function rawRequest(
    port: number,
    opts: {
      method?: string;
      path: string;
      host: string;
      headers?: Record<string, string>;
      body?: string;
    },
  ): Promise<{
    status: number;
    reason: string;
    body: string;
    headers: http.IncomingHttpHeaders;
  }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: opts.method ?? 'GET',
          path: opts.path,
          headers: { host: opts.host, ...opts.headers },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              reason: res.statusMessage ?? '',
              body,
              headers: res.headers,
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(opts.body);
    });
  }

  function rawGet(
    port: number,
    path: string,
    host: string,
  ): Promise<{ status: number; body: string }> {
    return rawRequest(port, { path, host });
  }

  async function createSandbox(
    port: number,
    opts: { expectDomain?: boolean } = {},
  ): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${port}/e2b/api/sandboxes`, {
      method: 'POST',
      headers: {
        'x-api-key': `e2b_${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ timeout: 3600 }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      sandboxID: string;
      domain?: string;
    };
    // The domain field is getHost's raw material — present exactly while a
    // domain is in force.
    expect(created.domain).toBe(
      (opts.expectDomain ?? true) ? DOMAIN : undefined,
    );
    return created.sandboxID;
  }

  // The parser lives in @dormice/shared since the gateway's proxy face
  // reads the same header; its unit exam stays beside the proxy it serves.
  it('parses sandbox hosts and nothing else', () => {
    const id = '01234567-89ab-cdef-0123-456789abcdef';
    expect(parseSandboxHost(`8000-${id}.${DOMAIN}`, [DOMAIN])).toEqual({
      port: 8000,
      sandboxId: id,
    });
    // The header's own :port tail is the door's port, not the sandbox's.
    expect(parseSandboxHost(`8000-${id}.${DOMAIN}:3676`, [DOMAIN])).toEqual({
      port: 8000,
      sandboxId: id,
    });
    expect(parseSandboxHost(`8000-${id}.other.test`, [DOMAIN])).toBeNull();
    expect(parseSandboxHost(`${DOMAIN}`, [DOMAIN])).toBeNull();
    expect(parseSandboxHost(`0-${id}.${DOMAIN}`, [DOMAIN])).toBeNull();
    expect(parseSandboxHost(`8000-not-a-uuid.${DOMAIN}`, [DOMAIN])).toBeNull();
    expect(parseSandboxHost(undefined, [DOMAIN])).toBeNull();
    // No domain in force: never a match, whatever the Host says.
    expect(parseSandboxHost(`8000-${id}.${DOMAIN}`, [])).toBeNull();
    // A blank entry must not become the '.' suffix every FQDN-dotted host
    // would match.
    expect(parseSandboxHost(`8000-${id}.`, [''])).toBeNull();
  });

  it('gives every listed domain a full parse — aliases may nest inside each other', () => {
    const id = '01234567-89ab-cdef-0123-456789abcdef';
    const nested = `foo.${DOMAIN}`;
    // A host under the nested domain suffix-matches the shorter one first,
    // with a dotted label the regex refuses — first-suffix-wins would stop
    // there and miss the real match. Both orders must land the same.
    for (const domains of [
      [DOMAIN, nested],
      [nested, DOMAIN],
    ]) {
      expect(parseSandboxHost(`8000-${id}.${nested}`, domains)).toEqual({
        port: 8000,
        sandboxId: id,
      });
      expect(parseSandboxHost(`8000-${id}.${DOMAIN}`, domains)).toEqual({
        port: 8000,
        sandboxId: id,
      });
      expect(parseSandboxHost(`8000-${id}.unrelated.test`, domains)).toBeNull();
    }
  });

  it('routes a sandbox Host into the sandbox, transparently', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    const host = `8000-${sandboxId}.${DOMAIN}`;
    const res = await rawGet(t.port, '/hello?x=1', host);
    expect(res.status).toBe(200);
    const echo = JSON.parse(res.body);
    expect(echo.sandboxId).toBe(sandboxId);
    expect(echo.path).toBe('/hello?x=1');
    // Host travels unrewritten — the transparent-proxy promise.
    expect(echo.host).toBe(host);
  });

  it('refuses an unknown sandbox with 502 and leaves other hosts to Fastify', async () => {
    const t = await listeningApp();
    const unknown = await rawGet(
      t.port,
      '/x',
      `8000-01234567-89ab-cdef-0123-456789abcdef.${DOMAIN}`,
    );
    expect(unknown.status).toBe(502);
    expect(JSON.parse(unknown.body).message).toContain('not found');

    // A non-sandbox Host lands in the normal router.
    const native = await rawGet(t.port, '/healthz', 'localhost');
    expect(native.status).toBe(200);
    expect(JSON.parse(native.body)).toEqual({ status: 'ok' });
  });

  it('answers 502 for a sandbox app whose response HTTP cannot carry, and keeps serving', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    // What any process in a sandbox can be: a socket that answers what
    // Node parses and then refuses to write — a status below 100, a
    // Trailer on a response that is not chunked.
    for (const [answer, named] of [
      ['HTTP/1.1 099 Weird\r\ncontent-length: 2\r\n\r\nok', 'status 99'],
      [
        'HTTP/1.1 200 OK\r\ntrailer: x-sum\r\ncontent-length: 2\r\n\r\nok',
        'status 200',
      ],
    ] as const) {
      const app = net.createServer((socket) => {
        socket.on('error', () => {});
        socket.on('data', () => socket.write(answer));
      });
      await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => void app.close());
      const address = app.address();
      if (address === null || typeof address === 'string') {
        throw new Error('no port');
      }
      t.executor.resolvePortTarget = async () => ({
        host: '127.0.0.1',
        port: address.port,
      });

      const res = await rawRequest(t.port, {
        path: '/',
        host: `8000-${sandboxId}.${DOMAIN}`,
      });
      expect(res.status, answer).toBe(502);
      // The refusal's own status line, not the reason the refused answer
      // had already left on the response.
      expect(res.reason, answer).toBe('Bad Gateway');
      expect(JSON.parse(res.body).message, answer).toContain(named);
      // The daemon is still here: the same door answers the next request.
      const next = await rawGet(t.port, '/healthz', 'localhost');
      expect(next.status).toBe(200);
    }
  });

  it('wakes a frozen sandbox on traffic — autoResume, applied to the web', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    // Freeze the real way — the idle scanner, told it is later — so the
    // ledger and reality move together, exactly the state traffic finds.
    const row = findById(t.db, sandboxId);
    const later = new Date(
      Date.now() + ((row?.freezeAfterSeconds ?? 0) + 60) * 1000,
    );
    await scanOnce(t.db, t.executor, t.locks, later);
    expect(t.executor.stateOf(sandboxId)).toBe('paused');

    const res = await rawGet(t.port, '/warm', `3000-${sandboxId}.${DOMAIN}`);
    expect(res.status).toBe(200);
    expect(t.executor.stateOf(sandboxId)).toBe('running');

    const native = await t.app.inject({
      method: 'POST',
      url: '/acquireSandbox',
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { name: 'resident' },
    });
    const id = native.json().sandbox.id;
    await freezeSandbox(t.db, t.executor, id);
    const stopped = await stopSandbox(t.db, t.executor, id);
    await t.archiver.archive(stopped);
    // Archived is not a wake: a restore is minutes of S3 and a request
    // that would outlive its client. Traffic is told the archive's name,
    // and acquire is the way back (the frozen sandbox above is the cheap
    // case traffic does bring back).
    const archived = await rawGet(t.port, '/restored', `3000-${id}.${DOMAIN}`);
    expect(archived.status).toBe(502);
    expect(JSON.parse(archived.body).message).toContain('is archived');
    expect(findById(t.db, id)?.state).toBe('archived');
  });

  it('carves /files on the envd port out of the proxy — browser-direct upload, end to end', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    const host = `49983-${sandboxId}.${DOMAIN}`;

    // The preflight reaches Fastify's open CORS answer, not a container dial.
    const preflight = await rawRequest(t.port, {
      method: 'OPTIONS',
      path: '/files',
      host,
      headers: {
        origin: 'https://app.example.test',
        'access-control-request-method': 'POST',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('*');

    // A signed multipart POST, exactly the URL + body shape a browser
    // builds from the SDK's uploadUrl — no headers beyond content-type.
    const token = mintEnvdToken(getOrCreateSigningSecret(t.db), sandboxId);
    const path = '/home/user/probe/a.txt';
    const exp = Math.floor(Date.now() / 1000) + 300;
    const sig = `v1_${createHash('sha256')
      .update([path, 'write', '', token, String(exp)].join(':'), 'utf8')
      .digest('base64')
      .replace(/=+$/, '')}`;
    const boundary = 'proxy-carveout-boundary';
    const body = [
      `--${boundary}`,
      `Content-Disposition: form-data; name="file"; filename="${path}"`,
      'Content-Type: text/plain',
      '',
      'straight from the browser\n',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const up = await rawRequest(t.port, {
      method: 'POST',
      path: `/files?path=${encodeURIComponent(path)}&signature=${encodeURIComponent(sig)}&signature_expiration=${exp}`,
      host,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
    expect(up.status).toBe(200);
    expect(JSON.parse(up.body)).toEqual([
      { name: 'a.txt', type: 'file', path },
    ]);
    expect(up.headers['access-control-allow-origin']).toBe('*');

    // A ranged read through the same door — how a <video> tag actually
    // consumes a signed downloadUrl: Range in, 206 + content-range out.
    const readSig = `v1_${createHash('sha256')
      .update([path, 'read', '', token, String(exp)].join(':'), 'utf8')
      .digest('base64')
      .replace(/=+$/, '')}`;
    const ranged = await rawRequest(t.port, {
      path: `/files?path=${encodeURIComponent(path)}&signature=${encodeURIComponent(readSig)}&signature_expiration=${exp}`,
      host,
      headers: { range: 'bytes=0-7' },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.body).toBe('straight');
    expect(ranged.headers['content-range']).toBe('bytes 0-7/26');
    expect(ranged.headers['accept-ranges']).toBe('bytes');
    expect(ranged.headers['access-control-allow-origin']).toBe('*');

    // Only /files is carved out: any other path on the envd port still
    // dials the container (the fake's echo upstream answers, proving the
    // proxy handled it, not Fastify).
    const other = await rawGet(t.port, '/health', host);
    expect(other.status).toBe(200);
    expect(JSON.parse(other.body)).toMatchObject({ sandboxId });
  });

  /** An app in the sandbox that is a bare socket: it counts who dials and does what the test tells it. */
  async function socketApp(
    t: Awaited<ReturnType<typeof listeningApp>>,
    onData: (socket: net.Socket) => void = () => {},
  ) {
    const dialed = { count: 0 };
    const app = net.createServer((socket) => {
      dialed.count += 1;
      socket.on('error', () => {});
      socket.once('data', () => onData(socket));
    });
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => void app.close());
    const address = app.address();
    if (address === null || typeof address === 'string') {
      throw new Error('no port');
    }
    t.executor.resolvePortTarget = async () => ({
      host: '127.0.0.1',
      port: address.port,
    });
    return dialed;
  }

  it('a client that left while its sandbox woke is not dialed for — request or upgrade', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    const name = findById(t.db, sandboxId)?.name;
    if (name === undefined) throw new Error('no sandbox row');
    // An app that would hold a connection for as long as it is given one.
    const dialed = await socketApp(t);

    for (const handshake of [
      `GET / HTTP/1.1\r\nHost: 8000-${sandboxId}.${DOMAIN}\r\n\r\n`,
      `GET /ws HTTP/1.1\r\nHost: 8000-${sandboxId}.${DOMAIN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    ]) {
      // The wake's window, held open: the sandbox's slot is taken.
      let release!: () => void;
      const slot = t.locks.run(
        name,
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const socket = net.connect(t.port, '127.0.0.1', () =>
        socket.write(handshake),
      );
      socket.on('error', () => {});
      await new Promise((r) => setTimeout(r, 100));
      // A reset, as a closed tab sends one: an upgrade's socket is the
      // handler's own, and a mere end of input is not yet its end.
      socket.resetAndDestroy();
      await new Promise((r) => setTimeout(r, 100));
      release();
      await slot;
      await new Promise((r) => setTimeout(r, 100));
    }
    // Nobody was there to dial for: no connection held open in the
    // sandbox, and no heartbeat started for one.
    expect(dialed.count).toBe(0);
  });

  it("an answer the app cut short ends the client's response too", async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    // The app promises a hundred bytes, sends ten and dies.
    await socketApp(t, (socket) => {
      socket.write('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n0123456789');
      setTimeout(() => socket.destroy(), 50);
    });
    const outcome = await new Promise<string>((resolve) => {
      const socket = net.connect(t.port, '127.0.0.1', () =>
        socket.write(
          `GET /stream HTTP/1.1\r\nHost: 8000-${sandboxId}.${DOMAIN}\r\n\r\n`,
        ),
      );
      socket.on('error', () => {});
      socket.on('data', () => {});
      socket.on('close', () => resolve('closed'));
      setTimeout(() => {
        resolve('left open');
        socket.destroy();
      }, 2000);
    });
    expect(outcome).toBe('closed');
  });

  it("an app's response head reaches the client when the app sends it, not with the first byte of its body — an event stream reads as open before its first event, and its header bytes above ASCII are the ones the app sent", async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    // The head now, the first event four hundred milliseconds on.
    await socketApp(t, (socket) => {
      socket.write(
        Buffer.from(
          'HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nx-title: 报告\r\ntransfer-encoding: chunked\r\n\r\n',
        ),
      );
      setTimeout(() => socket.end('6\r\ndata:1\r\n0\r\n\r\n'), 400);
    });
    const started = Date.now();
    const seen = await new Promise<{ headMs: number; bytes: Buffer }>(
      (resolve) => {
        const chunks: Buffer[] = [];
        let headMs = -1;
        const socket = net.connect(t.port, '127.0.0.1', () =>
          socket.write(
            `GET /events HTTP/1.1\r\nHost: 8000-${sandboxId}.${DOMAIN}\r\nConnection: close\r\n\r\n`,
          ),
        );
        socket.on('error', () => {});
        socket.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          if (headMs < 0 && Buffer.concat(chunks).includes('\r\n\r\n')) {
            headMs = Date.now() - started;
          }
        });
        socket.on('close', () =>
          resolve({ headMs, bytes: Buffer.concat(chunks) }),
        );
      },
    );
    expect(seen.headMs).toBeGreaterThanOrEqual(0);
    expect(seen.headMs).toBeLessThan(300);
    expect(seen.bytes.includes(Buffer.from('x-title: 报告\r\n'))).toBe(true);
    expect(seen.bytes.toString('latin1')).toMatch(/data:1/);
  });

  it("what an app says of its own connection stays behind: the answer leaves on this server's connection, with this server's word on how long it is kept", async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    await socketApp(t, (socket) => {
      socket.end(
        'HTTP/1.1 200 OK\r\ncontent-length: 2\r\nConnection: keep-alive\r\nKeep-Alive: timeout=60\r\nx-app: kept\r\n\r\nok',
      );
    });
    // A keep-alive request, as the gateway's pool sends one: the answer's
    // head is all that is read, and the pool believes what it says.
    const head = await new Promise<string>((resolve) => {
      let text = '';
      const socket = net.connect(t.port, '127.0.0.1', () =>
        socket.write(
          `GET / HTTP/1.1\r\nHost: 8000-${sandboxId}.${DOMAIN}\r\n\r\n`,
        ),
      );
      socket.on('error', () => {});
      socket.on('data', (chunk: Buffer) => {
        text += chunk.toString('latin1');
        if (text.endsWith('ok')) {
          socket.destroy();
          resolve(text.toLowerCase());
        }
      });
    });
    expect(head).toContain('x-app: kept');
    expect(head).not.toContain('timeout=60');
    // This server's own word on the connection, which it keeps.
    expect(head).toMatch(/keep-alive: timeout=\d+/);
  });

  it('a handshake for a sandbox that is not there is refused and closed, a client that keeps sending and keeps its side open included', async () => {
    const t = await listeningApp();
    let text = '';
    const closed = await new Promise<boolean>((resolve) => {
      const socket = net.connect(
        { port: t.port, host: '127.0.0.1', allowHalfOpen: true },
        () => {
          socket.write(
            `GET /ws HTTP/1.1\r\nHost: 8000-00000000-0000-4000-8000-000000000000.${DOMAIN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
          );
          // Bytes nobody reads, in a write of their own.
          setTimeout(() => socket.write(Buffer.alloc(200_000, 0x61)), 20);
        },
      );
      // Whether the door's side is gone is told by a write that has
      // nowhere left to go.
      const more = setInterval(() => socket.write('more'), 100);
      const done = (outcome: boolean) => {
        clearInterval(more);
        socket.destroy();
        resolve(outcome);
      };
      socket.on('data', (chunk) => {
        text += chunk.toString('latin1');
      });
      socket.on('error', () => done(true));
      socket.on('close', () => done(true));
      setTimeout(() => done(false), 2_000);
    });
    expect(text).toMatch(/^HTTP\/1\.1 502 Bad Gateway\r\n/);
    expect(closed).toBe(true);
  });

  it('names an archived sandbox instead of failing: traffic does not start a restore', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    t.db
      .update(sandboxes)
      .set({ state: 'archived' })
      .where(eq(sandboxes.id, sandboxId))
      .run();
    const res = await rawGet(t.port, '/', `8000-${sandboxId}.${DOMAIN}`);
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body).message).toContain('is archived');
    expect(findById(t.db, sandboxId)?.state).toBe('archived');
  });

  it('survives a client reset while the upgrade is still waking the sandbox', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    const name = findById(t.db, sandboxId)?.name;
    if (name === undefined) throw new Error('no sandbox row');

    // Hold the sandbox's lock slot so resolveTarget's own locks.run queues
    // behind it: the seconds-long window a cold wake really has, made
    // deterministic. A reset — not a graceful close — is what raises
    // 'error'; with no listener yet attached it throws out of the
    // EventEmitter, and the daemon has no uncaughtException handler.
    let release!: () => void;
    const occupied = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slot = t.locks.run(name, () => occupied);

    const crashes: unknown[] = [];
    const onUncaught = (err: unknown) => crashes.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      const socket = net.connect(t.port, '127.0.0.1', () => {
        socket.write(
          [
            'GET /ws HTTP/1.1',
            `Host: 5173-${sandboxId}.${DOMAIN}`,
            'Connection: Upgrade',
            'Upgrade: websocket',
            '',
            '',
          ].join('\r\n'),
        );
      });
      socket.on('error', () => {
        // The client end of the reset we are about to send.
      });
      // Let the request arrive and park inside handleUpgrade, then reset.
      await new Promise((r) => setTimeout(r, 100));
      socket.resetAndDestroy();
      await new Promise((r) => setTimeout(r, 100));
      release();
      await slot;
      await new Promise((r) => setTimeout(r, 100));
      expect(crashes).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      release();
    }

    // Still serving: the reset took its own connection down, nothing else.
    const after = await rawGet(t.port, '/healthz', 'localhost');
    expect(after.status).toBe(200);
  });

  it('survives a client reset after the upgrade is established', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);

    // The other half of the window: once the handshake lands, both the
    // proxy's socket and the upstream's are piped. A reset here reaches
    // the upstream end too — for the fake that end lives in this process,
    // so it must be as unkillable as a real container's would be.
    // Staggered across the handshake rather than one clean case: the reset
    // has to land while bytes are still moving for the upstream end to see
    // it as an error, and a single well-timed close does not reproduce it.
    const crashes: unknown[] = [];
    const onUncaught = (err: unknown) => crashes.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      await Promise.all(
        Array.from(
          { length: 60 },
          (_, i) =>
            new Promise<void>((resolve) => {
              const socket = net.connect(t.port, '127.0.0.1', () => {
                socket.write(
                  [
                    'GET /ws HTTP/1.1',
                    `Host: 5173-${sandboxId}.${DOMAIN}`,
                    'Connection: Upgrade',
                    'Upgrade: websocket',
                    '',
                    '',
                  ].join('\r\n'),
                );
                setTimeout(() => {
                  socket.resetAndDestroy();
                  resolve();
                }, i % 10);
              });
              socket.on('error', () => resolve());
              setTimeout(resolve, 3000);
            }),
        ),
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(crashes).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }

    const after = await rawGet(t.port, '/healthz', 'localhost');
    expect(after.status).toBe(200);
  });

  // Where Node lets a server say which offers of an upgrade it takes (22.21
  // and 24.9 on); an older one cuts such a request as it always did.
  it.skipIf(!('shouldUpgradeCallback' in http.createServer()))(
    'a plain request that offers h2c — the JDK HttpClient, curl --http2 — is answered, not cut',
    async () => {
      const t = await listeningApp();
      const answered = await new Promise<string>((resolve, reject) => {
        let buffer = '';
        const socket = net.connect(t.port, '127.0.0.1', () =>
          socket.write(
            'GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQCAAAAAAIAAAAA\r\n\r\n',
          ),
        );
        const done = () => {
          socket.destroy();
          resolve(buffer);
        };
        socket.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          if (/\r\n\r\n[\s\S]*\}/.test(buffer)) done();
        });
        socket.on('close', done);
        socket.on('error', reject);
        setTimeout(done, 3_000);
      });
      expect(answered).toMatch(/^HTTP\/1\.1 200 /);
      expect(answered).toContain('"status":"ok"');
    },
  );

  /** Two requests on one connection, the second written once the first is answered: all that came back, and whether the door closed the connection. */
  function twoOnOneSocket(
    port: number,
    first: string,
    second: string,
  ): Promise<{ text: string; closed: boolean }> {
    return new Promise((resolve) => {
      let text = '';
      let asked = false;
      const socket = net.connect(port, '127.0.0.1', () => socket.write(first));
      const done = (closed: boolean) => {
        socket.destroy();
        resolve({ text, closed });
      };
      socket.on('data', (chunk) => {
        text += chunk.toString('latin1');
        if (asked || !text.includes('\r\n\r\n')) return;
        asked = true;
        setTimeout(() => {
          if (!socket.destroyed) socket.write(second);
        }, 50);
      });
      socket.on('end', () => done(true));
      socket.on('error', () => done(true));
      setTimeout(() => done(false), 1_500);
    });
  }

  it('a WebSocket handshake the app answers as a plain request is relayed as that answer, and both connections end with it: nothing sent after it reaches the app', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    // An app that speaks no WebSocket: it answers whatever it is sent
    // and, as any HTTP/1.1 server does, keeps the connection.
    let heard = '';
    let appClosed = false;
    const plain =
      'HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 13\r\n\r\nno websockets';
    const dialed = await socketApp(t, (socket) => {
      socket.write(plain);
      socket.on('data', (chunk) => {
        heard += chunk.toString('latin1');
        socket.write(plain);
      });
      socket.on('close', () => {
        appClosed = true;
      });
    });

    const answered = await twoOnOneSocket(
      t.port,
      `GET /ws HTTP/1.1\r\nHost: 5173-${sandboxId}.${DOMAIN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      'GET /acquireSandbox HTTP/1.1\r\nHost: someone.else\r\nAuthorization: Bearer not-for-the-app\r\n\r\n',
    );
    // The app's answer, once, on a connection that says it is closing —
    // and then is closed.
    expect(answered.text).toMatch(/^HTTP\/1\.1 404 Not Found\r\n/);
    expect(answered.text).toContain('Content-Type: text/plain\r\n');
    expect(answered.text).toContain('Connection: close\r\n');
    expect(answered.text.endsWith('\r\n\r\nno websockets')).toBe(true);
    expect(answered.closed).toBe(true);
    // The app was dialed once, heard the handshake and nothing after it,
    // and its connection was not left open for it to wait on.
    expect(dialed.count).toBe(1);
    expect(heard).toBe('');
    await vi.waitFor(() => expect(appClosed).toBe(true));
  });

  it.skipIf(!('shouldUpgradeCallback' in http.createServer()))(
    'an offer of an upgrade that is not a WebSocket handshake reaches the app as the plain request it is — the offer taken off, the body whole — and the connection stays the door’s',
    async () => {
      const t = await listeningApp();
      const sandboxId = await createSandbox(t.port);
      const host = `8000-${sandboxId}.${DOMAIN}`;
      // The app as a server would see it: what was offered, what was sent.
      const seen: Array<{ upgrade: string | undefined; body: string }> = [];
      const app = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          seen.push({ upgrade: req.headers.upgrade, body });
          res.end('from the app');
        });
      });
      await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => void app.close());
      const address = app.address();
      if (address === null || typeof address === 'string') {
        throw new Error('no port');
      }
      t.executor.resolvePortTarget = async () => ({
        host: '127.0.0.1',
        port: address.port,
      });

      // What `curl --http2 -d` and the JDK's client send: a request, an
      // offer of h2c with it.
      const body = '{"n":1}';
      const answered = await twoOnOneSocket(
        t.port,
        `POST /page HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQCAAAAAAIAAAAA\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
        'GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
      );
      const answers = answered.text.split(/(?=HTTP\/1\.1 \d{3} )/);
      expect(answers).toHaveLength(2);
      expect(answers[0]).toMatch(/^HTTP\/1\.1 200 /);
      expect(answers[0]).toContain('from the app');
      expect(seen).toEqual([{ upgrade: undefined, body }]);
      // What followed on the connection was the door's to answer.
      expect(answers[1]).toMatch(/^HTTP\/1\.1 200 /);
      expect(answers[1]).toContain('"status":"ok"');

      // A WebSocket handshake that declares a body is no handshake: taken
      // as an upgrade, its head was replayed with the length it declared
      // and the body never sent on, and an app that reads a body before
      // it answers — this one — waited for it, the door's connections
      // held with it. As a request the body travels and the app answers.
      seen.length = 0;
      const bodied = await twoOnOneSocket(
        t.port,
        `GET /page HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
        'GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
      );
      const bodiedAnswers = bodied.text.split(/(?=HTTP\/1\.1 \d{3} )/);
      expect(bodiedAnswers).toHaveLength(2);
      expect(bodiedAnswers[0]).toMatch(/^HTTP\/1\.1 200 /);
      expect(bodiedAnswers[0]).toContain('from the app');
      expect(seen).toEqual([{ upgrade: undefined, body }]);
      expect(bodiedAnswers[1]).toContain('"status":"ok"');
      // …and so is one whose body is chunked: the same body, its length
      // said the other way.
      seen.length = 0;
      const chunked = await twoOnOneSocket(
        t.port,
        `GET /page HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`,
        'GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
      );
      const chunkedAnswers = chunked.text.split(/(?=HTTP\/1\.1 \d{3} )/);
      expect(chunkedAnswers).toHaveLength(2);
      expect(chunkedAnswers[0]).toMatch(/^HTTP\/1\.1 200 /);
      expect(seen).toEqual([{ upgrade: undefined, body }]);
      expect(chunkedAnswers[1]).toContain('"status":"ok"');

      // The browser-direct file form takes no upgrade either: a handshake
      // on it is a request at the signed door, which wants a signature.
      const direct = await twoOnOneSocket(
        t.port,
        `GET /files?path=a.txt HTTP/1.1\r\nHost: 49983-${sandboxId}.${DOMAIN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
        'GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
      );
      const directAnswers = direct.text.split(/(?=HTTP\/1\.1 \d{3} )/);
      expect(directAnswers).toHaveLength(2);
      expect(directAnswers[0]).toMatch(/^HTTP\/1\.1 401 /);
      expect(directAnswers[1]).toContain('"status":"ok"');
    },
  );

  it('a proxied connection keeps its sandbox warm exactly as long as it lasts — a WebSocket and a request alike', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    // freeze:1 → a heartbeat every 500ms while a use lasts.
    t.db
      .update(sandboxes)
      .set({ freezeAfterSeconds: 1 })
      .where(eq(sandboxes.id, sandboxId))
      .run();
    const lastActiveAt = () => findById(t.db, sandboxId)?.lastActiveAt ?? '';
    const pause = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));

    // A WebSocket, open and silent: the clock moves while it is.
    const socket = net.connect(t.port, '127.0.0.1', () =>
      socket.write(
        `GET /ws HTTP/1.1\r\nHost: 5173-${sandboxId}.${DOMAIN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      ),
    );
    socket.on('error', () => {});
    await new Promise<void>((resolve) => socket.once('data', () => resolve()));
    const opened = lastActiveAt();
    await pause(700);
    expect(Date.parse(lastActiveAt())).toBeGreaterThan(Date.parse(opened));
    // Closed: one last touch, and then the idle countdown runs.
    socket.destroy();
    await pause(100);
    const closed = lastActiveAt();
    await pause(700);
    expect(lastActiveAt()).toBe(closed);

    // A request: over when it is answered, and nothing touches after.
    expect(
      (await rawGet(t.port, '/', `8000-${sandboxId}.${DOMAIN}`)).status,
    ).toBe(200);
    await pause(100);
    const answered = lastActiveAt();
    expect(Date.parse(answered)).toBeGreaterThan(Date.parse(closed));
    await pause(700);
    expect(lastActiveAt()).toBe(answered);
  });

  it('passes WebSocket upgrades through, both directions', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    const echoed = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(t.port, '127.0.0.1', () => {
        socket.write(
          [
            'GET /ws HTTP/1.1',
            `Host: 5173-${sandboxId}.${DOMAIN}`,
            // As browsers behind some proxies spell it: the offer is
            // a token among others, in any case.
            'Connection: keep-alive, Upgrade',
            'Upgrade: WebSocket',
            '',
            '',
          ].join('\r\n'),
        );
      });
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.includes('101') && !buffer.includes('marco')) {
          // Handshake done — the fake upstream echoes raw bytes back.
          socket.write('marco');
        }
        if (buffer.includes('marco')) {
          socket.end();
          resolve(buffer);
        }
      });
      socket.on('error', reject);
      setTimeout(() => reject(new Error('upgrade timed out')), 5000);
    });
    expect(echoed).toContain('101');
    expect(echoed).toContain('marco');
  });

  it('replays the upgrade handshake byte for byte: a raw UTF-8 cookie reaches the sandbox as it was sent', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    let asked = Buffer.alloc(0);
    const app = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.on('data', (chunk: Buffer) => {
        asked = Buffer.concat([asked, chunk]);
        if (!asked.includes('\r\n\r\n')) return;
        socket.end(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
        );
      });
    });
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => void app.close());
    const address = app.address();
    if (address === null || typeof address === 'string') {
      throw new Error('no port');
    }
    t.executor.resolvePortTarget = async () => ({
      host: '127.0.0.1',
      port: address.port,
    });

    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(t.port, '127.0.0.1', () => {
        socket.write(
          Buffer.concat([
            Buffer.from(
              `GET /ws HTTP/1.1\r\nHost: 5173-${sandboxId}.${DOMAIN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nCookie: name=`,
            ),
            Buffer.from('中'),
            Buffer.from('\r\n\r\n'),
          ]),
        );
      });
      socket.on('data', () => {});
      socket.on('close', () => resolve());
      socket.on('error', reject);
    });
    // The cookie is the handshake's last header: its value runs to the
    // blank line that ends the head.
    const from = asked.indexOf('Cookie: ') + 'Cookie: '.length;
    expect(asked.subarray(from, asked.indexOf('\r\n', from))).toEqual(
      Buffer.from('name=中'),
    );
  });

  it('the domain is live: set after boot it engages, cleared it disengages', async () => {
    // Booted with NO domain — the daemon a fresh install runs before the
    // operator opens the console's domains page.
    const t = await listeningApp({ domain: null });
    const sandboxId = await createSandbox(t.port, { expectDomain: false });
    const host = `8000-${sandboxId}.${DOMAIN}`;

    // Sandbox-shaped Hosts are ordinary Fastify traffic: the router 404s.
    const before = await rawGet(t.port, '/hello', host);
    expect(before.status).toBe(404);

    // The console sets the domain at the gateway; the bundle brings it
    // here — same daemon, no restart.
    configureNode(t.db, { sandboxDomain: DOMAIN });

    // The always-mounted proxy now matches, and create responses carry it.
    const after = await rawGet(t.port, '/hello', host);
    expect(after.status).toBe(200);
    expect(JSON.parse(after.body).sandboxId).toBe(sandboxId);
    await createSandbox(t.port);

    // Cleared: back to stock-Fastify behavior for the same Host.
    configureNode(t.db, { sandboxDomain: null });
    expect((await rawGet(t.port, '/hello', host)).status).toBe(404);
  });

  it('aliases route inbound only, and the canonical swap keeps old URLs alive', async () => {
    const t = await listeningApp();
    const sandboxId = await createSandbox(t.port);
    const ALIAS = 'alias.dormice.test';
    const aliasHost = `8000-${sandboxId}.${ALIAS}`;
    const canonicalHost = `8000-${sandboxId}.${DOMAIN}`;
    const setSettings = async (body: {
      sandboxDomain?: string | null;
      sandboxDomainAliases?: string[];
    }) => {
      configureNode(t.db, body);
    };

    // Not listed yet: ordinary Fastify traffic.
    expect((await rawGet(t.port, '/hello', aliasHost)).status).toBe(404);

    await setSettings({ sandboxDomainAliases: [ALIAS] });
    expect((await rawGet(t.port, '/hello', aliasHost)).status).toBe(200);
    expect((await rawGet(t.port, '/hello', canonicalHost)).status).toBe(200);
    // Inbound-only: outbound create responses still speak the canonical
    // domain (the helper asserts created.domain === DOMAIN).
    await createSandbox(t.port);

    // The envd carve-out follows the alias: /files on 49983 lands on
    // Fastify's open CORS answer, any other path still dials the container.
    const envdHost = `49983-${sandboxId}.${ALIAS}`;
    const preflight = await rawRequest(t.port, {
      method: 'OPTIONS',
      path: '/files',
      host: envdHost,
      headers: {
        origin: 'https://app.example.test',
        'access-control-request-method': 'POST',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('*');
    const dialed = await rawGet(t.port, '/health', envdHost);
    expect(dialed.status).toBe(200);
    expect(JSON.parse(dialed.body)).toMatchObject({ sandboxId });

    // The atomic swap: the alias becomes canonical, the old canonical
    // stays listed — both hosts keep routing, new outbound URLs flip.
    await setSettings({ sandboxDomain: ALIAS, sandboxDomainAliases: [DOMAIN] });
    expect((await rawGet(t.port, '/hello', aliasHost)).status).toBe(200);
    expect((await rawGet(t.port, '/hello', canonicalHost)).status).toBe(200);
    const created = await fetch(
      `http://127.0.0.1:${t.port}/e2b/api/sandboxes`,
      {
        method: 'POST',
        headers: {
          'x-api-key': `e2b_${TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ timeout: 3600 }),
      },
    );
    expect(created.status).toBe(201);
    expect(((await created.json()) as { domain?: string }).domain).toBe(ALIAS);

    // Clearing takes both fields; everything disengages.
    await setSettings({ sandboxDomain: null, sandboxDomainAliases: [] });
    expect((await rawGet(t.port, '/hello', aliasHost)).status).toBe(404);
    expect((await rawGet(t.port, '/hello', canonicalHost)).status).toBe(404);
  });
});
