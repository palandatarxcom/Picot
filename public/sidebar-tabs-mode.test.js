// ABOUTME: Pins the tabbed sidebar contract: project rows only, no session rows,
// ABOUTME: and no per-project history preload (that belongs to the Open dialog).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";
import { SessionSidebar } from "./sidebar/index.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));

function project(overrides = {}) {
  return {
    path: "/work/alpha",
    workspaceId: "ws-alpha",
    dirName: "--work-alpha--",
    source: "registry",
    expanded: false,
    sessions: [{ filePath: "/sessions/a.jsonl", name: "Alpha session" }],
    ...overrides,
  };
}

function setup(options = {}) {
  const dom = new JSDOM('<div id="sessions"></div>', { url: "http://localhost:3001" });
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.localStorage = dom.window.localStorage;
  const container = dom.window.document.getElementById("sessions");
  const transport = {
    available: true,
    capabilities: { native: true, management: true },
    listWorkspaces: vi.fn(async () => ({ workspaces: [], removed: [] })),
    runtimeInstances: vi.fn(async () => ({ instances: [] })),
    workspaceSessions: vi.fn(async () => ({ sessions: [], sessionCount: 0, dirName: "b" })),
  };
  const sidebar = new SessionSidebar(container, vi.fn(), vi.fn(), { transport, ...options });
  sidebar.projects = [project()];
  return { dom, container, sidebar, transport };
}

beforeEach(async () => {
  global.fetch = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => enMessages,
  }));
  globalThis.requestAnimationFrame = (callback) => callback();
  // Real strings, not key names: these tests assert the copy the user reads.
  await initI18n("en");
});

describe("tabbed sidebar mode", () => {
  test("renders the project row without any session rows", () => {
    const { sidebar, container } = setup({ tabsMode: true });
    sidebar.render();
    expect(container.querySelectorAll(".session-item")).toHaveLength(0);
    expect(container.textContent).toContain("alpha");
  });

  test("does not preload per-project history", async () => {
    const { sidebar, transport } = setup({ tabsMode: true });
    await sidebar.ensureWorkspaceSessions(sidebar.projects[0], { force: true });
    expect(transport.workspaceSessions).not.toHaveBeenCalled();
  });

  test("setTabsMode after construction re-renders into the same contract", () => {
    const { sidebar, container } = setup();
    expect(sidebar.tabsMode).toBe(false);
    sidebar.setTabsMode(true);
    sidebar.render();
    expect(container.querySelectorAll(".session-item")).toHaveLength(0);
  });

  test("classic mode still renders session rows (no regression)", () => {
    const { sidebar, container } = setup();
    sidebar.render();
    expect(container.querySelectorAll(".session-item").length).toBeGreaterThan(0);
  });

  test("the tabbed shell hides the sidebar search box by CSS contract", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    expect(css).toMatch(
      /body\.chat-interface-tabs\s+\.sidebar-search-wrap\s*\{\s*display:\s*none;/,
    );
  });
});

describe("mode changes and pinned rows", () => {
  test("switching to tabs after a classic render drops the cached session rows", () => {
    const { sidebar, container } = setup();
    sidebar.setWorkspaceExpanded(sidebar.projects[0], true);
    sidebar.render();
    expect(container.querySelectorAll(".session-item").length).toBeGreaterThan(0);

    sidebar.setTabsMode(true);
    sidebar.render();
    expect(container.querySelectorAll(".session-item")).toHaveLength(0);
  });

  test("a pinned project keeps its project row in tabs mode, only its sessions hide", () => {
    const { sidebar, container } = setup({ tabsMode: true });
    sidebar.projects = [{ ...project(), pinned: true }];
    sidebar._registryPins = [{ id: "ws-alpha", path: "/work/alpha" }];
    sidebar.setWorkspaceExpanded(sidebar.projects[0], true);
    sidebar.render();
    expect(container.textContent).toContain("alpha");
    expect(container.querySelectorAll(".session-item")).toHaveLength(0);
  });
});

