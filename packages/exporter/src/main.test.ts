import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type ExporterConfig, loadConfig, main, runExport } from './main';
import { expositionViolations } from './test-support/expositionCheck';
import {
  type MockGateway,
  SAMPLE_FLEET,
  SAMPLE_HOST_A02,
  sampleNodes,
  startMockGateway,
} from './test-support/mockGateway';

const TOKEN = 't'.repeat(32);

function env(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    DORMICE_API_TOKEN: TOKEN,
    ...overrides,
  };
}

describe('loadConfig', () => {
  it('defaults to the gateway this machine runs: loopback, its default port, a 10s timeout', () => {
    const config = loadConfig(env());
    expect(config.baseUrl).toBe('http://127.0.0.1:3677');
    expect(config.timeoutMs).toBe(10_000);
    expect(config.outputFile).toBeNull();
    expect(config.token).toBe(TOKEN);
  });

  it('reads the same env names the gateway.env already carries', () => {
    const config = loadConfig(
      env({
        DORMICE_GATEWAY_URL: 'http://127.0.0.1:18477',
        DORMICE_EXPORTER_OUTPUT_FILE: '/var/lib/dormice-metrics/metrics.prom',
        DORMICE_EXPORTER_TIMEOUT_SECONDS: '5',
      }),
    );
    expect(config.baseUrl).toBe('http://127.0.0.1:18477');
    expect(config.outputFile).toBe('/var/lib/dormice-metrics/metrics.prom');
    expect(config.timeoutMs).toBe(5_000);
  });

  it('refuses to run without a token, and says where it should have come from', () => {
    expect(() => loadConfig({})).toThrow(/gateway\.env/);
    expect(() => loadConfig({ DORMICE_API_TOKEN: '' })).toThrow(/gateway\.env/);
  });

  it('refuses a nonsense timeout', () => {
    expect(() =>
      loadConfig(env({ DORMICE_EXPORTER_TIMEOUT_SECONDS: 'no' })),
    ).toThrow(/positive/);
    expect(() =>
      loadConfig(env({ DORMICE_EXPORTER_TIMEOUT_SECONDS: '0' })),
    ).toThrow(/positive/);
  });
});

describe('runExport', () => {
  let gateway: MockGateway | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
    if (scratch !== undefined) {
      await rm(scratch, { recursive: true, force: true });
      scratch = undefined;
    }
  });

  const greenConfig = (url: string): ExporterConfig => ({
    baseUrl: url,
    token: TOKEN,
    timeoutMs: 2_000,
    outputFile: null,
  });

  it('a green run lands the exposition in the file, exits 0, and summarizes on stderr', async () => {
    gateway = await startMockGateway({
      fleet: { status: 200, body: SAMPLE_FLEET },
      nodes: { status: 200, body: sampleNodes() },
      hostByNode: { a02: { status: 200, body: SAMPLE_HOST_A02 } },
    });
    scratch = await mkdtemp(join(tmpdir(), 'dormice-exporter-test-'));
    const outputFile = join(scratch, 'metrics.prom');
    const stderrLines: string[] = [];
    // main reads its configuration from the env, exactly as the unit fires it.
    const exitCode = await main(
      env({
        DORMICE_GATEWAY_URL: gateway.url,
        DORMICE_EXPORTER_OUTPUT_FILE: outputFile,
      }),
      (line) => stderrLines.push(line),
      () => {
        throw new Error(
          'stdout is data, not logs — a file run writes nothing there',
        );
      },
    );
    expect(exitCode).toBe(0);
    const text = await readFile(outputFile, 'utf8');
    expect(expositionViolations(text)).toEqual([]);
    expect(text).toContain('dormice_fleet_sandboxes{state="active"} 3');
    expect(text).toContain('dormice_host_cpu_count{node="a02"} 32');
    expect(stderrLines).toHaveLength(1);
    expect(stderrLines[0]).toContain('fleet ok');
    expect(stderrLines[0]).toContain('host 1/2 ok');
  });

  it('without an output file the exposition is the stdout stream', async () => {
    gateway = await startMockGateway({
      fleet: { status: 200, body: SAMPLE_FLEET },
      nodes: { status: 200, body: sampleNodes() },
      hostByNode: { a02: { status: 200, body: SAMPLE_HOST_A02 } },
    });
    let stdoutText = '';
    const exitCode = await main(
      env({ DORMICE_GATEWAY_URL: gateway.url }),
      () => {},
      (text) => {
        stdoutText += text;
      },
    );
    expect(exitCode).toBe(0);
    expect(expositionViolations(stdoutText)).toEqual([]);
    expect(stdoutText).toContain('# TYPE dormice_fleet_sandboxes gauge');
  });

  it('a dead gateway exits 1 and the file still lands: self-health only, an honest up=0', async () => {
    scratch = await mkdtemp(join(tmpdir(), 'dormice-exporter-test-'));
    const outputFile = join(scratch, 'metrics.prom');
    const stderrLines: string[] = [];
    const exitCode = await main(
      env({
        DORMICE_GATEWAY_URL: 'http://127.0.0.1:1',
        DORMICE_EXPORTER_OUTPUT_FILE: outputFile,
        DORMICE_EXPORTER_TIMEOUT_SECONDS: '1',
      }),
      (line) => stderrLines.push(line),
      () => {},
    );
    expect(exitCode).toBe(1);
    const text = await readFile(outputFile, 'utf8');
    expect(expositionViolations(text)).toEqual([]);
    expect(text).toContain('dormice_exporter_up{component="fleet"} 0');
    expect(text).toContain('dormice_exporter_up{component="nodes"} 0');
    expect(text).not.toContain('dormice_fleet_sandboxes');
    expect(stderrLines.join('\n')).toContain('failed');
  });

  it('a missing token is a configuration error, not a scrape', async () => {
    const stderrLines: string[] = [];
    const exitCode = await main(
      { DORMICE_API_TOKEN: undefined },
      (line) => stderrLines.push(line),
      () => {},
    );
    expect(exitCode).toBe(1);
    expect(stderrLines.join('\n')).toContain('configuration error');
  });

  it('the configured timeout bounds each ask, so a hung gateway cannot stall the timer', async () => {
    gateway = await startMockGateway({ hangMs: 5_000 });
    const startedAt = Date.now();
    const exitCode = await main(
      env({
        DORMICE_GATEWAY_URL: gateway.url,
        DORMICE_EXPORTER_TIMEOUT_SECONDS: '0.2',
      }),
      () => {},
      () => {},
    );
    const elapsed = Date.now() - startedAt;
    expect(exitCode).toBe(1);
    expect(elapsed).toBeLessThan(2_000);
  });

  it('runExport itself reports the exit semantics: fleet green but roster down is still a 1', async () => {
    gateway = await startMockGateway({
      fleet: { status: 200, body: SAMPLE_FLEET },
      nodes: { status: 503, body: { message: 'restarting' } },
    });
    const result = await runExport(greenConfig(gateway.url));
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain('nodes failed');
    expect(result.exposition).toContain(
      'dormice_fleet_sandboxes{state="active"} 3',
    );
  });
});
