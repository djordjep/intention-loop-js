# ADR-001: Node native TypeScript, `node:sqlite`, and AsyncLocalStorage correlation

- **Status:** Accepted
- **Date:** 2026-12-11
- **Related Intention / BDR:** `intention/001-retry-board.html` · `intention/002-bounded-retry-worker.md` · `BDR-002`

## Context

The reference stack must boot in seconds, run without a build step, and stay easy to port to Python, Go, or Rust. Retries must survive a process restart, and every boundary (HTTP, worker, SQL, upstream) must land in one correlation trace.

## Decision

Run TypeScript directly on Node ≥ 22.18 (type stripping, erasable syntax only). Persist to SQLite through the built-in `node:sqlite`. Store retry jobs in a `jobs` table polled by an in-process worker; each job row carries the `correlation_id` of the request that created it, and the worker restores it with `AsyncLocalStorage` before doing any work. The acquirer is a separate HTTP service, never an in-process function call.

## Options Rejected

1. **External queue (Redis/BullMQ)** — adds a service and a client library for a single-node demo; the SQL job table gives durability for free.
2. **Express/Fastify + ORM** — hides SQL behind abstractions that make per-request query budgets harder to observe and port.
3. **Build step (tsc/esbuild bundle)** — contradicts the minimal-toolchain constraint; `tsc` runs only as a Layer-1 type gate.

## Confirmation (Layer 1 / Layer 4 Check)

`tsc --noEmit` with `erasableSyntaxOnly` (Layer 1). Runtime budgets `max_sql_per_request` and `max_attempts_per_job` in `intention-loop.config.json` are checked on every scenario trace (Layer 4).
