import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { checkInOf, testGateway } from '@dormice/gateway';
import {
  buildApp,
  configureNode,
  type Db,
  FakeExecutor,
  KeyedQueue,
  loadConfig,
  migrateDb,
  openDb,
  registerTestTemplate,
  scanOnce,
} from '@dormice/server';
import { DEFAULT_LIFECYCLE_POLICY } from '@dormice/shared';
import {
  Agent,
  getGlobalDispatcher,
  setGlobalDispatcher,
  fetch as undiciFetch,
} from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Dormice, DormiceUnsupportedError } from './client';

const TOKEN = 'test-token-test-token-test-token';
// Tests live inside the monorepo, so the server's migrations are reachable
// as a sibling package. Not part of the published SDK.
const MIGRATIONS = fileURLToPath(
  new URL('../../server/drizzle', import.meta.url),
);

let app: ReturnType<typeof buildApp>;
let client: Dormice;
let endpoint: string;
let db: Db;
let executor: FakeExecutor;
let locks: KeyedQueue;
// The fleet's door, embedded like the daemon: the verbs that configure the
// fleet — keys, settings, templates — answer there (design record #22),
// and the SDK speaks the same wire to either. The embedded daemon is its
// one node, joined by a check-in the harness plays (joinNode): the
// gateway then places on it and asks it over real HTTP, under the one
// token both share.
let gateway: ReturnType<typeof testGateway>;
let gatewayClient: Dormice;
let gatewayEndpoint: string;

/** The daemon reports for duty — fresh, so the fleet's "down" clock never starts on a long suite. */
function joinNode() {
  const outcome = gateway.fleet.checkIn(
    checkInOf('node-test', endpoint, { active: 0 }),
  );
  if ('refused' in outcome) throw new Error(outcome.refused);
}

beforeAll(async () => {
  db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  executor = new FakeExecutor();
  locks = new KeyedQueue();
  // Through loadConfig on purpose: defaults are adjudicated once, in the
  // schema — a hand-written literal here would drift as knobs are added.
  const config = loadConfig({
    DORMICE_DB_PATH: ':memory:',
    DORMICE_NODE_ID: 'node-test',
    DORMICE_API_TOKEN: TOKEN,
  });
  // The configuration copy a check-in would have applied.
  configureNode(db);
  app = buildApp({ config, db, executor, locks, logger: false });
  // Port 0: the OS hands out a free ephemeral port, so tests never collide
  // with a locally running daemon.
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (typeof address !== 'object' || address === null) {
    throw new Error('expected a TCP address');
  }
  endpoint = `http://127.0.0.1:${address.port}`;
  client = new Dormice({ endpoint, token: TOKEN });

  gateway = testGateway({ DORMICE_API_TOKEN: TOKEN });
  await gateway.app.listen({ host: '127.0.0.1', port: 0 });
  const gatewayAddress = gateway.app.server.address();
  if (typeof gatewayAddress !== 'object' || gatewayAddress === null) {
    throw new Error('expected a TCP address');
  }
  gatewayEndpoint = `http://127.0.0.1:${gatewayAddress.port}`;
  gatewayClient = new Dormice({ endpoint: gatewayEndpoint, token: TOKEN });
});

afterAll(async () => {
  await app.close();
  await gateway.app.close();
});

