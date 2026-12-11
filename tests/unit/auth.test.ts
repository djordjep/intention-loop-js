// Intention: intention/001-retry-board.html#constraints | BDR-001 | BDR-006
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authenticate, bearerToken, createLoginLimiter, hashPassword, login, logout, SESSION_TTL_MS, verifyPassword } from '../../app/auth.ts';
import { EXPIRED_DEMO_SESSION } from '../../app/seed.ts';
import { seededDb } from '../helpers.ts';

test('scrypt password hashing round-trips and rejects wrong passwords', () => {
  const stored = hashPassword('correct horse');
  assert.ok(verifyPassword('correct horse', stored));
  assert.ok(!verifyPassword('wrong', stored));
  assert.ok(!verifyPassword('x', 'plain$text'));
});

test('sessions: tenant comes from the session, expiry and logout enforced', () => {
  const db = seededDb();
  const now = Date.now();
  const session = login(db, 'ana@acme.test', 'retry-acme', now);
  assert.ok(session);
  assert.equal(authenticate(db, session.token, now)?.tenantId, 'acme');
  assert.equal(authenticate(db, session.token, now + SESSION_TTL_MS + 1), null);
  assert.equal(authenticate(db, EXPIRED_DEMO_SESSION, now), null);
  assert.equal(login(db, 'ana@acme.test', 'nope', now), null);
  logout(db, session.token);
  assert.equal(authenticate(db, session.token, now), null);
});

test('bearer parsing is strict', () => {
  assert.equal(bearerToken('Bearer abcdefghijklmnop'), 'abcdefghijklmnop');
  assert.equal(bearerToken('Bearer short'), null);
  assert.equal(bearerToken('bearer abcdefghijklmnop'), null);
  assert.equal(bearerToken(undefined), null);
});

test('failed-login limiter blocks after N failures within the window', () => {
  const limiter = createLoginLimiter(2, 1000);
  limiter.fail('a', 0);
  assert.equal(limiter.blocked('a', 1), false);
  limiter.fail('a', 2);
  assert.equal(limiter.blocked('a', 3), true);
  assert.equal(limiter.blocked('a', 1001), false, 'window expires');
  limiter.fail('b', 0); limiter.fail('b', 0); limiter.reset('b');
  assert.equal(limiter.blocked('b', 1), false);
});
