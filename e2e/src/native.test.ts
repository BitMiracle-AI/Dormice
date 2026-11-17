import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LIFECYCLE_POLICY,
  Dormice,
  ROOTFS_LIMIT_GB,
} from '@dormice/sdk';
import { describe, expect, inject, it } from 'vitest';
import { door, settled } from './helpers';

// One daemon serves the whole run, so every test uses its own sandbox name to
// stay independent of the others.
function client(token = inject('dormiceToken')) {
  return new Dormice({ endpoint: inject('dormiceEndpoint'), token });
}

/**
 * The fleet's door — node A's own gateway, a fleet of one. Templates,
 * keys and settings are registered there (design record #22); the node
 * takes them from its next check-in, so a write here is followed by
 * settled() before the node is asked to act on it.
 */
function viaDoor(token = inject('dormiceToken')) {
  return new Dormice({ endpoint: door(), token });
}

/** registerTemplate at the door, then the wait for node A to hold it. */
async function registerTemplate(name: string, image: string) {
  await viaDoor().registerTemplate(name, image);
  await settled();
}

function sleep(seconds: number) {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

describe('native API over a real daemon', () => {
  it('answers /healthz without a token, with the health of both lifecycle loops', async () => {
    const res = await fetch(`${inject('dormiceEndpoint')}/healthz`);
    expect(res.status).toBe(200);
    // Each loop's run of failed passes is counted where an operator looks
    // (heartbeat.ts); a healthy exam daemon has none.
    const loop = expect.objectContaining({
      failures: 0,
      failingSince: null,
      lastError: null,
    });
    expect(await res.json()).toEqual({
      status: 'ok',
      lifecycle: { cooling: loop, reconcile: loop },
    });
  });

  it('rejects a wrong token with 401', async () => {
    const bad = client('w'.repeat(64));
    await expect(bad.acquireSandbox('auth-key')).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 401,
    });
  });

  it('acquires a fresh sandbox: ready, active, default policy', async () => {
    const res = await client().acquireSandbox('fresh-key');
    expect(res.status).toBe('ready');
    expect(res.sandbox.state).toBe('active');
    expect(res.sandbox.name).toBe('fresh-key');
    // The exam daemon runs with S3 configured (see setup/daemon.ts), so the
    // archive default is live: a week from stopped to archived.
    expect(res.sandbox.policy).toEqual({
      ...DEFAULT_LIFECYCLE_POLICY,
      archiveAfterSeconds: 7 * 24 * 60 * 60,
    });
    expect(res.sandbox.endpoint).toBe(inject('dormiceEndpoint'));
  });

  it('is idempotent: the same key always returns the same sandbox', async () => {
    const first = await client().acquireSandbox('idem-key');
    const second = await client().acquireSandbox('idem-key');
    expect(second.sandbox.id).toBe(first.sandbox.id);
  });

  it('stores a policy override, including null for never-archive', async () => {
    const res = await client().acquireSandbox('override-key', {
      policy: { freezeAfterSeconds: 120, archiveAfterSeconds: null },
    });
    expect(res.sandbox.policy).toEqual({
      ...DEFAULT_LIFECYCLE_POLICY,
      freezeAfterSeconds: 120,
      archiveAfterSeconds: null,
    });
  });

  it('labels a sandbox at acquire, relabels through updateMetadata, and the list shows it', async () => {
    const created = await client().acquireSandbox('meta-key', {
      metadata: { app: 'crawler', env: 'prod' },
    });
    expect(created.sandbox.metadata).toEqual({ app: 'crawler', env: 'prod' });

    // Creation-time only: a second acquire's labels do not apply.
    const again = await client().acquireSandbox('meta-key', {
      metadata: { app: 'other' },
    });
    expect(again.sandbox.metadata).toEqual({ app: 'crawler', env: 'prod' });

    // Full replacement through the update verb — env is gone, not merged.
    const updated = await client().updateMetadata('meta-key', {
      app: 'assistant',
    });
    expect(updated.sandbox.metadata).toEqual({ app: 'assistant' });

    const listed = await client().listSandboxes();
    expect(
      listed.sandboxes.find((s) => s.name === 'meta-key')?.metadata,
    ).toEqual({
      app: 'assistant',
    });

    // {} clears; a label-less sandbox still reads {} — never null.
    const cleared = await client().updateMetadata('meta-key', {});
    expect(cleared.sandbox.metadata).toEqual({});
  });

  it('rejects a policy override that breaks the ordering rule', async () => {
    await expect(
      client().acquireSandbox('bad-policy-key', {
        policy: { archiveAfterSeconds: 1 },
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/stopAfterSeconds/),
    });
  });

  it('rejects a malformed body with 400', async () => {
    await expect(
      // Bypass the SDK's types on purpose: a hand-written caller can send
      // anything, and the daemon must still answer with a clean 400.
      fetch(`${inject('dormiceEndpoint')}/acquireSandbox`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${inject('dormiceToken')}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ policy: {} }),
      }).then((res) => res.status),
    ).resolves.toBe(400);
  });

  it('a second daemon on the same ledger dies at boot naming the conflict — one ledger, one daemon', async () => {
    // The same environment as the running daemon, another port: the port
    // is not what must refuse it, the ledger lock is (measured 2026-09-11:
    // with the lock handle garbage-collected, this second daemon started).
    const child = spawn('node', [inject('dormiceDaemonMain')], {
      env: {
        ...inject('dormiceNodeAEnv'),
        DORMICE_PORT: String(
          Number(new URL(inject('dormiceEndpoint')).port) + 1000,
        ),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve(null);
      }, 10_000);
      child.on('exit', (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    expect(code, output).toBe(1);
    expect(output).toMatch(
      /another daemon is already running against .*dormice\.db/,
    );
  });

  it('destroys a sandbox: gone, forgotten, idempotent', async () => {
    const created = await client().acquireSandbox('destroy-key');

    expect(await client().destroySandbox('destroy-key')).toEqual({
      destroyed: true,
    });
    const listed = await client().listSandboxes();
    expect(listed.sandboxes.some((s) => s.id === created.sandbox.id)).toBe(
      false,
    );
    expect(await client().destroySandbox('destroy-key')).toEqual({
      destroyed: false,
    });

    // The key is free again: the next acquire builds a brand-new sandbox.
    const again = await client().acquireSandbox('destroy-key');
    expect(again.sandbox.id).not.toBe(created.sandbox.id);
  });

  it('rebuilds a sandbox: shell swapped, /home/user kept, same key wakes it', async () => {
    const created = await client().acquireSandbox('rebuild-key');
    await client().writeFiles('rebuild-key', [
      { path: 'keep.txt', content: 'still here' },
    ]);

    const { sandbox } = await client().rebuildSandbox('rebuild-key');
    expect(sandbox.id).toBe(created.sandbox.id);
    expect(sandbox.state).toBe('stopped');

    // The wake after a rebuild is a cold start into a fresh container; the
    // disk — and with it the file — must have survived the swap.
    const again = await client().acquireSandbox('rebuild-key');
    expect(again.sandbox.id).toBe(created.sandbox.id);
    const read = await client().readFile('rebuild-key', 'keep.txt');
    expect(new TextDecoder().decode(read.content)).toBe('still here');

    await expect(client().rebuildSandbox('nobody-key')).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 404,
    });
    await client().destroySandbox('rebuild-key');
  });

  it('updates a lifecycle policy in place — no release, no lost disk', async () => {
    const created = await client().acquireSandbox('update-policy-key');

    // Promote to a never-stop resident agent; archive must fall with it
    // (only a stopped sandbox can archive) — sent together, as the console does.
    const { sandbox } = await client().updatePolicy('update-policy-key', {
      stopAfterSeconds: null,
      archiveAfterSeconds: null,
    });
    expect(sandbox.id).toBe(created.sandbox.id);
    expect(sandbox.policy.stopAfterSeconds).toBeNull();
    expect(sandbox.policy.archiveAfterSeconds).toBeNull();
    // Ledger-only: the sandbox itself was not woken or touched.
    expect(sandbox.state).toBe(created.sandbox.state);

    // The archive knob's front door works too on this S3-equipped daemon.
    const back = await client().updatePolicy('update-policy-key', {
      stopAfterSeconds: 3 * 24 * 60 * 60,
      archiveAfterSeconds: 30 * 24 * 60 * 60,
    });
    expect(back.sandbox.policy.archiveAfterSeconds).toBe(30 * 24 * 60 * 60);

    await expect(
      client().updatePolicy('update-policy-nobody', { freezeAfterSeconds: 60 }),
    ).rejects.toMatchObject({ name: 'DormiceApiError', status: 404 });
    await client().destroySandbox('update-policy-key');
  });

  it('carries a per-sandbox spec: acquire pins it, updateSpec and expandDisk move it', async () => {
    // Creation-time knobs, reported back resolved.
    const created = await client().acquireSandbox('spec-key', {
      spec: { cpus: 2, memoryGb: 4 },
    });
    expect(created.sandbox.spec.cpus).toBe(2);
    expect(created.sandbox.spec.memoryGb).toBe(4);
    // diskGb was not pinned: it follows the daemon's default, whatever
    // that is here — but it is always a positive number in force.
    expect(created.sandbox.spec.diskGb).toBeGreaterThan(0);

    // An existing sandbox ignores a new acquire-time spec.
    const again = await client().acquireSandbox('spec-key', {
      spec: { cpus: 8 },
    });
    expect(again.created).toBe(false);
    expect(again.sandbox.spec.cpus).toBe(2);

    // updateSpec is a ledger write (state untouched); null re-follows the
    // fleet default.
    const updated = await client().updateSpec('spec-key', { cpus: 3 });
    expect(updated.sandbox.spec.cpus).toBe(3);
    expect(updated.sandbox.state).toBe(created.sandbox.state);

    // expandDisk grows and pins; shrinking refuses with a 400.
    const grownTo = Math.ceil(created.sandbox.spec.diskGb) + 1;
    const grown = await client().expandDisk('spec-key', grownTo);
    expect(grown.sandbox.spec.diskGb).toBe(grownTo);
    await expect(client().expandDisk('spec-key', 1)).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 400,
    });

    await expect(
      client().updateSpec('spec-nobody', { cpus: 1 }),
    ).rejects.toMatchObject({ name: 'DormiceApiError', status: 404 });
    await client().destroySandbox('spec-key');
  });

  // The fake's files hang off the disk, so only a real container can show
  // the other half of rebuild's promise: the container layer resets.
  it.runIf(process.env.DORMICE_EXECUTOR === 'docker')(
    'rebuild resets the container layer: /tmp evaporates, /home/user stays',
    async () => {
      await client().acquireSandbox('rebuild-layers-key');
      await client().execCommand(
        'rebuild-layers-key',
        'touch /tmp/ephemeral && echo kept > ~/kept.txt',
      );

      await client().rebuildSandbox('rebuild-layers-key');

      const check = await client().execCommand(
        'rebuild-layers-key',
        'ls /tmp/ephemeral; cat ~/kept.txt',
      );
      expect(check.stdout).toContain('kept');
      expect(check.stdout).not.toContain('ephemeral');
      expect(check.stderr).toMatch(/No such file/);
      await client().destroySandbox('rebuild-layers-key');
    },
  );

  // The container layer's cap is gVisor's to enforce; the fake has no
  // layer at all. `df /` inside is where a sandbox's programs read it.
  it.runIf(process.env.DORMICE_EXECUTOR === 'docker')(
    'the container layer is capped: df / reports ROOTFS_LIMIT_GB, /home/user is the disk',
    async () => {
      await client().acquireSandbox('rootfs-cap-key');
      const result = await client().execCommand(
        'rootfs-cap-key',
        'df -B1 --output=size / | tail -1',
      );
      expect(Number(result.stdout.trim())).toBe(ROOTFS_LIMIT_GB * 1024 ** 3);
      await client().destroySandbox('rootfs-cap-key');
    },
  );

  // Native exec has no user knob (always uid 1000) — passwordless sudo is
  // how a native caller installs packages. Setuid elevation only exists on
  // the real stack (image sudoers + runsc --allow-suid), no fake analog.
  it.runIf(process.env.DORMICE_EXECUTOR === 'docker')(
    'passwordless sudo elevates: the native face reaches root via sudo',
    async () => {
      await client().acquireSandbox('sudo-key');
      const result = await client().execCommand(
        'sudo-key',
        'sudo -n whoami && sudo -n id -u',
      );
      expect(result.stdout).toBe('root\n0\n');
      expect(result.exitCode).toBe(0);
      await client().destroySandbox('sudo-key');
    },
  );

  it('runs a command in the sandbox and returns the buffered result', async () => {
    await client().acquireSandbox('exec-key');
    const result = await client().execCommand('exec-key', 'echo hi');
    expect(result).toEqual({
      exitCode: 0,
      stdout: 'hi\n',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    // A nonzero exit is a result, not an error.
    expect((await client().execCommand('exec-key', 'exit 3')).exitCode).toBe(3);
  });

  it('answers exec on an unknown key with 404, never a silent create', async () => {
    await expect(
      client().execCommand('exec-nobody-key', 'echo hi'),
    ).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 404,
      message: expect.stringMatching(/no sandbox named/),
    });
  });

  it('a long-running command outlives the idle scanner: the heartbeat renews activity', async () => {
    // freeze:1 against the daemon's real 1s sweep: without the exec
    // heartbeat the scanner freezes the sandbox mid-sleep and the exec
    // dies against a paused container. Reverse-verified with the
    // heartbeat disabled.
    await client().acquireSandbox('exec-busy-key', {
      policy: {
        freezeAfterSeconds: 1,
        stopAfterSeconds: null,
        archiveAfterSeconds: null,
      },
    });
    const result = await client().execCommand('exec-busy-key', 'sleep 3');
    expect(result.exitCode).toBe(0);
    const observed = (await client().listSandboxes()).sandboxes.find(
      (s) => s.name === 'exec-busy-key',
    );
    expect(observed?.state).toBe('active');
  });

  it('exec wakes a frozen sandbox before running the command', async () => {
    await client().acquireSandbox('exec-wake-key', {
      policy: {
        freezeAfterSeconds: 1,
        stopAfterSeconds: null,
        archiveAfterSeconds: null,
      },
    });
    // Watch it actually freeze from outside, on real wall-clock time.
    const deadline = Date.now() + 15_000;
    for (;;) {
      const cold = (await client().listSandboxes()).sandboxes.find(
        (s) => s.name === 'exec-wake-key',
      );
      if (cold?.state === 'frozen') break;
      if (Date.now() > deadline) {
        throw new Error(
          `sandbox never reached frozen; last observed: ${cold?.state}`,
        );
      }
      await sleep(0.25);
    }

    // A paused container cannot even receive an exec — the route must
    // wake it first, exactly like acquire does.
    const result = await client().execCommand('exec-wake-key', 'echo woke');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('woke\n');
    const observed = (await client().listSandboxes()).sandboxes.find(
      (s) => s.name === 'exec-wake-key',
    );
    expect(observed?.state).toBe('active');
  });

  it('survives the cold cycle: idle -> frozen -> stopped -> re-acquire wakes it', async () => {
    const created = await client().acquireSandbox('sleeper-key', {
      policy: {
        freezeAfterSeconds: 1,
        stopAfterSeconds: 2,
        archiveAfterSeconds: null,
      },
    });
    expect(created.sandbox.state).toBe('active');

    // The daemon sweeps every second and cools one rung per sweep, so
    // stopped shows up in ~3s on an unloaded machine. Poll with a deadline
    // instead of napping a fixed time: a slow CI runner stretches the
    // schedule, and a fixed nap was half a second of margin from a flaky
    // red. Observed from outside throughout — the sandbox goes cold on its
    // own, in a separate process, on real wall-clock time.
    const deadline = Date.now() + 15_000;
    for (;;) {
      const asleep = (await client().listSandboxes()).sandboxes.find(
        (s) => s.name === 'sleeper-key',
      );
      if (asleep?.state === 'stopped') break;
      if (Date.now() > deadline) {
        throw new Error(
          `sandbox never reached stopped; last observed: ${asleep?.state}`,
        );
      }
      await sleep(0.25);
    }

    const woken = await client().acquireSandbox('sleeper-key');
    expect(woken.status).toBe('ready');
    expect(woken.sandbox.id).toBe(created.sandbox.id);
    expect(woken.sandbox.state).toBe('active');
  });

  it('writes files in and reads them back byte-exact', async () => {
    await client().acquireSandbox('files-key');
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) bytes[i] = i;

    const written = await client().writeFiles('files-key', [
      { path: 'hello.txt', content: 'hello from e2e\n' },
      // A nested relative path: parents are created, /home/user is the base.
      { path: 'nested/dir/blob.bin', content: bytes },
    ]);
    expect(written.files).toEqual([
      { path: '/home/user/hello.txt' },
      { path: '/home/user/nested/dir/blob.bin' },
    ]);

    const text = await client().readFile('files-key', '/home/user/hello.txt');
    expect(new TextDecoder().decode(text.content)).toBe('hello from e2e\n');
    const blob = await client().readFile('files-key', 'nested/dir/blob.bin');
    expect(blob.content).toEqual(bytes);
  });

  it('writeFile and readFiles: the single and batch forms hold the same contract', async () => {
    await client().acquireSandbox('files-key');
    await client().writeFiles('files-key', [
      { path: 'hello.txt', content: 'hello from e2e\n' },
    ]);

    const one = await client().writeFile(
      'files-key',
      'single.txt',
      'just me\n',
    );
    expect(one).toEqual({ path: '/home/user/single.txt' });

    // Batch read comes back in request order, paths resolved.
    const batch = await client().readFiles('files-key', [
      'single.txt',
      '/home/user/hello.txt',
    ]);
    expect(batch.map((f) => f.path)).toEqual([
      '/home/user/single.txt',
      '/home/user/hello.txt',
    ]);
    expect(batch.map((f) => new TextDecoder().decode(f.content))).toEqual([
      'just me\n',
      'hello from e2e\n',
    ]);

    // All or nothing: one missing path fails the whole batch, naming it.
    await expect(
      client().readFiles('files-key', ['single.txt', 'absent.txt']),
    ).rejects.toMatchObject({
      status: 404,
      message: 'no such file: /home/user/absent.txt',
    });
  });

  it('surfaces the honest errors: missing file 404, directory 400', async () => {
    await client().acquireSandbox('files-err-key');
    await expect(
      client().readFile('files-err-key', 'absent.txt'),
    ).rejects.toMatchObject({
      status: 404,
      message: 'no such file: /home/user/absent.txt',
    });
    await expect(
      client().readFile('files-err-key', '/home/user'),
    ).rejects.toMatchObject({
      status: 400,
      message: 'not a regular file: /home/user',
    });
  });

  it('templates: register, create from, removal guarded while in use, updateTemplate migrates off', async () => {
    // In docker mode the image must actually exist — registration is only
    // config; the fake plays any name. The daemon's own base image serves
    // both: a real boot there, an arbitrary string here.
    const image = process.env.DORMICE_BASE_IMAGE ?? 'img:native';
    await registerTemplate('native-tpl', image);
    const created = await client().acquireSandbox('tpl-key', {
      template: 'native-tpl',
    });
    expect(created.sandbox.template).toBe('native-tpl');
    const listed = (await client().listSandboxes()).sandboxes.find(
      (s) => s.name === 'tpl-key',
    );
    expect(listed?.template).toBe('native-tpl');

    // Removal is the gateway's verb, and it asks node A first.
    await expect(viaDoor().removeTemplate('native-tpl')).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 409,
      message: expect.stringMatching(/tpl-key on node node-1/),
    });

    // The migration story: re-home the sandbox onto a successor template,
    // and the old name — no longer referenced — becomes removable without
    // destroying anything. An unknown target is refused, never stored.
    await registerTemplate('native-tpl-v2', image);
    await expect(
      client().updateTemplate('tpl-key', 'ghost-tpl'),
    ).rejects.toMatchObject({ status: 400 });
    const moved = await client().updateTemplate('tpl-key', 'native-tpl-v2');
    expect(moved.sandbox.template).toBe('native-tpl-v2');
    expect(await viaDoor().removeTemplate('native-tpl')).toEqual({
      removed: true,
    });

    await client().destroySandbox('tpl-key');
    expect(await viaDoor().removeTemplate('native-tpl-v2')).toEqual({
      removed: true,
    });
  });

  // The prefill seed is an acceleration, never a gate: any failure in it
  // (here: an archive that does not exist, standing in for a wedged
  // stream or a timeout) must fall back to a cold first install and leave
  // the birth alive with a bare disk. Runs only in a docker e2e whose
  // daemon was started with DORMICE_HOME_PREFILL_TEMPLATES naming the
  // template this test registers (the list's first entry).
  const prefillList = process.env.DORMICE_HOME_PREFILL_TEMPLATES;
  it.runIf(
    process.env.DORMICE_EXECUTOR === 'docker' && prefillList !== undefined,
  )(
    'a failed prefill falls back to a cold install: the birth survives, HOME stays bare',
    async () => {
      const base = process.env.DORMICE_BASE_IMAGE;
      if (!base) throw new Error('docker e2e requires DORMICE_BASE_IMAGE');
      const list = process.env.DORMICE_HOME_PREFILL_TEMPLATES;
      if (!list)
        throw new Error('prefill e2e requires DORMICE_HOME_PREFILL_TEMPLATES');
      const template = (list.split(',')[0] ?? '').trim();
      if (!template) throw new Error('empty DORMICE_HOME_PREFILL_TEMPLATES');
      // A sibling of the base image with /home/user removed — the archive
      // read then answers 404, which fails the prefill after the disk was
      // provisioned. USER root because the sandbox image runs as the
      // sandbox user, who cannot delete their own home; WORKDIR / because
      // docker recreates the working directory at build time.
      const nohome = 'dormice-e2e:prefill-nohome';
      const ctx = mkdtempSync(path.join(tmpdir(), 'dormice-prefill-'));
      writeFileSync(
        path.join(ctx, 'Dockerfile'),
        `FROM ${base}\nUSER root\nWORKDIR /\nRUN rm -rf /home/user\n`,
      );
      try {
        await new Promise<void>((resolve, reject) => {
          const build = spawn('docker', ['build', '-q', '-t', nohome, ctx], {
            stdio: 'pipe',
          });
          build.on('exit', (code) =>
            code === 0
              ? resolve()
              : reject(new Error(`docker build exited ${code}`)),
          );
          build.on('error', reject);
        });
        await registerTemplate(template, nohome);
        const created = await client().acquireSandbox('prefill-fail-key', {
          template,
        });
        expect(created.sandbox.template).toBe(template);
        // The birth survived the failed seed. The fallback rebuilds an
        // empty disk, so /home/user — every sandbox's mount point, there
        // even on a cold first install — holds nothing: bare, not absent.
        const probe = await client().execCommand(
          'prefill-fail-key',
          'ls -A /home/user',
        );
        expect(probe.exitCode).toBe(0);
        expect(probe.stdout.trim()).toBe('');
        await client().destroySandbox('prefill-fail-key');
        await viaDoor().removeTemplate(template);
      } finally {
        rmSync(ctx, { recursive: true, force: true });
      }
      await new Promise<void>((resolve) => {
        const rmi = spawn('docker', ['rmi', nohome], { stdio: 'pipe' });
        rmi.on('exit', () => resolve());
        rmi.on('error', () => resolve());
      });
    },
    // A real docker birth (provision, cold install, health) rides along;
    // the suite default is tuned for the native executor.
    60_000,
  );

  it('API keys: the rolling-rotation story at the door — mint, work, park, revoke, the fleet token survives; a node knows only the fleet token', async () => {
    const { apiKey, token } = await viaDoor().createApiKey('rotation');
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(apiKey.prefix).toBe(token.slice(0, 8));

    // A fresh client on the minted key does real work through the door —
    // placed on node A under the fleet token; rotation means the new
    // credential is live before the old one dies.
    const keyed = viaDoor(token);
    const created = await keyed.acquireSandbox('rotation-key');
    expect(created.sandbox.name).toBe('rotation-key');
    expect(created.sandbox.nodeId).toBe('node-1');
    await keyed.destroySandbox('rotation-key');

    const listed = await viaDoor().listApiKeys();
    const mine = listed.find((k) => k.name === 'rotation');
    expect(mine?.lastUsedAt).not.toBeNull();

    // Key-manages-key is refused with the honest 403 — a leaked key must
    // not be able to mint itself an unrevoked successor.
    await expect(keyed.listApiKeys()).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 403,
      message: expect.stringMatching(/cannot manage API keys/),
    });
    await expect(keyed.createApiKey('backdoor')).rejects.toMatchObject({
      status: 403,
    });

    // The node judges one credential, the fleet token: a minted key is a
    // stranger there, however live it is at the door.
    await expect(client(token).listSandboxes()).rejects.toMatchObject({
      status: 401,
    });

    // Disable is the reversible hold: 401 while parked, alive again after.
    // The probe is a destroy of a name nobody holds — a named verb the
    // door answers itself once the key is through.
    await viaDoor().updateApiKey(apiKey.id, { disabled: true });
    await expect(keyed.destroySandbox('rotation-probe')).rejects.toMatchObject({
      status: 401,
    });
    await viaDoor().updateApiKey(apiKey.id, { disabled: false });
    expect(await keyed.destroySandbox('rotation-probe')).toEqual({
      destroyed: false,
    });

    expect(await viaDoor().revokeApiKey(apiKey.id)).toEqual({ revoked: true });
    await expect(keyed.destroySandbox('rotation-probe')).rejects.toMatchObject({
      name: 'DormiceApiError',
      status: 401,
    });
    // The fleet token is the bootstrap credential: revocation never touches it.
    expect(await client().listSandboxes()).toBeDefined();
    expect(await viaDoor().revokeApiKey(apiKey.id)).toEqual({
      revoked: false,
    });
  });

  it('listSandboxImages tracks a template upgrade; rebuild closes the gap', async () => {
    // The daemon's base image doubles as the template image (real in docker
    // mode, an arbitrary string for the fake). The "upgrade" points the name
    // at an unbuilt image on purpose: registration is config and observation
    // never boots anything, so no engine ever has to pull it.
    const image = process.env.DORMICE_BASE_IMAGE ?? 'img:lineage-v1';
    await registerTemplate('lineage-tpl', image);
    const created = await client().acquireSandbox('lineage-key', {
      template: 'lineage-tpl',
    });
    const mine = async () =>
      (await client().listSandboxImages()).images.find(
        (e) => e.sandboxName === 'lineage-key',
      );

    // Fresh: born from the template's current image, nothing to upgrade.
    expect(await mine()).toEqual({
      sandboxName: 'lineage-key',
      sandboxId: created.sandbox.id,
      image,
      nextImage: image,
      upgradable: false,
    });

    // Re-registering moves nextImage; the live shell honestly stays behind.
    await registerTemplate('lineage-tpl', 'img:lineage-v2');
    expect(await mine()).toMatchObject({
      image,
      nextImage: 'img:lineage-v2',
      upgradable: true,
    });

    // Point the name back and rebuild: no shell means no image and nothing
    // to upgrade; the wake boots the template's current image, in sync.
    await registerTemplate('lineage-tpl', image);
    await client().rebuildSandbox('lineage-key');
    expect(await mine()).toMatchObject({
      image: null,
      nextImage: image,
      upgradable: false,
    });
    await client().acquireSandbox('lineage-key');
    expect(await mine()).toMatchObject({
      image,
      nextImage: image,
      upgradable: false,
    });

    await client().destroySandbox('lineage-key');
    expect(await viaDoor().removeTemplate('lineage-tpl')).toEqual({
      removed: true,
    });
  });

  // The swap needs a second image the engine could actually boot, and only
  // the fake plays arbitrary names — so docker mode skips this exam. Its
  // physics are pinned on the real machine by the executor contract's
  // altImage questions (rebuilt shell boots the requested image over the
  // same disk; removeContainer takes a paused container down).
  it.skipIf(process.env.DORMICE_EXECUTOR === 'docker')(
    'a template upgrade reaches a frozen sandbox on its next touch: shell swapped, data kept, audited',
    async () => {
      await registerTemplate('swap-tpl', 'img:swap-v1');
      await client().acquireSandbox('swap-key', {
        template: 'swap-tpl',
        policy: {
          freezeAfterSeconds: 1,
          stopAfterSeconds: null,
          archiveAfterSeconds: null,
        },
      });
      await client().writeFiles('swap-key', [
        { path: 'keep.txt', content: 'survives the swap' },
      ]);
      // Watch it actually freeze from outside, on real wall-clock time.
      const deadline = Date.now() + 15_000;
      for (;;) {
        const cold = (await client().listSandboxes()).sandboxes.find(
          (s) => s.name === 'swap-key',
        );
        if (cold?.state === 'frozen') break;
        if (Date.now() > deadline) {
          throw new Error(
            `sandbox never reached frozen; last observed: ${cold?.state}`,
          );
        }
        await sleep(0.25);
      }

      // Operator re-points the template; the frozen shell is now stale.
      await registerTemplate('swap-tpl', 'img:swap-v2');

      // The touch is an ordinary use verb — every wake entry (native, envd,
      // port proxy) funnels into the same wakeSandbox, and the read itself
      // proves /home/user crossed the swap intact.
      const read = await client().readFile('swap-key', 'keep.txt');
      expect(new TextDecoder().decode(read.content)).toBe('survives the swap');

      // The deployment check: the lineage row reports the new image and the
      // upgradable flag has cleared.
      expect(
        (await client().listSandboxImages()).images.find(
          (e) => e.sandboxName === 'swap-key',
        ),
      ).toMatchObject({ image: 'img:swap-v2', upgradable: false });

      await client().destroySandbox('swap-key');
      await viaDoor().removeTemplate('swap-tpl');
    },
  );

  // Registration never checks the image; only a real engine can show what
  // happens when the promise is broken at create time.
  it.runIf(process.env.DORMICE_EXECUTOR === 'docker')(
    'a template whose image is missing fails create with a named, honest error',
    async () => {
      await registerTemplate('hollow-tpl', 'img:does-not-exist');
      await expect(
        client().acquireSandbox('hollow-key', { template: 'hollow-tpl' }),
      ).rejects.toMatchObject({
        name: 'DormiceApiError',
        status: 500,
        message: expect.stringMatching(
          /image img:does-not-exist is not on this host/,
        ),
      });
      // Nothing was created: the key is still free, the template removable.
      expect(await client().destroySandbox('hollow-key')).toEqual({
        destroyed: false,
      });
      expect(await viaDoor().removeTemplate('hollow-tpl')).toEqual({
        removed: true,
      });
    },
  );

  it('reading a file wakes a frozen sandbox, and the file survived the cold', async () => {
    await client().acquireSandbox('files-wake-key', {
      policy: {
        freezeAfterSeconds: 1,
        stopAfterSeconds: null,
        archiveAfterSeconds: null,
      },
    });
    await client().writeFiles('files-wake-key', [
      { path: 'keep.txt', content: 'still here' },
    ]);
    // Watch it actually freeze from outside, on real wall-clock time.
    const deadline = Date.now() + 15_000;
    for (;;) {
      const cold = (await client().listSandboxes()).sandboxes.find(
        (s) => s.name === 'files-wake-key',
      );
      if (cold?.state === 'frozen') break;
      if (Date.now() > deadline) {
        throw new Error(
          `sandbox never reached frozen; last observed: ${cold?.state}`,
        );
      }
      await sleep(0.25);
    }

    const read = await client().readFile('files-wake-key', 'keep.txt');
    expect(new TextDecoder().decode(read.content)).toBe('still here');
    const observed = (await client().listSandboxes()).sandboxes.find(
      (s) => s.name === 'files-wake-key',
    );
    expect(observed?.state).toBe('active');
  });

  it('reports host metrics: the machine and the fleet in one snapshot', async () => {
    await client().acquireSandbox('host-metrics-key');
    // The SDK already validates the response against the shared schema;
    // assertions stay >= because other test files share this daemon.
    const metrics = await client().getHostMetrics();
    expect(metrics.host.cpuCount).toBeGreaterThan(0);
    expect(metrics.host.memTotalBytes).toBeGreaterThan(0);
    expect(metrics.sandboxes.total).toBeGreaterThanOrEqual(1);
    expect(metrics.sandboxDisks.count).toBeGreaterThanOrEqual(1);
    expect(metrics.sandboxDisks.actualBytes).toBeGreaterThan(0);
    // Disks are sparse: the fleet is promised more than it occupies —
    // the overcommit this window exists to watch.
    expect(metrics.sandboxDisks.nominalBytes).toBeGreaterThan(
      metrics.sandboxDisks.actualBytes,
    );
    await client().destroySandbox('host-metrics-key');
  });
});

