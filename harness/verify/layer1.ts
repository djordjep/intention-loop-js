// Layer-1 zero-token gate runner: typecheck, import boundaries, unsafe patterns,
// secrets, adaptive CSS, intention hooks/freeze, test provenance — with a
// brownfield quarantine baseline that only ratchets down.
// Usage: node harness/verify/layer1.ts [--update-baseline]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig, outPath, type HarnessConfig } from '../lib/config.ts';
import { matchesAny, readText, walk } from '../lib/files.ts';
import { loadIntentions } from '../lib/intention.ts';
import { git, gitIgnored, MAIN_BRANCHES, mergeBases, run } from '../lib/proc.ts';
import { checkBoundaries, checkCss, checkPatterns, checkProvenance, checkSecrets, type Violation } from './layer1-rules.ts';

export interface BaselineEntry { file: string; rule: string; count: number; reason: string; since?: string }
export interface Baseline { $comment?: string; quarantine: BaselineEntry[] }
export interface CheckResult { id: string; status: 'PASS' | 'FAIL' | 'SKIPPED'; ms: number; violations: Violation[]; note?: string }
export interface Layer1Report {
  status: 'PASS' | 'FAIL';
  checks: CheckResult[];
  quarantined: Array<BaselineEntry & { current: number }>;
  stale: Array<BaselineEntry & { current: number }>;
  touched: string[] | null;
  failures: Violation[];
}

const BINARY = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|db|sqlite|zip|gz)$/i;

/**
 * Files changed vs LAYER1_BASE (default: merge-base with main, so commits already made on a
 * branch still count as touched; else HEAD) plus untracked files. Null when there is no git history.
 */
export function touchedFiles(root: string, base = process.env.LAYER1_BASE ?? freezeBase(root)?.sha ?? 'HEAD'): Set<string> | null {
  if (git(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) === null) return null;
  const changed = git(root, ['diff', '--name-only', base, '--', '.']) ?? '';
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard']) ?? '';
  const prefix = (git(root, ['rev-parse', '--show-prefix']) ?? '').trim();
  return new Set(`${changed}\n${untracked}`.split('\n').filter(Boolean).map((f) => (prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f)));
}

/**
 * The commit an intention page must already exist in to count as merged: LAYER1_FREEZE_BASE,
 * else the merge-base with the main branch. Pages added on the current branch stay editable.
 */
export function freezeBase(root: string): { ref: string; sha: string } | null {
  return mergeBases(root, process.env.LAYER1_FREEZE_BASE ? [process.env.LAYER1_FREEZE_BASE] : MAIN_BRANCHES)[0] ?? null;
}

/** A merged page (present at the base) that is modified, renamed or deleted in the working tree. */
export function frozenViolations(root: string, dir: string, base: { ref: string; sha: string }): Violation[] {
  const out = git(root, ['diff', '--name-status', '--relative', '--find-renames', base.sha, '--', dir]) ?? '';
  return out.split('\n').filter(Boolean).flatMap((line) => {
    const [status = '', from = ''] = line.split('\t');
    if (status.startsWith('A') || !/\/\d{3}-[\w-]+\.(html|md)$/.test(from)) return [];
    const what = status.startsWith('D') ? 'deleted' : status.startsWith('R') ? 'renamed' : 'modified';
    return [{ rule: 'intention-frozen', file: from, line: 1, message: `merged intention page ${what}; it is frozen since ${base.ref} — open a new numbered page and supersede in BDR.md instead` }];
  });
}

export function applyBaseline(violations: Violation[], baseline: Baseline, touched: Set<string> | null) {
  const groups = new Map<string, Violation[]>();
  for (const v of violations) {
    const key = `${v.file}\u0000${v.rule}`;
    groups.set(key, [...(groups.get(key) ?? []), v]);
  }
  const failures: Violation[] = [];
  const quarantined: Array<BaselineEntry & { current: number }> = [];
  for (const [key, group] of groups) {
    const [file, rule] = key.split('\u0000') as [string, string];
    const entry = baseline.quarantine.find((e) => e.file === file && e.rule === rule);
    if (!entry) { failures.push(...group); continue; }
    if (touched?.has(file)) {
      failures.push(...group.map((v) => ({ ...v, message: `${v.message} [quarantine lifted: file touched in this diff]` })));
    } else if (group.length > entry.count) {
      failures.push(...group.map((v) => ({ ...v, message: `${v.message} [baseline allows ${entry.count}, found ${group.length}]` })));
    } else {
      quarantined.push({ ...entry, current: group.length });
    }
  }
  const stale = baseline.quarantine
    .map((e) => ({ ...e, current: groups.get(`${e.file}\u0000${e.rule}`)?.length ?? 0 }))
    .filter((e) => e.current < e.count);
  return { failures, quarantined, stale };
}

