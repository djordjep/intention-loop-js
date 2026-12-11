---
name: agentic-spike
description: >-
  Run a timeboxed (~15-minute) disposable technical spike to test an uncertain
  API, database query, runtime performance limit, or browser/CSS assumption
  against real execution, extract the proven constraint into an ADR/BDR or
  intention page, and discard the throwaway spike code. Use when the user asks
  for a quick spike, wants to verify an empirical technical unknown before
  committing to a design, or hits uncertainty during grounding.
---

# Agentic Spike (15-Minute Disposable Probe)

> *Reference proposal default — adapted from Barrie Hadfield's disposable agentic spikes. Tune isolation mechanics (worktree vs. branch vs. temp script) to your workflow.*

Never enshrine a guess inside `adr/`, `BDR.md`, or an intention page when fifteen minutes against a real runtime can prove what actually happens.

## Core invariant

**Spike code is radioactive throwaway scaffolding; only the observed fact survives.** Never merge spike hacks into the feature branch.

## Workflow

### 1. Frame one falsifiable question (1 minute)
State the exact question, success threshold, and timebox (default: 15 minutes / max 3 probe iterations):
- *Good:* "Does Postgres `SELECT ... FOR UPDATE SKIP LOCKED` under 20 concurrent workers keep p99 under 40ms on our `jobs` schema?"
- *Bad:* "Explore how we might build the queue system."

### 2. Isolate the probe from clean working state
Pick the lightest isolation that cannot dirty the feature branch:
- **Self-contained script** in `/tmp/spike-<slug>/` (preferred when probing an HTTP API, CLI binary, or standalone container), OR
- **Throwaway git branch / worktree** (`git switch -c spike/<slug>` from a clean tree — check `git status` first and stop if uncommitted user edits would be mixed in).

### 3. Execute against real dependencies (never mocks)
- Boot or connect to the real library, container (`docker compose`), database engine, or headless browser (`Playwright` / CDP). Mocking the target of a spike defeats its entire purpose.
- Capture concrete evidence: status codes, response payloads, timing metrics, SQL `EXPLAIN ANALYZE`, or DOM geometry output.
- Stop as soon as the question is answered or 3 iterations fail to stabilize.

### 4. Clean up immediately
- Remove `/tmp/spike-<slug>/` or return to the original branch and delete `spike/<slug>` (confirming with the user first if they asked to inspect the raw script before deletion).
- Verify `git status` is clean.

### 5. Distill the proven constraint
Report a 5-line spike summary in chat:
1. **Question tested**
2. **Setup & real dependency hit**
3. **Observed result (numbers / exact error / behavior)**
4. **Constraint proved**
5. **Proposed ledger / intention update** — offer the exact `ADR-NNN` (and `intention/NNN-*` `#constraints` or `BDR-NNN` line if product scope is affected) and wait for approval before writing.
