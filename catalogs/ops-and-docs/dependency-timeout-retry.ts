// Intention: intention/003-durable-jobs-and-run-signature.md#J8 | BDR-002 | BDR-011 | BDR-015 | ADR-004 | Catalog: ops-and-docs/dependency-timeout-retry
import assert from 'node:assert/strict';
import type { Scenario } from '../../harness/verify/types.ts';
import { ACQUIRER, acquirerCharges, amountFor, ANA, apiLogin, attemptOutcomes, recordFailed, upstream, waitForStatus } from '../../e2e/support.ts';

const scenario: Scenario = {
  id: 'ops-and-docs/dependency-timeout-retry',
  title: 'A hanging acquirer is cut off by the timeout, looked up before every retry, reconciled by lookups, and abandoned after 3 empty ones',
  intention_ref: 'catalogs/ops-and-docs/dependency-timeout-retry',
  async run(ctx) {
    const timeoutMs = Number(ctx.vars.acquirerTimeoutMs);
    const baseMs = Number(ctx.vars.retryBaseMs);
    assert.ok(timeoutMs > 0 && baseMs > 0, 'runtime exposes acquirerTimeoutMs and retryBaseMs');

    const token = await apiLogin(ctx, ANA);
    const payment = await recordFailed(ctx, token, `Hanging Bank ${ctx.correlationId.slice(-5)}`, amountFor(ACQUIRER.hangs));
    assert.equal((await ctx.api('POST', `/api/payments/${payment.id}/retry`, { token, body: {} })).status, 202);
    const unknown = await ctx.waitFor(async () => {
      const p = (await ctx.api('GET', `/api/payments/${payment.id}`, { token })).data?.payment;
      return p?.last_error === 'outcome_unknown' ? p : undefined;
    }, 'outcome_unknown after the third timeout', 3 * timeoutMs + 10 * baseMs + 4000);
    assert.equal(unknown.status, 'retrying', 'BDR-015: an unknown final outcome is not Abandoned yet');
    const done = await waitForStatus(ctx, token, payment.id, ['abandoned'], 100 * baseMs + 4000);

    assert.equal(done.last_error, 'upstream_timeout');
    assert.deepEqual(done.attempts.map((a: { outcome: string }) => a.outcome), ['timeout', 'timeout', 'timeout']);
    for (const a of done.attempts as Array<{ duration_ms: number }>) {
      assert.ok(a.duration_ms >= timeoutMs - 5 && a.duration_ms < timeoutMs + 500, `attempt bounded by timeout: ${a.duration_ms}ms`);
    }
    const entity = `payment:${payment.id}`;
    assert.deepEqual(attemptOutcomes(ctx, entity).slice(0, 3), ['timeout', 'timeout', 'timeout']);
    const delays = ctx.spans().filter((s) => s.kind === 'retry' && s.name === 'payment.retry' && s.meta?.entity === entity).map((s) => s.meta?.next_delay_ms);
    assert.deepEqual(delays, [baseMs, baseMs * 2], 'exponential backoff between attempts');
    assert.deepEqual(upstream(ctx, entity), [
      'POST /charges', 'GET /charges', 'POST /charges', 'GET /charges', 'POST /charges',
      'GET /charges', 'GET /charges', 'GET /charges',
    ], 'a lookup before each retry, three lookup-only reconciliations, never a 4th POST');
    assert.equal(await acquirerCharges(ctx, payment.id), 0);
  },
};

export default scenario;
