// @vitest-environment jsdom

// ABOUTME: Covers the Settings session manager page: grouping, filters, protection,
// ABOUTME: rename and the archive preview/execute round trip against a mocked host.

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const messages = JSON.parse(readFileSync("public/locales/en.json", "utf8"));

const lookup = (key) =>
  key.split(".").reduce((node, part) => (node == null ? undefined : node[part]), messages);

vi.mock("../i18n.js", () => ({
  t: (key, params = {}) => {
    const value = lookup(key);
    if (typeof value !== "string") return key;
    return value.replace(/\{(\w+)\}/g, (_, name) =>
      params[name] === undefined ? `{${name}}` : String(params[name]),
    );
  },
}));

const { setupSessionManagementPage } = await import("./session-management-page.js");

const DAY = 86_400_000;
const now = Date.now();

const session = (overrides) => ({
  path: `/store/--proj--/${overrides.name}.jsonl`,
  name: overrides.name,
  kind: "main",
  parentPath: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastActivityMs: now - 3 * DAY,
  firstMessagePreview: "first message",
  sizeBytes: 2048,
  ...overrides,
});

const mainSession = session({ name: "main", sizeBytes: 2 * 1024 * 1024 });
const childSession = session({
  name: "child",
  kind: "child",
  path: "/store/--proj--/main/run-1/run-0/session.jsonl",
  parentPath: "/store/--proj--/main.jsonl",
  sizeBytes: 1536,
});
const oldSession = session({ name: "old", lastActivityMs: now - 400 * DAY, sizeBytes: 0 });
const unknownTime = session({ name: "unknown", lastActivityMs: null, sizeBytes: null });
const orphan = session({
  name: "unrelated",
  kind: "orphan",
  path: "/store/--proj--/other/run-1/run-0/session.jsonl",
  parentPath: "/store/--proj--/missing.jsonl",
  sizeBytes: 512,
});

const catalog = () =>
  structuredClone({
    projects: [
      {
        path: "/Users/demo/project",
        dirStatus: "available",
        sessions: [mainSession, childSession, oldSession, unknownTime],
      },
      {
        path: "/Volumes/gone",
        dirStatus: "missing",
        sessions: [{ ...orphan, path: "/store/--gone--/other.jsonl", parentPath: null }],
      },
    ],
    protectedPaths: [childSession.path],
  });

function makeTransport(overrides = {}) {
  return {
    sessionManagementCatalog: vi.fn(async () => catalog()),
    sessionManagementRename: vi.fn(async () => ({ ok: true })),
    sessionManagementArchivePreview: vi.fn(async (filePaths) => ({
      items: filePaths.map((path) => ({
        path,
        name: "main",
        kind: "main",
        cascadedFrom: null,
      })),
      skipped: [],
    })),
    sessionManagementArchive: vi.fn(async (filePaths) => ({
      outcomes: filePaths.map((path) => ({ path, ok: true, error: null })),
      skipped: [],
    })),
    sessionManagementTranscript: vi.fn(async () => ({
      messages: [
        {
          role: "user",
          text: "first message",
          timestamp: "2026-01-01T00:00:00.000Z",
          truncated: true,
        },
        { role: "assistant", text: "reply", timestamp: "2026-01-01T00:00:01.000Z" },
      ],
      truncated: true,
      truncatedMessages: 1,
    })),
    sessionHandoffGenerate: vi.fn(async () => ({ context: "## 目标\nfinish it" })),
    sessionHandoffSave: vi.fn(async () => "/Users/demo/project/handoff.md"),
    sessionHandoffNewSession: vi.fn(async () => ({
      sessionFile: "/store/--proj--/new.jsonl",
      error: null,
    })),
    ...overrides,
  };
}

async function mount(transport = makeTransport()) {
  const container = document.createElement("div");
  document.body.replaceChildren(container);
  const page = setupSessionManagementPage({ container, transport });
  await page.activate();
  return { container, transport, page };
}

const rows = (container) => [...container.querySelectorAll("[data-path]")];
const rowFor = (container, name) =>
  rows(container).find((row) => row.querySelector(".sm-title")?.textContent === name);

/// Subagent rows start collapsed, so a test that needs a child expands its main.
const expandMain = (container, name) => {
  const toggle = rowFor(container, name)?.querySelector("[data-children]");
  if (!toggle) throw new Error(`no child toggle on ${name}`);
  toggle.click();
};

const projectToggle = (container, path) =>
  [...container.querySelectorAll("[data-project]")].find((node) => node.dataset.project === path);

const openMenu = (container, name) => {
  const trigger = rowFor(container, name)?.querySelector("[data-menu]");
  if (!trigger) throw new Error(`no menu trigger on ${name}`);
  trigger.click();
  const menu = document.querySelector(".sidebar-context-menu");
  if (!menu) throw new Error(`no menu opened for ${name}`);
  return menu;
};

const menuItems = (menu) =>
  [...menu.querySelectorAll(".context-menu-item")].map((item) => ({
    label: item.textContent,
    disabled: item.disabled,
  }));

const clickMenuAction = (container, name, label) => {
  const menu = openMenu(container, name);
  const item = [...menu.querySelectorAll(".context-menu-item")].find(
    (candidate) => candidate.textContent === label,
  );
  if (!item) throw new Error(`no ${label} action for ${name}`);
  if (item.disabled) throw new Error(`${label} action disabled for ${name}`);
  item.click();
};

beforeEach(() => {
  // jsdom has no dialog implementation.
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
});

