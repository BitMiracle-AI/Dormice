import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app';
import { Archiver } from '../archive/archiver';
import { MemStore } from '../archive/mem-store';
import { loadConfig } from '../config';
import { migrateDb, openDb } from '../db/db';
import { findByName } from '../db/ledger';
import { MountPublishError } from '../executor/executor';
import { FakeExecutor } from '../executor/fake';
import { KeyedQueue } from '../keyed-queue';
import { setLifecycleLogger } from '../lifecycle';
import { scanOnce } from '../scanner';
import { configureNode, TEST_S3 } from '../testing';

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));
const TOKEN = 'test-token-test-token-test-token';

/**
 * Declared mounts end to end against the fake executor (Dormice#33, design
 * scripts/audit/31-s3-mount-binds-design.md §1): schema 400s → ledger →
 * the shell born with the declaration → updateMounts → the cold wake's
 * convergence swaps the shell → staging into a private source; plus the
 * P5 guarantee that a sandbox without a declaration walks exactly the
 * paths it always did. The docker half (Binds strings, labels, host
 * directories) is docker-mounts.test.ts.
 */

function testApp(executor: FakeExecutor = new FakeExecutor(), s3 = false) {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  const config = loadConfig({
    DORMICE_DB_PATH: ':memory:',
    DORMICE_NODE_ID: 'node-test',
    DORMICE_API_TOKEN: TOKEN,
  });
  configureNode(db, s3 ? { s3: TEST_S3 } : {});
  const locks = new KeyedQueue();
  const archiver = s3
    ? new Archiver({
        db,
        executor,
        locks,
        store: new MemStore(),
        tmpDir: mkdtempSync(path.join(tmpdir(), 'dormice-mounts-')),
      })
    : undefined;
  const app = buildApp({
    config,
    db,
    executor,
    locks,
    logger: false,
    ...(archiver ? { archiver } : {}),
  });
  return { app, db, executor, locks, archiver };
}

type App = ReturnType<typeof testApp>['app'];

function rpc(app: App, url: string, payload: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url,
    headers: { authorization: `Bearer ${TOKEN}` },
    payload,
  });
}

const acquire = (app: App, payload: Record<string, unknown>) =>
  rpc(app, '/acquireSandbox', payload);

function after(iso: string, seconds: number): Date {
  return new Date(Date.parse(iso) + seconds * 1000);
}

const b64 = (s: string) => Buffer.from(s).toString('base64');

const ATTACHMENTS = {
  readonly: [{ name: 'attachments', source: { kind: 'private' } }],
};

/** Captures the wake lines' step names (lifecycle.ts logWake). */
function captureWakes(): Array<Record<string, number>> {
  const steps: Array<Record<string, number>> = [];
  setLifecycleLogger({
    info: (fields, msg) => {
      if (msg === 'sandbox.wake') {
        steps.push((fields as { steps: Record<string, number> }).steps);
      }
    },
  });
  return steps;
}

afterEach(() => {
  setLifecycleLogger(undefined);
  vi.restoreAllMocks();
});

/** Freeze by idleness through the scanner — the cold half a wake converges on. */
async function freeze(
  ctx: ReturnType<typeof testApp>,
  seconds = 1,
): Promise<void> {
  const { lastActiveAt } = (await rpc(ctx.app, '/listSandboxes')).json()
    .sandboxes[0];
  await scanOnce(
    ctx.db,
    ctx.executor,
    ctx.locks,
    after(lastActiveAt, seconds),
    ctx.archiver,
  );
}

