import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
} from 'node:fs/promises';
import path from 'node:path';
import {
  L0_MOUNT_ROOT,
  MOUNT_PATH_MAX_BYTES,
  MOUNT_PATH_SEGMENT_MAX_BYTES,
  MOUNT_PRIVATE_MAX_ENTRIES,
  MOUNT_STAGE_TEMP_NAME,
  type SandboxMounts,
  SESSIONS_MOUNT_TARGET,
} from '@dormice/shared';
import { parseMounts, serializeMounts } from '../mounts';
import {
  MountPublishError,
  MountStageError,
  type ShellMounts,
  type ShellMountVerdict,
  type StagedFile,
} from './executor';

/**
 * The docker executor's declared-mounts half (Dormice#33; design
 * scripts/audit/31-s3-mount-binds-design.md §1.3, §2.1, §6). Kept out of
 * docker.ts on purpose: docker.ts carries only the hooks — one Binds
 * spread, one label, one teardown line, one log branch — so the stock
 * binds (persistentBinds) stay byte-for-byte what they were (P5).
 *
 * Source derivation is the whole security story: every host path below
 * is built by the daemon from its own dataDir, the sandbox id and a
 * schema-checked name (`[a-z0-9-]`, no `:` `,` `/` `..`); no caller ever
 * supplies one (design §4.2 recommendation A).
 */

/**
 * Container label carrying the declaration a shell was born for, in its
 * canonical serialization — set in the same createContainer call as the
 * binds it describes, and only when something is declared, so a shell
 * born without a declaration carries exactly the labels it always did.
 * The wake convergence compares this, not the raw Binds: a skipped
 * sessions source or a dataset digest path would make the bind set
 * disagree with the declaration forever, and every wake would rebuild.
 */
export const MOUNTS_LABEL = 'dormice.mounts';

/**
 * Container label listing the declared targets whose source this shell's
 * birth could not PREPARE (review F3 part 2) — a host error making the
 * sessions directory (a chown refused, a full disk), or a private source
 * the entry limit had no room for (review F6) — as a JSON array, present
 * only when one did. It is what tells "the shell lacks a bind its source
 * could carry" (drift: a swap realizes it) from "the birth tried and
 * failed" (a swap would only fail again): the convergence retries the
 * preparation instead, and swaps only once it succeeds.
 */
export const UNPREPARED_LABEL = 'dormice.mounts.unprepared';

/**
 * A declared source could not be prepared for a reason that is neither
 * the caller's nor the sandbox's tampering: no room under the private
 * sources' entry limit (review F6). Like a host error making the sessions
 * directory, it skips the bind (reported, recorded in UNPREPARED_LABEL)
 * rather than failing the birth.
 */
export class MountPrepareError extends Error {}

/** dataDir/mounts/<id>: every private source of one sandbox, removed with its disk. */
export function privateMountsRoot(dataDir: string, sandboxId: string): string {
  return path.join(dataDir, 'mounts', sandboxId);
}

/** dataDir/mounts/<id>/l0/<name>: one private read-only source. */
export function privateMountDir(
  dataDir: string,
  sandboxId: string,
  name: string,
): string {
  return path.join(privateMountsRoot(dataDir, sandboxId), 'l0', name);
}

/** The persist directory's sessions sub-directory, under the disk's HOME root. */
const SESSIONS_SUBDIR = path.join('.dormice', 'sessions');

/**
 * A declared mount's source whose real directory chain cannot be proven to
 * stay where the daemon derived it: some component under the trusted
 * anchor is a symlink or not a directory, or the whole resolves elsewhere.
 * Never followed, never written through — the bind is skipped (and
 * reported), staging and teardown refuse.
 */
export class UnsafeMountSourceError extends Error {}

