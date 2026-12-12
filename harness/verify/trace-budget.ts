// Deterministic Layer-4 trace budgets over .logs/runs/<correlation_id>.jsonl.
// Usage: node harness/verify/trace-budget.ts <file.jsonl>...
// Scenario-declared budget overrides recorded in .logs/verify/runtime.json are honoured per trace.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Budgets } from '../lib/config.ts';
import { loadConfig } from '../lib/config.ts';
import { readJsonl } from '../lib/files.ts';
import type { Span } from '../logger/index.ts';

export interface BudgetViolation { rule: string; message: string; correlation_id?: string; detail?: Record<string, unknown> }

const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));

export function checkBudgets(spans: Span[], b: Budgets): BudgetViolation[] {
  const out: BudgetViolation[] = [];
  const cid = spans[0]?.correlation_id;
  const add = (rule: string, message: string, detail?: Record<string, unknown>): void => { out.push({ rule, message, correlation_id: cid, detail }); };

  const perRequest = new Map<string, { route: string; sql: number }>();
  const routes = new Map<string, string>();
  for (const s of spans) {
    const rid = s.meta?.request_id as string | undefined;
    if (rid && s.kind === 'request_in') routes.set(rid, s.name);
    if (rid && s.kind === 'sql_query') {
      const entry = perRequest.get(rid) ?? { route: '', sql: 0 };
      entry.sql++;
      perRequest.set(rid, entry);
    }
  }
  for (const [rid, { sql }] of perRequest) {
    if (sql > b.max_sql_per_request) {
      add('sql-per-request', `${routes.get(rid) ?? rid} ran ${sql} SQL queries (budget ${b.max_sql_per_request}) — likely N+1`, { request_id: rid, sql });
    }
  }

  const httpOut = spans.filter((s) => s.kind === 'request_out' && s.source === 'http');
  for (const s of httpOut) {
    if (num(s.duration_ms) > b.max_request_ms) add('request-duration', `${s.name} took ${s.duration_ms}ms (budget ${b.max_request_ms}ms)`);
  }
  const server5xx = httpOut.filter((s) => num(s.status) >= 500);
  if (server5xx.length > b.max_http_5xx) add('http-5xx', `${server5xx.length} server error response(s): ${server5xx.map((s) => s.name).join(', ')}`);

  const errors = spans.filter((s) => s.kind === 'error' && s.source !== 'browser');
  if (errors.length > b.max_errors) add('server-errors', `${errors.length} error span(s): ${errors.map((s) => s.name).join(', ')}`);

  const jobKey = (s: Span): string => String(s.run?.job?.id ?? s.meta?.job_id ?? s.meta?.entity ?? '?');
  for (const s of spans.filter((x) => x.kind === 'job_attempt')) {
    if (num(s.meta?.attempt) > b.max_attempts_per_job) {
      add('attempts-per-job', `${s.meta?.entity} reached attempt ${s.meta?.attempt} (budget ${b.max_attempts_per_job})`);
    }
  }
  // Pre-call counting: a 'started' span is written before the upstream call, so crash-interrupted attempts count too.
  const started = new Map<string, { n: number; entity: unknown }>();
  for (const s of spans) {
    if (s.kind !== 'job_attempt' || s.status !== 'started') continue;
    const e = started.get(jobKey(s)) ?? { n: 0, entity: s.meta?.entity };
    e.n++;
    started.set(jobKey(s), e);
  }
  for (const [job, { n, entity }] of started) {
    if (n > b.max_attempts_per_job) add('attempts-per-job', `job ${job} (${entity}) started ${n} upstream attempts (budget ${b.max_attempts_per_job})`, { job_id: job, started: n });
  }

  // One lease holder per (job, epoch): attempts recorded under one epoch must come from a single process instance.
  const holders = new Map<string, Set<string>>();
  for (const s of spans) {
    const job = s.run?.job;
    const instance = s.run?.process.instance_id;
    if (s.kind !== 'job_attempt' || !job || job.lease_epoch === undefined || !instance) continue;
    const key = `job ${job.id} epoch ${job.lease_epoch}`;
    holders.set(key, (holders.get(key) ?? new Set()).add(instance));
  }
  for (const [key, set] of holders) {
    if (set.size > b.max_holders_per_lease_epoch) add('one-holder-per-lease-epoch', `${key} has ${set.size} holders (${[...set].join(', ')}); budget ${b.max_holders_per_lease_epoch}`, { holders: [...set] });
  }

  const ordered = [...spans].sort((x, y) => x.ts.localeCompare(y.ts));

  // An unknown outcome (timeout, network, interrupted) must be followed by a lookup before the next upstream call.
  const UNKNOWN = new Set(['timeout', 'network', 'interrupted']);
  const unknown = new Map<string, string>();
  const blind = new Map<string, number>();
  for (const s of ordered) {
    const entity = s.meta?.entity as string | undefined;
    if (!entity) continue;
    const lookup = s.source === 'external' && s.kind === 'request_out' && /^GET\b/.test(s.name);
    const call = (s.source === 'external' && s.kind === 'request_out' && /^POST\b/.test(s.name)) || (s.kind === 'job_attempt' && s.status === 'started');
    if (s.kind === 'job_attempt' && UNKNOWN.has(String(s.status))) unknown.set(entity, String(s.status));
    else if (lookup) unknown.delete(entity);
    else if (call && unknown.has(entity)) {
      blind.set(entity, (blind.get(entity) ?? 0) + 1);
      unknown.delete(entity);
    }
  }
  for (const [entity, n] of blind) {
    if (n > b.max_blind_retries_after_timeout) add('no-blind-retry-after-timeout', `${entity} called upstream again ${n} time(s) after an unknown outcome without a lookup first (budget ${b.max_blind_retries_after_timeout})`, { entity });
  }

  // INC-001: at most N open (enqueued, not yet final) jobs per entity at any point in the trace.
  const open = new Map<string, number>();
  const reported = new Set<string>();
  for (const s of ordered) {
    const entity = s.meta?.entity as string | undefined;
    if (!entity) continue;
    if (s.kind === 'job_enqueue') open.set(entity, (open.get(entity) ?? 0) + 1);
    if (s.kind === 'job_attempt' && s.meta?.final === true) open.set(entity, Math.max(0, (open.get(entity) ?? 0) - 1));
    if ((open.get(entity) ?? 0) > b.max_open_jobs_per_entity && !reported.has(entity)) {
      reported.add(entity);
      add('open-jobs-per-entity', `${entity} had ${open.get(entity)} concurrent retry jobs (budget ${b.max_open_jobs_per_entity}) — duplicate charge risk`, { entity });
    }
  }

  const consoleErrors = spans.filter((s) => s.kind === 'console_error');
  if (consoleErrors.length > b.max_console_errors) add('console-errors', `${consoleErrors.length} browser console error(s): ${consoleErrors.map((s) => s.name).slice(0, 3).join(' | ')}`);

  for (const s of spans.filter((x) => x.kind === 'js_profile')) {
    if (num(s.meta?.max_long_task_ms) > b.max_long_task_ms) add('long-task', `main-thread long task ${s.meta?.max_long_task_ms}ms at ${s.name} (budget ${b.max_long_task_ms}ms)`);
  }
  for (const s of spans.filter((x) => x.kind === 'dom_geometry')) {
    const m = s.meta ?? {};
    if (num(m.overflow_nodes) > b.max_overflow_nodes || m.doc_overflow === true) add('dom-overflow', `${s.name}: ${m.overflow_nodes} node(s) overflow the viewport`, { samples: m.samples });
    if (num(m.clipped_nodes) > b.max_clipped_nodes) add('dom-clipped', `${s.name}: ${m.clipped_nodes} clipped text container(s)`, { samples: m.samples });
    if (num(m.overlapping_targets) > b.max_overlapping_targets) add('dom-overlap', `${s.name}: ${m.overlapping_targets} overlapping interactive target pair(s)`, { samples: m.samples });
  }
  return out;
}

