# INC-001 — Double charge on a retried payment

**What ran:** `trace.jsonl` (correlation `inc001_prod_ana_7f3a2c`) was captured from the pre-fix code (`pre-fix.patch` applied) with `reproduce.ts`: Ana had the board open in two tabs on a slow connection and clicked **Retry** on *Nordwind GmbH* in both. Both requests answered `202`, the trace shows **two `job_enqueue` spans for `payment:1`**, and the sandbox acquirer recorded two charges. No 5xx, no error span — a green run hiding a double charge.

**What was meant:** `intention/001-retry-board.html#J2` (frozen) promised one retry per click and relied on `BDR-003` (button disabled while in flight). That only protects one tab.

**Seam:** `POST /api/payments/:id/retry` did *read status → await body → write*. Every request whose body arrived late passed the read before any write. The intent was silent about server-side idempotency, so the ledger changed (`BDR-003` superseded by `BDR-008`, plus `ADR-003`) instead of editing the merged page.

## Three doors

| Door | Artifact | Proof |
|---|---|---|
| 1 · Regression test | `tests/regression/inc-001-double-retry.test.ts` | passes on HEAD, **fails** with `pre-fix.patch` applied |
| 2 · Sharper gate | trace budget `open-jobs-per-entity` (`max_open_jobs_per_entity: 1`) on every scenario trace | flags the captured `trace.jsonl` |
| 3 · Catalog entry | `catalogs/misuse/double-submit.ts` (two tabs × 15 clicks, 15× API burst, 15 slow-body clients) | passes on HEAD, **fails** with `pre-fix.patch` applied |

`npm run reinforce` re-proves all of this in a scratch copy; `npm run reinforce:check` runs the fast checks only.

## Reproduce by hand

```bash
git apply incidents/INC-001-double-retry/pre-fix.patch
PORT=4000 ACQUIRER_PORT=4100 DB_PATH=/tmp/inc001.db node app/main.ts &
node incidents/INC-001-double-retry/reproduce.ts http://127.0.0.1:4000 http://127.0.0.1:4100   # exit 1: acquirer_charges 2
kill %1 && git apply -R incidents/INC-001-double-retry/pre-fix.patch
```
