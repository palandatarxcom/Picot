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
        copyPath: "Copy path",
        fileActions: "File actions",
      },
    },
    zh: {
      tools: {
        streaming: "执行中",
        complete: "完成",
        error: "错误",
        copyOutput: "复制输出",
        openInPreview: "在预览中打开",
        copyPath: "复制路径",
        fileActions: "文件操作",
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

describe("ToolCardRenderer file reference menu", () => {
  async function renderCard(container) {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n, setLocale } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const renderer = new ToolCardRenderer(container, { enableFileRefs: true });
    // Attached so the menu trigger can actually take focus (detached nodes
    // cannot be focused in jsdom or the browser).
    document.body.appendChild(container);
    renderer.createToolCard({
      toolCallId: "write-menu",
      toolName: "write",
      status: "complete",
      args: { path: "docs/index.html" },
    });
    return { renderer, setLocale };
  }

  // importFreshI18n() resets the module registry, so the context-menu instance
  // under test can differ between tests; drop stray menus by DOM instead.
  function dropMenus() {
    for (const menu of document.querySelectorAll(".file-context-menu")) menu.remove();
  }

  function menuItems() {
    return [...document.querySelectorAll(".file-context-menu .context-menu-item")];
  }

  beforeEach(() => {
    dropMenus();
    for (const el of document.body.querySelectorAll(":scope > div")) el.remove();
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => {}) },
    });
  });

  it("exposes a keyboard-reachable menu trigger next to the file reference", async () => {
    const container = document.createElement("div");
    await renderCard(container);

    const trigger = container.querySelector(".tool-file-ref-menu");
    expect(trigger).not.toBeNull();
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-label")).toContain("docs/index.html");
    // The trigger is a sibling of the ref button, never nested inside it: a
    // button inside a button is unreachable by keyboard on some hosts.
    const ref = container.querySelector(".tool-file-ref");
    expect(ref.contains(trigger)).toBe(false);
    expect(trigger.closest(".tool-file-ref")).toBeNull();

    trigger.focus();
    expect(document.activeElement).toBe(trigger);
  });

  it("opens a two-item menu and focuses the first item", async () => {
    const container = document.createElement("div");
    await renderCard(container);

    container.querySelector(".tool-file-ref-menu").click();
    expect(menuItems().map((item) => item.textContent)).toEqual(["Copy path", "Open in preview"]);
    // Keyboard users land on an item, not on the page body.
    expect(document.activeElement).toBe(menuItems()[0]);

    const seen = [];
    container.addEventListener("previewfile", (event) => seen.push(event.detail.path));
    // The main click on the path itself still opens the preview, unchanged.
    expect(seen).toEqual([]);
    container.querySelector(".tool-file-ref").click();
    expect(seen).toEqual(["docs/index.html"]);
  });

  it("Copy path writes the file path to the clipboard and shows copy feedback", async () => {
    const container = document.createElement("div");
    await renderCard(container);

    const trigger = container.querySelector(".tool-file-ref-menu");
    trigger.click();
    menuItems()[0].click();

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("docs/index.html");
    expect(menuItems()).toEqual([]);
    // The copied flash lands after the clipboard promise settles.
    await vi.waitFor(() => expect(trigger.classList.contains("copied")).toBe(true));
  });

  it("Open preview emits previewfile with the path and closes the menu", async () => {
    const container = document.createElement("div");
    await renderCard(container);
    const seen = [];
    container.addEventListener("previewfile", (event) => seen.push(event.detail.path));

    container.querySelector(".tool-file-ref-menu").click();
    menuItems()[1].click();

    expect(seen).toEqual(["docs/index.html"]);
    expect(menuItems()).toEqual([]);
  });

  it("closes on Escape and on a click outside the menu", async () => {
    const container = document.createElement("div");
    await renderCard(container);
    const trigger = container.querySelector(".tool-file-ref-menu");

    trigger.click();
    expect(menuItems()).toHaveLength(2);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(menuItems()).toEqual([]);

    trigger.click();
    expect(menuItems()).toHaveLength(2);
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(menuItems()).toEqual([]);
  });

  it("localizes the trigger label on locale change", async () => {
    const container = document.createElement("div");
    const { setLocale } = await renderCard(container);

    await setLocale("zh");
    const trigger = container.querySelector(".tool-file-ref-menu");
    expect(trigger.getAttribute("aria-label")).toBe("文件操作: docs/index.html");
    expect(trigger.title).toBe("文件操作");
  });
});

