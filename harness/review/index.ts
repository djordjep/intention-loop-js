// Capability-gated, context-isolated layered reviewer (loop step 7).
// 1. Preflight: which artifacts exist decides which cells can run at all.
// 2. Deterministic cells (Layer 1 tools, trace budgets, catalog replay, incident doors) always run.
// 3. LLM cells run only with an independent OpenAI-compatible reviewer configured;
//    otherwise they are reported UNVERIFIED — never PASS.
// 4. The verdict is validated against review-verdict.schema.json before it is written.
//
// Usage: node harness/review/index.ts [--base <ref>] [--intention <page>] [--require-llm] [--reset-rounds] [--fresh] [--reselect]
// Exit: 0 PASS or PARTIAL_UNVERIFIED (unless --require-llm), 1 FAIL, 2 model routing refused, 3 ESCALATE_HUMAN, 4 unverified with --require-llm
import { randomBytes } from 'node:crypto';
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
import { readCheckpoint, resumedUsage, sliceHash, writeCheckpoint } from './checkpoint.ts';
import { LENSES, systemPrompt, type Layer, type Lens } from './lenses.ts';
import { askCell, emptyUsage, modelFor, normalizeAnswer, refused, routing, sumUsage, type CellAnswer, type Finding, type Routing, type Usage } from './llm.ts';
import { selectModels, tierFor, type ModelSelection, type Selection, type Tiers } from './selector.ts';
import { appendLedger, type LedgerRow } from './stats.ts';

export type CellStatus = 'PASS' | 'FAIL' | 'ESCALATE' | 'UNVERIFIED';
export interface Cell { layer: Layer; lens: Lens; model: string; status: CellStatus; findings: Finding[]; usage?: Usage }
export interface Preflight {
  has_intention: boolean; has_bdr: boolean; has_adr: boolean; has_layer1: boolean; has_runtime: boolean; has_browser_ui: boolean; active_catalogs: string[];
}
export interface Verdict {
  commit_sha: string; review_run_id: string; runtime_run_id: string | null; diff_fingerprint: string; intention_page: string | null; generator_model: string | null; default_reviewer_model: string;
  model_selection?: ModelSelection;
  usage?: Usage;
  preflight: Preflight; cells: Cell[]; summary_status: 'PASS' | 'FAIL' | 'ESCALATE_HUMAN' | 'PARTIAL_UNVERIFIED';
}

const blocker = (message: string, extra: Partial<Finding> = {}): Finding => ({ severity: 'blocker', action: 'CONFORM_LOCALLY', message, ...extra });
const note = (message: string, extra: Partial<Finding> = {}): Finding => ({ severity: 'note', action: 'CONFORM_LOCALLY', message, ...extra });
const statusOf = (findings: Finding[]): CellStatus => (findings.some((f) => f.severity === 'blocker') ? 'FAIL' : 'PASS');

// ---------- preflight ----------

export interface RuntimeEvidence { summary: RuntimeSummary | null; usable: boolean; reason: string | null }

export function runtimeEvidence(cfg: HarnessConfig, head?: string): RuntimeEvidence {
  const file = outPath(cfg, 'verify', 'runtime.json');
  if (!existsSync(file)) return { summary: null, usable: false, reason: 'no .logs/verify/runtime.json — run npm run verify:runtime' };
  const summary = JSON.parse(readFileSync(file, 'utf8')) as RuntimeSummary;
  if (summary.partial) return { summary, usable: false, reason: 'runtime evidence is a partial (--only) run' };
  if (head && summary.commit && summary.commit !== head) return { summary, usable: false, reason: `runtime evidence is from ${summary.commit}, reviewing ${head} — rerun npm run verify:runtime` };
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

interface Job { layer: Layer; lens: Lens; leaf?: string; highRisk?: boolean; reads: string; hidden: string; slice: string }
interface CallLog {
  cell: string; leaf?: string; model: string; ms: number; ok: boolean; error: string | null; prompt: string;
  usage: Usage; resumed: boolean; checkpointed_usage?: Usage;
}
const CAP_NOTE = 'REVIEW_MAX_COST_USD cap reached; rerun to resume from checkpoint';

const slug = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);

