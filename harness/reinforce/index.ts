// Three-Door Bug Reinforcer. An escaped bug is closed only when all three doors are locked:
//   1. a provenance-stamped regression test,
//   2. a sharper zero-token gate (trace budget or Layer-1 rule) that flags the captured trace,
//   3. a permanent purpose-scoped catalog scenario.
// "Locked" is proven, not declared: in full mode each door passes on HEAD and the
// regression test and catalog scenario FAIL in a scratch copy with the pre-fix patch applied.
//
// Usage:
//   node harness/reinforce/index.ts [--check] [--id INC-001]
//   node harness/reinforce/index.ts new --id INC-002 --slug short-name --trace <file.jsonl> --intention <intention/...#J1>
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, outPath, type Budgets, type HarnessConfig } from '../lib/config.ts';
import { readJsonl } from '../lib/files.ts';
import { bdrSections, loadIntentions } from '../lib/intention.ts';
import { run } from '../lib/proc.ts';
import { validateJsonlFile } from '../lib/schema.ts';
import type { Span } from '../logger/index.ts';
import { checkBudgets } from '../verify/trace-budget.ts';

export interface Incident {
  id: string;
  title: string;
  intention_ref: string;
  trace: string;
  pre_fix_patch: string | null;
  reproduce?: string;
  ledgers?: { superseded?: string[]; added?: string[] };
  missed_seam?: string;
  missed_cell?: string;
  doors: {
    regression_test: { file: string; command: string[] } | null;
    gate: { kind: 'trace-budget'; rule: string; budget: string } | { kind: 'layer1'; rule: string } | null;
    catalog: { file: string; scenario: string } | null;
  };
}

type Verdict = 'LOCKED' | 'OPEN' | 'UNPROVEN';
interface Check { name: string; ok: boolean; detail: string }
interface DoorResult { door: 1 | 2 | 3; name: string; verdict: Verdict; checks: Check[] }
interface Report {
  incident: string; dir: string; mode: 'check' | 'full'; status: 'LOCKED' | 'OPEN' | 'UNPROVEN';
  evidence: Check[]; doors: DoorResult[]; finished_at: string;
}

const SCRATCH_EXCLUDE = new Set(['.git', 'node_modules', '.logs', '.data', '.cursor', '.claude']);
const NODE = [process.execPath, '--disable-warning=ExperimentalWarning'];

function door(n: 1 | 2 | 3, name: string, checks: Check[], fullRun: boolean, hasReplay: boolean): DoorResult {
  const verdict: Verdict = checks.some((c) => !c.ok) ? 'OPEN' : fullRun || !hasReplay ? 'LOCKED' : 'UNPROVEN';
  return { door: n, name, verdict, checks };
}

function provenance(cfg: HarnessConfig, file: string, inc: Incident): Check {
  const abs = join(cfg.root, file);
  if (!existsSync(abs)) return { name: 'file exists', ok: false, detail: `${file} is missing` };
  const head = readFileSync(abs, 'utf8').split('\n').slice(0, 3).join('\n');
  const ok = /\/\/\s*Intention:\s*intention\/\S+#J\d+/i.test(head) && (head.includes(inc.id) || head.includes(inc.intention_ref));
  return { name: 'provenance header', ok, detail: ok ? head.split('\n')[0] ?? '' : `${file} needs "// Intention: ${inc.intention_ref} | BDR-NNN | Bug: ${inc.id}" on line 1` };
}

/**
 * Door 1 must replay its own regression file alone (BDR-014): a suite glob or a second test file lets
 * ordering side effects or a sibling failure stand in for the regression test going red on pre-fix code.
 */
export function isolation(t: { file: string; command: string[] }): Check {
  const testArgs = t.command.filter((a) => /\.test\.[cm]?[jt]s$/.test(a) || /[*?]/.test(a));
  const ok = t.command.includes('--test') && testArgs.length === 1 && testArgs[0] === t.file;
  return {
    name: 'replays its regression file in isolation',
    ok,
    detail: ok ? t.command.slice(1).join(' ') : `command must run exactly ${t.file} with --test (found: ${testArgs.join(', ') || 'no test file'})`,
  };
}

