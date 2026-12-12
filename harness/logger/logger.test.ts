// Intention: adr/ADR-001-native-node-sqlite-correlation.md | ADR-001 | ADR-002
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { readJsonl } from '../lib/files.ts';
import { TRACE_SPAN_SCHEMA, validator } from '../lib/schema.ts';
import { traced } from './http.ts';
import { configureTrace, emit, redact, sanitizeCorrelationId, withCorrelation, type Span } from './index.ts';
import { fingerprint, traceDb } from './sqlite.ts';

const UPSTREAM_SCHEMA = join(import.meta.dirname, '..', '..', '..', 'intention-loop', 'porting', 'trace-span.schema.json');
const dir = mkdtempSync(join(tmpdir(), 'logger-test-'));
const db = traceDb(new DatabaseSync(':memory:'));
let server: Server;
let base = '';

before(async () => {
  configureTrace({ dir, enabled: true });
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, secret TEXT)');
  server = createServer(traced(async (req, res) => {
    await new Promise((r) => setTimeout(r, 5));
    db.prepare("INSERT INTO t (secret) VALUES (?)").run('hunter2-password');
    await Promise.resolve().then(() => emit({ kind: 'job_enqueue', name: 'job:test', meta: { entity: 'thing:1', password: 'nope' } }));
    setImmediate(() => {
      db.prepare('SELECT * FROM t WHERE id = 1').get();
      res.writeHead(201, { 'content-type': 'application/json' }).end('{}');
    });
    void req;
  }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server.close(); configureTrace({ dir: '.logs/runs' }); });

test('x-correlation-id flows from the request through timers, promises and SQL into one JSONL file', async () => {
  const res = await fetch(`${base}/things`, { method: 'POST', headers: { 'x-correlation-id': 'logger_t1', 'x-intention-ref': 'intention/001-x.html#J1' } });
  assert.equal(res.headers.get('x-correlation-id'), 'logger_t1');
  await new Promise((r) => setTimeout(r, 30));
  const spans = readJsonl(join(dir, 'logger_t1.jsonl')).lines as Span[];
  assert.deepEqual(spans.map((s) => s.kind), ['request_in', 'sql_query', 'job_enqueue', 'sql_query', 'request_out']);
  assert.ok(spans.every((s) => s.correlation_id === 'logger_t1' && s.intention_ref === 'intention/001-x.html#J1'));
  const requestIds = new Set(spans.map((s) => s.meta?.request_id));
  assert.equal(requestIds.size, 1, 'every span carries the same request_id');
  assert.equal(spans[4]?.status, 201);

  const raw = readFileSync(join(dir, 'logger_t1.jsonl'), 'utf8');
  assert.ok(!raw.includes('hunter2'), 'bound SQL parameter values are never logged');
  assert.ok(!raw.includes('nope'), 'secret-named meta keys are redacted');
  for (const schema of [TRACE_SPAN_SCHEMA, ...(existsSync(UPSTREAM_SCHEMA) ? [UPSTREAM_SCHEMA] : [])]) {
    const check = validator(schema);
    for (const s of spans) assert.deepEqual(check(s), [], `${schema}: ${JSON.stringify(s)}`);
  }
});

test('hostile correlation ids are replaced, never used as file paths', async () => {
  for (const bad of ['../../etc/passwd', 'a/b', '..', 'x'.repeat(200), 'semi;colon']) {
    const id = sanitizeCorrelationId(bad);
    assert.match(id, /^srv_[a-z0-9]+_[0-9a-f]{8}$/, bad);
  }
  const res = await fetch(`${base}/things`, { method: 'POST', headers: { 'x-correlation-id': '../escape' } });
  const minted = res.headers.get('x-correlation-id') ?? '';
  assert.match(minted, /^srv_/);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(existsSync(join(dir, `${minted}.jsonl`)));
});

test('redact masks credential keys and bearer tokens at any depth; emit is a no-op outside a context', () => {
  assert.deepEqual(redact({ a: { Authorization: 'x', list: ['Bearer abcdefghijklmnop'] }, session_token: 't', ok: 1 }),
    { a: { Authorization: '[REDACTED]', list: ['Bearer [REDACTED]'] }, session_token: '[REDACTED]', ok: 1 });
  assert.equal(emit({ kind: 'warning', name: 'outside' }), undefined);
  const span = withCorrelation({ correlationId: 'logger_t3', source: 'worker' }, () => emit({ kind: 'retry', name: 'r' }));
  assert.equal(span?.source, 'worker');
});

test('SQL fingerprints drop literals so identical query shapes group together', () => {
  assert.equal(fingerprint("SELECT * FROM t WHERE id = 42 AND name = 'O''Brien' -- note"), 'SELECT * FROM t WHERE id = ? AND name = ?');
});

// Runs last: process identity is process-wide once configured.
test('ADR-005: with a process identity every span carries top-level run; x-run-id and job coordinates flow in', async () => {
  configureTrace({ process: { role: 'app', instanceId: 'app-t' }, commit: 'abc123-dirty', runId: 'run_default' });
  const res = await fetch(base + '/run', { headers: { 'x-correlation-id': 'run_sig_http', 'x-run-id': 'run_42', 'x-intention-ref': 'intention/003-x.md#j7' } });
  await res.text();
  await new Promise((r) => setTimeout(r, 30));
  const http = readJsonl(join(dir, 'run_sig_http.jsonl')).lines as Span[];
  assert.ok(http.length >= 3);
  for (const s of http) {
    assert.equal(s.run?.run_id, 'run_42', `${s.kind} ${s.name}`);
    assert.equal(s.run?.commit, 'abc123-dirty');
    assert.deepEqual({ role: s.run?.process.role, instance_id: s.run?.process.instance_id }, { role: 'app', instance_id: 'app-t' });
    assert.equal(s.run?.process.pid, process.pid);
    assert.equal(s.intention_ref, 'intention/003-x.md#j7', 'intention_ref stays the top-level field');
    assert.equal(Object.hasOwn(s.run ?? {}, 'intention_ref'), false);
  }
  const job = { id: 7, attempt: 0, lease_epoch: 2 };
  withCorrelation({ correlationId: 'run_sig_job', source: 'worker', runId: 'run_42', job }, () => {
    emit({ kind: 'job_attempt', name: 'x', status: 'started' });
    job.attempt = 1;
    emit({ kind: 'warning', name: 'job.lease_lost' });
  });
  const jobSpans = readJsonl(join(dir, 'run_sig_job.jsonl')).lines as Span[];
  assert.deepEqual(jobSpans.map((s) => s.run?.job), [{ id: 7, attempt: 0, lease_epoch: 2 }, { id: 7, attempt: 1, lease_epoch: 2 }]);
  const check = validator(TRACE_SPAN_SCHEMA);
  for (const s of [...http, ...jobSpans]) assert.deepEqual(check(s), [], JSON.stringify(s));
});
