// ABOUTME: Tests for the classic session row hover close control.
// ABOUTME: Covers eligibility gating, cache invalidation and the hover CSS swap.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../i18n.js", () => ({
  t: (key) => key,
  onLocaleChange: () => () => {},
}));

import { JSDOM } from "jsdom";
import { SessionSidebar } from "./index.js";

beforeEach(() => {
  const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "http://localhost:3001" });
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.CSS = dom.window.CSS;
  globalThis.localStorage = dom.window.localStorage;
});

function makeSidebar() {
  const root = document.getElementById("root");
  const transport = {
    available: true,
    capabilities: { native: true, management: true },
    runtimeInstances: vi.fn(async () => ({ instances: [] })),
    listWorkspaces: vi.fn(async () => ({ workspaces: [], removed: [] })),
  };
  const onSelect = vi.fn();
  const onCloseSession = vi.fn();
  const sidebar = new SessionSidebar(root, onSelect, vi.fn(), { transport, onCloseSession });
  return { sidebar, onCloseSession, onSelect };
}

function workspace() {
  return {
    workspaceId: "ws-1",
    path: "/w",
    folderName: "w",
    source: "registry",
    sessions: [
      { filePath: "/sessions/a.jsonl", name: "A", mtime: 2 },
      { filePath: "/sessions/b.jsonl", name: "B", mtime: 1 },
    ],
    sessionCount: 2,
  };
}

describe("classic row close control eligibility", () => {
  test("an open row with exact-stop capability paints the close button and invokes the shell chain", () => {
    const { sidebar, onCloseSession, onSelect } = makeSidebar();
    const project = workspace();
    sidebar.projects = [project];
    sidebar.setSessionRowProjection((session) => ({
      open: session.filePath === "/sessions/a.jsonl",
      current: false,
      state: "idle",
    }));
    sidebar.canCloseSession = () => true;
    sidebar.setWorkspaceExpanded(project, true);
    sidebar.render();

    const openRow = sidebar.container.querySelector(
      '.session-item[data-file-path="/sessions/a.jsonl"]',
    );
    const closedRow = sidebar.container.querySelector(
      '.session-item[data-file-path="/sessions/b.jsonl"]',
    );
    expect(openRow.querySelector(".session-close-btn")).not.toBeNull();
    expect(closedRow.querySelector(".session-close-btn")).toBeNull();

    openRow.querySelector(".session-close-btn").click();
    expect(onCloseSession).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: "/sessions/a.jsonl" }),
      expect.objectContaining({ workspaceId: "ws-1" }),
    );
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("a remote shell without exact-stop capability gets no close button", () => {
    const { sidebar } = makeSidebar();
    const project = workspace();
    sidebar.projects = [project];
    sidebar.setSessionRowProjection(() => ({ open: true, current: false, state: "idle" }));
    sidebar.canCloseSession = () => false;
    sidebar.setWorkspaceExpanded(project, true);
    sidebar.render();

    const row = sidebar.container.querySelector(
      '.session-item[data-file-path="/sessions/a.jsonl"]',
    );
    expect(row.querySelector(".session-close-btn")).toBeNull();
  });

  test("the row cache signature tracks close eligibility", () => {
    const { sidebar } = makeSidebar();
    const project = workspace();
    sidebar.projects = [project];
    sidebar.setSessionRowProjection(() => ({ open: true, current: false, state: "idle" }));
    let canClose = false;
    sidebar.canCloseSession = () => canClose;
    sidebar.setWorkspaceExpanded(project, true);
    sidebar.render();
    const row = () =>
      sidebar.container.querySelector('.session-item[data-file-path="/sessions/a.jsonl"]');
    expect(row().querySelector(".session-close-btn")).toBeNull();

    canClose = true;
    sidebar.render();
    expect(row().querySelector(".session-close-btn")).not.toBeNull();
  });

  test("the hover state swaps the status light for the close control", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    expect(css).toMatch(
      /\.session-item:has\(\.session-close-btn\):hover\s+\.session-status[^{]*\{[^}]*opacity:\s*0/,
    );
    expect(css).toMatch(/\.session-item:hover\s+\.session-close-btn[^{]*\{[^}]*opacity:\s*1/);
  });
});
