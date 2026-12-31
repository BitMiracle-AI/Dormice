import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_WINDOW_MS,
  DOCKER_HUNG_TICKS,
  observeHost,
  SUPERVISOR_UNITS,
  type SupervisorContext,
  SupervisorDecider,
  type SupervisorObservation,
  type SupervisorRunResult,
  superviseTick,
} from './supervisor';

const ok = (stdout = ''): SupervisorRunResult => ({
  ok: true,
  stdout,
  stderr: '',
});
const boom = (stderr: string): SupervisorRunResult => ({
  ok: false,
  stdout: '',
  stderr,
});

const NOW = new Date('2026-12-31T00:00:00.000Z');
const tick = (
  decider: SupervisorDecider,
  over: Partial<SupervisorObservation>,
  atMs = 0,
) =>
  decider.decide(
    {
      units: healthyUnits(),
      dockerReachable: true,
      ...over,
    },
    new Date(NOW.getTime() + atMs),
  );

/** Every unit this host has, all active. */
function healthyUnits(over: Record<string, string | null> = {}) {
  const units: Record<string, string | null> = {};
  for (const unit of SUPERVISOR_UNITS) units[unit] = 'active';
  return { ...units, ...over };
}

describe('the decision', () => {
  it('a healthy host asks for nothing; a unit that does not exist (null) is skipped, never acted on', () => {
    const decider = new SupervisorDecider();
    expect(tick(decider, {})).toEqual({ actions: [], events: [] });
    // A node machine has no gateway, registry or caddy unit.
    const nodeOnly = healthyUnits({
      'dormice-gateway': null,
      'dormice-registry': null,
      caddy: null,
    });
    expect(tick(decider, { units: nodeOnly })).toEqual({
      actions: [],
      events: [],
    });
  });

  it('a failed unit is reset and started — containerd before docker when both are down', () => {
    const decider = new SupervisorDecider();
    const decision = tick(decider, {
      units: healthyUnits({ containerd: 'failed', docker: 'failed' }),
      dockerReachable: null,
    });
    expect(decision).toEqual({
      actions: [
        { kind: 'reset-and-start', unit: 'containerd' },
        { kind: 'reset-and-start', unit: 'docker' },
      ],
      events: [],
    });
  });

  it('never touches an inactive unit: systemd state is the line between an operator stopping something and systemd having given up', () => {
    const decider = new SupervisorDecider();
    for (let i = 0; i < 10; i++) {
      const decision = tick(
        decider,
        {
          units: healthyUnits({ docker: 'inactive' }),
          dockerReachable: false, // docker not active: not even asked
        },
        i * 10_000,
      );
      expect(decision).toEqual({ actions: [], events: [] });
    }
  });

  it('restarts a dockerd that is active but has not answered docker info for three ticks — only while containerd is up', () => {
    const decider = new SupervisorDecider();
    const hung = healthyUnits();
    // Ticks 1 and 2: silent, but not yet three in a row.
    expect(
      tick(decider, { units: hung, dockerReachable: false }, 0).actions,
    ).toEqual([]);
    expect(
      tick(decider, { units: hung, dockerReachable: false }, 10_000).actions,
    ).toEqual([]);
    // Tick 3: restart docker.
    expect(
      tick(decider, { units: hung, dockerReachable: false }, 20_000),
    ).toEqual({
      actions: [{ kind: 'restart-docker' }],
      events: [],
    });
    // An answer in between resets the count: no restart after one silence.
    expect(
      tick(decider, { units: hung, dockerReachable: true }, 30_000).actions,
    ).toEqual([]);
    expect(
      tick(decider, { units: hung, dockerReachable: false }, 40_000).actions,
    ).toEqual([]);
    expect(
      tick(decider, { units: hung, dockerReachable: false }, 50_000).actions,
    ).toEqual([]);
    expect(
      tick(decider, { units: hung, dockerReachable: false }, 60_000).actions,
    ).toEqual([{ kind: 'restart-docker' }]);
  });

  it('while containerd is down docker is not restarted — containerd is the fix first', () => {
    const decider = new SupervisorDecider();
    const down = healthyUnits({ containerd: 'failed' });
    // Three silent ticks with containerd failed: containerd gets the actions, docker does not.
    for (let i = 0; i < 3; i++) {
      const decision = tick(
        decider,
        { units: down, dockerReachable: false },
        i * 10_000,
      );
      expect(decision.actions).toEqual([
        { kind: 'reset-and-start', unit: 'containerd' },
      ]);
    }
    // containerd is back (active) and docker is still silent: dockerd has
    // been silent for three ticks already, so the first tick with
    // containerd up restarts docker — the order the 12-25 fix was done by
    // hand (containerd first, then docker).
    expect(
      tick(decider, { units: healthyUnits(), dockerReachable: false }, 30_000)
        .actions,
    ).toEqual([{ kind: 'restart-docker' }]);
    // Had docker answered once containerd was back, nothing would happen.
    const calm = new SupervisorDecider();
    tick(calm, { units: down, dockerReachable: false }, 0);
    tick(calm, { units: down, dockerReachable: false }, 10_000);
    tick(calm, { units: down, dockerReachable: false }, 20_000);
    expect(
      tick(calm, { units: healthyUnits(), dockerReachable: true }, 30_000),
    ).toEqual({
      actions: [],
      events: [],
    });
  });

  it('is bounded: three attempts per unit in thirty minutes, then one error line and silence until the next window', () => {
    const decider = new SupervisorDecider();
    const down = {
      units: healthyUnits({ dormice: 'failed' }),
      dockerReachable: true,
    };
    const actionsAt: number[] = [];
    const eventsAt: number[] = [];
    for (let i = 0; i < 8; i++) {
      const at = i * 10_000;
      const decision = tick(decider, down, at);
      if (decision.actions.length > 0) actionsAt.push(at);
      if (decision.events.length > 0) eventsAt.push(at);
    }
    // Ticks 1, 2, 3 attempt; tick 4 says so once; ticks 5-8 are silent.
    expect(actionsAt).toEqual([0, 10_000, 20_000]);
    expect(eventsAt).toEqual([30_000]);
    // Past the window the next tick tries again (and says so again if it
    // exhausts the fresh budget).
    const later = tick(decider, down, ATTEMPT_WINDOW_MS + 30_000);
    expect(later.actions).toEqual([
      { kind: 'reset-and-start', unit: 'dormice' },
    ]);
    expect(later.events).toEqual([]);
  });

  it('a unit that recovers resets its budget: the next failure gets three fresh attempts', () => {
    const decider = new SupervisorDecider();
    const down = {
      units: healthyUnits({ dormice: 'failed' }),
      dockerReachable: true,
    };
    for (let i = 0; i < 4; i++) tick(decider, down, i * 10_000);
    // It came back.
    expect(tick(decider, {}, 50_000)).toEqual({ actions: [], events: [] });
    // Fails again: three attempts again, no stale give-up.
    const again = tick(decider, down, 60_000);
    expect(again).toEqual({
      actions: [{ kind: 'reset-and-start', unit: 'dormice' }],
      events: [],
    });
  });

  it('a hung docker is also bounded: three restarts in the window, then the error line', () => {
    const decider = new SupervisorDecider();
    const hung = { units: healthyUnits(), dockerReachable: false };
    // Each restart resets the silence count, so three restarts take nine ticks.
    const restarts: number[] = [];
    for (let i = 0; i < DOCKER_HUNG_TICKS * 3; i++) {
      const at = i * 10_000;
      const decision = tick(decider, hung, at);
      if (decision.actions.some((a) => a.kind === 'restart-docker'))
        restarts.push(at);
    }
    expect(restarts).toHaveLength(3);
    // Three more silent ticks: the budget is spent, so the third says so
    // once instead of restarting a fourth time.
    const next: Array<ReturnType<typeof tick>> = [];
    for (let i = DOCKER_HUNG_TICKS * 3; i < DOCKER_HUNG_TICKS * 4; i++) {
      next.push(tick(decider, hung, i * 10_000));
    }
    expect(next[0]).toEqual({ actions: [], events: [] });
    expect(next[1]).toEqual({ actions: [], events: [] });
    expect(next[2]?.actions).toEqual([]);
    expect(next[2]?.events).toHaveLength(1);
    expect(next[2]?.events[0]?.level).toBe('error');
    expect(next[2]?.events[0]?.message).toMatch(/gives up on docker/);
  });
});

