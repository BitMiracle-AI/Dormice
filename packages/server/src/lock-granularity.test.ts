import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { migrateDb, openDb } from './db/db';
import { findById, findByName } from './db/ledger';
import { getOrCreateSigningSecret } from './db/secrets';
import { mintEnvdToken } from './e2b/protocol';
import type { FileToWrite } from './executor/executor';
import { FakeExecutor } from './executor/fake';
import { KeyedQueue } from './keyed-queue';
import { freezeSandbox } from './lifecycle';
import { configureNode } from './testing';

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));
const TOKEN = 'test-token-test-token-test-token';
const authed = { authorization: `Bearer ${TOKEN}` };
const apiKey = { 'x-api-key': `e2b_${TOKEN}` };

/**
 * #20: the per-name slot is split by mode. I/O on an awake sandbox holds it
 * shared — side by side with other I/O, colliding only on paths — while
 * every lifecycle verb still holds it alone. These are the interleavings
 * the split must get right, driven through HTTP against the fake executor
 * with executor calls held open on gates.
 */

interface LockLine {
  msg: string | undefined;
  label: unknown;
  mode: unknown;
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** An executor whose chosen calls park until the test opens their gate. */
class GatedExecutor extends FakeExecutor {
  readonly events: string[] = [];
  writeGate: Promise<void> | undefined;
  destroyGate: Promise<void> | undefined;
  unfreezeGate: Promise<void> | undefined;
  /** Resolves when a writeFiles call reaches the gate. */
  writeEntered = gate();
  destroyEntered = gate();
  unfreezeEntered = gate();
  /** One-shot: the next exitOf parks here (then the gate clears itself). */
  exitGate: Promise<void> | undefined;
  exitEntered = gate();

  override async writeFiles(
    sandboxId: string,
    files: FileToWrite[],
  ): Promise<void> {
    // The alias guard refuses before anything is touched, as the real
    // script's pre-pass does: a refused attempt leaves no event.
    for (const file of files) this.pathOf(sandboxId, file.path);
    const tag = files.map((f) => f.content.toString()).join(',');
    this.events.push(`write:start:${tag}`);
    this.writeEntered.open();
    if (this.writeGate) await this.writeGate;
    await super.writeFiles(sandboxId, files);
    this.events.push(`write:end:${tag}`);
  }

  override async readFile(sandboxId: string, path: string): Promise<Buffer> {
    this.pathOf(sandboxId, path);
    this.events.push('read');
    return super.readFile(sandboxId, path);
  }

  override async destroy(sandboxId: string): Promise<void> {
    this.events.push('destroy:start');
    this.destroyEntered.open();
    if (this.destroyGate) await this.destroyGate;
    await super.destroy(sandboxId);
    this.events.push('destroy:end');
  }

  override async exitOf(sandboxId: string): ReturnType<FakeExecutor['exitOf']> {
    const parked = this.exitGate;
    if (parked) {
      this.exitGate = undefined;
      this.exitEntered.open();
      await parked;
    }
    return super.exitOf(sandboxId);
  }

