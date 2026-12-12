// Intention: intention/003-durable-jobs-and-run-signature.md#J1 | BDR-002 | BDR-009 | BDR-010 | BDR-011 | BDR-012 | BDR-015 | ADR-004
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startAcquirer } from '../../app/acquirer.ts';
import type { Db } from '../../app/db.ts';
import { createPayment, getPayment, requestRetry } from '../../app/payments.ts';
import { MAX_ATTEMPTS, MAX_CLAIMS, MAX_LOOKUPS } from '../../app/retry-policy.ts';
import { configureTrace, withCorrelation } from '../../app/trace.ts';
import { claimDueJobs, processJob, startWorker, type ClaimedJob } from '../../app/worker.ts';
import type { Span } from '../../harness/logger/index.ts';
import { seededDb, tempDir } from '../helpers.ts';

let acquirer: Server;
let acquirerUrl: string;
// One database for the file: payment IDs (and so acquirer idempotency keys) stay unique.
let db: Db;

before(async () => {
  db = seededDb();
  acquirer = await startAcquirer(0);
  acquirerUrl = `http://127.0.0.1:${(acquirer.address() as { port: number }).port}`;
});
after(() => { acquirer.closeAllConnections(); acquirer.close(); });

async function settle(amount: number) {
  const { payment } = createPayment(db, 'acme', { customer: `Worker ${amount}`, amount_cents: amount, currency: 'EUR' }, null, Date.now());
  requestRetry(db, 'acme', payment.id, 'worker_test', null, Date.now());
  const worker = startWorker({ db, acquirerUrl, retryBaseMs: 5, timeoutMs: 150, pollMs: 5 });
  try {
    for (let i = 0; i < 400; i++) {
      const p = getPayment(db, 'acme', payment.id);
      if (p && (p.status === 'succeeded' || p.status === 'abandoned')) return p;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('payment did not settle');
  } finally {
    await worker.stop();
  }
}

test('transient outage recovers on attempt 2 against the real sandbox acquirer', async () => {
  const p = await settle(10_002);
  assert.equal(p.status, 'succeeded');
  assert.deepEqual(p.attempts.map((a) => a.outcome), ['unavailable', 'approved']);
});

test('persistent outage stops after exactly 3 attempts', async () => {
  const p = await settle(10_003);
  assert.equal(p.status, 'abandoned');
  assert.equal(p.last_error, 'upstream_unavailable');
  assert.equal(p.attempts.length, 3);
});

test('hard decline is not retried', async () => {
  const p = await settle(10_004);
  assert.equal(p.last_error, 'card_declined');
  assert.equal(p.attempts.length, 1);
});

test('a failing poll never leaks an unhandled rejection; direct tick() still rejects', async () => {
  const broken = seededDb();
  const leaked: unknown[] = [];
  const onLeak = (err: unknown) => { leaked.push(err); };
  process.on('unhandledRejection', onLeak);
  const worker = startWorker({ db: broken, acquirerUrl, retryBaseMs: 5, timeoutMs: 150, pollMs: 5 });
  try {
    broken.raw.close();
    await new Promise((r) => setTimeout(r, 60));
    await assert.rejects(worker.tick());
    assert.deepEqual(leaked, []);
  } finally {
    await worker.stop();
    process.off('unhandledRejection', onLeak);
  }
});

test('a job whose failure handler also fails does not leak an unhandled rejection', async () => {
  const broken = seededDb();
  const { payment } = createPayment(broken, 'acme', { customer: 'Dies Mid Flight', amount_cents: 20_005, currency: 'EUR' }, null, Date.now());
  requestRetry(broken, 'acme', payment.id, 'worker_test', null, Date.now());
  const leaked: unknown[] = [];
  const onLeak = (err: unknown) => { leaked.push(err); };
  process.on('unhandledRejection', onLeak);
  const worker = startWorker({ db: broken, acquirerUrl, retryBaseMs: 5, timeoutMs: 150, pollMs: 5 });
  try {
    await new Promise((r) => setTimeout(r, 60));
    broken.raw.close();
    await new Promise((r) => setTimeout(r, 250));
    assert.deepEqual(leaked, []);
  } finally {
    await worker.stop();
    process.off('unhandledRejection', onLeak);
  }
});

test('slow upstream is cut off by the timeout', async () => {
  const p = await settle(10_005);
  assert.equal(p.last_error, 'upstream_timeout');
  assert.ok(p.attempts.every((a) => a.outcome === 'timeout' && a.duration_ms < 600));
});

// ---------- intention/003: leases, fencing, reconciliation (ADR-004) ----------

let slowAcquirer: Server;
let slowUrl: string;
before(async () => {
  slowAcquirer = await startAcquirer(0, '127.0.0.1', { slowMs: 600 });
  slowUrl = `http://127.0.0.1:${(slowAcquirer.address() as { port: number }).port}`;
});
after(() => { slowAcquirer.closeAllConnections(); slowAcquirer.close(); });

function traceTo(): string {
  const dir = tempDir('runs');
  configureTrace({ dir });
  return dir;
}
const spansOf = (dir: string, cid: string): Span[] =>
  readFileSync(join(dir, `${cid}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Span);

function queue(target: Db, amount: number, cid: string): number {
  const { payment } = createPayment(target, 'acme', { customer: `Lease ${amount}`, amount_cents: amount, currency: 'EUR' }, null, Date.now());
  requestRetry(target, 'acme', payment.id, cid, null, Date.now());
  return payment.id;
}
async function until<T>(probe: () => T | undefined | false, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 10));
  }
}
const charges = async (url: string, id: number): Promise<number> =>
  ((await (await fetch(`${url}/charges?reference=payment:${id}`)).json()) as { charges: unknown[] }).charges.length;
const settled = (target: Db, id: number) => () => {
  const p = getPayment(target, 'acme', id);
  return p && (p.status === 'succeeded' || p.status === 'abandoned') ? p : undefined;
};

test('BDR-010: two workers on one database run each job exactly once', async () => {
  const ids = Array.from({ length: 8 }, (_, i) => queue(db, 30_100 + i * 100, 'two_workers'));
  const a = startWorker({ db, acquirerUrl, retryBaseMs: 5, timeoutMs: 300, pollMs: 2, owner: 'w-a' });
  const b = startWorker({ db, acquirerUrl, retryBaseMs: 5, timeoutMs: 300, pollMs: 2, owner: 'w-b' });
  try {
    for (const id of ids) {
      const p = await until(settled(db, id));
      assert.equal(p.status, 'succeeded');
      assert.equal(p.attempts.length, 1, `payment ${id} attempted once`);
      assert.equal(await charges(acquirerUrl, id), 1);
    }
  } finally { await Promise.all([a.stop(), b.stop()]); }
});

test('BDR-010 / J2: a holder whose lease was taken over cannot record its outcome', async () => {
  const runs = traceTo();
  const id = queue(db, 30_906, 'lease_lost'); // ..06: charge lands at once, answer arrives after the timeout
  const t0 = Date.now();
  const [jobA] = claimDueJobs(db, 'w-a', t0, 1000, 1);
  assert.ok(jobA);
  const opts = { db, acquirerUrl: slowUrl, retryBaseMs: 5, timeoutMs: 250, pollMs: 5 };
  const ctx = (job: ClaimedJob) => ({ correlationId: job.correlation_id, source: 'worker' as const, job: { id: job.id, lease_epoch: job.lease_epoch } });
  const inFlight = withCorrelation(ctx(jobA), () => processJob(opts, jobA, { owner: 'w-a', epoch: jobA.lease_epoch }));
  await until(() => getPayment(db, 'acme', id)?.attempts.some((x) => x.outcome === 'started'));
  // A is "paused": B claims after A's lease_until, looks the charge up first, and settles.
  const [jobB] = claimDueJobs(db, 'w-b', t0 + 1001, 1000, 1);
  assert.ok(jobB);
  assert.equal(jobB.lease_epoch, jobA.lease_epoch + 1);
  assert.deepEqual(jobB.interrupted, [1]);
  await withCorrelation(ctx(jobB), () => processJob(opts, jobB, { owner: 'w-b', epoch: jobB.lease_epoch }));
  await inFlight;
  const p = getPayment(db, 'acme', id);
  assert.equal(p?.status, 'succeeded', 'B found the charge');
  assert.deepEqual(p?.attempts.map((x) => x.outcome), ['interrupted'], "A's timeout was discarded");
  assert.equal(await charges(slowUrl, id), 1);
  const spans = spansOf(runs, 'lease_lost');
  const lost = spans.filter((s) => s.name === 'job.lease_lost');
  assert.equal(lost.length, 1);
  assert.equal(lost[0]?.kind, 'warning');
  assert.equal(lost[0]?.meta?.current_epoch, jobB.lease_epoch);
  const posts = spans.filter((s) => s.name === 'POST /charges').length;
  assert.equal(posts, 1, 'B never posted: the lookup found the charge');
});

test('BDR-011 / J3: a timeout is followed by a lookup, and a found charge settles without a second POST', async () => {
  const runs = traceTo();
  const id = queue(db, 31_006, 'lookup_first');
  const w = startWorker({ db, acquirerUrl: slowUrl, retryBaseMs: 5, timeoutMs: 200, pollMs: 5 });
  try {
    const p = await until(settled(db, id));
    assert.equal(p.status, 'succeeded');
    assert.deepEqual(p.attempts.map((a) => a.outcome), ['timeout']);
    const names = spansOf(runs, 'lookup_first').filter((s) => s.source === 'external').map((s) => s.name);
    assert.deepEqual(names, ['POST /charges', 'GET /charges']);
    assert.equal(await charges(slowUrl, id), 1);
  } finally { await w.stop(); }
});

test('BDR-015 / J8: three timeouts leave the payment outcome_unknown; lookups settle it without a 4th POST', async () => {
  const runs = traceTo();
  const id = queue(db, 31_105, 'unknown_found'); // ..05: the charge lands after 600 ms
  const w = startWorker({ db, acquirerUrl: slowUrl, retryBaseMs: 20, timeoutMs: 120, pollMs: 5 });
  try {
    const unknown = await until(() => {
      const p = getPayment(db, 'acme', id);
      return p?.last_error === 'outcome_unknown' ? p : undefined;
    });
    assert.equal(unknown.status, 'retrying');
    const p = await until(settled(db, id));
    assert.equal(p.status, 'succeeded');
    assert.deepEqual(p.attempts.map((a) => a.outcome), ['timeout', 'timeout', 'timeout']);
    const spans = spansOf(runs, 'unknown_found');
    assert.equal(spans.filter((s) => s.name === 'POST /charges').length, 3, 'never a 4th POST');
    assert.equal(await charges(slowUrl, id), 1);
  } finally { await w.stop(); }

  const id7 = queue(db, 31_207, 'unknown_empty'); // ..07: hangs, never charges
  const w7 = startWorker({ db, acquirerUrl: slowUrl, retryBaseMs: 5, timeoutMs: 100, pollMs: 5 });
  try {
    const p = await until(settled(db, id7));
    assert.equal(p.status, 'abandoned');
    assert.equal(p.last_error, 'upstream_timeout');
    const spans = spansOf(runs, 'unknown_empty');
    assert.equal(spans.filter((s) => s.name === 'POST /charges').length, 3);
    // one lookup before attempts 2 and 3, then MAX_LOOKUPS reconciliation lookups
    assert.equal(spans.filter((s) => s.name === 'GET /charges').length, 2 + 3);
  } finally { await w7.stop(); }
});

test('BDR-012 / J4: 3 claims without an outcome park the job as worker_crash_loop; interrupted attempts count', async () => {
  const runs = traceTo();
  const id = queue(db, 31_307, 'crash_loop');
  let t = Date.now();
  for (let i = 1; i <= 3; i++) {
    const [job] = claimDueJobs(db, `crashy-${i}`, t, 100, 1);
    assert.ok(job, `claim ${i}`);
    // The holder starts attempt i and dies before recording anything.
    db.prepare('UPDATE jobs SET attempts = ? WHERE id = ?').run(i, job.id);
    db.prepare("INSERT INTO attempts (payment_id, job_id, attempt, outcome, http_status, duration_ms, created_at) VALUES (?, ?, ?, 'started', NULL, 0, ?)").run(id, job.id, i, t);
    t += 101;
  }
  const [job] = claimDueJobs(db, 'survivor', t, 100, 1);
  assert.equal(job?.claims, 4);
  await withCorrelation({ correlationId: 'crash_loop', source: 'worker' }, () =>
    processJob({ db, acquirerUrl: slowUrl, retryBaseMs: 5, timeoutMs: 200, pollMs: 5 }, job as ClaimedJob, { owner: 'survivor', epoch: (job as ClaimedJob).lease_epoch }));
  const p = getPayment(db, 'acme', id);
  assert.equal(p?.status, 'abandoned');
  assert.equal(p?.last_error, 'worker_crash_loop');
  assert.deepEqual(p?.attempts.map((a) => a.outcome), ['interrupted', 'interrupted', 'interrupted']);
  const external = spansOf(runs, 'crash_loop').filter((s) => s.source === 'external').map((s) => s.name);
  assert.deepEqual(external, ['GET /charges'], 'parking looks up once and never charges');
});

test('a failed crash-loop lookup stays pending and does not POST; a later find settles, repeated failures park', async () => {
  const local = seededDb();
  let mode: 'down' | 'found' = 'down';
  const hits: string[] = [];
  const fake = createServer((req, res) => {
    hits.push(`${req.method}`);
    if (req.method === 'GET' && mode === 'found') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ charges: [{ id: 'ch' }] }));
      return;
    }
    res.writeHead(503).end('down');
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  const at = (now: number) => ({ db: local, acquirerUrl: url, retryBaseMs: 5, timeoutMs: 200, pollMs: 5, now: () => now });
  const crashToClaim = (amount: number, cid: string): { id: number; at: number } => {
    const id = queue(local, amount, cid);
    let t = Date.now();
    for (let i = 1; i <= MAX_CLAIMS; i++) {
      const [dying] = claimDueJobs(local, `${cid}-die-${i}`, t, 100, 1);
      assert.ok(dying, `claim ${i}`);
      local.prepare('UPDATE jobs SET attempts = ? WHERE id = ?').run(i, dying.id);
      t += 101;
    }
    return { id, at: t };
  };
  try {
    const firstCrash = crashToClaim(42_001, 'crash_null');
    const id = firstCrash.id;
    let clock = firstCrash.at;
    const [first] = claimDueJobs(local, 'crash-null-1', clock, 10_000, 1);
    assert.equal(first?.claims, MAX_CLAIMS + 1);
    await processJob(at(clock), first as ClaimedJob, { owner: 'crash-null-1', epoch: (first as ClaimedJob).lease_epoch });
    const pending = local.prepare('SELECT state, lookups, claims FROM jobs WHERE payment_id = ?').get<{ state: string; lookups: number; claims: number }>(id);
    assert.deepEqual({ ...pending }, { state: 'pending', lookups: 1, claims: MAX_CLAIMS + 1 });
    assert.deepEqual(hits.filter((h) => h === 'POST'), []);
    assert.equal(getPayment(local, 'acme', id)?.status, 'queued');

    mode = 'found';
    hits.length = 0;
    clock += 120_000;
    const [second] = claimDueJobs(local, 'crash-null-2', clock, 10_000, 1);
    assert.ok(second && second.claims > MAX_CLAIMS);
    await processJob(at(clock), second, { owner: 'crash-null-2', epoch: second.lease_epoch });
    assert.equal(getPayment(local, 'acme', id)?.status, 'succeeded');
    assert.deepEqual(hits.filter((h) => h === 'POST'), []);

    mode = 'down';
    hits.length = 0;
    const secondCrash = crashToClaim(42_002, 'crash_down');
    const parked = secondCrash.id;
    clock = secondCrash.at;
    for (let i = 1; i <= MAX_LOOKUPS; i++) {
      const [job] = claimDueJobs(local, `crash-down-${i}`, clock, 10_000, 1);
      assert.ok(job, `failed-lookup claim ${i}`);
      await processJob(at(clock), job, { owner: `crash-down-${i}`, epoch: job.lease_epoch });
      clock += 120_000;
    }
    const done = getPayment(local, 'acme', parked);
    assert.equal(done?.status, 'abandoned');
    assert.equal(done?.last_error, 'worker_crash_loop');
    assert.deepEqual(hits.filter((h) => h === 'POST'), []);
    assert.equal(hits.filter((h) => h === 'GET').length, MAX_LOOKUPS);
  } finally {
    fake.close();
  }
});

test('found === false keeps polling up to MAX_LOOKUPS; found === null is a lookup failure and does not POST', async () => {
  const local = seededDb();
  let mode: 'empty' | 'down' = 'empty';
  const hits: string[] = [];
  const fake = createServer((req, res) => {
    hits.push(`${req.method}`);
    if (req.method === 'POST') { res.writeHead(201).end('{}'); return; }
    if (mode === 'down') { res.writeHead(503).end('down'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ charges: [] }));
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  const at = (now: number) => ({ db: local, acquirerUrl: url, retryBaseMs: 5, timeoutMs: 200, pollMs: 5, now: () => now });
  try {
    const id = queue(local, 41_001, 'lookup_false');
    local.prepare('UPDATE jobs SET attempts = ? WHERE payment_id = ?').run(MAX_ATTEMPTS, id);
    let clock = Date.now();
    for (let i = 1; i <= MAX_LOOKUPS; i++) {
      const [job] = claimDueJobs(local, `false-${i}`, clock, 10_000, 1);
      assert.ok(job, `empty-lookup claim ${i}`);
      await processJob(at(clock), job, { owner: `false-${i}`, epoch: job.lease_epoch });
      clock += 120_000;
    }
    assert.deepEqual(hits.filter((h) => h === 'POST'), [], 'a not-yet-visible charge is polled, never posted again');
    assert.equal(hits.filter((h) => h === 'GET').length, MAX_LOOKUPS);
    const empty = getPayment(local, 'acme', id);
    assert.equal(empty?.status, 'abandoned');
    assert.equal(empty?.last_error, 'upstream_timeout');

    hits.length = 0;
    mode = 'down';
    const idNull = queue(local, 41_002, 'lookup_null');
    local.prepare('UPDATE jobs SET attempts = 1 WHERE payment_id = ?').run(idNull);
    const jobId = local.prepare('SELECT id FROM jobs WHERE payment_id = ?').get<{ id: number }>(idNull)?.id;
    assert.ok(jobId);
    local.prepare(
      "INSERT INTO attempts (payment_id, job_id, attempt, outcome, http_status, duration_ms, created_at) VALUES (?, ?, 1, 'timeout', NULL, 10, ?)",
    ).run(idNull, jobId, clock);
    const [failed] = claimDueJobs(local, 'null-1', clock, 10_000, 1);
    assert.equal(failed?.payment_id, idNull);
    await processJob(at(clock), failed as ClaimedJob, { owner: 'null-1', epoch: (failed as ClaimedJob).lease_epoch });
    assert.deepEqual(hits.filter((h) => h === 'POST'), [], 'a transport failure does not charge');
    assert.equal(hits.filter((h) => h === 'GET').length, 1);
    const row = local.prepare('SELECT state, lookups FROM jobs WHERE payment_id = ?').get<{ state: string; lookups: number }>(idNull);
    assert.deepEqual({ ...row }, { state: 'pending', lookups: 1 });
    assert.equal(getPayment(local, 'acme', idNull)?.status, 'queued');
  } finally {
    fake.close();
  }
});

test('ADR-004 / J5: stop() drains, then releases a still-held lease so another worker can claim it at once', async () => {
  traceTo();
  const id = queue(db, 31_407, 'drain');
  const a = startWorker({ db, acquirerUrl: slowUrl, retryBaseMs: 5, timeoutMs: 2000, pollMs: 5, owner: 'draining' });
  await until(() => getPayment(db, 'acme', id)?.attempts.some((x) => x.outcome === 'started'));
  await a.stop(30);
  const row = db.prepare('SELECT state, lease_owner, claims FROM jobs WHERE payment_id = ?').get<{ state: string; lease_owner: string | null; claims: number }>(id);
  assert.deepEqual({ ...row }, { state: 'pending', lease_owner: null, claims: 0 }, 'released, and a graceful release is not a crash');
  assert.deepEqual(getPayment(db, 'acme', id)?.attempts.map((x) => x.outcome), ['interrupted']);
  const [next] = claimDueJobs(db, 'successor', Date.now(), 1000, 1);
  assert.equal(next?.payment_id, id, 'claimable without waiting for lease expiry');
  db.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").run(next?.id as number);
});
