import { beforeEach, describe, expect, it, vi } from "vitest";

function makeFetchMock(handlers = {}) {
  const defaults = {
    en: {
      tools: {
        streaming: "streaming",
        complete: "complete",
        error: "error",
        copyOutput: "Copy output",
        openInPreview: "Open in preview",
      },
    },
    zh: {
      tools: {
        streaming: "执行中",
        complete: "完成",
        error: "错误",
        copyOutput: "复制输出",
        openInPreview: "在预览中打开",
      },
    },
  };
  return vi.fn(async (url) => {
    const u = String(url);
    if (u.includes("/locales/en.json"))
      return { ok: true, status: 200, json: async () => handlers.en ?? defaults.en };
    if (u.includes("/locales/zh.json"))
      return handlers.zh === null
        ? { ok: false, status: 404, json: async () => ({}) }
        : { ok: true, status: 200, json: async () => handlers.zh ?? defaults.zh };
    return { ok: false, status: 404, json: async () => ({}) };
  });
}

async function importFreshI18n() {
  vi.resetModules();
  return import("./i18n.js");
}

beforeEach(() => {
  document.cookie.split(";").forEach((c) => {
    const name = c.split("=")[0].trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  });
  vi.unstubAllGlobals();
});

describe("ToolCardRenderer status localization", () => {
  it("createToolCard sets dataset.status to raw status and displays localized text", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");

    const container = document.createElement("div");
    const renderer = new ToolCardRenderer(container);
    const card = renderer.createToolCard({
      toolCallId: "tc1",
      toolName: "read",
      status: "streaming",
      args: {},
    });

    const statusEl = card.querySelector(".tool-status");
    expect(statusEl.dataset.status).toBe("streaming");
    expect(statusEl.textContent).toBe("streaming");
    expect(statusEl.className).toContain("tool-status");
    expect(statusEl.className).toContain("streaming");
  });

  it("finalizeToolCard updates dataset.status to complete", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");

    const container = document.createElement("div");
    const renderer = new ToolCardRenderer(container);
    const card = renderer.createToolCard({
      toolCallId: "tc2",
      toolName: "read",
      status: "streaming",
      args: {},
    });

    renderer.finalizeToolCard("tc2", "result text", false);
    const statusEl = card.querySelector(".tool-status");
    expect(statusEl.dataset.status).toBe("complete");
    expect(statusEl.textContent).toBe("complete");
  });

  it("finalizeToolCard updates dataset.status to error", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");

    const container = document.createElement("div");
    const renderer = new ToolCardRenderer(container);
    const card = renderer.createToolCard({
      toolCallId: "tc3",
      toolName: "read",
      status: "streaming",
      args: {},
    });

    renderer.finalizeToolCard("tc3", "error text", true);
    const statusEl = card.querySelector(".tool-status");
    expect(statusEl.dataset.status).toBe("error");
    expect(statusEl.textContent).toBe("error");
  });
});

describe("ToolCardRenderer locale change", () => {
  it("existing tool-status text is repainted from tools.* on locale change", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n, setLocale } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");

    const container = document.createElement("div");
    const renderer = new ToolCardRenderer(container);
    renderer.createToolCard({
      toolCallId: "tc4",
      toolName: "read",
      status: "streaming",
      args: {},
    });

    let statusEl = container.querySelector(".tool-status");
    expect(statusEl.textContent).toBe("streaming");

    await setLocale("zh");
    statusEl = container.querySelector(".tool-status");
    expect(statusEl.textContent).toBe("执行中");
    expect(statusEl.dataset.status).toBe("streaming");
  });

  it("copy-output-btn title and aria-label repaint on locale change", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n, setLocale } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");

    const container = document.createElement("div");
    const renderer = new ToolCardRenderer(container);
    renderer.createToolCard({
      toolCallId: "tc5",
      toolName: "read",
      status: "streaming",
      args: {},
    });

    let copyBtn = container.querySelector(".copy-output-btn");
    expect(copyBtn.title).toBe("Copy output");

    await setLocale("zh");
    copyBtn = container.querySelector(".copy-output-btn");
    expect(copyBtn.title).toBe("复制输出");
    expect(copyBtn.getAttribute("aria-label")).toBe("复制输出");
  });
});

