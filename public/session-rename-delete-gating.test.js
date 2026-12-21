// ABOUTME: Regression tests for gating rename on active or busy sessions.
// ABOUTME: Rename is gated by active/streaming only; covers in-place toggling,
// entry guards and keyed-row reuse.
import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("./i18n.js", () => ({
  t: (key) => key,
  onLocaleChange: () => () => {},
}));

import { JSDOM } from "jsdom";
import { buildSessionItem } from "./sidebar/build-session-item.js";
import { SessionSidebar } from "./sidebar/index.js";

const transport = {
  available: true,
  capabilities: { native: true },
  sessionRename: vi.fn(async () => ({ ok: true })),
  runtimeInstances: vi.fn(async () => ({ instances: [] })),
  listWorkspaces: vi.fn(async () => ({ workspaces: [], removed: [] })),
};

beforeEach(() => {
  const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "http://localhost:3001" });
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.CSS = dom.window.CSS;
  globalThis.localStorage = dom.window.localStorage;
  transport.sessionRename.mockClear();
  transport.runtimeInstances.mockClear();
});

function makeSidebar() {
  const root = document.getElementById("root");
  return new SessionSidebar(root, vi.fn(), vi.fn(), { transport });
}

function rowFor(sidebar, overrides = {}) {
  return sidebar.buildSessionItem(
    { filePath: "/sessions/a.jsonl", name: "Some name", ...overrides.session },
    { path: "/w" },
  );
}

function renderedRow(sidebar, filePath) {
  return sidebar.container.querySelector(`.session-item[data-file-path="${filePath}"]`);
}

/** One expanded workspace with two idle sessions, rendered by the real render(). */
function sessionsWorkspace() {
  return {
    workspaceId: "ws-1",
    path: "/w",
    folderName: "w",
    sessions: [
      { filePath: "/sessions/a.jsonl", name: "A", mtime: "2026-01-01T00:00:00.000Z" },
      { filePath: "/sessions/b.jsonl", name: "B", mtime: "2026-01-02T00:00:00.000Z" },
    ],
    sessionCount: 2,
  };
}

function visibleButtons(item) {
  const rename = item.querySelector(".session-rename-btn");
  return {
    renameExists: Boolean(rename),
    renameHidden: rename?.classList.contains("action-hidden") ?? null,
    renameDisabled: rename?.disabled ?? null,
  };
}

describe("rename gating on blocked sessions", () => {
  test("active session renders its rename control hidden in place", () => {
    const sidebar = makeSidebar();
    sidebar.activeSessionFile = "/sessions/a.jsonl";
    const item = rowFor(sidebar);
    expect(visibleButtons(item)).toEqual({
      renameExists: true,
      renameHidden: true,
      renameDisabled: true,
    });
  });

  test("idle non-active session shows an enabled rename control", () => {
    const sidebar = makeSidebar();
    sidebar.activeSessionFile = "/sessions/other.jsonl";
    const state = visibleButtons(rowFor(sidebar));
    expect(state.renameHidden).toBe(false);
    expect(state.renameDisabled).toBe(false);
  });

  test("streaming still gates rename", () => {
    const sidebar = makeSidebar();
    sidebar.activeSessionFile = "/sessions/other.jsonl";
    sidebar.streamingFiles.add("/sessions/a.jsonl");
    expect(visibleButtons(rowFor(sidebar)).renameHidden).toBe(true);
  });

  test("raw node builder honors an explicit blocked reason (Focus path)", () => {
    const item = buildSessionItem({
      session: { filePath: "/sessions/a.jsonl" },
      renameBlockedReason: "busy-rename",
      onRename: (_filePath, _session, node) => node,
    });
    expect(item.querySelector(".session-rename-btn").classList.contains("action-hidden")).toBe(
      true,
    );
  });

  test("context menu does not open for blocked sessions", () => {
    const sidebar = makeSidebar();
    sidebar.activeSessionFile = "/sessions/a.jsonl";
    const item = rowFor(sidebar);
    sidebar.showSessionContextMenu(null, item, {
      filePath: "/sessions/a.jsonl",
      name: "n",
    });
    expect(document.querySelector(".sidebar-context-menu")).toBeNull();
  });
});

