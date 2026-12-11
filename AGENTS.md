# Agent instructions

Read BDR.md Current and Open in full before changing scope or behavior; read Superseded or BDR-HISTORY.md from the end, newest first, and stop once the topic has a matching entry.

- Substantial or spatial changes start as a new numbered page in `intention/` (HTML or Markdown). Merged pages are frozen; never edit them.
- `harness/` must never import from `app/`, `e2e/`, `catalogs/`, or `tests/` (ADR-002). `npm run verify:layer1` enforces this.
- Before handing work back: `npm test && npm run verify:layer1 && npm run verify:runtime`.
- On a constraint conflict take one of two exits: conform locally, or stop and escalate to the human (ESCALATE_LAYER_0) with the evidence.
- Escaped bugs get three doors (regression test, sharper gate, catalog entry); see `incidents/` and `npm run reinforce`.
