#!/bin/sh
# The owner's M5′ breadth run (docs/m5/runbook.md). Usage:
#
#   scripts/m5.sh up [--scripted] [--resume]   build what the stack runs, then start it frozen
#   scripts/m5.sh report [--held-out pass|fail --limiting "<primitive>"]
#   scripts/m5.sh seal | open                  the held-out request (text kept outside the repo)
#   scripts/m5.sh reshape install|disable      the job-page reshape for Acme
#   scripts/m5.sh reset                        drop the run's databases and state
#
# Needs `mise install && mise run bootstrap` once, Docker, and `mise run infra:up` and
# `mise run e2e:browsers`. Everything runs through mise so the repo's .env applies.
set -eu
cd "$(dirname "$0")/.."

command="${1:-help}"

case "$command" in
  up)
    for arg in "$@"; do
      if [ "$arg" = "--resume" ]; then resume=1; fi
      if [ "$arg" = "--scripted" ]; then scripted=--scripted; fi
    done
    # Say plainly when no model key is set, before building anything.
    mise exec -- node --conditions=@eachform/source tests/e2e/src/m5/cli.ts model ${scripted:-}
    # The same builds `mise run stack:managed` depends on, plus the build worker image.
    mise run ts:refapp
    mise run ts:management
    mise run keys:dev
    CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-6}" mise run stack:binaries
    mise run build-worker:image
    if [ -z "${resume:-}" ]; then
      E2E_APP_DATABASE=fieldservice_m5run_test mise run e2e:app-db
    fi
    ;;
  reset)
    E2E_APP_DATABASE=fieldservice_m5run_test mise run e2e:app-db
    ;;
esac

exec mise exec -- node --conditions=@eachform/source tests/e2e/src/m5/cli.ts "$@"
