#!/bin/sh
# Creates separate roles and databases for the control plane and the runtime store
# (spec §3: separate databases / scoped credentials). Runs once on an empty data dir.
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v control_pw="$ADAPTIVE_CONTROL_DB_PASSWORD" \
  -v runtime_pw="$ADAPTIVE_RUNTIME_DB_PASSWORD" <<'SQL'
CREATE ROLE adaptive_control LOGIN PASSWORD :'control_pw';
CREATE ROLE adaptive_runtime LOGIN PASSWORD :'runtime_pw';

CREATE DATABASE adaptive_control OWNER adaptive_control;
CREATE DATABASE adaptive_runtime OWNER adaptive_runtime;

REVOKE ALL ON DATABASE adaptive_control FROM PUBLIC;
REVOKE ALL ON DATABASE adaptive_runtime FROM PUBLIC;
SQL
