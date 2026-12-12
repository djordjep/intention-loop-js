// Intention: intention/001-retry-board.html | BDR-001 | BDR-008 | ADR-001
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { authenticate, bearerToken, createLoginLimiter, login, logout, type Principal } from './auth.ts';
import type { Db } from './db.ts';
import { HttpError, readJson, sendJson, serveStatic } from './http.ts';
import { createPayment, getPayment, listPayments, requestRetry } from './payments.ts';
import { currentTrace, emit, traced } from './trace.ts';
import { parseCreatePayment, parseLogin, parseRetry } from './validation.ts';

interface RouteCtx { req: IncomingMessage; res: ServerResponse; params: string[]; principal: Principal | null; now: number }
interface Route { method: string; pattern: RegExp; name: string; auth: boolean; handle: (ctx: RouteCtx) => Promise<void> | void }

export interface AppOptions { db: Db; now?: () => number; publicDir?: string }

export function createApp({ db, now = Date.now, publicDir = join(import.meta.dirname, 'public') }: AppOptions) {
  const limiter = createLoginLimiter(db, 5, 60_000);

  const principalOf = (ctx: RouteCtx): Principal => ctx.principal as Principal;
  const idOf = (ctx: RouteCtx): number => Number(ctx.params[0]);

  const routes: Route[] = [
    { method: 'GET', pattern: /^\/healthz$/, name: 'GET /healthz', auth: false,
      handle: ({ res }) => sendJson(res, 200, { ok: true }) },

    { method: 'POST', pattern: /^\/api\/login$/, name: 'POST /api/login', auth: false,
      handle: async (ctx) => {
        const parsed = parseLogin(await readJson(ctx.req));
        if (!parsed.ok) throw new HttpError(422, 'validation_failed', parsed.errors);
        const { email, password } = parsed.value;
        if (limiter.blocked(email, ctx.now)) throw new HttpError(429, 'too_many_attempts');
        const session = login(db, email, password, ctx.now);
        if (!session) { limiter.fail(email, ctx.now); throw new HttpError(401, 'invalid_credentials'); }
        limiter.reset(email);
        sendJson(ctx.res, 200, { token: session.token, expires_at: session.expiresAt });
      } },

    { method: 'POST', pattern: /^\/api\/logout$/, name: 'POST /api/logout', auth: true,
      handle: ({ req, res }) => { logout(db, bearerToken(req.headers.authorization) as string); res.writeHead(204).end(); } },

    { method: 'GET', pattern: /^\/api\/me$/, name: 'GET /api/me', auth: true,
      handle: (ctx) => {
        const p = principalOf(ctx);
        sendJson(ctx.res, 200, { name: p.name, email: p.email, tenant: { id: p.tenantId, name: p.tenantName } });
      } },

    { method: 'GET', pattern: /^\/api\/payments$/, name: 'GET /api/payments', auth: true,
      handle: (ctx) => sendJson(ctx.res, 200, { payments: listPayments(db, principalOf(ctx).tenantId) }) },

    { method: 'POST', pattern: /^\/api\/payments$/, name: 'POST /api/payments', auth: true,
      handle: async (ctx) => {
        const parsed = parseCreatePayment(await readJson(ctx.req));
        if (!parsed.ok) throw new HttpError(422, 'validation_failed', parsed.errors);
        const rawKey = ctx.req.headers['idempotency-key'];
        const key = typeof rawKey === 'string' && /^[\w-]{8,64}$/.test(rawKey) ? rawKey : null;
        const { payment, created } = createPayment(db, principalOf(ctx).tenantId, parsed.value, key, ctx.now);
        sendJson(ctx.res, created ? 201 : 200, { payment });
      } },

    { method: 'GET', pattern: /^\/api\/payments\/(\d{1,12})$/, name: 'GET /api/payments/:id', auth: true,
      handle: (ctx) => {
        const payment = getPayment(db, principalOf(ctx).tenantId, idOf(ctx));
        if (!payment) throw new HttpError(404, 'not_found');
        sendJson(ctx.res, 200, { payment });
      } },

    { method: 'POST', pattern: /^\/api\/payments\/(\d{1,12})\/retry$/, name: 'POST /api/payments/:id/retry', auth: true,
      handle: async (ctx) => {
        const parsed = parseRetry(await readJson(ctx.req));
        if (!parsed.ok) throw new HttpError(422, 'validation_failed', parsed.errors);
        const correlationId = currentTrace()?.correlationId ?? 'untraced';
        const result = requestRetry(db, principalOf(ctx).tenantId, idOf(ctx), correlationId, parsed.value.note, ctx.now);
        if (result.kind === 'not_found') throw new HttpError(404, 'not_found');
        if (result.kind === 'conflict') return sendJson(ctx.res, 409, { error: 'not_retryable', payment: result.payment });
        sendJson(ctx.res, 202, { payment: result.payment });
      } },
  ];

  const match = (req: IncomingMessage): { route: Route; params: string[] } | undefined => {
    const path = (req.url ?? '/').split('?')[0] as string;
    for (const route of routes) {
      const m = route.method === req.method ? route.pattern.exec(path) : null;
      if (m) return { route, params: m.slice(1) };
    }
    return undefined;
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const pathname = (req.url ?? '/').split('?')[0] as string;
    try {
      const found = match(req);
      if (!found) {
        if (pathname.startsWith('/api/')) throw new HttpError(404, 'not_found');
        if (req.method === 'GET' && await serveStatic(publicDir, pathname, res)) return;
        throw new HttpError(404, 'not_found');
      }
      const ts = now();
      const principal = found.route.auth ? authenticate(db, bearerToken(req.headers.authorization), ts) : null;
      if (found.route.auth && !principal) throw new HttpError(401, 'unauthenticated');
      await found.route.handle({ req, res, params: found.params, principal, now: ts });
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy(err as Error);
        return;
      }
      if (err instanceof HttpError) {
        if (err.status >= 400 && err.status !== 404) emit({ kind: 'warning', name: err.code, status: err.status });
        return sendJson(res, err.status, { error: err.code, details: err.details ?? undefined });
      }
      emit({ kind: 'error', name: 'unhandled', status: 500, meta: { message: (err as Error).message } });
      sendJson(res, 500, { error: 'internal_error' });
    }
  };

  return traced(handler, { routeName: (req) => match(req)?.route.name ?? `${req.method} static` });
}
