// Intention: intention/001-retry-board.html#J3 | BDR-004 | Catalog: misuse/unicode-homoglyphs
import assert from 'node:assert/strict';
import type { Scenario } from '../../harness/verify/types.ts';
import { ANA, apiLogin, browserLogin } from '../../e2e/support.ts';

const scenario: Scenario = {
  id: 'misuse/unicode-homoglyphs',
  title: 'Homoglyph, zero-width, bidi, combining, and very long names',
  intention_ref: 'catalogs/misuse/unicode-homoglyphs',
  browser: true,
  async run(ctx) {
    const token = await apiLogin(ctx, ANA);
    const create = (customer: string) => ctx.api('POST', '/api/payments', { token, body: { customer, amount_cents: 1500, currency: 'EUR' } });
    const code = (r: { data: any }) => r.data?.details?.[0]?.code;

    const spoof = await create('\u0410cme Corp'); // Cyrillic А + Latin "cme"
    assert.equal(spoof.status, 422);
    assert.equal(code(spoof), 'mixed_script');
    assert.equal(code(await create('Nord\u200Bwind GmbH')), 'invisible_character');
    assert.equal(code(await create('\u202Egnp.exe Ltd')), 'invisible_character');

    const cyr = await create('Ольга Смирнова');
    assert.equal(cyr.status, 201);
    assert.equal(cyr.data.payment.customer, 'Ольга Смирнова');
    const decomposed = await create('Cafe\u0301 Mu\u0308ller');
    assert.equal(decomposed.status, 201);
    assert.equal(decomposed.data.payment.customer, 'Café Müller', 'stored NFC-normalized');
    const long = 'Wolfeschlegelsteinhausenbergerdorffvoralternwarengewissenhaftschaferswessenschafe'.slice(0, 80);
    assert.equal((await create(long)).status, 201);

    const page = await ctx.page();
    await browserLogin(ctx, page, ANA);
    await page.fill('[data-form="record"] input[name="customer"]', 'P\u0430ypal Ltd');
    await page.fill('[data-form="record"] input[name="amount_cents"]', '990');
    await page.click('[data-form="record"] button[type="submit"]');
    await page.waitForFunction(() => /mixes alphabets/.test(document.querySelector('[data-testid="toast"]')?.textContent ?? ''));
    await page.locator('.pay-card .customer', { hasText: 'Ольга Смирнова' }).first().waitFor();
    await page.locator('.pay-card .customer', { hasText: long }).first().waitFor();
    await ctx.observe(page, 'board-with-unicode');
  },
};

export default scenario;
