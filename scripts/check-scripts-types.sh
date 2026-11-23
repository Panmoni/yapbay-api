#!/usr/bin/env bash
# Type-check scripts/**/*.ts (tsconfig.scripts.json) against a baseline of known errors.
#
# Fails on any error not in scripts/tsc-scripts-baseline.txt. Errors are keyed by file,
# TS code and message, without line/column, so unrelated edits that shift lines don't
# count as new. Duplicates count: a second copy of a known error is a new error.
#
#   bash scripts/check-scripts-types.sh            check against the baseline
#   bash scripts/check-scripts-types.sh --update   rewrite the baseline from the current errors

set -euo pipefail

case "${1:-}" in
  "" | --update) ;;
  *)
    echo "usage: $0 [--update]" >&2
    exit 2
    ;;
esac

cd "$(dirname "$0")/.."

BASELINE=scripts/tsc-scripts-baseline.txt

current=$(mktemp)
raw=$(mktemp)
trap 'rm -f "$current" "$raw"' EXIT

# tsc exits non-zero whenever it reports errors; the comparison below decides pass/fail.
set +e
pnpm exec tsc -p tsconfig.scripts.json --pretty false >"$raw" 2>&1
rc=$?
set -e

# A non-zero exit with no error lines means tsc itself failed (missing binary, bad
# config); that must not read as "no new errors".
if [ "$rc" -ne 0 ] && ! grep -qE 'error TS[0-9]+' "$raw"; then
  echo "check-scripts-types: tsc failed without reporting type errors:" >&2
  cat "$raw" >&2
  exit 1
fi
# tsc exits 1 or 2 when it reports diagnostics; anything else is a crash whose partial
# output must not be compared against the baseline.
if [ "$rc" -gt 2 ]; then
  echo "check-scripts-types: tsc exited $rc (crash?):" >&2
  cat "$raw" >&2
  exit 1
fi

# Keep only error lines from scripts/, strip "(line,col)", sort for comm.
# Only grep's "no match" is tolerated; a sed or sort failure still aborts the run.
{ grep -E '^scripts/.*: error TS[0-9]+' "$raw" || true; } |
  sed -E 's/\([0-9]+,[0-9]+\): error /: error /' |
  LC_ALL=C sort >"$current"

# Scripts import from src/, which must already pass tsconfig.json with the same flags.
# An error outside scripts/ (or a file-less config error) is never baselined.
# Captured into a variable, not tested with grep -q: under pipefail an early-exiting
# grep -q can SIGPIPE the upstream grep and turn a match into a false condition.
outside=$(grep -E 'error TS[0-9]+' "$raw" | grep -vE '^scripts/' || true)
if [ -n "$outside" ]; then
  echo "check-scripts-types: tsc reported errors outside scripts/:" >&2
  echo "$outside" >&2
  exit 1
fi

if [ "${1:-}" = "--update" ]; then
  cp "$current" "$BASELINE"
  echo "check-scripts-types: baseline updated ($(wc -l <"$BASELINE") known errors)"
  exit 0
fi

touch "$BASELINE"
new=$(LC_ALL=C comm -13 <(LC_ALL=C sort "$BASELINE") "$current")
fixed=$(LC_ALL=C comm -23 <(LC_ALL=C sort "$BASELINE") "$current")

if [ -n "$new" ]; then
  echo "check-scripts-types: new type errors in scripts/ (not in $BASELINE):" >&2
  echo "$new" >&2
  exit 1
fi

# A stale row must fail too: keys carry no line number, so a fixed error's slot could
# otherwise be refilled by a new error with the same file, code and message.
if [ -n "$fixed" ]; then
  echo "check-scripts-types: baseline is stale; these errors no longer occur:" >&2
  echo "$fixed" >&2
  echo "Shrink it: bash scripts/check-scripts-types.sh --update" >&2
  exit 1
fi

echo "check-scripts-types: OK ($(wc -l <"$current") known errors, none new)"
