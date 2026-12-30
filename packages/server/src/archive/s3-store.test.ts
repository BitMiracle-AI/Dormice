import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { S3Store } from './s3-store';

/**
 * A bucket that goes quiet: what the store contract's mini S3 never does.
 * `answer` is the whole server; every connection still open at the end is
 * cut, since a server that stopped talking never closes one itself.
 */
async function startBucket(
  answer: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const CHUNK = Buffer.alloc(16 * 1024, 7);

describe('an S3 transfer that has gone quiet', () => {
  let dir: string;
  let bucket: { url: string; close(): Promise<void> } | undefined;

  const storeAt = (url: string, quietMs: number) =>
    new S3Store(
      {
        endpoint: url,
        bucket: 'exam',
        accessKeyId: 'exam-key',
        secretAccessKey: 'exam-secret',
        region: 'us-east-1',
        forcePathStyle: true,
      },
      quietMs,
    );

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'dormice-quiet-'));
  });

  afterEach(async () => {
    await bucket?.close();
    bucket = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  // Six seconds, and no less: under that the SDK's handler arms its own
  // limit at once and keeps it through the body, which it does not do at
  // any limit a deployment runs with — a shorter exam would pass on the
  // handler alone and pin nothing of the store's.
  it('is given up on when a download stops partway — a restore must end, one way or the other', async () => {
    bucket = await startBucket((_req, res) => {
      res.writeHead(200, { 'content-length': String(CHUNK.length * 8) });
      res.write(CHUNK);
      // …and not another byte, on a connection that stays open.
    });
    const started = Date.now();
    await expect(
      storeAt(bucket.url, 6_000).get('disks/a.tar.zst', path.join(dir, 'a')),
    ).rejects.toThrow('not a byte in 6 s');
    expect(Date.now() - started).toBeLessThan(9_000);
  }, 15_000);

  it('is given up on when an upload is taken and never answered', async () => {
    bucket = await startBucket((req) => {
      req.resume();
    });
    const source = path.join(dir, 'source');
    await writeFile(source, CHUNK);
    const started = Date.now();
    await expect(
      storeAt(bucket.url, 300).put('disks/a.tar.zst', source),
    ).rejects.toThrow();
    // The SDK retries what it can before giving up; each try ends by the
    // same limit.
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('is left alone while bytes keep coming, however long the whole takes', async () => {
    bucket = await startBucket((_req, res) => {
      res.writeHead(200, { 'content-length': String(CHUNK.length * 8) });
      let sent = 0;
      const timer = setInterval(() => {
        res.write(CHUNK);
        sent += 1;
        if (sent === 8) {
          clearInterval(timer);
          res.end();
        }
      }, 150);
    });
    const dest = path.join(dir, 'slow');
    // Eight chunks 150 ms apart: 1.2 s in all, four times the limit, and
    // never 300 ms without a byte.
    await storeAt(bucket.url, 300).get('disks/slow.tar.zst', dest);
    expect((await readFile(dest)).length).toBe(CHUNK.length * 8);
  });
});