describe('Dormice.acquireSandbox over real HTTP', () => {
  it('acquires a sandbox with the default policy', async () => {
    const res = await client.acquireSandbox('alice');
    expect(res.status).toBe('ready');
    expect(res.sandbox.state).toBe('active');
    expect(res.sandbox.policy).toEqual(DEFAULT_LIFECYCLE_POLICY);
  });

  it('is idempotent: the same key returns the same sandbox', async () => {
    const first = await client.acquireSandbox('alice');
    const second = await client.acquireSandbox('alice');
    expect(second.sandbox.id).toBe(first.sandbox.id);
  });

  it('passes a policy override through', async () => {
    const res = await client.acquireSandbox('bob', {
      policy: { freezeAfterSeconds: 60, archiveAfterSeconds: null },
    });
    expect(res.sandbox.policy).toEqual({
      ...DEFAULT_LIFECYCLE_POLICY,
      freezeAfterSeconds: 60,
      archiveAfterSeconds: null,
    });
  });

  it('throws DormiceApiError with status 401 on a wrong token', async () => {
    const bad = new Dormice({ endpoint, token: 'w'.repeat(32) });
    await expect(bad.acquireSandbox('alice')).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 401,
    });
  });

  it("surfaces the server's message for an invalid policy", async () => {
    await expect(
      client.acquireSandbox('carol', {
        policy: { freezeAfterSeconds: 61, stopAfterSeconds: 60 },
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/freezeAfterSeconds/),
    });
  });

  it("surfaces the server's refusal of archiving without S3", async () => {
    // This test server has no archive store; the union's `restoring` arm
    // is exercised end-to-end by the e2e archive suite instead.
    await expect(
      client.acquireSandbox('carol', { policy: { archiveAfterSeconds: 1 } }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/archiving requires an S3 archive store/),
    });
  });

  it('tolerates a trailing slash in the endpoint', async () => {
    const slashed = new Dormice({ endpoint: `${endpoint}/`, token: TOKEN });
    const res = await slashed.acquireSandbox('alice');
    expect(res.status).toBe('ready');
  });

  it('times out instead of hanging forever on a wedged daemon', async () => {
    // A server that accepts the connection and then never answers.
    const wedged = createServer(() => {});
    await new Promise<void>((resolve) =>
      wedged.listen(0, '127.0.0.1', resolve),
    );
    const address = wedged.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('expected a TCP address');
    }
    try {
      const impatient = new Dormice({
        endpoint: `http://127.0.0.1:${address.port}`,
        token: TOKEN,
        timeoutMs: 100,
      });
      await expect(impatient.acquireSandbox('alice')).rejects.toMatchObject({
        name: 'TimeoutError',
      });
    } finally {
      wedged.close();
    }
  });

  it('wakes a frozen sandbox on re-acquire — the full story over the wire', async () => {
    const created = await client.acquireSandbox('dave');
    const frozenAt = new Date(
      Date.parse(created.sandbox.lastActiveAt) +
        DEFAULT_LIFECYCLE_POLICY.freezeAfterSeconds * 1000,
    );
    await scanOnce(db, executor, locks, frozenAt);
    expect(executor.stateOf(created.sandbox.id)).toBe('paused');

    const woken = await client.acquireSandbox('dave');
    expect(woken.status).toBe('ready');
    expect(woken.sandbox.id).toBe(created.sandbox.id);
    expect(woken.sandbox.state).toBe('active');
    expect(executor.stateOf(created.sandbox.id)).toBe('running');
  });

  it('lists sandboxes with their lifecycle states', async () => {
    await client.acquireSandbox('erin');
    const { sandboxes, silent } = await client.listSandboxes();
    const erin = sandboxes.find((s) => s.name === 'erin');
    // A node's own list has nobody to be silent about.
    expect(silent).toBeUndefined();
    expect(erin?.state).toBe('active');
  });

  it('reads host metrics: real host numbers, ledger aggregates in step', async () => {
    await client.acquireSandbox('metrics-watcher');
    const metrics = await client.getHostMetrics();
    expect(metrics.host.cpuCount).toBeGreaterThan(0);
    expect(metrics.host.memTotalBytes).toBeGreaterThan(0);
    const listed = await client.listSandboxes();
    expect(metrics.sandboxes.total).toBe(listed.sandboxes.length);
    expect(metrics.sandboxDisks.count).toBeGreaterThanOrEqual(1);
    expect(metrics.sandboxDisks.nominalBytes).toBeGreaterThan(
      metrics.sandboxDisks.actualBytes,
    );
  });

  it('runs a command in the sandbox and returns the buffered result', async () => {
    await client.acquireSandbox('grace');
    const result = await client.execCommand('grace', 'echo hi');
    expect(result).toEqual({
      exitCode: 0,
      stdout: 'hi\n',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    // A nonzero exit is a result, not a throw.
    expect((await client.execCommand('grace', 'exit 3')).exitCode).toBe(3);
  });

  it("outlives a default dispatcher's headers clock on a long exec", async () => {
    // An exec response starts only when the command ends, so a long command
    // starves any clock that watches for response headers — undici's default
    // gives up at 300s (measured on the real daemon: `fetch failed` at
    // exactly five minutes). 300s is untestable here, so pinch the global
    // dispatcher's clock down to 250ms and race it against `sleep 1`.
    const prior = getGlobalDispatcher();
    setGlobalDispatcher(new Agent({ headersTimeout: 250 }));
    try {
      await client.acquireSandbox('henry');
      // Reverse verification: a fetch that does NOT bring its own
      // dispatcher dies on the pinched clock — the threat is real.
      await expect(
        undiciFetch(`${endpoint}/execCommand`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name: 'henry', command: 'sleep 1' }),
        }),
      ).rejects.toThrow(/fetch failed/);
      // The SDK carries its own dispatcher, so the same call sails through.
      const result = await client.execCommand('henry', 'sleep 1');
      expect(result.exitCode).toBe(0);
    } finally {
      setGlobalDispatcher(prior);
    }
  });

  it('surfaces the 404 for an exec against an unknown key', async () => {
    await expect(client.execCommand('nobody', 'echo hi')).rejects.toMatchObject(
      {
        name: 'DormiceApiError',
        status: 404,
        message: expect.stringMatching(/no sandbox named/),
      },
    );
  });

  it('writes files — string and bytes — and reads them back exact', async () => {
    await client.acquireSandbox('files-key');
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) bytes[i] = i;

    const written = await client.writeFiles('files-key', [
      // Multi-byte text: proves strings go through as UTF-8, not mangled.
      { path: 'notes.txt', content: 'hello 文件\n' },
      { path: '/home/user/blob.bin', content: bytes },
    ]);
    expect(written.files).toEqual([
      { path: '/home/user/notes.txt' },
      { path: '/home/user/blob.bin' },
    ]);

    const text = await client.readFile('files-key', 'notes.txt');
    expect(text.path).toBe('/home/user/notes.txt');
    expect(new TextDecoder().decode(text.content)).toBe('hello 文件\n');

    const blob = await client.readFile('files-key', 'blob.bin');
    expect(blob.content).toEqual(bytes);
  });

  it('surfaces the 404 for a missing file', async () => {
    await client.acquireSandbox('files-key');
    await expect(
      client.readFile('files-key', 'no-such.txt'),
    ).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 404,
      message: 'no such file: /home/user/no-such.txt',
    });
  });

  it('rebuilds a sandbox: same id, state stopped, data intact after re-acquire', async () => {
    const created = await client.acquireSandbox('grace');
    const id = created.sandbox.id;
    await client.writeFiles('grace', [{ path: 'keep.txt', content: 'body' }]);

    const { sandbox } = await client.rebuildSandbox('grace');
    expect(sandbox.id).toBe(id);
    expect(sandbox.state).toBe('stopped');
    expect(executor.stateOf(id)).toBeUndefined();

    const again = await client.acquireSandbox('grace');
    expect(again.sandbox.id).toBe(id);
    const read = await client.readFile('grace', 'keep.txt');
    expect(new TextDecoder().decode(read.content)).toBe('body');

    await expect(client.rebuildSandbox('no-such-key')).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 404,
    });
  });

  it('patches a lifecycle policy in place, keeping the untouched knobs', async () => {
    const created = await client.acquireSandbox('policy-key');
    const { sandbox } = await client.updatePolicy('policy-key', {
      stopAfterSeconds: null,
    });
    expect(sandbox.id).toBe(created.sandbox.id);
    expect(sandbox.policy).toEqual({
      ...DEFAULT_LIFECYCLE_POLICY,
      stopAfterSeconds: null,
    });

    await expect(
      client.updatePolicy('no-such-key', { freezeAfterSeconds: 60 }),
    ).rejects.toMatchObject({ name: 'DormiceApiError', status: 404 });
    await expect(
      // Merged with the stored policy this breaks the ordering rule.
      client.updatePolicy('policy-key', { archiveAfterSeconds: 1 }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('declares mounts at acquire, stages a private source, redeclares and clears them', async () => {
    const created = await client.acquireSandbox('mounts-key', {
      mounts: { readonly: [{ name: 'refs', source: { kind: 'private' } }] },
    });
    const id = created.sandbox.id;
    expect(created.sandbox.mounts?.readonly).toEqual([
      expect.objectContaining({ name: 'refs', target: '/mnt/l0/refs' }),
    ]);

    const staged = await client.stageMountFiles('mounts-key', 'refs', [
      { path: 'docs/a.txt', content: 'hello 文件\n' },
    ]);
    expect(staged.files).toEqual([{ path: '/mnt/l0/refs/docs/a.txt' }]);
    expect(
      executor.mountFileOf(id, 'refs', 'docs/a.txt')?.toString('utf8'),
    ).toBe('hello 文件\n');

    const { sandbox } = await client.updateMounts('mounts-key', {
      sessions: true,
    });
    expect(sandbox.id).toBe(id);
    await client.updateMounts('mounts-key', null);

    await expect(
      client.stageMountFiles('mounts-key', 'refs', [
        { path: 'b.txt', content: 'x' },
      ]),
    ).rejects.toMatchObject({ name: 'DormiceApiError', status: 400 });
    await expect(
      client.updateMounts('no-such-key', null),
    ).rejects.toMatchObject({ name: 'DormiceApiError', status: 404 });
  });

  it('r4 F5 part 2: an error body travels on DormiceApiError — the publish lists of a stageMountFiles 500 reach the caller', async () => {
    const failing = createServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          message: 'mount refs: publishing failed after 1 of 2 files',
          published: ['a'],
          unpublished: ['b'],
        }),
      );
    });
    await new Promise<void>((resolve) =>
      failing.listen(0, '127.0.0.1', resolve),
    );
    try {
      const address = failing.address();
      if (address === null || typeof address === 'string') throw new Error();
      const viaFailing = new Dormice({
        endpoint: `http://127.0.0.1:${address.port}`,
        token: TOKEN,
      });
      await expect(
        viaFailing.stageMountFiles('k', 'refs', [
          { path: 'a', content: 'a' },
          { path: 'b', content: 'b' },
        ]),
      ).rejects.toMatchObject({
        name: 'DormiceApiError',
        status: 500,
        message: 'mount refs: publishing failed after 1 of 2 files',
        body: { published: ['a'], unpublished: ['b'] },
      });
    } finally {
      await new Promise<void>((resolve) => failing.close(() => resolve()));
    }
  });

  it('review F4: an old daemon that drops the mounts key fails a declaring acquire loudly; calls without a declaration stay as they were', async () => {
    // An old node: the real daemon's answer, minus the capability field.
    const old = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      delete body.mounts;
      const answer = await app.inject({
        method: 'POST',
        url: req.url ?? '/',
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: body,
      });
      const json = answer.json();
      if (json.sandbox) delete json.sandbox.mounts;
      res.writeHead(answer.statusCode, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    });
    await new Promise<void>((resolve) => old.listen(0, '127.0.0.1', resolve));
    const address = old.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('expected a TCP address');
    }
    try {
      const skewed = new Dormice({
        endpoint: `http://127.0.0.1:${address.port}`,
        token: TOKEN,
      });
      for (const mounts of [
        { readonly: [{ name: 'refs', source: { kind: 'private' as const } }] },
        { sessions: true },
      ]) {
        const refused = skewed.acquireSandbox('f4-old-node', { mounts });
        await expect(refused).rejects.toThrow(DormiceUnsupportedError);
        await expect(refused).rejects.toMatchObject({
          capability: 'mounts',
          sandboxId: expect.any(String),
        });
      }
      // No declaration, or one that asks for nothing: the old answer is fine.
      const plain = await skewed.acquireSandbox('f4-old-node');
      expect(plain.sandbox.mounts).toBeUndefined();
      expect(
        (
          await skewed.acquireSandbox('f4-old-node', {
            mounts: { readonly: [] },
          })
        ).sandbox.mounts,
      ).toBeUndefined();
      // The same declaration against the current daemon resolves.
      const current = await client.acquireSandbox('f4-new-node', {
        mounts: { sessions: true },
      });
      expect(current.sandbox.mounts?.sessions).toBeDefined();
    } finally {
      old.close();
    }
  });

  it('releases a sandbox and reports idempotently', async () => {
    const created = await client.acquireSandbox('frank');
    expect(await client.destroySandbox('frank')).toEqual({ destroyed: true });
    expect(executor.stateOf(created.sandbox.id)).toBeUndefined();
    expect(await client.destroySandbox('frank')).toEqual({ destroyed: false });

    const again = await client.acquireSandbox('frank');
    expect(again.sandbox.id).not.toBe(created.sandbox.id);
  });
});

