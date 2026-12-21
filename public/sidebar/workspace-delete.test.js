// ABOUTME: Tests that the sidebar workspace menu offers no batch session delete entry.
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "../i18n.js";
import { SessionSidebar } from "./index.js";

function setupDom() {
  const dom = new JSDOM('<div id="sessions"></div>', { url: "http://localhost:3001" });
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = dom.window.CSS || { escape: (v) => String(v).replace(/["\\]/g, "\\$&") };
}

beforeEach(async () => {
  setupDom();
  global.fetch = vi.fn(async (url) => {
    if (String(url).includes("/locales/en.json")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sidebar: {
            recent: "RECENT",
            pinned: "PINNED",
            projects: "PROJECTS",
            openProject: "Open project",
            emptySession: "Empty",
            pinWorkspace: "Pin workspace",
            unpinWorkspace: "Unpin workspace",
            openInFinder: "Open in Finder",
            openInFileManager: "Open in File Manager",
            sessionCountPending: "Session count will be calculated after opening this workspace.",
          },
          actions: { cancel: "Cancel" },
          tabs: { newAction: "New session" },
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

function makeSidebar() {
  const sidebar = new SessionSidebar(document.getElementById("sessions"), vi.fn(), vi.fn(), {});
  sidebar.projects = [];
  return sidebar;
}

const WORKSPACE = {
  path: "/w",
  sessions: [
    { filePath: "/s/a.jsonl", name: "A" },
    { filePath: "/s/b.jsonl", name: "B" },
  ],
};

test("workspace context menu renders no delete-all entry", () => {
  const sidebar = makeSidebar();
  // Cookie pin store is retired; empty registry pins keep the menu lean.
  sidebar._registryPins = [];
  const event = new window.MouseEvent("contextmenu", { bubbles: true });
  Object.defineProperty(event, "preventDefault", { value: vi.fn() });

  sidebar.showWorkspaceContextMenu(event, WORKSPACE);

  const items = [...document.querySelectorAll(".context-menu-item")].map((b) => b.textContent);
  expect(items).not.toContain("Delete all main sessions");
});
