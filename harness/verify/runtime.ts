// Layer-4/5 runtime runner: boots the real stack, replays every intention journey
// plus the active purpose-scoped catalogs, and judges each scenario by its
// correlation trace (schema + budgets + secrets) and browser geometry/CDP spans.
// Usage: node harness/verify/runtime.ts [--only <id-prefix>[,<id-prefix>]] [--list]
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserContext, CDPSession, Page } from 'playwright';
import { loadConfig, outPath, type Budgets, type HarnessConfig } from '../lib/config.ts';
import { glob, readJsonl } from '../lib/files.ts';
import { loadIntentions, type Journey } from '../lib/intention.ts';
import { validator, TRACE_SPAN_SCHEMA } from '../lib/schema.ts';
import { commitOf, configureTrace, writeSpan, type Span } from '../logger/index.ts';
import { attachCdp, cdpMetrics, LONG_TASK_INIT, measureGeometry, openBrowser, type BrowserHandle } from './browser.ts';
import { checkBudgets, checkNoSecrets, statusCounts, type BudgetViolation } from './trace-budget.ts';
import type { ApiOptions, InstanceControl, Scenario, ScenarioContext } from './types.ts';

export interface LoadedScenario extends Scenario { file: string; catalog: string | null }
export interface ScenarioResult {
  id: string; title: string; file: string; catalog: string | null; intention_ref: string | null;
  correlation_id: string; trace_file: string; status: 'PASS' | 'FAIL' | 'SKIPPED'; duration_ms: number;
  error: string | null; span_count: number; span_kinds: Record<string, number>;
  http_statuses?: Record<number, number>; upstream_statuses?: Record<number, number>;
  schema_errors: string[]; budget_overrides: Partial<Budgets>; budget_violations: BudgetViolation[]; secrets_leaked: string[];
  geometry: Array<Record<string, unknown>>; perf: Array<Record<string, unknown>>;
}

const slug = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

export async function loadScenarios(cfg: HarnessConfig): Promise<LoadedScenario[]> {
  const out: LoadedScenario[] = [];
  for (const file of glob(cfg.root, cfg.runtime.scenarios)) {
    const mod = await import(pathToFileURL(join(cfg.root, file)).href) as { default?: Scenario | Scenario[] };
    const list = [mod.default ?? []].flat();
    const catalog = file.startsWith(`${cfg.catalogsDir}/`) ? (file.split('/')[1] ?? null) : null;
    for (const s of list) out.push({ ...s, file, catalog });
  }
  return out;
}

export function journeyCoverage(journeys: Journey[], scenarios: LoadedScenario[]) {
  return journeys.map((j) => ({
    ref: j.ref, title: j.title,
    scenarios: scenarios.filter((s) => s.intention_ref?.toLowerCase() === j.ref.toLowerCase()).map((s) => s.id),
  }));
}

interface Runtime {
  baseUrl: string; vars: Record<string, string>; mode: 'booted' | 'external';
  instances: InstanceControl[];
  /** Resume paused and restart dead instances so the next scenario sees the full fleet. */
  restore(): Promise<void>;
  stop(): Promise<void>;
}

