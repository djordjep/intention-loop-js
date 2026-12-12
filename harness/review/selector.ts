// 24h-cached 1-call assignment of leaf_fast / general / security_deep from a live model list.
// No model names or rankings are hardcoded; pins come only from the environment.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { addUsage, blockedByGenerator, complete, emptyUsage, type Routing, type Usage } from './llm.ts';

export type TierName = 'leaf_fast' | 'general' | 'security_deep';
export interface Tiers { leaf_fast: string; general: string; security_deep: string }
export interface ModelSelection {
  mode: 'auto' | 'pinned' | 'mixed';
  selector_model: string | null;
  cached: boolean;
  tiers: Tiers;
}

export interface ModelCard {
  id: string;
  name?: string;
  context_length?: number;
  description?: string;
  pricing?: { prompt?: string | number; completion?: string | number };
  supported_parameters?: string[];
  architecture?: { modality?: string };
}

interface PlanFile {
  key: string;
  base_url: string;
  generator: string;
  at: number;
  tiers: Tiers;
  selector_model: string | null;
  rationale?: string;
}

export interface Selection {
  ok: boolean;
  reason: string | null;
  mode: ModelSelection['mode'];
  tiers: Tiers | null;
  selector_model: string | null;
  cached: boolean;
  usage: Usage | null;
}

const concrete = (m: string | null): string | null => (m && m.toLowerCase() !== 'auto' ? m : null);

/** Security everywhere; routine Layer-2 leaves; everything else is the general seat. */
export function tierFor(layer: number, lens: string, highRisk: boolean): TierName {
  if (lens === 'security') return 'security_deep';
  if (layer === 2 && !highRisk) return 'leaf_fast';
  return 'general';
}

/**
 * Explicit pins win. An unset fast or security seat inherits a concrete general pin.
 * The literal "auto" (or an unset general pin) is left for the selector.
 */
export function pinsOf(r: Routing): { leaf_fast: string | null; general: string | null; security_deep: string | null } {
  const general = concrete(r.defaultModel);
  const fast = r.fastModel?.toLowerCase() === 'auto' ? null : (concrete(r.fastModel) ?? general);
  const security = r.securityModel?.toLowerCase() === 'auto' ? null : (concrete(r.securityModel) ?? general);
  return { leaf_fast: fast, general, security_deep: security };
}

export function selectionMode(pins: { leaf_fast: string | null; general: string | null; security_deep: string | null }): ModelSelection['mode'] {
  const n = [pins.leaf_fast, pins.general, pins.security_deep].filter(Boolean).length;
  return n === 3 ? 'pinned' : n === 0 ? 'auto' : 'mixed';
}

export { blockedByGenerator } from './llm.ts';

export function isTextModel(m: ModelCard): boolean {
  const id = m.id.toLowerCase();
  if (/(embed|rerank|whisper|\btts\b|dall-e|moderation|stable-diffusion|\bflux\b)/.test(id)) return false;
  const modality = m.architecture?.modality?.toLowerCase() ?? '';
  if (modality.includes('embedding')) return false;
  if (modality && !modality.includes('text')) return false;
  if (/->(image|audio)\b/.test(modality)) return false;
  return true;
}

const CREATIVE = /(^|[-_/:.\s])(rp|roleplay|story|creative|mythomax|erebus)([-_/:.\s]|$)/i;
const LOW_TIER = /(^|[-_/:.\s])(nano|micro|tiny|lite|small)([-_/:.\s]|$)/i;
const SMALL_PARAM = /(^|[-_/:.\s])([1-9]|[12]\d|3[0-5])b([-_/:.\s]|$)/i;

function lowTier(m: ModelCard): boolean {
  const blob = `${m.id}\n${m.name ?? ''}`;
  return /:free$/i.test(m.id) || CREATIVE.test(blob) || LOW_TIER.test(blob) || SMALL_PARAM.test(blob);
}

function completionPrice(m: ModelCard): number | null {
  const n = Number(m.pricing?.completion);
  return n > 0 && Number.isFinite(n) ? n : null;
}

