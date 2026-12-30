import { execSync } from 'node:child_process';
import { defineConfig } from 'tsup';

/**
 * The build stamps its own identity: the commit the dist was built from,
 * baked in as literals (src/version.ts reads them back). Deliberately
 * build-time, not runtime — after a `git pull` the checkout's HEAD moves
 * while the running process does not, and the daemon must report what it
 * IS, not what the directory says. Built outside a git checkout, the
 * values are empty and version.ts honestly answers null.
 */
function git(args: string): string {
  try {
    return execSync(`git ${args}`, {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    return '';
  }
}

const commitTime = git('log -1 --format=%cI');

export default defineConfig({
  // Subpath entries beyond the root: mini-s3 for the e2e harness;
  // keyed-queue, lock, shutdown, s3-store, history, updater,
  // upgrade-relay and http-error for the gateway, which reuses the
  // daemon's small self-contained pieces without loading its executor
  // (the root's import graph drags dockerode, execa and the AWS SDK in).
  entry: [
    'src/index.ts',
    'src/main.ts',
    'src/archive/mini-s3.ts',
    'src/keyed-queue.ts',
    'src/db/lock.ts',
    'src/shutdown.ts',
    'src/archive/s3-store.ts',
    'src/history.ts',
    'src/updater.ts',
    'src/upgrade-relay.ts',
    'src/http-error.ts',
  ],
  format: ['esm'],
  dts: true,
  clean: true,
  env: {
    DORMICE_BUILD_COMMIT: git('rev-parse --short HEAD'),
    DORMICE_BUILD_COMMIT_TITLE: git('log -1 --format=%s'),
    // Normalized to UTC here so the wire schema keeps its one timestamp
    // shape (ISO 8601 UTC) — %cI carries the author's local offset.
    DORMICE_BUILD_COMMIT_AT: commitTime
      ? new Date(commitTime).toISOString()
      : '',
  },
});
