# Business Decision Records (BDRs)

Product rules for the **Retry Board** reference app. Technical choices live in `adr/`.

## Current

- BDR-001 | 2026-12-11 | decision | Each workspace sees and acts only on its own payments; the workspace is derived from the session, and a payment ID from another workspace answers 404 (never 403) so IDs cannot be enumerated. | from: intention/001-retry-board.html
- BDR-002 | 2026-12-11 | constraint | One manual retry gets at most 3 acquirer attempts in total, spaced by exponential backoff; after the third failed attempt the payment is Abandoned and shows the last reason. | from: intention/002-bounded-retry-worker.md
- BDR-004 | 2026-12-11 | constraint | Customer names accept any single script (Latin, Cyrillic, Greek, ...) but reject words that mix scripts (homoglyph spoofing) and invisible or bidi-control characters. | from: intention/001-retry-board.html
- BDR-005 | 2026-12-11 | constraint | Amounts are integer minor units from 1 to 1,000,000 in EUR or USD only. | from: intention/001-retry-board.html
- BDR-006 | 2026-12-11 | constraint | Sessions expire after 8 hours; 5 failed sign-ins for one email within a minute block that email until the minute ends. | from: intention/001-retry-board.html
- BDR-008 | 2026-12-11 | constraint | The server guarantees at most one open retry job per payment no matter how many clicks, tabs, or API calls arrive; disabling the button is a convenience, not the safeguard. | from: incidents/INC-001-double-retry/README.md
- BDR-009 | 2026-12-11 | decision | Hard declines (HTTP 402 from the acquirer) are never retried automatically; the payment is Abandoned after that single attempt. | from: intention/002-bounded-retry-worker.md

## Open

- BDR-007 | 2026-12-11 | question | Should an Abandoned payment notify the end customer by email, and who owns that template? | from: intention/002-bounded-retry-worker.md

## Superseded

- BDR-003 -> superseded by BDR-008 | 2026-12-11 | Previously the Retry button being disabled while its request was in flight was treated as the double-charge safeguard; INC-001 showed two tabs or an API retry bypass it. | from: incidents/INC-001-double-retry/README.md