export function filterCandidates(models: ModelCard[], generator: string | null): ModelCard[] {
  const eligible = models.filter((m) => {
    if (!m.id || blockedByGenerator(m.id, generator, models)) return false;
    if (!isTextModel(m)) return false;
    return true;
  });
  const raised = eligible.filter((m) => !lowTier(m));
  let pool = raised.length >= 3 ? raised : eligible;
  const wide = pool.filter((m) => (m.context_length ?? 0) >= 128_000);
  if (wide.length >= 3) pool = wide;
  else {
    const contextOk = pool.filter((m) => !(typeof m.context_length === 'number' && m.context_length > 0 && m.context_length < 32_768));
    if (contextOk.length) pool = contextOk;
  }
  const structured = pool.filter(supportsStructured);
  if (structured.length >= 3) pool = structured;
  const priced = pool.flatMap((m) => {
    const n = completionPrice(m);
    return n == null ? [] : [{ m, n }];
  });
  if (priced.length >= 6) {
    const prices = priced.map((p) => p.n).sort((a, b) => a - b);
    const median = prices[Math.floor(prices.length / 2)]!;
    const kept = priced.filter((p) => p.n >= median && p.n <= median * 25).map((p) => p.m);
    if (kept.length) pool = kept;
  }
  return pool;
}

function supportsStructured(m: ModelCard): boolean {
  return (m.supported_parameters ?? []).some((p) => p === 'response_format' || p === 'structured_outputs');
}

/** Bootstrap selector: among 128k models, prefer ones that declare structured output when enough of them do. */
export function selectorPool(models: ModelCard[]): ModelCard[] {
  const declared = models.filter((m) => (m.supported_parameters?.length ?? 0) > 0);
  if (declared.length < 3) return models;
  const structured = models.filter(supportsStructured);
  return structured.length ? structured : models;
}

/** At most 80 lines, spread across cheap, mid, and expensive models. */
export function shortlistCandidates(models: ModelCard[], limit = 80): ModelCard[] {
  if (models.length <= limit) return models;
  const ranked = [...models].sort((a, b) => (price(a) ?? 0) - (price(b) ?? 0) || a.id.localeCompare(b.id));
  const size = Math.ceil(ranked.length / 3);
  const groups = [ranked.slice(0, size), ranked.slice(size, size * 2), ranked.slice(size * 2)];
  const per = Math.floor(limit / 3);
  const picked: ModelCard[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    const step = Math.max(1, Math.floor(group.length / per));
    for (let i = 0; i < group.length && picked.filter((m) => group.includes(m)).length < per; i += step) {
      const m = group[i];
      if (!m || seen.has(m.id)) continue;
      seen.add(m.id);
      picked.push(m);
    }
  }
  for (const m of ranked) {
    if (picked.length >= limit) break;
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    picked.push(m);
  }
  return picked.slice(0, limit);
}

