// ABOUTME: Tests for the shared session-row DOM builder.
// ABOUTME: Covers action visibility, disabled delete, state classes, and XSS-safe titles.
import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../i18n.js", () => ({
  t: (key) => key,
  onLocaleChange: () => () => {},
}));

import { JSDOM } from "jsdom";
import { projectSessionRow, resolveRowState } from "../tabs/session-row-projection.js";
import { buildSessionItem, formatSessionTime } from "./build-session-item.js";

function fakeIcon(kind) {
  const span = document.createElement("span");
  span.dataset.icon = kind;
  return span;
}

function makeSession(overrides = {}) {
  return { filePath: "/sessions/a.jsonl", name: "Hello world", ...overrides };
}

beforeEach(() => {
  const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "http://localhost:3001" });
  globalThis.document = dom.window.document;
});

describe("formatSessionTime", () => {
  const now = Date.now();
  const at = (msAgo) => new Date(now - msAgo).toISOString();

  test("maps elapsed time to the right label branch", () => {
    expect(formatSessionTime(at(0))).toBe("sidebar.justNow");
    expect(formatSessionTime(at(30 * 1000))).toBe("sidebar.justNow");
    expect(formatSessionTime(at(5 * 60 * 1000))).toBe("sidebar.minutesAgo");
    expect(formatSessionTime(at(2 * 3600 * 1000))).toBe("sidebar.hoursAgo");
    expect(formatSessionTime(at(24 * 3600 * 1000))).toBe("sidebar.yesterday");
  });

  test("falls back to a localized date for older sessions", () => {
    const weekday = formatSessionTime(at(3 * 86400000));
    expect(weekday).toBeTruthy();
    expect(weekday).not.toBe("");
    expect(weekday).not.toMatch(/^sidebar\./);
    const monthDay = formatSessionTime(at(30 * 86400000));
    expect(monthDay).toBeTruthy();
    expect(monthDay).not.toBe("");
    expect(monthDay).not.toMatch(/^sidebar\./);
  });

  test("returns empty for an invalid timestamp", () => {
    expect(formatSessionTime("not-a-date")).toBe("");
    expect(formatSessionTime(undefined)).toBe("");
  });
});

describe("buildSessionItem action visibility", () => {
  test("normal row exposes no pin control", () => {
    const item = buildSessionItem({
      session: makeSession(),
      createIcon: fakeIcon,
    });
    expect(item.querySelector(".session-pin-btn")).toBeNull();
  });

  test("rename remains available when onRename is provided", () => {
    const item = buildSessionItem({
      session: makeSession(),
      renameBlockedReason: "sidebar.renameDisabledActive",
      onRename: vi.fn(),
      createIcon: fakeIcon,
    });
    const rename = item.querySelector(".session-rename-btn");
    expect(rename).toBeTruthy();
    expect(rename.classList.contains("action-hidden")).toBe(true);
    expect(rename.disabled).toBe(true);
  });
});

