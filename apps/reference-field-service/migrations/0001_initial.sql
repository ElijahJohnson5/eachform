-- Organizations, users, memberships, sessions, API tokens, jobs and job photos.

CREATE TYPE membership_role AS ENUM ('technician', 'supervisor', 'admin');
CREATE TYPE job_kind AS ENUM ('commercial', 'standard');
CREATE TYPE job_status AS ENUM ('scheduled', 'in_progress', 'completed');

CREATE TABLE tenants (
  id text PRIMARY KEY,
  external_id text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id text PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(email)),
  name text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role membership_role NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id)
);
CREATE INDEX memberships_user_id_idx ON memberships (user_id);

-- Session and API token ids/hashes are sha256 hex digests of the secret; the secret itself is
-- never stored.
CREATE TABLE sessions (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);

CREATE TABLE api_tokens (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE jobs (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  title text NOT NULL,
  kind job_kind NOT NULL,
  value_cents integer NOT NULL CHECK (value_cents >= 0),
  status job_status NOT NULL DEFAULT 'scheduled',
  customer_name text NOT NULL,
  site_address text NOT NULL,
  scheduled_for date NOT NULL,
  assigned_technician_id text REFERENCES users (id) ON DELETE SET NULL,
  completed_at timestamptz,
  completed_by text REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);
CREATE INDEX jobs_tenant_id_idx ON jobs (tenant_id, scheduled_for);
CREATE INDEX jobs_assigned_technician_id_idx ON jobs (assigned_technician_id);

-- Photo evidence. `storage_key` points at the (synthetic) object; verification is recorded by
-- the user who checked it.
CREATE TABLE job_photos (
  id text PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  job_id text NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  storage_key text NOT NULL,
  caption text NOT NULL DEFAULT '',
  uploaded_by text NOT NULL REFERENCES users (id),
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  verified boolean NOT NULL DEFAULT false,
  verified_by text REFERENCES users (id),
  verified_at timestamptz,
  CHECK (verified = (verified_by IS NOT NULL AND verified_at IS NOT NULL))
);
CREATE INDEX job_photos_job_id_idx ON job_photos (job_id);
