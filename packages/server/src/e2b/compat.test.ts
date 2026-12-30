import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { Archiver } from '../archive/archiver';
import { MemStore } from '../archive/mem-store';
import { objectKey } from '../archive/store';
import { loadConfig } from '../config';
import { migrateDb, openDb } from '../db/db';
import { findById, setDeadline } from '../db/ledger';
import { sandboxes } from '../db/schema';
import { getOrCreateSigningSecret } from '../db/secrets';
import { FAKE_BASE_IMAGE, FakeExecutor } from '../executor/fake';
import { CpuSampler } from '../host-metrics';
import { KeyedQueue } from '../keyed-queue';
import { freezeSandbox, stopSandbox } from '../lifecycle';
import { sampleOnce } from '../metrics-sampler';
import { scanOnce } from '../scanner';
import {
  configureNode,
  registerTestTemplate,
  TEST_S3,
  type TestConfig,
} from '../testing';
import { mintEnvdToken } from './protocol';
import { WatcherTable } from './watcher-table';

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));
const TOKEN = 'test-token-test-token-test-token';

/** One sampler tick's non-sandbox inputs (host reading lands as nulls). */
function tickOpts() {
  return {
    retentionHours: 168,
    hostCpu: new CpuSampler(),
    dataDir: '/nowhere/dormice-compat-test',
  };
}

function testApp(
  executor: FakeExecutor = new FakeExecutor(),
  configured: TestConfig = {},
  env: Record<string, string> = {},
) {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  const config = loadConfig({
    DORMICE_DB_PATH: ':memory:',
    DORMICE_NODE_ID: 'node-test',
    DORMICE_API_TOKEN: TOKEN,
    ...env,
  });
  // The configuration copy a check-in would have applied (testing.ts);
  // `env` is for the node's own identity (its base image), nothing else.
  configureNode(db, configured);
  const locks = new KeyedQueue();
  const watchers = new WatcherTable();
  const app = buildApp({
    config,
    db,
    executor,
    locks,
    watchers,
    logger: false,
  });
  return { app, db, executor, locks, watchers };
}

type TestApp = ReturnType<typeof testApp>;

const apiKey = { 'x-api-key': `e2b_${TOKEN}` };

function control(
  t: TestApp,
  method: 'POST' | 'GET' | 'DELETE' | 'PUT',
  url: string,
  payload?: Record<string, unknown>,
) {
  return t.app.inject({
    method,
    url: `/e2b/api${url}`,
    headers: apiKey,
    ...(payload === undefined ? {} : { payload }),
  });
}

async function createSandbox(
  t: TestApp,
  payload: Record<string, unknown> = {},
): Promise<{ sandboxID: string; envdAccessToken: string; domain?: string }> {
  const res = await control(t, 'POST', '/sandboxes', payload);
  expect(res.statusCode).toBe(201);
  return res.json();
}

/** A template as the gateway's registerTemplate then the next bundle would leave it here. */
function registerTemplate(t: TestApp, name: string, image: string) {
  registerTestTemplate(t.db, name, image);
}

// The envd token derives from the app's ledger-stored signing secret, not
// the API token — get-or-create returns the one buildApp already minted.
function envdHeaders(t: TestApp, sandboxID: string) {
  return {
    'e2b-sandbox-id': sandboxID,
    'x-access-token': mintEnvdToken(getOrCreateSigningSecret(t.db), sandboxID),
  };
}

function envdRpc(
  t: TestApp,
  sandboxID: string,
  url: string,
  payload: Record<string, unknown>,
) {
  return t.app.inject({
    method: 'POST',
    url: `/e2b/envd${url}`,
    headers: envdHeaders(t, sandboxID),
    payload,
  });
}

/** 1 flag byte + 4-byte BE length + JSON, repeated — the Connect stream shape. */
function parseEnvelopes(
  payload: Buffer,
): Array<{ flags: number; json: Record<string, unknown> }> {
  const frames: Array<{ flags: number; json: Record<string, unknown> }> = [];
  let offset = 0;
  while (offset + 5 <= payload.length) {
    const flags = payload.readUInt8(offset);
    const length = payload.readUInt32BE(offset + 1);
    const body = payload.subarray(offset + 5, offset + 5 + length);
    frames.push({
      flags,
      json: body.length > 0 ? JSON.parse(body.toString('utf8')) : {},
    });
    offset += 5 + length;
  }
  return frames;
}

/** One enveloped Connect request frame — what a streaming RPC's body looks like. */
function enveloped(message: Record<string, unknown>): Buffer {
  const json = Buffer.from(JSON.stringify(message), 'utf8');
  const head = Buffer.alloc(5);
  head.writeUInt8(0, 0);
  head.writeUInt32BE(json.length, 1);
  return Buffer.concat([head, json]);
}

function startCommand(
  t: TestApp,
  sandboxID: string,
  command: string,
  opts: {
    envs?: Record<string, string>;
    headers?: Record<string, string>;
    stdin?: boolean;
  } = {},
) {
  const message = {
    process: {
      cmd: '/bin/bash',
      args: ['-l', '-c', command],
      envs: opts.envs ?? {},
    },
    ...(opts.stdin ? { stdin: true } : {}),
  };
  return t.app.inject({
    method: 'POST',
    url: '/e2b/envd/process.Process/Start',
    headers: {
      ...envdHeaders(t, sandboxID),
      'content-type': 'application/connect+json',
      ...opts.headers,
    },
    payload: enveloped(message),
  });
}

/** What pty.create sends: bash -i -l plus a pty block, no -c command. */
function startPty(t: TestApp, sandboxID: string) {
  return t.app.inject({
    method: 'POST',
    url: '/e2b/envd/process.Process/Start',
    headers: {
      ...envdHeaders(t, sandboxID),
      'content-type': 'application/connect+json',
    },
    payload: enveloped({
      process: {
        cmd: '/bin/bash',
        args: ['-i', '-l'],
        envs: { TERM: 'xterm-256color' },
      },
      pty: { size: { cols: 80, rows: 24 } },
    }),
  });
}

function connectProcess(t: TestApp, sandboxID: string, pid: number) {
  return t.app.inject({
    method: 'POST',
    url: '/e2b/envd/process.Process/Connect',
    headers: {
      ...envdHeaders(t, sandboxID),
      'content-type': 'application/connect+json',
    },
    payload: enveloped({ process: { pid } }),
  });
}

/** Polls List until the sandbox shows a live process — Start's response is still in flight. */
async function waitForPid(t: TestApp, sandboxID: string): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const res = await envdRpc(t, sandboxID, '/process.Process/List', {});
    const procs = res.json().processes as Array<{ pid: number }>;
    if (procs.length > 0 && procs[0]) return procs[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('process never appeared in List');
}

