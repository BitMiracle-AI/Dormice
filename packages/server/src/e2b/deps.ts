import type { Archiver } from '../archive/archiver';
import type { Config } from '../config';
import type { Db } from '../db/db';
import type { SandboxRow } from '../db/schema';
import type { Executor } from '../executor/executor';
import type { KeyedQueue } from '../keyed-queue';
import type { ProcessTable } from './process-table';
import type { WatcherTable } from './watcher-table';

/**
 * What every compat plugin needs — the native routes' four, plus the
 * process table both e2b prefixes share (control kills what envd started)
 * and the polling watchers' table.
 */
export interface E2bDeps {
  config: Config;
  db: Db;
  executor: Executor;
  locks: KeyedQueue;
  processes: ProcessTable;
  watchers: WatcherTable;
  /**
   * The archive/restore engine; whether archiving is available is its
   * enabled() — a live ledger read (joinRestore below).
   */
  archiver?: Archiver;
  /**
   * HMAC key for envd access tokens and signed URLs — the ledger's
   * signing secret, never the API token (they rotate independently).
   */
  envdSigningSecret: string;
  /**
   * buildApp's one adjudication of "does this bare credential open the
   * door" — the same closure the native Bearer face uses, consulted here
   * by the X-API-KEY hook.
   */
  isCredential: (bareToken: string) => boolean;
}

/**
 * The archive detour both E2B faces take before any slot work: E2B has no
 * restoring concept, so this surface blocks until the sandbox is back —
 * resuming an archived sandbox just takes longer, which is the faithful
 * behavior. No-op for a row that is not archived/restoring; joined OUTSIDE
 * the key slot (the restore task's own finish needs it). `fail` dresses
 * the 502 in the face's dialect.
 */
export async function joinRestore(
  archiver: Archiver | undefined,
  row: SandboxRow | undefined,
  fail: (message: string) => Error,
): Promise<void> {
  if (!row || (row.state !== 'archived' && row.state !== 'restoring')) return;
  if (!archiver?.enabled()) {
    throw fail(
      `sandbox "${row.id}" is archived but no S3 archive store is configured — configure one in the console settings`,
    );
  }
  try {
    await archiver.restoreJoin(row.id);
  } catch (error) {
    throw fail(
      `restoring sandbox "${row.id}" failed: ${error instanceof Error ? error.message : String(error)} — retry`,
    );
  }
}
