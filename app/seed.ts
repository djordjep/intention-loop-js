import { hashPassword, hashToken } from './auth.ts';
import type { Db } from './db.ts';

// Demo-only credentials, documented in README.md.
export const DEMO_USERS = [
  { tenant: 'acme', tenantName: 'Acme Payments', email: 'ana@acme.test', name: 'Ana Kovač', password: 'retry-acme' },
  { tenant: 'globex', tenantName: 'Globex Billing', email: 'bo@globex.test', name: 'Bo Lindqvist', password: 'retry-globex' },
];
export const EXPIRED_DEMO_SESSION = 'expired-demo-session-0000';

const PAYMENTS: Array<[tenant: string, customer: string, cents: number, currency: string, status: string, error: string | null]> = [
  ['acme', 'Nordwind GmbH', 12002, 'EUR', 'failed', 'issuer_unavailable'],
  ['acme', 'Café Łódź', 4503, 'EUR', 'failed', 'issuer_unavailable'],
  ['acme', 'Blue Harbor Ltd', 9904, 'USD', 'failed', 'card_declined'],
  ['acme', 'Иван Петров', 31000, 'EUR', 'failed', 'issuer_unavailable'],
  ['acme', 'Kite & Co', 2500, 'USD', 'succeeded', null],
  ['globex', 'Globex Subsidiary 7', 77000, 'USD', 'failed', 'issuer_unavailable'],
  ['globex', 'Initech', 15000, 'USD', 'succeeded', null],
];

export function seedDemo(db: Db, now = Date.now()): boolean {
  const existing = db.prepare('SELECT COUNT(*) AS n FROM tenants').get<{ n: number }>();
  if (existing && existing.n > 0) return false;
  db.transaction(() => {
    for (const u of DEMO_USERS) {
      db.prepare('INSERT INTO tenants (id, name) VALUES (?, ?)').run(u.tenant, u.tenantName);
      db.prepare('INSERT INTO users (tenant_id, email, name, password_hash) VALUES (?, ?, ?, ?)')
        .run(u.tenant, u.email, u.name, hashPassword(u.password));
    }
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) SELECT ?, id, 0 FROM users WHERE email = 'ana@acme.test'")
      .run(hashToken(EXPIRED_DEMO_SESSION));
    PAYMENTS.forEach(([tenant, customer, cents, currency, status, error], i) => {
      db.prepare(
        `INSERT INTO payments (tenant_id, customer, amount_cents, currency, status, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(tenant, customer, cents, currency, status, error, now - i * 60_000, now - i * 60_000);
    });
  });
  return true;
}
