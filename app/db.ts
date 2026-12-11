import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { traceDb, type TracedDb } from './trace.ts';

export type Db = TracedDb;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000;');
  raw.exec(readFileSync(join(import.meta.dirname, 'schema.sql'), 'utf8'));
  return traceDb(raw);
}