/** {port} is per instance; {port2} and {tmp} (hence one database) are shared by services and instances. */
export function fillSlots(s: string, slots: Record<string, string>): string {
  return s.replace(/\{port2?\}|\{tmp\}/g, (k) => slots[k] ?? k);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitHealthy(url: string, child: ChildProcess, label: string, logFile: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited during boot (${child.exitCode ?? child.signalCode}); see ${logFile}`);
    try { if ((await fetch(url, { headers: { 'x-correlation-id': `runtime_boot_${slug(label)}` } })).ok) return; } catch { /* not up yet */ }
    if (Date.now() > deadline) { child.kill('SIGKILL'); throw new Error(`${label} health check timed out; see ${logFile}`); }
    await sleep(50);
  }
}

class ManagedProcess {
  child: ChildProcess | null = null;
  paused = false;
  private exited: Promise<void> = Promise.resolve();
  readonly label: string;
  readonly logFile: string;
  readonly baseUrl: string;
  private readonly argv: string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string;
  private readonly health: string;
  constructor(label: string, argv: string[], env: NodeJS.ProcessEnv, cwd: string, health: string, logFile: string, baseUrl = '') {
    this.label = label; this.argv = argv; this.env = env; this.cwd = cwd; this.health = health; this.logFile = logFile; this.baseUrl = baseUrl;
  }

  get running(): boolean { return !!this.child && this.child.exitCode === null && this.child.signalCode === null; }

  async start(): Promise<void> {
    if (this.running) return;
    const log = createWriteStream(this.logFile, { flags: 'a' });
    const child = spawn(this.argv[0] as string, this.argv.slice(1), { cwd: this.cwd, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.pipe(log);
    child.stderr?.pipe(log);
    this.exited = new Promise<void>((r) => child.once('exit', () => r()));
    this.child = child;
    this.paused = false;
    await waitHealthy(this.health, child, this.label, this.logFile);
  }

  signal(sig: NodeJS.Signals): void {
    if (!this.running) throw new Error(`${this.label} is not running`);
    this.child?.kill(sig);
  }

  async waitExit(ms: number): Promise<boolean> {
    if (!this.child) return true;
    await Promise.race([this.exited, sleep(ms)]);
    return !this.running;
  }

  async shutdown(): Promise<void> {
    if (!this.running) return;
    if (this.paused) this.child?.kill('SIGCONT');
    this.child?.kill('SIGTERM');
    if (!(await this.waitExit(5000))) { this.child?.kill('SIGKILL'); await this.waitExit(2000); }
  }
}

async function bootRuntime(cfg: HarnessConfig, logDir: string, runId: string, commit: string): Promise<Runtime> {
  const external = process.env.RUNTIME_BASE_URL;
  if (external || !cfg.runtime.start) {
    if (!external) throw new Error('runtime.start is null and RUNTIME_BASE_URL is not set');
    const vars: Record<string, string> = { ...cfg.runtime.vars };
    for (const [k, v] of Object.entries(process.env)) if (k.startsWith('RUNTIME_VAR_') && v) vars[k.slice(12)] = v;
    const baseUrl = external.replace(/\/$/, '');
    const unmanaged = (): Promise<void> => Promise.reject(new Error('instance control needs a booted runtime (RUNTIME_BASE_URL is external)'));
    const only: InstanceControl = {
      id: 'external', baseUrl, running: () => true,
      pause: unmanaged, resume: unmanaged, kill: unmanaged, stop: unmanaged, start: unmanaged,
    };
    return { baseUrl, vars, mode: 'external', instances: [only], restore: async () => {}, stop: async () => {} };
  }
  mkdirSync(logDir, { recursive: true });
  const shared: Record<string, string> = {
    '{port2}': String(await freePort()),
    '{tmp}': mkdtempSync(join(tmpdir(), 'intention-loop-runtime-')),
  };
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, TRACE_DIR: join(cfg.root, cfg.traceDir), RUN_ID: runId, APP_COMMIT: commit };
  const services: ManagedProcess[] = [];
  const instances: ManagedProcess[] = [];
  const shutdownAll = async (): Promise<void> => {
    await Promise.all(instances.map((p) => p.shutdown()));
    await Promise.all(services.map((p) => p.shutdown()));
  };
  try {
    for (const svc of cfg.runtime.services ?? []) {
      const env: NodeJS.ProcessEnv = { ...baseEnv };
      for (const [k, v] of Object.entries(svc.env ?? {})) env[k] = fillSlots(v, shared);
      const p = new ManagedProcess(svc.name, svc.start.map((a) => fillSlots(a, shared)), env, cfg.root, fillSlots(svc.health, shared), join(logDir, `runtime-${slug(svc.name)}.log`));
      services.push(p);
      await p.start();
    }
    const n = Math.max(1, cfg.runtime.instances ?? 1);
    for (let i = 0; i < n; i++) {
      // Booted one after another: concurrent first boots would race on migrations and seeding.
      const slots = { ...shared, '{port}': String(await freePort()) };
      const id = `app-${String.fromCharCode(97 + i)}`;
      const env: NodeJS.ProcessEnv = { ...baseEnv, INSTANCE_ID: id };
      for (const [k, v] of Object.entries(cfg.runtime.env)) env[k] = fillSlots(v, slots);
      const baseUrl = fillSlots(cfg.runtime.baseUrl, slots);
      const p = new ManagedProcess(id, cfg.runtime.start, env, cfg.root, baseUrl + cfg.runtime.health, join(logDir, `runtime-${id}.log`), baseUrl);
      instances.push(p);
      await p.start();
    }
  } catch (err) {
    await shutdownAll();
    throw err;
  }

  const controls: InstanceControl[] = instances.map((p) => {
    return {
      id: p.label, baseUrl: p.baseUrl,
      running: () => p.running && !p.paused,
      pause: async () => { p.signal('SIGSTOP'); p.paused = true; },
      resume: async () => { p.signal('SIGCONT'); p.paused = false; },
      kill: async () => { if (p.paused) p.signal('SIGCONT'); p.signal('SIGKILL'); await p.waitExit(5000); },
      stop: async () => {
        if (p.paused) { p.signal('SIGCONT'); p.paused = false; }
        p.signal('SIGTERM');
        if (!(await p.waitExit(15_000))) throw new Error(`${p.label} did not exit within 15s of SIGTERM`);
      },
      start: () => p.start(),
    };
  });
  const vars = Object.fromEntries(Object.entries(cfg.runtime.vars).map(([k, v]) => [k, fillSlots(v, { ...shared, '{port}': '' })]));
  return {
    baseUrl: controls[0]?.baseUrl as string, vars, mode: 'booted', instances: controls,
    restore: async () => {
      for (const p of instances) {
        if (p.running && p.paused) { p.signal('SIGCONT'); p.paused = false; }
        if (!p.running) await p.start();
      }
    },
    stop: shutdownAll,
  };
}

async function runScenario(
  cfg: HarnessConfig, s: LoadedScenario, rt: Runtime, browser: BrowserHandle | null, runId: string, commit: string,
): Promise<ScenarioResult> {
  const cid = `${slug(s.id)}_${runId}`;
  const ref = s.intention_ref;
  const traceFile = join(cfg.traceDir, `${cid}.jsonl`);
  const secrets: string[] = [];
  const pages: Page[] = [];
  const sessions = new Map<Page, CDPSession | null>();
  let context: BrowserContext | undefined;
  const viewports = cfg.runtime.viewports;
  const desktop = viewports[viewports.length - 1] ?? { width: 1280, height: 800 };
  const span = (input: Omit<Span, 'correlation_id' | 'ts' | 'source'>): void => {
    writeSpan(cid, { ...input, source: 'browser', intention_ref: input.intention_ref ?? ref });
  };

  const openPage = async (): Promise<Page> => {
    if (!browser) throw new Error('scenario needs a browser but browserUi is disabled');
    if (!context) {
      context = await browser.browser.newContext({
        viewport: desktop,
        extraHTTPHeaders: { 'x-correlation-id': cid, 'x-run-id': runId, ...(ref ? { 'x-intention-ref': ref } : {}) },
      });
      await context.addInitScript(LONG_TASK_INIT);
    }
    const page = await context.newPage();
    sessions.set(page, await attachCdp(context, page));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const text = m.text().slice(0, 200);
      // Chromium logs every 4xx fetch as a console error; deliberate API refusals are warnings, 5xx and JS errors are not.
      const refusal = /^Failed to load resource: the server responded with a status of 4\d\d/.test(text);
      span({ kind: refusal ? 'warning' : 'console_error', name: text });
    });
    page.on('pageerror', (e) => span({ kind: 'error', name: `pageerror: ${e.message.slice(0, 160)}` }));
    page.on('requestfailed', (r) => span({ kind: 'warning', name: `requestfailed ${r.method()} ${new URL(r.url()).pathname}`, meta: { failure: r.failure()?.errorText } }));
    pages.push(page);
    return page;
  };

  const ctx: ScenarioContext = {
    correlationId: cid,
    intentionRef: ref,
    runId,
    commit,
    baseUrl: rt.baseUrl,
    instances: rt.instances,
    vars: rt.vars,
    repoRoot: cfg.root,
    async api(method: string, path: string, opts: ApiOptions = {}) {
      const headers: Record<string, string> = { 'x-correlation-id': cid, 'x-run-id': runId, ...(ref ? { 'x-intention-ref': ref } : {}) };
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      if (opts.body !== undefined) headers['content-type'] = 'application/json';
      Object.assign(headers, opts.headers);
      const target = rt.instances[opts.instance ?? 0];
      if (!target) throw new Error(`no runtime instance ${opts.instance}`);
      const res = await fetch(target.baseUrl + path, {
        method, headers, signal: opts.signal,
        body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
      });
      const text = await res.text();
      let data: unknown = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      return { status: res.status, data, headers: res.headers, text };
    },
    page: openPage,
    newPage: openPage,
    async observe(page, label) {
      for (const vp of viewports) {
        await page.setViewportSize(vp);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const g = await page.evaluate(measureGeometry);
        span({ kind: 'dom_geometry', name: `${label}@${g.viewport}`, meta: { ...g } });
      }
      await page.setViewportSize(desktop);
      const metrics = await cdpMetrics(sessions.get(page));
      const longTasks = await page.evaluate(() => ((window as unknown as { __ilLongTasks?: number[] }).__ilLongTasks ?? []));
      span({ kind: 'js_profile', name: label, meta: {
        cdp: metrics !== null, ...(metrics ?? {}),
        long_tasks: longTasks.length,
        long_tasks_total_ms: longTasks.reduce((a, b) => a + b, 0),
        max_long_task_ms: longTasks.length ? Math.max(...longTasks) : 0,
      } });
    },
    secret(value) { secrets.push(value); },
    spans: () => readJsonl(join(cfg.root, traceFile)).lines as Span[],
    async waitFor(probe, label, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const v = await probe();
        if (v !== undefined && v !== false) return v as never;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    log(message) { console.log(`    · ${message}`); },
  };

  const started = Date.now();
  let error: string | null = null;
  try {
    await Promise.race([
      s.run(ctx),
      new Promise((_, reject) => setTimeout(() => reject(new Error('scenario timeout (45s)')), 45_000)),
    ]);
  } catch (err) {
    error = (err as Error).message.split('\n').slice(0, 6).join(' ');
  } finally {
    await context?.close().catch(() => undefined);
    await rt.restore().catch((err: Error) => { error ??= `could not restore runtime instances: ${err.message}`; });
  }
  await new Promise((r) => setTimeout(r, 120));

  const abs = join(cfg.root, traceFile);
  const raw = existsSync(abs) ? readFileSync(abs, 'utf8') : '';
  const { lines } = readJsonl(abs);
  const check = validator(TRACE_SPAN_SCHEMA);
  const schemaErrors = lines.flatMap((l, i) => check(l).map((e) => `line ${i + 1}: ${e}`));
  const spans = lines as Span[];
  const violations = checkBudgets(spans, { ...cfg.runtime.budgets, ...s.budgets });
  const leaked = checkNoSecrets(raw, secrets);
  const kinds: Record<string, number> = {};
  for (const sp of spans) kinds[sp.kind] = (kinds[sp.kind] ?? 0) + 1;
  if (!spans.length && !error) error = 'no correlated spans: the scenario never reached the runtime';
  const statuses = statusCounts(spans);

  const ok = !error && !schemaErrors.length && !violations.length && !leaked.length;
  return {
    id: s.id, title: s.title, file: s.file, catalog: s.catalog, intention_ref: ref ?? null,
    correlation_id: cid, trace_file: traceFile, status: ok ? 'PASS' : 'FAIL', duration_ms: Date.now() - started,
    error, span_count: spans.length, span_kinds: kinds, http_statuses: statuses.http, upstream_statuses: statuses.upstream, schema_errors: schemaErrors.slice(0, 20),
    budget_overrides: s.budgets ?? {}, budget_violations: violations, secrets_leaked: leaked,
    geometry: spans.filter((x) => x.kind === 'dom_geometry').map((x) => ({ name: x.name, ...x.meta })),
    perf: spans.filter((x) => x.kind === 'js_profile').map((x) => ({ name: x.name, ...x.meta })),
  };
}

export async function runRuntime(cfg: HarnessConfig, only: string[] = []) {
  const runId = Date.now().toString(36);
  const commit = commitOf(cfg.root);
  configureTrace({ dir: join(cfg.root, cfg.traceDir), enabled: true, process: { role: 'runner', instanceId: 'runner' }, commit, runId });
  const journeys = loadIntentions(cfg.root, cfg.intentionDir).flatMap((i) => i.journeys);
  const scenarios = await loadScenarios(cfg);
  const coverage = journeyCoverage(journeys, scenarios);
  const selected = only.length ? scenarios.filter((s) => only.some((o) => s.id.startsWith(o))) : scenarios;
  if (!selected.length) throw new Error(`no scenarios match ${only.join(', ')}`);

  const rt = await bootRuntime(cfg, outPath(cfg, 'verify'), runId, commit);
  const needsBrowser = cfg.runtime.browserUi && selected.some((s) => s.browser);
  let browser: BrowserHandle | null = null;
  const results: ScenarioResult[] = [];
  try {
    browser = needsBrowser ? await openBrowser() : null;
    for (const s of selected) {
      if (s.browser && !browser) {
        results.push({ id: s.id, title: s.title, file: s.file, catalog: s.catalog, intention_ref: s.intention_ref ?? null, correlation_id: '', trace_file: '',
          status: 'SKIPPED', duration_ms: 0, error: 'browserUi disabled', span_count: 0, span_kinds: {}, schema_errors: [], budget_overrides: {}, budget_violations: [], secrets_leaked: [], geometry: [], perf: [] });
        continue;
      }
      const r = await runScenario(cfg, s, rt, browser, runId, commit);
      results.push(r);
      console.log(`${r.status.padEnd(5)} ${s.id.padEnd(44)} ${String(r.duration_ms).padStart(6)}ms  spans=${r.span_count}  trace=${r.trace_file}`);
      if (r.error) console.log(`      error: ${r.error}`);
      for (const v of r.budget_violations) console.log(`      budget [${v.rule}] ${v.message}`);
      for (const e of r.schema_errors.slice(0, 3)) console.log(`      schema ${e}`);
      if (r.secrets_leaked.length) console.log(`      secrets leaked into trace: ${r.secrets_leaked.join(', ')}`);
    }
  } finally {
    await browser?.close().catch(() => undefined);
    await rt.stop();
  }

  const uncovered = only.length ? [] : coverage.filter((c) => !c.scenarios.length).map((c) => c.ref);
  const catalogs = [...new Set(scenarios.map((s) => s.catalog).filter((c): c is string => !!c))].sort();
  const status = results.some((r) => r.status === 'FAIL') || uncovered.length ? 'FAIL' : 'PASS';
  const summary = {
    run_id: runId, commit, status, finished_at: new Date().toISOString(), runtime_mode: rt.mode, base_url: rt.baseUrl,
    instances: rt.instances.map((i) => ({ id: i.id, base_url: i.baseUrl })),
    browser: browser ? { mode: browser.mode, engine: browser.engine, version: browser.version } : null,
    active_catalogs: catalogs, journeys: coverage, uncovered_journeys: uncovered, partial: only.length > 0, scenarios: results,
  };
  const out = outPath(cfg, 'verify', only.length ? `runtime-${slug(only.join('+'))}.json` : 'runtime.json');
  mkdirSync(join(out, '..'), { recursive: true });
  writeFileSync(out, JSON.stringify(summary, null, 2));
  return { summary, out };
}

if (import.meta.main) {
  const cfg = loadConfig();
  const args = process.argv.slice(2);
  const at = args.indexOf('--only');
  const only = at >= 0 ? (args[at + 1] ?? '').split(',').filter(Boolean) : [];
  if (args.includes('--list')) {
    const scenarios = await loadScenarios(cfg);
    for (const s of scenarios) console.log(`${s.id.padEnd(44)} ${s.intention_ref ?? ''}`);
    for (const c of journeyCoverage(loadIntentions(cfg.root, cfg.intentionDir).flatMap((i) => i.journeys), scenarios)) {
      console.log(`journey ${c.ref} -> ${c.scenarios.join(', ') || 'UNCOVERED'}`);
    }
    process.exit(0);
  }
  const { summary, out } = await runRuntime(cfg, only);
  for (const u of summary.uncovered_journeys) console.log(`UNCOVERED journey ${u} has no executable scenario`);
  const failed = summary.scenarios.filter((r) => r.status === 'FAIL').length;
  console.log(`runtime: ${summary.status} — ${summary.scenarios.length - failed}/${summary.scenarios.length} scenarios passed, browser=${summary.browser ? `${summary.browser.engine} ${summary.browser.version} (${summary.browser.mode})` : 'none'} -> ${out}`);
  process.exit(summary.status === 'PASS' ? 0 : 1);
}