describe('the tick against a fake host', () => {
  it('observes every existing unit, asks docker info only while docker is active, and runs reset-failed then start for a failed unit', async () => {
    const units: Record<string, string | null> = {
      containerd: 'active',
      docker: 'active',
      dormice: 'failed',
      'dormice-gateway': 'active',
      'dormice-registry': 'active',
      caddy: null, // not installed here
    };
    const calls: string[] = [];
    const dockerInfoOk = true;
    const logs: Array<{
      level: string;
      msg: string;
      obj: Record<string, unknown>;
    }> = [];
    const ctx: SupervisorContext = {
      now: () => NOW,
      run: async (cmd, args) => {
        const line = [cmd, ...args].join(' ');
        calls.push(line);
        if (cmd === 'systemctl' && args[0] === 'cat') {
          const unit = (args[1] ?? '').replace(/\.service$/, '');
          return units[unit] === null ? boom('No files found') : ok();
        }
        if (cmd === 'systemctl' && args[0] === 'is-active') {
          return ok(`${units[args[1] ?? ''] ?? 'unknown'}\n`);
        }
        if (cmd === 'systemctl' && args[0] === 'reset-failed') return ok();
        if (cmd === 'systemctl' && args[0] === 'start') return ok();
        if (cmd === 'systemctl' && args[0] === 'restart') return ok();
        if (cmd === 'docker' && args[0] === 'info') {
          return dockerInfoOk ? ok('27.5.1\n') : boom('timeout');
        }
        return boom(`unexpected command ${cmd}`);
      },
      log: (level, obj, msg) => logs.push({ level, msg, obj }),
      sleep: async () => {},
    };

    // One observation: docker info was asked while docker is active.
    const observation = await observeHost(ctx);
    expect(observation).toEqual({
      units: {
        containerd: 'active',
        docker: 'active',
        dormice: 'failed',
        'dormice-gateway': 'active',
        'dormice-registry': 'active',
        caddy: null,
      },
      dockerReachable: true,
    });
    expect(calls).toContain('docker info --format {{.ServerVersion}}');

    calls.length = 0;
    const decider = new SupervisorDecider();
    await superviseTick(ctx, decider);
    // Observation calls first (cat + is-active per unit, docker info), then the action pair.
    expect(
      calls.filter(
        (c) =>
          c.startsWith('systemctl reset-failed') ||
          c.startsWith('systemctl start'),
      ),
    ).toEqual([
      'systemctl reset-failed dormice',
      'systemctl start --no-block dormice',
    ]);
    expect(logs).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: expect.stringMatching(/unit dormice is failed/),
      }),
    ]);

    // docker inactive: docker info is not asked at all, and nothing is touched.
    calls.length = 0;
    units.docker = 'inactive';
    units.dormice = 'active';
    await superviseTick(ctx, decider);
    expect(calls.filter((c) => c.startsWith('docker '))).toEqual([]);
    expect(
      calls.filter((c) => /^systemctl (reset-failed|start|restart)/.test(c)),
    ).toEqual([]);
  });

  it('a hung docker is restarted with systemctl restart docker once three silent ticks have passed', async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const dockerInfoOk = false;
    const ctx: SupervisorContext = {
      now: () => NOW,
      run: async (cmd, args) => {
        const line = [cmd, ...args].join(' ');
        calls.push(line);
        if (cmd === 'systemctl' && args[0] === 'cat') return ok();
        if (cmd === 'systemctl' && args[0] === 'is-active')
          return ok('active\n');
        if (cmd === 'systemctl' && args[0] === 'restart') return ok();
        if (cmd === 'docker' && args[0] === 'info') {
          return dockerInfoOk ? ok('27.5.1\n') : boom('timeout');
        }
        return boom(`unexpected command ${cmd}`);
      },
      log: (level, _obj, msg) => logs.push(`${level}: ${msg}`),
      sleep: async () => {},
    };
    const decider = new SupervisorDecider();
    await superviseTick(ctx, decider);
    await superviseTick(ctx, decider);
    expect(calls).not.toContain('systemctl restart docker');
    await superviseTick(ctx, decider);
    expect(calls).toContain('systemctl restart docker');
    expect(logs.some((l) => l.includes('restarting docker'))).toBe(true);
  });
});
