// ABOUTME: Unit tests for sidebar search result entryId retention and notices.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "../i18n.js";
import { SessionSidebar } from "./index.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));

beforeEach(async () => {
  document.body.innerHTML = '<div id="session-list"></div>';
  globalThis.fetch = vi.fn(async (url) => {
    if (String(url).includes("/locales/en.json")) {
      return {
        ok: true,
        status: 200,
        json: async () => enMessages,
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  await initI18n();
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  delete globalThis.fetch;
});

test("search result keeps entryId and passes it on click without changing rendering", async () => {
  const onSessionSelect = vi.fn();
  const transport = {
    searchSessions: vi.fn(async () => ({
      results: [
        {
          filePath: "/sessions/s1.jsonl",
          sessionName: "Session One",
          firstMessage: "first prompt",
          sessionTimestamp: "2026-01-01T00:00:00.000Z",
          project: "/work",
          entryId: "u0",
          matches: [{ role: "user", snippet: "find needle in history", entryId: "u0" }],
        },
      ],
    })),
  };
  const sidebar = new SessionSidebar(
    document.getElementById("session-list"),
    onSessionSelect,
    vi.fn(),
    {
      transport,
    },
  );
  sidebar.searchQuery = "needle";
  await sidebar.fullTextSearch("needle");

  const item = document.querySelector(".search-result-item");
  expect(item).not.toBeNull();
  expect(item.dataset.entryId).toBe("u0");
  expect(item.querySelector(".session-title").textContent).toBe("Session One");
  expect(item.querySelector(".search-snippet").textContent).toContain("find needle in history");
  expect(item.querySelector(".search-snippet mark")).not.toBeNull();

  item.click();
  expect(onSessionSelect).toHaveBeenCalledTimes(1);
  expect(onSessionSelect).toHaveBeenCalledWith(
    { filePath: "/sessions/s1.jsonl", name: "Session One" },
    { path: "/work" },
    { entryId: "u0" },
  );
});

test("search failure clears stale result rows and surfaces a localized notice", async () => {
  const onSessionNotice = vi.fn();
  let fail = false;
  const transport = {
    searchSessions: vi.fn(async () => {
      if (fail) throw new Error("host unavailable");
      return {
        results: [
          {
            filePath: "/sessions/s1.jsonl",
            sessionName: "Stale",
            matches: [{ role: "user", snippet: "old needle", entryId: "old" }],
          },
        ],
      };
    }),
  };
  const sidebar = new SessionSidebar(document.getElementById("session-list"), vi.fn(), vi.fn(), {
    transport,
    onSessionNotice,
  });
  sidebar.searchQuery = "needle";
  await sidebar.fullTextSearch("needle");
  expect(document.querySelector(".search-result-item")).not.toBeNull();

  fail = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  await sidebar.fullTextSearch("needle");
  expect(document.querySelector(".search-result-item")).toBeNull();
  expect(onSessionNotice).toHaveBeenCalledWith(enMessages.sidebar.searchFailed);
});

test("a search row stays un-tinted and offers no Close even for an opened session", async () => {
  const onSessionSelect = vi.fn();
  const transport = {
    searchSessions: vi.fn(async () => ({
      results: [
        {
          filePath: "/sessions/s1.jsonl",
          sessionName: "Session One",
          matches: [{ role: "user", snippet: "needle", entryId: "u0" }],
        },
      ],
    })),
  };
  const onCloseSession = vi.fn();
  const sidebar = new SessionSidebar(
    document.getElementById("session-list"),
    onSessionSelect,
    vi.fn(),
    {
      transport,
      canCloseSession: () => true,
      onCloseSession,
      sessionRowProjection: () => ({ open: true, current: false, state: "unread", canClose: true }),
    },
  );
  sidebar.searchQuery = "needle";
  await sidebar.fullTextSearch("needle");
  const item = document.querySelector(".search-result-item");
  expect(item.classList.contains("session-open")).toBe(false);
  expect(item.querySelector(".session-status")).toBeNull();
  expect(item.dataset.state).toBeUndefined();
  item.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  const labels = [...document.querySelectorAll(".sidebar-context-menu .context-menu-item")].map(
    (button) => button.textContent,
  );
  expect(labels).not.toContain(enMessages.tabs.openClose);
  item.click();
  expect(onSessionSelect).toHaveBeenCalledTimes(1);
});
