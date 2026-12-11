---
name: layered-review
description: >-
  Run a capability-gated, Parnas-isolated code review across Layers 0-5 and
  four lenses (Correctness, Security, History, Reversibility) without leaking
  builder chat context, routing to independent/specialized review models or
  clean subagents. Use when the user asks for a layered review, independent PR
  falsification, security/history/runtime review of a branch, or Intention Loop
  Step 7 verification.
---

# Layered Review (Layers × Lenses)

> *Reference proposal default — needs battle-testing across model routers and stack harnesses.*

Single-window "review this whole PR" prompts drown models in noise and share the builder's blind spots. This skill slices review by **what context is loaded (Layers 0–5)** and **what question is asked (4 Lenses)** — defining every reviewer by what it is *not* shown.

See [matrix-reference.md](matrix-reference.md) for the exact retriever inputs, 20-cell matrix questions, and JSON verdict shape.

## Step 1: Capability preflight (`UNVERIFIED` over fake green)

Inspect the repository before reviewing and record preflight truth honestly:

- **Layer 1 deterministic tools:** Run native typecheck/lint/test-compile gates first (`tsc`, `eslint`, `stylelint`, `ruff`, `mypy`, `cargo clippy`, `golangci-lint`). If Layer 1 fails, stop and report — do not burn review tokens on broken syntax/types.
- **Artifact check:** Check whether `intention/NNN-*` (or a ticket/issue description), `BDR.md` (or `DECISIONS.md`), `adr/`, runtime trace `.logs/runs/<correlation_id>.jsonl`, and purpose-scoped catalogs (`misuse/`, `owasp/`, `ops-and-docs/`) exist.
- **Rule:** Any cell whose required evidence is missing MUST be reported as `UNVERIFIED` (with a one-line note on what artifact is absent) — **never** marked `PASS`.

## Step 2: Risk-classify which cells to execute

Do not run all 20 cells on a trivial diff:

- **Low risk** (copy, isolated helper, docs): Layer 1 tools + `Layer 2 × Correctness` (+ `Layer 5 × Correctness` if `README.md`/CLI changed).
- **Medium risk** (feature route, UI component, query): Layer 1 + `Layer 2` (Correctness, Security) + `Layer 3` (Correctness, History, Reversibility) + `Layer 4/5` if runtime trace exists.
- **High risk** (auth, billing, tenant isolation, migrations, concurrency): Full active grid across Layers 1–5 × all 4 Lenses.

## Step 3: Enforce model separation & Parnas context isolation

1. **Prefer a configured external harness / independent model router first:**
   - If the repo provides a review command (e.g., `npm run review`, `harness/review`) or external model env vars (`REVIEW_BASE_URL`, `REVIEW_MODEL`, `REVIEW_SECURITY_MODEL`) pointing to a **different vendor/model than the builder** (and specialized security/reasoning models for the `Security` lens), execute that runner so generator ≠ reviewer separation is real.
2. **Subagent fallback (when running purely inside an IDE/CLI agent):**
   - Spawn fresh, isolated review subagents **per layer slice** — passing **only** the file/contract/trace slice listed in [matrix-reference.md](matrix-reference.md) and **zero builder chat history**.
   - Explicitly note in the output header if subagents ran on the host IDE's model rather than a separate vendor/specialized security model (`model_independence: "same-host-isolated-context"`).
3. **Two-way summary pass:**
   - Leaf reviewers (Layer 2) emit 1–2 line upward contract facts (e.g., *"adds synchronous external HTTP call; mutates order status"*). Pass only those compact facts + interface files to Layer 3 (Wiring) and Layer 4 (Runtime) — never full function bodies.

## Step 4: Deduplicate, classify action, and cap at 3 rounds

- Merge findings hitting the same `file:line` across multiple lenses (multi-lens overlap = **high-confidence blocker**).
- Tag every non-passing finding with one of two exits only:
  - `CONFORM_LOCALLY` — implementation bug or rule drift fixable inside Layers 1–4.
  - `ESCALATE_LAYER_0` — genuine conflict requiring a human decision to update `intention/NNN-*`, `BDR.md`, or `adr/`.
- **3-round cap:** Never run more than 3 automated fix-and-re-review cycles on the same diff; escalate unresolved friction to the human author.
