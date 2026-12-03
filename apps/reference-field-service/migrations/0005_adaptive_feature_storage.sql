-- Adaptive feature storage (ADR-0011): records that feature panels keep, such as the answers of
-- the installation-compliance inspection checklist, and the stored results of host actions
-- (idempotency). The server SDK's Postgres adapter owns the table's contents; this is exactly
-- postgresStorageSql({ schema: 'adaptive' }) from @adaptive/server/storage/postgres. Feature
-- data is not authoritative: the app never decides anything from it (job completion reads only
-- the app's own evidence tables).
--
-- A schema of its own keeps feature data apart from the app's tables. Development uses the app's
-- role and pool for it. In production, follow the SDK's isolation advice instead: a separate
-- login role that may only use this schema, e.g.
--   CREATE ROLE adaptive_storage LOGIN;
--   GRANT USAGE ON SCHEMA adaptive TO adaptive_storage;
--   GRANT SELECT, INSERT, UPDATE, DELETE ON adaptive.feature_storage TO adaptive_storage;
-- and a second pool for that role in src/server/adaptive.ts.

CREATE SCHEMA IF NOT EXISTS "adaptive";
CREATE TABLE IF NOT EXISTS "adaptive"."feature_storage" (
  key text COLLATE "C" NOT NULL PRIMARY KEY CHECK (key <> '' AND octet_length(key) <= 1024),
  value bytea NOT NULL CHECK (octet_length(value) <= 131072),
  version bigint NOT NULL CHECK (version >= 1)
);
REVOKE ALL ON SCHEMA "adaptive" FROM PUBLIC;
