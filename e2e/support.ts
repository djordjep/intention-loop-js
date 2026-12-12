// Black-box helpers shared by journeys and catalogs: HTTP + browser only, never app/ imports.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { Page } from 'playwright';
import type { ScenarioContext } from '../harness/verify/types.ts';

export interface DemoUser { email: string; password: string; tenant: string; tenantName: string }
// Demo credentials as documented in README.md.
export const ANA: DemoUser = { email: 'ana@acme.test', password: 'retry-acme', tenant: 'acme', tenantName: 'Acme Payments' };
export const BO: DemoUser = { email: 'bo@globex.test', password: 'retry-globex', tenant: 'globex', tenantName: 'Globex Billing' };

/** Sandbox acquirer behaviour is chosen by the last two digits of the amount in cents. */
export const ACQUIRER = { approve: 0, transient: 2, outage: 3, decline: 4, slow: 5, landsLate: 6, hangs: 7 } as const;

export function amountFor(mode: number): number {
  return (100 + Math.floor(Math.random() * 800)) * 100 + mode;
}

export async function apiLogin(ctx: ScenarioContext, user: DemoUser): Promise<string> {
  const res = await ctx.api('POST', '/api/login', { body: { email: user.email, password: user.password } });
  assert.equal(res.status, 200, `login ${user.email}`);
  ctx.secret(res.data.token);
  return res.data.token as string;
}

export async function recordFailed(ctx: ScenarioContext, token: string, customer: string, amount: number, currency = 'EUR') {
  const res = await ctx.api('POST', '/api/payments', { token, body: { customer, amount_cents: amount, currency } });
  assert.equal(res.status, 201, `record ${customer}: ${res.text}`);
  return res.data.payment as { id: number; customer: string; status: string };
}

export async function waitForStatus(ctx: ScenarioContext, token: string, id: number, statuses: string[], timeoutMs = 8000) {
  return ctx.waitFor(async () => {
    const res = await ctx.api('GET', `/api/payments/${id}`, { token });
    return statuses.includes(res.data?.payment?.status) ? res.data.payment : undefined;
  }, `payment ${id} -> ${statuses.join('|')}`, timeoutMs);
}

export async function acquirerCharges(ctx: ScenarioContext, paymentId: number): Promise<number> {
  const res = await fetch(`${ctx.vars.acquirerUrl}/charges?reference=payment:${paymentId}`);
  const body = await res.json() as { charges: unknown[] };
  return body.charges.length;
}

export async function openApp(ctx: ScenarioContext, page: Page): Promise<void> {
  await page.goto(ctx.baseUrl + '/');
  await page.waitForSelector('html[data-hydrated="true"]');
}

export async function browserLogin(ctx: ScenarioContext, page: Page, user: DemoUser): Promise<void> {
  await openApp(ctx, page);
  await page.fill('[data-form="login"] input[name="email"]', user.email);
  await page.fill('[data-form="login"] input[name="password"]', user.password);
  await page.click('[data-form="login"] button[type="submit"]');
  await page.waitForSelector('[data-view="board"]:not([hidden])');
  const stored = await page.evaluate(() => localStorage.getItem('il.session'));
  if (stored) ctx.secret(JSON.parse(stored).token);
}

export function card(page: Page, paymentId: number) {
  return page.locator(`.pay-card[data-payment-id="${paymentId}"]`);
}

/** POST whose body is sent only after `release` resolves: a slow or segmented client (INC-001). */
export function slowBodyPost(url: string, headers: Record<string, string>, body: string, release: Promise<void>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.on('error', reject);
    req.flushHeaders();
    void release.then(() => req.end(body));
  });
}

export function countKind(ctx: ScenarioContext, kind: string, entity?: string): number {
  return ctx.spans().filter((s) => s.kind === kind && (!entity || s.meta?.entity === entity)).length;
}

/** Outcomes of finished attempts; 'started' spans are written before each upstream call (BDR-012). */
export function attemptOutcomes(ctx: ScenarioContext, entity: string): string[] {
  return ctx.spans().filter((s) => s.kind === 'job_attempt' && s.meta?.entity === entity && s.status !== 'started').map((s) => String(s.status));
}

export function upstream(ctx: ScenarioContext, entity: string, name?: string): string[] {
  return ctx.spans().filter((s) => s.source === 'external' && s.meta?.entity === entity && (!name || s.name === name)).map((s) => s.name);
}

/** The instance index holding attempt n of entity, once its pre-call 'started' span is written. */
export async function holderOfAttempt(ctx: ScenarioContext, entity: string, attempt: number, timeoutMs = 8000): Promise<{ index: number; epoch: number }> {
  return ctx.waitFor(async () => {
    const s = ctx.spans().find((x) => x.kind === 'job_attempt' && x.status === 'started' && x.meta?.entity === entity && x.meta?.attempt === attempt);
    if (!s) return undefined;
    const index = ctx.instances.findIndex((i) => i.id === s.run?.process.instance_id);
    return index >= 0 ? { index, epoch: Number(s.run?.job?.lease_epoch) } : undefined;
  }, `${entity} attempt ${attempt} started`, timeoutMs);
}

/** An instance that is up and not paused, for API calls while others are frozen or dead. */
export function live(ctx: ScenarioContext, except = -1): number {
  const i = ctx.instances.findIndex((x, n) => n !== except && x.running());
  if (i < 0) throw new Error('no live runtime instance');
  return i;
}

export async function waitForStatusOn(ctx: ScenarioContext, token: string, id: number, statuses: string[], timeoutMs = 8000, except = -1) {
  return ctx.waitFor(async () => {
    const res = await ctx.api('GET', `/api/payments/${id}`, { token, instance: live(ctx, except) });
    return statuses.includes(res.data?.payment?.status) ? res.data.payment : undefined;
  }, `payment ${id} -> ${statuses.join('|')}`, timeoutMs);
}
