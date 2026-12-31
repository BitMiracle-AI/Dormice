import { execFile } from 'node:child_process';
import { readFileSync, statfsSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type LifecycleHealth,
  type LoopHealth,
  lifecycleHealthSchema,
} from '@dormice/shared';

/**
 * `dor probe` answers one question every minute, for the systemd timer
 * (deploy/dormice-probe.timer): is anything on this host about to hurt
 * its sandboxes? It is the cheap always-on cousin of `dor doctor` — the
 * one runs at install time and names a fix, the probe runs every minute
 * and only says what is wrong.
 *
 * The five signals are the ones whose absence cost hours:
 *
 * - the units that must be active (dormice always; the gateway, the
 *   registry, the supervisor, caddy and containerd where their units
 *   exist),
 * - the daemon's (and the gateway's) open /healthz — liveness, and the
 *   lifecycle loops' own report: failed passes, sandboxes that failed
 *   their move, and a loop that has not completed a pass in 15 minutes
 *   (2026-10-09 Beijing: reconciliation failed every pass for six hours,
 *   logged and unread),
 * - 5xx answers in the last five minutes, counted off the daemon's and
 *   the gateway's journal lines (each ≥400 answer logs one JSON line
 *   with its statusCode) — 2026-09-11 Beijing: about five a minute,
 *   six thousand a day,
 * - dockerd answering `docker info` within ten seconds — a hung dockerd
 *   is invisible to the daemon's own /healthz,
 * - disk usage on every filesystem the install touches (root, the data
 *   dir, the gateway's data dir) — 2026-09-12: the root disk filled and
 *   took the daemon down with it,
 * - /var/run/reboot-required — a kernel or libc6 update waits for a
 *   reboot; the operator does it inside a maintenance window
 *   (setNodeMaintenance), the probe says it until the reboot clears it.
 *
 * Delivery: each problem is a line on stderr (the journal, since the
 * timer runs this unit), and when DORMICE_ALERT_WEBHOOK is set the same
 * problems go out as one POST of {"text": ...} — Slack and Google Chat
 * accept that shape, and anything else can bridge it. The alert state
 * (/run/dormice-probe/state.json) keeps a standing problem to one
 * message per six hours and sends one "all clear" when it clears.
 * Read-only: the probe names, never fixes.
 */

export interface ProbeRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Everything a probe pass touches, injected so tests can fake a whole
 * host — the same discipline as DoctorContext.
 */
export interface ProbeContext {
  hostname: string;
  env: Record<string, string | undefined>;
  now(): Date;
  run(
    cmd: string,
    args: string[],
    opts?: { timeoutMs?: number },
  ): Promise<ProbeRunResult>;
  getJson(
    url: string,
    timeoutMs: number,
  ): Promise<{ status: number; body: unknown } | { error: string }>;
  postJson(url: string, body: unknown, timeoutMs: number): Promise<boolean>;
  statfs(
    path: string,
  ): { blocks: number; bavail: number; bsize: number; dev: number } | undefined;
  uptimeSeconds(): number;
  readTextFile(path: string): Promise<string | undefined>;
  writeTextFile(path: string, text: string): Promise<void>;
}

