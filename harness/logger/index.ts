// Correlation-scoped JSONL span logger. Zero dependencies on app/ code:
// any Node service can import this module and get spans conforming to
// intention-loop/porting/trace-span.schema.json.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export type SpanSource = 'browser' | 'http' | 'worker' | 'db' | 'external';
export type SpanKind =
  | 'request_in' | 'request_out' | 'sql_query' | 'job_enqueue' | 'job_attempt'
  | 'retry' | 'dom_geometry' | 'js_profile' | 'console_error' | 'warning' | 'error';

export interface RunJob { id: number | string; attempt?: number; lease_epoch?: number }
export interface RunSignature {
  run_id: string;
  commit: string;
  process: { role: string; instance_id: string; pid?: number };
  job?: RunJob;
}

export interface Span {
  correlation_id: string;
  ts: string;
  source: SpanSource;
  kind: SpanKind;
  name: string;
  duration_ms?: number;
  status?: number | string;
  intention_ref?: string;
  run?: RunSignature;
  meta?: Record<string, unknown>;
}

export interface SpanInput {
  source?: SpanSource;
  kind: SpanKind;
  name: string;
  duration_ms?: number;
  status?: number | string;
  intention_ref?: string;
  run?: RunSignature;
  meta?: Record<string, unknown>;
}

interface TraceContext {
  correlationId: string;
  source: SpanSource;
  requestId?: string;
  intentionRef?: string;
  runId?: string;
  /** Mutable on purpose: the worker bumps `attempt` as the job progresses. */
  job?: RunJob;
}

const storage = new AsyncLocalStorage<TraceContext>();
const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const SECRET_KEY = /pass(word)?|secret|token|authorization|cookie|api[_-]?key|session/i;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g;

let traceDir = process.env.TRACE_DIR ?? '.logs/runs';
let enabled = process.env.TRACE_DISABLED !== '1';
let identity: { process: RunSignature['process']; commit: string; runId: string } | null = null;

/** APP_COMMIT, else the git HEAD (suffixed -dirty like the review's commit_sha), else 'unknown'. */
export function commitOf(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  if (env.APP_COMMIT?.trim()) return env.APP_COMMIT.trim();
  const git = (args: string[]): string | null => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const head = git(['rev-parse', 'HEAD']);
  if (!head) return 'unknown';
  return git(['status', '--porcelain'])?.length ? `${head}-dirty` : head;
}

/**
 * `process` mints this process's identity once and turns on the top-level `run` signature for every
 * span; without it spans carry no `run` (single-process adopters stay unchanged).
 */
export function configureTrace(opts: {
  dir?: string; enabled?: boolean;
  process?: { role: string; instanceId?: string }; commit?: string; runId?: string;
}): void {
  if (opts.dir !== undefined) traceDir = opts.dir;
  if (opts.enabled !== undefined) enabled = opts.enabled;
  if (opts.process) {
    const env = process.env;
    identity = {
      process: { role: opts.process.role, instance_id: opts.process.instanceId || env.INSTANCE_ID || `${opts.process.role}-${randomBytes(3).toString('hex')}`, pid: process.pid },
      commit: opts.commit ?? commitOf(),
      runId: opts.runId || env.RUN_ID || 'unscoped',
    };
  } else if (identity && (opts.commit || opts.runId)) {
    identity = { ...identity, commit: opts.commit ?? identity.commit, runId: opts.runId ?? identity.runId };
  }
}

export function processIdentity(): Readonly<{ process: RunSignature['process']; commit: string; runId: string }> | null {
  return identity;
}

/** The run signature for a span written by this process, or undefined when identity is not configured. */
export function runSignature(runId?: string, job?: RunJob): RunSignature | undefined {
  if (!identity) return undefined;
  return { run_id: runId || identity.runId, commit: identity.commit, process: identity.process, ...(job ? { job: { ...job } } : {}) };
}

/** Accept a caller-supplied ID only if it is filesystem-safe; otherwise mint one. */
export function sanitizeCorrelationId(raw: string | null | undefined, prefix = 'srv'): string {
  if (raw && ID_PATTERN.test(raw) && raw !== '.' && raw !== '..') return raw;
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

export function withCorrelation<T>(ctx: TraceContext, fn: () => T): T {
  return storage.run({ ...ctx, correlationId: sanitizeCorrelationId(ctx.correlationId) }, fn);
}

export function currentTrace(): Readonly<TraceContext> | undefined {
  return storage.getStore();
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[DEPTH]';
  if (typeof value === 'string') return value.replace(BEARER, '$1[REDACTED]');
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY.test(k) ? '[REDACTED]' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Append one span for an explicit correlation ID (used by runners outside a request). */
export function writeSpan(correlationId: string, input: SpanInput & { source: SpanSource }): Span {
  const span: Span = {
    correlation_id: sanitizeCorrelationId(correlationId),
    ts: new Date().toISOString(),
    source: input.source,
    kind: input.kind,
    name: input.name,
  };
  if (input.duration_ms !== undefined) span.duration_ms = Math.max(0, Math.round(input.duration_ms * 1000) / 1000);
  if (input.status !== undefined) span.status = input.status;
  if (input.intention_ref) span.intention_ref = input.intention_ref;
  const run = input.run ?? runSignature();
  if (run) span.run = run;
  if (input.meta) span.meta = redact(input.meta) as Record<string, unknown>;
  if (enabled) {
    mkdirSync(traceDir, { recursive: true });
    appendFileSync(join(traceDir, `${span.correlation_id}.jsonl`), JSON.stringify(span) + '\n');
  }
  return span;
}

/** Emit a span into the active correlation context; silently no-op outside one (no startup noise). */
export function emit(input: SpanInput): Span | undefined {
  const ctx = storage.getStore();
  if (!ctx) return undefined;
  const meta = ctx.requestId ? { request_id: ctx.requestId, ...input.meta } : input.meta;
  return writeSpan(ctx.correlationId, {
    ...input,
    source: input.source ?? ctx.source,
    intention_ref: input.intention_ref ?? ctx.intentionRef,
    run: input.run ?? runSignature(ctx.runId, ctx.job),
    meta,
  });
}

export function newRequestId(): string {
  return randomBytes(6).toString('hex');
}
