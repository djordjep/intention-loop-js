// Operator CLI: node app/cli.ts <migrate|seed|doctor> [--db path]
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from './db.ts';
import { seedDemo } from './seed.ts';

const COMMANDS = ['migrate', 'seed', 'doctor'];
const TABLES = ['attempts', 'jobs', 'payments', 'sessions', 'tenants', 'users'];

const [command, ...rest] = process.argv.slice(2);
if (!command || !COMMANDS.includes(command)) {
  console.error('usage: node app/cli.ts <migrate|seed|doctor> [--db path]');
  process.exit(2);
}
const dbFlag = rest.indexOf('--db');
const dbPath = dbFlag >= 0 ? rest[dbFlag + 1] : process.env.DB_PATH || '.data/app.db';
if (!dbPath) { console.error('missing --db value'); process.exit(2); }

if (command === 'doctor') {
  // Read-only: openDb() would apply schema.sql and hide exactly what doctor is meant to find.
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 18);
  let tables: string[] = [];
  let tenants: number | null = null;
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => String(t.name));
    if (tables.includes('tenants')) tenants = Number(db.prepare('SELECT COUNT(*) AS n FROM tenants').get()?.n ?? 0);
    db.close();
  }
  const missing = TABLES.filter((t) => !tables.includes(t));
  console.log(JSON.stringify({ node: process.versions.node, node_ok: nodeOk, db_exists: existsSync(dbPath), missing_tables: missing, tenants }));
  if (!nodeOk || missing.length) process.exit(1);
  console.log('doctor: ok');
} else {
  const db = openDb(dbPath);
  if (command === 'migrate') console.log(`migrate: schema applied to ${dbPath}`);
  else console.log(seedDemo(db) ? 'seed: demo tenants created' : 'seed: already seeded, nothing to do');
  db.raw.close();
}
