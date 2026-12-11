import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { startAcquirer } from './acquirer.ts';
import { openDb } from './db.ts';
import { seedDemo } from './seed.ts';
import { createApp } from './server.ts';
import { startWorker } from './worker.ts';

const env = process.env;
const host = env.HOST ?? '127.0.0.1';
const port = Number(env.PORT ?? 4000);

let acquirer: Server | undefined;
let acquirerUrl = env.ACQUIRER_URL;
if (!acquirerUrl) {
  const acquirerPort = Number(env.ACQUIRER_PORT ?? 4100);
  acquirer = await startAcquirer(acquirerPort, '127.0.0.1');
  acquirerUrl = `http://127.0.0.1:${acquirerPort}`;
}

const db = openDb(env.DB_PATH ?? '.data/app.db');
if (env.SEED !== '0') seedDemo(db);

const worker = startWorker({
  db,
  acquirerUrl,
  retryBaseMs: Number(env.RETRY_BASE_MS ?? 1000),
  timeoutMs: Number(env.ACQUIRER_TIMEOUT_MS ?? 2000),
  pollMs: Number(env.WORKER_POLL_MS ?? 100),
});

const server = createServer(createApp({ db }));
server.listen(port, host, () => console.log(`retry board listening on http://${host}:${port} (acquirer ${acquirerUrl})`));

const shutdown = async (): Promise<void> => {
  server.close();
  acquirer?.close();
  await worker.stop();
  db.raw.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
