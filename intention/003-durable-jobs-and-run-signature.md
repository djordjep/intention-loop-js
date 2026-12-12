# Intention 003 — Durable Jobs, Shared State, and One Run Signature

- **Status:** merged *(frozen — never edit after merge; open a new numbered file instead)*
- **Date:** 2026-12-11
- **Decisions:** `BDR-010`, `BDR-011`, `BDR-012`, `BDR-013` (supersedes `BDR-006`), `BDR-014`, `BDR-015`; `ADR-004` … `ADR-008`; keeps `BDR-002`, `BDR-008`, `BDR-009`, `ADR-001`, `ADR-003`
- **Schemas:** `harness/schemas/trace-span.schema.json` and `harness/schemas/review-verdict.schema.json`, synced byte-for-byte from upstream `intention-loop/porting/` (intention-loop `BDR-014`: optional top-level `run`, optional verdict `review_run_id` / `runtime_run_id` / `diff_fingerprint`)

Intention 002 assumed exactly one worker process per database. Its boot step (`UPDATE jobs SET state = 'pending' WHERE state = 'running'`) treats every running job as abandoned, so a second process started during a deploy or rollback resets and re-runs jobs the first one is still executing. The independent review of 2026-12-11 escalated this from Layers 3, 4 and 5. Grounding against the code found four more gaps:

1. **Unknown outcomes:** after a timeout the worker retries without asking whether the first call charged. Worse, after the third timeout the payment is marked Abandoned even if the acquirer charges a moment later.
2. **Uncounted attempts:** attempts are recorded only after the call returns, so a crash mid-call leaves no row and no span, and the existing `max_attempts_per_job` budget cannot see it.
3. **Per-process memory:** the sign-in limiter lives in process memory, so N app processes allow 5 × N failures.
4. **Incomplete traces:** worker and acquirer spans lose `intention_ref`, and no span says which run or process wrote it, so the runner cannot detect two workers on one job from the trace alone.

This page makes jobs safe under overlapping processes, moves state that must hold across processes into SQLite, and gives every span and every review cell a signature linking it to its run, commit, intention, and process. It is a backend change, so Markdown + Mermaid.

```mermaid
stateDiagram-v2
  [*] --> pending: operator retry (one job, BDR-008)
  pending --> running: claim = lease(owner, until, epoch+1), claims+1
  running --> pending: lease expired, another process may reclaim (epoch+1)
  running --> running: previous attempt timed out -> look up charge first (BDR-011)
  running --> done: lookup finds the charge -> succeeded
  running --> pending: 5xx / timeout and attempts < 3 (backoff)
  running --> done: 2xx -> succeeded / 402 -> abandoned (BDR-009) / 5xx on attempt 3 -> abandoned
  running --> reconciling: timeout on attempt 3 -> payment Retrying, reason outcome_unknown (BDR-015)
  reconciling --> done: lookup finds the charge -> succeeded
  reconciling --> done: 3 lookups find nothing -> abandoned upstream_timeout
  running --> done: 4th claim after 3 claims without a recorded outcome -> one lookup, else abandoned worker_crash_loop (BDR-012)
  running --> pending: SIGTERM releases the lease
```

```mermaid
sequenceDiagram
  participant A as Process A (old release)
  participant DB as SQLite jobs
  participant B as Process B (new release)
  participant Q as Acquirer (one shared process)
  A->>DB: claim job 7 (owner A, epoch 1, until t+lease)
  A->>Q: POST /charges key payment:7:job:7
  Note over A: paused (SIGSTOP) past its lease
  B->>DB: claim job 7 only if lease expired (owner B, epoch 2)
  B->>Q: GET /charges?reference=payment:7, then POST with the same key
  Q-->>B: one charge (idempotent)
  B->>DB: record outcome WHERE lease_owner = B AND lease_epoch = 2
  A->>DB: record outcome WHERE lease_owner = A AND lease_epoch = 1 -> 0 rows
  Note over A: emits warning job.lease_lost, discards its result
```

## Goals