describe('acquireSandbox mounts', () => {
  it('births the shell with the declaration, stores it, and reports every mount mounted', async () => {
    const { app, db, executor } = testApp();
    const res = await acquire(app, {
      name: 'alice',
      mounts: { ...ATTACHMENTS, sessions: true },
    });
    expect(res.statusCode).toBe(200);
    const { sandbox } = res.json();
    expect(sandbox.mounts).toEqual({
      readonly: [
        {
          name: 'attachments',
          target: '/mnt/l0/attachments',
          kind: 'private',
          state: 'mounted',
          stagedBytes: 0,
        },
      ],
      sessions: 'mounted',
    });
    expect(await executor.mountsOf(sandbox.id)).toEqual({
      declared: { ...ATTACHMENTS, sessions: true },
      targets: {
        '/mnt/l0/attachments': 'mounted',
        '/mnt/session/sessions': 'mounted',
      },
    });
    expect(JSON.parse(findByName(db, 'alice')?.mounts ?? 'null')).toEqual({
      ...ATTACHMENTS,
      sessions: true,
    });
  });

  it('P5: no declaration — NULL column, a shell born without one, an "absent" view', async () => {
    const { app, db, executor } = testApp();
    const { sandbox } = (await acquire(app, { name: 'alice' })).json();
    expect(findByName(db, 'alice')?.mounts).toBeNull();
    expect(await executor.mountsOf(sandbox.id)).toEqual({
      declared: null,
      targets: {},
    });
    expect(sandbox.mounts).toEqual({ readonly: [], sessions: 'absent' });
  });

  it('an empty declaration is no declaration: NULL, nothing passed to the shell', async () => {
    const { app, db, executor } = testApp();
    const { sandbox } = (
      await acquire(app, {
        name: 'alice',
        mounts: { readonly: [], sessions: false },
      })
    ).json();
    expect(findByName(db, 'alice')?.mounts).toBeNull();
    expect((await executor.mountsOf(sandbox.id))?.declared).toBeNull();
  });

  it.each([
    [
      'a name outside [a-z0-9-]',
      { readonly: [{ name: 'Bad/..', source: { kind: 'private' } }] },
    ],
    [
      'a name with a colon',
      { readonly: [{ name: 'a:b', source: { kind: 'private' } }] },
    ],
    [
      'a duplicate name',
      { readonly: [ATTACHMENTS.readonly[0], ATTACHMENTS.readonly[0]] },
    ],
    [
      'more than 8 readonly mounts',
      {
        readonly: Array.from({ length: 9 }, (_, i) => ({
          name: `m${i}`,
          source: { kind: 'private' },
        })),
      },
    ],
    [
      'an unknown source kind',
      { readonly: [{ name: 'a', source: { kind: 'host', path: '/etc' } }] },
    ],
    ['a non-boolean sessions', { sessions: 'yes' }],
  ])('a declaration with %s is a 400 and creates nothing', async (_, mounts) => {
    const { app, db } = testApp();
    const res = await acquire(app, { name: 'alice', mounts });
    expect(res.statusCode).toBe(400);
    expect(findByName(db, 'alice')).toBeUndefined();
  });

  it('a dataset mount is a 400 until datasets can be registered (stage 1b stub)', async () => {
    const { app, db } = testApp();
    const res = await acquire(app, {
      name: 'alice',
      mounts: {
        readonly: [
          { name: 'skills', source: { kind: 'dataset', dataset: 'skills-v1' } },
        ],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/unknown dataset 'skills-v1'/);
    expect(findByName(db, 'alice')).toBeUndefined();
  });

  it('an existing sandbox keeps its declaration — acquire is not an update verb', async () => {
    const { app, db } = testApp();
    await acquire(app, { name: 'alice', mounts: ATTACHMENTS });
    const second = (
      await acquire(app, { name: 'alice', mounts: { sessions: true } })
    ).json();
    expect(second.created).toBe(false);
    expect(second.sandbox.mounts.sessions).toBe('absent');
    expect(JSON.parse(findByName(db, 'alice')?.mounts ?? 'null')).toEqual(
      ATTACHMENTS,
    );
  });
});

describe('acquire with an invalid declaration on an EXISTING name (review r2 test hardening)', () => {
  it.each([
    [
      'an invalid mount name',
      { readonly: [{ name: 'Bad_Name', source: { kind: 'private' } }] },
    ],
    [
      'more readonly mounts than MOUNT_READONLY_MAX',
      {
        readonly: Array.from({ length: 9 }, (_, i) => ({
          name: `m${i}`,
          source: { kind: 'private' },
        })),
      },
    ],
    ['a non-object declaration', 'sessions'],
    [
      'an unknown dataset',
      {
        readonly: [
          { name: 'skills', source: { kind: 'dataset', dataset: 'skills-v1' } },
        ],
      },
    ],
  ])('%s is a 400 that neither wakes the frozen sandbox nor touches its ledger row', async (_, mounts) => {
    const ctx = testApp();
    const { app, db, executor } = ctx;
    const { sandbox } = (
      await acquire(app, {
        name: 'alice',
        policy: { freezeAfterSeconds: 1 },
        mounts: ATTACHMENTS,
      })
    ).json();
    await freeze(ctx);
    const before = findByName(db, 'alice');
    expect(before?.state).toBe('frozen');
    const wakes = captureWakes();
    const res = await acquire(app, { name: 'alice', mounts });
    expect(res.statusCode).toBe(400);
    expect(wakes).toEqual([]);
    expect(executor.stateOf(sandbox.id)).toBe('paused');
    expect(findByName(db, 'alice')).toEqual(before);
  });
});

describe('POST /updateMounts and the cold-wake convergence', () => {
  it('a pure ledger write; the next cold wake swaps the shell, a matching shell keeps the fast path', async () => {
    const ctx = testApp();
    const { app, db, executor } = ctx;
    const created = (
      await acquire(app, {
        name: 'alice',
        policy: { freezeAfterSeconds: 1 },
        mounts: ATTACHMENTS,
      })
    ).json();
    const id = created.sandbox.id;
    const before = findByName(db, 'alice');

    const res = await rpc(app, '/updateMounts', {
      name: 'alice',
      mounts: { ...ATTACHMENTS, sessions: true },
    });
    expect(res.statusCode).toBe(200);
    // Ledger only: state and idle clock untouched, the shell still the old one.
    expect(res.json().sandbox.state).toBe('active');
    expect(res.json().sandbox.lastActiveAt).toBe(before?.lastActiveAt);
    expect(res.json().sandbox.mounts.sessions).toBe('pending');
    expect((await executor.mountsOf(id))?.declared).toEqual(ATTACHMENTS);

    const wakes = captureWakes();
    await freeze(ctx);
    expect(executor.stateOf(id)).toBe('paused');
    const woken = (await acquire(app, { name: 'alice' })).json();
    expect(woken.sandbox.state).toBe('active');
    expect(executor.removedShells).toEqual([id]);
    expect((await executor.mountsOf(id))?.declared).toEqual({
      ...ATTACHMENTS,
      sessions: true,
    });
    expect(woken.sandbox.mounts.sessions).toBe('mounted');
    expect(Object.keys(wakes[0] ?? {})).toContain('mountsOf');

    // Unchanged declaration: the millisecond unpause path, no rebuild.
    await freeze(ctx);
    await acquire(app, { name: 'alice' });
    expect(executor.removedShells).toEqual([id]);
  });

  it('review F3: same declaration, a bind missing from the actual tuples — pending in the view, one rebuild at the next cold wake', async () => {
    const ctx = testApp();
    const { app, executor } = ctx;
    const { sandbox } = (
      await acquire(app, {
        name: 'alice',
        policy: { freezeAfterSeconds: 1 },
        mounts: ATTACHMENTS,
      })
    ).json();
    executor.dropMountBind(sandbox.id, '/mnt/l0/attachments');
    const seen = (await acquire(app, { name: 'alice' })).json();
    expect(seen.sandbox.mounts.readonly[0].state).toBe('pending');
    await freeze(ctx);
    const woken = (await acquire(app, { name: 'alice' })).json();
    expect(executor.removedShells).toEqual([sandbox.id]);
    expect(woken.sandbox.mounts.readonly[0].state).toBe('mounted');
    await freeze(ctx);
    await acquire(app, { name: 'alice' });
    expect(executor.removedShells).toEqual([sandbox.id]);
  });

  it('review F3: a safe skip reads skipped and never rebuilds; once usable it is realized exactly once', async () => {
    const ctx = testApp();
    const { app, executor } = ctx;
    const { sandbox } = (
      await acquire(app, {
        name: 'alice',
        policy: { freezeAfterSeconds: 1 },
        mounts: { sessions: true },
      })
    ).json();
    const key = `${sandbox.id}:/mnt/session/sessions`;
    executor.unusableMountSources.add(key);
    executor.dropMountBind(sandbox.id, '/mnt/session/sessions');
    for (let i = 0; i < 2; i++) {
      await freeze(ctx);
      const woken = (await acquire(app, { name: 'alice' })).json();
      expect(woken.sandbox.mounts.sessions).toBe('skipped');
    }
    expect(executor.removedShells).toEqual([]);
    executor.unusableMountSources.delete(key);
    await freeze(ctx);
    const woken = (await acquire(app, { name: 'alice' })).json();
    expect(woken.sandbox.mounts.sessions).toBe('mounted');
    expect(executor.removedShells).toEqual([sandbox.id]);
    await freeze(ctx);
    await acquire(app, { name: 'alice' });
    expect(executor.removedShells).toEqual([sandbox.id]);
  });

  it('review F3 part 2: a source the birth could not prepare reads skipped and never rebuilds while that persists; once preparable it is realized exactly once', async () => {
    const ctx = testApp();
    const { app, executor } = ctx;
    const { sandbox } = (
      await acquire(app, {
        name: 'alice',
        policy: { freezeAfterSeconds: 1 },
        mounts: ATTACHMENTS,
      })
    ).json();
    const key = `${sandbox.id}:/mnt/session/sessions`;
    executor.unpreparableMountSources.add(key);
    await rpc(app, '/updateMounts', {
      name: 'alice',
      mounts: { ...ATTACHMENTS, sessions: true },
    });
    await freeze(ctx);
    const swapped = (await acquire(app, { name: 'alice' })).json();
    expect(executor.removedShells).toEqual([sandbox.id]);
    expect(swapped.sandbox.mounts.sessions).toBe('skipped');
    for (let i = 0; i < 3; i++) {
      await freeze(ctx);
      const woken = (await acquire(app, { name: 'alice' })).json();
      expect(woken.sandbox.mounts.sessions).toBe('skipped');
    }
    expect(executor.removedShells).toEqual([sandbox.id]);
    executor.unpreparableMountSources.delete(key);
    await freeze(ctx);
    const woken = (await acquire(app, { name: 'alice' })).json();
    expect(woken.sandbox.mounts.sessions).toBe('mounted');
    expect(executor.removedShells).toEqual([sandbox.id, sandbox.id]);
    await freeze(ctx);
    await acquire(app, { name: 'alice' });
    expect(executor.removedShells).toEqual([sandbox.id, sandbox.id]);
  });

  it('P5: a never-declared sandbox wakes without asking the shell about mounts', async () => {
    const ctx = testApp();
    await acquire(ctx.app, {
      name: 'alice',
      policy: { freezeAfterSeconds: 1 },
    });
    const wakes = captureWakes();
    await freeze(ctx);
    await acquire(ctx.app, { name: 'alice' });
    expect(wakes).toHaveLength(1);
    expect(Object.keys(wakes[0] ?? {}).sort()).toEqual([
      'imageOf',
      'limitsOf',
      'unfreeze',
    ]);
    expect(ctx.executor.removedShells).toEqual([]);
  });

  it('clearing a declaration stores "{}" so the next wake swaps the declared binds away', async () => {
    const ctx = testApp();
    const { app, db, executor } = ctx;
    const { sandbox } = (
      await acquire(app, {
        name: 'alice',
        policy: { freezeAfterSeconds: 1 },
        mounts: ATTACHMENTS,
      })
    ).json();
    await rpc(app, '/updateMounts', { name: 'alice', mounts: null });
    expect(findByName(db, 'alice')?.mounts).toBe('{}');
    await freeze(ctx);
    const woken = (await acquire(app, { name: 'alice' })).json();
    expect(executor.removedShells).toEqual([sandbox.id]);
    expect((await executor.mountsOf(sandbox.id))?.declared).toBeNull();
    expect(woken.sandbox.mounts).toEqual({ readonly: [], sessions: 'absent' });
  });

  it('a no-op update writes nothing; null on a never-declared row stays NULL', async () => {
    const { app, db } = testApp();
    await acquire(app, { name: 'alice', mounts: ATTACHMENTS });
    await acquire(app, { name: 'bob' });
    const alice = findByName(db, 'alice');
    expect(
      (await rpc(app, '/updateMounts', { name: 'alice', mounts: ATTACHMENTS }))
        .statusCode,
    ).toBe(200);
    expect(findByName(db, 'alice')).toEqual(alice);
    await rpc(app, '/updateMounts', { name: 'bob', mounts: null });
    expect(findByName(db, 'bob')?.mounts).toBeNull();
  });

  it('answers 404 for an unknown key, 400 for an unknown dataset', async () => {
    const { app } = testApp();
    expect(
      (await rpc(app, '/updateMounts', { name: 'ghost', mounts: ATTACHMENTS }))
        .statusCode,
    ).toBe(404);
    await acquire(app, { name: 'alice' });
    const res = await rpc(app, '/updateMounts', {
      name: 'alice',
      mounts: {
        readonly: [{ name: 'x', source: { kind: 'dataset', dataset: 'nope' } }],
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rebuildSandbox is the "now" door: the declaration applies immediately', async () => {
    const { app, executor } = testApp();
    const { sandbox } = (await acquire(app, { name: 'alice' })).json();
    await rpc(app, '/updateMounts', {
      name: 'alice',
      mounts: { sessions: true },
    });
    expect(
      (await rpc(app, '/rebuildSandbox', { name: 'alice' })).statusCode,
    ).toBe(200);
    // rebuild drops the shell; the next use builds it from the row.
    await acquire(app, { name: 'alice' });
    expect((await executor.mountsOf(sandbox.id))?.declared).toEqual({
      sessions: true,
    });
  });

  it('the restore path births the shell with the declaration too', async () => {
    const ctx = testApp(new FakeExecutor(), true);
    const { app, executor } = ctx;
    const { sandbox } = (
      await acquire(app, {
        name: 'alice',
        policy: {
          freezeAfterSeconds: 1,
          stopAfterSeconds: 2,
          archiveAfterSeconds: 3,
        },
        mounts: ATTACHMENTS,
      })
    ).json();
    await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: [{ path: 'a.txt', contentBase64: b64('cached') }],
    });
    await freeze(ctx, 1);
    await freeze(ctx, 2);
    await freeze(ctx, 3);
    expect((await rpc(app, '/listSandboxes')).json().sandboxes[0].state).toBe(
      'archived',
    );
    // Cache semantics (design §2.1): private sources do not ride the archive.
    expect(
      executor.mountFileOf(sandbox.id, 'attachments', 'a.txt'),
    ).toBeUndefined();
    const deadline = Date.now() + 5_000;
    let body = (await acquire(app, { name: 'alice' })).json();
    while (body.status !== 'ready' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
      body = (await acquire(app, { name: 'alice' })).json();
    }
    expect(body.status).toBe('ready');
    expect((await executor.mountsOf(sandbox.id))?.declared).toEqual(
      ATTACHMENTS,
    );
    // Review decision ⑦: mounted, yet empty — the read-side signal that
    // the cache must be staged again.
    expect(body.sandbox.mounts.readonly[0]).toMatchObject({
      state: 'mounted',
      stagedBytes: 0,
    });
  });

  it("review decision ⑦: acquire reports each private source's staged bytes; no read for a row without a private mount", async () => {
    const executor = new FakeExecutor();
    const { app } = testApp(executor);
    const two = {
      readonly: [
        { name: 'attachments', source: { kind: 'private' } },
        { name: 'refs', source: { kind: 'private' } },
      ],
    };
    await acquire(app, { name: 'alice', mounts: two });
    await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'refs',
      files: [{ path: 'r.md', contentBase64: b64('12345') }],
    });
    const again = (await acquire(app, { name: 'alice' })).json();
    expect(
      again.sandbox.mounts.readonly.map(
        (m: { name: string; stagedBytes: number }) => [m.name, m.stagedBytes],
      ),
    ).toEqual([
      ['attachments', 0],
      ['refs', 5],
    ]);
    // Only private entries carry it; an unreadable chain drops the field,
    // never the acquire.
    let reads = 0;
    const real = executor.stagedBytesOf.bind(executor);
    executor.stagedBytesOf = async (id) => {
      reads++;
      return real(id);
    };
    await acquire(app, { name: 'bob', mounts: { sessions: true } });
    await acquire(app, { name: 'carol' });
    expect(reads).toBe(0);
    executor.stagedBytesOf = async () => {
      throw new Error('chain refused');
    };
    const unreadable = await acquire(app, { name: 'alice' });
    expect(unreadable.statusCode).toBe(200);
    expect(unreadable.json().sandbox.mounts.readonly[1]).toEqual({
      name: 'refs',
      target: '/mnt/l0/refs',
      kind: 'private',
      state: 'mounted',
    });
  });
});

describe('POST /stageMountFiles', () => {
  it('stages host-side without waking or touching, and answers the in-sandbox paths', async () => {
    const ctx = testApp();
    const { app, db, executor } = ctx;
    const { sandbox } = (
      await acquire(app, {
        name: 'alice',
        policy: { freezeAfterSeconds: 1 },
        mounts: ATTACHMENTS,
      })
    ).json();
    await freeze(ctx);
    const before = findByName(db, 'alice');
    const res = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: [
        { path: 'report.pdf', contentBase64: b64('pdf bytes') },
        { path: 'nested/dir/notes.md', contentBase64: b64('# hi') },
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      files: [
        { path: '/mnt/l0/attachments/report.pdf' },
        { path: '/mnt/l0/attachments/nested/dir/notes.md' },
      ],
      stagedBytes: 13,
    });
    // Never a wake, never activity.
    expect(executor.stateOf(sandbox.id)).toBe('paused');
    expect(findByName(db, 'alice')).toEqual(before);
    expect(
      executor
        .mountFileOf(sandbox.id, 'attachments', 'nested/dir/notes.md')
        ?.toString(),
    ).toBe('# hi');
  });

  it('refuses a mount the sandbox does not declare as private read-only (400) and an unknown key (404)', async () => {
    const { app } = testApp();
    await acquire(app, { name: 'alice', mounts: { sessions: true } });
    const files = [{ path: 'a', contentBase64: b64('x') }];
    expect(
      (
        await rpc(app, '/stageMountFiles', {
          name: 'alice',
          mount: 'attachments',
          files,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await rpc(app, '/stageMountFiles', {
          name: 'ghost',
          mount: 'attachments',
          files,
        })
      ).statusCode,
    ).toBe(404);
  });

  it.each([
    ['an absolute path', '/etc/passwd'],
    ['a dot-dot segment', 'a/../../b'],
    ['an empty segment', 'a//b'],
  ])('refuses %s with a 400', async (_, p) => {
    const { app } = testApp();
    await acquire(app, { name: 'alice', mounts: ATTACHMENTS });
    const res = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: [{ path: p, contentBase64: b64('x') }],
    });
    expect(res.statusCode).toBe(400);
  });

  it('a path running through a staged file is a 400 conflict; the quota is a 413', async () => {
    const executor = new FakeExecutor();
    const { app } = testApp(executor);
    const { sandbox } = (
      await acquire(app, { name: 'alice', mounts: ATTACHMENTS })
    ).json();
    await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: [{ path: 'a', contentBase64: b64('x') }],
    });
    const conflict = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: [{ path: 'a/b', contentBase64: b64('x') }],
    });
    expect(conflict.statusCode).toBe(400);
    executor.mountQuotaBytes = 4;
    const quota = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: [{ path: 'big', contentBase64: b64('12345') }],
    });
    expect(quota.statusCode).toBe(413);
    expect(
      executor.mountFileOf(sandbox.id, 'attachments', 'big'),
    ).toBeUndefined();
  });

  it.each([
    ['a path given twice (review F7)', ['a', 'b', 'a']],
    ['a path running through another of the batch (review F7)', ['x', 'x/y']],
    ['a segment past 255 bytes (review F5)', ['n'.repeat(256)]],
    [
      'a multibyte path past 4095 UTF-8 bytes though under 4096 JS characters (review F5, r3)',
      [Array.from({ length: 23 }, () => '€'.repeat(60)).join('/')],
    ],
    [
      'more than MOUNT_STAGE_MAX_FILES files (review F6)',
      Array.from({ length: 1025 }, (_, i) => `f${i}`),
    ],
  ])('refuses %s with a 400, nothing staged', async (_, paths) => {
    const { app, executor } = testApp();
    const { sandbox } = (
      await acquire(app, { name: 'alice', mounts: ATTACHMENTS })
    ).json();
    const res = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: paths.map((p) => ({ path: p, contentBase64: b64('x') })),
    });
    expect(res.statusCode).toBe(400);
    for (const p of paths) {
      expect(
        executor.mountFileOf(sandbox.id, 'attachments', p),
      ).toBeUndefined();
    }
  });

  it('review F5 part 2: a publish failure is a 500 naming what was and was not published', async () => {
    const { app, executor } = testApp();
    await acquire(app, { name: 'alice', mounts: ATTACHMENTS });
    vi.spyOn(executor, 'stageMountFiles').mockRejectedValueOnce(
      new MountPublishError(
        'mount attachments: publishing failed after 1 of 2 files (EIO); each file holds its old or its new bytes, every unpublished temp is removed — retry the batch',
        ['a'],
        ['b'],
      ),
    );
    const res = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: ['a', 'b'].map((p) => ({ path: p, contentBase64: b64(p) })),
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().message).toMatch(/after 1 of 2 files.*retry the batch/);
    // r4: the body lists them, path by path as the request gave them.
    expect(res.json().published).toEqual(['a']);
    expect(res.json().unpublished).toEqual(['b']);
  });

  it('r6: a directory fsync failing after every rename is a 500 with nothing unpublished — no subset exists to stage (an empty batch is a 400); the batch whole is the retry', async () => {
    const { app, executor } = testApp();
    await acquire(app, { name: 'alice', mounts: ATTACHMENTS });
    vi.spyOn(executor, 'stageMountFiles').mockRejectedValueOnce(
      new MountPublishError(
        'mount attachments: all 2 files published, but making them durable failed (EIO) — retry the batch whole (nothing is rewritten; its directories are synced again); nothing is unpublished, so there is no subset to stage',
        ['a', 'b'],
        [],
      ),
    );
    const files = ['a', 'b'].map((p) => ({ path: p, contentBase64: b64(p) }));
    const res = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files,
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      message: expect.stringMatching(/retry the batch whole/),
      published: ['a', 'b'],
      unpublished: [],
    });
    const subset = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: [],
    });
    expect(subset.statusCode).toBe(400);
    const whole = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files,
    });
    expect(whole.statusCode).toBe(200);
  });

  it('r4 F5 part 2: any other 5xx keeps the message-only body', async () => {
    const { app, executor } = testApp();
    await acquire(app, { name: 'alice', mounts: ATTACHMENTS });
    vi.spyOn(executor, 'stageMountFiles').mockRejectedValueOnce(
      new Error('disk exploded'),
    );
    const res = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: [{ path: 'a', contentBase64: b64('a') }],
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ message: 'disk exploded' });
  });

  it('r4 F5 part 2: the batch retried whole costs nothing for the files it already published — the fake mirrors it', async () => {
    const executor = new FakeExecutor();
    executor.mountQuotaBytes = 2;
    const { app } = testApp(executor);
    await acquire(app, { name: 'alice', mounts: ATTACHMENTS });
    const files = ['a', 'b'].map((p) => ({ path: p, contentBase64: b64(p) }));
    const first = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files,
    });
    expect(first.statusCode).toBe(200);
    // The same batch again: 2 held, nothing incoming.
    const again = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files,
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().stagedBytes).toBe(2);
  });

  it('review F5: names that merely start with dots, and a 255-byte segment, stage with a 200 — schema and daemon apply one rule', async () => {
    const { app, executor } = testApp();
    const { sandbox } = (
      await acquire(app, { name: 'alice', mounts: ATTACHMENTS })
    ).json();
    const paths = ['..notes', '...', '.hidden/..x', 'n'.repeat(255)];
    const res = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: paths.map((p) => ({ path: p, contentBase64: b64('x') })),
    });
    expect(res.statusCode).toBe(200);
    // The answer is one published path per input (review F7).
    expect(res.json().files).toEqual(
      paths.map((p) => ({ path: `/mnt/l0/attachments/${p}` })),
    );
    for (const p of paths) {
      expect(
        executor.mountFileOf(sandbox.id, 'attachments', p)?.toString(),
      ).toBe('x');
    }
  });

  it('review F5 part 2 (r5): a segment spelled like a staging temp is reserved — a 400, nothing staged; a near miss is an ordinary name', async () => {
    const { app, executor } = testApp();
    const { sandbox } = (
      await acquire(app, { name: 'alice', mounts: ATTACHMENTS })
    ).json();
    for (const p of [
      '.stage-0123456789abcdef.tmp',
      'd/.stage-fedcba9876543210.tmp/x',
    ]) {
      const res = await rpc(app, '/stageMountFiles', {
        name: 'alice',
        mount: 'attachments',
        files: [{ path: p, contentBase64: b64('x') }],
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/staging temp/);
    }
    const near = ['.stage-0123456789ABCDEF.tmp', '.stage-0123.tmp'];
    const ok = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: near.map((p) => ({ path: p, contentBase64: b64('x') })),
    });
    expect(ok.statusCode).toBe(200);
    expect(
      executor.mountFileOf(sandbox.id, 'attachments', near[0] as string),
    ).toBeDefined();
  });

  it('review F6: an overwrite is a 413 when old and new together pass the quota; MOUNT_STAGE_MAX_FILES files are accepted', async () => {
    const executor = new FakeExecutor();
    const { app } = testApp(executor);
    const { sandbox } = (
      await acquire(app, { name: 'alice', mounts: ATTACHMENTS })
    ).json();
    executor.mountQuotaBytes = 10;
    const stage = (content: string) =>
      rpc(app, '/stageMountFiles', {
        name: 'alice',
        mount: 'attachments',
        files: [{ path: 'a', contentBase64: b64(content) }],
      });
    expect((await stage('123456')).statusCode).toBe(200);
    expect((await stage('654321')).statusCode).toBe(413);
    expect(
      executor.mountFileOf(sandbox.id, 'attachments', 'a')?.toString(),
    ).toBe('123456');
    expect((await stage('1234')).json().stagedBytes).toBe(4);
    executor.mountQuotaBytes = 1 << 20;
    const many = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: Array.from({ length: 1024 }, (_, i) => ({
        path: `many/f${i}`,
        contentBase64: '',
      })),
    });
    expect(many.statusCode).toBe(200);
    executor.mountMaxEntries = 1030;
    const entries = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: Array.from({ length: 10 }, (_, i) => ({
        path: `more/f${i}`,
        contentBase64: '',
      })),
    });
    expect(entries.statusCode).toBe(413);
  });

  it('destroy takes the private sources with the disk', async () => {
    const { app, executor } = testApp();
    const { sandbox } = (
      await acquire(app, { name: 'alice', mounts: ATTACHMENTS })
    ).json();
    await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: 'attachments',
      files: [{ path: 'a', contentBase64: b64('x') }],
    });
    expect(
      (await rpc(app, '/destroySandbox', { name: 'alice' })).statusCode,
    ).toBe(200);
    expect(
      executor.mountFileOf(sandbox.id, 'attachments', 'a'),
    ).toBeUndefined();
  });
});

