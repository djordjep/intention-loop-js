// Intention: intention/003-durable-jobs-and-run-signature.md#J3 | BDR-002 | BDR-011 | ADR-001
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, test } from 'node:test';
import { startAcquirer } from '../../app/acquirer.ts';

let acquirer: Server;
let url: string;
before(async () => {
  acquirer = await startAcquirer(0, '127.0.0.1', { slowMs: 200 });
  url = `http://127.0.0.1:${(acquirer.address() as { port: number }).port}`;
});
after(() => { acquirer.closeAllConnections(); acquirer.close(); });

const charge = (body: string, key = 'k-1') =>
  fetch(`${url}/charges`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body });

test('non-object JSON bodies are a 400, and the acquirer stays up', async () => {
  for (const body of ['null', '[]', '"x"', '42', 'true']) {
    assert.equal((await charge(body)).status, 400, body);
  }
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
});

test('amount and currency are type-checked, not coerced', async () => {
  const bad = [
    { reference: 'pay-c1', amount_cents: null, currency: 'EUR' },
    { reference: 'pay-c2', amount_cents: false, currency: 'EUR' },
    { reference: 'pay-c3', amount_cents: '', currency: 'EUR' },
    { reference: 'pay-c4', amount_cents: '100', currency: 'EUR' },
    { reference: 'pay-c5', amount_cents: 0, currency: 'EUR' },
    { reference: 'pay-c6', amount_cents: 100 },
    { reference: 'pay-c7', amount_cents: 100, currency: '' },
    { reference: 42, amount_cents: 100, currency: 'EUR' },
  ];
  for (const [i, body] of bad.entries()) assert.equal((await charge(JSON.stringify(body), `k-coerce-${i}`)).status, 400, JSON.stringify(body));
  const stored = await fetch(`${url}/charges?reference=pay-c6`).then((r) => r.json()) as { charges: unknown[] };
  assert.equal(stored.charges.length, 0);
  assert.equal((await charge(JSON.stringify({ reference: 'pay-ok', amount_cents: 100, currency: 'EUR' }), 'k-ok')).status, 200);
});

test('request bodies over 16 KiB are refused with 413', async () => {
  const big = JSON.stringify({ reference: 'pay-big', amount_cents: 100, currency: 'EUR', pad: 'x'.repeat(17 * 1024) });
  assert.equal((await charge(big, 'k-big')).status, 413);
  assert.equal((await fetch(`${url}/charges?reference=pay-big`).then((r) => r.json()) as { charges: unknown[] }).charges.length, 0);
});

test('concurrent slow retries with one idempotency key charge exactly once', async () => {
  const body = JSON.stringify({ reference: 'pay-slow', amount_cents: 1005, currency: 'EUR' });
  const [a, b] = await Promise.all([charge(body, 'k-slow'), charge(body, 'k-slow')]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const [ja, jb] = await Promise.all([a.json(), b.json()]) as { charge: { id: string } }[];
  assert.equal(ja!.charge.id, jb!.charge.id);
  const listed = await fetch(`${url}/charges?reference=pay-slow`).then((r) => r.json()) as { charges: unknown[] };
  assert.equal(listed.charges.length, 1);
});

test('a port clash rejects the start promise instead of crashing the process', async () => {
  const { port } = acquirer.address() as { port: number };
  await assert.rejects(startAcquirer(port), /EADDRINUSE/);
});

test('..06 records the charge before its slow answer; ..07 hangs and never charges', async () => {
  const listed = async (ref: string) => ((await (await fetch(`${url}/charges?reference=${ref}`)).json()) as { charges: unknown[] }).charges.length;
  const lands = charge(JSON.stringify({ reference: 'pay-06', amount_cents: 1006, currency: 'EUR' }), 'k-06');
  const hangs = charge(JSON.stringify({ reference: 'pay-07', amount_cents: 1007, currency: 'EUR' }), 'k-07');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(await listed('pay-06'), 1, 'visible to a lookup while the caller still waits');
  assert.equal(await listed('pay-07'), 0);
  assert.equal((await lands).status, 200);
  assert.equal((await hangs).status, 503);
  assert.equal(await listed('pay-07'), 0, 'a 07 outage never lands');
});
