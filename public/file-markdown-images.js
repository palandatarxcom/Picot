// ABOUTME: Resolves relative Markdown image paths against the previewed file's directory.
// ABOUTME: Replaces each <img> src with a workspace-bytes data URL, or marks it missing.

/**
 * Loopback subresource loads cannot carry the capability header the
 * `/v2/files/raw` route requires, and `<base href="/">` points relative
 * paths at app assets, so preview images are read over the data plane and
 * inlined. Remote (http/https) sources stay untouched — CSP decides those.
 */

import { normalizeLocalPath, parentLocalPath, relativeLocalPath } from "./workspace/path-utils.js";

const IMAGE_MIME_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

function extensionOf(path) {
  const match = /\.([a-z0-9]+)$/i.exec(path);
  return match ? match[1].toLowerCase() : "";
}

// Windows drive letters look like a URL scheme (`C:`); classify them as paths.
const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;
const URL_SUFFIX = /[?#]/;

/**
 * Workspace-relative path for a local image source. `undefined` means "leave
 * the source alone" (remote, protocol-relative or inline); `null` means local
 * but unreadable (outside the workspace, or a malformed escape). Absolute
 * in-workspace paths are clamped to the workspace root.
 */
export function resolveMarkdownImagePath(src, { markdownPath, workspaceRoot } = {}) {
  // Drop `?query`/`#hash` first, then decode once: markdown-it percent-encodes
  // the path, and the containment check must see the real bytes
  // (`%2e%2e%2f` has to collapse to `../` before it is judged).
  let value;
  try {
    const raw = (src || "").trim();
    // Keep the `?` of a Windows verbatim prefix out of the query split.
    const prefix = raw.startsWith("\\\\?\\") ? raw.slice(0, 4) : "";
    value = decodeURIComponent(prefix + raw.slice(prefix.length).split(URL_SUFFIX)[0]);
  } catch {
    return null; // malformed percent-escape: not a readable local file
  }
  if (!value || value.startsWith("data:") || value.startsWith("blob:")) return undefined;
  // Protocol-relative sources stay untouched, unless the decoded path still
  // carries `.`/`..` segments (`//host/%2e%2e`): unreadable rather than remote.
  if (value.startsWith("//")) {
    const segments = value.slice(2).split(/[/\\]/).slice(1);
    return segments.some((segment) => segment === "." || segment === "..") ? null : undefined;
  }
  if (!WINDOWS_DRIVE.test(value) && /^[a-z][a-z0-9+.-]*:/i.test(value)) return undefined;

  const normalizedValue = normalizeLocalPath(value);
  const absolute =
    normalizedValue.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalizedValue) ||
    normalizedValue.startsWith("//");
  const target = absolute
    ? normalizedValue
    : normalizedValue.startsWith("~/")
      ? `${normalizeLocalPath(workspaceRoot)}/${normalizedValue.slice(2)}`
      : `${parentLocalPath(markdownPath || workspaceRoot)}/${normalizedValue}`;

  return relativeLocalPath(target, workspaceRoot) || null;
}

// A gallery otherwise fires one `fileRaw` per image at once.
const MAX_CONCURRENT_READS = 4;

/**
 * Localize the images of a rendered Markdown fragment. The fragment may be
 * detached; sources are stripped synchronously so the WebView never requests
 * the bogus app-relative URL, then restored as data URLs as reads land.
 * Read failures leave the alt text visible plus `file-markdown-image-missing`.
 */
export async function localizeMarkdownImages(
  container,
  { markdownPath, workspaceRoot, readRaw } = {},
) {
  const pending = [];
  for (const img of container.querySelectorAll("img")) {
    const src = img.getAttribute("src") || "";
    const relativePath = resolveMarkdownImagePath(src, { markdownPath, workspaceRoot });
    if (relativePath === undefined) continue;
    img.removeAttribute("src");
    const mimeType = relativePath ? IMAGE_MIME_TYPES[extensionOf(relativePath)] : null;
    if (!mimeType || typeof readRaw !== "function") {
      img.classList.add("file-markdown-image-missing");
      continue;
    }
    pending.push({ img, mimeType, relativePath });
  }
  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const { img, mimeType, relativePath } = pending[next++];
      try {
        const base64 = await readRaw(relativePath);
        if (typeof base64 !== "string" || !base64) throw new Error("empty image bytes");
        img.setAttribute("src", `data:${mimeType};base64,${base64}`);
      } catch {
        img.classList.add("file-markdown-image-missing");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_READS, pending.length) }, worker));
}