export function combine(layer: Layer, lens: Lens, parts: Array<{ answer: CellAnswer | null; leaf?: string; model: string; usage?: Usage }>): Cell {
  const normalized = parts.map((p) => (p.answer ? { ...p, answer: normalizeAnswer(p.answer) } : p));
  const findings: Finding[] = [];
  for (const p of normalized) {
    for (const f of p.answer?.findings ?? []) {
      const item = { ...f, ...(p.leaf && !f.file ? { file: p.leaf } : {}) };
      if (layer === 0 && item.severity === 'blocker') item.action = 'ESCALATE_LAYER_0';
      findings.push(item);
    }
  }
  let status: CellStatus;
  if (normalized.some((p) => p.answer?.status === 'FAIL')) status = 'FAIL';
  else if (normalized.some((p) => !p.answer)) status = 'UNVERIFIED';
  else if (normalized.some((p) => p.answer?.status === 'ESCALATE')) status = 'ESCALATE';
  else status = 'PASS';
  const models = [...new Set(parts.map((p) => p.model).filter(Boolean))];
  const usage = sumUsage(parts.map((p) => p.usage));
  return { layer, lens, model: models.join(',') || 'none', status, findings, ...(usage ? { usage } : {}) };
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

export interface LlmRuntime {
  tiers: Tiers | null;
  fingerprint: string;
  fresh: boolean;
  maxCostUsd: number | null;
  env: NodeJS.ProcessEnv;
}

export async function llmCells(
  cfg: HarnessConfig, scope: Scope, r: Routing, rt: RuntimeEvidence, promptDir: string, reinforce = '', run?: LlmRuntime,
): Promise<{ cells: Cell[]; calls: CallLog[]; plan: LlmPlan; upward: Record<string, string>; checkpointed: Usage[] }> {
  const { picked, dropped } = leaves(cfg, scope);
  const pages = intentionsInScope(cfg, scope);
  const highRisk = picked.filter((l) => l.highRisk).map((l) => l.file);
  const fullGrid = highRisk.length > 0 || pages.length > 0;
  const skipped: string[] = dropped.map((f) => `L2 ${f} (over maxLeaves ${cfg.review.maxLeaves})`);
  const calls: CallLog[] = [];
  const cells: Cell[] = [];
  const checkpointed: Usage[] = [];
  const spent = { usd: 0 };
  const unverifiedModel = r.configured ? '' : `none (${r.reason})`;
  const concurrency = Number(run?.env.REVIEW_CONCURRENCY ?? process.env.REVIEW_CONCURRENCY ?? 4);
  const checkpointDir = join(outPath(cfg, 'review'), 'checkpoints');
  const tiers = run?.tiers ?? null;
  const fresh = run?.fresh ?? false;
  const maxCost = run?.maxCostUsd ?? null;

  const exec = async (jobs: Job[]): Promise<Array<{ job: Job; answer: CellAnswer | null; model: string; usage?: Usage }>> => pool(jobs, concurrency, async (job) => {
    const system = systemPrompt(job.layer, job.lens, job.reads, job.hidden);
    const file = join(promptDir, `L${job.layer}-${job.lens}${job.leaf ? `-${slug(job.leaf)}` : ''}.md`);
    writeFileSync(file, `# SYSTEM\n\n${system}\n\n# USER\n\n${job.slice}\n`);
    const rel = file.slice(cfg.root.length + 1);
    const model = tiers ? tiers[tierFor(job.layer, job.lens, !!job.highRisk)] : (r.configured ? modelFor(r, job.lens) : '');
    if (!r.configured || !model) return { job, answer: null, model: model || unverifiedModel };
    const hash = sliceHash(model, system, job.slice);
    if (!fresh && run) {
      const hit = readCheckpoint(checkpointDir, run.fingerprint, hash);
      if (hit) {
        const usage = resumedUsage();
        checkpointed.push(hit.usage);
        calls.push({ cell: `L${job.layer}/${job.lens}`, leaf: job.leaf, model, ms: 0, ok: true, error: null, prompt: rel, usage, resumed: true, checkpointed_usage: hit.usage });
        return { job, answer: hit.answer, model, usage };
      }
    }
    if (maxCost != null && spent.usd >= maxCost) {
      calls.push({ cell: `L${job.layer}/${job.lens}`, leaf: job.leaf, model, ms: 0, ok: false, error: CAP_NOTE, prompt: rel, usage: emptyUsage(), resumed: false });
      return { job, answer: null, model };
    }
    const res = await askCell(r, model, system, job.slice);
    if (typeof res.usage.cost_usd === 'number') spent.usd += res.usage.cost_usd;
    if (res.answer && run) writeCheckpoint(checkpointDir, run.fingerprint, hash, { answer: res.answer, usage: res.usage, model });
    calls.push({ cell: `L${job.layer}/${job.lens}`, leaf: job.leaf, model, ms: res.ms, ok: !!res.answer, error: res.error, prompt: rel, usage: res.usage, resumed: false });
    return { job, answer: res.answer, model, usage: res.usage };
  });
  const lensesFor = (risky: boolean): Lens[] => (risky ? [...LENSES] : ['correctness']);
  const emit = (layer: Layer, results: Array<{ job: Job; answer: CellAnswer | null; model: string; usage?: Usage }>): void => {
    for (const lens of LENSES) {
      const parts = results.filter((x) => x.job.lens === lens);
      if (!parts.length) continue;
      const cell = combine(layer, lens, parts.map((p) => ({ answer: p.answer, leaf: p.job.leaf, model: p.model || unverifiedModel, usage: p.usage })));
      if (!r.configured) { cell.findings = []; cell.model = unverifiedModel; delete cell.usage; }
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
    layer: 2, lens, leaf: leaf.file, highRisk: leaf.highRisk, reads: LOCAL_READS, hidden: LOCAL_HIDDEN, slice: localSlice(cfg, leaf, lens === 'history'),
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
      layer: 4, lens, reads: RUNTIME_READS, hidden: RUNTIME_HIDDEN, slice: runtimeSlice(cfg, summary, l3up, lens === 'history', reinforce, scope),
    })));
    emit(4, l4);
    l4up = upwardOf(l4) || `runtime ${summary.status}: ${summary.scenarios.length} scenarios; budget violations ${summary.scenarios.reduce((n, s) => n + s.budget_violations.length, 0)}`;
  } else {
    for (const lens of lensesFor(fullGrid)) {
      cells.push({ layer: 4, lens, model: `none (${rt.reason})`, status: 'UNVERIFIED', findings: [note(`runtime reader not run: ${rt.reason}`)] });
    }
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

  return { cells, calls, plan: { fullGrid, highRisk, skipped }, checkpointed, upward: { layer2: [...leafContracts].map(([f, c]) => `${f}: ${c}`).join('\n'), layer3: l3up, layer4: l4up, layer5: l5up } };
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

// ---------- upward dedupe ----------

/** Order in which facts travel upward: L1 tools, L2 leaf, L3 wiring, L4 runtime, L5 use, then L0 intent. */
const UPWARD_RANK: Record<Layer, number> = { 1: 0, 2: 1, 3: 2, 4: 3, 5: 4, 0: 5 };
const STOP = new Set('the and for with that this from into when then than are was were not but its has have can will does only also each any all per via one two out off'.split(' '));
const words = (s: string): Set<string> => new Set(s.toLowerCase().match(/[a-z0-9_]{3,}/g)?.filter((w) => !STOP.has(w)) ?? []);
const symbols = (s: string): Set<string> =>
  new Set([...s.matchAll(/`([^`\s]{3,})`|\b([A-Za-z_][A-Za-z0-9_]*\(\))|\b([a-z]+[A-Z_][A-Za-z0-9_]+)\b/g)].map((m) => (m[1] ?? m[2] ?? m[3] ?? '').replace(/\(\)$/, '')));
const jaccard = (a: Set<string>, b: Set<string>): number => {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n || 1);
};

/** True when two findings name the same defect at the same place (file/line or shared symbol), or say the same thing. */
export function sameDefect(a: Finding, b: Finding): boolean {
  const sim = jaccard(words(a.message), words(b.message));
  const sharedSymbol = [...symbols(a.message)].some((x) => symbols(b.message).has(x));
  if (a.file && b.file && a.file === b.file) {
    if (a.line !== undefined && b.line !== undefined && Math.abs(a.line - b.line) <= 3 && sim >= 0.15) return true;
    if (sharedSymbol && sim >= 0.1) return true;
  }
  // A higher layer often cites a different path for the same exported symbol.
  if (sharedSymbol && sim >= 0.25) return true;
  return sim >= 0.5;
}

export interface Echo { origin: string; message: string; file?: string; line?: number; echoed_by: string[] }

/**
 * A lower layer's finding restated by a higher layer is one defect, not two: it stays in its
 * originating (layer, file/symbol) cell and the higher cell keeps only a note pointing at it.
 * Same-layer findings from different lenses are corroboration and are never merged.
 * Cell status is the reviewer's and is never rewritten: dedupe must not manufacture a PASS.
 */
export function dedupeUpward(cells: Cell[]): { cells: Cell[]; echoes: Echo[] } {
  const echoes = new Map<Finding, Echo>();
  const label = (c: Cell): string => `L${c.layer}/${c.lens}`;
  const out = cells.map((c) => ({ ...c, findings: [...c.findings] }));
  const byRank = [...out].sort((a, b) => UPWARD_RANK[a.layer] - UPWARD_RANK[b.layer]);
  for (const c of byRank) {
    if (c.status === 'UNVERIFIED') continue;
    const lower = byRank.filter((o) => UPWARD_RANK[o.layer] < UPWARD_RANK[c.layer] && o.status !== 'UNVERIFIED');
    const kept: Finding[] = [];
    for (const f of c.findings) {
      const origin = f.severity === 'note' ? null
        : lower.flatMap((o) => o.findings.filter((g) => g.severity !== 'note' && sameDefect(f, g)).map((g) => ({ o, g })))[0];
      if (!origin) { kept.push(f); continue; }
      const echo = echoes.get(origin.g) ?? { origin: label(origin.o), message: origin.g.message, file: origin.g.file, line: origin.g.line, echoed_by: [] };
      echo.echoed_by.push(label(c));
      echoes.set(origin.g, echo);
      kept.push(note(`restates ${label(origin.o)} (counted there): ${f.message.slice(0, 160)}`, { file: f.file, line: f.line }));
    }
    c.findings = kept;
  }
  return { cells: out, echoes: [...echoes.values()] };
}

/** Same layer, same file:line, more than one lens: the high-confidence set. */
export function corroborated(cells: Cell[]): Array<{ at: string; layer: Layer; lenses: Lens[] }> {
  const seen = new Map<string, { at: string; layer: Layer; lenses: Set<Lens> }>();
  for (const c of cells) for (const f of c.findings) {
    if (!f.file || f.line === undefined || f.severity === 'note') continue;
    const k = `${c.layer}:${f.file}:${f.line}`;
    const e = seen.get(k) ?? { at: `${f.file}:${f.line}`, layer: c.layer, lenses: new Set<Lens>() };
    e.lenses.add(c.lens);
    seen.set(k, e);
  }
  return [...seen.values()].filter((e) => e.lenses.size > 1).map((e) => ({ at: e.at, layer: e.layer, lenses: [...e.lenses] }));
}

// ---------- verdict ----------

export function summarize(cells: Cell[], capped: boolean): Verdict['summary_status'] {
  if (capped || cells.some((c) => c.status === 'ESCALATE')) return 'ESCALATE_HUMAN';
  if (cells.some((c) => c.status === 'FAIL')) return 'FAIL';
  if (cells.some((c) => c.status === 'UNVERIFIED')) return 'PARTIAL_UNVERIFIED';
  return 'PASS';
}

export async function review(cfg: HarnessConfig, opts: { base?: string; intention?: string; resetRounds?: boolean; fresh?: boolean; reselect?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const outDir = outPath(cfg, 'review');
  const promptDir = join(outDir, 'prompts');
  rmSync(promptDir, { recursive: true, force: true });
  mkdirSync(promptDir, { recursive: true });

  const env = opts.env ?? process.env;
  let r = routing(env);
  const scope = reviewScope(cfg, opts.base);
  let selection: Selection | null = null;
  if (r.configured) {
    selection = await selectModels(r, join(outDir, 'model-plan.json'), env, !!opts.reselect);
    if (!selection.ok || !selection.tiers) r = { ...r, configured: false, reason: selection.reason ?? 'model selection failed' };
  }
  const layer1 = await runLayer1(cfg);
  const rt = runtimeEvidence(cfg, scope.head);
  const reviewRunId = `review_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
  const runtimeRunId = rt.usable ? rt.summary?.run_id ?? null : null;
  const pf = preflight(cfg, layer1, rt);

  const incidents = await incidentCell(cfg);
  const raw: Cell[] = [...layer1Cells(cfg, layer1, scope), ...runtimeCells(cfg, rt), incidents];
  if (!pf.has_bdr) raw.push({ layer: 3, lens: 'history', model: 'preflight', status: 'UNVERIFIED', findings: [note(`${cfg.bdr} missing: the History column has no ledger to read`)] });
  const reinforceStatus = `${incidents.status}\n${incidents.findings.map((f) => `- [${f.severity}] ${f.message}`).join('\n')}`;
  const maxCost = Number(env.REVIEW_MAX_COST_USD);
  const llm = await llmCells(cfg, scope, r, rt, promptDir, reinforceStatus, {
    tiers: r.configured ? selection?.tiers ?? null : null,
    fingerprint: scope.fingerprint,
    fresh: !!opts.fresh || env.REVIEW_FRESH === '1',
    maxCostUsd: maxCost > 0 ? maxCost : null,
    env,
  });
  raw.push(...llm.cells);
  const { cells, echoes } = dedupeUpward(raw);
  cells.sort((a, b) => a.layer - b.layer || LENSES.indexOf(a.lens) - LENSES.indexOf(b.lens));

  const blockers = cells.flatMap((c) => c.findings).filter((f) => f.severity === 'blocker').length;
  const llmRan = llm.calls.some((c) => !c.resumed);
  const round = nextRound(join(outDir, 'rounds.json'), `${scope.base ?? 'root'}`, scope.fingerprint, blockers, !!opts.resetRounds);
  const capped = llmRan && blockers > 0 && round.n >= cfg.review.maxRounds;
  const pages = intentionsInScope(cfg, scope);
  const intentionPage = opts.intention ?? pages[pages.length - 1]?.file ?? null;
  const modelSelection: ModelSelection | undefined = selection?.ok && selection.tiers
    ? { mode: selection.mode, selector_model: selection.selector_model, cached: selection.cached, tiers: selection.tiers }
    : undefined;
  const usage = sumUsage([...cells.map((c) => c.usage), !selection?.cached ? selection?.usage ?? undefined : undefined]);

  const verdict: Verdict = {
    commit_sha: scope.head,
    review_run_id: reviewRunId,
    runtime_run_id: runtimeRunId,
    diff_fingerprint: scope.fingerprint,
    intention_page: intentionPage,
    generator_model: r.generator,
    default_reviewer_model: r.configured && selection?.tiers ? selection.tiers.general : `none (${r.reason})`,
    ...(modelSelection ? { model_selection: modelSelection } : {}),
    ...(usage ? { usage } : {}),
    preflight: pf,
    cells,
    summary_status: summarize(cells, capped),
  };
  const errors = validator(REVIEW_VERDICT_SCHEMA)(verdict);
  if (errors.length) throw new Error(`internal error: verdict violates review-verdict.schema.json: ${errors.join('; ')}`);

  const restates = (f: Finding): boolean => f.message.startsWith('restates ');
  const ledger: LedgerRow[] = [];
  for (const c of cells) {
    const models = new Set(c.model.split(','));
    const freshCalls = llm.calls.filter((call) => call.cell === `L${c.layer}/${c.lens}` && !call.resumed && models.has(call.model));
    if (!freshCalls.length) continue;
    const spent = sumUsage(freshCalls.map((call) => call.usage)) ?? emptyUsage();
    ledger.push({
      ts: new Date().toISOString(), review_run_id: reviewRunId, commit: scope.head, diff_fingerprint: scope.fingerprint,
      intention: intentionPage, round: round.n, layer: c.layer, lens: c.lens, generator_model: r.generator, reviewer_model: c.model, status: c.status,
      origin_blockers: c.findings.filter((f) => f.severity === 'blocker' && !restates(f)).length,
      origin_warnings: c.findings.filter((f) => f.severity === 'warning' && !restates(f)).length,
      echoed_restatements: c.findings.filter(restates).length,
      calls: freshCalls.length, prompt_tokens: spent.prompt_tokens, cached_tokens: spent.cached_tokens ?? 0,
      completion_tokens: spent.completion_tokens, reasoning_tokens: spent.reasoning_tokens ?? 0,
      cost_usd: spent.cost_usd ?? null, latency_ms: spent.latency_ms,
    });
  }
  if (selection?.usage && !selection.cached) {
    const spent = selection.usage;
    ledger.push({
      ts: new Date().toISOString(), review_run_id: reviewRunId, commit: scope.head, diff_fingerprint: scope.fingerprint,
      intention: intentionPage, round: round.n, layer: null, lens: 'selector', generator_model: r.generator,
      reviewer_model: selection.selector_model ?? 'selector', status: selection.ok ? 'PASS' : 'UNVERIFIED',
      origin_blockers: 0, origin_warnings: 0, echoed_restatements: 0, calls: 1,
      prompt_tokens: spent.prompt_tokens, cached_tokens: spent.cached_tokens ?? 0, completion_tokens: spent.completion_tokens,
      reasoning_tokens: spent.reasoning_tokens ?? 0, cost_usd: spent.cost_usd ?? null, latency_ms: spent.latency_ms,
    });
  }
  appendLedger(join(outDir, 'ledger.jsonl'), ledger);

  const report = {
    verdict: 'verdict.json',
    run: { review_run_id: reviewRunId, runtime_run_id: runtimeRunId, runtime_commit: rt.summary?.commit ?? null, commit: scope.head, diff_fingerprint: scope.fingerprint },
    scope: { base: scope.base, head: scope.head, files: scope.changed.length, added: scope.added, removed: scope.removed, fingerprint: scope.fingerprint },
    routing: { configured: r.configured, reason: r.reason, base_url: r.baseUrl, generator: r.generator, default_model: r.defaultModel, fast_model: r.fastModel, security_model: r.securityModel, selector_model: selection?.selector_model ?? r.selectorModel, mode: selection?.mode ?? null },
    model_selection: modelSelection ?? null,
    runtime_evidence: { usable: rt.usable, reason: rt.reason },
    layer1: { status: layer1.status, checks: layer1.checks.map((c) => ({ id: c.id, status: c.status, note: c.note })) },
    risk_gate: llm.plan,
    round: { n: round.n, max: cfg.review.maxRounds, capped, counted: llmRan },
    upward_summaries: llm.upward,
    high_confidence: corroborated(cells),
    upward_echoes: echoes,
    checkpointed_usage: llm.checkpointed,
    cells: cells.map((c) => ({
      cell: `L${c.layer}/${c.lens}`, model: c.model, status: c.status, review_run_id: reviewRunId, runtime_run_id: runtimeRunId, commit: scope.head, diff_fingerprint: scope.fingerprint,
      calls: llm.calls.filter((x) => x.cell === `L${c.layer}/${c.lens}` && new Set(c.model.split(',')).has(x.model)).length,
      usage: c.usage ?? null,
    })),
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
  const sel = v.model_selection;
  console.log(`routing: ${report.routing.configured ? `mode=${sel?.mode ?? 'pinned'} leaf=${sel?.tiers?.leaf_fast ?? report.routing.default_model} general=${sel?.tiers?.general ?? report.routing.default_model} security=${sel?.tiers?.security_deep ?? report.routing.security_model ?? report.routing.default_model} generator=${report.routing.generator ?? '(unset)'}${sel?.cached ? ' (plan cached)' : ''}` : report.routing.reason}`);
  console.log('');
  const usageTail = (u?: Usage): string => {
    if (!u) return '';
    const cost = typeof u.cost_usd === 'number' ? ` $${u.cost_usd.toFixed(4)}` : '';
    const tps = u.latency_ms > 0 ? ` ${(u.completion_tokens / (u.latency_ms / 1000)).toFixed(1)} tok/s` : '';
    return `  ${u.prompt_tokens + u.completion_tokens} tok${cost}${tps}${u.resumed ? ' [resumed]' : ''}`;
  };
  for (const c of v.cells) {
    const blockers = c.findings.filter((f) => f.severity === 'blocker').length;
    const restated = c.findings.filter((f) => f.message.startsWith('restates ')).length;
    console.log(`  L${c.layer} ${c.lens.padEnd(13)} ${c.status.padEnd(10)} ${c.model}${blockers ? `  (${blockers} blocker${blockers > 1 ? 's' : ''})` : ''}${restated ? `  (${restated} restated below)` : ''}${usageTail(c.usage)}`);
    for (const f of c.findings.filter((x) => x.severity !== 'note').slice(0, 4)) {
      console.log(`      ${f.severity === 'blocker' ? '✗' : '!'} [${f.action}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} ` : ''}${f.message.slice(0, 200)}`);
    }
  }
  for (const s of report.risk_gate.skipped) console.log(`  skipped: ${s}`);
  if (report.round.counted) console.log(`round ${report.round.n}/${report.round.max}${report.round.capped ? ' — cap reached, escalating to a human' : ''}`);
  const unverified = v.cells.filter((c) => c.status === 'UNVERIFIED').length;
  console.log(`\nreview: ${v.summary_status} — ${v.cells.length} cells, ${unverified} UNVERIFIED, ${report.prompts.length} prompt slices -> ${outDir}/verdict.json`);
  if (v.usage) console.log(`spend: ${v.usage.prompt_tokens + v.usage.completion_tokens} tok${typeof v.usage.cost_usd === 'number' ? ` $${v.usage.cost_usd.toFixed(4)}` : ''}${v.usage.latency_ms > 0 ? ` ${(v.usage.completion_tokens / (v.usage.latency_ms / 1000)).toFixed(1)} tok/s` : ''}${v.usage.resumed ? ' [resumed]' : ''}`);
  if (!report.routing.configured) console.log('LLM cells were NOT executed. Set REVIEW_BASE_URL and REVIEW_API_KEY (REVIEW_MODEL=auto selects seats) to run them; prompt slices are in .logs/review/prompts/.');
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const cfg = loadConfig();
  const { verdict, report, routing: r, outDir } = await review(cfg, {
    base: arg('--base'), intention: arg('--intention'), resetRounds: argv.includes('--reset-rounds'),
    fresh: argv.includes('--fresh'), reselect: argv.includes('--reselect'),
  });
  print(verdict, report, outDir);
  if (refused(r)) process.exit(2);
  const code = { PASS: 0, PARTIAL_UNVERIFIED: argv.includes('--require-llm') || process.env.REVIEW_REQUIRE_LLM === '1' ? 4 : 0, FAIL: 1, ESCALATE_HUMAN: 3 }[verdict.summary_status];
  process.exit(code);
}
