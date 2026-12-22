import { z } from 'zod';
import { fileContentSchema } from './files';
import {
  MOUNT_PATH_MAX_BYTES,
  MOUNT_PATH_SEGMENT_MAX_BYTES,
  MOUNT_STAGE_MAX_FILES,
  MOUNT_STAGE_TEMP_NAME,
  mountNameSchema,
  sandboxMountsSchema,
} from './mounts';
import { sandboxNameSchema, sandboxSchema } from './sandbox';

/**
 * updateMounts(name, mounts) — the ledger half of a mount change, mirroring
 * updateSpec: a pure ledger write — no container is touched, no wake, and
 * the idle clock is NOT refreshed. Binds are fixed into a shell at its
 * birth, so the physical half happens at the next cold wake, whose shell
 * convergence swaps a shell born for a different declaration (a frozen
 * sandbox pays one cold start for it); rebuildSandbox is the front door for
 * "swap now".
 *
 * Replace semantics, not patch: the request carries the whole declaration.
 * `null` (or an empty one) clears it — the next swapped shell has the stock
 * binds again; files under .dormice/sessions stay on the disk.
 */
export const updateMountsRequestSchema = z.object({
  name: sandboxNameSchema,
  mounts: sandboxMountsSchema.nullable(),
});

export type UpdateMountsRequest = z.infer<typeof updateMountsRequestSchema>;

/** The sandbox as it stands after the update (state untouched). */
export const updateMountsResponseSchema = z.object({
  sandbox: sandboxSchema,
});

export type UpdateMountsResponse = z.infer<typeof updateMountsResponseSchema>;

/**
 * A file's path inside one private mount: relative, `/`-separated, no
 * empty, `.` or `..` segment, no NUL, no segment longer than
 * MOUNT_PATH_SEGMENT_MAX_BYTES, no more than MOUNT_PATH_MAX_BYTES in all
 * (UTF-8 bytes, not JS length) — it can only name something under the
 * mount's own directory, and the daemon applies exactly this rule again
 * (review F5), plus the full host path's own bound. Only `.` and `..`
 * themselves are special, and the daemon's own temp spelling
 * MOUNT_STAGE_TEMP_NAME (`.stage-<16 hex>.tmp`, reserved — r5): any other
 * name that merely starts with a dot (`..notes`, `...`, `.env`) is an
 * ordinary name on both sides.
 */
export const mountFilePathSchema = z
  .string()
  .min(1)
  .refine((p) => new TextEncoder().encode(p).length <= MOUNT_PATH_MAX_BYTES, {
    message: `mount file path must be at most ${MOUNT_PATH_MAX_BYTES} bytes`,
  })
  .refine(
    (p) =>
      !p.includes('\0') &&
      !p.startsWith('/') &&
      p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'),
    {
      message:
        'mount file path must be relative, with no empty, "." or ".." segment',
    },
  )
  .refine(
    (p) =>
      p
        .split('/')
        .every(
          (seg) =>
            new TextEncoder().encode(seg).length <=
            MOUNT_PATH_SEGMENT_MAX_BYTES,
        ),
    {
      message: `mount file path segments must be at most ${MOUNT_PATH_SEGMENT_MAX_BYTES} bytes`,
    },
  )
  .refine(
    (p) => p.split('/').every((seg) => !MOUNT_STAGE_TEMP_NAME.test(seg)),
    {
      message:
        'mount file path segments must not be spelled like a staging temp (.stage-<16 hex>.tmp — reserved)',
    },
  );

/**
 * Review F7, the batch contract: every path appears once, and no path runs
 * through another path of the same batch (`a` and `a/b` cannot both be
 * files). A batch is a set of files, not a sequence of writes — so the
 * answer lists exactly what was published, one entry per input.
 */
function batchConflict(paths: string[]): string | null {
  const seen = new Set<string>();
  for (const p of paths) {
    if (seen.has(p)) return `${p} appears more than once in the batch`;
    seen.add(p);
  }
  for (const p of paths) {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) {
      const parent = segs.slice(0, i).join('/');
      if (seen.has(parent)) {
        return `${p} runs through ${parent}, a file of the same batch`;
      }
    }
  }
  return null;
}

