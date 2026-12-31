import { execFile } from 'node:child_process';
import os from 'node:os';

/**
 * `dor supervise` — the unit dormice-supervisor.service runs, every ten
 * seconds: bring back what systemd gave up on.
 *
 * The 2026-12-25 Beijing incident: unattended-upgrades replaced libc6,
 * needrestart restarted containerd, the restart exceeded systemd's
 * default 90-second TimeoutStartSec and was killed — `Failed with result
 * 'timeout'`, NRestarts=0, and nothing ever tried again. dockerd then hung
 * on a socket nobody served, invisible to systemd (the unit was still
 * active), and the gateway answered 503 for two hours forty-five minutes.
 *
 * So the supervisor watches two things every ten seconds and acts on two:
 *
 * - A unit in `failed` — systemd has given up on it (Restart=always
 *   exhausted, or a start timed out): `systemctl reset-failed` then
 *   `systemctl start --no-block`. containerd first: a dockerd started
 *   before its containerd is talking to nothing.
 * - dockerd `active` but `docker info` unanswered for three ticks in a
 *   row (thirty seconds): `systemctl restart docker`, and only while
 *   containerd is active — while containerd is down the fix is containerd.
 *   This is the shape systemd cannot see: the unit is running; the
 *   socket is mute. With live-restore in daemon.json (install.sh writes
 *   it) the restart leaves running containers alone.
 *
 * It never touches `inactive`: that is an operator's `systemctl stop`
 * (the maintenance window is exactly that moment — the node is drained
 * and the operator is stopping and starting things by hand). systemd's
 * own state vocabulary is the line: `failed` is systemd having given up,
 * `inactive` is someone having decided.
 *
 * Bounded: three attempts per unit in any thirty minutes, then it stops
 * and says so once (one error line); the next window tries again. Alerting
 * is the probe's job (it already looks at units and `docker info`); the
 * supervisor only acts and logs what it did.
 */

export interface SupervisorRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Everything a supervisor tick touches, injected so tests can fake a
 * whole host — the same discipline as probe.ts.
 */
export interface SupervisorContext {
  now(): Date;
  run(
    cmd: string,
    args: string[],
    opts?: { timeoutMs?: number },
  ): Promise<SupervisorRunResult>;
  log(
    level: 'info' | 'warn' | 'error',
    obj: Record<string, unknown>,
    msg: string,
  ): void;
  sleep(ms: number): Promise<void>;
}