describe("session management page", () => {
  it("groups sessions by project and marks unavailable project directories", async () => {
    const { container } = await mount();
    const projects = [...container.querySelectorAll(".sm-project")];
    expect(projects).toHaveLength(2);
    expect(container.querySelector(".sm-alert").hidden).toBe(false);
    expect(container.querySelector(".sm-alert").textContent).toContain("/Volumes/gone");
    expandMain(container, "main");
    expect(rowFor(container, "child")?.className).toContain("is-child");
    expect(container.querySelector(".sm-orphan-head")).not.toBeNull();
    expect(container.querySelector('[data-role="summary"]').textContent).toBe(
      "2 projects · 5 sessions · 1 protected",
    );
  });

  it("hides the directory alert when every project directory is available", async () => {
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({
        ...catalog(),
        projects: catalog().projects.map((project) => ({ ...project, dirStatus: "available" })),
      })),
    });
    const { container } = await mount(transport);
    const alert = container.querySelector(".sm-alert");
    expect(alert.hidden).toBe(true);
    expect(alert.textContent).toBe("");
  });

  it("shows each session's JSONL file size and distinguishes zero from unknown", async () => {
    const { container } = await mount();
    expandMain(container, "main");
    const sizeOf = (name) => rowFor(container, name)?.querySelector(".sm-size")?.textContent;
    expect(sizeOf("main")).toBe("2.0 MB");
    expect(sizeOf("child")).toBe("1.5 KB");
    expect(sizeOf("old")).toBe("0 B");
    expect(sizeOf("unknown")).toBe("Size unknown");
    expect(sizeOf("unrelated")).toBe("512 B");
  });

  it("keeps rendering a row whose file size is missing next to sized rows", async () => {
    const vanished = session({
      name: "vanished",
      path: "/store/--p--/vanished.jsonl",
      sizeBytes: null,
    });
    const sized = session({
      name: "sized",
      path: "/store/--p--/sized.jsonl",
      sizeBytes: 4096,
    });
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({
        projects: [{ path: "/p", dirStatus: "available", sessions: [vanished, sized] }],
        protectedPaths: [],
      })),
    });
    const { container } = await mount(transport);
    expect(rows(container)).toHaveLength(2);
    expect(rowFor(container, "vanished").querySelector(".sm-size").textContent).toBe(
      "Size unknown",
    );
    expect(rowFor(container, "sized").querySelector(".sm-size").textContent).toBe("4.0 KB");
  });

  // jsdom has no layout engine and never loads the page stylesheet, so the
  // display: flex rule that overrides the UA [hidden] rule is pinned in CSS.
  it("hides the flex directory alert instead of letting display: flex win", () => {
    const css = readFileSync("public/settings/session-management.css", "utf8");
    const body = css.match(/\.sm-alert\[hidden\]\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(body).toContain("display: none");
  });

  it("starts with child sessions collapsed and expands them from the main row", async () => {
    const { container } = await mount();
    // The fixture's only child belongs to "main".
    expect(rowFor(container, "child")).toBeUndefined();
    const toggle = rowFor(container, "main").querySelector("[data-children]");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent.trim()).toBe("1");
    toggle.click();
    expect(rowFor(container, "child")).toBeDefined();
    expect(
      rowFor(container, "main").querySelector("[data-children]").getAttribute("aria-expanded"),
    ).toBe("true");
    // Toggling again folds the child back.
    rowFor(container, "main").querySelector("[data-children]").click();
    expect(rowFor(container, "child")).toBeUndefined();
  });

  it("indexes parent links once instead of rescanning every session per row", async () => {
    const reads = { parentPath: 0 };
    const tracked = (overrides) => {
      const entry = session(overrides);
      Object.defineProperty(entry, "parentPath", {
        enumerable: true,
        get() {
          reads.parentPath += 1;
          return overrides.parentPath;
        },
      });
      return entry;
    };
    const mains = [];
    const children = [];
    for (let index = 0; index < 40; index += 1) {
      const mainPath = `/store/--proj--/main-${index}.jsonl`;
      mains.push(tracked({ name: `main-${index}`, path: mainPath, parentPath: null }));
      children.push(
        tracked({
          name: `child-${index}`,
          kind: "child",
          path: `/store/--proj--/main-${index}/run-1/run-0/session.jsonl`,
          parentPath: mainPath,
        }),
      );
    }
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({
        projects: [
          {
            path: "/Users/demo/project",
            dirStatus: "available",
            sessions: [...mains, ...children],
          },
        ],
        protectedPaths: [children[0].path],
      })),
    });
    const { container } = await mount(transport);
    expect(rows(container)).toHaveLength(40);
    expect(rowFor(container, "main-0").querySelector("[data-select]").disabled).toBe(true);
    expect(rowFor(container, "main-0").querySelector(".sm-state").textContent).toBe(
      "A child session is protected",
    );
    expect(rowFor(container, "main-1").querySelector("[data-select]").disabled).toBe(false);
    // 80 sessions: row rendering must read parentPath O(sessions), not O(n^2).
    expect(reads.parentPath).toBeLessThan(800);

    expandMain(container, "main-1");
    expect(rowFor(container, "child-1").querySelector(".sm-subline").textContent).toBe(
      "Main session: main-1",
    );
    expect(reads.parentPath).toBeLessThan(1200);
  });

  it("keeps child grouping scoped to its own project", async () => {
    const parent = session({
      name: "outer-main",
      path: "/store/--a--/outer.jsonl",
      kind: "main",
    });
    const crossChild = session({
      name: "cross-child",
      kind: "child",
      path: "/store/--b--/cross/run-1/run-0/session.jsonl",
      parentPath: parent.path,
    });
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({
        projects: [
          { path: "/Users/demo/a", dirStatus: "available", sessions: [parent] },
          { path: "/Users/demo/b", dirStatus: "available", sessions: [crossChild] },
        ],
        protectedPaths: [],
      })),
    });
    const { container } = await mount(transport);
    // The parent project has no child of its own; the child stays a loose row
    // in its own project even though its declared parent is loaded elsewhere.
    expect(rowFor(container, "outer-main").querySelector("[data-children]")).toBeNull();
    expect(rowFor(container, "cross-child").className).not.toContain("is-child");
    expect(rowFor(container, "cross-child").querySelector(".sm-subline").textContent).toBe(
      "Main session: outer-main",
    );
  });

  it("collapses a project card while keeping its name, path and status", async () => {
    const { container } = await mount();
    const projectHeader = container.querySelector(".sm-project-head");
    expect(projectHeader.querySelector("strong").textContent).toBe("/Users/demo/project");
    expect(projectHeader.querySelector(".sm-project-path").textContent).toBe("/Users/demo/project");
    const toggle = projectToggle(container, "/Users/demo/project");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // Sessions of that project disappear, other projects stay visible.
    toggle.click();
    expect(rowFor(container, "main")).toBeUndefined();
    expect(rowFor(container, "unrelated")).toBeDefined();
    const collapsed = projectToggle(container, "/Users/demo/project");
    expect(collapsed.getAttribute("aria-expanded")).toBe("false");
    expect(collapsed.querySelector("strong").textContent).toBe("/Users/demo/project");
    expect(collapsed.querySelector(".sm-project-path").textContent).toBe("/Users/demo/project");
    collapsed.click();
    expect(rowFor(container, "main")).toBeDefined();
  });

  it("opens one row menu per session and exposes only allowed actions", async () => {
    const { container } = await mount();
    const pressEscape = () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    expect(menuItems(openMenu(container, "old"))).toEqual([
      { label: "View", disabled: false },
      { label: "Rename", disabled: false },
      { label: "Hand off", disabled: false },
    ]);
    pressEscape();
    expect(document.querySelector(".sidebar-context-menu")).toBeNull();

    expect(menuItems(openMenu(container, "main"))).toEqual([
      { label: "View", disabled: false },
      { label: "Rename", disabled: true },
      { label: "Hand off", disabled: true },
    ]);
    pressEscape();

    expandMain(container, "main");
    expect(menuItems(openMenu(container, "child"))).toEqual([
      { label: "View", disabled: false },
      { label: "Rename", disabled: true },
    ]);
    pressEscape();

    expect(menuItems(openMenu(container, "unrelated"))).toEqual([
      { label: "View", disabled: false },
      { label: "Rename", disabled: false },
    ]);
  });

  it("closes the row menu with Escape, outside click, trigger toggle and re-render", async () => {
    const { container } = await mount();
    const trigger = rowFor(container, "old").querySelector("[data-menu]");
    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector(".sidebar-context-menu")).not.toBeNull();
    expect(document.activeElement?.textContent).toBe("View");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.querySelector(".sidebar-context-menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    trigger.click();
    expect(document.querySelector(".sidebar-context-menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    trigger.click();
    container
      .querySelector('[data-role="summary"]')
      .dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(document.querySelector(".sidebar-context-menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    trigger.click();
    const search = container.querySelector('[data-role="search"]');
    search.value = "old";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelector(".sidebar-context-menu")).toBeNull();
  });

  it("keeps the row menu inside the viewport near the edge", async () => {
    const { container } = await mount();
    const original = Element.prototype.getBoundingClientRect;
    const box = (left, top, width, height) => ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
    });
    Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
      if (this.classList?.contains("sidebar-context-menu")) return box(0, 0, 180, 120);
      if (this.matches?.("[data-menu]")) {
        return box(window.innerWidth - 4, window.innerHeight - 4, 4, 4);
      }
      return original.call(this);
    };
    try {
      const menu = openMenu(container, "old");
      expect(menu.style.left).toBe(`${window.innerWidth - 180 - 8}px`);
      expect(menu.style.top).toBe(`${window.innerHeight - 120 - 8}px`);
    } finally {
      Element.prototype.getBoundingClientRect = original;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }
  });

  it("uses the settings button and dialog conventions", async () => {
    const { container } = await mount();
    // Page-level actions are the compact secondary tier of the button spec.
    for (const role of ["reset", "clear", "archive"]) {
      const button = container.querySelector(`[data-role="${role}"]`);
      expect(button.classList.contains("ui-button")).toBe(true);
      expect(button.classList.contains("ui-button--secondary")).toBe(true);
      expect(button.classList.contains("ui-button--sm")).toBe(true);
    }
    const rowActions = [...container.querySelectorAll("[data-menu]")];
    expect(rowActions.length).toBeGreaterThan(0);
    for (const button of rowActions) {
      expect(button.tagName).toBe("BUTTON");
      expect(button.className).toContain("ui-button--secondary");
      expect(button.className).not.toContain("button-primary");
      expect(button.getAttribute("aria-haspopup")).toBe("menu");
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(button.textContent.trim()).toBe("…");
    }
    expect(container.querySelector("[data-view], [data-rename], [data-handoff]")).toBeNull();
    // Dialogs reuse the settings card and pill actions; no ad-hoc button classes.
    for (const role of ["archive-dialog", "handoff-dialog", "detail-dialog"]) {
      const dialog = container.querySelector(`[data-role="${role}"]`);
      expect(dialog.classList.contains("dialog")).toBe(true);
      expect(dialog.classList.contains("sm-dialog")).toBe(true);
    }
    expect(
      container
        .querySelector('[data-role="archive-confirm"]')
        .classList.contains("dialog-pill--primary"),
    ).toBe(true);
    expect(
      container
        .querySelector('[data-role="handoff-save"]')
        .classList.contains("dialog-pill--primary"),
    ).toBe(true);
    expect(
      container.querySelector('[data-role="detail-close"]').classList.contains("dialog-pill"),
    ).toBe(true);
    expect(container.innerHTML).not.toMatch(/class="button[ "]/);
    // The textarea is a primitive, not a bespoke control.
    expect(
      container.querySelector('[data-role="handoff-context"]').classList.contains("ui-textarea"),
    ).toBe(true);
  });

  it("disables the context editor while the handoff is generating", async () => {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const transport = makeTransport({
      sessionHandoffGenerate: vi.fn(async () => {
        await pending;
        return { context: "## 目标\ndone" };
      }),
    });
    const { container } = await mount(transport);
    clickMenuAction(container, "old", "Hand off");
    const context = container.querySelector('[data-role="handoff-context"]');
    expect(context.disabled).toBe(false);
    container.querySelector('[data-role="handoff-generate"]').click();
    await vi.waitFor(() => expect(transport.sessionHandoffGenerate).toHaveBeenCalled());
    expect(context.disabled).toBe(true);
    release();
    await vi.waitFor(() => expect(context.disabled).toBe(false));
  });

  it("opens the archive dialog in a loading state and disables the button at once", async () => {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const transport = makeTransport({
      sessionManagementArchivePreview: vi.fn(async (filePaths) => {
        await pending;
        return {
          items: filePaths.map((path) => ({
            path,
            name: "old",
            kind: "main",
            cascadedFrom: null,
          })),
          skipped: [],
        };
      }),
    });
    const { container } = await mount(transport);
    const checkbox = rowFor(container, "old").querySelector("[data-select]");
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    const archive = container.querySelector('[data-role="archive"]');
    const dialog = container.querySelector('[data-role="archive-dialog"]');
    expect(dialog.open).toBe(false);
    archive.click();
    // Immediately: dialog open in the loading state, action disabled.
    expect(dialog.open).toBe(true);
    expect(archive.disabled).toBe(true);
    expect(container.querySelector('[data-role="archive-loading"]')).not.toBeNull();
    expect(container.querySelector('[data-role="archive-confirm"]').disabled).toBe(true);

    release();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="archive-content"]').textContent).toContain(
        "1 main, 0 child or orphaned, 0 cascaded",
      ),
    );
    expect(container.querySelector('[data-role="archive-loading"]')).toBeNull();
    expect(container.querySelector('[data-role="archive-confirm"]').disabled).toBe(false);
    expect(archive.disabled).toBe(false);
  });

  it("shows a preview failure inside the dialog with a way out", async () => {
    const transport = makeTransport({
      sessionManagementArchivePreview: vi.fn(async () => {
        throw new Error("host offline");
      }),
    });
    const { container } = await mount(transport);
    const checkbox = rowFor(container, "old").querySelector("[data-select]");
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="archive"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="archive-error"]')).not.toBeNull(),
    );
    const error = container.querySelector('[data-role="archive-error"]');
    expect(error.textContent).toContain("host offline");
    const cancel = container.querySelector('[data-role="archive-cancel"]');
    expect(cancel.disabled).toBe(false);
    cancel.click();
    expect(container.querySelector('[data-role="archive-dialog"]').open).toBe(false);
  });

  it("ignores a late preview result after the dialog was closed", async () => {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const transport = makeTransport({
      sessionManagementArchivePreview: vi.fn(async () => {
        await pending;
        return { items: [{ path: "/late.jsonl", name: "late", kind: "main" }], skipped: [] };
      }),
    });
    const { container } = await mount(transport);
    const checkbox = rowFor(container, "old").querySelector("[data-select]");
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="archive"]').click();
    const dialog = container.querySelector('[data-role="archive-dialog"]');
    expect(dialog.open).toBe(true);
    container.querySelector('[data-role="archive-cancel"]').click();
    expect(dialog.open).toBe(false);

    release();
    // Let the awaited RPC settle, then assert the closed dialog was untouched.
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="archive"]').disabled).toBe(false),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dialog.open).toBe(false);
    expect(container.querySelector('[data-role="archive-content"]').textContent).not.toContain(
      "late",
    );
    expect(container.querySelector('[data-role="archive-confirm"]').disabled).toBe(true);
  });

  it("disables the archive dialog actions while the archive runs", async () => {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const transport = makeTransport({
      sessionManagementArchive: vi.fn(async (filePaths) => {
        await pending;
        return {
          outcomes: filePaths.map((path) => ({ path, ok: true, error: null })),
          skipped: [],
        };
      }),
    });
    const { container } = await mount(transport);
    const checkbox = rowFor(container, "old").querySelector("[data-select]");
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="archive"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchivePreview).toHaveBeenCalled());
    const confirm = container.querySelector('[data-role="archive-confirm"]');
    const cancel = container.querySelector('[data-role="archive-cancel"]');
    confirm.click();
    await vi.waitFor(() => expect(transport.sessionManagementArchive).toHaveBeenCalled());
    // No second submission while the host moves files.
    expect(confirm.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
    confirm.click();
    expect(transport.sessionManagementArchive).toHaveBeenCalledTimes(1);
    // The run keeps the dialog open, swaps in the result view, and restores the
    // actions so the user can close it.
    release();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="archive-result"]').hidden).toBe(false),
    );
    expect(container.querySelector('[data-role="archive-dialog"]').open).toBe(true);
    expect(container.querySelector('[data-role="archive-confirm"]').hidden).toBe(true);
    expect(cancel.disabled).toBe(false);
    // The busy guard is released: a fresh selection can preview again (the
    // archived item left the selection, so the button is disabled on that alone).
    expect(container.querySelector('[data-role="selection-status"]').textContent).toBe(
      "0 selected",
    );
    const again = rowFor(container, "old").querySelector("[data-select]");
    again.checked = true;
    again.dispatchEvent(new Event("change", { bubbles: true }));
    expect(container.querySelector('[data-role="archive"]').disabled).toBe(false);
  });

  it("keeps the filter reset compact and gives the date range its own row", async () => {
    const { container } = await mount();
    const reset = container.querySelector('[data-role="reset"]');
    expect(reset.classList.contains("ui-button--sm")).toBe(true);
    expect(reset.classList.contains("sm-filter-reset")).toBe(true);
    // jsdom has no layout engine: guard the rules that keep the reset action off
    // the date inputs instead (full-row range, left-aligned compact reset).
    const css = readFileSync("public/settings/session-management.css", "utf8");
    expect(css).toMatch(
      /\.sm-controls > \.sm-range,\s*\n\.sm-controls > \.sm-warning \{\s*\n {2}grid-column: 1 \/ -1;/,
    );
    expect(css).toMatch(/\.sm-filter-reset \{\s*\n {2}justify-self: start;/);
    expect(css).toMatch(/\.sm-range \{\s*\n {2}display: flex;\s*\n {2}flex-wrap: wrap;/);
  });

  it("warns when Picot cannot identify every open or running session", async () => {
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({ ...catalog(), protectionUnknown: 2 })),
    });
    const { container } = await mount(transport);
    const warning = container.querySelector('[data-role="protection-unknown"]');
    expect(warning.hidden).toBe(false);
    expect(warning.textContent).toContain("cannot identify 2 open or running");
  });

  it("only offers archiving for records that are not protected", async () => {
    const { container } = await mount();
    expandMain(container, "main");
    expect(rowFor(container, "child").querySelector("[data-select]").disabled).toBe(true);
    expect(rowFor(container, "main").querySelector("[data-select]").disabled).toBe(true);
    expect(rowFor(container, "old").querySelector("[data-select]").disabled).toBe(false);
    expect(rowFor(container, "main").querySelector(".sm-state").textContent).toContain(
      "A child session is protected",
    );
  });

  it("omits the archivable state tag while keeping protection tags", async () => {
    const { container } = await mount();
    expandMain(container, "main");
    // Archivable rows carry a usable checkbox; repeating "Archivable" as a
    // status tag only crowds the row. Protection tags stay because those rows
    // have no usable checkbox.
    expect(rowFor(container, "old").querySelector(".sm-state").textContent).toBe("");
    expect(rowFor(container, "unknown").querySelector(".sm-state").textContent).toBe("");
    expect(rowFor(container, "child").querySelector(".sm-state").textContent).toBe("Protected");
    expect(rowFor(container, "main").querySelector(".sm-state").textContent).toBe(
      "A child session is protected",
    );
    expect(container.textContent).not.toContain("Archivable");
  });

  it("bounds the row's kind and size columns so they cannot overlap", () => {
    // jsdom has no layout engine: guard the grid tracks and the clipping that
    // keep the nowrap kind/size labels inside their own columns.
    const css = readFileSync("public/settings/session-management.css", "utf8");
    const row = css.match(/\.sm-row\s*\{([^}]*)\}/)?.[1] ?? "";
    const columns = row.match(/grid-template-columns:\s*([^;]+);/)?.[1]?.trim() ?? "";
    const tracks = (columns.match(/minmax\([^)]*\)|\S+/g) ?? []).map((track) =>
      track.replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")"),
    );
    expect(tracks).toHaveLength(8);
    expect(tracks[2]).toBe("minmax(0, 1fr)");
    for (const track of [tracks[3], tracks[4]]) {
      expect(track).toMatch(/^minmax\((?!0(?:rem)?,)[^,]+,\s*max-content\)$/);
    }
    expect(css).toMatch(
      /\.sm-row \.sm-kind,\s*\n\.sm-row \.sm-size,\s*\n\.sm-row \.sm-state,\s*\n\.sm-row \.sm-time \{\s*\n {2}min-width: 0;\s*\n {2}overflow: hidden;\s*\n {2}text-overflow: ellipsis;/,
    );
    expect(css).toMatch(
      /@media \(max-width: 760px\) \{[\s\S]*?\.sm-row \{\s*\n {4}display: flex;\s*\n {4}flex-wrap: wrap;/,
    );
  });

  it("filters by kind, project directory and last activity", async () => {
    const { container } = await mount();
    const kind = container.querySelector('[data-role="kind"]');
    kind.value = "orphan";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);
    expect(container.querySelector(".sm-title").textContent).toBe("unrelated");

    kind.value = "all";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
    const directory = container.querySelector('[data-role="directory"]');
    directory.value = "unavailable";
    directory.dispatchEvent(new Event("change", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);

    directory.value = "all";
    const activity = container.querySelector('[data-role="activity"]');
    activity.value = "90";
    activity.dispatchEvent(new Event("change", { bubbles: true }));
    // The recent sessions and the unknown-time record are excluded.
    expect(rows(container)).toHaveLength(1);
    expect(container.querySelector(".sm-title").textContent).toBe("old");
  });

  it("applies custom date boundaries and ignores an empty boundary", async () => {
    const { container } = await mount();
    expandMain(container, "main");
    const activity = container.querySelector('[data-role="activity"]');
    activity.value = "custom";
    activity.dispatchEvent(new Event("change", { bubbles: true }));
    const range = container.querySelector('[data-role="range"]');
    expect(range.hidden).toBe(false);
    const from = container.querySelector('[data-role="from"]');
    const to = container.querySelector('[data-role="to"]');
    const day = (offset) => new Date(now - offset * DAY).toISOString().slice(0, 10);
    // An empty end boundary leaves only the start bound: every dated record is
    // in range, and the record with no message time stays excluded.
    from.value = day(500);
    from.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(4);
    // An end boundary 300 days back keeps only the 400-day-old session.
    from.value = "";
    to.value = day(300);
    to.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);
    expect(container.querySelector(".sm-title").textContent).toBe("old");
  });

  it("includes a session whose activity is exactly on a local day boundary", async () => {
    // The range bounds are local midnights, so a record at local midnight of the
    // start day must be inside the range (no UTC/local off-by-one).
    const boundary = new Date(2026, 0, 15, 0, 0, 0, 0).getTime();
    const onDay = session({
      name: "on-day",
      path: "/store/--proj--/on-day.jsonl",
      lastActivityMs: boundary,
    });
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({
        projects: [{ path: "/p", dirStatus: "available", sessions: [onDay] }],
        protectedPaths: [],
      })),
    });
    const { container } = await mount(transport);
    const activity = container.querySelector('[data-role="activity"]');
    activity.value = "custom";
    activity.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="from"]').value = "2026-01-15";
    container
      .querySelector('[data-role="from"]')
      .dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);
    container.querySelector('[data-role="from"]').value = "2026-01-16";
    container
      .querySelector('[data-role="from"]')
      .dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(0);
  });

  it("searches by session name", async () => {
    const { container } = await mount();
    const search = container.querySelector('[data-role="search"]');
    search.value = "unk";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);
    expect(container.querySelector(".sm-title").textContent).toBe("unknown");
  });

  it("archives the selection after the host preview", async () => {
    const transport = makeTransport();
    const { container } = await mount(transport);
    const row = rowFor(container, "old");
    const checkbox = row.querySelector("[data-select]");
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    container.querySelector('[data-role="archive"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchivePreview).toHaveBeenCalled());
    expect(transport.sessionManagementArchivePreview).toHaveBeenCalledWith([oldSession.path]);
    expect(container.querySelector('[data-role="archive-content"]').textContent).toContain(
      "1 main, 0 child or orphaned, 0 cascaded from a main session",
    );

    container.querySelector('[data-role="archive-confirm"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchive).toHaveBeenCalled());
    expect(transport.sessionManagementArchive).toHaveBeenCalledWith([oldSession.path]);
    // The outcome is rendered inside the dialog, and the page feedback stays out
    // of it; the dialog offers the close action.
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="archive-result"]').textContent).toContain(
        "1 sessions archived.",
      ),
    );
    expect(container.querySelector('[data-role="archive-result"]').textContent).toContain("✓");
    expect(container.querySelector('[data-role="feedback"]').textContent).not.toContain("archived");
    expect(container.querySelector('[data-role="archive-dialog"]').open).toBe(true);
    expect(container.querySelector('[data-role="archive-confirm"]').hidden).toBe(true);
    container.querySelector('[data-role="archive-cancel"]').click();
    expect(container.querySelector('[data-role="archive-dialog"]').open).toBe(false);
  });

  it("reports partial archive failures and keeps the failed item selected", async () => {
    const transport = makeTransport({
      sessionManagementArchive: vi.fn(async (filePaths) => ({
        outcomes: [
          { path: filePaths[0], ok: true, error: null },
          { path: filePaths[1], ok: false, error: "Archive target already exists" },
        ],
        skipped: [],
      })),
    });
    const second = session({ name: "second", path: "/store/--proj--/second.jsonl" });
    transport.sessionManagementCatalog = vi.fn(async () => ({
      projects: [{ path: "/p", dirStatus: "available", sessions: [oldSession, second] }],
      protectedPaths: [],
    }));
    const { container } = await mount(transport);
    // Each change re-renders the tree, so the rows are re-queried every pass.
    for (const name of ["old", "second"]) {
      const checkbox = rowFor(container, name).querySelector("[data-select]");
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    }
    container.querySelector('[data-role="archive"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchivePreview).toHaveBeenCalled());
    container.querySelector('[data-role="archive-confirm"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="archive-result"]').textContent).toContain(
        "Archive target already exists",
      ),
    );
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="selection-status"]').textContent).toBe(
        "1 selected",
      ),
    );
  });

  it("counts kinds and marks cascade items that the filters hide", async () => {
    const transport = makeTransport({
      sessionManagementArchivePreview: vi.fn(async (filePaths) => ({
        items: [
          { path: filePaths[0], name: "main", kind: "main", cascadedFrom: null },
          {
            path: childSession.path,
            name: "child",
            kind: "child",
            cascadedFrom: filePaths[0],
          },
        ],
        skipped: [{ path: "/store/x.jsonl", reason: "group_protected" }],
      })),
    });
    const { container } = await mount(transport);
    // Hide the child with the kind filter, then select the main session.
    const kind = container.querySelector('[data-role="kind"]');
    kind.value = "main";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
    const checkbox = rowFor(container, "old").querySelector("[data-select]");
    // "old" is a main session in the fixtures.
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="archive"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchivePreview).toHaveBeenCalled());
    const content = container.querySelector('[data-role="archive-content"]').textContent;
    expect(content).toContain("1 main, 1 child or orphaned, 1 cascaded from a main session");
    expect(content).toContain("outside the current filters");
    // The skip reason is named, not just counted.
    expect(content).toContain("A child session of this main session is protected");
  });

  it("lists each archive result and each execution-time skip", async () => {
    const transport = makeTransport({
      sessionManagementArchive: vi.fn(async (filePaths) => ({
        outcomes: [
          { path: filePaths[0], ok: true, error: null },
          { path: "/store/second.jsonl", ok: false, error: "Archive target already exists" },
        ],
        skipped: [{ path: "/store/third.jsonl", reason: "protected" }],
      })),
    });
    const { container } = await mount(transport);
    const checkbox = rowFor(container, "old").querySelector("[data-select]");
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="archive"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchivePreview).toHaveBeenCalled());
    container.querySelector('[data-role="archive-confirm"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="archive-result"]').textContent).toContain("✗"),
    );
    const text = container.querySelector('[data-role="archive-result"]').textContent;
    expect(text).toContain("✓");
    expect(text).toContain("Archive target already exists");
    expect(text).toContain("Protected: running or open in Picot");
  });

  it("selects every archivable session of one project", async () => {
    const { container } = await mount();
    const project = [...container.querySelectorAll(".sm-project")][0];
    const toggle = project.querySelector("[data-select-project]");
    expect(toggle).not.toBeNull();
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    // old and unknown-time are archivable; main is blocked by its protected
    // child and the protected child is disabled.
    expect(container.querySelector('[data-role="selection-status"]').textContent).toBe(
      "2 selected",
    );
    const second = [...container.querySelectorAll(".sm-project")][1];
    expect(second.querySelector("[data-select-project]")).not.toBeNull();
  });

  it("rejects a reversed custom range instead of ignoring it", async () => {
    const { container } = await mount();
    const activity = container.querySelector('[data-role="activity"]');
    activity.value = "custom";
    activity.dispatchEvent(new Event("change", { bubbles: true }));
    const day = (offset) => new Date(now - offset * DAY).toISOString().slice(0, 10);
    container.querySelector('[data-role="from"]').value = day(1);
    container.querySelector('[data-role="to"]').value = day(30);
    container
      .querySelector('[data-role="to"]')
      .dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(0);
    expect(container.querySelector('[data-role="range-hint"]').hidden).toBe(false);
  });

  it("renames a session through the host", async () => {
    const transport = makeTransport();
    const { container } = await mount(transport);
    clickMenuAction(container, "old", "Rename");
    const input = container.querySelector('[data-role="rename-input"]');
    input.value = "Renamed";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await vi.waitFor(() => expect(transport.sessionManagementRename).toHaveBeenCalled());
    expect(transport.sessionManagementRename).toHaveBeenCalledWith(oldSession.path, "Renamed");
    await vi.waitFor(() => expect(rowFor(container, "Renamed")).toBeTruthy());
  });

  it("shows a session's metadata and transcript in the detail dialog", async () => {
    const transport = makeTransport();
    const { container } = await mount(transport);
    clickMenuAction(container, "old", "View");
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="detail-content"]').textContent).toContain(
        "reply",
      ),
    );
    expect(transport.sessionManagementTranscript).toHaveBeenCalledWith(oldSession.path);
    const content = container.querySelector('[data-role="detail-content"]').textContent;
    expect(content).toContain("/Users/demo/project");
    expect(content).toContain(oldSession.path);
    // The bounded view says that older turns are missing and how many long
    // messages were shortened: neither may be silent.
    expect(content).toContain("Older messages are not shown in this view.");
    expect(container.querySelector('[data-role="detail-truncated-messages"]')).not.toBeNull();
    expect(content).toContain("1 long messages are shortened in this view.");
  });

  it("generates a handoff for a main session and saves the edited context", async () => {
    const transport = makeTransport();
    const { container } = await mount(transport);
    // Children start collapsed; once expanded, their menu has no handoff action.
    expandMain(container, "main");
    const childMenu = openMenu(container, "child");
    expect(menuItems(childMenu).map((item) => item.label)).toEqual(["View", "Rename"]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    clickMenuAction(container, "old", "Hand off");
    clickMenuAction(container, "old", "Hand off");
    const generate = container.querySelector('[data-role="handoff-generate"]');
    generate.click();
    await vi.waitFor(() => expect(transport.sessionHandoffGenerate).toHaveBeenCalled());
    expect(transport.sessionHandoffGenerate).toHaveBeenCalledWith(oldSession.path);
    const context = container.querySelector('[data-role="handoff-context"]');
    await vi.waitFor(() => expect(context.value).toContain("finish it"));

    context.value = "## 目标\nedited";
    container.querySelector('[data-role="handoff-save"]').click();
    await vi.waitFor(() => expect(transport.sessionHandoffSave).toHaveBeenCalled());
    expect(transport.sessionHandoffSave).toHaveBeenCalledWith(
      "## 目标\nedited",
      expect.stringMatching(/^handoff-\d+\.md$/),
      "/Users/demo/project",
    );
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain(
        "/Users/demo/project/handoff.md",
      ),
    );
  });

  it("refuses every close path while the handoff is generating", async () => {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const transport = makeTransport({
      sessionHandoffGenerate: vi.fn(async () => {
        await pending;
        return { context: "## 目标\ndone" };
      }),
    });
    const { container, page } = await mount(transport);
    clickMenuAction(container, "old", "Hand off");
    const dialog = container.querySelector('[data-role="handoff-dialog"]');
    expect(dialog.open).toBe(true);
    container.querySelector('[data-role="handoff-generate"]').click();
    await vi.waitFor(() => expect(transport.sessionHandoffGenerate).toHaveBeenCalled());

    // Esc is refused.
    const escapeEvent = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(escapeEvent);
    expect(escapeEvent.defaultPrevented).toBe(true);
    // The close button is disabled and its handler is a no-op.
    const closeButton = container.querySelector('[data-role="handoff-close"]');
    expect(closeButton.disabled).toBe(true);
    closeButton.click();
    expect(dialog.open).toBe(true);
    // Leaving the page must not close it either.
    page.leave();
    expect(dialog.open).toBe(true);

    release();
    await vi.waitFor(() => expect(closeButton.disabled).toBe(false));
    const lateEscape = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(lateEscape);
    expect(lateEscape.defaultPrevented).toBe(false);
    closeButton.click();
    expect(dialog.open).toBe(false);
  });

  it("creates a new project session with the edited context", async () => {
    const transport = makeTransport();
    const { container } = await mount(transport);
    clickMenuAction(container, "old", "Hand off");
    container.querySelector('[data-role="handoff-generate"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="handoff-context"]').value).toContain("finish it"),
    );
    const newSessionTarget = container.querySelector('[data-role="handoff-target-new"]');
    expect(newSessionTarget.disabled).toBe(false);
    newSessionTarget.checked = true;
    newSessionTarget.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="handoff-context"]').value = "## 目标\nedited";
    const button = container.querySelector('[data-role="handoff-new-session"]');
    expect(button.hidden).toBe(false);
    button.click();
    await vi.waitFor(() => expect(transport.sessionHandoffNewSession).toHaveBeenCalled());
    expect(transport.sessionHandoffNewSession).toHaveBeenCalledWith(
      oldSession.path,
      "## 目标\nedited",
    );
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain(
        "/store/--proj--/new.jsonl",
      ),
    );
  });

  it("reports a created session whose first message failed", async () => {
    const transport = makeTransport({
      sessionHandoffNewSession: vi.fn(async () => ({
        sessionFile: "/store/--proj--/new.jsonl",
        error: "connection reset",
      })),
    });
    const { container } = await mount(transport);
    clickMenuAction(container, "old", "Hand off");
    container.querySelector('[data-role="handoff-generate"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="handoff-context"]').value).toContain("finish it"),
    );
    const newSessionTarget = container.querySelector('[data-role="handoff-target-new"]');
    newSessionTarget.checked = true;
    newSessionTarget.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="handoff-new-session"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain(
        "The new session was created",
      ),
    );
  });

  it("disables the new-session output when the project directory is missing", async () => {
    const goneMain = session({
      name: "gone-main",
      path: "/store/--gone--/gone-main.jsonl",
    });
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({
        projects: [{ path: "/Volumes/gone", dirStatus: "missing", sessions: [goneMain] }],
        protectedPaths: [],
      })),
    });
    const { container } = await mount(transport);
    clickMenuAction(container, "gone-main", "Hand off");
    expect(container.querySelector('[data-role="handoff-unavailable"]').hidden).toBe(false);
    expect(container.querySelector('[data-role="handoff-target-new"]').disabled).toBe(true);
  });

  it("reports a failed handoff generation and keeps the dialog usable", async () => {
    const transport = makeTransport({
      sessionHandoffGenerate: vi.fn(async () => {
        throw new Error("no default model configured");
      }),
    });
    const { container } = await mount(transport);
    clickMenuAction(container, "old", "Hand off");
    container.querySelector('[data-role="handoff-generate"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain(
        "no default model configured",
      ),
    );
    expect(container.querySelector('[data-role="handoff-result"]').hidden).toBe(true);
    expect(container.querySelector('[data-role="handoff-generate"]').disabled).toBe(false);
  });

  it("reports a failed scan instead of showing a stale list", async () => {
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => {
        throw new Error("host offline");
      }),
    });
    const { container } = await mount(transport);
    expect(container.querySelector('[data-role="feedback"]').textContent).toContain("host offline");
    expect(rows(container)).toHaveLength(0);
  });
});

