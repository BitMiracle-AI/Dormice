import { describe, expect, it } from 'vitest';
import { type ProbeContext, type ProbeRunResult, runProbe } from './probe';

const ok = (stdout = ''): ProbeRunResult => ({ ok: true, stdout, stderr: '' });
const boom = (stderr: string): ProbeRunResult => ({
  ok: false,
  stdout: '',
  stderr,
});

const NOW = new Date('2026-12-31T00:00:00.000Z');
const RECENT = new Date(NOW.getTime() - 30_000).toISOString();

const healthyLoop = (lastSuccessAt: string | null = RECENT) => ({
  lastSuccessAt,
  runningSince: null,
  failures: 0,
  failingSince: null,
  lastError: null,
  sandboxFailures: 0,
});

interface HostOptions {
  units?: Record<string, string | undefined>; // unit -> is-active answer; undefined = unit absent
  lifecycle?: unknown;
  daemonHealth?: { status: number; body: unknown } | { error: string };
  gatewayHealth?: { status: number; body: unknown } | { error: string };
  journal?: string;
  docker?: ProbeRunResult;
  statfs?: Record<
    string,
    { blocks: number; bavail: number; bsize: number; dev: number }
  >;
  uptime?: number;
  daemonEnteredUs?: number;
  env?: Record<string, string | undefined>;
  state?: string;
  files?: Record<string, string | undefined>;
  webhookOk?: boolean;
}

/** A whole healthy host, faked. Tests break one fact at a time. */
function fakeHost(opts: HostOptions = {}) {
  const units: Record<string, string | undefined> = {
    dormice: 'active',
    'dormice-gateway': 'active',
    'dormice-registry': 'active',
    'dormice-supervisor': 'active',
    caddy: 'active',
    containerd: 'active',
    ...opts.units,
  };
  const state = { text: opts.state ?? '' };
  const posts: Array<{ url: string; body: unknown }> = [];
  const calls: string[] = [];
  const lifecycle =
    opts.lifecycle ??
    ({
      cooling: healthyLoop(),
      archive: healthyLoop(),
      reconcile: healthyLoop(),
    } as const);
  const ctx: ProbeContext = {
    hostname: 'host-a',
    env: opts.env ?? {},
    now: () => NOW,
    run: async (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'systemctl' && args[0] === 'cat') {
        const unit = (args[1] ?? '').replace(/\.service$/, '');
        return units[unit] === undefined ? boom('No files found') : ok();
      }
      if (cmd === 'systemctl' && args[0] === 'is-active') {
        return ok(`${units[args[1] ?? ''] ?? 'inactive'}\n`);
      }
      if (cmd === 'systemctl' && args[0] === 'show') {
        return ok(`${opts.daemonEnteredUs ?? 0}\n`);
      }
      if (cmd === 'journalctl') return ok(opts.journal ?? '');
      if (cmd === 'docker') return opts.docker ?? ok('27.5.1\n');
      return boom(`unexpected command ${cmd}`);
    },
    getJson: async (url) => {
      if (url.includes(':3677/')) {
        return opts.gatewayHealth ?? { status: 200, body: { status: 'ok' } };
      }
      return (
        opts.daemonHealth ?? {
          status: 200,
          body: { status: 'ok', lifecycle },
        }
      );
    },
    postJson: async (url, body) => {
      posts.push({ url, body });
      return opts.webhookOk ?? true;
    },
    statfs: (p) =>
      opts.statfs?.[p] ?? {
        blocks: 1000,
        bavail: 750,
        bsize: 4096,
        dev: 1,
      },
    uptimeSeconds: () => opts.uptime ?? 10_000,
    readTextFile: async (p) => {
      if (p === '/run/dormice-probe/state.json') {
        return state.text === '' ? undefined : state.text;
      }
      return opts.files?.[p];
    },
    writeTextFile: async (_p, text) => {
      state.text = text;
    },
  };
  return { ctx, posts, state, calls };
}

