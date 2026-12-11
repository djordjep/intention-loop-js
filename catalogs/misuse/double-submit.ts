// Intention: intention/001-retry-board.html#J2 | BDR-008 | ADR-003 | Catalog: misuse/double-submit (INC-001 door 3)
import assert from 'node:assert/strict';
import type { Scenario } from '../../harness/verify/types.ts';
import { ACQUIRER, acquirerCharges, amountFor, ANA, apiLogin, browserLogin, card, countKind, recordFailed, slowBodyPost, waitForStatus } from '../../e2e/support.ts';

const scenario: Scenario = {
  id: 'misuse/double-submit',
  title: 'Pre-hydration spam, 15x clicks in two tabs, and a 15x concurrent API burst charge exactly once',
  intention_ref: 'catalogs/misuse/double-submit',
  browser: true,
  async run(ctx) {
    const token = await apiLogin(ctx, ANA);

    // 1. Pre-hydration: clicks before app.js runs must not submit anything.
    const early = await ctx.page();
    const loginPosts: string[] = [];
    early.on('request', (r) => { if (r.url().endsWith('/api/login')) loginPosts.push(r.url()); });
    await early.route('**/app.js', async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
    await early.goto(ctx.baseUrl + '/', { waitUntil: 'commit' });
    await early.waitForSelector('[data-form="login"] button');
    for (let i = 0; i < 15; i++) await early.click('[data-form="login"] button', { force: true, noWaitAfter: true, timeout: 200 }).catch(() => undefined);
    assert.equal(await early.getAttribute('html', 'data-hydrated'), null, 'clicks landed before hydration');
    assert.equal(loginPosts.length, 0, 'no submit before hydration');
    await early.waitForSelector('html[data-hydrated="true"]');
    await early.close();

    // 2. Two tabs of the same session spam Retry 15x each in the same frame.
    const ui = await recordFailed(ctx, token, `Spam Tabs ${ctx.correlationId.slice(-5)}`, amountFor(ACQUIRER.approve));
    const tabA = await ctx.page();
    await browserLogin(ctx, tabA, ANA);
    const tabB = await ctx.newPage();
    await tabB.goto(ctx.baseUrl + '/');
    await tabB.waitForSelector(`.pay-card[data-payment-id="${ui.id}"] [data-action="retry"]`);
    await card(tabA, ui.id).locator('[data-action="retry"]').waitFor();
    const spam = ({ sel, n }: { sel: string; n: number }) => {
      const btn = document.querySelector<HTMLButtonElement>(sel);
      for (let i = 0; i < n; i++) btn?.click();
    };
    const args = { sel: `.pay-card[data-payment-id="${ui.id}"] [data-action="retry"]`, n: 15 };
    await Promise.all([tabA.evaluate(spam, args), tabB.evaluate(spam, args)]);
    await waitForStatus(ctx, token, ui.id, ['succeeded']);
    assert.equal(countKind(ctx, 'job_enqueue', `payment:${ui.id}`), 1, 'one job for 30 clicks across two tabs');
    assert.equal(await acquirerCharges(ctx, ui.id), 1, 'acquirer charged once');
    await ctx.observe(tabA, 'board-after-spam');

    // 3. API burst bypassing any UI lockout.
    const api = await recordFailed(ctx, token, `Spam API ${ctx.correlationId.slice(-5)}`, amountFor(ACQUIRER.approve));
    const burst = await Promise.all(Array.from({ length: 15 }, () => ctx.api('POST', `/api/payments/${api.id}/retry`, { token, body: {} })));
    const codes = burst.map((r) => r.status).sort();
    assert.equal(codes.filter((c) => c === 202).length, 1, `exactly one 202, got ${codes.join(',')}`);
    assert.ok(codes.every((c) => c === 202 || c === 409), `only 202/409, got ${codes.join(',')}`);
    await waitForStatus(ctx, token, api.id, ['succeeded']);
    assert.equal(await acquirerCharges(ctx, api.id), 1, 'acquirer charged once for 15 API calls');

    // 4. INC-001 shape: 15 slow clients whose bodies arrive after every request has started.
    const slow = await recordFailed(ctx, token, `Spam Slow ${ctx.correlationId.slice(-5)}`, amountFor(ACQUIRER.approve));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const headers = { authorization: `Bearer ${token}`, 'x-correlation-id': ctx.correlationId };
    const pending = Array.from({ length: 15 }, () => slowBodyPost(`${ctx.baseUrl}/api/payments/${slow.id}/retry`, headers, '{}', gate));
    await new Promise((r) => setTimeout(r, 150));
    release();
    const slowCodes = await Promise.all(pending);
    assert.equal(slowCodes.filter((c) => c === 202).length, 1, `exactly one 202 for slow clients, got ${slowCodes.join(',')}`);
    await waitForStatus(ctx, token, slow.id, ['succeeded']);
    assert.equal(await acquirerCharges(ctx, slow.id), 1, 'acquirer charged once for 15 slow clients');
  },
};

export default scenario;
