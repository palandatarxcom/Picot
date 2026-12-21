// ABOUTME: Tests for the WorkspaceFocusSidebar task-workbench renderer.
// ABOUTME: Covers back/new-task/select/delete, full default expansion, and toggle.
import { JSDOM } from "jsdom";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { initI18n } from "../i18n.js";
import { buildSessionItem } from "./build-session-item.js";
import { SessionSidebar } from "./index.js";
import { WorkspaceFocusSidebar } from "./workspace-focus-sidebar.js";

function setupDom() {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost:3001" });
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = dom.window.CSS;
}

function fakeBuilder() {
  return vi.fn((opts) => {
    const item = document.createElement("div");
    item.className = "session-item";
    item.dataset.filePath = opts.session.filePath;
    if (opts.isActive) item.classList.add("active");
    item.addEventListener("click", () => opts.onSelect?.(opts.session, opts.project));
    if (opts.showDeleteButton) {
      const del = document.createElement("button");
      del.className = "session-delete-btn";
      del.addEventListener("click", () => opts.onDelete?.(opts.session.filePath));
      item.appendChild(del);
    }
    return item;
  });
}

beforeEach(async () => {
  setupDom();
  global.fetch = vi.fn(async (url) => {
    if (String(url).includes("/locales/en.json")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          workspace: { back: "Back", newTask: "New Task", showMore: "Show more" },
          sidebar: {
            emptySession: "Empty",
            showLess: "Show less",
            pinSession: "Pin session",
            rename: "Rename",
            renameSessionAriaLabel: "Rename session",
            deleteSession: "Delete session",
            pinned: "Pinned",
            projects: "Projects",
            workspaceActions: "Workspace actions",
            newChat: "New chat",
            justNow: "Just now",
            minutesAgo: "{minutes}m ago",
            hoursAgo: "{hours}h ago",
            yesterday: "Yesterday",
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  await initI18n();
});

function makeSessions(n) {
  return Array.from({ length: n }, (_, i) => ({ filePath: `/s/${i}.jsonl`, name: `S${i}` }));
}

function makeSidebar(overrides = {}) {
  const sessions = overrides.sessions ?? makeSessions(2);
  return new WorkspaceFocusSidebar(document.getElementById("root"), {
    project: { path: "/work/alpha", sessions, ...overrides.project },
    activeSessionFile: overrides.activeSessionFile,
    buildSessionItem: overrides.buildSessionItem || fakeBuilder(),
    onBack: overrides.onBack,
    onNewTask: overrides.onNewTask,
    onSessionSelect: overrides.onSessionSelect,
    onDelete: overrides.onDelete,
    onRename: overrides.onRename,
    createIcon: overrides.createIcon,
  });
}

describe("WorkspaceFocusSidebar", () => {
  test("back button fires onBack", () => {
    const onBack = vi.fn();
    const sidebar = makeSidebar({ onBack });
    sidebar.render();
    sidebar.container.querySelector(".focus-back-btn").click();
    expect(onBack).toHaveBeenCalled();
  });

  test("workspace info card shows folder, path, and count without pin", () => {
    const sidebar = makeSidebar({ sessions: makeSessions(3) });
    sidebar.cardInfo = { folder: "alpha", path: "/work/alpha", count: 3 };
    sidebar.render();
    const card = sidebar.container.querySelector(".workspace-focus-card");
    expect(card).toBeTruthy();
    expect(card.querySelector(".wqi-folder-name").textContent).toBe("alpha");
    expect(card.querySelector(".wqi-path").textContent).toBe("/work/alpha");
    expect(card.querySelector(".wqi-count").textContent).toBe("3");
    expect(card.querySelector(".wqi-pin-btn")).toBeNull();
  });

  test("workspace info card shows git repository when provided", () => {
    const sidebar = makeSidebar({ sessions: makeSessions(2) });
    sidebar.cardInfo = {
      folder: "alpha",
      path: "/work/alpha",
      count: 2,
      repository: "origin/repo",
    };
    sidebar.render();
    const card = sidebar.container.querySelector(".workspace-focus-card");
    const gitRegion = card.querySelector(".wqi-git-region");
    expect(gitRegion).toBeTruthy();
    expect(gitRegion.querySelector(".wqi-repo-row")).toBeTruthy();
    expect(gitRegion.querySelector(".wqi-repo-icon svg")).toBeTruthy();
    expect(gitRegion.querySelector(".wqi-repo").textContent).toBe("origin/repo");
  });

  test("workspace info card omits repo row when no repository", () => {
    const sidebar = makeSidebar({ sessions: makeSessions(1) });
    sidebar.cardInfo = { folder: "alpha", path: "/work/alpha", count: 1 };
    sidebar.render();
    expect(sidebar.container.querySelector(".wqi-repo-row")).toBeNull();
  });

  test("New Task button fires onNewTask with the project", () => {
    const onNewTask = vi.fn();
    const sidebar = makeSidebar({ onNewTask });
    sidebar.render();
    sidebar.container.querySelector(".focus-new-task-btn").click();
    expect(onNewTask).toHaveBeenCalled();
  });

  test("session click fires onSessionSelect", () => {
    const onSessionSelect = vi.fn();
    const sessions = makeSessions(2);
    const sidebar = makeSidebar({ onSessionSelect, sessions });
    sidebar.render();
    sidebar.container.querySelector(".session-item").click();
    expect(onSessionSelect).toHaveBeenCalledWith(sessions[0], expect.anything());
  });

  test("rows are read-only (no pin) but expose delete", () => {
    const builder = fakeBuilder();
    const sidebar = makeSidebar({ sessions: makeSessions(1), activeSessionFile: "/s/0.jsonl" });
    sidebar.buildSessionItem = builder;
    sidebar.render();
    const opts = builder.mock.calls[0][0];
    expect(opts.showPinButton).toBe(false);
    expect(opts.showDeleteButton).toBe(true);
    expect(opts.isActive).toBe(true);
  });

  test("a provisional new-chat row highlights before active catches up", () => {
    // "New task" inserts a provisional row whose runtime identity (session
    // id) is not yet the active file; it must highlight exactly like the
    // normal sidebar until selection-based retirement removes it.
    // The real flow boots a fresh page for the new session: active is still
    // unset while the provisional row must already highlight.
    const sidebar = makeSidebar({
      sessions: [
        { filePath: "/s/current.jsonl", name: "Current" },
        { filePath: "native-session-new", name: "New chat", provisional: true },
      ],
      activeSessionFile: null,
    });
    sidebar.render();
    expect(
      sidebar.container
        .querySelector('[data-file-path="native-session-new"]')
        .classList.contains("active"),
    ).toBe(true);
    expect(
      sidebar.container
        .querySelector('[data-file-path="/s/current.jsonl"]')
        .classList.contains("active"),
    ).toBe(false);
  });

  test("renders a session timestamp like the normal sidebar", () => {
    const sidebar = makeSidebar({ sessions: makeSessions(1) });
    sidebar.buildSessionItem = buildSessionItem;
    sidebar.project.sessions[0].timestamp = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    sidebar.render();
    const time = sidebar.container.querySelector(".session-time");
    expect(time).toBeTruthy();
    expect(time.textContent).not.toBe("");
  });

  test("renders worker branches with aligned prefixes", () => {
    const parent = {
      filePath: "/sessions/parent.jsonl",
      name: "extension 的参数设置",
      timestamp: "2026-01-01T00:00:00.000Z",
    };
    const children = [
      "[worker] Implement questionnaire renderer",
      "[worker] Implement widget mirror registry",
      "[codebase-analyzer] Map widget and questionnaire code",
      "[explore] Trace UI event flows",
      "[worker] Hunk review comment fixes",
    ].map((name, index) => ({
      filePath: `/sessions/child-${index}.jsonl`,
      name,
      parentSession: parent.filePath,
      timestamp: `2026-01-0${index + 2}T00:00:00.000Z`,
    }));
    const sidebar = makeSidebar({
      sessions: [parent, ...children],
      buildSessionItem,
    });

    sidebar.render();

    const rows = [...sidebar.container.querySelectorAll(".focus-session-list .session-item")];
    expect(rows).toHaveLength(children.length + 1);
    expect(rows[0].querySelector(".session-title").textContent).toBe(parent.name);
    expect(
      rows.slice(1).map((row) => row.querySelector(".session-tree-prefix").textContent),
    ).toEqual(["   ├─ ", "   ├─ ", "   ├─ ", "   ├─ ", "   └─ "]);
    expect(
      rows
        .slice(1)
        .every(
          (row) =>
            row.querySelector(".session-title-row > .session-tree-prefix") &&
            !row.querySelector(":scope > .session-tree-prefix"),
        ),
    ).toBe(true);
  });

  test("focus rows forward rename actions with the target session", () => {
    const onRename = vi.fn();
    const sidebar = makeSidebar({ onRename, sessions: makeSessions(1) });
    sidebar.render();

    const opts = sidebar.buildSessionItem.mock.calls[0][0];
    expect(opts.onRename).toBeTypeOf("function");
    opts.onRename("/s/0.jsonl", makeSessions(1)[0]);
    expect(onRename).toHaveBeenCalledWith(
      "/s/0.jsonl",
      expect.objectContaining({ filePath: "/s/0.jsonl" }),
      undefined,
    );
  });

  test("focus rename uses the normal sidebar rename path and updates the row", async () => {
    const session = { filePath: "/sessions/0.jsonl", name: "", firstMessage: "Original" };
    const project = { path: "/work/alpha", sessions: [session] };
    const requests = [];
    global.fetch = vi.fn(async (url, options = {}) => {
      requests.push({ url: String(url), options });
      if (String(url) === "/api/sessions/rename") return { ok: true, status: 200 };
      if (String(url) === "/api/sessions")
        return { ok: true, json: async () => ({ projects: [] }) };
      if (String(url) === "/api/instances")
        return { ok: true, json: async () => ({ instances: [] }) };
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const sessionRename = vi.fn(async () => ({}));
    const normalSidebar = new SessionSidebar(document.getElementById("root"), vi.fn(), vi.fn(), {
      transport: { sessionRename },
    });
    normalSidebar.projects = [project];
    normalSidebar.loadSessions = vi.fn(async () => normalSidebar.projects);
    const focusSidebar = new WorkspaceFocusSidebar(document.getElementById("root"), {
      project,
      buildSessionItem,
      onRename: (filePath, targetSession, item) =>
        normalSidebar.renameSession(filePath, targetSession, item),
    });
    focusSidebar.render();

    const item = document.querySelector('.session-item[data-file-path="/sessions/0.jsonl"]');
    const renameButton = item.querySelector(".session-rename-btn");
    const actionSlot = item.querySelector(".session-action-slot");
    expect(renameButton).toBeTruthy();
    expect(renameButton.querySelector("svg")).toBeTruthy();
    expect(actionSlot.lastElementChild).toBe(renameButton.nextElementSibling);
    renameButton.click();
    const input = item.querySelector(".session-rename-input");
    input.value = "Focus renamed";
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await vi.waitFor(() => expect(sessionRename).toHaveBeenCalledTimes(1));
    expect(sessionRename).toHaveBeenCalledWith("/sessions/0.jsonl", "Focus renamed");
    expect(normalSidebar.projects[0].sessions[0].name).toBe("Focus renamed");
    expect(item.dataset.name).toBe("focus renamed");
    expect(item.querySelector(".session-title").textContent).toBe("Focus renamed");
  });

  test("renders rename and delete controls in one non-overlapping action slot", () => {
    const sidebar = makeSidebar({ sessions: makeSessions(1), buildSessionItem });
    sidebar.render();
    const item = sidebar.container.querySelector(".session-item");
    const actionSlot = item.querySelector(".session-action-slot");
    const rename = actionSlot.querySelector(".session-rename-btn");
    const del = actionSlot.querySelector(".session-delete-btn");

    expect(rename).toBeTruthy();
    expect(del).toBeTruthy();
    expect(rename.parentElement).toBe(actionSlot);
    expect(del.parentElement).toBe(actionSlot);
    expect(actionSlot.children).toContain(rename);
    expect(actionSlot.children).toContain(del);
  });

  test("delete button fires onDelete with the filePath", () => {
    const onDelete = vi.fn();
    const sidebar = makeSidebar({ sessions: makeSessions(1), onDelete });
    sidebar.render();
    sidebar.container.querySelector(".session-delete-btn").click();
    expect(onDelete).toHaveBeenCalledWith("/s/0.jsonl");
  });

  test("fully expands by default and supports collapse/expand toggle", () => {
    const sidebar = makeSidebar({ sessions: makeSessions(6) });
    sidebar.render();
    // Default: all 6 visible.
    expect(sidebar.container.querySelectorAll(".session-item")).toHaveLength(6);
    // Collapse toggle is present because total > initial limit (5).
    const less = sidebar.container.querySelector(".focus-sessions-toggle-less");
    expect(less).toBeTruthy();
    less.click();
    expect(sidebar.container.querySelectorAll(".session-item")).toHaveLength(5);
    // After collapse, "Show more" reappears.
    const more = sidebar.container.querySelector(
      ".focus-sessions-toggle:not(.focus-sessions-toggle-less)",
    );
    expect(more).toBeTruthy();
  });

  test("renders all sessions without legacy filtering", () => {
    const sessions = [
      { filePath: "/s/free.jsonl", name: "Free" },
      { filePath: "/s/former.jsonl", name: "Formerly hidden" },
    ];
    const sidebar = makeSidebar({ sessions });
    sidebar.render();
    const items = sidebar.container.querySelectorAll(".session-item");
    expect(items).toHaveLength(2);
    expect(items[1].dataset.filePath).toBe("/s/former.jsonl");
  });
});

describe("Focus row projection", () => {
  test("Focus rows receive the same read-only projection and re-render when its state changes", async () => {
    let projection = { open: true, current: true, state: "idle", canClose: true };
    const builder = vi.fn((opts) => {
      const item = document.createElement("div");
      item.className = "session-item";
      item.dataset.filePath = opts.session.filePath;
      item.dataset.state = opts.rowProjection?.state ?? "none";
      if (opts.rowProjection?.open) item.classList.add("session-open");
      return item;
    });
    const sidebar = new WorkbenchFocusSidebar();
    sidebar.project = { path: "/work/alpha", sessions: makeSessions(1) };
    sidebar.buildSessionItem = builder;
    sidebar.rowProjectionFor = () => projection;
    sidebar.render();
    expect(builder).toHaveBeenCalledTimes(1);
    expect(builder.mock.calls[0][0].rowProjection).toEqual(projection);
    const firstRow = sidebar.container.querySelector(".session-item");
    expect(firstRow.classList.contains("session-open")).toBe(true);
    expect(firstRow.dataset.state).toBe("idle");

    // Same projection: signature unchanged, row reused (no rebuild).
    sidebar.render();
    expect(builder).toHaveBeenCalledTimes(1);
    expect(sidebar.container.querySelector(".session-item")).toBe(firstRow);

    // State change: signature includes the projection, so the row updates.
    projection = { open: true, current: true, state: "working", canClose: true };
    sidebar.render();
    expect(builder).toHaveBeenCalledTimes(2);
    expect(sidebar.container.querySelector(".session-item").dataset.state).toBe("working");
  });
});

function WorkbenchFocusSidebar() {
  return new WorkspaceFocusSidebar(document.getElementById("root"), {
    project: { path: "/work/alpha", sessions: [] },
    buildSessionItem: () => document.createElement("div"),
  });
}

test("Focus rows carry the shared projection and forward the shared context-menu handler", () => {
  const onContextMenu = vi.fn();
  const sidebar = new WorkspaceFocusSidebar(document.getElementById("root"), {
    project: { path: "/work/alpha", sessions: makeSessions(1) },
    buildSessionItem,
    rowProjectionFor: () => ({ open: true, current: true, state: "unread", canClose: true }),
    onContextMenu,
  });
  sidebar.render();
  const item = sidebar.container.querySelector('.session-item[data-file-path="/s/0.jsonl"]');
  expect(item).not.toBeNull();
  expect(item.classList.contains("session-open")).toBe(true);
  expect(item.dataset.state).toBe("unread");
  item.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  expect(onContextMenu).toHaveBeenCalledWith(
    expect.anything(),
    item,
    expect.objectContaining({ filePath: "/s/0.jsonl" }),
  );
});