describe('E2B control plane', () => {
  it('a call this control plane does not serve is 501 — never the 404 the SDK reads as "no such sandbox", for a sandbox that is right there', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    // e2b 2.31's updateNetwork() and createSnapshot(), and a route under
    // no sandbox at all.
    for (const [method, path] of [
      ['PUT', `/sandboxes/${sandboxID}/network`],
      ['POST', `/sandboxes/${sandboxID}/snapshots`],
      ['GET', '/volumes'],
    ] as const) {
      const res = await control(t, method, path, {});
      expect(res.statusCode, path).toBe(501);
      expect(res.json(), path).toEqual({
        code: 501,
        message: `${method} /e2b/api${path} is not implemented by Dormice`,
      });
    }
    // The sandbox is there, and one that is not is still a 404.
    expect(
      (await control(t, 'GET', `/sandboxes/${sandboxID}`)).statusCode,
    ).toBe(200);
    const absent = await control(
      t,
      'GET',
      '/sandboxes/00000000-0000-4000-8000-000000000000',
    );
    expect(absent.statusCode).toBe(404);
    expect(absent.json().code).toBe(404);
  });

  it('guards with X-API-KEY: e2b_-prefixed and bare tokens pass, others do not', async () => {
    const t = testApp();
    const denied = await t.app.inject({
      method: 'POST',
      url: '/e2b/api/sandboxes',
      headers: { 'x-api-key': 'e2b_wrong' },
      payload: {},
    });
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toEqual({ code: 401, message: 'invalid API key' });

    const bare = await t.app.inject({
      method: 'POST',
      url: '/e2b/api/sandboxes',
      headers: { 'x-api-key': TOKEN },
      payload: {},
    });
    expect(bare.statusCode).toBe(201);
  });

  it('creates a fresh sandbox per call — E2B semantics, no key given', async () => {
    const t = testApp();
    const mounted = await control(t, 'POST', '/sandboxes', {
      volumeMounts: [{ path: '/work', name: 'reports' }],
    });
    expect(mounted.statusCode).toBe(501);
    expect((await t.executor.listContainers()).size).toBe(0);
    expect(await t.executor.listDisks()).toHaveLength(0);
    expect((await control(t, 'GET', '/v2/sandboxes')).json()).toHaveLength(0);
    const first = await createSandbox(t);
    const second = await createSandbox(t);
    expect(first.sandboxID).not.toBe(second.sandboxID);
    // Minted from the ledger's signing secret — deliberately NOT something
    // the API token can recompute.
    expect(first.envdAccessToken).toBe(
      mintEnvdToken(getOrCreateSigningSecret(t.db), first.sandboxID),
    );
    expect(t.executor.stateOf(first.sandboxID)).toBe('running');
  });

  it('metadata.name is the Dormice extension: same key, same sandbox', async () => {
    const t = testApp();
    const first = await createSandbox(t, {
      metadata: { name: 'agent-7' },
    });
    const second = await createSandbox(t, {
      metadata: { name: 'agent-7' },
    });
    expect(second.sandboxID).toBe(first.sandboxID);
  });

  it('getInfo echoes metadata and reports the deadline as endAt', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t, {
      timeout: 600,
      metadata: { name: 'meta-echo', team: 'blue' },
    });
    const res = await control(t, 'GET', `/sandboxes/${sandboxID}`);
    expect(res.statusCode).toBe(200);
    const info = res.json();
    expect(info.state).toBe('running');
    expect(info.metadata).toEqual({ name: 'meta-echo', team: 'blue' });
    const endInMs = Date.parse(info.endAt) - Date.now();
    expect(endInMs).toBeGreaterThan(590_000);
    expect(endInMs).toBeLessThan(610_000);
  });

  it('info views carry every field the Python SDK hard-requires', async () => {
    // The JS SDK tolerates missing fields; the Python SDK's generated
    // models KeyError on them before user code runs (measured 2026-07-10:
    // absent clientID/diskSizeMB killed its whole suite at create). This
    // pins the full required set in the CI-run suite.
    const t = testApp();
    const create = await control(t, 'POST', '/sandboxes', {
      templateID: 'base',
    });
    expect(create.statusCode).toBe(201);
    const session = create.json();
    expect(session.clientID).toBe('node-test');
    expect(session.sandboxID).toBeDefined();
    expect(session.templateID).toBeDefined();
    expect(session.envdVersion).toBeDefined();

    const info = (
      await control(t, 'GET', `/sandboxes/${session.sandboxID}`)
    ).json();
    for (const field of [
      'clientID',
      'cpuCount',
      'diskSizeMB',
      'endAt',
      'envdVersion',
      'memoryMB',
      'sandboxID',
      'startedAt',
      'state',
      'templateID',
    ]) {
      expect(info[field], `info.${field}`).toBeDefined();
    }
    expect(info.diskSizeMB).toBe(10 * 1024);

    const listed = (await control(t, 'GET', '/v2/sandboxes')).json();
    expect(listed[0].clientID).toBe('node-test');
    expect(listed[0].diskSizeMB).toBe(10 * 1024);
  });

  it('kill destroys for real: container, disk, row — and 404s after', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const killed = await control(t, 'DELETE', `/sandboxes/${sandboxID}`);
    expect(killed.statusCode).toBe(204);
    expect(t.executor.stateOf(sandboxID)).toBeUndefined();
    expect(await t.executor.listDisks()).not.toContain(sandboxID);
    expect(findById(t.db, sandboxID)).toBeUndefined();

    const again = await control(t, 'DELETE', `/sandboxes/${sandboxID}`);
    expect(again.statusCode).toBe(404);
    // The SDK's kill() keys "already gone -> false" off this numeric code.
    expect(again.json().code).toBe(404);
  });

  it('an expired kill-deadline is protocol-dead immediately, reaped by the scanner after', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t, { timeout: 300 });
    const row = findById(t.db, sandboxID);
    expect(row?.onDeadline).toBe('kill');
    // Time-travel the deadline into the past instead of sleeping.
    setDeadline(t.db, sandboxID, {
      deadlineAt: new Date(Date.now() - 1000).toISOString(),
      onDeadline: 'kill',
    });

    // The view answers dead before any physical teardown happened.
    expect(
      (await control(t, 'GET', `/sandboxes/${sandboxID}`)).statusCode,
    ).toBe(404);
    const connect = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/connect`,
      {
        timeout: 300,
      },
    );
    expect(connect.statusCode).toBe(404);

    // The scanner's sweep makes it physical.
    const result = await scanOnce(t.db, t.executor, t.locks, new Date());
    expect(result.expiredKilled).toBe(1);
    expect(t.executor.stateOf(sandboxID)).toBeUndefined();
  });

  it('autoPause parks at the deadline and connect revives with a fresh TTL', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t, {
      timeout: 300,
      autoPause: true,
    });
    setDeadline(t.db, sandboxID, {
      deadlineAt: new Date(Date.now() - 1000).toISOString(),
      onDeadline: 'pause',
    });

    const paused = await control(t, 'GET', `/sandboxes/${sandboxID}`);
    expect(paused.json().state).toBe('paused');

    const connect = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/connect`,
      {
        timeout: 300,
      },
    );
    expect(connect.statusCode).toBe(201); // 201 = this connect resumed it

    const info = await control(t, 'GET', `/sandboxes/${sandboxID}`);
    expect(info.json().state).toBe('running');
    const fresh = findById(t.db, sandboxID);
    expect(Date.parse(fresh?.deadlineAt ?? '')).toBeGreaterThan(Date.now());

    for (const scannerFirst of [false, true]) {
      const { sandboxID: id } = await createSandbox(t, {
        autoPause: true,
        autoPauseMemory: false,
      });
      await t.executor.writeFiles(id, [
        { path: 'kept', content: Buffer.from('yes') },
      ]);
      const process = await t.executor.execStream(id, {
        command: 'sleep 20',
        timeoutSeconds: 30,
        onStdout: () => {},
        onStderr: () => {},
      });
      setDeadline(t.db, id, {
        deadlineAt: new Date(Date.now() - 1000).toISOString(),
        onDeadline: 'pause',
      });
      if (scannerFirst) {
        await freezeSandbox(t.db, t.executor, id);
        const sweep = await scanOnce(t.db, t.executor, t.locks, new Date());
        expect(sweep.stopped).toBe(1);
        expect(findById(t.db, id)?.state).toBe('stopped');
      }
      const connected = await control(
        t,
        'POST',
        `/sandboxes/${id}/connect`,
        {},
      );
      expect(connected.statusCode).toBe(201);
      expect((await process.wait()).exitCode).toBe(137);
      expect((await t.executor.readFile(id, 'kept')).toString()).toBe('yes');
    }
  });

  it('refuses by name a create that asks for what would silently be missing; what the SDK sends by default passes', async () => {
    const t = testApp();
    // The official SDK's create body when the caller passes no options.
    const defaults = {
      templateID: 'base',
      timeout: 300,
      secure: true,
      allow_internet_access: true,
      autoPause: false,
      autoResume: { enabled: false },
    };
    expect((await control(t, 'POST', '/sandboxes', defaults)).statusCode).toBe(
      201,
    );
    const before = (await control(t, 'GET', '/v2/sandboxes')).json().length;

    for (const [asked, named] of [
      [{ allow_internet_access: false }, 'allowInternetAccess: false'],
      [{ network: { denyOut: ['0.0.0.0/0'] } }, 'network.denyOut'],
      [{ network: { allowOut: ['api.example.com'] } }, 'network.allowOut'],
      [
        { network: { allowPublicTraffic: false } },
        'network.allowPublicTraffic: false',
      ],
    ] as const) {
      const res = await control(t, 'POST', '/sandboxes', {
        ...defaults,
        ...asked,
      });
      expect(res.statusCode, named).toBe(400);
      expect(res.json().message, named).toContain(
        `${named} is not implemented by Dormice`,
      );
    }
    // Nothing was created on the way to a refusal.
    expect((await control(t, 'GET', '/v2/sandboxes')).json()).toHaveLength(
      before,
    );
    // An empty rule set and an open preview ask for nothing.
    expect(
      (
        await control(t, 'POST', '/sandboxes', {
          ...defaults,
          network: { allowOut: [], allowPublicTraffic: true },
          volumeMounts: [],
        })
      ).statusCode,
    ).toBe(201);
  });

  it('pause parks (frozen), reports paused, 409s a second pause, connect resumes', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const paused = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/pause`,
      {},
    );
    expect(paused.statusCode).toBe(204);
    expect(t.executor.stateOf(sandboxID)).toBe('paused');
    expect(
      (await control(t, 'GET', `/sandboxes/${sandboxID}`)).json().state,
    ).toBe('paused');

    const again = await control(t, 'POST', `/sandboxes/${sandboxID}/pause`, {});
    expect(again.statusCode).toBe(409);

    const connect = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/connect`,
      {
        timeout: 300,
      },
    );
    expect(connect.statusCode).toBe(201);
    expect(t.executor.stateOf(sandboxID)).toBe('running');
  });

  it('a paused sandbox outlives the deadline it was created with: the pause takes its clock off, a scan a day later leaves it be — also one an older build paused, its deadline still on the row — and a connect revives it, files intact, with time ahead of it again', async () => {
    const t = testApp();
    // The SDK's defaults: five minutes, killed at the deadline.
    const { sandboxID } = await createSandbox(t, { timeout: 300 });
    await putFile(t, sandboxID, 'work.txt', 'a day of work\n');
    await control(t, 'POST', `/sandboxes/${sandboxID}/pause`, {});
    // Paused, it has no clock — what it is to do at a deadline stays, and
    // the end the SDK is told of is far ahead.
    expect(findById(t.db, sandboxID)).toMatchObject({
      deadlineAt: null,
      onDeadline: 'kill',
    });
    const info = (await control(t, 'GET', `/sandboxes/${sandboxID}`)).json();
    expect(info.state).toBe('paused');
    expect(Date.parse(info.endAt)).toBeGreaterThan(Date.now() + 300_000);
    // And none can be set while the pause lasts.
    const timeout = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/timeout`,
      { timeout: 60 },
    );
    expect(timeout.statusCode).toBe(409);
    expect(findById(t.db, sandboxID)?.deadlineAt).toBeNull();
    // The row as a build before this rule left a paused sandbox: the
    // pause, and the deadline it was created with, long past.
    setDeadline(t.db, sandboxID, {
      deadlineAt: new Date(Date.now() - 60_000).toISOString(),
      onDeadline: 'kill',
    });
    // Beside it, a sandbox nobody paused.
    const running = await createSandbox(t, { timeout: 300 });

    // A day later the deadline both were created with is long past: the
    // running one is dead by it, the paused one is where it was left.
    const nextDay = new Date(Date.now() + 24 * 3600 * 1000);
    const sweep = await scanOnce(t.db, t.executor, t.locks, nextDay);
    expect(sweep.expiredKilled).toBe(1);
    expect(findById(t.db, running.sandboxID)).toBeUndefined();
    expect(findById(t.db, sandboxID)?.state).toBe('frozen');

    const connect = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/connect`,
      { timeout: 300 },
    );
    expect(connect.statusCode).toBe(201);
    const back = await t.app.inject({
      method: 'GET',
      url: '/e2b/envd/files?path=work.txt',
      headers: envdHeaders(t, sandboxID),
    });
    expect(back.body).toBe('a day of work\n');
    // Running again, with its timeout ahead of it.
    const deadline = findById(t.db, sandboxID)?.deadlineAt;
    expect(Date.parse(deadline ?? '')).toBeGreaterThan(Date.now() + 290_000);
  });

  it('a paused sandbox the native face wakes runs on with no deadline, not under the one it was paused with', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t, { timeout: 300 });
    await control(t, 'POST', `/sandboxes/${sandboxID}/pause`, {});
    // As an older build left it: the deadline still on the row, and past.
    setDeadline(t.db, sandboxID, {
      deadlineAt: new Date(Date.now() - 60_000).toISOString(),
      onDeadline: 'kill',
    });
    const name = findById(t.db, sandboxID)?.name;
    const woken = await t.app.inject({
      method: 'POST',
      url: '/acquireSandbox',
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { name },
    });
    expect(woken.statusCode).toBe(200);
    expect(findById(t.db, sandboxID)).toMatchObject({
      state: 'active',
      pausedByUser: false,
      deadlineAt: null,
    });
    // The scan that used to destroy it under its caller's feet.
    const sweep = await scanOnce(t.db, t.executor, t.locks, new Date());
    expect(sweep.expiredKilled).toBe(0);
    expect(findById(t.db, sandboxID)?.state).toBe('active');
  });

  it('pause with memory:false maps to stopped — filesystem only, cold boot on resume', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const res = await control(t, 'POST', `/sandboxes/${sandboxID}/pause`, {
      memory: false,
    });
    expect(res.statusCode).toBe(204);
    // Stopped is the disk alone: the shell went with its processes.
    expect(t.executor.stateOf(sandboxID)).toBeUndefined();
    expect(findById(t.db, sandboxID)?.state).toBe('stopped');
    // The resume: a shell again, and the pause mark lifted with the wake.
    const resumed = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/connect`,
      {
        timeout: 60,
      },
    );
    expect(resumed.statusCode).toBe(201);
    expect(t.executor.stateOf(sandboxID)).toBe('running');
    expect(findById(t.db, sandboxID)).toMatchObject({
      state: 'active',
      pausedByUser: false,
    });
  });

  it('metrics with no history takes one live reading, SDK field names', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    // The sampler never ticked: the window is empty, the sandbox measurable
    // and the default window reaches "now" — the compatibility fallback
    // answers one live sample (real E2B has data seconds after create; an
    // empty array would read as breakage).
    const res = await control(t, 'GET', `/sandboxes/${sandboxID}/metrics`);
    expect(res.statusCode).toBe(200);
    const samples = res.json();
    expect(samples).toHaveLength(1);
    const m = samples[0];
    expect(Date.parse(m.timestamp)).not.toBeNaN();
    expect(
      Math.abs(Date.parse(m.timestamp) / 1000 - m.timestampUnix),
    ).toBeLessThanOrEqual(1);
    expect(m.cpuCount).toBeGreaterThanOrEqual(1);
    expect(m.cpuUsedPct).toBeGreaterThanOrEqual(0);
    expect(m.memUsed).toBeGreaterThan(0);
    expect(m.memTotal).toBeGreaterThan(0);
    expect(m.memCache).toBeGreaterThanOrEqual(0);
    expect(m.diskUsed).toBeGreaterThan(0);
    expect(m.diskTotal).toBeGreaterThan(0);
  });

  it('metrics slices the sampled history by start/end (unix seconds)', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    // Date this sandbox back two hours. The default E2B window includes
    // samples older than the native one-hour window.
    t.db
      .update(sandboxes)
      .set({ createdAt: new Date(Date.now() - 7200_000).toISOString() })
      .run();
    await sampleOnce(
      t.db,
      t.executor,
      new Date(Date.now() - 5400_000),
      tickOpts(),
    );
    // Three sampler ticks 30s apart, in the recent past.
    const t0 = Date.now() - 120_000;
    for (let i = 0; i < 3; i += 1) {
      await sampleOnce(t.db, t.executor, new Date(t0 + i * 30_000), tickOpts());
    }
    const lifetime = await control(t, 'GET', `/sandboxes/${sandboxID}/metrics`);
    expect(lifetime.json()).toHaveLength(4);
    // A window around the middle tick: exactly that sample, ISO and unix
    // spellings agreeing.
    const start = Math.floor((t0 + 15_000) / 1000);
    const end = Math.floor((t0 + 45_000) / 1000);
    const res = await control(
      t,
      'GET',
      `/sandboxes/${sandboxID}/metrics?start=${start}&end=${end}`,
    );
    expect(res.statusCode).toBe(200);
    const samples = res.json();
    expect(samples).toHaveLength(1);
    expect(samples[0].timestamp).toBe(new Date(t0 + 30_000).toISOString());
    expect(samples[0].timestampUnix).toBe(Math.floor((t0 + 30_000) / 1000));

    // An explicitly past window with no rows answers [] — the live fallback
    // never fills a window that does not reach "now" (a reading taken now
    // would land outside it, a lie).
    const past = await control(
      t,
      'GET',
      `/sandboxes/${sandboxID}/metrics?start=1&end=2`,
    );
    expect(past.statusCode).toBe(200);
    expect(past.json()).toEqual([]);

    // Seconds beyond what a JS Date can represent are rejected at the door
    // as a 400 — never a RangeError-turned-500 deep in the handler.
    const absurd = await control(
      t,
      'GET',
      `/sandboxes/${sandboxID}/metrics?start=9000000000000`,
    );
    expect(absurd.statusCode).toBe(400);
  });

  it('metrics reads a frozen sandbox without waking it; a stopped one answers []', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t, { timeout: 86400 });
    // Freeze through the idle scanner, exactly like production.
    const row = findById(t.db, sandboxID);
    const later = new Date(
      Date.now() + ((row?.freezeAfterSeconds ?? 0) + 60) * 1000,
    );
    await scanOnce(t.db, t.executor, t.locks, later);
    expect(t.executor.stateOf(sandboxID)).toBe('paused');

    // No history: the fallback measures the paused container as it sleeps.
    const frozen = await control(t, 'GET', `/sandboxes/${sandboxID}/metrics`);
    expect(frozen.statusCode).toBe(200);
    expect(frozen.json()).toHaveLength(1);
    // Observation is not activity: still paused afterwards.
    expect(t.executor.stateOf(sandboxID)).toBe('paused');

    // keepMemory:false parks it stopped — nothing runs, no history was
    // sampled, and the fallback refuses to measure a dead container.
    await control(t, 'POST', `/sandboxes/${sandboxID}/pause`, {
      memory: false,
    });
    const stopped = await control(t, 'GET', `/sandboxes/${sandboxID}/metrics`);
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json()).toEqual([]);
  });

  it('metrics 404s an unknown sandbox in the control-plane dialect', async () => {
    const t = testApp();
    const res = await control(t, 'GET', '/sandboxes/no-such/metrics');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      code: 404,
      message: 'sandbox "no-such" not found',
    });
  });

  it('finds by a metadata value that needs escaping, encoded as the official SDKs encode it', async () => {
    const t = testApp();
    const metadata = {
      owner: 'alice@example.com',
      'path/key': 'a b/c:d 100% 中文+',
    };
    const mine = await createSandbox(t, { metadata });
    await createSandbox(t, { metadata: { owner: 'bob@example.com' } });
    // The SDK's own three layers (its list paginator): each key and value
    // through encodeURIComponent, the pairs through URLSearchParams, and
    // the resulting string as one query parameter's value.
    const sdkFilter = (pairs: Record<string, string>) =>
      encodeURIComponent(
        new URLSearchParams(
          Object.fromEntries(
            Object.entries(pairs).map(([key, value]) => [
              encodeURIComponent(key),
              encodeURIComponent(value),
            ]),
          ),
        ).toString(),
      );
    const found = await control(
      t,
      'GET',
      `/v2/sandboxes?metadata=${sdkFilter(metadata)}`,
    );
    expect(found.statusCode).toBe(200);
    expect(found.json().map((s: { sandboxID: string }) => s.sandboxID)).toEqual(
      [mine.sandboxID],
    );
    // A value that is no valid encoding is compared as written.
    const literal = await createSandbox(t, { metadata: { rate: '50%' } });
    const byLiteral = await control(
      t,
      'GET',
      `/v2/sandboxes?metadata=${encodeURIComponent('rate=50%')}`,
    );
    expect(
      byLiteral.json().map((s: { sandboxID: string }) => s.sandboxID),
    ).toEqual([literal.sandboxID]);
  });

  it('a sandbox that ends between two pages costs the listing nothing but itself', async () => {
    // The cursor names the last sandbox a page gave (shared e2b-list.ts).
    // While it was an offset, a sandbox already listed that ended before
    // the next page — killed here; the default timeout does it with
    // nobody's help — moved every later one up, and a live sandbox was
    // never listed.
    const t = testApp();
    const made: string[] = [];
    for (let i = 0; i < 5; i++) {
      made.push((await createSandbox(t)).sandboxID);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const newestFirst = [...made].reverse();
    const pageOne = await control(t, 'GET', '/v2/sandboxes?limit=2');
    expect(
      pageOne.json().map((s: { sandboxID: string }) => s.sandboxID),
    ).toEqual(newestFirst.slice(0, 2));
    const killed = await control(t, 'DELETE', `/sandboxes/${newestFirst[0]}`);
    expect(killed.statusCode).toBe(204);
    const rest: string[] = [];
    let token = pageOne.headers['x-next-token'];
    while (token !== undefined) {
      const page = await control(
        t,
        'GET',
        `/v2/sandboxes?limit=2&nextToken=${encodeURIComponent(String(token))}`,
      );
      expect(page.statusCode).toBe(200);
      rest.push(...page.json().map((s: { sandboxID: string }) => s.sandboxID));
      token = page.headers['x-next-token'];
    }
    expect(rest).toEqual(newestFirst.slice(2));
    const garbage = await control(t, 'GET', '/v2/sandboxes?nextToken=2');
    expect(garbage.statusCode).toBe(400);
  });

  it('lists with metadata and state filters, paginating via x-next-token', async () => {
    const t = testApp();
    const blue1 = await createSandbox(t, { metadata: { team: 'blue' } });
    const blue2 = await createSandbox(t, { metadata: { team: 'blue' } });
    await createSandbox(t, { metadata: { team: 'red' } });

    const blues = await control(t, 'GET', '/v2/sandboxes?metadata=team%3Dblue');
    expect(blues.statusCode).toBe(200);
    expect(
      blues
        .json()
        .map((s: { sandboxID: string }) => s.sandboxID)
        .sort(),
    ).toEqual([blue1.sandboxID, blue2.sandboxID].sort());

    await control(t, 'POST', `/sandboxes/${blue1.sandboxID}/pause`, {});
    const pausedOnly = await control(t, 'GET', '/v2/sandboxes?state=paused');
    expect(
      pausedOnly.json().map((s: { sandboxID: string }) => s.sandboxID),
    ).toEqual([blue1.sandboxID]);

    const pageOne = await control(t, 'GET', '/v2/sandboxes?limit=2');
    expect(pageOne.json()).toHaveLength(2);
    // Opaque: the sandbox the page ended with (shared e2b-list.ts).
    const token = pageOne.headers['x-next-token'];
    expect(token).toEqual(expect.any(String));
    const pageTwo = await control(
      t,
      'GET',
      `/v2/sandboxes?limit=2&nextToken=${encodeURIComponent(String(token))}`,
    );
    expect(pageTwo.json()).toHaveLength(1);
    expect(pageTwo.headers['x-next-token']).toBeUndefined();
  });

  it('carries no domain field when the sandbox domain is not configured', async () => {
    // getHost's raw material must be honestly absent, not guessed at — the
    // SDK would otherwise build hosts that resolve nowhere. The configured
    // side is pinned by sandbox-proxy.test.ts over a real socket.
    const t = testApp();
    const created = await control(t, 'POST', '/sandboxes', {});
    expect(created.json()).not.toHaveProperty('domain');
    const info = await control(
      t,
      'GET',
      `/sandboxes/${created.json().sandboxID}`,
    );
    expect(info.json()).not.toHaveProperty('domain');
  });

  it('never imposes a deadline on a natively-acquired sandbox', async () => {
    const t = testApp();
    const native = await t.app.inject({
      method: 'POST',
      url: '/acquireSandbox',
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { name: 'native-immortal' },
    });
    const sandboxId = native.json().sandbox.id;

    const res = await control(t, 'POST', `/sandboxes/${sandboxId}/timeout`, {
      timeout: 60,
    });
    expect(res.statusCode).toBe(204);
    // Accepted but not applied: immortality is the owner's choice.
    expect(findById(t.db, sandboxId)?.deadlineAt).toBeNull();
  });

  it('serves create and connect on the /v2 routes e2b ≥ 2.51 uses, with the defaults that SDK no longer sends', async () => {
    const t = testApp();
    // e2b 2.64's whole create body when the caller chose nothing.
    const created = await control(t, 'POST', '/v2/sandboxes', {
      templateID: 'base',
    });
    expect(created.statusCode).toBe(201);
    const { sandboxID, envdAccessToken } = created.json();
    expect(envdAccessToken).toEqual(expect.any(String));
    const info = (await control(t, 'GET', `/sandboxes/${sandboxID}`)).json();
    const ttl = Date.parse(info.endAt) - Date.now();
    expect(ttl).toBeGreaterThan(295_000);
    expect(ttl).toBeLessThanOrEqual(300_000);
    // …and its connect body: no timeout at all.
    const connected = await control(
      t,
      'POST',
      `/v2/sandboxes/${sandboxID}/connect`,
      {},
    );
    expect(connected.statusCode).toBe(200);
    expect(connected.json().sandboxID).toBe(sandboxID);
  });

  it('takes a connect with no body at all, as the /v2 route allows, and a pause whose body is a JSON null, as e2b 2.28 sends it', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const bare = await t.app.inject({
      method: 'POST',
      url: `/e2b/api/v2/sandboxes/${sandboxID}/connect`,
      headers: apiKey,
    });
    expect(bare.statusCode).toBe(200);
    const paused = await t.app.inject({
      method: 'POST',
      url: `/e2b/api/sandboxes/${sandboxID}/pause`,
      headers: { ...apiKey, 'content-type': 'application/json' },
      payload: 'null',
    });
    expect(paused.statusCode).toBe(204);
  });
});

describe('E2B envd surface', () => {
  it('health probes the logical state: running 204, paused 502, unknown 502', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const probe = (id: string) =>
      t.app.inject({
        method: 'GET',
        url: '/e2b/envd/health',
        headers: { 'e2b-sandbox-id': id },
      });

    expect((await probe(sandboxID)).statusCode).toBe(204);
    await control(t, 'POST', `/sandboxes/${sandboxID}/pause`, {});
    expect((await probe(sandboxID)).statusCode).toBe(502);
    expect((await probe('no-such-sandbox')).statusCode).toBe(502);
  });

  it('rejects a wrong or missing envd access token', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const res = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/Stat',
      headers: { 'e2b-sandbox-id': sandboxID, 'x-access-token': 'wrong' },
      payload: { path: '/home/user' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('unauthenticated');
  });

  it('only the health route answers without the token: a query that ends in /health opens no other door', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    await putFile(t, sandboxID, 'secret.txt', 'the tenant keeps this\n');
    const bare = (method: 'GET' | 'POST', url: string) =>
      t.app.inject({
        method,
        url: `/e2b/envd${url}`,
        headers: { 'e2b-sandbox-id': sandboxID },
      });
    // What the hook once let through: it judged the URL, query and all.
    for (const url of [
      '/files?path=secret.txt&x=/health',
      '/files?path=secret.txt&username=root&x=/health',
    ]) {
      const res = await bare('GET', url);
      expect(res.statusCode, url).toBe(401);
      expect(res.body, url).not.toContain('the tenant keeps this');
    }
    // And what it never did: a path below /files, the plain request.
    for (const url of [
      '/files/health?path=secret.txt',
      '/files?path=secret.txt',
    ]) {
      expect((await bare('GET', url)).statusCode, url).toBe(401);
    }
    // The probe itself is open — with a query too, which the old hook,
    // reading the URL's end, refused.
    expect((await bare('GET', '/health')).statusCode).toBe(204);
    expect((await bare('GET', '/health?x=1')).statusCode).toBe(204);
  });

  it('a token derived from the API token no longer opens the envd door', async () => {
    // The decoupling pin: envd tokens derive from the ledger's signing
    // secret. If someone re-couples them to the API token, this goes red.
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const res = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/Stat',
      headers: {
        'e2b-sandbox-id': sandboxID,
        'x-access-token': mintEnvdToken(TOKEN, sandboxID),
      },
      payload: { path: '/home/user' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('files round-trip over plain HTTP: multipart up, raw bytes down, content-length exact', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const content = 'streamed through multipart\n';
    const boundary = 'dormice-test-boundary';
    const body = [
      `--${boundary}`,
      // A nested filename on purpose: busboy's default strips directories
      // (preservePath pins the fix — a bare basename would pass by luck).
      'Content-Disposition: form-data; name="file"; filename="/home/user/nested/up.txt"',
      'Content-Type: application/octet-stream',
      '',
      content,
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const up = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/files?username=user',
      headers: {
        ...envdHeaders(t, sandboxID),
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: body,
    });
    expect(up.statusCode).toBe(200);
    expect(up.json()).toEqual([
      { name: 'up.txt', type: 'file', path: '/home/user/nested/up.txt' },
    ]);

    const down = await t.app.inject({
      method: 'GET',
      url: '/e2b/envd/files?path=/home/user/nested/up.txt&username=user',
      headers: envdHeaders(t, sandboxID),
    });
    expect(down.statusCode).toBe(200);
    expect(down.headers['content-length']).toBe(String(content.length));
    expect(down.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(down.headers['content-disposition']).toBe(
      "inline; filename*=utf-8''up.txt",
    );
    expect(down.body).toBe(content);

    const missing = await t.app.inject({
      method: 'GET',
      url: '/e2b/envd/files?path=/home/user/void.txt',
      headers: envdHeaders(t, sandboxID),
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe('not_found');
  });

  it('honors single byte ranges on the download face — video playback lives here', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const content = '0123456789abcdefghij';
    const up = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/files?path=range.txt&username=user',
      headers: {
        ...envdHeaders(t, sandboxID),
        'content-type': 'application/octet-stream',
      },
      payload: content,
    });
    expect(up.statusCode).toBe(200);
    const get = (range?: string, ifRange?: string) =>
      t.app.inject({
        method: 'GET',
        url: '/e2b/envd/files?path=range.txt&username=user',
        headers: {
          ...envdHeaders(t, sandboxID),
          ...(range ? { range } : {}),
          ...(ifRange ? { 'if-range': ifRange } : {}),
        },
      });

    // The plain 200 now advertises ranges — the player's cue to even try.
    const full = await get();
    expect(full.statusCode).toBe(200);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['access-control-expose-headers']).toContain(
      'content-range',
    );

    const stale = await get('bytes=3-', 'Thu, 01 Jan 1970 00:00:00 GMT');
    expect(stale.statusCode).toBe(200);
    expect(stale.body).toBe(content);
    expect((await get('bytes=30-', '"old-etag"')).statusCode).toBe(200);
    const slice = await get('bytes=2-5', String(full.headers['last-modified']));
    expect(slice.statusCode).toBe(206);
    expect(slice.body).toBe('2345');
    expect(slice.headers['content-range']).toBe('bytes 2-5/20');
    expect(slice.headers['content-length']).toBe('4');

    // The suffix form — an mp4 player's tail-of-file moov probe.
    const tail = await get('bytes=-4');
    expect(tail.statusCode).toBe(206);
    expect(tail.body).toBe('ghij');
    expect(tail.headers['content-range']).toBe('bytes 16-19/20');

    // Open-ended — every seek is bytes=N-.
    const open = await get('bytes=15-');
    expect(open.statusCode).toBe(206);
    expect(open.body).toBe('fghij');

    // An end past EOF clamps (RFC's rule; players lean on it)…
    const clamped = await get('bytes=18-9999');
    expect(clamped.statusCode).toBe(206);
    expect(clamped.body).toBe('ij');
    expect(clamped.headers['content-range']).toBe('bytes 18-19/20');

    // …but a START past EOF is the one hard refusal, naming the real size
    // so a resuming client can recover instead of looping.
    const past = await get('bytes=20-');
    expect(past.statusCode).toBe(416);
    expect(past.headers['content-range']).toBe('bytes */20');
    expect(past.json().code).toBe('invalid_argument');

    // Multi-range (and any other spec we don't speak) is lawfully ignored.
    const multi = await get('bytes=0-1,4-5');
    expect(multi.statusCode).toBe(200);
    expect(multi.body).toBe(content);
  });

  it('accepts octet-stream uploads with the path in the query', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const res = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/files?path=raw.bin&username=user',
      headers: {
        ...envdHeaders(t, sandboxID),
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from([1, 2, 3, 250]),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      { name: 'raw.bin', type: 'file', path: '/home/user/raw.bin' },
    ]);
  });

  it('decodes a gzip content-encoding on octet-stream uploads', async () => {
    // The SDK's write(gzip=true) compresses the whole body; storing the
    // gzip framing would deliver a corrupted file (measured 2026-07-10
    // under the Python SDK, the option's main user).
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const plain = 'compressible '.repeat(64);
    const res = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/files?path=zipped.txt&username=user',
      headers: {
        ...envdHeaders(t, sandboxID),
        'content-type': 'application/octet-stream',
        'content-encoding': 'gzip',
      },
      payload: gzipSync(Buffer.from(plain)),
    });
    expect(res.statusCode).toBe(200);

    const down = await t.app.inject({
      method: 'GET',
      url: '/e2b/envd/files?path=zipped.txt&username=user',
      headers: envdHeaders(t, sandboxID),
    });
    expect(down.body).toBe(plain);
  });

  it("a body that is not the gzip its Content-Encoding claims is the caller's 400", async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const res = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/files?path=claimed.txt&username=user',
      headers: {
        ...envdHeaders(t, sandboxID),
        'content-type': 'application/octet-stream',
        'content-encoding': 'gzip',
      },
      payload: 'this is not gzip at all',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'invalid_argument' });
    expect(res.json().message).toContain('not valid gzip');
    // The fake writes a file once its stream has ended, so here there is
    // none; a real sandbox's writer has made the file by then and leaves
    // it empty.
    const down = await t.app.inject({
      method: 'GET',
      url: '/e2b/envd/files?path=claimed.txt&username=user',
      headers: envdHeaders(t, sandboxID),
    });
    expect(down.statusCode).toBe(404);
  });

  it('a decoder that has failed before the executor listens to it leaves no error for the process, and is still the 400', async () => {
    // The real executor is three engine round trips from listening when
    // the route hands it the decoder, and zlib has refused the body by
    // then. The fake listens in the tick it is called, which hid this:
    // here it listens late.
    const executor = new FakeExecutor();
    const t = testApp(executor);
    const { sandboxID } = await createSandbox(t);
    const write = executor.writeFileStream.bind(executor);
    executor.writeFileStream = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return write(...args);
    };
    // An 'error' nobody listens for is thrown out of the emitter: the
    // daemon has no uncaughtException handler, so it is the daemon's end.
    const crashes: unknown[] = [];
    const onUncaught = (err: unknown) => crashes.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      const res = await t.app.inject({
        method: 'POST',
        url: '/e2b/envd/files?path=late.txt&username=user',
        headers: {
          ...envdHeaders(t, sandboxID),
          'content-type': 'application/octet-stream',
          'content-encoding': 'gzip',
        },
        payload: 'this is not gzip at all',
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain('not valid gzip');
      expect(crashes).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('a route the envd face does not serve is 501 unimplemented, not the not_found the SDKs read as "no such file"', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const res = await envdRpc(t, sandboxID, '/filesystem.Filesystem/Compose', {
      path: '/home/user/x',
    });
    expect(res.statusCode).toBe(501);
    expect(res.json().code).toBe('unimplemented');
  });

  it('speaks the filesystem service: Stat, ListDir, MakeDir, Move, Remove', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    await envdRpc(t, sandboxID, '/filesystem.Filesystem/MakeDir', {
      path: '/home/user/dir',
    });
    // MakeDir again: already_exists — the SDK reads it as false.
    const dup = await envdRpc(t, sandboxID, '/filesystem.Filesystem/MakeDir', {
      path: '/home/user/dir',
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().code).toBe('already_exists');

    await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/files?path=/home/user/dir/f.txt',
      headers: {
        ...envdHeaders(t, sandboxID),
        'content-type': 'application/octet-stream',
      },
      payload: 'content!',
    });

    const stat = await envdRpc(t, sandboxID, '/filesystem.Filesystem/Stat', {
      path: '/home/user/dir/f.txt',
    });
    expect(stat.statusCode).toBe(200);
    expect(stat.json().entry).toMatchObject({
      name: 'f.txt',
      type: 'FILE_TYPE_FILE',
      path: '/home/user/dir/f.txt',
      size: '8', // proto int64 travels as a string
      permissions: '-rw-r--r--',
      owner: 'user',
    });

    const list = await envdRpc(t, sandboxID, '/filesystem.Filesystem/ListDir', {
      path: '/home/user/dir',
      depth: 1,
    });
    expect(list.json().entries.map((e: { path: string }) => e.path)).toEqual([
      '/home/user/dir/f.txt',
    ]);

    const moved = await envdRpc(t, sandboxID, '/filesystem.Filesystem/Move', {
      source: '/home/user/dir/f.txt',
      destination: '/home/user/dir/g.txt',
    });
    expect(moved.json().entry.path).toBe('/home/user/dir/g.txt');

    const removed = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/Remove',
      {
        path: '/home/user/dir',
      },
    );
    expect(removed.statusCode).toBe(200);
    const gone = await envdRpc(t, sandboxID, '/filesystem.Filesystem/Stat', {
      path: '/home/user/dir',
    });
    expect(gone.statusCode).toBe(404);
    expect(gone.json().code).toBe('not_found');

    // Real envd's Remove is os.RemoveAll: a path that is not there is not
    // an error (the official SDK's suite removes one and expects quiet).
    const again = await envdRpc(t, sandboxID, '/filesystem.Filesystem/Remove', {
      path: '/home/user/dir',
    });
    expect(again.statusCode).toBe(200);
    // Real envd's Move makes the destination's directories (EnsureDirs).
    await envdRpc(t, sandboxID, '/filesystem.Filesystem/MakeDir', {
      path: '/home/user/src',
    });
    const deep = await envdRpc(t, sandboxID, '/filesystem.Filesystem/Move', {
      source: '/home/user/src',
      destination: '/home/user/made/by/move/dst',
    });
    expect(deep.statusCode).toBe(200);
    const parent = await envdRpc(t, sandboxID, '/filesystem.Filesystem/Stat', {
      path: '/home/user/made/by/move',
    });
    expect(parent.json().entry.type).toBe('FILE_TYPE_DIRECTORY');
  });

  it('streams Process/Start: start, live data, end with the honest exit code', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const res = await startCommand(t, sandboxID, 'echo hi');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/connect+json');

    const frames = parseEnvelopes(res.rawPayload);
    const events = frames
      .filter((f) => f.flags === 0)
      .map((f) => f.json.event as Record<string, unknown>);
    expect(events[0]).toHaveProperty('start');
    const data = events.find((e) => 'data' in e) as {
      data: { stdout: string };
    };
    expect(Buffer.from(data.data.stdout, 'base64').toString('utf8')).toBe(
      'hi\n',
    );
    const end = events.at(-1) as { end: { exitCode: number; exited: boolean } };
    expect(end.end).toMatchObject({ exitCode: 0, exited: true });
    // The closing frame: flags 0x02, empty object — a clean end of stream.
    expect(frames.at(-1)).toEqual({ flags: 2, json: {} });
  });

  it('a nonzero exit is a result on the wire, never an error frame', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const frames = parseEnvelopes(
      (await startCommand(t, sandboxID, 'exit 7')).rawPayload,
    );
    const end = frames
      .filter((f) => f.flags === 0)
      .map((f) => f.json.event as Record<string, unknown>)
      .find((e) => 'end' in e) as { end: { exitCode: number } };
    expect(end.end.exitCode).toBe(7);
    expect(frames.at(-1)).toEqual({ flags: 2, json: {} });
  });

  it('sandbox-level envs sit under per-command envs', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t, {
      envVars: { FROM_SANDBOX: 'base', SHADOWED: 'under' },
    });
    const one = parseEnvelopes(
      (await startCommand(t, sandboxID, 'printenv FROM_SANDBOX')).rawPayload,
    )
      .filter((f) => f.flags === 0)
      .map((f) => f.json.event as { data?: { stdout?: string } })
      .find((e) => e.data?.stdout);
    expect(
      Buffer.from(one?.data?.stdout ?? '', 'base64').toString('utf8'),
    ).toBe('base\n');

    const two = parseEnvelopes(
      (
        await startCommand(t, sandboxID, 'printenv SHADOWED', {
          envs: { SHADOWED: 'over' },
        })
      ).rawPayload,
    )
      .filter((f) => f.flags === 0)
      .map((f) => f.json.event as { data?: { stdout?: string } })
      .find((e) => e.data?.stdout);
    expect(
      Buffer.from(two?.data?.stdout ?? '', 'base64').toString('utf8'),
    ).toBe('over\n');
  });

  it('user rides Basic auth: root runs as root, an unknown name is refused in both dialects', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const basic = (name: string) => ({
      authorization: `Basic ${Buffer.from(`${name}:`).toString('base64')}`,
    });

    // Streaming face: Start with Basic root — whoami answers root.
    const asRoot = await startCommand(t, sandboxID, 'whoami', {
      headers: basic('root'),
    });
    const events = parseEnvelopes(asRoot.rawPayload)
      .filter((f) => f.flags === 0)
      .map((f) => f.json.event as Record<string, unknown>);
    const data = events.find((e) => 'data' in e) as {
      data: { stdout: string };
    };
    expect(Buffer.from(data.data.stdout, 'base64').toString('utf8')).toBe(
      'root\n',
    );

    // Streaming face, unknown name: refused inside the stream, before start.
    const refused = await startCommand(t, sandboxID, 'whoami', {
      headers: basic('nobody'),
    });
    const frames = parseEnvelopes(refused.rawPayload);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      flags: 2,
      json: {
        error: {
          code: 'unauthenticated',
          message: "invalid username: 'nobody'",
        },
      },
    });

    // Unary face: same identity, same refusal, unary dialect.
    const stat = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/Stat',
      headers: { ...envdHeaders(t, sandboxID), ...basic('root') },
      payload: { path: '/home/user' },
    });
    expect(stat.statusCode).toBe(200);
    const statRefused = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/Stat',
      headers: { ...envdHeaders(t, sandboxID), ...basic('nobody') },
      payload: { path: '/home/user' },
    });
    expect(statRefused.statusCode).toBe(401);
    expect(statRefused.json()).toEqual({
      code: 'unauthenticated',
      message: "invalid username: 'nobody'",
    });

    const watcher = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/CreateWatcher',
      headers: { ...envdHeaders(t, sandboxID), ...basic('nobody') },
      payload: { path: '.' },
    });
    expect(watcher.statusCode).toBe(401);
    const watch = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/WatchDir',
      headers: {
        ...envdHeaders(t, sandboxID),
        ...basic('nobody'),
        'content-type': 'application/connect+json',
      },
      payload: enveloped({ path: '.' }),
    });
    expect(parseEnvelopes(watch.rawPayload)).toEqual(frames);
    expect(t.watchers.count(sandboxID)).toBe(0);

    // Files face: username in the query, vetted the same way.
    const filesRefused = await t.app.inject({
      method: 'GET',
      url: '/e2b/envd/files?path=x&username=nobody',
      headers: envdHeaders(t, sandboxID),
    });
    expect(filesRefused.statusCode).toBe(401);
    expect(filesRefused.json().message).toBe("invalid username: 'nobody'");
  });

  it('answers a blown connect-timeout-ms deadline with deadline_exceeded, not an end event', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const res = await startCommand(t, sandboxID, 'sleep 2', {
      headers: { 'connect-timeout-ms': '300' },
    });
    const last = parseEnvelopes(res.rawPayload).at(-1);
    expect(last?.flags).toBe(2);
    expect((last?.json.error as { code: string }).code).toBe(
      'deadline_exceeded',
    );
  });

  it('names what it does not support yet: unimplemented, with a hint', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const res = await envdRpc(t, sandboxID, '/process.Process/StreamInput', {});
    expect(res.statusCode).toBe(501);
    expect(res.json().code).toBe('unimplemented');
    expect(res.json().message).toContain('stdin');
  });

  it('stdin round-trips: Start with stdin, SendInput chunks, CloseStdin ends it', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const startRes = startCommand(t, sandboxID, 'cat', { stdin: true });
    const pid = await waitForPid(t, sandboxID);

    const sent = await envdRpc(t, sandboxID, '/process.Process/SendInput', {
      process: { pid },
      input: { stdin: Buffer.from('hello ').toString('base64') },
    });
    expect(sent.statusCode).toBe(200);
    await envdRpc(t, sandboxID, '/process.Process/SendInput', {
      process: { pid },
      input: { stdin: Buffer.from('world').toString('base64') },
    });
    const closed = await envdRpc(t, sandboxID, '/process.Process/CloseStdin', {
      process: { pid },
    });
    expect(closed.statusCode).toBe(200);

    const events = parseEnvelopes((await startRes).rawPayload)
      .filter((f) => f.flags === 0)
      .map((f) => f.json.event as Record<string, unknown>);
    expect(events[0]).toHaveProperty('start');
    const echoed = events
      .filter((e) => 'data' in e)
      .map((e) =>
        Buffer.from(
          (e as { data: { stdout: string } }).data.stdout,
          'base64',
        ).toString('utf8'),
      )
      .join('');
    expect(echoed).toBe('hello world');
    const end = events.at(-1) as { end: { exitCode: number } };
    expect(end.end.exitCode).toBe(0);
  });

  it('a blown deadline only detaches the stream: the process lives, Connect picks it back up', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const startRes = await startCommand(t, sandboxID, 'sleep 1; echo late', {
      headers: { 'connect-timeout-ms': '200' },
    });
    const startFrames = parseEnvelopes(startRes.rawPayload);
    expect((startFrames.at(-1)?.json.error as { code: string }).code).toBe(
      'deadline_exceeded',
    );
    const pid = (startFrames[0]?.json.event as { start: { pid: number } }).start
      .pid;

    // Still alive after the wire gave up — E2B's semantics, adopted on purpose.
    const list = await envdRpc(t, sandboxID, '/process.Process/List', {});
    expect(
      (list.json().processes as Array<{ pid: number }>).map((p) => p.pid),
    ).toContain(pid);

    // Connect must open with a start frame, then deliver the rest.
    const events = parseEnvelopes(
      (await connectProcess(t, sandboxID, pid)).rawPayload,
    )
      .filter((f) => f.flags === 0)
      .map((f) => f.json.event as Record<string, unknown>);
    expect(events[0]).toEqual({ start: { pid } });
    const late = events.find((e) => 'data' in e) as {
      data: { stdout: string };
    };
    expect(Buffer.from(late.data.stdout, 'base64').toString('utf8')).toBe(
      'late\n',
    );
    expect((events.at(-1) as { end: { exitCode: number } }).end.exitCode).toBe(
      0,
    );
  });

  it('daemon shutdown ends an attached stream with `unavailable`, not a reset — the process is left running', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    // A long command whose stream would otherwise hold app.close() for
    // the whole run — the exact shape of the 90s-into-SIGKILL stop
    // measured on two production hosts.
    const streaming = startCommand(t, sandboxID, 'sleep 30; echo never');
    await waitForPid(t, sandboxID);

    const started = Date.now();
    await t.app.close();
    // Bounded: the stream was ended by preClose, not waited out.
    expect(Date.now() - started).toBeLessThan(2000);

    const frames = parseEnvelopes((await streaming).rawPayload);
    expect((frames[0]?.json.event as { start: unknown }).start).toBeDefined();
    const last = frames.at(-1);
    expect(last?.flags).toBe(2);
    expect(last?.json.error).toMatchObject({ code: 'unavailable' });
    expect((last?.json.error as { message: string }).message).toMatch(
      /daemon shutting down/,
    );
    // Not signaled: the fake's process is still tracked as running in the
    // sandbox (the daemon's table is gone with the daemon, so nothing lists
    // it — the honest post-restart state).
    expect(t.executor.stateOf(sandboxID)).toBe('running');
  });

  it('Connect to an unknown pid answers not_found inside the stream', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const frames = parseEnvelopes(
      (await connectProcess(t, sandboxID, 424242)).rawPayload,
    );
    expect(frames).toHaveLength(1);
    expect(frames[0]?.flags).toBe(2);
    expect((frames[0]?.json.error as { code: string }).code).toBe('not_found');
  });

  it('List echoes a complete config and empties once the process exits', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const startRes = startCommand(t, sandboxID, 'sleep 30', {
      envs: { MARKER: 'yes' },
    });
    const pid = await waitForPid(t, sandboxID);

    const list = await envdRpc(t, sandboxID, '/process.Process/List', {});
    const procs = list.json().processes as Array<{
      pid: number;
      config: { cmd: string; args: string[]; envs: Record<string, string> };
    }>;
    expect(procs).toHaveLength(1);
    // The SDK dereferences config.cmd and config.args unconditionally.
    expect(procs[0]?.config.cmd).toBe('/bin/bash');
    expect(procs[0]?.config.args).toEqual(['-l', '-c', 'sleep 30']);
    expect(procs[0]?.config.envs).toEqual({ MARKER: 'yes' });

    await envdRpc(t, sandboxID, '/process.Process/SendSignal', {
      process: { pid },
      signal: 'SIGNAL_SIGKILL',
    });
    await startRes;
    const after = await envdRpc(t, sandboxID, '/process.Process/List', {});
    expect(after.json().processes).toEqual([]);
  });

  it('SendSignal kills: the stream ends 137/killed; a dead pid answers not_found', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const startRes = startCommand(t, sandboxID, 'sleep 30');
    const pid = await waitForPid(t, sandboxID);

    const killed = await envdRpc(t, sandboxID, '/process.Process/SendSignal', {
      process: { pid },
      signal: 'SIGNAL_SIGKILL',
    });
    expect(killed.statusCode).toBe(200);
    const events = parseEnvelopes((await startRes).rawPayload)
      .filter((f) => f.flags === 0)
      .map((f) => f.json.event as Record<string, unknown>);
    const end = events.at(-1) as {
      end: { exitCode: number; status: string };
    };
    expect(end.end).toMatchObject({ exitCode: 137, status: 'killed' });

    // The SDK turns not_found into kill() === false.
    const again = await envdRpc(t, sandboxID, '/process.Process/SendSignal', {
      process: { pid },
      signal: 'SIGNAL_SIGKILL',
    });
    expect(again.statusCode).toBe(404);
    expect(again.json().code).toBe('not_found');
  });

  it("SendInput to a process started without stdin is the caller's confusion", async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const startRes = startCommand(t, sandboxID, 'sleep 30');
    const pid = await waitForPid(t, sandboxID);

    const res = await envdRpc(t, sandboxID, '/process.Process/SendInput', {
      process: { pid },
      input: { stdin: Buffer.from('x').toString('base64') },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('invalid_argument');
    expect(res.json().message).toBe('process was started without stdin');

    await envdRpc(t, sandboxID, '/process.Process/SendSignal', {
      process: { pid },
      signal: 'SIGNAL_SIGKILL',
    });
    await startRes;
  });

  it('PTY on the wire: output rides data.pty, input rides input.pty, Update resizes', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const startRes = startPty(t, sandboxID);
    const pid = await waitForPid(t, sandboxID);

    const typed = (text: string) =>
      envdRpc(t, sandboxID, '/process.Process/SendInput', {
        process: { pid },
        input: { pty: Buffer.from(text).toString('base64') },
      });
    expect((await typed('echo over-the-pty\r')).statusCode).toBe(200);
    const resized = await envdRpc(t, sandboxID, '/process.Process/Update', {
      process: { pid },
      pty: { size: { cols: 100, rows: 30 } },
    });
    expect(resized.statusCode).toBe(200);
    await typed('stty size\r');
    await typed('exit\r');

    const events = parseEnvelopes((await startRes).rawPayload)
      .filter((f) => f.flags === 0)
      .map((f) => f.json.event as Record<string, unknown>);
    const dataFrames = events.filter((e) => 'data' in e) as Array<{
      data: { pty?: string; stdout?: string };
    }>;
    // A terminal is one merged stream: every data frame rides the pty field.
    expect(dataFrames.every((e) => e.data.pty !== undefined)).toBe(true);
    const terminal = dataFrames
      .map((e) => Buffer.from(e.data.pty ?? '', 'base64').toString('utf8'))
      .join('');
    expect(terminal).toContain('over-the-pty');
    expect(terminal).toContain('30 100');
    expect((events.at(-1) as { end: { exitCode: number } }).end.exitCode).toBe(
      0,
    );
  });

  it('input channel and start promise must match', async () => {
    const t = testApp();

    // stdin bytes into a PTY session: the terminal is not a stdin pipe.
    const ptyBox = await createSandbox(t);
    const ptyRes = startPty(t, ptyBox.sandboxID);
    const ptyPid = await waitForPid(t, ptyBox.sandboxID);
    const wrongStdin = await envdRpc(
      t,
      ptyBox.sandboxID,
      '/process.Process/SendInput',
      {
        process: { pid: ptyPid },
        input: { stdin: Buffer.from('x').toString('base64') },
      },
    );
    expect(wrongStdin.statusCode).toBe(400);
    expect(wrongStdin.json().message).toBe('process was started without stdin');

    // pty bytes into a plain command: there is no terminal to type at.
    const plainBox = await createSandbox(t);
    const plainRes = startCommand(t, plainBox.sandboxID, 'sleep 30');
    const plainPid = await waitForPid(t, plainBox.sandboxID);
    const wrongPty = await envdRpc(
      t,
      plainBox.sandboxID,
      '/process.Process/SendInput',
      {
        process: { pid: plainPid },
        input: { pty: Buffer.from('x').toString('base64') },
      },
    );
    expect(wrongPty.statusCode).toBe(400);
    expect(wrongPty.json().message).toBe('process has no PTY');

    // Reap both, or their day-long wire deadlines outlive the test run.
    for (const [box, pid] of [
      [ptyBox.sandboxID, ptyPid],
      [plainBox.sandboxID, plainPid],
    ] as const) {
      await envdRpc(t, box, '/process.Process/SendSignal', {
        process: { pid },
        signal: 'SIGNAL_SIGKILL',
      });
    }
    await Promise.all([ptyRes, plainRes]);
  });

  it('a detached background process does not keep the sandbox warm', async () => {
    const t = testApp();
    // A day-long TTL so the idle scanner speaks first — at the default 300s
    // the kill-deadline would destroy the sandbox before freeze gets a turn.
    const { sandboxID } = await createSandbox(t, { timeout: 86400 });
    // Detach via the wire deadline: the process sleeps on, unwatched.
    await startCommand(t, sandboxID, 'sleep 600', {
      headers: { 'connect-timeout-ms': '100' },
    });
    expect(
      (await envdRpc(t, sandboxID, '/process.Process/List', {})).json()
        .processes,
    ).toHaveLength(1);

    // The idle scanner, told it is an hour later, freezes the sandbox —
    // no heartbeat outlives its stream; only attached streams keep warmth.
    const row = findById(t.db, sandboxID);
    const later = new Date(
      Date.now() + ((row?.freezeAfterSeconds ?? 0) + 60) * 1000,
    );
    await scanOnce(t.db, t.executor, t.locks, later);
    expect(t.executor.stateOf(sandboxID)).toBe('paused');
  });

  it('exec on a paused sandbox answers unavailable inside the stream — like a dead E2B box', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    await control(t, 'POST', `/sandboxes/${sandboxID}/pause`, {});
    const res = await startCommand(t, sandboxID, 'echo hi');
    expect(res.statusCode).toBe(200);
    const frames = parseEnvelopes(res.rawPayload);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.flags).toBe(2);
    expect((frames[0]?.json.error as { code: string }).code).toBe(
      'unavailable',
    );
  });

  // ---- directory watching -----------------------------------------------

  /** WatchDir with a wire deadline: the SDK's watch shape, ending honestly. */
  function watchDir(
    t: TestApp,
    sandboxID: string,
    body: Record<string, unknown>,
    deadlineMs: number,
  ) {
    return t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/WatchDir',
      headers: {
        ...envdHeaders(t, sandboxID),
        'content-type': 'application/connect+json',
        'connect-timeout-ms': String(deadlineMs),
      },
      payload: enveloped(body),
    });
  }

  it('WatchDir opens with start, streams filesystem events, and ends at the deadline', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const pending = watchDir(t, sandboxID, { path: '/home/user' }, 600);
    // The change arrives from the side while the stream hangs open — the
    // executor's disk is the same one the watch observes.
    setTimeout(() => {
      void t.executor.writeFiles(sandboxID, [
        { path: 'watched.txt', content: Buffer.from('x') },
      ]);
    }, 100);
    const res = await pending;
    expect(res.statusCode).toBe(200);
    const frames = parseEnvelopes(res.rawPayload);
    // Start frame strictly first — the SDK's hard requirement.
    expect(frames[0]?.json).toEqual({ start: {} });
    const events = frames
      .map((f) => f.json.filesystem as { name: string; type: string })
      .filter(Boolean);
    expect(events).toContainEqual({
      name: 'watched.txt',
      type: 'EVENT_TYPE_CREATE',
    });
    expect(events).toContainEqual({
      name: 'watched.txt',
      type: 'EVENT_TYPE_WRITE',
    });
    const last = frames[frames.length - 1];
    expect(last?.flags).toBe(2);
    expect((last?.json.error as { code: string }).code).toBe(
      'deadline_exceeded',
    );
  });

  it('daemon shutdown ends an attached WatchDir stream with `unavailable`, like the process face', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    // A watch with a long deadline — the second long-lived stream shape
    // (the process stream is the first) that would otherwise hold close().
    const streaming = watchDir(t, sandboxID, { path: '/home/user' }, 60_000);
    for (let i = 0; i < 200 && t.watchers.count(sandboxID) === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(t.watchers.count(sandboxID)).toBe(1);

    const started = Date.now();
    await t.app.close();
    expect(Date.now() - started).toBeLessThan(2000);

    const frames = parseEnvelopes((await streaming).rawPayload);
    expect(frames[0]?.json).toEqual({ start: {} });
    const last = frames.at(-1);
    expect(last?.flags).toBe(2);
    expect(last?.json.error).toMatchObject({ code: 'unavailable' });
    expect((last?.json.error as { message: string }).message).toMatch(
      /daemon shutting down/,
    );
    // The physical watcher was stopped by shutdown, not left running.
    expect(t.watchers.count(sandboxID)).toBe(0);
  });

  it('WatchDir refuses a missing path and a file before any start frame', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const missing = await watchDir(
      t,
      sandboxID,
      { path: '/home/user/nowhere' },
      500,
    );
    const missingFrames = parseEnvelopes(missing.rawPayload);
    expect(missingFrames).toHaveLength(1);
    expect(missingFrames[0]?.flags).toBe(2);
    expect(missingFrames[0]?.json.error).toEqual({
      code: 'not_found',
      message: 'no such file: /home/user/nowhere',
    });

    await t.executor.writeFiles(sandboxID, [
      { path: 'plain.txt', content: Buffer.from('x') },
    ]);
    const onFile = await watchDir(t, sandboxID, { path: 'plain.txt' }, 500);
    const fileFrames = parseEnvelopes(onFile.rawPayload);
    expect(fileFrames).toHaveLength(1);
    expect(fileFrames[0]?.json.error).toEqual({
      code: 'invalid_argument',
      message: 'not a directory: /home/user/plain.txt',
    });
  });

  it('an attached watch does not keep the sandbox warm — the scanner freezes it', async () => {
    const t = testApp();
    // Day-long TTL so the idle scanner speaks before the kill deadline.
    const { sandboxID } = await createSandbox(t, { timeout: 86400 });
    let stateDuringWatch: string | undefined;
    const pending = watchDir(t, sandboxID, { path: '/home/user' }, 600);
    setTimeout(() => {
      void (async () => {
        const row = findById(t.db, sandboxID);
        const later = new Date(
          Date.now() + ((row?.freezeAfterSeconds ?? 0) + 60) * 1000,
        );
        await scanOnce(t.db, t.executor, t.locks, later);
        stateDuringWatch = t.executor.stateOf(sandboxID);
      })();
    }, 100);
    const res = await pending;
    // Frozen mid-watch: no heartbeat held the sandbox awake, and the stream
    // itself still ended through its own deadline, not through an error.
    expect(stateDuringWatch).toBe('paused');
    const frames = parseEnvelopes(res.rawPayload);
    const last = frames[frames.length - 1];
    expect((last?.json.error as { code: string }).code).toBe(
      'deadline_exceeded',
    );
  });

  it('the polling trio: create, drain, drain empty, remove, then not_found', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const created = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/CreateWatcher',
      { path: '/home/user' },
    );
    expect(created.statusCode).toBe(200);
    const { watcherId } = created.json() as { watcherId: string };
    expect(watcherId).toBeTruthy();

    await t.executor.writeFiles(sandboxID, [
      { path: 'polled.txt', content: Buffer.from('x') },
    ]);
    const first = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/GetWatcherEvents',
      { watcherId },
    );
    expect(first.json().events).toContainEqual({
      name: 'polled.txt',
      type: 'EVENT_TYPE_CREATE',
    });
    // Drained means drained: the second poll answers empty.
    const second = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/GetWatcherEvents',
      { watcherId },
    );
    expect(second.json().events).toEqual([]);

    const removed = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/RemoveWatcher',
      { watcherId },
    );
    expect(removed.statusCode).toBe(200);
    const gone = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/GetWatcherEvents',
      { watcherId },
    );
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toEqual({
      code: 'not_found',
      message: `watcher with id ${watcherId} not found`,
    });
  });

  it('replays CreateWatcher by operation ID and rejects a mismatched payload', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const operationId = '11111111-1111-4111-8111-111111111111';
    const create = (path: string, recursive = false, user = 'user') =>
      t.app.inject({
        method: 'POST',
        url: '/e2b/envd/filesystem.Filesystem/CreateWatcher',
        headers: {
          ...envdHeaders(t, sandboxID),
          'x-dormice-watcher-operation-id': operationId,
          authorization: `Basic ${Buffer.from(`${user}:`).toString('base64')}`,
        },
        payload: { path, recursive },
      });

    // Treat the first response as lost: the replay still recovers its ID.
    const first = await create('/home/user');
    const replay = await create('/home/user/./');
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect(t.watchers.count(sandboxID)).toBe(1);

    expect((await create('/home/user', false, 'root')).statusCode).toBe(409);
    const conflict = await create('/home/user/other');
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().code).toBe('already_exists');
    expect(t.watchers.count(sandboxID)).toBe(1);

    const removed = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/RemoveWatcher',
      first.json() as { watcherId: string },
    );
    expect(removed.statusCode).toBe(200);
  });

  it('validates operation and watcher IDs at the envd boundary', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const malformedOperation = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/CreateWatcher',
      headers: {
        ...envdHeaders(t, sandboxID),
        'x-dormice-watcher-operation-id': 'not-a-uuid',
      },
      payload: { path: '/home/user' },
    });
    expect(malformedOperation.statusCode).toBe(400);
    expect(malformedOperation.json().code).toBe('invalid_argument');

    const malformedWatcher = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/RemoveWatcher',
      { watcherId: 'not-a-uuid' },
    );
    expect(malformedWatcher.statusCode).toBe(400);
    expect(malformedWatcher.json().code).toBe('invalid_argument');
  });

  it('RemoveWatcher is a goal-state operation after lost responses and across sandboxes', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const { sandboxID: otherSandbox } = await createSandbox(t);
    const created = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/CreateWatcher',
      { path: '/home/user' },
    );
    const { watcherId } = created.json() as { watcherId: string };

    // The other sandbox must not learn that this ID exists or affect it.
    const crossSandbox = await envdRpc(
      t,
      otherSandbox,
      '/filesystem.Filesystem/RemoveWatcher',
      { watcherId },
    );
    expect(crossSandbox.statusCode).toBe(200);
    expect(t.watchers.count(sandboxID)).toBe(1);

    // Discard the first successful response, then replay after finalization.
    expect(
      (
        await envdRpc(t, sandboxID, '/filesystem.Filesystem/RemoveWatcher', {
          watcherId,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await envdRpc(t, sandboxID, '/filesystem.Filesystem/RemoveWatcher', {
          watcherId,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await envdRpc(t, sandboxID, '/filesystem.Filesystem/RemoveWatcher', {
          watcherId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        })
      ).statusCode,
    ).toBe(200);
    expect(t.watchers.count(sandboxID)).toBe(0);
  });

  it('stale frozen wake swaps the shell and reaps its retired watcher', async () => {
    const t = testApp();
    await registerTemplate(t, 'watch-tpl', 'img-v1');
    const name = 'watch-reap';
    const { sandboxID } = await createSandbox(t, {
      templateID: 'watch-tpl',
      metadata: { name },
    });
    const created = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/CreateWatcher',
      { path: '/home/user' },
    );
    const { watcherId } = created.json() as { watcherId: string };
    await t.executor.writeFiles(sandboxID, [
      { path: 'keep.txt', content: Buffer.from('survives') },
    ]);
    await t.locks.run(name, async () => {
      await freezeSandbox(t.db, t.executor, sandboxID);
    });

    const removed = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/RemoveWatcher',
      { watcherId },
    );
    expect(removed.statusCode).toBe(200);
    expect(t.executor.stateOf(sandboxID)).toBe('paused');
    expect(t.watchers.count(sandboxID)).toBe(1);

    await registerTemplate(t, 'watch-tpl', 'img-v2');
    const used = await envdRpc(t, sandboxID, '/filesystem.Filesystem/MakeDir', {
      path: '/home/user/awake',
    });
    expect(used.statusCode).toBe(200);
    expect(t.executor.stateOf(sandboxID)).toBe('running');
    expect(await t.executor.imageOf(sandboxID)).toBe('img-v2');
    expect((await t.executor.readFile(sandboxID, 'keep.txt')).toString()).toBe(
      'survives',
    );
    expect(t.watchers.count(sandboxID)).toBe(0);
    const gone = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/GetWatcherEvents',
      { watcherId },
    );
    expect(gone.statusCode).toBe(404);
  });

  it('control connect swaps a stale frozen shell and reaps its watcher', async () => {
    const t = testApp();
    await registerTemplate(t, 'connect-tpl', 'img-v1');
    const name = 'connect-reap';
    const { sandboxID } = await createSandbox(t, {
      templateID: 'connect-tpl',
      metadata: { name },
    });
    const created = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/CreateWatcher',
      { path: '/home/user' },
    );
    const { watcherId } = created.json() as { watcherId: string };
    await t.locks.run(name, async () => {
      await freezeSandbox(t.db, t.executor, sandboxID);
    });
    expect(
      (
        await envdRpc(t, sandboxID, '/filesystem.Filesystem/RemoveWatcher', {
          watcherId,
        })
      ).statusCode,
    ).toBe(200);
    await registerTemplate(t, 'connect-tpl', 'img-v2');

    const connected = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/connect`,
      { timeout: 60 },
    );
    expect(connected.statusCode).toBe(200);
    expect(await t.executor.imageOf(sandboxID)).toBe('img-v2');
    expect(t.watchers.count(sandboxID)).toBe(0);
    const gone = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/GetWatcherEvents',
      { watcherId },
    );
    expect(gone.statusCode).toBe(404);
  });

  it('stale shell replacement finalizes a live watcher through natural end', async () => {
    const t = testApp();
    await registerTemplate(t, 'natural-tpl', 'img-v1');
    const name = 'natural-end';
    const { sandboxID } = await createSandbox(t, {
      templateID: 'natural-tpl',
      metadata: { name },
    });
    const created = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/CreateWatcher',
      { path: '/home/user' },
    );
    const { watcherId } = created.json() as { watcherId: string };
    await t.locks.run(name, async () => {
      await freezeSandbox(t.db, t.executor, sandboxID);
    });
    await registerTemplate(t, 'natural-tpl', 'img-v2');

    const connected = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/connect`,
      { timeout: 60 },
    );
    expect(connected.statusCode).toBe(200);
    expect(await t.executor.imageOf(sandboxID)).toBe('img-v2');
    expect(t.watchers.count(sandboxID)).toBe(0);
    expect(
      (
        await envdRpc(t, sandboxID, '/filesystem.Filesystem/GetWatcherEvents', {
          watcherId,
        })
      ).statusCode,
    ).toBe(404);

    const replacement = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/CreateWatcher',
      { path: '/home/user' },
    );
    expect(replacement.statusCode).toBe(200);
    expect(t.watchers.count(sandboxID)).toBe(1);
    expect(
      (
        await envdRpc(t, sandboxID, '/filesystem.Filesystem/RemoveWatcher', {
          watcherId: replacement.json().watcherId,
        })
      ).statusCode,
    ).toBe(200);
    expect(t.watchers.count(sandboxID)).toBe(0);
  });

  it('removing while logically paused still retires without waking', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const created = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/CreateWatcher',
      { path: '/home/user' },
    );
    const { watcherId } = created.json() as { watcherId: string };
    const paused = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/pause`,
      {},
    );
    expect(paused.statusCode).toBe(204);

    const removed = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/RemoveWatcher',
      { watcherId },
    );
    expect(removed.statusCode).toBe(200);
    expect(t.executor.stateOf(sandboxID)).toBe('paused');
  });

  it('removing after stop does not restart the container', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const created = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/CreateWatcher',
      { path: '/home/user' },
    );
    const { watcherId } = created.json() as { watcherId: string };
    await t.locks.run('e2b-test', async () => {
      await freezeSandbox(t.db, t.executor, sandboxID);
      await stopSandbox(t.db, t.executor, sandboxID);
    });

    const removed = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/RemoveWatcher',
      { watcherId },
    );
    // Container death owns physical finalization; goal-state remove is stable
    // whether its exit conduction already arrived or is still in flight —
    // and touches no shell: stop() took it, nothing brought one back.
    expect(removed.statusCode).toBe(200);
    expect(t.executor.stateOf(sandboxID)).toBeUndefined();
    expect(findById(t.db, sandboxID)?.state).toBe('stopped');
  });

  it('a polled watcher dies with its container: the next poll answers not_found', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const created = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/CreateWatcher',
      { path: '/home/user' },
    );
    const { watcherId } = created.json() as { watcherId: string };
    // The container stops under the watcher (physically, past the ledger —
    // the conduction being tested is executor -> watcher table).
    await t.executor.freeze(sandboxID);
    await t.executor.stop(sandboxID);
    await t.executor.start(sandboxID);
    const res = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/GetWatcherEvents',
      { watcherId },
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('not_found');
  });

  it('CreateWatcher validates the path with the unary error dialect', async () => {
    const t = testApp();
    const { sandboxID } = await createSandbox(t);
    const missing = await envdRpc(
      t,
      sandboxID,
      '/filesystem.Filesystem/CreateWatcher',
      { path: '/home/user/nowhere' },
    );
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({
      code: 'not_found',
      message: 'no such file: /home/user/nowhere',
    });
  });
});

