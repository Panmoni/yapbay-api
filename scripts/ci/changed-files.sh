#!/usr/bin/env bash
# Decide whether CI's heavy jobs (Postgres + integration suites) must run.
#
# Writes `heavy=true` or `heavy=false` to $GITHUB_OUTPUT (and the reason to
# stdout). `heavy=false` only when every changed file is documentation
# (`*.md`, LICENSE). Any doubt — no base commit, a diff that fails, an empty
# diff — answers `heavy=true`, so a detector fault can only waste minutes,
# never skip tests.
#
# Inputs (env): BASE_SHA — the commit to diff against (empty on
# workflow_dispatch, all zeros on a branch's first push); HEAD_SHA — defaults
# to HEAD.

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

if ! files=$(git diff --name-only "$base...$head" 2>&1); then
    emit true "cannot diff $base...$head: $files"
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
