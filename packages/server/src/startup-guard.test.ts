import type { SandboxState } from '@dormice/shared';
import { describe, expect, it } from 'vitest';
import type { ContainerState } from './executor/executor';
import { startupGuard } from './startup-guard';

function containers(...ids: string[]): Map<string, ContainerState> {
  return new Map(ids.map((id) => [id, 'running' as const]));
}

/** Rows, as `id:state` (active when no state is given). */
function rows(...specs: string[]): { id: string; state: SandboxState }[] {
  return specs.map((spec) => {
    const [id = '', state = 'active'] = spec.split(':');
    return { id, state: state as SandboxState };
  });
}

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
        rows: rows('a', 'b:stopped'),
        containers: containers('a'),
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
    // Stopped sandboxes: only disks remain, and those disks are user
    // data. Reconciling would remove them.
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
      rows: rows('a', 'b', 'c:stopped'),
      containers: containers(),
      disks: [],
      executor: 'docker',
    });
    expect(message).toMatch(/refusing to start/);
    expect(message).toMatch(/DORMICE_DATA_DIR/);
  });

  it('refuses a ledger whose sandboxes have no disk here, whatever else is: a data directory without its disks, one sandbox still running', () => {
    // The right ledger and the right docker, DORMICE_DATA_DIR pointed at
    // a new volume: the running sandbox's shell is seen, no disk is. A
    // count of what is here called that a sane pairing, and the
    // reconcile it let through deleted the row of every stopped sandbox.
    const message = startupGuard({
      rows: rows('busy', 'idle-1:stopped', 'idle-2:stopped'),
      containers: containers('busy'),
      disks: [],
      executor: 'docker',
    });
    expect(message).toMatch(/cannot see the sandboxes it owns/);
    expect(message).toMatch(/DORMICE_DATA_DIR/);
    // Another fleet's ledger on this machine: disks are here, none of
    // them this ledger's.
    expect(
      startupGuard({
        rows: rows('theirs-1:stopped', 'theirs-2:frozen'),
        containers: containers('ours'),
        disks: ['ours', 'ours-too'],
        executor: 'docker',
      }),
    ).toMatch(/cannot see the sandboxes it owns/);
    // One disk of its own in sight is the right place: what is missing
    // beside it is the reconciler's to judge, row by row.
    expect(
      startupGuard({
        rows: rows('busy', 'idle-1:stopped', 'idle-2:stopped'),
        containers: containers('busy'),
        disks: ['idle-2'],
        executor: 'docker',
      }),
    ).toBeNull();
  });

  it('lets the fake executor restart over an old ledger', () => {
    // The fake's reality is in-memory: empty on every boot, by design.
    expect(
      startupGuard({
        rows: rows('a', 'b', 'c'),
        containers: containers(),
        disks: [],
        executor: 'fake',
      }),
    ).toBeNull();
  });

  it('does not refuse a docker ledger whose containers were pruned but disks remain', () => {
    // The disks are visible, the daemon is looking at the right machine.
    // The reconciler handles the rest.
    expect(
      startupGuard({
        rows: rows('a', 'b'),
        containers: containers(),
        disks: ['a', 'b'],
        executor: 'docker',
      }),
    ).toBeNull();
  });

  it('starts a docker daemon whose whole ledger is archived sandboxes — over an empty machine, and over what a cut-short restore left of them', () => {
    // Every sandbox archived after a week of idleness, then a deploy
    // restart: the ledger is populated, local reality legitimately empty —
    // those rows claim S3, and counting them would brick this daemon.
    const archived = rows('a:archived', 'b:archived', 'c:restoring');
    expect(
      startupGuard({
        rows: archived,
        containers: containers(),
        disks: [],
        executor: 'docker',
      }),
    ).toBeNull();
    // A restore the last run did not finish left c's disk and shell
    // behind. They are c's, not a stranger's: the reconciler clears
    // them. Counted as sandboxes nobody claims, they refused every boot.
    expect(
      startupGuard({
        rows: archived,
        containers: containers('c'),
        disks: ['c'],
        executor: 'docker',
      }),
    ).toBeNull();
    // A sandbox no row knows is still what it was.
    expect(
      startupGuard({
        rows: archived,
        containers: containers(),
        disks: ['c', 'stranger'],
        executor: 'docker',
      }),
    ).toMatch(/1 it does not know exist here \(stranger\)/);
  });

  it('still refuses when active rows face an empty docker reality', () => {
    expect(
      startupGuard({
        rows: rows('a:archived', 'b'),
        containers: containers(),
        disks: [],
        executor: 'docker',
      }),
    ).toMatch(/cannot see the sandboxes it owns/);
  });
  it('refuses a container no row knows, even beside an archived ledger', () => {
    expect(
      startupGuard({
        rows: rows('old:archived', 'recovering:restoring'),
        containers: containers('foreign'),
        disks: ['old'],
        executor: 'docker',
      }),
    ).toMatch(/refusing to start/);
  });
});
