// Intention: intention/001-retry-board.html#constraints | ADR-002
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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