describe("entering another project (F8)", () => {
  test("a project header entry asks for that project's tab set, without spawning", () => {
    const onTabProjectEnter = vi.fn();
    const { sidebar } = setup({ tabsMode: true, onTabProjectEnter });
    sidebar.enterTabProject(sidebar.projects[0]);
    expect(onTabProjectEnter).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-alpha", path: "/work/alpha" }),
    );
  });

  test("classic mode does not treat opening a row as entering a tab project", () => {
    const onTabProjectEnter = vi.fn();
    const { sidebar } = setup({ onTabProjectEnter });
    sidebar.enterTabProject(sidebar.projects[0]);
    expect(onTabProjectEnter).not.toHaveBeenCalled();
  });
});

describe("the real project header is the project entry (R4)", () => {
  test("clicking a project header in tabs mode enters that project", () => {
    const onTabProjectEnter = vi.fn();
    const { sidebar, container } = setup({ tabsMode: true, onTabProjectEnter });
    sidebar.render();
    const header = container.querySelector(".workspace-header");
    expect(header).not.toBeNull();
    header.click();
    expect(onTabProjectEnter).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-alpha" }),
    );
  });

  test("classic mode header clicks still only toggle", () => {
    const onTabProjectEnter = vi.fn();
    const { sidebar, container } = setup({ onTabProjectEnter });
    sidebar.render();
    container.querySelector(".workspace-header").click();
    expect(onTabProjectEnter).not.toHaveBeenCalled();
  });
});

describe("tabs mode project entry is one click, every time (A→B→A)", () => {
  test("revisiting an already-entered project enters it again", () => {
    const onTabProjectEnter = vi.fn();
    const { sidebar, container } = setup({ tabsMode: true, onTabProjectEnter });
    sidebar.projects = [
      project({ path: "/work/alpha", workspaceId: "ws-alpha" }),
      project({ path: "/work/beta", workspaceId: "ws-beta", dirName: "--work-beta--" }),
    ];
    sidebar.render();
    const headers = [...container.querySelectorAll(".workspace-header")];
    expect(headers).toHaveLength(2);

    // A → B → A: each click must be an entry, including the return visit.
    headers[0].click();
    headers[1].click();
    headers[0].click();

    const entered = onTabProjectEnter.mock.calls.map(([workspace]) => workspace.workspaceId);
    expect(entered).toEqual(["ws-alpha", "ws-beta", "ws-alpha"]);
  });
});