/** lstat, or null when the path does not exist. */
async function lstatOrNull(p: string) {
  try {
    return await lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Proves `anchor/segs[0]/…/segs[n-1]` is a chain of real directories that
 * resolves exactly where its spelling says (Dormice#33 review F2). The
 * anchor is the one trusted root — the daemon's configured dataDir —
 * and is resolved once; every component below it is lstat'ed, never
 * followed, so a symlink or a non-directory anywhere in the chain throws
 * UnsafeMountSourceError, and a final realpath comparison catches anything
 * the walk could not (a component swapped between lstat and resolve).
 *
 * Without `create` the walk stops at the first missing component and
 * answers 'absent' (the read-only probes: nothing is made). With it,
 * components from index `create.from` on are made by `create.make` — one
 * level at a time, so a missing parent is never conjured through a link —
 * and re-lstat'ed; components before `from` must already exist.
 */
export async function realDirChain(
  anchor: string,
  segs: readonly string[],
  create?: { from: number; make: (dir: string) => Promise<void> },
): Promise<'ok' | 'absent'> {
  let cur = anchor;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i] as string;
    if (
      seg === '' ||
      seg === '.' ||
      seg === '..' ||
      seg.includes('/') ||
      seg.includes('\0')
    ) {
      throw new UnsafeMountSourceError(
        `refusing mount source segment ${JSON.stringify(seg)} under ${anchor}`,
      );
    }
    cur = path.join(cur, seg);
    let st = await lstatOrNull(cur);
    if (st === null) {
      if (create === undefined || i < create.from) return 'absent';
      try {
        await create.make(cur);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      st = await lstat(cur);
    }
    if (!st.isDirectory()) {
      throw new UnsafeMountSourceError(
        `${cur} is not a real directory (${st.isSymbolicLink() ? 'a symlink' : 'not a directory'})`,
      );
    }
  }
  const want = path.join(await realpath(anchor), ...segs);
  const got = await realpath(cur);
  if (got !== want) {
    throw new UnsafeMountSourceError(`${cur} resolves to ${got}, not ${want}`);
  }
  return 'ok';
}

/**
 * How many trailing components of anchor/segs do not exist yet —
 * realDirChain's read-only half for a budget (review F6): every component
 * that does exist is proven a real directory (UnsafeMountSourceError
 * otherwise) and nothing is made.
 */
async function missingDirs(
  anchor: string,
  segs: readonly string[],
): Promise<number> {
  for (let i = segs.length; i > 0; i--) {
    if ((await realDirChain(anchor, segs.slice(0, i))) === 'ok') {
      return segs.length - i;
    }
  }
  return segs.length;
}

/** The private sources' segments under dataDir: mounts/<id>[/l0[/<name>]]. */
function privateSegs(sandboxId: string, name?: string): string[] {
  return ['mounts', sandboxId, ...(name === undefined ? [] : ['l0', name])];
}

/** mkdir one level, root-owned 0755: the sandbox reads, only the daemon writes. */
const makePrivateDir = async (dir: string) => {
  await mkdir(dir, { mode: 0o755 });
};

/**
 * Makes (when absent) and proves one private source,
 * dataDir/mounts/<id>/l0/<name> — the one door every bind and every
 * staging goes through, so neither ever writes or binds through a planted
 * link in the host-level chain (F2). Answers the directory.
 */
export async function ensurePrivateSource(
  dataDir: string,
  sandboxId: string,
  name: string,
): Promise<string> {
  await realDirChain(dataDir, privateSegs(sandboxId, name), {
    from: 0,
    make: makePrivateDir,
  });
  return privateMountDir(dataDir, sandboxId, name);
}

/**
 * Entries the sandbox's private sources hold right now, the source root
 * dataDir/mounts/<id> ITSELF included (review F6, r4: the root is the
 * sandbox's directory as much as any below it), over a proven chain;
 * nothing when it is absent.
 */
async function privateUsage(
  dataDir: string,
  sandboxId: string,
): Promise<TreeUsage> {
  if ((await realDirChain(dataDir, privateSegs(sandboxId))) === 'absent') {
    return { bytes: 0, entries: 0 };
  }
  const below = await treeUsage(privateMountsRoot(dataDir, sandboxId));
  return { bytes: below.bytes, entries: below.entries + 1 };
}

/**
 * The entries making the private source mounts/<id>/l0/<name> would add:
 * its missing `<id>`, `l0` and `<name>` levels — every level the entry
 * limit counts (the node-wide dataDir/mounts is nobody's). Read-only
 * (review F6: counted before anything is made).
 */
async function newSourceEntries(
  dataDir: string,
  sandboxId: string,
  name: string,
): Promise<number> {
  return Math.min(3, await missingDirs(dataDir, privateSegs(sandboxId, name)));
}

/**
 * A birth's private sources, planned whole before anything is touched
 * (review F6, r4). `need` is what the sandbox's private sources would hold
 * afterwards: what they hold now (the root included), minus every source
 * of a name the declaration no longer carries (reclaimed — `reclaim`),
 * plus every directory the birth would make — the root, `l0` and each
 * declared name still missing (`missing`). `fits` says whether that is
 * within the limit. A plan that makes nothing always fits and is never
 * counted (r5): no source's contents are read — `held`, `freed` and
 * `need` stay 0 — so a birth that only keeps the names already there
 * (adding sessions, dropping a name) binds them as it always could, even
 * when a cached file below them cannot be lstat'ed. A declared name whose
 * source is there but not a real directory is `unsafe` (a safe skip,
 * never made through). UnsafeMountSourceError when the chain down to `l0`
 * itself is not real directories. Read-only.
 */
interface PrivatePlan {
  held: number;
  freed: number;
  adds: number;
  need: number;
  fits: boolean;
  reclaim: string[];
  missing: Set<string>;
  unsafe: Set<string>;
}

async function planPrivateSources(
  dataDir: string,
  sandboxId: string,
  names: readonly string[],
  maxEntries: number,
): Promise<PrivatePlan> {
  const l0Segs = [...privateSegs(sandboxId), 'l0'];
  // dataDir/mounts, <id>, l0: the last two are the sandbox's.
  const chainMissing = Math.min(2, await missingDirs(dataDir, l0Segs));
  const l0 = path.join(dataDir, ...l0Segs);
  const keep = new Set(names);
  const reclaim: string[] = [];
  const reclaimDirs: string[] = [];
  const missing = new Set<string>();
  const unsafe = new Set<string>();
  const present = new Set<string>();
  if (chainMissing === 0) {
    // One level only: the sources themselves, never what they hold.
    for (const entry of await readdir(l0)) {
      const st = await lstat(path.join(l0, entry));
      if (keep.has(entry)) {
        present.add(entry);
        if (!st.isDirectory()) unsafe.add(entry);
        continue;
      }
      reclaim.push(entry);
      if (st.isDirectory()) reclaimDirs.push(entry);
    }
  }
  for (const name of names) if (!present.has(name)) missing.add(name);
  const adds = names.length === 0 ? 0 : chainMissing + missing.size;
  const plan = { adds, reclaim, missing, unsafe };
  if (adds === 0) {
    // Review F6 (r5): nothing to make, nothing to budget — a recursive
    // count here could only turn a birth that needs no room into a failed
    // one (an lstat EIO on an old cached file after the old shell is gone).
    return { ...plan, held: 0, freed: 0, need: 0, fits: true };
  }
  let freed = reclaim.length;
  for (const entry of reclaimDirs) {
    freed += (await treeUsage(path.join(l0, entry))).entries;
  }
  const held = (await privateUsage(dataDir, sandboxId)).entries;
  const need = held - freed + adds;
  return { ...plan, held, freed, need, fits: need <= maxEntries };
}

/** The refusal a plan that does not fit answers for each name it would have made. */
function planRefusal(
  sandboxId: string,
  name: string,
  plan: PrivatePlan,
  maxEntries: number,
): MountPrepareError {
  return new MountPrepareError(
    `private source ${name}: the birth's private sources need ${plan.need} entries (${plan.held} held, ${plan.freed} reclaimable, ${plan.adds} new), limit ${maxEntries} — ${sandboxId}'s tree left as it was`,
  );
}

/**
 * Review F6, the other half of the entry limit: private sources of mounts
 * the declaration no longer names are removed when a shell is born for it
 * — the shell that bound them is gone by then (a birth runs only while no
 * container exists), and the sources are cache (design §2.1): an archive
 * drops them the same way. Without it a sandbox that filled one mount and
 * switched names could never make the new one, and every name it ever
 * declared would keep its directory. Only the names a plan found under a
 * proven `l0`; rm never follows a link it is handed.
 */
async function reclaimSources(
  dataDir: string,
  sandboxId: string,
  names: readonly string[],
  log: (msg: string, fields?: object) => void,
): Promise<void> {
  const l0 = path.join(dataDir, ...privateSegs(sandboxId), 'l0');
  for (const name of names) {
    const backingDir = path.join(l0, name);
    await rm(backingDir, { recursive: true, force: true });
    log('sandbox.mount_source_reclaimed', {
      sandboxId,
      mount: name,
      backingDir,
    });
  }
}

/**
 * Makes (when absent, chowned to the sandbox user) and proves the sessions
 * source <homeRoot>/.dormice/sessions. The HOME root is the daemon's
 * (dataDir/mnt/<id>[/upper]) and must already exist; .dormice and sessions
 * below it are sandbox-controlled disk content, made only when absent,
 * never followed. UnsafeMountSourceError when the chain is not real
 * directories (the sandbox's doing — a safe skip); any other error is a
 * failed preparation.
 */
async function prepareSessionsSource(ctx: {
  dataDir: string;
  homeRoot: () => Promise<string>;
  ensureOwnDir: (dir: string) => Promise<boolean>;
}): Promise<string> {
  const homeRoot = await ctx.homeRoot();
  const home = homeSegs(ctx.dataDir, homeRoot);
  const found = await realDirChain(
    ctx.dataDir,
    [...home, '.dormice', 'sessions'],
    {
      from: home.length,
      make: async (d) => {
        if (!(await ctx.ensureOwnDir(d))) {
          throw new UnsafeMountSourceError(`${d} is not a directory`);
        }
      },
    },
  );
  if (found === 'absent') {
    throw new UnsafeMountSourceError(`HOME root ${homeRoot} is absent`);
  }
  return path.join(homeRoot, SESSIONS_SUBDIR);
}

/** A HOME root's segments under dataDir (mnt/<id>, or mnt/<id>/upper on an overlay disk). */
function homeSegs(dataDir: string, homeRoot: string): string[] {
  const rel = path.relative(dataDir, homeRoot);
  if (rel === '' || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') {
    throw new UnsafeMountSourceError(`${homeRoot} is outside ${dataDir}`);
  }
  return rel.split(path.sep);
}

export interface DeclaredBindsContext {
  dataDir: string;
  /** The HOME root on the disk (legacy: the mountpoint; overlay: upper) — persistentBinds' derivation. */
  homeRoot: () => Promise<string>;
  /** docker.ts ensureOwnDir: lstat, never follow, create and chown 1000 when absent. */
  ensureOwnDir: (dir: string) => Promise<boolean>;
  log: (msg: string, fields?: object) => void;
  /** The private sources' entry limit (MOUNT_PRIVATE_MAX_ENTRIES unless a test lowers it). */
  maxEntries?: number;
}

/** What a declaration adds to a birth: its binds, and the targets whose source could not be prepared (UNPREPARED_LABEL). */
export interface DeclaredBinds {
  binds: string[];
  unprepared: string[];
}

/**
 * The binds a declaration adds to a shell, appended after the stock ones.
 * No declaration → none (the P5 guarantee lives here and in the caller's
 * spread). The private sources are planned whole before any is touched
 * (review F6, r4): what the sandbox holds (its source root included),
 * minus the sources of names the declaration no longer carries, plus every
 * directory the birth would make. Within the entry limit, those sources
 * are reclaimed and the missing ones made; past it, nothing is reclaimed
 * or made — names already there still bind, the missing ones are skipped
 * recorded unprepared (sandbox.mounts_prepare_refused). A birth that makes
 * no new directory is not counted at all (r5): it binds what is there. Readonly sources
 * are daemon-owned: a link or non-directory among them is a safe skip, any
 * other failure fails the birth. Clearing a declaration (`{}`) births no
 * plan at all, so nothing is reclaimed: an old cache stays — and keeps
 * counting against the entry and byte limits — until a birth with a
 * non-empty declaration, an archive or a destroy. The sessions source lives on
 * sandbox-controlled disk content and is a seed, never a gate: a planted
 * symlink skips it (a safe skip, exactly as persistentBinds does), a host
 * error preparing it skips it recorded unprepared (review F3 part 2).
 */
export async function declaredBinds(
  sandboxId: string,
  mounts: SandboxMounts | undefined,
  ctx: DeclaredBindsContext,
): Promise<DeclaredBinds> {
  const out: DeclaredBinds = { binds: [], unprepared: [] };
  if (!mounts) return out;
  const skip = (
    mountPath: string,
    backingDir: string,
    err: unknown,
    cause: 'unsafe' | 'unprepared',
  ) => {
    if (cause === 'unprepared') out.unprepared.push(mountPath);
    ctx.log('sandbox.mount_skipped', {
      sandboxId,
      mountPath,
      backingDir,
      cause,
      reason: err instanceof Error ? err.message : String(err),
    });
  };
  const readonly = mounts.readonly ?? [];
  for (const m of readonly) {
    if (m.source.kind === 'dataset') {
      // Stage 1b (design §2.1): the fleet dataset registry and
      // ensureDatasetSnapshot do not exist yet. The routes refuse every
      // dataset name before a birth gets here; reaching this is a caller
      // that skipped them — refused before anything is touched.
      throw new Error(
        `${sandboxId}: dataset mount ${m.name} (${m.source.dataset}) — dataset snapshots are not implemented on this node yet`,
      );
    }
  }
  const names = readonly.map((m) => m.name);
  const maxEntries = ctx.maxEntries ?? MOUNT_PRIVATE_MAX_ENTRIES;
  // Review F6 (r4): one plan for the whole birth — reclaim and every new
  // directory counted together, before any is touched. It fits: reclaim,
  // then make. It does not: nothing is reclaimed or made — the names
  // already there still bind, the missing ones are recorded unprepared.
  let plan: PrivatePlan | null = null;
  try {
    plan = await planPrivateSources(ctx.dataDir, sandboxId, names, maxEntries);
  } catch (err) {
    if (!(err instanceof UnsafeMountSourceError)) throw err;
    ctx.log('sandbox.mounts_remove_refused', {
      sandboxId,
      backingDir: path.join(privateMountsRoot(ctx.dataDir, sandboxId), 'l0'),
      reason: err.message,
    });
    for (const name of names) {
      skip(
        `${L0_MOUNT_ROOT}/${name}`,
        privateMountDir(ctx.dataDir, sandboxId, name),
        err,
        'unsafe',
      );
    }
  }
  if (plan !== null) {
    if (plan.fits) {
      await reclaimSources(ctx.dataDir, sandboxId, plan.reclaim, ctx.log);
    } else {
      ctx.log('sandbox.mounts_prepare_refused', {
        sandboxId,
        held: plan.held,
        reclaimable: plan.freed,
        adds: plan.adds,
        limit: maxEntries,
        missing: [...plan.missing],
      });
    }
    for (const name of names) {
      const target = `${L0_MOUNT_ROOT}/${name}`;
      const backingDir = privateMountDir(ctx.dataDir, sandboxId, name);
      if (!plan.fits && plan.missing.has(name)) {
        skip(
          target,
          backingDir,
          planRefusal(sandboxId, name, plan, maxEntries),
          'unprepared',
        );
        continue;
      }
      // Root-owned, 0755: the sandbox reads it, only the daemon writes
      // it. Made (only when the plan fits) and proven one level at a time
      // under dataDir (F2).
      try {
        const dir = await ensurePrivateSource(ctx.dataDir, sandboxId, name);
        out.binds.push(`${dir}:${target}:ro`);
      } catch (err) {
        if (!(err instanceof UnsafeMountSourceError)) throw err;
        skip(target, backingDir, err, 'unsafe');
      }
    }
  }
  if (mounts.sessions === true) {
    try {
      const dir = await prepareSessionsSource(ctx);
      out.binds.push(`${dir}:${SESSIONS_MOUNT_TARGET}`);
    } catch (err) {
      const backingDir = await ctx
        .homeRoot()
        .then((root) => path.join(root, SESSIONS_SUBDIR))
        .catch(() => '(unknown)');
      skip(
        SESSIONS_MOUNT_TARGET,
        backingDir,
        err,
        err instanceof UnsafeMountSourceError ? 'unsafe' : 'unprepared',
      );
    }
  }
  return out;
}

/**
 * Prepares one declared target's source again, as a birth for `declared`
 * would — the convergence's retry for a target its shell's birth recorded
 * unprepared (review F3 part 2). Throws whatever the birth's preparation
 * would have skipped on. A private target is only PLANNED here (review F6,
 * r4): the birth's whole plan for `declared` must fit now, but nothing is
 * reclaimed or made — the swap's own birth does that, all of it or none.
 */
export async function prepareDeclaredTarget(
  sandboxId: string,
  target: string,
  declared: SandboxMounts | null,
  ctx: Omit<DeclaredBindsContext, 'log'>,
): Promise<void> {
  if (target === SESSIONS_MOUNT_TARGET) {
    await prepareSessionsSource(ctx);
    return;
  }
  const name = target.startsWith(`${L0_MOUNT_ROOT}/`)
    ? target.slice(L0_MOUNT_ROOT.length + 1)
    : '';
  if (!L0_NAME.test(name)) {
    throw new UnsafeMountSourceError(`${target} is no declared target`);
  }
  const names = (declared?.readonly ?? []).flatMap((m) =>
    m.source.kind === 'private' ? [m.name] : [],
  );
  if (!names.includes(name)) {
    throw new UnsafeMountSourceError(`${target} is no declared target`);
  }
  const maxEntries = ctx.maxEntries ?? MOUNT_PRIVATE_MAX_ENTRIES;
  const plan = await planPrivateSources(
    ctx.dataDir,
    sandboxId,
    names,
    maxEntries,
  );
  if (plan.unsafe.has(name)) {
    throw new UnsafeMountSourceError(
      `${privateMountDir(ctx.dataDir, sandboxId, name)} is not a directory`,
    );
  }
  if (!plan.fits && plan.missing.has(name)) {
    throw planRefusal(sandboxId, name, plan, maxEntries);
  }
}

/** Where a declared target's source must be: the Binds string the daemon derives, and its chain under dataDir. */
interface DerivedBind {
  bind: string;
  segs: string[];
}

/** The container-side spelling of a mount name that the daemon derives sources for. */
const L0_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * The bind the daemon itself derives for a declared container target —
 * `/mnt/l0/<name>` is a private source (dataset snapshots are stage 1b
 * and never bound yet), `/mnt/session/sessions` the disk's sessions
 * directory — or null for a target no derivation produces. Shared by the
 * restart re-verification (F1) and the convergence's tuple check (F3), so
 * both hold a shell to the very string a birth would write.
 */
async function derivedBind(
  sandboxId: string,
  target: string,
  ctx: { dataDir: string; homeRoot: () => Promise<string> },
): Promise<DerivedBind | null> {
  if (target === SESSIONS_MOUNT_TARGET) {
    const homeRoot = await ctx.homeRoot();
    return {
      bind: `${path.join(homeRoot, SESSIONS_SUBDIR)}:${target}`,
      segs: [...homeSegs(ctx.dataDir, homeRoot), '.dormice', 'sessions'],
    };
  }
  const name = target.startsWith(`${L0_MOUNT_ROOT}/`)
    ? target.slice(L0_MOUNT_ROOT.length + 1)
    : '';
  if (!L0_NAME.test(name)) return null;
  return {
    bind: `${privateMountDir(ctx.dataDir, sandboxId, name)}:${target}:ro`,
    segs: privateSegs(sandboxId, name),
  };
}

/**
 * Review F1: the declared binds of a surviving (exited) shell that cannot
 * be proven safe right now. Docker re-resolves every bind source when it
 * starts an existing container, so the lstat checks a birth made say
 * nothing about a restart — the sandbox ran in between, and the sessions
 * source sits on disk content it controls. Each declared bind must still
 * be exactly the derived string, and its source a chain of real
 * directories under dataDir; an absent source counts as unproven too
 * (docker would conjure it root-owned). Stock binds are not this
 * function's business: a shell without declared binds costs nothing here.
 */
export async function unprovenDeclaredBinds(
  sandboxId: string,
  binds: string[] | null | undefined,
  ctx: { dataDir: string; homeRoot: () => Promise<string> },
): Promise<Array<{ bind: string; reason: string }>> {
  const unproven: Array<{ bind: string; reason: string }> = [];
  for (const bind of binds ?? []) {
    const target = bind.split(':')[1];
    if (target === undefined || !isDeclaredTarget(target)) continue;
    try {
      const want = await derivedBind(sandboxId, target, ctx);
      if (want === null || want.bind !== bind) {
        unproven.push({
          bind,
          reason: `not the derived bind ${want?.bind ?? '(none)'}`,
        });
      } else if ((await realDirChain(ctx.dataDir, want.segs)) === 'absent') {
        unproven.push({ bind, reason: 'source absent' });
      }
    } catch (err) {
      if (!(err instanceof UnsafeMountSourceError)) throw err;
      unproven.push({ bind, reason: err.message });
    }
  }
  return unproven;
}

/**
 * The labels a declaration adds to the createContainer call; none when
 * nothing is declared. UNPREPARED_LABEL only when the birth recorded a
 * target it could not prepare.
 */
export function declaredLabels(
  mounts: SandboxMounts | undefined,
  unprepared: readonly string[] = [],
): Record<string, string> {
  if (!mounts) return {};
  return {
    [MOUNTS_LABEL]: serializeMounts(mounts),
    ...(unprepared.length > 0
      ? { [UNPREPARED_LABEL]: JSON.stringify([...unprepared].sort()) }
      : {}),
  };
}

/** Whether a bind's container target is one a declaration owns. */
export function isDeclaredTarget(target: string): boolean {
  return (
    target.startsWith(`${L0_MOUNT_ROOT}/`) || target === SESSIONS_MOUNT_TARGET
  );
}

/**
 * The UNPREPARED_LABEL of a shell: the declared targets its birth could
 * not prepare. Unreadable (hand-edited) reads as none — the absent bind
 * is then judged drift, one honest rebuild.
 */
function unpreparedOf(label: string | undefined): Set<string> {
  if (label === undefined) return new Set();
  try {
    const v: unknown = JSON.parse(label);
    return new Set(
      Array.isArray(v)
        ? v.filter((t): t is string => typeof t === 'string')
        : [],
    );
  } catch {
    return new Set();
  }
}

/**
 * The shell's mounts as docker holds them (review F3): the label it was
 * born with — its intent — and, per declared target, whether its actual
 * Binds carry exactly the tuple the daemon derives. A target with no bind
 * is told apart by its source as it stands now: unusable (a link, a
 * non-directory) is a safe skip — rebuilding would skip again, so it is
 * not drift. A target the birth recorded UNPREPARED (a host error, no
 * room under the entry limit — review F3 part 2) is 'unprepared' while its
 * source still is not there: a rebuild would only fail the same way, so
 * the shell is kept; given `reprepare` (the cold wake's convergence) the
 * preparation is retried first, and once it succeeds the target is drift
 * — one swap realizes it. An ordinary host error probing such a source
 * (an lstat EIO — r4) is the same "still not prepared", logged
 * sandbox.mount_probe_failed, never a thrown read. Any other usable or
 * absent source is drift.
 * Without `reprepare` the probe makes nothing. A label that does not
 * parse (hand-edited, or a future build's spelling) reads as "born for
 * nothing", which the convergence answers with one honest rebuild.
 */
export async function readShellMounts(
  sandboxId: string,
  labels: Record<string, string> | null | undefined,
  binds: string[] | null | undefined,
  ctx: {
    dataDir: string;
    homeRoot: () => Promise<string>;
    log: (msg: string, fields?: object) => void;
    /** Retries a recorded-unprepared target's preparation for the label's declaration (prepareDeclaredTarget); absent = read-only. */
    reprepare?: (
      target: string,
      declared: SandboxMounts | null,
    ) => Promise<void>;
  },
): Promise<ShellMounts> {
  const label = labels?.[MOUNTS_LABEL];
  let declared: SandboxMounts | null = null;
  if (label !== undefined) {
    try {
      declared = parseMounts(label);
    } catch (err) {
      ctx.log(
        `${sandboxId}: unreadable ${MOUNTS_LABEL} label, treated as none`,
        { error: err instanceof Error ? err.message : String(err) },
      );
    }
  }
  const unprepared = unpreparedOf(labels?.[UNPREPARED_LABEL]);
  const carried = new Map<string, string[]>();
  for (const bind of binds ?? []) {
    const target = bind.split(':')[1];
    if (target === undefined || !isDeclaredTarget(target)) continue;
    carried.set(target, [...(carried.get(target) ?? []), bind]);
  }
  const targets: Record<string, ShellMountVerdict> = {};
  const judge = async (target: string): Promise<ShellMountVerdict> => {
    const have = carried.get(target) ?? [];
    carried.delete(target);
    if (have.length > 0) {
      const want = await derivedBind(sandboxId, target, ctx).catch((err) => {
        if (err instanceof UnsafeMountSourceError) return null;
        throw err;
      });
      return have.length === 1 && want !== null && have[0] === want.bind
        ? 'mounted'
        : 'drifted';
    }
    // No bind: the source as it stands now decides. Review F3 part 2
    // (r4): the probe is the birth's own preparation walk, so an
    // ordinary host error there (an lstat EIO) is what the birth skipped
    // on — on a target it recorded unprepared, it means "still not
    // prepared": retried below, never a thrown read that aborts the
    // cold wake before its retry. On any other target it stays the error
    // it is — a shell is never swapped away on a probe nobody explained.
    let backingDir = '(unknown)';
    let found: 'ok' | 'absent';
    try {
      const want = await derivedBind(sandboxId, target, ctx);
      if (want === null) return 'skipped';
      backingDir = want.bind.split(':')[0] as string;
      found = await realDirChain(ctx.dataDir, want.segs);
    } catch (err) {
      if (err instanceof UnsafeMountSourceError) return 'skipped';
      if (!unprepared.has(target)) throw err;
      ctx.log('sandbox.mount_probe_failed', {
        sandboxId,
        mountPath: target,
        backingDir,
        reason: err instanceof Error ? err.message : String(err),
      });
      found = 'absent';
    }
    if (found === 'ok' || !unprepared.has(target)) return 'drifted';
    if (ctx.reprepare === undefined) return 'unprepared';
    try {
      await ctx.reprepare(target, declared);
      return 'drifted';
    } catch (err) {
      if (err instanceof UnsafeMountSourceError) return 'skipped';
      ctx.log('sandbox.mount_prepare_failed', {
        sandboxId,
        mountPath: target,
        backingDir,
        reason: err instanceof Error ? err.message : String(err),
      });
      return 'unprepared';
    }
  };
  for (const m of declared?.readonly ?? []) {
    const target = `${L0_MOUNT_ROOT}/${m.name}`;
    if (m.source.kind === 'dataset') {
      // Stage 1b stub: no dataset is ever bound yet, so its source cannot
      // be checked — a bind there is someone else's, an absence a skip.
      targets[target] = carried.has(target) ? 'drifted' : 'skipped';
      carried.delete(target);
      continue;
    }
    targets[target] = await judge(target);
  }
  if (declared?.sessions === true) {
    targets[SESSIONS_MOUNT_TARGET] = await judge(SESSIONS_MOUNT_TARGET);
  }
  // Declared-target binds the label does not account for.
  for (const target of carried.keys()) targets[target] = 'drifted';
  return { declared, targets };
}

/** What a private-source tree holds: regular-file bytes, and entries (files, directories, anything else) below the root. */
export interface TreeUsage {
  bytes: number;
  entries: number;
}

/**
 * Usage under dir (lstat: symlinks are never followed); zero when absent.
 * Given `sweep` (staging's own scan, review F5 part 2, r5), a regular file
 * spelled MOUNT_STAGE_TEMP_NAME — a temp an earlier failed staging could
 * not remove, never a published file (the spelling is reserved) — is
 * handed to it first, and not counted once it answers removed.
 */
async function treeUsage(
  dir: string,
  sweep?: (temp: string) => Promise<boolean>,
): Promise<TreeUsage> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { bytes: 0, entries: 0 };
    }
    throw err;
  }
  const total: TreeUsage = { bytes: 0, entries: names.length };
  for (const name of names) {
    const p = path.join(dir, name);
    const st = await lstat(p);
    if (st.isDirectory()) {
      const sub = await treeUsage(p, sweep);
      total.bytes += sub.bytes;
      total.entries += sub.entries;
    } else if (st.isFile()) {
      if (
        sweep !== undefined &&
        MOUNT_STAGE_TEMP_NAME.test(name) &&
        (await sweep(p))
      ) {
        total.entries--;
        continue;
      }
      total.bytes += st.size;
    }
  }
  return total;
}

