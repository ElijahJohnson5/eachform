-- Inspection evidence the host records about a job: a completed inspection checklist and a
-- supervisor approval. Both are authoritative host records, written only through the host's own
-- services (RBAC and tenant scoping), never by extension code or browser-supplied flags. Rows are
-- insert-only: once recorded, evidence is not edited or withdrawn, and the writers take the job
-- row lock, so they serialize with job completion.

CREATE TABLE job_checklists (
  job_id text PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  completed_by text NOT NULL REFERENCES users (id),
  completed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX job_checklists_tenant_id_idx ON job_checklists (tenant_id);

-- Only supervisors and admins may approve (enforced in src/server/jobs/evidence.ts).
CREATE TABLE job_approvals (
  job_id text PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  approved_by text NOT NULL REFERENCES users (id),
  approved_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX job_approvals_tenant_id_idx ON job_approvals (tenant_id);