- Any number of app processes on one host can share the database. A job is executed by at most one lease holder at a time, and a result is recorded only by the current holder (owner + epoch fencing).
- A process that loses its lease (paused, slow) can never overwrite the current holder's result; it emits a `source: "worker"`, `kind: "warning"`, `name: "job.lease_lost"` span (with `run.job = { id, attempt, lease_epoch }` and `meta.current_epoch`) and discards its outcome.
- The acquirer idempotency key stays `payment:{id}:job:{id}` for every attempt and every lease holder, so a late duplicate request is absorbed upstream.
- After a timeout (or an interrupted attempt), the next attempt first looks the charge up by payment reference (`GET /charges?reference=payment:{id}`, traced as `source: "external"`, `kind: "request_out"`, `name: "GET /charges"`; the charge itself is `name: "POST /charges"`). That lookup also catches a late charge from an earlier, abandoned retry job of the same payment.
- When the third attempt times out, the payment stays Retrying with reason `outcome_unknown`. Lookup-only follow-ups (no new charge) then run up to 3 times with backoff and settle it as Succeeded (charge found) or Abandoned `upstream_timeout` (nothing found). Lookups are not attempts under `BDR-002`.
- Every attempt that reaches the acquirer is counted toward the 3-attempt cap, including crash-interrupted ones: an attempt row is written as `started` before the call and completed after. Interrupted rows show as `interrupted`.
- A job that keeps crashing workers is parked after 3 claims without a recorded outcome: the next claim never charges, makes one lookup (Succeeded if the charge landed) and otherwise the payment becomes Abandoned with reason `worker_crash_loop`.
- On `SIGTERM` a process stops claiming, finishes in-flight jobs within the lease, and releases leases it still holds, so a deploy does not wait for leases to expire.
- The sign-in limit (5 failures per email per minute) holds across all app processes, because the counter lives in SQLite.
- Existing databases upgrade in place: numbered migrations tracked by `PRAGMA user_version` run at `migrate` and at boot, and `doctor` reports a pending migration as a failure.
- **One run signature:**
  - Every span carries the top-level `span.run = { run_id, commit, process: { role, instance_id, pid }, job?: { id, attempt, lease_epoch } }` plus the existing top-level `span.intention_ref` (not duplicated inside `run`).
  - The job row stores the trace context at enqueue (`correlation_id`, `intention_ref`, `run_id`), so worker, SQL and acquirer spans keep `intention_ref` and `run.run_id`.
  - The verdict root carries `review_run_id`, `runtime_run_id` and `diff_fingerprint` beside `commit_sha`.
  - Every review cell in `.logs/review/report.json` carries its own `review_run_id`, the `commit` and diff fingerprint, its `layer`, `lens` and `model`, and the runtime `run_id` it read. Runtime traces and review verdicts join on `commit` + `run_id`.
- The runner derives the job verdict from the trace alone:
  - existing `max_attempts_per_job`, now fed by `started` attempt spans so interrupted attempts count;
  - new `one-holder-per-lease-epoch`: a single `instance_id` records attempts for a given job and epoch;
  - new `no-blind-retry-after-timeout`: every timeout is followed by a lookup before the next POST.
- The runtime runner can boot several app instances against one database and one standalone sandbox acquirer, and lets scenarios pause, resume, kill, and stop an instance.

## Non-Goals

- No multi-host deployment: no Postgres, no Redis, no network file system for SQLite (`BDR-014`).
- No external queue product (SQS, BullMQ, pg-boss, Temporal).
- No new payment status and no dead-letter UI: `outcome_unknown` is a reason on Retrying, and parked jobs appear in the existing Abandoned column with their reason.
- No new job state in the `CHECK` constraint: "look up first" is derived from the previous attempt's outcome, not stored as a state.
- No new span `kind`: the schema's 11 kinds stay closed. Lease loss is a `warning` named `job.lease_lost`; a reconciliation lookup is an external `request_out` named `GET /charges`.
- No OpenTelemetry collector or log shipping; traces stay local JSONL files.
- No change to retry policy itself: 3 attempts, exponential backoff, 402 never retried (`BDR-002`, `BDR-009`).
- Out of scope for `003`: runtime worker kill-switch flags, down-migrations (the SQLite schema is additive; rollback is a pre-deploy database backup or a forward fix), and per-tenant queue fairness quotas.
- **Mixed `002` + `003` concurrent app/worker processes (Non-Goal):** Each runtime instance runs the HTTP server and worker together (`app/main.ts`). Intention `002` ran a single unleased process with in-memory login limiting; the one-time `002 → 003` cutover (and any rollback to `002`) stops all `002` app/worker processes before starting `003` (`ADR-004`, `BDR-013`). Shared SQLite `login_failures` and epoch-fenced job leases govern overlapping/rolling `003+` instances from `003` onward.