function price(m: ModelCard): number | null {
  const raw = m.pricing?.completion ?? m.pricing?.prompt;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function midPriced(models: ModelCard[]): ModelCard {
  const priced = models.flatMap((m) => {
    const p = price(m);
    return p == null ? [] : [{ m, p }];
  });
  const list = (priced.length ? priced : models.map((m) => ({ m, p: 0 }))).sort((a, b) => a.p - b.p || a.m.id.localeCompare(b.m.id));
  return list[Math.floor((list.length - 1) / 2)]!.m;
}

/** Preview/custom-tool variants spend the selector's 1024-token budget on reasoning and never emit the JSON object. */
function selectorCanAnswer(m: ModelCard): boolean {
  return !/preview|customtools/i.test(m.id);
}

/** Bootstrap selector sits in the P65–P75 band of the mid-to-top pool (index 0.7). */
export function upperMid(models: ModelCard[]): ModelCard {
  const priced = models.flatMap((m) => {
    const p = price(m);
    return p == null ? [] : [{ m, p }];
  });
  const list = (priced.length ? priced : models.map((m) => ({ m, p: 0 }))).sort((a, b) => a.p - b.p || a.m.id.localeCompare(b.m.id));
  const idx = Math.floor((list.length - 1) * 0.7);
  if (selectorCanAnswer(list[idx]!.m)) return list[idx]!.m;
  for (let step = 1; step < list.length; step++) {
    const after = list[idx + step];
    if (after && selectorCanAnswer(after.m)) return after.m;
    const before = list[idx - step];
    if (before && selectorCanAnswer(before.m)) return before.m;
  }
  return list[idx]!.m;
}

function overlay(base: Tiers, pins: ReturnType<typeof pinsOf>): Tiers {
  return {
    leaf_fast: pins.leaf_fast ?? base.leaf_fast,
    general: pins.general ?? base.general,
    security_deep: pins.security_deep ?? base.security_deep,
  };
}

function planKey(baseUrl: string, generator: string, ids: string[]): string {
  const idsHash = createHash('sha256').update([...ids].sort().join('\n')).digest('hex');
  return createHash('sha256').update(`${baseUrl}\0${generator}\0${idsHash}`).digest('hex');
}

function readPlan(file: string, baseUrl: string, generator: string, ttlMs: number, reselect: boolean): PlanFile | null {
  if (reselect || !existsSync(file)) return null;
  try {
    const plan = JSON.parse(readFileSync(file, 'utf8')) as PlanFile;
    if (plan.base_url !== baseUrl || plan.generator !== generator) return null;
    if (!plan.tiers?.leaf_fast || !plan.tiers.general || !plan.tiers.security_deep) return null;
    if (Date.now() - plan.at >= ttlMs) return null;
    return plan;
  } catch {
    return null;
  }
}

function writePlan(file: string, plan: PlanFile): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
}

