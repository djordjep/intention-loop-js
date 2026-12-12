// Sandbox card acquirer reached over real HTTP (like a PSP's test mode).
// Behaviour is selected by the amount's last two cents digits, Stripe-test-card style:
//   ..02 -> 503 on the first call per reference, then approve (transient outage)
//   ..03 -> always 503 (persistent outage)
//   ..04 -> 402 card_declined (hard decline)
//   ..05 -> records the charge and responds after slowMs (slow upstream; worker timeout fires first)
//   ..06 -> records the charge at once, responds after slowMs (lands but the caller times out)
//   ..07 -> hangs for slowMs, then 503 without charging (in-flight window that never lands)
//   other -> approve
// GET /charges?reference=... lists recorded charges (reconciliation lookup).
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';

interface Charge { id: string; reference: string; amount_cents: number; currency: string; idempotency_key: string }

const MAX_BODY_BYTES = 16 * 1024;

class TooLarge extends Error {}

async function readBody(req: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new TooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Loopback-only fake payment acquirer sandbox used exclusively by local dev and `verify:runtime` Regime-1 harnesses; never exposed or deployed as a production service (`ACQUIRER_URL` points to an external upstream in production). */
export function startAcquirer(port: number, host = '127.0.0.1', opts: { slowMs?: number } = {}): Promise<Server> {
  const slowMs = opts.slowMs ?? 5000;
  const calls = new Map<string, number>();
  const charges: Charge[] = [];
  const byKey = new Map<string, Charge>();
  // A retry that lands while the first slow call is still pending must not charge twice.
  const pending = new Map<string, Promise<Charge>>();

  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const settle = async (key: string, reference: string, amount: number, currency: string): Promise<Charge> => {
    if (amount % 100 === 5) await sleep(slowMs);
    const charge: Charge = { id: `ch_${randomBytes(6).toString('hex')}`, reference, amount_cents: amount, currency, idempotency_key: key };
    charges.push(charge);
    byKey.set(key, charge);
    if (amount % 100 === 6) await sleep(slowMs);
    return charge;
  };

  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url ?? '/', 'http://acquirer');
      if (req.method === 'GET' && url.pathname === '/healthz') return send(200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/charges') {
        const reference = url.searchParams.get('reference');
        return send(200, { charges: charges.filter((c) => c.reference === reference) });
      }
      if (req.method !== 'POST' || url.pathname !== '/charges') return send(404, { error: 'not_found' });

      let raw: string;
      try { raw = await readBody(req); } catch (err) {
        if (err instanceof TooLarge) { res.setHeader('connection', 'close'); return send(413, { error: 'payload_too_large' }); }
        throw err;
      }
      let body: unknown;
      try { body = JSON.parse(raw); } catch { return send(400, { error: 'bad_json' }); }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return send(400, { error: 'bad_request' });
      const fields = body as { reference?: unknown; amount_cents?: unknown; currency?: unknown };
      const key = String(req.headers['idempotency-key'] ?? '');
      const { reference, amount_cents: amount, currency } = fields;
      if (!key || typeof reference !== 'string' || !reference || typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1
        || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return send(400, { error: 'bad_request' });

      const replay = byKey.get(key);
      if (replay) return send(200, { charge: replay, replay: true });
      const inflight = pending.get(key);
      if (inflight) return send(200, { charge: await inflight, replay: true });

      const n = (calls.get(reference) ?? 0) + 1;
      calls.set(reference, n);
      const mode = amount % 100;
      if (mode === 2 && n === 1) return send(503, { error: 'temporarily_unavailable' });
      if (mode === 3) return send(503, { error: 'temporarily_unavailable' });
      if (mode === 4) return send(402, { error: 'card_declined' });
      if (mode === 7) { await sleep(slowMs); return send(503, { error: 'temporarily_unavailable' }); }

      const p = settle(key, reference, amount, currency).finally(() => pending.delete(key));
      pending.set(key, p);
      return send(200, { charge: await p });
    } catch {
      return send(500, { error: 'internal' });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(server); });
  });
}

if (import.meta.main) {
  const port = Number(process.env.ACQUIRER_PORT ?? 4100);
  const slowMs = Number(process.env.ACQUIRER_SLOW_MS ?? 5000);
  startAcquirer(port, process.env.HOST ?? '127.0.0.1', { slowMs }).then((server) => {
    console.log(`sandbox acquirer listening on :${port} (slow ${slowMs} ms)`);
    process.on('SIGTERM', () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
  });
}
