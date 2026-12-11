# Layered Review — Context Slices, Matrix & Verdict Reference

## 1. Strict context slice per layer (Parnas information hiding)

| Layer | Allowed input to reviewer | Explicitly excluded |
|---|---|---|
| **0 · Intent** | Active `intention/NNN-*.{html,md}` (`#goals`, `#non-goals`, `#constraints`, `#journeys`) or ticket + diff file/route summary + `BDR.md` (`Current`). | Builder chat transcript, unrelated module bodies. |
| **1 · Form** | Deterministic compilers, typecheckers, linters, token/CSS gates, secret scanners (0 LLM tokens). | LLM opinion on settled formatting/lints. |
| **2 · Local** | Changed function/module body + its direct types/contract + its unit test. | Routing tables, other modules, `BDR.md` debates, builder chat. |
| **3 · Wiring** | Changed public interfaces, DTO/OpenAPI/GraphQL schemas, DB migrations, caller signatures, upward 1-line facts from Layer 2, `adr/` + `BDR.md` (`Current`). | Internal function bodies of leaf modules. |
| **4 · Runtime** | `.logs/runs/<correlation_id>.jsonl` spans (SQL counts, durations, retries, errors) + Playwright/CDP DOM geometry & CPU/memory digest (if UI exists). | Speculative guesses when no runtime trace was captured (`UNVERIFIED`). |
| **5 · Use** | Active `intention/NNN-*` (`#journeys`), E2E & active catalog results (`misuse/`, `owasp/`, `ops-and-docs/`), touched `README.md`/CLI docs. | Internal implementation rationalizations. |

## 2. The Layers × Lenses questions

| Layer | Correctness | Security `(S)` *(route specialized security model when available)* | History (`BDR.md` / `adr/` / `git log`) | Reversibility |
|---|---|---|---|---|
| **1 · Form** | Parses, typechecks, passes linters? | Secrets, unsafe eval/SQL string concat, banned APIs? | Reintroduces a banned legacy pattern? | Diff small and isolated enough to revert? |
| **2 · Local** | Matches contract, nulls, off-by-one, local loop cost? | Validates untrusted input and fails closed? | Undoes an earlier regression fix (`Intention:`/`BDR-` header)? | Mutates persisted state irreversibly? |
| **3 · Wiring** | Callers' assumptions and DTO schemas still hold? | Every trust/tenant boundary authenticated & authorized? | Violates an active `BDR-NNN` or `ADR-NNN`? | Backward-compatible across rolling deploy? |
| **4 · Runtime** | Races, N+1 queries, silent retries, missing timeouts, DOM clipping? | Resource exhaustion, missing rate limits, secrets in `.jsonl` logs? | Repeats a known incident pattern? | Kill-switchable via config/flag without redeploy? |
| **5 · Use** | All `#journeys` and `README.md` commands work end to end? | Cross-tenant ID swap (`owasp/`) or hostile state (`misuse/`) blocked? | Breaks external integrations or user habits? | Clean user state recovery after rollback? |

## 3. Output report shape

Return a concise human summary backed by structured cell verdicts:

```markdown
### Preflight & Model Independence
- Layer-1 tools: PASS (`tsc`, `eslint`)
- Evidence: `intention/014-checkout.html` (present), `BDR.md` (present), `.logs/runs/j1.jsonl` (missing -> Layer 4 UNVERIFIED)
- Reviewer seat: `qwen2.5-coder-32b` (default) / `sec-reasoning-model` (Security lens) — distinct from generator

### Findings
1. [BLOCKER | Layer 3 x Security | CONFORM_LOCALLY] `src/routes/orders.ts:48` — `POST /orders/:id/retry` checks session auth but omits `tenant_id` ownership check (`BDR-009`).
2. [ESCALATION | Layer 3 x History | ESCALATE_LAYER_0] `src/billing/retry.ts:19` — Adds 5th retry attempt, conflicting with `BDR-014` (max 3 retries over 24h).

### Cell Grid
- L2 x Correctness: PASS | L2 x Security: PASS
- L3 x Correctness: PASS | L3 x Security: FAIL | L3 x History: ESCALATE
- L4 x *: UNVERIFIED (no correlation trace captured)
```
