// OpenAI-compatible chat client with per-lens model routing.
// GENERATOR_MODEL must differ from every reviewer model (one horse, two seats).
import { readFileSync } from 'node:fs';
import { REVIEW_VERDICT_SCHEMA } from '../lib/schema.ts';
import type { Lens } from './lenses.ts';

export interface Routing {
  configured: boolean;
  reason: string | null;
  baseUrl: string | null;
  apiKey: string | null;
  generator: string | null;
  defaultModel: string | null;
  fastModel: string | null;
  securityModel: string | null;
  selectorModel: string | null;
  timeoutMs: number;
  reasoningEffort: string | null;
  /** Caps completion tokens. Unset defaults to 12288; 0 disables the field. */
  maxTokens: number | null;
  /** OpenRouter reasoning budget inside maxTokens. Unset uses min(8192, floor(maxTokens * 0.7)). */
  reasoningMaxTokens: number | null;
}

export interface Finding {
  severity: 'blocker' | 'warning' | 'note';
  action: 'CONFORM_LOCALLY' | 'ESCALATE_LAYER_0';
  file?: string;
  line?: number;
  correlation_id?: string;
  rule_or_bdr?: string;
  message: string;
}
export interface CellAnswer { status: 'PASS' | 'FAIL' | 'ESCALATE'; findings: Finding[]; contract: string }

/** Token, spend, and latency telemetry. Throughput is completion_tokens / (latency_ms / 1000). */
export interface Usage {
  prompt_tokens: number;
  cached_tokens?: number;
  completion_tokens: number;
  reasoning_tokens?: number;
  cost_usd?: number | null;
  latency_ms: number;
  resumed?: boolean;
}

const norm = (m: string): string => m.trim().toLowerCase();
const leaf = (m: string): string => norm(m).split('/').pop() as string;
export const sameModel = (a: string, b: string): boolean => norm(a) === norm(b) || leaf(a) === leaf(b);

const vendorOf = (id: string): string | null => (id.includes('/') ? norm(id).split('/')[0] ?? null : null);
const stemOf = (id: string): string => /^([a-z]{3,})/.exec(leaf(id))?.[1] ?? '';

function matchesGeneratorToken(candidateId: string, token: string): boolean {
  const g = token.trim().toLowerCase();
  if (!g) return false;
  if (sameModel(candidateId, g)) return true;
  const cv = vendorOf(candidateId);
  const cl = leaf(candidateId);
  const cs = stemOf(candidateId);
  const gv = g.includes('/') ? g.split('/')[0] ?? null : null;
  const gs = g.includes('/') ? stemOf(g) : g;
  if (gs.length >= 3 && (cv === gs || cs === gs || cl.startsWith(`${gs}-`))) return true;
  if (gv && gv.length >= 3 && (cv === gv || cs === gv)) return true;
  return false;
}

/**
 * A generator token blocks its own id, its vendor, and its family stem.
 * With a live catalog, any vendor that owns a matching model is blocked entirely
 * (`claude` discovers `anthropic/*` from the list; nothing is hardcoded).
 */
export function blockedByGenerator(candidateId: string, generator: string | null, catalog?: ReadonlyArray<{ id: string }>): boolean {
  if (!generator || !candidateId) return false;
  const tokens = generator.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  const vendors = new Set<string>();
  if (catalog) {
    for (const g of tokens) {
      for (const m of catalog) {
        if (!m.id || !matchesGeneratorToken(m.id, g)) continue;
        const v = vendorOf(m.id);
        if (v) vendors.add(v);
      }
    }
  }
  const cv = vendorOf(candidateId);
  if (cv && vendors.has(cv)) return true;
  return tokens.some((g) => matchesGeneratorToken(candidateId, g));
}
const concrete = (m: string | null): string | null => (m && norm(m) !== 'auto' ? m : null);

export function emptyUsage(): Usage {
  return { prompt_tokens: 0, completion_tokens: 0, cost_usd: null, latency_ms: 0 };
}