async function typecheck(cfg: HarnessConfig): Promise<CheckResult> {
  if (!cfg.layer1.typecheck) return { id: 'typecheck', status: 'SKIPPED', ms: 0, violations: [], note: 'no typecheck command configured' };
  const res = await run(cfg.layer1.typecheck, { cwd: cfg.root, timeoutMs: 180_000 });
  const violations: Violation[] = [];
  for (const m of `${res.stdout}\n${res.stderr}`.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+: .+)$/gm)) {
    violations.push({ rule: 'typecheck', file: m[1] as string, line: Number(m[2]), message: m[3] as string });
  }
  if (res.code !== 0 && !violations.length) violations.push({ rule: 'typecheck', file: '(tsc)', line: 0, message: (res.stdout + res.stderr).trim().slice(0, 500) });
  return { id: 'typecheck', status: violations.length ? 'FAIL' : 'PASS', ms: res.ms, violations };
}

function timed(id: string, fn: () => Violation[], note?: string): CheckResult {
  const t = performance.now();
  const violations = fn();
  return { id, status: violations.length ? 'FAIL' : 'PASS', ms: Math.round(performance.now() - t), violations, note };
}

export async function runLayer1(cfg: HarnessConfig, opts: { updateBaseline?: boolean } = {}): Promise<Layer1Report> {
  const { root, layer1 } = cfg;
  const files = walk(root);
  const sources = files.filter((f) => matchesAny(f, layer1.sourceGlobs) && /\.(ts|js|mjs)$/.test(f));
  const touched = touchedFiles(root);
  const checks: CheckResult[] = [await typecheck(cfg)];

  checks.push(timed('import-boundaries', () => sources.flatMap((f) => checkBoundaries(f, readText(root, f), layer1.boundaries))));
  checks.push(timed('unsafe-patterns', () => files.filter((f) => !BINARY.test(f))
    .flatMap((f) => checkPatterns(f, readText(root, f), layer1.unsafePatterns))));
  checks.push(timed('secret-scan', () => {
    const candidates = files.filter((f) => !BINARY.test(f) && !matchesAny(f, layer1.secretScan.exclude));
    const ignored = gitIgnored(root, candidates);
    return candidates.filter((f) => !ignored.has(f)).flatMap((f) => checkSecrets(f, readText(root, f)));
  }, 'gitignored untracked files (local .env) are skipped'));
  checks.push(timed('adaptive-css-tokens', () => files.filter((f) => matchesAny(f, layer1.css.globs))
    .flatMap((f) => checkCss(f, readText(root, f)))));
  checks.push(timed('provenance-headers', () => files.filter((f) => matchesAny(f, layer1.provenance.globs))
    .flatMap((f) => checkProvenance(f, readText(root, f)))));
  checks.push(timed('intention-hooks', () => loadIntentions(root, cfg.intentionDir).flatMap((i) =>
    i.missingHooks.map((h) => ({ rule: 'intention-hooks', file: i.file, line: 1, message: `missing semantic hook ${h}` })))));

  const base = freezeBase(root);
  checks.push(base
    ? timed('intention-frozen', () => frozenViolations(root, cfg.intentionDir, base), `frozen = already on ${base.ref}`)
    : { id: 'intention-frozen', status: 'SKIPPED', ms: 0, violations: [], note: 'no git history: freeze check needs a base commit' });

  const baselinePath = join(root, layer1.baseline);
  const baseline: Baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : { quarantine: [] };
  const all = checks.flatMap((c) => c.violations);
  const { failures, quarantined, stale } = applyBaseline(all, baseline, touched);
  const held = new Set(quarantined.map((q) => `${q.file}\u0000${q.rule}`));
  for (const c of checks) {
    if (c.status === 'FAIL' && c.violations.every((v) => held.has(`${v.file}\u0000${v.rule}`))) {
      c.status = 'PASS';
      c.note = `${c.violations.length} legacy violation(s) quarantined by baseline`;
    }
  }

  if (opts.updateBaseline && stale.length) {
    baseline.quarantine = baseline.quarantine
      .map((e) => ({ ...e, count: Math.min(e.count, stale.find((s) => s.file === e.file && s.rule === e.rule)?.current ?? e.count) }))
      .filter((e) => e.count > 0);
    writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n');
  }

  return { status: failures.length ? 'FAIL' : 'PASS', checks, quarantined, stale, touched: touched ? [...touched].sort() : null, failures };
}

if (import.meta.main) {
  const cfg = loadConfig();
  const report = await runLayer1(cfg, { updateBaseline: process.argv.includes('--update-baseline') });
  const out = outPath(cfg, 'verify', 'layer1.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2));
  for (const c of report.checks) console.log(`${c.status.padEnd(7)} ${c.id.padEnd(22)} ${String(c.ms).padStart(5)}ms${c.note ? `  (${c.note})` : ''}`);
  for (const q of report.quarantined) console.log(`QUARANTINED ${q.file} ${q.rule} ${q.current}/${q.count} — ${q.reason}`);
  for (const s of report.stale) console.log(`RATCHET     ${s.file} ${s.rule}: baseline ${s.count} -> ${s.current} (run with --update-baseline to tighten)`);
  for (const f of report.failures) console.log(`  ✗ ${f.file}:${f.line} [${f.rule}] ${f.message}`);
  console.log(`layer1: ${report.status} (${report.failures.length} blocking, ${report.quarantined.length} quarantined group(s)) -> ${out}`);
  process.exit(report.status === 'PASS' ? 0 : 1);
}