describe('declaration shapes, pinned (review test reinforcement)', () => {
  const longest = 'a'.repeat(32);
  const ILLEGAL: Array<[string, unknown]> = [
    [
      'a 33-character name',
      { readonly: [{ name: 'a'.repeat(33), source: { kind: 'private' } }] },
    ],
    [
      'a name starting with a dash',
      { readonly: [{ name: '-a', source: { kind: 'private' } }] },
    ],
    [
      'a dataset name starting with a dot',
      { readonly: [{ name: 'a', source: { kind: 'dataset', dataset: '.x' } }] },
    ],
    [
      'a dataset name with a slash',
      {
        readonly: [{ name: 'a', source: { kind: 'dataset', dataset: 'a/b' } }],
      },
    ],
    [
      'a 65-character dataset name',
      {
        readonly: [
          { name: 'a', source: { kind: 'dataset', dataset: 'd'.repeat(65) } },
        ],
      },
    ],
    [
      'a dataset source without its name',
      { readonly: [{ name: 'a', source: { kind: 'dataset' } }] },
    ],
    ['a string declaration', 'private'],
    ['an array declaration', [{ name: 'a', source: { kind: 'private' } }]],
    ['a number declaration', 5],
    ['a non-array readonly', { readonly: { name: 'a' } }],
    ['a readonly entry that is a string', { readonly: ['a'] }],
    [
      'a source given as a string',
      { readonly: [{ name: 'a', source: 'private' }] },
    ],
    ['a null source', { readonly: [{ name: 'a', source: null }] }],
    ['a source without a kind', { readonly: [{ name: 'a', source: {} }] }],
    ['an entry without a source', { readonly: [{ name: 'a' }] }],
    [
      'an entry without a name',
      { readonly: [{ source: { kind: 'private' } }] },
    ],
  ];

  it.each(
    ILLEGAL,
  )('acquire with %s is a 400 that creates nothing', async (_, mounts) => {
    const { app, db } = testApp();
    const res = await acquire(app, { name: 'alice', mounts });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).not.toMatch(/unknown dataset/);
    expect(findByName(db, 'alice')).toBeUndefined();
  });

  it.each(
    ILLEGAL,
  )('updateMounts with %s on an existing name is a 400 that leaves the ledger as it was', async (_, mounts) => {
    const { app, db } = testApp();
    await acquire(app, { name: 'alice', mounts: ATTACHMENTS });
    const before = findByName(db, 'alice');
    const res = await rpc(app, '/updateMounts', { name: 'alice', mounts });
    expect(res.statusCode).toBe(400);
    expect(findByName(db, 'alice')).toEqual(before);
  });

  it('an unknown dataset on an existing name is a 400 that leaves the ledger as it was', async () => {
    const { app, db } = testApp();
    await acquire(app, { name: 'alice', mounts: ATTACHMENTS });
    const before = findByName(db, 'alice');
    const res = await rpc(app, '/updateMounts', {
      name: 'alice',
      mounts: {
        readonly: [
          { name: 'skills', source: { kind: 'dataset', dataset: 'skills-v1' } },
        ],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/unknown dataset 'skills-v1'/);
    expect(findByName(db, 'alice')).toEqual(before);
  });

  it('a 32-character name is the longest accepted — born, mounted and stageable', async () => {
    const { app, executor } = testApp();
    const res = await acquire(app, {
      name: 'alice',
      mounts: { readonly: [{ name: longest, source: { kind: 'private' } }] },
    });
    expect(res.statusCode).toBe(200);
    const { sandbox } = res.json();
    expect(sandbox.mounts.readonly[0]).toMatchObject({
      name: longest,
      target: `/mnt/l0/${longest}`,
      state: 'mounted',
    });
    const staged = await rpc(app, '/stageMountFiles', {
      name: 'alice',
      mount: longest,
      files: [{ path: 'a', contentBase64: b64('x') }],
    });
    expect(staged.statusCode).toBe(200);
    expect(executor.mountFileOf(sandbox.id, longest, 'a')?.toString()).toBe(
      'x',
    );
  });

  it('strip semantics: unknown keys (a mode, a host path) are dropped — the ledger and the shell get the clean declaration', async () => {
    const { app, db, executor } = testApp();
    const res = await acquire(app, {
      name: 'alice',
      mounts: {
        readonly: [
          {
            name: 'attachments',
            mode: 'rw',
            hostPath: '/etc',
            source: { kind: 'private', path: '/etc', mode: 'rw' },
          },
        ],
        sessions: true,
        source: '/',
      },
    });
    expect(res.statusCode).toBe(200);
    const clean = { ...ATTACHMENTS, sessions: true };
    expect(JSON.parse(findByName(db, 'alice')?.mounts ?? 'null')).toEqual(
      clean,
    );
    expect((await executor.mountsOf(res.json().sandbox.id))?.declared).toEqual(
      clean,
    );
  });
});
