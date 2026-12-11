// Intention: intention/001-retry-board.html#journeys | BDR-001 | BDR-004 | BDR-005 | ADR-001
import assert from 'node:assert/strict';
import type { Scenario } from '../../harness/verify/types.ts';
import { ACQUIRER, amountFor, ANA, apiLogin, browserLogin, card, countKind, openApp, recordFailed } from '../support.ts';

const PAGE = 'intention/001-retry-board.html';

const scenarios: Scenario[] = [
  {
    id: '001-retry-board#J1',
    title: 'Sign in and see only my workspace',
    intention_ref: `${PAGE}#J1`,
    browser: true,
    async run(ctx) {
      const page = await ctx.page();
      await openApp(ctx, page);
      await ctx.observe(page, 'login');
      await browserLogin(ctx, page, ANA);
      await page.waitForSelector('.pay-card');
      assert.match(await page.textContent('[data-testid="who"]') ?? '', /Acme Payments/);
      const customers = await page.locator('.pay-card .customer').allTextContents();
      assert.ok(customers.includes('Nordwind GmbH'), 'own failed payment visible');
      assert.ok(customers.includes('Иван Петров'), 'Cyrillic customer rendered verbatim');
      assert.ok(!customers.some((c) => /Globex|Initech/.test(c)), `no foreign workspace data: ${customers.join(', ')}`);
      await ctx.observe(page, 'board');
    },
  },
  {
    id: '001-retry-board#J2',
    title: 'Retry a payment through a transient outage',
    intention_ref: `${PAGE}#J2`,
    browser: true,
    async run(ctx) {
      const token = await apiLogin(ctx, ANA);
      const list = await ctx.api('GET', '/api/payments', { token });
      let target = list.data.payments.find((p: { customer: string; status: string }) => p.customer === 'Nordwind GmbH' && p.status === 'failed');
      target ??= await recordFailed(ctx, token, 'Nordwind GmbH', amountFor(ACQUIRER.transient));

      const page = await ctx.page();
      await browserLogin(ctx, page, ANA);
      await card(page, target.id).locator('[data-action="retry"]').click();
      await page.locator(`[data-list="succeeded"] .pay-card[data-payment-id="${target.id}"]`).waitFor({ timeout: 8000 });
      assert.equal(await card(page, target.id).locator('.attempts').textContent(), '2 attempts');
      await ctx.observe(page, 'board-after-retry');

      const entity = `payment:${target.id}`;
      assert.equal(countKind(ctx, 'job_enqueue', entity), 1, 'exactly one job enqueued');
      assert.equal(countKind(ctx, 'retry', entity), 1, 'exactly one backoff retry');
      assert.deepEqual(ctx.spans().filter((s) => s.kind === 'job_attempt' && s.meta?.entity === entity).map((s) => s.status), ['unavailable', 'approved']);
    },
  },
  {
    id: '001-retry-board#J3',
    title: 'Record a failed charge reported by phone',
    intention_ref: `${PAGE}#J3`,
    browser: true,
    async run(ctx) {
      const page = await ctx.page();
      await browserLogin(ctx, page, ANA);
      const name = `Fjord Fisk AS ${ctx.correlationId.slice(-5)}`;
      await page.fill('[data-form="record"] input[name="customer"]', name);
      await page.fill('[data-form="record"] input[name="amount_cents"]', '4321');
      await page.selectOption('[data-form="record"] select[name="currency"]', 'EUR');
      await page.click('[data-form="record"] button[type="submit"]');
      const created = page.locator('[data-list="failed"] .pay-card', { hasText: name });
      await created.waitFor();
      assert.equal(await created.locator('.attempts').textContent(), '0 attempts');
      assert.match(await page.textContent('[data-testid="toast"]') ?? '', /Recorded failed charge/);
      await ctx.observe(page, 'board-after-record');
    },
  },
];

export default scenarios;
