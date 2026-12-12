// Intention: intention/003-durable-jobs-and-run-signature.md#journeys | BDR-010 | BDR-011 | BDR-012 | BDR-013 | BDR-015 | ADR-004 | ADR-005 | ADR-006 | ADR-007 | ADR-008
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Scenario, ScenarioContext } from '../../harness/verify/types.ts';
import {
  ACQUIRER, acquirerCharges, amountFor, ANA, apiLogin, browserLogin, card, holderOfAttempt, live, recordFailed, upstream, waitForStatusOn,
} from '../support.ts';

const PAGE = 'intention/003-durable-jobs-and-run-signature.md';

async function queued(ctx: ScenarioContext, mode: number, label: string) {
  const token = await apiLogin(ctx, ANA);
  const payment = await recordFailed(ctx, token, `${label} ${ctx.correlationId.slice(-5)}`, amountFor(mode));
  assert.equal((await ctx.api('POST', `/api/payments/${payment.id}/retry`, { token, body: {} })).status, 202);
  return { token, id: payment.id as number, entity: `payment:${payment.id}` };
}

const lease = (ctx: ScenarioContext): number => 3 * Number(ctx.vars.acquirerTimeoutMs);

function needsTwo(ctx: ScenarioContext): void {
  assert.ok(ctx.instances.length >= 2, 'runtime.instances must boot at least 2 app instances (ADR-008)');
}

