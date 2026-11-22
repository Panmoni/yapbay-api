#!/usr/bin/env bash
# Install repo-managed git hooks into the repo's hooks dir (as resolved by
# git, so linked worktrees and core.hooksPath work).
# Safe to run from any environment (CI, Docker build, fresh clone):
# silently exits 0 if git or the hooks dir is missing (e.g. shallow/tarball checkouts,
# container builds where .git is not copied, pnpm store hydration, etc.).

set -euo pipefail

HOOKS_SRC_DIR="$(cd "$(dirname "$0")" && pwd)/git-hooks"
# Ask git for the hooks dir so linked worktrees (where .git is a file) and
# core.hooksPath both resolve correctly.
HOOKS_DEST_DIR=$(git rev-parse --git-path hooks 2>/dev/null) || exit 0

if [ ! -d "$HOOKS_DEST_DIR" ]; then
  # Not a full git checkout — nothing to do.
  exit 0
fi

if [ ! -d "$HOOKS_SRC_DIR" ]; then
  echo "install-hooks: source dir $HOOKS_SRC_DIR missing, skipping." >&2
  exit 0
fi

for hook in "$HOOKS_SRC_DIR"/*; do
  [ -f "$hook" ] || continue
  name=$(basename "$hook")
  install -m 0755 "$hook" "$HOOKS_DEST_DIR/$name"
done

echo "install-hooks: installed hooks from $HOOKS_SRC_DIR -> $HOOKS_DEST_DIR"