describe('templates over real HTTP', () => {
  it('registers, lists and removes at the gateway; the node it asks over the wire makes removal a 409 naming the sandbox', async () => {
    joinNode();
    await gatewayClient.registerTemplate('tpl-sdk', 'img-sdk');
    expect(await gatewayClient.listTemplates()).toMatchObject([
      { name: 'tpl-sdk', image: 'img-sdk' },
    ]);

    // The bundle's arrival, played on the node's copy; a sandbox built
    // from the template lives on the node.
    registerTestTemplate(db, 'tpl-sdk', 'img-sdk');
    const res = await client.acquireSandbox('tpl-user', {
      template: 'tpl-sdk',
    });
    expect(res.sandbox.template).toBe('tpl-sdk');
    expect(await executor.imageOf(res.sandbox.id)).toBe('img-sdk');

    // The gateway asks its node templateUsers over real HTTP, then refuses.
    await expect(gatewayClient.removeTemplate('tpl-sdk')).rejects.toMatchObject(
      {
        name: 'DormiceApiError',
        status: 409,
        message: expect.stringMatching(/tpl-user on node node-test/),
      },
    );
    await client.destroySandbox('tpl-user');
    expect(await gatewayClient.removeTemplate('tpl-sdk')).toEqual({
      removed: true,
    });
    expect(await gatewayClient.removeTemplate('tpl-sdk')).toEqual({
      removed: false,
    });
  });

  it("surfaces the server's 400 for an unknown template", async () => {
    await expect(
      client.acquireSandbox('tpl-nobody', { template: 'ghost' }),
    ).rejects.toMatchObject({
      status: 400,
      message: "unknown template 'ghost' — register it first",
    });
  });
});