/** Sum token counts. Latency adds; pass `latency_ms` to overwrite with a wall-clock total. */
export function addUsage(a: Usage, b: Usage, latency_ms?: number): Usage {
  const cached = (a.cached_tokens ?? 0) + (b.cached_tokens ?? 0);
  const reasoning = (a.reasoning_tokens ?? 0) + (b.reasoning_tokens ?? 0);
  const costKnown = typeof a.cost_usd === 'number' || typeof b.cost_usd === 'number';
  const out: Usage = {
    prompt_tokens: a.prompt_tokens + b.prompt_tokens,
    completion_tokens: a.completion_tokens + b.completion_tokens,
    cost_usd: costKnown ? (a.cost_usd ?? 0) + (b.cost_usd ?? 0) : null,
    latency_ms: latency_ms ?? (a.latency_ms + b.latency_ms),
  };
  if (a.cached_tokens !== undefined || b.cached_tokens !== undefined) out.cached_tokens = cached;
  if (a.reasoning_tokens !== undefined || b.reasoning_tokens !== undefined) out.reasoning_tokens = reasoning;
  if (a.resumed && b.resumed) out.resumed = true;
  return out;
}

export function sumUsage(list: Array<Usage | undefined>): Usage | undefined {
  const present = list.filter((u): u is Usage => !!u);
  if (!present.length) return undefined;
  const total = present.reduce((acc, u) => addUsage(acc, u), emptyUsage());
  if (present.every((u) => u.resumed)) total.resumed = true;
  return total;
}

export function parseUsage(body: unknown, latency_ms: number): Usage {
  const raw = (body as { usage?: Record<string, unknown> } | null)?.usage ?? {};
  const details = (raw.prompt_tokens_details ?? {}) as { cached_tokens?: unknown };
  const completion = (raw.completion_tokens_details ?? {}) as { reasoning_tokens?: unknown };
  const n = (v: unknown): number => Math.max(0, Math.round(Number(v) || 0));
  const out: Usage = {
    prompt_tokens: n(raw.prompt_tokens),
    completion_tokens: n(raw.completion_tokens),
    cost_usd: typeof raw.cost === 'number' && raw.cost >= 0 ? raw.cost : null,
    latency_ms: Math.max(0, latency_ms),
  };
  if (details.cached_tokens !== undefined) out.cached_tokens = n(details.cached_tokens);
  if (completion.reasoning_tokens !== undefined) out.reasoning_tokens = n(completion.reasoning_tokens);
  return out;
}

export function routing(env: NodeJS.ProcessEnv = process.env): Routing {
  const maxRaw = env.REVIEW_MAX_TOKENS;
  const reasoningRaw = env.REVIEW_REASONING_MAX_TOKENS;
  const r: Routing = {
    configured: false, reason: null,
    baseUrl: env.REVIEW_BASE_URL?.trim().replace(/\/+$/, '') || null,
    apiKey: env.REVIEW_API_KEY?.trim() || null,
    generator: env.GENERATOR_FAMILY?.trim() || env.GENERATOR_MODEL?.trim() || null,
    defaultModel: env.REVIEW_MODEL?.trim() || null,
    fastModel: env.REVIEW_FAST_MODEL?.trim() || null,
    securityModel: env.REVIEW_SECURITY_MODEL?.trim() || null,
    selectorModel: env.REVIEW_SELECTOR_MODEL?.trim() || null,
    // Reasoning models spend 90-270 s on security slices; 120 s timed most of them out.
    timeoutMs: Number(env.REVIEW_TIMEOUT_MS || 240_000),
    reasoningEffort: env.REVIEW_REASONING_EFFORT?.trim() || null,
    // Unset reserves 12288, not the provider's 128k default (OpenRouter 402). 0 omits the field.
    maxTokens: maxRaw === '0' ? null : (Number(maxRaw ?? 12288) || null),
    // Leaves the rest of maxTokens for message.content. 0 omits the reasoning cap.
    reasoningMaxTokens: reasoningRaw === undefined || reasoningRaw === '' ? null : (reasoningRaw === '0' ? 0 : (Number(reasoningRaw) || null)),
  };
  const familySource = env.GENERATOR_FAMILY?.trim() ? 'GENERATOR_FAMILY' : 'GENERATOR_MODEL';
  const clash = (pin: string | null, which: string): string | null =>
    (r.generator && pin && blockedByGenerator(pin, r.generator) ? `refused: ${familySource} (${r.generator}) blocks ${which} (${pin}) — a model may not review its own diff` : null);
  const refusal = !r.baseUrl || !r.apiKey ? null
    : clash(concrete(r.defaultModel), 'REVIEW_MODEL')
    ?? clash(concrete(r.securityModel), 'REVIEW_SECURITY_MODEL')
    ?? clash(concrete(r.fastModel), 'REVIEW_FAST_MODEL')
    ?? clash(concrete(r.selectorModel), 'REVIEW_SELECTOR_MODEL');
  if (!r.baseUrl || !r.apiKey) r.reason = 'REVIEW_BASE_URL / REVIEW_API_KEY not set — LLM cells not executed';
  else if (refusal) r.reason = refusal;
  else r.configured = true;
  return r;
}

