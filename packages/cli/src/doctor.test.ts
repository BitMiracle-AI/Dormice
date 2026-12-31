import { describe, expect, it } from 'vitest';
import {
  type CheckResult,
  type DoctorContext,
  type RunResult,
  runDoctor,
} from './doctor';

const IMAGE = 'dormice-base:20260708';
const TOKEN = 'a'.repeat(64);

const ok = (stdout: string): RunResult => ({ ok: true, stdout, stderr: '' });
const boom = (stderr: string): RunResult => ({ ok: false, stdout: '', stderr });

const GOOD_DAEMON_JSON = JSON.stringify({
  'registry-mirrors': [],
  'log-driver': 'json-file',
  'log-opts': { 'max-size': '10m', 'max-file': '3' },
  icc: false,
  runtimes: {
    runsc: { path: '/usr/local/bin/runsc', runtimeArgs: ['--allow-suid'] },
  },
});

const IPTABLES_GOOD = [
  '-N DOCKER-USER',
  '-A DOCKER-USER -d 100.100.100.200/32 -j DROP',
  '-A DOCKER-USER -d 169.254.0.0/16 -j DROP',
  '-A DOCKER-USER -j RETURN',
].join('\n');

const FIREWALL_UNIT_PATH =
  '/etc/systemd/system/dormice-metadata-firewall.service';
const FIREWALL_UNIT_GOOD = [
  '[Service]',
  'Type=oneshot',
  "ExecStart=/bin/sh -c 'iptables -w 10 -C DOCKER-USER -d 169.254.0.0/16 -j DROP 2>/dev/null || iptables -w 10 -I DOCKER-USER -d 169.254.0.0/16 -j DROP'",
  "ExecStart=/bin/sh -c 'iptables -w 10 -C DOCKER-USER -d 100.100.100.200 -j DROP 2>/dev/null || iptables -w 10 -I DOCKER-USER -d 100.100.100.200 -j DROP'",
].join('\n');

const DF_ROOMY =
  'Filesystem 1024-blocks Used Available Capacity Mounted on\n' +
  '/dev/vda3 200000000 50000000 150000000 25% /';

// systemd-sysctl --cat-config output shape: a `# /path` line opens each
// file, then that file's lines follow. Application order = boot order.
const CAT_CONFIG_GOOD = [
  '# /usr/lib/sysctl.d/50-default.conf',
  'kernel.sysrq = 0x01b6',
  '# /etc/sysctl.d/99-dormice.conf',
  '# Managed by Dormice install.sh — rewritten on every run.',
  'vm.swappiness=100',
  'net.ipv4.ip_forward=1',
  'fs.inotify.max_user_instances=8192',
].join('\n');

/**
 * A whole healthy host, faked. Tests override single facts to break one
 * check at a time — the doctor equivalent of the contract suite's "one
 * behavior per question".
 */
