// ABOUTME: Unit tests for the Info panel view (session file row + session tree).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { InfoPanel } from "./info-panel.js";

const t = (key, params = {}) => {
  const dict = {
    "infoPanel.title": "Info",
    "infoPanel.copyPath": "Copy path",
    "infoPanel.copied": "Copied",
    "infoPanel.copyFailed": "Copy failed",
    "infoPanel.sessionHistory": "Session history",
    "infoPanel.historyTruncated": "Some history content wasn't loaded.",
    "infoPanel.loadingHistory": "Loading history…",
    "infoPanel.activePath": "Active path",
    "infoPanel.branch": "Branch",
    "infoPanel.turns": "{count} turns",
    "infoPanel.resumeBranch": "Resume branch",
    "infoPanel.refresh": "Refresh session history",
    "infoPanel.resumeStreamingBlocked": "Blocked while streaming",
    "infoPanel.empty": "No messages yet",
    "infoPanel.roleUser": "You",
    "infoPanel.roleAssistant": "Picot",
    "infoPanel.statusError": "Error",
    "infoPanel.statusAborted": "Aborted",
    "infoPanel.imageMessage": "Image",
    "infoPanel.sessionOverview": "This session",
    "infoPanel.sessionTokens": "Session cumulative tokens",
    "infoPanel.sessionCost": "Session cumulative cost estimate",
    "infoPanel.unknown": "Unknown",
    "infoPanel.sessionTotalsNote":
      "Across recorded usage in this session; Compact does not clear it. Cost is an estimate.",
    "infoPanel.sessionTotalsUnavailable":
      "No live session summary is available for this session; cumulative totals are unknown.",
  };
  let out = dict[key] ?? key;
  for (const [name, value] of Object.entries(params)) {
    out = out.replace(`{${name}}`, String(value));
  }
  return out;
};

function u(id, parentId, content) {
  return { type: "message", id, parentId, message: { role: "user", content } };
}
function a(id, parentId, content) {
  return {
    type: "message",
    id,
    parentId,
    message: { role: "assistant", content: [{ type: "text", text: content }], stopReason: "stop" },
  };
}

function makePanel(overrides = {}) {
  const panel = document.createElement("aside");
  const options = {
    panel,
    t,
    onNavigateLeaf: vi.fn(),
    isStreaming: () => false,
    ...overrides,
  };
  const info = new InfoPanel(options);
  return { info, panel };
}
function setRect(el, top, height = 100) {
  el.getBoundingClientRect = () => ({
    top,
    bottom: top + height,
    left: 0,
    right: 0,
    width: 0,
    height,
  });
}
function makeTranscript({ top = 0, scrollTop = 0, scrollHeight = 2000, clientHeight = 500 } = {}) {
  const transcript = document.createElement("div");
  transcript.id = "messages";
  transcript.scrollTop = scrollTop;
  Object.defineProperty(transcript, "scrollHeight", { value: scrollHeight, configurable: true });
  Object.defineProperty(transcript, "clientHeight", { value: clientHeight, configurable: true });
  setRect(transcript, top, clientHeight);
  transcript.scrollTo = vi.fn(({ top: target } = {}) => {
    if (typeof target === "number") transcript.scrollTop = target;
  });
  return transcript;
}

function stubClipboard(writeText = async () => {}) {
  const spy = vi.fn(writeText);
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { writeText: spy },
  });
  return spy;
}

describe("InfoPanel session file section", () => {
  test("shows the session file path with a copy button when no file is known yet", () => {
    const { panel } = makePanel();
    const path = panel.querySelector(".info-panel-path");
    expect(path).not.toBeNull();
    expect(path.textContent).toBe("—");
    // Path surface matches the file sidebar's row (font/colour/ellipsis).
    expect(path.classList.contains("file-sidebar-path")).toBe(true);
    const copy = panel.querySelector(".info-panel-copy");
    expect(copy).not.toBeNull();
    expect(copy.getAttribute("aria-label")).toBe("Copy path");
  });

  test("updateSessionFile updates the path text and title", () => {
    const { info, panel } = makePanel();
    info.updateSessionFile("/sessions/2026-09-25T10-00-00-000Z_abc.jsonl");
    const path = panel.querySelector(".info-panel-path");
    expect(path.textContent).toBe("/sessions/2026-09-25T10-00-00-000Z_abc.jsonl");
    expect(path.title).toBe("/sessions/2026-09-25T10-00-00-000Z_abc.jsonl");
  });

  test("copy writes the full session file path and swaps the label", async () => {
    const writeText = stubClipboard();
    const { info, panel } = makePanel();
    info.updateSessionFile("/sessions/abc.jsonl");

    panel.querySelector(".info-panel-copy").click();
    await Promise.resolve();
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledWith("/sessions/abc.jsonl");
    const copy = panel.querySelector(".info-panel-copy");
    expect(copy.getAttribute("aria-label")).toBe("Copied");
    expect(copy.title).toBe("Copied");
  });

  test("a refused clipboard write reports the failure instead of claiming a copy", async () => {
    stubClipboard(async () => {
      throw new Error("denied");
    });
    const { info, panel } = makePanel();
    info.updateSessionFile("/sessions/abc.jsonl");

    panel.querySelector(".info-panel-copy").click();
    await Promise.resolve();
    await Promise.resolve();

    expect(panel.querySelector(".info-panel-copy").getAttribute("aria-label")).toBe("Copy failed");
  });

  test("no copy without a session file", async () => {
    const writeText = stubClipboard();
    const { panel } = makePanel();
    panel.querySelector(".info-panel-copy").click();
    await Promise.resolve();
    expect(writeText).not.toHaveBeenCalled();
  });
});

