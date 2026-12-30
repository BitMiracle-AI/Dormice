import {
  type LastExit,
  type LifecyclePolicy,
  SANDBOX_STATES,
  type SandboxState,
} from '@dormice/shared';
import { count, eq, inArray, notInArray } from 'drizzle-orm';
import type { Db } from './db';
import { type SandboxRow, sandboxes } from './schema';

/**
 * The lifecycle state machine. The idle scanner only ever moves one rung
 * colder at a time; waking up is a single jump back to active. The one
 * two-rung move is active -> stopped: rebuild removes a running container
 * outright (the shell is swapped, the disk stays), and there is no paused
 * moment in between to record. This table is the single arbiter for state
 * changes, enforced in transition().
 */
export const ALLOWED_TRANSITIONS: Record<
  SandboxState,
  readonly SandboxState[]
> = {
  active: ['frozen', 'stopped'],
  frozen: ['active', 'stopped'],
  stopped: ['active', 'archived'],
  archived: ['restoring'],
  // The archived edge is the failure edge: a restore that dies reverts —
  // the S3 object is untouched, so the next acquire simply retries.
  restoring: ['active', 'archived'],
};

export interface CreateSandboxInput {
  /**
   * Supplied by the caller, not generated here: reality moves first (the
   * container is created under this id), then the ledger records it.
   */
  id: string;
  name: string;
  nodeId: string;
  policy: LifecyclePolicy;
  /** Template the sandbox is created from; absent/null means the base image. */
  template?: string | null;
  /**
   * Per-sandbox resource knobs; absent knobs stay NULL = follow the global
   * default. Only the native acquire sets this — the E2B create has no
   * spec vocabulary.
   */
  spec?: { cpus?: number; memoryGb?: number; diskGb?: number };
  /**
   * Caller labels, JSON-serialized, stored verbatim. Both faces write it:
   * native acquire and E2B create carry the same string→string map into the
   * same column.
   */
  metadata?: string | null;
  /** E2B-surface extras; native acquire never sets them. */
  e2b?: {
    /** JSON-serialized object, stored verbatim. */
    envs: string | null;
    deadlineAt: string;
    onDeadline: 'kill' | 'pause';
    autoPauseMemory?: boolean;
  };
}

/** Inserts a new sandbox row in `active` state. Throws if the name is taken. */
export function createSandbox(db: Db, input: CreateSandboxInput): SandboxRow {
  const now = new Date().toISOString();
  const row: SandboxRow = {
    id: input.id,
    name: input.name,
    state: 'active',
    nodeId: input.nodeId,
    freezeAfterSeconds: input.policy.freezeAfterSeconds,
    stopAfterSeconds: input.policy.stopAfterSeconds,
    archiveAfterSeconds: input.policy.archiveAfterSeconds,
    template: input.template ?? null,
    cpus: input.spec?.cpus ?? null,
    memoryGb: input.spec?.memoryGb ?? null,
    diskGb: input.spec?.diskGb ?? null,
    createdAt: now,
    lastActiveAt: now,
    lastExitAt: null,
    lastExitCode: null,
    lastExitCause: null,
    metadata: input.metadata ?? null,
    envs: input.e2b?.envs ?? null,
    deadlineAt: input.e2b?.deadlineAt ?? null,
    onDeadline: input.e2b?.onDeadline ?? null,
    autoPauseMemory: input.e2b?.autoPauseMemory ?? true,
    pausedByUser: false,
    archivePending: false,
  };
  db.insert(sandboxes).values(row).run();
  return row;
}

/**
 * Refreshes the idle clock. Every acquire() calls this; the idle scanner
 * measures freeze/stop/archive thresholds from lastActiveAt. `now` is
 * injectable so tests can travel in time instead of sleeping.
 */
export function touch(
  db: Db,
  id: string,
  now: string = new Date().toISOString(),
): SandboxRow {
  db.update(sandboxes)
    .set({ lastActiveAt: now })
    .where(eq(sandboxes.id, id))
    .run();
  const row = db.select().from(sandboxes).where(eq(sandboxes.id, id)).get();
  if (!row) {
    throw new Error(`sandbox ${id} not found`);
  }
  return row;
}

/** Full table scan — the idle scanner's sweep. Fine at single-machine scale. */
export function listSandboxes(db: Db): SandboxRow[] {
  return db.select().from(sandboxes).all();
}

/** What a bare signature is matched by: whose it could be, and whether that sandbox is dead by its deadline. */
export type SignerCandidate = Pick<
  SandboxRow,
  'id' | 'deadlineAt' | 'onDeadline' | 'pausedByUser'
>;