export function realProbeContext(): ProbeContext {
  return {
    hostname: os.hostname(),
    env: process.env,
    now: () => new Date(),
    run: (cmd, args, opts) =>
      new Promise((resolve) => {
        execFile(
          cmd,
          args,
          {
            timeout: opts?.timeoutMs ?? 10_000,
            killSignal: 'SIGKILL',
            maxBuffer: 4 * 1024 * 1024,
          },
          (error, stdout, stderr) => {
            resolve({
              ok: error === null,
              stdout,
              stderr: stderr || (error ? error.message : ''),
            });
          },
        );
      }),
    getJson: async (url, timeoutMs) => {
      try {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          body = undefined;
        }
        return { status: res.status, body };
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    postJson: async (url, body, timeoutMs) => {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    statfs: (p) => {
      try {
        const s = statfsSync(p);
        return {
          blocks: Number(s.blocks),
          bavail: Number(s.bavail),
          bsize: Number(s.bsize),
          dev: statSync(p).dev,
        };
      } catch {
        return undefined;
      }
    },
    uptimeSeconds: () => {
      try {
        return Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
      } catch {
        return 0;
      }
    },
    readTextFile: async (p) => {
      try {
        return await readFile(p, 'utf8');
      } catch {
        return undefined;
      }
    },
    writeTextFile: async (p, text) => {
      await mkdir(path.dirname(p), { recursive: true });
      await writeFile(p, text);
    },
  };
}

export interface Breach {
  /** Stable identity for the alert state: the same code is the same problem. */
  code: string;
  message: string;
}

export interface ProbeOutcome {
  exitCode: number;
  breaches: Breach[];
  /** Things worth a line that are not problems with the host (a failed webhook delivery). */
  notes: string[];
}

const PROBE_TIMEOUT_MS = 5_000;
/** A loop whose last completed pass is older than this has stopped turning. */
const STALE_AFTER_MS = 15 * 60_000;
const FIVE_XX_WINDOW_MINUTES = 5;
const FIVE_XX_LIMIT = 10;
const DISK_LIMIT_PERCENT = 85;
/** A standing problem re-alerts at most this often. */
const REALERT_MS = 6 * 60 * 60_000;
const STATE_PATH = '/run/dormice-probe/state.json';
const ALERT_TIMEOUT_MS = 5_000;

interface AlertState {
  signature: string;
  alertedAt: string;
}

async function unitState(
  ctx: ProbeContext,
  unit: string,
): Promise<string | null> {
  const cat = await ctx.run('systemctl', ['cat', `${unit}.service`], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (!cat.ok) return null;
  const state = await ctx.run('systemctl', ['is-active', unit], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  return state.stdout.trim() || 'unknown';
}

/** How long the daemon unit has been running, in seconds; null when unknowable. */
async function daemonUptimeSeconds(ctx: ProbeContext): Promise<number | null> {
  const show = await ctx.run(
    'systemctl',
    ['show', 'dormice', '--property=ActiveEnterTimestampMonotonic', '--value'],
    { timeoutMs: PROBE_TIMEOUT_MS },
  );
  if (!show.ok) return null;
  const enteredUs = Number(show.stdout.trim());
  const uptime = ctx.uptimeSeconds();
  if (!Number.isFinite(enteredUs) || enteredUs <= 0) return null;
  if (!Number.isFinite(uptime) || uptime <= 0) return null;
  return Math.max(0, uptime - enteredUs / 1e6);
}

function checkLoops(
  lifecycle: LifecycleHealth,
  now: Date,
  daemonUptime: number | null,
  add: (code: string, message: string) => void,
): void {
  const loops: Array<[string, LoopHealth | undefined]> = [
    ['cooling', lifecycle.cooling],
    ['archive', lifecycle.archive],
    ['reconcile', lifecycle.reconcile],
  ];
  for (const [name, loop] of loops) {
    if (!loop) continue;
    if (loop.failures > 0) {
      add(
        `loop:${name}:failures`,
        `${name} loop: ${loop.failures} failed pass(es) in a row since ${loop.failingSince ?? 'an unknown time'}: ${loop.lastError ?? 'no error text'}`,
      );
    }
    if (loop.sandboxFailures > 0) {
      add(
        `loop:${name}:sandbox`,
        `${name} loop: ${loop.sandboxFailures} sandbox(es) failed in its last completed pass`,
      );
    }
    if (loop.lastSuccessAt === null) {
      if (daemonUptime !== null && daemonUptime * 1000 > STALE_AFTER_MS) {
        add(
          `loop:${name}:stale`,
          `${name} loop has not completed a pass since the daemon started ${Math.round(daemonUptime / 60)} min ago`,
        );
      }
    } else {
      const age = now.getTime() - Date.parse(loop.lastSuccessAt);
      if (age > STALE_AFTER_MS) {
        add(
          `loop:${name}:stale`,
          `${name} loop's last completed pass was ${Math.round(age / 60_000)} min ago`,
        );
      }
    }
  }
}

function count5xx(lines: string): number {
  let count = 0;
  for (const line of lines.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const entry = JSON.parse(line) as { statusCode?: unknown };
      if (typeof entry.statusCode === 'number' && entry.statusCode >= 500) {
        count += 1;
      }
    } catch {
      // Not one of the request lines; nothing to count.
    }
  }
  return count;
}

function firstLine(text: string): string {
  return (text.split('\n')[0] ?? '').trim();
}

function gib(bytes: number): string {
  return (bytes / 2 ** 30).toFixed(1);
}

async function readAlertState(ctx: ProbeContext): Promise<AlertState | null> {
  const text = await ctx.readTextFile(STATE_PATH);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as Partial<AlertState>;
    if (
      typeof parsed.signature === 'string' &&
      typeof parsed.alertedAt === 'string'
    ) {
      return { signature: parsed.signature, alertedAt: parsed.alertedAt };
    }
  } catch {
    // A torn or foreign file is no state.
  }
  return null;
}

async function writeAlertState(
  ctx: ProbeContext,
  state: AlertState | null,
): Promise<void> {
  await ctx.writeTextFile(STATE_PATH, JSON.stringify(state));
}

export async function runProbe(ctx: ProbeContext): Promise<ProbeOutcome> {
  const breaches: Breach[] = [];
  const notes: string[] = [];
  const add = (code: string, message: string) =>
    breaches.push({ code, message });
  const env = ctx.env;
  const port = env.DORMICE_PORT || '3676';
  const gatewayPort = env.DORMICE_GATEWAY_PORT || '3677';
  const dataDir = env.DORMICE_DATA_DIR || '/var/lib/dormice';

  // The units. dormice is this host's reason for a probe; the rest are
  // checked where their unit exists, so a node machine and a gateway
  // machine share one probe.
  const dormice = await unitState(ctx, 'dormice');
  if (dormice === null) {
    add(
      'unit:dormice',
      'the dormice unit is not installed on this host — dor probe runs on a machine installed by install.sh',
    );
  } else if (dormice !== 'active') {
    add('unit:dormice', `unit dormice is ${dormice}`);
  }
  const gateway = await unitState(ctx, 'dormice-gateway');
  if (gateway !== null && gateway !== 'active') {
    add('unit:dormice-gateway', `unit dormice-gateway is ${gateway}`);
  }
  for (const unit of [
    'dormice-registry',
    'dormice-supervisor',
    'caddy',
    'containerd',
  ]) {
    const state = await unitState(ctx, unit);
    if (state !== null && state !== 'active') {
      add(`unit:${unit}`, `unit ${unit} is ${state}`);
    }
  }

  // The daemon's open /healthz: liveness, and its lifecycle loops' report.
  const health = await ctx.getJson(
    `http://127.0.0.1:${port}/healthz`,
    PROBE_TIMEOUT_MS,
  );
  if ('error' in health) {
    add(
      'healthz:dormice',
      `the daemon's /healthz did not answer: ${health.error}`,
    );
  } else if (health.status !== 200) {
    add('healthz:dormice', `the daemon's /healthz answered ${health.status}`);
  } else {
    const parsed = lifecycleHealthSchema.safeParse(
      (health.body as { lifecycle?: unknown } | undefined)?.lifecycle,
    );
    if (parsed.success) {
      const uptime =
        dormice === 'active' ? await daemonUptimeSeconds(ctx) : null;
      checkLoops(parsed.data, ctx.now(), uptime, add);
    }
  }

  if (gateway !== null) {
    const gw = await ctx.getJson(
      `http://127.0.0.1:${gatewayPort}/healthz`,
      PROBE_TIMEOUT_MS,
    );
    if ('error' in gw) {
      add(
        'healthz:dormice-gateway',
        `the gateway's /healthz did not answer: ${gw.error}`,
      );
    } else if (gw.status !== 200) {
      add(
        'healthz:dormice-gateway',
        `the gateway's /healthz answered ${gw.status}`,
      );
    }
  }

  // 5xx answers in the last five minutes: one JSON line per ≥400 answer
  // (the onResponse hook on both processes), counted by its statusCode.
  const units = [
    '-u',
    'dormice',
    ...(gateway !== null ? ['-u', 'dormice-gateway'] : []),
  ];
  const journal = await ctx.run(
    'journalctl',
    [
      ...units,
      '--since',
      `${FIVE_XX_WINDOW_MINUTES} min ago`,
      '--no-pager',
      '-o',
      'cat',
    ],
    { timeoutMs: 15_000 },
  );
  if (journal.ok) {
    const count = count5xx(journal.stdout);
    if (count > FIVE_XX_LIMIT) {
      add(
        '5xx',
        `${count} requests ended with a 5xx status in the last ${FIVE_XX_WINDOW_MINUTES} minutes`,
      );
    }
  } else {
    notes.push(
      `could not read the journal for the 5xx count: ${firstLine(journal.stderr)}`,
    );
  }

  // dockerd answering within ten seconds — a hung dockerd is invisible to
  // the daemon's own /healthz.
  const docker = await ctx.run(
    'docker',
    ['info', '--format', '{{.ServerVersion}}'],
    { timeoutMs: 10_000 },
  );
  if (!docker.ok) {
    add('dockerd', `dockerd is not answering: ${firstLine(docker.stderr)}`);
  }

  // /var/run/reboot-required: the package manager (needrestart on Ubuntu)
  // leaves this after a kernel or libc6 upgrade; .pkgs lists which
  // packages wait for the reboot. The operator reboots inside a
  // maintenance window (setNodeMaintenance) — the probe names it every
  // six hours until the reboot clears the file.
  const rebootRequired = await ctx.readTextFile('/var/run/reboot-required');
  if (rebootRequired !== undefined) {
    const pkgsText = await ctx.readTextFile('/var/run/reboot-required.pkgs');
    const pkgs = [
      ...new Set(
        (pkgsText ?? '')
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== ''),
      ),
    ];
    add(
      'reboot-required',
      pkgs.length > 0
        ? `reboot required (${pkgs.join(', ')})`
        : 'reboot required (/var/run/reboot-required is present)',
    );
  }

  // Disk usage on every filesystem the install touches, once per device.
  const seen = new Set<number>();
  for (const p of ['/', dataDir, '/var/lib/dormice-gateway']) {
    const s = ctx.statfs(p);
    if (!s || s.blocks === 0 || seen.has(s.dev)) continue;
    seen.add(s.dev);
    const usedPct = Math.round(((s.blocks - s.bavail) / s.blocks) * 100);
    if (usedPct >= DISK_LIMIT_PERCENT) {
      add(
        `disk:${p}`,
        `${p} is ${usedPct}% full (${gib(s.bavail * s.bsize)} GiB free of ${gib(s.blocks * s.bsize)} GiB)`,
      );
    }
  }

  // Delivery: the webhook (when set), with one standing alert per six
  // hours and one "all clear" when it clears. The state is written only
  // after a successful POST, so a failed delivery is retried next minute.
  const webhook = env.DORMICE_ALERT_WEBHOOK;
  if (webhook) {
    const now = ctx.now().getTime();
    let state: AlertState | null = null;
    try {
      state = await readAlertState(ctx);
    } catch {
      // No state is the same as no previous alert.
    }
    if (breaches.length > 0) {
      const signature = breaches
        .map((b) => b.code)
        .sort()
        .join(',');
      const due =
        state?.signature !== signature ||
        now - Date.parse(state.alertedAt) >= REALERT_MS;
      if (due) {
        const text = `${ctx.hostname}: ${breaches.length} problem(s)\n${breaches
          .map((b) => `- ${b.message}`)
          .join('\n')}`;
        if (await ctx.postJson(webhook, { text }, ALERT_TIMEOUT_MS)) {
          try {
            await writeAlertState(ctx, {
              signature,
              alertedAt: new Date(now).toISOString(),
            });
          } catch (error) {
            notes.push(
              `could not write the alert state: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        } else {
          notes.push('could not deliver the alert to DORMICE_ALERT_WEBHOOK');
        }
      }
    } else if (state) {
      const text = `${ctx.hostname}: all clear (${state.signature} resolved)`;
      if (await ctx.postJson(webhook, { text }, ALERT_TIMEOUT_MS)) {
        try {
          await writeAlertState(ctx, null);
        } catch (error) {
          notes.push(
            `could not write the alert state: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        notes.push('could not deliver the all-clear to DORMICE_ALERT_WEBHOOK');
      }
    }
  }

  return {
    exitCode: breaches.length > 0 ? 1 : 0,
    breaches,
    notes,
  };
}
