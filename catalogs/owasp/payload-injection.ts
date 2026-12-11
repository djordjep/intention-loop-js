// Intention: intention/001-retry-board.html#J3 | BDR-004 | BDR-005 | Catalog: owasp/payload-injection
import assert from 'node:assert/strict';
import type { Scenario } from '../../harness/verify/types.ts';
import { ANA, apiLogin, browserLogin } from '../../e2e/support.ts';

const scenario: Scenario = {
  id: 'owasp/payload-injection',
  title: 'Oversized, malformed, polluted, SQL and template metacharacter payloads',
  intention_ref: 'catalogs/owasp/payload-injection',
  browser: true,
  async run(ctx) {
    const token = await apiLogin(ctx, ANA);
    const post = (raw: string, type = 'application/json') =>
      ctx.api('POST', '/api/payments', { token, raw, headers: { 'content-type': type } });

    assert.equal((await post(JSON.stringify({ customer: 'x'.repeat(20_000), amount_cents: 1, currency: 'EUR' }))).status, 413);
    assert.equal((await post('{"customer": "Broken",')).status, 400);
    assert.equal((await post('{"customer":"Plain","amount_cents":1,"currency":"EUR"}', 'text/plain')).status, 415);
    const polluted = await post('{"customer":"Proto","amount_cents":1,"currency":"EUR","__proto__":{"admin":true}}');
    assert.equal(polluted.status, 422);
    assert.equal(polluted.data.details[0].field, '__proto__');
    for (const amount of [0, -5, 1.5, 1e309, '100', 1_000_001]) {
      assert.equal((await post(`{"customer":"Amount","amount_cents":${JSON.stringify(amount) ?? 'null'},"currency":"EUR"}`)).status, 422, `amount ${amount}`);
    }
    assert.equal((await post('[1,2,3]')).status, 422);

    for (const path of ['/%E0%A4%A', '/%c0%af', '/%', '/..%c0%af..%c0%afschema.sql']) {
      const res = await ctx.api('GET', path);
      assert.equal(res.status, 404, `malformed percent-encoding ${path}`);
    }

    const sqlName = "Robert'); DROP TABLE payments;--";
    const templateName = '{{7*7}} ${7*7} <img src=x onerror=alert(1)>';
    for (const customer of [sqlName, templateName]) {
      const res = await ctx.api('POST', '/api/payments', { token, body: { customer, amount_cents: 777, currency: 'USD' } });
      assert.equal(res.status, 201, customer);
      assert.equal(res.data.payment.customer, customer, 'stored verbatim');
    }
    const list = await ctx.api('GET', '/api/payments', { token });
    assert.equal(list.status, 200, 'payments table survived');

    const page = await ctx.page();
    let dialogs = 0;
    page.on('dialog', (d) => { dialogs++; void d.dismiss(); });
    await browserLogin(ctx, page, ANA);
    await page.locator('.pay-card .customer', { hasText: '{{7*7}}' }).first().waitFor();
    assert.equal(await page.locator('.pay-card .customer', { hasText: '{{7*7}}' }).first().textContent(), templateName, 'rendered as text');
    assert.equal(await page.locator('.pay-card img').count(), 0, 'no injected element');
    assert.equal(dialogs, 0, 'no script executed');
  },
};

export default scenario;
