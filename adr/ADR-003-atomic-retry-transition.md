# ADR-003: Retry is an atomic state transition, backed by a partial unique index

- **Status:** Accepted
- **Date:** 2026-12-11
- **Related Intention / BDR:** `intention/001-retry-board.html#J2` · `BDR-008` · `incidents/INC-001-double-retry`

## Context

INC-001: the retry route read the payment, awaited the request body, then wrote `queued` and inserted a job. Fifteen concurrent requests all passed the read before any write, so one payment got several jobs and the acquirer charged it more than once.

## Decision

`requestRetry` performs `UPDATE payments SET status = 'queued' ... WHERE id = ? AND tenant_id = ? AND status IN ('failed','abandoned')` inside `BEGIN IMMEDIATE`, and inserts a job only when that update changed exactly one row. The schema adds `CREATE UNIQUE INDEX jobs_one_open_per_payment ON jobs(payment_id) WHERE state <> 'done'` so even a future code path that forgets the guard cannot open a second job.

## Options Rejected

1. **Keep the UI lockout as the safeguard** — superseded (`BDR-003` → `BDR-008`); clients are not trusted.
2. **In-process mutex per payment** — breaks as soon as a second app instance runs.

## Confirmation (Layer 1 / Layer 4 Check)

Trace budget `open-jobs-per-entity` (`max_open_jobs_per_entity: 1`) on every scenario trace, the regression test `tests/regression/inc-001-double-retry.test.ts`, and the catalog scenario `catalogs/misuse/double-submit.ts`.
