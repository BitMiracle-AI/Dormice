import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  L0_MOUNT_ROOT,
  type SandboxMounts,
  SESSIONS_MOUNT_TARGET,
} from '@dormice/shared';
import { parseMounts, serializeMounts } from '../mounts';
import { MountStageError, type ShellMounts, type StagedFile } from './executor';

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
    const dir = privateMountDir(ctx.dataDir, sandboxId, m.name);
    // Root-owned, 0755: the sandbox reads it, only the daemon writes it.
    await mkdir(dir, { recursive: true, mode: 0o755 });
    binds.push(`${dir}:${target}:ro`);
  }
  if (mounts.sessions === true) {
    const homeRoot = await ctx.homeRoot();
    const persist = path.dirname(path.join(homeRoot, SESSIONS_SUBDIR));
    const dir = path.join(homeRoot, SESSIONS_SUBDIR);
    try {
      if ((await ctx.ensureOwnDir(persist)) && (await ctx.ensureOwnDir(dir))) {
        binds.push(`${dir}:${SESSIONS_MOUNT_TARGET}`);
      } else {
        ctx.log('sandbox.mount_skipped', {
          sandboxId,
          mountPath: SESSIONS_MOUNT_TARGET,
          backingDir: dir,
          reason: 'not a directory',
        });
      }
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
 * The shell's mounts as docker holds them: the label it was born with and
 * the declared targets its Binds actually carry. A label that does not
 * parse (hand-edited, or a future build's spelling) reads as "born for
 * nothing", which the convergence answers with one honest rebuild.
 */
export function shellMountsFrom(
  label: string | undefined,
  binds: string[] | null | undefined,
  log: (msg: string, fields?: object) => void,
  sandboxId: string,
): ShellMounts {
  let declared: SandboxMounts | null = null;
  if (label !== undefined) {
    try {
      declared = parseMounts(label);
    } catch (err) {
      log(`${sandboxId}: unreadable ${MOUNTS_LABEL} label, treated as none`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const mounted: string[] = [];
  for (const bind of binds ?? []) {
    const target = bind.split(':')[1];
    if (target !== undefined && isDeclaredTarget(target)) mounted.push(target);
  }
  return { declared, mounted };
}

/** Sum of regular-file bytes under dir (lstat: symlinks are never followed); 0 when absent. */
async function treeBytes(dir: string): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
  let total = 0;
  for (const name of entries) {
    const p = path.join(dir, name);
    const st = await lstat(p);
    if (st.isDirectory()) total += await treeBytes(p);
    else if (st.isFile()) total += st.size;
  }
  return total;
}

/** lstat, or null when the path does not exist. */
async function lstatOrNull(p: string) {
  try {
    return await lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** A relative mount path as segments; the schema already refused '', '.', '..' and absolutes — refused again here, the daemon runs as root. */
function segmentsOf(rel: string): string[] {
  const segs = rel.split('/');
  if (
    rel.startsWith('/') ||
    rel.includes('\0') ||
    segs.some((s) => s === '' || s === '.' || s === '..')
  ) {
    throw new MountStageError(`invalid mount path: ${rel}`, 'conflict');
  }
  return segs;
}

/**
 * Host-side staging into one private source (design §2.1 stage 1a). The
 * whole batch is checked before a byte is written — conflicts first, then
 * the quota — so a refusal leaves the source as it was. Every file is
 * published atomically: a same-directory temp file opened 'wx', fsynced,
 * renamed over the target, the directory fsynced. Only regular files are
 * ever created; a path that runs through anything that is not a real
 * directory, or ends on anything that is not a regular file, is a
 * conflict. Callers serialize per sandbox (the routes' keyed lock).
 */
export async function stagePrivateFiles(opts: {
  dataDir: string;
  sandboxId: string;
  mount: string;
  files: StagedFile[];
  quotaBytes: number;
  assertInside: (base: string, target: string) => void;
  log: (msg: string, fields?: object) => void;
}): Promise<{ stagedBytes: number }> {
  const { dataDir, sandboxId, mount, files, quotaBytes } = opts;
  const root = privateMountsRoot(dataDir, sandboxId);
  const mountDir = privateMountDir(dataDir, sandboxId, mount);
  opts.assertInside(dataDir, mountDir);
  // Last write of a path wins within a batch, as sequential writes would.
  const batch = new Map<string, Buffer>();
  for (const f of files) {
    segmentsOf(f.path);
    batch.set(f.path, f.content);
  }
  const paths = [...batch.keys()];
  for (const a of paths) {
    for (const b of paths) {
      if (b.startsWith(`${a}/`)) {
        throw new MountStageError(
          `mount ${mount}: ${b} runs through ${a}, a file of the same batch`,
          'conflict',
        );
      }
    }
  }
  let replaced = 0;
  for (const rel of paths) {
    const segs = segmentsOf(rel);
    let cur = mountDir;
    for (let i = 0; i < segs.length; i++) {
      cur = path.join(cur, segs[i] as string);
      opts.assertInside(mountDir, cur);
      const st = await lstatOrNull(cur);
      if (st === null) break;
      const last = i === segs.length - 1;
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
  const before = await treeBytes(root);
  const after = before - replaced + incoming;
  if (after > quotaBytes) {
    throw new MountStageError(
      `staging would hold ${after} bytes in ${sandboxId}'s private mounts, quota ${quotaBytes}`,
      'quota',
    );
  }
  for (const [rel, content] of batch) {
    const target = path.join(mountDir, rel);
    const dir = path.dirname(target);
    await mkdir(dir, { recursive: true, mode: 0o755 });
    const tmp = path.join(
      dir,
      `.${path.basename(target)}.stage-${randomUUID()}`,
    );
    const fh = await open(tmp, 'wx', 0o644);
    try {
      await fh.writeFile(content);
      await fh.sync();
    } catch (err) {
      await fh.close().catch(() => {});
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    await fh.close();
    await rename(tmp, target);
    const dh = await open(dir, 'r');
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  }
  opts.log('sandbox.mount_staged', {
    sandboxId,
    mount,
    files: batch.size,
    bytes: incoming,
    stagedBytes: after,
  });
  return { stagedBytes: after };
}

/** Removes every private source of a sandbox — teardownDisk's tail; idempotent. */
export async function removePrivateMounts(opts: {
  dataDir: string;
  sandboxId: string;
  assertInside: (base: string, target: string) => void;
  log: (msg: string, fields?: object) => void;
}): Promise<void> {
  const root = privateMountsRoot(opts.dataDir, opts.sandboxId);
  opts.assertInside(opts.dataDir, root);
  if ((await lstatOrNull(root)) === null) return;
  await rm(root, { recursive: true, force: true });
  opts.log('sandbox.mounts_removed', {
    sandboxId: opts.sandboxId,
    backingDir: root,
  });
}
