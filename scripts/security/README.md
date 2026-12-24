# Dependency security tooling

Four layers of defense against vulnerable dependencies:

## 0. Dependabot

[.github/dependabot.yml](../../.github/dependabot.yml) opens weekly update PRs for
npm packages, the Containerfile base images and GitHub Actions, and fix PRs when an
alert has a patched version. Minor and patch bumps are grouped, security fixes apart
from routine updates; each major bump gets its own PR. Nothing auto-merges.

`dependabot-rollout` in the claude-area-panmoni repo generates the file and its
`--check` compares it byte for byte, so change the script, not the file.

## Audit gate and accepted-risk allowlist

Every audit layer below runs `pnpm run audit:gate` ([audit-gate.ts](audit-gate.ts), logic in
[src/utils/auditGate.ts](../../src/utils/auditGate.ts)),
not raw `pnpm audit`. The gate runs `pnpm audit --json` and fails on any advisory at
or above the threshold (default `moderate`) that is not in
[audit-allowlist.json](audit-allowlist.json).

Allowlist an advisory only when no fix exists (no patched version, no safe
`pnpm.overrides` pin). Each entry needs all three fields:

```json
{
  "entries": [
    {
      "id": "GHSA-xxxx-xxxx-xxxx",
      "reason": "No patched release; the vulnerable code path is unused because ...",
      "expires": "2027-01-31"
    }
  ]
}
```

- `id` is the GitHub advisory id from the audit output.
- `expires` is the last day the entry is valid (UTC). After it, the gate fails until
  the entry is re-assessed: renewed with a new date and reason, or removed.
- An entry that matches no current advisory prints a warning; remove it.

Tests: `src/tests/auditGate.unit.test.ts`, run by `pnpm test` and the CI coverage run.

## 1. Pre-push hook (local)

Runs `pnpm run audit:gate --audit-level moderate` before every `git push`. Blocks
pushes on moderate or higher advisories not on the allowlist.

Install once:
```bash
pnpm hooks:install
```

Bypass (sparingly): `git push --no-verify`

## 2. GitHub Actions (CI)

[.github/workflows/audit.yml](../../.github/workflows/audit.yml) and the CI
workflow run the audit gate
on:
- every push to `main`
- every pull request
- a daily cron (06:00 UTC)

On failure, opens (or comments on) a GitHub issue labeled `security`. GitHub's
notification system emails the configured address for the account owner.

## 3. Scheduled local audit (tucker)

Systemd timer + service that runs `audit-notify.sh` weekly. Catches CVEs
disclosed against existing deps even when nobody is pushing new code.

### Install on tucker

```bash
# 1. Copy unit files to user systemd
mkdir -p ~/.config/systemd/user
cp scripts/security/yapbay-api-audit.{service,timer} ~/.config/systemd/user/

# 2. Enable + start the timer
systemctl --user daemon-reload
systemctl --user enable --now yapbay-api-audit.timer

# 3. Verify
systemctl --user list-timers yapbay-api-audit.timer
```

### One-off run for testing

```bash
systemctl --user start yapbay-api-audit.service
journalctl --user -u yapbay-api-audit.service -n 100
```

### Requires
- `pnpm` (corepack-installed into `~/.local/bin`)
- `gh` CLI authenticated: `gh auth status`
- `jq` for JSON parsing

## Manual audit

Run ad-hoc with existing script:
```bash
bash scripts/security/audit-deps.sh
```
