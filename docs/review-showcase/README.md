# Layered Review Showcase — Two-Horse OpenRouter Run (Round 1)

This folder preserves a real multi-model **Layer 0–5 × 4-lens** review run captured on commit `52d9f54` before the defects it uncovered were fixed. Because `.logs/review/` is gitignored and overwritten on each run, these snapshots stay in the repository as an inspectable exhibit alongside [`incidents/INC-001-double-retry/`](../../incidents/INC-001-double-retry/README.md).

## Why this run is worth studying

Before this OpenRouter run executed, commit `52d9f54` already had:

- **53 / 53** passing unit, regression, and harness self-tests (`npm test`)
- **15 / 15** passing headless Chromium + CDP journeys and misuse/OWASP/ops catalogs (`npm run verify:runtime`)
- **3 / 3** locked `INC-001` reinforcement doors (`npm run reinforce`)
- **0** trace-budget violations across 1,675 schema-valid trace spans
- **1** completed full-repository manual/agent review pass

Then the **Two-Horse** layered reviewer ran across the whole repository (`--base 4b825dc642cb6eb9a060e54bf8d69288fbee4904`, 27 cells, 40 Parnas-isolated prompt slices):

- **Generator seat:** `anthropic/claude-opus-4-6` (cross-prefix self-review refusal verified first with `GENERATOR_MODEL=kimi-k3.1-pro` → exit code `2`, zero network calls)
- **Default reviewer seat (`correctness`, `history`, `reversibility`):** `moonshotai/kimi-k3.1-pro` (33 / 33 schema-valid JSON replies, 6.4 s–108.1 s)
- **Security reviewer seat (`security` lens):** `minimax/minimax-m4` (deep-reasoning CoT model, 91.6 s–273.4 s)

## What Parnas isolation caught that full-repo context missed

When `moonshotai/kimi-k3.1-pro` reviewed [`prompts/L2-correctness-app_auth.ts.md`](prompts/L2-correctness-app_auth.ts.md) — seeing **only** `app/auth.ts` and `tests/unit/auth.test.ts`, with no surrounding architecture prose or neighbouring modules — it found a genuine authentication bypass:

- **`app/auth.ts:16` (`[BLOCKER]`):** `verifyPassword('anything', 'scrypt$salt$zz')` returns `true`. `Buffer.from('zz', 'hex')` decodes to a 0-byte buffer, `scryptSync(password, salt, 0)` derives a 0-byte key, and `timingSafeEqual(empty, empty)` returns `true`. Short hex digests also weaken the key comparison length, and extra `$` segments are ignored.

Across the remaining isolated Layer-2 and Layer-3 slices, the independent models also caught:

- **`app/validation.ts:9,56` (`[BLOCKER]`):** `parseLogin({ email: '   ', password: '' })` returns `ok: true` with empty credentials (and had zero unit tests), while `INVISIBLE` omitted Unicode bidi isolate controls `U+2066–U+2069` (`LRI`, `RLI`, `FSI`, `PDI`), allowing `parseCustomer('\u2066Acme\u2069')` past `BDR-004`.
- **`app/payments.ts:51` (`[BLOCKER]`):** `if (idempotencyKey)` used truthiness on `string | null`; passing `""` skipped the replay `SELECT` and inserted `""`, throwing an unhandled SQLite `UNIQUE(tenant_id, idempotency_key)` error on replay.
- **`app/acquirer.ts:34–53` (`[BLOCKER]` — independent multi-model convergence):** both `kimi-k3.1-pro` (`L2 correctness`) and `minimax-m4` (`L3 security`) flagged `POST /charges`: `JSON.parse('null')` throws an unhandled `TypeError` inside an async HTTP listener, request body buffering has no byte limit, and concurrent slow (`..05`, 5 s) retries race past `byKey.get(key)`.
- **`app/cli.ts:10,22` (`[BLOCKER]`):** `openDb()` ran `schema.sql` before validating the CLI subcommand, and `doctor` unconditionally queried `SELECT COUNT(*) FROM tenants` before checking whether `tenants` was in `missing_tables`.
- **Harness calibration findings:** `L1 security` (`secret-scan`) flagged the developer's local gitignored `.env` (`sk-or-…`), `minimax/minimax-m4` needed >120 s on deep security reasoning slices, and `L0`/`L4` slices surfaced three upward-summary blind spots (`BDR.md` `Superseded` tail, per-scenario HTTP status counts such as `429`, and deterministic `reinforce` outcomes).

## Files in this snapshot

| File | What it shows |
|---|---|
| [`round-1-verdict.json`](round-1-verdict.json) | Raw `verdict.json` (`summary_status: "ESCALATE_HUMAN"`, exit `3`), schema-valid against [`harness/schemas/review-verdict.schema.json`](../../harness/schemas/review-verdict.schema.json) |
| [`round-1-report.json`](round-1-report.json) | Raw `report.json`: scope fingerprint, OpenRouter model routing, per-cell wall-clock timings, and upward summaries (`L2 → L3 → L4`) |
| [`prompts/L2-correctness-app_auth.ts.md`](prompts/L2-correctness-app_auth.ts.md) | Layer-2 leaf prompt: one module + its unit test, zero outside context (caught the 0-byte `scrypt` bypass) |
| [`prompts/L3-correctness.md`](prompts/L3-correctness.md) | Layer-3 wiring prompt: exported TypeScript signatures (bodies stripped), `schema.sql`, config, and upward Layer-2 summaries |
| [`prompts/L4-security.md`](prompts/L4-security.md) | Layer-4 runtime prompt: correlation-ID trace digest + DOM geometry + CDP heap/long-task metrics, zero source code |

Validate the archived verdict against the portable schema at any time:

```bash
node --disable-warning=ExperimentalWarning harness/lib/schema.ts \
  --schema harness/schemas/review-verdict.schema.json \
  docs/review-showcase/round-1-verdict.json
```