const scenarios: Scenario[] = [
  {
    id: '003-durable-jobs#J1',
    title: 'Two processes, one job, one charge',
    intention_ref: `${PAGE}#j1`,
    async run(ctx) {
      needsTwo(ctx);
      const { token, id, entity } = await queued(ctx, ACQUIRER.slow, 'Two Procs');
      const p = await waitForStatusOn(ctx, token, id, ['succeeded', 'abandoned'], 15_000);
      assert.equal(p.status, 'succeeded', `${p.status} ${p.last_error}`);
      assert.equal(await acquirerCharges(ctx, id), 1, 'charged exactly once');
      const epochs = ctx.spans().filter((s) => s.kind === 'job_attempt' && s.meta?.entity === entity && s.run?.job);
      assert.ok(epochs.length > 0 && epochs.every((s) => typeof s.run?.job?.lease_epoch === 'number'), 'attempt spans carry run.job.lease_epoch');
      // one-holder-per-lease-epoch is enforced by the trace budget on this very trace.
    },
  },
  {
    id: '003-durable-jobs#J2',
    title: 'A process that lost its lease cannot overwrite the result',
    intention_ref: `${PAGE}#j2`,
    async run(ctx) {
      needsTwo(ctx);
      const { token, id, entity } = await queued(ctx, ACQUIRER.landsLate, 'Paused Proc');
      const a = await holderOfAttempt(ctx, entity, 1);
      await ctx.instances[a.index]?.pause();
      const p = await waitForStatusOn(ctx, token, id, ['succeeded', 'abandoned'], lease(ctx) + 6000, a.index);
      assert.equal(p.status, 'succeeded', 'B looked the charge up and settled');
      await ctx.instances[a.index]?.resume();
      const lost = await ctx.waitFor(async () => ctx.spans().find((s) => s.name === 'job.lease_lost' && s.meta?.entity === entity), 'A reports lease_lost', 6000);
      assert.equal(lost.kind, 'warning');
      assert.equal(lost.source, 'worker');
      assert.equal(lost.run?.process.instance_id, ctx.instances[a.index]?.id);
      assert.equal(lost.run?.job?.lease_epoch, a.epoch, "A's stale epoch");
      assert.ok(Number(lost.meta?.current_epoch) > a.epoch, 'the job moved on to a newer epoch');
      const after = await waitForStatusOn(ctx, token, id, ['succeeded']);
      assert.deepEqual(after.attempts.map((x: { outcome: string }) => x.outcome), ['interrupted'], "A's outcome was discarded");
      assert.equal(await acquirerCharges(ctx, id), 1);
    },
  },
  {
    id: '003-durable-jobs#J3',
    title: 'A timeout is followed by a lookup, not a blind retry',
    intention_ref: `${PAGE}#j3`,
    async run(ctx) {
      const { token, id, entity } = await queued(ctx, ACQUIRER.landsLate, 'Lands Late');
      const p = await waitForStatusOn(ctx, token, id, ['succeeded', 'abandoned']);
      assert.equal(p.status, 'succeeded');
      assert.deepEqual(p.attempts.map((x: { outcome: string }) => x.outcome), ['timeout'], 'Succeeded with 1 attempt');
      assert.deepEqual(upstream(ctx, entity), ['POST /charges', 'GET /charges']);
      assert.equal(await acquirerCharges(ctx, id), 1);
    },
  },
  {
    id: '003-durable-jobs#J4',
    title: 'A job that crashes workers is parked, not retried forever',
    intention_ref: `${PAGE}#j4`,
    async run(ctx) {
      needsTwo(ctx);
      const { token, id, entity } = await queued(ctx, ACQUIRER.hangs, 'Crash Loop');
      for (let n = 1; n <= 3; n++) {
        const holder = await holderOfAttempt(ctx, entity, n, lease(ctx) + 8000);
        const inst = ctx.instances[holder.index];
        await inst?.kill();
        ctx.log(`attempt ${n}: killed ${inst?.id} mid-call (epoch ${holder.epoch})`);
        await inst?.start();
      }
      const p = await waitForStatusOn(ctx, token, id, ['succeeded', 'abandoned'], lease(ctx) + 8000);
      assert.equal(p.status, 'abandoned');
      assert.equal(p.last_error, 'worker_crash_loop');
      assert.deepEqual(p.attempts.map((x: { outcome: string }) => x.outcome), ['interrupted', 'interrupted', 'interrupted']);
      const calls = upstream(ctx, entity);
      assert.equal(calls.filter((c) => c === 'POST /charges').length, 0, 'every POST died with its process');
      assert.equal(calls[calls.length - 1], 'GET /charges', 'the parking claim looked up and never charged');
      assert.equal(await acquirerCharges(ctx, id), 0);
    },
  },
  {
    id: '003-durable-jobs#J5',
    title: 'A graceful shutdown hands jobs over immediately',
    intention_ref: `${PAGE}#j5`,
    async run(ctx) {
      needsTwo(ctx);
      const { token, id, entity } = await queued(ctx, ACQUIRER.hangs, 'Deploy');
      const a = await holderOfAttempt(ctx, entity, 1);
      const sigterm = new Date().toISOString();
      await ctx.instances[a.index]?.stop();
      const aId = ctx.instances[a.index]?.id;
      const fromA = ctx.spans().filter((s) => s.run?.process.instance_id === aId && s.ts > sigterm);
      assert.ok(!fromA.some((s) => s.kind === 'job_attempt' && s.status === 'started'), 'no new claims after SIGTERM');
      const handedOver = ctx.spans().find((s) => s.kind === 'job_attempt' && s.meta?.entity === entity && s.run?.process.instance_id !== aId);
      const lastA = fromA.filter((s) => s.meta?.entity === entity).pop();
      const next = await ctx.waitFor(async () => handedOver ?? ctx.spans().find((s) => s.kind === 'job_attempt' && s.status === 'started' && s.meta?.entity === entity && s.run?.process.instance_id !== aId), 'another instance takes the job', lease(ctx) + 4000);
      assert.ok(lastA, 'A finished or released its job before exiting');
      const gap = Date.parse(next.ts) - Date.parse(lastA.ts);
      assert.ok(gap < lease(ctx), `handed over in ${gap}ms, without waiting for the ${lease(ctx)}ms lease`);
      await waitForStatusOn(ctx, token, id, ['abandoned', 'succeeded'], 15_000, a.index);
    },
  },
  {
    id: '003-durable-jobs#J6',
    title: 'The sign-in limit holds across app instances',
    intention_ref: `${PAGE}#j6`,
    async run(ctx) {
      needsTwo(ctx);
      const email = `split+${ctx.correlationId.slice(-6)}@acme.test`;
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        statuses.push((await ctx.api('POST', '/api/login', { instance: i % 2, body: { email, password: `wrong-${i}` } })).status);
      }
      assert.deepEqual(statuses, [401, 401, 401, 401, 401]);
      for (const instance of [0, 1]) {
        assert.equal((await ctx.api('POST', '/api/login', { instance, body: { email, password: 'wrong-6' } })).status, 429, `6th attempt on ${ctx.instances[instance]?.id}`);
      }
      const throttled = ctx.spans().filter((s) => s.source === 'http' && s.kind === 'request_out' && s.status === 429);
      assert.deepEqual([...new Set(throttled.map((s) => s.run?.process.instance_id))].sort(), [ctx.instances[0]?.id, ctx.instances[1]?.id].sort());
    },
  },
  {
    id: '003-durable-jobs#J7',
    title: 'One run, one story: every span carries the same run signature',
    intention_ref: `${PAGE}#j7`,
    browser: true,
    async run(ctx) {
      const token = await apiLogin(ctx, ANA);
      const target = await recordFailed(ctx, token, `Run Story ${ctx.correlationId.slice(-5)}`, amountFor(ACQUIRER.approve));
      const page = await ctx.page();
      await browserLogin(ctx, page, ANA);
      await card(page, target.id).locator('[data-action="retry"]').click();
      await page.locator(`[data-list="succeeded"] .pay-card[data-payment-id="${target.id}"]`).waitFor({ timeout: 8000 });
      await ctx.observe(page, 'board-after-retry');
      const spans = ctx.spans();
      const sources = new Set(spans.map((s) => s.source));
      for (const src of ['browser', 'http', 'db', 'worker', 'external']) assert.ok(sources.has(src as never), `trace has ${src} spans`);
      for (const s of spans) {
        const where = `${s.source}/${s.kind} ${s.name}`;
        assert.equal(s.run?.run_id, ctx.runId, `run_id on ${where}`);
        assert.equal(s.run?.commit, ctx.commit, `commit on ${where}`);
        assert.equal(s.intention_ref, ctx.intentionRef, `intention_ref on ${where}`);
        const role = s.source === 'browser' ? 'runner' : 'app';
        assert.equal(s.run?.process.role, role, `role on ${where}`);
        assert.ok(s.run?.process.instance_id, `instance_id on ${where}`);
      }
      const worker = spans.filter((s) => s.source === 'worker' || s.source === 'external');
      assert.ok(worker.every((s) => s.run?.job?.id !== undefined && typeof s.run?.job?.lease_epoch === 'number'), 'worker spans carry run.job');
    },
  },
  {
    id: '003-durable-jobs#J8',
    title: 'An unknown final outcome is settled by lookups only',
    intention_ref: `${PAGE}#j8`,
    async run(ctx) {
      assert.ok(Number(ctx.vars.acquirerSlowMs) > 3 * Number(ctx.vars.acquirerTimeoutMs), 'the charge lands after the third timeout');
      const { token, id, entity } = await queued(ctx, ACQUIRER.slow, 'Late Lander');
      const unknown = await ctx.waitFor(async () => {
        const p = (await ctx.api('GET', `/api/payments/${id}`, { token, instance: live(ctx) })).data?.payment;
        return p?.last_error === 'outcome_unknown' || p?.status === 'succeeded' ? p : undefined;
      }, 'outcome_unknown', 10_000);
      assert.equal(unknown.status, 'retrying', 'Retrying with outcome_unknown, not Abandoned');
      const p = await waitForStatusOn(ctx, token, id, ['succeeded', 'abandoned'], 10_000);
      assert.equal(p.status, 'succeeded');
      assert.deepEqual(p.attempts.map((x: { outcome: string }) => x.outcome), ['timeout', 'timeout', 'timeout']);
      assert.equal(upstream(ctx, entity, 'POST /charges').length, 3, 'no 4th POST');
      assert.equal(await acquirerCharges(ctx, id), 1);
    },
  },
  {
    id: '003-durable-jobs#J9',
    title: 'An existing database upgrades in place',
    intention_ref: `${PAGE}#j9`,
    async run(ctx) {
      // N-1 fixture: the frozen version-0 baseline (ADR-007) holding an open job left 'running' by the old release.
      const db = join(mkdtempSync(join(tmpdir(), 'upgrade-')), 'n-1.db');
      const raw = new DatabaseSync(db);
      raw.exec(readFileSync(join(ctx.repoRoot, 'app/schema.sql'), 'utf8'));
      raw.exec(`INSERT INTO tenants VALUES ('acme', 'Acme');
        INSERT INTO payments (id, tenant_id, customer, amount_cents, currency, status, created_at, updated_at) VALUES (1, 'acme', 'Old', 100, 'EUR', 'retrying', 0, 0);
        INSERT INTO jobs (payment_id, state, attempts, run_at, correlation_id, created_at) VALUES (1, 'running', 1, 0, 'n_minus_1', 0);`);
      raw.close();
      const cli = (cmd: string) => spawnSync('node', ['--disable-warning=ExperimentalWarning', 'app/cli.ts', cmd, '--db', db], { cwd: ctx.repoRoot, encoding: 'utf8', timeout: 20_000 });
      const before = cli('doctor');
      assert.equal(before.status, 1, 'doctor fails before migrating');
      assert.match(before.stdout, /pending migration 001-job-leases-run-context/);
      assert.equal(cli('migrate').status, 0);
      const after = cli('doctor');
      assert.equal(after.status, 0, after.stdout + after.stderr);
      const report = JSON.parse(after.stdout.split('\n')[0] as string) as { schema_version: number; latest_version: number; pending_migrations: string[] };
      assert.equal(report.schema_version, report.latest_version);
      assert.deepEqual(report.pending_migrations, []);
      const check = new DatabaseSync(db, { readOnly: true });
      const job = check.prepare('SELECT state, lease_owner, lease_until, claims FROM jobs').get();
      check.close();
      assert.deepEqual({ ...job }, { state: 'running', lease_owner: null, lease_until: null, claims: 0 }, 'the open job survives and is reclaimable');
      ctx.log(`upgraded ${db}: schema ${report.schema_version}`);
      assert.equal((await ctx.api('GET', '/healthz')).status, 200);
    },
  },
];

export default scenarios;
