import { z } from 'zod';

/**
 * Declared mounts (Dormice#33, design scripts/audit/31-s3-mount-binds-design.md
 * §1): directories the daemon binds into a sandbox's shell through
 * HostConfig, declared by the caller as WHAT it wants — a kind and a
 * logical name — never as a host path. Every host source and every
 * container target is derived by the daemon (P1), read-only vs read-write
 * follows the kind with no mode field to fill (P2), and the set is fixed
 * per shell: Binds are born with the container, so a change lands through
 * a shell swap at the next cold wake (P3).
 *
 * Every source is either the sandbox's own state (a per-sandbox directory
 * keyed by its id, or a directory on its own quota'd disk) or a
 * content-addressed snapshot any node can rebuild — so a mount has exactly
 * the locality of the sandbox's disk, and no caller-supplied host path is
 * ever accepted (design §4.2, review revision m5).
 */

/**
 * A mount's logical name: the last segment of its container target
 * (`/mnt/l0/<name>`). The alphabet is the whole injection defense — no
 * `:` `,` `/` or `..` can reach a Binds string or an OCI mount option.
 */
export const mountNameSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,31}$/,
    'mount name must be 1-32 chars of lowercase letters, digits or dashes, starting alphanumeric',
  );

/**
 * A node-shared read-only dataset's name (stage 1b: an OCI image in the
 * fleet registry, registered at the gateway). Same alphabet as template
 * names; the registry itself does not exist yet, so every name is
 * currently answered "unknown" — the schema is the stable interface.
 */
export const datasetNameSchema = z
  .string()
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
    'dataset name must be 1-64 chars of letters, digits, dots, underscores or dashes, starting alphanumeric',
  );

/** Where every read-only L0 mount lands: `/mnt/l0/<name>`. */
export const L0_MOUNT_ROOT = '/mnt/l0';

/** The session write mount's container target. */
export const SESSIONS_MOUNT_TARGET = '/mnt/session/sessions';

/**
 * At most this many read-only mounts per sandbox: every bind is one gofer
 * filesystem under runsc, and container_start's cost grows with them.
 */
export const MOUNT_READONLY_MAX = 8;

/**
 * Total bytes the daemon will hold in one sandbox's private L0 sources,
 * across all its private mounts. They live on the host's data disk, not
 * on the sandbox's quota'd loop disk, so this cap is what keeps
 * stageMountFiles from filling the disk every sandbox on the node shares.
 * A fixed number like ROOTFS_LIMIT_GB for now; a runtime setting once a
 * deployment needs to move it.
 */
export const MOUNT_PRIVATE_QUOTA_BYTES = 4 * 1024 ** 3;

/**
 * At most this many entries (files and directories, every private mount
 * of the sandbox together, its source root dataDir/mounts/<id> and `l0`
 * included — r4) in its private sources. The byte quota cannot
 * see an empty file or a directory, but each costs the shared data disk an
 * inode and a directory block; this bounds them (review F6). Checked at
 * the staging peak: temp files and the files they replace both count.
 */
export const MOUNT_PRIVATE_MAX_ENTRIES = 16_384;

/** At most this many files in one stageMountFiles batch (review F6). */
export const MOUNT_STAGE_MAX_FILES = 1_024;

/**
 * The longest path segment a staged file may have, in UTF-8 bytes — the
 * Linux NAME_MAX the source directory's filesystem enforces. Checked by
 * the schema so an over-long name is a 400, never an ENAMETOOLONG 500
 * halfway through a batch (review F5).
 */
export const MOUNT_PATH_SEGMENT_MAX_BYTES = 255;

/**
 * The longest host path the daemon will spell, in UTF-8 bytes — Linux
 * PATH_MAX (4096) less its terminating NUL. A staged file's path is
 * bounded by it twice (review F5): the schema bounds the relative path in
 * BYTES (a JS length of 4096 can be three times that in UTF-8), and the
 * daemon bounds the full host path — data dir, source directory, the file
 * and its temp — before anything is made, so an over-long path is a 400,
 * never an ENAMETOOLONG 500.
 */
export const MOUNT_PATH_MAX_BYTES = 4095;

