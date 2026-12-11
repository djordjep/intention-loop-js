import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../app/db.ts';
import { seedDemo } from '../app/seed.ts';
import { createApp } from '../app/server.ts';
import { configureTrace } from '../app/trace.ts';

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `il-${prefix}-`));
}

export function seededDb(): Db {
  const dir = tempDir('db');
  configureTrace({ dir: join(dir, 'runs') });
  const db = openDb(join(dir, 'test.db'));
  seedDemo(db);
  return db;
}

export async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as { port: number };
  return `http://127.0.0.1:${port}`;
}

export async function startApp(db: Db): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(createApp({ db }));
  const url = await listen(server);
  return { url, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

export async function loginToken(url: string, email = 'ana@acme.test', password = 'retry-acme'): Promise<string> {
  const res = await fetch(`${url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return ((await res.json()) as { token: string }).token;
}
