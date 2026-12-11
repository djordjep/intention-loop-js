# A developer's workflow in Cursor

One feature from first conversation to merge, then one escaped bug, in this repository. Each step says who does it: **the developer (manual)**, **the agent** (Cursor chat, using the skills in `.cursor/skills/`), or **the harness** (`npm run …`, no LLM unless stated).

**Scenario:** Maja is a developer on the payment retry board. The ops lead asks: *"Let operators retry several failed payments at once."*

**One rule shapes the whole flow:** the intention, ledger updates, code, tests and runtime config ship in **one pull request**. The intention page stays editable on that branch, so problems found during generation or review can amend it. Merging freezes the whole package together, as the Intention Loop spec requires.

```mermaid
flowchart LR
  T["Call / ticket"] --> D["1. Decisions -> BDR.md"]
  D --> I["2. Intention page (draft on branch)"]
  I --> B["3. Build + gates"]
  B --> R["4. Independent review"]
  R -->|"ESCALATE_LAYER_0"| I
  R --> M["5. Merge = freeze"]
  M -.->|"bug escapes"| X["6. Three doors"]
  X -->|"new numbered page / superseded BDR"| D
```

## 1. Turn the conversation into decisions

| Who | What |
|---|---|
| **Maja (manual)** | Creates branch `feature/003-bulk-retry`, pastes the call notes into Cursor chat: *"log the decisions"*. |
| Agent | `transcript-decisions` proposes ledger lines without writing them. Example: `BDR-010` "Bulk retry is capped at 20 payments per request". It also raises an open question: does bulk retry need a confirmation dialog? |
| **Maja (manual)** | Edits one proposal, rejects one, answers the open question or forwards it to the ops lead, then says *"approved"*. |
| Agent | Appends the approved lines to `BDR.md` (`## Current` / `## Open`). |

The developer supplies the judgment about what the business decided. The agent only writes it down.

## 2. Draft and ground the intention on the same branch

| Who | What |
|---|---|
| **Maja** | *"Create an intention page for bulk retry."* |
| Agent | `intention-page` drafts `intention/003-bulk-retry.html` (or `.md`) with goals, non-goals, constraints citing `BDR-010`, and journeys `J1..J3`, and adds it to `intention/index.html`. |
| **Maja** | *"Grill it."* |
| Agent | `grill-intention` checks the draft against real code and ledgers. Examples: "BDR-008 allows one open job per payment — what happens when the batch includes an already queued payment?" "The schema has no batch id." |
| **Maja (manual)** | Decides the answers and amends the page, or asks the ops lead. |
| Agent (optional) | `agentic-spike` runs a 15-minute throwaway test on an uncertain point. Example: can SQLite claim 20 jobs in one transaction fast enough? It records the result in an ADR and deletes the spike code. |

At this point the page is only a draft on the branch, not a separate pull request.

## 3. Build against it

| Who | What |
|---|---|
| **Maja** | *"Implement intention/003."* |
| Agent | Reads `AGENTS.md` (which sends it to `BDR.md`), writes `app/` code, unit tests, and journey scenarios `e2e/journeys/003-bulk-retry.ts` headed `// Intention: intention/003-bulk-retry.html#J1 \| BDR-010`. |
| Harness | `npm test`, `npm run verify:layer1`, `npm run verify:runtime`. The agent fixes what fails. Typical failures: a raw hex color, an N+1 burst (`sql-per-request` budget), a journey `J2` with no scenario, or text clipped at 360 px. |
| Agent | If a constraint can't be met, it takes one of two exits only. It **conforms locally**, or it **stops and escalates** with evidence. Escalation leads to amending the page on this branch. |
| **Maja (manual)** | Clicks through the real UI. To watch the journeys in her own browser: `CDP_URL=http://localhost:9222 npm run verify:runtime`. |

## 4. Independent review

| Who | What |
|---|---|
| **Maja (manual, once)** | Copies `.env.example` to `.env` and picks a reviewer from a different vendor than the generator: `REVIEW_MODEL`, optional `REVIEW_SECURITY_MODEL`, and `GENERATOR_MODEL` so self-review is refused. |
| **Maja** | Opens the pull request, runs `npm run review` (or asks the agent to use `layered-review`). |
| Harness | Runs deterministic cells (Layer 1, trace budgets, catalogs, incident doors), then one narrow LLM prompt per layer × lens. Findings are `CONFORM_LOCALLY` or `ESCALATE_LAYER_0`. Without a configured reviewer, those cells say `UNVERIFIED`, never `PASS`. |
| Agent | Fixes `CONFORM_LOCALLY` findings and reruns. After 3 rounds with blockers left, the result is `ESCALATE_HUMAN`. |
| **Maja (manual)** | Decides each `ESCALATE_LAYER_0`. Example: "the intention doesn't say whether a partly failed batch counts as success." She amends `003` and `BDR.md` **in this PR**. The diff shows reviewers the intent changed. A changed intent means rerunning `grill-intention` and the review. |

## 5. Merge — and the package freezes

| Who | What |
|---|---|
| **Maja / a teammate (manual)** | Reviews the pull request and merges it. The gates are evidence; they don't approve the change. |
| Harness | From now on `intention/003-bulk-retry.html` exists on `main`. `npm run verify:layer1` fails any later diff that modifies, renames or deletes it (`intention-frozen`). Pages added on a branch stay editable until that branch merges. |

**Why freeze at merge and not earlier or later:**

- *Not earlier:* review is where gaps in the intent surface. The fix belongs in the same package, not in a second page for code that hasn't shipped.
- *Not later:* tests point at `003#J2`. If the page kept changing, old tests would cite promises nobody made.
- *Reproducible:* one commit holds the intent, code, tests and Docker runtime as they were meant together.
- *Explicit:* changing your mind means a new page (`027-…`) and a superseded BDR. That leaves a dated record instead of an edited spec.

## 6. Later: a bug escapes

Support reports that a batch retried one payment twice.

| Who | What |
|---|---|
| **Maja (manual)** | Takes the `x-correlation-id` from the ticket and points the agent at `.logs/runs/<id>.jsonl`. |
| Agent | Fixes the bug. Then `lock-three-doors` and `node harness/reinforce/index.ts new --id INC-002 …` create the incident folder. It saves the fix in reverse as `pre-fix.patch` and adds:<br>• a provenance-stamped regression test<br>• a sharper gate (trace budget or Layer-1 rule)<br>• a new `catalogs/misuse/` or `catalogs/owasp/` scenario<br>• the ledger change. |
| Harness | `npm run reinforce` proves every door. Each must pass on the fix and **fail** with the bug put back. A door that is only declared counts as unproven. |
| **Maja (manual)** | Checks that the incident write-up is true and approves the ledger change. If intention `003` itself was wrong, the fix gets a new numbered page; `003` is never edited. |

`incidents/INC-001-double-retry/` is a real, completed example of this step.

## What stays manual

1. **Business decisions:** approving or rejecting BDR proposals, answering open questions.
2. **Scope:** what goes into the intention page, and accepting its amendments during review.
3. **Escalations:** every `ESCALATE_LAYER_0` and `ESCALATE_HUMAN`.
4. **Reviewer setup:** choosing independent models in `.env` (once).
5. **Experience:** clicking through the real UI. Gates measure geometry and budgets, not taste.
6. **Merge:** reviewing and merging the pull request (which is what freezes the package), and confirming each incident write-up is true.

Everything else is drafting, grounding, coding, tests, traces, gates, review slicing, and proving the three doors. The agent and the harness do that. The human owns intent and judgment; the machines check the work against it.