function fakeHost(
  overrides: {
    platform?: string;
    nodeVersion?: string;
    uid?: number;
    env?: Record<string, string | undefined>;
    files?: Record<string, string | undefined>;
    commands?: Record<string, RunResult>;
  } = {},
): DoctorContext & { calls: string[] } {
  const files: Record<string, string | undefined> = {
    '/sys/fs/cgroup/cgroup.controllers': 'cpuset cpu io memory pids',
    '/etc/docker/daemon.json': GOOD_DAEMON_JSON,
    '/proc/meminfo': 'MemTotal: 30000000 kB\nSwapTotal: 16777212 kB',
    '/proc/sys/vm/swappiness': '100\n',
    '/proc/sys/net/ipv4/ip_forward': '1\n',
    '/proc/sys/fs/inotify/max_user_instances': '8192\n',
    // The stock Debian/Ubuntu file: a header comment that starts with
    // `# /` but is not a file marker, and no keys. procps `sysctl
    // --system` reads this file last; doctor checks it agrees.
    '/etc/sysctl.conf':
      '# /etc/sysctl.conf - Configuration file for setting system variables\n# See /etc/sysctl.d/ for additional settings\n',
    '/etc/iptables/rules.v4': IPTABLES_GOOD,
    [FIREWALL_UNIT_PATH]: FIREWALL_UNIT_GOOD,
    '/etc/caddy/Caddyfile':
      '# Managed by Dormice — setIngress rewrites this file.\n\n:80 {\n\treverse_proxy 127.0.0.1:3676\n}\n',
    '/etc/docker/certs.d/10.0.0.5:5000/ca.crt':
      '-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n',
    // Present and empty: the healthy shape of the read-only mounts file.
    // Absent (the default install) is equally valid, and exercised on its
    // own below.
    '/etc/dormice/mounts.json': '[]',
    // host policy: install.sh writes all three (2026-12-25 Beijing).
    '/etc/needrestart/conf.d/99-dormice.conf':
      '$nrconf{override_rc}{qr(^dormice)} = 0;\n$nrconf{override_rc}{qr(^containerd)} = 0;\n$nrconf{override_rc}{qr(^docker)} = 0;\n',
    '/etc/systemd/system/containerd.service.d/10-dormice-timeout.conf':
      '[Service]\nTimeoutStartSec=600\n',
    ...overrides.files,
  };
  const commands: Record<string, RunResult> = {
    'docker version --format {{.Server.Version}}': ok('29.6.1\n'),
    'docker info --format {{json .Runtimes}}': ok(
      '{"runc":{"path":"runc"},"runsc":{"path":"/usr/local/bin/runsc"}}',
    ),
    'iptables -S DOCKER-USER': ok(IPTABLES_GOOD),
    'systemctl is-enabled dormice-metadata-firewall': ok('enabled\n'),
    'systemctl is-active dormice-metadata-firewall': ok('active\n'),
    '/usr/lib/systemd/systemd-sysctl --cat-config': ok(CAT_CONFIG_GOOD),
    [`docker image inspect ${IMAGE}`]: ok('[{}]'),
    'df -Pk /var/lib/dormice': ok(DF_ROOMY),
    [`docker run --rm --runtime=runsc ${IMAGE} uname -r`]:
      ok('4.19.0-gvisor\n'),
    [`docker run --rm --runtime=runsc ${IMAGE} bash -c timeout 3 bash -c "</dev/tcp/100.100.100.200/80" && echo LEAK || echo BLOCKED`]:
      ok('BLOCKED\n'),
    [`docker run --rm --runtime=runsc ${IMAGE} id -u`]: ok('1000\n'),
    [`docker run --rm --runtime=runsc ${IMAGE} sudo -n true`]: ok(''),
    [`docker run --rm --runtime=runsc ${IMAGE} bash -c command -v inotifywait || echo MISSING`]:
      ok('/usr/bin/inotifywait\n'),
    'zstd --version': ok('zstd command line interface v1.5.5\n'),
    'apt-mark showhold': ok('containerd.io\ndocker-ce\ndocker-ce-cli\n'),
    'caddy version': ok('v2.10.0 h1:fakehash\n'),
    'systemctl is-active caddy': ok('active\n'),
    'curl -sS -o /dev/null -w %{http_code} --cacert /etc/docker/certs.d/10.0.0.5:5000/ca.crt https://10.0.0.5:5000/v2/':
      ok('401'),
    ...overrides.commands,
  };
  const calls: string[] = [];
  return {
    platform: overrides.platform ?? 'linux',
    nodeVersion: overrides.nodeVersion ?? 'v24.18.0',
    uid: overrides.uid ?? 0,
    env: overrides.env ?? {
      DORMICE_API_TOKEN: TOKEN,
      DORMICE_EXECUTOR: 'docker',
      DORMICE_BASE_IMAGE: IMAGE,
      DORMICE_DB_PATH: '/var/lib/dormice/dormice.db',
      DORMICE_DATA_DIR: '/var/lib/dormice',
      DORMICE_S3_ENDPOINT: 'http://127.0.0.1:9000',
      DORMICE_S3_BUCKET: 'dormice-archive',
      DORMICE_S3_ACCESS_KEY_ID: 'minio-user',
      DORMICE_S3_SECRET_ACCESS_KEY: 'minio-secret',
      DORMICE_INGRESS_FILE: '/etc/caddy/Caddyfile',
      DORMICE_REGISTRY_ADDRESS: '10.0.0.5:5000',
    },
    calls,
    run: async (cmd, args) => {
      const key = [cmd, ...args].join(' ');
      calls.push(key);
      return commands[key] ?? boom(`fake host: no answer for "${key}"`);
    },
    readTextFile: async (path) => files[path],
  };
}

const statusOf = (results: Record<string, CheckResult>, id: string) =>
  results[id]?.status;

describe('runDoctor on a healthy host', () => {
  it('passes everything and declares the host ready', async () => {
    const { results, report, failed } = await runDoctor(fakeHost());
    expect(failed).toBe(false);
    const statuses = new Set(
      Object.values(results).map((result) => result.status),
    );
    expect(statuses).toEqual(new Set(['pass']));
    expect(report).toContain('This host looks ready');
  });

  it('--quick skips the probes without starting any container', async () => {
    const ctx = fakeHost();
    const { results, failed } = await runDoctor(ctx, { quick: true });
    expect(failed).toBe(false);
    expect(statusOf(results, 'probe-gvisor')).toBe('skip');
    expect(statusOf(results, 'probe-metadata')).toBe('skip');
    expect(statusOf(results, 'probe-image-user')).toBe('skip');
    expect(statusOf(results, 'probe-image-sudo')).toBe('skip');
    expect(statusOf(results, 'probe-image-inotify')).toBe('skip');
    expect(ctx.calls.filter((call) => call.includes('docker run'))).toEqual([]);
  });

  it('a pre-watch image without inotifywait warns and points at the rebuild', async () => {
    const { results, failed } = await runDoctor(
      fakeHost({
        commands: {
          [`docker run --rm --runtime=runsc ${IMAGE} bash -c command -v inotifywait || echo MISSING`]:
            ok('MISSING\n'),
        },
      }),
    );
    // A warn: everything except E2B watch still works on the old image.
    expect(failed).toBe(false);
    expect(statusOf(results, 'probe-image-inotify')).toBe('warn');
    expect(results['probe-image-inotify']?.fix).toContain('images/Dockerfile');
  });
});

