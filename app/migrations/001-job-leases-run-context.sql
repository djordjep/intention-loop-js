-- Intention: intention/003-durable-jobs-and-run-signature.md#J9 | BDR-010 | BDR-012 | BDR-013 | ADR-004 | ADR-005 | ADR-006 | ADR-007
-- Epoch-fenced leases (ADR-004). Existing 'running' jobs have lease_until NULL and are reclaimable at once.
ALTER TABLE jobs ADD COLUMN lease_owner TEXT;
ALTER TABLE jobs ADD COLUMN lease_until INTEGER;
ALTER TABLE jobs ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0;
-- Consecutive claims without a recorded outcome (BDR-012 crash loop).
ALTER TABLE jobs ADD COLUMN claims INTEGER NOT NULL DEFAULT 0;
-- Lookup-only reconciliations after an unknown final outcome (BDR-015).
ALTER TABLE jobs ADD COLUMN lookups INTEGER NOT NULL DEFAULT 0;
-- Trace context restored by the worker (ADR-005).
ALTER TABLE jobs ADD COLUMN intention_ref TEXT;
ALTER TABLE jobs ADD COLUMN run_id TEXT;

CREATE INDEX attempts_by_job ON attempts(job_id, id);

-- Shared fixed-window sign-in limiter (BDR-013, ADR-006).
CREATE TABLE login_failures (
  email TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
CREATE INDEX login_failures_by_reset ON login_failures(reset_at);