describe('API keys over real HTTP', () => {
  /** A minted key does real work through the gateway: placed on the node under the fleet token, destroyed the same way. */
  const opens = async (keyed: Dormice) => {
    const created = await keyed.acquireSandbox('keyed-user');
    expect(created.sandbox.nodeId).toBe('node-test');
    await keyed.destroySandbox('keyed-user');
  };

  it('mints a key a fresh client can use, revokes it, and the door closes', async () => {
    joinNode();
    const { apiKey, token } = await gatewayClient.createApiKey('sdk-rotation');
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(apiKey.prefix).toBe(token.slice(0, 8));

    // The rotation story: a new client on the minted key does real work.
    const keyed = new Dormice({ endpoint: gatewayEndpoint, token });
    await opens(keyed);

    const listed = await gatewayClient.listApiKeys();
    const mine = listed.find((k) => k.name === 'sdk-rotation');
    expect(mine?.lastUsedAt).not.toBeNull();

    expect(await gatewayClient.revokeApiKey(apiKey.id)).toEqual({
      revoked: true,
    });
    await expect(keyed.acquireSandbox('keyed-user')).rejects.toMatchObject({
      status: 401,
    });
    expect(await gatewayClient.revokeApiKey(apiKey.id)).toEqual({
      revoked: false,
    });
  });

  it("surfaces the server's 409 for a duplicate active name", async () => {
    const { apiKey } = await gatewayClient.createApiKey('sdk-dup');
    await expect(gatewayClient.createApiKey('sdk-dup')).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/sdk-dup/),
    });
    await gatewayClient.revokeApiKey(apiKey.id);
  });

  it('updateApiKey renames, parks and expires a key in place', async () => {
    joinNode();
    const future = new Date(Date.now() + 3600_000).toISOString();
    const { apiKey, token } = await gatewayClient.createApiKey('sdk-edit', {
      expiresAt: future,
    });
    expect(apiKey.expiresAt).toBe(future);

    const keyed = new Dormice({ endpoint: gatewayEndpoint, token });
    await opens(keyed);

    // Park it: the credential dies on the next request, reversibly.
    const parked = await gatewayClient.updateApiKey(apiKey.id, {
      disabled: true,
    });
    expect(parked.apiKey.disabledAt).not.toBeNull();
    await expect(keyed.acquireSandbox('keyed-user')).rejects.toMatchObject({
      status: 401,
    });

    const resumed = await gatewayClient.updateApiKey(apiKey.id, {
      disabled: false,
      name: 'sdk-edit-2',
      expiresAt: null,
    });
    expect(resumed.apiKey).toMatchObject({
      name: 'sdk-edit-2',
      disabledAt: null,
      expiresAt: null,
    });
    await opens(keyed);

    await gatewayClient.revokeApiKey(apiKey.id);
  });

  it('a minted key gets the honest 403 on the management verbs', async () => {
    const { apiKey, token } = await gatewayClient.createApiKey('sdk-not-admin');
    const keyed = new Dormice({ endpoint: gatewayEndpoint, token });
    await expect(keyed.listApiKeys()).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/cannot manage API keys/),
    });
    await gatewayClient.revokeApiKey(apiKey.id);
  });

  it('a node knows only the fleet token: a minted key is a 401 there', async () => {
    const { apiKey, token } = await gatewayClient.createApiKey('sdk-at-node');
    const keyed = new Dormice({ endpoint, token });
    await expect(keyed.listSandboxes()).rejects.toMatchObject({ status: 401 });
    await gatewayClient.revokeApiKey(apiKey.id);
  });
});