async function fetchModels(r: Routing): Promise<ModelCard[]> {
  const res = await fetch(`${r.baseUrl}/models`, { headers: { authorization: `Bearer ${r.apiKey}` }, signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET /models HTTP ${res.status}: ${text.slice(0, 200)}`);
  const body = JSON.parse(text) as { data?: ModelCard[] } | ModelCard[];
  const data = Array.isArray(body) ? body : body.data ?? [];
  return data.filter((m) => m && typeof m.id === 'string');
}

function parseTiers(raw: string, allowed: Set<string>, generator: string | null): { tiers: Tiers; rationale: string } | null {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let data: unknown;
  try { data = JSON.parse(text); } catch {
    const m = /\{[\s\S]*\}/.exec(text);
    try { data = m ? JSON.parse(m[0]) : null; } catch { data = null; }
  }
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const tiers = { leaf_fast: d.leaf_fast, general: d.general, security_deep: d.security_deep };
  if (!Object.values(tiers).every((id) => typeof id === 'string' && allowed.has(id) && !blockedByGenerator(id, generator))) return null;
  return { tiers: tiers as Tiers, rationale: typeof d.rationale === 'string' ? d.rationale.slice(0, 240) : '' };
}

export async function selectModels(r: Routing, cacheFile: string, env: NodeJS.ProcessEnv, reselect: boolean): Promise<Selection> {
  const pins = pinsOf(r);
  const mode = selectionMode(pins);
  const generator = r.generator ?? '';
  if (mode === 'pinned') {
    return { ok: true, reason: null, mode, tiers: pins as Tiers, selector_model: null, cached: false, usage: null };
  }
  const ttlMs = (Number(env.REVIEW_SELECTOR_TTL_HOURS) || 24) * 3_600_000;
  const cached = readPlan(cacheFile, r.baseUrl ?? '', generator, ttlMs, reselect);
  if (cached) {
    return { ok: true, reason: null, mode, tiers: overlay(cached.tiers, pins), selector_model: cached.selector_model, cached: true, usage: null };
  }
  let models: ModelCard[];
  try {
    models = await fetchModels(r);
  } catch (err) {
    return { ok: false, reason: (err as Error).message, mode, tiers: null, selector_model: null, cached: false, usage: null };
  }
  const filtered = filterCandidates(models, r.generator);
  if (!filtered.length) {
    return { ok: false, reason: 'no text models left after excluding the generator family and short-context models', mode, tiers: null, selector_model: null, cached: false, usage: null };
  }
  const base = r.baseUrl ?? '';
  if (filtered.length === 1) {
    const only = filtered[0]!.id;
    const tiers = overlay({ leaf_fast: only, general: only, security_deep: only }, pins);
    writePlan(cacheFile, { key: planKey(base, generator, filtered.map((m) => m.id)), base_url: base, generator, at: Date.now(), tiers, selector_model: null });
    return { ok: true, reason: null, mode, tiers, selector_model: null, cached: false, usage: null };
  }
  const pinnedSelector = concrete(r.selectorModel);
  const selector = pinnedSelector && !blockedByGenerator(pinnedSelector, r.generator, filtered) ? pinnedSelector : upperMid(filtered).id;
  const shown = shortlistCandidates(filtered);
  const perMillion = (raw: string | number | undefined): string => {
    const n = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(n) ? `$${(n * 1_000_000).toFixed(2)}/M` : '?';
  };
  const candidates = shown.map((m) => {
    const params = (m.supported_parameters ?? []).filter((p) => /structured|response_format|reasoning|json/i.test(p)).slice(0, 4).join(',') || '-';
    const desc = (m.description ?? '').replace(/\s+/g, ' ').slice(0, 80);
    return `${m.id} | ctx=${m.context_length ?? 0} | in=${perMillion(m.pricing?.prompt)} out=${perMillion(m.pricing?.completion)} | params=${params} | ${desc}`;
  });
  const user = [
    'Assign leaf_fast, general, and security_deep from the candidate ids only. Use ONLY mid-to-top tier flagship/frontier models — never weak or budget models.',
    'leaf_fast: top-tier fast frontier coding model (flagship-fast / mid-to-upper tier: strong TypeScript & SQL comprehension with fast throughput) for single-file Layer-2 leaves.',
    'general: frontier top-tier model for cross-module contracts, runtime digests, user journeys, and intention alignment.',
    'security_deep: frontier top-tier deep-reasoning model strongest at adversarial security and state races (prefer a different vendor from general when two strong vendors are available).',
    'Reply with one JSON object: {"leaf_fast":"<id>","general":"<id>","security_deep":"<id>","rationale":"<short>"}',
    'Candidates:',
    ...candidates,
  ].join('\n');
  const allowed = new Set(shown.map((m) => m.id));
  const messages = [
    { role: 'system', content: 'You choose reviewer model ids from a list. Reply with one JSON object and nothing else.' },
    { role: 'user', content: user },
  ];
  // 1024 is the JSON budget. Omit the reasoning cap so a chat selector spends it on the object.
  const selectorRoute = { ...r, maxTokens: 1024, reasoningMaxTokens: 0 };
  let res = await complete(selectorRoute, selector, messages, { jsonMode: true });
  let parsed = res.content ? parseTiers(res.content, allowed, r.generator) : null;
  if (!parsed && res.content) {
    messages.push(
      { role: 'assistant', content: res.content },
      { role: 'user', content: 'That reply is not three ids copied from the candidate list. Reply again with the JSON object only, using exact candidate ids.' },
    );
    const repair = await complete(selectorRoute, selector, messages, { jsonMode: true });
    res = { ...repair, usage: addUsage(res.usage, repair.usage) };
    parsed = repair.content ? parseTiers(repair.content, allowed, r.generator) : null;
  }
  if (!parsed) {
    return { ok: false, reason: res.error ?? 'selector returned ids outside the candidate set', mode, tiers: null, selector_model: selector, cached: false, usage: res.usage };
  }
  const tiers = overlay(parsed.tiers, pins);
  writePlan(cacheFile, {
    key: planKey(base, generator, filtered.map((m) => m.id)), base_url: base, generator, at: Date.now(),
    tiers: parsed.tiers, selector_model: selector, rationale: parsed.rationale,
  });
  return { ok: true, reason: null, mode, tiers, selector_model: selector, cached: false, usage: res.usage ?? emptyUsage() };
}
