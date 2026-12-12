// Intention: intention/003-durable-jobs-and-run-signature.md | ADR-005 | Catalog: owasp/hostile-correlation-id
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { connect } from 'node:net';
import { join, relative, resolve } from 'node:path';
import type { Scenario } from '../../harness/verify/types.ts';

/** Sends the header bytes as-is. fetch() would strip or reject several of these. */
function rawGet(baseUrl: string, value: string): Promise<{ status: number; echoed: string }> {
  const url = new URL(baseUrl);
  return new Promise((resolvePromise, reject) => {
    const sock = connect(Number(url.port), url.hostname, () => {
      sock.write(`GET /healthz HTTP/1.1\r\nHost: ${url.host}\r\nx-correlation-id: ${value}\r\nConnection: close\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    sock.on('data', (d) => chunks.push(d));
    sock.on('error', reject);
    sock.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const status = Number(/^HTTP\/1\.[01] (\d+)/.exec(raw)?.[1] ?? 0);
      const echoed = /^x-correlation-id:\s*(\S+)/im.exec(raw)?.[1] ?? '';
      resolvePromise({ status, echoed });
    });
  });
}

async function waitFor(path: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`trace was not written: ${path}`);
}

const scenario: Scenario = {
  id: 'owasp/hostile-correlation-id',
  title: 'Hostile x-correlation-id values are replaced and cannot escape the trace directory',
  intention_ref: 'catalogs/owasp/hostile-correlation-id',
  async run(ctx) {
    assert.equal((await ctx.api('GET', '/healthz')).status, 200);
    const traceDir = resolve(ctx.repoRoot, '.logs/runs');
    const cases = [
      { label: 'traversal', value: '../../outside' },
      { label: 'control', value: 'bad\tid' },
      { label: 'oversized', value: 'x'.repeat(200) },
    ];
    for (const item of cases) {
      const res = await rawGet(ctx.baseUrl, item.value);
      assert.equal(res.status, 200, item.label);
      assert.match(res.echoed, /^srv_[a-z0-9]+_[0-9a-f]{8}$/, `${item.label} replaced with a server id`);
      assert.equal(res.echoed.includes('..') || res.echoed.includes('/') || res.echoed.includes('outside'), false, item.label);
      const file = join(traceDir, `${res.echoed}.jsonl`);
      await waitFor(file);
      const abs = resolve(file);
      assert.equal(relative(traceDir, abs).startsWith('..'), false, `${item.label} trace stayed inside .logs/runs`);
    }

    const rejected = await rawGet(ctx.baseUrl, 'a\u0001b');
    assert.equal(rejected.status, 400, 'a raw control byte is refused before it can name a file');
    assert.equal(rejected.echoed, '');
    assert.equal(existsSync(join(ctx.repoRoot, 'outside')), false);
    assert.ok(readdirSync(traceDir).every((name) => !name.includes('..') && !name.includes('outside')));
  },
};

export default scenario;