export const refused = (r: Routing): boolean => !!r.reason?.startsWith('refused');

/** Pinned seats only. Unset inherits the general pin; "auto" is resolved by the selector. */
export function modelFor(r: Routing, lens: Lens): string {
  if (lens === 'security' && concrete(r.securityModel)) return concrete(r.securityModel) as string;
  return concrete(r.defaultModel) || r.defaultModel || 'auto';
}

/** Finding item schema taken from review-verdict.schema.json so model output is held to the same contract. */
function findingSchema(): { required: string[]; properties: Record<string, { enum?: string[]; type?: string }> } {
  const verdict = JSON.parse(readFileSync(REVIEW_VERDICT_SCHEMA, 'utf8'));
  return verdict.properties.cells.items.properties.findings.items;
}

export function parseAnswer(raw: string): { answer: CellAnswer | null; errors: string[] } {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let data: unknown;
  try { data = JSON.parse(text); } catch {
    const m = /\{[\s\S]*\}/.exec(text);
    try { data = m ? JSON.parse(m[0]) : null; } catch { data = null; }
  }
  if (!data || typeof data !== 'object') return { answer: null, errors: ['reply is not a JSON object'] };
  const d = data as Record<string, unknown>;
  const errors: string[] = [];
  if (!['PASS', 'FAIL', 'ESCALATE'].includes(d.status as string)) errors.push(`status must be PASS|FAIL|ESCALATE, got ${JSON.stringify(d.status)}`);
  if (!Array.isArray(d.findings)) errors.push('findings must be an array');
  const fs = findingSchema();
  const findings: Finding[] = [];
  for (const [i, f] of (Array.isArray(d.findings) ? d.findings : []).entries()) {
    if (!f || typeof f !== 'object') { errors.push(`findings[${i}] is not an object`); continue; }
    const item = f as Record<string, unknown>;
    for (const k of fs.required) if (item[k] === undefined) errors.push(`findings[${i}].${k} missing`);
    for (const [k, spec] of Object.entries(fs.properties)) {
      const v = item[k];
      if (v === undefined || v === null) continue;
      if (spec.enum && !spec.enum.includes(v as string)) errors.push(`findings[${i}].${k} must be one of ${spec.enum.join('|')}`);
      if (spec.type === 'integer' && !Number.isInteger(v)) errors.push(`findings[${i}].${k} must be an integer`);
      if (spec.type === 'string' && typeof v !== 'string') errors.push(`findings[${i}].${k} must be a string`);
    }
    const clean: Record<string, unknown> = {};
    for (const k of Object.keys(fs.properties)) if (item[k] !== undefined && item[k] !== null && item[k] !== '') clean[k] = item[k];
    findings.push(clean as unknown as Finding);
  }
  if (d.status === 'FAIL' && !findings.some((f) => f.severity === 'blocker')) errors.push('FAIL requires at least one blocker finding');
  if (d.status === 'PASS' && findings.some((f) => f.severity === 'blocker')) errors.push('PASS cannot carry a blocker finding');
  if (errors.length) return { answer: null, errors };
  return { answer: normalizeAnswer({ status: d.status as CellAnswer['status'], findings, contract: typeof d.contract === 'string' ? d.contract.slice(0, 800) : '' }), errors: [] };
}

/** ESCALATE stands only when a warning or blocker asks a human to decide. Local warnings stay on a PASS. */
export function normalizeAnswer(answer: CellAnswer): CellAnswer {
  if (answer.status !== 'ESCALATE') return answer;
  if (answer.findings.some((f) => (f.severity === 'blocker' || f.severity === 'warning') && f.action === 'ESCALATE_LAYER_0')) return answer;
  return { ...answer, status: 'PASS' };
}

type Message = { role: string; content: string };

export function chatBody(r: Routing, model: string, messages: Message[], jsonMode: boolean, includeUsage = true): Record<string, unknown> {
  const openRouter = !!r.baseUrl && /openrouter\.ai/i.test(r.baseUrl);
  // Keep reasoning inside the completion cap so JSON still has room (default 12288 leaves 4096).
  const budget = r.reasoningMaxTokens ?? (r.maxTokens ? Math.min(8192, Math.floor(r.maxTokens * 0.7)) : null);
  const reasoning = openRouter
    ? { ...(r.reasoningEffort ? { effort: r.reasoningEffort } : {}), ...(budget ? { max_tokens: budget } : {}) }
    : (r.reasoningEffort ? { effort: r.reasoningEffort } : null);
  return {
    model, temperature: 0, messages,
    ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    ...(reasoning && Object.keys(reasoning).length ? { reasoning } : {}),
    ...(r.maxTokens ? { max_tokens: r.maxTokens } : {}),
    ...(includeUsage && openRouter ? { usage: { include: true } } : {}),
  };
}