describe("buildSessionItem state and safety", () => {
  test("active/unread/streaming flags map to classes", () => {
    const item = buildSessionItem({
      session: makeSession(),
      isActive: true,
      isUnread: true,
      isStreaming: true,
      createIcon: fakeIcon,
    });
    expect(item.classList.contains("active")).toBe(true);
    expect(item.classList.contains("unread")).toBe(true);
    expect(item.classList.contains("streaming")).toBe(true);
  });

  test("keeps the tree prefix in the title row", () => {
    const item = buildSessionItem({
      session: makeSession({ name: "[worker] Implement questionnaire renderer" }),
      treeDepth: 1,
      treeIsLast: false,
      treeAncestorChain: { parent: null, continues: false },
    });
    const titleRow = item.querySelector(".session-title-row");
    expect(item.querySelector(":scope > .session-tree-prefix")).toBeNull();
    expect(titleRow.querySelector(".session-tree-prefix").textContent).toBe("   ├─ ");
    expect(titleRow.querySelector(".session-title").textContent).toBe(
      "[worker] Implement questionnaire renderer",
    );
  });

  test("title is rendered via textContent, never as HTML", () => {
    const item = buildSessionItem({
      session: makeSession({ name: "<img src=x onerror=alert(1)>" }),
      createIcon: fakeIcon,
    });
    const title = item.querySelector(".session-title");
    expect(title.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(title.querySelector("img")).toBeNull();
  });

  test("blocked rename button is action-hidden and never fires rename", () => {
    const onRename = vi.fn();
    const item = buildSessionItem({
      session: makeSession(),
      renameBlockedReason: "sidebar.renameDisabledActive",
      onRename,
      createIcon: fakeIcon,
    });
    const rename = item.querySelector(".session-rename-btn");
    expect(rename.classList.contains("action-hidden")).toBe(true);
    expect(rename.disabled).toBe(true);
    rename.click();
    expect(onRename).not.toHaveBeenCalled();
  });
});

describe("buildSessionItem callbacks", () => {
  test("row click fires onSelect with session and project", () => {
    const onSelect = vi.fn();
    const project = { path: "/work" };
    const session = makeSession();
    const item = buildSessionItem({ session, project, onSelect, createIcon: fakeIcon });
    item.click();
    expect(onSelect).toHaveBeenCalledWith(session, project);
  });
});

describe("classic row projection", () => {
  test("an open row is tinted and paints the shared six-state light in place", () => {
    const item = buildSessionItem({
      session: makeSession(),
      rowProjection: { open: true, current: true, state: "idle", canClose: true },
      createIcon: fakeIcon,
    });
    expect(item.classList.contains("session-open")).toBe(true);
    expect(item.dataset.state).toBe("idle");
    const dot = item.querySelector(".session-status");
    expect(dot.classList.contains("chat-tab-status")).toBe(true);
    expect(dot.dataset.state).toBe("idle");
    expect(dot.title).toBe("tabs.status.idle");
  });

  test("a closed/unread row has no tint but keeps its attention light", () => {
    const item = buildSessionItem({
      session: makeSession(),
      rowProjection: { open: false, current: false, state: "unread", canClose: false },
      createIcon: fakeIcon,
    });
    expect(item.classList.contains("session-open")).toBe(false);
    expect(item.dataset.state).toBe("unread");
    expect(item.querySelector(".session-status").dataset.state).toBe("unread");
  });

  test("no state paints no light (data-state none)", () => {
    const item = buildSessionItem({
      session: makeSession(),
      rowProjection: { open: true, current: false, state: null, canClose: false },
      createIcon: fakeIcon,
    });
    expect(item.dataset.state).toBe("none");
    expect(item.querySelector(".session-status").dataset.state).toBe("none");
  });
});

describe("row state rules", () => {
  test("non-open rows show only the three attention states", () => {
    expect(resolveRowState({ open: false, taskState: "working" })).toBeNull();
    expect(resolveRowState({ open: false, taskState: "idle" })).toBeNull();
    expect(resolveRowState({ open: false, taskState: "unknown" })).toBeNull();
    expect(resolveRowState({ open: false, taskState: "waiting" })).toBe("waiting");
    expect(resolveRowState({ open: false, taskState: "failed" })).toBe("failed");
    expect(resolveRowState({ open: false, taskState: "unread" })).toBe("unread");
  });

  test("task facts outrank sidebar attention; legacy state is the no-facts fallback", () => {
    // A task projection answer wins: idle is not repainted red by a stale
    // sidebar failure, so classic matches the tab lights.
    expect(
      resolveRowState({
        open: true,
        taskState: "idle",
        legacyState: "failed",
        current: true,
        idleConfirmed: true,
      }),
    ).toBe("idle");
    expect(
      resolveRowState({
        open: true,
        taskState: "idle",
        legacyState: "failed",
        current: false,
        idleConfirmed: true,
      }),
    ).toBeNull();
    // With no task facts the legacy attention/unread sets still show.
    expect(resolveRowState({ open: true, taskState: null, legacyState: "failed" })).toBe("failed");
    expect(resolveRowState({ open: false, taskState: null, legacyState: "unread" })).toBe("unread");
    // Priority inside the task facts themselves stays waiting > failed > working > unread.
    expect(resolveRowState({ open: true, taskState: "waiting", legacyState: "failed" })).toBe(
      "waiting",
    );
    expect(resolveRowState({ open: true, taskState: "failed", legacyState: "working" })).toBe(
      "failed",
    );
    expect(resolveRowState({ open: true, taskState: "working", legacyState: "unread" })).toBe(
      "working",
    );
  });

  test("idle is grey only for the truly adopted current row with a confirmed idle runtime", () => {
    expect(
      resolveRowState({ open: true, taskState: "idle", current: true, idleConfirmed: true }),
    ).toBe("idle");
    expect(
      resolveRowState({ open: true, taskState: "idle", current: true, idleConfirmed: false }),
    ).toBeNull();
    expect(
      resolveRowState({ open: true, taskState: "idle", current: false, idleConfirmed: true }),
    ).toBeNull();
    expect(resolveRowState({ open: true, taskState: "idle" })).toBeNull();
  });

  test("unknown is only a light on open rows and never fakes idle", () => {
    expect(resolveRowState({ open: true, taskState: "unknown" })).toBe("unknown");
    expect(resolveRowState({ open: false, taskState: "unknown" })).toBeNull();
  });

  test("projectSessionRow matches by id then file and opens tint", () => {
    const session = { id: "s1", filePath: "/sessions/a.jsonl" };
    const tabs = [{ sessionId: "s1", sessionFile: "/sessions/a.jsonl" }];
    expect(projectSessionRow({ session, tabs })).toEqual({
      open: true,
      current: false,
      state: null,
    });
    expect(
      projectSessionRow({ session: { filePath: "/sessions/other.jsonl" }, tabs }),
    ).toMatchObject({
      open: false,
      state: null,
    });
    // A history row without an id still matches its open record by sessionFile.
    expect(
      projectSessionRow({
        session: { filePath: "/sessions/a.jsonl" },
        tabs,
      }).open,
    ).toBe(true);
  });
});

describe("session row close control", () => {
  test("an eligible row paints the close control beside the status light", () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const session = makeSession();
    const project = { path: "/work" };
    const item = buildSessionItem({
      session,
      project,
      rowProjection: { open: true, current: true, state: "idle" },
      onClose,
      onSelect,
      createIcon: fakeIcon,
    });
    const close = item.querySelector(".session-close-btn");
    expect(close).not.toBeNull();
    expect(close.tagName).toBe("BUTTON");
    expect(close.getAttribute("aria-label")).toBe("tabs.closeAction");
    close.click();
    expect(onClose).toHaveBeenCalledWith(session, project);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("without a close callback the row has no close control", () => {
    const item = buildSessionItem({
      session: makeSession(),
      rowProjection: { open: true, current: false, state: "working" },
      createIcon: fakeIcon,
    });
    expect(item.querySelector(".session-close-btn")).toBeNull();
    expect(item.querySelector(".session-status")).not.toBeNull();
  });
});
