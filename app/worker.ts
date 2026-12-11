// Intention: intention/002-bounded-retry-worker.md#J1 | BDR-002 | ADR-001
import { performance } from 'node:perf_hooks';
import type { Db } from './db.ts';
import { classifyStatus, decide, MAX_ATTEMPTS, type AttemptOutcome } from './retry-policy.ts';
import { CORRELATION_HEADER, emit, withCorrelation } from './trace.ts';

export interface WorkerOptions {
  db: Db;
  acquirerUrl: string;
  retryBaseMs: number;
  timeoutMs: number;
  pollMs: number;
  concurrency?: number;
  now?: () => number;
}

interface JobRow { id: number; payment_id: number; attempts: number; correlation_id: string }
interface PaymentRow { id: number; amount_cents: number; currency: string }

function claimDueJobs(db: Db, now: number, limit: number): JobRow[] {
  return db.transaction(() => {
    const due = db.prepare(
      "SELECT id, payment_id, attempts, correlation_id FROM jobs WHERE state = 'pending' AND run_at <= ? ORDER BY run_at LIMIT ?",
    ).all<JobRow>(now, limit);
    for (const job of due) db.prepare("UPDATE jobs SET state = 'running' WHERE id = ?").run(job.id);
    return due;
  });
}

async function charge(opts: WorkerOptions, job: JobRow, payment: PaymentRow, attempt: number): Promise<{ outcome: AttemptOutcome; status: number | null; ms: number }> {
  const started = performance.now();
  const name = 'POST acquirer/charges';
  try {
    const res = await fetch(`${opts.acquirerUrl}/charges`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `payment:${payment.id}:job:${job.id}`,
        [CORRELATION_HEADER]: job.correlation_id,
      },
      body: JSON.stringify({ reference: `payment:${payment.id}`, amount_cents: payment.amount_cents, currency: payment.currency }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    await res.arrayBuffer();
    const ms = performance.now() - started;
    emit({ source: 'external', kind: 'request_out', name, status: res.status, duration_ms: ms, meta: { attempt } });
    return { outcome: classifyStatus(res.status), status: res.status, ms };
  } catch (err) {
    const ms = performance.now() - started;
    const outcome: AttemptOutcome = (err as Error).name === 'TimeoutError' ? 'timeout' : 'network';
    emit({ source: 'external', kind: 'request_out', name, status: outcome, duration_ms: ms, meta: { attempt } });
    return { outcome, status: null, ms };
  }
}

export async function processJob(opts: WorkerOptions, job: JobRow): Promise<void> {
  const { db } = opts;
  const now = opts.now ?? Date.now;
  const attempt = job.attempts + 1;
  const entity = `payment:${job.payment_id}`;
  const payment = db.prepare('SELECT id, amount_cents, currency FROM payments WHERE id = ?').get<PaymentRow>(job.payment_id);
  if (!payment) {
    db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(job.id);
    emit({ kind: 'warning', name: 'payment.retry.orphan_job', meta: { entity, job_id: job.id } });
    return;
  }
  db.prepare("UPDATE payments SET status = 'retrying', updated_at = ? WHERE id = ?").run(now(), payment.id);

  const result = await charge(opts, job, payment, attempt);
  const decision = decide(result.outcome, attempt, opts.retryBaseMs);
  const final = decision.kind !== 'retry';

  db.transaction(() => {
    db.prepare(
      'INSERT INTO attempts (payment_id, job_id, attempt, outcome, http_status, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(payment.id, job.id, attempt, result.outcome, result.status, Math.round(result.ms), now());
    if (decision.kind === 'retry') {
      db.prepare("UPDATE jobs SET state = 'pending', attempts = ?, run_at = ? WHERE id = ?").run(attempt, now() + decision.delayMs, job.id);
    } else {
      db.prepare("UPDATE jobs SET state = 'done', attempts = ? WHERE id = ?").run(attempt, job.id);
      const status = decision.kind === 'succeeded' ? 'succeeded' : 'abandoned';
      const reason = decision.kind === 'abandoned' ? decision.reason : null;
      db.prepare('UPDATE payments SET status = ?, last_error = ?, updated_at = ? WHERE id = ?').run(status, reason, now(), payment.id);
    }
  });

  emit({ kind: 'job_attempt', name: 'payment.retry', duration_ms: result.ms, status: result.outcome,
    meta: { entity, job_id: job.id, attempt, max_attempts: MAX_ATTEMPTS, final, decision: decision.kind } });
  if (decision.kind === 'retry') {
    emit({ kind: 'retry', name: 'payment.retry', meta: { entity, job_id: job.id, attempt, next_delay_ms: decision.delayMs } });
  }
}

export function startWorker(opts: WorkerOptions): { stop: () => Promise<void>; tick: () => Promise<number> } {
  const now = opts.now ?? Date.now;
  const inflight = new Set<Promise<void>>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let lastPollError: string | undefined;

  const tick = async (): Promise<number> => {
    const free = (opts.concurrency ?? 4) - inflight.size;
    if (free <= 0) return 0;
    const jobs = claimDueJobs(opts.db, now(), free);
    for (const job of jobs) {
      const p = withCorrelation({ correlationId: job.correlation_id, source: 'worker' }, () => processJob(opts, job))
        .catch((err: unknown) => {
          try {
            withCorrelation({ correlationId: job.correlation_id, source: 'worker' }, () =>
              emit({ kind: 'error', name: 'payment.retry', meta: { job_id: job.id, message: (err as Error).message } }));
            opts.db.prepare("UPDATE jobs SET state = 'pending', run_at = ? WHERE id = ?").run(now() + opts.retryBaseMs, job.id);
          } catch (requeueErr) {
            // The job stays 'running'; boot recovery requeues it on the next start.
            console.error(`worker: job ${job.id} failed and could not be requeued: ${(requeueErr as Error).message}`);
          }
        })
        .finally(() => inflight.delete(p));
      inflight.add(p);
    }
    return jobs.length;
  };

  const loop = (): void => {
    if (stopped) return;
    tick()
      .catch((err: unknown) => {
        const message = (err as Error).message;
        if (message !== lastPollError) console.error(`worker: poll failed: ${message}`);
        lastPollError = message;
      })
      .finally(() => { if (!stopped) timer = setTimeout(loop, opts.pollMs); });
  };
  // Jobs left 'running' by a crashed process become due again on boot.
  opts.db.prepare("UPDATE jobs SET state = 'pending' WHERE state = 'running'").run();
  loop();

  return {
    tick,
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      await Promise.allSettled([...inflight]);
    },
  };
}
