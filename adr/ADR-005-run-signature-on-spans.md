# ADR-005: Every span carries a top-level run signature; verdicts join on it

- **Status:** Accepted
- **Date:** 2026-12-11
- **Related Intention / BDR:** `intention/003-durable-jobs-and-run-signature.md#J7` · `BDR-010` · upstream `intention-loop` `BDR-014`

## Context

Worker and acquirer spans lost `intention_ref` because the job row did not store it, and no span said which run, commit, or process wrote it. With several processes on one database the runner could not tell two holders of one job apart, and a review verdict could not be tied to the runtime evidence it read.

## Decision

1. Spans use the optional top-level `run` object of `harness/schemas/trace-span.schema.json` (synced byte-for-byte from upstream `porting/`): `run = { run_id, commit, process: { role, instance_id, pid }, job?: { id, attempt, lease_epoch } }`. `intention_ref` stays the existing top-level field and is not repeated inside `run`.
2. `harness/logger` mints process identity once: `configureTrace({ process: { role, instanceId } })`. `instance_id` comes from `INSTANCE_ID`, else `<role>-<random>`. The app process uses role `app`; the runtime runner uses `runner`. Without a configured identity the logger emits no `run` (portable default).
3. `commit` comes from `APP_COMMIT` (Docker build argument; the runner passes its own value to every instance), else `git rev-parse HEAD` with a `-dirty` suffix when the tree has changes (the same value the review writes to `commit_sha`), else `unknown`.
4. `run_id` arrives over HTTP as `x-run-id` beside `x-correlation-id` and `x-intention-ref`, else `RUN_ID`, else `unscoped`. `requestRetry` stores `correlation_id`, `intention_ref`, and `run_id` on the job row; the worker restores them for every span of that job and adds `run.job`.
5. The kind enum stays closed (11 values): lease loss is `kind: "warning"`, `name: "job.lease_lost"`; reconciliation lookups are `source: "external"`, `kind: "request_out"`, `name: "GET /charges"` beside `name: "POST /charges"`.
6. The review writes `review_run_id`, `runtime_run_id` (the `run_id` of `.logs/verify/runtime.json`), and `diff_fingerprint` at the root of `verdict.json`, and per-cell `{ review_run_id, runtime_run_id, commit, diff_fingerprint, layer, lens, model }` in `report.json`.

## Options Rejected

1. **`meta.run`** — `meta` is free-form, so a gate could not rely on it; upstream promoted `run` to a typed top-level field.
2. **New span kinds (`lease_lost`, `charge_lookup`)** — would fork the domain-agnostic schema for one app.
3. **OpenTelemetry resource attributes** — no collector in scope; traces stay local JSONL.

## Confirmation (Layer 1 / Layer 4 Check)

`harness/schemas/*.schema.json` byte-identical to upstream (`harness/verify/verify.test.ts`); every runtime span validated against the schema; journey `003-durable-jobs#J7` asserts one `run_id`/`commit`/`intention_ref` across browser, HTTP, SQL, worker and external spans; `harness/review/review.test.ts` asserts verdict root run fields.
