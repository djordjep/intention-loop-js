---
name: transcript-decisions
description: >-
  Distill a conversation transcript, call notes, chat export, or owner-authored
  intention page into proposed Business Decision Records (BDR-NNN) in BDR.md
  and wait for human approval before writing. Use when the user provides a
  transcript, meeting notes, chat log, or draft intention page and wants
  product or business decisions, constraints, or open questions recorded for
  coding agents. Not for technical ADRs. Ensures AGENTS.md contains the BDR
  reading rule on approved writes.
---

# Transcript Decisions (`BDR.md`)

> *Reference proposal default — evolved from standalone `transcript-decisions`.*

A **BDR** (Business Decision Record) is the product-domain twin of an **ADR**. `BDR.md` holds product and business choices, constraints, and open questions. Technical design choices belong in `adr/`, not here.

The transcript or intention page is evidence; `BDR.md` is the binding ledger executing agents follow. **Always propose in chat first and write files only after explicit user approval.**

## Target files

Use the repository the user names (or the git root containing the source file; ask if unclear).

| File | Role |
|---|---|
| Source transcript or `intention/NNN-*.{html,md}` | Evidence. Read it; never paste raw transcripts into `BDR.md`. |
| `BDR.md` at repo root *(fallback: existing `DECISIONS.md`)* | Binding ledger (`## Current`, `## Open`, and `## Superseded` while small). If the repo already has `DECISIONS.md` and no `BDR.md`, keep using `DECISIONS.md` unless asked to rename. |
| `BDR-HISTORY.md` at repo root | Superseded entries after a split (newest at bottom; absent until split). |
| `AGENTS.md` at repo root | Must contain the single BDR check line below. |

## Reading long ledgers without wasting context

Count lines before reading. Under 200 lines, read `BDR.md` in full. At 200+ lines:

- **Read `## Current` and `## Open` in full** (using `offset`/`limit` chunks if long). Never skim latest-first on active sections — line 1 in `Current` is still binding.
- **Read `## Superseded` / `BDR-HISTORY.md` from the end** (negative `offset`, `limit` ~150), walking upward up to 400 lines or stopping once the topic matches. Note if older history was skipped.
- If `## Current` + `## Open` exceed 150 lines, move all `## Superseded` lines into `BDR-HISTORY.md` on the next approved write.

## Workflow: propose, then stop

1. Read the transcript or intention page the user named.
2. Read `BDR.md` (and `BDR-HISTORY.md` / `AGENTS.md` if present) to find the highest existing `BDR-NNN` number and check for contradictions.
3. Post the structured proposal in chat. **Do not create or edit files yet.**
4. Wait for approval. Write only the lines the user approved (applying any wording edits). `"No"` writes nothing.

## What qualifies as a BDR line

Keep a line only when the source settles (or explicitly leaves open) a product/business rule in one concise sentence:

- **`decision`** — a product or scope choice someone agreed to.
- **`constraint`** — a business, legal, UX, or scope boundary that stays in force.
- **`question`** — an unresolved product question (never file an open question as a decision, and never supersede an active line on silence).

Skip small talk, status updates, restatements of active `Current` lines, and pure technical/code choices (flag technical choices as candidate `ADR`s instead of inventing them here).

## Proposal format in chat

Assign sequential IDs continuing from the ledger's highest `BDR-NNN` (starting at `BDR-001`):

```markdown
### Keep (add to Current)
- BDR-014 | 2026-12-11 | decision | Retry failed card charges up to 3 times over 24h before canceling the order. | from: calls/2026-12-11.txt
- BDR-015 | 2026-12-11 | constraint | Do not store raw card metadata outside Stripe customer vault. | from: calls/2026-12-11.txt

### Supersede (move from Current to Superseded)
- BDR-004 -> superseded by BDR-014 | 2026-12-11 | Previously canceled orders immediately on first card decline. | from: calls/2026-12-11.txt

### Open (add to Open)
- BDR-016 | 2026-12-11 | question | Should enterprise invoice accounts get a 7-day grace window? | from: calls/2026-12-11.txt

### Candidate ADRs (not written to BDR.md)
- Idempotency key storage and webhook deduplication table design -> belongs in `adr/`.

### Drop
- "Maybe add Apple Pay next spring" — brainstorm only, not agreed.
```

Use `from: chat` when the user pasted text directly.

## Writing approved entries & `AGENTS.md` check line

Create `BDR.md` on first use with `# Business Decision Records (BDRs)` and `## Current`, `## Open`, `## Superseded`. Move superseded or answered-question lines to `## Superseded` (or `BDR-HISTORY.md` post-split) with `-> superseded by BDR-NNN | YYYY-MM-DD | ...` — never delete historical lines.

On the same approved write, ensure `AGENTS.md` contains this exact line once (updating any older `DECISIONS.md` line only if the repo uses `BDR.md`):

`Read BDR.md Current and Open in full before changing scope or behavior; read Superseded or BDR-HISTORY.md from the end, newest first, and stop once the topic has a matching entry.`
