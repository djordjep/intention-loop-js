// Intention: intention/001-retry-board.html#J2 | BDR-008 | Bug: INC-001
// Replays the escaped production sequence against a running stack (black-box HTTP only):
// an operator with two tabs on a slow connection retries the same payment twice.
// Usage: node incidents/INC-001-double-retry/reproduce.ts <baseUrl> <acquirerUrl> [correlationId]
import { request } from 'node:http';

const [baseUrl = 'http://127.0.0.1:4000', acquirerUrl = 'http://127.0.0.1:4100', cid = `inc001_repro_${Date.now().toString(36)}`] = process.argv.slice(2);
const headers = { 'content-type': 'application/json', 'x-correlation-id': cid, 'x-intention-ref': 'intention/001-retry-board.html#J2' };

const login = await fetch(`${baseUrl}/api/login`, { method: 'POST', headers, body: JSON.stringify({ email: 'ana@acme.test', password: 'retry-acme' }) });
const { token } = await login.json() as { token: string };
const list = await fetch(`${baseUrl}/api/payments`, { headers: { ...headers, authorization: `Bearer ${token}` } });
const target = ((await list.json()) as { payments: Array<{ id: number; customer: string; status: string }> }).payments
  .find((p) => p.status === 'failed' || p.status === 'abandoned');
if (!target) throw new Error('no retryable payment left; reseed the database');

let release!: () => void;
const gate = new Promise<void>((r) => { release = r; });
const tab = (): Promise<number> => new Promise((resolve, reject) => {
  const req = request(`${baseUrl}/api/payments/${target.id}/retry`, {
    method: 'POST', headers: { ...headers, authorization: `Bearer ${token}`, 'content-length': '2' },
  }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
  req.on('error', reject);
  req.flushHeaders();
  void gate.then(() => req.end('{}'));
});
const tabs = [tab(), tab()];
await new Promise((r) => setTimeout(r, 150));
release();
const statuses = await Promise.all(tabs);

await new Promise((r) => setTimeout(r, 1500));
const charges = await fetch(`${acquirerUrl}/charges?reference=payment:${target.id}`).then((r) => r.json()) as { charges: unknown[] };
console.log(JSON.stringify({ correlation_id: cid, payment_id: target.id, customer: target.customer, retry_statuses: statuses, acquirer_charges: charges.charges.length }));
process.exit(charges.charges.length > 1 ? 1 : 0);