/**
 * A relative mount path as segments, by exactly mountFilePathSchema's rule
 * (review F5): no '', '.' or '..' segment, no absolute, no NUL, no segment
 * past NAME_MAX, none spelled like a staging temp (MOUNT_STAGE_TEMP_NAME,
 * reserved — r5). Everything else — `..notes`, `...`, a leading dot — is an
 * ordinary name, joined under a proven-real mount directory, so it cannot
 * leave it. Refused again here (the daemon runs as root) and as a
 * MountStageError, so a route answers 400, never 500.
 */
function segmentsOf(rel: string): string[] {
  const segs = rel.split('/');
  if (
    rel === '' ||
    rel.startsWith('/') ||
    rel.includes('\0') ||
    segs.some(
      (s) =>
        s === '' ||
        s === '.' ||
        s === '..' ||
        Buffer.byteLength(s) > MOUNT_PATH_SEGMENT_MAX_BYTES ||
        MOUNT_STAGE_TEMP_NAME.test(s),
    )
  ) {
    throw new MountStageError(`invalid mount path: ${rel}`, 'invalid');
  }
  return segs;
}

/**
 * The temp's basename: fixed length whatever the target's (review F5 — a
 * 255-byte name plus a prefix would be ENAMETOOLONG), spelled
 * MOUNT_STAGE_TEMP_NAME — reserved, so a leftover one is known garbage (r5).
 */
