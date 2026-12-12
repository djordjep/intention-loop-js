// Intention: intention/001-retry-board.html#constraints | BDR-001 | BDR-013 | ADR-006
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { authenticate, bearerToken, createLoginLimiter, hashPassword, login, logout, SESSION_TTL_MS, verifyPassword } from '../../app/auth.ts';
import { openDb } from '../../app/db.ts';
import { EXPIRED_DEMO_SESSION } from '../../app/seed.ts';
import { seededDb, tempDir } from '../helpers.ts';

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
  const limiter = createLoginLimiter(seededDb(), 2, 1000);
  limiter.fail('a', 0);
  assert.equal(limiter.blocked('a', 1), false);
  limiter.fail('a', 2);
  assert.equal(limiter.blocked('a', 3), true);
  assert.equal(limiter.blocked('a', 1001), false, 'window expires');
  limiter.fail('b', 0); limiter.fail('b', 0); limiter.reset('b');
  assert.equal(limiter.blocked('b', 1), false);
});

test('fail() starts a fresh window after expiry and blocks again after 5 new failures', () => {
  const db = seededDb();
  const windowMs = 1000;
  const limiter = createLoginLimiter(db, 5, windowMs);
  const t0 = 10_000;
  for (let i = 0; i < 5; i++) limiter.fail('late@x.test', t0);
  assert.equal(limiter.blocked('late@x.test', t0 + 1), true);
  for (let i = 0; i < 5; i++) limiter.fail('edge@x.test', t0);
  assert.equal(limiter.blocked('edge@x.test', t0 + windowMs), false, 'reset_at == now is already expired');
  assert.equal(limiter.size(t0 + windowMs), 0, 'expired rows are excluded before the next fail()');
  limiter.fail('edge@x.test', t0 + windowMs);
  const boundary = db.prepare('SELECT count FROM login_failures WHERE email = ?').get<{ count: number }>('edge@x.test');
  assert.equal(boundary?.count, 1, 'a failure exactly at reset_at starts a fresh window');
  const after = t0 + windowMs + 1;
  assert.equal(limiter.blocked('late@x.test', after), false, 'the old window has expired');
  limiter.fail('late@x.test', after);
  const row = db.prepare('SELECT count, reset_at FROM login_failures WHERE email = ?').get<{ count: number; reset_at: number }>('late@x.test');
  assert.equal(row?.count, 1, 'the first failure of the new window resets the count');
  assert.equal(row?.reset_at, after + windowMs);
  for (let i = 0; i < 3; i++) limiter.fail('late@x.test', after + 1 + i);
  assert.equal(limiter.blocked('late@x.test', after + 10), false);
  limiter.fail('late@x.test', after + 10);
  assert.equal(limiter.blocked('late@x.test', after + 11), true, 'five new failures block again');
});

test('BDR-013: two limiters on one database (two app processes) share the failure count', () => {
  const path = join(tempDir('limiter'), 'shared.db');
  const a = createLoginLimiter(openDb(path), 5, 60_000);
  const b = createLoginLimiter(openDb(path), 5, 60_000);
  for (let i = 0; i < 5; i++) (i % 2 ? b : a).fail('split@x.test', 1000 + i);
  assert.equal(a.blocked('split@x.test', 2000), true, 'instance A sees failures counted by B');
  assert.equal(b.blocked('split@x.test', 2000), true, 'instance B sees failures counted by A');
  b.reset('split@x.test');
  assert.equal(a.blocked('split@x.test', 2001), false, 'a successful sign-in on B clears A');
});

test('failed-login limiter keeps only live keys under a random-email burst', () => {
  const limiter = createLoginLimiter(seededDb(), 5, 1000);
  for (let i = 0; i < 100; i++) limiter.fail(`burst-${i}@x.test`, 0);
  for (let i = 0; i < 5; i++) limiter.fail('live@x.test', 500);
  assert.equal(limiter.size(500), 101, 'nothing has expired yet, nothing is pruned');
  // 2,000 distinct emails, one every 10 ms: at most ~100 are inside any 1 s window.
  for (let i = 0; i < 2000; i++) limiter.fail(`late-${i}@x.test`, 1200 + i * 10);
  const end = 1200 + 1999 * 10;
  assert.ok(limiter.size(end) <= 101, `table stays bounded by live keys (${limiter.size(end)})`);
  assert.equal(limiter.blocked('live@x.test', 1600), false, 'expired window');
  const t = 1200 + 2000 * 10;
  for (let i = 0; i < 5; i++) limiter.fail('hot@x.test', t);
  for (let i = 0; i < 300; i++) limiter.fail(`after-${i}@x.test`, t + 1);
  assert.equal(limiter.blocked('hot@x.test', t + 2), true, 'live entries survive pruning');
});