describe('platform gating', () => {
  it('on macOS only the platform-independent checks run', async () => {
    const { results, failed } = await runDoctor(
      fakeHost({ platform: 'darwin' }),
    );
    expect(failed).toBe(true);
    expect(statusOf(results, 'os-linux')).toBe('fail');
    expect(statusOf(results, 'node-version')).toBe('pass');
    expect(statusOf(results, 'api-token')).toBe('pass');
    expect(statusOf(results, 'docker-daemon')).toBe('skip');
    expect(statusOf(results, 'probe-gvisor')).toBe('skip');
  });

  it('without root, the iptables checks are skipped, not falsely red', async () => {
    const { results } = await runDoctor(fakeHost({ uid: 1000 }));
    expect(statusOf(results, 'root')).toBe('fail');
    expect(statusOf(results, 'metadata-firewall')).toBe('skip');
    expect(statusOf(results, 'metadata-persisted')).toBe('skip');
  });
});

describe('freezing prerequisites', () => {
  it('flags a wrong effective swappiness with the sysctl.d fix', async () => {
    // The Alibaba Cloud factory setting: their own sysctl.d file ships 0.
    const { results, report, failed } = await runDoctor(
      fakeHost({ files: { '/proc/sys/vm/swappiness': '0\n' } }),
    );
    expect(failed).toBe(true);
    expect(results.swappiness).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining('99-dormice.conf'),
    });
    expect(report).toContain('effective value is 0');
  });

  it('flags a low inotify instance limit as a silent OOM-watch failure', async () => {
    // The distro default: exhausted by a few hundred sandbox shims, after
    // which OOM kills stop setting State.OOMKilled and read as plain exits.
    const { results, report, failed } = await runDoctor(
      fakeHost({
        files: { '/proc/sys/fs/inotify/max_user_instances': '128\n' },
      }),
    );
    expect(failed).toBe(true);
    expect(results['inotify-instances']).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining('99-dormice.conf'),
    });
    expect(report).toContain('effective value is 128');
  });

  it('accepts an inotify instance limit above the floor', async () => {
    const { results } = await runDoctor(
      fakeHost({
        files: { '/proc/sys/fs/inotify/max_user_instances': '65536\n' },
      }),
    );
    expect(statusOf(results, 'inotify-instances')).toBe('pass');
  });

  it('flags a swapless host as a freezing failure', async () => {
    const { results } = await runDoctor(
      fakeHost({ files: { '/proc/meminfo': 'SwapTotal: 0 kB' } }),
    );
    expect(results.swap).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('nowhere to push'),
    });
  });

  it('effective 100 with a later boot file saying 0 warns and names the file', async () => {
    // 100 right now, but a cloud vendor's file sorting after ours takes it
    // back at the next reboot — the live value alone cannot see this yet.
    const { results, failed } = await runDoctor(
      fakeHost({
        commands: {
          '/usr/lib/systemd/systemd-sysctl --cat-config': ok(
            [
              '# /etc/sysctl.d/99-dormice.conf',
              'vm.swappiness=100',
              'net.ipv4.ip_forward=1',
              '# /etc/sysctl.d/zz-cloud.conf',
              'vm.swappiness = 0',
            ].join('\n'),
          ),
        },
      }),
    );
    expect(failed).toBe(false);
    expect(results.swappiness).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('zz-cloud.conf sets 0 at boot'),
    });
  });
});