function evidence(cfg: HarnessConfig, dir: string, inc: Incident): { checks: Check[]; spans: Span[] } {
  const checks: Check[] = [];
  const tracePath = join(dir, inc.trace);
  let spans: Span[] = [];
  if (!existsSync(tracePath)) {
    checks.push({ name: 'captured trace', ok: false, detail: `${inc.trace} missing` });
  } else {
    const v = validateJsonlFile(tracePath);
    spans = readJsonl(tracePath).lines as Span[];
    const cids = new Set(spans.map((s) => s.correlation_id));
    checks.push({ name: 'captured trace conforms to trace-span.schema.json', ok: v.lines > 0 && !v.errors.length, detail: v.errors[0] ?? `${v.lines} spans, correlation ${[...cids].join(', ')}` });
    checks.push({ name: 'single correlation id', ok: cids.size === 1, detail: `${cids.size} correlation id(s)` });
  }

  const [page, anchor] = inc.intention_ref.split('#');
  const intention = loadIntentions(cfg.root, cfg.intentionDir).find((i) => i.file === page);
  const journey = intention?.journeys.find((j) => j.id.toLowerCase() === (anchor ?? '').toLowerCase());
  checks.push({ name: 'intention reference resolves', ok: !!journey, detail: journey ? `${inc.intention_ref} — ${journey.title}` : `${inc.intention_ref} not found in ${cfg.intentionDir}/` });

  const ledger = bdrSections(cfg.root, cfg.bdr);
  const adrs = existsSync(join(cfg.root, cfg.adrDir)) ? readdirSync(join(cfg.root, cfg.adrDir)) : [];
  for (const id of inc.ledgers?.added ?? []) {
    const ok = id.startsWith('ADR-') ? adrs.some((f) => f.startsWith(`${id}-`)) : !!ledger && new RegExp(`^- ${id}\\b`, 'm').test(ledger.current + ledger.open);
    checks.push({ name: `ledger records ${id}`, ok, detail: ok ? 'present' : `${id} not found in ${id.startsWith('ADR-') ? cfg.adrDir : `${cfg.bdr} Current/Open`}` });
  }
  for (const id of inc.ledgers?.superseded ?? []) {
    const ok = !!ledger && new RegExp(`^- ${id} -> superseded by`, 'm').test(ledger.superseded) && !new RegExp(`^- ${id}\\b`, 'm').test(ledger.current);
    checks.push({ name: `ledger supersedes ${id}`, ok, detail: ok ? 'moved to Superseded' : `${id} must leave Current and appear under Superseded` });
  }
  if (inc.pre_fix_patch) {
    const ok = existsSync(join(dir, inc.pre_fix_patch));
    checks.push({ name: 'pre-fix patch captured', ok, detail: ok ? inc.pre_fix_patch : `${inc.pre_fix_patch} missing` });
  }
  return { checks, spans };
}

function gateDoor(cfg: HarnessConfig, inc: Incident, spans: Span[]): Check[] {
  const gate = inc.doors.gate;
  if (!gate) return [{ name: 'gate declared', ok: false, detail: 'doors.gate is null — add a trace budget or Layer-1 rule' }];
  if (gate.kind === 'trace-budget') {
    const key = gate.budget.split('.').pop() as keyof Budgets;
    const budgets = cfg.runtime.budgets;
    if (!(key in budgets)) return [{ name: 'budget configured', ok: false, detail: `${gate.budget} is not in ${'runtime.budgets'}` }];
    const hits = checkBudgets(spans, budgets).filter((v) => v.rule === gate.rule);
    const without = checkBudgets(spans, { ...budgets, [key]: Number.POSITIVE_INFINITY });
    return [
      { name: 'budget configured', ok: true, detail: `${gate.budget} = ${budgets[key]}` },
      { name: 'gate flags the captured trace', ok: hits.length > 0, detail: hits[0]?.message ?? `rule ${gate.rule} did not fire on the escaped trace` },
      { name: 'trace was green without this gate (it escaped)', ok: without.length === 0, detail: without.length ? `other budgets already fail: ${without.map((v) => v.rule).join(', ')}` : 'no other budget fires' },
    ];
  }
  const declared = cfg.layer1.unsafePatterns.some((p) => p.id === gate.rule);
  return [{ name: 'Layer-1 rule configured', ok: declared, detail: declared ? `layer1.unsafePatterns: ${gate.rule}` : `${gate.rule} not in layer1.unsafePatterns` }];
}

