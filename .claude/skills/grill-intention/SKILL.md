---
name: grill-intention
description: >-
  Ground a draft intention page, feature proposal, or implementation plan
  against live codebase interfaces, schemas, BDR.md, and adr/ before any code
  is generated. Use when the user asks to grill an intention, ground a spec or
  proposal against the repo, stress-test a feature design before coding, or
  find hidden clashes with existing contracts and decisions.
---

# Grill Intention (Pre-Build Codebase Grounding)

> *Reference proposal default — adapted from Matt Pocock's `grill-me` and pre-build grounding gates. Needs battle-testing across repo sizes.*

Catching a broken assumption on a draft proposal costs two minutes; catching it after an agent edits fourteen files costs an afternoon. This skill cross-checks a proposal against **the real codebase and active decision ledgers** before any builder writes production code.

## Guardrails

1. **Do not generate application code during grounding.** Your job is to inspect, falsify assumptions, and align the proposal.
2. **Verify against code first; never ask the human what the repo already answers.** If a schema, route signature, or `BDR.md` entry settles a question, read it directly instead of quizzing the user.
3. **Batch 3–5 concrete questions max per round, capped at 3 rounds.** Respect human flow — stop immediately once every load-bearing branch is settled.

## Workflow

### 1. Load the proposal & active ledgers
- Read the target `intention/NNN-*.{html,md}` (or the draft plan/feature prompt if the repo does not use `intention/` yet).
- If `BDR.md` (or `DECISIONS.md`) exists, read `## Current` and `## Open` in full.
- Scan `adr/` titles and any ADRs touching the affected modules.

### 2. Inspect live codebase seams
Locate and read the **actual contracts** the change touches (skip unrelated internals):
- Module interfaces, exported types, DTO/API schemas, and database models/migrations.
- Existing Layer-1 linter/boundary rules (`eslint`, `stylelint`, `tsconfig`, `import-linter`, etc.) and runtime configs (`docker-compose.yml`).
- Existing tests on those boundaries (checking any `Intention:` or `BDR-` provenance headers).

### 3. Classify findings into four buckets
Present a compact grounding report before asking questions:

1. **Verified seams:** Interfaces and rules in the repo that cleanly support the proposal.
2. **Hard clashes:** Places where the proposal contradicts an existing `BDR-NNN`, `ADR-NNN`, schema constraint, or Layer-1 rule.
3. **Empirical unknowns (recommend `agentic-spike`):** Questions neither code inspection nor human opinion can answer reliably (e.g., third-party API rate behavior, DB lock contention, browser engine quirk) — recommend a 15-minute throwaway spike rather than guessing.
4. **Unresolved human decisions (3–5 crisp questions):** Trade-offs, edge-case policy, or missing `#non-goals` / `#journeys` that genuinely require human judgment. Offer a recommended default for each question.

### 4. Write settled answers back on approval
Once the human answers (or approves recommended defaults):
- Propose exact updates to the active PR's `intention/NNN-*.{html,md}` (`#goals`, `#non-goals`, `#constraints`, `#journeys`) and any new/superseded `BDR.md` or `adr/` entries.
- Apply those updates only after the user confirms, leaving the branch grounded and ready for single-pass build generation.
