// Intention: intention/001-retry-board.html#J1 | BDR-006 | Catalog: owasp/auth-expiry-and-burst
import assert from 'node:assert/strict';
import type { Scenario } from '../../harness/verify/types.ts';
import { ANA, apiLogin } from '../../e2e/support.ts';

// Seeded expired session documented in README.md (demo data only).
const EXPIRED = 'expired-demo-session-0000';

const scenario: Scenario = {
  id: 'owasp/auth-expiry-and-burst',
  title: 'Missing, malformed, forged, expired, and revoked tokens; failed-login burst; concurrent read burst',
  intention_ref: 'catalogs/owasp/auth-expiry-and-burst',
  async run(ctx) {
    const unauth = async (headers: Record<string, string>, label: string) => {
      const res = await ctx.api('GET', '/api/payments', { headers });
      assert.equal(res.status, 401, label);
      assert.equal(res.data?.payments, undefined, `${label}: no data leaked`);
    };
    await unauth({}, 'no token');
    await unauth({ authorization: 'Bearer x' }, 'malformed token');
    await unauth({ authorization: 'Basic YW5hOnJldHJ5' }, 'wrong scheme');
    await unauth({ authorization: `Bearer ${'A'.repeat(43)}` }, 'forged token');
    await unauth({ authorization: `Bearer ${EXPIRED}` }, 'expired session');

    const token = await apiLogin(ctx, ANA);
    assert.equal((await ctx.api('POST', '/api/logout', { token })).status, 204);
    await unauth({ authorization: `Bearer ${token}` }, 'revoked session');

    const email = `burst+${ctx.correlationId.slice(-6)}@acme.test`;
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      statuses.push((await ctx.api('POST', '/api/login', { body: { email, password: `wrong-${i}` } })).status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429, 429], 'throttled after 5 failures (BDR-006)');

    const fresh = await apiLogin(ctx, ANA);
    const burst = await Promise.all(Array.from({ length: 25 }, () => ctx.api('GET', '/api/payments', { token: fresh })));
    assert.ok(burst.every((r) => r.status === 200), 'concurrent reads all succeed');
  },
};

export default scenario;
