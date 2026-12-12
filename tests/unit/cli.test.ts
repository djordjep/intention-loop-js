// Intention: intention/003-durable-jobs-and-run-signature.md#J9 | ADR-002 | ADR-007
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { tempDir } from '../helpers.ts';

const CLI = join(import.meta.dirname, '../../app/cli.ts');
const run = (...args: string[]) =>
  spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', CLI, ...args], { encoding: 'utf8', env: { ...process.env, DB_PATH: '' } });
const tables = (path: string) =>
  new DatabaseSync(path).prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().length;

test('an unknown command exits 2 without creating a database', () => {
  const db = join(tempDir('cli'), 'nested', 'app.db');
  const r = run('bogus', '--db', db);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage:/);
  assert.equal(existsSync(db), false);
});

test('a missing --db value exits 2', () => {
  const r = run('migrate', '--db');
  assert.equal(r.status, 2);
});

test('doctor inspects without migrating: an empty database reports every table missing', () => {
  const db = join(tempDir('cli'), 'empty.db');
  new DatabaseSync(db).close();
  const r = run('doctor', '--db', db);
  assert.equal(r.status, 1, r.stderr);
  const report = JSON.parse(r.stdout.split('\n')[0]!) as { missing_tables: string[]; tenants: number | null };
  assert.ok(report.missing_tables.includes('tenants'));
  assert.equal(report.tenants, null);
  assert.equal(tables(db), 0, 'doctor must not apply schema.sql');
});

test('doctor on a path with no database does not create one', () => {
  const db = join(tempDir('cli'), 'absent.db');
  const r = run('doctor', '--db', db);
  assert.equal(r.status, 1);
  assert.equal(existsSync(db), false);
});

test('migrate + seed + doctor is green', () => {
  const db = join(tempDir('cli'), 'app.db');
  assert.equal(run('migrate', '--db', db).status, 0);
  assert.equal(run('seed', '--db', db).status, 0);
  const r = run('doctor', '--db', db);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /doctor: ok/);
});

test('J9 / ADR-007: a version-0 database with an open job upgrades in place; doctor names the pending migration first', () => {
  const db = join(tempDir('cli'), 'v0.db');
  const raw = new DatabaseSync(db);
  raw.exec(readFileSync(join(import.meta.dirname, '../../app/schema.sql'), 'utf8'));
  raw.exec(`INSERT INTO tenants VALUES ('acme', 'Acme');
    INSERT INTO payments (id, tenant_id, customer, amount_cents, currency, status, created_at, updated_at) VALUES (1, 'acme', 'Old', 100, 'EUR', 'retrying', 0, 0);
    INSERT INTO jobs (payment_id, state, attempts, run_at, correlation_id, created_at) VALUES (1, 'running', 1, 0, 'old_release', 0);`);
  raw.close();

  const before = run('doctor', '--db', db);
  assert.equal(before.status, 1);
  const report = JSON.parse(before.stdout.split('\n')[0]!) as { schema_version: number; pending_migrations: string[] };
  assert.equal(report.schema_version, 0);
  assert.equal(report.pending_migrations[0], '001-job-leases-run-context');
  assert.match(before.stdout, /pending migration 001-job-leases-run-context/);
  assert.equal(new DatabaseSync(db).prepare('PRAGMA user_version').get()?.user_version, 0, 'doctor stayed read-only');

  assert.equal(run('migrate', '--db', db).status, 0);
  const after = new DatabaseSync(db);
  assert.equal(after.prepare('PRAGMA user_version').get()?.user_version, 1);
  const cols = after.prepare('PRAGMA table_info(jobs)').all().map((c) => String(c.name));
  for (const c of ['lease_owner', 'lease_until', 'lease_epoch', 'claims', 'lookups', 'intention_ref', 'run_id']) assert.ok(cols.includes(c), c);
  const job = after.prepare('SELECT state, lease_until, lease_epoch FROM jobs').get();
  assert.deepEqual({ ...job }, { state: 'running', lease_until: null, lease_epoch: 0 }, 'the open job survives and is reclaimable');
  after.close();
  assert.equal(run('migrate', '--db', db).status, 0, 'migrate is idempotent');
  const ok = run('doctor', '--db', db);
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /"schema_version":1/);
});
