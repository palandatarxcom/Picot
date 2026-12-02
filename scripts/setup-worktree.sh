#!/usr/bin/env bash
# ABOUTME: Sets up a Picot git worktree's dev environment in one command.
# ABOUTME: Shares the main worktree's .cache download archives, then installs deps and builds local artifacts.
#
# Usage:
#   ./scripts/setup-worktree.sh
#
# What it does (idempotent, safe to re-run):
#   1. Symlinks this worktree's .cache/ to the main worktree's .cache/ so
#      fetch:* archives (pi binary, fonts) are downloaded once across all
#      worktrees. Archives are keyed by version + sha256, so sharing is safe;
#      extracted outputs (src-tauri/resources/pi, public/fonts) stay local.
#   2. bun install --frozen-lockfile (never bare; see AGENTS.md).
#   3. Runs fetch:pi, fetch:terminal-font, fetch:cjk-font (local extraction
#      only when the shared cache already has the archive).
#   4. Runs build:extensions and build:frontend.
#
# src-tauri/target is intentionally NOT shared: cargo fingerprints embed
# absolute paths, so a shared target dir forces full rebuilds on every
# worktree switch.

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MAIN_ROOT="$(git -C "$PROJECT_ROOT" worktree list --porcelain | sed -n 's/^worktree //p' | head -1)"

echo "==> worktree : $PROJECT_ROOT"
echo "==> main     : $MAIN_ROOT"

CACHE_DIR="$PROJECT_ROOT/.cache"

if [ "$PROJECT_ROOT" = "$MAIN_ROOT" ]; then
	echo "==> main worktree owns the shared cache; no link needed"
elif [ -L "$CACHE_DIR" ]; then
	echo "==> .cache already linked -> $(readlink "$CACHE_DIR")"
elif [ -d "$CACHE_DIR" ]; then
	echo "!!  .cache is a real directory (created before sharing); keeping it."
	echo "!!  To share the cache: rm -rf .cache && ./scripts/setup-worktree.sh"
else
	ln -s "$MAIN_ROOT/.cache" "$CACHE_DIR"
	echo "==> linked .cache -> $MAIN_ROOT/.cache"
fi

echo "==> bun install --frozen-lockfile"
(cd "$PROJECT_ROOT" && bun install --frozen-lockfile)

for task in fetch:pi fetch:terminal-font fetch:cjk-font build:extensions build:frontend; do
	echo "==> bun run $task"
	(cd "$PROJECT_ROOT" && bun run "$task")
done

echo "==> done: worktree ready for 'bun run dev'"