describe("InfoPanel session history", () => {
  const entries = [
    u("u1", null, "JWT or cookie?"),
    a("a1", "u1", "Recommendation"),
    u("jwt", "a1", "Implement JWT"),
    a("jwtA", "jwt", "JWT done"),
    u("cookie", "a1", "Implement cookie"),
    a("cookieA", "cookie", "Cookie done"),
  ];

  test("active path nodes are buttons; inactive branch collapses to a summary", () => {
    const { panel } = makePanel();
    const info = new InfoPanel({
      panel,
      actions: { apps: [], copyWorkspacePath: async () => "", openWorkspaceInApp: async () => {} },
      t,
      onNavigateLeaf: () => {},
      isStreaming: () => false,
    });
    info.updateTree({ entries, leafId: "jwtA" });

    const activeRows = [...panel.querySelectorAll(".info-panel-row.active")];
    expect(activeRows.map((r) => r.dataset.entryId)).toEqual(["u1", "jwt"]);
    expect(activeRows.every((r) => r.tagName === "BUTTON")).toBe(true);
    expect(activeRows[0].querySelector(".info-panel-preview").textContent).toBe("JWT or cookie?");
    expect(activeRows[0].querySelector(".info-panel-answer-preview").textContent).toBe(
      "Recommendation",
    );
    // Every row under the role=tree container carries treeitem semantics.
    expect(activeRows.every((r) => r.getAttribute("role") === "treeitem")).toBe(true);

    const summary = panel.querySelector(".info-panel-branch-summary");
    expect(summary).not.toBeNull();
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(summary.textContent).toContain("1 turns"); // head user only in this subtree
    // Collapsed: no inactive rows in DOM yet.
    expect(panel.querySelector(".info-panel-row.inactive")).toBeNull();
  });

  test("expanding a branch reveals inactive non-navigable rows", () => {
    const { info, panel } = (() => {
      const made = makePanel({
        actions: {
          apps: [],
          copyWorkspacePath: async () => "",
          openWorkspaceInApp: async () => {},
        },
      });
      return made;
    })();
    info.updateTree({ entries, leafId: "jwtA" });
    panel.querySelector(".info-panel-branch-summary").click();

    const summary = panel.querySelector(".info-panel-branch-summary");
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    const inactive = [...panel.querySelectorAll(".info-panel-row.inactive")];
    expect(inactive.map((r) => r.dataset.entryId)).toEqual(["cookie"]);
    expect(inactive[0].querySelector(".info-panel-answer-preview").textContent).toBe("Cookie done");
    // Inactive rows are divs (not focusable fake buttons) and aria-disabled.
    expect(inactive.every((r) => r.tagName === "DIV")).toBe(true);
    expect(inactive.every((r) => r.getAttribute("aria-disabled") === "true")).toBe(true);
  });

  test("resume appears only on the expanded inactive leaf and fires onNavigateLeaf", () => {
    const onNavigateLeaf = vi.fn();
    const info = new InfoPanel({
      panel: document.createElement("aside"),
      actions: { apps: [], copyWorkspacePath: async () => "", openWorkspaceInApp: async () => {} },
      t,
      onNavigateLeaf,
      isStreaming: () => false,
    });
    info.updateTree({ entries, leafId: "jwtA" });
    info.panel.querySelector(".info-panel-branch-summary").click();

    const resumes = [...info.panel.querySelectorAll(".info-panel-resume")];
    expect(resumes.map((r) => r.closest(".info-panel-row").dataset.entryId)).toEqual(["cookie"]);
    resumes[0].click();
    expect(onNavigateLeaf).toHaveBeenCalledWith("cookieA");
  });

  test("resume is disabled while streaming", () => {
    let streaming = true;
    const info = new InfoPanel({
      panel: document.createElement("aside"),
      actions: { apps: [], copyWorkspacePath: async () => "", openWorkspaceInApp: async () => {} },
      t,
      onNavigateLeaf: () => {},
      isStreaming: () => streaming,
    });
    info.updateTree({ entries, leafId: "jwtA" });
    info.panel.querySelector(".info-panel-branch-summary").click();
    const resume = info.panel.querySelector(".info-panel-resume");
    expect(resume.disabled).toBe(true);
    resume.click();
    // Re-enable and re-render: clicking now navigates.
    streaming = false;
    info.updateTree({ entries, leafId: "jwtA" });
    info.expandedBranches.add("cookie");
    info._renderTree();
    expect(info.panel.querySelector(".info-panel-resume").disabled).toBe(false);
  });

  test("clicking a leading assistant row locates its nearest anchored ancestor", async () => {
    // A pre-user assistant has no turn row of its own to anchor on; clicking
    // a row without an exact transcript anchor still locates via its nearest
    // rendered ancestor, never silently no-op.
    const anchor = document.createElement("div");
    anchor.dataset.entryId = "lead-1";
    const transcript = makeTranscript();
    transcript.append(anchor);
    const searchHit = anchor.cloneNode();
    searchHit.scrollIntoView = vi.fn();
    document.body.append(searchHit, transcript);
    try {
      const info = makePanel().info;
      info.updateTree({
        entries: [
          {
            type: "message",
            id: "lead-1",
            parentId: null,
            message: { role: "assistant", content: [], stopReason: "error" },
          },
          {
            type: "message",
            id: "lead-2",
            parentId: "lead-1",
            message: { role: "assistant", content: [], stopReason: "error" },
          },
        ],
        leafId: "lead-2",
      });
      const row = [...info.panel.querySelectorAll(".info-panel-row")].find(
        (r) => r.dataset.entryId === "lead-2",
      );
      expect(row).not.toBeNull();
      row.click();
      await Promise.resolve();
      expect(transcript.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
      expect(anchor.classList.contains("info-panel-flash")).toBe(true);
    } finally {
      expect(searchHit.scrollIntoView).not.toHaveBeenCalled();
      transcript.remove();
      searchHit.remove();
    }
  });

  test("clicking an active turn row selects it and aligns its message to the visible top", async () => {
    const target = document.createElement("div");
    target.dataset.entryId = "jwt";
    setRect(target, 420);
    const transcript = makeTranscript({ top: 0, scrollTop: 100 });
    transcript.append(target);
    document.body.append(transcript);
    try {
      const info = new InfoPanel({
        panel: document.createElement("aside"),
        actions: {
          apps: [],
          copyWorkspacePath: async () => "",
          openWorkspaceInApp: async () => {},
        },
        t,
        onNavigateLeaf: () => {},
        isStreaming: () => false,
      });
      info.updateTree({ entries, leafId: "jwtA" });
      const row = [...info.panel.querySelectorAll(".info-panel-row.active")].find(
        (r) => r.dataset.entryId === "jwt",
      );
      row.click();
      await Promise.resolve();
      expect(row.classList.contains("selected")).toBe(true);
      // delta = 420 - 0; target = 100 + 420 = 520, below maxScrollTop (1500).
      expect(transcript.scrollTo).toHaveBeenCalledWith({ top: 520, behavior: "smooth" });
      expect(target.classList.contains("info-panel-flash")).toBe(true);
    } finally {
      transcript.remove();
    }
  });

  test("InfoPanel aligns below a floating header and clamps at the bottom", async () => {
    const target = document.createElement("div");
    target.dataset.entryId = "jwt";
    setRect(target, 1200);
    const transcript = makeTranscript({
      top: 0,
      scrollTop: 50,
      scrollHeight: 1200,
      clientHeight: 500,
    });
    transcript.append(target);
    const headerEl = document.createElement("header");
    headerEl.getBoundingClientRect = () => ({ top: 0, bottom: 48 });
    document.body.append(transcript);
    try {
      const info = new InfoPanel({
        panel: document.createElement("aside"),
        t,
        onNavigateLeaf: () => {},
        isStreaming: () => false,
        scrollContainer: transcript,
        scrollHeaderEl: headerEl,
      });
      info.updateTree({ entries, leafId: "jwtA" });
      const row = info.panel.querySelector('.info-panel-row[data-entry-id="jwt"]');
      row.click();
      await Promise.resolve();
      // maxScrollTop = 1200 - 500 = 700; raw target = 50 + (1200 - 48) = 1202.
      expect(transcript.scrollTo).toHaveBeenCalledWith({ top: 700, behavior: "smooth" });
    } finally {
      transcript.remove();
    }
  });

  test("InfoPanel delegates the top-aligned scroll to a provided scrollOwner", async () => {
    const target = document.createElement("div");
    target.dataset.entryId = "jwt";
    setRect(target, 420);
    const transcript = makeTranscript({ top: 0, scrollTop: 100 });
    transcript.append(target);
    const scrollOwner = { scrollTo: vi.fn() };
    document.body.append(transcript);
    try {
      const info = new InfoPanel({
        panel: document.createElement("aside"),
        t,
        onNavigateLeaf: () => {},
        isStreaming: () => false,
        scrollContainer: transcript,
        scrollOwner,
      });
      info.updateTree({ entries, leafId: "jwtA" });
      info.panel.querySelector('.info-panel-row[data-entry-id="jwt"]').click();
      await Promise.resolve();
      expect(scrollOwner.scrollTo).toHaveBeenCalledWith(520, { smooth: true });
      expect(target.classList.contains("info-panel-flash")).toBe(true);
    } finally {
      transcript.remove();
    }
  });

  test("InfoPanel skips the scroll when the transcript container has no layout", async () => {
    const target = document.createElement("div");
    target.dataset.entryId = "jwt";
    setRect(target, 420);
    const transcript = makeTranscript({ scrollHeight: 0, clientHeight: 0 });
    transcript.append(target);
    const scrollOwner = { scrollTo: vi.fn() };
    target.scrollIntoView = vi.fn();
    document.body.append(transcript);
    try {
      const info = new InfoPanel({
        panel: document.createElement("aside"),
        t,
        onNavigateLeaf: () => {},
        isStreaming: () => false,
        scrollContainer: transcript,
        scrollOwner,
      });
      info.updateTree({ entries, leafId: "jwtA" });
      info.panel.querySelector('.info-panel-row[data-entry-id="jwt"]').click();
      await Promise.resolve();
      expect(scrollOwner.scrollTo).not.toHaveBeenCalled();
      expect(target.scrollIntoView).not.toHaveBeenCalled();
    } finally {
      transcript.remove();
    }
  });

  test("turn row shows error/aborted status as a badge, not a separate row", () => {
    const { info, panel } = makePanel();
    info.updateTree({
      entries: [
        u("u1", null, "Run tests"),
        {
          type: "message",
          id: "boom",
          parentId: "u1",
          message: { role: "assistant", content: [], stopReason: "error" },
        },
      ],
      leafId: "boom",
    });
    const rows = [...panel.querySelectorAll(".info-panel-row")];
    expect(rows.map((r) => r.dataset.entryId)).toEqual(["u1"]);
    expect(rows[0].classList.contains("status-error")).toBe(true);
    const badge = rows[0].querySelector(".info-panel-status-badge");
    expect(badge.textContent).toBe("Error");
    expect(rows[0].querySelector(".info-panel-answer-preview")).toBeNull();
    expect(rows[0].getAttribute("aria-label")).toContain("Error");
  });

  test("turn row shows answer preview and aborted badge from the last assistant", () => {
    const { info, panel } = makePanel();
    info.updateTree({
      entries: [
        u("u1", null, "Combine"),
        a("a1", "u1", "partial answer"),
        {
          type: "message",
          id: "cut",
          parentId: "a1",
          message: { role: "assistant", content: [], stopReason: "aborted" },
        },
      ],
      leafId: "cut",
    });
    const row = panel.querySelector(".info-panel-row");
    expect(row.dataset.entryId).toBe("u1");
    expect(row.querySelector(".info-panel-answer-preview").textContent).toBe("partial answer");
    expect(row.querySelector(".info-panel-status-badge").textContent).toBe("Aborted");
    expect(row.classList.contains("status-aborted")).toBe(true);
    expect(row.getAttribute("aria-label")).toContain("partial answer");
    expect(row.getAttribute("aria-label")).toContain("Aborted");
  });

  test("empty tree renders the empty state", () => {
    const info = new InfoPanel({
      panel: document.createElement("aside"),
      actions: { apps: [], copyWorkspacePath: async () => "", openWorkspaceInApp: async () => {} },
      t,
      onNavigateLeaf: () => {},
      isStreaming: () => false,
    });
    info.updateTree({ entries: [], leafId: null });
    expect(info.panel.querySelector(".info-panel-tree-empty").textContent).toBe("No messages yet");
  });

  test("history heading leaves refresh control to shared sidebar toolbar", () => {
    const info = new InfoPanel({
      panel: document.createElement("aside"),
      actions: { apps: [], copyWorkspacePath: async () => "", openWorkspaceInApp: async () => {} },
      t,
      onNavigateLeaf: () => {},
      isStreaming: () => false,
    });
    expect(info.panel.querySelector(".info-panel-refresh-btn")).toBeNull();
  });

  test("stale expand state is pruned when the tree changes", () => {
    const info = new InfoPanel({
      panel: document.createElement("aside"),
      actions: { apps: [], copyWorkspacePath: async () => "", openWorkspaceInApp: async () => {} },
      t,
      onNavigateLeaf: () => {},
      isStreaming: () => false,
    });
    info.updateTree({ entries, leafId: "jwtA" });
    info.expandedBranches.add("cookie");
    info.expandedBranches.add("vanished-branch");
    info.updateTree({ entries, leafId: "cookieA" }); // resume flips the tree
    expect(info.expandedBranches.has("vanished-branch")).toBe(false);
    // "cookie" is now on the active path — no longer a branch anchor either.
    expect(info.expandedBranches.has("cookie")).toBe(false);
  });

  test("current leaf row carries the marker class", () => {
    const info = new InfoPanel({
      panel: document.createElement("aside"),
      actions: { apps: [], copyWorkspacePath: async () => "", openWorkspaceInApp: async () => {} },
      t,
      onNavigateLeaf: () => {},
      isStreaming: () => false,
    });
    info.updateTree({ entries, leafId: "jwtA" });
    const current = info.panel.querySelector(".info-panel-row.current-leaf");
    expect(current.dataset.entryId).toBe("jwt");
    // The current-leaf state must reach assistive technology, not just CSS.
    expect(current.getAttribute("aria-current")).toBe("true");
    // Exactly one row is marked current.
    expect(
      [...info.panel.querySelectorAll(".info-panel-row")].filter(
        (r) => r.getAttribute("aria-current") === "true",
      ).length,
    ).toBe(1);
  });
  test("a truncated snapshot shows the partial-history notice under the heading", () => {
    const { info, panel } = makePanel();
    info.updateTree({ entries, leafId: "jwtA", truncated: true });
    const notice = panel.querySelector(".info-panel-truncated-notice");
    expect(notice).not.toBeNull();
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe("Some history content wasn't loaded.");
    const heading = panel.querySelector(".info-panel-history-heading");
    expect(heading.nextElementSibling).toBe(notice);
  });

  test("a truncated snapshot offers no Resume for inactive leaves", () => {
    const { info, panel } = makePanel();
    info.updateTree({ entries, leafId: "jwtA", truncated: true });
    panel.querySelector(".info-panel-branch-summary").click();
    const inactive = [...panel.querySelectorAll(".info-panel-row.inactive")];
    expect(inactive.map((r) => r.dataset.entryId)).toEqual(["cookie"]);
    expect(panel.querySelector(".info-panel-resume")).toBeNull();
  });

  test("a full refresh clears the truncated notice and restores Resume", () => {
    const { info, panel } = makePanel();
    info.updateTree({ entries, leafId: "jwtA", truncated: true });
    expect(panel.querySelector(".info-panel-truncated-notice").hidden).toBe(false);
    info.updateTree({ entries, leafId: "jwtA" });
    expect(panel.querySelector(".info-panel-truncated-notice").hidden).toBe(true);
    panel.querySelector(".info-panel-branch-summary").click();
    expect(panel.querySelector(".info-panel-resume")).not.toBeNull();
  });

  test("a truncated snapshot's active rows still locate by entryId", async () => {
    const target = document.createElement("div");
    target.dataset.entryId = "jwt";
    setRect(target, 300);
    const transcript = makeTranscript();
    transcript.append(target);
    document.body.append(transcript);
    try {
      const { info, panel } = makePanel();
      info.updateTree({ entries, leafId: "jwtA", truncated: true });
      const row = [...panel.querySelectorAll(".info-panel-row.active")].find(
        (r) => r.dataset.entryId === "jwt",
      );
      row.click();
      await Promise.resolve();
      expect(transcript.scrollTo).toHaveBeenCalledWith({ top: 300, behavior: "smooth" });
    } finally {
      transcript.remove();
    }
  });

  test("loading with no tree shows the loading notice instead of the empty state", () => {
    const { info, panel } = makePanel();
    info.setTreeLoading(true);
    const notice = panel.querySelector(".info-panel-loading-notice");
    expect(notice).not.toBeNull();
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe("Loading history…");
    expect(notice.getAttribute("role")).toBe("status");
    expect(panel.querySelector(".info-panel-tree-empty")).toBeNull();
    expect(panel.querySelector(".info-panel-tree-scroll").getAttribute("aria-busy")).toBe("true");
  });

  test("clearing loading restores the empty state", () => {
    const { info, panel } = makePanel();
    info.setTreeLoading(true);
    info.setTreeLoading(false);
    expect(panel.querySelector(".info-panel-loading-notice").hidden).toBe(true);
    expect(panel.querySelector(".info-panel-tree-empty").textContent).toBe("No messages yet");
    expect(panel.querySelector(".info-panel-tree-scroll").hasAttribute("aria-busy")).toBe(false);
  });

  test("loading over an existing tree keeps the rows visible", () => {
    const { info, panel } = makePanel();
    info.updateTree({ entries, leafId: "jwtA" });
    info.setTreeLoading(true);
    expect(panel.querySelector(".info-panel-loading-notice").hidden).toBe(false);
    expect(panel.querySelectorAll(".info-panel-row.active").length).toBe(2);
    info.setTreeLoading(false);
    expect(panel.querySelector(".info-panel-loading-notice").hidden).toBe(true);
    expect(panel.querySelectorAll(".info-panel-row.active").length).toBe(2);
  });

  test("the truncated notice survives a loading cycle", () => {
    const { info, panel } = makePanel();
    info.updateTree({ entries, leafId: "jwtA", truncated: true });
    info.setTreeLoading(true);
    expect(panel.querySelector(".info-panel-truncated-notice").hidden).toBe(false);
    info.setTreeLoading(false);
    expect(panel.querySelector(".info-panel-truncated-notice").hidden).toBe(false);
  });
});

describe("InfoPanel selection", () => {
  const entries = [
    u("u1", null, "JWT or cookie?"),
    a("a1", "u1", "Recommendation"),
    u("jwt", "a1", "Implement JWT"),
    a("jwtA", "jwt", "JWT done"),
    u("cookie", "a1", "Implement cookie"),
    a("cookieA", "cookie", "Cookie done"),
  ];

  function makeSelectionPanel(overrides = {}) {
    return makePanel({
      actions: { apps: [], copyWorkspacePath: async () => "", openWorkspaceInApp: async () => {} },
      ...overrides,
    });
  }

  function rowEl(panel, id) {
    return panel.querySelector(`.info-panel-row[data-entry-id="${id}"]`);
  }

  // jsdom has no Element.scrollIntoView; patch it for the duration of one
  // test body so scroll assertions survive re-renders (fresh row elements).
  function withScrollIntoViewStub(fn) {
    const proto = Element.prototype;
    const original = proto.scrollIntoView;
    const stub = vi.fn();
    proto.scrollIntoView = stub;
    try {
      return fn(stub);
    } finally {
      if (original === undefined) delete proto.scrollIntoView;
      else proto.scrollIntoView = original;
    }
  }

  test("selectEntry applies .selected to the matching row and moves it between rows", () => {
    const { info, panel } = makeSelectionPanel();
    info.updateTree({ entries, leafId: "jwtA" });

    info.selectEntry("jwt");
    expect(rowEl(panel, "jwt").classList.contains("selected")).toBe(true);
    expect(rowEl(panel, "u1").classList.contains("selected")).toBe(false);

    info.selectEntry("u1");
    expect(rowEl(panel, "u1").classList.contains("selected")).toBe(true);
    expect(rowEl(panel, "jwt").classList.contains("selected")).toBe(false);
  });

  test("selectEntry(null) clears the selection from every row", () => {
    const { info, panel } = makeSelectionPanel();
    info.updateTree({ entries, leafId: "jwtA" });
    info.selectEntry("jwt");
    info.selectEntry(null);
    expect(info.selectedEntryId).toBeNull();
    expect(panel.querySelectorAll(".info-panel-row.selected")).toHaveLength(0);
  });

  test("clicking an active row selects it; clicking another moves the selection", () => {
    const { info, panel } = makeSelectionPanel();
    info.updateTree({ entries, leafId: "jwtA" });

    rowEl(panel, "jwt").click();
    expect(rowEl(panel, "jwt").classList.contains("selected")).toBe(true);

    rowEl(panel, "u1").click();
    expect(rowEl(panel, "u1").classList.contains("selected")).toBe(true);
    expect(rowEl(panel, "jwt").classList.contains("selected")).toBe(false);
  });

  test("a live selection suppresses the current-leaf highlight until cleared", () => {
    // Two simultaneous accent backgrounds (current-leaf 16% + selected 24%)
    // read as two highlights; the session-position marker yields while the
    // user's selection is live. Deliberate deviation from upstream's
    // identical-CSS double highlight (Dr. Lin's UX call).
    const { info, panel } = makeSelectionPanel();
    info.updateTree({ entries, leafId: "jwtA" });
    const treeScroll = panel.querySelector(".info-panel-tree-scroll");
    expect(rowEl(panel, "jwt").classList.contains("current-leaf")).toBe(true);
    expect(treeScroll.classList.contains("has-selection")).toBe(false);

    info.selectEntry("u1");
    expect(treeScroll.classList.contains("has-selection")).toBe(true);

    // Selecting the current leaf's turn itself keeps its (selected) highlight.
    info.selectEntry("jwt");
    expect(treeScroll.classList.contains("has-selection")).toBe(true);

    info.selectEntry(null);
    expect(treeScroll.classList.contains("has-selection")).toBe(false);
  });

  test("clicking an inactive row changes nothing", () => {
    const { info, panel } = makeSelectionPanel();
    info.updateTree({ entries, leafId: "jwtA" });
    info.expandedBranches.add("cookie");
    info.updateTree({ entries, leafId: "jwtA" });

    const inactive = rowEl(panel, "cookie");
    expect(inactive).not.toBeNull();
    inactive.click();
    expect(panel.querySelectorAll(".info-panel-row.selected")).toHaveLength(0);
  });

  test("scrollToSelectedEntry scrolls the selected row into view", () => {
    withScrollIntoViewStub(() => {
      const { info, panel } = makeSelectionPanel();
      info.updateTree({ entries, leafId: "jwtA" });
      info.selectEntry("u1");

      const scrollIntoView = vi.fn();
      rowEl(panel, "u1").scrollIntoView = scrollIntoView;
      info.scrollToSelectedEntry();
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
      expect(info._pendingSelectedScroll).toBe(false);
    });
  });

  test("hidden panel defers the scroll; the next full rebuild consumes it", () => {
    withScrollIntoViewStub((scrollIntoView) => {
      const { info, panel } = makeSelectionPanel();
      panel.classList.add("hidden");
      info.updateTree({ entries, leafId: "jwtA" });

      info.selectEntry("u1");
      info.scrollToSelectedEntry(); // panel hidden → latches the pending scroll
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(info._pendingSelectedScroll).toBe(true);

      panel.classList.remove("hidden");
      info.updateTree({ entries, leafId: "jwtA" }); // rebuild consumes the latch
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(info._pendingSelectedScroll).toBe(false);
      // The rebuilt rows re-apply the selection from selectedEntryId.
      expect(rowEl(panel, "u1").classList.contains("selected")).toBe(true);
    });
  });

  test("selected row hidden behind a collapsed branch defers until a rebuild shows it", () => {
    withScrollIntoViewStub((scrollIntoView) => {
      const { info, panel } = makeSelectionPanel();
      info.updateTree({ entries, leafId: "jwtA" });

      info.selectEntry("cookie"); // lives in the collapsed branch — no row in DOM
      expect(rowEl(panel, "cookie")).toBeNull();
      info.scrollToSelectedEntry();
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(info._pendingSelectedScroll).toBe(true);

      info.expandedBranches.add("cookie");
      info.updateTree({ entries, leafId: "jwtA" }); // rebuild consumes the latch now that the row exists
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(rowEl(panel, "cookie").classList.contains("selected")).toBe(true);
    });
  });

  test("scrollToSelectedEntry without a selection is a no-op that never latches", () => {
    const { info } = makeSelectionPanel();
    info.updateTree({ entries, leafId: "jwtA" });
    info.scrollToSelectedEntry();
    expect(info._pendingSelectedScroll).toBe(false);
  });

  test("unknown entry id marks no row and never throws", () => {
    const { info, panel } = makeSelectionPanel();
    info.updateTree({ entries, leafId: "jwtA" });
    info.selectEntry("ghost-id");
    expect(panel.querySelectorAll(".info-panel-row.selected")).toHaveLength(0);

    expect(() => info.scrollToSelectedEntry()).not.toThrow();
    // A rebuild with the ghost id still absent stays silent and keeps latching.
    expect(() => info.updateTree({ entries, leafId: "jwtA" })).not.toThrow();
    expect(panel.querySelectorAll(".info-panel-row.selected")).toHaveLength(0);
  });
});

// ── F3/F5: loading toggles and redraws must preserve focus and row identity;
// truncated snapshots omit incomplete turn counts (Resume already disabled).
describe("InfoPanel focus retention and truncated counts (F3/F5)", () => {
  function threeEntries() {
    return [u("u1", null, "first"), a("a1", "u1", "answer"), u("u2", "a1", "second")];
  }

  test("F3: setTreeLoading does not destroy the focused row node", () => {
    const { info, panel } = makePanel();
    document.body.append(panel);
    try {
      info.updateTree({ entries: threeEntries(), leafId: "u2" });
      const row = panel.querySelector('[data-entry-id="u1"]');
      expect(row.tagName).toBe("BUTTON");
      row.focus();
      expect(document.activeElement).toBe(row);
      info.setTreeLoading(true);
      expect(document.activeElement).toBe(row);
      expect(row.isConnected).toBe(true);
      info.setTreeLoading(false);
      expect(document.activeElement).toBe(row);
    } finally {
      panel.remove();
    }
  });

  test("F3: a same-session redraw restores focus to the same entry control", () => {
    const { info, panel } = makePanel();
    document.body.append(panel);
    try {
      info.updateTree({ entries: threeEntries(), leafId: "u2" });
      panel.querySelector('[data-entry-id="u1"]').focus();
      info.updateTree({ entries: threeEntries(), leafId: "u2" });
      expect(document.activeElement?.dataset?.entryId).toBe("u1");
    } finally {
      panel.remove();
    }
  });

  test("F3: a redraw never steals focus from outside the panel", () => {
    const { info } = makePanel();
    const outside = document.createElement("button");
    document.body.append(outside);
    info.updateTree({ entries: threeEntries(), leafId: "u2" });
    outside.focus();
    info.updateTree({ entries: threeEntries(), leafId: "u2" });
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  test("F5: a truncated tree shows the branch label without an incomplete turn count", () => {
    const { info, panel } = makePanel();
    const entries = [
      u("u1", null, "root"),
      a("a1", "u1", "active"),
      u("b1", "a1", "side branch question"),
      a("b2", "b1", "side answer"),
    ];
    info.updateTree({ entries, leafId: "a1", truncated: true });
    const summary = panel.querySelector(".info-panel-branch-summary");
    expect(summary).toBeTruthy();
    expect(summary.textContent).toContain("Branch");
    expect(summary.textContent).not.toContain("turns");
    expect(panel.querySelector(".info-panel-resume")).toBeNull();
    // Full snapshot restores count and Resume eligibility (on expand).
    info.updateTree({ entries, leafId: "a1", truncated: false });
    const full = panel.querySelector(".info-panel-branch-summary");
    expect(full.textContent).toContain("turns");
  });
});

describe("InfoPanel session totals overview", () => {
  test("shows unknown cumulative totals by default above the history section", () => {
    const { info, panel } = makePanel();
    const overview = panel.querySelector(".info-panel-overview");
    const history = panel.querySelector(".info-panel-history");
    expect(overview).toBeTruthy();
    expect(overview.textContent).toContain("This session");
    expect(overview.textContent).toContain("Session cumulative tokens");
    expect(overview.textContent).toContain("Session cumulative cost estimate");
    expect(overview.textContent.match(/Unknown/g)?.length).toBeGreaterThanOrEqual(2);
    expect(
      Boolean(overview.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(info).toBeTruthy();
  });

  test("renders known totals separately and notes the source", () => {
    const { info, panel } = makePanel();
    info.updateSessionFile("/tmp/s1.jsonl");
    info.setSessionTotals({ totalTokens: 1_840_000, cost: 2.84 });
    const overview = panel.querySelector(".info-panel-overview");
    expect(overview.textContent).toContain("1.84M");
    expect(overview.textContent).toContain("$2.84");
    expect(overview.textContent).not.toContain("Unknown");
    expect(overview.textContent).toContain("Compact does not clear it");
  });

  test("resets totals to unknown on a new session and when the confirmed file changes", () => {
    const { info, panel } = makePanel();
    info.updateSessionFile("/tmp/s1.jsonl");
    info.setSessionTotals({ totalTokens: 1000, cost: 0.5 });
    expect(panel.querySelector(".info-panel-overview").textContent).toContain("1k");
    info.resetTreeForNewSession("/tmp/s2.jsonl");
    let overview = panel.querySelector(".info-panel-overview");
    expect(overview.textContent.match(/Unknown/g)?.length).toBeGreaterThanOrEqual(2);
    info.setSessionTotals({ totalTokens: 2000, cost: 0.7 });
    info.updateSessionFile("/tmp/s3.jsonl");
    overview = panel.querySelector(".info-panel-overview");
    expect(overview.textContent.match(/Unknown/g)?.length).toBeGreaterThanOrEqual(2);
    expect(overview.textContent).toContain("No live session summary");
  });
});

describe("InfoPanel history row spacing", () => {
  test("history rows keep slightly more breathing room above and below", () => {
    const css = readFileSync(resolve("public/info-panel.css"), "utf8");
    const match = css.match(/\.info-panel-row,\s*\.info-panel-branch-summary\s*\{([^}]*)\}/);
    expect(match?.[1]).toContain("padding: var(--space-1-5) var(--space-1)");
  });
});
