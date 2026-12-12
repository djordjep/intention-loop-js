// Intention: intention/003-durable-jobs-and-run-signature.md#J1 | BDR-002 | BDR-010 | BDR-011 | BDR-012 | BDR-015 | ADR-004 | ADR-005
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Db } from './db.ts';
import {
  classifyStatus, decide, lookupDelayMs, MAX_ATTEMPTS, MAX_CLAIMS, MAX_LOOKUPS, UNKNOWN_OUTCOMES, type AttemptOutcome,
} from './retry-policy.ts';
import { CORRELATION_HEADER, currentTrace, emit, INTENTION_HEADER, RUN_HEADER, withCorrelation } from './trace.ts';

export interface WorkerOptions {
  db: Db;
  acquirerUrl: string;
  retryBaseMs: number;
  timeoutMs: number;
  pollMs: number;
  concurrency?: number;
  now?: () => number;
  /** jobs.lease_owner for this process; one per process (ADR-004). */
  owner?: string;
  /** Defaults to 3 × timeoutMs so a lookup plus a POST fit inside one lease. */
  leaseMs?: number;
}

export interface ClaimedJob {
  id: number; payment_id: number; attempts: number; lookups: number; claims: number; lease_epoch: number;
  correlation_id: string; intention_ref: string | null; run_id: string | null;
  /** Attempt numbers left 'started' by a previous holder, now marked 'interrupted'. */
  interrupted: number[];
}
export interface Lease { owner: string; epoch: number }
interface PaymentRow { id: number; amount_cents: number; currency: string }

/** Atomically leases due or lease-expired jobs; boot never resets 'running' jobs (ADR-004). */
export function claimDueJobs(db: Db, owner: string, now: number, leaseMs: number, limit: number): ClaimedJob[] {
  // WAL readers never block: only take the write lock when something is due.
  const any = db.prepare(
    `SELECT 1 FROM jobs WHERE (state = 'pending' AND run_at <= ?) OR (state = 'running' AND (lease_until IS NULL OR lease_until <= ?)) LIMIT 1`,
  ).get(now, now);
  if (!any) return [];
  return db.transaction(() => {
    const due = db.prepare(
      `SELECT id, payment_id, attempts, lookups, claims, lease_epoch, correlation_id, intention_ref, run_id FROM jobs
        WHERE (state = 'pending' AND run_at <= ?) OR (state = 'running' AND (lease_until IS NULL OR lease_until <= ?))
        ORDER BY run_at, id LIMIT ?`,
    ).all<Omit<ClaimedJob, 'interrupted'>>(now, now, limit);
    return due.map((job) => {
      db.prepare(
        `UPDATE jobs SET state = 'running', lease_owner = ?, lease_until = ?, lease_epoch = lease_epoch + 1, claims = claims + 1
          WHERE id = ?`,
      ).run(owner, now + leaseMs, job.id);
      const interrupted = db.prepare("SELECT attempt FROM attempts WHERE job_id = ? AND outcome = 'started'")
        .all<{ attempt: number }>(job.id).map((a) => a.attempt);
      if (interrupted.length) db.prepare("UPDATE attempts SET outcome = 'interrupted' WHERE job_id = ? AND outcome = 'started'").run(job.id);
      return { ...job, lease_epoch: job.lease_epoch + 1, claims: job.claims + 1, interrupted };
    });
  });
}

type JobWrite = { kind: 'done'; lookups: number } | { kind: 'pending'; runAt: number; lookups: number; claims: number };

/** Writes the job row only while this lease is current, then `rest` in the same transaction. False = lease lost. */
function fenced(db: Db, job: ClaimedJob, lease: Lease, write: JobWrite, rest: () => void = () => {}): boolean {
  return db.transaction(() => {
    const { changes } = write.kind === 'done'
      ? db.prepare(
        `UPDATE jobs SET state = 'done', lookups = ?, claims = 0, lease_owner = NULL, lease_until = NULL
          WHERE id = ? AND lease_owner = ? AND lease_epoch = ?`,
      ).run(write.lookups, job.id, lease.owner, lease.epoch)
      : db.prepare(
        `UPDATE jobs SET state = 'pending', run_at = ?, lookups = ?, claims = ?, lease_owner = NULL, lease_until = NULL
          WHERE id = ? AND lease_owner = ? AND lease_epoch = ?`,
      ).run(write.runAt, write.lookups, write.claims, job.id, lease.owner, lease.epoch);
    if (Number(changes) === 0) return false;
    rest();
    return true;
  });
}