/**
 * The sandboxes a bare signed URL could speak for (e2b/signing.ts), in the
 * two rounds it asks them in: the ones whose shell is up — active or
 * frozen — and all the others. Four columns, never whole rows: the
 * question is asked of every row, on every such request, and a row's
 * metadata and envs are most of what loading it costs.
 */
export function listSignerCandidates(
  db: Db,
  shell: 'up' | 'down',
): SignerCandidate[] {
  const up: SandboxState[] = ['active', 'frozen'];
  return db
    .select({
      id: sandboxes.id,
      deadlineAt: sandboxes.deadlineAt,
      onDeadline: sandboxes.onDeadline,
      pausedByUser: sandboxes.pausedByUser,
    })
    .from(sandboxes)
    .where(
      shell === 'up'
        ? inArray(sandboxes.state, up)
        : notInArray(sandboxes.state, up),
    )
    .all();
}

/**
 * The state census, straight from SQL — one GROUP BY, never every row
 * loaded and counted in JavaScript: the check-in asks it every fifteen
 * seconds and getHostMetrics on every poll, and a production ledger holds
 * tens of thousands of rows (Beijing, 2026-09). Every state is present,
 * zero where the table has none.
 */
export function countSandboxesByState(db: Db): {
  byState: Record<SandboxState, number>;
  total: number;
} {
  const byState = Object.fromEntries(
    SANDBOX_STATES.map((state) => [state, 0]),
  ) as Record<SandboxState, number>;
  let total = 0;
  for (const row of db
    .select({ state: sandboxes.state, n: count() })
    .from(sandboxes)
    .groupBy(sandboxes.state)
    .all()) {
    byState[row.state] = row.n;
    total += row.n;
  }
  return { byState, total };
}

/**
 * Removes the row entirely. Release is legal from any state, so deletion
 * does not go through ALLOWED_TRANSITIONS — that table governs moves between
 * states, not the end of the record.
 */
export function deleteSandbox(db: Db, id: string): void {
  db.delete(sandboxes).where(eq(sandboxes.id, id)).run();
}

/**
 * Overwrites the state with an observed fact, bypassing ALLOWED_TRANSITIONS:
 * that table governs the moves the daemon plans; the reconciler records what
 * reality already did while nobody was watching. Only the reconciler calls
 * this — everything else goes through transition().
 */
export function overwriteState(db: Db, id: string, state: SandboxState): void {
  db.update(sandboxes).set({ state }).where(eq(sandboxes.id, id)).run();
}

/**
 * Writes an unordered death of the shell: the row goes to `stopped` and the
 * three lastExit columns are written in the same statement — the state and
 * the reason it is in that state are one fact. Like overwriteState this
 * bypasses the transition table: a death is observed, never ordered, and
 * whatever the ledger believed (active, frozen) is simply overwritten. The
 * pure ledger write; lifecycle's recordShellDeath is the arbiter that
 * reads the exit and calls this.
 */
export function writeShellDeath(
  db: Db,
  id: string,
  exit: NonNullable<LastExit>,
): void {
  db.update(sandboxes)
    .set({
      state: 'stopped',
      lastExitAt: exit.at,
      lastExitCode: exit.exitCode,
      lastExitCause: exit.cause,
    })
    .where(eq(sandboxes.id, id))
    .run();
}

/**
 * Sets or clears the E2B deadline. Both travel together here: a deadline
 * without an action would be a row the scanner cannot interpret. (An
 * action without a deadline is a sandbox whose pause took its clock off
 * — setPausedByUser below.)
 */
export function setDeadline(
  db: Db,
  id: string,
  deadline: { deadlineAt: string; onDeadline: 'kill' | 'pause' } | null,
): void {
  db.update(sandboxes)
    .set({
      deadlineAt: deadline?.deadlineAt ?? null,
      onDeadline: deadline?.onDeadline ?? null,
    })
    .where(eq(sandboxes.id, id))
    .run();
}

/**
 * Rewrites the three lifecycle thresholds. Ledger-only: no container work,
 * no state change, and deliberately no touch — updatePolicy is not activity,
 * the new thresholds judge the idle time already on the clock.
 */
export function updatePolicy(
  db: Db,
  id: string,
  policy: LifecyclePolicy,
): SandboxRow {
  db.update(sandboxes)
    .set({
      freezeAfterSeconds: policy.freezeAfterSeconds,
      stopAfterSeconds: policy.stopAfterSeconds,
      archiveAfterSeconds: policy.archiveAfterSeconds,
    })
    .where(eq(sandboxes.id, id))
    .run();
  const row = findById(db, id);
  if (!row) {
    throw new Error(`sandbox ${id} not found`);
  }
  return row;
}

/**
 * Replaces the label set wholesale. Ledger-only, same manners as
 * updatePolicy: no container work, no state change, and deliberately no
 * touch — relabeling is not sandbox activity.
 */
