// Intention: intention/001-retry-board.html#J2 | BDR-001 | BDR-008 | ADR-003 | ADR-005
import type { Db } from './db.ts';
import { currentTrace, emit } from './trace.ts';
import type { CreatePaymentInput } from './validation.ts';

export type PaymentStatus = 'failed' | 'queued' | 'retrying' | 'succeeded' | 'abandoned';

export interface PaymentView {
  id: number;
  customer: string;
  amount_cents: number;
  currency: string;
  status: PaymentStatus;
  last_error: string | null;
  attempt_count: number;
  updated_at: number;
}

export interface AttemptView { attempt: number; outcome: string; http_status: number | null; duration_ms: number; created_at: number }

/** One query per board load: attempt counts are aggregated, never fetched per card. */
export function listPayments(db: Db, tenantId: string): PaymentView[] {
  return db.prepare(
    `SELECT p.id, p.customer, p.amount_cents, p.currency, p.status, p.last_error, p.updated_at,
            COUNT(a.id) AS attempt_count
       FROM payments p LEFT JOIN attempts a ON a.payment_id = p.id
      WHERE p.tenant_id = ?
      GROUP BY p.id
      ORDER BY p.updated_at DESC, p.id DESC
      LIMIT 200`,
  ).all<PaymentView>(tenantId);
}

export function getPayment(db: Db, tenantId: string, id: number): (PaymentView & { attempts: AttemptView[] }) | undefined {
  const payment = db.prepare(
    `SELECT p.id, p.customer, p.amount_cents, p.currency, p.status, p.last_error, p.updated_at,
            (SELECT COUNT(*) FROM attempts a WHERE a.payment_id = p.id) AS attempt_count
       FROM payments p WHERE p.id = ? AND p.tenant_id = ?`,
  ).get<PaymentView>(id, tenantId);
  if (!payment) return undefined;
  const attempts = db.prepare(
    'SELECT attempt, outcome, http_status, duration_ms, created_at FROM attempts WHERE payment_id = ? ORDER BY id',
  ).all<AttemptView>(id);
  return { ...payment, attempts };
}

export function createPayment(
  db: Db, tenantId: string, input: CreatePaymentInput, rawKey: string | null, now: number,
): { payment: PaymentView; created: boolean } {
  const idempotencyKey = rawKey || null;
  return db.transaction(() => {
    if (idempotencyKey !== null) {
      const existing = db.prepare('SELECT id FROM payments WHERE tenant_id = ? AND idempotency_key = ?')
        .get<{ id: number }>(tenantId, idempotencyKey);
      if (existing) return { payment: getPayment(db, tenantId, existing.id) as PaymentView, created: false };
    }
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO payments (tenant_id, customer, amount_cents, currency, status, last_error, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'failed', 'recorded_manually', ?, ?, ?)`,
    ).run(tenantId, input.customer, input.amount_cents, input.currency, idempotencyKey, now, now);
    return { payment: getPayment(db, tenantId, Number(lastInsertRowid)) as PaymentView, created: true };
  });
}

export type RetryResult =
  | { kind: 'queued'; payment: PaymentView; jobId: number }
  | { kind: 'conflict'; payment: PaymentView }
  | { kind: 'not_found' };

/**
 * Atomic state transition: only the request that flips failed|abandoned -> queued
 * enqueues a job, so concurrent clicks, tabs, or API bursts charge once (BDR-008).
 *
 * `payments.last_error` is only the reason for the current status, so a new retry clears it.
 * Prior retry-attempt failures stay in the append-only attempts table (initial intake rows start at status='failed', last_error='recorded_manually' before any retry attempt).
 */
export function requestRetry(
  db: Db, tenantId: string, id: number, correlationId: string, note: string | null, now: number,
): RetryResult {
  return db.transaction((): RetryResult => {
    const flipped = db.prepare(
      `UPDATE payments SET status = 'queued', last_error = NULL, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status IN ('failed', 'abandoned')`,
    ).run(now, id, tenantId);
    if (Number(flipped.changes) === 0) {
      const current = getPayment(db, tenantId, id);
      return current ? { kind: 'conflict', payment: current } : { kind: 'not_found' };
    }
    const trace = currentTrace();
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO jobs (payment_id, state, attempts, run_at, correlation_id, intention_ref, run_id, note, created_at)
       VALUES (?, 'pending', 0, ?, ?, ?, ?, ?, ?)`,
    ).run(id, now, correlationId, trace?.intentionRef ?? null, trace?.runId ?? null, note, now);
    const jobId = Number(lastInsertRowid);
    emit({ kind: 'job_enqueue', name: 'payment.retry', meta: { entity: `payment:${id}`, job_id: jobId } });
    return { kind: 'queued', payment: getPayment(db, tenantId, id) as PaymentView, jobId };
  });
}