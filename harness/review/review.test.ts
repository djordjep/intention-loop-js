// Intention: adr/ADR-002-harness-decoupled-from-app.md | ADR-002
// The local OpenAI-compatible server below exists to test the client protocol and routing.
// It never answers PASS, so no test here can be satisfied by a fabricated approval.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BDR, fixtureRepo, INTENTION_HTML } from '../lib/fixture.ts';
import { REVIEW_VERDICT_SCHEMA, validator } from '../lib/schema.ts';
import type { Span } from '../logger/index.ts';
import { statusCounts } from '../verify/trace-budget.ts';
import { defaultBase, intentSlice, reviewScope, runtimeDigest, runtimeSlice, signatures, useSlice, wiringSlice, type RuntimeSummary } from './context.ts';
import { combine, corroborated, dedupeUpward, review, runtimeEvidence, type Cell } from './index.ts';
import { blockedByGenerator, chatBody, complete, normalizeAnswer, parseAnswer, routing } from './llm.ts';
import { filterCandidates, shortlistCandidates } from './selector.ts';
import { formatStats, parseLedger } from './stats.ts';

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
          : JSON.stringify({ status: 'ESCALATE', findings: [{ severity: 'warning', action: 'ESCALATE_LAYER_0', message: 'intention silent on concurrent retries' }], contract: 'retry returns boolean' });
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
  assert.equal(routing({ ...env(), REVIEW_MODEL: undefined }).configured, true, 'credentials with an unset model select seats instead of refusing');
  assert.equal(routing(env({ REVIEW_MODEL: 'auto' })).configured, true);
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
  assert.equal(chatBody(routing(env()), 'm', msgs, true).max_tokens, 12288);
  assert.equal('max_tokens' in chatBody(routing(env({ REVIEW_MAX_TOKENS: '0' })), 'm', msgs, true), false);
  assert.equal('usage' in chatBody(routing(env()), 'm', msgs, true), false);
  const openRouter = routing(env({ REVIEW_BASE_URL: 'https://openrouter.ai/api/v1' }));
  assert.deepEqual(chatBody(openRouter, 'm', msgs, true).usage, { include: true });
  assert.deepEqual(chatBody(openRouter, 'm', msgs, true).reasoning, { max_tokens: 8192 });
  assert.deepEqual(
    chatBody(routing(env({ REVIEW_BASE_URL: 'https://openrouter.ai/api/v1', REVIEW_MAX_TOKENS: '10000' })), 'm', msgs, true).reasoning,
    { max_tokens: 7000 },
  );
  assert.deepEqual(
    chatBody(routing(env({ REVIEW_BASE_URL: 'https://openrouter.ai/api/v1', REVIEW_REASONING_EFFORT: 'low', REVIEW_REASONING_MAX_TOKENS: '4096' })), 'm', msgs, true).reasoning,
    { effort: 'low', max_tokens: 4096 },
  );
  assert.deepEqual(chatBody(routing(env({ REVIEW_REASONING_EFFORT: 'high' })), 'm', msgs, true).reasoning, { effort: 'high' });
});

test('an empty length-capped reply names reasoning exhaustion', async () => {
  const api = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ finish_reason: 'length', message: {} }],
      usage: { prompt_tokens: 1, completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } },
    }));
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  try {
    const port = (api.address() as { port: number }).port;
    const got = await complete(
      routing(env({ REVIEW_BASE_URL: `http://127.0.0.1:${port}`, REVIEW_API_KEY: 'k' })),
      'm',
      [{ role: 'user', content: 'x' }],
    );
    assert.equal(got.content, null);
    assert.equal(got.error, 'reasoning exhausted max_tokens before emitting JSON');
  } finally {
    api.close();
  }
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

