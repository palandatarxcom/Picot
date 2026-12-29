import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FilePreviewPanel } from "./file-preview-panel.js";
import { initI18n } from "./i18n.js";

let panel, resizer, tabBar, content, mainContainer;

beforeEach(async () => {
  document.cookie.split(";").forEach((c) => {
    const name = c.split("=")[0].trim();
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/`;
  });
  global.fetch = vi.fn((url) => {
    if (String(url).includes("/locales/")) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          messages: { copied: "Copied!" },
          nav: { newSideChat: "New Side Chat" },
          tabs: {
            status: {
              idle: "Idle — current tab",
              none: "Idle",
              working: "Running",
              unread: "Finished, unread",
            },
            closeAction: "Close {name}",
          },
          ephemeral: { generating: "Generating", unread: "Unread", sideChat: "Side Chat" },
          git: {
            comparison: { staged: "Staged", changes: "Changes", untracked: "Untracked" },
            diffOriginal: "Original",
            diffModified: "Modified",
            unifiedDiff: "Unified diff",
            diffEmpty: "No changes to display",
          },
          files: {
            preview: {
              close: "Close",
              closeTab: "Close tab",
              closeAll: "Close all tabs",
              hide: "Hide panel",
              conflict: "File modified externally",
              copyFailed: "Copy failed",
              loadError: "Failed to load file",
              loading: "Loading…",
              readOnly: "Read-only",
              saveError: "Failed to save file",
              saved: "Saved",
              saving: "Saving…",
              unsupportedBinary: "Unsupported binary",
              preview: "Preview",
              edit: "Edit",
              converted: {
                remoteImageHidden: "Remote image hidden",
              },
            },
            unsaved: { title: "Unsaved changes" },
          },
        }),
      });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({ content: "# Test\n", mtimeMs: 1700000000000 }),
    });
  });

  await initI18n();

  // Build DOM
  document.body.replaceChildren();
  mainContainer = document.createElement("div");
  mainContainer.className = "main";
  mainContainer.style.width = "800px";
  document.body.appendChild(mainContainer);

  panel = document.createElement("section");
  panel.className = "file-preview-panel collapsed";
  panel.id = "file-preview-panel";
  document.body.appendChild(panel);

  resizer = document.createElement("div");
  resizer.className = "file-preview-resizer collapsed";
  resizer.id = "file-preview-resizer";
  document.body.appendChild(resizer);

  tabBar = document.createElement("div");
  tabBar.className = "file-preview-tabs";
  tabBar.id = "file-preview-tabs";
  document.body.appendChild(tabBar);

  content = document.createElement("div");
  content.className = "file-preview-content";
  content.id = "file-preview-content";
  document.body.appendChild(content);

  // Panel control buttons.
  const enlargeBtn = document.createElement("button");
  enlargeBtn.id = "file-preview-enlarge";
  enlargeBtn.className = "hidden";
  document.body.appendChild(enlargeBtn);

  const collapseBtn = document.createElement("button");
  collapseBtn.id = "file-preview-collapse";
  document.body.appendChild(collapseBtn);

  const closeBtn = document.createElement("button");
  closeBtn.id = "file-preview-close";
  document.body.appendChild(closeBtn);

  const toolbar = document.createElement("div");
  toolbar.id = "file-preview-toolbar";
  document.body.appendChild(toolbar);
  for (const id of [
    "file-preview-toolbar-toggle",
    "file-preview-mode-preview",
    "file-preview-save",
    "file-preview-reload",
    "file-preview-search",
    "file-preview-go-to-line",
    "file-preview-copy",
    "file-preview-open",
  ]) {
    const button = document.createElement("button");
    button.id = id;
    document.body.appendChild(button);
  }
  const goToLineInput = document.createElement("input");
  goToLineInput.id = "file-preview-go-to-line-input";
  goToLineInput.className = "hidden";
  document.body.appendChild(goToLineInput);
  // Mirrors index.html: each checkbox is wrapped by a label that carries the
  // visible caption, so hiding the input alone would leave the text behind.
  for (const id of ["file-preview-wrap", "file-preview-autosave", "file-preview-diff-unified"]) {
    const label = document.createElement("label");
    label.className = "file-preview-toolbar-check";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = id;
    checkbox.checked = id === "file-preview-diff-unified";
    label.id = id === "file-preview-diff-unified" ? "file-preview-diff-unified-label" : "";
    label.classList.toggle("hidden", id === "file-preview-diff-unified");
    label.appendChild(checkbox);
    document.body.appendChild(label);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function createPanel(options = {}) {
  const storedValues = new Map();
  const transport = {
    fileRead: vi.fn(async (path, { signal } = {}) => {
      const response = await globalThis.fetch(
        `/test/host-file-read?path=${encodeURIComponent(path)}`,
        { signal },
      );
      if (!response.ok) {
        const error = new Error(`Host file read failed (${response.status})`);
        error.code = response.status === 403 ? "unauthorized_target" : undefined;
        throw error;
      }
      return response.json();
    }),
    fileWrite: vi.fn(async (path, content, options = {}) => {
      const response = await globalThis.fetch("/test/host-file-write", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: `/test/workspace/${path}`,
          content,
          expectedMtimeMs: options.expectedModifiedAtMs,
          force: options.force,
        }),
      });
      if (!response.ok) {
        const error = new Error((await response.json()).error || `HTTP ${response.status}`);
        error.code = response.status === 409 ? "file_conflict" : undefined;
        throw error;
      }
      return response.json();
    }),
    fileRawUrl: vi.fn((path) => `/v2/files/raw?path=${encodeURIComponent(path)}`),
    fileRaw: vi.fn(async () => ({ contentBase64: "-_8", modifiedAtMs: 1 })),
    openExternal: vi.fn(async () => ({})),
    browserPaneCreate: vi.fn(async () => ({})),
    browserPaneSetVisible: vi.fn(async () => ({})),
    browserPaneSetRect: vi.fn(async () => ({})),
    browserPaneDestroy: vi.fn(async () => ({})),
    browserPaneNavigate: vi.fn(async () => ({})),
    browserPaneEval: vi.fn(async () => ({})),
    browserPaneUrl: vi.fn(async () => ({})),
  };
  return new FilePreviewPanel({
    panel,
    resizer,
    tabBar,
    content,
    mainContainer,
    workspaceRoot: "/test/workspace",
    storage: {
      getItem: (key) => storedValues.get(key) ?? null,
      setItem: (key, value) => storedValues.set(key, String(value)),
      removeItem: (key) => storedValues.delete(key),
    },
    ...options,
    transport: options.transport || transport,
  });
}

describe("FilePreviewPanel", () => {
  test("reports transient panel activation and close state changes", () => {
    const onStateChange = vi.fn();
    const p = createPanel({ onStateChange });
    p.registerTransientTab({
      id: "side-1",
      title: "Side Chat",
      contentElement: document.createElement("div"),
      onActivate: () => {},
      onDeactivate: () => {},
    });

    p.activateContent({ kind: "transient", id: "side-1" });
    expect(onStateChange).toHaveBeenLastCalledWith({
      panelOpen: true,
      activeContent: { kind: "transient", id: "side-1" },
    });

    p.hidePanel();
    expect(onStateChange).toHaveBeenLastCalledWith({
      panelOpen: false,
      activeContent: null,
    });
    p.destroy();
  });

  test("renders converted responses as read-only Markdown", async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: async () => ({
          previewStatus: "ready",
          renderAs: "markdown",
          content: "# Converted",
          editable: false,
        }),
      }),
    );
    const p = createPanel();
    await p.openFile("/test/workspace/mail.eml");
    expect(p.state.getActiveTab()).toMatchObject({
      editable: false,
      mode: "preview",
      renderAs: "markdown",
    });
    expect(content.querySelector(".file-markdown-preview")).not.toBeNull();
    expect(document.getElementById("file-preview-mode-preview").disabled).toBe(true);
    p.destroy();
  });

  test("image previews render from authenticated data URLs", async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: async () => ({
          mimeType: "image/png",
          isBinary: true,
          editable: false,
          mtimeMs: 1700000000000,
        }),
      }),
    );
    const p = createPanel();
    await p.openFile("/test/workspace/photo.png");
    const img = content.querySelector(".file-image-img");
    expect(img?.getAttribute("src")).toBe("data:image/png;base64,+/8=");
    p.destroy();
  });

  test("a Side Chat tab hides every file-scoped panel control", async () => {
    const pathBar = document.createElement("div");
    pathBar.id = "file-preview-path";
    document.body.appendChild(pathBar);
    const p = createPanel();
    await p.openFile("/test/workspace/README.md");
    const toggle = document.getElementById("file-preview-toolbar-toggle");
    const toolbar = document.getElementById("file-preview-toolbar");
    expect(toggle.classList.contains("hidden")).toBe(false);

    p.registerTransientTab({
      id: "sc-toolbar",
      title: "Side Chat",
      contentElement: document.createElement("div"),
      onActivate: () => {},
      onDeactivate: () => {},
    });
    p.activateContent({ kind: "transient", id: "sc-toolbar" });

    // The file tab is no longer on screen: nothing may describe it.
    expect(toggle.classList.contains("hidden")).toBe(true);
    expect(pathBar.classList.contains("hidden")).toBe(true);
    expect(toolbar.classList.contains("hidden")).toBe(true);
    for (const id of [
      "file-preview-mode-preview",
      "file-preview-save",
      "file-preview-reload",
      "file-preview-search",
      "file-preview-copy",
      "file-preview-autosave",
    ]) {
      const el = document.getElementById(id);
      // A checkbox's visible box is its caption label, so that is what hides.
      const visible = el.closest(".file-preview-toolbar-check") ?? el;
      expect(visible.classList.contains("hidden")).toBe(true);
    }

    // Returning to the file view restores them.
    p.activateContent({ kind: "file", id: p.state.getTabs()[0].id });
    await Promise.resolve();
    expect(toggle.classList.contains("hidden")).toBe(false);
    p.destroy();
  });

  test("a diff tab does not leak the hidden file tab's status", async () => {
    const status = document.createElement("span");
    status.id = "file-preview-status";
    document.body.appendChild(status);
    const p = createPanel();
    await p.openFile("/test/workspace/main.js");
    expect(status.textContent).not.toBe("");

    p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });

    expect(status.textContent).toBe("");
    expect(
      document.getElementById("file-preview-toolbar-toggle").classList.contains("hidden"),
    ).toBe(true);
    p.destroy();
  });

  test("hides the editor settings toggle while a browser tab is active", async () => {
    const p = createPanel();
    await p.openBrowserTab("http://127.0.0.1:41001/", {
      file: "/test/workspace/a.html",
      fileName: "a.html",
    });
    const toggle = document.getElementById("file-preview-toolbar-toggle");
    expect(toggle.classList.contains("hidden")).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    // An html file opened as source keeps the toggle. (A different path: the
    // browser tab already owns a.html and openFile would select that tab.)
    await p.openFile("/test/workspace/b.html", { fileName: "b.html" });
    expect(toggle.classList.contains("hidden")).toBe(false);
    p.destroy();
  });

  test("browser tab toolbar opens its URL in the system browser", async () => {
    const p = createPanel();
    await p.openBrowserTab("http://127.0.0.1:41001/", {
      file: "/test/workspace/a.docx",
      fileName: "a.docx",
    });
    p.controls.openDesktop.click();
    expect(p.transport.openExternal).toHaveBeenCalledWith("http://127.0.0.1:41001/");
    p.destroy();
  });

  test("collapse syncs an active browser pane after its width transition", async () => {
    global.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    window.__TAURI__ = { window: { getCurrentWindow: () => ({ label: "panel-test" }) } };
    const p = createPanel();
    await p.openBrowserTab("http://127.0.0.1:41001/", {
      file: "/test/workspace/a.docx",
      fileName: "a.docx",
    });
    await Promise.resolve();
    p.collapse();
    const event = new Event("transitionend");
    Object.defineProperty(event, "propertyName", { value: "width" });
    panel.dispatchEvent(event);
    await Promise.resolve();
    expect(p.transport.browserPaneSetRect).toHaveBeenCalledWith(
      expect.objectContaining({ paneId: "panel-test:browser:/test/workspace/a.docx" }),
    );
    p.destroy();
    delete window.__TAURI__;
  });

  test("a settled layout re-syncs the active browser pane", async () => {
    global.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    window.__TAURI__ = { window: { getCurrentWindow: () => ({ label: "sidebar-test" }) } };
    const p = createPanel();
    await p.openBrowserTab("http://127.0.0.1:41001/", {
      file: "/test/workspace/a.docx",
      fileName: "a.docx",
    });
    await Promise.resolve();
    p.transport.browserPaneSetRect.mockClear();
    // A neighbouring panel animating its margin moves this panel without
    // resizing it, so nothing observes the shift on its own.
    window.dispatchEvent(new Event("picot-layout-settled"));
    await Promise.resolve();
    expect(p.transport.browserPaneSetRect).toHaveBeenCalledWith(
      expect.objectContaining({ paneId: "sidebar-test:browser:/test/workspace/a.docx" }),
    );
    p.destroy();
    delete window.__TAURI__;
  });

  test("the settings overlay hides native panes and restores them on close", async () => {
    global.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    window.__TAURI__ = { window: { getCurrentWindow: () => ({ label: "sidebar-test" }) } };
    const settings = document.createElement("div");
    settings.id = "settings-panel";
    settings.className = "hidden";
    document.body.append(settings);
    const p = createPanel();
    await p.openBrowserTab("http://127.0.0.1:41001/", {
      file: "/test/workspace/a.docx",
      fileName: "a.docx",
    });
    await Promise.resolve();
    p.transport.browserPaneSetVisible.mockClear();
    // Settings is a full-window host overlay: the native panes always paint
    // above host DOM, so they must hide while it is up.
    settings.classList.remove("hidden");
    await new Promise((r) => setTimeout(r, 0));
    expect(p.transport.browserPaneSetVisible).toHaveBeenCalledWith(
      expect.objectContaining({ visible: false }),
    );
    settings.classList.add("hidden");
    await new Promise((r) => setTimeout(r, 0));
    expect(p.transport.browserPaneSetVisible).toHaveBeenLastCalledWith(
      expect.objectContaining({ visible: true }),
    );
    p.destroy();
    settings.remove();
    delete window.__TAURI__;
  });

  test("full-window overlays (dialogs, search) hide panes and restore on close", async () => {
    global.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    window.__TAURI__ = { window: { getCurrentWindow: () => ({ label: "overlay-test" }) } };
    const overlays = ["dialog-container", "session-search-overlay"].map((id) => {
      const el = document.createElement("div");
      el.id = id;
      el.className = "hidden";
      document.body.append(el);
      return el;
    });
    const p = createPanel();
    await p.openBrowserTab("http://127.0.0.1:41001/", {
      file: "/test/workspace/a.docx",
      fileName: "a.docx",
    });
    await Promise.resolve();
    p.transport.browserPaneSetVisible.mockClear();
    for (const el of overlays) {
      el.classList.remove("hidden");
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(p.transport.browserPaneSetVisible).toHaveBeenCalledWith(
      expect.objectContaining({ visible: false }),
    );
    // Restore only once every watched overlay is down again.
    p.transport.browserPaneSetVisible.mockClear();
    overlays[0].classList.add("hidden");
    await new Promise((r) => setTimeout(r, 0));
    expect(p.transport.browserPaneSetVisible).not.toHaveBeenCalledWith(
      expect.objectContaining({ visible: true }),
    );
    overlays[1].classList.add("hidden");
    await new Promise((r) => setTimeout(r, 0));
    expect(p.transport.browserPaneSetVisible).toHaveBeenLastCalledWith(
      expect.objectContaining({ visible: true }),
    );
    p.destroy();
    for (const el of overlays) el.remove();
    delete window.__TAURI__;
  });

  test("the image lightbox hides panes while appended to the body", async () => {
    global.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    window.__TAURI__ = { window: { getCurrentWindow: () => ({ label: "lightbox-test" }) } };
    const p = createPanel();
    await p.openBrowserTab("http://127.0.0.1:41001/", {
      file: "/test/workspace/a.docx",
      fileName: "a.docx",
    });
    await Promise.resolve();
    p.transport.browserPaneSetVisible.mockClear();
    const lightbox = document.createElement("div");
    lightbox.className = "image-lightbox-overlay";
    document.body.append(lightbox);
    await new Promise((r) => setTimeout(r, 0));
    expect(p.transport.browserPaneSetVisible).toHaveBeenCalledWith(
      expect.objectContaining({ visible: false }),
    );
    lightbox.remove();
    await new Promise((r) => setTimeout(r, 0));
    expect(p.transport.browserPaneSetVisible).toHaveBeenLastCalledWith(
      expect.objectContaining({ visible: true }),
    );
    p.destroy();
    delete window.__TAURI__;
  });

  test("switching back to a browser tab does not stick on loading", async () => {
    const p = createPanel();
    await p.openBrowserTab("http://127.0.0.1:41001/", {
      file: "/test/workspace/a.docx",
      fileName: "a.docx",
    });
    const tab = p.state.getActiveTab();
    await p._loadTabContent(tab);
    expect(p.state.getTab(tab.id).loading).toBe(false);
    p.destroy();
  });

  test("starts collapsed", () => {
    const p = createPanel();
    expect(panel.classList.contains("collapsed")).toBe(true);
    p.destroy();
  });

  test("openFile opens panel and creates tab", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/README.md");
    expect(panel.classList.contains("collapsed")).toBe(false);
    expect(tabBar.children.length).toBe(1);
    p.destroy();
  });

  test("opens source code files in edit mode by default", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/example.js");
    expect(p.state.getActiveTab()?.mode).toBe("edit");
    p.destroy();
  });

  test("opens markdown files in preview mode by default", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/README.md");
    expect(p.state.getActiveTab()?.mode).toBe("preview");
    p.destroy();
  });

  test("uses the inline line input to navigate and then restores the button", () => {
    const p = createPanel();
    const goToLine = document.getElementById("file-preview-go-to-line");
    const input = document.getElementById("file-preview-go-to-line-input");
    const renderer = { destroy: vi.fn(), goToLine: vi.fn(() => true) };
    const tab = p.state.openFile("/test/workspace/example.js");
    p.state.updateTab(tab.id, { content: "line one\nline two\n" });
    p.currentRenderer = renderer;
    goToLine.disabled = false;
    vi.spyOn(window, "prompt").mockReturnValue(null);

    goToLine.click();

    expect(input.classList.contains("hidden")).toBe(false);

    input.value = "2";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    expect(renderer.goToLine).toHaveBeenCalledWith(2);
    expect(input.classList.contains("hidden")).toBe(true);
    expect(goToLine.classList.contains("hidden")).toBe(false);
    p.destroy();
  });

  test("opening the same file selects it without reloading or losing dirty content", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/README.md");
    const tab = p.state.getActiveTab();
    p.state.updateTab(tab.id, { content: "# Unsaved\n", dirty: true });

    await p.openFile("/test/workspace/README.md");

    const contentCalls = global.fetch.mock.calls.filter(([url]) =>
      String(url).startsWith("/test/host-file-read"),
    );
    expect(contentCalls).toHaveLength(1);
    expect(p.state.getActiveTab()?.content).toBe("# Unsaved\n");
    expect(p.state.getActiveTab()?.dirty).toBe(true);
    expect(tabBar.children).toHaveLength(1);
    p.destroy();
  });

  test("opening multiple files creates multiple tabs", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/a.js");
    await p.openFile("/test/workspace/b.js");
    expect(tabBar.children.length).toBe(2);
    p.destroy();
  });

  test("renameFilePathPrefix retargets open tabs and their rendered path", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/b.js");
    // Opened last, so a.js is the active tab and its renderer is mounted.
    await p.openFile("/test/workspace/a.js");

    p.renameFilePathPrefix("/test/workspace/a.js", "/test/workspace/main.js");

    expect(p.state.getTabs().map((tab) => tab.filePath)).toEqual([
      "/test/workspace/b.js",
      "/test/workspace/main.js",
    ]);
    expect(tabBar.children.length).toBe(2);
    expect(p.state.getActiveTab().filePath).toBe("/test/workspace/main.js");
    expect(p.currentRenderer).not.toBeNull();
    p.destroy();
  });

  test("renameFilePathPrefix retargets a renamed directory's tabs", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/src/a.js");
    await p.openFile("/test/workspace/other/b.js");

    p.renameFilePathPrefix("/test/workspace/src", "/test/workspace/lib");

    expect(p.state.getTabs().map((tab) => tab.filePath)).toEqual([
      "/test/workspace/lib/a.js",
      "/test/workspace/other/b.js",
    ]);
    p.destroy();
  });

  test("closeDeletedPathPrefix closes the deleted path's tabs without a dirty prompt", async () => {
    const confirmDirty = vi.fn();
    const p = createPanel({ confirmDirty });
    const doomed = await p.openFile("/test/workspace/src/a.js");
    await p.openFile("/test/workspace/other/b.js");
    p.state.updateTab(doomed.id, {
      content: "edited",
      originalContent: "original",
      dirty: true,
    });

    await p.closeDeletedPathPrefix("/test/workspace/src");

    // The file is gone, so "save" is not an offer that can be honoured.
    expect(confirmDirty).not.toHaveBeenCalled();
    expect(p.state.getTabs().map((tab) => tab.filePath)).toEqual(["/test/workspace/other/b.js"]);
    expect(tabBar.children.length).toBe(1);
    p.destroy();
  });

  test("closeDeletedPathPrefix ignores a path with no tabs", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/a.js");
    await p.closeDeletedPathPrefix("/test/workspace/ghost");
    expect(p.state.getTabs()).toHaveLength(1);
    p.destroy();
  });

  test("revealWrite reloads the browser-opened absolute tab without duplicating it", async () => {
    const p = createPanel();
    // This is what a workspace browser open produces: an absolute normalized id.
    const browserTab = await p.openFile("/test/workspace/README.md");
    const tabCountAfterOpen = p.state.getTabs().length;

    // The follow module resolves a write to the same workspace-absolute path,
    // so revealWrite must find the existing tab and reload it, not add a new one.
    const tab = await p.revealWrite("/test/workspace/README.md");

    expect(tabCountAfterOpen).toBe(1);
    expect(tab.id).toBe(browserTab.id);
    expect(p.state.getTabs()).toHaveLength(1);
    expect(p.state.getTabs()[0].filePath).toBe("/test/workspace/README.md");
    expect(tabBar.children).toHaveLength(1);
    // A live preview reload should have issued a second content fetch.
    const contentCalls = global.fetch.mock.calls.filter(([url]) =>
      String(url).startsWith("/test/host-file-read"),
    );
    expect(contentCalls.length).toBeGreaterThan(1);
    p.destroy();
  });

  test("revealWrite silently reloads an existing clean tab without stealing focus", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/README.md");
    // User looks at another file while the agent updates README.md.
    await p.openFile("/test/workspace/other.md");
    const activeId = p.state.getActiveTab().id;
    const contentCallsBefore = global.fetch.mock.calls.filter(([url]) =>
      String(url).startsWith("/test/host-file-read"),
    ).length;

    await p.revealWrite("/test/workspace/README.md");

    // No duplicate tab and no focus steal: the active tab stays untouched.
    expect(p.state.getTabs()).toHaveLength(2);
    expect(p.state.getActiveTab().id).toBe(activeId);
    // The silent reload re-fetched the file content from disk.
    const contentCallsAfter = global.fetch.mock.calls.filter(([url]) =>
      String(url).startsWith("/test/host-file-read"),
    ).length;
    expect(contentCallsAfter).toBeGreaterThan(contentCallsBefore);
    p.destroy();
  });

  test("opens html tabs with the editor toolbar open by default", async () => {
    const p = createPanel();
    const tab = await p.openFile("/test/workspace/index.html");
    expect(tab?.filePath).toBe("/test/workspace/index.html");
    expect(p.toolbarOpen).toBe(true);
    p.destroy();
  });

  test("renders a ready converted preview as read-only markdown with no edit affordance", async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: async () => ({
          previewStatus: "ready",
          renderAs: "markdown",
          content: "# Converted report",
          editable: false,
          isBinary: false,
          truncated: false,
        }),
      }),
    );
    const p = createPanel();
    await p.openFile("/test/workspace/report.docx");
    expect(content.querySelector(".file-markdown-preview")).not.toBeNull();
    expect(content.querySelector(".file-markdown-preview").textContent).toContain(
      "Converted report",
    );
    expect(p.state.getTab("file:/test/workspace/report.docx").editable).toBe(false);
    p.destroy();
  });

  test("a candidate tab stays loading-neutral until the response settles", async () => {
    let release = null;
    global.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              ok: true,
              json: async () => ({
                previewStatus: "ready",
                renderAs: "markdown",
                content: "# Late",
                editable: false,
              }),
            });
        }),
    );
    const p = createPanel();
    const opened = p.openFile("/test/workspace/report.docx");
    await Promise.resolve();
    expect(content.querySelector(".file-preview-loading")).not.toBeNull();
    expect(content.querySelector(".cm-editor")).toBeNull();
    release();
    await opened;
    expect(content.querySelector(".file-markdown-preview")).not.toBeNull();
    p.destroy();
  });

  test("a stale dependencyUnavailable response surfaces no install guidance", async () => {
    // The Python dependency flow is retired; a stale host response must
    // never surface install guidance again.
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: async () => ({
          previewStatus: "dependencyUnavailable",
          dependencyReason: "retiredFlow",
          displayCommand: "python",
          editable: false,
        }),
      }),
    );
    const p = createPanel();
    await p.openFile("/test/workspace/report.docx");
    expect(content.textContent).not.toContain("pip install");
    p.destroy();
  });
  test("aborts the old load when switching tabs and reloads it when selected again", async () => {
    const pending = new Map();
    global.fetch = vi.fn((url, options) => {
      const entry = { options, resolve: null };
      const promise = new Promise((resolve) => {
        entry.resolve = resolve;
      });
      pending.set(String(url), entry);
      return promise;
    });
    const p = createPanel();
    const first = p.openFile("/test/workspace/a.docx");
    await Promise.resolve();
    const firstRequest = pending.get("/test/host-file-read?path=a.docx");
    const second = p.openFile("/test/workspace/b.docx");
    expect(firstRequest.options.signal.aborted).toBe(true);
    await Promise.resolve();
    firstRequest.resolve({ ok: true, json: async () => ({ content: "stale" }) });
    pending.get("/test/host-file-read?path=b.docx").resolve({
      ok: true,
      json: async () => ({ content: "b" }),
    });
    await second;
    await first;
    const aTab = p.state.getTab("file:/test/workspace/a.docx");
    expect(aTab.content).toBeNull();
    const select = tabBar.querySelector('[data-tab-id="file:/test/workspace/a.docx"]');
    select.click();
    await Promise.resolve();
    expect(global.fetch).toHaveBeenCalledTimes(3);
    p.destroy();
  });

  test("switching tabs aborts the in-flight load; re-selecting reloads it", async () => {
    // Spec 2026-09-17: switching away uses the generic loading predicate —
    // ANY in-flight file request is aborted, not only a guessed Office one.
    const pending = new Map();
    global.fetch = vi.fn(
      (url) =>
        new Promise((resolve) => {
          pending.set(String(url), resolve);
        }),
    );
    const p = createPanel();

    const firstLoad = p.openFile("/test/workspace/a.js");
    await Promise.resolve();
    const secondLoad = p.openFile("/test/workspace/b.js");
    await Promise.resolve();
    pending.get("/test/host-file-read?path=b.js")({
      ok: true,
      json: async () => ({ content: "const b = 1;\n", mtimeMs: 2 }),
    });
    await secondLoad;
    // The aborted a.js response arrives late and must be discarded.
    pending.get("/test/host-file-read?path=a.js")({
      ok: true,
      json: async () => ({ content: "const a = 1;\n", mtimeMs: 1 }),
    });
    await firstLoad;

    expect(p.state.getTab("file:/test/workspace/a.js")?.loading).toBe(false);
    expect(p.state.getTab("file:/test/workspace/a.js")?.content).toBeNull();
    expect(p.state.getTab("file:/test/workspace/b.js")?.content).toBe("const b = 1;\n");
    expect(p.state.getActiveTab()?.filePath).toBe("/test/workspace/b.js");

    // Re-selecting a reloads it through a fresh request.
    const reloaded = new Map();
    global.fetch = vi.fn(
      (url) =>
        new Promise((resolve) => {
          reloaded.set(String(url), resolve);
        }),
    );
    const select = tabBar.querySelector('[data-tab-id="file:/test/workspace/a.js"]');
    select.click();
    await Promise.resolve();
    reloaded.get("/test/host-file-read?path=a.js")({
      ok: true,
      json: async () => ({ content: "const a = 1;\n", mtimeMs: 1 }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(p.state.getTab("file:/test/workspace/a.js")?.content).toBe("const a = 1;\n");
    p.destroy();
  });

  test("enlarge adds enlarged class", () => {
    const p = createPanel();
    p.enlarge();
    expect(panel.classList.contains("enlarged")).toBe(true);
    expect(panel.classList.contains("collapsed")).toBe(false);
    p.destroy();
  });

  test("collapse removes enlarged class", () => {
    const p = createPanel();
    p.enlarge();
    p.collapse();
    expect(panel.classList.contains("enlarged")).toBe(false);
    p.destroy();
  });

  test("closePanel collapses panel", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/README.md");
    p.closePanel();
    expect(panel.classList.contains("collapsed")).toBe(true);
    p.destroy();
  });

  test("closePanel preserves tabs (not closing them)", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/README.md");
    p.closePanel();
    expect(p.state.getTabs().length).toBe(1);
    p.destroy();
  });

  test("does not close a dirty tab when confirmation is cancelled", async () => {
    const confirmDirty = vi.fn(async () => "cancel");
    const p = createPanel({ confirmDirty });
    await p.openFile("/test/workspace/main.js");
    const tab = p.state.getActiveTab();
    p.currentRenderer.getEditor().setValue("changed\n");

    const closed = await p._closeTab(tab.id);

    expect(closed).toBe(false);
    expect(confirmDirty).toHaveBeenCalledOnce();
    expect(p.state.getTab(tab.id)).not.toBeNull();
    p.destroy();
  });

  test("opens an editable text tab directly in edit mode", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/main.js");

    expect(p.state.getActiveTab()?.mode).toBe("edit");
    expect(content.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
    p.destroy();
  });

  test("opens editor controls and enables wrapping by default for editable files", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/main.js");

    expect(p.toolbarOpen).toBe(true);
    expect(p.wrapLines).toBe(true);
    expect(document.getElementById("file-preview-toolbar").classList.contains("hidden")).toBe(
      false,
    );
    p.destroy();
  });

  test("preserves an explicit disabled line-wrap preference", async () => {
    const values = new Map([["picot-preview-wrap", "false"]]);
    const storage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key),
    };
    const p = createPanel({ storage });
    await p.openFile("/test/workspace/main.js");

    expect(p.wrapLines).toBe(false);
    p.destroy();
  });

  test("shows the active file path relative to its workspace", async () => {
    const pathBar = document.createElement("div");
    pathBar.id = "file-preview-path";
    document.body.appendChild(pathBar);
    const p = createPanel();
    await p.setWorkspaceRoot("/test/workspace");
    await p.openFile("/test/workspace/src/main.js");

    expect(pathBar.textContent).toBe("src/main.js");
    expect(pathBar.title).toBe("src/main.js");
    p.destroy();
  });

  test("uses one icon button to switch editable Markdown between preview and edit", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/README.md");
    const mode = document.getElementById("file-preview-mode-preview");

    expect(p.state.getActiveTab()?.mode).toBe("preview");
    expect(mode.getAttribute("aria-pressed")).toBe("false");
    expect(mode.querySelector("svg")).not.toBeNull();
    mode.click();
    await Promise.resolve();
    expect(p.state.getActiveTab()?.mode).toBe("edit");
    expect(mode.getAttribute("aria-pressed")).toBe("true");
    p.destroy();
  });

  test("keeps edits made while a save request is in flight dirty", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/main.js");
    const tab = p.state.getActiveTab();
    p.state.updateTab(tab.id, { content: "first edit\n", dirty: true });
    let resolveSave;
    global.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );

    const saving = p._saveTab(tab.id);
    p.state.updateTab(tab.id, { content: "second edit\n", dirty: true });
    resolveSave({
      ok: true,
      status: 200,
      json: async () => ({ mtimeMs: 1700000001000 }),
    });
    await saving;

    expect(p.state.getTab(tab.id)?.content).toBe("second edit\n");
    expect(p.state.getTab(tab.id)?.originalContent).toBe("first edit\n");
    expect(p.state.getTab(tab.id)?.dirty).toBe(true);
    p.destroy();
  });

  test("explicit save can overwrite after a conflict decision", async () => {
    const resolveConflict = vi.fn(async () => "overwrite");
    const p = createPanel({ resolveConflict });
    await p.openFile("/test/workspace/main.js");
    const tab = p.state.getActiveTab();
    p.state.updateTab(tab.id, { content: "updated\n", dirty: true });
    const requests = [];
    global.fetch = vi.fn(async (_url, options) => {
      requests.push(JSON.parse(options.body));
      if (requests.length === 1) {
        return { ok: false, status: 409, json: async () => ({ error: "conflict" }) };
      }
      return { ok: true, status: 200, json: async () => ({ mtimeMs: 1700000002000 }) };
    });

    const saved = await p._saveTab(tab.id);

    expect(saved).toBe(true);
    expect(resolveConflict).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(2);
    expect(requests[1].force).toBe(true);
    expect(p.state.getTab(tab.id)?.dirty).toBe(false);
    expect(p.state.getTab(tab.id)?.conflict).toBe(false);
    p.destroy();
  });

  test("tab bar renders file names", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/main.js");
    const tabName = tabBar.querySelector(".file-preview-tab-name");
    expect(tabName).not.toBeNull();
    expect(tabName.textContent).toBe("main.js");
    p.destroy();
  });

  test("tabs and splitter expose keyboard interactions", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/a.js");
    await p.openFile("/test/workspace/b.js");
    // b.js was opened last, so it is the active tab.
    const activeTab = tabBar.querySelector('[data-tab-id="file:/test/workspace/b.js"]');

    expect(activeTab?.getAttribute("role")).toBe("tab");
    expect(activeTab?.getAttribute("tabindex")).toBe("0");
    activeTab?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await Promise.resolve();
    expect(p.state.getActiveTab()?.filePath).toBe("/test/workspace/b.js");

    const initialRatio = p.panelRatio;
    resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(p.panelRatio).toBeGreaterThan(initialRatio);
    expect(resizer.getAttribute("aria-valuenow")).not.toBeNull();
    p.destroy();
  });

  test("caps its width at the injected budget so the chat column keeps its minimum", () => {
    // mainContainer is stubbed at 800px, so 0.7 of the row would be 560px.
    const p = createPanel({ maxWidthPx: () => 300 });
    p._applyPanelWidth(800);
    expect(p.panel.style.width).toBe("300px");
    expect(p.panel.style.flexBasis).toBe("300px");

    // A budget tighter than the ratio cap wins; a looser one does not.
    const loose = createPanel({ maxWidthPx: () => 700 });
    loose._applyPanelWidth(800);
    expect(loose.panel.style.width).toBe("560px");

    // End key honours the same cap rather than the raw 0.7 ratio.
    const budgeted = createPanel({ maxWidthPx: () => 280 });
    resizer.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(budgeted.panel.style.width).toBe("280px");

    p.destroy();
    loose.destroy();
    budgeted.destroy();
  });

  test("open/restore, drag and window resize share one real-geometry width clamp", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    host.appendChild(panel);
    // At 900px the same desktop row (sidebar 280px + 8px rail + 8px gutter,
    // 380px file sidebar) leaves a 200px slot for the chat column's 400px
    // floor; at 1440px the budget grows to 356px.
    const geometry = {
      viewport: 900,
      workspace: 612,
      used: 280 + 380,
      gutter: 24,
      chatMin: 400,
    };
    Object.defineProperty(host, "offsetWidth", {
      configurable: true,
      get: () => geometry.workspace,
    });
    const budget = () =>
      Math.max(200, geometry.viewport - geometry.chatMin - geometry.used - geometry.gutter);
    const p = createPanel({
      maxWidthPx: budget,
      storage: {
        getItem: (key) => (key === "picot-preview-panel-ratio" ? "0.7" : null),
        setItem: () => {},
        removeItem: () => {},
      },
    });
    p.showPanel();
    expect(p.panel.style.width).toBe("200px");
    expect(p.panel.style.flexBasis).toBe("200px");

    // Same clamp on the drag path.
    p._applyPanelWidth(1000);
    expect(p.panel.style.width).toBe("200px");

    // Window widen re-clamps to the budget (356px); the drag/keyboard floor
    // still honours MIN_PANEL_WIDTH (320px) under that budget.
    geometry.viewport = 1440;
    geometry.workspace = 1152;
    window.dispatchEvent(new Event("resize"));
    expect(p.panel.style.width).toBe("356px");
    p._applyPanelWidth(100);
    expect(p.panel.style.width).toBe("320px");
    p.destroy();
  });

  test("CSS reuses the main session tab styles for transient Side Chat tabs", () => {
    const css = readFileSync("public/style.css", "utf8");
    expect(css).toMatch(/\.chat-tab-item\s*\{/);
    expect(css).toMatch(/\.chat-tab\s*\{/);
    expect(css).not.toContain(".transient-tab-status");
    expect(css).not.toContain(".file-preview-tab.transient-tab");
    expect(css).toMatch(/\.transient-tab-item\s*\{[^}]*-webkit-app-region:\s*no-drag/);
  });

  test("tab bar renders close buttons", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/main.js");
    const closeBtn = tabBar.querySelector(".file-preview-tab-close");
    expect(closeBtn).not.toBeNull();
    p.destroy();
  });

  test("close-all closes file and diff tabs, then hides the panel", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/main.js");
    p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });
    expect(p.state.getTabs().length).toBe(1);
    expect(p.diffTabs.size).toBe(1);

    const closed = await p.closeAllTabs();

    expect(closed).toBe(true);
    expect(p.state.getTabs().length).toBe(0);
    expect(p.diffTabs.size).toBe(0);
    expect(p.panelOpen).toBe(false);
    expect(tabBar.querySelectorAll(".file-preview-tab").length).toBe(0);
    p.destroy();
  });

  test("close-all keeps a Side Chat tab and leaves the panel open on it", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/main.js");
    p.registerTransientTab({
      id: "sc1",
      title: "Side Chat",
      contentElement: document.createElement("div"),
      onActivate: () => {},
      onDeactivate: () => {},
    });

    await p.closeAllTabs();

    expect(p.state.getTabs().length).toBe(0);
    expect(p.transientTabs.has("sc1")).toBe(true);
    expect(p.panelOpen).toBe(true);
    expect(p.activeContent).toEqual({ kind: "transient", id: "sc1" });
    p.destroy();
  });

  test("close-all aborts on a cancelled dirty confirmation and closes nothing", async () => {
    const confirmDirty = vi.fn(async () => "cancel");
    const p = createPanel({ confirmDirty });
    await p.openFile("/test/workspace/main.js");
    p.currentRenderer.getEditor().setValue("changed\n");

    const closed = await p.closeAllTabs();

    expect(closed).toBe(false);
    expect(confirmDirty).toHaveBeenCalledOnce();
    expect(p.state.getTabs().length).toBe(1);
    expect(p.panelOpen).toBe(true);
    p.destroy();
  });

  test("registerTabBarAction renders an icon button and invokes onClick", () => {
    const onClick = vi.fn();
    const p = createPanel();
    p.registerTabBarAction("demo-action", {
      labelKey: "nav.newSideChat",
      icon: "chat-plus",
      onClick,
    });

    const action = tabBar.querySelector('[data-action-id="demo-action"]');
    expect(action).not.toBeNull();
    // labelKey is resolved through i18n; the fixture maps nav.newSideChat to a string.
    expect(action.getAttribute("aria-label")).toBe("New Side Chat");
    // An icon action renders an SVG and carries no visible text label.
    expect(action.querySelector("svg")).not.toBeNull();
    expect(action.textContent.trim()).toBe("");
    expect(action.disabled).toBe(false);

    action.click();
    expect(onClick).toHaveBeenCalledTimes(1);

    // Disabling the action both gates the click handler and reflects disabled state.
    p.setTabBarActionEnabled("demo-action", false, "busy");
    const updated = tabBar.querySelector('[data-action-id="demo-action"]');
    expect(updated.disabled).toBe(true);
    expect(updated.title).toBe("busy");
    updated.click();
    expect(onClick).toHaveBeenCalledTimes(1);

    // Hiding the action removes it from the rendered tab bar entirely.
    p.setTabBarActionVisible("demo-action", false);
    expect(tabBar.querySelector('[data-action-id="demo-action"]')).toBeNull();
    p.destroy();
  });

  test("setWorkspaceRoot loads persisted tabs", () => {
    // Simulate persisted tabs from a previous session.
    const tabsData = {
      byRoot: {
        "/test/workspace": {
          tabs: [
            {
              id: "file:/test/workspace/persisted.js",
              kind: "file",
              filePath: "/test/workspace/persisted.js",
              fileName: "persisted.js",
              mode: "preview",
            },
          ],
          activeTabId: "file:/test/workspace/persisted.js",
          touchedAt: Date.now(),
        },
      },
    };

    // Use the FileTabState directly with injected storage.
    const { FileTabState } = require("./file-tab-state.js");
    const memStorage = new Map();
    memStorage.set("picot-file-tabs", JSON.stringify(tabsData));
    const state = new FileTabState({
      storage: {
        getItem: (k) => memStorage.get(k) ?? null,
        setItem: (k, v) => memStorage.set(k, v),
        removeItem: (k) => memStorage.delete(k),
      },
    });
    state.load("/test/workspace");
    expect(state.getTabs().length).toBe(1);
    expect(state.getTabs()[0].fileName).toBe("persisted.js");
  });

  test("destroy cleans up renderer", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/README.md");
    p.destroy();
    // After destroy, the content should be empty.
    // The renderer's destroy() is called; content is cleared by _closePanel
    // only when closePanel is called. But destroy() destroys the renderer.
    // Content div may still have a wrapper; check for cm-editor absence.
    expect(content.querySelectorAll(".cm-editor").length).toBe(0);
  });
});

describe("FilePreviewPanel transient tabs", () => {
  test("registerTransientTab renders a tab before file tabs", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/a.txt", { fileName: "a.txt" });
    p.registerTransientTab({
      id: "sc1",
      title: "Side Chat",
      status: "ready",
      contentElement: document.createElement("div"),
      onActivate: () => {},
      onDeactivate: () => {},
      onRequestClose: () => {},
    });
    const transientTabs = tabBar.querySelectorAll('.chat-tab[data-transient-id="sc1"]');
    expect(transientTabs.length).toBe(1);
    // Transient tab is rendered before any file tab.
    const firstTab = tabBar.querySelector('[role="tab"]');
    expect(firstTab.dataset.transientId).toBe("sc1");
    p.destroy();
  });

  test("transient tab reuses the main session chat-tab item, tab, status and close contract", () => {
    const p = createPanel();
    p.registerTransientTab({
      id: "sc-style",
      title: "Side Chat",
      fullTitle: "Side Chat full title",
      status: "streaming",
      unread: false,
      contentElement: document.createElement("div"),
      onActivate: () => {},
      onDeactivate: () => {},
      onRequestClose: () => {},
    });
    p.activateContent({ kind: "transient", id: "sc-style" });

    const item = tabBar.querySelector(".chat-tab-item");
    expect(item).not.toBeNull();
    expect(item.classList.contains("transient-tab-item")).toBe(true);
    expect(item.classList.contains("active")).toBe(true);

    const tab = item.querySelector(".chat-tab[data-transient-id='sc-style']");
    expect(tab).not.toBeNull();
    expect(tab.classList.contains("file-preview-tab")).toBe(false);
    expect(tab.getAttribute("role")).toBe("tab");
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.getAttribute("aria-controls")).toBe("file-preview-tabpanel");
    expect(tab.getAttribute("tabindex")).toBe("0");
    expect(tab.title).toBe("Side Chat full title");

    const status = tab.querySelector(".chat-tab-status");
    expect(status).not.toBeNull();
    expect(status.dataset.state).toBe("working");
    expect(status.getAttribute("aria-label")).toBe("Generating");
    expect(status.title).toBe("Generating");

    const label = tab.querySelector(".chat-tab-label");
    expect(label.textContent).toBe("Side Chat");
    expect(label.title).toBe("Side Chat full title");

    const close = item.querySelector(".chat-tab-close");
    expect(close).not.toBeNull();
    expect(tab.contains(close)).toBe(false);
    expect(close.getAttribute("aria-label")).toBe("Close Side Chat");
    expect(tabBar.querySelector(".transient-tab-status")).toBeNull();
    p.destroy();
  });

  test("maps transient unread and idle states onto the shared chat-tab-status lights", () => {
    const p = createPanel();
    p.registerTransientTab({
      id: "sc-status",
      title: "Side Chat",
      status: "ready",
      unread: true,
      contentElement: document.createElement("div"),
      onActivate: () => {},
      onDeactivate: () => {},
      onRequestClose: () => {},
    });
    let status = tabBar.querySelector(".chat-tab-status");
    expect(status.dataset.state).toBe("unread");
    expect(status.getAttribute("aria-label")).toBe("Unread");

    p.updateTransientTab("sc-status", { unread: false, status: "ready" });
    status = tabBar.querySelector(".chat-tab-status");
    expect(status.dataset.state).toBe("idle");
    expect(status.getAttribute("aria-label")).toBe("Idle — current tab");
    p.destroy();
  });

  test("activateContent shows the transient content and fires onActivate", () => {
    const p = createPanel();
    const body = document.createElement("div");
    body.textContent = "side chat body";
    let activated = false;
    p.registerTransientTab({
      id: "sc1",
      title: "Side Chat",
      status: "ready",
      contentElement: body,
      onActivate: () => {
        activated = true;
      },
      onDeactivate: () => {},
      onRequestClose: () => {},
    });
    p.activateContent({ kind: "transient", id: "sc1" });
    expect(activated).toBe(true);
    expect(content.contains(body)).toBe(true);
    p.destroy();
  });

  test("side chat activation drops preview-themed so the forced preview palette never repaints the chat", async () => {
    const p = createPanel();
    p.registerTransientTab({
      id: "sc1",
      title: "Side Chat",
      status: "ready",
      contentElement: document.createElement("div"),
      onActivate: () => {},
      onDeactivate: () => {},
      onRequestClose: () => {},
    });
    // File content active: the forced preview theme applies to the panel.
    await p.openFile("/test/workspace/main.js");
    expect(panel.classList.contains("preview-themed")).toBe(true);
    // Side Chat is a chat surface: it follows the app theme instead.
    p.activateContent({ kind: "transient", id: "sc1" });
    expect(panel.classList.contains("preview-themed")).toBe(false);
    // Back to a file tab: the forced preview palette applies again.
    await p.openFile("/test/workspace/main.js");
    expect(panel.classList.contains("preview-themed")).toBe(true);
    p.destroy();
  });

  test("the transient close button calls onRequestClose", () => {
    const p = createPanel();
    let requested = false;
    p.registerTransientTab({
      id: "sc1",
      title: "Side Chat",
      status: "ready",
      contentElement: document.createElement("div"),
      onActivate: () => {},
      onDeactivate: () => {},
      onRequestClose: () => {
        requested = true;
      },
    });
    // The close button is a sibling of the tab control (not a descendant),
    // so a descendant selector would return null.
    const transientTab = tabBar.querySelector('.chat-tab[data-transient-id="sc1"]');
    const closeBtn = transientTab?.parentElement.querySelector(".chat-tab-close");
    closeBtn?.click();
    expect(requested).toBe(true);
    p.destroy();
  });

  test("unregisterTransientTab removes the tab and deactivates it", () => {
    const p = createPanel();
    let deactivated = false;
    p.registerTransientTab({
      id: "sc1",
      title: "Side Chat",
      status: "ready",
      contentElement: document.createElement("div"),
      onActivate: () => {},
      onDeactivate: () => {
        deactivated = true;
      },
      onRequestClose: () => {},
    });
    p.activateContent({ kind: "transient", id: "sc1" });
    p.unregisterTransientTab("sc1");
    expect(tabBar.querySelector('.chat-tab[data-transient-id="sc1"]')).toBeFalsy();
    expect(deactivated).toBe(true);
    p.destroy();
  });

  test("getCloseRisk reports dirty file tabs with a monotonic version", () => {
    const p = createPanel();
    const first = p.getCloseRisk();
    expect(first.version).toBeGreaterThan(0);
    expect(Array.isArray(first.dirtyFiles)).toBe(true);
    p.destroy();
  });

  test("showPanel / hidePanel toggle the collapsed state", () => {
    const p = createPanel();
    p.showPanel();
    expect(panel.classList.contains("collapsed")).toBe(false);
    p.hidePanel();
    expect(panel.classList.contains("collapsed")).toBe(true);
    p.destroy();
  });

  // Regression: file DOM must not linger in the content area after switching
  // to a Side Chat (transient) tab. Leftover .file-code-editor nodes are
  // height:100% and overlap the appended Side Chat view inside the
  // overflow:hidden content container, making the Side Chat invisible.
  test("switching from a file tab to a transient tab clears leftover file DOM", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/main.js");
    expect(content.querySelectorAll(".file-code-editor").length).toBe(1);

    const body = document.createElement("div");
    body.className = "ephemeral-chat-view";
    body.textContent = "side chat body";
    p.registerTransientTab({
      id: "sc1",
      title: "Side Chat",
      status: "ready",
      contentElement: body,
      onActivate: () => {},
      onDeactivate: () => {},
      onRequestClose: () => {},
    });
    p.activateContent({ kind: "transient", id: "sc1" });

    expect(content.contains(body)).toBe(true);
    expect(content.children.length).toBe(1);
    expect(content.firstChild).toBe(body);
    expect(content.querySelectorAll(".file-code-editor").length).toBe(0);
    p.destroy();
  });

  test("switching back to a transient tab after opening a file restores it", async () => {
    const p = createPanel();
    const body = document.createElement("div");
    body.className = "ephemeral-chat-view";
    body.textContent = "side chat body";
    p.registerTransientTab({
      id: "sc1",
      title: "Side Chat",
      status: "ready",
      contentElement: body,
      onActivate: () => {},
      onDeactivate: () => {},
      onRequestClose: () => {},
    });
    p.activateContent({ kind: "transient", id: "sc1" });
    await p.openFile("/test/workspace/main.js");
    expect(content.contains(body)).toBe(false);

    p.activateContent({ kind: "transient", id: "sc1" });

    expect(content.contains(body)).toBe(true);
    expect(content.children.length).toBe(1);
    expect(content.firstChild).toBe(body);
    p.destroy();
  });

  // Regression: closing the last file tab must not collapse the panel while a
  // Side Chat (transient) tab still exists — the panel should switch to it.
  test("closing the last file tab keeps the panel open when a transient tab remains", async () => {
    const p = createPanel();
    p.registerTransientTab({
      id: "sc1",
      title: "Side Chat",
      status: "ready",
      contentElement: document.createElement("div"),
      onActivate: () => {},
      onDeactivate: () => {},
      onRequestClose: () => {},
    });
    await p.openFile("/test/workspace/main.js");

    await p._closeTab(p.state.getActiveTab().id);

    expect(panel.classList.contains("collapsed")).toBe(false);
    expect(p.activeContent).toEqual({ kind: "transient", id: "sc1" });
    expect(p.state.getTabs().length).toBe(0);
    p.destroy();
  });

  test("closing the last file tab still closes the panel with no transient tab", async () => {
    const p = createPanel();
    await p.openFile("/test/workspace/main.js");

    await p._closeTab(p.state.getActiveTab().id);

    expect(panel.classList.contains("collapsed")).toBe(true);
    p.destroy();
  });
});

describe("FilePreviewPanel workspace restore", () => {
  function seededStorage(seed) {
    const memStorage = new Map();
    memStorage.set("picot-file-tabs", JSON.stringify(seed));
    return {
      getItem: (k) => memStorage.get(k) ?? null,
      setItem: (k, v) => memStorage.set(k, String(v)),
      removeItem: (k) => memStorage.delete(k),
    };
  }

  // Regression: during a foreground workspace switch the persisted tabs can
  // belong to a workspace the current server is not scoped to, so the content
  // fetch 403s. The panel must not flash open with a load error before the
  // authoritative state closes it.
  test("does not flash the panel open when restored content fails to load", async () => {
    const storage = seededStorage({
      byRoot: {
        "/ws/a": {
          tabs: [
            {
              id: "file:/ws/a/missing.js",
              kind: "file",
              filePath: "/ws/a/missing.js",
              fileName: "missing.js",
              mode: "edit",
            },
          ],
          activeTabId: "file:/ws/a/missing.js",
          touchedAt: Date.now(),
        },
      },
    });
    const p = createPanel({ storage });
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 403,
      json: async () => ({}),
    }));

    expect(panel.classList.contains("collapsed")).toBe(true);
    await p.setWorkspaceRoot("/ws/a");

    expect(panel.classList.contains("collapsed")).toBe(true);
    expect(p.state.getTabs().length).toBe(1);
    p.destroy();
  });

  test("opens the panel when restored content loads successfully", async () => {
    const storage = seededStorage({
      byRoot: {
        "/ws/a": {
          tabs: [
            {
              id: "file:/ws/a/real.js",
              kind: "file",
              filePath: "/ws/a/real.js",
              fileName: "real.js",
              mode: "edit",
            },
          ],
          activeTabId: "file:/ws/a/real.js",
          touchedAt: Date.now(),
        },
      },
    });
    const p = createPanel({ storage });
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ content: "real content\n", mtimeMs: 1 }),
    }));

    await p.setWorkspaceRoot("/ws/a");

    expect(panel.classList.contains("collapsed")).toBe(false);
    p.destroy();
  });

  test("hasPersistedTabs peeks storage without switching state", () => {
    const storage = seededStorage({
      byRoot: {
        "/ws/a": {
          tabs: [
            {
              id: "file:/ws/a/peek.js",
              kind: "file",
              filePath: "/ws/a/peek.js",
              fileName: "peek.js",
              mode: "edit",
            },
          ],
          activeTabId: "file:/ws/a/peek.js",
          touchedAt: Date.now(),
        },
      },
    });
    const p = createPanel({ storage });

    expect(p.hasPersistedTabs("/ws/a")).toBe(true);
    expect(p.hasPersistedTabs("/ws/empty")).toBe(false);
    // Peeking must not load tabs into the active state.
    expect(p.state.getTabs().length).toBe(0);
    p.destroy();
  });
});

describe("FilePreviewPanel diff tabs", () => {
  beforeEach(async () => {
    await initI18n();
  });

  test("openDiff creates an in-memory diff tab that is never persisted", async () => {
    const p = createPanel();
    await p.setWorkspaceRoot("/ws/a");

    const id = p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });

    expect(p.diffTabs.has(id)).toBe(true);
    expect(p.activeContent).toEqual({ kind: "diff", id });
    // Diff tabs must never enter FileTabState/localStorage.
    expect(p.state.getTabs().length).toBe(0);
    p.destroy();
  });

  test("diff toolbar defaults to unified and toggles layout without reopening the diff", () => {
    const p = createPanel();
    p.openDiff({ comparison: "staged", displayPath: "a.js", rawPatch: "@@ -1 +1 @@\n-old\n+new" });
    const toggle = p.controls.diffUnified;
    expect(toggle.checked).toBe(true);
    expect(content.querySelector(".git-diff-unified")).not.toBeNull();
    expect(p.controls.diffUnifiedLabel.classList.contains("hidden")).toBe(false);

    toggle.checked = false;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    expect(p.diffUnified).toBe(false);
    expect(p.diffTabs.get("git-diff").unified).toBe(false);
    expect(content.querySelector(".git-diff-columns")).not.toBeNull();

    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    expect(content.querySelector(".git-diff-unified")).not.toBeNull();
    p.destroy();
  });

  test("hides the unified checkbox outside diff tabs", async () => {
    const p = createPanel();
    expect(p.controls.diffUnifiedLabel.classList.contains("hidden")).toBe(true);
    p.destroy();
  });

  test("hides the Auto-save caption, not just its checkbox, while a diff is active", () => {
    const p = createPanel();
    p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });

    // A read-only diff has nothing to save: the whole caption must go, and the
    // Wrap control beside it must survive.
    const autoSaveLabel = p.controls.autoSave.closest(".file-preview-toolbar-check");
    expect(autoSaveLabel.classList.contains("hidden")).toBe(true);
    const wrapLabel = p.controls.wrap.closest(".file-preview-toolbar-check");
    expect(wrapLabel.classList.contains("hidden")).toBe(false);
    p.destroy();
  });

  test("hides the go-to-line control while a diff is active", () => {
    const p = createPanel();
    p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });

    // The editor-scoped visibility rule used to run after the wholesale
    // diff/transient hide and undo it, leaving a dead disabled button in the
    // diff toolbar (right before the Wrap control).
    expect(p.controls.goToLine.classList.contains("hidden")).toBe(true);
    expect(p.controls.goToLineInput.classList.contains("hidden")).toBe(true);
    p.destroy();
  });

  test("renders a type glyph on the diff tab so the hover close X replaces it", () => {
    const p = createPanel();
    p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });

    const tab = tabBar.querySelector(".file-preview-tab.diff-tab");
    const glyph = tab.querySelector(".file-preview-tab-icon");
    expect(glyph).not.toBeNull();
    // A real SVG, not an empty slot: the close button is absolutely positioned
    // over this box, so a bare slot reads as an X with nothing behind it.
    expect(glyph.querySelector("svg")).not.toBeNull();
    p.destroy();
  });

  test("shows the Wrap control but hides file-only controls while a diff is active", async () => {
    const p = createPanel();
    await p.setWorkspaceRoot("/ws/a");
    p.toolbarOpen = true;
    p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });

    expect(p.controls.toolbarToggle.classList.contains("hidden")).toBe(true);
    expect(p.controls.toolbar.classList.contains("hidden")).toBe(false);
    expect(p.controls.wrap.checked).toBe(true);
    expect(p.controls.wrap.classList.contains("hidden")).toBe(false);
    expect(p.controls.openDesktop.classList.contains("hidden")).toBe(true);
    p.destroy();
  });

  test("updates the active diff when its Wrap preference changes", async () => {
    const p = createPanel();
    await p.setWorkspaceRoot("/ws/a");
    p.openDiff({
      comparison: "staged",
      displayPath: "a.js",
      unified: false,
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });

    p.controls.wrap.checked = false;
    p.controls.wrap.dispatchEvent(new Event("change"));
    expect(content.querySelectorAll(".git-diff-row")).toHaveLength(0);
    expect(content.querySelectorAll(".git-diff-column")).toHaveLength(2);
    p.destroy();
  });

  test("reuses one in-memory diff tab for successive files", async () => {
    const p = createPanel();
    await p.setWorkspaceRoot("/ws/a");

    const firstId = p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });
    const secondId = p.openDiff({
      comparison: "changes",
      pathBytesBase64: "Yg==",
      displayPath: "b.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });

    expect(secondId).toBe(firstId);
    expect(p.diffTabs).toHaveLength(1);
    expect(p.diffTabs.get(firstId)).toMatchObject({ displayPath: "b.js", comparison: "changes" });
    p.destroy();
  });

  test("diff tabs clear on workspace switch and do not survive reload", async () => {
    const p = createPanel();
    await p.setWorkspaceRoot("/ws/a");

    p.openDiff({
      comparison: "changes",
      pathBytesBase64: "Yg==",
      displayPath: "b.js",
      rawPatch: "@@ -1 +1 @@\n-x\n+y",
    });
    expect(p.diffTabs.size).toBe(1);

    await p.setWorkspaceRoot("/ws/b");
    expect(p.diffTabs.size).toBe(0);
    expect(p.activeContent).not.toEqual(expect.objectContaining({ kind: "diff" }));
    p.destroy();
  });

  test("opening a file while a diff is active switches the active tab to the file", async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: async () => ({ content: "x = 1\n", editable: true }),
      }),
    );
    const p = createPanel();
    await p.setWorkspaceRoot("/ws/a");

    p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });

    await p.openFile("/ws/a/b.js");

    expect(p.activeContent).toEqual({ kind: "file", id: p.state.activeTabId });
    const activeTab = tabBar.querySelector(".file-preview-tab.active");
    expect(activeTab?.dataset.tabId).toBe(p.state.activeTabId);
    p.destroy();
  });

  test("switching back to a file tab after toggling through diff remounts the file content", async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: async () => ({ content: "x = 1\n", editable: true }),
      }),
    );
    const p = createPanel();
    await p.setWorkspaceRoot("/ws/a");

    const fileId = (await p.openFile("/ws/a/b.js")).id;
    p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });
    // Now diff is active; switch back to the file tab.
    await p.activateContent({ kind: "file", id: fileId });

    expect(p.activeContent).toEqual({ kind: "file", id: fileId });
    expect(p.currentRenderer).not.toBeNull();
    expect(content.children.length).toBeGreaterThan(0);
    p.destroy();
  });

  test("clicking a file tab while a diff is active remounts the file via _selectTab", async () => {
    global.fetch = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: async () => ({ content: "x = 1\n", editable: true }),
      }),
    );
    const p = createPanel();
    await p.setWorkspaceRoot("/ws/a");

    const fileId = (await p.openFile("/ws/a/b.js")).id;
    p.openDiff({
      comparison: "staged",
      pathBytesBase64: "YQ==",
      displayPath: "a.js",
      rawPatch: "@@ -1 +1 @@\n-old\n+new",
    });
    // Simulate the file-tab click handler path (_selectTab, not activateContent).
    await p._selectTab(fileId);

    expect(p.activeContent).toEqual({ kind: "file", id: fileId });
    expect(p.currentRenderer).not.toBeNull();
    expect(content.children.length).toBeGreaterThan(0);
    p.destroy();
  });
});
