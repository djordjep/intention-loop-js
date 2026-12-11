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

test('malformed stored hashes never verify (empty, short, or extra-segment digests)', () => {
  const good = hashPassword('pw', 'salt');
  assert.ok(verifyPassword('pw', good.toUpperCase().replace('SCRYPT$SALT$', 'scrypt$salt$')), 'hex case is irrelevant');
  for (const stored of ['scrypt$salt$zz', 'scrypt$salt$', 'scrypt$salt$abcd', `${good}$extra`, good.slice(0, -2), `${good}00`]) {
    assert.equal(verifyPassword('anything', stored), false, stored);
    assert.equal(verifyPassword('pw', stored), false, stored);
  }
});

test('hashPassword refuses salts that would produce an unverifiable hash', () => {
  for (const salt of ['', 'a$b', '$']) assert.throws(() => hashPassword('pw', salt), /salt/, JSON.stringify(salt));
  assert.ok(verifyPassword('pw', hashPassword('pw', 'plain-salt')));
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

test('failed-login limiter prunes expired keys under a random-email burst', () => {
  const limiter = createLoginLimiter(5, 1000, 100);
  for (let i = 0; i < 100; i++) limiter.fail(`burst-${i}@x.test`, 0);
  limiter.fail('live@x.test', 500);
  for (let i = 0; i < 4; i++) limiter.fail('live@x.test', 500);
  assert.equal(limiter.size(), 101, 'nothing has expired yet, nothing is pruned');
  // 5,000 distinct emails, one every 10 ms: at most ~100 are inside any 1 s window.
  for (let i = 0; i < 5000; i++) limiter.fail(`late-${i}@x.test`, 1200 + i * 10);
  assert.ok(limiter.size() <= 201, `map stays bounded by live keys (${limiter.size()})`);
  assert.equal(limiter.blocked('live@x.test', 1600), false, 'expired window');
  const t = 1200 + 5000 * 10;
  for (let i = 0; i < 5; i++) limiter.fail('hot@x.test', t);
  for (let i = 0; i < 300; i++) limiter.fail(`after-${i}@x.test`, t + 1);
  assert.equal(limiter.blocked('hot@x.test', t + 2), true, 'live entries survive pruning');
});

test('failed-login limiter does not rescan the whole map on every failure in a same-window burst', () => {
  const limiter = createLoginLimiter(5, 60_000, 100);
  for (let i = 0; i < 5000; i++) limiter.fail(`live-${i}@x.test`, 0);
  assert.equal(limiter.size(), 5000, 'nothing is expired, nothing is pruned');
  assert.ok(limiter.scans() <= 10, `full scans stay logarithmic, got ${limiter.scans()}`);
});
