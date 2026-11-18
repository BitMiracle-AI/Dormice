import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execa } from 'execa';
import Docker from 'dockerode';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerExecutor } from './docker';

/**
 * A donor image whose /home/user holds a HOME bigger than the 100MB
 * maxBuffer that killed the deployed prefill for months (fork#133): the
 * archive move must stream, never buffer, or big HOMEs die mid-birth.
 */
const BIG_IMAGE = 'dormice-prefill-big:latest';
const BIG_MB = 160;

/**
 * The real-machine half of the prefill contract. Same arming as the
 * executor contract — needs a Linux host with Docker, the base image
 * built, and root (loop mounts) — so it only runs when explicitly armed:
 *
 *   DORMICE_DOCKER_CONTRACT=1 DORMICE_DOCKER_CONTRACT_IMAGE=dormice-base:<date> \
 *     pnpm --filter @dormice/server test docker-prefill.contract
 *
 * Everywhere else it reports itself as skipped instead of failing or
 * silently passing.
 */
const image = process.env.DORMICE_DOCKER_CONTRACT_IMAGE;

// Real-time phase timing: a 300s timeout with no intermediate output is
// undiagnosable — every stage marks its wall-clock so a hang names itself.
const t0 = Date.now();
const mark = (msg: string) =>
  console.log(`[prefill-contract +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

if (process.env.DORMICE_DOCKER_CONTRACT === '1' && image) {
  const docker = new Docker();

  /**
   * Stage a HOME too big to buffer: one 160MB random file (byte-exact
   * comparisons need content no two entries share), a uid-1000 dotfile,
   * and a nested directory — the shape a real clawsgo HOME arrives in.
   * A plain helper container (started, written through, committed) is the
   * honest way to build an image from content written at runtime; it is
   * removed before any assertion, so nothing but the committed image
   * carries the donor HOME.
   */
  const stageBigHome = async (): Promise<string> => {
    mark('stage: creating helper container');
    const helper = await docker.createContainer({
      Image: image,
      Entrypoint: ['sleep', 'infinity'],
      // runc on purpose: it dodges the gVisor gofer export path. Note the
      // exam host's dockerd still took 340-390s to commit the 160MB diff
      // under either runtime (gVisor 387s, runc 341s measured) — an
      // environment trait, not a runtime one — hence the 600s budget
      // below. The staged content is identical, and the birth under test
      // still runs on the daemon's default runtime.
      HostConfig: { Runtime: 'runc' },
      Labels: { 'dormice.prefill-test-helper': 'true' },
    });
    try {
      await helper.start();
      mark('stage: writing 160MB HOME inside helper');
      await execa('docker', [
        'exec',
        helper.id!,
        'sh',
        '-c',
        `mkdir -p /home/user/sub && dd if=/dev/urandom of=/home/user/big.blob bs=1048576 count=${BIG_MB} 2>/dev/null && echo seed > /home/user/small.txt && echo deep > /home/user/sub/nested.txt && chown -R 1000:1000 /home/user`,
      ]);
      // The donor-side checksum, taken while the only copy still lives in
      // the helper — the disk copy is compared against this later.
      mark('stage: donor md5');
      const donorMd5 = (
        await execa('docker', [
          'exec',
          helper.id!,
          'sh',
          '-c',
          'md5sum /home/user/big.blob',
        ])
      ).stdout.split(/\s+/)[0] ?? '';
      mark('stage: committing donor image');
      await helper.commit({ repo: 'dormice-prefill-big', tag: 'latest' });
      mark('stage: donor image committed');
      return donorMd5;
    } finally {
      await helper.remove({ force: true }).catch(() => {});
    }
  };

  afterAll(async () => {
    try {
      await docker.getImage(BIG_IMAGE).remove({ force: true });
    } catch {
      // Never staged (suite failed before stageBigHome) — nothing to clean.
    }
  });

  describe('DockerExecutor: prefillHomeFromImage moves a HOME bigger than 100MB', () => {
    it(
      `a ${BIG_MB}MB HOME arrives byte-exact with owners and nesting preserved`,
      async () => {
        const donorMd5 = await stageBigHome();
        const dataDir = await mkdtemp(
          path.join(tmpdir(), 'dormice-prefill-contract-'),
        );
        const logs: string[] = [];
        const executor = new DockerExecutor({
          baseImage: () => image,
          // No fleet registry on the exam host: the committed donor image
          // is present locally, and nothing else is named.
          registry: { address: () => null, username: 'dormice', password: 'x' },
          dataDir,
          resources: () => ({ diskSizeGb: 1, cpus: 1, memoryGb: 1 }),
          pidsLimit: () => 256,
          reclaimTimeoutSeconds: 45,
          log: (msg) => {
            logs.push(msg);
            mark(`executor: ${msg}`);
          },
        });
        const id = randomUUID();
        const mnt = path.join(dataDir, 'mnt', id);
        try {
          // The birth as production runs it: prefill is create()'s
          // acceleration step, sitting between provisionDisk and
          // launchContainer — so the exam runs the whole birth, not a
          // hand-staged half of it.
          mark('create: starting full birth');
          await executor.create(id, {
            prefillHome: true,
            image: BIG_IMAGE,
            diskGb: 1,
          });

          // The big file: exact size (a buffered move would have died long
          // before this assertion) and exact content (the donor checksum).
          const big = await stat(path.join(mnt, 'big.blob'));
          expect(big.size).toBe(BIG_MB * 1024 * 1024);
          const diskMd5 = (
            await execa('md5sum', [path.join(mnt, 'big.blob')])
          ).stdout.split(/\s+/)[0];
          expect(diskMd5).toBe(donorMd5);

          // tar -p as root restores the recorded owners: uid-1000 files
          // stay uid 1000 — the same contract importDisk relies on.
          const small = await stat(path.join(mnt, 'small.txt'));
          expect(small.uid).toBe(1000);

          // The tree, not just the top: a nested directory came along.
          expect(existsSync(path.join(mnt, 'sub', 'nested.txt'))).toBe(true);

          // The success is a logged fact, not a silent one.
          expect(logs.join('\n')).toMatch(
            new RegExp(`prefilled ${id} /home/user from ${BIG_IMAGE}`),
          );
        } finally {
          await executor.destroy(id).catch(() => {});
          await rm(dataDir, { recursive: true, force: true });
        }
      },
      600_000,
    );
  });
} else {
  describe.skip(
    'prefill contract: DockerExecutor (set DORMICE_DOCKER_CONTRACT=1 and DORMICE_DOCKER_CONTRACT_IMAGE on a Linux docker host)',
    () => {},
  );
}