describe("ToolCardRenderer scroll follow", () => {
  it("history cards never scroll the transcript; live cards follow the bottom", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const container = document.createElement("div");
    Object.defineProperty(container, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(container, "clientHeight", { configurable: true, value: 400 });
    let top = 0;
    const writes = [];
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value) => {
        writes.push(value);
        top = value;
      },
    });
    const renderer = new ToolCardRenderer(container);

    renderer.createHistoryCard({
      toolCallId: "history-bash",
      toolName: "bash",
      args: { command: "ls" },
    });
    renderer.addHistoryResult("history-bash", { content: [{ type: "text", text: "ok" }] }, false);
    expect(writes).toEqual([]);

    renderer.createToolCard({
      toolCallId: "live-bash",
      toolName: "bash",
      status: "pending",
      args: { command: "ls" },
    });
    expect(writes.at(-1)).toBe(1000);
  });
  function setupScrollContainer() {
    const container = document.createElement("div");
    let height = 1000;
    let top = 0;
    const writes = [];
    Object.defineProperty(container, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(container, "scrollHeight", {
      configurable: true,
      get: () => height,
    });
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value) => {
        writes.push(value);
        top = value;
      },
    });
    container.scrollTo = vi.fn(({ top: target } = {}) => {
      if (typeof target === "number") container.scrollTop = target;
    });
    return {
      container,
      writes,
      grow: (next) => {
        height = next;
      },
    };
  }

  it("live card updates and finalize follow a growing transcript; history results never move it", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const { container, writes, grow } = setupScrollContainer();
    const renderer = new ToolCardRenderer(container);

    renderer.createToolCard({
      toolCallId: "live-grow",
      toolName: "read",
      status: "pending",
      args: { path: "a.txt" },
    });
    expect(writes.at(-1)).toBe(1000);

    grow(1400);
    renderer.updateToolCard({
      toolCallId: "live-grow",
      toolName: "read",
      status: "streaming",
      args: { path: "a.txt" },
      partialResult: { content: [{ type: "text", text: "partial" }] },
    });
    expect(writes.at(-1)).toBe(1400);

    grow(1700);
    renderer.finalizeToolCard("live-grow", { content: [{ type: "text", text: "done" }] }, false);
    expect(writes.at(-1)).toBe(1700);

    const historyWrites = writes.length;
    renderer.createHistoryCard({
      toolCallId: "hist-grow",
      toolName: "bash",
      args: { command: "ls" },
    });
    grow(2000);
    renderer.addHistoryResult("hist-grow", { content: [{ type: "text", text: "ok" }] }, false);
    expect(writes.length).toBe(historyWrites);
  });

  it("bash streaming follows only after its requestAnimationFrame refresh, at the latest height", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const { container, writes, grow } = setupScrollContainer();
    const frames = [];
    vi.stubGlobal("requestAnimationFrame", (callback) => {
      frames.push(callback);
      return frames.length;
    });
    const renderer = new ToolCardRenderer(container);
    renderer.createToolCard({
      toolCallId: "bash-raf",
      toolName: "bash",
      status: "pending",
      args: { command: "seq 1 100" },
    });
    expect(writes.at(-1)).toBe(1000);

    writes.length = 0;
    grow(1500);
    renderer.updateToolCard({
      toolCallId: "bash-raf",
      toolName: "bash",
      status: "streaming",
      args: { command: "seq 1 100" },
      partialResult: { content: [{ type: "text", text: "1\n2\n3" }] },
    });
    expect(frames).toHaveLength(1);
    expect(writes).toEqual([]);

    grow(2100);
    frames.shift()();
    expect(container.querySelector(".tool-output").textContent).toContain("1\n2\n3");
    expect(writes.at(-1)).toBe(2100);
  });

  it("respects a user scroll-up pause and re-arms on the scroll-to-bottom control", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const { container, writes, grow } = setupScrollContainer();
    const { createScrollOwner } = await import("./session/scroll-ownership.js");
    const owner = createScrollOwner({ container });
    const renderer = new ToolCardRenderer(container, { scrollOwner: owner });
    renderer.createToolCard({
      toolCallId: "live-user",
      toolName: "read",
      status: "pending",
      args: { path: "a.txt" },
    });
    expect(renderer.scrollOwner.isFollowing()).toBe(true);

    container.dispatchEvent(new Event("wheel"));
    container.scrollTop = 50;
    container.dispatchEvent(new Event("scroll"));
    expect(renderer.scrollOwner.isFollowing()).toBe(false);
    writes.length = 0;
    grow(1600);
    renderer.updateToolCard({
      toolCallId: "live-user",
      toolName: "read",
      status: "streaming",
      args: { path: "a.txt" },
      partialResult: { content: [{ type: "text", text: "out" }] },
    });
    expect(writes).toEqual([]);
    expect(container.scrollTop).toBe(50);

    renderer.scrollOwner.followBottom();
    expect(renderer.scrollOwner.isFollowing()).toBe(true);
    writes.length = 0;
    grow(2200);
    renderer.updateToolCard({
      toolCallId: "live-user",
      toolName: "read",
      status: "streaming",
      args: { path: "a.txt" },
      partialResult: { content: [{ type: "text", text: "more" }] },
    });
    expect(writes.at(-1)).toBe(2200);
  });

  it("a queued bash refresh from a cleared view never scrolls the next session", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const { container, writes, grow } = setupScrollContainer();
    const frames = [];
    vi.stubGlobal("requestAnimationFrame", (callback) => {
      frames.push(callback);
      return frames.length;
    });
    const renderer = new ToolCardRenderer(container);
    renderer.createToolCard({
      toolCallId: "bash-clear",
      toolName: "bash",
      status: "pending",
      args: { command: "ls" },
    });
    renderer.updateToolCard({
      toolCallId: "bash-clear",
      toolName: "bash",
      status: "streaming",
      args: { command: "ls" },
      partialResult: { content: [{ type: "text", text: "x" }] },
    });
    renderer.clear();
    writes.length = 0;
    grow(3000);
    frames.forEach((callback) => {
      callback();
    });
    expect(writes).toEqual([]);
  });

  it("an image decoding after a live result follows the tail; history images do not", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const { container, writes, grow } = setupScrollContainer();
    const renderer = new ToolCardRenderer(container);
    renderer.createToolCard({
      toolCallId: "img-live",
      toolName: "read",
      status: "streaming",
      args: { path: "a.png" },
    });
    grow(1400);
    renderer.finalizeToolCard(
      "img-live",
      {
        content: [
          { type: "text", text: "ok" },
          { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        ],
      },
      false,
    );
    const liveImg = container.querySelector("img.tool-media-image");
    expect(liveImg).not.toBeNull();
    writes.length = 0;
    grow(1900);
    liveImg.dispatchEvent(new Event("load"));
    expect(writes.at(-1)).toBe(1900);

    const historyCard = renderer.createHistoryCard({
      toolCallId: "img-history",
      toolName: "read",
      args: { path: "b.png" },
    });
    renderer.addHistoryResult(
      "img-history",
      {
        content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
      },
      false,
    );
    const historyImg = historyCard.querySelector("img.tool-media-image");
    expect(historyImg).not.toBeNull();
    writes.length = 0;
    grow(2400);
    historyImg.dispatchEvent(new Event("load"));
    expect(writes).toEqual([]);
  });
  it("late image load callbacks after clear or destroy never scroll the transcript", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const { container, writes, grow } = setupScrollContainer();
    const renderer = new ToolCardRenderer(container);

    renderer.createToolCard({
      toolCallId: "img-clear",
      toolName: "read",
      status: "streaming",
      args: { path: "a.png" },
    });
    grow(1400);
    renderer.finalizeToolCard(
      "img-clear",
      { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] },
      false,
    );
    const clearedImg = container.querySelector("img.tool-media-image");
    expect(clearedImg).not.toBeNull();
    renderer.clear();
    writes.length = 0;
    grow(1900);
    clearedImg.dispatchEvent(new Event("load"));
    expect(writes).toEqual([]);

    renderer.createToolCard({
      toolCallId: "img-destroy",
      toolName: "read",
      status: "streaming",
      args: { path: "b.png" },
    });
    grow(2100);
    renderer.finalizeToolCard(
      "img-destroy",
      { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] },
      false,
    );
    const destroyedImg = container.querySelector("img.tool-media-image");
    expect(destroyedImg).not.toBeNull();
    renderer.destroy();
    writes.length = 0;
    grow(2400);
    destroyedImg.dispatchEvent(new Event("load"));
    expect(writes).toEqual([]);
  });

  it("an image load error replaces the image with a placeholder and follows a live card", async () => {
    vi.stubGlobal("fetch", makeFetchMock());
    const { initI18n } = await importFreshI18n();
    await initI18n();
    const { ToolCardRenderer } = await import("./ui/tool-card.js");
    const { container, writes, grow } = setupScrollContainer();
    const renderer = new ToolCardRenderer(container);
    renderer.createToolCard({
      toolCallId: "img-error",
      toolName: "read",
      status: "streaming",
      args: { path: "c.png" },
    });
    grow(1500);
    renderer.finalizeToolCard(
      "img-error",
      { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] },
      false,
    );
    const img = container.querySelector("img.tool-media-image");
    expect(img).not.toBeNull();
    writes.length = 0;
    grow(1800);
    img.dispatchEvent(new Event("error"));
    expect(container.querySelector("img.tool-media-image")).toBeNull();
    const placeholder = container.querySelector(".tool-media-placeholder");
    expect(placeholder).not.toBeNull();
    expect(placeholder.dataset.reason).toBe("loadFailed");
    expect(writes.at(-1)).toBe(1800);
  });
});
