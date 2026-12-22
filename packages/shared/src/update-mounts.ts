import { z } from 'zod';
import { fileContentSchema } from './files';
import { mountNameSchema, sandboxMountsSchema } from './mounts';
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
 * empty, `.` or `..` segment, no NUL — it can only name something under
 * the mount's own directory.
 */
export const mountFilePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (p) =>
      !p.includes('\0') &&
      !p.startsWith('/') &&
      p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'),
    {
      message:
        'mount file path must be relative, with no empty, "." or ".." segment',
    },
  );

/**
 * stageMountFiles(name, mount, files) — fills one of the sandbox's
 * read-only private mounts from the HOST side (design §2.1 stage 1a): the
 * daemon writes into the mount's per-sandbox source directory directly,
 * never through the container — so it neither needs nor causes a wake, and
 * it does not refresh the idle clock. Inside the sandbox the files appear
 * under `/mnt/l0/<mount>/`, read-only.
 *
 * Each file is published atomically (same-directory temp file, fsync,
 * rename); parents are created; an existing file is replaced. Only regular
 * files are ever written: a path that runs into a directory or anything
 * else that is not a regular file is refused. Fail-fast in array order,
 * like writeFiles. The sandbox's private sources together are capped at
 * MOUNT_PRIVATE_QUOTA_BYTES.
 *
 * The mount must be a private readonly mount in the sandbox's declaration.
 * Private sources are cache, not state: they do not travel into an archive
 * — after a restore (or a skip-down re-placement) the mount is empty again
 * and `stagedBytes: 0` tells the caller to stage once more.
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
    .min(1),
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
