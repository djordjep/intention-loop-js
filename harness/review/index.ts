// Capability-gated, context-isolated layered reviewer (loop step 7).
// 1. Preflight: which artifacts exist decides which cells can run at all.
// 2. Deterministic cells (Layer 1 tools, trace budgets, catalog replay, incident doors) always run.
// 3. LLM cells run only with an independent OpenAI-compatible reviewer configured;
//    otherwise they are reported UNVERIFIED — never PASS.
// 4. The verdict is validated against review-verdict.schema.json before it is written.
//
// Usage: node harness/review/index.ts [--base <ref>] [--intention <page>] [--require-llm] [--reset-rounds]
// Exit: 0 PASS or PARTIAL_UNVERIFIED (unless --require-llm), 1 FAIL, 2 model routing refused, 3 ESCALATE_HUMAN, 4 unverified with --require-llm
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, outPath, type HarnessConfig } from '../lib/config.ts';
import { walk } from '../lib/files.ts';
import { bdrSections, loadIntentions } from '../lib/intention.ts';
import { REVIEW_VERDICT_SCHEMA, validator } from '../lib/schema.ts';
import { reinforce } from '../reinforce/index.ts';
import { runLayer1, type Layer1Report } from '../verify/layer1.ts';
import {
  INTENT_HIDDEN, INTENT_READS, intentSlice, intentionsInScope, leaves, LOCAL_HIDDEN, LOCAL_READS, localSlice, newestMtime, reviewScope,
  RUNTIME_HIDDEN, RUNTIME_READS, runtimeSlice, signatures, USE_HIDDEN, USE_READS, useSlice, WIRING_HIDDEN, WIRING_READS, wiringSlice,
  type RuntimeSummary, type Scope,
} from './context.ts';
import { LENSES, systemPrompt, type Layer, type Lens } from './lenses.ts';
import { askCell, modelFor, refused, routing, type CellAnswer, type Finding, type Routing } from './llm.ts';

export type CellStatus = 'PASS' | 'FAIL' | 'ESCALATE' | 'UNVERIFIED';
export interface Cell { layer: Layer; lens: Lens; model: string; status: CellStatus; findings: Finding[] }
export interface Preflight {
  has_intention: boolean; has_bdr: boolean; has_adr: boolean; has_layer1: boolean; has_runtime: boolean; has_browser_ui: boolean; active_catalogs: string[];
}
export interface Verdict {
  commit_sha: string; intention_page: string | null; generator_model: string | null; default_reviewer_model: string;
  preflight: Preflight; cells: Cell[]; summary_status: 'PASS' | 'FAIL' | 'ESCALATE_HUMAN' | 'PARTIAL_UNVERIFIED';
}

const blocker = (message: string, extra: Partial<Finding> = {}): Finding => ({ severity: 'blocker', action: 'CONFORM_LOCALLY', message, ...extra });
const note = (message: string, extra: Partial<Finding> = {}): Finding => ({ severity: 'note', action: 'CONFORM_LOCALLY', message, ...extra });
const statusOf = (findings: Finding[]): CellStatus => (findings.some((f) => f.severity === 'blocker') ? 'FAIL' : 'PASS');

// ---------- preflight ----------

export interface RuntimeEvidence { summary: RuntimeSummary | null; usable: boolean; reason: string | null }

