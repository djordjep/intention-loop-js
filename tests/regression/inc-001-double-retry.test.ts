// Intention: intention/001-retry-board.html#J2 | BDR-008 | ADR-003 | Bug: INC-001 double charge on concurrent retry
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { after, before, test } from 'node:test';
import type { Db } from '../../app/db.ts';
import { loginToken, seededDb, startApp } from '../helpers.ts';

let db: Db;
let app: { url: string; close: () => Promise<void> };

before(async () => {
  db = seededDb();
  app = await startApp(db);
});
after(async () => { await app.close(); db.raw.close(); });

/** Sends headers now and the body only when `release` resolves, like a slow mobile client. */
function slowBodyPost(url: string, token: string, body: string, release: Promise<void>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.on('error', reject);
    req.flushHeaders();
    void release.then(() => req.end(body));
  });
}

test('INC-001: 15 concurrent retries whose bodies arrive late enqueue exactly one job', async () => {
  const token = await loginToken(app.url);
  const nordwind = db.prepare("SELECT id FROM payments WHERE customer = 'Nordwind GmbH'").get<{ id: number }>();
  assert.ok(nordwind);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const pending = Array.from({ length: 15 }, () =>
    slowBodyPost(`${app.url}/api/payments/${nordwind.id}/retry`, token, JSON.stringify({ note: 'operator double click' }), gate));
  await new Promise((r) => setTimeout(r, 150));
  release();
  const statuses = await Promise.all(pending);
  const jobs = db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE payment_id = ?').get<{ n: number }>(nordwind.id);
  assert.equal(jobs?.n, 1, `jobs enqueued: ${jobs?.n}; statuses: ${statuses.join(',')}`);
  assert.equal(statuses.filter((s) => s === 202).length, 1);
  assert.ok(statuses.every((s) => s === 202 || s === 409));
});
