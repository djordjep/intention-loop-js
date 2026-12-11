---
name: intention-page
description: >-
  Draft or update a PR-frozen intention page (HTML visual canvas or Markdown +
  Mermaid) for one substantial software change, keep its catalog index and
  BDR/ADR citations aligned, and skip ceremony on small fixes or clear defects.
  Use when the user asks to create an intention page, propose a feature with
  intention-loop, update intention/index, or explain how to structure an
  intention proposal.
---

# Intention Page (PR-Frozen Proposal)

> *Reference proposal default — tune to your team's repository conventions.*

An **intention page** proposes **one substantial, non-obvious, or spatial change** before application code is generated. **Specification**, **Intention**, and **Ticket** are three separate jobs — never collapse them.

## Step 1: Triage first (protect developer flow)

Before creating a file, ask whether an intention page earns its keep:

- **Skip the page** when the request is a clear bug with a stack/correlation trace, a routine support ticket, or a small bounded edit human hands can finish in five minutes. Tell the user directly: *"This is clear and bounded — skip the intention page and handle it straight from the ticket/trace."*
- **Write an intention page** only when boundaries, user journeys, visual layout, or product/technical trade-offs need upfront alignment.

## Step 2: Lifecycle & format rules

1. **Numbered, PR-scoped, frozen on merge:**
   - Name files sequentially: `intention/NNN-short-slug.html` (or `.md`), e.g. `intention/014-checkout-retry.html`, listed in `intention/index.html` (or `index.md`).
   - While on its authoring branch/PR, update the page freely during codebase grounding, spikes, and escalations.
   - **Never mutate an already-merged page** to reflect new scope months later. Merged pages are immutable commit history; open `intention/027-...` for follow-up changes and update status in the index.
2. **Format is optional (match the repo or ask once):**
   - **Static HTML (`.html`, default visual canvas):** Best for spatial UI/UX proposals, side-by-side wireframes, and custom SVG diagrams independent of Git-host styling. Copy structure from [template.html](template.html). Remind reviewers to view the **rendered page** (local open or commit-pinned preview URL), not raw HTML diff tags.
   - **Markdown + Mermaid (`.md`, Git-native option):** Best for API/backend/CLI changes or teams sharing a single Git host (GitHub/GitLab) where everyone already sees the exact same rendered Markdown + Mermaid view in PRs. Copy structure from [template.md](template.md).
3. **No raw chat dumps:** Never paste Slack/Discord threads or call transcripts into the page. Distill durable rules into `BDR.md` or `adr/` first.

## Step 3: Required deterministic hooks (and why they exist)

Whether you author the file directly or coach a human authoring their own draft, always include these four sections and **briefly explain the reasoning** when guiding a new author:

| HTML hook | Markdown heading | Why it is required |
|---|---|---|
| `id="goals"` | `## Goals` | Gives Layer-0 reviewers an exact positive scope boundary without guessing from prose. |
| `id="non-goals"` | `## Non-Goals` | Prevents helpful agents from gold-plating adjacent modules or silently widening blast radius. |
| `id="constraints"` (`data-bdr`, `data-adr`) | `## Constraints` (`BDR-NNN`, `ADR-NNN`) | Links this change to binding business (`BDR.md`) and architectural (`adr/`) ledgers so future agents see *why* limits exist. |
| `id="journeys"` + `<article data-journey="J1">` | `## Journeys` + `### J1: <Title>` | Gives Layer-5 E2E runners and test provenance comments stable, addressable IDs (`intention/014-...#J1`). |

## Step 4: Keep ledgers (`BDR.md` and `adr/`) aligned

Check whether `BDR.md` (or legacy `DECISIONS.md`) and `adr/` exist at the repo root:

1. **Client/product call moved intent** → propose the `BDR.md` line first and wait for approval → then author/update the active PR intention citing `BDR-NNN`.
2. **User authored the intention draft first** → read their draft and propose matching `BDR.md` (and `adr/` if structure moved) entries for approval before merge.
3. **Technical limit discovered mid-spike or mid-build** → record `ADR-NNN` → update the active PR intention citing `ADR-NNN` (and `BDR.md` if product behavior changed).

## Step 5: Hand-off

Once the draft page and ledger citations are ready, suggest running codebase grounding (`grill-intention`, if used) or reviewing the rendered preview before generating application code.