export function runtimeEvidence(cfg: HarnessConfig): RuntimeEvidence {
  const file = outPath(cfg, 'verify', 'runtime.json');
  if (!existsSync(file)) return { summary: null, usable: false, reason: 'no .logs/verify/runtime.json — run npm run verify:runtime' };
  const summary = JSON.parse(readFileSync(file, 'utf8')) as RuntimeSummary;
  if (summary.partial) return { summary, usable: false, reason: 'runtime evidence is a partial (--only) run' };
  const missing = summary.scenarios.filter((s) => s.trace_file && !existsSync(join(cfg.root, s.trace_file)));
  if (missing.length) return { summary, usable: false, reason: `${missing.length} referenced trace file(s) missing under ${cfg.traceDir}/` };
  const watched = walk(cfg.root).filter((f) => /^(app|catalogs|e2e|intention)\//.test(f) || f === 'intention-loop.config.json');
  if (newestMtime(cfg.root, watched) > statSync(file).mtimeMs) return { summary, usable: false, reason: 'runtime evidence is older than the code/intentions — rerun npm run verify:runtime' };
  return { summary, usable: true, reason: null };
}

export function preflight(cfg: HarnessConfig, layer1: Layer1Report | null, rt: RuntimeEvidence): Preflight {
  const adrDir = join(cfg.root, cfg.adrDir);
  const catalogsDir = join(cfg.root, cfg.catalogsDir);
  const dirCatalogs = existsSync(catalogsDir) ? readdirSync(catalogsDir).filter((d) => statSync(join(catalogsDir, d)).isDirectory()).sort() : [];
  return {
    has_intention: loadIntentions(cfg.root, cfg.intentionDir).length > 0,
    has_bdr: bdrSections(cfg.root, cfg.bdr) !== null,
    has_adr: existsSync(adrDir) && readdirSync(adrDir).some((f) => /^ADR-\d{3}/.test(f)),
    has_layer1: !!layer1 && layer1.checks.some((c) => c.status !== 'SKIPPED'),
    has_runtime: rt.usable,
    has_browser_ui: cfg.runtime.browserUi && (rt.usable ? !!rt.summary?.browser : true),
    active_catalogs: rt.usable && rt.summary ? rt.summary.active_catalogs : dirCatalogs,
  };
}

// ---------- deterministic cells ----------

export function layer1Cells(cfg: HarnessConfig, r: Layer1Report, scope: Scope): Cell[] {
  const securityRules = new Set(['secret', ...cfg.layer1.unsafePatterns.map((p) => p.id)]);
  const isHistory = (f: { rule: string; message: string }): boolean => f.rule === 'intention-frozen' || /\[(quarantine lifted|baseline allows)/.test(f.message);
  const toFinding = (f: Layer1Report['failures'][number]): Finding => blocker(f.message, {
    file: f.file, line: f.line, rule_or_bdr: f.rule, ...(f.rule === 'intention-frozen' ? { action: 'ESCALATE_LAYER_0' as const } : {}),
  });
  const correctness = r.failures.filter((f) => !securityRules.has(f.rule) && !isHistory(f)).map(toFinding);
  const security = r.failures.filter((f) => securityRules.has(f.rule) && !isHistory(f)).map(toFinding);
  const history = r.failures.filter(isHistory).map(toFinding);
  for (const q of r.quarantined) history.push(note(`quarantined legacy debt ${q.current}/${q.count}: ${q.reason}`, { file: q.file, rule_or_bdr: q.rule }));
  for (const s of r.stale) history.push(note(`baseline can ratchet ${s.count} -> ${s.current}; run verify:layer1 --update-baseline`, { file: s.file, rule_or_bdr: s.rule }));
  const skipped = r.checks.filter((c) => c.status === 'SKIPPED');
  const reversibility: Finding[] = [];
  const size = scope.added + scope.removed;
  if (!scope.base) reversibility.push(note(`no base commit: the whole tree (${scope.changed.length} files, ${size} lines) is under review; revert granularity is the first commit`));
  else if (size > 600) reversibility.push({ severity: 'warning', action: 'CONFORM_LOCALLY', message: `large diff (${scope.changed.length} files, +${scope.added}/-${scope.removed}); split it so each part reverts cleanly` });
  const model = 'deterministic-layer1';
  const historyCell: Cell = { layer: 1, lens: 'history', model, status: statusOf(history), findings: history };
  if (historyCell.status === 'PASS' && skipped.some((c) => c.id === 'intention-frozen')) {
    historyCell.status = 'UNVERIFIED';
    history.push(note('intention freeze check skipped: no git base commit to diff against'));
  }
  return [
    { layer: 1, lens: 'correctness', model, status: statusOf(correctness), findings: correctness },
    { layer: 1, lens: 'security', model, status: statusOf(security), findings: security },
    historyCell,
    { layer: 1, lens: 'reversibility', model: 'deterministic-diffstat', status: 'PASS', findings: reversibility },
  ];
}

const SECRET_IN_TRACE = /bearer\s+[A-Za-z0-9._~+/-]{16,}|"(?:password|passwd|authorization|cookie|set-cookie|token|api_key)"\s*:\s*"(?!\[REDACTED\])[^"]{4,}"/i;

export function runtimeCells(cfg: HarnessConfig, rt: RuntimeEvidence): Cell[] {
  const unverified = (layer: Layer, lens: Lens, model: string): Cell => ({ layer, lens, model, status: 'UNVERIFIED', findings: [note(rt.reason ?? 'no runtime evidence')] });
  if (!rt.usable || !rt.summary) {
    return [unverified(4, 'correctness', 'deterministic-trace-budget'), unverified(4, 'security', 'deterministic-trace-budget'),
      unverified(5, 'correctness', 'deterministic-catalog-replay'), unverified(5, 'security', 'deterministic-catalog-replay')];
  }
  const s = rt.summary;
  const l4c: Finding[] = [];
  const l4s: Finding[] = [];
  for (const sc of s.scenarios) {
    for (const v of sc.budget_violations) l4c.push(blocker(`${sc.id}: ${v.message}`, { correlation_id: sc.correlation_id, rule_or_bdr: `budget:${v.rule}`, file: sc.trace_file }));
    for (const e of sc.schema_errors.slice(0, 3)) l4c.push(blocker(`${sc.id}: span violates trace-span.schema.json — ${e}`, { correlation_id: sc.correlation_id, file: sc.trace_file }));
    if (sc.secrets_leaked.length) l4s.push(blocker(`${sc.id}: secret value(s) written to trace (${sc.secrets_leaked.join(', ')})`, { correlation_id: sc.correlation_id, file: sc.trace_file }));
    if (sc.trace_file && existsSync(join(cfg.root, sc.trace_file))) {
      const raw = readFileSync(join(cfg.root, sc.trace_file), 'utf8');
      const m = SECRET_IN_TRACE.exec(raw);
      if (m) l4s.push(blocker(`${sc.id}: unredacted credential-shaped value in trace near "${m[0].slice(0, 24)}…"`, { correlation_id: sc.correlation_id, file: sc.trace_file }));
    }
  }
  const spans = s.scenarios.reduce((n, sc) => n + sc.span_count, 0);
  l4c.push(note(`${s.scenarios.length} scenario traces, ${spans} spans checked against budgets and schema`));
  const l5c: Finding[] = [];
  const l5s: Finding[] = [];
  for (const u of s.uncovered_journeys) l5c.push(blocker(`journey ${u} has no executable scenario`, { file: u.split('#')[0], rule_or_bdr: u }));
  for (const sc of s.scenarios.filter((x) => x.status === 'FAIL')) {
    const f = blocker(`${sc.catalog ?? 'journey'} ${sc.id} failed: ${sc.error ?? sc.budget_violations.map((v) => v.rule).join(', ')}`, { correlation_id: sc.correlation_id, file: sc.file, ...(sc.intention_ref ? { rule_or_bdr: sc.intention_ref } : {}) });
    (sc.catalog === 'owasp' || sc.catalog === 'misuse' ? l5s : l5c).push(f);
  }
  const count = (pred: (x: RuntimeSummary['scenarios'][number]) => boolean): string => {
    const xs = s.scenarios.filter(pred);
    return `${xs.filter((x) => x.status === 'PASS').length}/${xs.length}`;
  };
  l5c.push(note(`journeys ${count((x) => !x.catalog)} and ops-and-docs ${count((x) => x.catalog === 'ops-and-docs')} passed on ${s.browser ? `${s.browser.engine} ${s.browser.version} (${s.browser.mode})` : 'no browser'}`));
  l5s.push(note(`owasp ${count((x) => x.catalog === 'owasp')} and misuse ${count((x) => x.catalog === 'misuse')} passed`));
  return [
    { layer: 4, lens: 'correctness', model: 'deterministic-trace-budget', status: statusOf(l4c), findings: l4c },
    { layer: 4, lens: 'security', model: 'deterministic-trace-budget', status: statusOf(l4s), findings: l4s },
    { layer: 5, lens: 'correctness', model: 'deterministic-catalog-replay', status: statusOf(l5c), findings: l5c },
    { layer: 5, lens: 'security', model: 'deterministic-catalog-replay', status: statusOf(l5s), findings: l5s },
  ];
}

export async function incidentCell(cfg: HarnessConfig): Promise<Cell> {
  const dir = join(cfg.root, cfg.incidentsDir);
  const incidents = existsSync(dir) ? readdirSync(dir).filter((d) => existsSync(join(dir, d, 'incident.json'))).sort() : [];
  const findings: Finding[] = [];
  for (const d of incidents) {
    const r = await reinforce(cfg, join(cfg.incidentsDir, d), false);
    if (r.status === 'OPEN') {
      const why = [...r.evidence, ...r.doors.flatMap((x) => x.checks)].filter((c) => !c.ok).map((c) => c.detail).slice(0, 2).join('; ');
      findings.push(blocker(`${r.incident} doors not locked: ${why}`, { file: `${cfg.incidentsDir}/${d}/incident.json`, rule_or_bdr: r.incident }));
    } else findings.push(note(`${r.incident}: gate flags its captured trace and doors are wired (prove with npm run reinforce)`, { rule_or_bdr: r.incident }));
  }
  if (!incidents.length) findings.push(note('no recorded incidents'));
  return { layer: 4, lens: 'history', model: 'deterministic-reinforce', status: statusOf(findings), findings };
}

// ---------- LLM cells ----------

interface Job { layer: Layer; lens: Lens; leaf?: string; reads: string; hidden: string; slice: string }
interface CallLog { cell: string; leaf?: string; model: string; ms: number; ok: boolean; error: string | null; prompt: string }

const slug = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);