describe('docker configuration', () => {
  it('a missing daemon.json fails both icc and log rotation', async () => {
    const { results } = await runDoctor(
      fakeHost({ files: { '/etc/docker/daemon.json': undefined } }),
    );
    expect(statusOf(results, 'icc-disabled')).toBe('fail');
    expect(statusOf(results, 'log-rotation')).toBe('fail');
  });

  it('names what is missing: an unheld package, the needrestart exclusion, the containerd drop-in', async () => {
    const missingHold = await runDoctor(
      fakeHost({
        commands: { 'apt-mark showhold': ok('containerd.io\ndocker-ce\n') },
      }),
    );
    expect(missingHold.results['host-policy']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('docker-ce-cli not held by apt-mark'),
      fix: expect.stringContaining('deploy/install.sh'),
    });
    const noNeedrestart = await runDoctor(
      fakeHost({
        files: { '/etc/needrestart/conf.d/99-dormice.conf': undefined },
      }),
    );
    expect(noNeedrestart.results['host-policy']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining(
        '/etc/needrestart/conf.d/99-dormice.conf',
      ),
    });
    const noDropin = await runDoctor(
      fakeHost({
        files: {
          '/etc/systemd/system/containerd.service.d/10-dormice-timeout.conf':
            '[Service]\nTimeoutStartSec=90\n',
        },
      }),
    );
    expect(noDropin.results['host-policy']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('90 s default start timeout'),
    });
  });

  it('accepts the "local" log driver, which rotates by default', async () => {
    const { results } = await runDoctor(
      fakeHost({
        files: {
          '/etc/docker/daemon.json': JSON.stringify({
            icc: false,
            'log-driver': 'local',
          }),
        },
      }),
    );
    expect(statusOf(results, 'log-rotation')).toBe('pass');
  });
});

describe('gVisor allow-suid', () => {
  it('warns when runsc is registered without --allow-suid: sudo would fail', async () => {
    const { results } = await runDoctor(
      fakeHost({
        files: {
          '/etc/docker/daemon.json': JSON.stringify({
            icc: false,
            'log-driver': 'local',
            runtimes: { runsc: { path: '/usr/local/bin/runsc' } },
          }),
        },
      }),
    );
    expect(statusOf(results, 'gvisor-allow-suid')).toBe('warn');
    expect(results['gvisor-allow-suid']?.fix).toContain('--allow-suid');
  });

  it('warns from the live probe when sudo fails inside the container', async () => {
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          [`docker run --rm --runtime=runsc ${IMAGE} sudo -n true`]: boom(
            'exec: "sudo": executable file not found in $PATH',
          ),
        },
      }),
    );
    expect(statusOf(results, 'probe-image-sudo')).toBe('warn');
    expect(results['probe-image-sudo']?.detail).toContain('sudo failed');
  });
});

describe('metadata firewall', () => {
  it('names the exact missing DROP rule', async () => {
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          'iptables -S DOCKER-USER': ok(
            '-N DOCKER-USER\n-A DOCKER-USER -d 169.254.0.0/16 -j DROP',
          ),
        },
      }),
    );
    expect(results['metadata-firewall']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('100.100.100.200'),
    });
  });

  it('rules present but not persisted is a warning, not a failure', async () => {
    const { results, failed } = await runDoctor(
      fakeHost({
        files: { '/etc/iptables/rules.v4': undefined },
        commands: {
          'systemctl is-enabled dormice-metadata-firewall': boom('disabled'),
        },
      }),
    );
    expect(results['metadata-persisted']).toMatchObject({
      status: 'warn',
      fix: expect.stringContaining('install.sh'),
    });
    // Warnings alone never flip the exit code.
    expect(failed).toBe(false);
  });

  it('a pre-unit install persisted via iptables-persistent still passes', async () => {
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          'systemctl is-enabled dormice-metadata-firewall': boom(
            'Failed to get unit file state',
          ),
        },
      }),
    );
    expect(results['metadata-persisted']).toMatchObject({
      status: 'pass',
      detail: expect.stringContaining('rules.v4'),
    });
  });

  it("is-enabled exiting 0 with 'enabled-runtime' is not persistence", async () => {
    // is-enabled exits 0 for enabled-runtime, static, alias and generated
    // too — none of which start this unit at the next boot.
    const { results, failed } = await runDoctor(
      fakeHost({
        files: { '/etc/iptables/rules.v4': undefined },
        commands: {
          'systemctl is-enabled dormice-metadata-firewall':
            ok('enabled-runtime\n'),
        },
      }),
    );
    expect(results['metadata-persisted']).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('enabled-runtime'),
      fix: expect.stringContaining('install.sh'),
    });
    expect(failed).toBe(false);
  });

  it('an enabled unit whose file lost a DROP target warns and names it', async () => {
    const { results } = await runDoctor(
      fakeHost({
        files: {
          [FIREWALL_UNIT_PATH]:
            "[Service]\nExecStart=/bin/sh -c 'iptables -w 10 -C DOCKER-USER -d 169.254.0.0/16 -j DROP 2>/dev/null || iptables -w 10 -I DOCKER-USER -d 169.254.0.0/16 -j DROP'",
        },
      }),
    );
    expect(results['metadata-persisted']).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('100.100.100.200'),
      fix: expect.stringContaining('install.sh'),
    });
  });

  it('an enabled unit whose last run failed warns — boot may come up bare', async () => {
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          'systemctl is-active dormice-metadata-firewall': boom('failed'),
        },
      }),
    );
    expect(results['metadata-persisted']).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('last run failed'),
      fix: expect.stringContaining('install.sh'),
    });
  });
});