export function updateMetadata(
  db: Db,
  id: string,
  metadata: string | null,
): SandboxRow {
  db.update(sandboxes).set({ metadata }).where(eq(sandboxes.id, id)).run();
  const row = findById(db, id);
  if (!row) {
    throw new Error(`sandbox ${id} not found`);
  }
  return row;
}

/**
 * Rewrites the CPU/memory spec columns. Ledger-only, same manners as
 * updatePolicy: no container work, no state change, no touch. null pins
 * back to NULL — the sandbox re-follows the global default. The physical
 * shell converges at the next cold wake (lifecycle.ts).
 */
export function updateSpec(
  db: Db,
  id: string,
  spec: { cpus: number | null; memoryGb: number | null },
): SandboxRow {
  db.update(sandboxes)
    .set({ cpus: spec.cpus, memoryGb: spec.memoryGb })
    .where(eq(sandboxes.id, id))
    .run();
  const row = findById(db, id);
  if (!row) {
    throw new Error(`sandbox ${id} not found`);
  }
  return row;
}

/**
 * Re-homes a sandbox onto another template (NULL = the daemon's base
 * image). Ledger-only, same manners as updateSpec: no container work, no
 * state change, no touch. The physical shell converges at the next cold
 * wake (lifecycle.ts) — the same image-mismatch swap that realizes a
 * template's re-registered image.
 */
export function updateTemplate(
  db: Db,
  id: string,
  template: string | null,
): SandboxRow {
  db.update(sandboxes).set({ template }).where(eq(sandboxes.id, id)).run();
  const row = findById(db, id);
  if (!row) {
    throw new Error(`sandbox ${id} not found`);
  }
  return row;
}

/**
 * Records a grown disk's new nominal size. expandDisk's ledger half — the
 * physical grow already happened (reality first, ledger second). Always a
 * number, never back to NULL: a grown disk has a size of its own and must
 * not shrink-on-paper when the global default later moves down.
 */
export function setDiskGb(db: Db, id: string, diskGb: number): SandboxRow {
  db.update(sandboxes).set({ diskGb }).where(eq(sandboxes.id, id)).run();
  const row = findById(db, id);
  if (!row) {
    throw new Error(`sandbox ${id} not found`);
  }
  return row;
}

/**
 * Puts the user's pause on a sandbox, or takes it off — and the deadline
 * off the row either way. A paused sandbox has no clock: the deadline is
 * the running sandbox's, and the one a sandbox was paused under is not
 * the resumed one's, which gets its own from the connect that resumes
 * it. Left on the row, the old deadline was there for whatever took the
 * pause off without setting a new one in the same step — a restore from
 * the archive, a wake by the native face: the sandbox came back already
 * past its deadline, the connect that had asked for it answered 404,
 * and the next scan destroyed it. What the sandbox does at a deadline
 * (onDeadline) stays: it is also the mark of a sandbox the E2B surface
 * made.
 */
export function setPausedByUser(db: Db, id: string, paused: boolean): void {
  db.update(sandboxes)
    .set({ pausedByUser: paused, deadlineAt: null })
    .where(eq(sandboxes.id, id))
    .run();
}

export function findByName(db: Db, name: string): SandboxRow | undefined {
  return db.select().from(sandboxes).where(eq(sandboxes.name, name)).get();
}

export function findById(db: Db, id: string): SandboxRow | undefined {
  return db.select().from(sandboxes).where(eq(sandboxes.id, id)).get();
}

/**
 * Moves a sandbox to a new state, enforcing ALLOWED_TRANSITIONS. An illegal
 * transition is a bug in the caller, so it throws instead of self-healing.
 *
 * No lock needed: better-sqlite3 is synchronous and the daemon is a single
 * process, so there is no await point between the read and the write.
 */
export function transition(db: Db, id: string, to: SandboxState): SandboxRow {
  const row = db.select().from(sandboxes).where(eq(sandboxes.id, id)).get();
  if (!row) {
    throw new Error(`sandbox ${id} not found`);
  }
  if (!ALLOWED_TRANSITIONS[row.state].includes(to)) {
    throw new Error(`illegal transition ${row.state} -> ${to} (sandbox ${id})`);
  }
  db.update(sandboxes).set({ state: to }).where(eq(sandboxes.id, id)).run();
  return { ...row, state: to };
}

/** Keep the original store pinned until the upload or cleanup is settled. */
export function setArchivePending(db: Db, id: string, pending: boolean): void {
  db.update(sandboxes)
    .set({ archivePending: pending })
    .where(eq(sandboxes.id, id))
    .run();
}

export function countPendingArchives(db: Db): number {
  return (
    db
      .select({ n: count() })
      .from(sandboxes)
      .where(eq(sandboxes.archivePending, true))
      .get()?.n ?? 0
  );
}
