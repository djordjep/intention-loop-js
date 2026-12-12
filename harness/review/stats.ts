// Project-lifespan spend ledger. Append-only; this reader never writes it.
// Usage: node harness/review/stats.ts [--file <ledger.jsonl>]
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadConfig } from '../lib/config.ts';

export interface LedgerRow {
  ts: string;
  review_run_id: string;
  commit: string;
  diff_fingerprint: string;
  intention: string | null;
  round: number;
  layer: number | null;
  lens: string;
  generator_model: string | null;
  reviewer_model: string;
  status: string;
  origin_blockers: number;
  origin_warnings: number;
  echoed_restatements: number;
  calls: number;
  prompt_tokens: number;
  cached_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  cost_usd: number | null;
  latency_ms: number;
}

export function appendLedger(file: string, rows: LedgerRow[]): void {
  if (!rows.length) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const money = (v: number): string => `$${v.toFixed(4)}`;

export function parseLedger(text: string): LedgerRow[] {
  const rows: LedgerRow[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Partial<LedgerRow>;
      if (!r || typeof r.lens !== 'string') continue;
      rows.push({
        ts: String(r.ts ?? ''), review_run_id: String(r.review_run_id ?? ''), commit: String(r.commit ?? ''),
        diff_fingerprint: String(r.diff_fingerprint ?? ''), intention: r.intention ?? null, round: n(r.round),
        layer: typeof r.layer === 'number' ? r.layer : null, lens: r.lens,
        generator_model: r.generator_model ?? null, reviewer_model: String(r.reviewer_model ?? ''), status: String(r.status ?? ''),
        origin_blockers: n(r.origin_blockers), origin_warnings: n(r.origin_warnings), echoed_restatements: n(r.echoed_restatements),
        calls: n(r.calls), prompt_tokens: n(r.prompt_tokens), cached_tokens: n(r.cached_tokens),
        completion_tokens: n(r.completion_tokens), reasoning_tokens: n(r.reasoning_tokens),
        cost_usd: typeof r.cost_usd === 'number' ? r.cost_usd : null, latency_ms: n(r.latency_ms),
      });
    } catch { /* skip a torn line */ }
  }
  return rows;
}

interface Acc { calls: number; prompt: number; cached: number; completion: number; reasoning: number; cost: number; costKnown: boolean; latency: number; blockers: number }

const acc = (): Acc => ({ calls: 0, prompt: 0, cached: 0, completion: 0, reasoning: 0, cost: 0, costKnown: false, latency: 0, blockers: 0 });
function add(a: Acc, r: LedgerRow): void {
  a.calls += r.calls; a.prompt += r.prompt_tokens; a.cached += r.cached_tokens; a.completion += r.completion_tokens;
  a.reasoning += r.reasoning_tokens; a.latency += r.latency_ms; a.blockers += r.origin_blockers;
  if (typeof r.cost_usd === 'number') { a.cost += r.cost_usd; a.costKnown = true; }
}
const tokPerSec = (a: Acc): number => (a.latency > 0 ? a.completion / (a.latency / 1000) : 0);
const perDollar = (a: Acc): number => (a.costKnown && a.cost > 0 ? a.blockers / a.cost : 0);
const per100k = (a: Acc): number => {
  const tokens = a.prompt + a.completion;
  return tokens > 0 ? a.blockers / tokens * 100_000 : 0;
};

export function formatStats(text: string): string {
  const rows = parseLedger(text);
  if (!rows.length) return 'review:stats: no ledger rows\n';
  const boxes = new Map<string, Acc>();
  const spots = new Map<string, number>();
  const models = new Map<string, Acc>();
  for (const r of rows) {
    const model = models.get(r.reviewer_model) ?? acc();
    add(model, r);
    models.set(r.reviewer_model, model);
    if (r.lens === 'selector' || r.layer === null) continue;
    const key = `L${r.layer}/${r.lens}`;
    const box = boxes.get(key) ?? acc();
    add(box, r);
    boxes.set(key, box);
    const spot = `${r.generator_model ?? '(unset)'} ${key}`;
    spots.set(spot, (spots.get(spot) ?? 0) + r.origin_blockers);
  }
  const boxLines = [...boxes.entries()].sort((a, b) => perDollar(b[1]) - perDollar(a[1]) || per100k(b[1]) - per100k(a[1]) || a[0].localeCompare(b[0]));
  const out: string[] = ['box effectiveness (originating blockers per dollar, then per 100k tokens)'];
  for (const [key, a] of boxLines) {
    out.push(`  ${key.padEnd(18)} calls=${a.calls} tokens=${a.prompt + a.completion} cost=${a.costKnown ? money(a.cost) : 'n/a'} tok/s=${tokPerSec(a).toFixed(1)} blockers=${a.blockers} per$=${perDollar(a).toFixed(2)} per100k=${per100k(a).toFixed(2)}`);
  }
  out.push('generator blind spots (originating blockers by generator × box)');
  const spotLines = [...spots.entries()].filter(([, blockers]) => blockers > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!spotLines.length) out.push('  (none)');
  for (const [key, blockers] of spotLines) out.push(`  ${key} blockers=${blockers}`);
  out.push('reviewer models');
  for (const [id, a] of [...models.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const cache = a.prompt > 0 ? (100 * a.cached / a.prompt).toFixed(1) : '0.0';
    const reasoning = a.completion > 0 ? (100 * a.reasoning / a.completion).toFixed(1) : '0.0';
    out.push(`  ${id} spend=${a.costKnown ? money(a.cost) : 'n/a'} cache=${cache}% reasoning=${reasoning}% tok/s=${tokPerSec(a).toFixed(1)} blockers=${a.blockers}`);
  }
  return `${out.join('\n')}\n`;
}

function main(): void {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--file');
  const file = i >= 0 ? argv[i + 1] : `${loadConfig().root}/${loadConfig().outDir}/review/ledger.jsonl`;
  if (!file || !existsSync(file)) {
    console.log(`review:stats: no ledger at ${file ?? '(missing path)'}`);
    return;
  }
  const text = formatStats(readFileSync(file, 'utf8'));
  process.stdout.write(text);
  const rows = parseLedger(readFileSync(file, 'utf8'));
  const cost = rows.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
  const blockers = rows.reduce((s, r) => s + r.origin_blockers, 0);
  console.log(`ledger: ${rows.length} rows, ${money(cost)}, ${blockers} originating blockers -> ${file}`);
}

if (import.meta.main) main();
