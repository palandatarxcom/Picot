#!/usr/bin/env node
// ABOUTME: Stops a dev daemon from this checkout and waits until no image from src-tauri/target runs.
// ABOUTME: Process enumeration is the ground truth on both platforms; Windows also refuses DeleteFile.

// Why this exists
// ---------------
// The Picot daemon is detached on purpose: it outlives the app that started it
// (`keepRunningAfterQuit`), so `bun run build:daemon` has to clear it before
// cargo can replace the image.
//
// Windows refuses to delete a *running* image, so the next
// `cargo build -p picot-daemon` dies with
//
//     failed to remove file `...\target\debug\picot-daemon.exe`
//     Caused by: 拒绝访问。 (os error 5)
//
// Why not a file probe: against an executing image both `open(r+)` and `rename`
// *succeed* on Windows (measured) — only the delete cargo performs is refused.
// A file-level probe therefore lies, and the earlier version of this script
// reported "replaceable" right before cargo hit os error 5. Process enumeration
// answers the actual question: is anything still executing this file?
//
// On Unix the image is replaceable while it runs, but a surviving old daemon
// still holds the instance file, and the app refuses to adopt a daemon whose
// embedded build id differs from its own ("a daemon with a different build is
// running"). Rebuilding the binary is therefore not enough: the old *process*
// must go, so both platforms stop the process and not just the file.
//
// A dev app from this checkout keeps its daemon alive by design, so killing once
// is not enough: the wait loop re-kills (defending against a respawn) and only
// succeeds after two consecutive reads find zero matching processes. On Unix the
// ladder starts with SIGTERM (the daemon shuts down cleanly and exits 0) and
// escalates to SIGKILL only for a process that survives the grace polls.
//
// The match stays narrow — an executable under this checkout's src-tauri/target
// — so a daemon of an installed, packaged Picot is never touched. Images
// launched by a relative path are not matched on Unix: `ps` reports the argv the
// process was started with, and the app always resolves this sidecar absolutely.

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARGET = path.join(HERE, "..", "src-tauri", "target");
const TARGET_PREFIX = TARGET.replace(/'/g, "''");

const IS_WINDOWS = process.platform === "win32";
const DAEMON_IMAGE = IS_WINDOWS ? "picot-daemon.exe" : "picot-daemon";
const DAEMON_BASENAME = "picot-daemon";
const APP_BASENAME = "picot";

const BUDGET_MS = 15000;
const POLL_MS = 300;
/** Grace polls a signalled process gets before the ladder escalates to SIGKILL. */
const GRACE_POLLS = 3;

function log(message) {
  console.log(`[stop-dev-daemon] ${message}`);
}

function ps(script) {
  return execFileSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
    { encoding: "utf8" },
  );
}

/**
 * Read the pid and image path out of WMI's `pid path` rows.
 *
 * The WMI query already filters by image name, so this only has to reject
 * rows that carry no usable pid. The target-directory boundary lives in
 * `selectWindowsDaemons`, where it is unit-testable on every platform.
 */
export function parseWindowsListing(listing) {
  const found = [];
  for (const row of listing.split(/\r?\n/)) {
    const match = /^(\d+)\s+(.+)$/.exec(row.trim());
    if (!match) continue;
    found.push({ pid: Number(match[1]), path: match[2] });
  }
  return found;
}

/**
 * Keep only WMI rows whose image path sits *inside* `targetDir`.
 *
 * WMI ExecutablePath is a pure path (no argv), so the boundary is exact: the
 * path must start with `targetDir` plus a separator — a sibling directory
 * sharing the prefix (`target-backup\debug\picot-daemon.exe`) is not inside
 * it — and must end with the image name. Matching is case-insensitive the
 * way NTFS is, and the separator is a literal backslash because Windows
 * paths are backslash paths regardless of the platform running this check.
 */
export function selectWindowsDaemons(
  entries,
  { targetDir = TARGET, imageName = DAEMON_BASENAME } = {},
) {
  const prefix = `${targetDir.replace(/[\\/]+$/, "")}\\`.toLowerCase();
  const suffix = `\\${imageName}.exe`.toLowerCase();
  return entries.filter(({ path: image }) => {
    const lowered = image.toLowerCase();
    return lowered.startsWith(prefix) && lowered.endsWith(suffix);
  });
}

/**
 * Select the processes `ps -Axo pid=,command=` reported for one image name
 * inside `targetDir`.
 *
 * Selection is by image path, not by name alone: the same binary runs from a
 * packaged `.app` and from other checkouts, and neither belongs to this one.
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parsePsListing(listing, { targetDir = TARGET, imageName = DAEMON_BASENAME } = {}) {
  const insideTarget = `${targetDir}${path.sep}`;
  const found = [];
  for (const row of listing.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(row);
    if (!match) continue;
    // The executable path may itself contain spaces (`/Users/my repo/...`),
    // so the first whitespace token is not the image and tokenizing would
    // truncate it. Select on the whole command instead: it must start inside
    // this checkout's target directory and the image must appear as a path
    // segment closed by an argument boundary, so `picot-daemon-helper` and
    // `picot-daemon.log` never select. The span between the target prefix and
    // the image carries no space — cargo's debug/release layout never has
    // one — which keeps an argument merely mentioning the image from
    // selecting a process whose own executable is unrelated.
    const imageMatch = new RegExp(
      `^(${escapeRegExp(insideTarget)}[^ ]*?/${escapeRegExp(imageName)})(?:\\s|$)`,
    ).exec(match[2]);
    if (!imageMatch) continue;
    found.push({ pid: Number(match[1]), path: imageMatch[1] });
  }
  return found;
}

/** Report every process of `imageName` this checkout's target directory owns. */
function listFromTarget(imageName) {
  try {
    if (IS_WINDOWS) {
      const listing = ps(`
Get-CimInstance Win32_Process -Filter "Name='${imageName}.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath } |
  ForEach-Object { $_.ProcessId.ToString() + ' ' + $_.ExecutablePath }
`);
      // The boundary check runs in JS: PowerShell's prefix StartsWith also
      // accepted a sibling directory (`target-backup\debug\...`) and every
      // match was force-killed.
      return selectWindowsDaemons(parseWindowsListing(listing), {
        targetDir: TARGET,
        imageName,
      });
    }
    const listing = execFileSync("ps", ["-Axo", "pid=,command="], { encoding: "utf8" });
    return parsePsListing(listing, { targetDir: TARGET, imageName });
  } catch (error) {
    log(`could not enumerate ${imageName} processes: ${error.message}`);
    return null; // unknown — keep waiting rather than declare victory
  }
}

