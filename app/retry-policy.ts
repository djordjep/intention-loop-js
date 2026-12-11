// Intention: intention/002-bounded-retry-worker.md#constraints | BDR-002
/** Total acquirer attempts per manual retry request, including the first (BDR-002). */
export const MAX_ATTEMPTS = 3;
const MAX_BACKOFF_MS = 60_000;

export type AttemptOutcome = 'approved' | 'declined' | 'unavailable' | 'timeout' | 'network';
export type Decision =
  | { kind: 'succeeded' }
  | { kind: 'abandoned'; reason: string }
  | { kind: 'retry'; delayMs: number };

export function backoffMs(attempt: number, baseMs: number): number {
  return Math.min(MAX_BACKOFF_MS, baseMs * 2 ** Math.max(0, attempt - 1));
}

export function classifyStatus(status: number): AttemptOutcome {
  if (status >= 200 && status < 300) return 'approved';
  if (status === 402 || (status >= 400 && status < 500 && status !== 408 && status !== 429)) return 'declined';
  return 'unavailable';
}

export function decide(outcome: AttemptOutcome, attempt: number, baseMs: number): Decision {
  if (outcome === 'approved') return { kind: 'succeeded' };
  if (outcome === 'declined') return { kind: 'abandoned', reason: 'card_declined' };
  if (attempt >= MAX_ATTEMPTS) return { kind: 'abandoned', reason: outcome === 'timeout' ? 'upstream_timeout' : 'upstream_unavailable' };
  return { kind: 'retry', delayMs: backoffMs(attempt, baseMs) };
}