describe('sandbox networking (net.ipv4.ip_forward)', () => {
  it('an effective 0 is a hard failure — sandboxes are cut right now', async () => {
    const { results, failed } = await runDoctor(
      fakeHost({ files: { '/proc/sys/net/ipv4/ip_forward': '0\n' } }),
    );
    expect(failed).toBe(true);
    expect(results['ip-forward']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('every sandbox is cut'),
    });
  });

  it('effective 1 with a boot config saying 0 warns and names the file', async () => {
    // The real incident: /etc/sysctl.conf shipped ip_forward=0, applied via
    // Debian's 99-sysctl.conf symlink — which sorts after 99-dormice.conf.
    const { results, failed } = await runDoctor(
      fakeHost({
        commands: {
          '/usr/lib/systemd/systemd-sysctl --cat-config': ok(
            [
              '# /etc/sysctl.d/99-dormice.conf',
              'vm.swappiness=100',
              'net.ipv4.ip_forward=1',
              '# /etc/sysctl.d/99-sysctl.conf',
              'net.ipv4.ip_forward = 0',
            ].join('\n'),
          ),
        },
      }),
    );
    expect(failed).toBe(false);
    expect(results['ip-forward']).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('99-sysctl.conf'),
    });
  });

  it('effective 1 with no boot config at all passes — dockerd re-enables it', async () => {
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          '/usr/lib/systemd/systemd-sysctl --cat-config': ok(
            '# /usr/lib/sysctl.d/50-default.conf\nkernel.sysrq = 0x01b6\n',
          ),
        },
      }),
    );
    expect(results['ip-forward']).toMatchObject({
      status: 'pass',
      detail: expect.stringContaining('dockerd re-enables'),
    });
  });

  it('a comment starting with "# /" is not a file marker — the warn names the real file', async () => {
    // Stock /etc/sysctl.conf opens with `# /etc/sysctl.conf - Configuration
    // file ...`, and --cat-config inlines it under the Debian 99-sysctl.conf
    // symlink marker. A parser that takes any `# /` comment for a marker
    // attributes the conflict to the comment text.
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          '/usr/lib/systemd/systemd-sysctl --cat-config': ok(
            [
              '# /etc/sysctl.d/99-dormice.conf',
              'vm.swappiness=100',
              'net.ipv4.ip_forward=1',
              '# /etc/sysctl.d/99-sysctl.conf',
              '# /etc/sysctl.conf - Configuration file for setting system variables',
              'net.ipv4.ip_forward = 0',
            ].join('\n'),
          ),
        },
      }),
    );
    expect(results['ip-forward']).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('/etc/sysctl.d/99-sysctl.conf sets 0'),
    });
  });

  it('the "- key = value" ignore-error form is a setter like any other', async () => {
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          '/usr/lib/systemd/systemd-sysctl --cat-config': ok(
            [
              '# /etc/sysctl.d/99-dormice.conf',
              'vm.swappiness=100',
              'net.ipv4.ip_forward=1',
              '# /etc/sysctl.d/zz-operator.conf',
              '- net.ipv4.ip_forward = 0',
            ].join('\n'),
          ),
        },
      }),
    );
    expect(results['ip-forward']).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('zz-operator.conf sets 0'),
    });
  });

  it('an /etc/sysctl.conf that disagrees warns — procps sysctl --system applies it last', async () => {
    // The systemd boot order ends with our 1, but procps replays
    // /etc/sysctl.conf after every sysctl.d file, symlink or not.
    const { results, failed } = await runDoctor(
      fakeHost({ files: { '/etc/sysctl.conf': 'net.ipv4.ip_forward = 0\n' } }),
    );
    expect(failed).toBe(false);
    expect(results['ip-forward']).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('/etc/sysctl.conf sets 0'),
    });
    expect(results['ip-forward']?.detail).toContain('applies that file last');
  });

  it('an unverifiable boot config warns — the live value cannot expose this hazard', async () => {
    // Both probe paths fail (the fake answers nothing for /lib either).
    const { results, failed } = await runDoctor(
      fakeHost({
        commands: {
          '/usr/lib/systemd/systemd-sysctl --cat-config': boom(
            'No such file or directory',
          ),
        },
      }),
    );
    expect(failed).toBe(false);
    expect(results['ip-forward']).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('/lib/systemd/systemd-sysctl'),
    });
    // swappiness keeps passing on its live value: swappiness drift
    // surfaces there after a reboot; ip_forward's never does.
    expect(statusOf(results, 'swappiness')).toBe('pass');
  });

  it('falls back to /lib/systemd/systemd-sysctl when /usr/lib has no binary', async () => {
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          '/usr/lib/systemd/systemd-sysctl --cat-config': boom(
            'No such file or directory',
          ),
          '/lib/systemd/systemd-sysctl --cat-config': ok(CAT_CONFIG_GOOD),
        },
      }),
    );
    expect(results['ip-forward']).toMatchObject({
      status: 'pass',
      detail: expect.stringContaining(
        'persisted by /etc/sysctl.d/99-dormice.conf',
      ),
    });
  });

  it('a CRLF config line agreeing with us is agreement, not a conflict', async () => {
    // An /etc/sysctl.conf written on Windows: the naive read of the value
    // is "1\r", which is not "1".
    const { results } = await runDoctor(
      fakeHost({ files: { '/etc/sysctl.conf': 'net.ipv4.ip_forward=1\r\n' } }),
    );
    expect(results['ip-forward']).toMatchObject({ status: 'pass' });
  });
});