test('a JSDoc line between union arms does not end the type alias', () => {
  const src = [
    'export type Decision =',
    "  | { kind: 'succeeded' }",
    "  | { kind: 'abandoned'; reason: string }",
    '  /** lookupFirst: the outcome is unknown, so the next holder must GET /charges before any new POST. */',
    "  | { kind: 'retry'; delayMs: number; lookupFirst: boolean }",
    "  | { kind: 'reconcile'; delayMs: number };",
    'export const MAX_ATTEMPTS = 3;',
  ].join('\n');
  const sig = signatures(src);
  for (const arm of ['succeeded', 'abandoned', 'retry', 'reconcile']) assert.match(sig, new RegExp(arm), arm);
  assert.match(sig, /export const MAX_ATTEMPTS/);
});

test('a note-only ESCALATE is recorded as PASS and a warning ESCALATE is kept', () => {
  const noted = normalizeAnswer({
    status: 'ESCALATE', findings: [{ severity: 'note', action: 'ESCALATE_LAYER_0', message: 'callee hidden' }], contract: 'delegates',
  });
  assert.equal(noted.status, 'PASS');
  assert.equal(noted.findings[0]?.message, 'callee hidden');
  assert.equal(noted.contract, 'delegates');
  const empty = normalizeAnswer({ status: 'ESCALATE', findings: [], contract: '' });
  assert.equal(empty.status, 'PASS');
  const warned = normalizeAnswer({
    status: 'ESCALATE', findings: [{ severity: 'warning', action: 'ESCALATE_LAYER_0', message: 'undecided hazard' }], contract: '',
  });
  assert.equal(warned.status, 'ESCALATE');
  const local = normalizeAnswer({
    status: 'ESCALATE', findings: [{ severity: 'warning', action: 'CONFORM_LOCALLY', message: 'await the drain' }], contract: '',
  });
  assert.equal(local.status, 'PASS');
  assert.equal(local.findings[0]?.action, 'CONFORM_LOCALLY');
  assert.equal(local.findings[0]?.message, 'await the drain');
});

test('combine keeps a local warning when a sibling leaf escalates', () => {
  const cell = combine(2, 'correctness', [
    { answer: { status: 'ESCALATE', findings: [{ severity: 'warning', action: 'CONFORM_LOCALLY', message: 'await the drain' }], contract: '' }, leaf: 'app/main.ts', model: 'leaf' },
    { answer: { status: 'ESCALATE', findings: [{ severity: 'warning', action: 'ESCALATE_LAYER_0', message: 'cutover undecided' }], contract: '' }, leaf: 'app/worker.ts', model: 'leaf' },
  ]);
  assert.equal(cell.status, 'ESCALATE');
  assert.equal(cell.findings.find((f) => f.file === 'app/main.ts')?.action, 'CONFORM_LOCALLY');
  assert.equal(cell.findings.find((f) => f.file === 'app/worker.ts')?.action, 'ESCALATE_LAYER_0');
});

test('Layer 3 and Layer 5 slices carry settled non-goals and constraints', () => {
  const cfg = fixtureRepo({
    'intention/003-jobs.md': '# Jobs\n\n## Goals\n\nShip leases.\n\n## Non-Goals\n\n- no kill switch\n\n## Constraints\n\n- stop 002 before 003\n\n## Journeys\n\n### J1 one charge\n\nThe operator retries.\n',
    'src/pay.ts': 'export function pay(): void {}\n',
    'README.md': 'readme\n',
  });
  const scope = { base: null, head: 'h', changed: ['intention/003-jobs.md', 'src/pay.ts'], added: 1, removed: 0, fingerprint: 'f' };
  const wiring = wiringSlice(cfg, scope, new Map(), false);
  assert.match(wiring, /no kill switch/);
  assert.match(wiring, /stop 002 before 003/);
  assert.doesNotMatch(wiring, /Ship leases/);
  const summary: RuntimeSummary = {
    status: 'PASS', finished_at: '', partial: false, runtime_mode: 'x', browser: null,
    active_catalogs: [], journeys: [], uncovered_journeys: [], scenarios: [],
  };
  assert.match(runtimeSlice(cfg, summary, '', false, '', scope), /no kill switch/);
  assert.match(useSlice(cfg, [], null, '', false), /no kill switch/);
});

