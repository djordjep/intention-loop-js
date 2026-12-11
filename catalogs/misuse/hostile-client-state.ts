// Intention: intention/001-retry-board.html#J1 | BDR-001 | BDR-005 | Catalog: misuse/hostile-client-state
import assert from 'node:assert/strict';
import type { Scenario } from '../../harness/verify/types.ts';
import { ANA, apiLogin, browserLogin } from '../../e2e/support.ts';

const scenario: Scenario = {
  id: 'misuse/hostile-client-state',
  title: 'Tampered localStorage and form options never change tenant or bypass validation',
  intention_ref: 'catalogs/misuse/hostile-client-state',
  browser: true,
  async run(ctx) {
    const page = await ctx.page();
    await browserLogin(ctx, page, ANA);

    // Claim another tenant in client state: the server derives tenant from the session.
    await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem('il.session') ?? '{}');
      localStorage.setItem('il.session', JSON.stringify({ ...s, tenant: 'globex', tenantId: 'globex', role: 'admin' }));
    });
    await page.reload();
    await page.waitForSelector('.pay-card');
    assert.match(await page.textContent('[data-testid="who"]') ?? '', /Acme Payments/);
    const customers = await page.locator('.pay-card .customer').allTextContents();
    assert.ok(!customers.some((c) => /Globex|Initech/.test(c)), 'tampered tenant ignored');

    // Inject an unsupported currency into the form: server rejects it.
    const token = await apiLogin(ctx, ANA);
    const before = (await ctx.api('GET', '/api/payments', { token })).data.payments.length;
    await page.evaluate(() => {
      const select = document.querySelector<HTMLSelectElement>('[data-form="record"] select[name="currency"]');
      const opt = document.createElement('option');
      opt.textContent = 'GBP';
      select?.append(opt);
      if (select) select.value = 'GBP';
    });
    await page.fill('[data-form="record"] input[name="customer"]', 'Currency Smuggler');
    await page.fill('[data-form="record"] input[name="amount_cents"]', '1000');
    await page.click('[data-form="record"] button[type="submit"]');
    await page.waitForFunction(() => /check the highlighted/.test(document.querySelector('[data-testid="toast"]')?.textContent ?? ''));
    assert.equal((await ctx.api('GET', '/api/payments', { token })).data.payments.length, before, 'nothing recorded');

    // Malformed and forged sessions fall back to sign-in without crashing.
    await page.evaluate(() => localStorage.setItem('il.session', '{{{not json'));
    await page.reload();
    await page.waitForSelector('[data-view="login"]:not([hidden])');
    await page.evaluate(() => localStorage.setItem('il.session', JSON.stringify({ token: 'forged_token_forged_token_forged_token_0' })));
    await page.reload();
    await page.waitForSelector('[data-view="login"]:not([hidden])');
    assert.equal(await page.evaluate(() => localStorage.getItem('il.session')), null, 'forged session cleared after 401');
    await ctx.observe(page, 'login-after-forged-session');
  },
};

export default scenario;