describe('daemon configuration', () => {
  it('a missing token warns, a short token fails', async () => {
    const unset = await runDoctor(
      fakeHost({ env: { DORMICE_EXECUTOR: 'fake' } }),
    );
    expect(statusOf(unset.results, 'api-token')).toBe('warn');

    const short = await runDoctor(
      fakeHost({
        env: { DORMICE_API_TOKEN: 'too-short', DORMICE_EXECUTOR: 'fake' },
      }),
    );
    expect(short.results['api-token']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('9 characters'),
    });
  });

  it('docker mode with the default relative DB path fails ahead of the daemon', async () => {
    const { results } = await runDoctor(
      fakeHost({
        env: {
          DORMICE_API_TOKEN: TOKEN,
          DORMICE_EXECUTOR: 'docker',
          DORMICE_BASE_IMAGE: IMAGE,
          DORMICE_DATA_DIR: '/var/lib/dormice',
          // DORMICE_DB_PATH unset: the default is relative.
        },
      }),
    );
    expect(results['absolute-paths']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('DORMICE_DB_PATH=data/dormice.db'),
    });
  });

  it("without a base image, image check and probes skip with directions — the base image is the fleet's setting", async () => {
    const { results, failed } = await runDoctor(
      fakeHost({ env: { DORMICE_API_TOKEN: TOKEN } }),
    );
    expect(results['base-image']).toMatchObject({
      status: 'skip',
      detail: expect.stringMatching(/DORMICE_BASE_IMAGE.*fleet's setting/),
    });
    expect(statusOf(results, 'probe-gvisor')).toBe('skip');
    expect(statusOf(results, 'absolute-paths')).toBe('skip');
    expect(statusOf(results, 'registry')).toBe('skip');
    expect(failed).toBe(false);
  });

  it('a missing base image names the pull from the fleet registry when there is one, the build otherwise', async () => {
    const missing = {
      commands: { [`docker image inspect ${IMAGE}`]: boom('No such image') },
    };
    const withRegistry = await runDoctor(fakeHost(missing));
    expect(withRegistry.results['base-image']).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining(`docker pull 10.0.0.5:5000/${IMAGE}`),
    });
    const alone = await runDoctor(
      fakeHost({
        ...missing,
        env: {
          DORMICE_API_TOKEN: TOKEN,
          DORMICE_EXECUTOR: 'docker',
          DORMICE_BASE_IMAGE: IMAGE,
          DORMICE_DB_PATH: '/var/lib/dormice/dormice.db',
        },
      }),
    );
    expect(alone.results['base-image']).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining('images/Dockerfile'),
    });
  });

  it('scarce disk space warns with the measured number', async () => {
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          'df -Pk /var/lib/dormice': ok(
            'Filesystem 1024-blocks Used Available Capacity Mounted on\n' +
              '/dev/vda3 200000000 195000000 5242880 98% /',
          ),
        },
      }),
    );
    expect(results['disk-space']).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('5.0 GiB'),
    });
  });
});

describe('fleet image registry', () => {
  it('reachable over TLS and asking for the credential passes; a missing pinned certificate, a dead address and an unexpected status each fail with their own fix', async () => {
    const healthy = await runDoctor(fakeHost());
    expect(healthy.results.registry).toMatchObject({
      status: 'pass',
      detail: expect.stringContaining('asks for the fleet credential'),
    });
    const unpinned = await runDoctor(
      fakeHost({
        files: { '/etc/docker/certs.d/10.0.0.5:5000/ca.crt': undefined },
      }),
    );
    expect(unpinned.results.registry).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('ca.crt is missing'),
    });
    const dead = await runDoctor(
      fakeHost({
        commands: {
          'curl -sS -o /dev/null -w %{http_code} --cacert /etc/docker/certs.d/10.0.0.5:5000/ca.crt https://10.0.0.5:5000/v2/':
            boom('curl: (7) Failed to connect to 10.0.0.5 port 5000'),
        },
      }),
    );
    expect(dead.results.registry).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('Failed to connect'),
    });
    const odd = await runDoctor(
      fakeHost({
        commands: {
          'curl -sS -o /dev/null -w %{http_code} --cacert /etc/docker/certs.d/10.0.0.5:5000/ca.crt https://10.0.0.5:5000/v2/':
            ok('502'),
        },
      }),
    );
    expect(odd.results.registry).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('answered 502'),
    });
  });
});

