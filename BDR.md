# Business Decision Records (BDRs)

Product rules for the **Retry Board** reference app. Technical choices live in `adr/`.

## Current

- BDR-001 | 2026-12-11 | decision | Each workspace sees and acts only on its own payments; the workspace is derived from the session, and a payment ID from another workspace answers 404 (never 403) so IDs cannot be enumerated. | from: intention/001-retry-board.html
- BDR-002 | 2026-12-11 | constraint | One manual retry gets at most 3 acquirer attempts in total, spaced by exponential backoff; after the third failed attempt the payment is Abandoned and shows the last reason. | from: intention/002-bounded-retry-worker.md
- BDR-004 | 2026-12-11 | constraint | Customer names accept any single script (Latin, Cyrillic, Greek, ...) but reject words that mix scripts (homoglyph spoofing) and invisible or bidi-control characters. | from: intention/001-retry-board.html
- BDR-005 | 2026-12-11 | constraint | Amounts are integer minor units from 1 to 1,000,000 in EUR or USD only. | from: intention/001-retry-board.html
- BDR-008 | 2026-12-11 | constraint | The server guarantees at most one open retry job per payment no matter how many clicks, tabs, or API calls arrive; disabling the button is a convenience, not the safeguard. | from: incidents/INC-001-double-retry/README.md
- BDR-009 | 2026-12-11 | decision | Hard declines (HTTP 402 from the acquirer) are never retried automatically; the payment is Abandoned after that single attempt. | from: intention/002-bounded-retry-worker.md
- BDR-010 | 2026-12-11 | constraint | A retry charges the card at most once, no matter how many worker processes run, restart, or overlap. | from: intention/003-durable-jobs-and-run-signature.md
- BDR-011 | 2026-12-11 | decision | When the acquirer's answer is unknown, the system checks whether the charge happened before trying again; it never retries blind. | from: intention/003-durable-jobs-and-run-signature.md
- BDR-012 | 2026-12-11 | constraint | The 3-attempt cap counts every attempt that reached the acquirer, including ones interrupted by a crash; a job that crashes workers 3 times is Abandoned with reason worker_crash_loop. | from: intention/003-durable-jobs-and-run-signature.md
- BDR-013 | 2026-12-11 | constraint | Sessions expire after 8 hours; 5 failed sign-ins for one email within a minute block that email across all app instances until the minute ends. | from: intention/003-durable-jobs-and-run-signature.md
- BDR-014 | 2026-12-11 | decision | The app runs on one host with any number of processes sharing one SQLite database; multi-host (Postgres, Redis) is out of scope until a new decision says otherwise. | from: chat
- BDR-015 | 2026-12-11 | decision | When the last attempt's outcome is unknown, the payment stays Retrying with reason outcome_unknown and is settled only by up to 3 lookups, never by another charge: Succeeded if the charge is found, otherwise Abandoned with upstream_timeout. Lookups are not attempts under BDR-002. | from: chat

## Open

- BDR-007 | 2026-12-11 | question | Should an Abandoned payment notify the end customer by email, and who owns that template? | from: intention/002-bounded-retry-worker.md

## Superseded

- BDR-003 -> superseded by BDR-008 | 2026-12-11 | Previously the Retry button being disabled while its request was in flight was treated as the double-charge safeguard; INC-001 showed two tabs or an API retry bypass it. | from: incidents/INC-001-double-retry/README.md
- BDR-006 -> superseded by BDR-013 | 2026-12-11 | Previously the sign-in limit did not say whether it was shared across app instances, and the code counted failures per process. | from: intention/001-retry-board.html
