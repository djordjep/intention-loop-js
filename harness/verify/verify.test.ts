// Intention: adr/ADR-002-harness-decoupled-from-app.md | ADR-002 | Bug: INC-001 (open-jobs-per-entity budget)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { walk, readText } from '../lib/files.ts';
import { fixtureRepo, INTENTION_HTML } from '../lib/fixture.ts';
import { parseIntention } from '../lib/intention.ts';
import type { Span } from '../logger/index.ts';
import { applyBaseline, freezeBase, frozenViolations, runLayer1 } from './layer1.ts';
import { checkBoundaries, checkCss, checkProvenance, checkSecrets, importSpecifiers } from './layer1-rules.ts';
import { fillSlots } from './runtime.ts';
import { checkBudgets } from './trace-budget.ts';
import { BASE_CONFIG } from '../lib/fixture.ts';

const HARNESS_ROOT = join(import.meta.dirname, '..');

test('this harness/ has zero imports outside itself (copy-portable, ADR-002)', () => {
  const offenders: string[] = [];
  for (const f of walk(HARNESS_ROOT).filter((x) => /\.(ts|js)$/.test(x))) {
    for (const { spec } of importSpecifiers(readText(HARNESS_ROOT, f))) {
      if (!spec.startsWith('.')) continue;
      const depth = f.split('/').length - 1;
      const ups = spec.split('/').filter((p) => p === '..').length;
      if (ups > depth) offenders.push(`harness/${f} -> ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('vendored schemas are byte-identical to intention-loop/porting (when the spec repo is checked out beside this one)', (t) => {
  const upstream = join(HARNESS_ROOT, '..', '..', 'intention-loop', 'porting');
  if (!existsSync(upstream)) { t.skip('intention-loop spec repo not present'); return; }
  for (const f of ['trace-span.schema.json', 'review-verdict.schema.json']) {
    assert.equal(readFileSync(join(HARNESS_ROOT, 'schemas', f), 'utf8'), readFileSync(join(upstream, f), 'utf8'), f);
  }
});

test('boundary rule catches static, dynamic, re-export and require imports across the line', () => {
  const rules = [{ from: 'harness/**', disallow: ['app/**'], reason: 'portable' }];
  const src = [
    "import { a } from '../app/a.ts';",
    "export { b } from '../../app/b.ts';",
    "const c = await import('../app/c.ts');",
    "const d = require('../app/d.js');",
    "import '../app/side-effect.ts';",
    "import { ok } from './lib/ok.ts';",
    "import { app } from '../harness-app/x.ts';",
  ].join('\n');
  const v = checkBoundaries('harness/x.ts', src, rules);
  assert.deepEqual(v.map((x) => x.line), [1, 3, 4, 5]);
  assert.equal(checkBoundaries('harness/deep/y.ts', "export { b } from '../../app/b.ts';", rules).length, 1);
  assert.equal(checkBoundaries('app/x.ts', "import '../harness/logger/index.ts';", rules).length, 0, 'app -> harness protocol is allowed');
});

test('adaptive CSS rule: raw colors only inside tokens, no magic viewport offsets, logical properties', () => {
  const css = [
    ':root { --brand: #0a5; }',
    '  --ink: rgb(0 0 0);',
    '.a { color: #fff; }',
    '.b { block-size: calc(100vh - 73px); }',
    '.c { margin-left: 4px; }',
    '.d { color: var(--brand); block-size: 100dvh; margin-inline-start: 4px; }',
    '/* .e { color: #000 } */',
  ].join('\n');
  assert.deepEqual(checkCss('x.css', css).map((v) => `${v.line}:${v.rule}`), ['1:css-raw-color', '3:css-raw-color', '4:css-magic-viewport-offset', '4:css-legacy-vh', '5:css-physical-property']);
  const html = '<p>x</p>\n<style>\n.a { color: #123456; }\n</style>\n<p style="color:red">inline ok</p>';
  assert.deepEqual(checkCss('x.html', html).map((v) => v.line), [3]);
});

test('secret scan and provenance header rules', () => {
  assert.equal(checkSecrets('x.ts', `const k = "sk-proj-${'a'.repeat(30)}";`).length, 1);
  assert.equal(checkSecrets('x.ts', 'const password = process.env.PASSWORD;').length, 0);
  assert.equal(checkProvenance('t.ts', '// Intention: intention/001-x.html#J1 | BDR-001\nimport x').length, 0);
  assert.equal(checkProvenance('t.ts', 'import x').length, 1);
});

test('brownfield baseline: quarantined debt holds, grows -> fail, touched file -> quarantine lifted, shrink -> ratchet', () => {
  const v = (file: string, n: number) => Array.from({ length: n }, (_, i) => ({ rule: 'css-raw-color', file, line: i + 1, message: 'raw' }));
  const baseline = { quarantine: [{ file: 'legacy.css', rule: 'css-raw-color', count: 3, reason: 'legacy print sheet' }] };
  assert.equal(applyBaseline(v('legacy.css', 3), baseline, new Set()).failures.length, 0);
  assert.equal(applyBaseline(v('legacy.css', 4), baseline, new Set()).failures.length, 4);
  assert.match(applyBaseline(v('legacy.css', 2), baseline, new Set(['legacy.css'])).failures[0]?.message ?? '', /quarantine lifted/);
  const r = applyBaseline(v('legacy.css', 1), baseline, null);
  assert.deepEqual(r.stale.map((s) => [s.count, s.current]), [[3, 1]]);
  assert.equal(applyBaseline(v('new.css', 1), baseline, null).failures.length, 1, 'new files are never covered by the baseline');
});

test('runLayer1 on a fixture repo: boundary + eval + secret fail; legacy CSS quarantined', async () => {
  const cfg = fixtureRepo({
    // Assembled at runtime so this repo's own no-eval gate does not flag the fixture text.
    'src/a.ts': `export const a = ${'ev'}${'al'}("1");\n`,
    'src/legacy.css': '.x { color: #fff; }\n',
    'harness/h.ts': "import { a } from '../src/a.ts';\nexport const h = a;\n",
    'harness/k.ts': `export const key = "sk-${'b'.repeat(30)}";\n`,
    'layer1-baseline.json': JSON.stringify({ quarantine: [{ file: 'src/legacy.css', rule: 'css-raw-color', count: 1, reason: 'legacy' }] }),
  });
  const r = await runLayer1(cfg);
  assert.equal(r.status, 'FAIL');
  assert.deepEqual(r.failures.map((f) => f.rule).sort(), ['import-boundary', 'no-eval', 'secret']);
  assert.equal(r.quarantined.length, 1);
  assert.equal(r.checks.find((c) => c.id === 'typecheck')?.status, 'SKIPPED');
});

test('secret scan skips a gitignored local .env but still fails a force-added tracked secret', async (t) => {
  if (spawnSync('git', ['--version']).status !== 0) { t.skip('git not installed'); return; }
  const key = `sk-or-v1-${'c'.repeat(40)}`;
  const cfg = fixtureRepo({ '.gitignore': '.env*\n!.env.example\n', '.env': `REVIEW_API_KEY=${key}\n`, 'src/ok.ts': 'export const ok = 1;\n' });
  const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: cfg.root, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('add', '-A');
  g('commit', '-q', '-m', 'init');
  const secretIds = async () => (await runLayer1(cfg)).failures.filter((f) => f.rule === 'secret').map((f) => f.file);
  assert.deepEqual(await secretIds(), [], 'the developer\'s own gitignored .env is not a leak');

  writeFileSync(join(cfg.root, '.env.local'), `REVIEW_API_KEY=${key}\n`);
  assert.equal(g('add', '-f', '.env.local').status, 0);
  assert.deepEqual(await secretIds(), ['.env.local'], 'force-added files are tracked, so ignore rules no longer apply');
});

test('freeze on merge: pages already on main are immutable, pages new on the branch stay editable', (t) => {
  const cfg = fixtureRepo({ 'intention/001-pay.html': INTENTION_HTML, 'intention/index.html': '<ul></ul>' });
  const g = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: cfg.root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  if (spawnSync('git', ['--version']).status !== 0) { t.skip('git not installed'); return; }
  g('init', '-q', '-b', 'main');
  g('add', '-A');
  g('commit', '-q', '-m', 'merge 001');
  g('switch', '-q', '-c', 'feature/003');
  const base = freezeBase(cfg.root);
  assert.equal(base?.ref, 'main');

  writeFileSync(join(cfg.root, 'intention/003-bulk.md'), '# 003\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'draft 003');
  writeFileSync(join(cfg.root, 'intention/003-bulk.md'), '# 003 amended after review escalation\n');
  writeFileSync(join(cfg.root, 'intention/index.html'), '<ul><li>003</li></ul>');
  assert.deepEqual(frozenViolations(cfg.root, 'intention', base!), [], 'the PR may amend its own page and the index');

  writeFileSync(join(cfg.root, 'intention/001-pay.html'), INTENTION_HTML.replace('No refunds.', 'Refunds too.'));
  g('mv', 'intention/003-bulk.md', 'intention/003-bulk-retry.md');
  const v = frozenViolations(cfg.root, 'intention', base!);
  assert.deepEqual(v.map((x) => x.file), ['intention/001-pay.html']);
  assert.match(v[0]?.message ?? '', /modified.*frozen since main/);
});

test('a quarantined file touched in a committed branch change stays un-quarantined (diff vs merge-base, not HEAD)', async (t) => {
  if (spawnSync('git', ['--version']).status !== 0) { t.skip('git not installed'); return; }
  const cfg = fixtureRepo({
    'src/legacy.css': '.x { color: #fff; }\n',
    'layer1-baseline.json': JSON.stringify({ quarantine: [{ file: 'src/legacy.css', rule: 'css-raw-color', count: 1, reason: 'legacy' }] }),
  });
  const g = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: cfg.root, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  g('init', '-q', '-b', 'main');
  g('add', '-A');
  g('commit', '-q', '-m', 'legacy');
  const saved = process.env.LAYER1_BASE;
  delete process.env.LAYER1_BASE;
  try {
    assert.equal((await runLayer1(cfg)).status, 'PASS', 'untouched legacy debt is quarantined');
    g('switch', '-q', '-c', 'feature/print');
    writeFileSync(join(cfg.root, 'src/legacy.css'), '.x { color: #fff; }\n.y { padding: 1rem; }\n');
    assert.match((await runLayer1(cfg)).failures[0]?.message ?? '', /quarantine lifted/, 'uncommitted edit');
    g('commit', '-q', '-am', 'touch legacy print sheet');
    const r = await runLayer1(cfg);
    assert.equal(r.status, 'FAIL');
    assert.match(r.failures[0]?.message ?? '', /quarantine lifted/, 'committed edit on the branch');
    assert.deepEqual(r.touched, ['src/legacy.css']);
  } finally {
    if (saved !== undefined) process.env.LAYER1_BASE = saved;
  }
});

const span = (kind: Span['kind'], meta: Record<string, unknown> = {}, extra: Partial<Span> = {}, ts = 0): Span =>
  ({ correlation_id: 'c1', ts: new Date(1_700_000_000_000 + ts).toISOString(), source: 'http', kind, name: kind, meta, ...extra });

test('trace budgets: N+1 burst, concurrent jobs per entity (INC-001), retry bound, 5xx and geometry', () => {
  const b = BASE_CONFIG.runtime.budgets;
  const nPlusOne = [span('request_in', { request_id: 'r1' }, { name: 'GET /api/payments' }), ...Array.from({ length: 9 }, (_, i) => span('sql_query', { request_id: 'r1' }, {}, i))];
  assert.deepEqual(checkBudgets(nPlusOne, b).map((v) => v.rule), ['sql-per-request']);

  const doubleEnqueue = [span('job_enqueue', { entity: 'payment:1' }, {}, 1), span('job_enqueue', { entity: 'payment:1' }, {}, 2)];
  assert.deepEqual(checkBudgets(doubleEnqueue, b).map((v) => v.rule), ['open-jobs-per-entity']);
  const sequential = [span('job_enqueue', { entity: 'payment:1' }, {}, 1), span('job_attempt', { entity: 'payment:1', final: true, attempt: 1 }, {}, 2), span('job_enqueue', { entity: 'payment:1' }, {}, 3)];
  assert.deepEqual(checkBudgets(sequential, b), [], 'a retry after the previous job finished is fine');

  const runaway = [span('job_attempt', { entity: 'payment:2', attempt: 4 })];
  assert.deepEqual(checkBudgets(runaway, b).map((v) => v.rule), ['attempts-per-job']);
  const errors = [span('request_out', {}, { status: 500, name: 'POST /x', duration_ms: 3 }), span('dom_geometry', { overflow_nodes: 2, clipped_nodes: 1, overlapping_targets: 0 }, { source: 'browser' })];
  assert.deepEqual(checkBudgets(errors, b).map((v) => v.rule), ['http-5xx', 'dom-overflow', 'dom-clipped']);
});

test('intention parser reads both formats and reports missing hooks', () => {
  const html = parseIntention('intention/001-pay.html', INTENTION_HTML);
  assert.deepEqual([html.format, html.status, html.journeys.map((j) => j.ref), html.bdr, html.missingHooks], ['html', 'merged', ['intention/001-pay.html#J1'], ['BDR-001'], []]);
  const md = parseIntention('intention/002-w.md', '# 002 Worker\n\n**Status:** draft\n\n## Goals\n\nBounded.\n\n## Non-Goals\n\nx\n\n## Constraints\n\nBDR-002\n\n## Journeys\n\n### J1: Transient outage\n\nRetry then succeed.\n\n### J2: Permanent\n\nGive up.\n');
  assert.deepEqual([md.format, md.status, md.title, md.journeys.map((j) => j.id), md.bdr, md.missingHooks], ['md', 'draft', '002 Worker', ['J1', 'J2'], ['BDR-002'], []]);
  assert.deepEqual(parseIntention('intention/003-x.html', '<section id="goals"></section>').missingHooks, ['#non-goals', '#constraints', '#journeys']);
  assert.deepEqual(parseIntention('intention/004-x.md', '## Goals\n\n## Journeys\n\nnone').missingHooks, ['## Non-Goals', '## Constraints', '### J1: ...']);
});

const runOf = (instance: string, job: Record<string, number>) => ({ run: { run_id: 'r', commit: 'c', process: { role: 'app', instance_id: instance }, job: { id: 7, ...job } } });

test('ADR-004 gates: one holder per lease epoch, no blind retry after an unknown outcome, pre-call attempt count', () => {
  const b = BASE_CONFIG.runtime.budgets;
  const e = { entity: 'payment:7', job_id: 7 };
  const twoHolders = [
    span('job_attempt', { ...e, attempt: 1 }, { source: 'worker', status: 'started', ...runOf('app-a', { lease_epoch: 3 }) }, 1),
    span('job_attempt', { ...e, attempt: 1 }, { source: 'worker', status: 'started', ...runOf('app-b', { lease_epoch: 3 }) }, 2),
  ];
  assert.deepEqual(checkBudgets(twoHolders, b).map((v) => v.rule), ['one-holder-per-lease-epoch']);
  const handedOver = [twoHolders[0] as Span, span('job_attempt', { ...e, attempt: 2 }, { source: 'worker', status: 'started', ...runOf('app-b', { lease_epoch: 4 }) }, 2)];
  assert.deepEqual(checkBudgets(handedOver, b), [], 'a new epoch may have a new holder');

  const post = (ts: number) => span('request_out', e, { source: 'external', name: 'POST /charges', status: 200 }, ts);
  const get = (ts: number) => span('request_out', e, { source: 'external', name: 'GET /charges', status: 200 }, ts);
  const outcome = (status: string, ts: number) => span('job_attempt', { ...e, attempt: 1 }, { source: 'worker', status }, ts);
  const started = (attempt: number, ts: number) => span('job_attempt', { ...e, attempt }, { source: 'worker', status: 'started' }, ts);
  assert.deepEqual(checkBudgets([started(1, 0), post(1), outcome('timeout', 2), started(2, 3), post(4)], b).map((v) => v.rule), ['no-blind-retry-after-timeout']);
  assert.deepEqual(checkBudgets([started(1, 0), outcome('interrupted', 2), started(2, 3)], b).map((v) => v.rule), ['no-blind-retry-after-timeout'], 'interrupted is unknown too');
  assert.deepEqual(checkBudgets([started(1, 0), post(1), outcome('timeout', 2), get(3), started(2, 4), post(5)], b), [], 'lookup first is fine');
  assert.deepEqual(checkBudgets([started(1, 0), post(1), outcome('unavailable', 2), started(2, 3), post(4)], b), [], 'a 503 is a known non-charge');

  const crashes = [1, 2, 3, 4].map((n) => started(n > 3 ? 3 : n, n));
  assert.deepEqual(checkBudgets(crashes, b).map((v) => v.rule), ['attempts-per-job'], 'four pre-call starts exceed 3 even when attempt numbers repeat');
});

test('ADR-008: slots fill per instance; {port} differs while {port2} and {tmp} are shared', () => {
  const shared = { '{port2}': '9002', '{tmp}': '/tmp/x' };
  assert.equal(fillSlots('http://h:{port}/x?{port2}', { ...shared, '{port}': '9001' }), 'http://h:9001/x?9002');
  assert.equal(fillSlots('{tmp}/runtime.db', { ...shared, '{port}': '1' }), '/tmp/x/runtime.db');
  assert.equal(fillSlots('{port}', shared), '{port}', 'unknown slots are left visible, not blanked');
});