const STAGE_TEMP_BYTES = Buffer.byteLength('.stage-0123456789abcdef.tmp');

/**
 * The temp a file is written to before its rename: same directory (rename
 * stays atomic), short and fixed-length (STAGE_TEMP_BYTES).
 */
function stageTempName(): string {
  return `.stage-${randomBytes(8).toString('hex')}.tmp`;
}

/** An error's message, for a log field or a refusal. */
const reasonOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * Review F5: the longest host path staging `target` spells — the target
 * itself, or its temp beside it — in UTF-8 bytes. The schema bounds only
 * the relative path; this is the bound the kernel applies.
 */
function hostPathBytes(target: string): number {
  return Math.max(
    Buffer.byteLength(target),
    Buffer.byteLength(path.dirname(target)) + 1 + STAGE_TEMP_BYTES,
  );
}

/**
 * ENAMETOOLONG as the caller's 400 — a host whose own PATH_MAX is shorter
 * than MOUNT_PATH_MAX_BYTES (not Linux) still never answers 500.
 */
function nameTooLong(mount: string, err: unknown): MountStageError | null {
  return (err as NodeJS.ErrnoException)?.code === 'ENAMETOOLONG'
    ? new MountStageError(
        `mount ${mount}: ${(err as Error).message}`,
        'invalid',
      )
    : null;
}

