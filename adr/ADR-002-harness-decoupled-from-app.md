# ADR-002: `harness/` is copy-portable and never imports `app/`

- **Status:** Accepted
- **Date:** 2026-12-11
- **Related Intention / BDR:** `intention/001-retry-board.html#constraints`

## Context

Adopters should be able to lift the review/runtime/reinforce layer into another JS/TS repository without dragging this sample app along, and a reviewer harness that imports production code can be silently shaped by it.

## Decision

`harness/` knows the repository only through `intention-loop.config.json`, CLI paths, HTTP endpoints, `.logs/runs/*.jsonl`, and repo files (`intention/`, `BDR.md`, `adr/`, `incidents/`). Dependencies point one way: `app/` may import the generic trace protocol in `harness/logger/` through the thin adapter `app/trace.ts`. Journeys (`e2e/`) and catalogs (`catalogs/`) are black-box and may not import `app/` either.

## Options Rejected

1. **Separate npm package / fourth repository now** — premature; extracting the folder later is a short move if adoption demands it.
2. **Convention only (documented in AGENTS.md)** — prose rots; the rule must fail a build.

## Confirmation (Layer 1 / Layer 4 Check)

`import-boundaries` check in `npm run verify:layer1` (rules in `intention-loop.config.json` → `layer1.boundaries`), unit-tested in `harness/verify/layer1.test.ts`.
