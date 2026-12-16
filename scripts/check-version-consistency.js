// ABOUTME: Verifies Picot, Cargo workspace crates, and lockfile versions all agree.
// ABOUTME: Runs before release commits and as a staged pre-commit check to block mismatched daemon identities.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const PACKAGE_MANIFESTS = [
  "src-tauri/Cargo.toml",
  "src-tauri/crates/picot-daemon/Cargo.toml",
  "src-tauri/crates/picot-host/Cargo.toml",
];
const LOCK_PACKAGES = ["picot", "picot-daemon", "picot-host"];

export function packageSectionVersion(text) {
  let inPackage = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inPackage = line === "[package]";
      continue;
    }
    if (!inPackage) continue;
    const match = line.match(/^version\s*=\s*"([^"]+)"/);
    if (match) return match[1];
  }
  return null;
}

export function jsonVersion(text) {
  try {
    const value = JSON.parse(text);
    return typeof value?.version === "string" ? value.version : null;
  } catch {
    return null;
  }
}

export function lockPackageVersion(text, packageName) {
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const name = block.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
    if (name !== packageName) continue;
    return block.match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  }
  return null;
}

export function compareVersions(entries, requestedVersion = null) {
  const expected =
    requestedVersion ?? entries.find((entry) => entry.label === "package.json")?.version;
  const errors = [];
  if (!expected) {
    errors.push(
      "missing canonical version in package.json (or an explicit expected version argument)",
    );
    return { expected: null, errors };
  }
  for (const entry of entries) {
    if (!entry.version) {
      errors.push(`${entry.label}: version not found`);
    } else if (entry.version !== expected) {
      errors.push(`${entry.label}: ${entry.version} != expected ${expected}`);
    }
  }
  return { expected, errors };
}

export function collectVersionEntries(readText) {
  const entries = [
    { label: "package.json", read: () => jsonVersion(readText("package.json")) },
    {
      label: "src-tauri/tauri.conf.json",
      read: () => jsonVersion(readText("src-tauri/tauri.conf.json")),
    },
  ];
  for (const path of PACKAGE_MANIFESTS) {
    entries.push({ label: path, read: () => packageSectionVersion(readText(path)) });
  }
  for (const name of LOCK_PACKAGES) {
    entries.push({
      label: `src-tauri/Cargo.lock:${name}`,
      read: () => lockPackageVersion(readText("src-tauri/Cargo.lock"), name),
    });
  }
  return entries.map((entry) => ({ label: entry.label, version: entry.read() }));
}

function defaultReadText(staged) {
  if (!staged) {
    return (path) => readFileSync(resolve(root, path), "utf8");
  }
  return (path) =>
    execFileSync("git", ["show", `:${path}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
}

export function checkVersionConsistency({ readText, requestedVersion = null } = {}) {
  const entries = collectVersionEntries(readText ?? defaultReadText(false));
  const result = compareVersions(entries, requestedVersion);
  return { ...result, entries };
}

function main() {
  const args = process.argv.slice(2);
  const staged = args.includes("--staged");
  const requested = args.find((arg) => !arg.startsWith("--"))?.replace(/^v/, "") ?? null;
  let result;
  try {
    result = checkVersionConsistency({
      readText: defaultReadText(staged),
      requestedVersion: requested,
    });
  } catch (error) {
    console.error(`Version consistency check failed to read files: ${error.message}`);
    process.exit(1);
  }
  if (result.errors.length > 0) {
    console.error("Version consistency check failed:");
    for (const error of result.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(`Version consistency check passed (${result.expected}).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
