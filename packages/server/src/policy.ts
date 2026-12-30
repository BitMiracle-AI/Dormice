import {
  type LifecyclePolicy,
  type LifecyclePolicyOverride,
  lifecyclePolicySchema,
} from '@dormice/shared';

// The first-boot seed of defaultPolicy.archiveAfterSeconds lives with the
// shared policy schema now that the gateway seeds it too; re-exported so
// the daemon's callers keep one import path.
export { ARCHIVE_DEFAULT_SECONDS } from '@dormice/shared';

/** An archive-asking policy on a daemon that has no archive store. */
export class ArchiveDisabledError extends Error {
  constructor() {
    super(
      'archiving requires an S3 archive store — configure one in the console settings first',
    );
  }
}

/**
 * An archive threshold nobody named, behind a stop somebody did: it
 * yields rather than fights. A never-stop sandbox never archives (only a
 * stopped sandbox can), and a stop pushed past the threshold drags it
 * along instead of turning a legal stop into an ordering error. The rule
 * of both verbs that take a stop — the default's at birth (resolvePolicy)
 * and the stored one's at updatePolicy: where the stored one did not
 * yield, the one-field promotion to never-stop was refused on every fleet
 * that archives (found by review, 2026-11-17).
 */
export function archiveBehind(
  archiveAfterSeconds: number | null,
  stopAfterSeconds: number | null,
): number | null {
  return archiveAfterSeconds === null || stopAfterSeconds === null
    ? null
    : Math.max(archiveAfterSeconds, stopAfterSeconds);
}

/**
 * Merges a per-sandbox override over the defaults and validates the merged
 * result. This is the single arbiter for the freeze <= stop <= archive rule
 * — the override schema itself deliberately carries no ordering check.
 *
 * `null` is meaningful for stop and archive ("never take that step"), so
 * only `undefined` falls back to the default.
 *
 * `defaults` is the ledger's defaultPolicy (runtime settings — what a
 * sandbox that asks for nothing gets). `archiveEnabled` is the caller's
 * adjudication of "is the archiver configured", decided once per boot by
 * the archiver's presence; it is a separate flag because a null default
 * archive is ambiguous on its own — it means either "no archiver" or "an
 * operator chose never-archive by default", and only the first refuses an
 * explicit archive-asking override. The flag also masks the DEFAULT: the
 * ledger may carry an archive threshold set in a previous life (S3
 * configured then, removed since — updateSettings refuses new ones, but a
 * stored one survives the reboot), and honoring it would mint policies the
 * daemon cannot execute; the setting stays in the ledger and resurfaces if
 * S3 comes back. The archive default yields to an explicit stop
 * (archiveBehind).
 */
export function resolvePolicy(
  override: LifecyclePolicyOverride | undefined,
  defaults: LifecyclePolicy,
  archiveEnabled: boolean,
): LifecyclePolicy {
  if (!archiveEnabled && override?.archiveAfterSeconds != null) {
    throw new ArchiveDisabledError();
  }
  const stopAfterSeconds =
    override?.stopAfterSeconds !== undefined
      ? override.stopAfterSeconds
      : defaults.stopAfterSeconds;
  const archiveDefault = archiveEnabled
    ? archiveBehind(defaults.archiveAfterSeconds, stopAfterSeconds)
    : null;
  return lifecyclePolicySchema.parse({
    freezeAfterSeconds:
      override?.freezeAfterSeconds ?? defaults.freezeAfterSeconds,
    stopAfterSeconds,
    archiveAfterSeconds:
      override?.archiveAfterSeconds !== undefined
        ? override.archiveAfterSeconds
        : archiveDefault,
  });
}