function combine(layer: Layer, lens: Lens, model: string, parts: Array<{ answer: CellAnswer | null; leaf?: string }>): Cell {
  const findings: Finding[] = [];
  for (const p of parts) {
    for (const f of p.answer?.findings ?? []) {
      const item = { ...f, ...(p.leaf && !f.file ? { file: p.leaf } : {}) };
      if (layer === 0 && item.severity === 'blocker') item.action = 'ESCALATE_LAYER_0';
      findings.push(item);
    }
  }
  let status: CellStatus;
  if (parts.some((p) => p.answer?.status === 'FAIL')) status = 'FAIL';
  else if (parts.some((p) => !p.answer)) status = 'UNVERIFIED';
  else if (parts.some((p) => p.answer?.status === 'ESCALATE')) status = 'ESCALATE';
  else status = 'PASS';
  if (status === 'ESCALATE') for (const f of findings) if (f.severity !== 'note') f.action = 'ESCALATE_LAYER_0';
  return { layer, lens, model, status, findings };
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i] as T); }
  }));
  return out;
}

export interface LlmPlan { fullGrid: boolean; highRisk: string[]; skipped: string[] }

export async function llmCells(
  cfg: HarnessConfig, scope: Scope, r: Routing, rt: RuntimeEvidence, promptDir: string, reinforce = '',
): Promise<{ cells: Cell[]; calls: CallLog[]; plan: LlmPlan; upward: Record<string, string> }> {
  const { picked, dropped } = leaves(cfg, scope);
  const pages = intentionsInScope(cfg, scope);
  const highRisk = picked.filter((l) => l.highRisk).map((l) => l.file);
  const fullGrid = highRisk.length > 0 || pages.length > 0;
  const skipped: string[] = dropped.map((f) => `L2 ${f} (over maxLeaves ${cfg.review.maxLeaves})`);
  const calls: CallLog[] = [];
  const cells: Cell[] = [];
  const unverifiedModel = r.configured ? '' : `none (${r.reason})`;
  const concurrency = Number(process.env.REVIEW_CONCURRENCY ?? 4);

  const exec = async (jobs: Job[]): Promise<Array<{ job: Job; answer: CellAnswer | null }>> => pool(jobs, concurrency, async (job) => {
    const system = systemPrompt(job.layer, job.lens, job.reads, job.hidden);
    const file = join(promptDir, `L${job.layer}-${job.lens}${job.leaf ? `-${slug(job.leaf)}` : ''}.md`);
    writeFileSync(file, `# SYSTEM\n\n${system}\n\n# USER\n\n${job.slice}\n`);
    const rel = file.slice(cfg.root.length + 1);
    if (!r.configured) return { job, answer: null };
    const model = modelFor(r, job.lens);
    const res = await askCell(r, model, system, job.slice);
    calls.push({ cell: `L${job.layer}/${job.lens}`, leaf: job.leaf, model, ms: res.ms, ok: !!res.answer, error: res.error, prompt: rel });
    return { job, answer: res.answer };
  });
  const lensesFor = (risky: boolean): Lens[] => (risky ? [...LENSES] : ['correctness']);
  const emit = (layer: Layer, results: Array<{ job: Job; answer: CellAnswer | null }>): void => {
    for (const lens of LENSES) {
      const parts = results.filter((x) => x.job.lens === lens);
      if (!parts.length) continue;
      const model = r.configured ? modelFor(r, lens) : unverifiedModel;
      const cell = combine(layer, lens, model, parts.map((p) => ({ answer: p.answer, leaf: p.job.leaf })));
      if (!r.configured) cell.findings = [];
      else if (cell.status === 'UNVERIFIED') {
        for (const c of calls.filter((c) => c.cell === `L${layer}/${lens}` && !c.ok)) cell.findings.push(note(`reviewer call failed${c.leaf ? ` for ${c.leaf}` : ''}: ${c.error}`));
      }
      cells.push(cell);
    }
  };
  const upwardOf = (results: Array<{ job: Job; answer: CellAnswer | null }>): string => results
    .filter((x) => x.answer && (x.job.lens === 'correctness' || x.answer.status !== 'PASS'))
    .map((x) => `- [${x.job.lens}] ${x.answer?.contract ?? ''}${x.answer?.findings.filter((f) => f.severity === 'blocker').map((f) => ` BLOCKER: ${f.message}`).join('') ?? ''}`)
    .join('\n');

  // Layer 2: leaves (bottom of the Parnas tree).
  const l2jobs: Job[] = picked.flatMap((leaf) => lensesFor(leaf.highRisk).map((lens): Job => ({
    layer: 2, lens, leaf: leaf.file, reads: LOCAL_READS, hidden: LOCAL_HIDDEN, slice: localSlice(cfg, leaf, lens === 'history'),
  })));
  if (!picked.length) skipped.push('L2 (no changed modules match review.sliceGlobs)');
  const l2 = await exec(l2jobs);
  emit(2, l2);
  const leafContracts = new Map<string, string>();
  for (const leaf of picked) {
    const own = l2.filter((x) => x.job.leaf === leaf.file && x.answer);
    const text = own.map((x) => x.answer?.contract).filter(Boolean).join(' ');
    leafContracts.set(leaf.file, text || `exports: ${signatures(readFileSync(join(cfg.root, leaf.file), 'utf8')).split('\n').filter((l) => l.startsWith('export')).map((l) => l.replace(/^export\s+/, '')).join('; ').slice(0, 600)}`);
  }

  // Layer 3: wiring reads contracts + upward leaf summaries.
  const l3 = await exec(lensesFor(fullGrid).map((lens): Job => ({
    layer: 3, lens, reads: WIRING_READS, hidden: WIRING_HIDDEN, slice: wiringSlice(cfg, scope, leafContracts, lens === 'history'),
  })));
  emit(3, l3);
  const l3up = upwardOf(l3) || `changed wiring files: ${scope.changed.filter((f) => /\.(sql|json|ya?ml)$|^app\/(server|http|db)\.ts$/.test(f)).join(', ') || 'none'}`;

  // Layer 4: runtime digest — only with usable evidence.
  let l4up = '';
  if (rt.usable && rt.summary) {
    const summary = rt.summary;
    const l4 = await exec(lensesFor(fullGrid).map((lens): Job => ({
      layer: 4, lens, reads: RUNTIME_READS, hidden: RUNTIME_HIDDEN, slice: runtimeSlice(cfg, summary, l3up, lens === 'history', reinforce),
    })));
    emit(4, l4);
    l4up = upwardOf(l4) || `runtime ${summary.status}: ${summary.scenarios.length} scenarios; budget violations ${summary.scenarios.reduce((n, s) => n + s.budget_violations.length, 0)}`;
  } else {
    for (const lens of lensesFor(fullGrid)) cells.push({ layer: 4, lens, model: unverifiedModel || modelFor(r, lens), status: 'UNVERIFIED', findings: [note(`runtime reader not run: ${rt.reason}`)] });
  }

  // Layer 5: use — journeys, README, catalog outcomes, runtime facts.
  const l5 = await exec(lensesFor(fullGrid).map((lens): Job => ({
    layer: 5, lens, reads: USE_READS, hidden: USE_HIDDEN, slice: useSlice(cfg, pages, rt.usable ? rt.summary : null, l4up, lens === 'history', reinforce),
  })));
  emit(5, l5);
  const l5up = upwardOf(l5);

  // Layer 0: does the diff match the frozen intention? Only when an intention page is in scope.
  if (pages.length) {
    const l0 = await exec((['correctness', 'history'] as Lens[]).map((lens): Job => ({
      layer: 0, lens, reads: INTENT_READS, hidden: INTENT_HIDDEN, slice: intentSlice(cfg, scope, pages, leafContracts, { layer3: l3up, layer4: l4up, layer5: l5up }),
    })));
    emit(0, l0);
  } else skipped.push('L0 (no intention page in this diff: routine change)');
  if (!fullGrid) skipped.push('L3-L5 security/history/reversibility (risk gate: no high-risk file or intention page changed)');

  return { cells, calls, plan: { fullGrid, highRisk, skipped }, upward: { layer2: [...leafContracts].map(([f, c]) => `${f}: ${c}`).join('\n'), layer3: l3up, layer4: l4up, layer5: l5up } };
}

