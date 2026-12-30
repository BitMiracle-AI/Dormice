import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/**
 * Operator-configured read-only directory mounts (the engine machine's
 * request, 2026-12-30): a JSON file naming host directories to bind into
 * every new sandbox shell, one per subject, e.g.
 *
 *   [
 *     { "source": "/srv/bundles/math/current", "target": "/opt/blocks/math" }
 *   ]
 *
 * Each rule below is a decision:
 *
 * - Resolved at birth, not once at boot: a source's symlinks are followed
 *   at the moment a shell is created (docker.ts createShell), so a bundle
 *   link swapped from v1 to v2 reaches the shells born after the swap and
 *   leaves the earlier ones pointing where they were born. The file itself
 *   is re-read at each birth too, so a new entry reaches the next shell
 *   without a daemon restart.
 * - The bind is `source:target:ro` — a real read-only mount from the
 *   kernel, not a startup script's imitation: container root cannot write
 *   into it, and the contract exam holds that on a real host.
 * - A missing file is "none configured": the default install never creates
 *   it, and sandboxes boot exactly as they always have.
 * - A bad entry fails the birth and names itself. The operator asked for a
 *   mount and did not get it; a sandbox silently missing its blocks would
 *   fail later, elsewhere, and confusingly. `dor doctor` resolves the same
 *   entries offline (packages/cli/src/doctor.ts), so the mistake is caught
 *   before the first acquire pays for it.
 * - `/` and anything under `/home/user` are refused as targets: the
 *   sandbox's own disk is mounted at /home/user, and a second mount over
 *   it would hide the user's files. Duplicate targets are refused here
 *   because Docker's own refusal comes later and names less.
 */
export interface ReadOnlyMount {
  /** The source with its symlinks resolved — what the bind names. */
  source: string;
  /** Container path to mount it at. */
  target: string;
}

const overDiskMount = (target: string): boolean =>
  target === '/home/user' || target.startsWith('/home/user/');

const hasParentSegment = (p: string): boolean => p.split('/').includes('..');

/**
 * The file's entries, each source resolved through its symlinks — or, for
 * a missing file, none. Every refusal names the entry: the index and the
 * paths as written.
 */
export async function readOnlyMounts(file: string): Promise<ReadOnlyMount[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(
      `read-only mounts: cannot read ${file}: ${(error as Error).message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `read-only mounts: ${file} is not valid JSON: ${(error as Error).message}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `read-only mounts: ${file} must be a JSON array of {"source": "<host path>", "target": "<container path>"}`,
    );
  }
  const mounts: ReadOnlyMount[] = [];
  const targets = new Set<string>();
  for (const [index, raw] of parsed.entries()) {
    const where = `${file} entry ${index + 1}`;
    const source = (raw as { source?: unknown } | null)?.source;
    const target = (raw as { target?: unknown } | null)?.target;
    if (
      typeof source !== 'string' ||
      source === '' ||
      typeof target !== 'string' ||
      target === ''
    ) {
      throw new Error(
        `read-only mounts: ${where} needs non-empty string "source" and "target"`,
      );
    }
    const named = `${where} (${source} → ${target})`;
    if (!isAbsolute(source) || !isAbsolute(target)) {
      throw new Error(
        `read-only mounts: ${named}: both paths must be absolute`,
      );
    }
    if (source.includes(':') || target.includes(':')) {
      // Docker separates the three fields of a bind on ':'.
      throw new Error(
        `read-only mounts: ${named}: a path must not contain ':' — Docker separates a bind's fields on it`,
      );
    }
    if (hasParentSegment(source) || hasParentSegment(target)) {
      throw new Error(
        `read-only mounts: ${named}: '..' segments are refused — write the path out`,
      );
    }
    if (target === '/' || overDiskMount(target)) {
      throw new Error(
        `read-only mounts: ${named}: the target would take the sandbox's own root or disk mount over — pick a path of its own, e.g. /opt/blocks/<name>`,
      );
    }
    if (targets.has(target)) {
      throw new Error(
        `read-only mounts: ${named}: target ${target} is already mounted by an earlier entry`,
      );
    }
    let resolved: string;
    try {
      resolved = await realpath(source);
    } catch (error) {
      throw new Error(
        `read-only mounts: ${named}: source ${source} does not resolve: ${(error as Error).message}`,
      );
    }
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(resolved);
    } catch (error) {
      throw new Error(
        `read-only mounts: ${named}: source ${source} resolved to ${resolved} and vanished: ${(error as Error).message}`,
      );
    }
    if (!info.isDirectory()) {
      throw new Error(
        `read-only mounts: ${named}: source ${source} resolves to ${resolved}, which is not a directory`,
      );
    }
    targets.add(target);
    mounts.push({ source: resolved, target });
  }
  return mounts;
}