describe('container probes', () => {
  it('a real host kernel in the probe means gVisor is not isolating', async () => {
    const { results, failed } = await runDoctor(
      fakeHost({
        commands: {
          [`docker run --rm --runtime=runsc ${IMAGE} uname -r`]: ok(
            '6.8.0-124-generic\n',
          ),
        },
      }),
    );
    expect(failed).toBe(true);
    expect(results['probe-gvisor']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('6.8.0-124-generic'),
    });
  });

  it('LEAK from the metadata probe is a hard failure with the iptables fix', async () => {
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          [`docker run --rm --runtime=runsc ${IMAGE} bash -c timeout 3 bash -c "</dev/tcp/100.100.100.200/80" && echo LEAK || echo BLOCKED`]:
            ok('LEAK\n'),
        },
      }),
    );
    expect(results['probe-metadata']).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining('DOCKER-USER'),
    });
  });

  it('a root image fails the uid probe', async () => {
    const { results } = await runDoctor(
      fakeHost({
        commands: {
          [`docker run --rm --runtime=runsc ${IMAGE} id -u`]: ok('0\n'),
        },
      }),
    );
    expect(results['probe-image-user']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('uid 0'),
    });
  });
});

describe('the ingress check', () => {
  it('skips when the daemon manages no proxy', async () => {
    const ctx = fakeHost({ env: { DORMICE_API_TOKEN: TOKEN } });
    const { results } = await runDoctor(ctx, { quick: true });
    expect(results.ingress).toMatchObject({
      status: 'skip',
      detail: expect.stringContaining('DORMICE_INGRESS_FILE'),
    });
  });

  it('fails when the knob is set but caddy is missing or stopped', async () => {
    const noBinary = await runDoctor(
      fakeHost({ commands: { 'caddy version': boom('not found') } }),
      { quick: true },
    );
    expect(noBinary.results.ingress).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('caddy binary is missing'),
    });

    const stopped = await runDoctor(
      fakeHost({ commands: { 'systemctl is-active caddy': boom('inactive') } }),
      { quick: true },
    );
    expect(stopped.results.ingress).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining('systemctl start caddy'),
    });
  });

  it('warns on a config file Dormice does not own', async () => {
    const { results } = await runDoctor(
      fakeHost({
        files: {
          '/etc/caddy/Caddyfile': 'example.org {\n\trespond "mine"\n}\n',
        },
      }),
      { quick: true },
    );
    expect(results.ingress).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining('not written by Dormice'),
    });
  });

  it('reports every bound domain from the managed file', async () => {
    const { results } = await runDoctor(
      fakeHost({
        files: {
          '/etc/caddy/Caddyfile':
            '# Managed by Dormice — setIngress rewrites this file.\n\nconsole.example.com {\n\treverse_proxy 127.0.0.1:3676\n}\n\napi.example.com {\n\treverse_proxy 127.0.0.1:3676\n}\n\n:80 {\n\treverse_proxy 127.0.0.1:3676\n}\n',
        },
      }),
      { quick: true },
    );
    expect(results.ingress).toMatchObject({
      status: 'pass',
      detail: expect.stringContaining(
        'domains console.example.com, api.example.com',
      ),
    });
  });
});

