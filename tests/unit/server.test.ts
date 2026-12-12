// Intention: intention/001-retry-board.html#constraints | BDR-001 | ADR-002
import assert from 'node:assert/strict';
import { IncomingMessage, request, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { after, before, test } from 'node:test';
import type { Db } from '../../app/db.ts';
import { createApp } from '../../app/server.ts';
import { loginToken, seededDb, startApp } from '../helpers.ts';

let db: Db;
let app: { url: string; close: () => Promise<void> };
before(async () => { db = seededDb(); app = await startApp(db); });
after(async () => { await app.close(); db.raw.close(); });

test('static files are served with security headers; traversal is refused', async () => {
  const index = await fetch(`${app.url}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
  for (const path of ['/../schema.sql', '/%2e%2e/schema.sql', '/..%2fserver.ts', '/legacy/../../db.ts']) {
    assert.equal((await fetch(`${app.url}${path}`)).status, 404, path);
  }
});

test('unnormalized traversal sent raw on the wire is refused', async () => {
  // fetch() resolves dot segments client-side; node:http sends the path verbatim.
  const { port } = new URL(app.url);
  for (const path of ['/../schema.sql', '/../../package.json', '/legacy/../../db.ts', '/..\\schema.sql']) {
    const status = await new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port: Number(port), path, method: 'GET' }, (res) => { res.resume(); resolve(res.statusCode ?? 0); })
        .on('error', reject).end();
    });
    assert.equal(status, 404, path);
  }
});

test('malformed percent-encoding in a static path is a 404, not a 500', async () => {
  for (const path of ['/%E0%A4%A', '/%c0%af', '/%', '/app.css%ZZ', '/%00index.html']) {
    const res = await fetch(`${app.url}${path}`);
    assert.equal(res.status, 404, path);
    assert.equal((await res.json() as { error: string }).error, 'not_found', path);
  }
});

test('a failure after headers were sent destroys an open response', async () => {
  const local = seededDb();
  const handler = createApp({ db: local });
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  req.url = '/api/missing';
  req.headers = {};
  const open = new ServerResponse(req);
  const destroyed: unknown[] = [];
  open.destroy = ((err?: Error) => { destroyed.push(err); return open; }) as ServerResponse['destroy'];
  Object.defineProperty(open, 'headersSent', { get: () => true });
  Object.defineProperty(open, 'writableEnded', { get: () => false });
  await handler(req, open);
  assert.equal(destroyed.length, 1);
  assert.ok(destroyed[0] instanceof Error);

  const ended = new ServerResponse(req);
  let endedDestroyed = false;
  ended.destroy = (() => { endedDestroyed = true; return ended; }) as ServerResponse['destroy'];
  Object.defineProperty(ended, 'headersSent', { get: () => true });
  Object.defineProperty(ended, 'writableEnded', { get: () => true });
  await handler(req, ended);
  assert.equal(endedDestroyed, false);
  local.raw.close();
});

test('correlation ID is echoed when safe and replaced when hostile', async () => {
  const ok = await fetch(`${app.url}/healthz`, { headers: { 'x-correlation-id': 'unit_case_01' } });
  assert.equal(ok.headers.get('x-correlation-id'), 'unit_case_01');
  const hostile = await fetch(`${app.url}/healthz`, { headers: { 'x-correlation-id': '../../etc/passwd' } });
  assert.match(hostile.headers.get('x-correlation-id') ?? '', /^srv_/);
});

test('unknown API routes 404 as JSON; auth precedes everything else', async () => {
  assert.equal((await fetch(`${app.url}/api/nope`)).status, 404);
  assert.equal((await fetch(`${app.url}/api/payments/1/retry`, { method: 'POST' })).status, 401);
  const token = await loginToken(app.url);
  const me = await fetch(`${app.url}/api/me`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual(((await me.json()) as { tenant: unknown }).tenant, { id: 'acme', name: 'Acme Payments' });
});
