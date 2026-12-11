// Operator CLI: node app/cli.ts <migrate|seed|doctor> [--db path]
import { openDb } from './db.ts';
import { seedDemo } from './seed.ts';

const [command, ...rest] = process.argv.slice(2);
const dbFlag = rest.indexOf('--db');
const dbPath = dbFlag >= 0 ? rest[dbFlag + 1] : process.env.DB_PATH ?? '.data/app.db';
if (!dbPath) { console.error('missing --db value'); process.exit(2); }

const db = openDb(dbPath);
switch (command) {
  case 'migrate':
    console.log(`migrate: schema applied to ${dbPath}`);
    break;
  case 'seed':
    console.log(seedDemo(db) ? 'seed: demo tenants created' : 'seed: already seeded, nothing to do');
    break;
  case 'doctor': {
    const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all<{ name: string }>().map((t) => t.name);
    const missing = ['attempts', 'jobs', 'payments', 'sessions', 'tenants', 'users'].filter((t) => !tables.includes(t));
    const tenants = db.prepare('SELECT COUNT(*) AS n FROM tenants').get<{ n: number }>()?.n ?? 0;
    const nodeOk = major > 22 || (major === 22 && minor >= 18);
    console.log(JSON.stringify({ node: process.versions.node, node_ok: nodeOk, missing_tables: missing, tenants }));
    if (!nodeOk || missing.length) process.exit(1);
    console.log('doctor: ok');
    break;
  }
  default:
    console.error('usage: node app/cli.ts <migrate|seed|doctor> [--db path]');
    process.exit(2);
}
db.raw.close();
