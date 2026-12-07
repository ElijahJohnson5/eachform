#!/usr/bin/env bash
# `mise run console:dev`: the Console with its own features on, in one go (docs/dogfood/
# console-host.md, steps 1-3). Runs from apps/management with management:serve's environment
# (DATABASE_URL, AWS_*, the dev signing keys) and needs `mise run infra:up`.
#
# 1. Builds management and eachform-runtime, migrates, and runs console:setup for
#    $CONSOLE_OWNER (default owner@eachform.test; created with password `password` outside
#    production). If the database user cannot create the feature storage role, it creates it
#    through the compose Postgres as $POSTGRES_SUPERUSER (local only) and runs setup again.
# 2. Starts the Console's runtime on 127.0.0.1:$CONSOLE_RUNTIME_PORT (default 7272), the queue
#    worker and scheduler (they publish the snapshots the runtime pulls), and management on
#    127.0.0.1:$MANAGEMENT_PORT (default 8000) with EACHFORM_CONSOLE_FEATURES=on. Ctrl+C stops all.
#
# Secrets (the runtime key, the runtime token, the storage password) are minted once into
# target/console-dev/ (mode 0700) and never put on a command line. Delete that directory and the
# role to start over; `console:setup --rotate-runtime-credential` replaces the token.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
STATE="$ROOT/target/console-dev"
ROLE="${CONSOLE_STORAGE_ROLE:-eachform_storage}"
OWNER="${CONSOLE_OWNER:-owner@eachform.test}"
PORT="${MANAGEMENT_PORT:-8000}"
RUNTIME_PORT="${CONSOLE_RUNTIME_PORT:-7272}"
BIN="$ROOT/target/debug"
: "${DATABASE_URL:?run through mise (mise run console:dev), which sets DATABASE_URL}"

umask 077
mkdir -p "$STATE"
chmod 700 "$STATE"
mint() { [ -s "$STATE/$1" ] || openssl rand -hex "$2" > "$STATE/$1"; }
mint runtime.secret 32
mint storage.password 24

# The storage role's URL: DATABASE_URL's host, database and TLS parameters, the role's login.
EACHFORM_STORAGE_DATABASE_URL="$(ROLE="$ROLE" PASSWORD_FILE="$STATE/storage.password" node -e '
  const url = new URL(process.env.DATABASE_URL);
  url.username = process.env.ROLE;
  url.password = require("fs").readFileSync(process.env.PASSWORD_FILE, "utf8").trim();
  process.stdout.write(url.toString());
')"
export EACHFORM_STORAGE_DATABASE_URL
export APP_URL="${APP_URL:-http://127.0.0.1:$PORT}"
export EACHFORM_CONSOLE_FEATURES=on
export EACHFORM_CONSOLE_RUNTIME_URL="http://127.0.0.1:$RUNTIME_PORT"
export EACHFORM_CONSOLE_RUNTIME_KEY_ID=console-dev
EACHFORM_CONSOLE_RUNTIME_SECRET="$(cat "$STATE/runtime.secret")"
export EACHFORM_CONSOLE_RUNTIME_SECRET

cargo build -q -p management -p eachform-runtime --bins --locked
"$BIN/management" migrate --force

# One JSON line; its fields: environment.id, runtimeToken (first run only), storage.
setup() { "$BIN/management" console:setup --owner "$OWNER" --json | tail -n 1 > "$STATE/setup.json"; }
field() { node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const v = process.argv[2].split(".").reduce((o, k) => o?.[k], d); if (v !== undefined && v !== null) process.stdout.write(String(v));' "$STATE/setup.json" "$1"; }

if ! setup; then
  if [ -n "$(field storage.error)" ] && [ -n "${POSTGRES_SUPERUSER:-}" ]; then
    echo "console:dev: creating the storage role $ROLE as $POSTGRES_SUPERUSER (local compose Postgres)"
    ROLE="$ROLE" PASSWORD_FILE="$STATE/storage.password" node -e '
      const password = require("fs").readFileSync(process.env.PASSWORD_FILE, "utf8").trim();
      process.stdout.write(`CREATE ROLE "${process.env.ROLE}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '"'"'${password}'"'"';\n`);
    ' | docker compose -f "$ROOT/infra/compose.yml" exec -T postgres \
      psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_SUPERUSER" -d postgres
    setup
  else
    echo "console:dev: console:setup failed: $(field storage.error)" >&2
    exit 1
  fi
fi
token="$(field runtimeToken)"
[ -z "$token" ] || printf '%s' "$token" > "$STATE/runtime.token"
[ -s "$STATE/runtime.token" ] || {
  echo "console:dev: no runtime token in $STATE (minted only once); run console:setup --rotate-runtime-credential" >&2
  exit 1
}
EACHFORM_CONSOLE_ENVIRONMENT_ID="$(field environment.id)"
export EACHFORM_CONSOLE_ENVIRONMENT_ID

trap 'kill $(jobs -p) 2>/dev/null; wait' EXIT INT TERM
EACHFORM_RUNTIME_KEYS="console-dev:$EACHFORM_CONSOLE_RUNTIME_SECRET" "$BIN/eachform-runtime" serve \
  --control-plane "http://127.0.0.1:$PORT" --environment-id "$EACHFORM_CONSOLE_ENVIRONMENT_ID" \
  --credential-file "$STATE/runtime.token" --trust-root "$EACHFORM_TRUST_ROOT_FILE" \
  --cache-dir "$STATE/runtime-cache" --poll-interval 2 --listen "127.0.0.1:$RUNTIME_PORT" &
"$BIN/management" queue:work &
"$BIN/management" schedule:work &
echo "console:dev: the Console on $APP_URL with its features on (runtime 127.0.0.1:$RUNTIME_PORT)"
"$BIN/management" serve --port "$PORT"
