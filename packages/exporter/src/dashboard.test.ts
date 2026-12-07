import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderExposition } from './convert';
import {
  lifecycleSnapshot,
  sampleLifecycle,
} from './test-support/lifecycleFixture';

// Dormice#25: the unified lifecycle dashboard lives in the repo
// (deploy/observability/dashboards) and queries what this exporter
// writes — so the two are checked together: every metric a panel asks
// for must be a series this exporter actually renders, and the layout
// keeps its four rows with the datasource left as the ${DS_VM} variable
// for the obs side to bind.

const DASHBOARD_PATH = fileURLToPath(
  new URL(
    '../../../deploy/observability/dashboards/dormice-lifecycle.json',
    import.meta.url,
  ),
);

/** Grafana's datasource-variable reference, spelled literally (not a JS template). */
const DS_VM_REF = ['$', '{DS_VM}'].join('');

interface Panel {
  type: string;
  title: string;
  datasource?: { type: string; uid: string };
  targets?: Array<{ expr: string; datasource?: { uid: string } }>;
}

interface Dashboard {
  uid: string;
  panels: Panel[];
  templating: {
    list: Array<{
      name: string;
      type: string;
      query?: unknown;
      datasource?: { uid: string };
    }>;
  };
}

function loadDashboard(): Dashboard {
  return JSON.parse(readFileSync(DASHBOARD_PATH, 'utf8')) as Dashboard;
}

/** The series names this exporter writes, from a scrape where every family is present. */
function exportedSeriesNames(): Set<string> {
  const text = renderExposition(lifecycleSnapshot(sampleLifecycle()));
  const names = new Set<string>();
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const match = /^[a-zA-Z_:][a-zA-Z0-9_:]*/.exec(line);
    if (match) names.add(match[0]);
  }
  return names;
}

function metricNamesIn(expr: string): string[] {
  return [...expr.matchAll(/\bdormice_[a-z0-9_]+/g)].map((m) => m[0]);
}

describe('deploy/observability/dashboards/dormice-lifecycle.json', () => {
  it('keeps the four-row layout, each row with at least one panel', () => {
    const { panels } = loadDashboard();
    const rows = panels
      .map((panel, index) => ({ panel, index }))
      .filter(({ panel }) => panel.type === 'row');
    expect(rows.map(({ panel }) => panel.title.slice(0, 1))).toEqual([
      '①',
      '②',
      '③',
      '④',
    ]);
    rows.forEach(({ index }, i) => {
      const end = rows[i + 1]?.index ?? panels.length;
      expect(end - index - 1).toBeGreaterThan(0);
    });
  });

  it('binds every panel and query to the DS_VM datasource variable', () => {
    const { panels, templating } = loadDashboard();
    const dsVar = templating.list.find((v) => v.name === 'DS_VM');
    expect(dsVar?.type).toBe('datasource');
    for (const panel of panels.filter((p) => p.type !== 'row')) {
      expect(panel.datasource?.uid, panel.title).toBe(DS_VM_REF);
      for (const target of panel.targets ?? []) {
        expect(target.datasource?.uid, panel.title).toBe(DS_VM_REF);
      }
    }
  });

  it('queries only series this exporter renders', () => {
    const exported = exportedSeriesNames();
    const { panels, templating } = loadDashboard();
    const asked = new Set<string>();
    for (const panel of panels) {
      for (const target of panel.targets ?? []) {
        expect(target.expr.trim(), panel.title).not.toBe('');
        for (const name of metricNamesIn(target.expr)) asked.add(name);
      }
    }
    for (const variable of templating.list) {
      for (const name of metricNamesIn(JSON.stringify(variable.query ?? ''))) {
        asked.add(name);
      }
    }
    // Every row's lifecycle family is actually used.
    for (const name of [
      'dormice_lifecycle_duration_seconds_bucket',
      'dormice_lifecycle_errors_total',
      'dormice_lifecycle_transitions_total',
      'dormice_prewarm_cooling_window_seconds',
    ]) {
      expect(asked.has(name), name).toBe(true);
    }
    const unknown = [...asked].filter((name) => !exported.has(name));
    expect(unknown).toEqual([]);
  });
});
