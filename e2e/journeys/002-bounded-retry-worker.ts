// Intention: intention/002-bounded-retry-worker.md#journeys | BDR-002 | BDR-009 | ADR-001
import assert from 'node:assert/strict';
import type { Scenario, ScenarioContext } from '../../harness/verify/types.ts';
import { ACQUIRER, acquirerCharges, amountFor, ANA, apiLogin, attemptOutcomes, countKind, recordFailed, waitForStatus } from '../support.ts';

const PAGE = 'intention/002-bounded-retry-worker.md';

async function retryAndSettle(ctx: ScenarioContext, mode: number, label: string) {
  const token = await apiLogin(ctx, ANA);
  const payment = await recordFailed(ctx, token, `${label} ${ctx.correlationId.slice(-5)}`, amountFor(mode));
  const res = await ctx.api('POST', `/api/payments/${payment.id}/retry`, { token, body: {} });
  assert.equal(res.status, 202);
  const settled = await waitForStatus(ctx, token, payment.id, ['succeeded', 'abandoned']);
  // Wait past the largest backoff to prove no further attempt is scheduled.
  await new Promise((r) => setTimeout(r, Number(ctx.vars.retryBaseMs ?? 40) * 6));
  const final = await waitForStatus(ctx, token, payment.id, [settled.status]);
  return { payment: final, entity: `payment:${payment.id}` };
}

const scenarios: Scenario[] = [
  {
    id: '002-bounded-retry-worker#J1',
    title: 'Transient outage recovers within budget',
    intention_ref: `${PAGE}#j1`,
    async run(ctx) {
      const { payment, entity } = await retryAndSettle(ctx, ACQUIRER.transient, 'Transient Ltd');
      assert.equal(payment.status, 'succeeded');
      assert.deepEqual(payment.attempts.map((a: { outcome: string }) => a.outcome), ['unavailable', 'approved']);
      assert.equal(countKind(ctx, 'retry', entity), 1);
      assert.equal(await acquirerCharges(ctx, payment.id), 1, 'charged exactly once');
    },
  },
  {
    id: '002-bounded-retry-worker#J2',
    title: 'Persistent outage is abandoned after exactly three attempts',
    intention_ref: `${PAGE}#j2`,
    async run(ctx) {
      const { payment, entity } = await retryAndSettle(ctx, ACQUIRER.outage, 'Outage GmbH');
      assert.equal(payment.status, 'abandoned');
      assert.equal(payment.last_error, 'upstream_unavailable');
      assert.equal(payment.attempts.length, 3, 'exactly 3 attempts (BDR-002)');
      assert.equal(countKind(ctx, 'retry', entity), 2);
      assert.equal(attemptOutcomes(ctx, entity).length, 3);
      assert.equal(await acquirerCharges(ctx, payment.id), 0);
    },
  },
  {
    id: '002-bounded-retry-worker#J3',
    title: 'Hard decline is never retried',
    intention_ref: `${PAGE}#j3`,
    async run(ctx) {
      const { payment, entity } = await retryAndSettle(ctx, ACQUIRER.decline, 'Declined Co');
      assert.equal(payment.status, 'abandoned');
      assert.equal(payment.last_error, 'card_declined');
      assert.equal(payment.attempts.length, 1, 'single attempt (BDR-009)');
      assert.equal(countKind(ctx, 'retry', entity), 0);
    },
  },
];

export default scenarios;