  override async unfreeze(sandboxId: string): Promise<void> {
    this.events.push('unfreeze:start');
    this.unfreezeEntered.open();
    if (this.unfreezeGate) await this.unfreezeGate;
    await super.unfreeze(sandboxId);
    this.events.push('unfreeze:end');
  }
}

async function testApp() {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  const config = loadConfig({
    DORMICE_DB_PATH: ':memory:',
    DORMICE_NODE_ID: 'node-test',
    DORMICE_API_TOKEN: TOKEN,
  });
  configureNode(db, {});
  const lines: LockLine[] = [];
  const record = (obj: object, msg?: string) => {
    const o = obj as Record<string, unknown>;
    lines.push({ msg, label: o.label, mode: o.mode });
  };
  const locks = new KeyedQueue({ log: { info: record, warn: record } });
  const executor = new GatedExecutor();
  const app = buildApp({ config, db, executor, locks, logger: false });
  return { app, db, locks, executor, lines };
}

type T = Awaited<ReturnType<typeof testApp>>;

async function acquire(t: T, name: string): Promise<string> {
  const res = await t.app.inject({
    method: 'POST',
    url: '/acquireSandbox',
    headers: authed,
    payload: { name },
  });
  expect(res.statusCode).toBe(200);
  return (res.json() as { sandbox: { id: string } }).sandbox.id;
}

function post(t: T, url: string, payload: object) {
  return t.app.inject({ method: 'POST', url, headers: authed, payload });
}

const b64 = (s: string) => Buffer.from(s).toString('base64');

/** Lets granted waiters and inject round-trips make progress. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('lock granularity over HTTP (#20)', () => {
  it('Case#26: a readFile and an exec are served while a writeFiles holds its sandbox', async () => {
    const t = await testApp();
    const name = 'lg-case26';
    await acquire(t, name);
    await post(t, '/writeFiles', {
      name,
      files: [{ path: 'other.txt', contentBase64: b64('before') }],
    });

    const held = gate();
    t.executor.writeGate = held.opened;
    t.executor.writeEntered = gate();
    const write = post(t, '/writeFiles', {
      name,
      files: [{ path: 'big.txt', contentBase64: b64('long') }],
    });
    await t.executor.writeEntered.opened;

    // Neither waits for the write: different path, and exec touches none.
    const read = await post(t, '/readFile', { name, path: 'other.txt' });
    expect(read.statusCode).toBe(200);
    expect(Buffer.from(read.json().contentBase64, 'base64').toString()).toBe(
      'before',
    );
    const exec = await post(t, '/execCommand', { name, command: 'true' });
    expect(exec.statusCode).toBe(200);
    expect(t.executor.events).not.toContain('write:end:long');

    held.open();
    expect((await write).statusCode).toBe(200);
    // Shared holds on the journal: acquire/run pairs carry mode: shared.
    expect(
      t.lines.filter((l) => l.label === 'readFile' && l.mode === 'shared'),
    ).toHaveLength(2);
  });

  it('two writes to one path still land in arrival order', async () => {
    const t = await testApp();
    const name = 'lg-same-path';
    await acquire(t, name);
    const held = gate();
    t.executor.writeGate = held.opened;
    const first = post(t, '/writeFile', {
      name,
      path: 'same.txt',
      contentBase64: b64('first'),
    });
    await t.executor.writeEntered.opened;
    const second = post(t, '/writeFile', {
      name,
      path: '/home/user/same.txt',
      contentBase64: b64('second'),
    });
    await settle();
    // The second never started while the first holds the path.
    expect(t.executor.events).toEqual(['write:start:first']);
    held.open();
    await Promise.all([first, second]);
    expect(t.executor.events).toEqual([
      'write:start:first',
      'write:end:first',
      'write:start:second',
      'write:end:second',
    ]);
    const read = await post(t, '/readFile', { name, path: 'same.txt' });
    expect(Buffer.from(read.json().contentBase64, 'base64').toString()).toBe(
      'second',
    );
  });

  it('destroy during writeFiles: destroy waits, the write completes untorn', async () => {
    const t = await testApp();
    const name = 'lg-destroy-mid-write';
    const id = await acquire(t, name);
    const held = gate();
    t.executor.writeGate = held.opened;
    const write = post(t, '/writeFiles', {
      name,
      files: [{ path: 'a.txt', contentBase64: b64('payload') }],
    });
    await t.executor.writeEntered.opened;
    const destroy = post(t, '/destroySandbox', { name });
    await settle();
    // The container is not removed under the in-flight write.
    expect(t.executor.events).not.toContain('destroy:start');
    expect(findById(t.db, id)).toBeDefined();

    held.open();
    expect((await write).statusCode).toBe(200);
    expect((await destroy).json()).toMatchObject({ destroyed: true });
    expect(t.executor.events).toEqual([
      'write:start:payload',
      'write:end:payload',
      'destroy:start',
      'destroy:end',
    ]);
    expect(findByName(t.db, name)).toBeUndefined();
  });

  it('writeFiles during destroy: the write waits, then answers 404 and never runs', async () => {
    const t = await testApp();
    const name = 'lg-write-mid-destroy';
    await acquire(t, name);
    const held = gate();
    t.executor.destroyGate = held.opened;
    const destroy = post(t, '/destroySandbox', { name });
    await t.executor.destroyEntered.opened;
    const write = post(t, '/writeFiles', {
      name,
      files: [{ path: 'a.txt', contentBase64: b64('late') }],
    });
    await settle();
    held.open();
    expect((await destroy).json()).toMatchObject({ destroyed: true });
    expect((await write).statusCode).toBe(404);
    expect(t.executor.events.some((e) => e.startsWith('write:'))).toBe(false);
  });

  it('a shared stream of reads never starves a queued destroy', async () => {
    const t = await testApp();
    const name = 'lg-no-starve';
    await acquire(t, name);
    const held = gate();
    t.executor.writeGate = held.opened;
    const write = post(t, '/writeFiles', {
      name,
      files: [{ path: 'a.txt', contentBase64: b64('w') }],
    });
    await t.executor.writeEntered.opened;
    const destroy = post(t, '/destroySandbox', { name });
    await settle();
    // Compatible with the write, but the destroy is ahead in line.
    const read = post(t, '/readFile', { name, path: 'a.txt' });
    await settle();
    expect(t.executor.events).not.toContain('read');
    held.open();
    await write;
    expect((await destroy).json()).toMatchObject({ destroyed: true });
    expect((await read).statusCode).toBe(404);
  });

  it('readFile during a waking acquire: waits for the wake, then reads the awake sandbox', async () => {
    const t = await testApp();
    const name = 'lg-read-mid-acquire';
    const id = await acquire(t, name);
    await post(t, '/writeFile', {
      name,
      path: 'f.txt',
      contentBase64: b64('kept'),
    });
    await freezeSandbox(t.db, t.executor, id);
    const held = gate();
    t.executor.unfreezeGate = held.opened;
    const waking = post(t, '/acquireSandbox', { name });
    await t.executor.unfreezeEntered.opened;
    const read = post(t, '/readFile', { name, path: 'f.txt' });
    await settle();
    expect(t.executor.events).not.toContain('read');
    held.open();
    expect((await waking).statusCode).toBe(200);
    const res = await read;
    expect(res.statusCode).toBe(200);
    expect(Buffer.from(res.json().contentBase64, 'base64').toString()).toBe(
      'kept',
    );
    expect(t.executor.events).toEqual([
      'write:start:kept',
      'write:end:kept',
      'unfreeze:start',
      'unfreeze:end',
      'read',
    ]);
    expect(findById(t.db, id)?.state).toBe('active');
  });

  it('a cold sandbox escalates: the shared probe steps aside, the wake runs exclusive', async () => {
    const t = await testApp();
    const name = 'lg-escalate';
    const id = await acquire(t, name);
    await freezeSandbox(t.db, t.executor, id);
    t.lines.length = 0;
    const res = await post(t, '/readFile', { name, path: 'missing.txt' });
    expect(res.statusCode).toBe(404);
    expect(findById(t.db, id)?.state).toBe('active');
    expect(
      t.lines
        .filter((l) => l.label === 'readFile' && l.msg !== 'locks.wait')
        .map((l) => [l.msg, l.mode]),
    ).toEqual([
      ['locks.acquire', 'shared'],
      ['locks.run', 'shared'],
      ['locks.acquire', undefined],
      ['locks.run', undefined],
    ]);
  });

  it('a container that died on its own escalates too: the death is recorded, the read is served', async () => {
    const t = await testApp();
    const name = 'lg-dead-shell';
    const id = await acquire(t, name);
    await post(t, '/writeFile', {
      name,
      path: 'f.txt',
      contentBase64: b64('survives'),
    });
    t.executor.crashContainer(id, {
      exitCode: 137,
      oomKilled: true,
    } as Parameters<FakeExecutor['crashContainer']>[1]);
    const res = await post(t, '/readFile', { name, path: 'f.txt' });
    expect(res.statusCode).toBe(200);
    expect(Buffer.from(res.json().contentBase64, 'base64').toString()).toBe(
      'survives',
    );
    expect(findById(t.db, id)?.state).toBe('active');
  });

  it('envd filesystem RPCs share the slot with native file I/O on other paths', async () => {
    const t = await testApp();
    const created = await t.app.inject({
      method: 'POST',
      url: '/e2b/api/sandboxes',
      headers: apiKey,
      payload: { timeout: 3600 },
    });
    const { sandboxID } = created.json() as { sandboxID: string };
    const name = findById(t.db, sandboxID)?.name;
    if (name === undefined) throw new Error('no sandbox row');
    const headers = {
      'e2b-sandbox-id': sandboxID,
      'x-access-token': mintEnvdToken(
        getOrCreateSigningSecret(t.db),
        sandboxID,
      ),
    };

    const held = gate();
    t.executor.writeGate = held.opened;
    const write = post(t, '/writeFiles', {
      name,
      files: [{ path: '/home/user/work/a.txt', contentBase64: b64('w') }],
    });
    await t.executor.writeEntered.opened;

    const stat = await t.app.inject({
      method: 'POST',
      url: '/e2b/envd/filesystem.Filesystem/Stat',
      headers,
      payload: { path: '/tmp' },
    });
    expect(stat.statusCode).toBe(200);

    // An ancestor of the in-flight write collides: it waits for it.
    let removed = false;
    const remove = t.app
      .inject({
        method: 'POST',
        url: '/e2b/envd/filesystem.Filesystem/Remove',
        headers,
        payload: { path: '/home/user/work' },
      })
      .then((res) => {
        removed = true;
        return res;
      });
    await settle();
    expect(removed).toBe(false);
    held.open();
    expect((await write).statusCode).toBe(200);
    expect((await remove).statusCode).toBe(200);
  });

  it('slow-path escalation keeps arrival order: a later same-path write queued behind an acquire never lands first (#20 r2)', async () => {
    // The review's reorder, through HTTP. Write A's shared probe is in
    // flight on a container that died on its own (so A must escalate) when
    // an acquire X and then a same-path write B queue up. Releasing the
    // shared slot and re-queueing would run X, then B (the sandbox is awake
    // again, so B's probe passes) and then A, leaving A's older content on
    // disk. The hand-over keeps A's place: A, X, B.
    const t = await testApp();
    const name = 'lg-escalate-order';
    const id = await acquire(t, name);
    t.executor.crashContainer(id, {
      exitCode: 137,
      oomKilled: true,
    } as Parameters<FakeExecutor['crashContainer']>[1]);
    const probe = gate();
    t.executor.exitGate = probe.opened;
    const first = post(t, '/writeFile', {
      name,
      path: 'same.txt',
      contentBase64: b64('first'),
    });
    await t.executor.exitEntered.opened;
    const reacquire = post(t, '/acquireSandbox', { name });
    await settle();
    const second = post(t, '/writeFile', {
      name,
      path: '/home/user/same.txt',
      contentBase64: b64('second'),
    });
    await settle();
    expect(t.executor.events).toEqual([]);
    probe.open();
    const [a, x, b] = await Promise.all([first, reacquire, second]);
    expect([a.statusCode, x.statusCode, b.statusCode]).toEqual([200, 200, 200]);
    expect(t.executor.events).toEqual([
      'write:start:first',
      'write:end:first',
      'write:start:second',
      'write:end:second',
    ]);
    const read = await post(t, '/readFile', { name, path: 'same.txt' });
    expect(Buffer.from(read.json().contentBase64, 'base64').toString()).toBe(
      'second',
    );
  });

  it('symlink alias: a write through a link waits for the in-flight write to its target (#20 r2)', async () => {
    // The review's alias attack: two different path strings, one file.
    // Keyed on strings alone, the two shared holds never collide and the
    // two writes interleave on the target. The guard refuses the link
    // under the shared slot; the write redoes under the exclusive one.
    const t = await testApp();
    const name = 'lg-symlink-write';
    const id = await acquire(t, name);
    t.executor.symlink(id, '/home/user/link.txt', '/home/user/real.txt');
    const held = gate();
    t.executor.writeGate = held.opened;
    const first = post(t, '/writeFile', {
      name,
      path: 'real.txt',
      contentBase64: b64('first'),
    });
    await t.executor.writeEntered.opened;
    t.lines.length = 0;
    const second = post(t, '/writeFile', {
      name,
      path: 'link.txt',
      contentBase64: b64('second'),
    });
    await settle();
    expect(t.executor.events).toEqual(['write:start:first']);
    held.open();
    const [a, b] = await Promise.all([first, second]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(t.executor.events).toEqual([
      'write:start:first',
      'write:end:first',
      'write:start:second',
      'write:end:second',
    ]);
    const read = await post(t, '/readFile', { name, path: 'real.txt' });
    expect(Buffer.from(read.json().contentBase64, 'base64').toString()).toBe(
      'second',
    );
    // On the journal: the refused shared attempt, then the exclusive redo.
    expect(
      t.lines
        .filter((l) => l.label === 'writeFile' && l.msg !== 'locks.wait')
        .map((l) => [l.msg, l.mode]),
    ).toEqual([
      ['locks.acquire', 'shared'],
      ['locks.run', 'shared'],
      ['locks.run', 'shared'],
      ['locks.acquire', undefined],
      ['locks.run', undefined],
    ]);
  });

  it('symlinked directory: a read through it waits for the write it aliases, an unaliased read does not (#20 r2)', async () => {
    const t = await testApp();
    const name = 'lg-symlink-dir';
    const id = await acquire(t, name);
    await post(t, '/writeFile', {
      name,
      path: 'other.txt',
      contentBase64: b64('free'),
    });
    t.executor.symlink(id, '/home/user/wl', '/home/user/work');
    const held = gate();
    t.executor.writeGate = held.opened;
    t.executor.writeEntered = gate();
    const write = post(t, '/writeFiles', {
      name,
      files: [{ path: '/home/user/work/a.txt', contentBase64: b64('w') }],
    });
    await t.executor.writeEntered.opened;
    // Canonical and elsewhere: still served beside the write (Case#26).
    const free = await post(t, '/readFile', { name, path: 'other.txt' });
    expect(free.statusCode).toBe(200);
    // Through the directory link: the same file as the write — waits.
    let readDone = false;
    const aliased = post(t, '/readFile', { name, path: 'wl/a.txt' }).then(
      (res) => {
        readDone = true;
        return res;
      },
    );
    await settle();
    expect(readDone).toBe(false);
    expect(t.executor.events.filter((e) => e === 'read')).toHaveLength(1);
    held.open();
    expect((await write).statusCode).toBe(200);
    const res = await aliased;
    expect(res.statusCode).toBe(200);
    expect(Buffer.from(res.json().contentBase64, 'base64').toString()).toBe(
      'w',
    );
  });

  /**
   * #30, the two forms GNU `realpath -m` hands back unchanged with exit 0:
   * two writes on different literal paths, the first held at the gate. A
   * guard that let them through would hold two shared slots side by side,
   * and the writes would interleave. Refused, each redoes exclusive, and
   * the second waits for the first.
   */
  async function aliasedPairStaysSerial(
    name: string,
    plant: (t: T, id: string) => void,
    paths: [string, string],
  ) {
    const t = await testApp();
    const id = await acquire(t, name);
    plant(t, id);
    const held = gate();
    t.executor.writeGate = held.opened;
    t.executor.writeEntered = gate();
    t.lines.length = 0;
    const first = post(t, '/writeFile', {
      name,
      path: paths[0],
      contentBase64: b64('first'),
    });
    await t.executor.writeEntered.opened;
    const second = post(t, '/writeFile', {
      name,
      path: paths[1],
      contentBase64: b64('second'),
    });
    await settle();
    // The second write has not started beside the first.
    expect(t.executor.events).toEqual(['write:start:first']);
    held.open();
    const [a, b] = await Promise.all([first, second]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(t.executor.events).toEqual([
      'write:start:first',
      'write:end:first',
      'write:start:second',
      'write:end:second',
    ]);
    // Both ran exclusive: each a refused shared attempt, then the redo.
    const journal = t.lines.filter((l) => l.label === 'writeFile');
    const count = (msg: string, mode: unknown) =>
      journal.filter((l) => l.msg === msg && l.mode === mode).length;
    expect(count('locks.acquire', 'shared')).toBe(2);
    expect(count('locks.acquire', undefined)).toBe(2);
    expect(count('locks.run', undefined)).toBe(2);
  }

  it('symlink loop: two writes on the two literal paths of the loop stay mutually exclusive (#30)', async () => {
    await aliasedPairStaysSerial(
      'lg-symlink-loop',
      (t, id) => {
        t.executor.symlink(id, '/home/user/a', '/home/user/b');
        t.executor.symlink(id, '/home/user/b', '/home/user/a');
      },
      ['a', 'b'],
    );
  });

  it('unsearchable directory: two writes on different paths below it stay mutually exclusive (#30)', async () => {
    await aliasedPairStaysSerial(
      'lg-unsearchable',
      (t, id) => t.executor.unsearchable(id, '/home/user/locked'),
      ['locked/x.txt', 'locked/y.txt'],
    );
  });
});