describe("session management page improvements", () => {
  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  it("guards the rename input against WKWebView arrow-key control chars", async () => {
    const { container } = await mount();
    clickMenuAction(container, "old", "Rename");
    const input = container.querySelector('[data-role="rename-input"]');
    expect(input).toBeTruthy();
    // AppKit delivers an unconsumed arrow keyDown back as insertText with
    // the legacy C0 encoding (U+001D = right arrow).
    const before = new Event("beforeinput", { cancelable: true, bubbles: true });
    before.inputType = "insertText";
    before.data = "\u001d";
    input.dispatchEvent(before);
    expect(before.defaultPrevented).toBe(true);
    // And one that slipped through beforeinput is stripped on input, with
    // the caret restored to the same reading position.
    input.value = "ab\u001dcd";
    input.setSelectionRange(3, 3);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(input.value).toBe("abcd");
    expect(input.selectionStart).toBe(2);
  });

  it("hides the date range via a [hidden] rule that beats display: flex", () => {
    const css = readFileSync("public/settings/session-management.css", "utf8");
    const body =
      css.match(/\.sm-range\[hidden\]\s*\{([^}]*)\}/)?.[1] ??
      css.match(/\.session-management \[hidden\]\s*\{([^}]*)\}/)?.[1] ??
      "";
    expect(body).toContain("display: none");
  });

  it("shows the date range only while last-activity is the custom range", async () => {
    const { container } = await mount();
    const range = container.querySelector('[data-role="range"]');
    const activity = container.querySelector('[data-role="activity"]');
    expect(range.hidden).toBe(true);
    activity.value = "custom";
    activity.dispatchEvent(new Event("change", { bubbles: true }));
    expect(range.hidden).toBe(false);
    activity.value = "90";
    activity.dispatchEvent(new Event("change", { bubbles: true }));
    expect(range.hidden).toBe(true);
  });

  it("auto-filters on input and re-runs the same search from the search button", async () => {
    const { container } = await mount();
    const searchButton = container.querySelector('[data-role="search-run"]');
    const reset = container.querySelector('[data-role="reset"]');
    expect(searchButton).toBeTruthy();
    // The search button sits before the clear-filters action.
    expect(
      searchButton.compareDocumentPosition(reset) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Auto-filter: typing filters without any button click.
    const search = container.querySelector('[data-role="search"]');
    search.value = "old";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rowFor(container, "old")).toBeDefined();
    expect(rowFor(container, "main")).toBeUndefined();
    // Manual re-run: a value changed without an input event (e.g. by another
    // surface) is applied when the button is clicked.
    search.value = "";
    searchButton.click();
    expect(rowFor(container, "main")).toBeDefined();
  });

  it("opens with every project expanded and the expand-all switch checked", async () => {
    const { container } = await mount();
    const toggle = container.querySelector('[data-role="expand-all-projects"]');
    expect(toggle.checked).toBe(true);
    expect(toggle.indeterminate).toBe(false);
    expect(projectToggle(container, "/Users/demo/project").getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(projectToggle(container, "/Volumes/gone").getAttribute("aria-expanded")).toBe("true");
  });

  it("turns the expand-all switch off after every project is collapsed", async () => {
    const { container } = await mount();
    const toggle = container.querySelector('[data-role="expand-all-projects"]');
    toggle.click();
    expect(toggle.checked).toBe(false);
    expect(projectToggle(container, "/Users/demo/project").getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(projectToggle(container, "/Volumes/gone").getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    expect(toggle.checked).toBe(true);
    expect(projectToggle(container, "/Users/demo/project").getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(projectToggle(container, "/Volumes/gone").getAttribute("aria-expanded")).toBe("true");
  });

  it("reopens with every project expanded and the switch checked after collapsing all", async () => {
    const { container, page } = await mount();
    const toggle = container.querySelector('[data-role="expand-all-projects"]');
    toggle.click();
    expect(toggle.checked).toBe(false);
    page.leave();
    await page.activate();
    const reopened = container.querySelector('[data-role="expand-all-projects"]');
    expect(reopened.checked).toBe(true);
    expect(projectToggle(container, "/Users/demo/project").getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(projectToggle(container, "/Volumes/gone").getAttribute("aria-expanded")).toBe("true");
  });

  it("toggles every project with one switch without touching child expand state", async () => {
    const { container } = await mount();
    const projectToggleFor = (path) =>
      [...container.querySelectorAll("[data-project]")].find((t) => t.dataset.project === path);
    const toggle = container.querySelector('[data-role="expand-all-projects"]');
    expect(toggle.tagName).toBe("INPUT");
    expect(toggle.type).toBe("checkbox");
    expect(toggle.classList.contains("skills-switch")).toBe(true);
    expect(toggle.closest("label")?.textContent).toContain("Expand all");
    expect(container.querySelector('[data-role="collapse-all-projects"]')).toBeNull();
    // Expand the child list of "main" first: project-level actions must keep it.
    expandMain(container, "main");
    expect(rowFor(container, "child")).toBeDefined();
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    expect(projectToggleFor("/Users/demo/project").getAttribute("aria-expanded")).toBe("false");
    expect(projectToggleFor("/Volumes/gone").getAttribute("aria-expanded")).toBe("false");
    expect(rowFor(container, "child")).toBeUndefined();
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    expect(projectToggleFor("/Users/demo/project").getAttribute("aria-expanded")).toBe("true");
    expect(projectToggleFor("/Volumes/gone").getAttribute("aria-expanded")).toBe("true");
    // The child's own expand state survived both project-level actions.
    expect(rowFor(container, "child")).toBeDefined();
    expect(
      rowFor(container, "main").querySelector("[data-children]").getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("shows off on a partial expansion and expands every project when switched on", async () => {
    const { container } = await mount();
    const toggle = container.querySelector('[data-role="expand-all-projects"]');
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    expect(projectToggle(container, "/Users/demo/project").getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(projectToggle(container, "/Volumes/gone").getAttribute("aria-expanded")).toBe("false");
    // Manually expand one project: the master switch stays off.
    projectToggle(container, "/Users/demo/project").click();
    expect(projectToggle(container, "/Users/demo/project").getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(projectToggle(container, "/Volumes/gone").getAttribute("aria-expanded")).toBe("false");
    expect(toggle.checked).toBe(false);
    // Switching on expands all projects again.
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    expect(projectToggle(container, "/Users/demo/project").getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(projectToggle(container, "/Volumes/gone").getAttribute("aria-expanded")).toBe("true");
    expect(toggle.checked).toBe(true);
  });

  it("applies the switch to every loaded project regardless of the active filter", async () => {
    const { container } = await mount();
    const toggle = container.querySelector('[data-role="expand-all-projects"]');
    const search = container.querySelector('[data-role="search"]');
    search.value = "main";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);
    expect(projectToggle(container, "/Volumes/gone")).toBeUndefined();
    expect(toggle.checked).toBe(true);

    // Toggling off while filtered collapses both loaded projects, not just the visible one.
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(projectToggle(container, "/Users/demo/project").getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(projectToggle(container, "/Volumes/gone").getAttribute("aria-expanded")).toBe("false");
    expect(toggle.checked).toBe(false);

    // Toggling on while filtered expands both loaded projects too.
    search.value = "main";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(projectToggle(container, "/Users/demo/project").getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(projectToggle(container, "/Volumes/gone").getAttribute("aria-expanded")).toBe("true");
    expect(toggle.checked).toBe(true);

    // The switch state uses all loaded projects, not only the filtered-in project.
    projectToggle(container, "/Volumes/gone").click();
    expect(toggle.checked).toBe(false);
    search.value = "main";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);
    expect(toggle.checked).toBe(false);

    // Filtering to zero visible rows does not change the switch scope or state.
    search.value = "zzz-no-match";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(0);
    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(false);
  });

  it("disables the switch when no projects are loaded", async () => {
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({ projects: [], protectedPaths: [] })),
    });
    const { container } = await mount(transport);
    const toggle = container.querySelector('[data-role="expand-all-projects"]');
    expect(container.querySelector(".sm-empty")).not.toBeNull();
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(false);
  });

  it("shows rename success distinctly, auto-dismisses it, and keeps failures readable", async () => {
    vi.useFakeTimers();
    try {
      const { container } = await mount();
      const feedback = container.querySelector('[data-role="feedback"]');
      clickMenuAction(container, "old", "Rename");
      const input = container.querySelector('[data-role="rename-input"]');
      input.value = "Renamed";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flushMicrotasks();
      expect(feedback.textContent).toContain("Renamed");
      expect(feedback.className).toContain("is-success");
      // A second success replaces the first: the first timer must not clear it.
      clickMenuAction(container, "Renamed", "Rename");
      const input2 = container.querySelector('[data-role="rename-input"]');
      input2.value = "Renamed again";
      input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flushMicrotasks();
      expect(feedback.textContent).toContain("Renamed again");
      vi.advanceTimersByTime(2999);
      expect(feedback.textContent).toContain("Renamed again");
      vi.advanceTimersByTime(2);
      expect(feedback.textContent).toBe("");
      expect(feedback.className).not.toContain("is-success");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a failed rename readable instead of auto-dismissing it", async () => {
    vi.useFakeTimers();
    try {
      const transport = makeTransport({
        sessionManagementRename: vi.fn(async () => {
          throw new Error("protected");
        }),
      });
      const { container } = await mount(transport);
      const feedback = container.querySelector('[data-role="feedback"]');
      clickMenuAction(container, "old", "Rename");
      const input = container.querySelector('[data-role="rename-input"]');
      input.value = "Nope";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await flushMicrotasks();
      expect(feedback.textContent).toContain("protected");
      expect(feedback.className).toContain("is-error");
      vi.advanceTimersByTime(60_000);
      expect(feedback.textContent).toContain("protected");
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs end-to-end load timing segments and payload size on activate", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const now = vi
      .spyOn(performance, "now")
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(111)
      .mockReturnValueOnce(160)
      .mockReturnValueOnce(185)
      .mockReturnValueOnce(230);
    try {
      const payload = catalog();
      const transport = makeTransport({
        sessionManagementCatalog: vi.fn(async () => structuredClone(payload)),
      });
      await mount(transport);
      expect(now).toHaveBeenCalledTimes(5);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        `[SessionMgmt] timing click_to_request_ms=11.0 request_ms=49.0 state_update_ms=25.0 render_ms=45.0 total_ms=130.0 payload_chars=${JSON.stringify(payload).length}`,
      );
    } finally {
      info.mockRestore();
      now.mockRestore();
    }
  });
});
