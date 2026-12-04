-- Host-local enforcement of mandatory guards (ADR-0021): which guard set the app requires for an
-- organization's hook, through which runtime instances (the fleet), and in which state.
--
-- `open`: completions are evaluated on a fleet member and committed only with that member's
-- evaluation receipt for exactly the active guard set at `generation` or later. `staging`: a
-- candidate is staged and completions are refused until every fleet member attests readiness
-- for it and an operator activates it. `blocked`: an activation was refused; completions stay
-- refused (with `message`) until a candidate activates. `suspended`: the emergency stop;
-- completions are refused until a candidate is staged and activated. Organizations without a row
-- are not enforced through a fleet (levels 1-3, or no mandatory guard).
--
-- Completions read the row, evaluate, then lock it FOR SHARE and re-check it; rollout steps lock
-- it FOR UPDATE. Management is never on this path.

CREATE TABLE guard_enforcement (
  tenant_id text NOT NULL REFERENCES tenants (id),
  hook text NOT NULL,
  state text NOT NULL CHECK (state IN ('open', 'staging', 'blocked', 'suspended')),
  -- The active guard set and the lowest generation that may serve it (0 / NULL: none yet).
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  guard_set text,
  guards jsonb NOT NULL DEFAULT '[]',
  -- The staged candidate.
  candidate_generation bigint CHECK (candidate_generation > 0),
  candidate_guard_set text,
  candidate_guards jsonb,
  -- The runtime instances every one of which must attest readiness before activation.
  fleet text[] NOT NULL CHECK (cardinality(fleet) <= 16),
  message text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, hook),
  CHECK (state <> 'open' OR guard_set IS NOT NULL)
);

-- The latest readiness attestation of each fleet member (the token as received, re-verified at
-- activation). A completion's receipt must name the instance and boot recorded here.
CREATE TABLE guard_readiness (
  tenant_id text NOT NULL,
  hook text NOT NULL,
  member text NOT NULL,
  instance text NOT NULL,
  boot text NOT NULL,
  generation bigint NOT NULL,
  guard_set text NOT NULL,
  lease_not_after bigint NOT NULL,
  challenge text NOT NULL,
  attestation text NOT NULL,
  attested_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, hook, member),
  FOREIGN KEY (tenant_id, hook) REFERENCES guard_enforcement (tenant_id, hook) ON DELETE CASCADE
);

-- One row per completion committed through the fleet, keyed by the receipt's digest: a receipt
-- authorizes at most one completion (a replay violates the key).
CREATE TABLE guard_completion_receipts (
  receipt_sha256 text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants (id),
  job_id text NOT NULL REFERENCES jobs (id),
  hook text NOT NULL,
  member text NOT NULL,
  instance text NOT NULL,
  boot text NOT NULL,
  generation bigint NOT NULL,
  guard_set text NOT NULL,
  trace_id text NOT NULL,
  receipt text NOT NULL,
  completed_by text NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX guard_completion_receipts_job_idx ON guard_completion_receipts (tenant_id, job_id);

-- Append-only audit of rollout steps (staged, attested, activated, refused, suspended).
CREATE TABLE guard_enforcement_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants (id),
  hook text NOT NULL,
  event text NOT NULL,
  state text NOT NULL,
  generation bigint,
  guard_set text,
  detail text,
  operator text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX guard_enforcement_events_idx ON guard_enforcement_events (tenant_id, hook, id);
