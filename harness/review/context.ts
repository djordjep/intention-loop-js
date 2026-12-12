// Review scope (what changed) and the five Parnas-isolated context retrievers.
// Each retriever is defined as much by what it withholds as by what it shows.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessConfig } from '../lib/config.ts';
import { matchesAny, walk } from '../lib/files.ts';
import { bdrSections, loadIntentions, type Intention } from '../lib/intention.ts';
import { git, mergeBases } from '../lib/proc.ts';
import type { ScenarioResult } from '../verify/runtime.ts';

export interface Scope {
  base: string | null;
  head: string;
  changed: string[];
  added: number;
  removed: number;
  fingerprint: string;
}

export interface RuntimeSummary {
  run_id?: string; commit?: string;
  status: string; finished_at: string; partial: boolean; runtime_mode: string;
  browser: { mode: string; engine: string; version: string } | null;
  active_catalogs: string[];
  journeys: Array<{ ref: string; title: string; scenarios: string[] }>;
  uncovered_journeys: string[];
  scenarios: ScenarioResult[];
}

const MAX_SLICE = 60_000;
const clip = (s: string, n = MAX_SLICE): string => (s.length > n ? `${s.slice(0, n)}\n… [truncated ${s.length - n} chars]` : s);
const lines = (s: string | null): string[] => (s ?? '').split('\n').filter(Boolean);
const block = (title: string, body: string): string => `<context name="${title}">\n${body.trim()}\n</context>`;

/**
 * Merge-base with the integration branch (BDR-012).
 * A dirty tree sitting on that branch point reviews the working tree only — not HEAD~1.
 */
export function defaultBase(root: string): string | null {
  if (process.env.REVIEW_BASE) return process.env.REVIEW_BASE;
  const head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])?.trim();
  if (!head) return null;
  const bases = mergeBases(root);
  const branchPoint = bases.find((b) => b.sha !== head);
  if (branchPoint) return branchPoint.sha;
  const onIntegration = bases.some((b) => b.sha === head);
  const dirty = lines(git(root, ['status', '--porcelain'])).length > 0;
  if (onIntegration && dirty) return head;
  if (onIntegration && git(root, ['rev-parse', '--verify', '--quiet', 'HEAD~1^{commit}'])) return 'HEAD~1';
  return null;
}

/** Files under review. With no base (first commit / no git) the whole tree is the diff. */
export function reviewScope(cfg: HarnessConfig, baseArg?: string): Scope {
  const root = cfg.root;
  const base = baseArg ?? defaultBase(root);
  const head = git(root, ['rev-parse', 'HEAD'])?.trim() ?? 'uncommitted';
  const untracked = lines(git(root, ['ls-files', '--others', '--exclude-standard']));
  const dirty = lines(git(root, ['status', '--porcelain'])).length > 0;
  let changed: string[];
  let added = 0;
  let removed = 0;
  const countLines = (f: string): number => {
    try { return readFileSync(join(root, f), 'utf8').split('\n').length; } catch { return 0; }
  };
  if (base) {
    const numstat = lines(git(root, ['diff', '--numstat', '--relative', base]));
    changed = numstat.map((l) => l.split('\t')[2] as string);
    for (const l of numstat) {
      const [a, r] = l.split('\t');
      added += Number(a) || 0;
      removed += Number(r) || 0;
    }
    for (const f of untracked) { changed.push(f); added += countLines(f); }
  } else {
    const tracked = lines(git(root, ['ls-files']));
    changed = tracked.length || untracked.length ? [...tracked, ...untracked] : walk(root);
    for (const f of changed) added += countLines(f);
  }
  changed = [...new Set(changed)].filter((f) => existsSync(join(root, f))).sort();
  const h = createHash('sha256').update(`${base}\n${head}\n`);
  if (dirty || !base) for (const f of changed) h.update(`${f}\n`).update(readFileSync(join(root, f)));
  return { base, head: dirty ? `${head}-dirty` : head, changed, added, removed, fingerprint: h.digest('hex').slice(0, 16) };
}