// ---------- rounds, summary, verdict ----------

interface RoundState { key: string; rounds: Array<{ fingerprint: string; blockers: number; at: string }> }

/** One round per distinct diff fingerprint; a clean round (no blockers) resets the counter. */
export function nextRound(file: string, key: string, fingerprint: string, blockers: number, reset: boolean): { n: number; save: () => void } {
  let state: RoundState = existsSync(file) && !reset ? JSON.parse(readFileSync(file, 'utf8')) : { key, rounds: [] };
  if (state.key !== key) state = { key, rounds: [] };
  const last = state.rounds[state.rounds.length - 1];
  if (!last || last.fingerprint !== fingerprint) state.rounds.push({ fingerprint, blockers, at: new Date().toISOString() });
  else last.blockers = blockers;
  return {
    n: state.rounds.length,
    save: () => {
      if (blockers === 0) state.rounds = [];
      writeFileSync(file, JSON.stringify(state, null, 2));
    },
  };
}

export function summarize(cells: Cell[], capped: boolean): Verdict['summary_status'] {
  if (capped || cells.some((c) => c.status === 'ESCALATE')) return 'ESCALATE_HUMAN';
  if (cells.some((c) => c.status === 'FAIL')) return 'FAIL';
  if (cells.some((c) => c.status === 'UNVERIFIED')) return 'PARTIAL_UNVERIFIED';
  return 'PASS';
}