/** HTTP status counts: responses the app served (source http) vs calls it made upstream. */
export function statusCounts(spans: Span[]): { http: Record<number, number>; upstream: Record<number, number> } {
  const out = { http: {} as Record<number, number>, upstream: {} as Record<number, number> };
  for (const s of spans) {
    if (s.kind !== 'request_out' || typeof s.status !== 'number') continue;
    const bucket = s.source === 'http' ? out.http : out.upstream;
    bucket[s.status] = (bucket[s.status] ?? 0) + 1;
  }
  return out;
}

export function checkNoSecrets(rawTrace: string, secrets: string[]): string[] {
  return secrets.filter((s) => s.length >= 8 && rawTrace.includes(s)).map((s) => `${s.slice(0, 4)}…`);
}

if (import.meta.main) {
  const cfg = loadConfig();
  const summary = join(cfg.root, cfg.outDir, 'verify', 'runtime.json');
  const overrides = new Map<string, Partial<Budgets>>();
  if (existsSync(summary)) {
    const s = JSON.parse(readFileSync(summary, 'utf8')) as { scenarios: Array<{ trace_file: string; budget_overrides?: Partial<Budgets> }> };
    for (const sc of s.scenarios) if (sc.budget_overrides) overrides.set(resolve(cfg.root, sc.trace_file), sc.budget_overrides);
  }
  let bad = 0;
  for (const file of process.argv.slice(2)) {
    const violations = checkBudgets(readJsonl(file).lines as Span[], { ...cfg.runtime.budgets, ...overrides.get(resolve(file)) });
    if (violations.length) bad++;
    console.log(`${violations.length ? 'FAIL' : 'PASS'} ${file}`);
    for (const v of violations) console.log(`  ✗ [${v.rule}] ${v.message}`);
  }
  process.exit(bad ? 1 : 0);
}