function leaseLost(db: Db, job: ClaimedJob, discarded: string): void {
  const current = db.prepare('SELECT lease_epoch FROM jobs WHERE id = ?').get<{ lease_epoch: number }>(job.id);
  emit({ kind: 'warning', name: 'job.lease_lost', status: discarded,
    meta: { entity: `payment:${job.payment_id}`, job_id: job.id, current_epoch: current?.lease_epoch ?? null } });
}

function traceHeaders(job: ClaimedJob): Record<string, string> {
  return {
    [CORRELATION_HEADER]: job.correlation_id,
    ...(job.intention_ref ? { [INTENTION_HEADER]: job.intention_ref } : {}),
    ...(job.run_id ? { [RUN_HEADER]: job.run_id } : {}),
  };
}

/**
 * GET /charges by payment reference (BDR-011).
 * `true` — a charge is already visible.
 * `false` — the lookup succeeded and the charge is not visible upstream yet. It may land late
 * (BDR-015 / J8). While attempts remain, processJob may POST again; once attempts are spent it
 * keeps polling this result up to MAX_LOOKUPS and does not POST.
 * `null` — lookup transport or HTTP failure (timeout, network, or a non-OK response). processJob
 * does not POST; it keeps polling up to MAX_LOOKUPS.
 */
async function lookup(opts: WorkerOptions, job: ClaimedJob, reason: string): Promise<boolean | null> {
  const started = performance.now();
  const meta = { entity: `payment:${job.payment_id}`, job_id: job.id, reason };
  try {
    const res = await fetch(`${opts.acquirerUrl}/charges?reference=${encodeURIComponent(`payment:${job.payment_id}`)}`, {
      headers: traceHeaders(job), signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const body = (await res.json().catch(() => null)) as { charges?: unknown } | null;
    const found = res.ok && Array.isArray(body?.charges) ? body.charges.length > 0 : null;
    emit({ source: 'external', kind: 'request_out', name: 'GET /charges', status: res.status, duration_ms: performance.now() - started, meta: { ...meta, found } });
    return found;
  } catch (err) {
    const status = (err as Error).name === 'TimeoutError' ? 'timeout' : 'network';
    emit({ source: 'external', kind: 'request_out', name: 'GET /charges', status, duration_ms: performance.now() - started, meta: { ...meta, found: null } });
    return null;
  }
}

async function charge(opts: WorkerOptions, job: ClaimedJob, payment: PaymentRow, attempt: number): Promise<{ outcome: AttemptOutcome; status: number | null; ms: number }> {
  const started = performance.now();
  const meta = { entity: `payment:${payment.id}`, job_id: job.id, attempt };
  try {
    const res = await fetch(`${opts.acquirerUrl}/charges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': `payment:${payment.id}:job:${job.id}`, ...traceHeaders(job) },
      body: JSON.stringify({ reference: `payment:${payment.id}`, amount_cents: payment.amount_cents, currency: payment.currency }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    await res.arrayBuffer();
    const ms = performance.now() - started;
    emit({ source: 'external', kind: 'request_out', name: 'POST /charges', status: res.status, duration_ms: ms, meta });
    return { outcome: classifyStatus(res.status), status: res.status, ms };
  } catch (err) {
    const ms = performance.now() - started;
    const outcome: AttemptOutcome = (err as Error).name === 'TimeoutError' ? 'timeout' : 'network';
    emit({ source: 'external', kind: 'request_out', name: 'POST /charges', status: outcome, duration_ms: ms, meta });
    return { outcome, status: null, ms };
  }
}

export async function processJob(opts: WorkerOptions, job: ClaimedJob, lease: Lease): Promise<void> {
  const { db } = opts;
  const now = opts.now ?? Date.now;
  const entity = `payment:${job.payment_id}`;
  const base = { entity, job_id: job.id, max_attempts: MAX_ATTEMPTS };
  for (const attempt of job.interrupted) {
    emit({ kind: 'job_attempt', name: 'payment.retry', status: 'interrupted', meta: { ...base, attempt, final: false } });
  }

  /** Final state reached without a new charge (lookup or parking). */
  const settle = (status: 'succeeded' | 'abandoned', reason: string | null, lookups: number, via: string): void => {
    const ok = fenced(db, job, lease, { kind: 'done', lookups }, () => {
      db.prepare('UPDATE payments SET status = ?, last_error = ?, updated_at = ? WHERE id = ?').run(status, reason, now(), job.payment_id);
    });
    if (!ok) return leaseLost(db, job, `${status}:${via}`);
    emit({ kind: 'job_attempt', name: 'payment.retry', status, meta: { ...base, attempt: job.attempts, lookups, final: true, decision: status, via, reason } });
  };

  const payment = db.prepare('SELECT id, amount_cents, currency FROM payments WHERE id = ?').get<PaymentRow>(job.payment_id);
  if (!payment) {
    if (fenced(db, job, lease, { kind: 'done', lookups: job.lookups })) emit({ kind: 'warning', name: 'payment.retry.orphan_job', meta: { entity, job_id: job.id } });
    return;
  }

  // BDR-012 / BDR-011: a job that keeps killing its holder never charges again.
  // One clean empty lookup (`false`) settles worker_crash_loop; a failed lookup (`null`) retries lookup-only up to MAX_LOOKUPS.
  if (job.claims > MAX_CLAIMS) {
    const found = await lookup(opts, job, 'crash_loop');
    const lookups = job.lookups + 1;
    if (found === true) return settle('succeeded', null, lookups, 'crash_loop');
    if (found === false || lookups >= MAX_LOOKUPS || job.claims >= MAX_CLAIMS + MAX_LOOKUPS) {
      return settle('abandoned', 'worker_crash_loop', lookups, 'crash_loop');
    }
    const delayMs = lookupDelayMs(lookups, opts.retryBaseMs);
    if (!fenced(db, job, lease, { kind: 'pending', runAt: now() + delayMs, lookups, claims: job.claims })) {
      return leaseLost(db, job, 'crash_loop_lookup_failed');
    }
    emit({ kind: 'retry', name: 'payment.reconcile', meta: { entity, job_id: job.id, lookups, next_delay_ms: delayMs } });
    return;
  }

  const last = db.prepare('SELECT outcome FROM attempts WHERE job_id = ? ORDER BY id DESC LIMIT 1').get<{ outcome: string }>(job.id);
  const unknown = !!last && UNKNOWN_OUTCOMES.has(last.outcome);

  // BDR-015: attempts are spent. `found === false` (not visible yet) and `found === null`
  // (lookup transport/HTTP failure) both keep polling up to MAX_LOOKUPS; neither starts another POST.
  if (job.attempts >= MAX_ATTEMPTS) {
    const found = await lookup(opts, job, 'outcome_unknown');
    if (found) return settle('succeeded', null, job.lookups + 1, 'lookup');
    const lookups = job.lookups + 1;
    if (lookups >= MAX_LOOKUPS) return settle('abandoned', 'upstream_timeout', lookups, 'lookup');
    const delayMs = lookupDelayMs(lookups, opts.retryBaseMs);
    if (!fenced(db, job, lease, { kind: 'pending', runAt: now() + delayMs, lookups, claims: 0 })) return leaseLost(db, job, 'lookup_empty');
    emit({ kind: 'retry', name: 'payment.reconcile', meta: { entity, job_id: job.id, lookups, next_delay_ms: delayMs } });
    return;
  }

  // BDR-011: the previous attempt may have charged; ask before charging again.
  // `found === false` falls through to a POST (not visible yet, attempts remain).
  // `found === null` does not POST; it polls up to MAX_LOOKUPS.
  if (unknown) {
    const found = await lookup(opts, job, last.outcome);
    if (found) return settle('succeeded', null, job.lookups, 'lookup');
    if (found === null) {
      const lookups = job.lookups + 1;
      if (lookups >= MAX_LOOKUPS) return settle('abandoned', 'upstream_timeout', lookups, 'lookup');
      const delayMs = lookupDelayMs(lookups, opts.retryBaseMs);
      if (!fenced(db, job, lease, { kind: 'pending', runAt: now() + delayMs, lookups, claims: 0 })) return leaseLost(db, job, 'lookup_failed');
      emit({ kind: 'retry', name: 'payment.reconcile', meta: { entity, job_id: job.id, lookups, next_delay_ms: delayMs } });
      return;
    }
  }

  // BDR-012: the attempt is counted before the call, so a crash mid-call still spends it.
  const attempt = job.attempts + 1;
  const leaseMs = opts.leaseMs ?? 3 * opts.timeoutMs;
  const attemptId = db.transaction((): number | null => {
    const held = db.prepare('UPDATE jobs SET attempts = ?, lease_until = ? WHERE id = ? AND lease_owner = ? AND lease_epoch = ?')
      .run(attempt, now() + leaseMs, job.id, lease.owner, lease.epoch);
    if (Number(held.changes) === 0) return null;
    db.prepare("UPDATE payments SET status = 'retrying', updated_at = ? WHERE id = ?").run(now(), payment.id);
    return Number(db.prepare(
      "INSERT INTO attempts (payment_id, job_id, attempt, outcome, http_status, duration_ms, created_at) VALUES (?, ?, ?, 'started', NULL, 0, ?)",
    ).run(payment.id, job.id, attempt, now()).lastInsertRowid);
  });
  if (attemptId === null) return leaseLost(db, job, 'not_started');
  const runJob = currentTrace()?.job;
  if (runJob) runJob.attempt = attempt;
  emit({ kind: 'job_attempt', name: 'payment.retry', status: 'started', meta: { ...base, attempt, final: false } });

  const result = await charge(opts, job, payment, attempt);
  const decision = decide(result.outcome, attempt, opts.retryBaseMs);
  const final = decision.kind === 'succeeded' || decision.kind === 'abandoned';
  const write: JobWrite = final
    ? { kind: 'done', lookups: job.lookups }
    : { kind: 'pending', runAt: now() + decision.delayMs, lookups: job.lookups, claims: 0 };
  const recorded = fenced(db, job, lease, write, () => {
    db.prepare('UPDATE attempts SET outcome = ?, http_status = ?, duration_ms = ? WHERE id = ?')
      .run(result.outcome, result.status, Math.round(result.ms), attemptId);
    if (decision.kind === 'succeeded' || decision.kind === 'abandoned') {
      const reason = decision.kind === 'abandoned' ? decision.reason : null;
      db.prepare('UPDATE payments SET status = ?, last_error = ?, updated_at = ? WHERE id = ?').run(decision.kind, reason, now(), payment.id);
    } else if (decision.kind === 'reconcile') {
      db.prepare("UPDATE payments SET status = 'retrying', last_error = 'outcome_unknown', updated_at = ? WHERE id = ?").run(now(), payment.id);
    }
  });
  if (!recorded) return leaseLost(db, job, result.outcome);

  emit({ kind: 'job_attempt', name: 'payment.retry', duration_ms: result.ms, status: result.outcome,
    meta: { ...base, attempt, final, decision: decision.kind } });
  if (decision.kind === 'retry') {
    emit({ kind: 'retry', name: 'payment.retry', meta: { entity, job_id: job.id, attempt, next_delay_ms: decision.delayMs, lookup_first: decision.lookupFirst } });
  } else if (decision.kind === 'reconcile') {
    emit({ kind: 'retry', name: 'payment.reconcile', meta: { entity, job_id: job.id, lookups: 0, next_delay_ms: decision.delayMs, reason: 'outcome_unknown' } });
  }
}

export interface Worker {
  owner: string;
  tick: () => Promise<number>;
  /** Stops claiming, waits up to drainMs (default: one lease) for in-flight jobs, then releases what is still held. */
  stop: (drainMs?: number) => Promise<void>;
}

export function startWorker(opts: WorkerOptions): Worker {
  const now = opts.now ?? Date.now;
  const owner = opts.owner ?? `worker-${randomBytes(4).toString('hex')}`;
  const leaseMs = opts.leaseMs ?? 3 * opts.timeoutMs;
  const inflight = new Set<Promise<void>>();
  const held = new Map<number, { job: ClaimedJob; lease: Lease }>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let lastPollError: string | undefined;

  const inJob = <T>(job: ClaimedJob, fn: () => T): T => withCorrelation({
    correlationId: job.correlation_id, source: 'worker', intentionRef: job.intention_ref ?? undefined, runId: job.run_id ?? undefined,
    job: { id: job.id, attempt: job.attempts, lease_epoch: job.lease_epoch },
  }, fn);

  /** Hands the job back without waiting for lease expiry; claims are kept (keepClaims) when the release follows a crash-like error. */
  const release = (job: ClaimedJob, lease: Lease, keepClaims: boolean): void => {
    const claims = keepClaims ? job.claims : Math.max(0, job.claims - 1);
    const started = opts.db.prepare("SELECT attempt FROM attempts WHERE job_id = ? AND outcome = 'started'").all<{ attempt: number }>(job.id);
    const ok = fenced(opts.db, job, lease, { kind: 'pending', runAt: now() + (keepClaims ? opts.retryBaseMs : 0), lookups: job.lookups, claims }, () => {
      opts.db.prepare("UPDATE attempts SET outcome = 'interrupted' WHERE job_id = ? AND outcome = 'started'").run(job.id);
    });
    if (!ok) return;
    for (const a of started) {
      emit({ kind: 'job_attempt', name: 'payment.retry', status: 'interrupted', meta: { entity: `payment:${job.payment_id}`, job_id: job.id, attempt: a.attempt, max_attempts: MAX_ATTEMPTS, final: false } });
    }
    emit({ kind: 'warning', name: 'job.lease_released', meta: { entity: `payment:${job.payment_id}`, job_id: job.id, keep_claims: keepClaims } });
  };

  const tick = async (): Promise<number> => {
    if (stopped) return 0;
    const free = (opts.concurrency ?? 4) - inflight.size;
    if (free <= 0) return 0;
    const jobs = claimDueJobs(opts.db, owner, now(), leaseMs, free);
    for (const job of jobs) {
      const lease: Lease = { owner, epoch: job.lease_epoch };
      held.set(job.id, { job, lease });
      const p = inJob(job, () => processJob(opts, job, lease))
        .catch((err: unknown) => {
          try {
            inJob(job, () => {
              emit({ kind: 'error', name: 'payment.retry', meta: { job_id: job.id, message: (err as Error).message } });
              release(job, lease, true);
            });
          } catch (releaseErr) {
            // The lease expires on its own and another claim takes the job over (ADR-004).
            console.error(`worker: job ${job.id} failed and could not be released: ${(releaseErr as Error).message}`);
          }
        })
        .finally(() => { inflight.delete(p); held.delete(job.id); });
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
  loop();

  return {
    owner,
    tick,
    stop: async (drainMs = leaseMs) => {
      stopped = true;
      if (timer) clearTimeout(timer);
      let wait: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled([...inflight]),
        new Promise((r) => { wait = setTimeout(r, drainMs); }),
      ]);
      clearTimeout(wait);
      for (const { job, lease } of [...held.values()]) {
        try { inJob(job, () => release(job, lease, false)); } catch (err) {
          console.error(`worker: could not release job ${job.id}: ${(err as Error).message}`);
        }
      }
    },
  };
}