describe("ToolCardRenderer teardown", () => {
  it("destroy() clears cards, stops locale updates, and is idempotent", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n, setLocale } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const container = document.createElement("div");
    const renderer = new ToolCardRenderer(container);
    renderer.createToolCard({
      toolCallId: "t1",
      toolName: "bash",
      status: "streaming",
      args: {},
    });
    expect(container.querySelector(".tool-card")).toBeTruthy();

    renderer.destroy();
    expect(() => renderer.destroy()).not.toThrow();
    expect(renderer.toolCards.size).toBe(0);
    // A locale change after destroy must not throw or re-render.
    await setLocale("zh");
  });

  it("destroy() makes queued scroll callbacks safe", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const queuedFrames = [];
    vi.stubGlobal("requestAnimationFrame", (callback) => {
      queuedFrames.push(callback);
      return queuedFrames.length;
    });
    const renderer = new ToolCardRenderer(document.createElement("div"));
    renderer.createToolCard({
      toolCallId: "t2",
      toolName: "bash",
      status: "streaming",
      args: {},
    });

    renderer.destroy();
    expect(() => {
      queuedFrames.forEach((callback) => {
        callback();
      });
    }).not.toThrow();
  });
});

describe("ToolCardRenderer file references", () => {
  it("turns a path argument into a preview button that emits previewfile", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");

    const container = document.createElement("div");
    const seen = [];
    container.addEventListener("previewfile", (event) => seen.push(event.detail.path));
    const renderer = new ToolCardRenderer(container, { enableFileRefs: true });
    renderer.createToolCard({
      toolCallId: "write-1",
      toolName: "write",
      status: "complete",
      args: { path: "docs/index.html" },
    });

    const ref = container.querySelector(".tool-file-ref");
    expect(ref).not.toBeNull();
    expect(ref.dataset.path).toBe("docs/index.html");
    // The path rides behind the shared 16px file-type glyph (same icon set as
    // the Files panel), and the glyph stays out of the accessible name.
    const icon = ref.querySelector("svg.file-type-icon");
    expect(icon).not.toBeNull();
    expect(icon.getAttribute("width")).toBe("16");
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(ref.textContent).toBe("docs/index.html");
    expect(ref.getAttribute("aria-label")).toContain("docs/index.html");
    ref.click();
    expect(seen).toEqual(["docs/index.html"]);
    expect(container.querySelector(".tool-card-body")?.classList.contains("expanded")).toBe(false);
  });

  it("suppresses the file-ref button unless file references are enabled", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");

    const container = document.createElement("div");
    const renderer = new ToolCardRenderer(container); // default: no previewfile listener
    renderer.createToolCard({
      toolCallId: "write-2",
      toolName: "write",
      status: "complete",
      args: { path: "docs/index.html" },
    });

    // The path is still shown, but not as a focusable preview button.
    expect(container.querySelector(".tool-file-ref")).toBeNull();
    expect(container.querySelector(".tool-args-preview")?.textContent).toBe("docs/index.html");
  });

  it("keeps non-path previews as plain text", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");

    const container = document.createElement("div");
    const renderer = new ToolCardRenderer(container);
    renderer.createToolCard({
      toolCallId: "bash-1",
      toolName: "bash",
      status: "complete",
      args: { command: "ls -la" },
    });

    expect(container.querySelector(".tool-file-ref")).toBeNull();
    expect(container.querySelector(".tool-args-preview")?.textContent).toBe("ls -la");
  });

  it("gives rebuilt history cards the same icon on their file reference", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");

    const container = document.createElement("div");
    const renderer = new ToolCardRenderer(container, { enableFileRefs: true });
    renderer.createHistoryCard({
      toolCallId: "write-3",
      toolName: "write",
      args: { path: "src/app.ts" },
    });

    const ref = container.querySelector(".tool-file-ref");
    expect(ref).not.toBeNull();
    const icon = ref.querySelector("svg.file-type-icon");
    expect(icon).not.toBeNull();
    expect(icon.getAttribute("width")).toBe("16");
    expect(ref.textContent).toBe("src/app.ts");
  });
});