/**
 * Review F5 part 1 (r5): a staging that failed before publishing anything
 * and could not take back what it made — the tree is NOT as it was, so the
 * answer is never the 4xx a refusal is. A MountPublishError (the routes'
 * 500 with both lists): nothing published but the files the target
 * already held byte for byte, every other one unpublished, and the
 * recovery spelled out — the next staging tries again to remove leftover
 * temps before its quota check, so once the host lets it the batch
 * retried whole needs no more room than this try did; a temp the host
 * still refuses stays counted (r6: never promised removed). The batch
 * whole is the ONLY recovery offered here (r7): this path never syncs a
 * directory, so `published` (bytes already in place) says nothing of
 * their durability — an earlier try whose directory fsync failed may
 * have left them unsynced, and staging only the unpublished ones would
 * sync only THEIR directories.
 */
function notTakenBack(
  mount: string,
  err: unknown,
  left: readonly string[],
  batch: ReadonlyMap<string, Buffer>,
  same: ReadonlySet<string>,
): MountPublishError {
  return new MountPublishError(
    `mount ${mount}: staging failed before anything was published (${reasonOf(err)}), and ${left.length} temp(s) or directories it made could not be removed (logged sandbox.mount_cleanup_failed) — no file changed; the next staging into this sandbox tries again to remove leftover temps before its quota check (one the host still refuses stays counted) — retry the batch whole (files already holding their bytes are not rewritten and cost no quota; every directory it lands in is synced again); staging only the unpublished ones would not sync the directories of those listed as published, whose durability this try never confirmed`,
    [...same],
    [...batch.keys()].filter((rel) => !same.has(rel)),
  );
}

