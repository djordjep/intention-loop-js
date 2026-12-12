// Throwaway repositories for harness self-tests: the harness is tested on fixtures, never on app/.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig, type HarnessConfig } from './config.ts';

export const BASE_CONFIG = {
  intentionDir: 'intention', bdr: 'BDR.md', adrDir: 'adr', traceDir: '.logs/runs', outDir: '.logs',
  incidentsDir: 'incidents', catalogsDir: 'catalogs',
  layer1: {
    typecheck: null,
    sourceGlobs: ['src/**', 'harness/**'],
    boundaries: [{ from: 'harness/**', disallow: ['src/**'], reason: 'harness stays portable' }],
    unsafePatterns: [{ id: 'no-eval', pattern: '\\beval\\s*\\(', globs: ['src/**/*.ts'], message: 'no eval' }],
    secretScan: { exclude: [] },
    css: { globs: ['src/**/*.css'] },
    provenance: { globs: ['tests/regression/**/*.ts'] },
    baseline: 'layer1-baseline.json',
  },
  runtime: {
    start: null, env: {}, baseUrl: 'http://127.0.0.1:1', health: '/healthz', vars: {}, browserUi: false, viewports: [],
    scenarios: ['catalogs/*/*.ts'],
    budgets: {
      max_sql_per_request: 8, max_request_ms: 1500, max_http_5xx: 0, max_errors: 0, max_attempts_per_job: 3,
      max_holders_per_lease_epoch: 1, max_blind_retries_after_timeout: 0, max_open_jobs_per_entity: 1, max_console_errors: 0, max_long_task_ms: 250, max_overflow_nodes: 0,
      max_clipped_nodes: 0, max_overlapping_targets: 0,
    },
  },
  review: {
    sliceGlobs: ['src/**/*.ts'], testFor: { from: 'src/(.+)\\.ts$', to: 'tests/$1.test.ts' },
    wiringGlobs: ['src/**/*.ts', 'src/**/*.sql'], maxLeaves: 4, maxRounds: 3, highRiskGlobs: ['src/pay*.ts'],
  },
};

export const BDR = `# BDR\n\n## Current\n\n- BDR-001 | 2026-01-01 | constraint | Tenants never see each other's data. | from: test\n\n## Open\n\n## Superseded\n\n- BDR-000 -> superseded by BDR-001 | 2026-01-01 | old. | from: test\n`;
export const INTENTION_HTML = `<!doctype html><title>001 Pay</title><main>
<p data-status="merged">Status: merged</p>
<section id="goals"><p>Retry payments.</p></section>
<section id="non-goals"><p>No refunds.</p></section>
<section id="constraints"><p data-bdr="BDR-001">Tenant scoped.</p></section>
<section id="journeys"><article data-journey="J1"><h3>Retry once</h3><p>Click retry.</p></article></section>
</main>`;

export function fixtureRepo(files: Record<string, string>, config: Record<string, unknown> = BASE_CONFIG): HarnessConfig {
  const root = mkdtempSync(join(tmpdir(), 'harness-fixture-'));
  const all = { 'intention-loop.config.json': JSON.stringify(config, null, 2), ...files };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return loadConfig(root);
}
