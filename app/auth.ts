// Intention: intention/001-retry-board.html#constraints | BDR-001 | BDR-006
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

export function login(db: Db, email: string, password: string, now: number): { token: string; expiresAt: number } | null {
  const user = db.prepare('SELECT id, password_hash FROM users WHERE email = ?').get<{ id: number; password_hash: string }>(email);
  if (!user || !verifyPassword(password, user.password_hash)) return null;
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
 * Fixed-window limiter on failed logins per key (BDR-006). Expired keys are pruned once the map passes a
 * threshold that starts at pruneAt and doubles past whatever survived, so a burst of live keys costs O(n) total.
 */
export function createLoginLimiter(maxFailures: number, windowMs: number, pruneAt = 1024) {
  const failures = new Map<string, { count: number; resetAt: number }>();
  let threshold = pruneAt;
  let scans = 0;
  return {
    blocked(key: string, now: number): boolean {
      const entry = failures.get(key);
      return !!entry && entry.resetAt > now && entry.count >= maxFailures;
    },
    fail(key: string, now: number): void {
      if (failures.size >= threshold) {
        scans++;
        for (const [k, e] of failures) if (e.resetAt <= now) failures.delete(k);
        threshold = Math.max(pruneAt, failures.size * 2);
      }
      const entry = failures.get(key);
      if (!entry || entry.resetAt <= now) failures.set(key, { count: 1, resetAt: now + windowMs });
      else entry.count++;
    },
    reset(key: string): void { failures.delete(key); },
    size(): number { return failures.size; },
    scans(): number { return scans; },
  };
}
