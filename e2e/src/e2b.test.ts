import { Dormice } from '@dormice/sdk';
import { CommandExitError, Sandbox } from 'e2b';
import { describe, expect, inject, it } from 'vitest';
import { door, until as poll, settled, spoofHost } from './helpers';

// The compatibility promise, verified with the promise's own artifact: the
// OFFICIAL e2b package, pointed by exactly two URLs (plus its API key) at
// the gateway — the door every production client knocks at, so every SDK
// call here crosses the gateway's faces and then the node's. Nothing in
// here imports Dormice code — if these tests pass, a real E2B application
// migrates by changing configuration, not code. What still goes to the
// node directly is what the official SDK does not send: the watcher trio's
// raw Connect posts, the port proxy's requests under a spoofed Host, and
// the native client that stages the watch-freeze test.
const connection = () => ({
  apiKey: `e2b_${inject('dormiceToken')}`,
  apiUrl: `${door()}/e2b/api`,
  sandboxUrl: `${door()}/e2b/envd`,
});

function sleep(seconds: number) {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

/** Polls until the observation holds — terminal output has no fixed schedule. */
async function until(check: () => boolean, timeoutMs = 8_000) {
  const before = Date.now();
  while (!check()) {
    if (Date.now() - before > timeoutMs) {
      throw new Error('condition never became true');
    }
    await sleep(0.05);
  }
}

/** A GET with a spoofed Host header, at node A by default or at the door (helpers.ts spoofHost). */
const throughProxy = (
  host: string,
  path = '/',
  via = inject('dormiceEndpoint'),
) => spoofHost(via, host, path);

describe('official e2b SDK through the gateway', () => {
  it('creates a sandbox and runs a command', async () => {
    await expect(
      Sandbox.create({
        ...connection(),
        volumeMounts: { '/data': 'project-files' },
      }),
    ).rejects.toThrow(/501:.*volumeMounts/);
    const sbx = await Sandbox.create({ ...connection(), volumeMounts: {} });
    try {
      expect(sbx.sandboxId).toBeTruthy();
      const result = await sbx.commands.run('echo hello-dormice');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('hello-dormice\n');
    } finally {
      await sbx.kill();
    }
  });

  it('a minted API key drives the official SDK through the door exactly like the fleet token', async () => {
    // Minted at the gateway over the native face; the gateway's E2B face
    // accepts it as e2b_<key> — pure hex by construction, so even the
    // Python SDK's client-side e2b_[0-9a-f]+ validation would let it
    // through. A node knows only the fleet token: a key is the door's to
    // judge, and the E2B control plane there places on node A and
    // forwards by id.
    const dormice = new Dormice({
      endpoint: door(),
      token: inject('dormiceToken'),
    });
    const { apiKey, token } = await dormice.createApiKey('e2b-face');
    try {
      const sbx = await Sandbox.create({
        ...connection(),
        apiKey: `e2b_${token}`,
      });
      try {
        const result = await sbx.commands.run('echo keyed');
        expect(result.stdout).toBe('keyed\n');
      } finally {
        await sbx.kill();
      }
    } finally {
      await dormice.revokeApiKey(apiKey.id);
    }
    // Revoked: the same key is refused at the control-plane door.
    await expect(
      Sandbox.create({ ...connection(), apiKey: `e2b_${token}` }),
    ).rejects.toThrow(/invalid API key/);
  });

  it('throws CommandExitError on a nonzero exit — the SDK’s own contract', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      const error = await sbx.commands.run('exit 3').catch((e) => e);
      expect(error).toBeInstanceOf(CommandExitError);
      expect(error.exitCode).toBe(3);
    } finally {
      await sbx.kill();
    }
  });

  it('streams output live through onStdout, not buffered', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      const chunks: Array<{ text: string; at: number }> = [];
      const result = await sbx.commands.run(
        'echo first; sleep 1; echo second',
        {
          onStdout: (text) => {
            chunks.push({ text, at: Date.now() });
          },
        },
      );
      expect(result.stdout).toBe('first\nsecond\n');
      const at = chunks.map((c) => c.at);
      // A real gap between chunks is what "streaming" means; a buffered
      // implementation delivers everything at once.
      expect(Math.max(...at) - Math.min(...at)).toBeGreaterThanOrEqual(500);
    } finally {
      await sbx.kill();
    }
  });

  it('honors cwd and envs per command, with sandbox envs underneath', async () => {
    const sbx = await Sandbox.create({
      ...connection(),
      envs: { FROM_SANDBOX: 'base-value' },
    });
    try {
      const cwd = await sbx.commands.run('pwd', { cwd: '/tmp' });
      expect(cwd.stdout).toBe('/tmp\n');
      const fromSandbox = await sbx.commands.run('printenv FROM_SANDBOX');
      expect(fromSandbox.stdout).toBe('base-value\n');
      const shadowed = await sbx.commands.run('printenv FROM_SANDBOX', {
        envs: { FROM_SANDBOX: 'per-command' },
      });
      expect(shadowed.stdout).toBe('per-command\n');
    } finally {
      await sbx.kill();
    }
  });

  it('writes, reads, lists, stats, renames and removes files', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      const entry = await sbx.files.write(
        'notes/hello.txt',
        '你好,Dormice ✓\n',
      );
      expect(entry.path).toBe('/home/user/notes/hello.txt');
      expect(await sbx.files.read('notes/hello.txt')).toBe('你好,Dormice ✓\n');

      // The array form writes a batch.
      await sbx.files.write([
        { path: 'notes/a.txt', data: 'a' },
        { path: 'notes/b.txt', data: 'b' },
      ]);
      const names = (await sbx.files.list('notes')).map((e) => e.name).sort();
      expect(names).toEqual(['a.txt', 'b.txt', 'hello.txt']);

      expect(await sbx.files.exists('notes/a.txt')).toBe(true);
      expect(await sbx.files.exists('notes/void.txt')).toBe(false);

      const info = await sbx.files.getInfo('notes/a.txt');
      expect(info.type).toBe('file');
      expect(Number(info.size)).toBe(1);

      const renamed = await sbx.files.rename('notes/a.txt', 'notes/z.txt');
      expect(renamed.path).toBe('/home/user/notes/z.txt');

      expect(await sbx.files.makeDir('notes/deep/er')).toBe(true);
      expect(await sbx.files.makeDir('notes/deep/er')).toBe(false);

      await sbx.files.remove('notes');
      expect(await sbx.files.exists('notes')).toBe(false);
    } finally {
      await sbx.kill();
    }
  });

  it('round-trips bytes exactly', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      const bytes = new Uint8Array(512).map((_, i) => i % 256);
      await sbx.files.write('blob.bin', bytes.buffer);
      const back = await sbx.files.read('blob.bin', { format: 'bytes' });
      expect(Buffer.from(back).equals(Buffer.from(bytes))).toBe(true);
    } finally {
      await sbx.kill();
    }
  });

  it('signed URLs from the SDK work bare over fetch: download, upload, refusals', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      await sbx.files.write('signed/hello.txt', 'signed content\n');

      // The URL the SDK actually builds (new URL('/files', sandboxUrl)
      // strips the /e2b/envd prefix — this test is what pins that reality).
      const url = await sbx.downloadUrl('signed/hello.txt', {
        useSignatureExpiration: 300,
      });
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('signed content\n');

      // Tampering with the signature closes the door.
      const forged = new URL(url);
      forged.searchParams.set('signature', 'v1_forged');
      expect((await fetch(forged)).status).toBe(401);

      // An expired signature closes it too, by name.
      const expiredUrl = await sbx.downloadUrl('signed/hello.txt', {
        useSignatureExpiration: -10,
      });
      const expired = await fetch(expiredUrl);
      expect(expired.status).toBe(401);
      expect(((await expired.json()) as { message: string }).message).toBe(
        'signature is already expired',
      );

      // Upload the way the docs show: FormData against uploadUrl, the
      // part's filename carrying the destination path.
      const uploadUrl = await sbx.uploadUrl();
      const form = new FormData();
      form.append(
        'file',
        new Blob(['uploaded via signed url\n']),
        'signed/up.txt',
      );
      const up = await fetch(uploadUrl, { method: 'POST', body: form });
      expect(up.status).toBe(200);
      expect(await sbx.files.read('signed/up.txt')).toBe(
        'uploaded via signed url\n',
      );
    } finally {
      await sbx.kill();
    }
  });

  it('signed URLs minted through the door work through the door: the form carries no sandbox id, and the door asks the node', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      await sbx.files.write('signed/door.txt', 'through the door\n');
      const url = await sbx.downloadUrl('signed/door.txt');
      // The URL the SDK really builds off a door origin: the door's root
      // /files, no sandbox id anywhere — what a browser opens.
      expect(url.startsWith(`${door()}/files?`)).toBe(true);
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('through the door\n');
      const forged = new URL(url);
      forged.searchParams.set('signature', 'v1_forged');
      expect((await fetch(forged)).status).toBe(401);
    } finally {
      await sbx.kill();
    }
  });

  it('reports info, appears in list, and can be found by metadata', async () => {
    const filters = {
      run: 'metadata-lookup',
      'team name': '蓝/green & 100% + %2F',
    };
    const sbx = await Sandbox.create({
      ...connection(),
      metadata: { suite: 'e2b-e2e', ...filters },
    });
    try {
      expect(await sbx.isRunning()).toBe(true);
      const info = await sbx.getInfo();
      expect(info.state).toBe('running');
      expect(info.metadata).toMatchObject({ run: 'metadata-lookup' });

      for (const apiUrl of [connection().apiUrl, `${door()}/e2b/api`]) {
        const server = { ...connection(), apiUrl };
        const found = await Sandbox.list({
          ...server,
          query: { metadata: filters },
        }).nextItems();
        expect(found.map((s) => s.sandboxId)).toContain(sbx.sandboxId);
      }
    } finally {
      await sbx.kill();
    }
  });

  it('finds by a metadata value that needs escaping: an email, a path, a space', async () => {
    // The SDK percent-encodes each key and value itself before the filter
    // string is built and encoded; a server one layer short compares the
    // escapes and finds nothing, without an error.
    const metadata = {
      owner: 'alice@example.com',
      'path/key': 'a b/c:d 100% 中文+',
    };
    const sbx = await Sandbox.create({ ...connection(), metadata });
    try {
      const found = await Sandbox.list({
        ...connection(),
        query: { metadata },
      }).nextItems();
      expect(found.map((s) => s.sandboxId)).toEqual([sbx.sandboxId]);
    } finally {
      await sbx.kill();
    }
  });

  it('getMetrics answers at least one sample; a killed sandbox refuses', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      // The 1s sampler may already have rows, and the live fallback covers
      // the window before its first tick — either way, never empty. The
      // newest sample sits last (history is ascending).
      const metrics = await sbx.getMetrics();
      expect(metrics.length).toBeGreaterThanOrEqual(1);
      const m = metrics.at(-1);
      if (!m) throw new Error('unreachable');
      expect(m.timestamp).toBeInstanceOf(Date);
      expect(Math.abs(m.timestamp.getTime() - Date.now())).toBeLessThan(60_000);
      expect(m.cpuCount).toBeGreaterThanOrEqual(1);
      expect(m.memTotal).toBeGreaterThan(0);
      expect(m.memUsed).toBeLessThanOrEqual(m.memTotal);
      expect(m.diskTotal).toBeGreaterThan(0);
      expect(m.diskUsed).toBeLessThanOrEqual(m.diskTotal);
    } finally {
      await sbx.kill();
    }
    await expect(sbx.getMetrics()).rejects.toThrow(/not found/i);
  });

  it('kill destroys for real: gone from list, connect refuses, second kill is false', async () => {
    const sbx = await Sandbox.create(connection());
    await sbx.files.write('doomed.txt', 'will not survive');
    expect(await sbx.kill()).toBe(true);

    expect(await sbx.isRunning()).toBe(false);
    await expect(Sandbox.connect(sbx.sandboxId, connection())).rejects.toThrow(
      /not found/i,
    );
    expect(await Sandbox.kill(sbx.sandboxId, connection())).toBe(false);
  });

  it('a sandbox dies at its timeout — E2B semantics, honored for real', async () => {
    const sbx = await Sandbox.create({ ...connection(), timeoutMs: 2_000 });
    expect(await sbx.isRunning()).toBe(true);
    // Past the deadline plus a scanner sweep (the e2e daemon sweeps every
    // second): the sandbox must be protocol-dead and physically reaped.
    await sleep(3.5);
    expect(await sbx.isRunning()).toBe(false);
    await expect(Sandbox.connect(sbx.sandboxId, connection())).rejects.toThrow(
      /not found/i,
    );
  });

  it('onTimeout pause parks the sandbox instead; connect revives it, files intact', async () => {
    const sbx = await Sandbox.create({
      ...connection(),
      timeoutMs: 2_000,
      lifecycle: { onTimeout: 'pause' },
    });
    try {
      await sbx.files.write('keep.txt', 'still here');
      await sleep(3.5);
      expect(await sbx.isRunning()).toBe(false);
      const info = await sbx.getInfo();
      expect(info.state).toBe('paused');

      const revived = await Sandbox.connect(sbx.sandboxId, connection());
      expect(await revived.isRunning()).toBe(true);
      expect(await revived.files.read('keep.txt')).toBe('still here');
    } finally {
      await Sandbox.kill(sbx.sandboxId, connection()).catch(() => {});
    }
  }, 20_000);

  it('pause and connect: explicit pause parks and outlives the deadline the sandbox was paused under, connect resumes, files intact', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      await sbx.files.write('nap.txt', 'through the nap');
      // Three seconds to live, set last: only the pause has to beat them.
      await sbx.setTimeout(3_000);
      expect(await sbx.pause()).toBe(true);
      expect(await sbx.isRunning()).toBe(false);
      expect((await sbx.getInfo()).state).toBe('paused');
      // Pausing an already-paused sandbox reports false, not an error.
      expect(await sbx.pause()).toBe(false);
      // Past the deadline it was paused under, plus a scanner sweep (the
      // e2e daemon sweeps every second): left running, it would be gone.
      await sleep(4.5);
      expect((await sbx.getInfo()).state).toBe('paused');

      const revived = await Sandbox.connect(sbx.sandboxId, connection());
      expect((await revived.getInfo()).state).toBe('running');
      expect(await revived.files.read('nap.txt')).toBe('through the nap');
    } finally {
      await Sandbox.kill(sbx.sandboxId, connection()).catch(() => {});
    }
  }, 20_000);

  it('setTimeout extends the lease', async () => {
    const sbx = await Sandbox.create({ ...connection(), timeoutMs: 2_000 });
    try {
      await sbx.setTimeout(600_000);
      await sleep(3.5);
      // Without the extension this sandbox would be dead by now.
      expect(await sbx.isRunning()).toBe(true);
    } finally {
      await sbx.kill();
    }
  });

  it('background commands: run detached, kill through the handle', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      const handle = await sbx.commands.run('sleep 30', { background: true });
      expect(handle.pid).toBeGreaterThan(0);
      expect(await handle.kill()).toBe(true);
      const error = await handle.wait().catch((e) => e);
      expect(error).toBeInstanceOf(CommandExitError);
      expect(error.exitCode).toBe(137);
    } finally {
      await sbx.kill();
    }
  });

  it('disconnect does not kill: commands.connect reattaches and sees the ending', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      const handle = await sbx.commands.run('sleep 1; echo late-news', {
        background: true,
      });
      await handle.disconnect();

      const seen: string[] = [];
      const reattached = await sbx.commands.connect(handle.pid, {
        onStdout: (text) => {
          seen.push(text);
        },
      });
      const result = await reattached.wait();
      expect(result.exitCode).toBe(0);
      expect(seen.join('')).toBe('late-news\n');
    } finally {
      await sbx.kill();
    }
  });

  it('commands.list shows the living and empties after they exit', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      const handle = await sbx.commands.run('sleep 30', { background: true });
      const listed = await sbx.commands.list();
      expect(listed.map((p) => p.pid)).toContain(handle.pid);
      expect(listed[0]?.cmd).toBe('/bin/bash');

      await handle.kill();
      await handle.wait().catch(() => {});
      expect(await sbx.commands.list()).toEqual([]);
    } finally {
      await sbx.kill();
    }
  });

  it('stdin: sendStdin feeds the command, closeStdin is EOF', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      const seen: string[] = [];
      const handle = await sbx.commands.run('cat', {
        background: true,
        stdin: true,
        onStdout: (text) => {
          seen.push(text);
        },
      });
      await handle.sendStdin('hello ');
      await handle.sendStdin('dormice');
      await handle.closeStdin();
      const result = await handle.wait();
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe('hello dormice');
      expect(seen.join('')).toBe('hello dormice');
    } finally {
      await sbx.kill();
    }
  });

  it("user:'root' changes who commands and PTYs run as; unknown names are refused", async () => {
    const sbx = await Sandbox.create(connection());
    try {
      expect((await sbx.commands.run('whoami')).stdout).toBe('user\n');
      expect((await sbx.commands.run('id -u')).stdout).toBe('1000\n');
      expect((await sbx.commands.run('whoami', { user: 'root' })).stdout).toBe(
        'root\n',
      );
      expect((await sbx.commands.run('id -u', { user: 'root' })).stdout).toBe(
        '0\n',
      );

      await expect(
        sbx.commands.run('whoami', { user: 'nobody' }),
      ).rejects.toThrow(/invalid username: 'nobody'/);

      // A root terminal: `id` because a root prompt already says "root",
      // while uid=0 can only come from the shell itself.
      const seen: string[] = [];
      const term = await sbx.pty.create({
        cols: 80,
        rows: 24,
        user: 'root',
        onData: (data) => {
          seen.push(Buffer.from(data).toString('utf8'));
        },
      });
      await sbx.pty.sendInput(term.pid, new TextEncoder().encode('id\r'));
      await until(() => seen.join('').includes('uid=0'));
      await sbx.pty.kill(term.pid);
    } finally {
      await sbx.kill();
    }
  });

  it('pty.create: a live terminal — typed input runs, resize lands, kill ends it', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      const seen: string[] = [];
      const term = await sbx.pty.create({
        cols: 80,
        rows: 24,
        onData: (data) => {
          seen.push(Buffer.from(data).toString('utf8'));
        },
      });
      expect(term.pid).toBeGreaterThan(0);

      await sbx.pty.sendInput(
        term.pid,
        new TextEncoder().encode('echo from-the-pty\r'),
      );
      await until(() => seen.join('').includes('from-the-pty'));

      await sbx.pty.resize(term.pid, { cols: 120, rows: 40 });
      await sbx.pty.sendInput(
        term.pid,
        new TextEncoder().encode('stty size\r'),
      );
      await until(() => seen.join('').includes('40 120'));

      expect(await sbx.pty.kill(term.pid)).toBe(true);
      expect(await sbx.pty.kill(term.pid)).toBe(false);
    } finally {
      await sbx.kill();
    }
  });

  it('getHost builds the wildcard host from the served domain', async () => {
    // Pure client-side string assembly — but from OUR domain field, which
    // is the whole point: the daemon told the SDK where sandboxes live.
    // Polled: settings-hot swaps the shared node's domain for a second or
    // two at a time (the edit travels by check-in since 2026-09-14), and a
    // sandbox created inside that window is told the other domain. The
    // seed is the steady state and always comes back.
    await poll(async () => {
      const sbx = await Sandbox.create(connection());
      try {
        return sbx.getHost(8000) === `8000-${sbx.sandboxId}.sbx.dormice.test`
          ? true
          : undefined;
      } finally {
        await sbx.kill();
      }
    });
  });

  it('watchDir streams filesystem events for changes made through the SDK', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      const events: Array<{ name: string; type: string }> = [];
      const handle = await sbx.files.watchDir(
        '.',
        (event) => {
          events.push({ name: event.name, type: event.type });
        },
        { recursive: true, timeoutMs: 30_000, user: 'root' },
      );
      const root = { user: 'root' };
      const written = await sbx.files.write('watched.txt', 'hello', root);
      expect(written.path).toBe('/root/watched.txt');
      expect(await sbx.files.read('watched.txt', root)).toBe('hello');
      expect(await sbx.files.exists('/home/user/watched.txt')).toBe(false);
      await until(() =>
        events.some((e) => e.name === 'watched.txt' && e.type === 'create'),
      );
      // Recursive: a change deep in the tree arrives with its relative path.
      await sbx.files.makeDir('nested', root);
      await sbx.files.write('nested/deep.txt', 'deeper', root);
      await until(() =>
        events.some((e) => e.name === 'nested/deep.txt' && e.type === 'create'),
      );
      const renamed = await sbx.files.rename('watched.txt', 'moved.txt', root);
      expect(renamed.path).toBe('/root/moved.txt');
      expect(
        (await sbx.files.list('.', root)).map((entry) => entry.name),
      ).toContain('moved.txt');
      await sbx.files.remove('moved.txt', root);
      expect(await sbx.files.exists('moved.txt', root)).toBe(false);
      await handle.stop();
    } finally {
      await sbx.kill();
    }
  });

  it('an attached watch does not keep the sandbox warm; waking it resumes events', async () => {
    // The product thesis applied to watch: watching is passive, so the idle
    // scanner freezes a watched sandbox — and no event is lost, because the
    // disk only changes from inside, and reaching inside wakes it first.
    // Reverse-proven: with an exec heartbeat attached to the watch stream,
    // the freeze below never happens and this test times out.
    const dormice = new Dormice({
      endpoint: inject('dormiceEndpoint'),
      token: inject('dormiceToken'),
    });
    const name = `watch-freeze-${Date.now()}`;
    // Native acquire sets the second-scale policy; the e2b face then joins
    // the same sandbox through the metadata.name extension.
    await dormice.acquireSandbox(name, {
      policy: { freezeAfterSeconds: 1, stopAfterSeconds: null },
    });
    const sbx = await Sandbox.create({
      ...connection(),
      metadata: { name },
    });
    try {
      const events: Array<{ name: string; type: string }> = [];
      const handle = await sbx.files.watchDir(
        '/home/user',
        (event) => {
          events.push({ name: event.name, type: event.type });
        },
        { timeoutMs: 60_000 },
      );
      // The real wall-clock scanner freezes the sandbox under the open watch.
      const frozen = async () => {
        const { sandboxes } = await dormice.listSandboxes();
        return sandboxes.find((s) => s.name === name)?.state;
      };
      const deadline = Date.now() + 15_000;
      while ((await frozen()) !== 'frozen') {
        if (Date.now() > deadline) throw new Error('sandbox never froze');
        await sleep(0.2);
      }
      // Any touch from outside wakes it; the watcher resumes and reports.
      await sbx.files.write('woke-up.txt', 'events survive the ice age');
      await until(
        () =>
          events.some((e) => e.name === 'woke-up.txt' && e.type === 'create'),
        10_000,
      );
      await handle.stop();
    } finally {
      await dormice.destroySandbox(name);
    }
  });

  it('the polling watcher trio works over the wire — what the sync SDKs use', async () => {
    const sbx = await Sandbox.create(connection());
    try {
      // The JS SDK never calls these three; drive them as raw Connect unary
      // posts, the way a sync SDK would. The access token comes off the
      // wire (connect echoes it) — it derives from the daemon's signing
      // secret, so no client can compute it locally, this test included.
      const connectRes = await fetch(
        `${inject('dormiceEndpoint')}/e2b/api/sandboxes/${sbx.sandboxId}/connect`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': `e2b_${inject('dormiceToken')}`,
          },
          body: JSON.stringify({}),
        },
      );
      const { envdAccessToken } = (await connectRes.json()) as {
        envdAccessToken: string;
      };
      const rpc = async (
        method: string,
        body: Record<string, unknown>,
        headers: Record<string, string> = {},
      ) => {
        const res = await fetch(
          `${inject('dormiceEndpoint')}/e2b/envd/filesystem.Filesystem/${method}`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'e2b-sandbox-id': sbx.sandboxId,
              'x-access-token': envdAccessToken,
              ...headers,
            },
            body: JSON.stringify(body),
          },
        );
        return {
          status: res.status,
          json: (await res.json()) as Record<string, unknown>,
        };
      };
      const operationId = crypto.randomUUID();
      const created = await rpc(
        'CreateWatcher',
        { path: '/home/user' },
        { 'x-dormice-watcher-operation-id': operationId },
      );
      expect(created.status).toBe(200);
      const watcherId = created.json.watcherId as string;
      // Model a lost first response by issuing the same operation again.
      const replayed = await rpc(
        'CreateWatcher',
        { path: '/home/user/./' },
        { 'x-dormice-watcher-operation-id': operationId },
      );
      expect(replayed).toEqual({ status: 200, json: { watcherId } });

      await sbx.files.write('polled.txt', 'x');
      // Poll like a sync SDK: drain until the event shows up.
      let drained: Array<{ name: string; type: string }> = [];
      const deadline = Date.now() + 8_000;
      while (
        !drained.some(
          (e) => e.name === 'polled.txt' && e.type === 'EVENT_TYPE_CREATE',
        )
      ) {
        if (Date.now() > deadline) throw new Error('event never arrived');
        const got = await rpc('GetWatcherEvents', { watcherId });
        drained = drained.concat(
          (got.json.events ?? []) as Array<{ name: string; type: string }>,
        );
        await sleep(0.1);
      }

      const removed = await rpc('RemoveWatcher', { watcherId });
      expect(removed.status).toBe(200);
      // A retry after the successful response was lost is still success.
      const removedAgain = await rpc('RemoveWatcher', { watcherId });
      expect(removedAgain.status).toBe(200);
      const gone = await rpc('GetWatcherEvents', { watcherId });
      expect(gone.status).toBe(404);
      expect(gone.json.code).toBe('not_found');
    } finally {
      await sbx.kill();
    }
  });

  it('the Dormice extension: metadata.name makes create idempotent, data persists', async () => {
    const first = await Sandbox.create({
      ...connection(),
      metadata: { name: 'e2e-agent-key' },
    });
    try {
      await first.files.write('persistent.txt', 'same sandbox every time');
      const second = await Sandbox.create({
        ...connection(),
        metadata: { name: 'e2e-agent-key' },
      });
      expect(second.sandboxId).toBe(first.sandboxId);
      expect(await second.files.read('persistent.txt')).toBe(
        'same sandbox every time',
      );
    } finally {
      await first.kill();
    }
  });

  it('creates from a registered template name; info reports it as templateId and name', async () => {
    // Registration is the operator's native verb; the official SDK then
    // consumes the name as its templateID — aliases are the same wire.
    // The image must exist in docker mode; the base image serves both.
    const dormice = new Dormice({
      endpoint: door(),
      token: inject('dormiceToken'),
    });
    await dormice.registerTemplate(
      'e2e-tpl',
      process.env.DORMICE_BASE_IMAGE ?? 'img:e2e-tpl',
    );
    // Registered at the door; node A holds it after its next check-in.
    await settled();
    const sbx = await Sandbox.create('e2e-tpl', connection());
    try {
      const info = await sbx.getInfo();
      expect(info.templateId).toBe('e2e-tpl');
      expect(info.name).toBe('e2e-tpl');
    } finally {
      await sbx.kill();
      await dormice.removeTemplate('e2e-tpl');
    }
  });

  it('refuses an unregistered template name with the 404 the SDK can read', async () => {
    await expect(
      Sandbox.create('never-registered', connection()),
    ).rejects.toThrow(
      /404: template 'never-registered' is unavailable or being removed/,
    );
  });
});

