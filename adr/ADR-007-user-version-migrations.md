# ADR-007: Forward migrations tracked by `PRAGMA user_version`

- **Status:** Accepted
- **Date:** 2026-12-11
- **Related Intention / BDR:** `intention/003-durable-jobs-and-run-signature.md#J9` · `ADR-001`

## Context

`schema.sql` used only `CREATE TABLE IF NOT EXISTS`, so new columns never reached an existing database. Intention 003 adds lease, trace-context, and limiter state to databases that already hold open jobs.

## Decision

1. `app/schema.sql` stays the version-0 baseline and keeps running on every open (idempotent).
2. Numbered files `app/migrations/NNN-name.sql` are applied in order when `PRAGMA user_version < NNN`, each inside its own `BEGIN IMMEDIATE` transaction that re-reads `user_version` first and ends with `PRAGMA user_version = NNN`. Two processes booting together therefore apply each migration once.
3. Migrations run at `migrate` and at boot (`openDb`). Migration 1 (`001-job-leases-run-context.sql`) adds `jobs.lease_owner`, `lease_until`, `lease_epoch`, `claims`, `lookups`, `intention_ref`, `run_id`, and the `login_failures` table. Existing `running` jobs have `lease_until IS NULL` and are reclaimable immediately.
4. `doctor` stays read-only: it opens the file with `readOnly: true`, reports `schema_version`, `latest_version`, and `pending_migrations`, and exits 1 naming the first pending migration.

## Options Rejected

1. **A migration library** — zero runtime dependencies is a property of this reference app (`ADR-001`).
2. **A `schema_migrations` table** — `user_version` lives in the database header, costs nothing, and is atomic with the migration transaction.
3. **Down migrations** — rollback is a forward fix; nullable added columns keep the 002 release able to read the database.

## Confirmation (Layer 1 / Layer 4 Check)

`tests/unit/cli.test.ts` upgrades a version-0 fixture with an open job, checks columns, `user_version`, and that `doctor` fails before and passes after; runtime journey `003-durable-jobs#J9` runs the documented commands against an N-1 fixture.