/**
 * The spelling of the daemon's staging temps, `.stage-<16 hex>.tmp`
 * (review F5 part 2, r5). Reserved: no segment of a staged file's path may
 * take it — a 400 on both sides — so a file so named under a private
 * source is never a published file, only a temp a failed staging could not
 * remove, and the next staging into the sandbox removes it before its
 * quota check instead of counting it as held.
 */
export const MOUNT_STAGE_TEMP_NAME = /^\.stage-[0-9a-f]{16}\.tmp$/;

export const mountSourceSchema = z.discriminatedUnion('kind', [
  /** A per-sandbox directory the daemon fills host-side (stageMountFiles). */
  z.object({ kind: z.literal('private') }),
  /** A node-shared dataset snapshot, extracted once per digest (stage 1b). */
  z.object({ kind: z.literal('dataset'), dataset: datasetNameSchema }),
]);

export type MountSource = z.infer<typeof mountSourceSchema>;

export const readonlyMountSchema = z.object({
  name: mountNameSchema,
  source: mountSourceSchema,
});

export type ReadonlyMount = z.infer<typeof readonlyMountSchema>;

/**
 * The declaration acquire takes. Same rules as `spec`: applied only when
 * this acquire creates the sandbox — an existing sandbox keeps its stored
 * declaration, updateMounts is the update verb — but an invalid value is
 * still answered with a 400, never silently ignored. An empty declaration
 * (no readonly entries, sessions absent or false) is no declaration.
 */
export const sandboxMountsSchema = z.object({
  /** Read-only L0 mounts: each → `/mnt/l0/<name>:ro`. Names unique. */
  readonly: z
    .array(readonlyMountSchema)
    .max(MOUNT_READONLY_MAX)
    .refine(
      (mounts) => new Set(mounts.map((m) => m.name)).size === mounts.length,
      { message: 'readonly mount names must be unique' },
    )
    .optional(),
  /**
   * The session write mount: `<home>/.dormice/sessions` on the sandbox's
   * own disk → `/mnt/session/sessions` (rw). It follows the disk through
   * export, import and archive like /mnt/session/outputs does.
   */
  sessions: z.boolean().optional(),
});

export type SandboxMounts = z.infer<typeof sandboxMountsSchema>;

/**
 * Whether a declared mount is in the shell answering:
 *   mounted — bound into the current shell
 *   skipped — the shell was born for it but the source could not be used
 *             (the sessions directory is not a real directory: the
 *             sandbox planted something else there) or could not be
 *             prepared (a host error making it, no room under the private
 *             sources' entry limit — retried at each cold wake, bound once
 *             it succeeds); a durability seed, never a failed birth
 *   pending — declared in the ledger, not (yet) what the shell was born
 *             with, or the physical state was not read for this answer;
 *             the next cold wake's shell swap realizes it
 */
export const MOUNT_STATES = ['mounted', 'skipped', 'pending'] as const;

export type MountState = (typeof MOUNT_STATES)[number];

/**
 * The declaration as the wire reports it. Every answer from a daemon that
 * knows mounts carries this object — `{ readonly: [], sessions: 'absent' }`
 * for a sandbox without a declaration — so its ABSENCE is how a client
 * tells an older node, which strips the unknown acquire key and answers
 * 200, from one that honoured it (design §1.6 item 4).
 */
export const sandboxMountsViewSchema = z.object({
  readonly: z.array(
    z.object({
      name: mountNameSchema,
      /** The container path: `/mnt/l0/<name>`. */
      target: z.string(),
      kind: z.enum(['private', 'dataset']),
      /** The dataset's name; present iff kind is dataset. */
      dataset: datasetNameSchema.optional(),
      state: z.enum(MOUNT_STATES),
      /**
       * Private entries only, on answers that read the host (acquire's
       * ready answer): the bytes staged into this source right now. The
       * sources are a cache outside the disk — an archive drops them, so
       * a sandbox restored from the archive, or any source never staged
       * into, reads 0 here while `state` may well say mounted: 0 is the
       * caller's signal to stage again (review decision ⑦). Absent when
       * the answer did not read the sources.
       */
      stagedBytes: z.number().int().nonnegative().optional(),
    }),
  ),
  sessions: z.enum([...MOUNT_STATES, 'absent']),
});

export type SandboxMountsView = z.infer<typeof sandboxMountsViewSchema>;