test('GENERATOR_FAMILY blocks a vendor discovered from the catalog and refuses a pinned seat', () => {
  const catalog = [
    { id: 'anthropic/claude-opus-4.6' },
    { id: 'anthropic/other-model' },
    { id: 'openai/gpt-5.4' },
  ];
  assert.equal(blockedByGenerator('anthropic/claude-opus-4.6', 'claude', catalog), true);
  assert.equal(blockedByGenerator('anthropic/other-model', 'claude', catalog), true);
  assert.equal(blockedByGenerator('openai/gpt-5.4', 'claude', catalog), false);
  const env = { REVIEW_BASE_URL: 'http://127.0.0.1:9', REVIEW_API_KEY: 'k', GENERATOR_FAMILY: 'anthropic' };
  assert.match(routing({ ...env, REVIEW_MODEL: 'anthropic/claude-opus-4.6' }).reason ?? '', /refused: GENERATOR_FAMILY \(anthropic\) blocks REVIEW_MODEL \(anthropic\/claude-opus-4\.6\)/);
  assert.match(routing({ ...env, REVIEW_MODEL: 'anthropic/claude-sonnet-4.6' }).reason ?? '', /refused: GENERATOR_FAMILY \(anthropic\) blocks REVIEW_MODEL/);
  assert.equal(routing({ ...env, REVIEW_MODEL: 'openai/gpt-5.4' }).configured, true);
});

