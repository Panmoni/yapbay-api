#!/usr/bin/env bash
# Fail if any tracked text file contains a NUL byte.
#
# A stray NUL makes git and most tools treat a source file as binary: diffs
# go blank, grep skips it and reviewers stop seeing its changes. Files with a
# known binary extension are skipped; every other tracked file counts as text.

set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

BINARY_RE='\.(png|jpe?g|gif|ico|webp|pdf|woff2?|ttf|otf|zip|gz|tgz|wasm)$'

bad=()
while IFS= read -r -d '' f; do
    [[ $f =~ $BINARY_RE ]] && continue
    # Tracked but absent from the working tree (deleted, unstaged): nothing to scan.
    [[ -f $f ]] || continue
    rc=0
    grep -qaP '\x00' -- "$f" || rc=$?
    case $rc in
        0) bad+=("$f") ;;
        1) ;;
        *) echo "check-nul-bytes: grep failed on $f (exit $rc)" >&2; exit 2 ;;
    esac
done < <(git ls-files -z)

if [ "${#bad[@]}" -gt 0 ]; then
    printf 'check-nul-bytes: NUL byte in tracked text file: %s\n' "${bad[@]}" >&2
    exit 1
fi

echo "check-nul-bytes: no NUL bytes in tracked text files"
