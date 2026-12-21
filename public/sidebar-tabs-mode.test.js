// ABOUTME: Pins the tabbed sidebar contract: project rows only, no session rows,
// ABOUTME: and no per-project history preload (that belongs to the Open dialog).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";
import { SessionSidebar } from "./sidebar/index.js";
import { readCachedSidebarProjects } from "./workspace/nav-state-cache.js";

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
  const { onNewChat = vi.fn(), ...sidebarOptions } = options;
  const sidebar = new SessionSidebar(container, vi.fn(), onNewChat, {
    transport,
    ...sidebarOptions,
  });
  sidebar.projects = [project()];
  return { dom, container, sidebar, transport, onNewChat };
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

  // Dr. Lin field report 2026-12-02: adding a project here started its first
  // session. That runtime is spawned with no session file, so the host cannot
  // prove which JSONL it writes, and every later open of that project's history
  // is refused ("runtime identity for this session is unverified"). Adding a
  // project is a row, not a task: tabs mode enters it empty (P5).
  test("adding a project enters it empty instead of starting its first session", async () => {
    const onRegisterWorkspace = vi.fn(async () => true);
    const onTabProjectEnter = vi.fn();
    const { sidebar, transport } = setup({
      tabsMode: true,
      onRegisterWorkspace,
      onTabProjectEnter,
    });
    transport.pickFolder = vi.fn(async () => "/work/beta");
    transport.addWorkspace = vi.fn(async () => ({
      added: true,
      workspace: { workspaceId: "beta-uuid", canonicalPath: "/work/beta" },
    }));
    transport.listWorkspaces = vi.fn(async () => ({
      workspaces: [{ workspaceId: "beta-uuid", canonicalPath: "/work/beta" }],
      removed: [],
    }));

    await sidebar.addProjectViaPicker();

    expect(transport.addWorkspace).toHaveBeenCalledWith("/work/beta");
    // The registering seam is the classic spawn path: tabs mode must not use it.
    expect(onRegisterWorkspace).not.toHaveBeenCalled();
    expect(onTabProjectEnter).toHaveBeenCalledTimes(1);
    const [workspace] = onTabProjectEnter.mock.calls[0];
    expect(workspace.path).toBe("/work/beta");
    expect(String(workspace.workspaceId).replace(/^(ws|workspace|history|path):/, "")).toBe(
      "beta-uuid",
    );
    expect(sidebar.expandedWorkspaces.has("ws:beta-uuid")).toBe(true);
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
    expect(counts).toEqual(["3"]);
    expect(
      container.querySelectorAll(".workspace-group")[1].querySelector(".workspace-count"),
    ).toBeNull();
  });

  // Dr. Lin field report 2026-11-30: publishing counts replaced every row's DOM
  // node, which lost hover, fold and scroll. A count that did not change must
  // not redraw anything.
  test("each project row carries its own task rollup in a light and in words", () => {
    const { container, sidebar } = twoProjects();
    sidebar.setTabsProjectTasks({
      "ws-alpha": { state: "waiting", incomplete: false },
      "ws-beta": { state: null, incomplete: true },
    });
    const dots = [...container.querySelectorAll(".project-task-dot")];
    // The unproven rollup with no known state draws NO light and no grey ring
    // (spec §2.2.4); the waiting project keeps its colour and its words.
    expect(dots.map((dot) => dot.dataset.state)).toEqual(["waiting"]);
    expect(dots[0].getAttribute("aria-label")).toContain("Waiting for reply");
    expect(dots[0].title).toBe("Waiting for reply");
  });

  test("an unconfirmed row without a known state still says so on the row", () => {
    const { container, sidebar } = twoProjects();
    sidebar.setTabsProjectTasks({ "ws-alpha": { state: null, incomplete: true } });
    const row = [...container.querySelectorAll(".workspace-header")].find((header) =>
      header.textContent.includes("alpha"),
    );
    expect(row).toBeTruthy();
    // No light and no new visible text — the existing row carries the note.
    expect(container.querySelectorAll(".project-task-dot")).toHaveLength(0);
    expect(row.getAttribute("title")).toContain("unconfirmed");
  });

  test("an unconfirmed row without a known state draws no placeholder ring", () => {
    const { container, sidebar } = twoProjects();
    // Incomplete but nothing known yet: no light, no grey dashed ring.
    sidebar.setTabsProjectTasks({ "ws-alpha": { state: null, incomplete: true } });
    expect(container.querySelectorAll(".project-task-dot")).toHaveLength(0);
  });

  test("an incomplete row with a known state keeps that colour and marks it unconfirmed", () => {
    const { container, sidebar } = twoProjects();
    sidebar.setTabsProjectTasks({
      "ws-alpha": { state: "waiting", incomplete: true },
      "ws-beta": { state: "failed", incomplete: true },
    });
    const dots = [...container.querySelectorAll(".project-task-dot")];
    expect(dots.map((dot) => dot.dataset.state)).toEqual(["waiting", "failed"]);
    expect(dots[0].getAttribute("aria-label")).toContain("unconfirmed");
    expect(dots[1].title).toContain("unconfirmed");
  });

  test("a project with no task state shows no dot at all; classic rows carry the rollup dot", () => {
    const { container, sidebar } = twoProjects();
    sidebar.setTabsProjectTasks({ "ws-alpha": { state: null, incomplete: false } });
    expect(container.querySelectorAll(".project-task-dot")).toHaveLength(0);

    // Classic project rows draw the same rollup light.
    const classic = setup();
    classic.sidebar.setTabsProjectTasks({ "ws-alpha": { state: "working", incomplete: false } });
    const classicDots = [...classic.container.querySelectorAll(".project-task-dot")];
    expect(classicDots.map((dot) => dot.dataset.state)).toEqual(["working"]);
  });

  test("an unchanged count publish keeps every row's node", () => {
    const { container, sidebar } = twoProjects();
    sidebar.setTabsProjectMeta({ counts: { "ws-alpha": 3, "ws-beta": 0 } });
    const before = [...container.querySelectorAll(".workspace-group")];

    expect(sidebar.setTabsProjectMeta({ counts: { "ws-alpha": 3, "ws-beta": 0 } })).toBe(false);

    expect([...container.querySelectorAll(".workspace-group")]).toEqual(before);
  });

  test("only the row whose count changed is rebuilt", () => {
    const { container, sidebar } = twoProjects();
    sidebar.setTabsProjectMeta({ counts: { "ws-alpha": 3, "ws-beta": 0 } });
    const alphaBefore = container.querySelectorAll(".workspace-group")[0];
    const betaBefore = container.querySelectorAll(".workspace-group")[1];

    sidebar.setTabsProjectMeta({ counts: { "ws-alpha": 3, "ws-beta": 2 } });

    expect(container.querySelectorAll(".workspace-group")[0]).toBe(alphaBefore);
    expect(container.querySelectorAll(".workspace-group")[1]).not.toBe(betaBefore);
    const counts = [...container.querySelectorAll(".workspace-count")].map(
      (node) => node.textContent,
    );
    expect(counts).toEqual(["3", "2"]);
  });

  test("the current project is highlighted and carries no Git information", () => {
    const { container, sidebar } = twoProjects({
      isCurrentWorkspace: (item) => item.workspaceId === "ws-alpha",
    });
    sidebar.setTabsProjectMeta({ counts: { "ws-alpha": 1, "ws-beta": 0 } });
    const groups = [...container.querySelectorAll(".workspace-group")];
    expect(groups[0].classList.contains("tabs-current")).toBe(true);
    expect(groups[1].classList.contains("tabs-current")).toBe(false);
    // Dr. Lin 2026-12-01: the row names the project and its directory only. A
    // Git line would have to be refreshed on every project switch, and that
    // refresh costs more than the line is worth.
    expect(container.querySelector(".workspace-git")).toBeNull();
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

  test("tabbed rows render no header new-chat button", () => {
    const { container, sidebar } = twoProjects();
    sidebar.render();
    expect(container.querySelector(".workspace-new-chat-btn")).toBeNull();
  });

  test("classic row menu offers New session and calls onNewChat with the workspace", () => {
    const onNewChat = vi.fn();
    const { container, sidebar } = setup({ onNewChat });
    sidebar.projects = [project({ path: "/work/alpha", workspaceId: "ws-alpha" })];
    sidebar.render();
    expect(container.querySelector(".workspace-new-chat-btn")).toBeNull();

    sidebar.showWorkspaceContextMenu(
      { preventDefault() {}, clientX: 0, clientY: 0 },
      sidebar.projects[0],
    );
    const items = [...container.ownerDocument.querySelectorAll(".context-menu-item")];
    expect(items[0].textContent.trim()).toBe("New session");
    items[0].click();
    expect(onNewChat).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/work/alpha", workspaceId: "ws-alpha" }),
    );
    sidebar.closeContextMenu();
  });

  test("hovering a project names it and shows its full directory", () => {
    const { container, sidebar } = twoProjects();
    sidebar.render();
    // The whole NON-CONTROL area of the row carries the tooltip: name, path,
    // folder icon and the blank space between them (Dr. Lin field report: only
    // the name reacted). Controls keep their own tooltip.
    const header = container.querySelector(".workspace-header");
    expect(header.title).toBe("alpha\n/work/alpha");
    expect(container.querySelector(".workspace-path").title).toBe("");
    expect(container.querySelector(".workspace-more-actions-btn").title).toBe("Workspace actions");
  });

  test("classic rows keep the path-only tooltip", () => {
    const { container, sidebar } = setup();
    sidebar.projects = [project({ path: "/work/alpha", workspaceId: "ws-alpha" })];
    sidebar.render();
    expect(container.querySelector(".workspace-name").title).toBe("/work/alpha");
  });

  test("the project menu offers closing the project and no batch session delete", () => {
    const { sidebar, container } = twoProjects({ onOpenWorkspaceNewWindow: vi.fn() });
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
    expect(labels).not.toContain("Open in New Window");
    expect(labels).not.toContain("Delete all main sessions");
    expect(labels).not.toContain("Remove from list");
    expect(labels).not.toContain("Stop Running");
    sidebar.closeContextMenu();
  });

  test("Close project belongs to both modes, never appears twice, and is enabled for the current project", async () => {
    for (const tabsMode of [true, false]) {
      const onProjectClosed = vi.fn();
      const { sidebar, container, transport } = setup({
        tabsMode,
        onProjectClosed,
        isCurrentWorkspace: () => true,
      });
      transport.stopWorkspace = vi.fn();
      transport.projectClose = vi.fn(async () => ({ closed: true }));
      sidebar.projects = [
        {
          ...project({ path: "/work/alpha", workspaceId: "ws-alpha" }),
          registryId: "w-alpha",
          runningInstances: [{ sessionFile: "/sessions/a.jsonl" }],
        },
      ];
      sidebar._registryPins = [];
      sidebar.render();
      sidebar.showWorkspaceContextMenu(
        { preventDefault() {}, clientX: 0, clientY: 0 },
        sidebar.projects[0],
      );
      const items = [...container.ownerDocument.querySelectorAll(".context-menu-item")];
      const labels = items.map((node) => node.textContent.trim());
      expect(labels.filter((label) => label === "Close project")).toHaveLength(1);
      expect(labels).not.toContain("Remove from list");
      expect(labels).not.toContain("Stop Running");

      const close = items.find((node) => node.textContent.trim() === "Close project");
      expect(close.disabled).toBe(false);
      expect(close.title).toBe("");
      close.click();
      await vi.waitFor(() =>
        expect(container.ownerDocument.querySelector(".sidebar-confirm-yes")).not.toBeNull(),
      );
      container.ownerDocument.querySelector(".sidebar-confirm-yes").click();
      await vi.waitFor(() => expect(transport.projectClose).toHaveBeenCalledWith("w-alpha"));
      expect(onProjectClosed).toHaveBeenCalledWith(
        expect.objectContaining({ registryId: "w-alpha" }),
      );
      for (const node of container.ownerDocument.querySelectorAll(".sidebar-confirm-overlay")) {
        node.remove();
      }
    }
  });

  test("classic mode offers Close project and no batch session delete", () => {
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
    expect(labels).toContain("Close project");
    expect(labels).not.toContain("Delete all main sessions");
    expect(labels).not.toContain("Remove from list");
    expect(labels).not.toContain("Stop Running");
    sidebar.closeContextMenu();
  });

  // The row menu repeats the tab bar's two entries for THIS row's project, so a
  // second project can be opened or given a session without entering it first.
  test("a tabbed project row offers Open session and New session for that project", () => {
    const onOpenProjectSession = vi.fn();
    const onNewProjectSession = vi.fn();
    const { sidebar, container } = twoProjects({ onOpenProjectSession, onNewProjectSession });
    sidebar.render();
    const beta = sidebar.projects[1];
    sidebar.showWorkspaceContextMenu({ preventDefault() {}, clientX: 0, clientY: 0 }, beta);
    const items = [...container.ownerDocument.querySelectorAll(".context-menu-item")];
    const labels = items.map((node) => node.textContent.trim());
    expect(labels.slice(0, 2)).toEqual(["Open session", "New session"]);

    items[0].click();
    expect(onOpenProjectSession).toHaveBeenCalledWith(expect.objectContaining({ path: beta.path }));
    // The menu is gone before the action runs: two overlays never stack.
    expect(container.ownerDocument.querySelector(".sidebar-context-menu")).toBeNull();

    sidebar.showWorkspaceContextMenu({ preventDefault() {}, clientX: 0, clientY: 0 }, beta);
    [...container.ownerDocument.querySelectorAll(".context-menu-item")][1].click();
    expect(onNewProjectSession).toHaveBeenCalledWith(expect.objectContaining({ path: beta.path }));
    expect(onOpenProjectSession).toHaveBeenCalledTimes(1);
  });

  // Classic mode keeps its own row actions: the tabs "Open session" entry does
  // not exist there; its create entry shares the "New session" wording.
  test("classic rows offer no Open session entry", () => {
    const { sidebar, container } = setup({
      onOpenProjectSession: vi.fn(),
      onNewProjectSession: vi.fn(),
    });
    sidebar.projects = [{ ...project({ registryId: "w-alpha" }) }];
    sidebar.render();
    sidebar.showWorkspaceContextMenu(
      { preventDefault() {}, clientX: 0, clientY: 0 },
      sidebar.projects[0],
    );
    const labels = [...container.ownerDocument.querySelectorAll(".context-menu-item")].map((node) =>
      node.textContent.trim(),
    );
    expect(labels).not.toContain("Open session");
    expect(labels.filter((label) => label === "New session")).toHaveLength(1);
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

// Dr. Lin field report 2026-11-30: closing project A emptied B's tab count. The
// close used to reload the whole list, which re-read every project's counts and
// re-published them from a source this window does not own. A close now removes
// exactly one row.
describe("closing one project leaves the other rows untouched", () => {
  function rowsSetup() {
    const result = setup({ tabsMode: true });
    result.transport.projectClose = vi.fn(async () => ({ closed: true }));
    result.sidebar.projects = [
      { ...project({ path: "/work/alpha", workspaceId: "ws-alpha", registryId: "w-alpha" }) },
      {
        ...project({
          path: "/work/beta",
          workspaceId: "ws-beta",
          registryId: "w-beta",
          dirName: "--work-beta--",
          sessions: [],
        }),
      },
    ];
    result.sidebar.setTabsProjectMeta({ counts: { "ws-alpha": 4, "ws-beta": 3 } });
    return result;
  }

  const counts = (container) =>
    [...container.querySelectorAll(".workspace-count")].map((node) => node.textContent);

  test("the closed row goes away and the other row keeps its node and its count", async () => {
    const { sidebar, container, transport } = rowsSetup();
    const betaRow = container.querySelectorAll(".workspace-group")[1];
    const listCalls = transport.listWorkspaces.mock.calls.length;

    const closing = sidebar.closeProject(sidebar.projects[0]);
    document.querySelector(".sidebar-confirm-yes").click();
    await closing;

    expect(container.querySelectorAll(".workspace-group")).toHaveLength(1);
    // Same DOM node: no full re-render means no lost scroll, hover or fold state.
    expect(container.querySelectorAll(".workspace-group")[0]).toBe(betaRow);
    expect(counts(container)).toEqual(["3"]);
    // The close must not reload the whole list.
    expect(transport.listWorkspaces.mock.calls.length).toBe(listCalls);
  });

  test("a project closed in another window is removed by id, not by reloading", () => {
    const { sidebar, container, transport } = rowsSetup();
    const betaRow = container.querySelectorAll(".workspace-group")[1];
    const listCalls = transport.listWorkspaces.mock.calls.length;

    expect(sidebar.removeProjectRow(sidebar.projects[0])).toBe(true);

    expect(container.querySelectorAll(".workspace-group")).toHaveLength(1);
    expect(container.querySelectorAll(".workspace-group")[0]).toBe(betaRow);
    expect(counts(container)).toEqual(["3"]);
    expect(transport.listWorkspaces.mock.calls.length).toBe(listCalls);
  });

  // Architect repro: a refresh is still on the wire when the row leaves. Its
  // response was built before the close, so it still carries the closed
  // project and used to put the row back.
  test("a list refresh still on the wire cannot bring the closed row back", async () => {
    const { sidebar, container, transport } = rowsSetup();
    const betaRow = container.querySelectorAll(".workspace-group")[1];
    let resolveList;
    transport.listWorkspaces.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveList = resolve;
      }),
    );
    const refresh = sidebar.loadSessions();

    expect(sidebar.removeProjectRow(sidebar.projects[0])).toBe(true);

    resolveList({
      workspaces: [
        {
          workspaceId: "w-alpha",
          canonicalPath: "/work/alpha",
          displayName: "alpha",
          pinned: false,
          lastOpenedAt: null,
        },
        {
          workspaceId: "w-beta",
          canonicalPath: "/work/beta",
          displayName: "beta",
          pinned: false,
          lastOpenedAt: null,
        },
      ],
      removed: [],
    });
    await refresh;

    expect(sidebar.projects.map((item) => item.path)).toEqual(["/work/beta"]);
    expect(container.querySelectorAll(".workspace-group")).toHaveLength(1);
    // The stale response is dropped whole: the surviving row keeps its node, so
    // nothing else in the column was rebuilt either.
    expect(container.querySelectorAll(".workspace-group")[0]).toBe(betaRow);
  });

  test("removing an unknown row changes nothing", () => {
    const { sidebar, container } = rowsSetup();
    expect(sidebar.removeProjectRow(null)).toBe(false);
    expect(container.querySelectorAll(".workspace-group")).toHaveLength(2);
  });

  // Architect review: a pinned row kept its registry pin after the close, so
  // the pinned section rendered the closed project as an unavailable group.
  test("a closed pinned project leaves no pinned row behind", () => {
    const { sidebar, container } = rowsSetup();
    sidebar.projects[0].pinned = true;
    sidebar._registryPins = [{ id: "ws-alpha", path: "/work/alpha" }];
    sidebar.render();

    expect(sidebar.removeProjectRow(sidebar.projects[0])).toBe(true);

    expect(sidebar.getRenderablePinState().workspaces).toEqual([]);
    expect(container.querySelectorAll(".workspace-group")).toHaveLength(1);
    expect(container.textContent).not.toContain("alpha");
  });

  // Architect review: the cookie snapshot still carried the closed project, so
  // the next navigation painted the row again before the registry answered.
  test("the sidebar cookie cache keeps only the projects still listed", () => {
    const { sidebar } = rowsSetup();
    sidebar.render();

    expect(sidebar.removeProjectRow(sidebar.projects[0])).toBe(true);

    const cached = readCachedSidebarProjects() ?? [];
    expect(cached.map((project) => project.path)).toEqual(["/work/beta"]);
  });

  // Architect review: a refresh landing while the confirm dialog is open
  // replaces the list objects, so the removal cannot match by reference.
  test("a list refresh during the confirm does not keep the closed row", async () => {
    const { sidebar, container } = rowsSetup();
    const closing = sidebar.closeProject(sidebar.projects[0]);
    sidebar.projects = sidebar.projects.map((project) => ({ ...project }));
    document.querySelector(".sidebar-confirm-yes").click();
    await closing;

    expect(sidebar.projects.map((project) => project.workspaceId)).toEqual(["ws-beta"]);
    expect(container.querySelectorAll(".workspace-group")).toHaveLength(1);
  });
});
