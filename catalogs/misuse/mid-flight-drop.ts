// Intention: intention/001-retry-board.html#J2 | BDR-008 | Catalog: misuse/mid-flight-drop
import assert from 'node:assert/strict';
import type { Scenario } from '../../harness/verify/types.ts';
import { ACQUIRER, acquirerCharges, amountFor, ANA, apiLogin, browserLogin, card, recordFailed, waitForStatus } from '../../e2e/support.ts';

const scenario: Scenario = {
  id: 'misuse/mid-flight-drop',
  title: 'Network drops before and after the server commits a retry, then reload and back/forward',
  intention_ref: 'catalogs/misuse/mid-flight-drop',
  browser: true,
  // Aborted requests are reported by Chromium as "Failed to load resource" console errors.
  budgets: { max_console_errors: 4 },
  async run(ctx) {
    const token = await apiLogin(ctx, ANA);
    const page = await ctx.page();
    const lost = await recordFailed(ctx, token, `Dropped Before ${ctx.correlationId.slice(-5)}`, amountFor(ACQUIRER.approve));
    const committed = await recordFailed(ctx, token, `Dropped After ${ctx.correlationId.slice(-5)}`, amountFor(ACQUIRER.approve));
    await browserLogin(ctx, page, ANA);

    // Drop before the request reaches the server: nothing changes.
    await page.route(`**/api/payments/${lost.id}/retry`, (route) => route.abort('internetdisconnected'));
    await card(page, lost.id).locator('[data-action="retry"]').click();
    await page.waitForFunction(() => /Network interrupted/.test(document.querySelector('[data-testid="toast"]')?.textContent ?? ''));
    assert.equal((await ctx.api('GET', `/api/payments/${lost.id}`, { token })).data.payment.status, 'failed');
    await page.unroute(`**/api/payments/${lost.id}/retry`);

    // Drop after the server committed: the client never sees 202.
    await page.route(`**/api/payments/${committed.id}/retry`, async (route) => {
      await route.fetch();
      await route.abort('connectionreset');
    });
    await card(page, committed.id).locator('[data-action="retry"]').click();
    await waitForStatus(ctx, token, committed.id, ['succeeded']);
    await page.unroute(`**/api/payments/${committed.id}/retry`);

    await page.reload();
    await page.locator(`[data-list="succeeded"] .pay-card[data-payment-id="${committed.id}"]`).waitFor();
    assert.equal(await card(page, committed.id).locator('[data-action="retry"]').count(), 0, 'no retry offered after success');
    assert.equal(await acquirerCharges(ctx, committed.id), 1);

    await page.goto(ctx.baseUrl + '/healthz');
    await page.goBack();
    await page.waitForSelector(`.pay-card[data-payment-id="${committed.id}"]`);
    await page.goForward();
    await page.goBack();
    await page.waitForSelector(`.pay-card[data-payment-id="${lost.id}"][data-status="failed"]`);
    await ctx.observe(page, 'board-after-drops');
  },
};

export default scenario;
