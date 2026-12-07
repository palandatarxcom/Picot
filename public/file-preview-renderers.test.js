import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFileRenderer } from "./file-preview-renderers.js";
import { initI18n } from "./i18n.js";

beforeEach(async () => {
  document.cookie.split(";").forEach((c) => {
    const name = c.split("=")[0].trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  });
  global.fetch = (_url) =>
    Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve({
          app: { welcome: "Welcome" },
          messages: { copy: "Copy", copied: "Copied!" },
          files: { loading: "Loading…" },
        }),
    });
  await initI18n();
});

let container;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  if (container?.parentNode) {
    container.parentNode.removeChild(container);
  }
});

describe("createFileRenderer — renderer selection", () => {
  test("Markdown → markdown renderer with preview mode", () => {
    const renderer = createFileRenderer({
      filePath: "README.md",
      content: "# Title",
      mode: "preview",
    });
    renderer.mount(container);
    expect(renderer.contentType).toBe("markdown");
    expect(container.querySelector(".file-markdown-preview")).not.toBeNull();
    renderer.destroy();
  });

  test("Markdown preview inlines relative images through the raw reader", async () => {
    const readImageRaw = vi.fn(() => Promise.resolve("QUJD"));
    const renderer = createFileRenderer({
      filePath: "/work/picot/README.md",
      content: "![logo](images/logo.png)",
      mode: "preview",
      workspaceRoot: "/work/picot",
      readImageRaw,
    });
    renderer.mount(container);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(readImageRaw).toHaveBeenCalledWith("images/logo.png");
    expect(container.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,QUJD");
    renderer.destroy();
  });

  test("Markdown edit mode → CodeMirror", () => {
    const renderer = createFileRenderer({
      filePath: "README.md",
      content: "# Title",
      mode: "edit",
    });
    renderer.mount(container);
    expect(container.querySelector(".cm-editor")).not.toBeNull();
    renderer.destroy();
  });

  test("JS text → CodeMirror renderer", () => {
    const renderer = createFileRenderer({
      filePath: "main.js",
      content: "const x = 1;\n",
      readOnly: true,
    });
    renderer.mount(container);
    expect(container.querySelector(".cm-editor")).not.toBeNull();
    expect(renderer.contentType).toBe("text");
    renderer.destroy();
  });

  test("Image → image renderer", () => {
    const renderer = createFileRenderer({
      filePath: "photo.png",
      fileName: "photo.png",
      rawUrl: "/v2/files/raw?workspaceId=workspace-1&path=photo.png",
    });
    renderer.mount(container);
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img.src).toContain("/v2/files/raw?workspaceId=workspace-1&path=photo.png");
    renderer.destroy();
  });

  test("Text renderer getValue returns content", () => {
    const renderer = createFileRenderer({
      filePath: "main.js",
      content: "const x = 1;\n",
    });
    renderer.mount(container);
    expect(renderer.getValue()).toBe("const x = 1;\n");
    renderer.destroy();
  });

  test("Text renderer update toggles readOnly", () => {
    const renderer = createFileRenderer({
      filePath: "main.js",
      content: "test\n",
      readOnly: true,
    });
    renderer.mount(container);
    renderer.update({ readOnly: false });
    // Should not throw.
    renderer.destroy();
  });

  test("Text renderer update toggles wrapLines", () => {
    const renderer = createFileRenderer({
      filePath: "main.js",
      content: "test\n",
      wrapLines: false,
    });
    renderer.mount(container);
    renderer.update({ wrapLines: true });
    renderer.destroy();
  });

  test("R script → text renderer (plain text fallback)", () => {
    const renderer = createFileRenderer({
      filePath: "analysis.R",
      content: "x <- 1\n",
    });
    renderer.mount(container);
    expect(renderer.contentType).toBe("text");
    expect(container.querySelector(".cm-editor")).not.toBeNull();
    renderer.destroy();
  });

  test("Unknown text → text renderer", () => {
    const renderer = createFileRenderer({
      filePath: "data.xyz",
      content: "some content\n",
    });
    renderer.mount(container);
    expect(renderer.contentType).toBe("text");
    renderer.destroy();
  });

  test("destroy cleans up DOM", () => {
    const renderer = createFileRenderer({
      filePath: "main.js",
      content: "test\n",
    });
    renderer.mount(container);
    expect(container.querySelector(".cm-editor")).not.toBeNull();
    renderer.destroy();
    expect(container.querySelector(".cm-editor")).toBeNull();
  });
});

describe("office upgrade button (spec 2026-09-22)", () => {
  test("converted markdown preview offers the built-in browser entry", () => {
    const calls = [];
    const renderer = createFileRenderer({
      filePath: "/ws/报告.docx",
      fileName: "报告.docx",
      content: "# 标题\n\n段落",
      renderAs: "markdown",
      onOpenInBrowser: () => calls.push("open"),
    });
    renderer.mount(container);
    const button = container.querySelector(".office-upgrade-button");
    expect(button).toBeTruthy();
    button.click();
    expect(calls).toEqual(["open"]);
  });

  test("no upgrade button without the onOpenInBrowser hook", () => {
    const renderer = createFileRenderer({
      filePath: "/ws/报告.docx",
      content: "# 标题",
      renderAs: "markdown",
    });
    renderer.mount(container);
    expect(container.querySelector(".office-upgrade-button")).toBeNull();
  });
});