## Constraints

- **`BDR-010`:** a retry charges the card at most once, no matter how many worker processes run, restart, or overlap.
- **`BDR-011`:** when the acquirer's answer is unknown, the system checks whether the charge happened before trying again; it never retries blind.
- **`BDR-012`:** the 3-attempt cap counts every attempt that reached the acquirer, including crash-interrupted ones; a job that crashes workers 3 times is Abandoned with reason `worker_crash_loop`.
- **`BDR-013` (supersedes `BDR-006`):** sessions still expire after 8 hours, and 5 failed sign-ins for one email within a minute block that email across all app instances.
- **`BDR-014`:** one host, any number of processes, one SQLite database.
- **`BDR-015`:** after the last attempt times out, the payment stays Retrying with reason `outcome_unknown` and is settled only by lookups, never by another charge.
- **`BDR-002`, `BDR-008`, `BDR-009`:** unchanged and still binding; the partial unique index from `ADR-003` still allows only one open job per payment.
- **`ADR-004` (job leases):**
  - Lease columns on `jobs`: `lease_owner`, `lease_until`, `lease_epoch`, `claims`. They change in the same transaction as attempts.
  - Lease length = 3 × `ACQUIRER_TIMEOUT_MS`, which covers one lookup plus one POST.
  - Every result write is guarded by `WHERE lease_owner = ? AND lease_epoch = ?`; 0 rows changed means the lease was lost.
  - Boot no longer resets `running` jobs; expired leases are reclaimed by any process.
  - Time comes from the worker's injectable `now()`; with one host (`BDR-014`) every process reads the same OS clock.