export async function review(cfg: HarnessConfig, opts: { base?: string; intention?: string; resetRounds?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const outDir = outPath(cfg, 'review');
  const promptDir = join(outDir, 'prompts');
  rmSync(promptDir, { recursive: true, force: true });
  mkdirSync(promptDir, { recursive: true });

  const r = routing(opts.env);
  const scope = reviewScope(cfg, opts.base);
  const layer1 = await runLayer1(cfg);
  const rt = runtimeEvidence(cfg);
  const pf = preflight(cfg, layer1, rt);

  const incidents = await incidentCell(cfg);
  const cells: Cell[] = [...layer1Cells(cfg, layer1, scope), ...runtimeCells(cfg, rt), incidents];
  if (!pf.has_bdr) cells.push({ layer: 3, lens: 'history', model: 'preflight', status: 'UNVERIFIED', findings: [note(`${cfg.bdr} missing: the History column has no ledger to read`)] });
  const reinforceStatus = `${incidents.status}\n${incidents.findings.map((f) => `- [${f.severity}] ${f.message}`).join('\n')}`;
  const llm = await llmCells(cfg, scope, r, rt, promptDir, reinforceStatus);
  cells.push(...llm.cells);
  cells.sort((a, b) => a.layer - b.layer || LENSES.indexOf(a.lens) - LENSES.indexOf(b.lens));

  const blockers = cells.flatMap((c) => c.findings).filter((f) => f.severity === 'blocker').length;
  const llmRan = llm.calls.length > 0;
  const round = nextRound(join(outDir, 'rounds.json'), `${scope.base ?? 'root'}`, scope.fingerprint, blockers, !!opts.resetRounds);
  const capped = llmRan && blockers > 0 && round.n >= cfg.review.maxRounds;
  const pages = intentionsInScope(cfg, scope);
  const intentionPage = opts.intention ?? pages[pages.length - 1]?.file ?? null;

  const verdict: Verdict = {
    commit_sha: scope.head,
    intention_page: intentionPage,
    generator_model: r.generator,
    default_reviewer_model: r.defaultModel && r.configured ? r.defaultModel : `none (${r.reason})`,
    preflight: pf,
    cells,
    summary_status: summarize(cells, capped),
  };
  const errors = validator(REVIEW_VERDICT_SCHEMA)(verdict);
  if (errors.length) throw new Error(`internal error: verdict violates review-verdict.schema.json: ${errors.join('; ')}`);

  const seen = new Map<string, Lens[]>();
  for (const c of cells) for (const f of c.findings) {
    if (!f.file || f.line === undefined || f.severity === 'note') continue;
    const k = `${f.file}:${f.line}`;
    seen.set(k, [...new Set([...(seen.get(k) ?? []), c.lens])]);
  }
  const report = {
    verdict: 'verdict.json',
    scope: { base: scope.base, head: scope.head, files: scope.changed.length, added: scope.added, removed: scope.removed, fingerprint: scope.fingerprint },
    routing: { configured: r.configured, reason: r.reason, base_url: r.baseUrl, generator: r.generator, default_model: r.defaultModel, security_model: r.securityModel },
    runtime_evidence: { usable: rt.usable, reason: rt.reason },
    layer1: { status: layer1.status, checks: layer1.checks.map((c) => ({ id: c.id, status: c.status, note: c.note })) },
    risk_gate: llm.plan,
    round: { n: round.n, max: cfg.review.maxRounds, capped, counted: llmRan },
    upward_summaries: llm.upward,
    high_confidence: [...seen].filter(([, lenses]) => lenses.length > 1).map(([at, lenses]) => ({ at, lenses })),
    llm_calls: llm.calls,
    prompts: readdirSync(promptDir).sort().map((f) => `${cfg.outDir}/review/prompts/${f}`),
  };
  if (llmRan) round.save();
  writeFileSync(join(outDir, 'verdict.json'), `${JSON.stringify(verdict, null, 2)}\n`);
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return { verdict, report, routing: r, outDir };
}

function print(v: Verdict, report: Awaited<ReturnType<typeof review>>['report'], outDir: string): void {
  const p = v.preflight;
  console.log(`preflight: intention=${p.has_intention} bdr=${p.has_bdr} adr=${p.has_adr} layer1=${p.has_layer1} runtime=${p.has_runtime} browser_ui=${p.has_browser_ui} catalogs=[${p.active_catalogs.join(', ')}]`);
  if (report.runtime_evidence.reason) console.log(`runtime evidence: ${report.runtime_evidence.reason}`);
  console.log(`scope: ${report.scope.base ?? '(whole tree)'}..${report.scope.head} — ${report.scope.files} files +${report.scope.added}/-${report.scope.removed}; intention ${v.intention_page ?? '(none)'}`);
  console.log(`routing: ${report.routing.configured ? `default=${report.routing.default_model} security=${report.routing.security_model ?? report.routing.default_model} generator=${report.routing.generator ?? '(unset)'}` : report.routing.reason}`);
  console.log('');
  for (const c of v.cells) {
    const blockers = c.findings.filter((f) => f.severity === 'blocker').length;
    console.log(`  L${c.layer} ${c.lens.padEnd(13)} ${c.status.padEnd(10)} ${c.model}${blockers ? `  (${blockers} blocker${blockers > 1 ? 's' : ''})` : ''}`);
    for (const f of c.findings.filter((x) => x.severity !== 'note').slice(0, 4)) {
      console.log(`      ${f.severity === 'blocker' ? '✗' : '!'} [${f.action}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} ` : ''}${f.message.slice(0, 200)}`);
    }
  }
  for (const s of report.risk_gate.skipped) console.log(`  skipped: ${s}`);
  if (report.round.counted) console.log(`round ${report.round.n}/${report.round.max}${report.round.capped ? ' — cap reached, escalating to a human' : ''}`);
  const unverified = v.cells.filter((c) => c.status === 'UNVERIFIED').length;
  console.log(`\nreview: ${v.summary_status} — ${v.cells.length} cells, ${unverified} UNVERIFIED, ${report.prompts.length} prompt slices -> ${outDir}/verdict.json`);
  if (!report.routing.configured) console.log('LLM cells were NOT executed. Set REVIEW_BASE_URL, REVIEW_API_KEY, REVIEW_MODEL to run them; prompt slices are in .logs/review/prompts/.');
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const cfg = loadConfig();
  const { verdict, report, routing: r, outDir } = await review(cfg, { base: arg('--base'), intention: arg('--intention'), resetRounds: argv.includes('--reset-rounds') });
  print(verdict, report, outDir);
  if (refused(r)) process.exit(2);
  const code = { PASS: 0, PARTIAL_UNVERIFIED: argv.includes('--require-llm') || process.env.REVIEW_REQUIRE_LLM === '1' ? 4 : 0, FAIL: 1, ESCALATE_HUMAN: 3 }[verdict.summary_status];
  process.exit(code);
}