export function realSupervisorContext(): SupervisorContext {
  return {
    now: () => new Date(),
    run: (cmd, args, opts) =>
      new Promise((resolve) => {
        execFile(
          cmd,
          args,
          {
            timeout: opts?.timeoutMs ?? 5_000,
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
    log: (level, obj, msg) => {
      const line = JSON.stringify({
        time: new Date().toISOString(),
        level,
        hostname: os.hostname(),
        msg,
        ...obj,
      });
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/**
 * The units the supervisor watches, in the order it acts on them: the
 * container runtime stack first (containerd before docker — docker's
 * start waits on containerd's socket), then the fleet's own, then caddy.
 * A unit that does not exist on this host (a node has no gateway or caddy
 * unit to swallow) is skipped — the same list the probe walks.
 */
export const SUPERVISOR_UNITS = [
  'containerd',
  'docker',
  'dormice',
  'dormice-gateway',
  'dormice-registry',
  'caddy',
] as const;

/** One tick every ten seconds. */
export const TICK_MS = 10_000;
/** How long a failed dockerd may stay silent before it is restarted: 3 ticks. */
export const DOCKER_HUNG_TICKS = 3;
/** At most this many attempts per unit per window. */
export const ATTEMPT_LIMIT = 3;
export const ATTEMPT_WINDOW_MS = 30 * 60_000;

const COMMAND_TIMEOUT_MS = 5_000;
const DOCKER_INFO_TIMEOUT_MS = 10_000;
const DOCKER_RESTART_TIMEOUT_MS = 60_000;

/** What one observation of the host found. */
export interface SupervisorObservation {
  /** Unit → the state `systemctl is-active` printed; null = the unit does not exist on this host. */
  units: Record<string, string | null>;
  /** Whether `docker info` answered within ten seconds; null when docker was not active and nothing was asked. */
  dockerReachable: boolean | null;
}

export type SupervisorAction =
  | { kind: 'reset-and-start'; unit: string }
  | { kind: 'restart-docker' };

export interface SupervisorEvent {
  level: 'warn' | 'error';
  fields: Record<string, unknown>;
  message: string;
}

export interface SupervisorDecision {
  /** What to do this tick, in order. */
  actions: SupervisorAction[];
  /** Things to log that are not an action (the give-up line). */
  events: SupervisorEvent[];
}

/**
 * The decision, kept apart from the commands it leads to: observation in,
 * actions out, with only the bookkeeping the bounds need (attempts per
 * unit inside the window, how many ticks docker has been silent). Pure
 * enough to test tick by tick without a host.
 *
 * A unit that is not failed resets its budget — it recovered, or an
 * operator stopped it, and either way the next failure starts from three.
 * An exhausted unit says so once; when the window has moved past its
 * attempts it is tried again and may say so again.
 */
export class SupervisorDecider {
  private readonly attempts = new Map<string, number[]>();
  private readonly exhausted = new Set<string>();
  private dockerHangTicks = 0;

  decide(obs: SupervisorObservation, now: Date): SupervisorDecision {
    const actions: SupervisorAction[] = [];
    const events: SupervisorEvent[] = [];
    const at = now.getTime();

    const stateOf = (unit: string): string | null => obs.units[unit] ?? null;
    const containerdUp =
      stateOf('containerd') === 'active' || stateOf('containerd') === null;

    // A dockerd that is active but has not answered docker info for three
    // ticks in a row is hung — the 2026-12-25 shape, invisible to systemd.
    if (stateOf('docker') === 'active' && obs.dockerReachable === false) {
      this.dockerHangTicks += 1;
    } else {
      this.dockerHangTicks = 0;
    }

    for (const unit of SUPERVISOR_UNITS) {
      const state = stateOf(unit);
      let action: SupervisorAction | null = null;
      if (state === 'failed') {
        action = { kind: 'reset-and-start', unit };
      } else if (
        unit === 'docker' &&
        state === 'active' &&
        this.dockerHangTicks >= DOCKER_HUNG_TICKS &&
        containerdUp
      ) {
        action = { kind: 'restart-docker' };
      }
      if (action === null) {
        // No action this tick. The budget resets only when the unit is
        // actually fine — a dockerd that is silent (active, docker info
        // unanswered) but has not yet reached three ticks is still in
        // trouble, and its attempts stand.
        const fine =
          state !== 'failed' &&
          !(
            unit === 'docker' &&
            state === 'active' &&
            obs.dockerReachable === false
          );
        if (fine) {
          this.attempts.delete(unit);
          this.exhausted.delete(unit);
        }
        continue;
      }
      const tries = (this.attempts.get(unit) ?? []).filter(
        (t) => at - t < ATTEMPT_WINDOW_MS,
      );
      if (tries.length >= ATTEMPT_LIMIT) {
        this.attempts.set(unit, tries);
        if (!this.exhausted.has(unit)) {
          this.exhausted.add(unit);
          events.push({
            level: 'error',
            fields: { unit },
            message: `supervisor gives up on ${unit} for now: ${tries.length} attempts in the last ${Math.round(ATTEMPT_WINDOW_MS / 60_000)} minutes did not bring it back — the next window tries again`,
          });
        }
        continue;
      }
      tries.push(at);
      this.attempts.set(unit, tries);
      this.exhausted.delete(unit);
      actions.push(action);
      if (action.kind === 'restart-docker') {
        // Count the silence afresh after a restart attempt.
        this.dockerHangTicks = 0;
      }
    }
    return { actions, events };
  }
}

/** One look at the host: every unit's state, and whether a running dockerd answers. */
export async function observeHost(
  ctx: SupervisorContext,
): Promise<SupervisorObservation> {
  const units: Record<string, string | null> = {};
  for (const unit of SUPERVISOR_UNITS) {
    const exists = await ctx.run('systemctl', ['cat', `${unit}.service`], {
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    if (!exists.ok) {
      units[unit] = null;
      continue;
    }
    const state = await ctx.run('systemctl', ['is-active', unit], {
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    units[unit] = state.stdout.trim() || 'unknown';
  }
  let dockerReachable: boolean | null = null;
  if (units.docker === 'active') {
    const info = await ctx.run(
      'docker',
      ['info', '--format', '{{.ServerVersion}}'],
      { timeoutMs: DOCKER_INFO_TIMEOUT_MS },
    );
    dockerReachable = info.ok;
  }
  return { units, dockerReachable };
}

/** One pass: observe, decide, act, say what was done. */
export async function superviseTick(
  ctx: SupervisorContext,
  decider: SupervisorDecider,
): Promise<void> {
  const observation = await observeHost(ctx);
  const { actions, events } = decider.decide(observation, ctx.now());
  for (const event of events) {
    ctx.log(event.level, event.fields, event.message);
  }
  for (const action of actions) {
    if (action.kind === 'reset-and-start') {
      ctx.log(
        'warn',
        { unit: action.unit },
        `unit ${action.unit} is failed — reset-failed, then starting it again`,
      );
      await ctx.run('systemctl', ['reset-failed', action.unit], {
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      await ctx.run('systemctl', ['start', '--no-block', action.unit], {
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
    } else {
      ctx.log(
        'warn',
        { unit: 'docker' },
        `dockerd is active but has not answered docker info for ${DOCKER_HUNG_TICKS} checks in a row — restarting docker`,
      );
      await ctx.run('systemctl', ['restart', 'docker'], {
        timeoutMs: DOCKER_RESTART_TIMEOUT_MS,
      });
    }
  }
}

/**
 * The loop dormice-supervisor.service runs: a tick every TICK_MS, chained
 * (the next sleep starts when the last tick ended). A tick that throws is
 * logged and the loop goes on — a supervisor that dies over one bad
 * `systemctl` call is not a supervisor.
 */
export async function runSupervisor(
  ctx: SupervisorContext,
  opts: { tickMs?: number } = {},
): Promise<never> {
  const decider = new SupervisorDecider();
  const tickMs = opts.tickMs ?? TICK_MS;
  for (;;) {
    try {
      await superviseTick(ctx, decider);
    } catch (error) {
      ctx.log('error', { err: error }, 'supervisor tick failed');
    }
    await ctx.sleep(tickMs);
  }
}