function scratchCopy(cfg: HarnessConfig): string {
  const dir = mkdtempSync(join(tmpdir(), 'intention-loop-reinforce-'));
  for (const entry of readdirSync(cfg.root)) {
    if (SCRATCH_EXCLUDE.has(entry)) continue;
    cpSync(join(cfg.root, entry), join(dir, entry), { recursive: true });
  }
  if (existsSync(join(cfg.root, 'node_modules'))) symlinkSync(join(cfg.root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}

async function runCatalog(root: string, scenario: string): Promise<{ status: string; detail: string }> {
  const res = await run([...NODE, 'harness/verify/runtime.ts', '--only', scenario], { cwd: root, timeoutMs: 180_000 });
  const slug = scenario.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  const file = join(root, loadConfig(root).outDir, 'verify', `runtime-${slug}.json`);
  if (!existsSync(file)) return { status: 'ERROR', detail: (res.stderr || res.stdout).trim().split('\n').slice(-3).join(' ') };
  const summary = JSON.parse(readFileSync(file, 'utf8')) as { scenarios: Array<{ id: string; status: string; error: string | null; budget_violations: Array<{ rule: string }>; trace_file: string }> };
  const s = summary.scenarios.find((x) => x.id === scenario);
  if (!s) return { status: 'ERROR', detail: `scenario ${scenario} did not run` };
  const why = [s.error, ...s.budget_violations.map((v) => `budget ${v.rule}`)].filter(Boolean).join('; ');
  return { status: s.status, detail: `${s.status}${why ? ` — ${why}` : ''} (trace ${s.trace_file})` };
}

export async function reinforce(cfg: HarnessConfig, incidentDir: string, full: boolean): Promise<Report> {
  const dir = join(cfg.root, incidentDir);
  const inc = JSON.parse(readFileSync(join(dir, 'incident.json'), 'utf8')) as Incident;
  const { checks: ev, spans } = evidence(cfg, dir, inc);
  const t = inc.doors.regression_test;
  const c = inc.doors.catalog;
  const canReplay = full && !!inc.pre_fix_patch && existsSync(join(dir, inc.pre_fix_patch));

  const d1: Check[] = t ? [provenance(cfg, t.file, inc), isolation(t)] : [{ name: 'regression test declared', ok: false, detail: 'doors.regression_test is null' }];
  const d2 = gateDoor(cfg, inc, spans);
  const d3: Check[] = c ? [provenance(cfg, c.file, inc)] : [{ name: 'catalog scenario declared', ok: false, detail: 'doors.catalog is null' }];
  if (c) {
    const underCatalog = c.file.startsWith(`${cfg.catalogsDir}/`) && /^(misuse|owasp)\//.test(c.file.slice(cfg.catalogsDir.length + 1));
    d3.push({ name: 'lives in a permanent misuse/ or owasp/ catalog', ok: underCatalog, detail: c.file });
    const listed = await run([...NODE, 'harness/verify/runtime.ts', '--list'], { cwd: cfg.root, timeoutMs: 60_000 });
    const registered = listed.stdout.split('\n').some((l) => l.split(/\s+/)[0] === c.scenario);
    d3.push({ name: 'scenario is registered with the runtime runner', ok: registered, detail: registered ? c.scenario : `${c.scenario} not in runtime --list` });
  }

  if (full) {
    if (t) {
      const head = await run(t.command, { cwd: cfg.root, timeoutMs: 120_000 });
      d1.push({ name: 'passes on HEAD', ok: head.code === 0, detail: `exit ${head.code}` });
    }
    if (c) {
      const head = await runCatalog(cfg.root, c.scenario);
      d3.push({ name: 'passes on HEAD (real server + browser)', ok: head.status === 'PASS', detail: head.detail });
    }
    if (!canReplay) {
      d1.push({ name: 'fails on pre-fix code', ok: false, detail: 'no pre_fix_patch captured — cannot prove the test would have caught the bug' });
    } else {
      const scratch = scratchCopy(cfg);
      try {
        const patch = await run(['git', 'apply', '--whitespace=nowarn', join(dir, inc.pre_fix_patch as string)], { cwd: scratch });
        if (patch.code !== 0) {
          const msg = patch.code === 127
            ? 'git is not installed: cannot replay the pre-fix patch'
            : `pre-fix patch no longer applies: ${patch.stderr.trim().split('\n')[0]}`;
          d1.push({ name: 'fails on pre-fix code', ok: false, detail: msg });
          if (c) d3.push({ name: 'fails on pre-fix code', ok: false, detail: msg });
        } else {
          if (t) {
            const pre = await run(t.command, { cwd: scratch, timeoutMs: 120_000 });
            const firstFail = (pre.stdout + pre.stderr).split('\n').find((l) => /^not ok|AssertionError|Expected/.test(l.trim()))?.trim() ?? '';
            d1.push({ name: 'fails on pre-fix code (alone)', ok: pre.code !== 0, detail: `exit ${pre.code}${firstFail ? ` — ${firstFail.slice(0, 160)}` : ''}` });
          }
          if (c) {
            const pre = await runCatalog(scratch, c.scenario);
            d3.push({ name: 'fails on pre-fix code (real server + browser)', ok: pre.status === 'FAIL', detail: pre.detail });
          }
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  }

  const doors = [
    door(1, 'regression test', d1, full, true),
    door(2, inc.doors.gate?.kind === 'layer1' ? 'Layer-1 rule' : 'trace budget', d2, full, false),
    door(3, 'catalog scenario', d3, full, true),
  ];
  const status = ev.some((x) => !x.ok) || doors.some((d) => d.verdict === 'OPEN') ? 'OPEN' : doors.some((d) => d.verdict === 'UNPROVEN') ? 'UNPROVEN' : 'LOCKED';
  return { incident: inc.id, dir: incidentDir, mode: full ? 'full' : 'check', status, evidence: ev, doors, finished_at: new Date().toISOString() };
}

function scaffold(cfg: HarnessConfig, args: Map<string, string>): void {
  const id = args.get('id'); const slug = args.get('slug'); const trace = args.get('trace'); const ref = args.get('intention');
  if (!id || !/^INC-\d{3,}$/.test(id) || !slug || !trace || !ref) {
    throw new Error('usage: reinforce new --id INC-NNN --slug short-name --trace <file.jsonl> --intention <intention/NNN-x.html#J1>');
  }
  const dir = join(cfg.root, cfg.incidentsDir, `${id}-${slug}`);
  if (existsSync(dir)) throw new Error(`${dir} already exists`);
  const spans = readJsonl(trace).lines as Span[];
  const v = validateJsonlFile(trace);
  if (v.errors.length) throw new Error(`trace does not conform to trace-span.schema.json: ${v.errors[0]}`);
  mkdirSync(dir, { recursive: true });
  cpSync(trace, join(dir, 'trace.jsonl'));
  const hits = checkBudgets(spans, cfg.runtime.budgets);
  const incident: Incident = {
    id, title: 'TODO: one line, user-visible symptom', intention_ref: ref, trace: 'trace.jsonl', pre_fix_patch: null,
    ledgers: { superseded: [], added: [] },
    missed_seam: 'TODO: the seam the intention was silent about', missed_cell: 'TODO: Layer x Lens that should have caught it',
    doors: { regression_test: null, gate: hits[0] ? { kind: 'trace-budget', rule: hits[0].rule, budget: 'runtime.budgets.TODO' } : null, catalog: null },
  };
  writeFileSync(join(dir, 'incident.json'), `${JSON.stringify(incident, null, 2)}\n`);
  console.log(`created ${dir}`);
  console.log(hits.length ? `existing budgets already flag this trace: ${hits.map((h) => h.rule).join(', ')} — a gate exists; ask why it did not run where the bug escaped` : 'no existing budget flags this trace — door 2 needs a new budget or Layer-1 rule');
  console.log(`next: save the fix as a reverse patch (git diff <fix>^ <fix> -R -- app/ > ${join(cfg.incidentsDir, `${id}-${slug}`, 'pre-fix.patch')}), then fill in doors and run npm run reinforce`);
}

function print(r: Report): void {
  const mark = (ok: boolean): string => (ok ? '✓' : '✗');
  console.log(`\n${r.incident} (${r.dir}) — ${r.status}${r.mode === 'check' ? ' [check mode: pre-fix replay skipped]' : ''}`);
  for (const e of r.evidence) console.log(`  ${mark(e.ok)} evidence: ${e.name} — ${e.detail}`);
  for (const d of r.doors) {
    console.log(`  Door ${d.door} · ${d.name}: ${d.verdict}`);
    for (const c of d.checks) console.log(`      ${mark(c.ok)} ${c.name} — ${c.detail}`);
  }
}

if (import.meta.main) {
  const cfg = loadConfig();
  const argv = process.argv.slice(2);
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) if (argv[i]?.startsWith('--') && argv[i + 1] && !argv[i + 1]?.startsWith('--')) args.set((argv[i] as string).slice(2), argv[++i] as string);
  if (argv[0] === 'new') {
    scaffold(cfg, args);
    process.exit(0);
  }
  const full = !argv.includes('--check');
  const root = join(cfg.root, cfg.incidentsDir);
  const dirs = existsSync(root)
    ? readdirSync(root).filter((d) => existsSync(join(root, d, 'incident.json')) && (!args.get('id') || d.startsWith(`${args.get('id')}-`))).sort()
    : [];
  if (!dirs.length) {
    console.log(`reinforce: no incidents under ${cfg.incidentsDir}/ — nothing has escaped yet`);
    process.exit(0);
  }
  const reports: Report[] = [];
  for (const d of dirs) {
    const r = await reinforce(cfg, join(cfg.incidentsDir, d), full);
    print(r);
    reports.push(r);
  }
  const out = outPath(cfg, 'reinforce', full ? 'report.json' : 'report-check.json');
  mkdirSync(join(out, '..'), { recursive: true });
  writeFileSync(out, JSON.stringify({ mode: full ? 'full' : 'check', reports }, null, 2));
  const open = reports.filter((r) => r.status === 'OPEN');
  console.log(`\nreinforce: ${reports.length - open.length}/${reports.length} incident(s) ${full ? 'LOCKED' : 'statically sound'} -> ${out}`);
  process.exit(open.length ? 1 : 0);
}
