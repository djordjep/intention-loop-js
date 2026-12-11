// Intention: adr/ADR-002-harness-decoupled-from-app.md | ADR-002
// The local OpenAI-compatible server below exists to test the client protocol and routing.
// It never answers PASS, so no test here can be satisfied by a fabricated approval.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BDR, fixtureRepo, INTENTION_HTML } from '../lib/fixture.ts';
import { REVIEW_VERDICT_SCHEMA, validator } from '../lib/schema.ts';
import type { Span } from '../logger/index.ts';
import { statusCounts } from '../verify/trace-budget.ts';
import { intentSlice, reviewScope, runtimeDigest, runtimeSlice, signatures, useSlice, type RuntimeSummary } from './context.ts';
import { review } from './index.ts';
import { chatBody, parseAnswer, routing } from './llm.ts';

const UPSTREAM = join(import.meta.dirname, '..', '..', '..', 'intention-loop', 'porting', 'review-verdict.schema.json');
const schemas = [REVIEW_VERDICT_SCHEMA, ...(existsSync(UPSTREAM) ? [UPSTREAM] : [])];

const FILES = {
  'BDR.md': BDR,
  'adr/ADR-001-sqlite.md': '# ADR-001\n\n## Decision\n\nUse SQLite.\n',
  'intention/001-pay.html': INTENTION_HTML,
  'src/payments.ts': "import type { Db } from './db.ts';\nexport interface Row { id: number }\nexport function retry(db: Db, id: number): boolean {\n  const BODY_MARKER = db.run('UPDATE p SET s = 1 WHERE id = ?', id);\n  return BODY_MARKER > 0;\n}\n",
  'src/db.ts': 'export interface Db { run(sql: string, ...p: unknown[]): number }\n',
  'tests/payments.test.ts': "// Intention: intention/001-pay.html#J1 | BDR-001\nimport { retry } from '../src/payments.ts';\n",
};

interface Call { model: string; layer: string; lens: string; user: string }
const calls: Call[] = [];
let server: Server;
let baseUrl = '';

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const parsed = JSON.parse(body) as { model: string; messages: Array<{ role: string; content: string }> };
      const system = parsed.messages[0]?.content ?? '';
      const [, layer = '?', lens = '?'] = /Layer (\d), lens "(\w+)"/.exec(system) ?? [];
      calls.push({ model: parsed.model, layer, lens, user: parsed.messages[1]?.content ?? '' });
      if (req.headers.authorization !== 'Bearer test-key') { res.writeHead(401).end('{}'); return; }
      if (lens === 'reversibility') { res.writeHead(500).end('upstream exploded'); return; }
      const content = lens === 'security'
        ? JSON.stringify({ status: 'FAIL', findings: [{ severity: 'blocker', action: 'CONFORM_LOCALLY', file: 'src/payments.ts', line: 4, message: 'no tenant check' }], contract: 'retry(db,id) updates by id only' })
        : lens === 'history' ? 'I think it looks fine!'
          : JSON.stringify({ status: 'ESCALATE', findings: [{ severity: 'warning', action: 'CONFORM_LOCALLY', message: 'intention silent on concurrent retries' }], contract: 'retry returns boolean' });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
});
after(() => server.close());

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ REVIEW_BASE_URL: baseUrl, REVIEW_API_KEY: 'test-key', REVIEW_MODEL: 'reviewer-b', REVIEW_SECURITY_MODEL: 'sec-c', GENERATOR_MODEL: 'builder-a', ...extra });

test('routing: unconfigured, generator == reviewer refused (also across vendor prefixes), security lens routed', () => {
  assert.equal(routing({}).configured, false);
  assert.match(routing({}).reason ?? '', /REVIEW_BASE_URL/);
  assert.match(routing({ ...env(), REVIEW_MODEL: undefined }).reason ?? '', /REVIEW_MODEL not set/);
  assert.match(routing(env({ GENERATOR_MODEL: 'openrouter/Reviewer-B' })).reason ?? '', /^refused/);
  assert.match(routing(env({ GENERATOR_MODEL: 'sec-c' })).reason ?? '', /^refused.*SECURITY/);
  assert.equal(routing(env()).configured, true);
});

