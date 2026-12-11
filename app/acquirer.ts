// Sandbox card acquirer reached over real HTTP (like a PSP's test mode).
// Behaviour is selected by the amount's last two cents digits, Stripe-test-card style:
//   ..02 -> 503 on the first call per reference, then approve (transient outage)
//   ..03 -> always 503 (persistent outage)
//   ..04 -> 402 card_declined (hard decline)
//   ..05 -> responds after 5s (slow upstream; worker timeout fires first)
//   other -> approve
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';

interface Charge { id: string; reference: string; amount_cents: number; currency: string; idempotency_key: string }

export function startAcquirer(port: number, host = '127.0.0.1'): Promise<Server> {
  const calls = new Map<string, number>();
  const charges: Charge[] = [];
  const byKey = new Map<string, Charge>();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://acquirer');
    const send = (status: number, body: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/healthz') return send(200, { ok: true });
    if (req.method === 'GET' && url.pathname === '/charges') {
      const reference = url.searchParams.get('reference');
      return send(200, { charges: charges.filter((c) => c.reference === reference) });
    }
    if (req.method !== 'POST' || url.pathname !== '/charges') return send(404, { error: 'not_found' });

    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body: { reference?: unknown; amount_cents?: unknown; currency?: unknown };
    try { body = JSON.parse(raw); } catch { return send(400, { error: 'bad_json' }); }
    const key = String(req.headers['idempotency-key'] ?? '');
    const reference = String(body.reference ?? '');
    const amount = Number(body.amount_cents);
    if (!key || !reference || !Number.isInteger(amount)) return send(400, { error: 'bad_request' });

    const replay = byKey.get(key);
    if (replay) return send(200, { charge: replay, replay: true });

    const n = (calls.get(reference) ?? 0) + 1;
    calls.set(reference, n);
    const mode = amount % 100;
    if (mode === 2 && n === 1) return send(503, { error: 'temporarily_unavailable' });
    if (mode === 3) return send(503, { error: 'temporarily_unavailable' });
    if (mode === 4) return send(402, { error: 'card_declined' });
    if (mode === 5) await new Promise((r) => setTimeout(r, 5000));

    const charge: Charge = { id: `ch_${randomBytes(6).toString('hex')}`, reference, amount_cents: amount, currency: String(body.currency), idempotency_key: key };
    charges.push(charge);
    byKey.set(key, charge);
    return send(200, { charge });
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

if (import.meta.main) {
  const port = Number(process.env.ACQUIRER_PORT ?? 4100);
  startAcquirer(port, process.env.HOST ?? '127.0.0.1').then(() => console.log(`sandbox acquirer listening on :${port}`));
}