// The proxy's end-to-end round trip against the fake executor's echo
// upstream; docker mode reaches a real in-sandbox server instead (below).
describe.runIf(process.env.DORMICE_EXECUTOR !== 'docker')(
  'sandbox port proxy, fake executor',
  () => {
    it('a Host-routed request lands inside the sandbox and echoes back', async () => {
      const sbx = await Sandbox.create(connection());
      try {
        // The seed domain, spelled out rather than read off getHost():
        // settings-hot.test.ts moves the shared domain for a few seconds
        // at a time, a create inside that window is told the other domain,
        // and the seed is the steady state that comes back (the getHost
        // exam above covers the assembly). Each door is asked until its
        // proxy answers: a 404 mid-switch is the router speaking while the
        // edit travels — the gateway keys on its own copy at once, the
        // node on its next check-in (seen in a local run, 2026-09-14).
        const host = `8000-${sbx.sandboxId}.sbx.dormice.test`;
        const proxied = (via: string, path: string) =>
          poll(async () => {
            const res = await throughProxy(host, path, via);
            return res.status === 200 ? res : undefined;
          });
        const res = await proxied(inject('dormiceEndpoint'), '/hello?from=e2e');
        const echo = JSON.parse(res.body);
        expect(echo.sandboxId).toBe(sbx.sandboxId);
        expect(echo.path).toBe('/hello?from=e2e');
        expect(echo.host).toBe(host);
        // The same URL at the door: the gateway reads the id off the Host,
        // finds the node holding it and forwards, Host kept — getHost()
        // works through the fleet's one door, which is where the wildcard
        // DNS points in production.
        const viaDoor = await proxied(door(), '/hello?from=door');
        expect(JSON.parse(viaDoor.body)).toMatchObject({
          sandboxId: sbx.sandboxId,
          path: '/hello?from=door',
          host,
        });
      } finally {
        await sbx.kill();
      }
    });
  },
);

