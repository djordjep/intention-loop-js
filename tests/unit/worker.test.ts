// Intention: intention/002-bounded-retry-worker.md#journeys | BDR-002 | BDR-009 | ADR-001
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { startAcquirer } from '../../app/acquirer.ts';
import type { Db } from '../../app/db.ts';
import { createPayment, getPayment, requestRetry } from '../../app/payments.ts';
import { startWorker } from '../../app/worker.ts';
import { seededDb } from '../helpers.ts';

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
