// Intention: intention/002-bounded-retry-worker.md#goals | ADR-001 | Catalog: ops-and-docs/readme-commands
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Scenario } from '../../harness/verify/types.ts';

const scenario: Scenario = {
  id: 'ops-and-docs/readme-commands',
  title: 'Literal README operator commands run, and every documented npm script exists',
  intention_ref: 'catalogs/ops-and-docs/readme-commands',
  async run(ctx) {
    const readme = readFileSync(join(ctx.repoRoot, 'README.md'), 'utf8');
    const pkg = JSON.parse(readFileSync(join(ctx.repoRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };

    const documented = [...new Set([...readme.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1] as string))];
    const missing = documented.filter((s) => !pkg.scripts[s]);
    assert.deepEqual(missing, [], `README mentions npm scripts that do not exist: ${missing.join(', ')}`);

    const block = /<!-- docs-check:start -->\s*```(?:bash|sh)\n([\s\S]*?)```\s*<!-- docs-check:end -->/.exec(readme);
    assert.ok(block, 'README has a docs-check block');
    const commands = (block[1] as string).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    assert.ok(commands.length >= 3, 'docs-check block lists commands');

    const dbPath = join(mkdtempSync(join(tmpdir(), 'readme-check-')), 'readme.db');
    for (const line of commands) {
      const argv = line.split(/\s+/);
      assert.equal(argv[0], 'node', `docs-check runs node commands only: ${line}`);
      const res = spawnSync('node', ['--disable-warning=ExperimentalWarning', ...argv.slice(1)], {
        cwd: ctx.repoRoot, encoding: 'utf8', env: { ...process.env, DB_PATH: dbPath }, timeout: 20_000,
      });
      assert.equal(res.status, 0, `README command failed: ${line}\n${res.stdout}${res.stderr}`);
      ctx.log(`${line} -> ${res.stdout.trim().split('\n').pop()}`);
      if (line.includes('doctor')) assert.match(res.stdout, /doctor: ok/);
    }

    const health = await ctx.api('GET', '/healthz');
    assert.equal(health.status, 200, 'documented health endpoint');
    assert.ok(readme.includes('/healthz'));
  },
};

export default scenario;
