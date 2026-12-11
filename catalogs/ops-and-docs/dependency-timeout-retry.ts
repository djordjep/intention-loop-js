// Intention: intention/002-bounded-retry-worker.md#constraints | BDR-002 | ADR-001 | Catalog: ops-and-docs/dependency-timeout-retry
import assert from 'node:assert/strict';
import type { Scenario } from '../../harness/verify/types.ts';
import { ACQUIRER, amountFor, ANA, apiLogin, recordFailed, waitForStatus } from '../../e2e/support.ts';

const scenario: Scenario = {
  id: 'ops-and-docs/dependency-timeout-retry',
  title: 'A hanging acquirer is cut off by the timeout, retried with exponential backoff, and abandoned after 3',
  intention_ref: 'catalogs/ops-and-docs/dependency-timeout-retry',
  async run(ctx) {
    const timeoutMs = Number(ctx.vars.acquirerTimeoutMs);
    const baseMs = Number(ctx.vars.retryBaseMs);
    assert.ok(timeoutMs > 0 && baseMs > 0, 'runtime exposes acquirerTimeoutMs and retryBaseMs');

    const token = await apiLogin(ctx, ANA);
    const payment = await recordFailed(ctx, token, `Slow Bank ${ctx.correlationId.slice(-5)}`, amountFor(ACQUIRER.slow));
    assert.equal((await ctx.api('POST', `/api/payments/${payment.id}/retry`, { token, body: {} })).status, 202);
    const done = await waitForStatus(ctx, token, payment.id, ['abandoned'], 3 * timeoutMs + 10 * baseMs + 4000);

    assert.equal(done.last_error, 'upstream_timeout');
    assert.deepEqual(done.attempts.map((a: { outcome: string }) => a.outcome), ['timeout', 'timeout', 'timeout']);
    for (const a of done.attempts as Array<{ duration_ms: number }>) {
      assert.ok(a.duration_ms >= timeoutMs - 5 && a.duration_ms < timeoutMs + 500, `attempt bounded by timeout: ${a.duration_ms}ms`);
    }
    const entity = `payment:${payment.id}`;
    const delays = ctx.spans().filter((s) => s.kind === 'retry' && s.meta?.entity === entity).map((s) => s.meta?.next_delay_ms);
    assert.deepEqual(delays, [baseMs, baseMs * 2], 'exponential backoff between attempts');
    const outbound = ctx.spans().filter((s) => s.source === 'external' && s.name === 'POST acquirer/charges');
    assert.equal(outbound.length, 3, 'exactly three upstream calls');
  },
};

export default scenario;
