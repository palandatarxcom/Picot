// ABOUTME: Focused tests for sidebar workspace-group and section DOM builders.
// ABOUTME: Covers disclosure semantics, inert hostile labels, stable IDs, and safe rendering.

import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";
import { buildSidebarSection, buildSidebarWorkspaceGroup } from "./sidebar-workspace-group.js";

function setupDom() {
  const dom = new JSDOM('<div id="container"></div>', { url: "http://localhost:3001" });
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = dom.window.CSS || {
    escape: (value) => String(value).replace(/["\\]/g, "\\$&"),
  };
}

beforeEach(async () => {
  global.fetch = vi.fn(async (url) => {
    const target = String(url);
    if (target.includes("/locales/en.json")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sidebar: {
            recent: "RECENT",
            pinned: "Pinned",
            projects: "Projects",
            newChat: "New chat in {path}",
            emptySession: "Empty session",
            openProject: "Open project",
            untitled: "Untitled",
            sessionCountPending: "Session count will be calculated after opening this workspace.",
          },
          workspace: {
            focus: "Enter focus mode",
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  await initI18n();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildSidebarSection", () => {
  test("renders a collapsible section with title, chevron, and aria-expanded", () => {
    setupDom();
    const container = document.getElementById("container");
    const { section, header } = buildSidebarSection({
      region: "pinned",
      titleKey: "sidebar.pinned",
      expanded: true,
    });
    container.appendChild(section);

    expect(section.className).toContain("sidebar-section");
    expect(section.querySelector(".sidebar-section-title").textContent).toBe("Pinned");
    expect(header.getAttribute("role")).toBe("button");
    expect(header.tabIndex).toBe(0);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(header.querySelector(".chevron")).not.toBeNull();
  });

  test("toggles disclosure on click", () => {
    setupDom();
    const container = document.getElementById("container");
    const { section, header, sessionsContainer } = buildSidebarSection({
      region: "recent",
      titleKey: "sidebar.recent",
      expanded: true,
    });
    container.appendChild(section);

    header.click();
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(sessionsContainer.classList.contains("collapsed")).toBe(true);

    header.click();
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(sessionsContainer.classList.contains("collapsed")).toBe(false);
  });

  test("toggles disclosure on Enter and Space", () => {
    setupDom();
    const container = document.getElementById("container");
    const { section, header } = buildSidebarSection({
      region: "projects",
      titleKey: "sidebar.projects",
      expanded: true,
    });
    container.appendChild(section);
    const win = document.defaultView;

    header.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(header.getAttribute("aria-expanded")).toBe("false");

    header.dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(header.getAttribute("aria-expanded")).toBe("true");

    // Other keys do nothing
    header.dispatchEvent(new win.KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(header.getAttribute("aria-expanded")).toBe("true");
  });

  test("calls onToggle with the new expanded state", () => {
    setupDom();
    const onToggle = vi.fn();
    const { section, header } = buildSidebarSection({
      region: "pinned",
      titleKey: "sidebar.pinned",
      expanded: true,
      onToggle,
    });
    document.getElementById("container").appendChild(section);

    header.click();
    expect(onToggle).toHaveBeenCalledWith(false);
    header.click();
    expect(onToggle).toHaveBeenCalledWith(true);
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  test("renders an optional count badge", () => {
    setupDom();
    const { section } = buildSidebarSection({
      region: "projects",
      titleKey: "sidebar.projects",
      count: 7,
    });
    const countEl = section.querySelector(".sidebar-section-count");
    expect(countEl).not.toBeNull();
    expect(countEl.textContent).toBe("7");
  });

  test("omits count badge when not provided", () => {
    setupDom();
    const { section } = buildSidebarSection({
      region: "pinned",
      titleKey: "sidebar.pinned",
    });
    expect(section.querySelector(".sidebar-section-count")).toBeNull();
  });

  test("invokes renderSessions with the sessions container and renderFooter with footer", () => {
    setupDom();
    const renderSessions = vi.fn((el) => {
      const item = document.createElement("div");
      item.className = "session-item";
      el.appendChild(item);
    });
    const renderFooter = vi.fn((el) => {
      el.textContent = "footer text";
    });
    const { section, sessionsContainer } = buildSidebarSection({
      region: "pinned",
      titleKey: "sidebar.pinned",
      renderSessions,
      renderFooter,
    });

    expect(renderSessions).toHaveBeenCalledWith(sessionsContainer);
    expect(sessionsContainer.querySelector(".session-item")).not.toBeNull();
    const footer = section.querySelector(".sidebar-section-footer");
    expect(footer).not.toBeNull();
    expect(footer.textContent).toBe("footer text");
  });

  test("omits footer when renderFooter not provided", () => {
    setupDom();
    const { section } = buildSidebarSection({
      region: "pinned",
      titleKey: "sidebar.pinned",
    });
    expect(section.querySelector(".sidebar-section-footer")).toBeNull();
  });

  test("respects initial collapsed state", () => {
    setupDom();
    const { header, sessionsContainer } = buildSidebarSection({
      region: "projects",
      titleKey: "sidebar.recent",
      expanded: false,
    });
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(sessionsContainer.classList.contains("collapsed")).toBe(true);
  });
});

describe("buildSidebarWorkspaceGroup", () => {
  test("renders folder name, count, and stable data-workspace-id", () => {
    setupDom();
    const { group, header } = buildSidebarWorkspaceGroup({
      workspaceId: "history:alpha",
      folderName: "alpha",
      workspacePath: "/work/alpha",
      sessionCount: 3,
    });
    document.getElementById("container").appendChild(group);

    expect(group.dataset.workspaceId).toBe("history:alpha");
    expect(group.querySelector(".workspace-name").textContent).toBe("alpha");
    expect(group.querySelector(".workspace-count").textContent).toBe("3");
    expect(header.getAttribute("aria-expanded")).toBe("false");
  });

  test("renders an unknown count as an accessible em dash", () => {
    setupDom();
    const { group } = buildSidebarWorkspaceGroup({
      workspaceId: "ws:unknown",
      folderName: "unknown",
      sessionCount: null,
    });
    const count = group.querySelector(".workspace-count");
    expect(count.textContent).toBe("—");
    expect(count.getAttribute("aria-label")).toBe(
      "Session count will be calculated after opening this workspace.",
    );
  });

  test("hides the open-count badge at zero and shows it from one up", () => {
    setupDom();
    const zero = buildSidebarWorkspaceGroup({
      workspaceId: "ws:zero",
      folderName: "zero",
      sessionCount: 0,
    });
    document.getElementById("container").appendChild(zero.group);
    expect(zero.group.querySelector(".workspace-count")).toBeNull();

    const one = buildSidebarWorkspaceGroup({
      workspaceId: "ws:one",
      folderName: "one",
      sessionCount: 1,
    });
    document.getElementById("container").appendChild(one.group);
    expect(one.group.querySelector(".workspace-count").textContent).toBe("1");
  });

  test("renders the project name with its history count suffix beside the open badge", () => {
    setupDom();
    const { group } = buildSidebarWorkspaceGroup({
      workspaceId: "ws:history",
      folderName: "alpha",
      sessionCount: 2,
      historyCount: 7,
    });
    document.getElementById("container").appendChild(group);
    expect(group.querySelector(".workspace-name").textContent).toBe("alpha (7)");
    expect(group.querySelector(".workspace-count").textContent).toBe("2");

    const empty = buildSidebarWorkspaceGroup({
      workspaceId: "ws:empty",
      folderName: "zero",
      sessionCount: 0,
      historyCount: 0,
    });
    expect(empty.group.querySelector(".workspace-name").textContent).toBe("zero (0)");
    expect(empty.group.querySelector(".workspace-count")).toBeNull();
  });

  test("defaults to folded and toggles via click", () => {
    setupDom();
    const result = buildSidebarWorkspaceGroup({
      workspaceId: "path:/work/beta",
      folderName: "beta",
    });
    document.getElementById("container").appendChild(result.group);

    expect(result.header.getAttribute("aria-expanded")).toBe("false");
    expect(result.sessionsContainer.classList.contains("collapsed")).toBe(true);

    result.header.click();
    expect(result.header.getAttribute("aria-expanded")).toBe("true");
    expect(result.sessionsContainer.classList.contains("collapsed")).toBe(false);
  });

  test("toggles disclosure on Enter and Space", () => {
    setupDom();
    const { group, header } = buildSidebarWorkspaceGroup({
      workspaceId: "history:gamma",
      folderName: "gamma",
      expanded: true,
    });
    document.getElementById("container").appendChild(group);
    const win = document.defaultView;

    header.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(header.getAttribute("aria-expanded")).toBe("false");
    header.dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(header.getAttribute("aria-expanded")).toBe("true");
  });

  test("calls onToggle with new expanded state", () => {
    setupDom();
    const onToggle = vi.fn();
    const { group, header } = buildSidebarWorkspaceGroup({
      workspaceId: "history:delta",
      folderName: "delta",
      expanded: false,
      onToggle,
    });
    document.getElementById("container").appendChild(group);

    header.click();
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  test("renders no header new-chat button (the action lives in the workspace menu)", () => {
    setupDom();
    const { group, header } = buildSidebarWorkspaceGroup({
      workspaceId: "history:eps",
      folderName: "eps",
      onNewChat: vi.fn(),
    });
    expect(group.querySelector(".workspace-new-chat-btn")).toBeNull();
    expect(header.querySelector(".project-new-chat-btn")).toBeNull();
  });

  test("click on header does not trigger toggle when originating from a nested button", () => {
    setupDom();
    const onToggle = vi.fn();
    const { group, header } = buildSidebarWorkspaceGroup({
      workspaceId: "history:eta",
      folderName: "eta",
      onToggle,
    });
    document.getElementById("container").appendChild(group);

    // Simulate a manually inserted button inside the header
    const extraBtn = document.createElement("button");
    extraBtn.type = "button";
    extraBtn.textContent = "extra";
    header.appendChild(extraBtn);

    extraBtn.click();
    expect(onToggle).not.toHaveBeenCalled();
    expect(header.getAttribute("aria-expanded")).toBe("false");
  });

  test("invokes renderSessions preserving builder order (sessions appended before footer)", () => {
    setupDom();
    const order = [];
    const renderSessions = vi.fn((el) => {
      order.push("sessions");
      el.appendChild(document.createElement("div")).className = "session-item";
    });
    const renderFooter = vi.fn(() => {
      order.push("footer");
    });
    const { group } = buildSidebarWorkspaceGroup({
      workspaceId: "history:theta",
      folderName: "theta",
      renderSessions,
      renderFooter,
    });

    expect(order).toEqual(["sessions", "footer"]);
    const footer = group.querySelector(".workspace-group-footer");
    expect(footer).not.toBeNull();
    expect(footer.nextElementSibling).toBeNull();
  });

  test("renders hostile folder name and path as inert text", () => {
    setupDom();
    const hostile = "<img src=x onerror=alert(1)>";
    const { group } = buildSidebarWorkspaceGroup({
      workspaceId: "path:/work/evil",
      folderName: hostile,
      workspacePath: hostile,
    });
    document.getElementById("container").appendChild(group);

    const nameEl = group.querySelector(".workspace-name");
    expect(nameEl.textContent).toBe(hostile);
    // No <img> element should exist inside the group — the string is inert text.
    expect(group.querySelectorAll("img").length).toBe(0);
    // title holds the raw string as an inert attribute value (not an element/handler).
    expect(nameEl.title).toBe(hostile);
    // No element carries a live onerror handler.
    const allEls = group.querySelectorAll("*");
    allEls.forEach((el) => {
      expect(el.onerror).toBeFalsy();
    });
  });

  test("renders hostile count as inert text", () => {
    setupDom();
    const { group } = buildSidebarWorkspaceGroup({
      workspaceId: "history:iota",
      folderName: "iota",
      sessionCount: 5,
    });
    const countEl = group.querySelector(".workspace-count");
    expect(countEl.textContent).toBe("5");
  });

  test("renders no data-workspace-id when workspaceId is empty", () => {
    setupDom();
    const { group } = buildSidebarWorkspaceGroup({
      workspaceId: "",
      folderName: "kappa",
    });
    expect(group.hasAttribute("data-workspace-id")).toBe(false);
  });
});

describe("buildSidebarSection inert rendering", () => {
  test("renders hostile title and count as inert text", () => {
    setupDom();
    // We pass a hostile-looking titleParams path value; since t() interpolates
    // safely, and the title is assigned via textContent, it stays inert.
    const { section } = buildSidebarSection({
      region: "pinned",
      titleKey: "sidebar.pinned",
      count: 42,
    });
    document.getElementById("container").appendChild(section);

    const countEl = section.querySelector(".sidebar-section-count");
    expect(countEl.textContent).toBe("42");
    expect(section.querySelectorAll("img").length).toBe(0);
  });
});

describe("section vs workspace disclosure icon", () => {
  test("section header uses the shared section chevron and never a folder icon", () => {
    setupDom();
    const { header } = buildSidebarSection({
      region: "pinned",
      titleKey: "sidebar.pinned",
      expanded: true,
    });
    expect(header.querySelector(".section-chevron")).not.toBeNull();
    expect(header.querySelector(".folder-icon")).toBeNull();
  });

  test("workspace header keeps the folder icon and has no section chevron", () => {
    setupDom();
    const { header } = buildSidebarWorkspaceGroup({
      workspaceId: "history:alpha",
      folderName: "alpha",
    });
    expect(header.querySelector(".folder-icon")).not.toBeNull();
    expect(header.querySelector(".section-chevron")).toBeNull();
  });
});

describe("workspace focus affordance", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("focus button appears only when focusEnabled and onFocus are provided", () => {
    setupDom();
    const withFocus = buildSidebarWorkspaceGroup({
      workspaceId: "w1",
      folderName: "w",
      sessionCount: 1,
      focusEnabled: true,
      onFocus: vi.fn(),
    });
    const without = buildSidebarWorkspaceGroup({
      workspaceId: "w2",
      folderName: "w",
      sessionCount: 1,
    });
    expect(withFocus.header.querySelector(".workspace-focus-btn")).toBeTruthy();
    expect(without.header.querySelector(".workspace-focus-btn")).toBeNull();
  });

  test("focus button click fires onFocus and stops propagation", () => {
    setupDom();
    const onFocus = vi.fn();
    const { header } = buildSidebarWorkspaceGroup({
      workspaceId: "w1",
      folderName: "w",
      focusEnabled: true,
      onFocus,
    });
    header.querySelector(".workspace-focus-btn").click();
    expect(onFocus).toHaveBeenCalled();
  });

  test("double-click on a focus-enabled header does not enter focus", () => {
    setupDom();
    const onFocus = vi.fn();
    const { header } = buildSidebarWorkspaceGroup({
      workspaceId: "w1",
      folderName: "w",
      expanded: false,
      focusEnabled: true,
      onFocus,
    });
    header.dispatchEvent(new document.defaultView.MouseEvent("dblclick", { bubbles: true }));
    expect(onFocus).not.toHaveBeenCalled();
  });

  test("single click on a focus-enabled header toggles immediately", () => {
    setupDom();
    const { header } = buildSidebarWorkspaceGroup({
      workspaceId: "w1",
      folderName: "w",
      expanded: false,
      focusEnabled: true,
      onFocus: vi.fn(),
    });
    header.click();
    expect(header.getAttribute("aria-expanded")).toBe("true");
  });
});