test('reviewer output is held to the verdict schema finding contract', () => {
  assert.ok(parseAnswer('```json\n{"status":"FAIL","findings":[{"severity":"blocker","action":"CONFORM_LOCALLY","message":"x","line":3}],"contract":"c"}\n```').answer);
  assert.match(parseAnswer('{"status":"FAIL","findings":[]}').errors.join(), /requires at least one blocker/);
  assert.match(parseAnswer('{"status":"PASS","findings":[{"severity":"blocker","action":"CONFORM_LOCALLY","message":"x"}]}').errors.join(), /PASS cannot carry/);
  assert.match(parseAnswer('{"status":"OK","findings":[{"severity":"fatal","action":"FIX","message":"x","line":"3"}]}').errors.join(), /status must be.*severity must be.*action must be.*line must be an integer/);
  assert.match(parseAnswer('looks good to me').errors.join(), /not a JSON object/);
});

test('reasoning reviewers get a 240 s default timeout and an optional reasoning effort', () => {
  assert.equal(routing(env()).timeoutMs, 240_000);
  assert.equal(routing(env({ REVIEW_TIMEOUT_MS: '5000' })).timeoutMs, 5000);
  const msgs = [{ role: 'user', content: 'x' }];
  assert.equal('reasoning' in chatBody(routing(env()), 'm', msgs, true), false);
  assert.deepEqual(chatBody(routing(env({ REVIEW_REASONING_EFFORT: 'high' })), 'm', msgs, true).reasoning, { effort: 'high' });
});

const scenario = (extra: Record<string, unknown> = {}) => ({
  id: 'misuse/login-burst', title: 't', file: 'f', catalog: 'misuse', intention_ref: null, correlation_id: 'c1', trace_file: 'x.jsonl',
  status: 'PASS', duration_ms: 1, error: null, span_count: 3, span_kinds: { request_out: 3 }, schema_errors: [], budget_overrides: {},
  budget_violations: [], secrets_leaked: [], geometry: [], perf: [], ...extra,
}) as unknown as RuntimeSummary['scenarios'][number];
const summaryOf = (...scenarios: RuntimeSummary['scenarios']): RuntimeSummary => ({
  status: 'PASS', finished_at: '', partial: false, runtime_mode: 'api', browser: null, active_catalogs: [], journeys: [], uncovered_journeys: [], scenarios,
});

test('Layer-4 digest shows HTTP status counts per scenario (rate limiting is visible without payloads)', () => {
  const spans = [
    { source: 'http', kind: 'request_out', status: 200 }, { source: 'http', kind: 'request_out', status: 429 }, { source: 'http', kind: 'request_out', status: 429 },
    { source: 'worker', kind: 'request_out', status: 503 }, { source: 'http', kind: 'sql_query' },
  ] as unknown as Span[];
  assert.deepEqual(statusCounts(spans), { http: { 200: 1, 429: 2 }, upstream: { 503: 1 } });
  const digest = runtimeDigest(summaryOf(scenario({ http_statuses: { 200: 1, 401: 5, 429: 35 }, upstream_statuses: { 503: 1 } }), scenario({ id: 'old' })));
  assert.match(digest, /statuses: 200=1 401=5 429=35/);
  assert.match(digest, /upstream statuses: 503=1/);
});

test('history slices carry the deterministic reinforce status; Layer 0 sees Superseded BDRs and upward L3-L5 facts', () => {
  const cfg = fixtureRepo(FILES);
  const reinforceStatus = 'INC-001 LOCKED: gate flags its captured trace';
  const summary = summaryOf(scenario());
  assert.match(runtimeSlice(cfg, summary, '', true, reinforceStatus), /INC-001 LOCKED/);
  assert.doesNotMatch(runtimeSlice(cfg, summary, '', false, reinforceStatus), /INC-001 LOCKED/, 'only the history lens reads incident history');
  assert.match(useSlice(cfg, [], summary, '', true, reinforceStatus), /INC-001 LOCKED/);

  const scope = { base: null, head: 'h', changed: ['intention/001-pay.html'], added: 1, removed: 0, fingerprint: 'f' };
  const l0 = intentSlice(cfg, scope, [], new Map(), { layer3: 'L3-FACT', layer4: 'L4-FACT', layer5: 'L5-FACT' });
  assert.match(l0, /BDR-000 -> superseded by BDR-001/);
  for (const fact of ['L3-FACT', 'L4-FACT', 'L5-FACT']) assert.ok(l0.includes(fact), fact);
});

