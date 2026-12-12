// Intention: intention/003-durable-jobs-and-run-signature.md#J5 | BDR-014 | ADR-004 | ADR-005 | ADR-008
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { startAcquirer } from './acquirer.ts';
import { openDb } from './db.ts';
import { seedDemo } from './seed.ts';
import { createApp } from './server.ts';
import { configureTrace, processIdentity } from './trace.ts';
import { startWorker } from './worker.ts';

const env = process.env;
const host = env.HOST ?? '127.0.0.1';
const port = Number(env.PORT ?? 4000);
configureTrace({ process: { role: 'app', instanceId: env.INSTANCE_ID } });
const instanceId = processIdentity()?.process.instance_id as string;

let acquirer: Server | undefined;
let acquirerUrl = env.ACQUIRER_URL;
if (!acquirerUrl) {
  const acquirerPort = Number(env.ACQUIRER_PORT ?? 4100);
  acquirer = await startAcquirer(acquirerPort, '127.0.0.1', { slowMs: Number(env.ACQUIRER_SLOW_MS ?? 5000) });
  acquirerUrl = `http://127.0.0.1:${acquirerPort}`;
}

const db = openDb(env.DB_PATH ?? '.data/app.db');
if (env.SEED !== '0') seedDemo(db);

const worker = startWorker({
  db,
  acquirerUrl,
  owner: instanceId,
  retryBaseMs: Number(env.RETRY_BASE_MS ?? 1000),
  timeoutMs: Number(env.ACQUIRER_TIMEOUT_MS ?? 2000),
  pollMs: Number(env.WORKER_POLL_MS ?? 100),
});

const server = createServer(createApp({ db }));
server.listen(port, host, () => console.log(`retry board ${instanceId} listening on http://${host}:${port} (acquirer ${acquirerUrl})`));

const closeServer = (srv: Server | undefined, timeoutMs = 3000): Promise<void> => {
  if (!srv || !srv.listening) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { srv.closeAllConnections(); resolve(); }, timeoutMs);
    timer.unref();
    srv.close(() => { clearTimeout(timer); resolve(); });
    srv.closeIdleConnections();
  });
};

let stopping = false;
const shutdown = async (signal: string): Promise<void> => {
  if (stopping) return;
  stopping = true;
  console.log(`${instanceId}: ${signal} — no new claims, draining in-flight jobs within their lease`);
  await Promise.all([closeServer(server), worker.stop()]);
  await closeServer(acquirer);
  db.raw.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
