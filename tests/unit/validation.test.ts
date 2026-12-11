// Intention: intention/001-retry-board.html#constraints | BDR-004 | BDR-005
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasMixedScriptWord, parseCreatePayment, parseCustomer, parseRetry } from '../../app/validation.ts';

test('customer names: single scripts pass, NFC-normalized', () => {
  assert.equal(parseCustomer('Иван Петров').value, 'Иван Петров');
  assert.equal(parseCustomer('  Cafe\u0301  ').value, 'Café');
  assert.equal(parseCustomer('Ελληνική Τράπεζα').value, 'Ελληνική Τράπεζα');
  assert.equal(parseCustomer('Kite & Co').value, 'Kite & Co');
});

test('customer names: homoglyph, invisible, bidi, and length violations', () => {
  assert.equal(parseCustomer('\u0410cme').error, 'mixed_script');
  assert.equal(parseCustomer('P\u0430ypal').error, 'mixed_script');
  assert.equal(parseCustomer('Nord\u200Bwind').error, 'invisible_character');
  assert.equal(parseCustomer('\u202Eevil').error, 'invisible_character');
  assert.equal(parseCustomer('').error, 'length');
  assert.equal(parseCustomer('x'.repeat(81)).error, 'length');
  assert.equal(parseCustomer(42).error, 'required');
  assert.equal(hasMixedScriptWord('Acme Иван'), false, 'different words may use different scripts');
});

test('create payment: strict DTO rejects unknown keys and bad amounts', () => {
  assert.deepEqual(parseCreatePayment({ customer: 'A', amount_cents: 100, currency: 'EUR' }), { ok: true, value: { customer: 'A', amount_cents: 100, currency: 'EUR' } });
  const polluted = parseCreatePayment(JSON.parse('{"customer":"A","amount_cents":1,"currency":"EUR","__proto__":{"x":1}}'));
  assert.equal(polluted.ok, false);
  for (const amount of [0, 1.5, -1, 1_000_001, '5', null]) {
    assert.equal(parseCreatePayment({ customer: 'A', amount_cents: amount, currency: 'EUR' }).ok, false, String(amount));
  }
  assert.equal(parseCreatePayment({ customer: 'A', amount_cents: 1, currency: 'GBP' }).ok, false);
  assert.equal(parseCreatePayment({ customer: 'A', amount_cents: 1, currency: 'EUR', tenant_id: 'globex' }).ok, false);
  assert.equal(parseCreatePayment([]).ok, false);
});

test('retry body: optional bounded note', () => {
  assert.deepEqual(parseRetry({}), { ok: true, value: { note: null } });
  assert.equal(parseRetry({ note: 'x'.repeat(201) }).ok, false);
  assert.equal(parseRetry({ force: true }).ok, false);
});
