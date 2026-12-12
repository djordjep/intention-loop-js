// Intention: intention/003-durable-jobs-and-run-signature.md#J9 | ADR-001 | ADR-007
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { traceDb, type TracedDb } from './trace.ts';

export type Db = TracedDb;

export interface Migration { version: number; name: string; sql: string }

const MIGRATIONS_DIR = join(import.meta.dirname, 'migrations');

/** app/migrations/NNN-name.sql, ordered; NNN is the user_version the file brings the database to. */
export function migrations(): Migration[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{3}-[\w-]+\.sql$/.test(f))
    .sort()
    .map((f) => ({ version: Number(f.slice(0, 3)), name: f.replace(/\.sql$/, ''), sql: readFileSync(join(MIGRATIONS_DIR, f), 'utf8') }));
}

export function userVersion(raw: DatabaseSync): number {
  return Number((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
}

/** Applies pending migrations, each in its own transaction that re-reads user_version (concurrent boots apply once). */
export function migrate(raw: DatabaseSync): string[] {
  const applied: string[] = [];
  for (const m of migrations()) {
    if (userVersion(raw) >= m.version) continue;
    raw.exec('BEGIN IMMEDIATE');
    try {
      if (userVersion(raw) < m.version) {
        raw.exec(m.sql);
        // PRAGMA accepts no bound parameters; the version is an integer parsed from the file name.
        if (!Number.isInteger(m.version)) throw new Error(`bad migration version ${m.version}`);
        raw.exec('PRAGMA user_version = ' + String(m.version));
        applied.push(m.name);
      }
      raw.exec('COMMIT');
    } catch (err) {
      raw.exec('ROLLBACK');
      throw new Error(`migration ${m.name} failed: ${(err as Error).message}`);
    }
  }
  return applied;
}

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  raw.exec(readFileSync(join(import.meta.dirname, 'schema.sql'), 'utf8'));
  migrate(raw);
  return traceDb(raw);
}
