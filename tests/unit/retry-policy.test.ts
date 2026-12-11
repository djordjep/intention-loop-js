// Intention: intention/002-bounded-retry-worker.md#constraints | BDR-002 | BDR-009
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backoffMs, classifyStatus, decide, MAX_ATTEMPTS } from '../../app/retry-policy.ts';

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
  assert.deepEqual(decide('unavailable', 1, 10), { kind: 'retry', delayMs: 10 });
  assert.deepEqual(decide('timeout', 2, 10), { kind: 'retry', delayMs: 20 });
  assert.deepEqual(decide('timeout', 3, 10), { kind: 'abandoned', reason: 'upstream_timeout' });
  assert.deepEqual(decide('network', 3, 10), { kind: 'abandoned', reason: 'upstream_unavailable' });
  assert.deepEqual(decide('declined', 1, 10), { kind: 'abandoned', reason: 'card_declined' });
  assert.deepEqual(decide('approved', 2, 10), { kind: 'succeeded' });
});
