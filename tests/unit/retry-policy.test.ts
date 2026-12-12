// Intention: intention/003-durable-jobs-and-run-signature.md#J8 | BDR-002 | BDR-009 | BDR-015
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backoffMs, classifyStatus, decide, lookupDelayMs, MAX_ATTEMPTS, MAX_LOOKUPS, UNKNOWN_OUTCOMES } from '../../app/retry-policy.ts';

test('exponential backoff, capped', () => {
  assert.deepEqual([1, 2, 3, 4].map((n) => backoffMs(n, 100)), [100, 200, 400, 800]);
  assert.equal(backoffMs(30, 1000), 60_000);
});

test('status classification', () => {
  assert.equal(classifyStatus(200), 'approved');
  assert.equal(classifyStatus(402), 'declined');
  assert.equal(classifyStatus(422), 'declined');
  assert.equal(classifyStatus(429), 'unavailable');
  assert.equal(classifyStatus(408), 'unavailable');
  assert.equal(classifyStatus(503), 'unavailable');
});

test('never more than MAX_ATTEMPTS attempts; hard declines never retried', () => {
  assert.equal(MAX_ATTEMPTS, 3);
  assert.deepEqual(decide('unavailable', 1, 10), { kind: 'retry', delayMs: 10, lookupFirst: false });
  assert.deepEqual(decide('timeout', 2, 10), { kind: 'retry', delayMs: 20, lookupFirst: true });
  assert.deepEqual(decide('unavailable', 3, 10), { kind: 'abandoned', reason: 'upstream_unavailable' });
  assert.deepEqual(decide('declined', 1, 10), { kind: 'abandoned', reason: 'card_declined' });
  assert.deepEqual(decide('approved', 2, 10), { kind: 'succeeded' });
});

test('BDR-015: an unknown outcome on the last attempt reconciles by lookup instead of abandoning', () => {
  assert.deepEqual(decide('timeout', 3, 10), { kind: 'reconcile', delayMs: lookupDelayMs(0, 10) });
  assert.deepEqual(decide('network', 3, 10), { kind: 'reconcile', delayMs: lookupDelayMs(0, 10) });
  assert.deepEqual([0, 1, 2].map((n) => lookupDelayMs(n, 10)), [80, 160, 320], 'lookups continue the backoff curve');
  assert.equal(MAX_LOOKUPS, 3);
  for (const o of ['timeout', 'network', 'interrupted']) assert.ok(UNKNOWN_OUTCOMES.has(o), o);
  assert.ok(!UNKNOWN_OUTCOMES.has('unavailable'), 'a 503 is a known non-charge: no lookup needed');
});