describe("tabs mode project rows carry real project facts (A3)", () => {
  function twoProjects(options = {}) {
    const result = setup({ tabsMode: true, ...options });
    result.sidebar.projects = [
      project({ path: "/work/alpha", workspaceId: "ws-alpha" }),
      project({
        path: "/work/beta",
        workspaceId: "ws-beta",
        dirName: "--work-beta--",
        sessions: [],
      }),
    ];
    return result;
  }

  test("every project shows its directory under the name", () => {
    const { container, sidebar } = twoProjects();
    sidebar.render();
    const paths = [...container.querySelectorAll(".workspace-path")].map(
      (node) => node.textContent,
    );
    expect(paths).toHaveLength(2);
    expect(paths[0]).toContain("work");
    expect(paths[1]).toContain("work");
  });

  test("the count is the project's unclosed tab total, restored tabs included", () => {
    const { container, sidebar } = twoProjects();
    sidebar.setTabsProjectMeta({ counts: { "ws-alpha": 3, "ws-beta": 0 } });
    // alpha's registry history still lists one session: it must not be counted.
    expect(container.querySelectorAll(".session-item")).toHaveLength(0);
    const counts = [...container.querySelectorAll(".workspace-count")].map(
      (node) => node.textContent,
    );
    expect(counts).toEqual(["3", "0"]);
  });

  test("the current project is highlighted and shows real Git information", () => {
    const { container, sidebar } = twoProjects({
      isCurrentWorkspace: (item) => item.workspaceId === "ws-alpha",
    });
    sidebar.setTabsProjectMeta({
      counts: { "ws-alpha": 1, "ws-beta": 0 },
      gitLabel: (item) => (item.workspaceId === "ws-alpha" ? "main · 2 changes" : ""),
    });
    const groups = [...container.querySelectorAll(".workspace-group")];
    expect(groups[0].classList.contains("tabs-current")).toBe(true);
    expect(groups[1].classList.contains("tabs-current")).toBe(false);
    expect(groups[0].querySelector(".workspace-git").textContent).toBe("main · 2 changes");
    // No invented Git state for a project whose status was never read.
    expect(groups[1].querySelector(".workspace-git")).toBeNull();
  });

  test("clicking a project enters it without flipping the folder disclosure", () => {
    const onTabProjectEnter = vi.fn();
    const { container, sidebar } = twoProjects({ onTabProjectEnter });
    sidebar.render();
    const header = container.querySelector(".workspace-header");
    // No open tab in this project: the folder reads closed …
    expect(header.classList.contains("collapsed")).toBe(true);
    header.click();
    expect(onTabProjectEnter).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-alpha" }),
    );
    const after = container.querySelector(".workspace-header");
    // … and clicking is an entry, never a fold: the icon and the row stay put.
    expect(after.classList.contains("collapsed")).toBe(true);
    expect(after.getAttribute("aria-expanded")).toBeNull();
    expect(after.querySelector(".folder-open-icon")).not.toBeNull();
    // The row is no longer a disclosure: its history region stays closed.
    expect(container.querySelector(".workspace-sessions").classList.contains("collapsed")).toBe(
      true,
    );
    expect(sidebar.tabsMode).toBe(true);
  });

  test("the folder icon follows the project's open tab count, pinned rows included", () => {
    const { container, sidebar } = twoProjects();
    sidebar.setTabsProjectMeta({ counts: { "ws-alpha": 2, "ws-beta": 0 } });
    const headers = () => [...container.querySelectorAll(".workspace-header")];
    expect(headers()[0].classList.contains("collapsed")).toBe(false);
    expect(headers()[0].querySelector(".folder-open-icon")).not.toBeNull();
    expect(headers()[1].classList.contains("collapsed")).toBe(true);
    expect(headers()[1].querySelector(".folder-closed-icon")).not.toBeNull();
    // Both rows are entry actions either way.
    expect(headers()[1].getAttribute("aria-expanded")).toBeNull();
  });

  test("with the search box gone the toolbar buttons sit against the right edge", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    const rule = css.match(/body\.chat-interface-tabs\s+\.sidebar-actions\s*\{[^}]*\}/)?.[0] ?? "";
    expect(rule).toContain("margin-left: auto");
  });

  test("the tabs toolbar is the same element the classic sidebar uses", () => {
    // Guards the selector above: a markup rename would silently unalign it.
    const html = readFileSync(join(process.cwd(), "public/index.html"), "utf8");
    expect(html).toContain('class="sidebar-actions"');
  });
});

