-- Intention: intention/001-retry-board.html | BDR-001 | ADR-001
-- Version 0 base. openDb() applies this file, then app/migrations/001-job-leases-run-context.sql,
-- which adds jobs.lease_owner, lease_until, lease_epoch, claims, lookups, intention_ref, run_id
-- and creates login_failures. Those stay in the migration so doctor can see a pending upgrade.
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  customer TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents BETWEEN 1 AND 1000000),
  currency TEXT NOT NULL CHECK (currency IN ('EUR', 'USD')),
  status TEXT NOT NULL CHECK (status IN ('failed', 'queued', 'retrying', 'succeeded', 'abandoned')),
  last_error TEXT,
  idempotency_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS payments_by_tenant ON payments(tenant_id, updated_at);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'done')),
  attempts INTEGER NOT NULL DEFAULT 0,
  run_at INTEGER NOT NULL,
  correlation_id TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(state, run_at);
-- ADR-003 / BDR-008: at most one open retry job per payment, whatever the client does.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_open_per_payment ON jobs(payment_id) WHERE state <> 'done';

CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  attempt INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  http_status INTEGER,
  duration_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attempts_by_payment ON attempts(payment_id);
