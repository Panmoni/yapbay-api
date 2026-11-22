#!/usr/bin/env bash
# Decide whether CI's heavy jobs (Postgres + integration suites) must run.
#
# Writes `heavy=true` or `heavy=false` to $GITHUB_OUTPUT (and the reason to
# stdout). `heavy=false` only when every changed file is documentation
# (`*.md`, LICENSE). Any doubt — no base commit, a diff that fails, an empty
# diff — answers `heavy=true`, so a detector fault can only waste minutes,
# never skip tests.
#
# Inputs (env): BASE_SHA — the PR's base commit (CI leaves it empty on push
# and workflow_dispatch, so those always run the heavy jobs); HEAD_SHA —
# defaults to HEAD.

set -euo pipefail

emit() {
    echo "changed-files: heavy=$1 ($2)"
    if [ -n "${GITHUB_OUTPUT:-}" ]; then
        echo "heavy=$1" >>"$GITHUB_OUTPUT"
    fi
    exit 0
}

base=${BASE_SHA:-}
head=${HEAD_SHA:-HEAD}

if [[ -z $base || $base =~ ^0+$ ]]; then
    emit true "no base commit to diff against"
fi

# --no-renames lists both paths of a rename, so `src/x.ts` -> `docs/x.md`
# still counts as a source change.
if ! files=$(git diff --no-renames --name-only "$base...$head" 2>/dev/null); then
    emit true "cannot diff $base...$head"
fi

if [ -z "$files" ]; then
    emit true "empty diff"
fi

while IFS= read -r f; do
    case $f in
        *.md | LICENSE) ;;
        *) emit true "non-doc change: $f" ;;
    esac
done <<<"$files"

emit false "docs-only change"
