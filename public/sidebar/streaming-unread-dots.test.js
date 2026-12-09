// ABOUTME: Locks the session-row dot semantics — running (green), unread (blue),
// ABOUTME: failed (red), waiting for the user (yellow) — cleared by selecting it.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { initI18n } from "../i18n.js";
import { SessionSidebar } from "./index.js";

function setupDom() {
  const dom = new JSDOM('<div id="sessions"></div>', { url: "http://localhost:3001" });
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CSS = dom.window.CSS || { escape: (v) => String(v).replace(/["\\]/g, "\\$&") };
}

function registryProject() {
  return {
    workspaceId: "ws:uuid-1",
    registryId: "uuid-1",
    pinned: false,
    path: "/work/alpha",
    folderName: "alpha",
    dirName: "-work-alpha",
    sessions: [
      { filePath: "/sessions/a.jsonl", name: "A", timestamp: "2026-09-18T00:00:00Z", mtime: 1 },
    ],
    sessionCount: 1,
    hiddenSubagentCount: 0,
    runningInstances: [],
    isProvisional: false,
    source: "registry",
    activityAt: 1,
    lastActivityAt: 1,
  };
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
            newSession: "New chat",
            newChat: "New chat",
            workspaceActions: "Workspace actions",
            rename: "Rename",
            deleteSession: "Delete session",
            deleteDisabledActive: "Cannot delete the active session",
            sessionCountPending: "Session count will be calculated after opening this workspace.",
            unavailable: "Unavailable",
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  await initI18n();
});

describe("session-row streaming/unread dots", () => {
  test("a session name update changes only the matching classic row and survives a render", () => {
    const sidebar = new SessionSidebar(document.getElementById("sessions"), vi.fn(), vi.fn(), {});
    const project = registryProject();
    project.sessions.push({ filePath: "/sessions/b.jsonl", name: "B", mtime: 0 });
    sidebar.projects = [project];
    sidebar.render();
    sidebar.noteSessionName("/sessions/a.jsonl", "Generated title");
    expect(() => sidebar.noteSessionName(null, "Unattributed title")).not.toThrow();
    expect(
      document.querySelector('.session-item[data-file-path="/sessions/a.jsonl"] .session-title')
        ?.textContent,
    ).toBe("Generated title");
    expect(
      document.querySelector('.session-item[data-file-path="/sessions/b.jsonl"] .session-title')
        ?.textContent,
    ).toBe("B");
    sidebar.render();
    expect(
      document.querySelector('.session-item[data-file-path="/sessions/a.jsonl"] .session-title')
        ?.textContent,
    ).toBe("Generated title");
  });

  test("a named provisional session updates by runtime identity before its file is known", () => {
    const sidebar = new SessionSidebar(document.getElementById("sessions"), vi.fn(), vi.fn(), {});
    sidebar.projects = [registryProject()];
    sidebar.setProvisionalSession({ workspaceId: "uuid-1", sessionId: "temporary" });
    sidebar.noteSessionName(null, "Generated title", {
      workspaceId: "uuid-1",
      sessionId: "temporary",
    });
    expect(
      document.querySelector('.session-item[data-file-path="temporary"] .session-title')
        ?.textContent,
    ).toBe("Generated title");
  });

  test("agent activity drives the row classes upstream-style", () => {
    const sidebar = new SessionSidebar(document.getElementById("sessions"), vi.fn(), vi.fn(), {});
    sidebar.projects = [registryProject()];
    sidebar.render();
    sidebar.rebuildStatusIndex();

    const row = document.querySelector('.session-item[data-file-path="/sessions/a.jsonl"]');
    expect(row).not.toBeNull();

    // agent_start on a background workspace: streaming (green, running) plus the
    // unread marker that outlives the turn.
    sidebar.setStreaming("/sessions/a.jsonl", true);
    sidebar.markUnread("/sessions/a.jsonl");
    expect(row.classList.contains("streaming")).toBe(true);
    expect(row.classList.contains("unread")).toBe(true);

    // agent_end: the running light stops; unread (blue, finished) remains.
    sidebar.setStreaming("/sessions/a.jsonl", false);
    expect(row.classList.contains("streaming")).toBe(false);
    expect(row.classList.contains("unread")).toBe(true);

    // Selecting the session is the only way to clear the unread dot.
    // setActive re-renders through the keyed row cache, so re-query.
    sidebar.setActive("/sessions/a.jsonl");
    const activeRow = document.querySelector('.session-item[data-file-path="/sessions/a.jsonl"]');
    expect(activeRow.classList.contains("unread")).toBe(false);
    expect(activeRow.classList.contains("active")).toBe(true);
  });

  test("a failure and a waiting request paint their own row states until seen", () => {
    const sidebar = new SessionSidebar(document.getElementById("sessions"), vi.fn(), vi.fn(), {});
    sidebar.projects = [registryProject()];
    sidebar.render();
    sidebar.rebuildStatusIndex();
    const file = "/sessions/a.jsonl";
    const row = () => document.querySelector(`.session-item[data-file-path="${file}"]`);

    sidebar.setAttention(file, "failed");
    expect(sidebar.attentionFor(file)).toBe("failed");
    expect(row().classList.contains("failed")).toBe(true);
    expect(row().classList.contains("waiting")).toBe(false);

    // A question outranks the older failure: the user must answer it.
    sidebar.setAttention(file, "waiting");
    expect(row().classList.contains("failed")).toBe(false);
    expect(row().classList.contains("waiting")).toBe(true);

    // Seeing the session is what clears it, exactly like unread.
    sidebar.setActive(file);
    expect(sidebar.attentionFor(file)).toBeNull();
    const activeRow = row();
    expect(activeRow.classList.contains("waiting")).toBe(false);
    expect(activeRow.classList.contains("failed")).toBe(false);
  });

  test("the row the user is looking at is never flagged", () => {
    const sidebar = new SessionSidebar(document.getElementById("sessions"), vi.fn(), vi.fn(), {});
    sidebar.projects = [registryProject()];
    sidebar.render();
    sidebar.setActive("/sessions/a.jsonl");
    sidebar.setAttention("/sessions/a.jsonl", "failed");
    expect(sidebar.attentionFor("/sessions/a.jsonl")).toBeNull();
  });

  test("style.css paints running green over blue unread, then failure and waiting", () => {
    const css = readFileSync(join(process.cwd(), "public", "style.css"), "utf8");
    const rule = (selector) => {
      const at = css.indexOf(selector);
      expect(at).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf("}", at));
    };
    // Dr. Lin 2026-11-30 (revised): the dot describes the AGENT. Green while it
    // runs (the same green as a live mirror); blue once it finished and the
    // result is waiting to be read. The two are never the same colour.
    expect(rule(".session-item.unread .session-title::before")).toContain("#3b82f6");
    expect(rule(".session-item.streaming .session-title::before")).toContain("var(--success");
    // Later rule wins the cascade: while both classes are present the running
    // dot stays green until the turn ends.
    const unreadAt = css.indexOf(".session-item.unread .session-title::before");
    const streamingAt = css.indexOf(".session-item.streaming .session-title::before");
    expect(streamingAt).toBeGreaterThan(unreadAt);
    // A failure outranks a merely finished run; a waiting question outranks it.
    expect(rule(".session-item.failed .session-title::before")).toContain("var(--error");
    expect(rule(".session-item.waiting .session-title::before")).toContain("var(--warning");
    expect(css.indexOf(".session-item.failed .session-title::before")).toBeGreaterThan(streamingAt);
    expect(css.indexOf(".session-item.waiting .session-title::before")).toBeGreaterThan(
      css.indexOf(".session-item.failed .session-title::before"),
    );
  });

  test("style.css renders the open-session error slot as an error, not plain text", () => {
    // Dr. Lin 2026-12-09: delete refusals ("cannot verify a running
    // session's file") read as ordinary black text — the slot must carry
    // the error colour.
    const css = readFileSync(join(process.cwd(), "public", "style.css"), "utf8");
    const at = css.indexOf(".tabs-open-error {");
    expect(at).toBeGreaterThan(-1);
    expect(css.slice(at, css.indexOf("}", at))).toContain("var(--error");
  });

  test("style.css keeps the same scheme on the tab lights and paints nothing by default", () => {
    const css = readFileSync(join(process.cwd(), "public", "style.css"), "utf8");
    const rule = (selector) => {
      const at = css.indexOf(selector);
      expect(at).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf("}", at));
    };
    // A tab without a task state paints nothing at all.
    expect(rule(".chat-tab-status {")).toContain("background: transparent");
    // Dr. Lin 2026-12-06: running is BLUE, finished-but-unread is GREEN,
    // failed is red and a waiting user request is ORANGE — the same four
    // colours on the tab, the project row and the toolbar tag.
    expect(rule('.chat-tab-status[data-state="working"]')).toContain("#3b82f6");
    expect(rule('.chat-tab-status[data-state="unread"]')).toContain("var(--success");
    expect(rule('.chat-tab-status[data-state="failed"]')).toContain("var(--error");
    expect(rule('.chat-tab-status[data-state="waiting"]')).toContain("#fb923c");
    // The left project row uses the very same mapping …
    expect(rule('.project-task-dot[data-state="working"]')).toContain("#3b82f6");
    expect(rule('.project-task-dot[data-state="unread"]')).toContain("var(--success");
    expect(rule('.project-task-dot[data-state="failed"]')).toContain("var(--error");
    expect(rule('.project-task-dot[data-state="waiting"]')).toContain("#fb923c");
    // … and the toolbar is a coloured TEXT TAG, not a dot.
    expect(css).not.toContain(".header-task-dot");
    for (const state of ["waiting", "failed", "working", "unread"]) {
      expect(rule(`.header-task-tag[data-state="${state}"]`)).toContain("color:");
    }
    // Unknown is a light of its own, never "no light".
    expect(rule('.chat-tab-status[data-state="unknown"]')).toContain("dashed");
    // Project rows and the toolbar never draw a grey placeholder ring for an
    // unconfirmed rollup (spec §2.2.4/A40): they simply show no task light.
    expect(css).not.toContain('.project-task-dot[data-state="unknown"]');
    expect(css).not.toContain('.header-task-dot[data-state="unknown"]');
  });
});
