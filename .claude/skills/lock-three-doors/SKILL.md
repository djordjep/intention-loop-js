---
name: lock-three-doors
description: >-
  Turn an escaped bug's correlation trace, stack trace, or production incident
  into three compounding repository upgrades: (1) a provenance-stamped
  regression test, (2) a zero-token Layer-1 linter/AST/budget rule or sharper
  review check, and (3) a reusable scenario in the matching Layer-5 catalog
  (misuse/, owasp/, ops-and-docs/). Use when fixing an escaped bug, running a
  post-mortem, or asking to reinforce the loop after a defect.
---

# Lock Three Doors (Escaped-Bug Reinforcer)

> *Reference proposal default — needs battle-testing across stacks and linter ecosystems.*

In traditional workflows, *every bug got a unit test*. When code is generated at high speed, a single local regression test only patches one call site while agents repeat the same *class* of mistake next week. Every escaped defect must upgrade **three places at once**.

## Step 1: Pair what ran with what was meant

1. **Read the failure evidence:** Load `.logs/runs/<correlation_id>.jsonl` (if available), the stack trace / reproduction steps, and the failing code path.
2. **Locate the original intent:** Check `git log` / test provenance comments (`Intention: ... | BDR-...`) on the touched files to find the merged `intention/NNN-*.{html,md}`, `BDR.md` entries, and `adr/` records that governed that behavior.
3. **Name the exact missed seam** in two sentences:
   - *Was the intent ambiguous or silent?* (Note if a `BDR.md` clarification is also needed — do not mutate an already-merged `intention/NNN-*` file!)
   - *Which verification cell (`Layer × Lens`) let the defect slip through?*

## Step 2: Propose & implement the Three Doors

Design all three upgrades matched to the repository's actual stack and surface:

### Door 1 — Codebase fix & provenance-stamped regression test
- Fix the defect cleanly.
- Add a focused regression test that fails before the fix and passes after.
- Stamp Day-90 reverse provenance directly above the test block so future agents never delete it as an "accidental leftover":
  ```ts
  // Intention: intention/014-checkout-retry.html#J1 | BDR-014 | Bug: double-charge on pre-hydration click
  ```

### Door 2 — Sharper automated gate (prefer 0-token Layer 1 first)
Ask: *How do we catch this entire class of defect mechanically on every future diff?*
- **First choice (0 LLM tokens):** Add or tighten a deterministic check — e.g., an ESLint / Semgrep / Ruff / Clippy AST ban, a TypeScript branded type, a SQL query-count / timeout budget assertion on `.logs/runs/*.jsonl`, or a Stylelint CSS rule.
- **Fallback (when purely semantic):** Tighten the relevant Layer-2/3/4 review prompt or repo `AGENTS.md` / checklist rule with one concrete verifiable check.

### Door 3 — Permanent Layer-5 verification catalog scenario
Promote the trigger condition into the **purpose-scoped catalog that matches the project's surface** (creating the lightweight folder/test entry if the repo is starting its first catalog):
- **Web / UI timing, state, or input chaos** → `misuse/` (e.g., pre-hydration double-submit, hostile `localStorage`, Unicode homoglyphs, mid-flight network drop).
- **API, auth, tenant isolation, or payload abuse** (including API-only repos with no browser UI) → `owasp/` (e.g., cross-tenant ID swap, oversized/malformed payload, replay/rate burst).
- **Config, migration, CLI, or upstream timeout drift** → `ops-and-docs/` (e.g., literal `README.md` command check, bounded dependency retry check).

*(If the bug was a pure internal calculation typo with zero cross-feature applicability, say so explicitly rather than inventing artificial catalog bloat — propose Doors 1 & 2 and confirm skipping Door 3 with the user.)*

## Step 3: Verify all three doors

Run the regression test, the new Layer-1 linter/budget check, and the catalog test suite so all three doors are proven green before finishing.