/**
 * Takes back what a failed staging made: its temps, then the directories
 * it made — the source's own levels included (review F5 part 1, r4) —
 * deepest first; one that is not empty (a published file in it) stays, as
 * it should. Best effort, never silent (F5 part 2, r4): what could not be
 * removed is answered — and logged sandbox.mount_cleanup_failed — so no
 * caller promises a cleanup the host refused.
 */
async function takeBack(
  temps: Iterable<string>,
  made: Iterable<string>,
  log: (msg: string, fields?: object) => void,
  where: { sandboxId: string; mount: string },
): Promise<string[]> {
  const left: Array<{ path: string; reason: string }> = [];
  await Promise.all(
    [...temps].map((tmp) =>
      rm(tmp, { force: true }).catch((err) => {
        left.push({ path: tmp, reason: reasonOf(err) });
      }),
    ),
  );
  const dirs = [...made].sort((a, b) => b.length - a.length);
  for (const d of dirs) {
    await rmdir(d).catch((err) => {
      const code = (err as NodeJS.ErrnoException).code;
      // Not empty: a published file (or a temp already reported) keeps
      // it. Gone: nothing to take back.
      if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOENT') {
        return;
      }
      left.push({ path: d, reason: reasonOf(err) });
    });
  }
  if (left.length > 0) {
    log('sandbox.mount_cleanup_failed', { ...where, left });
  }
  return left.map((l) => l.path);
}

/**
 * Host-side staging into one private source (design §2.1 stage 1a). The
 * batch is one set (review F7): a path given twice, or running through
 * another path of the batch, is a conflict — the schema already refused
 * both, refused again here. The whole batch is checked before anything is
 * made or written (review F6: the source's own directories included) —
 * conflicts and host-path lengths first (F5), then the quota at the
 * staging PEAK: every replaced file and its replacement coexist until the
 * renames, so the bytes held before plus every incoming byte must fit,
 * and so must the entries held before plus every temp, every new
 * directory of the batch and the source's own missing `<id>`/`l0`/`<name>`
 * levels (the source root `<id>` counts as an entry, r4). Temps an
 * earlier failed staging of the sandbox could not remove are removed just
 * before that check rather than counted (r5: the spelling is reserved, so
 * they are never published files) — the one thing a refusal takes away;
 * otherwise it leaves the tree exactly as it was. Then two phases:
 * every file written to a short same-directory temp ('wx', fsynced) — any
 * failure removes the temps and every directory this call made, the
 * source's own levels included, and publishes nothing — then every temp
 * renamed over its target and each directory fsynced. Each rename is
 * atomic on its own (design §2.1: single-file atomic); a failure among
 * them removes every temp not yet renamed and throws MountPublishError
 * naming what was published and what was not (F5 part 2); so does a
 * directory fsync failing — then only the batch retried whole syncs
 * every directory again (r6). ENAMETOOLONG
 * from the host (its own PATH_MAX shorter than MOUNT_PATH_MAX_BYTES)
 * anywhere before a first rename lands — source levels, quota scan,
 * directories, temps, that first rename — is MountStageError('invalid'),
 * the tree taken back to what it was but for the earlier temps swept
 * above (F5 part 1, r4; r6) — only when the take-
 * back succeeded (r5): one the host refused leaves the tree changed, so
 * any failure before a first rename lands is then a MountPublishError
 * naming nothing published, the leftovers counted in its message. Only regular files
 * are ever created; a path that
 * runs through anything that is not a real directory, or ends on anything
 * that is not a regular file, is a conflict. Callers serialize per
 * sandbox (the routes' keyed lock) — the temp sweep relies on it: no
 * other staging of the sandbox has a temp in flight.
 */