// Identity and real-shell behavior only a real container can answer; the
// pocket interpreter has no users or profiles. The docker-mode e2e run on
// the test machine covers these.
describe.runIf(process.env.DORMICE_EXECUTOR === 'docker')(
  'official e2b SDK, docker executor only',
  () => {
    it('commands run as user (uid 1000), never root', async () => {
      const sbx = await Sandbox.create(connection());
      try {
        const result = await sbx.commands.run('whoami && id -u');
        expect(result.stdout).toBe('user\n1000\n');
      } finally {
        await sbx.kill();
      }
    });

    it('runs a login shell: the image profile is loaded', async () => {
      const sbx = await Sandbox.create(connection());
      try {
        // `bash -l -c` sources the profile; $HOME comes from the user entry.
        const result = await sbx.commands.run('echo $HOME');
        expect(result.stdout).toBe('/home/user\n');
      } finally {
        await sbx.kill();
      }
    });

    it("root has real powers: write and read under /root, where 'user' cannot", async () => {
      const sbx = await Sandbox.create(connection());
      try {
        await sbx.files.write('/root/probe.txt', 'root wrote this\n', {
          user: 'root',
        });
        expect(await sbx.files.read('/root/probe.txt', { user: 'root' })).toBe(
          'root wrote this\n',
        );
        // /root is 0700: the default user cannot even stat inside it.
        await expect(sbx.files.read('/root/probe.txt')).rejects.toThrow();
        // Ownership followed the writer.
        const owner = await sbx.commands.run('stat -c %U /root/probe.txt', {
          user: 'root',
        });
        expect(owner.stdout).toBe('root\n');
      } finally {
        await sbx.kill();
      }
    });

    it('passwordless sudo elevates: setuid works inside the sandbox', async () => {
      const sbx = await Sandbox.create(connection());
      try {
        // Not user:'root' (that is exec-from-outside): sudo is the sandbox
        // elevating itself, which needs the image's sudoers entry, runsc's
        // --allow-suid and the absent no-new-privileges all at once.
        const result = await sbx.commands.run(
          'sudo -n whoami && sudo -n id -u',
        );
        expect(result.stdout).toBe('root\n0\n');
      } finally {
        await sbx.kill();
      }
    });

    it('metrics watch a real disk fill: dd 5 MiB and diskUsed grows', async () => {
      const sbx = await Sandbox.create(connection());
      try {
        // History is ascending — the NEWEST sample is last, and reading the
        // first would keep watching a stale baseline forever.
        const before = (await sbx.getMetrics()).at(-1);
        if (!before) throw new Error('no baseline sample');
        await sbx.commands.run(
          'dd if=/dev/zero of=/home/user/fill.bin bs=1M count=5 conv=fsync',
        );
        // Re-read until the filesystem's accounting catches up.
        let after = (await sbx.getMetrics()).at(-1);
        const deadline = Date.now() + 20_000;
        while (
          (after?.diskUsed ?? 0) <= before.diskUsed &&
          Date.now() < deadline
        ) {
          await sleep(0.5);
          after = (await sbx.getMetrics()).at(-1);
        }
        expect(after?.diskUsed ?? 0).toBeGreaterThan(before.diskUsed);
      } finally {
        await sbx.kill();
      }
    });

    it('getHost reaches a real server started in the sandbox', async () => {
      const sbx = await Sandbox.create(connection());
      try {
        await sbx.commands.run('python3 -m http.server 8000 --directory /tmp', {
          background: true,
        });
        const host = sbx.getHost(8000);
        // The server takes a beat to bind; poll through the proxy.
        let last = { status: 0, body: '' };
        await until(() => {
          void throughProxy(host, '/').then((res) => {
            last = res;
          });
          return last.status === 200;
        });
        expect(last.body.length).toBeGreaterThan(0);
      } finally {
        await sbx.kill();
      }
    });

    it('a port nobody listens on answers 502, honestly', async () => {
      const sbx = await Sandbox.create(connection());
      try {
        const res = await throughProxy(sbx.getHost(9999), '/');
        expect(res.status).toBe(502);
        expect(JSON.parse(res.body).message).toContain('not listening');
      } finally {
        await sbx.kill();
      }
    });

    it('a real chmod arrives as a chmod event — only a real kernel emits ATTRIB', async () => {
      const sbx = await Sandbox.create(connection());
      try {
        await sbx.files.write('mode-me.txt', 'x');
        const events: Array<{ name: string; type: string }> = [];
        const handle = await sbx.files.watchDir(
          '/home/user',
          (event) => {
            events.push({ name: event.name, type: event.type });
          },
          { timeoutMs: 30_000 },
        );
        await sbx.commands.run('chmod 600 /home/user/mode-me.txt');
        await until(() =>
          events.some((e) => e.name === 'mode-me.txt' && e.type === 'chmod'),
        );
        await handle.stop();
      } finally {
        await sbx.kill();
      }
    });

    it('the PTY runs a real interactive bash on the sandbox disk', async () => {
      const sbx = await Sandbox.create(connection());
      try {
        const seen: string[] = [];
        const term = await sbx.pty.create({
          cols: 80,
          rows: 24,
          onData: (data) => {
            seen.push(Buffer.from(data).toString('utf8'));
          },
        });
        // ls of the disk root: only a real shell on the real disk shows
        // mkfs's lost+found.
        await sbx.pty.sendInput(
          term.pid,
          new TextEncoder().encode('ls /home/user\r'),
        );
        await until(() => seen.join('').includes('lost+found'));
        await sbx.pty.kill(term.pid);
      } finally {
        await sbx.kill();
      }
    });

    it('a registered template boots real containers through the table-hit path', async () => {
      // The template points at the daemon's own base image under its
      // registered name: resolution goes through the templates table (not
      // the base-image sentinel), and the container must actually work.
      const image = process.env.DORMICE_BASE_IMAGE;
      if (!image) throw new Error('docker e2e requires DORMICE_BASE_IMAGE');
      const dormice = new Dormice({
        endpoint: door(),
        token: inject('dormiceToken'),
      });
      await dormice.registerTemplate('e2e-real-tpl', image);
      await settled();
      const sbx = await Sandbox.create('e2e-real-tpl', connection());
      try {
        expect((await sbx.getInfo()).templateId).toBe('e2e-real-tpl');
        const result = await sbx.commands.run('whoami');
        expect(result.stdout).toBe('user\n');
      } finally {
        await sbx.kill();
        await dormice.removeTemplate('e2e-real-tpl');
      }
    });
  },
);
