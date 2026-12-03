#!/bin/sh
# Creates the roles and databases used locally and in CI (spec §3: separate databases / scoped
# credentials). Idempotent: Postgres runs it once on an empty data dir, and `mise run infra:up`
# re-runs it (via `infra:provision`) so existing data dirs pick up new roles.
#
#   adaptive_control       control plane (management app); owns adaptive_control
#   adaptive_runtime       runtime feature storage; owns adaptive_runtime; no access to control
#   adaptive_control_test  management test harness only; CREATEDB so `refresh_database` can create
#                          its per-worker adaptive_control_test_N copies. Not a superuser.
#   fieldservice           reference field-service app (apps/reference-field-service); owns
#                          fieldservice; no access to the Adaptive databases
#   fieldservice_test      reference app test suite; owns fieldservice_test, which the tests reset
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v control_pw="$ADAPTIVE_CONTROL_DB_PASSWORD" \
  -v runtime_pw="$ADAPTIVE_RUNTIME_DB_PASSWORD" \
  -v control_test_pw="${ADAPTIVE_CONTROL_TEST_DB_PASSWORD:-adaptive_control_test}" \
  -v fieldservice_pw="${FIELDSERVICE_DB_PASSWORD:-fieldservice}" \
  -v fieldservice_test_pw="${FIELDSERVICE_TEST_DB_PASSWORD:-fieldservice_test}" <<'SQL'
SELECT 'CREATE ROLE adaptive_control' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'adaptive_control')\gexec
SELECT 'CREATE ROLE adaptive_runtime' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'adaptive_runtime')\gexec
SELECT 'CREATE ROLE adaptive_control_test' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'adaptive_control_test')\gexec
SELECT 'CREATE ROLE fieldservice' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fieldservice')\gexec
SELECT 'CREATE ROLE fieldservice_test' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fieldservice_test')\gexec

ALTER ROLE adaptive_control WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'control_pw';
ALTER ROLE adaptive_runtime WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'runtime_pw';
ALTER ROLE adaptive_control_test WITH LOGIN NOSUPERUSER CREATEDB NOCREATEROLE PASSWORD :'control_test_pw';
ALTER ROLE fieldservice WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'fieldservice_pw';
ALTER ROLE fieldservice_test WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'fieldservice_test_pw';

SELECT 'CREATE DATABASE adaptive_control OWNER adaptive_control' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'adaptive_control')\gexec
SELECT 'CREATE DATABASE adaptive_runtime OWNER adaptive_runtime' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'adaptive_runtime')\gexec
SELECT 'CREATE DATABASE fieldservice OWNER fieldservice' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'fieldservice')\gexec
SELECT 'CREATE DATABASE fieldservice_test OWNER fieldservice_test' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'fieldservice_test')\gexec

REVOKE ALL ON DATABASE adaptive_control FROM PUBLIC;
REVOKE ALL ON DATABASE adaptive_runtime FROM PUBLIC;
REVOKE ALL ON DATABASE fieldservice FROM PUBLIC;
REVOKE ALL ON DATABASE fieldservice_test FROM PUBLIC;
SQL
