# ADR-006: State that must hold across processes lives in SQLite

- **Status:** Accepted
- **Date:** 2026-12-11
- **Related Intention / BDR:** `intention/003-durable-jobs-and-run-signature.md#J6` · `BDR-013` (supersedes `BDR-006`) · `BDR-014`

## Context

The sign-in limiter was a `Map` in process memory, so N app processes allowed 5 × N failed sign-ins per email per minute. The same pattern would break leases, attempt counts, and idempotency the moment a second process runs.

## Decision

1. Invariants that must hold across processes live in the shared SQLite database (`BDR-014`: one host, one file, WAL): job leases and attempt counts (`ADR-004`), payment idempotency keys, and sign-in failures.
2. `login_failures(email PRIMARY KEY, count, reset_at)` (migration 1) implements the fixed window: a failure upserts `count + 1` while `reset_at > now`, else restarts at 1 with `reset_at = now + 60 s`; `blocked` reads one row; a successful sign-in deletes the row; expired rows are pruned by `DELETE ... WHERE reset_at <= now` on each failure (indexed).
3. Process memory is allowed only for caches and per-process limits (the worker's own concurrency cap, prepared-statement cache).

## Options Rejected

1. **Redis** — out of scope by `BDR-014`; one host, one database.
2. **Sticky routing per email** — the limit would depend on the load balancer, not the app.

## Confirmation (Layer 1 / Layer 4 Check)

Unit test: two limiter instances on one database share the count (`tests/unit/auth.test.ts`). Runtime journey `003-durable-jobs#J6` splits 5 failures across two instances and expects `429` on either; `owasp/auth-expiry-and-burst` keeps the single-instance burst.