/**
 * The signature exactly as the official SDK computes it (signature.ts in
 * the e2b package) — deliberately re-implemented here instead of importing
 * our signing.ts, so the test pins both ends of the wire independently.
 */
function sdkSignature(opts: {
  path?: string;
  operation: 'read' | 'write';
  user?: string;
  envdAccessToken: string;
  expiration?: number;
}): string {
  const raw = [
    opts.path ?? '',
    opts.operation,
    opts.user ?? '',
    opts.envdAccessToken,
    ...(opts.expiration === undefined ? [] : [String(opts.expiration)]),
  ].join(':');
  const hash = createHash('sha256').update(raw, 'utf8').digest('base64');
  return `v1_${hash.replace(/=+$/, '')}`;
}

/** Writes a file through the envd surface — the signed tests' fixture pen. */
async function putFile(
  t: TestApp,
  sandboxID: string,
  path: string,
  content: string,
) {
  const res = await t.app.inject({
    method: 'POST',
    url: `/e2b/envd/files?path=${encodeURIComponent(path)}`,
    headers: {
      ...envdHeaders(t, sandboxID),
      'content-type': 'application/octet-stream',
    },
    payload: content,
  });
  expect(res.statusCode).toBe(200);
}

describe('signed file URLs at the daemon root', () => {
  it('a bare signed GET /files downloads — the signature is auth AND identity', async () => {
    const t = testApp();
    const a = await createSandbox(t);
    const b = await createSandbox(t);
    // The same path in two sandboxes, different content: only the
    // signature says which sandbox the URL speaks for.
    await putFile(t, a.sandboxID, 'secret.txt', 'contents of A\n');
    await putFile(t, b.sandboxID, 'secret.txt', 'contents of B\n');

    const download = (token: string, expiration?: number) => {
      const sig = sdkSignature({
        path: 'secret.txt',
        operation: 'read',
        envdAccessToken: token,
        ...(expiration === undefined ? {} : { expiration }),
      });
      const exp =
        expiration === undefined ? '' : `&signature_expiration=${expiration}`;
      // No headers at all — exactly what a browser hitting the URL sends.
      return t.app.inject({
        method: 'GET',
        url: `/files?path=secret.txt&signature=${encodeURIComponent(sig)}${exp}`,
      });
    };

    const fromA = await download(a.envdAccessToken);
    expect(fromA.statusCode).toBe(200);
    expect(fromA.body).toBe('contents of A\n');

    // With a future expiration in the material — the second signing shape.
    const exp = Math.floor(Date.now() / 1000) + 300;
    const fromB = await download(b.envdAccessToken, exp);
    expect(fromB.statusCode).toBe(200);
    expect(fromB.body).toBe('contents of B\n');
  });

  it('downloads name the true MIME and filename — the extension lives in the query, so headers are all a preflight can read', async () => {
    // Microsoft's Office online viewer rejects a signed docx URL served as
    // bare octet-stream (measured 2026-07-18); real envd's typed
    // content-type + disposition filename are what let it through.
    const t = testApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    await putFile(t, sandboxID, '文档 report.docx', 'not really a docx');
    await putFile(t, sandboxID, 'blob.weird', 'bytes');

    const fetchSigned = (path: string) => {
      const sig = sdkSignature({ path, operation: 'read', envdAccessToken });
      return t.app.inject({
        method: 'GET',
        url: `/files?path=${encodeURIComponent(path)}&signature=${encodeURIComponent(sig)}`,
      });
    };

    const docx = await fetchSigned('文档 report.docx');
    expect(docx.statusCode).toBe(200);
    expect(docx.headers['content-type']).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    // RFC 5987: non-ASCII percent-encoded, the space included.
    expect(docx.headers['content-disposition']).toBe(
      "inline; filename*=utf-8''%E6%96%87%E6%A1%A3%20report.docx",
    );
    expect(docx.headers['last-modified']).toMatch(/GMT$/);

    const weird = await fetchSigned('blob.weird');
    expect(weird.statusCode).toBe(200);
    expect(weird.headers['content-type']).toBe('application/octet-stream');
  });

  it("a file a browser would run as a page is answered sandboxed, so the page is no origin's — least of all the console's, which lives at this door", async () => {
    // The root door is the gateway's own origin. A sandbox's .html opened
    // there by someone signed in to the console ran as the console, and
    // minted itself an API key (measured in a browser, 2026-11-19).
    const t = testApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    // Everything a page does, and no allow-same-origin: that absence is
    // the fix, and allow-top-navigation's is the embedding page's.
    const sandboxed =
      'sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads';
    const fetchSigned = (path: string, extra = '') => {
      const sig = sdkSignature({ path, operation: 'read', envdAccessToken });
      return t.app.inject({
        method: 'GET',
        url: `/files?path=${encodeURIComponent(path)}&signature=${encodeURIComponent(sig)}${extra}`,
      });
    };
    for (const name of ['page.html', 'PAGE.HTM', 'drawing.svg', 'feed.xml']) {
      await putFile(
        t,
        sandboxID,
        name,
        '<script>fetch("/createApiKey")</script>',
      );
      const res = await fetchSigned(name);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-security-policy'], name).toBe(sandboxed);
      // The same file on the envd face: one handler, one answer.
      const viaEnvd = await t.app.inject({
        method: 'GET',
        url: `/e2b/envd/files?path=${encodeURIComponent(name)}`,
        headers: envdHeaders(t, sandboxID),
      });
      expect(viaEnvd.headers['content-security-policy'], name).toBe(sandboxed);
    }
    // Types that run nothing are left as they were — a PDF's viewer
    // refuses a sandboxed document — and so is a file that is saved.
    for (const name of [
      'report.pdf',
      'photo.png',
      'notes.txt',
      'data.json',
      'app.js',
      'blob',
    ]) {
      await putFile(t, sandboxID, name, 'bytes');
      expect(
        (await fetchSigned(name)).headers['content-security-policy'],
        name,
      ).toBeUndefined();
    }
    expect(
      (await fetchSigned('page.html', '&download=1')).headers[
        'content-security-policy'
      ],
    ).toBeUndefined();
  });

  it('download=1 flips the disposition to attachment — outside the signature, so appending it never breaks one', async () => {
    // clawsgo's browser-download path (2026-07-31): navigating to a signed
    // URL must SAVE renderable types (mp4/pdf/csv…), not open them. The
    // param stays out of the signing material — the material is pinned to
    // the SDK's getSignature, so the SDK-minted URL plus `&download=1`
    // must verify unchanged.
    const t = testApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    await putFile(t, sandboxID, '视频 demo.mp4', '0123456789abcdefghij');

    const path = '视频 demo.mp4';
    const sig = sdkSignature({ path, operation: 'read', envdAccessToken });
    const signedUrl = (extra: string) =>
      `/files?path=${encodeURIComponent(path)}&signature=${encodeURIComponent(sig)}${extra}`;
    const fetchSigned = (extra: string, range?: string) =>
      t.app.inject({
        method: 'GET',
        url: signedUrl(extra),
        ...(range ? { headers: { range } } : {}),
      });

    // The SDK-minted URL with &download=1 appended: same signature, 200,
    // attachment with the RFC 5987 name a browser saves under.
    const attach = await fetchSigned('&download=1');
    expect(attach.statusCode).toBe(200);
    expect(attach.headers['content-disposition']).toBe(
      "attachment; filename*=utf-8''%E8%A7%86%E9%A2%91%20demo.mp4",
    );
    expect(attach.body).toBe('0123456789abcdefghij');

    // The other accepted spelling.
    const attachTrue = await fetchSigned('&download=true');
    expect(attachTrue.headers['content-disposition']).toMatch(/^attachment;/);

    // No param: byte-for-byte today's inline default — media previews and
    // Office viewers depend on it, so the default must not tip.
    const plain = await fetchSigned('');
    expect(plain.statusCode).toBe(200);
    expect(plain.headers['content-disposition']).toBe(
      "inline; filename*=utf-8''%E8%A7%86%E9%A2%91%20demo.mp4",
    );

    // Garbage values keep inline (strict allowlist, not truthiness).
    for (const junk of ['0', 'false', 'yes', '']) {
      const kept = await fetchSigned(`&download=${junk}`);
      expect(kept.headers['content-disposition']).toMatch(/^inline;/);
    }

    // Ranges and attachment coexist — the download manager's resume relies
    // on exactly this pairing.
    const resumed = await fetchSigned('&download=1', 'bytes=10-');
    expect(resumed.statusCode).toBe(206);
    expect(resumed.body).toBe('abcdefghij');
    expect(resumed.headers['content-range']).toBe('bytes 10-19/20');
    expect(resumed.headers['accept-ranges']).toBe('bytes');
    expect(resumed.headers['content-disposition']).toMatch(/^attachment;/);

    // Same core, same behavior on the token door (/e2b/envd/files).
    const viaEnvd = await t.app.inject({
      method: 'GET',
      url: `/e2b/envd/files?path=${encodeURIComponent(path)}&username=user&download=1`,
      headers: envdHeaders(t, sandboxID),
    });
    expect(viaEnvd.statusCode).toBe(200);
    expect(viaEnvd.headers['content-disposition']).toMatch(/^attachment;/);
  });

  it('signed uploads: multipart carries the path in the filename, octet-stream in the query', async () => {
    const t = testApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);

    // uploadUrl without a path signs the empty string and sends no ?path=.
    const multipartSig = sdkSignature({
      operation: 'write',
      envdAccessToken,
    });
    const boundary = 'dormice-signed-boundary';
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="signed/up.txt"',
      'Content-Type: application/octet-stream',
      '',
      'through the signed door\n',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const up = await t.app.inject({
      method: 'POST',
      url: `/files?signature=${encodeURIComponent(multipartSig)}`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(up.statusCode).toBe(200);
    expect(up.json()).toEqual([
      { name: 'up.txt', type: 'file', path: '/home/user/signed/up.txt' },
    ]);

    const octetSig = sdkSignature({
      path: 'signed/oct.txt',
      operation: 'write',
      envdAccessToken,
    });
    const oct = await t.app.inject({
      method: 'POST',
      url: `/files?path=${encodeURIComponent('signed/oct.txt')}&signature=${encodeURIComponent(octetSig)}`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: 'octets through the signed door\n',
    });
    expect(oct.statusCode).toBe(200);

    // Both landed in the sandbox, readable through the envd surface.
    const back = await t.app.inject({
      method: 'GET',
      url: '/e2b/envd/files?path=signed/oct.txt',
      headers: envdHeaders(t, sandboxID),
    });
    expect(back.body).toBe('octets through the signed door\n');
  });

  it("a signed upload lands where its URL says: the path that was signed, whatever filename the browser's form carries, or none", async () => {
    const t = testApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    const upload = (path: string, parts: string[]) => {
      const boundary = 'dormice-signed-boundary';
      const sig = sdkSignature({ path, operation: 'write', envdAccessToken });
      return t.app.inject({
        method: 'POST',
        url: `/files?path=${encodeURIComponent(path)}&signature=${encodeURIComponent(sig)}`,
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: `${parts.map((part) => `--${boundary}\r\n${part}\r\n`).join('')}--${boundary}--\r\n`,
      });
    };
    const read = async (path: string) =>
      (
        await t.app.inject({
          method: 'GET',
          url: `/e2b/envd/files?path=${encodeURIComponent(path)}`,
          headers: envdHeaders(t, sandboxID),
        })
      ).body;

    // A browser's <input type=file>: the filename is the user's local one.
    const fromInput = await upload('uploads/avatar.png', [
      'Content-Disposition: form-data; name="file"; filename="holiday-photo.png"\r\nContent-Type: image/png\r\n\r\npng bytes',
    ]);
    expect(fromInput.statusCode).toBe(200);
    expect(fromInput.json()).toEqual([
      {
        name: 'avatar.png',
        type: 'file',
        path: '/home/user/uploads/avatar.png',
      },
    ]);
    expect(await read('uploads/avatar.png')).toBe('png bytes');

    // A signature for one path writes that path: a filename naming another
    // file of the sandbox does not reach it.
    await putFile(t, sandboxID, '.bashrc', 'the tenant keeps this\n');
    const aimedElsewhere = await upload('uploads/note.txt', [
      'Content-Disposition: form-data; name="file"; filename="/home/user/.bashrc"\r\n\r\necho pwned',
    ]);
    expect(aimedElsewhere.json()).toEqual([
      { name: 'note.txt', type: 'file', path: '/home/user/uploads/note.txt' },
    ]);
    expect(await read('.bashrc')).toBe('the tenant keeps this\n');

    // E2B's own presigned example: form.append('file', 'file content') —
    // a part named `file` with no filename at all.
    const bare = await upload('hello.txt', [
      'Content-Disposition: form-data; name="file"\r\n\r\nfile content',
    ]);
    expect(bare.statusCode).toBe(200);
    expect(bare.json()).toEqual([
      { name: 'hello.txt', type: 'file', path: '/home/user/hello.txt' },
    ]);
    expect(await read('hello.txt')).toBe('file content');

    // Such a part is the file's bytes whatever it says it holds: one
    // that declares JSON is written as sent, not parsed and printed.
    const declared = await upload('data.json', [
      'Content-Disposition: form-data; name="file"\r\nContent-Type: application/json\r\n\r\n{"a": [1, 2]}',
    ]);
    expect(declared.statusCode).toBe(200);
    expect(await read('data.json')).toBe('{"a": [1, 2]}');

    // An ordinary form field beside the file is not an upload.
    const withField = await upload('with-field.txt', [
      'Content-Disposition: form-data; name="comment"\r\n\r\nnot a file',
      'Content-Disposition: form-data; name="file"; filename="x"\r\n\r\nthe file',
    ]);
    expect(withField.json()).toHaveLength(1);
    expect(await read('with-field.txt')).toBe('the file');

    // One path, two files: real envd's refusal, the first one kept.
    const twice = await upload('twice.txt', [
      'Content-Disposition: form-data; name="file"; filename="a"\r\n\r\nfirst',
      'Content-Disposition: form-data; name="file"; filename="b"\r\n\r\nsecond',
    ]);
    expect(twice.statusCode).toBe(400);
    expect(twice.json().message).toContain(
      "you cannot upload multiple files to the same path '/home/user/twice.txt'",
    );
    expect(await read('twice.txt')).toBe('first');
  });

  it("refuses in real envd's order and words", async () => {
    const t = testApp();
    const { envdAccessToken } = await createSandbox(t);

    const missing = await t.app.inject({ method: 'GET', url: '/files?path=x' });
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toEqual({
      code: 'unauthenticated',
      message: 'missing signature query parameter',
    });

    const wrong = await t.app.inject({
      method: 'GET',
      url: '/files?path=x&signature=v1_forged',
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().message).toBe('invalid signature');

    // A valid signature whose material includes a past expiration: the
    // match succeeds, the clock refuses.
    const past = Math.floor(Date.now() / 1000) - 10;
    const expiredSig = sdkSignature({
      path: 'x',
      operation: 'read',
      envdAccessToken,
      expiration: past,
    });
    const expired = await t.app.inject({
      method: 'GET',
      url: `/files?path=x&signature=${encodeURIComponent(expiredSig)}&signature_expiration=${past}`,
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.json().message).toBe('signature is already expired');

    // A wrong signature that also claims a past expiration must say
    // "invalid signature" — the signature check comes first, so a forger
    // never learns whether their expiry was the problem.
    const forgedExpired = await t.app.inject({
      method: 'GET',
      url: `/files?path=x&signature=v1_forged&signature_expiration=${past}`,
    });
    expect(forgedExpired.json().message).toBe('invalid signature');

    // A read signature opens no write door: the operation is in the material.
    const readSig = sdkSignature({
      path: 'x',
      operation: 'read',
      envdAccessToken,
    });
    const misused = await t.app.inject({
      method: 'POST',
      url: `/files?path=x&signature=${encodeURIComponent(readSig)}`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: 'nope',
    });
    expect(misused.statusCode).toBe(401);
    expect(misused.json().message).toBe('invalid signature');

    // The root door is signature-only: a header token belongs to
    // /e2b/envd/files and buys nothing here.
    const headerOnly = await t.app.inject({
      method: 'GET',
      url: '/files?path=x',
      headers: { 'x-access-token': envdAccessToken },
    });
    expect(headerOnly.statusCode).toBe(401);
    expect(headerOnly.json().message).toBe('missing signature query parameter');
  });

  it('the bare door finds a sandbox whose shell is down as it finds a live one, by the second round of asking', async () => {
    const t = testApp();
    const live = await createSandbox(t);
    const cold = await createSandbox(t);
    await putFile(t, live.sandboxID, 'which.txt', 'the live one\n');
    await putFile(t, cold.sandboxID, 'which.txt', 'the stopped one\n');
    await freezeSandbox(t.db, t.executor, cold.sandboxID);
    await stopSandbox(t.db, t.executor, cold.sandboxID);
    expect(findById(t.db, cold.sandboxID)?.state).toBe('stopped');

    const download = (token: string) =>
      t.app.inject({
        method: 'GET',
        url: `/files?path=which.txt&signature=${encodeURIComponent(
          sdkSignature({
            path: 'which.txt',
            operation: 'read',
            envdAccessToken: token,
          }),
        )}`,
      });
    expect((await download(live.envdAccessToken)).body).toBe('the live one\n');
    // No live sandbox signed this one: the rows whose shell is down are
    // asked next, and the door cold-starts the one that did.
    const fromCold = await download(cold.envdAccessToken);
    expect(fromCold.statusCode).toBe(200);
    expect(fromCold.body).toBe('the stopped one\n');
    expect(findById(t.db, cold.sandboxID)?.state).toBe('active');
  });

  it('a signature of any other length than a signature has is refused without asking a single row', async () => {
    const t = testApp();
    await createSandbox(t);
    // Whatever would be asked of the ledger, this door must not ask it.
    t.db.run(sql`drop table sandboxes`);
    for (const signature of ['v1_', 'x', `v1_${'A'.repeat(44)}`]) {
      const res = await t.app.inject({
        method: 'GET',
        url: `/files?path=a.txt&signature=${signature}`,
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().message).toBe('invalid signature');
    }
  });

  it('a signed download wakes a frozen sandbox — autoResume through the bare door', async () => {
    const t = testApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t, {
      timeout: 86400,
    });
    await putFile(t, sandboxID, 'frozen.txt', 'still here\n');
    const row = findById(t.db, sandboxID);
    const later = new Date(
      Date.now() + ((row?.freezeAfterSeconds ?? 0) + 60) * 1000,
    );
    await scanOnce(t.db, t.executor, t.locks, later);
    expect(t.executor.stateOf(sandboxID)).toBe('paused');

    const sig = sdkSignature({
      path: 'frozen.txt',
      operation: 'read',
      envdAccessToken,
    });
    const res = await t.app.inject({
      method: 'GET',
      url: `/files?path=frozen.txt&signature=${encodeURIComponent(sig)}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('still here\n');
    expect(t.executor.stateOf(sandboxID)).toBe('running');
  });

  it("vets the signed username: only the image's users exist", async () => {
    const t = testApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    const sig = sdkSignature({
      path: 'x',
      operation: 'read',
      user: 'nobody',
      envdAccessToken,
    });
    const res = await t.app.inject({
      method: 'GET',
      url: `/files?path=x&username=nobody&signature=${encodeURIComponent(sig)}`,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().message).toBe("invalid username: 'nobody'");

    // root exists: a root-signed download passes the vet (the fake has no
    // permission model — root's real powers are the docker e2e's business).
    await putFile(t, sandboxID, '/root/rooted.txt', 'root readable\n');
    const rootSig = sdkSignature({
      path: 'rooted.txt',
      operation: 'read',
      user: 'root',
      envdAccessToken,
    });
    const asRoot = await t.app.inject({
      method: 'GET',
      url: `/files?path=rooted.txt&username=root&signature=${encodeURIComponent(rootSig)}`,
    });
    expect(asRoot.statusCode).toBe(200);
    expect(asRoot.body).toBe('root readable\n');
  });
});

describe('what an upload may be', () => {
  it('a multipart form or a raw octet-stream, of any size; a body of any other type is refused before its sandbox is touched, and is never taken into memory past the default limit', async () => {
    const t = testApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    const signature = encodeURIComponent(
      sdkSignature({ path: 'up.bin', operation: 'write', envdAccessToken }),
    );
    // Asleep, to show a refusal wakes nothing.
    await freezeSandbox(t.db, t.executor, sandboxID);
    const doors = [
      {
        url: '/e2b/envd/files?path=up.bin',
        headers: envdHeaders(t, sandboxID),
      },
      { url: `/files?path=up.bin&signature=${signature}`, headers: {} },
    ];
    for (const door of doors) {
      // What a buffering parser hands on: a string, an object, a buffer —
      // and nothing at all for a request with no body.
      const refused = [
        { 'content-type': 'text/plain', payload: 'not a stream' },
        { 'content-type': 'application/json', payload: '{"not":"a stream"}' },
        { payload: undefined },
      ];
      for (const { payload, ...type } of refused) {
        const res = await t.app.inject({
          method: 'POST',
          url: door.url,
          headers: { ...door.headers, ...type },
          ...(payload === undefined ? {} : { payload }),
        });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({
          code: 'invalid_argument',
          message: expect.stringContaining(
            'expected multipart/form-data or application/octet-stream',
          ),
        });
      }
      // Past the default limit such a body is not read in at all.
      const large = await t.app.inject({
        method: 'POST',
        url: door.url,
        headers: { ...door.headers, 'content-type': 'text/plain' },
        payload: 'x'.repeat(2 * 1024 * 1024),
      });
      expect(large.statusCode).toBe(413);
    }
    expect(findById(t.db, sandboxID)?.state).toBe('frozen');
    expect(t.executor.stateOf(sandboxID)).toBe('paused');

    // The two shapes an upload is have no such limit: three megabytes
    // each way, whole.
    const bytes = Buffer.alloc(3 * 1024 * 1024, 7);
    const raw = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/files?path=raw.bin',
      headers: {
        ...envdHeaders(t, sandboxID),
        'content-type': 'application/octet-stream',
      },
      payload: bytes,
    });
    expect(raw.statusCode).toBe(200);
    const boundary = 'dormice-size-boundary';
    const form = await t.app.inject({
      method: 'POST',
      url: `/files?path=up.bin&signature=${signature}`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="up.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        ),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
    expect(form.statusCode).toBe(200);
    for (const name of ['raw.bin', 'up.bin']) {
      const back = await t.app.inject({
        method: 'GET',
        url: `/e2b/envd/files?path=${name}`,
        headers: envdHeaders(t, sandboxID),
      });
      expect(back.rawPayload.equals(bytes)).toBe(true);
    }
  });
});

describe('a command whose caller left before its stream opened', () => {
  it("holds nothing awake: the stream is let go at once, though the caller's close came and went before anyone listened for it", async () => {
    const executor = new FakeExecutor();
    const t = testApp(executor);
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    // A one-second freeze threshold: an attached stream's heartbeat then
    // refreshes the idle clock twice a second, quick enough to watch stop.
    t.db
      .update(sandboxes)
      .set({ freezeAfterSeconds: 1 })
      .where(eq(sandboxes.id, sandboxID))
      .run();
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const address = t.app.server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('no port');
      }
      const client = net.connect(address.port, '127.0.0.1');
      // The caller gives up while its command is being started — the
      // exec's start is three dockerd round trips, a wake before it more.
      const start = executor.execStream.bind(executor);
      executor.execStream = async (...args) => {
        const closed = new Promise((resolve) => client.once('close', resolve));
        client.resetAndDestroy();
        await closed;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return start(...args);
      };
      const body = enveloped({
        process: { cmd: '/bin/bash', args: ['-l', '-c', 'sleep 30'], envs: {} },
      });
      client.write(
        `POST /e2b/envd/process.Process/Start HTTP/1.1\r\nHost: x\r\nE2b-Sandbox-Id: ${sandboxID}\r\nX-Access-Token: ${envdAccessToken}\r\nContent-Type: application/connect+json\r\nContent-Length: ${body.length}\r\n\r\n`,
      );
      client.write(body);
      // The command runs on — a process is nobody's stream — and the idle
      // clock, past the stream's own last touch, stands still.
      await new Promise((resolve) => setTimeout(resolve, 700));
      const settled = findById(t.db, sandboxID)?.lastActiveAt;
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(findById(t.db, sandboxID)?.lastActiveAt).toBe(settled);
      const list = await envdRpc(t, sandboxID, '/process.Process/List', {});
      expect(list.json().processes).toHaveLength(1);
    } finally {
      await t.app.close();
    }
  });

  it('a watch whose caller left before its stream opened is stopped at once, not kept for the deadline nobody will see', async () => {
    const executor = new FakeExecutor();
    const t = testApp(executor);
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const address = t.app.server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('no port');
      }
      const client = net.connect(address.port, '127.0.0.1');
      // The caller gives up while its watcher is being started.
      const start = executor.watchDir.bind(executor);
      let stopped = 0;
      executor.watchDir = async (...args) => {
        const closed = new Promise((resolve) => client.once('close', resolve));
        client.resetAndDestroy();
        await closed;
        await new Promise((resolve) => setTimeout(resolve, 50));
        const handle = await start(...args);
        return {
          ...handle,
          stop: async () => {
            stopped += 1;
            await handle.stop();
          },
        };
      };
      const body = enveloped({ path: '/home/user' });
      client.write(
        `POST /e2b/envd/filesystem.Filesystem/WatchDir HTTP/1.1\r\nHost: x\r\nE2b-Sandbox-Id: ${sandboxID}\r\nX-Access-Token: ${envdAccessToken}\r\nContent-Type: application/connect+json\r\nContent-Length: ${body.length}\r\n\r\n`,
      );
      client.write(body);
      await expect.poll(() => stopped, { timeout: 2_000 }).toBe(1);
    } finally {
      await t.app.close();
    }
  });
});

describe('a download whose client leaves before its end', () => {
  // Two moments at which a response has no 'finish' to give. An empty
  // file: no chunk is written, the head is still to go out with end(),
  // and the socket is gone — on every Node. A file whose last chunk is
  // out when the client resets the connection — from Node 24.22 on.
  it.each([
    ['an empty file', 'empty.txt', ''],
    ['a file whose last chunk is out', 'report.pdf', 'the whole file\n'],
  ] as const)('lets go of the sandbox, %s: the handler returns and the idle clock stops being refreshed', async (_case, name, content) => {
    const executor = new FakeExecutor();
    const t = testApp(executor);
    // A one-second freeze threshold: the transfer's heartbeat then
    // refreshes the idle clock twice a second, quick enough to watch stop.
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    await putFile(t, sandboxID, name, content);
    t.db
      .update(sandboxes)
      .set({ freezeAfterSeconds: 1 })
      .where(eq(sandboxes.id, sandboxID))
      .run();
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const address = t.app.server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('no port');
      }
      const client = net.connect(address.port, '127.0.0.1');
      const leave = async () => {
        const closed = new Promise((resolve) => client.once('close', resolve));
        client.resetAndDestroy();
        await closed;
        await new Promise((resolve) => setTimeout(resolve, 50));
      };
      // The client is gone once the file's chunks are out and before the
      // exec's end is known — dockerd answers that a moment later. A file
      // of no bytes has no read made for it: its client is gone while
      // the file is being asked about, the one wait before its head.
      const read = executor.readFileStream.bind(executor);
      executor.readFileStream = async (...args) => {
        await read(...args);
        await leave();
      };
      const stat = executor.statEntry.bind(executor);
      executor.statEntry = async (...args) => {
        const entry = await stat(...args);
        if (content === '') await leave();
        return entry;
      };
      client.write(
        `GET /e2b/envd/files?path=${name} HTTP/1.1\r\nHost: x\r\nE2b-Sandbox-Id: ${sandboxID}\r\nX-Access-Token: ${envdAccessToken}\r\n\r\n`,
      );
      // Past the handler's own last touch, the clock must stand still.
      await new Promise((resolve) => setTimeout(resolve, 700));
      const settled = findById(t.db, sandboxID)?.lastActiveAt;
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(findById(t.db, sandboxID)?.lastActiveAt).toBe(settled);
    } finally {
      await t.app.close();
    }
  });
});

describe('a download is the length it announced, and ends with it', () => {
  // The length is one program's answer inside the sandbox and the bytes
  // are another's, a moment later — and both programs are the sandbox's
  // own. What the stand-in executor is made to do here is what `cat` does
  // with a file that grew after `stat` read its size.
  async function listening(executor: FakeExecutor) {
    const t = testApp(executor);
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    const address = t.app.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('no port');
    }
    const auth = `E2b-Sandbox-Id: ${sandboxID}\r\nX-Access-Token: ${envdAccessToken}\r\n`;
    return { t, sandboxID, port: address.port, auth };
  }

  /** Everything one connection is sent, until `settleMs` passes with it open or it closes. */
  function wire(port: number, requests: string, settleMs: number) {
    return new Promise<{ bytes: string; closedAfterMs: number | null }>(
      (resolve) => {
        const started = Date.now();
        const chunks: Buffer[] = [];
        const client = net.connect(port, '127.0.0.1');
        const done = (closedAfterMs: number | null) => {
          clearTimeout(timer);
          client.destroy();
          resolve({
            bytes: Buffer.concat(chunks).toString('latin1'),
            closedAfterMs,
          });
        };
        const timer = setTimeout(() => done(null), settleMs);
        client.on('data', (chunk: Buffer) => chunks.push(chunk));
        client.on('error', () => {});
        client.once('close', () => done(Date.now() - started));
        client.write(requests);
      },
    );
  }

  it("bytes the sandbox sends past the announced length reach nobody: the next answer on the connection is the next request's own", async () => {
    const executor = new FakeExecutor();
    const { t, sandboxID, port, auth } = await listening(executor);
    try {
      await putFile(t, sandboxID, 'app.log', 'line 1\nline 2\n');
      // The file grew by a line between its stat and its read — the new
      // line in the same chunk as the old ones — and more follows a
      // moment later, shaped as an answer to somebody.
      let readStopped = false;
      executor.readFileStream = async (_id, _path, onChunk) => {
        try {
          await onChunk(Buffer.from('line 1\nline 2\nline 3 new\n'));
          await new Promise((resolve) => setTimeout(resolve, 40));
          await onChunk(
            Buffer.from('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nno'),
          );
        } catch (error) {
          readStopped = true;
          throw error;
        }
      };
      // Two requests on one connection, as the gateway's pool sends them.
      const { bytes } = await wire(
        port,
        `GET /e2b/envd/files?path=app.log HTTP/1.1\r\nHost: x\r\n${auth}\r\n` +
          `GET /e2b/envd/health HTTP/1.1\r\nHost: x\r\n${auth}\r\n`,
        400,
      );
      const body = bytes.indexOf('\r\n\r\n') + 4;
      expect(bytes.slice(0, body)).toMatch(/content-length: 14\r\n/);
      expect(bytes.slice(body, body + 14)).toBe('line 1\nline 2\n');
      // What follows the fourteen bytes is the second request's answer.
      expect(bytes.slice(body + 14)).toMatch(/^HTTP\/1\.1 204 /);
      expect(bytes).not.toContain('line 3');
      expect(bytes).not.toContain('content-length: 2');
      // And the read is over at its first byte too many, not run to the
      // end of whatever the file has become.
      expect(readStopped).toBe(true);
    } finally {
      await t.app.close();
    }
  });

  it("the response ends with its last announced byte, not with the read: a read that lingers holds up nobody's next request", async () => {
    const executor = new FakeExecutor();
    const { t, sandboxID, port, auth } = await listening(executor);
    try {
      await putFile(t, sandboxID, 'app.log', 'line 1\nline 2\n');
      // The bytes, and then a program in no hurry to end. Whoever reads
      // the response has its whole body and sends the next request down
      // the same connection — which waits behind this response's end.
      const read = executor.readFileStream.bind(executor);
      let lingering: Promise<void> | undefined;
      executor.readFileStream = async (...args) => {
        await read(...args);
        lingering = new Promise((resolve) => setTimeout(resolve, 1_500));
        await lingering;
      };
      const { bytes } = await wire(
        port,
        `GET /e2b/envd/files?path=app.log HTTP/1.1\r\nHost: x\r\n${auth}\r\n` +
          `GET /e2b/envd/health HTTP/1.1\r\nHost: x\r\n${auth}\r\n`,
        500,
      );
      expect(bytes).toMatch(/line 1\nline 2\nHTTP\/1\.1 204 /);
      await lingering;
    } finally {
      await t.app.close();
    }
  });

  it('a file that reports no bytes and has some — /proc is full of them — is the empty body it announced', async () => {
    const executor = new FakeExecutor();
    const { t, sandboxID, port, auth } = await listening(executor);
    try {
      await putFile(t, sandboxID, 'cpuinfo', '');
      executor.readFileStream = async (_id, _path, onChunk) => {
        await onChunk(Buffer.from('processor\t: 0\n'));
      };
      const { bytes } = await wire(
        port,
        `GET /e2b/envd/files?path=cpuinfo HTTP/1.1\r\nHost: x\r\n${auth}\r\n` +
          `GET /e2b/envd/health HTTP/1.1\r\nHost: x\r\n${auth}\r\n`,
        300,
      );
      const body = bytes.indexOf('\r\n\r\n') + 4;
      expect(bytes.slice(0, body)).toMatch(/content-length: 0\r\n/);
      expect(bytes.slice(body)).toMatch(/^HTTP\/1\.1 204 /);
      expect(bytes).not.toContain('processor');
    } finally {
      await t.app.close();
    }
  });

  it('a file that ends short of the announced length is a broken transfer at once: the connection is closed, not left for its reader to wait out', async () => {
    const executor = new FakeExecutor();
    const { t, sandboxID, port, auth } = await listening(executor);
    try {
      await putFile(t, sandboxID, 'app.log', 'line 1\nline 2\n');
      // Truncated between its stat and its read.
      executor.readFileStream = async (_id, _path, onChunk) => {
        await onChunk(Buffer.from('line 1'));
      };
      const { bytes, closedAfterMs } = await wire(
        port,
        `GET /e2b/envd/files?path=app.log HTTP/1.1\r\nHost: x\r\n${auth}\r\n`,
        2_000,
      );
      // Closed while its reader still waits for bytes: whatever of the
      // six made it out, the fourteen announced never do.
      expect(closedAfterMs).not.toBeNull();
      expect(bytes).not.toContain('line 2');
    } finally {
      await t.app.close();
    }
  });
});

/**
 * The browser-direct form: a page on any origin POSTs a signed URL of the
 * `49983-<sandboxId>.<domain>` shape straight into the sandbox. inject()
 * bypasses the serverFactory, so what these tests exercise is the Fastify
 * half — the Host pin and CORS; the proxy's carve-out that delivers such
 * requests here is sandbox-proxy.test.ts's business.
 */
describe('browser-direct signed files: the 49983 subdomain form and CORS', () => {
  const DOMAIN = 'sbx.dormice.test';
  const subdomainApp = () =>
    testApp(new FakeExecutor(), { sandboxDomain: DOMAIN });

  it('answers the preflight open and cacheable — it carries no credentials to judge', async () => {
    const t = testApp();
    for (const url of ['/files', '/e2b/envd/files']) {
      const res = await t.app.inject({
        method: 'OPTIONS',
        url,
        headers: {
          origin: 'https://app.example.test',
          'access-control-request-method': 'POST',
        },
      });
      expect(res.statusCode).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('*');
      expect(res.headers['access-control-allow-methods']).toContain('POST');
      expect(res.headers['access-control-max-age']).toBe('7200');
    }
  });

  it('the Host label pins the sandbox: its own signature opens it, another sandbox’s opens nothing', async () => {
    const t = subdomainApp();
    const a = await createSandbox(t);
    const b = await createSandbox(t);
    const path = '/home/user/probe/a.txt';
    const upload = (host: string, envdAccessToken: string) => {
      const exp = Math.floor(Date.now() / 1000) + 300;
      const sig = sdkSignature({
        path,
        operation: 'write',
        envdAccessToken,
        expiration: exp,
      });
      const boundary = 'browser-direct-boundary';
      const body = [
        `--${boundary}`,
        `Content-Disposition: form-data; name="file"; filename="${path}"`,
        'Content-Type: text/plain',
        '',
        'straight from the browser\n',
        `--${boundary}--`,
        '',
      ].join('\r\n');
      return t.app.inject({
        method: 'POST',
        url: `/files?path=${encodeURIComponent(path)}&signature=${encodeURIComponent(sig)}&signature_expiration=${exp}`,
        headers: {
          host,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: body,
      });
    };

    const ok = await upload(
      `49983-${a.sandboxID}.${DOMAIN}`,
      a.envdAccessToken,
    );
    expect(ok.statusCode).toBe(200);
    // The response reports the true landing path (migration checks read it)
    // and stays browser-readable.
    expect(ok.json()).toEqual([{ name: 'a.txt', type: 'file', path }]);
    expect(ok.headers['access-control-allow-origin']).toBe('*');

    // B's signature is valid — for B. Against A's subdomain it must be
    // refused, however many ledger rows it would match unpinned.
    const crossed = await upload(
      `49983-${a.sandboxID}.${DOMAIN}`,
      b.envdAccessToken,
    );
    expect(crossed.statusCode).toBe(401);
    expect(crossed.json().message).toBe('invalid signature');
    // The refusal is browser-readable — without ACAO on the 401 a browser
    // reports an opaque CORS failure instead of the real error.
    expect(crossed.headers['access-control-allow-origin']).toBe('*');

    // A signature over path a.txt opens no other path: the material pins it.
    const expNow = Math.floor(Date.now() / 1000) + 300;
    const sigA = sdkSignature({
      path,
      operation: 'write',
      envdAccessToken: a.envdAccessToken,
      expiration: expNow,
    });
    const swapped = await t.app.inject({
      method: 'POST',
      url: `/files?path=${encodeURIComponent('/home/user/probe/b.txt')}&signature=${encodeURIComponent(sigA)}&signature_expiration=${expNow}`,
      headers: {
        host: `49983-${a.sandboxID}.${DOMAIN}`,
        'content-type': 'application/octet-stream',
      },
      payload: 'nope',
    });
    expect(swapped.statusCode).toBe(401);
    expect(swapped.json().message).toBe('invalid signature');
  });

  it('an alias domain pins the sandbox at full strength, and never leaks outbound', async () => {
    const t = subdomainApp();
    const ALIAS = 'alias.dormice.test';
    // An alias added at the gateway arrives with the next bundle.
    configureNode(t.db, { sandboxDomainAliases: [ALIAS] });

    // Aliases are inbound-only: create responses keep the canonical domain.
    const a = await createSandbox(t);
    const b = await createSandbox(t);
    expect(a.domain).toBe(DOMAIN);

    const exp = Math.floor(Date.now() / 1000) + 300;
    const path = '/home/user/probe/alias.txt';
    const read = (envdAccessToken: string) =>
      t.app.inject({
        method: 'GET',
        url: `/files?path=${encodeURIComponent(path)}&signature=${encodeURIComponent(
          sdkSignature({
            path,
            operation: 'read',
            envdAccessToken,
            expiration: exp,
          }),
        )}&signature_expiration=${exp}`,
        headers: { host: `49983-${a.sandboxID}.${ALIAS}` },
      });

    // A's own signature reaches A through the alias host (404: the probe
    // file does not exist — but the door opened and the core answered)...
    const own = await read(a.envdAccessToken);
    expect(own.statusCode).toBe(404);
    // ...while B's valid signature is pinned out, exactly as on the
    // canonical domain.
    const crossed = await read(b.envdAccessToken);
    expect(crossed.statusCode).toBe(401);
    expect(crossed.json().message).toBe('invalid signature');
    expect(crossed.headers['access-control-allow-origin']).toBe('*');
  });

  it('refusals through the subdomain keep the envd order and carry CORS', async () => {
    const t = subdomainApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    const host = `49983-${sandboxID}.${DOMAIN}`;

    const bare = await t.app.inject({
      method: 'POST',
      url: '/files?path=x',
      headers: { host, 'content-type': 'application/octet-stream' },
      payload: 'x',
    });
    expect(bare.statusCode).toBe(401);
    expect(bare.json().message).toBe('missing signature query parameter');
    expect(bare.headers['access-control-allow-origin']).toBe('*');

    // An expired signature (validly signed over the past timestamp).
    const past = Math.floor(Date.now() / 1000) - 10;
    const expiredSig = sdkSignature({
      path: 'x',
      operation: 'write',
      envdAccessToken,
      expiration: past,
    });
    const expired = await t.app.inject({
      method: 'POST',
      url: `/files?path=x&signature=${encodeURIComponent(expiredSig)}&signature_expiration=${past}`,
      headers: { host, 'content-type': 'application/octet-stream' },
      payload: 'x',
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.json().message).toBe('signature is already expired');
    expect(expired.headers['access-control-allow-origin']).toBe('*');
  });

  it('a signed subdomain download streams with CORS on the hijacked head', async () => {
    const t = subdomainApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    await putFile(t, sandboxID, 'probe/read.txt', 'readable cross-origin\n');
    const sig = sdkSignature({
      path: 'probe/read.txt',
      operation: 'read',
      envdAccessToken,
    });
    const res = await t.app.inject({
      method: 'GET',
      url: `/files?path=${encodeURIComponent('probe/read.txt')}&signature=${encodeURIComponent(sig)}`,
      headers: { host: `49983-${sandboxID}.${DOMAIN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('readable cross-origin\n');
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('the envd gateway accepts the signed query when the token header is absent', async () => {
    const t = testApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);

    // Write through the gateway with signature-only auth (real envd's file
    // routes accept either credential).
    const sig = sdkSignature({
      path: 'gw.txt',
      operation: 'write',
      envdAccessToken,
    });
    const up = await t.app.inject({
      method: 'POST',
      url: `/e2b/envd/files?path=gw.txt&signature=${encodeURIComponent(sig)}`,
      headers: {
        'e2b-sandbox-id': sandboxID,
        'content-type': 'application/octet-stream',
      },
      payload: 'through the gateway\n',
    });
    expect(up.statusCode).toBe(200);
    expect(up.headers['access-control-allow-origin']).toBe('*');

    const readSig = sdkSignature({
      path: 'gw.txt',
      operation: 'read',
      envdAccessToken,
    });
    const back = await t.app.inject({
      method: 'GET',
      url: `/e2b/envd/files?path=gw.txt&signature=${encodeURIComponent(readSig)}`,
      headers: { 'e2b-sandbox-id': sandboxID },
    });
    expect(back.statusCode).toBe(200);
    expect(back.body).toBe('through the gateway\n');

    // The pin is the header's sandbox: a signature for another one is
    // refused even though it would match that other sandbox's token.
    const other = await createSandbox(t);
    const crossed = await t.app.inject({
      method: 'POST',
      url: `/e2b/envd/files?path=gw.txt&signature=${encodeURIComponent(
        sdkSignature({
          path: 'gw.txt',
          operation: 'write',
          envdAccessToken: other.envdAccessToken,
        }),
      )}`,
      headers: {
        'e2b-sandbox-id': sandboxID,
        'content-type': 'application/octet-stream',
      },
      payload: 'nope',
    });
    expect(crossed.statusCode).toBe(401);
    expect(crossed.json().message).toBe('invalid signature');
    expect(crossed.headers['access-control-allow-origin']).toBe('*');

    // No token and no signature keeps the standing refusal, now readable.
    const naked = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/files?path=gw.txt',
      headers: {
        'e2b-sandbox-id': sandboxID,
        'content-type': 'application/octet-stream',
      },
      payload: 'nope',
    });
    expect(naked.statusCode).toBe(401);
    expect(naked.json().message).toBe('invalid envd access token');
    expect(naked.headers['access-control-allow-origin']).toBe('*');

    // The signed query buys nothing off the file face: a token-less RPC
    // stays refused whatever its query says.
    const rpc = await t.app.inject({
      method: 'POST',
      url: `/e2b/envd/filesystem.Filesystem/Stat?signature=${encodeURIComponent(sig)}`,
      headers: { 'e2b-sandbox-id': sandboxID },
      payload: { path: 'gw.txt' },
    });
    expect(rpc.statusCode).toBe(401);
  });

  it("a '#' in the request target moves neither rule: only /health is open, and a signed query opens only /files", async () => {
    // Over a real socket: inject() drops a fragment before the server sees
    // the target, and Node's parser hands it on. The router ends a path at
    // the first '?' or '#'; a hook that reads the URL's text for itself —
    // to its end, as the /health exemption did, or to the first '?', as
    // the test for /files did — takes the two requests below for /health
    // and for /files.
    const t = testApp();
    const { sandboxID, envdAccessToken } = await createSandbox(t);
    await putFile(t, sandboxID, 'secret.txt', 'the tenant keeps this\n');
    // What a browser holds: a signature to write one path.
    const signature = encodeURIComponent(
      sdkSignature({ path: 'up.txt', operation: 'write', envdAccessToken }),
    );
    const list = JSON.stringify({ path: '/home/user' });
    await t.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const address = t.app.server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('no port');
      }
      const answerTo = (head: string, body = '') =>
        new Promise<string>((resolve, reject) => {
          const chunks: Buffer[] = [];
          const socket = net.connect(address.port, '127.0.0.1', () =>
            socket.write(
              `${head}\r\nHost: x\r\nE2b-Sandbox-Id: ${sandboxID}\r\nConnection: close\r\n\r\n${body}`,
            ),
          );
          socket.on('data', (chunk: Buffer) => chunks.push(chunk));
          socket.on('close', () => resolve(Buffer.concat(chunks).toString()));
          socket.on('error', reject);
        });

      const read = await answerTo(
        'GET /e2b/envd/files?path=secret.txt&x=1#/health HTTP/1.1',
      );
      expect(read).toMatch(/^HTTP\/1\.1 401 /);
      expect(read).not.toContain('the tenant keeps this');

      const listed = await answerTo(
        `POST /e2b/envd/filesystem.Filesystem/ListDir#/files?x=1&path=up.txt&signature=${signature} HTTP/1.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(list)}`,
        list,
      );
      expect(listed).toMatch(/^HTTP\/1\.1 401 /);
      expect(listed).not.toContain('secret.txt');
    } finally {
      await t.app.close();
    }
  });
});

describe('E2B templates', () => {
  it('creates from a registered templateID: its image boots, name echoes as templateID and alias', async () => {
    const t = testApp();
    await registerTemplate(t, 'py311', 'img-py');
    const res = await control(t, 'POST', '/sandboxes', { templateID: 'py311' });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.templateID).toBe('py311');
    expect(body.alias).toBe('py311');
    // The physical half: the shell was born from the template's image.
    expect(await t.executor.imageOf(body.sandboxID)).toBe('img-py');

    const info = await control(t, 'GET', `/sandboxes/${body.sandboxID}`);
    // The SDK maps wire templateID -> SandboxInfo.templateId and a truthy
    // alias -> SandboxInfo.name.
    expect(info.json()).toMatchObject({ templateID: 'py311', alias: 'py311' });
  });

  it('answers an unknown templateID with 404 in the control-plane dialect', async () => {
    const res = await control(testApp(), 'POST', '/sandboxes', {
      templateID: 'nope',
    });
    expect(res.statusCode).toBe(404);
    // openapi-fetch parses this body; the SDK then throws
    // SandboxError("404: template 'nope' not found").
    expect(res.json()).toEqual({
      code: 404,
      message: "template 'nope' not found",
    });
  });

  it("'base', the fleet's base image name, and absence all mean the base image", async () => {
    // The fake's own base stands in for the fleet's (the executor's live
    // view is what the face asks; main.ts wires the copy behind it).
    const t = testApp();
    for (const payload of [
      {},
      { templateID: 'base' },
      { templateID: FAKE_BASE_IMAGE },
    ]) {
      const res = await control(t, 'POST', '/sandboxes', payload);
      expect(res.statusCode).toBe(201);
      const body = res.json();
      // Echo keeps the pre-templates shape: the base image name, no alias.
      expect(body.templateID).toBe(FAKE_BASE_IMAGE);
      expect(body.alias).toBeUndefined();
      expect(await t.executor.imageOf(body.sandboxID)).toBe(FAKE_BASE_IMAGE);
    }
  });

  it('name reuse keeps the original template; an unknown one still 404s first', async () => {
    const t = testApp();
    await registerTemplate(t, 'tpl-a', 'img-a');
    await registerTemplate(t, 'tpl-b', 'img-b');
    const first = await createSandbox(t, {
      templateID: 'tpl-a',
      metadata: { name: 'alice' },
    });

    // Same key, different template: the stored one stays — same principle
    // as metadata and envs on the reuse path.
    const again = await control(t, 'POST', '/sandboxes', {
      templateID: 'tpl-b',
      metadata: { name: 'alice' },
    });
    expect(again.statusCode).toBe(201);
    expect(again.json().sandboxID).toBe(first.sandboxID);
    expect(again.json().templateID).toBe('tpl-a');

    // Validation happens before the reuse shortcut: a typo is a typo.
    const typo = await control(t, 'POST', '/sandboxes', {
      templateID: 'ghost',
      metadata: { name: 'alice' },
    });
    expect(typo.statusCode).toBe(404);
  });

  it('list items carry the template as templateID', async () => {
    const t = testApp();
    await registerTemplate(t, 'py311', 'img-py');
    await createSandbox(t, {
      templateID: 'py311',
      metadata: { name: 'tpl-list' },
    });
    const res = await control(t, 'GET', '/v2/sandboxes');
    const items = res.json() as Array<{ templateID: string; alias?: string }>;
    expect(items).toMatchObject([{ templateID: 'py311', alias: 'py311' }]);
  });
});

describe('E2B surface vs the archiver', () => {
  /**
   * testApp plus a MemStore-backed archiver — the S3-configured node. The
   * copy's S3 store flips the live adjudication (archiveEnabled); the
   * MemStore stands in for the S3 those settings describe.
   */
  function archiverTestApp(executor: FakeExecutor = new FakeExecutor()) {
    const db = openDb(':memory:');
    migrateDb(db, MIGRATIONS);
    const config = loadConfig({
      DORMICE_DB_PATH: ':memory:',
      DORMICE_NODE_ID: 'node-test',
      DORMICE_API_TOKEN: TOKEN,
    });
    configureNode(db, { s3: TEST_S3 });
    const locks = new KeyedQueue();
    const watchers = new WatcherTable();
    const store = new MemStore();
    const archiver = new Archiver({
      db,
      executor,
      locks,
      store,
      tmpDir: mkdtempSync(path.join(tmpdir(), 'dormice-compat-')),
      watchers,
    });
    const app = buildApp({
      config,
      db,
      executor,
      locks,
      watchers,
      logger: false,
      archiver,
    });
    return { app, db, executor, locks, watchers, store, archiver };
  }

  /**
   * Walks an autoPause sandbox down to archived. A sandbox created to be
   * killed at its deadline gets there one way only, paused by its user
   * (the test of that below walks by itself): running, the deadline
   * destroys it long before any archive threshold.
   */
  async function walkToArchived(
    t: ReturnType<typeof archiverTestApp>,
    sandboxID: string,
  ): Promise<void> {
    const row = findById(t.db, sandboxID);
    if (!row) throw new Error('row missing');
    const at = (s: number) => new Date(Date.parse(row.lastActiveAt) + s * 1000);
    // The scanner sweeps travel in time, but e2bView reads the ledger's
    // deadline against the real clock — so the deadline is planted in the
    // real past, the shape a 7-days-idle autoPause sandbox actually has.
    setDeadline(t.db, sandboxID, {
      deadlineAt: new Date(Date.parse(row.lastActiveAt) - 1000).toISOString(),
      onDeadline: 'pause',
    });
    // The expired pause deadline parks it frozen; the default idle policy
    // then stops it at 3 days and archives it at 7.
    await scanOnce(t.db, t.executor, t.locks, at(300), t.archiver);
    await scanOnce(t.db, t.executor, t.locks, at(3 * 86400), t.archiver);
    await scanOnce(t.db, t.executor, t.locks, at(7 * 86400), t.archiver);
    expect(findById(t.db, sandboxID)?.state).toBe('archived');
    expect(t.store.has(objectKey(sandboxID))).toBe(true);
  }

  it('reports an archived autoPause sandbox as paused — archived is not a wire state', async () => {
    const t = archiverTestApp();
    const { sandboxID } = await createSandbox(t, { autoPause: true });
    await walkToArchived(t, sandboxID);
    const res = await control(t, 'GET', '/v2/sandboxes?state=paused');
    expect(
      (res.json() as Array<{ sandboxID: string }>).map((s) => s.sandboxID),
    ).toContain(sandboxID);
  });

  it('connect blocks through the restore and answers a live session', async () => {
    const t = archiverTestApp();
    const { sandboxID } = await createSandbox(t, { autoPause: true });
    await walkToArchived(t, sandboxID);

    const res = await control(t, 'POST', `/sandboxes/${sandboxID}/connect`, {});
    // 201 = this connect resumed it — same answer as resuming a pause.
    expect(res.statusCode).toBe(201);
    expect(t.executor.stateOf(sandboxID)).toBe('running');
    // The envd face serves immediately: the restore really finished.
    const list = await envdRpc(t, sandboxID, '/process.Process/List', {});
    expect(list.statusCode).toBe(200);
  });

  it('a sandbox its user paused comes back from the archive, by connect and by its name, long after the deadline it was created with', async () => {
    // The clock really travels here: what a connect makes of a deadline
    // is judged against it, not against a scan's `now`.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (const way of ['connect', 'name'] as const) {
        const t = archiverTestApp();
        // The SDK's defaults — five minutes, killed at the deadline.
        const name = `kept-by-${way}`;
        const { sandboxID } = await createSandbox(t, {
          timeout: 300,
          metadata: { name },
        });
        await putFile(t, sandboxID, 'work.txt', 'a week of work\n');
        const paused = await control(
          t,
          'POST',
          `/sandboxes/${sandboxID}/pause`,
          {},
        );
        expect(paused.statusCode).toBe(204);
        // The harder row: one an older build paused, the deadline it was
        // created with still on it.
        setDeadline(t.db, sandboxID, {
          deadlineAt: new Date(Date.now() + 300_000).toISOString(),
          onDeadline: 'kill',
        });

        // Left alone, the default idle policy stops it at three days and
        // archives it at seven.
        const pausedAt = Date.now();
        for (const days of [3, 7]) {
          vi.setSystemTime(pausedAt + days * 86_400_000);
          await scanOnce(t.db, t.executor, t.locks, new Date(), t.archiver);
        }
        expect(findById(t.db, sandboxID)?.state).toBe('archived');

        const back =
          way === 'connect'
            ? await control(t, 'POST', `/sandboxes/${sandboxID}/connect`, {
                timeout: 300,
              })
            : await control(t, 'POST', '/sandboxes', {
                timeout: 300,
                metadata: { name },
              });
        expect(back.statusCode).toBe(201);
        expect(back.json().sandboxID).toBe(sandboxID);
        const file = await t.app.inject({
          method: 'GET',
          url: '/e2b/envd/files?path=work.txt',
          headers: envdHeaders(t, sandboxID),
        });
        expect(file.body).toBe('a week of work\n');
        // Running again with its timeout ahead of it, and the next scan
        // finds nothing to end.
        const deadline = findById(t.db, sandboxID)?.deadlineAt;
        expect(Date.parse(deadline ?? '')).toBeGreaterThan(
          Date.now() + 290_000,
        );
        const sweep = await scanOnce(
          t.db,
          t.executor,
          t.locks,
          new Date(),
          t.archiver,
        );
        expect(sweep.expiredKilled).toBe(0);
        expect(findById(t.db, sandboxID)?.state).toBe('active');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 502 for envd on a paused-archived sandbox WITHOUT restoring it', async () => {
    // The logical gate outranks the restore: a paused sandbox refuses envd
    // traffic whether frozen or archived, and refusing must not cost a
    // whole restore first. connect (which extends the deadline) is the way
    // back in — same as for a plain paused sandbox.
    const t = archiverTestApp();
    const { sandboxID } = await createSandbox(t, { autoPause: true });
    await walkToArchived(t, sandboxID);

    const stat = await envdRpc(t, sandboxID, '/filesystem.Filesystem/Stat', {
      path: '/home/user',
    });
    expect(stat.statusCode).toBe(502);
    expect(findById(t.db, sandboxID)?.state).toBe('archived');
    expect(t.store.has(objectKey(sandboxID))).toBe(true);
  });

  it('the envd face restores a logically-running archived sandbox on first touch', async () => {
    // A natively-acquired sandbox has no deadline — archived by idleness,
    // it is still logically running, and envd traffic (a console terminal,
    // a signed URL) restores it in place.
    const t = archiverTestApp();
    const acquired = await t.app.inject({
      method: 'POST',
      url: '/acquireSandbox',
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: {
        name: 'native',
        policy: {
          freezeAfterSeconds: 1,
          stopAfterSeconds: 2,
          archiveAfterSeconds: 3,
        },
      },
    });
    const sandboxID = acquired.json().sandbox.id as string;
    const row = findById(t.db, sandboxID);
    if (!row) throw new Error('row missing');
    const at = (s: number) => new Date(Date.parse(row.lastActiveAt) + s * 1000);
    await scanOnce(t.db, t.executor, t.locks, at(1), t.archiver);
    await scanOnce(t.db, t.executor, t.locks, at(2), t.archiver);
    await scanOnce(t.db, t.executor, t.locks, at(3), t.archiver);
    expect(findById(t.db, sandboxID)?.state).toBe('archived');

    const stat = await envdRpc(t, sandboxID, '/filesystem.Filesystem/Stat', {
      path: '/home/user',
    });
    expect(stat.statusCode).toBe(200);
    expect(t.executor.stateOf(sandboxID)).toBe('running');
    expect(findById(t.db, sandboxID)?.state).toBe('active');

    // A pause cannot be acknowledged and then erased by an in-flight restore.
    const awake = findById(t.db, sandboxID);
    if (!awake) throw new Error('missing restored row');
    for (const seconds of [1, 2, 3]) {
      await scanOnce(
        t.db,
        t.executor,
        t.locks,
        new Date(Date.parse(awake.lastActiveAt) + seconds * 1000),
        t.archiver,
      );
    }
    const archived = findById(t.db, sandboxID);
    if (!archived) throw new Error('missing archived row');
    t.archiver.beginRestore(archived);
    const paused = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/pause`,
      {},
    );
    expect(paused.statusCode).toBe(204);
    await t.archiver.restoreJoin(sandboxID);
    expect(t.executor.stateOf(sandboxID)).toBe('paused');
    expect(findById(t.db, sandboxID)?.pausedByUser).toBe(true);
  });

  it('with the archive store gone, both faces refuse an archived sandbox in words and leave it archived', async () => {
    const t = archiverTestApp();
    const acquired = await t.app.inject({
      method: 'POST',
      url: '/acquireSandbox',
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: {
        name: 'native',
        policy: {
          freezeAfterSeconds: 1,
          stopAfterSeconds: 2,
          archiveAfterSeconds: 3,
        },
      },
    });
    const sandboxID = acquired.json().sandbox.id as string;
    const row = findById(t.db, sandboxID);
    if (!row) throw new Error('row missing');
    const at = (s: number) => new Date(Date.parse(row.lastActiveAt) + s * 1000);
    for (const s of [1, 2, 3]) {
      await scanOnce(t.db, t.executor, t.locks, at(s), t.archiver);
    }
    expect(findById(t.db, sandboxID)?.state).toBe('archived');
    // The operator cleared the S3 settings: no store in force any more.
    vi.spyOn(t.store, 'current').mockReturnValue(null as never);

    // Begun all the same, the restore would leave the row `restoring`
    // with no task behind it (the archiver takes its store after the
    // transition) — so both faces refuse before it begins.
    const connect = await control(
      t,
      'POST',
      `/sandboxes/${sandboxID}/connect`,
      {
        timeout: 60,
      },
    );
    expect(connect.statusCode).toBe(502);
    expect(connect.json()).toMatchObject({
      code: 502,
      message: expect.stringMatching(/no S3 archive store is configured/),
    });
    const stat = await envdRpc(t, sandboxID, '/filesystem.Filesystem/Stat', {
      path: '/home/user',
    });
    expect(stat.statusCode).toBe(502);
    expect(stat.json()).toMatchObject({
      code: 'unavailable',
      message: expect.stringMatching(/no S3 archive store is configured/),
    });
    expect(findById(t.db, sandboxID)?.state).toBe('archived');
  });

  it('create with metadata.name resumes its archived sandbox', async () => {
    const t = archiverTestApp();
    const first = await createSandbox(t, {
      autoPause: true,
      metadata: { name: 'alice' },
    });
    await walkToArchived(t, first.sandboxID);

    const res = await control(t, 'POST', '/sandboxes', {
      metadata: { name: 'alice' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().sandboxID).toBe(first.sandboxID);
    expect(t.executor.stateOf(first.sandboxID)).toBe('running');
  });

  it('kill deletes an archived sandbox and its S3 object', async () => {
    const t = archiverTestApp();
    const { sandboxID } = await createSandbox(t, { autoPause: true });
    await walkToArchived(t, sandboxID);

    const res = await control(t, 'DELETE', `/sandboxes/${sandboxID}`);
    expect(res.statusCode).toBe(204);
    expect(t.store.has(objectKey(sandboxID))).toBe(false);
    expect(findById(t.db, sandboxID)).toBeUndefined();
  });

  it('kill mid-restore joins the task first, then deletes', async () => {
    const t = archiverTestApp();
    const { sandboxID } = await createSandbox(t, { autoPause: true });
    await walkToArchived(t, sandboxID);
    // Hold the download open so the row is mid-restoring when kill arrives.
    let releaseDownload!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    const innerGet = t.store.get.bind(t.store);
    t.store.get = async (key, dest, onProgress) => {
      await gate;
      return innerGet(key, dest, onProgress);
    };
    const row = findById(t.db, sandboxID);
    if (!row) throw new Error('row missing');
    t.archiver.beginRestore(row);
    expect(findById(t.db, sandboxID)?.state).toBe('restoring');

    const del = control(t, 'DELETE', `/sandboxes/${sandboxID}`);
    // Let the DELETE reach its join, then release the download.
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseDownload();
    const res = await del;
    expect(res.statusCode).toBe(204);
    expect(t.store.has(objectKey(sandboxID))).toBe(false);
    expect(findById(t.db, sandboxID)).toBeUndefined();
  });
});