/** Exported declarations only: the contract a module offers, never its body. */
export function signatures(text: string): string {
  const out: string[] = [];
  const src = text.split('\n');
  const depthOf = (s: string): number => (s.match(/[{([]/g)?.length ?? 0) - (s.match(/[})\]]/g)?.length ?? 0);
  for (let i = 0; i < src.length; i++) {
    const l = src[i] as string;
    if (/^import\s/.test(l)) { out.push(l); continue; }
    if (!/^export\s/.test(l)) continue;
    const start = i;
    const doc: string[] = [];
    for (let k = start - 1; k >= 0; k--) {
      const raw = src[k] ?? '';
      const t = raw.trim();
      if (!t) { if (doc.length) break; continue; }
      if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) { doc.unshift(raw); continue; }
      break;
    }
    if (doc.length) out.push(...doc);
    if (/^export\s+interface\s/.test(l)) {
      let depth = depthOf(l);
      while (depth > 0 && ++i < src.length && i - start < 40) depth += depthOf(src[i] as string);
      out.push(...src.slice(start, i + 1));
    } else if (/^export\s+type\s/.test(l)) {
      // A type alias ends at depth 0 on a line that neither dangles (`=`, `|`, `&`, `,`) nor is continued by a leading `|` / `&`.
      // Blank lines and comments between union arms are not the end of the alias.
      const nextCodeLine = (from: number): string => {
        let inBlock = false;
        for (let k = from; k < src.length; k++) {
          const t = (src[k] ?? '').trim();
          if (!t) continue;
          if (inBlock) { if (t.includes('*/')) inBlock = false; continue; }
          if (t.startsWith('//')) continue;
          if (t.startsWith('/*')) { if (!t.includes('*/')) inBlock = true; continue; }
          if (t.startsWith('*')) continue;
          return src[k] ?? '';
        }
        return '';
      };
      const isComment = (line: string): boolean => {
        const t = line.trim();
        return t.startsWith('//') || t.startsWith('/*') || t.startsWith('*');
      };
      let depth = 0;
      for (; i < src.length && i - start < 40; i++) {
        const cur = src[i] as string;
        if (i > start && isComment(cur)) continue;
        depth += depthOf(cur);
        const next = nextCodeLine(i + 1);
        if (depth <= 0 && (/;\s*$/.test(cur) || (!/[=|&,(<{[]\s*$/.test(cur) && !/^\s*[|&]/.test(next)))) break;
      }
      out.push(...src.slice(start, i + 1));
    } else if (/^export\s+(async\s+)?function\b|^export\s+const\s+\w+\s*=\s*(async\s*)?\(/.test(l)) {
      // Header runs to the first line ending in the body's `{` at depth 0 (return-type object literals stay balanced).
      let depth = 0;
      for (; i < src.length && i - start < 15; i++) {
        const cur = src[i] as string;
        const bodyOpen = /\{\s*$/.test(cur);
        depth += depthOf(bodyOpen ? cur.replace(/\{\s*$/, '') : cur);
        if (depth <= 0 && (bodyOpen || /;\s*$/.test(cur) || /=>\s*[^{\s]/.test(cur))) break;
      }
      const header = src.slice(start, Math.min(i, src.length - 1) + 1);
      const last = header.length - 1;
      header[last] = (header[last] as string).replace(/\s*=>\s*\{\s*$/, ' => …').replace(/\s*\{\s*$/, '').replace(/(=>)\s*[^{\s].*$/, '$1 …');
      out.push(...header);
    } else {
      out.push(l.replace(/\s*\{\s*$/, ''));
    }
  }
  return out.join('\n');
}

export interface Leaf { file: string; test: string | null; highRisk: boolean }

/** Layer-2 leaves: changed source modules, high-risk first, capped. */
export function leaves(cfg: HarnessConfig, scope: Scope): { picked: Leaf[]; dropped: string[] } {
  const all = scope.changed.filter((f) => matchesAny(f, cfg.review.sliceGlobs)).map((file): Leaf => {
    const test = file.replace(new RegExp(cfg.review.testFor.from), cfg.review.testFor.to);
    return { file, test: test !== file && existsSync(join(cfg.root, test)) ? test : null, highRisk: matchesAny(file, cfg.review.highRiskGlobs) };
  }).sort((a, b) => Number(b.highRisk) - Number(a.highRisk) || a.file.localeCompare(b.file));
  return { picked: all.slice(0, cfg.review.maxLeaves), dropped: all.slice(cfg.review.maxLeaves).map((l) => l.file) };
}

const read = (cfg: HarnessConfig, f: string): string => readFileSync(join(cfg.root, f), 'utf8');

function bdrIdsIn(text: string): string[] {
  return [...new Set(text.match(/\b(?:BDR|ADR)-\d{3}\b/g) ?? [])].sort();
}

function enginesNode(cfg: HarnessConfig): string {
  try {
    const pkg = JSON.parse(readFileSync(join(cfg.root, 'package.json'), 'utf8')) as { engines?: { node?: string } };
    return pkg.engines?.node || 'unspecified';
  } catch {
    return 'unspecified';
  }
}

/** Layer 2: one module body + its unit test (+ its own git history for the history lens). */
export function localSlice(cfg: HarnessConfig, leaf: Leaf, withHistory: boolean): string {
  const parts = [
    block('runtime target', `Node.js ${process.versions.node} (package.json engines.node: ${enginesNode(cfg)}, native ESM, built-in node:sqlite, import.meta.dirname / import.meta.filename / import.meta.main available)`),
    block(`module ${leaf.file}`, clip(read(cfg, leaf.file), 30_000)),
  ];
  parts.push(leaf.test ? block(`unit test ${leaf.test}`, clip(read(cfg, leaf.test), 20_000)) : block('unit test', '(none found for this module)'));
  if (withHistory) {
    const log = git(cfg.root, ['log', '--format=%h %ad %s', '--date=short', '-n', '12', '--', leaf.file])?.trim();
    parts.push(block('file history', log || '(no commits yet)'));
    const ids = bdrIdsIn(read(cfg, leaf.file) + (leaf.test ? read(cfg, leaf.test) : ''));
    if (ids.length) parts.push(block('decision ids referenced by this module/test', ids.join(', ')));
  }
  return parts.join('\n\n');
}
export const LOCAL_READS = 'the runtime target (Node version, engines.node, ESM, node:sqlite, import.meta.dirname / import.meta.filename / import.meta.main), one module body and its unit test (history lens: that file\'s git log)';
export const LOCAL_HIDDEN = 'other modules, routing tables, schemas, BDR.md discussions, runtime traces';

/** Changed intention pages, or the latest page when the diff does not name one. */
function boundaryPages(cfg: HarnessConfig, scope?: Scope): Intention[] {
  if (scope) {
    const changed = intentionsInScope(cfg, scope);
    if (changed.length) return changed;
  }
  const all = loadIntentions(cfg.root, cfg.intentionDir);
  return all.length ? [all[all.length - 1]!] : [];
}

/** Settled boundaries only: Non-Goals and Constraints, capped so the slice stays about 25 lines. */
function boundaryText(pages: Intention[]): string {
  const keep = (body: string): string => body.split('\n').map((s) => s.trimEnd()).filter((s) => s.trim()).slice(0, 12).join('\n');
  return pages.map((p) => {
    const nonGoals = keep(p.nonGoals);
    const constraints = keep(p.constraints);
    return [`# ${p.file}`, nonGoals ? `## Non-Goals\n${nonGoals}` : '', constraints ? `## Constraints\n${constraints}` : ''].filter(Boolean).join('\n');
  }).filter((t) => t.includes('##')).join('\n\n');
}

/** Layer 3: contracts only — export/import lines, schemas, config — plus upward leaf summaries. */
export function wiringSlice(cfg: HarnessConfig, scope: Scope, leafContracts: Map<string, string>, withHistory: boolean): string {
  const parts: string[] = [];
  const files = walk(cfg.root).filter((f) => matchesAny(f, cfg.review.wiringGlobs));
  const touched = new Set(scope.changed);
  for (const f of files) {
    const text = read(cfg, f);
    const body = /\.(ts|js|mjs)$/.test(f) ? signatures(text) : clip(text, 12_000);
    if (body.trim()) parts.push(block(`${touched.has(f) ? 'CHANGED ' : ''}contract ${f}`, body));
  }
  const bounds = boundaryText(boundaryPages(cfg, scope));
  if (bounds) parts.push(block('intention constraints & non-goals', bounds));
  if (leafContracts.size) parts.push(block('upward leaf summaries (Layer 2)', [...leafContracts].map(([f, c]) => `- ${f}: ${c}`).join('\n')));
  if (withHistory) {
    const ledger = bdrSections(cfg.root, cfg.bdr);
    if (ledger) parts.push(block(`${cfg.bdr} Current`, ledger.current));
    parts.push(block('architecture decisions', adrDigest(cfg)));
  }
  return clip(parts.join('\n\n'));
}
export const WIRING_READS = 'exported signatures and imports of wiring files, schema/config files, the intention Constraints and Non-Goals, and compact summaries passed up from Layer-2 leaves';
export const WIRING_HIDDEN = 'function bodies, unit tests, runtime traces, UI';

function adrDigest(cfg: HarnessConfig): string {
  const dir = join(cfg.root, cfg.adrDir);
  if (!existsSync(dir)) return '(no adr/ directory)';
  return readdirSync(dir).filter((f) => /^ADR-\d{3}.*\.md$/.test(f)).sort().map((f) => {
    const text = readFileSync(join(dir, f), 'utf8');
    const decision = /##\s*Decision\s*\n([\s\S]*?)(?:\n##\s|$)/i.exec(text)?.[1]?.trim() ?? text.split('\n').slice(0, 6).join(' ');
    return `- ${f}: ${decision.replace(/\s+/g, ' ').slice(0, 600)}`;
  }).join('\n');
}

/** Digest of runtime evidence: per scenario span counts, SQL per request, retries, budgets, geometry, CDP. */
export function runtimeDigest(summary: RuntimeSummary): string {
  const out: string[] = [`run status ${summary.status}, mode ${summary.runtime_mode}, browser ${summary.browser ? `${summary.browser.engine} ${summary.browser.version} (${summary.browser.mode})` : 'none'}`];
  for (const s of summary.scenarios) {
    const kinds = Object.entries(s.span_kinds).map(([k, n]) => `${k}=${n}`).join(' ');
    const counts = (c: Record<number, number> | undefined): string => Object.entries(c ?? {}).map(([k, n]) => `${k}=${n}`).join(' ');
    const geo = s.geometry.map((g) => `${g.viewport ?? g.name}: overflow ${g.overflow_nodes} clipped ${g.clipped_nodes} overlap ${g.overlapping_targets} small ${g.small_targets ?? 0}`);
    const perf = s.perf.map((p) => `${p.name}: long_tasks ${p.long_tasks} max ${p.max_long_task_ms}ms script ${p.ScriptDuration_ms ?? '?'}ms task ${p.TaskDuration_ms ?? '?'}ms heap ${p.JSHeapUsedSize ?? '?'}B`);
    out.push([
      `## ${s.id} [${s.status}] correlation ${s.correlation_id} intention ${s.intention_ref ?? '-'}`,
      `spans: ${kinds}`,
      counts(s.http_statuses) ? `statuses: ${counts(s.http_statuses)}` : '',
      counts(s.upstream_statuses) ? `upstream statuses: ${counts(s.upstream_statuses)}` : '',
      s.error ? `error: ${s.error}` : '',
      ...s.budget_violations.map((v) => `budget ${v.rule}: ${v.message}`),
      ...(geo.length ? ['geometry:', ...geo.slice(0, 6).map((g) => `  ${g}`)] : []),
      ...(perf.length ? ['cdp:', ...perf.slice(0, 4).map((p) => `  ${p}`)] : []),
    ].filter(Boolean).join('\n'));
  }
  return out.join('\n\n');
}

/** Per-request SQL counts and retry/job lines from one trace — the hot path, without payload values. */
export function traceExcerpt(root: string, traceFile: string, maxLines = 60): string {
  const abs = join(root, traceFile);
  if (!existsSync(abs)) return '(trace missing)';
  const spans = readFileSync(abs, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  return spans.filter((s) => s.kind !== 'sql_query' && s.kind !== 'dom_geometry').slice(0, maxLines)
    .map((s) => `${s.ts} ${s.source}/${s.kind} ${s.name}${s.status !== undefined ? ` status=${s.status}` : ''}${s.duration_ms !== undefined ? ` ${s.duration_ms}ms` : ''}${s.meta && (s.meta as Record<string, unknown>).entity ? ` entity=${(s.meta as Record<string, unknown>).entity}` : ''}`)
    .join('\n');
}

export function runtimeSlice(cfg: HarnessConfig, summary: RuntimeSummary, upward: string, withHistory: boolean, reinforce = '', scope?: Scope): string {
  const parts = [block('runtime digest (.logs/runs/*.jsonl + CDP)', runtimeDigest(summary))];
  const bounds = boundaryText(boundaryPages(cfg, scope));
  if (bounds) parts.push(block('intention constraints & non-goals', bounds));
  const hot = summary.scenarios.filter((s) => s.span_kinds.job_enqueue || s.span_kinds.retry).slice(0, 2);
  for (const s of hot) parts.push(block(`trace excerpt ${s.trace_file}`, traceExcerpt(cfg.root, s.trace_file)));
  if (upward) parts.push(block('upward wiring facts (Layer 3)', upward));
  if (withHistory) {
    parts.push(block('previous incidents', incidentDigest(cfg)));
    if (reinforce) parts.push(block('deterministic reinforce status (incident doors, verified this run)', reinforce));
  }
  return clip(parts.join('\n\n'));
}
export const RUNTIME_READS = 'a digest of correlation traces (span counts, HTTP status counts, SQL per request, retries, budgets, DOM geometry, CDP metrics), the intention Constraints and Non-Goals, and facts passed up from Layer 3';
export const RUNTIME_HIDDEN = 'source code, unit tests, the diff';

function incidentDigest(cfg: HarnessConfig): string {
  const dir = join(cfg.root, cfg.incidentsDir);
  if (!existsSync(dir)) return '(none recorded)';
  return readdirSync(dir).filter((d) => existsSync(join(dir, d, 'incident.json'))).sort().map((d) => {
    const inc = JSON.parse(readFileSync(join(dir, d, 'incident.json'), 'utf8')) as { id: string; title: string; missed_seam?: string };
    return `- ${inc.id} ${inc.title}: ${inc.missed_seam ?? ''}`;
  }).join('\n') || '(none recorded)';
}

export function intentionsInScope(cfg: HarnessConfig, scope: Scope): Intention[] {
  const all = loadIntentions(cfg.root, cfg.intentionDir);
  const changed = all.filter((i) => scope.changed.includes(i.file));
  return changed.length ? changed : [];
}

function intentionText(i: Intention): string {
  return [`# ${i.title} (${i.file}, status ${i.status})`, `Goals:\n${i.goals}`, `Non-goals:\n${i.nonGoals}`, `Constraints:\n${i.constraints}`,
    'Journeys:', ...i.journeys.map((j) => `- ${j.ref} ${j.title}: ${j.text.replace(/\s+/g, ' ').slice(0, 800)}`)].join('\n');
}

/** Layer 0: the frozen intention + ledger + what the diff claims to touch. */
export function intentSlice(
  cfg: HarnessConfig, scope: Scope, pages: Intention[], leafContracts: Map<string, string>,
  upward: { layer3?: string; layer4?: string; layer5?: string } = {},
): string {
  const ledger = bdrSections(cfg.root, cfg.bdr);
  const parts = [
    ...pages.map((p) => block(`intention ${p.file}`, intentionText(p))),
    block(`${cfg.bdr} Current + Open + Superseded`, ledger ? `${ledger.current}\n\nOpen:\n${ledger.open}\n\nSuperseded:\n${ledger.superseded}` : '(no BDR.md)'),
    block('diff summary', `base ${scope.base ?? '(none: whole tree)'}; ${scope.changed.length} files, +${scope.added}/-${scope.removed}\n${scope.changed.join('\n')}`),
  ];
  if (leafContracts.size) parts.push(block('upward module summaries', [...leafContracts].map(([f, c]) => `- ${f}: ${c}`).join('\n')));
  if (upward.layer3) parts.push(block('upward wiring facts (Layer 3)', upward.layer3));
  if (upward.layer4) parts.push(block('upward runtime facts (Layer 4)', upward.layer4));
  if (upward.layer5) parts.push(block('upward use facts (Layer 5)', upward.layer5));
  return clip(parts.join('\n\n'));
}
export const INTENT_READS = 'the frozen intention page(s) in scope, BDR.md Current/Open/Superseded, the changed-file list, module summaries, and facts passed up from Layers 3-5';
export const INTENT_HIDDEN = 'code bodies, traces, unit tests';

/** Layer 5: journeys + README + catalog outcomes + upward runtime facts. */
export function useSlice(cfg: HarnessConfig, pages: Intention[], summary: RuntimeSummary | null, upward: string, withHistory: boolean, reinforce = ''): string {
  const journeys = pages.length ? pages : loadIntentions(cfg.root, cfg.intentionDir);
  const parts = journeys.map((p) => block(`journeys ${p.file}`, p.journeys.map((j) => `- ${j.ref} ${j.title}: ${j.text.replace(/\s+/g, ' ').slice(0, 800)}`).join('\n')));
  const bounds = boundaryText(journeys);
  if (bounds) parts.push(block('intention constraints & non-goals', bounds));
  if (existsSync(join(cfg.root, 'README.md'))) parts.push(block('README.md', clip(read(cfg, 'README.md'), 20_000)));
  if (summary) {
    parts.push(block('journey and catalog outcomes', summary.scenarios.map((s) => `- [${s.status}] ${s.catalog ?? 'journey'} ${s.id}: ${s.title}${s.error ? ` — ${s.error}` : ''}`).join('\n')));
    if (summary.uncovered_journeys.length) parts.push(block('uncovered journeys', summary.uncovered_journeys.join('\n')));
  }
  if (upward) parts.push(block('upward runtime facts (Layer 4)', upward));
  if (withHistory) {
    const ledger = bdrSections(cfg.root, cfg.bdr);
    if (ledger) parts.push(block(`${cfg.bdr} Current + Superseded`, `${ledger.current}\n\nSuperseded:\n${ledger.superseded}`));
    if (reinforce) parts.push(block('deterministic reinforce status (incident doors, verified this run)', reinforce));
  }
  return clip(parts.join('\n\n'));
}
export const USE_READS = 'intention journeys, the intention Non-Goals and Constraints, README.md, journey/catalog outcomes, and facts passed up from Layer 4';
export const USE_HIDDEN = 'source code, raw traces, unit tests';

export function newestMtime(root: string, files: string[]): number {
  return files.reduce((m, f) => {
    try { return Math.max(m, statSync(join(root, f)).mtimeMs); } catch { return m; }
  }, 0);
}
