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
  securityModel: string | null;
  timeoutMs: number;
  reasoningEffort: string | null;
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

const norm = (m: string): string => m.trim().toLowerCase();
const leaf = (m: string): string => norm(m).split('/').pop() as string;
export const sameModel = (a: string, b: string): boolean => norm(a) === norm(b) || leaf(a) === leaf(b);

export function routing(env: NodeJS.ProcessEnv = process.env): Routing {
  const r: Routing = {
    configured: false, reason: null,
    baseUrl: env.REVIEW_BASE_URL?.trim().replace(/\/+$/, '') || null,
    apiKey: env.REVIEW_API_KEY?.trim() || null,
    generator: env.GENERATOR_MODEL?.trim() || null,
    defaultModel: env.REVIEW_MODEL?.trim() || null,
    securityModel: env.REVIEW_SECURITY_MODEL?.trim() || null,
    // Reasoning models spend 90-270 s on security slices; 120 s timed most of them out.
    timeoutMs: Number(env.REVIEW_TIMEOUT_MS || 240_000),
    reasoningEffort: env.REVIEW_REASONING_EFFORT?.trim() || null,
  };
  if (!r.baseUrl || !r.apiKey) r.reason = 'REVIEW_BASE_URL / REVIEW_API_KEY not set — LLM cells not executed';
  else if (!r.defaultModel) r.reason = 'REVIEW_MODEL not set — no independent reviewer model to route to';
  else if (r.generator && sameModel(r.generator, r.defaultModel)) r.reason = `refused: GENERATOR_MODEL (${r.generator}) equals REVIEW_MODEL — a model may not review its own diff`;
  else if (r.generator && r.securityModel && sameModel(r.generator, r.securityModel)) r.reason = `refused: GENERATOR_MODEL (${r.generator}) equals REVIEW_SECURITY_MODEL`;
  else r.configured = true;
  return r;
}

export const refused = (r: Routing): boolean => !!r.reason?.startsWith('refused');

export function modelFor(r: Routing, lens: Lens): string {
  return (lens === 'security' && r.securityModel) || (r.defaultModel as string);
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
  return { answer: { status: d.status as CellAnswer['status'], findings, contract: typeof d.contract === 'string' ? d.contract.slice(0, 800) : '' }, errors: [] };
}

type Message = { role: string; content: string };

export function chatBody(r: Routing, model: string, messages: Message[], jsonMode: boolean): Record<string, unknown> {
  return {
    model, temperature: 0, messages,
    ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    ...(r.reasoningEffort ? { reasoning: { effort: r.reasoningEffort } } : {}),
  };
}

async function chat(r: Routing, model: string, messages: Message[], jsonMode: boolean): Promise<string> {
  const res = await fetch(`${r.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${r.apiKey}` },
    body: JSON.stringify(chatBody(r, model, messages, jsonMode)),
    signal: AbortSignal.timeout(r.timeoutMs),
  });
  const body = await res.text();
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`), { status: res.status });
  const content = (JSON.parse(body) as { choices?: Array<{ message?: { content?: string } }> }).choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('response has no choices[0].message.content');
  return content;
}

/** One review cell call; one repair attempt when the reply breaks the contract. Never invents a verdict. */
export async function askCell(r: Routing, model: string, system: string, user: string): Promise<{ answer: CellAnswer | null; error: string | null; ms: number }> {
  const started = Date.now();
  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  let jsonMode = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: string;
    try {
      raw = await chat(r, model, messages, jsonMode);
    } catch (err) {
      if (jsonMode && (err as { status?: number }).status === 400) { jsonMode = false; attempt--; continue; }
      return { answer: null, error: (err as Error).message, ms: Date.now() - started };
    }
    const { answer, errors } = parseAnswer(raw);
    if (answer) return { answer, error: null, ms: Date.now() - started };
    if (attempt === 1) return { answer: null, error: `invalid reviewer output: ${errors.slice(0, 3).join('; ')}`, ms: Date.now() - started };
    messages.push({ role: 'assistant', content: raw }, { role: 'user', content: `Your reply broke the output contract: ${errors.slice(0, 5).join('; ')}. Reply again with the JSON object only.` });
  }
  return { answer: null, error: 'unreachable', ms: Date.now() - started };
}