test('signature extraction never leaks a function body (Layer-3 readers see contracts only)', () => {
  const sig = signatures(FILES['src/payments.ts']);
  assert.ok(sig.includes('export function retry(db: Db, id: number): boolean'));
  assert.ok(sig.includes('export interface Row { id: number }'));
  assert.ok(!sig.includes('BODY_MARKER'));
});

test('review scope on a local multi-commit branch covers every branch commit, not just HEAD~1', (t) => {
  if (spawnSync('git', ['--version']).status !== 0) { t.skip('git not installed'); return; }
  const cfg = fixtureRepo(FILES);
  const g = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: cfg.root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  g('init', '-q', '-b', 'main');
  g('add', '-A');
  g('commit', '-q', '-m', 'base');
  g('switch', '-q', '-c', 'feature/x');
  writeFileSync(join(cfg.root, 'src/db.ts'), `${FILES['src/db.ts']}// first\n`);
  g('commit', '-q', '-am', 'one');
  writeFileSync(join(cfg.root, 'src/payments.ts'), `${FILES['src/payments.ts']}// second\n`);
  g('commit', '-q', '-am', 'two');
  const saved = process.env.REVIEW_BASE;
  delete process.env.REVIEW_BASE;
  try {
    const scope = reviewScope(cfg);
    assert.deepEqual(scope.changed, ['src/db.ts', 'src/payments.ts']);
    g('switch', '-q', 'main');
    assert.equal(reviewScope(cfg).base, null, 'on main with one commit there is no earlier base: the whole tree is reviewed');
  } finally {
    if (saved !== undefined) process.env.REVIEW_BASE = saved;
  }
});

test('signature extraction keeps multi-line function headers and multi-line union types whole', () => {
  const src = [
    'export type Decision =',
    "  | { kind: 'succeeded' }",
    "  | { kind: 'retry'; delayMs: number };",
    'export type Short = "a" | "b";',
    'export type Loose =',
    "  | 'x'",
    "  | 'y'",
    '',
    'export function createPayment(',
    '  db: Db, tenantId: string,',
    '): { payment: View; created: boolean } {',
    '  const BODY_ONE = 1;',
    '  return { payment: BODY_ONE, created: true };',
    '}',
    'export async function load(id: number): Promise<View> {',
    '  return BODY_TWO;',
    '}',
    'export const pick = (a: number,',
    '  b: number): number => {',
    '  return BODY_THREE;',
    '};',
    'export const max = (a: number, b: number): number => BODY_FOUR(a, b);',
    'export const LIMIT = 3;',
  ].join('\n');
  const sig = signatures(src);
  assert.equal(sig, [
    'export type Decision =',
    "  | { kind: 'succeeded' }",
    "  | { kind: 'retry'; delayMs: number };",
    'export type Short = "a" | "b";',
    'export type Loose =',
    "  | 'x'",
    "  | 'y'",
    'export function createPayment(',
    '  db: Db, tenantId: string,',
    '): { payment: View; created: boolean }',
    'export async function load(id: number): Promise<View>',
    'export const pick = (a: number,',
    '  b: number): number => …',
    'export const max = (a: number, b: number): number => …',
    'export const LIMIT = 3;',
  ].join('\n'));
  assert.ok(!/BODY_/.test(sig));
});

test('without a configured reviewer every LLM cell is UNVERIFIED and nothing is called', async () => {
  const cfg = fixtureRepo(FILES);
  const before = calls.length;
  const { verdict, report } = await review(cfg, { env: {} });
  assert.equal(calls.length, before);
  for (const s of schemas) assert.deepEqual(validator(s)(verdict), [], s);
  const llm = verdict.cells.filter((c) => c.model.startsWith('none'));
  assert.ok(llm.length >= 10);
  assert.ok(llm.every((c) => c.status === 'UNVERIFIED' && c.findings.every((f) => f.severity === 'note')));
  assert.ok(verdict.cells.filter((c) => c.status === 'PASS').every((c) => c.model.startsWith('deterministic-')));
  assert.equal(verdict.summary_status, 'PARTIAL_UNVERIFIED');
  assert.equal(verdict.preflight.has_runtime, false);
  assert.equal(verdict.intention_page, 'intention/001-pay.html');
  assert.ok(report.prompts.length >= 10, 'prompt slices are still written for inspection');
});

