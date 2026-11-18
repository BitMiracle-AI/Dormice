import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIFECYCLE_POLICY,
  type LifecyclePolicy,
} from '@dormice/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { Archiver } from './archive/archiver';
import { MemStore } from './archive/mem-store';
import { migrateDb, openDb } from './db/db';
import { createSandbox, setDeadline } from './db/ledger';
import { FakeExecutor } from './executor/fake';
import { KeyedQueue } from './keyed-queue';
import { setLifecycleLogger } from './lifecycle';
import { scanOnce } from './scanner';

// Dormice#3: the scanner's destroy / archive / deadline-pause moves each
// leave one info line, so the journal can be reconciled against them.

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));

type Line = { obj: Record<string, unknown>; msg?: string };

function setup() {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  const lines: Line[] = [];
  const log = {
    info: (obj: object, msg?: string) =>
      lines.push({ obj: obj as Record<string, unknown>, msg }),
  };
  return {
    db,
    executor: new FakeExecutor(),
    locks: new KeyedQueue(),
    lines,
    log,
  };
}

async function seed(
  s: ReturnType<typeof setup>,
  name: string,
  policy: LifecyclePolicy = DEFAULT_LIFECYCLE_POLICY,
) {
  const id = randomUUID();
  await s.executor.create(id);
  return createSandbox(s.db, { id, name, nodeId: 'node-test', policy });
}

const after = (lastActiveAt: string, seconds: number) =>
  new Date(Date.parse(lastActiveAt) + seconds * 1000);

describe('scanner log lines', () => {
  afterEach(() => setLifecycleLogger(undefined));

  it('logs "sandbox destroyed" with trigger=deadline_kill on a deadline kill', async () => {
    const s = setup();
    const row = await seed(s, 'doomed');
    setDeadline(s.db, row.id, {
      deadlineAt: after(row.lastActiveAt, 100).toISOString(),
      onDeadline: 'kill',
    });
    await scanOnce(
      s.db,
      s.executor,
      s.locks,
      after(row.lastActiveAt, 100),
      undefined,
      undefined,
      undefined,
      s.log,
    );
    const destroyed = s.lines.filter((l) => l.msg === 'sandbox destroyed');
    expect(destroyed).toHaveLength(1);
    expect(destroyed[0]?.obj).toEqual({
      sandbox: 'doomed',
      id: row.id,
      from: 'active',
      trigger: 'deadline_kill',
    });
  });

  it('logs nothing for a sweep that does nothing', async () => {
    const s = setup();
    const row = await seed(s, 'idle-but-young');
    await scanOnce(
      s.db,
      s.executor,
      s.locks,
      after(row.lastActiveAt, 1),
      undefined,
      undefined,
      undefined,
      s.log,
    );
    expect(s.lines).toEqual([]);
  });

  it('logs "sandbox archived" with trigger=idle_reclaim', async () => {
    const s = setup();
    const store = new MemStore();
    const archiver = new Archiver({
      db: s.db,
      executor: s.executor,
      locks: s.locks,
      store,
      tmpDir: mkdtempSync(path.join(tmpdir(), 'dormice-scanlog-')),
    });
    const row = await seed(s, 'archivable', {
      freezeAfterSeconds: 60,
      stopAfterSeconds: 120,
      archiveAfterSeconds: 180,
    });
    for (const t of [60, 120]) {
      await scanOnce(s.db, s.executor, s.locks, after(row.lastActiveAt, t));
    }
    await scanOnce(
      s.db,
      s.executor,
      s.locks,
      after(row.lastActiveAt, 180),
      archiver,
      undefined,
      undefined,
      s.log,
    );
    const archived = s.lines.filter((l) => l.msg === 'sandbox archived');
    expect(archived).toHaveLength(1);
    expect(archived[0]?.obj).toEqual({
      sandbox: 'archivable',
      id: row.id,
      from: 'stopped',
      trigger: 'idle_reclaim',
    });
  });

  it('tags a deadline pause transition trigger=deadline_pause', async () => {
    const s = setup();
    const transitions: Line[] = [];
    setLifecycleLogger({
      info: (obj, msg) =>
        transitions.push({ obj: obj as Record<string, unknown>, msg }),
    });
    const row = await seed(s, 'parked');
    setDeadline(s.db, row.id, {
      deadlineAt: after(row.lastActiveAt, 100).toISOString(),
      onDeadline: 'pause',
    });
    await scanOnce(s.db, s.executor, s.locks, after(row.lastActiveAt, 100));
    expect(transitions).toHaveLength(1);
    expect(transitions[0]?.obj).toMatchObject({
      sandboxId: row.id,
      from: 'active',
      to: 'frozen',
      trigger: 'deadline_pause',
    });
  });
});
