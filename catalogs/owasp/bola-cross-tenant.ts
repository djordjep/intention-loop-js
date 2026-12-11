// Intention: intention/001-retry-board.html#J1 | BDR-001 | Catalog: owasp/bola-cross-tenant
import assert from 'node:assert/strict';
import type { Scenario } from '../../harness/verify/types.ts';
import { ANA, apiLogin, BO } from '../../e2e/support.ts';

const scenario: Scenario = {
  id: 'owasp/bola-cross-tenant',
  title: 'Swapping payment and tenant IDs across path, query, and body never crosses workspaces',
  intention_ref: 'catalogs/owasp/bola-cross-tenant',
  async run(ctx) {
    const ana = await apiLogin(ctx, ANA);
    const bo = await apiLogin(ctx, BO);
    const acme = (await ctx.api('GET', '/api/payments', { token: ana })).data.payments as Array<{ id: number; status: string }>;
    const globex = (await ctx.api('GET', '/api/payments', { token: bo })).data.payments as Array<{ id: number }>;
    const acmeIds = new Set(acme.map((p) => p.id));
    assert.ok(acme.length > 0 && globex.length > 0);
    assert.ok(globex.every((p) => !acmeIds.has(p.id)), 'lists are disjoint');

    const victim = acme.find((p) => p.status === 'failed') ?? acme[0];
    assert.ok(victim);
    for (const path of [`/api/payments/${victim.id}`, `/api/payments/000${victim.id}`]) {
      assert.equal((await ctx.api('GET', path, { token: bo })).status, 404, `GET ${path} as Globex`);
    }
    assert.equal((await ctx.api('POST', `/api/payments/${victim.id}/retry`, { token: bo, body: {} })).status, 404);
    assert.equal((await ctx.api('GET', `/api/payments/${victim.id}`, { token: ana })).data.payment.status, victim.status, 'victim untouched');

    const query = await ctx.api('GET', '/api/payments?tenant=acme&tenant_id=acme', { token: bo });
    assert.ok(query.data.payments.every((p: { id: number }) => !acmeIds.has(p.id)), 'query tenant ignored');
    const body = await ctx.api('POST', '/api/payments', { token: bo, body: { customer: 'Smuggled', amount_cents: 100, currency: 'EUR', tenant_id: 'acme' } });
    assert.equal(body.status, 422);
    assert.equal(body.data.details[0].code, 'unknown_field');
  },
};

export default scenario;
