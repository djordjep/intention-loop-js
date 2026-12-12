// Intention: intention/001-retry-board.html#constraints | BDR-001 | BDR-013 | ADR-006
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Db } from './db.ts';

export interface Principal { userId: number; tenantId: string; tenantName: string; email: string; name: string }

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export function hashPassword(password: string, salt = randomBytes(16).toString('hex')): string {
  if (!salt || salt.includes('$')) throw new Error('hashPassword: salt must be non-empty and must not contain "$"');
  return `scrypt$${salt}$${scryptSync(password, salt, 32).toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3) return false;
  const [scheme, salt, hex] = parts as [string, string, string];
  // A short or empty digest would shrink the comparison to nothing; only the 32-byte form is valid.
  if (scheme !== 'scrypt' || !salt || !/^[0-9a-f]{64}$/i.test(hex)) return false;
  const expected = Buffer.from(hex, 'hex');
  const actual = scryptSync(password, salt, 32);
  return timingSafeEqual(expected, actual);
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const DUMMY_HASH = hashPassword('dummy-login-guard', '00'.repeat(16));

export function login(db: Db, email: string, password: string, now: number): { token: string; expiresAt: number } | null {
  const user = db.prepare('SELECT id, password_hash FROM users WHERE email = ?').get<{ id: number; password_hash: string }>(email);
  if (!user) { verifyPassword(password, DUMMY_HASH); return null; }
  if (!verifyPassword(password, user.password_hash)) return null;
  const token = randomBytes(32).toString('base64url');
  const expiresAt = now + SESSION_TTL_MS;
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hashToken(token), user.id, expiresAt);
  return { token, expiresAt };
}

export function logout(db: Db, token: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

export function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(header ?? '');
  return match ? (match[1] as string) : null;
}

/** Tenant is always derived from the session, never from client-supplied fields (BDR-001). */
export function authenticate(db: Db, token: string | null, now: number): Principal | null {
  if (!token) return null;
  const row = db.prepare(
    `SELECT u.id AS user_id, u.tenant_id, t.name AS tenant_name, u.email, u.name, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id JOIN tenants t ON t.id = u.tenant_id
      WHERE s.token_hash = ?`,
  ).get<{ user_id: number; tenant_id: string; tenant_name: string; email: string; name: string; expires_at: number }>(hashToken(token));
  if (!row || row.expires_at <= now) return null;
  return { userId: row.user_id, tenantId: row.tenant_id, tenantName: row.tenant_name, email: row.email, name: row.name };
}

/**
 * Fixed-window limiter on failed logins per key, shared by every process on the database (BDR-013, ADR-006).
 * Expired rows are pruned before each failure is recorded and excluded by blocked() and size().
 * A failure after the window (`now >= reset_at`) starts a new window at count 1; it does not keep the old count.
 */
export function createLoginLimiter(db: Db, maxFailures: number, windowMs: number) {
  return {
    blocked(key: string, now: number): boolean {
      const row = db.prepare('SELECT count FROM login_failures WHERE email = ? AND reset_at > ?').get<{ count: number }>(key, now);
      return !!row && row.count >= maxFailures;
    },
    fail(key: string, now: number): void {
      const resetAt = now + windowMs;
      db.transaction(() => {
        db.prepare('DELETE FROM login_failures WHERE reset_at <= ?').run(now);
        db.prepare(
          `INSERT INTO login_failures (email, count, reset_at) VALUES (?, 1, ?)
           ON CONFLICT (email) DO UPDATE SET
             count = CASE WHEN login_failures.reset_at <= ? THEN 1 ELSE login_failures.count + 1 END,
             reset_at = CASE WHEN login_failures.reset_at <= ? THEN ? ELSE login_failures.reset_at END`,
        ).run(key, resetAt, now, now, resetAt);
      });
    },
    reset(key: string): void { db.prepare('DELETE FROM login_failures WHERE email = ?').run(key); },
    size(now = Date.now()): number {
      return Number(db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE reset_at > ?').get<{ n: number }>(now)?.n ?? 0);
    },
  };
}