describe('dor probe', () => {
  it('passes a healthy host: every unit active, loops turning, no 5xx, dockerd answering, disk roomy', async () => {
    const { ctx, posts } = fakeHost();
    const out = await runProbe(ctx);
    expect(out).toEqual({ exitCode: 0, breaches: [], notes: [] });
    expect(posts).toEqual([]);
  });

  it('a unit that is not active is named; a unit that does not exist is not asked about', async () => {
    const { ctx } = fakeHost({
      units: { 'dormice-gateway': 'failed', caddy: undefined },
    });
    const out = await runProbe(ctx);
    expect(out.exitCode).toBe(1);
    expect(out.breaches.map((b) => b.code)).toEqual(['unit:dormice-gateway']);
    expect(out.breaches[0]?.message).toBe('unit dormice-gateway is failed');
  });

  it('a host with no dormice unit says so', async () => {
    const { ctx } = fakeHost({
      units: {
        dormice: undefined,
        'dormice-gateway': undefined,
        'dormice-registry': undefined,
        'dormice-supervisor': undefined,
        caddy: undefined,
        containerd: undefined,
      },
      daemonHealth: { error: 'connect ECONNREFUSED' },
    });
    const out = await runProbe(ctx);
    expect(out.breaches.map((b) => b.code)).toContain('unit:dormice');
    // Without the gateway unit the gateway's /healthz is not asked about.
    expect(out.breaches.map((b) => b.code)).not.toContain(
      'healthz:dormice-gateway',
    );
  });

  it('daemon and gateway /healthz failures are breaches', async () => {
    const { ctx } = fakeHost({
      daemonHealth: { status: 503, body: {} },
      gatewayHealth: { error: 'timeout' },
    });
    const out = await runProbe(ctx);
    expect(out.breaches.map((b) => b.code).sort()).toEqual([
      'healthz:dormice',
      'healthz:dormice-gateway',
    ]);
  });

  it('loop failures and per-sandbox failures are breaches, with the error text', async () => {
    const { ctx } = fakeHost({
      lifecycle: {
        cooling: healthyLoop(),
        archive: healthyLoop(),
        reconcile: {
          lastSuccessAt: RECENT,
          runningSince: RECENT,
          failures: 3,
          failingSince: RECENT,
          lastError: 'dockerd did not answer',
          sandboxFailures: 2,
        },
      },
    });
    const out = await runProbe(ctx);
    expect(out.breaches.map((b) => b.code).sort()).toEqual([
      'loop:reconcile:failures',
      'loop:reconcile:sandbox',
    ]);
    expect(out.breaches[0]?.message).toContain('dockerd did not answer');
    expect(out.breaches[0]?.message).toContain('3 failed pass(es)');
  });

  it('a loop whose last completed pass is older than 15 minutes is stale', async () => {
    const old = new Date(NOW.getTime() - 16 * 60_000).toISOString();
    const { ctx } = fakeHost({
      lifecycle: {
        cooling: healthyLoop(),
        reconcile: healthyLoop(old),
      },
    });
    const out = await runProbe(ctx);
    expect(out.breaches.map((b) => b.code)).toEqual(['loop:reconcile:stale']);
    expect(out.breaches[0]?.message).toContain('16 min ago');
  });

  it('a loop that never completed a pass is only stale once the daemon has been up past the limit', async () => {
    const lifecycle = {
      cooling: healthyLoop(null),
      reconcile: healthyLoop(null),
    };
    const young = fakeHost({
      lifecycle,
      uptime: 10_000,
      daemonEnteredUs: (10_000 - 60) * 1e6, // up one minute
    });
    expect((await runProbe(young.ctx)).breaches).toEqual([]);
    const old = fakeHost({
      lifecycle,
      uptime: 10_000,
      daemonEnteredUs: (10_000 - 20 * 60) * 1e6, // up twenty minutes
    });
    const out = await runProbe(old.ctx);
    expect(out.breaches.map((b) => b.code).sort()).toEqual([
      'loop:cooling:stale',
      'loop:reconcile:stale',
    ]);
  });

  it('counts 5xx answers off the journal lines, ignoring 4xx and other lines', async () => {
    const line = (statusCode: number) =>
      JSON.stringify({
        level: 40,
        msg: 'request ended in an error status',
        statusCode,
      });
    const eleven = Array.from({ length: 11 }, () => line(502)).join('\n');
    const noisy = `${line(404)}\n${line(400)}\nnot json\n${line(500)}\n${eleven}`;
    const { ctx } = fakeHost({ journal: noisy });
    const out = await runProbe(ctx);
    expect(out.breaches.map((b) => b.code)).toEqual(['5xx']);
    expect(out.breaches[0]?.message).toBe(
      '12 requests ended with a 5xx status in the last 5 minutes',
    );
    // Ten is under the limit; no breach.
    const ten = Array.from({ length: 10 }, () => line(500)).join('\n');
    const quiet = fakeHost({ journal: ten });
    expect((await runProbe(quiet.ctx)).breaches).toEqual([]);
  });

  it('a dockerd that does not answer is a breach; containerd down is one too', async () => {
    const { ctx } = fakeHost({
      docker: boom('Cannot connect to the Docker daemon'),
      units: { containerd: 'inactive' },
    });
    const out = await runProbe(ctx);
    expect(out.breaches.map((b) => b.code).sort()).toEqual([
      'dockerd',
      'unit:containerd',
    ]);
    expect(out.breaches.find((b) => b.code === 'dockerd')?.message).toContain(
      'Cannot connect',
    );
  });

  it('a failed supervisor unit is named like the others', async () => {
    const { ctx } = fakeHost({
      units: { 'dormice-supervisor': 'failed' },
    });
    const out = await runProbe(ctx);
    expect(out.breaches.map((b) => b.code)).toEqual([
      'unit:dormice-supervisor',
    ]);
    expect(out.breaches[0]?.message).toBe('unit dormice-supervisor is failed');
  });

  it('reboot-required is a breach naming the waiting packages, and clears when the file is gone', async () => {
    const { ctx } = fakeHost({
      files: {
        '/var/run/reboot-required': '*\n',
        '/var/run/reboot-required.pkgs': 'libc6\nlibssl3\n',
      },
    });
    const out = await runProbe(ctx);
    expect(out.breaches.map((b) => b.code)).toEqual(['reboot-required']);
    expect(out.breaches[0]?.message).toBe('reboot required (libc6, libssl3)');

    const bare = await runProbe(
      fakeHost({ files: { '/var/run/reboot-required': '*\n' } }).ctx,
    );
    expect(bare.breaches[0]?.message).toBe(
      'reboot required (/var/run/reboot-required is present)',
    );

    const rebooted = await runProbe(fakeHost().ctx);
    expect(rebooted.breaches).toEqual([]);
  });

  it('a filesystem at 85% or more is a breach, counted once per device', async () => {
    const full = { blocks: 1000, bavail: 100, bsize: 1024, dev: 7 };
    const { ctx } = fakeHost({
      statfs: { '/': full, '/var/lib/dormice': full },
      env: { DORMICE_DATA_DIR: '/var/lib/dormice' },
    });
    const out = await runProbe(ctx);
    expect(out.breaches.map((b) => b.code)).toEqual(['disk:/']);
    expect(out.breaches[0]?.message).toContain('90% full');
  });

  it('sends one webhook alert per standing problem, re-alerts after six hours, and clears on recovery', async () => {
    const down = { daemonHealth: { error: 'connect ECONNREFUSED' } };
    const first = fakeHost({
      ...down,
      env: { DORMICE_ALERT_WEBHOOK: 'https://hook' },
    });
    const out1 = await runProbe(first.ctx);
    expect(out1.exitCode).toBe(1);
    expect(first.posts).toHaveLength(1);
    expect(first.posts[0]?.url).toBe('https://hook');
    expect((first.posts[0]?.body as { text: string }).text).toContain(
      'host-a: 1 problem(s)',
    );
    expect(first.state.text).toContain('healthz:dormice');

    // Same problem, a minute later: no second message.
    const second = fakeHost({
      ...down,
      env: { DORMICE_ALERT_WEBHOOK: 'https://hook' },
      state: first.state.text,
    });
    await runProbe(second.ctx);
    expect(second.posts).toHaveLength(0);

    // Six hours on: the standing problem is re-sent.
    const state = JSON.parse(first.state.text) as { alertedAt: string };
    const stale = fakeHost({
      ...down,
      env: { DORMICE_ALERT_WEBHOOK: 'https://hook' },
      state: JSON.stringify({
        ...state,
        alertedAt: new Date(NOW.getTime() - 6 * 60 * 60_000).toISOString(),
      }),
    });
    await runProbe(stale.ctx);
    expect(stale.posts).toHaveLength(1);

    // Recovered: one "all clear", state cleared.
    const clear = fakeHost({
      env: { DORMICE_ALERT_WEBHOOK: 'https://hook' },
      state: first.state.text,
    });
    const outClear = await runProbe(clear.ctx);
    expect(outClear.exitCode).toBe(0);
    expect(clear.posts).toHaveLength(1);
    expect((clear.posts[0]?.body as { text: string }).text).toContain(
      'all clear',
    );
    expect(JSON.parse(clear.state.text)).toBeNull();
  });

  it('a failed webhook delivery is noted, leaves the state untouched, and is retried next minute', async () => {
    const { ctx, posts, state } = fakeHost({
      env: { DORMICE_ALERT_WEBHOOK: 'https://hook' },
      daemonHealth: { error: 'connect ECONNREFUSED' },
      webhookOk: false,
    });
    const out = await runProbe(ctx);
    expect(out.exitCode).toBe(1);
    expect(posts).toHaveLength(1);
    expect(out.notes).toContain(
      'could not deliver the alert to DORMICE_ALERT_WEBHOOK',
    );
    expect(state.text).toBe('');
  });

  it('without a webhook nothing is posted and no state is kept', async () => {
    const { ctx, posts, state } = fakeHost({
      daemonHealth: { error: 'connect ECONNREFUSED' },
    });
    const out = await runProbe(ctx);
    expect(out.exitCode).toBe(1);
    expect(posts).toEqual([]);
    expect(state.text).toBe('');
  });
});
