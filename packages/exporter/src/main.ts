import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { type CollectOptions, collectSnapshot } from './collect';
import { renderExposition } from './convert';

export interface ExporterConfig extends CollectOptions {
  /** Where the exposition lands; null means stdout (the data stream). */
  outputFile: string | null;
}

/**
 * Env is the whole configuration, read straight off the names the
 * gateway itself already answers to (DORMICE_GATEWAY_URL honors the
 * port behind DORMICE_GATEWAY_PORT in gateway.env; the token is the
 * same DORMICE_API_TOKEN). One env file, one truth: a token rotation
 * or port change needs no exporter-side edit.
 */
export function loadConfig(env: NodeJS.ProcessEnv): ExporterConfig {
  const token = env.DORMICE_API_TOKEN;
  if (token === undefined || token === '') {
    throw new Error(
      'DORMICE_API_TOKEN is not set — the exporter authenticates like any API caller; run it with the gateway env file (EnvironmentFile=/etc/dormice/gateway.env)',
    );
  }
  const timeoutSeconds = Number(env.DORMICE_EXPORTER_TIMEOUT_SECONDS ?? '10');
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new Error(
      `DORMICE_EXPORTER_TIMEOUT_SECONDS must be a positive number of seconds, got: ${env.DORMICE_EXPORTER_TIMEOUT_SECONDS}`,
    );
  }
  return {
    baseUrl: env.DORMICE_GATEWAY_URL ?? 'http://127.0.0.1:3677',
    token,
    outputFile: env.DORMICE_EXPORTER_OUTPUT_FILE ?? null,
    timeoutMs: timeoutSeconds * 1000,
  };
}

export interface RunResult {
  /**
   * 0 when both gateway-level asks answered (fleet census and node
   * roster): whatever ailed a single node is marked in the file's own
   * up=0. 1 when a gateway-level ask failed — the run's product is a
   * health file with no fleet data in it, and systemd's failed state
   * should say so beside the journal.
   */
  exitCode: 0 | 1;
  exposition: string;
  summary: string;
}

export async function runExport(config: ExporterConfig): Promise<RunResult> {
  const snapshot = await collectSnapshot(config);
  const exposition = renderExposition(snapshot);
  const hostOk = snapshot.nodes.filter((node) => node.metrics !== null).length;
  const summary = [
    'dormice-metrics-exporter:',
    `fleet ${snapshot.fleet.ok ? 'ok' : `failed (${snapshot.fleet.error})`}`,
    `nodes ${snapshot.nodeList.ok ? 'ok' : `failed (${snapshot.nodeList.error})`}`,
    `host ${hostOk}/${snapshot.nodes.length} ok`,
    `${exposition.length} bytes`,
    `exit ${snapshot.fleet.ok && snapshot.nodeList.ok ? 0 : 1}`,
  ].join(' | ');
  return {
    exitCode: snapshot.fleet.ok && snapshot.nodeList.ok ? 0 : 1,
    exposition,
    summary,
  };
}

/**
 * The one-shot body: scrape, render, land the text. The exposition is
 * the program's data output (stdout, or the file vmagent's scrape door
 * reads); everything an operator needs in journald — one line per run,
 * pass or fail — goes to stderr and stays off the data stream.
 */
export async function main(
  env: NodeJS.ProcessEnv,
  stderr: (line: string) => void,
  stdout: (text: string) => void,
): Promise<0 | 1> {
  let config: ExporterConfig;
  try {
    config = loadConfig(env);
  } catch (cause) {
    stderr(`dormice-metrics-exporter: configuration error: ${String(cause)}`);
    return 1;
  }
  try {
    const { exitCode, exposition, summary } = await runExport(config);
    if (config.outputFile === null) {
      stdout(exposition);
    } else {
      await writeFile(config.outputFile, exposition);
    }
    stderr(summary);
    return exitCode;
  } catch (cause) {
    stderr(`dormice-metrics-exporter: run failed: ${String(cause)}`);
    return 1;
  }
}

/* Run only when invoked as the program, not when a test imports this file. */
const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main(
    process.env,
    (line) => process.stderr.write(`${line}\n`),
    (text) => process.stdout.write(text),
  ).then((code) => {
    process.exitCode = code;
  });
}
