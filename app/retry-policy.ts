// Intention: intention/003-durable-jobs-and-run-signature.md#J8 | BDR-002 | BDR-011 | BDR-012 | BDR-015
/** Total acquirer attempts per manual retry request, including the first and crash-interrupted ones (BDR-002, BDR-012). */
export const MAX_ATTEMPTS = 3;
/** Lookup-only reconciliations after an unknown final outcome; lookups are not attempts (BDR-015). */
export const MAX_LOOKUPS = 3;
/** Consecutive claims without a recorded outcome before a job is parked as a crash loop (BDR-012). */
export const MAX_CLAIMS = 3;
const MAX_BACKOFF_MS = 60_000;

export type AttemptOutcome = 'approved' | 'declined' | 'unavailable' | 'timeout' | 'network';
/** Outcomes after which the charge may or may not have landed: look it up before acting (BDR-011). */
export const UNKNOWN_OUTCOMES: ReadonlySet<string> = new Set(['timeout', 'network', 'interrupted']);

export type Decision =
  | { kind: 'succeeded' }
  | { kind: 'abandoned'; reason: string }
  /** lookupFirst: the outcome is unknown, so the next holder must GET /charges before any new POST (BDR-011). */
  | { kind: 'retry'; delayMs: number; lookupFirst: boolean }
  | { kind: 'reconcile'; delayMs: number };

export function backoffMs(attempt: number, baseMs: number): number {
  return Math.min(MAX_BACKOFF_MS, baseMs * 2 ** Math.max(0, attempt - 1));
}

/** Delay before lookup n (0-based) continues the attempt backoff curve past MAX_ATTEMPTS. */
export function lookupDelayMs(n: number, baseMs: number): number {
  return backoffMs(MAX_ATTEMPTS + 1 + n, baseMs);
}

export function classifyStatus(status: number): AttemptOutcome {
  if (status >= 200 && status < 300) return 'approved';
  if (status === 402 || (status >= 400 && status < 500 && status !== 408 && status !== 429)) return 'declined';
  return 'unavailable';
}

/** Only approved/declined are final on their own; an unknown outcome is never retried blind and never abandoned unlooked. */
export function decide(outcome: AttemptOutcome, attempt: number, baseMs: number): Decision {
  if (outcome === 'approved') return { kind: 'succeeded' };
  if (outcome === 'declined') return { kind: 'abandoned', reason: 'card_declined' };
  // timeout/network may already have charged: the next holder must GET /charges before POST.
  if (UNKNOWN_OUTCOMES.has(outcome) && attempt < MAX_ATTEMPTS) return { kind: 'retry', delayMs: backoffMs(attempt, baseMs), lookupFirst: true };
  if (attempt < MAX_ATTEMPTS) return { kind: 'retry', delayMs: backoffMs(attempt, baseMs), lookupFirst: false };
  if (UNKNOWN_OUTCOMES.has(outcome)) return { kind: 'reconcile', delayMs: lookupDelayMs(0, baseMs) };
  return { kind: 'abandoned', reason: 'upstream_unavailable' };
}