describe('fleet settings over real HTTP', () => {
  it('updates a knob and reads it back through getConfig, the version counting up', async () => {
    const before = await gatewayClient.getConfig();
    const { settings } = await gatewayClient.updateSettings({
      pidsLimit: before.settings.pidsLimit + 1,
    });
    expect(settings.pidsLimit).toBe(before.settings.pidsLimit + 1);
    expect(settings.updatedAt).not.toBeNull();
    const after = await gatewayClient.getConfig();
    expect(after.settings.pidsLimit).toBe(before.settings.pidsLimit + 1);
    expect(after.configVersion).toBe(before.configVersion + 1);
    // Restore: other suites share this gateway's tables.
    await gatewayClient.updateSettings({
      pidsLimit: before.settings.pidsLimit,
    });
  });

  it('is admin-only, like the apiKey verbs', async () => {
    const { apiKey, token } = await gatewayClient.createApiKey('sdk-settings');
    const keyed = new Dormice({ endpoint: gatewayEndpoint, token });
    await expect(
      keyed.updateSettings({ pidsLimit: 12345 }),
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/cannot manage API keys/),
    });
    await gatewayClient.revokeApiKey(apiKey.id);
  });
});

describe('the observability verbs over real HTTP', () => {
  it('getConfig reports the knobs and withholds the token', async () => {
    // Source attribution is asserted gateway-side with injected sources;
    // here the gateway's env is the harness's, which proves nothing more.
    const config = await gatewayClient.getConfig();
    const token = config.entries.find((e) => e.key === 'DORMICE_API_TOKEN');
    expect(token).toMatchObject({ value: null, redacted: true });
    const port = config.entries.find((e) => e.key === 'DORMICE_GATEWAY_PORT');
    expect(port).toMatchObject({ value: '3677' });
    expect(config.archive.enabled).toBe(false);
  });

  it('getSandboxMetrics answers a sample for a live sandbox and 404s an unknown key', async () => {
    await client.acquireSandbox('metrics-sdk');
    const sample = await client.getSandboxMetrics('metrics-sdk');
    expect(sample?.memTotalBytes).toBeGreaterThan(0);
    await client.destroySandbox('metrics-sdk');

    await expect(
      client.getSandboxMetrics('metrics-nobody'),
    ).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 404,
    });
  });

  it('listSandboxMetrics answers every measurable sandbox in one call', async () => {
    await client.acquireSandbox('fleet-a');
    await client.acquireSandbox('fleet-b');
    const { samples } = await client.listSandboxMetrics();
    const mine = samples.filter((s) => s.sandboxName.startsWith('fleet-'));
    expect(mine.map((s) => s.sandboxName).sort()).toEqual([
      'fleet-a',
      'fleet-b',
    ]);
    for (const entry of mine) {
      expect(entry.sample.memTotalBytes).toBeGreaterThan(0);
    }
    await client.destroySandbox('fleet-a');
    await client.destroySandbox('fleet-b');
    // Released means gone from the measurable set, not null-stuffed.
    const after = await client.listSandboxMetrics();
    expect(
      after.samples.filter((s) => s.sandboxName.startsWith('fleet-')),
    ).toEqual([]);
  });
});
