-- Audit log of user-triggered operations that feature panels may start (host actions, e.g.
-- recording an inspection). One row per call, refused and replayed calls included. It records
-- who did what, when and how it ended, never the input itself (only its digest). Append-only:
-- the app inserts and reads, nothing updates or deletes rows.

CREATE TABLE action_audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The organization's external id (`tenant-a`) and the user id, as the action saw them.
  tenant_external_id text NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL,
  action_version text NOT NULL,
  -- What started the call: feature, slot, panel and form or button; null for host code.
  trigger jsonb,
  input_digest text NOT NULL,
  idempotency_key text NOT NULL,
  -- succeeded, replayed, denied, invalid_input or failed, with the error code if any.
  outcome text NOT NULL,
  code text,
  trace_id text NOT NULL,
  diagnostic_id text,
  duration_ms integer,
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX action_audit_events_tenant_idx ON action_audit_events (tenant_external_id, occurred_at);