function listDaemons() {
  return listFromTarget(DAEMON_BASENAME);
}

/** How many stop attempts each pid has already had, so the unix ladder can escalate. */
const stopAttempts = new Map();

/**
 * Which signal a pid gets on its `attempts`-th stop attempt.
 *
 * The daemon shuts down cleanly on SIGTERM, so the ladder starts there and
 * escalates only after the grace polls pass — never SIGKILL first.
 */
export function escalationSignal(attempts) {
  return attempts > GRACE_POLLS ? "SIGKILL" : "SIGTERM";
}

function stopPids(daemons) {
  if (daemons.length === 0) return;

  if (IS_WINDOWS) {
    try {
      ps(
        daemons
          .map(({ pid }) => `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`)
          .join("\n"),
      );
      log(`stopped ${daemons.map(({ pid }) => pid).join(", ")}`);
    } catch (error) {
      log(`could not stop ${daemons.map(({ pid }) => pid).join(", ")}: ${error.message}`);
    }
    return;
  }

  for (const { pid } of daemons) {
    const attempts = (stopAttempts.get(pid) ?? 0) + 1;
    stopAttempts.set(pid, attempts);
    const signal = escalationSignal(attempts);
    try {
      process.kill(pid, signal);
      log(`${signal} sent to ${pid}`);
    } catch (error) {
      // ESRCH is the outcome we want; anything else is worth reporting.
      if (error.code !== "ESRCH") log(`could not stop ${pid} (${signal}): ${error.message}`);
    }
  }
}

// A dev app keeps respawning its daemon on demand; warn instead of killing the
// app — that window holds the user's session.
let warnedAboutApp = false;
function warnIfDevAppRunning() {
  if (warnedAboutApp) return;
  const apps = listFromTarget(APP_BASENAME);
  if (!apps || apps.length === 0) return;
  warnedAboutApp = true;
  log(`a dev app from this checkout is running (pid ${apps.map(({ pid }) => pid).join(", ")});`);
  log("it keeps its daemon alive — close that Picot window before starting another dev");
}

/**
 * Clear this checkout's dev daemon, re-killing anything the app respawns, and
 * wait until two consecutive reads show none. Returns 0 only after a
 * confirmed clear; anything left (or an unknown enumeration) returns 1.
 */
export function main() {
  const deadline = Date.now() + BUDGET_MS;
  let stableReads = 0;

  // Check the app up front, not only when a daemon keeps respawning: an app
  // left open also locks `target/debug/picot.exe`, which fails the *next* cargo
  // step with the same cryptic os error 5.
  warnIfDevAppRunning();

  // First pass: kill whatever is there now.
  const initial = listDaemons();
  if (initial && initial.length === 0) {
    log("no dev daemon from this checkout is running");
  }
  stopPids(initial ?? []);

  while (Date.now() < deadline) {
    const matches = listDaemons();
    if (matches && matches.length === 0) {
      stableReads += 1;
      if (stableReads >= 2) break; // two consecutive zero reads ~300ms apart
    } else {
      stableReads = 0;
      stopPids(matches ?? []);
      warnIfDevAppRunning();
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
  }

  const remaining = listDaemons();
  if (remaining && remaining.length === 0) {
    log("no image from src-tauri/target is executing; the daemon binary is replaceable");
    return 0;
  }

  reportRemaining(remaining);
  // An unconfirmed stop fails the build step here instead of letting cargo
  // discover the leftover holder later as a cryptic os error 5 (Windows) or
  // leaving a stale daemon for the app to reject on build id (Unix).
  return 1;
}

/**
 * Report the leftover holder instead of guessing; cargo will still fail
 * precisely if we could not clear it.
 */
function reportRemaining(remaining) {
  const listed = (remaining ?? []).map(({ pid, path: image }) => `${pid} ${image}`).join(" | ");
  log(`still executing: ${listed || "unknown"}`);
  warnIfDevAppRunning();
  if (!IS_WINDOWS) return;
  try {
    const holders = ps(`
$paths = @('${TARGET_PREFIX}\\debug\\${DAEMON_IMAGE}', '${TARGET_PREFIX}\\release\\${DAEMON_IMAGE}')
Get-Process | ForEach-Object { $p = $_; try { foreach ($m in $p.Modules) { if ($paths -contains $m.FileName) { Write-Output ('holder ' + $p.Id + ' ' + $p.ProcessName) } } } catch { } }
`)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const holder of holders) log(holder);
  } catch {
    // diagnostics only
  }
}

// Bun sets `import.meta.main`; under plain node the stopper still runs unless a
// test runner (VITEST) imported this module for its pure helpers.
if (import.meta.main ?? !process.env.VITEST) process.exit(main());
