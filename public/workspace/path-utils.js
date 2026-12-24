// ABOUTME: Normalizes local filesystem paths for browser-side workspace features.
// ABOUTME: Preserves POSIX, Windows drive, and UNC roots without using the host OS APIs.

import { isWindowsRuntime } from "../platform.js";

function parseRoot(value) {
  if (value.startsWith("//")) {
    const parts = value.slice(2).split("/").filter(Boolean);
    if (parts.length >= 2) return { root: `//${parts[0]}/${parts[1]}`, rest: parts.slice(2) };
    if (parts.length === 1) return { root: `//${parts[0]}`, rest: [] };
    return { root: "//", rest: [] };
  }
  if (/^[A-Za-z]:\//.test(value))
    return { root: value.slice(0, 3), rest: value.slice(3).split("/") };
  if (value.startsWith("/")) return { root: "/", rest: value.slice(1).split("/") };
  return { root: "", rest: value.split("/") };
}

function normalizedParts(value) {
  const slashPath = value.replaceAll("\\", "/");
  const { root, rest } = parseRoot(slashPath);
  const parts = [];
  for (const part of rest) {
    if (!part || part === ".") continue;
    if (part === ".." && parts.at(-1) && parts.at(-1) !== "..") {
      parts.pop();
    } else if (part !== ".." || !root) {
      parts.push(part);
    }
  }
  return { root, parts };
}

function joinRoot(root, parts) {
  const body = parts.join("/");
  if (root === "/") return body ? `/${body}` : "/";
  if (root.endsWith("/")) return body ? `${root}${body}` : root;
  if (root) return body ? `${root}/${body}` : root;
  return body;
}

export function normalizeLocalPath(value) {
  if (typeof value !== "string") return "";
  const { root, parts } = normalizedParts(stripWindowsVerbatimPrefix(value.trim()));
  return joinRoot(root, parts);
}

/** Same local file? Windows drive/UNC paths compare case-insensitively
 *  after normalization (verbatim prefix, separators, dot segments). */
export function sameLocalPath(left, right) {
  return localPathKey(left) === localPathKey(right);
}

/** Stable Map/Set/cache key for a local path. Windows drive/UNC paths fold
 *  case; POSIX paths stay case-sensitive. Empty/invalid -> "". */
export function localPathKey(value) {
  const normalized = normalizeLocalPath(value);
  if (!normalized) return "";
  return /^(?:[A-Za-z]:\/|\/\/)/.test(normalized) ? normalized.toLowerCase() : normalized;
}

// Windows verbatim paths (`\\?\C:\...`, from Rust `canonicalize`) must lose
// their prefix before root parsing, mirroring pi_launch::strip_verbatim_prefix.
function stripWindowsVerbatimPrefix(value) {
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

function toNativeSeparators(posixPath, platform) {
  return platform === "windows" ? posixPath.replaceAll("/", "\\") : posixPath;
}

/** Format a local path for sidebar display without changing its filesystem meaning. */
export function displayLocalPath(
  value,
  { platform = isWindowsRuntime() ? "windows" : undefined } = {},
) {
  const normalized = normalizeLocalPath(value);
  if (!normalized) return "";
  const posix =
    normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) ? normalized : `/${normalized}`;
  return toNativeSeparators(posix, platform);
}

/**
 * Native-separator rendering of the canonical path for UI surfaces that must
 * not grow the display-only leading slash (header pill, tooltips). On
 * macOS/Linux the output equals normalizeLocalPath(); on Windows the
 * canonical forward slashes render as backslashes.
 */
export function displayNativePath(
  value,
  { platform = isWindowsRuntime() ? "windows" : undefined } = {},
) {
  const normalized = normalizeLocalPath(value);
  if (!normalized) return "";
  return toNativeSeparators(normalized, platform);
}

/**
 * Return a workspace-relative path only when both normalized paths share the
 * same canonical root and the file is contained by that root.
 */
export function relativeLocalPath(filePath, workspaceRoot) {
  const file = normalizeLocalPath(filePath);
  const root = normalizeLocalPath(workspaceRoot);
  if (!file || !root) return null;
  if (sameLocalPath(file, root)) return "";
  const windowsStyle = /^(?:[A-Za-z]:\/|\/\/)/.test(file) && /^(?:[A-Za-z]:\/|\/\/)/.test(root);
  const cmpFile = windowsStyle ? file.toLowerCase() : file;
  const cmpRoot = windowsStyle ? root.toLowerCase() : root;
  const prefix = cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
  return cmpFile.startsWith(prefix) ? file.slice(prefix.length) : null;
}

export function basenameLocalPath(value) {
  const normalized = normalizeLocalPath(value);
  if (!normalized || normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)) return normalized;
  const uncRoot = normalized.match(/^\/\/[^/]+\/[^/]+$/)?.[0];
  if (uncRoot) return uncRoot;
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

export function parentLocalPath(value) {
  const normalized = normalizeLocalPath(value);
  if (!normalized || normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)) return normalized;
  const { root, parts } = normalizedParts(normalized);
  if (parts.length === 0) return root;
  return joinRoot(root, parts.slice(0, -1));
}