/**
 * stageMountFiles(name, mount, files) — fills one of the sandbox's
 * read-only private mounts from the HOST side (design §2.1 stage 1a): the
 * daemon writes into the mount's per-sandbox source directory directly,
 * never through the container — so it neither needs nor causes a wake, and
 * it does not refresh the idle clock. Inside the sandbox the files appear
 * under `/mnt/l0/<mount>/`, read-only.
 *
 * Each file is published atomically ON ITS OWN (same-directory temp file,
 * fsync, rename — design §2.1: single-file atomic, not batch atomic);
 * parents are created; an existing file is replaced. Only regular files
 * are ever written: a path that runs into a directory or anything else
 * that is not a regular file is refused. The batch is one set (review
 * F7): each path at most once, none running through another of the batch
 * — a 400 otherwise — and the answer lists every input, each published.
 * Every file is written to a short same-directory temp first; only when
 * all are written are they renamed into place, so a refusal (4xx) or a
 * failed write publishes nothing. A failure DURING the renames (a host
 * error — review F5) is a 500 whose body (stageMountFilesErrorSchema)
 * lists the paths already published and those not, as the request gave
 * them: each holds either its old bytes or its new ones, never a mix.
 * Unpublished temps are removed best-effort — one that cannot be is
 * logged on the node and counted in the message, not hidden. Retrying the
 * batch WHOLE always converges, at the quota's edge too: a file whose
 * target already holds exactly its bytes is left as it is — no temp, no
 * quota, not rewritten (r4) — every directory the batch lands in is
 * synced again, and a temp a failed cleanup left behind is tried again
 * for removal by the next staging before its quota check, not counted as
 * held once removed (r5) — so a retry never needs more room than the
 * first try. Staging ONLY the `unpublished` paths is a second option
 * only when the published ones' directories were synced — i.e. when that
 * list is non-empty and the message offers it (r6, r7): a directory
 * fsync failing after every rename leaves `unpublished` empty — all
 * published, durability unconfirmed — and the batch whole is the one
 * retry; a directory fsync failing after a failed rename is named in the
 * message, which then offers the batch whole alone; and a failure BEFORE
 * publishing whose take-back the host refused (the 500 below, r7) syncs
 * no directory at all — its `published` are files that already held
 * their bytes, durability unconfirmed — so its one retry is the batch
 * whole too. The bound: a
 * leftover the host still refuses to remove keeps counting (a 413 at the
 * quota's edge) until it can be removed. A path whose full host path
 * would pass MOUNT_PATH_MAX_BYTES — or that the host itself finds too
 * long before anything is published — is a 400 that leaves the tree as
 * it was but for one exception (r6): temps an earlier failed staging of
 * this sandbox left behind are swept before the quota check, so a 400 or
 * 413 that follows may already have removed them — nothing of the batch
 * itself remains. If the host also refused to take back what that try
 * made, the tree is not as it was and the answer is the 500 above
 * instead (r5), nothing published. The sandbox's
 * private sources together are capped at MOUNT_PRIVATE_QUOTA_BYTES and
 * MOUNT_PRIVATE_MAX_ENTRIES, both checked at the staging PEAK — an
 * overwritten file and its replacement coexist until the rename, so
 * replacing 3 GiB with 3 GiB needs 6 GiB of quota for that moment (413).
 * At most MOUNT_STAGE_MAX_FILES files per batch.
 *
 * The mount must be a private readonly mount in the sandbox's declaration.
 * Private sources are cache, not state: they do not travel into an archive
 * — after a restore (or a skip-down re-placement) the mount is empty again.
 * The caller learns it on the READ side, before staging anything: the
 * acquire answer's `sandbox.mounts.readonly[].stagedBytes` is 0 for such a
 * source while its state still says mounted (review decision ⑦), so the
 * cue to stage once more arrives with the acquire itself.
 */
export const stageMountFilesRequestSchema = z.object({
  name: sandboxNameSchema,
  mount: mountNameSchema,
  files: z
    .array(
      z.object({
        path: mountFilePathSchema,
        /** The file's bytes, base64 — the same 16 MiB per-file cap as writeFiles. */
        contentBase64: fileContentSchema,
      }),
    )
    .min(1)
    .max(MOUNT_STAGE_MAX_FILES)
    .superRefine((files, ctx) => {
      const conflict = batchConflict(files.map((f) => f.path));
      if (conflict !== null)
        ctx.addIssue({ code: 'custom', message: conflict });
    }),
});

export type StageMountFilesRequest = z.infer<
  typeof stageMountFilesRequestSchema
>;

export const stageMountFilesResponseSchema = z.object({
  /** What was staged, as the sandbox sees it: `/mnt/l0/<mount>/<path>`. */
  files: z.array(z.object({ path: z.string() })),
  /** Bytes now held in the sandbox's private sources, every private mount summed. */
  stagedBytes: z.number().int().nonnegative(),
});

export type StageMountFilesResponse = z.infer<
  typeof stageMountFilesResponseSchema
>;

/**
 * The 500 body of stageMountFiles. A failure while publishing (review F5
 * part 2), or one before publishing whose cleanup the host refused (r5:
 * `published` empty or only already-identical files), carries both lists
 * — paths relative to the mount, as the request gave them; any other 5xx
 * carries the message alone. Recovery (r6, r7): retrying the batch
 * whole always converges. Staging only the `unpublished` paths does too
 * only when the published ones' directories were synced — the message
 * offers it then, and only then: never when the list is empty (every
 * file published, a directory fsync failed: an empty batch is a 400
 * anyway), nor when the message names a failed directory fsync, nor
 * after a failure before publishing (r7: no directory synced, so the
 * already-identical `published` files' durability is unconfirmed — the
 * batch whole is its one retry).
 */
export const stageMountFilesErrorSchema = z.object({
  message: z.string(),
  /**
   * Files that hold their new bytes — published by this try, or already
   * holding them before it. Bytes in place, not durability: unless the
   * message offers staging the unpublished ones alone, their directories
   * may still need the batch-whole retry's sync (r7).
   */
  published: z.array(z.string()).optional(),
  /** Files that still hold their old bytes (or none). */
  unpublished: z.array(z.string()).optional(),
});

export type StageMountFilesError = z.infer<typeof stageMountFilesErrorSchema>;