// 2026-10-09 rename-gating tightening: rename is blocked only while the
// session is the active one or has a running turn. An idle session with a
// background runtime stays renameable.
describe("rename gating: active or streaming only", () => {
  test("R1: switching away releases the previously active session for rename", () => {
    const sidebar = makeSidebar();
    sidebar.projects = [sessionsWorkspace()];
    sidebar.expandedWorkspaces.add("ws-1");

    sidebar.setActive("/sessions/a.jsonl");
    expect(sidebar.renameBlockedReason("/sessions/a.jsonl")).toBe("sidebar.renameDisabledActive");
    expect(visibleButtons(renderedRow(sidebar, "/sessions/a.jsonl")).renameHidden).toBe(true);

    sidebar.setActive("/sessions/b.jsonl");

    expect(sidebar.renameBlockedReason("/sessions/a.jsonl")).toBeNull();
    const state = visibleButtons(renderedRow(sidebar, "/sessions/a.jsonl"));
    expect(state.renameHidden).toBe(false);
    expect(state.renameDisabled).toBe(false);
  });

  test("R2: an idle live session keeps rename available", () => {
    const sidebar = makeSidebar();
    sidebar.activeSessionFile = "/sessions/other.jsonl";
    sidebar.liveInstancesSnapshot = [{ sessionFile: "/sessions/a.jsonl" }];

    expect(sidebar.renameBlockedReason("/sessions/a.jsonl")).toBeNull();
    const state = visibleButtons(rowFor(sidebar));
    expect(state.renameHidden).toBe(false);
    expect(state.renameDisabled).toBe(false);
  });

  test("R3: a streaming session still blocks rename", () => {
    const sidebar = makeSidebar();
    sidebar.activeSessionFile = "/sessions/other.jsonl";
    sidebar.streamingFiles.add("/sessions/a.jsonl");

    expect(sidebar.renameBlockedReason("/sessions/a.jsonl")).toBe(
      "sidebar.renameDisabledStreaming",
    );
    const state = visibleButtons(rowFor(sidebar));
    expect(state.renameHidden).toBe(true);
    expect(state.renameDisabled).toBe(true);
  });

  test("R4: the active session still blocks rename, and active wins over streaming", () => {
    const sidebar = makeSidebar();
    sidebar.setActive("/sessions/a.jsonl");

    expect(sidebar.renameBlockedReason("/sessions/a.jsonl")).toBe("sidebar.renameDisabledActive");
    expect(visibleButtons(rowFor(sidebar)).renameHidden).toBe(true);

    sidebar.streamingFiles.add("/sessions/a.jsonl");
    expect(sidebar.renameBlockedReason("/sessions/a.jsonl")).toBe("sidebar.renameDisabledActive");
  });

  test("R5: a refresh reporting a live instance leaves the cached row renameable", () => {
    const sidebar = makeSidebar();
    sidebar.projects = [sessionsWorkspace()];
    sidebar.expandedWorkspaces.add("ws-1");
    sidebar.liveInstancesSnapshot = [{ sessionFile: "/sessions/a.jsonl" }];

    sidebar.render();
    expect(visibleButtons(renderedRow(sidebar, "/sessions/a.jsonl")).renameHidden).toBe(false);

    // Repeated refreshes reuse the keyed workspace row: its action state must
    // follow the current gate instead of a stale snapshot decision.
    sidebar.render();
    expect(visibleButtons(renderedRow(sidebar, "/sessions/a.jsonl")).renameHidden).toBe(false);
  });
});

describe("state flips update rendered rows in place", () => {
  test("idle → streaming → idle toggles rename visibility without rebuild", () => {
    const sidebar = makeSidebar();
    const item = rowFor(sidebar);
    sidebar.container.appendChild(item);
    sidebar.rebuildStatusIndex();

    sidebar.setStreaming("/sessions/a.jsonl", true);
    expect(visibleButtons(item).renameHidden).toBe(true);

    sidebar.setStreaming("/sessions/a.jsonl", false);
    expect(visibleButtons(item).renameHidden).toBe(false);
  });

  test("a live-instance snapshot does not gate rename", async () => {
    const sidebar = makeSidebar();
    transport.runtimeInstances.mockResolvedValueOnce({
      instances: [{ sessionFile: "/sessions/a.jsonl" }],
    });
    await sidebar.fetchLiveInstances();
    const state = visibleButtons(rowFor(sidebar));
    expect(state.renameHidden).toBe(false);
  });
});

describe("entry guards re-check the gate", () => {
  test("startRename refuses a blocked session", () => {
    const sidebar = makeSidebar();
    sidebar.activeSessionFile = "/sessions/a.jsonl";
    const item = rowFor(sidebar);
    sidebar.container.appendChild(item);
    sidebar.startRename(item, { filePath: "/sessions/a.jsonl", name: "n" });
    expect(item.querySelector(".session-rename-input")).toBeNull();
  });
});