async function post(r: Routing, model: string, messages: Message[], jsonMode: boolean, includeUsage: boolean): Promise<{ content: string; usage: Usage }> {
  const started = Date.now();
  const res = await fetch(`${r.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${r.apiKey}` },
    body: JSON.stringify(chatBody(r, model, messages, jsonMode, includeUsage)),
    signal: AbortSignal.timeout(r.timeoutMs),
  });
  const text = await res.text();
  const latency = Date.now() - started;
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`), { status: res.status, usage: parseUsage(safeJson(text), latency) });
  const body = safeJson(text);
  const choice = (body as { choices?: Array<{ finish_reason?: string; message?: { content?: string } }> } | null)?.choices?.[0];
  const content = choice?.message?.content;
  if (!content && choice?.finish_reason === 'length') {
    throw Object.assign(new Error('reasoning exhausted max_tokens before emitting JSON'), { usage: parseUsage(body, latency) });
  }
  if (typeof content !== 'string') throw Object.assign(new Error('response has no choices[0].message.content'), { usage: parseUsage(body, latency) });
  return { content, usage: parseUsage(body, latency) };
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** One completion. A 400 strips JSON mode and OpenRouter `usage` and retries once. `maxTokens` overrides the routing cap for this call. */
export async function complete(
  r: Routing, model: string, messages: Message[], jsonModeOrOpts: boolean | { maxTokens?: number; jsonMode?: boolean } = true,
): Promise<{ content: string | null; error: string | null; usage: Usage }> {
  const opts = typeof jsonModeOrOpts === 'object' ? jsonModeOrOpts : { jsonMode: jsonModeOrOpts };
  const routed = opts.maxTokens == null ? r : {
    ...r,
    maxTokens: opts.maxTokens,
    reasoningMaxTokens: Math.min(r.reasoningMaxTokens ?? Math.floor(opts.maxTokens * 0.7), Math.floor(opts.maxTokens * 0.7)),
  };
  const started = Date.now();
  let jsonMode = opts.jsonMode !== false;
  let includeUsage = true;
  let acc = emptyUsage();
  for (let guard = 0; guard < 3; guard++) {
    try {
      const got = await post(routed, model, messages, jsonMode, includeUsage);
      return { content: got.content, error: null, usage: addUsage(acc, got.usage, Date.now() - started) };
    } catch (err) {
      const status = (err as { status?: number }).status;
      const partial = (err as { usage?: Usage }).usage;
      if (partial) acc = addUsage(acc, partial);
      if (status === 400 && (jsonMode || includeUsage)) { jsonMode = false; includeUsage = false; continue; }
      return { content: null, error: (err as Error).message, usage: { ...acc, latency_ms: Date.now() - started } };
    }
  }
  return { content: null, error: 'unreachable', usage: { ...acc, latency_ms: Date.now() - started } };
}

/** One review cell call; one repair attempt when the reply breaks the contract. Never invents a verdict. */
export async function askCell(r: Routing, model: string, system: string, user: string): Promise<{ answer: CellAnswer | null; error: string | null; ms: number; usage: Usage }> {
  const started = Date.now();
  const messages: Message[] = [{ role: 'system', content: system }, { role: 'user', content: user }];
  let acc = emptyUsage();
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await complete(r, model, messages, true);
    acc = addUsage(acc, res.usage, Date.now() - started);
    if (!res.content) return { answer: null, error: res.error, ms: Date.now() - started, usage: acc };
    const { answer, errors } = parseAnswer(res.content);
    if (answer) return { answer, error: null, ms: Date.now() - started, usage: acc };
    if (attempt === 1) return { answer: null, error: `invalid reviewer output: ${errors.slice(0, 3).join('; ')}`, ms: Date.now() - started, usage: acc };
    messages.push({ role: 'assistant', content: res.content }, { role: 'user', content: `Your reply broke the output contract: ${errors.slice(0, 5).join('; ')}. Reply again with the JSON object only.` });
  }
  return { answer: null, error: 'unreachable', ms: Date.now() - started, usage: acc };
}
