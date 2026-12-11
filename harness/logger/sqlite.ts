// Generic node:sqlite tracer: every statement executed inside a correlation
// context emits one sql_query span (fingerprint only, parameter values never logged).
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { emit } from './index.ts';

export function fingerprint(sql: string): string {
  return sql
    .replace(/--.*$/gm, '')
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/\b\d+\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

export interface TracedStatement {
  run(...params: SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get<T = Record<string, unknown>>(...params: SQLInputValue[]): T | undefined;
  all<T = Record<string, unknown>>(...params: SQLInputValue[]): T[];
}

export interface TracedDb {
  prepare(sql: string): TracedStatement;
  exec(sql: string): void;
  transaction<T>(fn: () => T): T;
  raw: DatabaseSync;
}

function measure<T>(sql: string, params: unknown[], fn: () => T, rows: (r: T) => number): T {
  const started = performance.now();
  try {
    const result = fn();
    emit({ source: 'db', kind: 'sql_query', name: fingerprint(sql), duration_ms: performance.now() - started,
      meta: { row_count: rows(result), param_count: params.length } });
    return result;
  } catch (err) {
    emit({ source: 'db', kind: 'error', name: fingerprint(sql), duration_ms: performance.now() - started,
      meta: { message: (err as Error).message } });
    throw err;
  }
}

export function traceDb(db: DatabaseSync): TracedDb {
  const cache = new Map<string, StatementSync>();
  const stmt = (sql: string): StatementSync => {
    let s = cache.get(sql);
    if (!s) { s = db.prepare(sql); cache.set(sql, s); }
    return s;
  };
  return {
    raw: db,
    exec: (sql) => measure(sql, [], () => db.exec(sql), () => 0),
    prepare: (sql) => ({
      run: (...p) => measure(sql, p, () => stmt(sql).run(...p), (r) => Number(r.changes)),
      get: <T>(...p: SQLInputValue[]) => measure(sql, p, () => stmt(sql).get(...p) as T | undefined, (r) => (r ? 1 : 0)),
      all: <T>(...p: SQLInputValue[]) => measure(sql, p, () => stmt(sql).all(...p) as T[], (r) => r.length),
    }),
    transaction<T>(fn: () => T): T {
      db.exec('BEGIN IMMEDIATE');
      try { const out = fn(); db.exec('COMMIT'); return out; }
      catch (err) { db.exec('ROLLBACK'); throw err; }
    },
  };
}
