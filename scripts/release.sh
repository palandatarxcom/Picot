#!/usr/bin/env bash
# ABOUTME: Synchronizes Picot and daemon crate versions, refreshes lockfiles, then tags and pushes a release.
# ABOUTME: The shared version keeps daemon identity checks aligned with the app release.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

usage() {
  echo "Usage: $0 <version>"
  echo "Example: $0 0.1.6  (or: $0 v0.1.6)"
}

if [[ $# -ne 1 ]]; then
  usage
  exit 1
fi

RAW_VERSION="$1"
VERSION="${RAW_VERSION#v}"
TAG="v$VERSION"

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid version: $RAW_VERSION"
  echo "Expected: 0.1.6 or v0.1.6 (supports prerelease/build suffixes)"
  exit 1
fi

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Not inside a git repository."
  exit 1
fi

CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$CURRENT_BRANCH" == "HEAD" ]]; then
  echo "Detached HEAD is not supported for release."
  exit 1
fi

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Working tree is not clean. Commit/stash your changes first."
  exit 1
fi

if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  echo "Tag already exists locally: $TAG"
  exit 1
fi

if [[ -n "$(git ls-remote --tags origin "refs/tags/$TAG")" ]]; then
  echo "Tag already exists on origin: $TAG"
  exit 1
fi

echo "Updating versions to $VERSION..."
PI_RELEASE_VERSION="$VERSION" bun run - <<'EOF'
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const version = process.env.PI_RELEASE_VERSION;
if (!version) throw new Error("PI_RELEASE_VERSION env var not set");
const root = process.cwd();

const jsonFiles = [
  resolve(root, "src-tauri", "tauri.conf.json"),
  resolve(root, "package.json"),
];

for (const file of jsonFiles) {
  const content = JSON.parse(readFileSync(file, "utf8"));
  content.version = version;
  writeFileSync(file, JSON.stringify(content, null, 2) + "\n");
}

for (const relativePath of [
  "src-tauri/Cargo.toml",
  "src-tauri/crates/picot-daemon/Cargo.toml",
  "src-tauri/crates/picot-host/Cargo.toml",
]) {
  const cargoPath = resolve(root, relativePath);
  const cargo = readFileSync(cargoPath, "utf8");
  const updated = cargo.replace(
    /(\[package\][\s\S]*?\nversion\s*=\s*")([^"]+)(")/,
    `$1${version}$3`,
  );
  if (updated === cargo) {
    throw new Error(`Failed to update version in ${relativePath}`);
  }
  writeFileSync(cargoPath, updated);
}
EOF

echo "Regenerating bun.lock..."
bun install --lockfile-only

echo "Refreshing src-tauri/Cargo.lock..."
# Cargo.lock records the app and both daemon workspace package versions.
# Update all three entries before committing so the next Cargo invocation
# does not leave a dirty lockfile after the release commit is pushed.
# Ensure ~/.cargo/bin is on PATH (rustup default install location), since
# `bun run release` is often launched from a shell where it isn't sourced.
CARGO_BIN=""
if command -v cargo >/dev/null 2>&1; then
  CARGO_BIN="cargo"
elif [[ -x "$HOME/.cargo/bin/cargo" ]]; then
  CARGO_BIN="$HOME/.cargo/bin/cargo"
fi
if [[ -n "$CARGO_BIN" ]]; then
  # Offline-first with an online fallback; a failure here is fatal. A stale
  # Cargo.lock ships a version mismatch, and swallowing the failure let a
  # broken bump sail through to the tag (the 0.3.6.2 four-segment incident:
  # invalid semver made `cargo update` fail and `|| true` hid it).
  MEMBER_UPDATES=(-p picot -p picot-host -p picot-daemon)
  (cd src-tauri && "$CARGO_BIN" update "${MEMBER_UPDATES[@]}" --offline >/dev/null 2>&1) ||
    (cd src-tauri && "$CARGO_BIN" update "${MEMBER_UPDATES[@]}" >/dev/null 2>&1) ||
    {
      echo "ERROR: cargo update of the workspace members failed (is the version valid semver?)" >&2
      exit 1
    }
else
  echo "  (cargo not found; skipping Cargo.lock refresh)"
fi

bun scripts/check-version-consistency.js "$VERSION"

echo "Committing release version bump..."
git add src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/crates/picot-daemon/Cargo.toml src-tauri/crates/picot-host/Cargo.toml src-tauri/Cargo.lock package.json bun.lock
git commit -m "chore(release): $TAG"

echo "Creating tag $TAG..."
git tag "$TAG"

echo "Pushing branch ($CURRENT_BRANCH) and tag ($TAG)..."
git push origin "$CURRENT_BRANCH"
git push origin "$TAG"

echo
echo "Release pushed successfully:"
echo "  branch: $CURRENT_BRANCH"
echo "  tag:    $TAG"