describe('the observability verbs over a real daemon', () => {
  it('getConfig at the door reports effective knobs and never leaks the token', async () => {
    const config = await viaDoor().getConfig();
    const token = config.entries.find((e) => e.key === 'DORMICE_API_TOKEN');
    expect(token).toMatchObject({ value: null, redacted: true });
    // Black-box secrecy: the real token appears nowhere in the response.
    expect(JSON.stringify(config)).not.toContain(inject('dormiceToken'));
    // The exam's gateway is seeded with miniS3, so the fleet's own
    // adjudication says archiving is live, with the one-week default.
    expect(config.archive).toEqual({
      enabled: true,
      defaultSeconds: 7 * 24 * 60 * 60,
    });
    expect(config.configVersion).toBeGreaterThanOrEqual(1);
    // The fleet's base image and registry are settings since the fourth
    // cut: seeded by the exam's gateway env (an image name, no registry).
    expect(config.settings.baseImage).toBe(
      process.env.DORMICE_BASE_IMAGE ?? 'fake-base',
    );
    expect(config.settings.registryAddress).toBeNull();
    // The node answers no configuration verb of its own anymore.
    await expect(client().getConfig()).rejects.toMatchObject({ status: 404 });
  });

  it('updateSettings at the door moves a fleet knob; the version counts up and node A runs it within a check-in', async () => {
    const before = await viaDoor().getConfig();
    const { settings } = await viaDoor().updateSettings({
      pidsLimit: before.settings.pidsLimit + 1,
    });
    expect(settings.pidsLimit).toBe(before.settings.pidsLimit + 1);
    expect(settings.updatedAt).not.toBeNull();
    const after = await viaDoor().getConfig();
    expect(after.settings.pidsLimit).toBe(before.settings.pidsLimit + 1);
    // Greater, not exactly one more: the exam's gateway is shared by every
    // suite in this run, and another suite's write (settings-hot's domain
    // edits) can count the version up between two reads here — CI saw 22
    // where +1 said 21 (2026-09-14). The node's proof keeps its shape:
    // settled() returns once node A reports the gateway's current version,
    // which is at least the one this write produced.
    expect(after.configVersion).toBeGreaterThan(before.configVersion);
    expect(await settled()).toBeGreaterThanOrEqual(after.configVersion);
    // Restore: the exam's gateway is shared by every suite in this run.
    await viaDoor().updateSettings({ pidsLimit: before.settings.pidsLimit });
    await settled();
  });

  it('getSandboxMetrics samples a live sandbox and 404s after destroy', async () => {
    await client().acquireSandbox('obs-metrics-key');
    const sample = await client().getSandboxMetrics('obs-metrics-key');
    expect(sample).not.toBeNull();
    expect(sample?.memTotalBytes).toBeGreaterThan(0);
    expect(sample?.diskTotalBytes).toBeGreaterThan(0);

    await client().destroySandbox('obs-metrics-key');
    await expect(
      client().getSandboxMetrics('obs-metrics-key'),
    ).rejects.toMatchObject({ name: 'DormiceApiError', status: 404 });
  });

  it('getSandboxMetricsHistory fills up as the sampler ticks, and 404s after destroy', async () => {
    await client().acquireSandbox('obs-history-key');
    // The exam daemon samples every second — wait for the first row to
    // land, on real wall-clock time.
    const deadline = Date.now() + 15_000;
    let history = await client().getSandboxMetricsHistory('obs-history-key');
    while (history.samples.length < 1 && Date.now() < deadline) {
      await sleep(0.5);
      history = await client().getSandboxMetricsHistory('obs-history-key');
    }
    expect(history.samples.length).toBeGreaterThanOrEqual(1);
    // The SDK already validated the shape against the shared schema;
    // spot-check the readings are real.
    const newest = history.samples.at(-1);
    expect(newest?.memTotalBytes).toBeGreaterThan(0);
    expect(newest?.diskTotalBytes).toBeGreaterThan(0);
    // A short window comes back raw, not bucketed.
    expect(history.bucketSeconds).toBe(null);

    await client().destroySandbox('obs-history-key');
    await expect(
      client().getSandboxMetricsHistory('obs-history-key'),
    ).rejects.toMatchObject({ name: 'DormiceApiError', status: 404 });
  });

  it('getFleetStateHistory at the door reports points and a peak once the fleet was seen; a node answers no fleet history of its own', async () => {
    await client().acquireSandbox('obs-timeline-key');
    // The node's own answer: none — the fleet's history is the gateway's,
    // and the node's 404 says where it lives.
    await expect(client().getFleetStateHistory()).rejects.toMatchObject({
      status: 404,
      message: expect.stringMatching(/answers at the gateway/),
    });
    const deadline = Date.now() + 15_000;
    let timeline = await viaDoor().getFleetStateHistory();
    // Wait for a tick that observed at least one sandbox alive.
    while (
      (timeline.points.length < 1 || (timeline.peak?.active ?? 0) < 1) &&
      Date.now() < deadline
    ) {
      await sleep(0.5);
      timeline = await viaDoor().getFleetStateHistory();
    }
    expect(timeline.points.length).toBeGreaterThanOrEqual(1);
    expect(timeline.peak?.active).toBeGreaterThanOrEqual(1);
    // Whole-snapshot points: byState always sums to total.
    for (const point of timeline.points) {
      const sum = Object.values(point.byState).reduce((a, b) => a + b, 0);
      expect(sum).toBe(point.total);
    }
    await client().destroySandbox('obs-timeline-key');
  });

  it("getHostMetricsHistory reports the machine's past with a CPU peak", async () => {
    // Wait for two ticks: the first after a daemon start has no CPU delta
    // (an honest null), the second does — and with it the window's peak.
    const deadline = Date.now() + 15_000;
    let history = await client().getHostMetricsHistory();
    while (
      (history.points.length < 2 || history.peak === null) &&
      Date.now() < deadline
    ) {
      await sleep(0.5);
      history = await client().getHostMetricsHistory();
    }
    expect(history.points.length).toBeGreaterThanOrEqual(2);
    expect(history.peak?.cpuUsedPct).toBeGreaterThanOrEqual(0);
    // Real memory from the machine under the daemon; a short window comes
    // back raw, not bucketed.
    const newest = history.points.at(-1);
    expect(newest?.memTotalBytes).toBeGreaterThan(0);
    expect(newest?.memAvailableBytes).toBeGreaterThan(0);
    expect(history.bucketSeconds).toBe(null);
  });
});
