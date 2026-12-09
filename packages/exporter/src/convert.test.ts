import { describe, expect, it } from 'vitest';
import { renderExposition, type Snapshot } from './convert';
import { expositionViolations } from './test-support/expositionCheck';
import {
  SAMPLE_FLEET,
  SAMPLE_HOST_A02,
  SAMPLE_HOST_CW,
} from './test-support/mockGateway';

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    fleet: {
      ok: true,
      metrics: structuredClone(SAMPLE_FLEET),
      error: null,
    },
    nodeList: { ok: true, error: null },
    nodes: [
      {
        nodeId: 'a02',
        asked: true,
        metrics: structuredClone(SAMPLE_HOST_A02),
        error: null,
      },
      {
        nodeId: 'cw',
        asked: true,
        metrics: structuredClone(SAMPLE_HOST_CW),
        error: null,
      },
    ],
    startedAtEpochSeconds: 1_764_300_000,
    durationSeconds: 0.184,
    ...overrides,
  };
}

describe('renderExposition', () => {
  it('renders a green scrape: exporter self, fleet census, both hosts', () => {
    const text = renderExposition(snapshot());
    expect(expositionViolations(text)).toEqual([]);
    expect(text).toContain('# TYPE dormice_fleet_sandboxes gauge');
    expect(text).toContain('dormice_fleet_nodes{kind="total"} 3');
    expect(text).toContain('dormice_fleet_nodes{kind="reachable"} 2');
    expect(text).toContain('dormice_fleet_nodes{kind="reported"} 2');
    expect(text).toContain('dormice_fleet_sandboxes{state="active"} 3');
    expect(text).toContain('dormice_fleet_sandboxes{state="frozen"} 2');
    expect(text).toContain('dormice_fleet_sandboxes{state="stopped"} 1');
    expect(text).toContain('dormice_fleet_sandboxes{state="archived"} 1');
    expect(text).toContain('dormice_fleet_sandboxes{state="restoring"} 0');
    expect(text).toContain('dormice_fleet_sandboxes_total 7');
    expect(text).toContain('dormice_fleet_sandbox_disks 7');
    expect(text).toContain(
      'dormice_fleet_sandbox_disk_nominal_bytes 700000000000',
    );
    expect(text).toContain(
      'dormice_fleet_sandbox_disk_actual_bytes 210000000000',
    );
    expect(text).toContain('dormice_exporter_up{component="fleet"} 1');
    expect(text).toContain('dormice_exporter_up{component="nodes"} 1');
    expect(text).toContain(
      'dormice_exporter_up{component="host",node="a02"} 1',
    );
    expect(text).toContain('dormice_exporter_up{component="host",node="cw"} 1');
    expect(text).toContain(
      'dormice_exporter_last_scrape_timestamp_seconds 1764300000',
    );
    expect(text).toContain('dormice_exporter_scrape_duration_seconds 0.184');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('renders one host machine whole: cpu, memory, swap, data disk with its path', () => {
    const text = renderExposition(snapshot());
    expect(text).toContain('dormice_host_cpu_count{node="a02"} 32');
    expect(text).toContain('dormice_host_cpu_used_percent{node="a02"} 12.5');
    expect(text).toContain(
      'dormice_host_mem_total_bytes{node="a02"} 256000000000',
    );
    expect(text).toContain(
      'dormice_host_mem_available_bytes{node="a02"} 128000000000',
    );
    expect(text).toContain(
      'dormice_host_swap_total_bytes{node="a02"} 68000000000',
    );
    expect(text).toContain(
      'dormice_host_swap_used_bytes{node="a02"} 4000000000',
    );
    expect(text).toContain(
      'dormice_host_data_disk_bytes{node="a02",path="/opt/dormice",kind="total"} 4000000000000',
    );
    expect(text).toContain(
      'dormice_host_data_disk_bytes{node="a02",path="/opt/dormice",kind="used"} 900000000000',
    );
    expect(text).toContain(
      'dormice_host_data_disk_bytes{node="a02",path="/opt/dormice",kind="available"} 3100000000000',
    );
    expect(text).toContain(
      'dormice_node_sandboxes{node="a02",state="active"} 2',
    );
    expect(text).toContain('dormice_node_sandboxes_total{node="a02"} 4');
    expect(text).toContain('dormice_node_sandbox_disks{node="a02"} 4');
  });

  it('leaves honest nulls out instead of writing zeros: cw has no cpu delta, swap or data disk', () => {
    const text = renderExposition(snapshot());
    expect(text).not.toContain('dormice_host_cpu_used_percent{node="cw"}');
    expect(text).not.toContain('dormice_host_swap_total_bytes{node="cw"}');
    expect(text).not.toContain('dormice_host_swap_used_bytes{node="cw"}');
    expect(text).not.toContain('dormice_host_data_disk_bytes{node="cw"');
    // The readings cw does have are still there.
    expect(text).toContain('dormice_host_cpu_count{node="cw"} 8');
    expect(text).toContain(
      'dormice_host_mem_total_bytes{node="cw"} 16000000000',
    );
    expect(text).toContain('dormice_node_sandboxes_total{node="cw"} 0');
  });

  it('a failed fleet census earns up=0 and no fleet families, not invented numbers', () => {
    const text = renderExposition(
      snapshot({
        fleet: { ok: false, metrics: null, error: 'http-status: HTTP 401' },
      }),
    );
    expect(expositionViolations(text)).toEqual([]);
    expect(text).toContain('dormice_exporter_up{component="fleet"} 0');
    expect(text).not.toContain('dormice_fleet_sandboxes{state=');
    expect(text).not.toContain('# TYPE dormice_fleet_sandboxes gauge');
    // A failed gateway-level ask does not take the hosts down with it.
    expect(text).toContain('dormice_host_cpu_count{node="a02"} 32');
    expect(text).toContain(
      'dormice_exporter_up{component="host",node="a02"} 1',
    );
  });

  it('a failed node earns up=0 and no host families for that node alone', () => {
    const text = renderExposition(
      snapshot({
        nodes: [
          {
            nodeId: 'a02',
            asked: true,
            metrics: null,
            error: 'http-status: HTTP 502',
          },
          { nodeId: 'cw', asked: false, metrics: null, error: 'skipped' },
        ],
      }),
    );
    expect(expositionViolations(text)).toEqual([]);
    expect(text).toContain(
      'dormice_exporter_up{component="host",node="a02"} 0',
    );
    expect(text).toContain('dormice_exporter_up{component="host",node="cw"} 0');
    expect(text).not.toContain('dormice_host_cpu_count{node="a02"}');
    expect(text).toContain('dormice_fleet_sandboxes{state="active"} 3');
  });

  it('escapes label values per the text format (quote, backslash, newline)', () => {
    const nodeId = 'a"b\\c\nd';
    const text = renderExposition(
      snapshot({
        nodes: [{ nodeId, asked: false, metrics: null, error: 'skipped' }],
      }),
    );
    // a"b\c⏎d → node="a\"b\\c\\nd"
    expect(text).toContain(
      'dormice_exporter_up{component="host",node="a\\"b\\\\c\\nd"} 0',
    );
    expect(expositionViolations(text)).toEqual([]);
  });

  it('declares each family exactly once even with several samples in it', () => {
    const text = renderExposition(snapshot());
    const typeLines = text
      .split('\n')
      .filter((line) => line.startsWith('# TYPE dormice_fleet_sandboxes '));
    expect(typeLines).toHaveLength(1);
    const helpLines = text
      .split('\n')
      .filter((line) => line.startsWith('# HELP dormice_fleet_sandboxes '));
    expect(helpLines).toHaveLength(1);
  });
});