export async function stagePrivateFiles(opts: {
  dataDir: string;
  sandboxId: string;
  mount: string;
  files: StagedFile[];
  quotaBytes: number;
  maxEntries?: number;
  log: (msg: string, fields?: object) => void;
}): Promise<{ stagedBytes: number }> {
  const { dataDir, sandboxId, mount, files, quotaBytes } = opts;
  const maxEntries = opts.maxEntries ?? MOUNT_PRIVATE_MAX_ENTRIES;
  const root = privateMountsRoot(dataDir, sandboxId);
  const mountDir = privateMountDir(dataDir, sandboxId, mount);
  const batch = new Map<string, Buffer>();
  for (const f of files) {
    segmentsOf(f.path);
    if (batch.has(f.path)) {
      throw new MountStageError(
        `mount ${mount}: ${f.path} appears more than once in the batch`,
        'conflict',
      );
    }
    batch.set(f.path, f.content);
  }
  for (const rel of batch.keys()) {
    const segs = rel.split('/');
    for (let i = 1; i < segs.length; i++) {
      const parent = segs.slice(0, i).join('/');
      if (batch.has(parent)) {
        throw new MountStageError(
          `mount ${mount}: ${rel} runs through ${parent}, a file of the same batch`,
          'conflict',
        );
      }
    }
    // F5: before any lstat could answer ENAMETOOLONG.
    const bytes = hostPathBytes(path.join(mountDir, rel));
    if (bytes > MOUNT_PATH_MAX_BYTES) {
      throw new MountStageError(
        `mount ${mount}: ${rel} needs a ${bytes}-byte host path, limit ${MOUNT_PATH_MAX_BYTES}`,
        'invalid',
      );
    }
  }
  // Everything this call makes — the source's own missing levels below
  // dataDir/mounts (that node-wide anchor is never taken back: another
  // sandbox's staging may be walking through it), the batch's new
  // directories, its temps — so a refusal or a failure before anything is
  // published takes back exactly that (review F5 part 1, r4).
  const made = new Set<string>();
  const written: Array<{ rel: string; tmp: string; target: string }> = [];
  // Review F5 part 2 (r4): files whose target already holds exactly the
  // incoming bytes — published by an earlier attempt of this very batch.
  // They cost no temp, no byte and no entry, and are not rewritten, so the
  // original batch retried whole needs no more room at its peak than its
  // first attempt did: the retry converges at the quota's edge too.
  const same = new Set<string>();
  let before: TreeUsage;
  let replaced = 0;
  let incoming = 0;
  try {
    // F2 + F6: the chain dataDir/mounts/<id>/l0/<mount> is proven — every
    // level that exists a real directory — but nothing is made yet; the
    // levels it lacks are counted with the batch.
    const sourceAdds = await newSourceEntries(dataDir, sandboxId, mount);
    // Directories the batch will create, relative to the mount — each one
    // more entry.
    const newDirs = new Set<string>();
    for (const rel of batch.keys()) {
      const segs = segmentsOf(rel);
      let cur = mountDir;
      for (let i = 0; i < segs.length; i++) {
        cur = path.join(cur, segs[i] as string);
        const last = i === segs.length - 1;
        const st = sourceAdds > 0 ? null : await lstatOrNull(cur);
        if (st === null) {
          for (let j = i + 1; j < segs.length; j++) {
            newDirs.add(segs.slice(0, j).join('/'));
          }
          break;
        }
        if (last ? !st.isFile() : !st.isDirectory()) {
          throw new MountStageError(
            `mount ${mount}: ${rel} runs into ${path.relative(mountDir, cur)}, which is not a ${last ? 'regular file' : 'directory'}`,
            'conflict',
          );
        }
        if (last) {
          const content = batch.get(rel) as Buffer;
          if (
            st.size === content.length &&
            (await readFile(cur)).equals(content)
          ) {
            // Already exactly these bytes: left as it is (r4).
            same.add(rel);
          } else {
            replaced += st.size;
          }
        }
      }
    }
    for (const [rel, b] of batch) if (!same.has(rel)) incoming += b.length;
    const temps = batch.size - same.size;
    // Review F5 part 2 (r5): a temp an earlier staging of this sandbox
    // could not remove (its cleanup refused by the host) is garbage, never
    // a published file — removed here, before the quota is checked, so the
    // batch retried needs no more room than its first try did. One the
    // host still refuses stays counted as held, logged.
    const swept: string[] = [];
    const stuck: Array<{ path: string; reason: string }> = [];
    // The source root itself is an entry too (r4) — held when it exists,
    // one of sourceAdds when it does not.
    const below = await treeUsage(root, async (tmp) => {
      try {
        await rm(tmp, { force: true });
        swept.push(tmp);
        return true;
      } catch (err) {
        stuck.push({ path: tmp, reason: reasonOf(err) });
        return false;
      }
    });
    if (swept.length > 0) {
      opts.log('sandbox.mount_temps_swept', { sandboxId, mount, swept });
    }
    if (stuck.length > 0) {
      opts.log('sandbox.mount_cleanup_failed', {
        sandboxId,
        mount,
        left: stuck,
      });
    }
    before = {
      bytes: below.bytes,
      entries: below.entries + (sourceAdds < 3 ? 1 : 0),
    };
    const peakBytes = before.bytes + incoming;
    if (peakBytes > quotaBytes) {
      throw new MountStageError(
        `staging needs ${peakBytes} bytes at its peak in ${sandboxId}'s private mounts (${before.bytes} held, ${incoming} incoming, ${replaced} of them replaced only after the write), quota ${quotaBytes}`,
        'quota',
      );
    }
    const peakEntries = before.entries + sourceAdds + newDirs.size + temps;
    if (peakEntries > maxEntries) {
      throw new MountStageError(
        `staging needs ${peakEntries} entries at its peak in ${sandboxId}'s private mounts (${before.entries} held, ${sourceAdds} for the source, ${newDirs.size} directories, ${temps} files), limit ${maxEntries}`,
        'quota',
      );
    }
    const anchor = path.join(dataDir, 'mounts');
    await realDirChain(dataDir, privateSegs(sandboxId, mount), {
      from: 0,
      make: async (d) => {
        await makePrivateDir(d);
        if (d !== anchor) made.add(d);
      },
    });
    // Phase 1: every file into its temp. Nothing is published yet. The
    // batch's directories are made one level at a time, each recorded —
    // a recursive mkdir failing halfway would leave levels nobody knows.
    for (const [rel, content] of batch) {
      if (same.has(rel)) continue;
      const target = path.join(mountDir, rel);
      let dir = mountDir;
      for (const seg of rel.split('/').slice(0, -1)) {
        dir = path.join(dir, seg);
        try {
          await mkdir(dir, { mode: 0o755 });
          made.add(dir);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
      }
      const tmp = path.join(dir, stageTempName());
      const fh = await open(tmp, 'wx', 0o644);
      written.push({ rel, tmp, target });
      try {
        await fh.writeFile(content);
        await fh.sync();
      } finally {
        await fh.close();
      }
    }
  } catch (err) {
    const left = await takeBack(
      written.map((w) => w.tmp),
      made,
      opts.log,
      { sandboxId, mount },
    );
    // A host whose own PATH_MAX is shorter than MOUNT_PATH_MAX_BYTES
    // answers ENAMETOOLONG from any step above — the source's levels, the
    // quota scan, a directory, a temp: the caller's 400, tree as it was
    // but for an earlier staging's temps the sweep already removed (r6).
    // Only when it IS as it was (review F5 part 1, r5): a take-back the
    // host refused is ours, a 500 that says so — never a 4xx.
    if (left.length === 0) throw nameTooLong(mount, err) ?? err;
    throw notTakenBack(mount, err, left, batch, same);
  }
  // Phase 2: the renames — each one atomic on its own — then each touched
  // directory made durable.
  const published: string[] = [];
  // Every directory the batch lands in — an already-identical file's too:
  // a retry after a failed directory fsync is what makes that durable.
  const dirs = new Set<string>(
    [...same].map((rel) => path.dirname(path.join(mountDir, rel))),
  );
  const syncDirs = async () => {
    for (const dir of dirs) {
      const dh = await open(dir, 'r');
      try {
        await dh.sync();
      } finally {
        await dh.close();
      }
    }
  };
  try {
    for (const { rel, tmp, target } of written) {
      await rename(tmp, target);
      published.push(rel);
      dirs.add(path.dirname(target));
    }
  } catch (err) {
    const unpublished = written.slice(published.length);
    const left = await takeBack(
      unpublished.map((w) => w.tmp),
      made,
      opts.log,
      { sandboxId, mount },
    );
    // Nothing published and everything taken back: the batch failed as a
    // whole, the tree as it was (less swept earlier temps, r6) —
    // ENAMETOOLONG there (a temp that fit, a
    // target that does not on this host) is the caller's 400 like any
    // refusal (F5 part 1). A take-back the host refused (r5) is not that:
    // a 500 saying no file changed but leftovers remain.
    if (published.length === 0) {
      if (left.length > 0) throw notTakenBack(mount, err, left, batch, same);
      const refused = nameTooLong(mount, err);
      if (refused !== null) throw refused;
    }
    // The published ones made durable as far as the host lets us; a
    // failure here is reported with the rest, never swallowed (r4), and
    // narrows the recovery to the batch whole (r6).
    const syncFailed = await syncDirs().then(
      () => null,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    const reason = err instanceof Error ? err.message : String(err);
    opts.log('sandbox.mount_publish_failed', {
      sandboxId,
      mount,
      published: published.length,
      unpublished: unpublished.length,
      reason,
      ...(syncFailed === null ? {} : { syncFailed }),
      ...(left.length === 0 ? {} : { leftover: left.length }),
    });
    const cleanup =
      left.length === 0
        ? 'every unpublished temp is removed'
        : `${left.length} leftover temp(s) or directories could not be removed (logged sandbox.mount_cleanup_failed; the next staging into this sandbox tries again to remove leftover temps before its quota check — one the host still refuses stays counted)`;
    // Recovery (r6): staging only the unpublished ones syncs only THEIR
    // directories — enough when the published ones' directories were
    // synced here, not when that failed too: then the batch whole, which
    // syncs every directory it lands in again, is the only way offered.
    const durable =
      syncFailed === null
        ? ''
        : `; making the published ones durable failed too (${syncFailed})`;
    const recovery =
      syncFailed === null
        ? 'retry the batch whole (already-published files are not rewritten and cost no quota) or stage the unpublished ones'
        : 'retry the batch whole (already-published files are not rewritten and cost no quota; every directory it lands in is synced again) — staging only the unpublished ones would not sync the published ones again';
    throw new MountPublishError(
      `mount ${mount}: publishing failed after ${published.length} of ${published.length + same.size + unpublished.length} files (${reason}); each file holds its old or its new bytes, ${cleanup}${durable} — ${recovery}`,
      [...same, ...published],
      unpublished.map((w) => w.rel),
    );
  }
  try {
    await syncDirs();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    opts.log('sandbox.mount_publish_failed', {
      sandboxId,
      mount,
      published: published.length,
      unpublished: 0,
      reason,
    });
    throw new MountPublishError(
      `mount ${mount}: all ${published.length + same.size} files published, but making them durable failed (${reason}) — retry the batch whole (nothing is rewritten; its directories are synced again); nothing is unpublished, so there is no subset to stage`,
      [...same, ...published],
      [],
    );
  }
  const stagedBytes = before.bytes - replaced + incoming;
  opts.log('sandbox.mount_staged', {
    sandboxId,
    mount,
    files: batch.size,
    unchanged: same.size,
    bytes: incoming,
    stagedBytes,
  });
  return { stagedBytes };
}

/**
 * The read side of staging (review decision ⑦): regular-file bytes per
 * private source under dataDir/mounts/<id>/l0, by mount name. Read-only —
 * the chain is proven (realDirChain without create) and never made; an
 * absent chain is no staging at all. Anything under l0 that is not a real
 * directory is not a source the daemon made, and is left out.
 */
export async function stagedBytesOf(
  dataDir: string,
  sandboxId: string,
): Promise<Record<string, number>> {
  const segs = [...privateSegs(sandboxId), 'l0'];
  if ((await realDirChain(dataDir, segs)) === 'absent') return {};
  const l0 = path.join(dataDir, ...segs);
  const out: Record<string, number> = {};
  for (const name of await readdir(l0)) {
    const st = await lstatOrNull(path.join(l0, name));
    if (st?.isDirectory()) {
      out[name] = (await treeUsage(path.join(l0, name))).bytes;
    }
  }
  return out;
}

/** Removes every private source of a sandbox — teardownDisk's tail; idempotent. */
export async function removePrivateMounts(opts: {
  dataDir: string;
  sandboxId: string;
  log: (msg: string, fields?: object) => void;
}): Promise<void> {
  const root = privateMountsRoot(opts.dataDir, opts.sandboxId);
  // F2: only a proven chain is removed — a planted link at dataDir/mounts
  // or dataDir/mounts/<id> would aim the recursive rm elsewhere. Refused
  // with a line (teardown goes on: the disk is already gone), never thrown.
  let found: 'ok' | 'absent';
  try {
    found = await realDirChain(opts.dataDir, privateSegs(opts.sandboxId));
  } catch (err) {
    if (!(err instanceof UnsafeMountSourceError)) throw err;
    opts.log('sandbox.mounts_remove_refused', {
      sandboxId: opts.sandboxId,
      backingDir: root,
      reason: err.message,
    });
    return;
  }
  if (found === 'absent') return;
  await rm(root, { recursive: true, force: true });
  opts.log('sandbox.mounts_removed', {
    sandboxId: opts.sandboxId,
    backingDir: root,
  });
}
