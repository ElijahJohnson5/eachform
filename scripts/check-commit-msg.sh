#!/bin/sh
# Enforces Conventional Commits: type(scope)!: subject
# Types: build chore ci docs feat fix perf refactor revert spike style test
set -eu

msg_file="$1"
first_line=$(head -n1 "$msg_file")

case "$first_line" in
  Merge\ *|Revert\ *|fixup!\ *|squash!\ *) exit 0 ;;
esac

pattern='^(build|chore|ci|docs|feat|fix|perf|refactor|revert|spike|style|test)(\([a-z0-9._/-]+\))?!?: .{1,100}$'
if ! printf '%s' "$first_line" | grep -Eq "$pattern"; then
  echo "commit-msg: expected Conventional Commits, e.g. 'feat(runtime): add guard timeout'" >&2
  echo "  got: $first_line" >&2
  exit 1
fi
