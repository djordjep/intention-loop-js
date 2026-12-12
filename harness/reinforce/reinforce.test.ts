// Intention: adr/ADR-003-atomic-retry-transition.md | BDR-008 | Bug: INC-001 (three-door contract)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BDR, fixtureRepo, INTENTION_HTML } from '../lib/fixture.ts';
import { isolation, reinforce } from './index.ts';

const span = (kind: string, entity: string, ms: number, extra: Record<string, unknown> = {}): string => JSON.stringify({
  correlation_id: 'inc_fixture', ts: new Date(1_700_000_000_000 + ms).toISOString(), source: 'worker', kind, name: `${kind} ${entity}`, meta: { entity, ...extra },
});
const doubleEnqueue = [span('job_enqueue', 'payment:1', 1), span('job_enqueue', 'payment:1', 2)].join('\n') + '\n';
const greenTrace = [span('job_enqueue', 'payment:1', 1), span('job_attempt', 'payment:1', 2, { final: true, attempt: 1 })].join('\n') + '\n';

const incident = (doors: Record<string, unknown>) => JSON.stringify({
  id: 'INC-009', title: 'double charge', intention_ref: 'intention/001-pay.html#J1', trace: 'trace.jsonl', pre_fix_patch: null,
  ledgers: { added: ['BDR-001'], superseded: ['BDR-000'] }, doors,
});
const gate = { kind: 'trace-budget', rule: 'open-jobs-per-entity', budget: 'runtime.budgets.max_open_jobs_per_entity' };

test('door 2 is locked only when the gate flags the escaped trace and the trace was green without it', async () => {
  const cfg = fixtureRepo({
    'BDR.md': BDR, 'intention/001-pay.html': INTENTION_HTML,
    'incidents/INC-009-x/incident.json': incident({ regression_test: null, gate, catalog: null }),
    'incidents/INC-009-x/trace.jsonl': doubleEnqueue,
  });
  const r = await reinforce(cfg, 'incidents/INC-009-x', false);
  assert.ok(r.evidence.every((c) => c.ok), JSON.stringify(r.evidence));
  assert.deepEqual(r.doors.map((d) => d.verdict), ['OPEN', 'LOCKED', 'OPEN']);
  assert.equal(r.status, 'OPEN', 'one door is not enough');
});

test('a gate that does not fire on the captured trace leaves door 2 open', async () => {
  const cfg = fixtureRepo({
    'BDR.md': BDR, 'intention/001-pay.html': INTENTION_HTML,
    'incidents/INC-009-x/incident.json': incident({ regression_test: null, gate, catalog: null }),
    'incidents/INC-009-x/trace.jsonl': greenTrace,
  });
  const r = await reinforce(cfg, 'incidents/INC-009-x', false);
  assert.equal(r.doors[1]?.verdict, 'OPEN');
  assert.match(r.doors[1]?.checks.find((c) => !c.ok)?.detail ?? '', /did not fire/);
});

test('evidence must resolve: schema-valid trace, real intention journey, ledger entries', async () => {
  const cfg = fixtureRepo({
    'BDR.md': BDR.replace('- BDR-000 -> superseded', '- BDR-00X -> superseded'), 'intention/001-pay.html': INTENTION_HTML,
    'incidents/INC-009-x/incident.json': incident({ regression_test: null, gate, catalog: null }).replace('#J1', '#J7'),
    'incidents/INC-009-x/trace.jsonl': '{"correlation_id":"x","kind":"nope"}\n',
  });
  const r = await reinforce(cfg, 'incidents/INC-009-x', false);
  const failed = r.evidence.filter((c) => !c.ok).map((c) => c.name);
  assert.deepEqual(failed, ['captured trace conforms to trace-span.schema.json', 'intention reference resolves', 'ledger supersedes BDR-000']);
});

test('doors 1 and 3 need provenance headers and a catalog under misuse/ or owasp/; full mode without a patch cannot prove door 1', async () => {
  const cfg = fixtureRepo({
    'BDR.md': BDR, 'intention/001-pay.html': INTENTION_HTML,
    'tests/regression/inc-009.test.ts': "import { test } from 'node:test';\ntest('x', () => {});\n",
    'catalogs/ops-and-docs/x.ts': "// Intention: intention/001-pay.html#J1 | BDR-001 | Bug: INC-009\nexport default { id: 'ops-and-docs/x', title: 'x', run: async () => {} };\n",
    'incidents/INC-009-x/incident.json': incident({
      regression_test: { file: 'tests/regression/inc-009.test.ts', command: [process.execPath, '--test', 'tests/regression/inc-009.test.ts'] },
      gate, catalog: { file: 'catalogs/ops-and-docs/x.ts', scenario: 'ops-and-docs/x' },
    }),
    'incidents/INC-009-x/trace.jsonl': doubleEnqueue,
  });
  const r = await reinforce(cfg, 'incidents/INC-009-x', true);
  const d1 = r.doors[0];
  const d3 = r.doors[2];
  assert.equal(d1?.verdict, 'OPEN');
  assert.deepEqual(d1?.checks.filter((c) => !c.ok).map((c) => c.name), ['provenance header', 'fails on pre-fix code']);
  assert.equal(d3?.verdict, 'OPEN');
  assert.ok(d3?.checks.some((c) => c.name.includes('misuse/ or owasp/') && !c.ok));
});

test('BDR-014: door 1 replays its own regression file alone, never a suite glob or a sibling test', () => {
  const file = 'tests/regression/inc-009.test.ts';
  assert.equal(isolation({ file, command: [process.execPath, '--test', file] }).ok, true);
  assert.equal(isolation({ file, command: [process.execPath, '--test', 'tests/**/*.test.ts'] }).ok, false, 'suite glob');
  assert.equal(isolation({ file, command: [process.execPath, '--test', file, 'tests/unit/x.test.ts'] }).ok, false, 'sibling file');
  assert.equal(isolation({ file, command: ['npm', 'test'] }).ok, false, 'whole suite via npm');
  assert.equal(isolation({ file, command: [process.execPath, file] }).ok, false, 'not under the test runner');
});
