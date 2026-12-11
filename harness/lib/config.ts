// The harness knows a repository only through intention-loop.config.json.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface Budgets {
  max_sql_per_request: number;
  max_request_ms: number;
  max_http_5xx: number;
  max_errors: number;
  max_attempts_per_job: number;
  max_open_jobs_per_entity: number;
  max_console_errors: number;
  max_long_task_ms: number;
  max_overflow_nodes: number;
  max_clipped_nodes: number;
  max_overlapping_targets: number;
}

export interface Boundary { from: string; disallow: string[]; reason: string }
export interface PatternRule { id: string; pattern: string; flags?: string; globs: string[]; message: string }

export interface HarnessConfig {
  root: string;
  intentionDir: string;
  bdr: string;
  adrDir: string;
  traceDir: string;
  outDir: string;
  incidentsDir: string;
  catalogsDir: string;
  layer1: {
    typecheck: string[] | null;
    sourceGlobs: string[];
    boundaries: Boundary[];
    unsafePatterns: PatternRule[];
    secretScan: { exclude: string[] };
    css: { globs: string[] };
    provenance: { globs: string[] };
    baseline: string;
  };
  runtime: {
    start: string[] | null;
    env: Record<string, string>;
    baseUrl: string;
    health: string;
    vars: Record<string, string>;
    browserUi: boolean;
    viewports: Array<{ width: number; height: number }>;
    scenarios: string[];
    budgets: Budgets;
  };
  review: {
    sliceGlobs: string[];
    testFor: { from: string; to: string };
    wiringGlobs: string[];
    maxLeaves: number;
    maxRounds: number;
    highRiskGlobs: string[];
  };
}

export function loadConfig(root = process.cwd(), file = process.env.INTENTION_LOOP_CONFIG ?? 'intention-loop.config.json'): HarnessConfig {
  const abs = resolve(root, file);
  if (!existsSync(abs)) throw new Error(`harness config not found: ${abs}`);
  const raw = JSON.parse(readFileSync(abs, 'utf8')) as Omit<HarnessConfig, 'root'>;
  return { ...raw, root: resolve(root) };
}

export function outPath(cfg: HarnessConfig, ...parts: string[]): string {
  return join(cfg.root, cfg.outDir, ...parts);
}