test('auto selection drops roleplay and :free models when 128k models exist', () => {
  const models = [
    { id: 'aion-labs/aion-rp-llama-3.1-8b', context_length: 32768, pricing: { completion: '0.001' } },
    { id: 'foo/bar:free', context_length: 128000, pricing: { completion: '0' } },
    { id: 'moonshotai/kimi-fast', context_length: 128000, pricing: { completion: '0.0001' } },
    { id: 'moonshotai/kimi-general', context_length: 128000, pricing: { completion: '0.001' } },
    { id: 'minimax/deep-secure', context_length: 200000, pricing: { completion: '0.005' } },
    { id: 'local/mid', context_length: 40000, pricing: { completion: '0.002' } },
  ];
  const ids = filterCandidates(models, null).map((m) => m.id);
  assert.deepEqual(ids, ['moonshotai/kimi-fast', 'moonshotai/kimi-general', 'minimax/deep-secure']);
  const many = Array.from({ length: 90 }, (_, i) => ({ id: `v/m${i}`, context_length: 128000, pricing: { completion: String(i) } }));
  assert.equal(shortlistCandidates(many).length, 80);
  const priced = [
    { id: 'openai/gpt-5-nano', context_length: 128000, pricing: { completion: '20' }, supported_parameters: ['response_format'] },
    { id: 'vendor/model-8b', context_length: 128000, pricing: { completion: '20' }, supported_parameters: ['response_format'] },
    { id: 'vendor/model-lite', context_length: 128000, pricing: { completion: '20' }, supported_parameters: ['response_format'] },
    ...[1, 2, 3, 4, 10, 11, 12, 13].map((p) => ({
      id: `vendor/flagship-${p}`, context_length: 200000, pricing: { completion: String(p) }, supported_parameters: ['response_format'],
    })),
  ];
  const kept = filterCandidates(priced, null).map((m) => m.id);
  assert.ok(!kept.some((id) => /nano|8b|lite/.test(id)));
  assert.deepEqual(kept, ['vendor/flagship-10', 'vendor/flagship-11', 'vendor/flagship-12', 'vendor/flagship-13']);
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

test('BDR-013: verdict carries review_run_id, runtime_run_id and diff_fingerprint; report cells repeat the join keys', async () => {
  const cfg = fixtureRepo(FILES);
  const { verdict, report } = await review(cfg, { env: {} });
  assert.match(verdict.review_run_id, /^review_/);
  assert.equal(verdict.runtime_run_id, null, 'no runtime evidence, nothing to join');
  assert.equal(verdict.diff_fingerprint, report.scope.fingerprint);
  assert.ok(report.cells.every((c) => c.review_run_id === verdict.review_run_id && c.diff_fingerprint === verdict.diff_fingerprint));
  const again = await review(cfg, { env: {} });
  assert.notEqual(again.verdict.review_run_id, verdict.review_run_id, 'each review execution is its own run');
  assert.equal(again.verdict.diff_fingerprint, verdict.diff_fingerprint, 'same diff, same fingerprint');
});

test('BDR-013: runtime evidence captured at another commit is not joined to this review', () => {
  const cfg = fixtureRepo(FILES);
  mkdirSync(join(cfg.root, '.logs/verify'), { recursive: true });
  writeFileSync(join(cfg.root, '.logs/verify/runtime.json'), JSON.stringify({ run_id: 'run_x', commit: 'abc123', status: 'PASS', partial: false, scenarios: [] }));
  assert.equal(runtimeEvidence(cfg, 'abc123').usable, true);
  const stale = runtimeEvidence(cfg, 'def456');
  assert.equal(stale.usable, false);
  assert.match(stale.reason ?? '', /from abc123, reviewing def456/);
});

const cellOf = (layer: Cell['layer'], lens: Cell['lens'], findings: Cell['findings']): Cell =>
  ({ layer, lens, model: 'm', status: findings.some((f) => f.severity === 'blocker') ? 'FAIL' : 'PASS', findings });
const B = (message: string, file?: string, line?: number): Cell['findings'][number] => ({ severity: 'blocker', action: 'CONFORM_LOCALLY', message, file, line });

test('BDR-014: an upward restatement is counted once, in its originating (layer, file/symbol) cell', () => {
  const origin = B('recordOutcome writes status without fencing on lease_epoch; a stale holder can overwrite', 'app/worker.ts', 42);
  const cells = [
    cellOf(3, 'correctness', [origin]),
    cellOf(4, 'correctness', [B('`recordOutcome` is not fenced by lease epoch so a paused worker overwrites the new holder', 'app/worker.ts')]),
    cellOf(0, 'correctness', [B('Stale holder can overwrite the outcome: recordOutcome lacks lease_epoch fencing (violates J1)')]),
    cellOf(4, 'security', [B('login limiter resets on restart, brute force window reopens', 'app/auth.ts', 10)]),
  ];
  const { cells: out, echoes } = dedupeUpward(cells);
  const get = (l: number, lens: string) => out.find((c) => c.layer === l && c.lens === lens)!;
  assert.deepEqual(get(3, 'correctness').findings, [origin], 'origin keeps the blocker');
  assert.equal(get(4, 'correctness').status, 'FAIL', 'the reviewer said FAIL; dedupe never manufactures a PASS');
  assert.equal(get(0, 'correctness').status, 'FAIL');
  assert.ok(get(0, 'correctness').findings.every((f) => f.severity === 'note'));
  assert.ok(get(4, 'correctness').findings.every((f) => f.severity === 'note' && /restates L3\/correctness/.test(f.message)));
  assert.equal(get(4, 'security').status, 'FAIL', 'an unrelated higher-layer defect is untouched');
  assert.deepEqual(echoes, [{ origin: 'L3/correctness', message: origin.message, file: 'app/worker.ts', line: 42, echoed_by: ['L4/correctness', 'L0/correctness'] }]);
  assert.equal(out.flatMap((c) => c.findings).filter((f) => f.severity === 'blocker').length, 2);
});

test('BDR-014: the same symbol gap cited at another path still counts once', () => {
  const origin = B('jobs table is missing lease_owner, lease_epoch, claims, lookups, intention_ref and run_id, and login_failures is undefined', 'app/schema.sql', 36);
  const { cells: out, echoes } = dedupeUpward([
    cellOf(3, 'correctness', [origin]),
    cellOf(5, 'correctness', [B('jobs table missing lease_owner, lease_epoch, claims, lookups, intention_ref and run_id; login_failures undefined on a fresh database', 'app/migrations/001-job-leases-run-context.sql', 1)]),
    cellOf(5, 'security', [B('session expiry is not checked on the payments list route', 'app/server.ts', 80)]),
  ]);
  const higher = out.find((c) => c.layer === 5 && c.lens === 'correctness')!;
  assert.ok(higher.findings.every((f) => f.severity === 'note' && /restates L3\/correctness/.test(f.message)));
  assert.equal(out.find((c) => c.layer === 5 && c.lens === 'security')!.status, 'FAIL');
  assert.deepEqual(echoes.map((e) => e.echoed_by), [['L5/correctness']]);
});

test('BDR-014: same-layer findings from different lenses stay separate and are reported as corroboration', () => {
  const cells = [
    cellOf(2, 'correctness', [B('retry UPDATE has no status guard; two clicks enqueue twice', 'src/payments.ts', 4)]),
    cellOf(2, 'security', [B('retry UPDATE lacks a status guard: double submit enqueues twice', 'src/payments.ts', 4)]),
  ];
  const { cells: out, echoes } = dedupeUpward(cells);
  assert.equal(echoes.length, 0);
  assert.ok(out.every((c) => c.status === 'FAIL'));
  assert.deepEqual(corroborated(out), [{ at: 'src/payments.ts:4', layer: 2, lenses: ['correctness', 'security'] }]);
  const cross = dedupeUpward([cellOf(2, 'correctness', [B('x guard missing', 'src/a.ts', 4)]), cellOf(3, 'security', [B('y unrelated auth gap', 'src/a.ts', 90)])]);
  assert.deepEqual(corroborated(cross.cells), [], 'different layers are not corroboration');
});

const blockerBody = JSON.stringify({
  status: 'FAIL',
  findings: [{ severity: 'blocker', action: 'CONFORM_LOCALLY', file: 'src/pay.ts', line: 4, message: 'lease_epoch fence missing on recordOutcome' }],
  contract: 'fence writes',
});
const passBody = JSON.stringify({ status: 'PASS', findings: [], contract: 'ok' });
const usageOf = (cost: number) => ({
  prompt_tokens: 20, completion_tokens: 8, cost,
  prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 1 },
});
const chatJson = (content: string, cost = 0.02): string => JSON.stringify({ choices: [{ message: { content } }], usage: usageOf(cost) });

async function localApi(on: (req: import('node:http').IncomingMessage, body: string, res: import('node:http').ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const api = createServer((req, res) => {
    if (req.method === 'GET') { on(req, '', res); return; }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => on(req, body, res));
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(api.address() as { port: number }).port}/v1`, close: () => new Promise((resolve) => api.close(() => resolve())) };
}

test('BDR-012: a dirty tree on the integration branch reviews HEAD, not HEAD~1', () => {
  const prev = process.env.REVIEW_BASE;
  delete process.env.REVIEW_BASE;
  const root = mkdtempSync(join(tmpdir(), 'review-base-'));
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' };
  const git = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: gitEnv });
    assert.equal(res.status, 0, `${args.join(' ')} ${res.stderr}`);
  };
  try {
    git(['init', '-b', 'main']);
    writeFileSync(join(root, 'a.txt'), 'a\n');
    git(['add', 'a.txt']);
    git(['commit', '-m', 'a']);
    writeFileSync(join(root, 'a.txt'), 'b\n');
    git(['add', 'a.txt']);
    git(['commit', '-m', 'b']);
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
    assert.equal(defaultBase(root), 'HEAD~1', 'clean integration branch keeps the previous-commit fallback');
    writeFileSync(join(root, 'dirty.txt'), 'wip\n');
    assert.equal(defaultBase(root), head, 'uncommitted work on the branch point is the whole review');
    git(['checkout', '-b', 'feature']);
    writeFileSync(join(root, 'a.txt'), 'c\n');
    git(['add', 'a.txt']);
    git(['commit', '-m', 'c']);
    writeFileSync(join(root, 'dirty.txt'), 'still\n');
    assert.equal(defaultBase(root), head, 'a feature branch still diffs from the integration merge-base');
  } finally {
    if (prev === undefined) delete process.env.REVIEW_BASE;
    else process.env.REVIEW_BASE = prev;
  }
});

test('BDR-015: usage rolls up, ledger keeps originating blockers, and review:stats ranks the box', async () => {
  let hits = 0;
  const api = await localApi((_req, _body, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' }).end(chatJson(blockerBody, 0.02));
  });
  try {
    const cfg = fixtureRepo({ 'README.md': 'hello\n' });
    const { verdict } = await review(cfg, { env: { ...env(), REVIEW_BASE_URL: api.url, REVIEW_SECURITY_MODEL: 'reviewer-b' } });
    for (const s of schemas) assert.deepEqual(validator(s)(verdict), [], s);
    assert.equal(hits, 2);
    assert.equal(verdict.usage?.prompt_tokens, 40);
    assert.equal(verdict.usage?.completion_tokens, 16);
    assert.equal(verdict.usage?.cached_tokens, 6);
    assert.equal(verdict.usage?.reasoning_tokens, 2);
    assert.equal(verdict.usage?.cost_usd, 0.04);
    const seat = (layer: number) => verdict.cells.find((c) => c.layer === layer && c.lens === 'correctness' && c.model === 'reviewer-b');
    const l3 = seat(3);
    const l5 = seat(5);
    assert.equal(l3?.usage?.prompt_tokens, 20);
    assert.equal(l3?.status, 'FAIL');
    assert.ok(l5?.findings.every((f) => f.severity === 'note' && f.message.startsWith('restates L3/')));
    const ledgerPath = join(cfg.root, '.logs/review/ledger.jsonl');
    const rows = parseLedger(readFileSync(ledgerPath, 'utf8'));
    assert.equal(rows.find((r) => r.layer === 3 && r.lens === 'correctness')?.origin_blockers, 1);
    assert.equal(rows.find((r) => r.layer === 5 && r.lens === 'correctness')?.origin_blockers, 0);
    assert.equal(rows.find((r) => r.layer === 5 && r.lens === 'correctness')?.echoed_restatements, 1);
    assert.equal(rows.filter((r) => r.reviewer_model.startsWith('deterministic')).length, 0);
    const text = formatStats(readFileSync(ledgerPath, 'utf8'));
    assert.match(text, /L3\/correctness .*blockers=1/);
    const cli = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'stats.ts'), '--file', ledgerPath], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /L3\/correctness/);
    assert.match(cli.stdout, /originating blockers/);
  } finally {
    await api.close();
  }
});

test('BDR-015: a 403 is not checkpointed; the rerun resumes the finished cell and retries the failed one', async () => {
  let phase = 1;
  let hits = 0;
  const seen: string[] = [];
  const api = await localApi((_req, body, res) => {
    hits++;
    const parsed = JSON.parse(body) as { messages: Array<{ content: string }> };
    const system = parsed.messages[0]?.content ?? '';
    const layer = /Layer (\d)/.exec(system)?.[1] ?? '?';
    seen.push(`${phase}:${layer}`);
    if (phase === 1 && hits === 1) { res.writeHead(200).end(chatJson(passBody)); return; }
    if (phase === 1) { res.writeHead(403).end('{"error":{"message":"limit"}}'); return; }
    res.writeHead(200).end(chatJson(passBody));
  });
  try {
    const cfg = fixtureRepo({ 'README.md': 'hello\n' });
    const reviewEnv = { ...env(), REVIEW_BASE_URL: api.url, REVIEW_SECURITY_MODEL: 'reviewer-b' };
    const first = await review(cfg, { env: reviewEnv });
    assert.equal(first.verdict.summary_status, 'PARTIAL_UNVERIFIED');
    assert.deepEqual(seen, ['1:3', '1:5']);
    const ledgerPath = join(cfg.root, '.logs/review/ledger.jsonl');
    const before = readFileSync(ledgerPath, 'utf8');
    phase = 2;
    hits = 0;
    seen.length = 0;
    const second = await review(cfg, { env: reviewEnv });
    assert.deepEqual(seen, ['2:5'], 'the finished cell makes no second request');
    const seat = (layer: number) => second.verdict.cells.find((c) => c.layer === layer && c.lens === 'correctness' && c.model === 'reviewer-b');
    const l3 = seat(3);
    const l5 = seat(5);
    assert.equal(l3?.usage?.resumed, true);
    assert.equal(l3?.usage?.cost_usd, 0);
    assert.equal(l3?.status, 'PASS');
    assert.equal(l5?.status, 'PASS');
    assert.notEqual(l5?.usage?.resumed, true);
    assert.equal(second.report.checkpointed_usage.length, 1);
    const rows = parseLedger(readFileSync(ledgerPath, 'utf8'));
    assert.equal(rows.filter((r) => r.layer === 3).length, 1, 'resumed cell is not appended again');
    assert.ok(readFileSync(ledgerPath, 'utf8').startsWith(before.trim()), 'ledger is append-only');
    assert.equal(rows.filter((r) => r.layer === 5 && r.status === 'PASS').length, 1);
  } finally {
    await api.close();
  }
});

test('BDR-015: the cost cap skips calls that have not run yet', async () => {
  let hits = 0;
  const api = await localApi((_req, _body, res) => {
    hits++;
    res.writeHead(200).end(chatJson(passBody, 1));
  });
  try {
    const cfg = fixtureRepo({ 'README.md': 'hello\n' });
    const { verdict } = await review(cfg, { env: { ...env(), REVIEW_BASE_URL: api.url, REVIEW_SECURITY_MODEL: 'reviewer-b', REVIEW_MAX_COST_USD: '0.5' } });
    assert.equal(hits, 1);
    const l5 = verdict.cells.find((c) => c.layer === 5 && c.lens === 'correctness' && c.model === 'reviewer-b');
    assert.equal(l5?.status, 'UNVERIFIED');
    assert.match(l5?.findings.map((f) => f.message).join('\n') ?? '', /REVIEW_MAX_COST_USD cap reached/);
  } finally {
    await api.close();
  }
});

test('BDR-015: the selector excludes the generator family, caches for 24h, and --reselect refreshes', async () => {
  const http: string[] = [];
  const models = {
    data: [
      { id: 'anthropic/claude-opus-4-7', context_length: 200000, pricing: { completion: '0.03' }, architecture: { modality: 'text->text' } },
      { id: 'anthropic/claude-sonnet-4', context_length: 200000, pricing: { completion: '0.02' }, architecture: { modality: 'text->text' } },
      { id: 'claude-3-haiku', context_length: 200000, pricing: { completion: '0.001' }, architecture: { modality: 'text->text' } },
      { id: 'openai/text-embedding-3-small', context_length: 8192, pricing: { completion: '0.0001' } },
      { id: 'local/tiny', context_length: 4096, pricing: { completion: '0' }, architecture: { modality: 'text->text' } },
      { id: 'black-forest/flux-schnell', context_length: 100000, pricing: { completion: '0.02' }, architecture: { modality: 'text->image' } },
      { id: 'moonshotai/kimi-fast', name: 'Kimi Fast', context_length: 128000, pricing: { prompt: '0.0001', completion: '0.0001' }, supported_parameters: ['temperature'], description: 'cheap leaf reviewer' },
      { id: 'moonshotai/kimi-general', name: 'Kimi General', context_length: 128000, pricing: { prompt: '0.001', completion: '0.001' }, description: 'general reviewer' },
      { id: 'minimax/deep-secure', name: 'Deep Secure', context_length: 128000, pricing: { prompt: '0.005', completion: '0.005' }, description: 'security reviewer' },
    ],
  };
  const chosen = { leaf_fast: 'moonshotai/kimi-fast', general: 'moonshotai/kimi-general', security_deep: 'minimax/deep-secure' };
  const api = await localApi((req, body, res) => {
    if (req.method === 'GET' && (req.url ?? '').includes('/models')) {
      http.push('GET /models');
      res.writeHead(200).end(JSON.stringify(models));
      return;
    }
    const parsed = JSON.parse(body) as { model: string; max_tokens?: number; messages: Array<{ content: string }> };
    const user = parsed.messages.map((m) => m.content).join('\n');
    if (user.includes('Assign leaf_fast')) {
      http.push(`selector ${parsed.model}`);
      assert.equal(parsed.max_tokens, 1024, 'the selector call reserves 1024 output tokens');
      assert.equal(parsed.model, 'moonshotai/kimi-general', 'selector is the mid-priced candidate');
      assert.doesNotMatch(user, /anthropic\/claude|claude-3-haiku|text-embedding|local\/tiny|flux-schnell/);
      assert.match(user, /moonshotai\/kimi-fast/);
      res.writeHead(200).end(chatJson(JSON.stringify({ ...chosen, rationale: 'price tiers' }), 0.01));
      return;
    }
    http.push(`cell ${parsed.model}`);
    assert.ok(Object.values(chosen).includes(parsed.model), parsed.model);
    res.writeHead(200).end(chatJson(passBody, 0.01));
  });
  try {
    const cfg = fixtureRepo({
      ...FILES,
      'src/db.ts': 'export function ping(): number { return 1 }\n',
    });
    const reviewEnv = {
      REVIEW_BASE_URL: api.url, REVIEW_API_KEY: 'test-key', REVIEW_MODEL: 'auto', GENERATOR_MODEL: 'anthropic/claude-opus-4-7',
    };
    const first = await review(cfg, { env: reviewEnv });
    for (const s of schemas) assert.deepEqual(validator(s)(first.verdict), [], s);
    assert.equal(first.verdict.model_selection?.mode, 'auto');
    assert.equal(first.verdict.model_selection?.cached, false);
    assert.deepEqual(first.verdict.model_selection?.tiers, chosen);
    assert.equal(http.filter((h) => h.startsWith('GET')).length, 1);
    assert.equal(http.filter((h) => h.startsWith('selector')).length, 1);
    assert.ok(http.some((h) => h === 'cell moonshotai/kimi-fast'), 'routine leaf uses leaf_fast');
    assert.ok(http.some((h) => h === 'cell moonshotai/kimi-general'));
    assert.ok(http.some((h) => h === 'cell minimax/deep-secure'));
    const allowed = new Set(Object.values(chosen));
    for (const c of first.verdict.cells) {
      if (/^(deterministic|preflight|none)/.test(c.model)) continue;
      for (const id of c.model.split(',')) assert.ok(allowed.has(id), c.model);
      assert.ok(c.usage && c.usage.prompt_tokens > 0);
    }
    const ledgerPath = join(cfg.root, '.logs/review/ledger.jsonl');
    const afterFirst = parseLedger(readFileSync(ledgerPath, 'utf8'));
    assert.ok(afterFirst.some((r) => r.lens === 'selector' && r.reviewer_model === 'moonshotai/kimi-general'));
    http.length = 0;
    const second = await review(cfg, { env: reviewEnv });
    assert.equal(http.length, 0, 'a fresh plan and finished cells make no network calls');
    assert.equal(second.verdict.model_selection?.cached, true);
    assert.ok(second.verdict.cells.filter((c) => c.usage).every((c) => c.usage?.resumed));
    assert.equal(parseLedger(readFileSync(ledgerPath, 'utf8')).length, afterFirst.length);
    const third = await review(cfg, { env: reviewEnv, reselect: true });
    assert.deepEqual(http, ['GET /models', 'selector moonshotai/kimi-general']);
    assert.equal(third.verdict.model_selection?.cached, false);
    assert.deepEqual(third.verdict.model_selection?.tiers, chosen);
    assert.equal(parseLedger(readFileSync(ledgerPath, 'utf8')).filter((r) => r.lens === 'selector').length, 2);
  } finally {
    await api.close();
  }
});
