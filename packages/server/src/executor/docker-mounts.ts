import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';
import {
  L0_MOUNT_ROOT,
  MOUNT_PATH_SEGMENT_MAX_BYTES,
  MOUNT_PRIVATE_MAX_ENTRIES,
  type SandboxMounts,
  SESSIONS_MOUNT_TARGET,
} from '@dormice/shared';
import { parseMounts, serializeMounts } from '../mounts';
import {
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
}

/**
 * The binds a declaration adds to a shell, appended after the stock ones.
 * No declaration → [] (the P5 guarantee lives here and in the caller's
 * spread). Readonly sources are daemon-owned and must exist, so a failure
 * there fails the birth; the sessions source lives on sandbox-controlled
 * disk content and is a seed, never a gate — a planted symlink skips it
 * with a warning, exactly as persistentBinds does.
 */
export async function declaredBinds(
  sandboxId: string,
  mounts: SandboxMounts | undefined,
  ctx: DeclaredBindsContext,
): Promise<string[]> {
  if (!mounts) return [];
  const binds: string[] = [];
  for (const m of mounts.readonly ?? []) {
    const target = `${L0_MOUNT_ROOT}/${m.name}`;
    if (m.source.kind === 'dataset') {
      // Stage 1b (design §2.1): the fleet dataset registry and
      // ensureDatasetSnapshot do not exist yet. The routes refuse every
      // dataset name before a birth gets here; reaching this is a caller
      // that skipped them.
      throw new Error(
        `${sandboxId}: dataset mount ${m.name} (${m.source.dataset}) — dataset snapshots are not implemented on this node yet`,
      );
    }
    // Root-owned, 0755: the sandbox reads it, only the daemon writes it.
    // Made and proven one level at a time under dataDir (F2): a host-level
    // component that is not a real directory skips the bind — reported,
    // never followed. Any other failure still fails the birth.
    try {
      const dir = await ensurePrivateSource(ctx.dataDir, sandboxId, m.name);
      binds.push(`${dir}:${target}:ro`);
    } catch (err) {
      if (!(err instanceof UnsafeMountSourceError)) throw err;
      ctx.log('sandbox.mount_skipped', {
        sandboxId,
        mountPath: target,
        backingDir: privateMountDir(ctx.dataDir, sandboxId, m.name),
        reason: err.message,
      });
    }
  }
  if (mounts.sessions === true) {
    const homeRoot = await ctx.homeRoot();
    const dir = path.join(homeRoot, SESSIONS_SUBDIR);
    try {
      // The HOME root is the daemon's (dataDir/mnt/<id>[/upper]); .dormice
      // and sessions below it are sandbox-controlled disk content, made
      // (and chowned) only when absent, never followed.
      const home = homeSegs(ctx.dataDir, homeRoot);
      await realDirChain(ctx.dataDir, [...home, '.dormice', 'sessions'], {
        from: home.length,
        make: async (d) => {
          if (!(await ctx.ensureOwnDir(d))) {
            throw new UnsafeMountSourceError(`${d} is not a directory`);
          }
        },
      });
      binds.push(`${dir}:${SESSIONS_MOUNT_TARGET}`);
    } catch (err) {
      ctx.log('sandbox.mount_skipped', {
        sandboxId,
        mountPath: SESSIONS_MOUNT_TARGET,
        backingDir: dir,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return binds;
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

/** The labels a declaration adds to the createContainer call; none when nothing is declared. */
export function declaredLabels(
  mounts: SandboxMounts | undefined,
): Record<string, string> {
  return mounts ? { [MOUNTS_LABEL]: serializeMounts(mounts) } : {};
}

/** Whether a bind's container target is one a declaration owns. */
export function isDeclaredTarget(target: string): boolean {
  return (
    target.startsWith(`${L0_MOUNT_ROOT}/`) || target === SESSIONS_MOUNT_TARGET
  );
}

/**
 * The shell's mounts as docker holds them (review F3): the label it was
 * born with — its intent — and, per declared target, whether its actual
 * Binds carry exactly the tuple the daemon derives. A target with no bind
 * is told apart by its source as it stands now: unusable (a link, a
 * non-directory) is a safe skip — rebuilding would skip again, so it is
 * not drift — while a usable one (or one that is merely absent, which a
 * birth creates) is drift the next cold wake realizes. Read-only: the
 * probe makes nothing. A label that does not parse (hand-edited, or a
 * future build's spelling) reads as "born for nothing", which the
 * convergence answers with one honest rebuild.
 */
export async function readShellMounts(
  sandboxId: string,
  label: string | undefined,
  binds: string[] | null | undefined,
  ctx: {
    dataDir: string;
    homeRoot: () => Promise<string>;
    log: (msg: string, fields?: object) => void;
  },
): Promise<ShellMounts> {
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
    const want = await derivedBind(sandboxId, target, ctx).catch((err) => {
      if (err instanceof UnsafeMountSourceError) return null;
      throw err;
    });
    if (have.length > 0) {
      return have.length === 1 && want !== null && have[0] === want.bind
        ? 'mounted'
        : 'drifted';
    }
    if (want === null) return 'skipped';
    try {
      await realDirChain(ctx.dataDir, want.segs);
      return 'drifted';
    } catch (err) {
      if (err instanceof UnsafeMountSourceError) return 'skipped';
      throw err;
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

/** Usage under dir (lstat: symlinks are never followed); zero when absent. */
async function treeUsage(dir: string): Promise<TreeUsage> {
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
      const sub = await treeUsage(p);
      total.bytes += sub.bytes;
      total.entries += sub.entries;
    } else if (st.isFile()) {
      total.bytes += st.size;
    }
  }
  return total;
}

/**
 * A relative mount path as segments, by exactly mountFilePathSchema's rule
 * (review F5): no '', '.' or '..' segment, no absolute, no NUL, no segment
 * past NAME_MAX. Everything else — `..notes`, `...`, a leading dot — is an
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
        Buffer.byteLength(s) > MOUNT_PATH_SEGMENT_MAX_BYTES,
    )
  ) {
    throw new MountStageError(`invalid mount path: ${rel}`, 'conflict');
  }
  return segs;
}

/**
 * The temp a file is written to before its rename: same directory (rename
 * stays atomic), short and fixed-length whatever the target's basename
 * (review F5 — a 255-byte name plus a prefix would be ENAMETOOLONG).
 */
function stageTempName(): string {
  return `.stage-${randomBytes(8).toString('hex')}.tmp`;
}

/**
 * Host-side staging into one private source (design §2.1 stage 1a). The
 * batch is one set (review F7): a path given twice, or running through
 * another path of the batch, is a conflict — the schema already refused
 * both, refused again here. The whole batch is checked before a byte is
 * written — conflicts first, then the quota at the staging PEAK (review
 * F6): every replaced file and its replacement coexist until the renames,
 * so the bytes held before plus every incoming byte must fit, and so must
 * the entries held before plus every temp and every new directory. Then
 * two phases: every file written to a short same-directory temp ('wx',
 * fsynced) — any failure removes the temps and publishes nothing — then
 * every temp renamed over its target and each directory fsynced. Only
 * regular files are ever created; a path that runs through anything that
 * is not a real directory, or ends on anything that is not a regular file,
 * is a conflict. Callers serialize per sandbox (the routes' keyed lock).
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
  // F2: the host-level chain dataDir/mounts/<id>/l0/<mount> is made and
  // proven real directories before a byte is counted or written.
  const mountDir = await ensurePrivateSource(dataDir, sandboxId, mount);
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
  }
  let replaced = 0;
  // Directories the batch will create, relative to the mount — each one
  // more entry.
  const newDirs = new Set<string>();
  for (const rel of batch.keys()) {
    const segs = segmentsOf(rel);
    let cur = mountDir;
    for (let i = 0; i < segs.length; i++) {
      cur = path.join(cur, segs[i] as string);
      const last = i === segs.length - 1;
      const st = await lstatOrNull(cur);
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
      if (last) replaced += st.size;
    }
  }
  let incoming = 0;
  for (const b of batch.values()) incoming += b.length;
  const before = await treeUsage(root);
  const peakBytes = before.bytes + incoming;
  if (peakBytes > quotaBytes) {
    throw new MountStageError(
      `staging needs ${peakBytes} bytes at its peak in ${sandboxId}'s private mounts (${before.bytes} held, ${incoming} incoming, ${replaced} of them replaced only after the write), quota ${quotaBytes}`,
      'quota',
    );
  }
  const peakEntries = before.entries + newDirs.size + batch.size;
  if (peakEntries > maxEntries) {
    throw new MountStageError(
      `staging needs ${peakEntries} entries at its peak in ${sandboxId}'s private mounts, limit ${maxEntries}`,
      'quota',
    );
  }
  // Phase 1: every file into its temp. Nothing is published yet.
  const written: Array<{ tmp: string; target: string }> = [];
  try {
    for (const [rel, content] of batch) {
      const target = path.join(mountDir, rel);
      const dir = path.dirname(target);
      await mkdir(dir, { recursive: true, mode: 0o755 });
      const tmp = path.join(dir, stageTempName());
      const fh = await open(tmp, 'wx', 0o644);
      written.push({ tmp, target });
      try {
        await fh.writeFile(content);
        await fh.sync();
      } finally {
        await fh.close();
      }
    }
  } catch (err) {
    await Promise.all(
      written.map(({ tmp }) => rm(tmp, { force: true }).catch(() => {})),
    );
    throw err;
  }
  // Phase 2: the renames, then each touched directory made durable.
  const dirs = new Set<string>();
  for (const { tmp, target } of written) {
    await rename(tmp, target);
    dirs.add(path.dirname(target));
  }
  for (const dir of dirs) {
    const dh = await open(dir, 'r');
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  }
  const stagedBytes = before.bytes - replaced + incoming;
  opts.log('sandbox.mount_staged', {
    sandboxId,
    mount,
    files: batch.size,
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
