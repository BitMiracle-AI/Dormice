import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerExecutor } from './docker';

/**
 * Declared mounts inside a real runsc sandbox (Dormice#33; design
 * scripts/audit/31-s3-mount-binds-design.md §3 S0/P1): a private source is
 * visible read-only — EROFS for in-sandbox root, EACCES first for the
 * uid-1000 user (the source is root-owned 0755) — staging while the
 * sandbox runs is visible inside, the sessions mount writes through to
 * the sandbox's own disk, and destroy takes the private source along.
 * Armed exactly like the executor contract exam (Linux, Docker + gVisor,
 * root, the base image built):
 *
 *   DORMICE_DOCKER_CONTRACT=1 DORMICE_DOCKER_CONTRACT_IMAGE=dormice-base:<date> \
 *     pnpm --filter @dormice/server test docker-mounts.real
 */
const image = process.env.DORMICE_DOCKER_CONTRACT_IMAGE;
const armed =
  process.platform === 'linux' &&
  process.env.DORMICE_DOCKER_CONTRACT === '1' &&
  image !== undefined;

describe.skipIf(!armed)('declared mounts under runsc (real engine)', () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(
      roots.map((r) => rm(r, { recursive: true, force: true })),
    );
  });

  it('ro private source, live staging, rw sessions on the disk, teardown', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'dormice-mounts-real-'));
    roots.push(dataDir);
    const executor = new DockerExecutor({
      baseImage: () => image as string,
      registry: { address: () => null, username: 'dormice', password: 'x' },
      dataDir,
      resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
      pidsLimit: () => 256,
      reclaimTimeoutSeconds: 45,
    });
    const id = randomUUID();
    const sh = (command: string, user?: string) =>
      executor.exec(id, {
        command,
        timeoutSeconds: 30,
        ...(user ? { user } : {}),
      });
    try {
      await executor.create(id, {
        mounts: {
          readonly: [{ name: 'attachments', source: { kind: 'private' } }],
          sessions: true,
        },
      });
      // Staged before the shell existed would also work; staged while it
      // runs is the S0.3 gate (shared file access re-validates dentries).
      await executor.stageMountFiles(id, 'attachments', [
        { path: 'brief.txt', content: Buffer.from('hello l0') },
      ]);
      expect((await sh('cat /mnt/l0/attachments/brief.txt')).stdout).toBe(
        'hello l0',
      );

      // Refused for both. The uid-1000 user hits the root-owned 0755
      // source's permission check first (EACCES); root, past it, hits the
      // read-only bind (EROFS) — Dormice#34 S0.1, both runsc versions.
      for (const [user, refusal] of [
        ['user', /Permission denied/],
        ['root', /Read-only file system/],
      ] as const) {
        const write = await sh('touch /mnt/l0/attachments/x 2>&1', user);
        expect(write.exitCode).not.toBe(0);
        expect(write.stdout).toMatch(refusal);
      }

      expect(
        (await sh('echo out > /mnt/session/sessions/out.txt')).exitCode,
      ).toBe(0);
      const backing = path.join(
        dataDir,
        'mnt',
        id,
        '.dormice',
        'sessions',
        'out.txt',
      );
      expect(await readFile(backing, 'utf8')).toBe('out\n');

      expect(await executor.mountsOf(id)).toEqual({
        declared: {
          readonly: [{ name: 'attachments', source: { kind: 'private' } }],
          sessions: true,
        },
        targets: {
          '/mnt/l0/attachments': 'mounted',
          '/mnt/session/sessions': 'mounted',
        },
      });
    } finally {
      await executor.destroy(id).catch(() => {});
    }
    await expect(stat(path.join(dataDir, 'mounts', id))).rejects.toThrow(
      /ENOENT/,
    );
  });
});
