# Intention 002 — Bounded Retry Worker

- **Status:** merged *(frozen — never edit after merge; open a new numbered file instead)*
- **Date:** 2026-12-11
- **Decisions:** `BDR-002`, `BDR-009`, `BDR-007` (open), `ADR-001`

Intention 001 queues a retry when an operator clicks. This page settles what the background worker does with it: how many times it calls the acquirer, how it spaces calls, which failures it gives up on immediately, and what the trace must show. It is a backend change, so Markdown + Mermaid is enough.

```mermaid
stateDiagram-v2
  [*] --> queued: operator retry (one job)
  queued --> retrying: worker claims job
  retrying --> succeeded: 2xx
  retrying --> abandoned: 402 hard decline (BDR-009)
  retrying --> queued: 5xx / timeout and attempt < 3 (backoff base x 2^(n-1))
  retrying --> abandoned: 5xx / timeout on attempt 3 (BDR-002)
```

## Goals

- A transient acquirer outage (5xx, timeout, connection drop) is retried automatically with exponential backoff.
- A retry ends in a clear terminal state, Recovered or Abandoned, with the last reason visible on the card.
- Every attempt is stored (`attempts` table) and appears as `job_attempt` / `retry` spans under the operator's correlation ID.
- Jobs survive a process restart: rows left `running` become due again on boot.

## Non-Goals

- No per-tenant retry policies or configurable attempt counts.
- No dead-letter UI beyond the Abandoned column.
- No customer email on abandonment (`BDR-007` stays open).

## Constraints

- **`BDR-002`:** at most 3 acquirer attempts per manual retry, then Abandoned.
- **`BDR-009`:** HTTP 402 from the acquirer is a hard decline: abandon immediately, never retry.
- **`ADR-001`:** the queue is the SQLite `jobs` table; each job carries the originating `correlation_id`, and every acquirer call has a timeout (`ACQUIRER_TIMEOUT_MS`).

## Journeys

### J1: Transient outage recovers within budget

1. **Given** a failed payment whose amount ends in `02` (sandbox: first call 503, then approve),
2. **When** the operator retries it,
3. **Then** the trace shows attempt 1 = `unavailable`, one `retry` span, attempt 2 = `approved`, and the payment is `succeeded` with 2 attempts.

### J2: Persistent outage is abandoned after exactly three attempts

1. **Given** a failed payment whose amount ends in `03` (sandbox: always 503),
2. **When** the operator retries it,
3. **Then** exactly 3 attempts are recorded, 2 `retry` spans, no 4th call, and the payment is `abandoned` with `upstream_unavailable`.

### J3: Hard decline is never retried

1. **Given** a failed payment whose amount ends in `04` (sandbox: 402 card_declined),
2. **When** the operator retries it,
3. **Then** exactly 1 attempt is recorded, zero `retry` spans, and the payment is `abandoned` with `card_declined`.