describe("tabbed project row affordances (Dr. Lin 2026-11-30)", () => {
  function twoProjects(options = {}) {
    const result = setup({ tabsMode: true, ...options });
    result.sidebar.projects = [
      project({ path: "/work/alpha", workspaceId: "ws-alpha" }),
      project({ path: "/work/beta", workspaceId: "ws-beta", dirName: "--work-beta--" }),
    ];
    return result;
  }

  test("the new-session button names the session and reads the project path", () => {
    const { container, sidebar } = twoProjects();
    sidebar.render();
    const button = container.querySelector(".workspace-new-chat-btn");
    expect(button.title).toBe("New session in alpha");
    expect(button.getAttribute("aria-label")).toBe("New session in alpha");
  });

  test("classic mode keeps the new-chat wording", () => {
    const { container, sidebar } = setup();
    sidebar.render();
    const button = container.querySelector(".workspace-new-chat-btn");
    expect(button.title).toBe("New chat in alpha");
  });

  test("hovering a project names it and shows its full directory", () => {
    const { container, sidebar } = twoProjects();
    sidebar.render();
    const name = container.querySelector(".workspace-name");
    expect(name.title).toBe("alpha\n/work/alpha");
  });

  test("classic rows keep the path-only tooltip", () => {
    const { container, sidebar } = setup();
    sidebar.projects = [project({ path: "/work/alpha", workspaceId: "ws-alpha" })];
    sidebar.render();
    expect(container.querySelector(".workspace-name").title).toBe("/work/alpha");
  });

  test("the project menu offers closing the project and no batch session delete", () => {
    const { sidebar, container } = twoProjects();
    sidebar.projects[0].registryId = "w-alpha";
    sidebar._registryPins = [];
    sidebar.render();
    sidebar.showWorkspaceContextMenu(
      { preventDefault() {}, clientX: 0, clientY: 0 },
      sidebar.projects[0],
    );
    const labels = [...container.ownerDocument.querySelectorAll(".context-menu-item")].map((node) =>
      node.textContent.trim(),
    );
    expect(labels).toContain("Close project");
    expect(labels).not.toContain("Delete all main sessions");
    sidebar.closeContextMenu();
  });

  test("each menu entry appears exactly once (no duplicated remove-from-list)", () => {
    // A second, identical registry block used to be appended after the project
    // close entry, so the user saw "Remove from list" twice in both modes.
    for (const tabsMode of [true, false]) {
      const { sidebar, container } = setup({ tabsMode });
      sidebar.projects = [{ ...project({ path: "/work/alpha", workspaceId: "ws-alpha" }) }];
      sidebar.projects[0].registryId = "w-alpha";
      sidebar._registryPins = [];
      sidebar.render();
      sidebar.showWorkspaceContextMenu(
        { preventDefault() {}, clientX: 0, clientY: 0 },
        sidebar.projects[0],
      );
      const labels = [...container.ownerDocument.querySelectorAll(".context-menu-item")].map(
        (node) => node.textContent.trim(),
      );
      expect(labels.filter((label) => label === "Remove from list")).toHaveLength(1);
      expect(new Set(labels).size).toBe(labels.length);
      sidebar.closeContextMenu();
    }
  });

  test("classic mode keeps the batch session delete and no project close", () => {
    const { sidebar, container } = setup();
    sidebar.projects = [{ ...project({ registryId: "w-alpha" }) }];
    sidebar.render();
    sidebar.showWorkspaceContextMenu(
      { preventDefault() {}, clientX: 0, clientY: 0 },
      sidebar.projects[0],
    );
    const labels = [...container.ownerDocument.querySelectorAll(".context-menu-item")].map((node) =>
      node.textContent.trim(),
    );
    expect(labels).toContain("Delete all main sessions");
    expect(labels).not.toContain("Close project");
    sidebar.closeContextMenu();
  });
});

describe("closing a project (Dr. Lin 2026-11-30)", () => {
  function closeSetup(options = {}) {
    const result = setup({
      tabsMode: true,
      ...options,
    });
    result.transport.projectClose = vi.fn(async () => ({ closed: true }));
    result.sidebar.projects = [{ ...project({ registryId: "w-alpha" }), pinned: false }];
    return result;
  }

  test("cancelling the confirm writes nothing and leaves the row", async () => {
    const onProjectClosed = vi.fn();
    const { sidebar, transport } = closeSetup({ onProjectClosed });
    const closing = sidebar.closeProject(sidebar.projects[0]);
    document.querySelector(".sidebar-confirm-no").click();
    await closing;
    expect(transport.projectClose).not.toHaveBeenCalled();
    expect(onProjectClosed).not.toHaveBeenCalled();
  });

  test("confirming closes the project and hands the window back to the shell", async () => {
    const onProjectClosed = vi.fn();
    const { sidebar, transport } = closeSetup({ onProjectClosed });
    const closing = sidebar.closeProject(sidebar.projects[0]);
    document.querySelector(".sidebar-confirm-yes").click();
    await closing;
    expect(transport.projectClose).toHaveBeenCalledWith("w-alpha");
    expect(onProjectClosed).toHaveBeenCalledWith(
      expect.objectContaining({ registryId: "w-alpha" }),
    );
  });

  test("a refused close reports the reason and never claims the project went away", async () => {
    const onProjectClosed = vi.fn();
    const onSessionNotice = vi.fn();
    const { sidebar, transport } = closeSetup({ onProjectClosed, onSessionNotice });
    transport.projectClose.mockRejectedValueOnce(
      new Error("project_close_incomplete: agent-1: teardown incomplete"),
    );
    const closing = sidebar.closeProject(sidebar.projects[0]);
    document.querySelector(".sidebar-confirm-yes").click();
    await closing;
    expect(onProjectClosed).not.toHaveBeenCalled();
    const notice = onSessionNotice.mock.calls.at(-1)?.[0] ?? "";
    expect(notice).toContain("teardown incomplete");
  });
});
