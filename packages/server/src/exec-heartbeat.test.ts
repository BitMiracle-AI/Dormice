import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIFECYCLE_POLICY } from '@dormice/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Db, migrateDb, openDb } from './db/db';
import { createSandbox, deleteSandbox, findById } from './db/ledger';
import { startExecHeartbeat } from './exec-heartbeat';

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));

describe('startExecHeartbeat', () => {
  let db: Db;
  let row: { id: string; freezeAfterSeconds: number };
  const lastActive = () => findById(db, row.id)?.lastActiveAt;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    db = openDb(':memory:');
    migrateDb(db, MIGRATIONS);
    row = createSandbox(db, {
      id: randomUUID(),
      name: 'in-use',
      nodeId: 'node-1',
      policy: { ...DEFAULT_LIFECYCLE_POLICY, freezeAfterSeconds: 8 },
    });
  });
  afterEach(() => vi.useRealTimers());

  it('touches at half the freeze threshold while the use lasts', () => {
    const end = startExecHeartbeat(db, row);
    vi.advanceTimersByTime(4000);
    expect(lastActive()).toBe('2026-01-01T00:00:04.000Z');
    vi.advanceTimersByTime(4000);
    expect(lastActive()).toBe('2026-01-01T00:00:08.000Z');
    end();
  });

  it('ends with one last touch, so the idle countdown starts at the end of the use', () => {
    const end = startExecHeartbeat(db, row);
    vi.advanceTimersByTime(5500);
    end();
    expect(lastActive()).toBe('2026-01-01T00:00:05.500Z');
    // Ended once: neither a later tick nor a second call moves the clock.
    vi.advanceTimersByTime(60_000);
    end();
    expect(lastActive()).toBe('2026-01-01T00:00:05.500Z');
  });

  it('a row released mid-use throws neither at a tick nor at the end', () => {
    const end = startExecHeartbeat(db, row);
    deleteSandbox(db, row.id);
    expect(() => vi.advanceTimersByTime(20_000)).not.toThrow();
    expect(() => end()).not.toThrow();
  });
});
