// ABOUTME: Verifies Markdown preview images resolve to workspace data URLs.
// ABOUTME: Covers relative, home, Windows, encoded, remote, inline and failing sources.

import { beforeEach, describe, expect, test, vi } from "vitest";
import { localizeMarkdownImages, resolveMarkdownImagePath } from "./file-markdown-images.js";
import { renderFileMarkdown } from "./file-preview-markdown.js";

const WORKSPACE = "/work/picot";
const MARKDOWN = "/work/picot/docs/guide/intro.md";

let container;

beforeEach(() => {
  document.body.replaceChildren();
  container = document.createElement("div");
  document.body.appendChild(container);
});

function mount(src, alt = "diagram") {
  const img = document.createElement("img");
  img.setAttribute("src", src);
  img.setAttribute("alt", alt);
  container.appendChild(img);
  return img;
}

describe("resolveMarkdownImagePath", () => {
  test.each([
    ["images/a.png", "docs/guide/images/a.png"],
    ["./a.png", "docs/guide/a.png"],
    ["../assets/a.png", "docs/assets/a.png"],
    ["/work/picot/root.png", "root.png"],
    ["~/shared/a.png", "shared/a.png"],
    ["images/my%20photo.png", "docs/guide/images/my photo.png"],
    ["%E5%9B%BE%E5%83%8F/%E5%9B%BE.png", "docs/guide/图像/图.png"],
    ["100%25.png", "docs/guide/100%.png"],
    ["images/a.png?v=1", "docs/guide/images/a.png"],
    ["images/a.png#frag", "docs/guide/images/a.png"],
  ])("resolves %s to %s", (src, expected) => {
    expect(
      resolveMarkdownImagePath(src, { markdownPath: MARKDOWN, workspaceRoot: WORKSPACE }),
    ).toBe(expected);
  });

  test("treats a protocol-relative source with dot segments as unreadable", () => {
    // Decoding runs first, so `%2e%2e` is a real parent segment here.
    expect(
      resolveMarkdownImagePath("//host/%2e%2e", {
        markdownPath: MARKDOWN,
        workspaceRoot: WORKSPACE,
      }),
    ).toBeNull();
    expect(
      resolveMarkdownImagePath("//host/img.png", {
        markdownPath: MARKDOWN,
        workspaceRoot: WORKSPACE,
      }),
    ).toBeUndefined();
  });

  test("leaves remote, protocol-relative, and inline sources alone", () => {
    for (const src of [
      "https://cdn.test/a.png",
      "//cdn.test/a.png",
      "data:image/png;base64,AAA",
      "blob:https://app.test/uuid",
      // file: URLs are rejected upstream: markdown-it drops them and the
      // sanitizer never lets the src through, so the resolver has no branch.
      "file:///etc/passwd",
    ]) {
      expect(
        resolveMarkdownImagePath(src, { markdownPath: MARKDOWN, workspaceRoot: WORKSPACE }),
      ).toBeUndefined();
    }
  });

  test("rejects sources outside the workspace", () => {
    for (const src of [
      "../../../../etc/passwd",
      // Percent-encoded traversal must not survive decoding.
      "%2e%2e%2f%2e%2e%2f%2e%2e%2f%2e%2e%2fetc/passwd",
      "..%2f..%2f..%2f..%2fetc/passwd",
      "/etc/passwd",
    ]) {
      expect(
        resolveMarkdownImagePath(src, { markdownPath: MARKDOWN, workspaceRoot: WORKSPACE }),
        src,
      ).toBeNull();
    }
  });

  test("treats a malformed percent escape as unreadable instead of throwing", () => {
    expect(
      resolveMarkdownImagePath("images/a%zz.png", {
        markdownPath: MARKDOWN,
        workspaceRoot: WORKSPACE,
      }),
    ).toBeNull();
  });

  test("classifies Windows drive paths as paths, not as a URL scheme", () => {
    const windows = {
      markdownPath: "C:/work/picot/docs/intro.md",
      workspaceRoot: "C:\\work\\picot",
    };
    expect(resolveMarkdownImagePath("C:/work/picot/win.png", windows)).toBe("win.png");
    expect(resolveMarkdownImagePath("C:\\work\\picot\\win.png", windows)).toBe("win.png");
    expect(resolveMarkdownImagePath("img/a.png", windows)).toBe("docs/img/a.png");
    // Containment still wins: another drive is outside the workspace.
    expect(resolveMarkdownImagePath("D:/other/win.png", windows)).toBeNull();
  });
});

