#!/usr/bin/env bash
# Assert that the required status checks in .github/required-checks.txt are
# real CI jobs, and that branch protection on main requires exactly them.
#
#   check-required-checks.sh --offline   step 1 only (runs in CI on every PR)
#   check-required-checks.sh             steps 1 and 2 (weekly, needs a token)
#
# Step 1: every listed name is the check name (`name:`, else the job id) of a
#   job in a workflow that runs on pull_request. Catches a renamed job.
# Step 2: the required checks on main — classic branch protection plus any
#   repository ruleset — equal the list exactly. Catches drift in GitHub
#   settings. Classic protection is readable only with administration:read,
#   which GITHUB_TOKEN cannot hold, so CI passes a PAT as GH_TOKEN.
#
# Requires: yq (mikefarah v4, preinstalled on GitHub's ubuntu runners);
# gh for step 2.

set -euo pipefail

# sort and comm must agree on collation, or comm rejects its input.
export LC_ALL=C

cd "$(git rev-parse --show-toplevel)"

LIST=.github/required-checks.txt
BRANCH=${BRANCH:-main}

die() {
    echo "check-required-checks: $*" >&2
    exit 1
}

offline=false
case "${1:-}" in
    --offline) offline=true ;;
    "") ;;
    *) die "unknown argument: $1" ;;
esac

command -v yq >/dev/null 2>&1 || die "yq not found (need mikefarah yq v4)"

mapfile -t required < <(grep -vE '^[[:space:]]*(#|$)' "$LIST" | sed 's/[[:space:]]*$//' | sort -u)
[ "${#required[@]}" -gt 0 ] || die "$LIST lists no checks"

# --- Step 1: listed names exist as pull_request jobs ------------------------

# `on:` may be a string, a list or a map; only workflows that run on
# pull_request report checks a PR can be gated on. Not checked: `paths:` or
# `branches:` filters under pull_request, or a job-level `if:`, either of
# which can stop a listed job from reporting on some PRs.
PR_JOBS_EXPR='select(
    ((.on | tag) == "!!map" and (.on | has("pull_request")))
    or ((.on | tag) == "!!seq" and (.on | contains(["pull_request"])))
    or (.on == "pull_request")
  ) | .jobs | to_entries | .[] | (.value.name // .key)'

mapfile -t jobs < <(
    for wf in .github/workflows/*.yml .github/workflows/*.yaml; do
        [ -f "$wf" ] || continue
        yq eval "$PR_JOBS_EXPR" "$wf"
    done | sort -u
)

mapfile -t missing < <(comm -23 <(printf '%s\n' "${required[@]}") <(printf '%s\n' "${jobs[@]}"))
if [ "${#missing[@]}" -gt 0 ]; then
    for name in "${missing[@]}"; do
        echo "check-required-checks: listed in $LIST but no pull_request job reports it: $name" >&2
    done
    die "rename the job back, or update $LIST and main's branch protection together"
fi
echo "check-required-checks: all ${#required[@]} required checks are pull_request jobs"

$offline && exit 0

# --- Step 2: branch protection requires exactly the list --------------------

if [ -n "${CI:-}" ] && [ -z "${GH_TOKEN:-}" ]; then
    die "GH_TOKEN is empty: set the BRANCH_PROTECTION_TOKEN repo secret (fine-grained PAT, Administration: read)"
fi

repo=${GITHUB_REPOSITORY:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}

# Classic protection: a 404 means no protection rule or no required checks,
# which leaves the set empty. Any other failure (bad token, 403) stops here.
classic=""
if ! classic=$(gh api "repos/$repo/branches/$BRANCH/protection/required_status_checks" --jq '.contexts[]' 2>&1); then
    if [[ $classic == *"HTTP 404"* ]]; then
        classic=""
    else
        die "cannot read classic protection for $repo@$BRANCH: $classic"
    fi
fi

if ! rulesets=$(gh api "repos/$repo/rules/branches/$BRANCH" \
    --jq '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context' 2>&1); then
    die "cannot read rulesets for $repo@$BRANCH: $rulesets"
fi

mapfile -t actual < <(printf '%s\n%s\n' "$classic" "$rulesets" | grep -v "^$" | sort -u)
if [ "${#actual[@]}" -eq 0 ]; then
    die "$repo@$BRANCH requires no status checks; expected: ${required[*]}"
fi

mapfile -t unrequired < <(comm -23 <(printf '%s\n' "${required[@]}") <(printf '%s\n' "${actual[@]}"))
mapfile -t extra < <(comm -13 <(printf '%s\n' "${required[@]}") <(printf '%s\n' "${actual[@]}"))

if [ "${#unrequired[@]}" -gt 0 ] || [ "${#extra[@]}" -gt 0 ]; then
    for name in "${unrequired[@]}"; do
        echo "check-required-checks: listed but not required on $BRANCH: $name" >&2
    done
    for name in "${extra[@]}"; do
        echo "check-required-checks: required on $BRANCH but not listed: $name" >&2
    done
    die "branch protection on $repo@$BRANCH does not match $LIST"
fi

echo "check-required-checks: $repo@$BRANCH requires exactly the ${#required[@]} listed checks"