describe('the S3 archive checks', () => {
  // fakeHost's env override replaces wholesale; this is the healthy host's
  // env WITHOUT the S3 set — the archiver-less operator.
  const NO_S3_ENV = {
    DORMICE_API_TOKEN: TOKEN,
    DORMICE_EXECUTOR: 'docker',
    DORMICE_BASE_IMAGE: IMAGE,
    DORMICE_DB_PATH: '/var/lib/dormice/dormice.db',
    DORMICE_DATA_DIR: '/var/lib/dormice',
  };

  it('skips the seed check without S3 and warns (not fails) on missing zstd', async () => {
    const { results, failed } = await runDoctor(
      fakeHost({
        env: NO_S3_ENV,
        commands: { 'zstd --version': boom('not found') },
      }),
    );
    expect(results['s3-config']).toMatchObject({
      status: 'skip',
      detail: expect.stringContaining('console settings'),
    });
    // No seed means archiving may start later from the console — a missing
    // zstd is a warning to get ready, not a failure.
    expect(results.zstd).toMatchObject({
      status: 'warn',
      fix: 'apt-get install -y zstd',
    });
    expect(failed).toBe(false);
  });

  it('checks zstd even without an S3 seed and passes when present', async () => {
    const { results } = await runDoctor(fakeHost({ env: NO_S3_ENV }));
    expect(results.zstd).toMatchObject({
      status: 'pass',
      detail: expect.stringContaining('zstd'),
    });
  });

  it('fails a partial S3 set, naming the missing variables', async () => {
    const { results } = await runDoctor(
      fakeHost({
        env: {
          ...NO_S3_ENV,
          DORMICE_S3_ENDPOINT: 'http://127.0.0.1:9000',
          DORMICE_S3_BUCKET: 'dormice-archive',
        },
      }),
    );
    expect(results['s3-config']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('DORMICE_S3_ACCESS_KEY_ID'),
    });
  });

  it('passes a full set and checks zstd on the docker executor', async () => {
    // The healthy default host carries the full S3 set and zstd.
    const { results } = await runDoctor(fakeHost());
    expect(results['s3-config']).toMatchObject({ status: 'pass' });
    expect(results.zstd).toMatchObject({
      status: 'pass',
      detail: expect.stringContaining('zstd'),
    });
  });

  it('fails when zstd is missing on a docker host with S3 configured', async () => {
    const { results } = await runDoctor(
      fakeHost({ commands: { 'zstd --version': boom('not found') } }),
    );
    expect(results.zstd).toMatchObject({
      status: 'fail',
      fix: 'apt-get install -y zstd',
    });
  });
});

describe('the read-only mounts check', () => {
  const MOUNTS_FILE = '/etc/dormice/mounts.json';

  it('skips when the file does not exist — none configured is the default install', async () => {
    const { results } = await runDoctor(
      fakeHost({ files: { [MOUNTS_FILE]: undefined } }),
    );
    expect(results['read-only-mounts']).toMatchObject({
      status: 'skip',
      detail: expect.stringContaining('does not exist'),
    });
  });

  it('passes entry by entry when every source resolves to a readable directory', async () => {
    const { results } = await runDoctor(
      fakeHost({
        files: {
          [MOUNTS_FILE]: JSON.stringify([
            { source: '/srv/bundles/math/current', target: '/opt/blocks/math' },
            {
              source: '/srv/bundles/physics/current',
              target: '/opt/blocks/physics',
            },
          ]),
        },
        commands: {
          'realpath -e -- /srv/bundles/math/current': ok(
            '/srv/bundles/math/v1\n',
          ),
          'test -d /srv/bundles/math/v1': ok(''),
          'test -r /srv/bundles/math/v1': ok(''),
          'realpath -e -- /srv/bundles/physics/current': ok(
            '/srv/bundles/physics/v3\n',
          ),
          'test -d /srv/bundles/physics/v3': ok(''),
          'test -r /srv/bundles/physics/v3': ok(''),
        },
      }),
    );
    expect(results['read-only-mounts']).toMatchObject({
      status: 'pass',
      detail: expect.stringContaining('2 mounts resolve and are readable'),
    });
    expect(results['read-only-mounts']?.detail).toContain('/opt/blocks/math');
  });

  it('fails malformed JSON, naming the file', async () => {
    const { results } = await runDoctor(
      fakeHost({ files: { [MOUNTS_FILE]: '[{ "source": ' } }),
    );
    expect(results['read-only-mounts']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('not valid JSON'),
      fix: expect.stringContaining('fix the file'),
    });
  });

  it('fails a source that does not resolve, naming the entry', async () => {
    const { results } = await runDoctor(
      fakeHost({
        files: {
          [MOUNTS_FILE]: JSON.stringify([
            { source: '/srv/bundles/gone/current', target: '/opt/blocks/gone' },
          ]),
        },
        commands: {
          'realpath -e -- /srv/bundles/gone/current': boom(
            'realpath: /srv/bundles/gone/current: No such file or directory',
          ),
        },
      }),
    );
    expect(results['read-only-mounts']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('entry 1'),
    });
    expect(results['read-only-mounts']?.detail).toContain(
      '/srv/bundles/gone/current',
    );
    // The daemon's own refusal is the reason this is a fail, not a warn.
    expect(results['read-only-mounts']?.fix).toContain(
      'refuses every sandbox birth',
    );
  });

  it('fails a source that resolves to a file, not a directory', async () => {
    const { results } = await runDoctor(
      fakeHost({
        files: {
          [MOUNTS_FILE]: JSON.stringify([
            { source: '/srv/bundles/math/current', target: '/opt/blocks/math' },
          ]),
        },
        commands: {
          'realpath -e -- /srv/bundles/math/current': ok(
            '/srv/bundles/math/v1.tgz\n',
          ),
          'test -d /srv/bundles/math/v1.tgz': boom(''),
        },
      }),
    );
    expect(results['read-only-mounts']).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('non-directory'),
    });
  });
});
