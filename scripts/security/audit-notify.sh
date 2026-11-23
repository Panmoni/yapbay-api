#!/usr/bin/env bash
# audit-notify.sh — run dependency audit and open a GitHub issue on failure.
#
# Designed for scheduled runs (systemd timer, cron). Idempotent: if an open
# [security] issue with the same title already exists, comments on it
# instead of creating a duplicate.
#
# Requires:
#   - gh CLI authenticated (gh auth status)
#   - pnpm on PATH (from corepack)
#
# Exits 0 when the audit is clean or an issue/comment was filed — the signal
# is the issue, not the exit code. Exits 2 when the audit gate could not run
# (transient: registry down, gate crashed); journald keeps the output.

set -uo pipefail

REPO="Panmoni/yapbay-api"
TITLE="[security] Weekly dependency audit found vulnerabilities"

cd "$(dirname "$0")/../.." || exit 1

# IMPORTANT: `cmd || true` suppresses the real exit code. We need to
# capture the actual audit exit code, so we use a pattern that sets a
# variable only on failure. `set -e` is off (we use `set -uo pipefail`),
# so the `||` short-circuit works as intended here.
pnpm_exit=0
pnpm_out=$(pnpm run -s audit:gate --audit-level moderate 2>&1) || pnpm_exit=$?

if [ "$pnpm_exit" -eq 0 ]; then
  echo "audit-notify: clean, no action needed."
  exit 0
fi

# The audit gate (scripts/security/audit-gate.ts) exits 1 for blocking
# advisories or expired allowlist entries, the thing we alert on, and 2 when
# it could not run (registry unreachable, bad allowlist, unparseable output).
# Treat 2 as transient so it does not spam the issue tracker; journald keeps
# the output.
# `pnpm run` also maps a crash before the gate starts (ts-node missing,
# script missing) to exit 1, so a finding also needs the gate's FAIL line.
if [ "$pnpm_exit" -ne 1 ] || ! printf '%s' "$pnpm_out" | grep -q '^audit-gate: FAIL'; then
  echo "audit-notify: audit gate could not run (exit=$pnpm_exit)."
  echo "--- output ---"
  printf '%s\n' "$pnpm_out"
  echo "--- end ---"
  echo "audit-notify: treating as transient failure, not opening an issue."
  exit 2
fi

echo "audit-notify: audit gate failed (blocking advisories or expired allowlist entries)."

ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
host=$(hostname)

# Neutralize any triple-backticks in audit output so they don't escape
# the markdown code fence in the GitHub issue body.
pnpm_safe=$(printf '%s' "$pnpm_out" | sed 's/```/`` `/g')

body=$(cat <<EOF
Scheduled audit on \`${host}\` at \`${ts}\` failed the audit gate: moderate+
advisories not on the allowlist, or expired allowlist entries (see EXPIRED /
BLOCKING lines below).

### audit gate
\`\`\`
${pnpm_safe}
\`\`\`

Fix by upgrading the parent package, pinning a patched transitive via
\`pnpm.overrides\` in \`package.json\`, or, for an advisory with no fix,
adding a dated entry to \`scripts/security/audit-allowlist.json\`.

Close when \`pnpm run audit:gate\` passes.
EOF
)

# Ensure the `security` label exists — idempotent, silent if already there.
gh label create security --repo "$REPO" --color d73a4a \
  --description "Dependency or code security issue" 2>/dev/null || true

# Check for an existing open issue with the same title. We filter by title
# rather than label so deduplication works even if the label is missing.
existing=$(gh issue list --repo "$REPO" --state open --search "\"${TITLE}\" in:title" \
  --json number,title | jq -r ".[] | select(.title == \"${TITLE}\") | .number" | head -1)

if [ -n "${existing:-}" ]; then
  echo "audit-notify: commenting on existing issue #${existing}"
  gh issue comment "$existing" --repo "$REPO" --body "New failure on ${host} at ${ts}."
else
  echo "audit-notify: opening new issue"
  gh issue create --repo "$REPO" --title "$TITLE" --label security --body "$body"
fi