describe("localizeMarkdownImages", () => {
  test("replaces a relative source with a data URL from raw bytes", async () => {
    const img = mount("images/a.png");
    const readRaw = vi.fn(() => Promise.resolve("QUJD"));

    await localizeMarkdownImages(container, {
      markdownPath: MARKDOWN,
      workspaceRoot: WORKSPACE,
      readRaw,
    });

    expect(readRaw).toHaveBeenCalledWith("docs/guide/images/a.png");
    expect(img.getAttribute("src")).toBe("data:image/png;base64,QUJD");
    expect(img.classList.contains("file-markdown-image-missing")).toBe(false);
  });

  test("reads the path markdown-it actually emitted for spaces and non-ASCII", async () => {
    // markdown-it percent-encodes `src`; the resolver must decode before it
    // touches the filesystem, otherwise these files never open.
    container.appendChild(renderFileMarkdown("![a](<images/my photo.png>)\n\n![b](图像/图.png)"));
    const readRaw = vi.fn(() => Promise.resolve("QUJD"));
    await localizeMarkdownImages(container, {
      markdownPath: MARKDOWN,
      workspaceRoot: WORKSPACE,
      readRaw,
    });

    expect(readRaw.mock.calls.map(([path]) => path).sort()).toEqual([
      "docs/guide/images/my photo.png",
      "docs/guide/图像/图.png",
    ]);
  });

  test("caps concurrent raw reads", async () => {
    for (let i = 0; i < 7; i++) mount(`images/${i}.png`);
    let inFlight = 0;
    let peak = 0;
    const readRaw = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return "QUJD";
    };

    await localizeMarkdownImages(container, {
      markdownPath: MARKDOWN,
      workspaceRoot: WORKSPACE,
      readRaw,
    });

    expect(peak).toBe(4);
    expect(container.querySelectorAll('img[src^="data:image/png;base64,"]').length).toBe(7);
  });

  test("never reads inline or remote sources", async () => {
    const inline = mount("data:image/png;base64,AAA");
    const remote = mount("https://cdn.test/a.webp");
    const readRaw = vi.fn(() => Promise.resolve("QUJD"));

    await localizeMarkdownImages(container, {
      markdownPath: MARKDOWN,
      workspaceRoot: WORKSPACE,
      readRaw,
    });

    expect(readRaw).not.toHaveBeenCalled();
    expect(inline.getAttribute("src")).toBe("data:image/png;base64,AAA");
    expect(remote.getAttribute("src")).toBe("https://cdn.test/a.webp");
  });

  test("a failed read keeps the alt text and marks the image missing", async () => {
    const img = mount("../assets/missing.png", "system diagram");

    await localizeMarkdownImages(container, {
      markdownPath: MARKDOWN,
      workspaceRoot: WORKSPACE,
      readRaw: () => Promise.reject(new Error("not found")),
    });

    expect(img.hasAttribute("src")).toBe(false);
    expect(img.getAttribute("alt")).toBe("system diagram");
    expect(img.classList.contains("file-markdown-image-missing")).toBe(true);
  });

  test("sources outside the workspace are marked missing without a read", async () => {
    const img = mount("/etc/logo.png");
    const readRaw = vi.fn(() => Promise.resolve("QUJD"));

    await localizeMarkdownImages(container, {
      markdownPath: MARKDOWN,
      workspaceRoot: WORKSPACE,
      readRaw,
    });

    expect(readRaw).not.toHaveBeenCalled();
    expect(img.classList.contains("file-markdown-image-missing")).toBe(true);
  });
});