- **`ADR-005` (run signature):**
  - It lives in the top-level `span.run` defined by `harness/schemas/trace-span.schema.json`; `intention_ref` stays the top-level span field.
  - Process identity is minted once at startup: role `app | runner` plus `instance_id` (`INSTANCE_ID`, else random) and `pid`.
  - `commit` comes from `APP_COMMIT` (a Docker build argument; the runner passes its own), else `git rev-parse HEAD` (suffixed `-dirty` like the review's `commit_sha`), else `unknown`.
  - `run_id` arrives over HTTP as `x-run-id` beside `x-correlation-id` (else `RUN_ID`), and the job row stores it.
- **`ADR-006` (shared state):**
  - State that must hold across processes lives in SQLite: leases, attempt counts, sign-in failures, idempotency.
  - Process memory is allowed only for caches and per-process limits, such as the worker's own concurrency cap.
- **`ADR-007` (migrations):**
  - Numbered migrations tracked by `PRAGMA user_version`, each in its own transaction.
  - `schema.sql` stays the version-0 baseline.
  - `doctor` stays read-only and reports `schema_version` and any pending migration.
- **`ADR-008` (multi-instance runtime):**
  - `runtime.instances` boots N copies of `runtime.start` on one `DB_PATH`, with one standalone sandbox acquirer (`runtime.services`) set via `ACQUIRER_URL`.
  - Scenarios get `ctx.instances[i]` with `pause()` (SIGSTOP), `resume()` (SIGCONT), `kill()` (SIGKILL), `stop()` (SIGTERM), and `start()`.
  - The harness stays app-agnostic (`ADR-002`).
- **`ADR-001`:** SQLite (`node:sqlite`, WAL) remains the queue; correlation IDs still flow from browser to worker.

## Journeys

### J1: Two processes, one job, one charge

1. **Given** two app instances on the same database and one shared acquirer, and a failed payment whose amount ends in `05` (sandbox: slow acquirer),
2. **When** the operator retries it,
3. **Then** exactly one `instance_id` holds the lease and records attempts, the other never claims it while the lease is live, the acquirer lists exactly one charge for `payment:{id}`, and the trace passes `one-holder-per-lease-epoch`.

### J2: A process that lost its lease cannot overwrite the result

1. **Given** instance A holds a job and is paused (SIGSTOP) past `lease_until`, and instance B reclaims it (epoch 2) and records the outcome,
2. **When** A is resumed (SIGCONT) and tries to record its own outcome,
3. **Then** A's write changes 0 rows, A emits a `warning` named `job.lease_lost` whose `run.job.lease_epoch` is A's stale epoch, the payment keeps B's outcome, and the acquirer lists one charge.

### J3: A timeout is followed by a lookup, not a blind retry

1. **Given** a failed payment whose amount ends in `06` (sandbox: records the charge immediately, answers after the worker's timeout),
2. **When** the operator retries it and attempt 1 times out,
3. **Then** before any second `POST /charges` the worker sends `GET /charges`, finds the charge, and marks the payment Succeeded with 1 attempt. The acquirer lists one charge, and the trace passes `no-blind-retry-after-timeout`.

### J4: A job that crashes workers is parked, not retried forever

1. **Given** a failed payment whose amount ends in `07` (sandbox: hangs past the worker timeout, then answers 503 without charging), and an instance that is killed (SIGKILL) while each claim's call is in flight,
2. **When** instances restart and reclaim the job after each lease expiry,
3. **Then** after 3 claims without a recorded outcome the 4th claim sends no `POST /charges`; its lookup finds nothing, the job is done and the payment Abandoned with `worker_crash_loop`. Each interrupted attempt shows as `interrupted`, and the trace passes `max_attempts_per_job` and `no-blind-retry-after-timeout`.

### J5: A graceful shutdown hands jobs over immediately

1. **Given** an instance holding a job receives `SIGTERM`,
2. **When** a second instance is running,
3. **Then** the first claims nothing new, finishes or releases its job within the lease, and the second claims released jobs without waiting for lease expiry.

### J6: The sign-in limit holds across app instances

1. **Given** two app instances on the same database,
2. **When** 5 failed sign-ins for one email are split across both instances within a minute,
3. **Then** the 6th attempt answers `429` on either instance, and the trace status counts show it.

### J7: One run, one story

1. **Given** a journey run that clicks Retry and lets the worker finish, followed by `npm run review` on the same commit,
2. **When** the runner reads that run's trace and the review report,
3. **Then** every span from browser through HTTP, SQL, worker and acquirer carries the same `run.run_id`, `run.commit` and top-level `intention_ref`, plus its own `run.process.role` and `run.process.instance_id`. Every review cell in `report.json` carries that `commit`, the `review_run_id`, its `layer` and `lens`, and the runtime `run_id` it read; `verdict.json` carries `review_run_id`, `runtime_run_id` and `diff_fingerprint` at its root.

### J8: An unknown final outcome is settled by lookups only

1. **Given** a failed payment whose amount ends in `05` (sandbox: the charge is recorded only after `ACQUIRER_SLOW_MS`), with the worker timeout shorter than that,
2. **When** all 3 attempts time out,
3. **Then** the payment shows Retrying with reason `outcome_unknown` instead of Abandoned. Lookup-only follow-ups run with no 4th POST; once the late charge appears, the payment becomes Succeeded. The acquirer lists exactly one charge. With `07` (nothing ever lands) the same 3 timeouts end, after 3 empty lookups, as Abandoned `upstream_timeout`.

### J9: An existing database upgrades in place

1. **Given** a database created by the merged 002 schema (`user_version` 0) with open jobs,
2. **When** the new release runs `migrate` (or boots),
3. **Then** the lease, claims and trace-context columns exist, `user_version` is current, open jobs keep running, and `doctor` reports the schema as up to date. Before migrating, `doctor` fails with the pending migration named.
