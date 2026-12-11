# intention-loop-js

Reference implementation of the [Intention Loop](https://github.com/djordjep/intention-loop) for Node 24 + TypeScript. A small multi-tenant **payment retry board** (`app/`) is built and checked by a portable **harness** (`harness/`). That harness covers zero-token Layer-1 gates, a single correlation-ID trace, Playwright/CDP runtime journeys, purpose-scoped misuse/OWASP/ops catalogs, a capability-gated layered reviewer, and a three-door bug reinforcer.

No build step, no framework, no service mocks. The runtime is Node 24 native TypeScript stripping and built-in `node:sqlite`. The dependencies are `playwright`, `ajv`, and `typescript`.

## Directory boundary

| Path | What it is | May import |
|---|---|---|
| `app/` | The product: HTTP API, SQLite schema, retry worker, sandbox acquirer, static UI (`app/public/`) | `harness/logger` (through `app/trace.ts`) only |
| `harness/` | Copy-portable gates: `logger/`, `verify/`, `review/`, `reinforce/`, `lib/`, `schemas/` | only itself — **never** `app/`, `e2e/`, `catalogs/`, `tests/` |
| `intention/`, `BDR.md`, `adr/` | Intent and ledgers (`001` HTML canvas, `002` Markdown + Mermaid) | — |
| `e2e/journeys/` | Executable `#journeys` of each intention page (black box: HTTP + browser) | `harness/verify/types.ts`, `e2e/support.ts` |
| `catalogs/{misuse,owasp,ops-and-docs}/` | Layer-5 catalog scenarios (black box) | same as journeys |
| `tests/` | Unit tests of `app/` modules + `tests/regression/` (door 1) | `app/` |
| `incidents/` | Escaped-bug evidence: captured trace, pre-fix patch, door map | — |

`harness/` reads the repository only through `intention-loop.config.json`, HTTP, `.logs/runs/<correlation_id>.jsonl`, and repo files. To adopt it elsewhere, copy `harness/` and rewrite the config. `npm run verify:layer1` enforces the boundary (`import-boundary` rule), and a harness self-test scans every harness import.

## Quickstart

```bash
npm ci
npx playwright install chromium
npm run start                # http://127.0.0.1:4000  — ana@acme.test / retry-acme, bo@globex.test / retry-globex
```

Health check: `GET /healthz`. Test cards are chosen by the last two digits of the amount in cents: `..02` fails transiently then succeeds, `..03` keeps failing, `..04` is a hard decline (402), `..05` is slow.

<!-- docs-check:start -->
```bash
node app/cli.ts migrate
node app/cli.ts seed
node app/cli.ts doctor
```
<!-- docs-check:end -->

The block above is executed literally by `catalogs/ops-and-docs/readme-commands.ts`, so if it stops being true the runtime gate fails.

## The gates

| Command | Layer | What actually runs |
|---|---|---|
| `npm test` | 2 + harness | `node --test`: app unit tests, INC-001 regression test, harness self-tests on fixture repos |
| `npm run verify:layer1` | 1 | `tsc --noEmit`, import boundaries, unsafe patterns, secret scan, adaptive-CSS tokens, intention hooks + freeze-on-merge, provenance headers, brownfield baseline |
| `npm run verify:runtime` | 4 + 5 | boots the real server + SQLite + acquirer on free ports, replays every journey of `intention/001` and `002` plus all catalogs in Chromium, and checks every trace against `trace-span.schema.json` and the budgets |
| `npm run reinforce` | bug loop | proves each incident's three doors (see below); `npm run reinforce:check` is the fast static subset |
| `npm run review` | 0–5 × 4 lenses | capability preflight, deterministic cells, then LLM cells if a reviewer is configured |
| `npm run verify` | all | the five commands above in order |

Helpers: `npm run verify:traces` validates every `.logs/runs/*.jsonl` line against the span schema, and `npm run verify:budgets` re-applies the trace budgets to saved traces.

**Freeze on merge.** An intention page, its ledger updates, code and tests ship in one pull request. The page stays editable on its branch, so review escalations can amend it. A page that already exists on `main` (merge-base with `origin/main` or `main`; override with `LAYER1_FREEZE_BASE`) may not be modified, renamed or deleted. Change course with a new numbered page and a superseded BDR. See [`docs/cursor-workflow.md`](docs/cursor-workflow.md) for the full developer workflow in Cursor.

**Brownfield baseline.** `layer1-baseline.json` quarantines the two legacy violations in `app/public/legacy/print.css` (raw colors, physical margins). They may not grow. Touching the file lifts the quarantine, so new and touched code ratchets strictly. `npm run verify:layer1 -- --update-baseline` only ever lowers the counts.

**Trace budgets** (`intention-loop.config.json → runtime.budgets`):

- at most 8 SQL queries per request (catches N+1 bursts)
- at most 1 open retry job per payment
- at most 3 attempts per job
- 0 HTTP 5xx and 0 server error spans
- 0 console errors
- main-thread long tasks ≤ 250 ms
- 0 overflowing, clipped, or overlapping DOM nodes at 360, 768, and 1280 px

**Traces.** Every request, worker job, retry, and SQL statement carries the caller's `x-correlation-id` through `AsyncLocalStorage`. Spans are written redacted to `.logs/runs/<correlation_id>.jsonl`. SQL is logged as a fingerprint without parameter values. Browser geometry (`dom_geometry`) and CDP `Performance.getMetrics` plus long-task data (`js_profile`) land in the same file as the backend spans of that scenario.

### Debug-Chrome (CDP) mode

Watch the journeys run in your own Chrome instead of headless Chromium:

```bash
google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/il-chrome
CDP_URL=http://localhost:9222 npm run verify:runtime
```

The runner opens its own contexts and never closes your browser. Other switches:

- `HEADED=1` shows a local window.
- `PW_BROWSER=firefox|webkit` switches engines (CDP metrics are Chromium-only and are reported as `cdp: false`).
- `RUNTIME_BASE_URL=http://host:4000` targets an already running stack.
- `node harness/verify/runtime.ts --only misuse/` runs a subset.
- `--list` shows journey coverage.

## Layered review and model routing

`npm run review` writes `.logs/review/verdict.json`, which is validated against `harness/schemas/review-verdict.schema.json` (a byte-identical copy of `intention-loop/porting`). It also writes `.logs/review/report.json` (scope, routing, risk gate, rounds, upward summaries) and one prompt file per cell under `.logs/review/prompts/`. See [`docs/review-showcase/`](docs/review-showcase/README.md) for a captured multi-model OpenRouter run (verdict, timings, upward summaries, and sample Parnas prompt slices).

- **Preflight** detects `intention/`, `BDR.md`, `adr/`, Layer-1 status, fresh `.logs/verify/runtime.json` and traces, browser UI, and active catalogs. Missing or stale evidence makes the affected cells `UNVERIFIED`.
- **Deterministic cells always run:**
  - Layer 1 × 4 lenses: tool output and diffstat.
  - Layer 4 correctness/security: budgets, schema, secrets in traces.
  - Layer 4 history: incident doors.
  - Layer 5 correctness/security: journey and catalog replay.
- **LLM cells** use Parnas-isolated slices, and each layer only sees the context listed here:

  | Layer | Context it sees |
  |---|---|
  | 2 | one module + its unit test |
  | 3 | exported signatures, schema, config, and Layer-2 summaries, never bodies |
  | 4 | trace + CDP digest and Layer-3 facts, no code |
  | 5 | journeys, README, catalog outcomes, Layer-4 facts |
  | 0 | frozen intention, BDR Current/Open, changed-file list |

  A risk gate runs the full grid for high-risk files or intention changes and the correctness lens only otherwise.
- **Honesty rules:**
  - Without a configured reviewer, every LLM cell is `UNVERIFIED` and the summary is `PARTIAL_UNVERIFIED` (exit 0, or 4 with `--require-llm`).
  - A malformed reply or failed call is also `UNVERIFIED`. Nothing defaults to `PASS`.
- **Reading `cells[]`:** a `(layer, lens)` pair can appear twice, once as a deterministic cell (`model: deterministic-*`) and once as an LLM cell. This happens for Layer 4 correctness/security/history and Layer 5 correctness/security. Key cells by `(layer, lens, model)`. A pair is satisfied only when every cell for it is `PASS`.
- **Rounds** are counted per distinct diff and capped at 3. A capped run, or any `ESCALATE` cell, gives `ESCALATE_HUMAN` (exit 3). Findings are classified `CONFORM_LOCALLY` or `ESCALATE_LAYER_0`.

| Variable | Meaning |
|---|---|
| `REVIEW_BASE_URL` | OpenAI-compatible base URL, e.g. `https://api.openai.com/v1`, `https://openrouter.ai/api/v1`, `http://localhost:11434/v1` |
| `REVIEW_API_KEY` | API key (any non-empty value for local servers) |
| `REVIEW_MODEL` | default independent reviewer model |
| `REVIEW_SECURITY_MODEL` | optional model routed to every `security` lens cell |
| `GENERATOR_MODEL` | model that wrote the diff; the review is **refused** (exit 2) if it equals a reviewer model, including across vendor prefixes |
| `REVIEW_BASE`, `REVIEW_TIMEOUT_MS`, `REVIEW_CONCURRENCY` | diff base ref (default: merge-base with `origin/main`, else `HEAD~1`, else whole tree), per-call timeout (default 240 s — reasoning models need it), parallel calls |
| `REVIEW_REASONING_EFFORT` | optional; sent as `reasoning: { effort }` (OpenRouter convention), e.g. `high` |

Put these in `.env` at the repo root (`cp .env.example .env`; gitignored). `npm run start`, `verify:runtime`, `review`, and `reinforce` load it with `node --env-file-if-exists`, and `docker compose` reads it for the `verify` service. Shell variables override the file. `npm test` ignores it.

```bash
GENERATOR_MODEL=claude-opus REVIEW_BASE_URL=https://openrouter.ai/api/v1 REVIEW_API_KEY=... \
REVIEW_MODEL=qwen/qwen3-coder REVIEW_SECURITY_MODEL=deepseek/deepseek-r1 npm run review
```

## Three-door reinforcement demo (INC-001)

[`incidents/INC-001-double-retry/`](incidents/INC-001-double-retry/README.md) holds a real escaped bug. The original retry route read the payment status, awaited the request body, then wrote the job. Ana retried *Nordwind GmbH* from two tabs on a slow connection. Both requests got `202`, two jobs were enqueued, and the acquirer charged twice. No 5xx, no error span. The incident folder holds the captured trace (`trace.jsonl`, correlation `inc001_prod_ana_7f3a2c`), the `pre-fix.patch` that re-creates the bug, and `reproduce.ts`. The ledger moved from `BDR-003` (UI-only safeguard) to `BDR-008` and `ADR-003` (atomic conditional transition).

```bash
npm run reinforce
```

For each incident this runs the following checks, on HEAD and in a scratch copy with `pre-fix.patch` applied:

1. **Regression test:** `tests/regression/inc-001-double-retry.test.ts` must carry a provenance header, pass on HEAD, and **fail on the pre-fix code** (15 slow-body clients → 15 jobs).
2. **Sharper gate:** the `open-jobs-per-entity` trace budget must flag the captured trace. The trace must also be green with that budget removed, which proves it escaped the old gates.
3. **Catalog entry:** `catalogs/misuse/double-submit.ts` (two tabs × 15 clicks, 15× API burst, 15 slow-body clients) must be registered, pass on HEAD with a real browser, and **fail on the pre-fix code**.

It also checks the evidence: the trace is schema-valid, `intention/001-retry-board.html#J2` resolves, and the ledger entries exist. A door that is only declared is `UNPROVEN`, and a door that fails a check is `OPEN`. To record a new escape:

```bash
node harness/reinforce/index.ts new --id INC-002 --slug short-name --trace .logs/runs/<cid>.jsonl --intention intention/001-retry-board.html#J1
```

## Docker (Regime 1 determinism)

```bash
docker compose up --build app                        # app on :4000, SQLite in a named volume
docker compose --profile verify run --rm verify      # all gates in a clean container with Chromium
```

The verify container runs without `.git`, so the intention-freeze check reports `SKIPPED` and the review's Layer-1 history cell reports `UNVERIFIED` there. Run the gates from a checkout to get the full verdict.

## Environment (app)

`HOST`, `PORT` (4000), `DB_PATH` (`.data/app.db`), `ACQUIRER_URL` (external acquirer) or `ACQUIRER_PORT` (embedded sandbox, 4100), `RETRY_BASE_MS` (1000), `ACQUIRER_TIMEOUT_MS` (2000), `WORKER_POLL_MS` (100), `SEED` (`0` disables demo data), `TRACE_DIR` (`.logs/runs`), `TRACE_DISABLED=1`.
