import {
  L0_MOUNT_ROOT,
  type MountState,
  type ReadonlyMount,
  type SandboxMounts,
  type SandboxMountsView,
  SESSIONS_MOUNT_TARGET,
  sandboxMountsSchema,
} from '@dormice/shared';
import type { SandboxRow } from './db/schema';
import type { ShellMounts } from './executor/executor';

/**
 * Declared mounts, the daemon's side (Dormice#33; design
 * scripts/audit/31-s3-mount-binds-design.md §1). One module owns the
 * declaration's canonical form, so the ledger column, the label a shell is
 * born with and the convergence verdict can never disagree about what
 * "the same declaration" means.
 *
 * The fleet invariant (design §4.2, recommendation A), held by the
 * executor's source derivation and pinned by tests: a mount source is
 * either (1) part of the sandbox's own state — `dataDir/mounts/<id>/…` or
 * `<home>/.dormice/…`, keyed by the sandbox id, removed with its disk — or
 * (2) a content-addressed snapshot any node can rebuild from the fleet
 * registry (`dataDir/datasets/<digest>`). No caller-supplied host path is
 * ever accepted.
 */

/**
 * The canonical form: readonly sorted by name and omitted when empty,
 * sessions present only when true, keys in a fixed order — so two
 * declarations that mean the same thing serialize to the same string.
 */
export function canonicalMounts(
  mounts: SandboxMounts | null | undefined,
): SandboxMounts {
  const readonly: ReadonlyMount[] = [...(mounts?.readonly ?? [])]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((m) =>
      m.source.kind === 'private'
        ? { name: m.name, source: { kind: 'private' } }
        : {
            name: m.name,
            source: { kind: 'dataset', dataset: m.source.dataset },
          },
    );
  return {
    ...(readonly.length > 0 ? { readonly } : {}),
    ...(mounts?.sessions === true ? { sessions: true } : {}),
  };
}

/** True when the declaration asks for nothing (no readonly entry, no sessions). */
export function isEmptyMounts(
  mounts: SandboxMounts | null | undefined,
): boolean {
  const c = canonicalMounts(mounts);
  return c.readonly === undefined && c.sessions === undefined;
}

/** Canonical JSON — the ledger column's and the shell label's one spelling. */
export function serializeMounts(
  mounts: SandboxMounts | null | undefined,
): string {
  return JSON.stringify(canonicalMounts(mounts));
}

/**
 * Column (or label) text back to a declaration; NULL stays null. A value
 * that does not parse is a bug worth hearing, not a silent "no mounts".
 */
export function parseMounts(
  text: string | null | undefined,
): SandboxMounts | null {
  if (text === null || text === undefined) return null;
  return canonicalMounts(sandboxMountsSchema.parse(JSON.parse(text)));
}

/** Whether two declarations mean the same mounts (null ≡ empty). */
export function mountsEqual(
  a: SandboxMounts | null | undefined,
  b: SandboxMounts | null | undefined,
): boolean {
  return serializeMounts(a) === serializeMounts(b);
}

/**
 * The row's declaration as ShellOptions fields — shellSpecOf's sibling:
 * a non-empty declaration travels, anything else stays absent, so a shell
 * rebuilt for a sandbox without mounts is started with exactly the options
 * it always was (P5).
 */
export function shellMountsOf(row: SandboxRow): { mounts?: SandboxMounts } {
  const mounts = parseMounts(row.mounts);
  return mounts !== null && !isEmptyMounts(mounts) ? { mounts } : {};
}

/** The container target of a read-only mount. */
export function l0Target(name: string): string {
  return `${L0_MOUNT_ROOT}/${name}`;
}

/**
 * The datasets a declaration names that this node cannot resolve. Stage
 * 1b (dataset registration at the gateway, shipped with the node's
 * configuration bundle, extracted per digest) is not built yet, so today
 * every dataset is unknown — the same 400 an unknown template gets. The
 * schema, this check and the executor's snapshot hook are the stable
 * interface the registration will fill in.
 */
export function unknownDatasets(
  mounts: SandboxMounts | null | undefined,
): string[] {
  return (mounts?.readonly ?? []).flatMap((m) =>
    m.source.kind === 'dataset' ? [m.source.dataset] : [],
  );
}

function sameEntry(a: ReadonlyMount, b: ReadonlyMount): boolean {
  return (
    a.name === b.name &&
    a.source.kind === b.source.kind &&
    (a.source.kind === 'private' ||
      (b.source.kind === 'dataset' && a.source.dataset === b.source.dataset))
  );
}

/**
 * The wire view of a row's declaration. `shell` is the current shell's
 * reading (executor.mountsOf) when the answer took one: null = no shell
 * exists, undefined = not read — both report declared mounts as pending,
 * honestly, rather than guessing. An entry is mounted only when the shell
 * was born for that very entry and its actual bind is exactly the derived
 * (source, target, mode) tuple; skipped when the shell holds no bind and
 * the source cannot be used — or could not be prepared (the executor's
 * 'unprepared', review F3 part 2: from the caller's side the same "born
 * without it", retried at each cold wake); drifted (anything else) reads
 * as pending — the next cold wake's swap realizes it. `staged` is the host read of the
 * private sources (executor.stagedBytesOf) when the answer took one: each
 * private entry then carries its stagedBytes, 0 for a source holding
 * nothing (review decision ⑦).
 */
export function mountsView(
  row: SandboxRow,
  shell?: ShellMounts | null,
  staged?: Record<string, number>,
): SandboxMountsView {
  const declared = canonicalMounts(parseMounts(row.mounts));
  const born = shell?.declared ? canonicalMounts(shell.declared) : null;
  const stateOf = (bornFor: boolean, target: string): MountState => {
    if (!shell || !bornFor) return 'pending';
    const verdict = shell.targets[target];
    if (verdict === 'unprepared') return 'skipped';
    return verdict === 'mounted' || verdict === 'skipped' ? verdict : 'pending';
  };
  return {
    readonly: (declared.readonly ?? []).map((m) => {
      const target = l0Target(m.name);
      const bornFor = (born?.readonly ?? []).some((b) => sameEntry(b, m));
      return {
        name: m.name,
        target,
        kind: m.source.kind,
        ...(m.source.kind === 'dataset' ? { dataset: m.source.dataset } : {}),
        state: stateOf(bornFor, target),
        ...(m.source.kind === 'private' && staged !== undefined
          ? { stagedBytes: staged[m.name] ?? 0 }
          : {}),
      };
    }),
    sessions: declared.sessions
      ? stateOf(born?.sessions === true, SESSIONS_MOUNT_TARGET)
      : 'absent',
  };
}

/**
 * The wake convergence's mounts dimension (design §1.4, kept a pure
 * function per §6): true when the current shell was born for a different
 * declaration than the row holds, or — review F3 — when its actual Binds
 * drifted from what that declaration derives (a missing, foreign or
 * extra tuple; a skipped source that is usable again). A safe skip is
 * not drift: rebuilding would only skip again, so it never loops — nor is
 * a target whose preparation keeps failing ('unprepared': the executor
 * retries the preparation in the read, and reports drift only once it
 * succeeded). `shell`
 * null (no container object) is never stale — start builds the shell
 * from the row anyway.
 */
export function mountsStale(
  row: SandboxRow,
  shell: ShellMounts | null,
): boolean {
  return (
    shell !== null &&
    (!mountsEqual(shell.declared, parseMounts(row.mounts)) ||
      Object.values(shell.targets).includes('drifted'))
  );
}
