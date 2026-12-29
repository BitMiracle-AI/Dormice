import { describe, expect, it } from 'vitest';
import type { ContainerState } from './executor/executor';
import { startupGuard } from './startup-guard';

function containers(...ids: string[]): Map<string, ContainerState> {
  return new Map(ids.map((id) => [id, 'running' as const]));
}

const active = (...ids: string[]) =>
  ids.map((id) => ({ id, state: 'active' as const }));

describe('startupGuard', () => {
  it('passes a fresh install: empty ledger, empty reality', () => {
    expect(
      startupGuard({
        rows: [],
        containers: containers(),
        disks: [],
        executor: 'docker',
      }),
    ).toBeNull();
  });

  it('passes a normal restart: populated ledger, populated reality', () => {
    expect(
      startupGuard({
        rows: active('a', 'b'),
        containers: containers('a', 'b'),
        disks: ['a', 'b'],
        executor: 'docker',
      }),
    ).toBeNull();
  });

  it('refuses an empty ledger facing live containers', () => {
    const message = startupGuard({
      rows: [],
      containers: containers('a'),
      disks: ['a'],
      executor: 'docker',
    });
    expect(message).toMatch(/refusing to start/);
    expect(message).toMatch(/DORMICE_DB_PATH/);
  });

  it('refuses an empty ledger facing leftover disks alone', () => {
    // Stopped sandboxes whose containers were pruned: only disks remain,
    // and those disks are user data. Reconciling would remove them.
    const message = startupGuard({
      rows: [],
      containers: containers(),
      disks: ['a', 'b'],
      executor: 'docker',
    });
    expect(message).toMatch(/refusing to start/);
  });

  it('refuses a populated ledger facing a completely empty docker reality', () => {
    const message = startupGuard({
      rows: active('a', 'b', 'c'),
      containers: containers(),
      disks: [],
      executor: 'docker',
    });
    expect(message).toMatch(/refusing to start/);
    expect(message).toMatch(/DORMICE_DATA_DIR/);
  });

  it('lets the fake executor restart over an old ledger', () => {
    // The fake's reality is in-memory: empty on every boot, by design.
    expect(
      startupGuard({
        rows: active('a', 'b', 'c'),
        containers: containers(),
        disks: [],
        executor: 'fake',
      }),
    ).toBeNull();
  });

  it('does not refuse a docker ledger whose containers were pruned but disks remain', () => {
    // Reality is not "completely empty": the disks are visible, the daemon
    // is looking at the right machine. The reconciler handles the rest.
    expect(
      startupGuard({
        rows: active('a', 'b'),
        containers: containers(),
        disks: ['a', 'b'],
        executor: 'docker',
      }),
    ).toBeNull();
  });

  it('accepts an empty host and matching interrupted work for an archived ledger', () => {
    const rows = [
      { id: 'old', state: 'archived' as const },
      { id: 'recovering', state: 'restoring' as const },
    ];
    for (const disks of [[], ['old'], ['recovering']]) {
      expect(
        startupGuard({
          rows,
          containers: containers(),
          disks,
          executor: 'docker',
        }),
      ).toBeNull();
    }
    expect(
      startupGuard({
        rows,
        containers: containers('recovering'),
        disks: ['old'],
        executor: 'docker',
      }),
    ).toBeNull();
    expect(
      startupGuard({
        rows,
        containers: containers('foreign'),
        disks: ['old'],
        executor: 'docker',
      }),
    ).toMatch(/refusing/);
  });

  it('refuses empty and disjoint hosts when the ledger claims a local sandbox', () => {
    const rows = [{ id: 'old', state: 'archived' as const }, ...active('a')];
    expect(
      startupGuard({
        rows,
        containers: containers(),
        disks: [],
        executor: 'docker',
      }),
    ).toMatch(/cannot see the sandboxes it owns/);
    expect(
      startupGuard({
        rows,
        containers: containers('b'),
        disks: ['b'],
        executor: 'docker',
      }),
    ).toMatch(/no local sandbox ID/);
    expect(
      startupGuard({
        rows,
        containers: containers(),
        disks: ['old'],
        executor: 'docker',
      }),
    ).toMatch(/no local sandbox ID/);
  });
});
