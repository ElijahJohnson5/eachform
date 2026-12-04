-- Internal notes on a job: short staff-only remarks (e.g. why a customer issue was resolved after
-- the job was completed). Written by the `jobs.addInternalNote` host action. A note is
-- idempotent per organization and request key: a retried call with the same key finds the note
-- it wrote instead of adding a second one. Insert-only.

CREATE TABLE job_notes (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants (id),
  job_id text NOT NULL REFERENCES jobs (id),
  author_id text NOT NULL REFERENCES users (id),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 500),
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX job_notes_job_idx ON job_notes (tenant_id, job_id, created_at);