test('configured reviewer: per-lens routing, Parnas-isolated slices, invalid/failed calls stay UNVERIFIED, schema-valid verdict', async () => {
  const cfg = fixtureRepo(FILES);
  calls.length = 0;
  const { verdict, report } = await review(cfg, { env: env() });
  for (const s of schemas) assert.deepEqual(validator(s)(verdict), [], s);

  assert.ok(calls.every((c) => c.model === (c.lens === 'security' ? 'sec-c' : 'reviewer-b')), 'security lens goes to REVIEW_SECURITY_MODEL');
  assert.ok(calls.every((c) => c.model !== 'builder-a'));
  const l2 = calls.filter((c) => c.layer === '2' && c.user.includes('src/payments.ts'));
  assert.ok(l2.length && l2.every((c) => c.user.includes('BODY_MARKER')), 'leaf reader sees the body');
  assert.ok(l2.every((c) => !c.user.includes('Tenants never see')), 'leaf reader does not see BDR.md');
  const l3 = calls.filter((c) => c.layer === '3');
  assert.ok(l3.length && l3.every((c) => !c.user.includes('BODY_MARKER')), 'wiring reader never sees function bodies');
  assert.ok(l3.some((c) => c.user.includes('upward leaf summaries') && c.user.includes('retry')), 'leaf contracts flow upward');

  const cell = (layer: number, lens: string) => verdict.cells.find((c) => c.layer === layer && c.lens === lens && !c.model.startsWith('deterministic'));
  assert.equal(cell(2, 'security')?.status, 'FAIL');
  assert.equal(cell(2, 'security')?.model, 'sec-c');
  assert.equal(cell(2, 'correctness')?.status, 'ESCALATE');
  assert.ok(cell(2, 'correctness')?.findings.every((f) => f.action === 'ESCALATE_LAYER_0'));
  assert.equal(cell(2, 'history')?.status, 'UNVERIFIED');
  assert.match(cell(2, 'history')?.findings[0]?.message ?? '', /invalid reviewer output/);
  assert.equal(cell(3, 'reversibility')?.status, 'UNVERIFIED');
  assert.match(cell(3, 'reversibility')?.findings[0]?.message ?? '', /HTTP 500/);
  assert.equal(calls.filter((c) => c.layer === '2' && c.lens === 'history').length, 2, 'one repair attempt, then give up');
  assert.equal(verdict.summary_status, 'ESCALATE_HUMAN');
  assert.ok(!verdict.cells.some((c) => c.status === 'PASS' && !c.model.startsWith('deterministic-')), 'no LLM PASS exists that the server did not send');
  assert.equal(report.round.n, 1);
});

test('generator == reviewer is refused before any call', async () => {
  const cfg = fixtureRepo(FILES);
  calls.length = 0;
  const { verdict } = await review(cfg, { env: env({ GENERATOR_MODEL: 'reviewer-b' }) });
  assert.equal(calls.length, 0);
  assert.ok(verdict.cells.filter((c) => !c.model.startsWith('deterministic')).every((c) => c.status === 'UNVERIFIED'));
  assert.match(verdict.default_reviewer_model, /refused/);
});

test('automated author/reviewer loop is capped at review.maxRounds distinct diffs', async () => {
  const cfg = fixtureRepo(FILES);
  const statuses: string[] = [];
  for (let i = 0; i < 3; i++) {
    writeFileSync(join(cfg.root, 'src/db.ts'), `${FILES['src/db.ts']}// round ${i}\n`);
    const { verdict, report } = await review(cfg, { env: env() });
    statuses.push(`${report.round.n}:${report.round.capped}:${verdict.summary_status}`);
  }
  const again = await review(cfg, { env: env() });
  assert.deepEqual(statuses, ['1:false:ESCALATE_HUMAN', '2:false:ESCALATE_HUMAN', '3:true:ESCALATE_HUMAN']);
  assert.equal(again.report.round.n, 3, 're-reviewing the same diff does not consume a round');
  assert.ok(JSON.parse(readFileSync(join(cfg.root, '.logs/review/rounds.json'), 'utf8')).rounds.length === 3);
});
