// Intention: intention/001-retry-board.html#J2 | BDR-001 | BDR-008 | ADR-003
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPayment, getPayment, listPayments, requestRetry } from '../../app/payments.ts';
import { seededDb } from '../helpers.ts';

test('lists are tenant-scoped and carry aggregated attempt counts', () => {
  const db = seededDb();
  const acme = listPayments(db, 'acme');
  const globex = listPayments(db, 'globex');
  assert.ok(acme.length >= 4 && globex.length >= 1);
  assert.ok(acme.every((p) => typeof p.attempt_count === 'number'));
  const globexIds = new Set(globex.map((p) => p.id));
  assert.ok(acme.every((p) => !globexIds.has(p.id)));
  assert.equal(getPayment(db, 'globex', acme[0]!.id), undefined, 'foreign ID is not found');
});

test('create is idempotent per tenant + key', () => {
  const db = seededDb();
  const input = { customer: 'Idem AB', amount_cents: 500, currency: 'EUR' as const };
  const a = createPayment(db, 'acme', input, 'key-12345678', 1);
  const b = createPayment(db, 'acme', input, 'key-12345678', 2);
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(a.payment.id, b.payment.id);
  assert.equal(createPayment(db, 'globex', input, 'key-12345678', 3).created, true, 'keys are per tenant');
});

test('an empty idempotency key is treated as no key, not as a shared key', () => {
  const db = seededDb();
  const input = { customer: 'Blank Key BV', amount_cents: 501, currency: 'EUR' as const };
  const a = createPayment(db, 'acme', input, '', 1);
  const b = createPayment(db, 'acme', input, '', 2);
  assert.equal(a.created && b.created, true);
  assert.notEqual(a.payment.id, b.payment.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM payments WHERE idempotency_key = ''").get<{ n: number }>()?.n, 0);
});

test('retry is an atomic transition: second request conflicts, foreign tenant is not found', () => {
  const db = seededDb();
  const { payment } = createPayment(db, 'acme', { customer: 'Atomic Oy', amount_cents: 700, currency: 'EUR' }, null, 1);
  assert.equal(requestRetry(db, 'globex', payment.id, 'c1', null, 2).kind, 'not_found');
  assert.equal(requestRetry(db, 'acme', payment.id, 'c1', null, 2).kind, 'queued');
  assert.equal(requestRetry(db, 'acme', payment.id, 'c2', null, 3).kind, 'conflict');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE payment_id = ?').get<{ n: number }>(payment.id)?.n, 1);
});

test('schema refuses a second open job for the same payment (defence in depth)', () => {
  const db = seededDb();
  const { payment } = createPayment(db, 'acme', { customer: 'Index AS', amount_cents: 800, currency: 'EUR' }, null, 1);
  const insert = "INSERT INTO jobs (payment_id, state, attempts, run_at, correlation_id, created_at) VALUES (?, 'pending', 0, 0, 'x', 0)";
  db.prepare(insert).run(payment.id);
  assert.throws(() => db.prepare(insert).run(payment.id), /UNIQUE constraint failed/);
});
