# ADR-004: Jobs are claimed with epoch-fenced SQLite leases and pre-call attempt rows

- **Status:** Accepted
- **Date:** 2026-12-11
- **Related Intention / BDR:** `intention/003-durable-jobs-and-run-signature.md#J1`, `#J2`, `#J4`, `#J5` · `BDR-002` · `BDR-010` · `BDR-011` · `BDR-012` · `BDR-014` · `BDR-015`

## Context

The 002 worker marked a job `running` without an owner and reset every `running` job to `pending` at boot. A second process started during a deploy therefore re-ran jobs the first was still executing, and a slow or paused process could overwrite the result of whoever finished first. Attempts were written only after the acquirer answered, so a crash mid-call left no trace and did not count toward the 3-attempt cap.

## Decision

1. **Lease columns** on `jobs` (migration 1, `ADR-007`): `lease_owner`, `lease_until`, `lease_epoch`, `claims`, `lookups`.
2. **Claim** (one `BEGIN IMMEDIATE` transaction): a job is claimable when `state = 'pending' AND run_at <= now`, or `state = 'running' AND (lease_until IS NULL OR lease_until <= now)`. Claiming sets `state = 'running'`, `lease_owner = <instance_id>`, `lease_until = now + 3 × ACQUIRER_TIMEOUT_MS`, `lease_epoch = lease_epoch + 1`, `claims = claims + 1`, and turns any `started` attempt row of that job into `interrupted`. Boot no longer touches `running` jobs.
3. **Fencing:** every write that records progress (`attempts` row creation, outcome, reschedule, settle, release) runs in a transaction whose first statement is `UPDATE jobs ... WHERE id = ? AND lease_owner = ? AND lease_epoch = ?`. Zero rows changed means the lease was lost: the transaction does nothing else, the worker emits `kind: "warning"`, `name: "job.lease_lost"` (with `run.job` and `meta.current_epoch`) and discards its outcome.
4. **Pre-call attempts (`BDR-012`):** the attempt row is inserted with `outcome = 'started'` before `POST /charges`, then completed with the real outcome. `interrupted` rows count toward `MAX_ATTEMPTS` and, like `timeout` and `network`, make the outcome unknown, so the next holder must look the charge up first (`BDR-011`).
5. **Crash loop:** `claims` counts consecutive claims without a recorded outcome (reset to 0 by every fenced outcome write). The claim that finds `claims > 3` never charges: it makes one lookup and settles Succeeded if the charge landed, otherwise Abandoned `worker_crash_loop`. Past `claims > 5` it settles without any HTTP call.
6. **Unknown final outcome (`BDR-015`):** a timeout or network error on attempt 3 leaves the payment `retrying` with `last_error = 'outcome_unknown'`; follow-up claims only `GET /charges` (at most 3, backoff `RETRY_BASE_MS × 2^(3 + n)`) and settle Succeeded or Abandoned `upstream_timeout`.
7. **Drain:** on `SIGTERM` the worker stops claiming, waits for in-flight jobs until their lease would expire, then releases what it still holds (`state = 'pending'`, `run_at = now`, `claims = claims - 1`, fenced), marking an unfinished `started` attempt `interrupted`.
8. The acquirer idempotency key stays `payment:{id}:job:{id}` for every attempt and every holder.

## Options Rejected

1. **Keep boot-time reset** — correct only with one process; it is the bug.
2. **Lease without epoch (owner only)** — a process that loses and re-wins a lease could not tell its stale in-flight result from its current one.
3. **New job state `reconciling` in the `CHECK` constraint** — would need a table rebuild in SQLite; "look up first" is derived from the last attempt's outcome instead.
4. **Count attempts after the call** — invisible crashes (`BDR-012`).

## Confirmation (Layer 1 / Layer 4 Check)

Unit tests in `tests/unit/worker.test.ts` (two workers on one database, stale-epoch write discarded, crash-loop parking, drain release). Trace budgets `one-holder-per-lease-epoch`, `no-blind-retry-after-timeout`, and `attempts-per-job` fed by `started` spans. Runtime journeys `003-durable-jobs#J1`, `#J2`, `#J4`, `#J5`.
