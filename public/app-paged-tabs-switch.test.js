// ABOUTME: jsdom integration tests for paged main chat in multi-tab mode:
// ABOUTME: first switch to an open tab renders history despite snapshot/leaf
// ABOUTME: races, and Info tree identity follows the adopted session.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));

const W1_ID = "w1-uuid";
const W1 = "/w1";
const S1 = "/sessions/s1.jsonl";
const S2 = "/sessions/s2.jsonl";
const S3 = "/sessions/s3.jsonl";
const TARGET2 = { workspaceId: W1_ID, sessionId: "s2", instanceId: "inst-two" };

const wsInstances = [];
const pageRequests = [];
const treeRequests = [];
const navigationRequests = [];
const snapshotRequests = [];
const fullRequests = [];
const runtimeRequests = [];
const answeredSnapshots = new Set();
let sequence = 0;

const harness = {
  tabsDoc: null,
  workspaces: [{ workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false }],
  instances: [],
  instancesOnCommit: [],
  sessionsByWorkspace: {},
  treeHandler: null,
};

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor() {
    super();
    this.readyState = FakeWebSocket.CONNECTING;
    this.timers = new Set();
    wsInstances.push(this);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    }, 0);
    this.timers.add(timer);
  }

  reply(frame) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.onmessage?.({ data: JSON.stringify(frame) });
    }, 0);
    this.timers.add(timer);
  }

  event(target, event) {
    sequence += 1;
    this.reply({ type: "runtime_event", protocolVersion: 2, sequence, target, event });
  }

  send(raw) {
    const envelope = JSON.parse(raw);
    if (envelope.type === "hello") {
      this.reply({
        type: "hello_ack",
        protocolVersion: 2,
        capabilities: {
          native: true,
          navigation: true,
          git: true,
          terminal: true,
          management: true,
          historyPaging: true,
        },
      });
      return;
    }
    if (envelope.type === "runtime_subscribe") {
      this.reply({ type: "runtime_subscribed", requestId: envelope.requestId });
      return;
    }
    if (envelope.type === "runtime_snapshot_request") {
      snapshotRequests.push(envelope);
      return;
    }
    if (envelope.type === "runtime_request") {
      runtimeRequests.push(envelope);
      this.reply({
        type: "runtime_response",
        requestId: envelope.requestId,
        ok: true,
        response: { success: true, data: {} },
      });
      return;
    }
    if (envelope.type === "data_request") {
      const operation = envelope.operation;
      if (operation === "read_session_messages_page") {
        pageRequests.push(envelope);
        return;
      }
      if (operation === "read_session_navigation") {
        navigationRequests.push(envelope);
        return;
      }
      if (operation === "read_session_tree_meta") {
        treeRequests.push(envelope);
        if (harness.treeHandler) {
          const answer = harness.treeHandler(envelope);
          if (answer?.error) {
            this.reply({ type: "error", requestId: envelope.requestId, error: answer.error });
          } else if (answer?.tree) {
            this.reply({
              type: "data_response",
              requestId: envelope.requestId,
              operation: "read_session_tree_meta",
              tree: answer.tree,
            });
          }
        }
        return;
      }
      if (
        operation === "read_session_messages" ||
        operation === "read_session_tree" ||
        operation === "search_sessions"
      ) {
        fullRequests.push(envelope);
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          operation,
          ...(operation === "search_sessions" ? { results: [] } : { messages: [] }),
        });
        return;
      }
      if (operation === "workspace_sessions") {
        const raw = String(envelope.workspaceId || "");
        const bare = raw.replace(/^(ws|workspace|history|path):/, "");
        const sessions =
          harness.sessionsByWorkspace[raw] ?? harness.sessionsByWorkspace[bare] ?? [];
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          ok: true,
          path: W1,
          dirName: "project",
          sessions,
          sessionCount: sessions.length,
        });
        return;
      }
      this.reply({ type: "data_response", requestId: envelope.requestId, ok: true });
      return;
    }
    if (envelope.type === "host_request") {
      const respond = (response) =>
        this.reply({ type: "host_response", requestId: envelope.requestId, ok: true, response });
      switch (envelope.operation) {
        case "workspace.list":
          respond({ workspaces: harness.workspaces, removed: [] });
          return;
        case "preference.list":
          respond({ preferences: {} });
          return;
        case "runtime_instances":
          respond({
            instances: harness.instances,
            taskFacts: [],
            taskIncarnation: "daemon-a",
            taskSequence: 0,
          });
          return;
        case "session_task_viewed":
          respond({ sequence: 1 });
          return;
        case "preference.get": {
          const key = envelope.args?.key;
          if (key === "ui.chatInterface") {
            respond({ value: "tabs" });
            return;
          }
          if (key === "ui.sessionTabs.lastWorkspace") {
            respond({ value: { workspaceId: W1_ID } });
            return;
          }
          if (String(key || "").startsWith("ui.sessionTabs.project.")) {
            respond({ value: harness.tabsDoc });
            return;
          }
          respond({ value: null });
          return;
        }
        case "preference.set":
        case "session_tabs_put":
          respond({ ok: true, revision: 2 });
          return;
        case "session_files_status":
          respond({
            statuses: (envelope.args?.filePaths || []).map((path) => ({
              path,
              state: "present",
            })),
          });
          return;
        case "session_run_observation_get":
          respond({ observation: null, degraded: false });
          return;
        case "workspace_target_prepare": {
          if (envelope.args?.bindOnly) {
            respond({
              classification: "cross",
              transitionGeneration: 210,
              targetWorkspaceId: W1_ID,
              targetSessionId: null,
              targetOrigin: `${globalThis.location.origin}/workspaces/${W1_ID}`,
            });
            return;
          }
          const sessionPath = envelope.args?.sessionPath || "";
          const match = /\/sessions\/([^/]+)\.jsonl$/.exec(sessionPath);
          const sessionId = match ? match[1] : "s1";
          const live = harness.instances.find((item) => item.sessionId === sessionId);
          respond({
            classification: "same",
            transitionGeneration: 200,
            targetOrigin: `${globalThis.location.origin}/workspaces/${W1_ID}/sessions/${sessionId}`,
            targetWorkspaceId: W1_ID,
            targetSessionId: sessionId,
            targetInstanceId: live?.instanceId || `inst-${sessionId}`,
            targetCwd: W1,
            historyMode: "paged",
            sessionBytes: 170 * 1024 * 1024,
          });
          return;
        }
        case "workspace_transition_commit":
          if (harness.instancesOnCommit.length > 0) {
            harness.instances = [...harness.instances, ...harness.instancesOnCommit];
            harness.instancesOnCommit = [];
          }
          respond({ workspaceGeneration: 9 });
          return;
        case "workspace_transition_cancel":
          respond({ cancelled: true });
          return;
        case "ephemeral_bootstrap":
          respond([]);
          return;
        case "git_status":
          this.reply({
            type: "git_command_failed",
            requestId: envelope.requestId,
            workspaceGeneration: envelope.workspaceGeneration,
            error: "not a git repository",
          });
          return;
        default:
          respond({});
      }
    }
  }

  close() {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.readyState = FakeWebSocket.CLOSED;
  }
}

function clearAllCookies() {
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0]?.trim();
    if (name) document.cookie = `${name}=; Max-Age=0; path=/`;
  }
}

beforeEach(async () => {
  wsInstances.length = 0;
  pageRequests.length = 0;
  treeRequests.length = 0;
  navigationRequests.length = 0;
  snapshotRequests.length = 0;
  fullRequests.length = 0;
  runtimeRequests.length = 0;
  answeredSnapshots.clear();
  sequence = 0;
  harness.instancesOnCommit = [];
  const sessionByFile = { [S1]: "s1", [S2]: "s2", [S3]: "s3" };
  harness.treeHandler = (envelope) => {
    if (envelope.sessionFile) {
      const expected = sessionByFile[envelope.sessionFile];
      if (!expected || envelope.sessionId !== expected) {
        return {
          error: {
            code: "session_file_mismatch",
            message: "sessionFile hint does not match this workspace and session",
          },
        };
      }
      return { tree: lightTreeFor(expected) };
    }
    if (!["s1", "s2", "s3"].includes(envelope.sessionId)) {
      return { error: { code: "session_not_found", message: "Session file not found" } };
    }
    return { tree: lightTreeFor(envelope.sessionId) };
  };
  harness.instances = [
    {
      workspaceId: W1_ID,
      sessionId: "s1",
      instanceId: "inst-current",
      sessionFile: S1,
      cwd: W1,
      streaming: false,
    },
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-two",
      sessionFile: S2,
      cwd: W1,
      streaming: false,
    },
  ];
  harness.sessionsByWorkspace = {
    [W1_ID]: [
      { id: "s1", filePath: S1, cwd: W1, name: "First session", mtime: 3 },
      { id: "s2", filePath: S2, cwd: W1, name: "Second session", mtime: 2 },
      { id: "s3", filePath: S3, cwd: W1, name: "Third session", mtime: 1 },
    ],
  };
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s1",
  };
  window.history.pushState(null, "", `/workspaces/${W1_ID}/sessions/s1`);
  document.documentElement.innerHTML = readFileSync(
    join(process.cwd(), "public/index.html"),
    "utf8",
  );
  clearAllCookies();
  document.cookie = "picot-chat-interface-applied=tabs; path=/";
  const storage = new Map();
  const storageApi = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  vi.stubGlobal("localStorage", storageApi);
  vi.stubGlobal("sessionStorage", storageApi);
  globalThis.WebSocket = FakeWebSocket;
  globalThis.fetch = vi.fn(async (input) => {
    const url = String(input);
    if (url === "/locales/en.json") return new Response(JSON.stringify(enMessages));
    if (url.startsWith("/v2/bootstrap")) {
      return new Response(
        JSON.stringify({
          workspaceId: W1_ID,
          sessionId: "s1",
          instanceId: "inst-current",
          workspaceGeneration: 9,
        }),
      );
    }
    return new Response(JSON.stringify({}), { status: 404 });
  });
  globalThis.__TAURI__ = {
    core: {
      invoke: vi.fn(async () => ({ occupancy: [], stopped: true })),
    },
  };
  await initI18n();
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  globalThis.requestAnimationFrame = (callback) => {
    callback();
    return 1;
  };
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  window.matchMedia = vi.fn(() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  for (const socket of wsInstances) socket.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.replaceChildren();
  clearAllCookies();
  delete globalThis.WebSocket;
  delete globalThis.fetch;
  delete globalThis.requestAnimationFrame;
  delete globalThis.ResizeObserver;
  delete globalThis.__TAURI__;
});

async function waitFor(predicate, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

function idle(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function infoPanel() {
  return document.getElementById("info-panel");
}

function lightTreeFor(sessionId) {
  return {
    entries: [
      {
        id: `u-${sessionId}`,
        parentId: null,
        type: "message",
        message: { role: "user", content: `Info ${sessionId}` },
      },
    ],
    leafId: `u-${sessionId}`,
    leafState: "known",
    truncated: false,
    damage: null,
  };
}

function entriesFor(label) {
  return [
    {
      id: `u-${label}`,
      parentId: null,
      type: "message",
      message: { role: "user", content: `prompt ${label}` },
    },
    {
      id: `a-${label}`,
      parentId: `u-${label}`,
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `answer ${label}` }],
      },
    },
  ];
}

function pagesFor(sessionId) {
  return pageRequests.filter(
    (frame) => frame.operation === "read_session_messages_page" && frame.sessionId === sessionId,
  );
}

function answerPage(
  ws,
  request,
  { entries = [], branchGeneration = 0, hasMore = false, before = null } = {},
) {
  ws.reply({
    type: "data_response",
    requestId: request.requestId,
    operation: "read_session_messages_page",
    workspaceId: request.workspaceId,
    sessionId: request.sessionId,
    status: "complete",
    entries,
    turns: [{ start: 0, end: entries.length }],
    before,
    hasMore,
    omitted: false,
    branch: {
      leafState: "known",
      leafId: entries.at(-1)?.id ?? null,
      branchGeneration,
      runtimeInstanceId: request.sessionId === "s2" ? "inst-two" : "inst-current",
      fileId: "1:2",
    },
  });
}

function answerSnapshot(ws, request, { sessionFile, sessionId, historyMode = "paged" }) {
  answeredSnapshots.add(request.requestId);
  ws.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    requestId: request.requestId,
    sequence: ++sequence,
    target: request.target,
    historyMode,
    sessionBytes: historyMode === "paged" ? 170 * 1024 * 1024 : 1024,
    state: {
      lifecycle: "Idle",
      pi: {
        sessionFile,
        sessionId,
        isStreaming: false,
        model: { provider: "anthropic", id: "claude-test" },
      },
      messages: [],
    },
  });
}

async function pendingSnapshot(sessionId) {
  await waitFor(() =>
    snapshotRequests.some(
      (frame) => frame.target?.sessionId === sessionId && !answeredSnapshots.has(frame.requestId),
    ),
  );
  return snapshotRequests.find(
    (frame) => frame.target?.sessionId === sessionId && !answeredSnapshots.has(frame.requestId),
  );
}

async function importApp(query) {
  if (query === "paged-tabs-late-snapshot") await import("./app.js?paged-tabs-late-snapshot");
  else if (query === "paged-tabs-info-identity") await import("./app.js?paged-tabs-info-identity");
  else if (query === "paged-tabs-open-leaf-unknown")
    await import("./app.js?paged-tabs-open-leaf-unknown");
  else if (query === "paged-tabs-leaf-during-initial-load")
    await import("./app.js?paged-tabs-leaf-during-initial-load");
  else if (query === "paged-tabs-checkpoint-during-resync")
    await import("./app.js?paged-tabs-checkpoint-during-resync");
  else if (query === "paged-tabs-branch-generation")
    await import("./app.js?paged-tabs-branch-generation");
  else if (query === "paged-tabs-a-b-a") await import("./app.js?paged-tabs-a-b-a");
  else if (query === "paged-tabs-permanent-error")
    await import("./app.js?paged-tabs-permanent-error");
  else if (query === "paged-tabs-deferred-notify")
    await import("./app.js?paged-tabs-deferred-notify");
  else if (query === "paged-tabs-deferred-error-dialog")
    await import("./app.js?paged-tabs-deferred-error-dialog");
  else if (query === "paged-tabs-leaf-unknown-timeout")
    await import("./app.js?paged-tabs-leaf-unknown-timeout");
  else if (query === "paged-tabs-deferred-notify-switch")
    await import("./app.js?paged-tabs-deferred-notify-switch");
  else if (query === "paged-tabs-return-latest") await import("./app.js?paged-tabs-return-latest");
  else if (query === "paged-tabs-cold-start") await import("./app.js?paged-tabs-cold-start");
}

async function boot(query, { answerBootSnapshot = true, bootPiSessionId = "s1" } = {}) {
  await importApp(query);
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await waitFor(() => snapshotRequests.length > 0 || wsInstances.length > 0);
  if (answerBootSnapshot) {
    const snapshot = await pendingSnapshot("s1");
    answerSnapshot(ws, snapshot, { sessionFile: S1, sessionId: bootPiSessionId });
  }
  await idle(20);
  return ws;
}

function clickTab(sessionId) {
  const tab = document.querySelector(`.chat-tab-item[data-session-id="${sessionId}"] .chat-tab`);
  expect(tab).not.toBeNull();
  tab.click();
}

function openInfoTab() {
  document.getElementById("file-sidebar-info-tab").click();
}

test("first switch to an already-open tab keeps chat history when the foreground snapshot lands late", async () => {
  const ws = await boot("paged-tabs-late-snapshot", { answerBootSnapshot: false });
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);

  // With no snapshot yet the mode is unknown: Info waits instead of guessing.
  openInfoTab();
  await idle(20);
  expect(treeRequests).toHaveLength(0);

  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  const page = pagesFor("s2")[0];
  expect(page.workspaceId).toBe(W1_ID);
  expect(page.sessionId).toBe("s2");
  expect(page.sessionFile).toBe(S2);
  expect(page.maxTurns).toBe(5);
  await waitFor(() => treeRequests.some((request) => request.sessionId === "s2"));
  await waitFor(() => infoPanel().textContent.includes("Info s2"));

  answerPage(ws, page, { entries: entriesFor("s2") });
  await waitFor(() => document.getElementById("messages").textContent.includes("prompt s2"));

  // The adopted runtime's snapshot finishes after the paged response rendered.
  const snapshot = await pendingSnapshot("s2");
  answerSnapshot(ws, snapshot, { sessionFile: S2, sessionId: "s2" });
  await idle(30);

  const messages = document.getElementById("messages");
  expect(messages.textContent).toContain("prompt s2");
  expect(messages.textContent).toContain("answer s2");
  expect(messages.querySelector(".welcome")).toBeNull();
  expect(infoPanel().textContent).toContain("Info s2");
});

test("same-project tab switch refreshes Info with the adopted session identity, never the previous Pi id", async () => {
  const ws = await boot("paged-tabs-info-identity");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);
  openInfoTab();
  await waitFor(() => infoPanel().textContent.includes("Info s1"));

  await waitFor(() => pagesFor("s1").length >= 1);
  answerPage(ws, pagesFor("s1")[0], { entries: entriesFor("s1") });
  await waitFor(() => navigationRequests.some((request) => request.sessionId === "s1"));
  const oldIndex = navigationRequests.find((request) => request.sessionId === "s1");
  const railLabels = () =>
    [...document.querySelectorAll("#conv-nav-track [role=option]")].map(
      (option) => option.ariaLabel,
    );
  const answerIndex = (request, sessionId) =>
    ws.reply({
      type: "data_response",
      operation: request.operation,
      requestId: request.requestId,
      tree: {
        version: sessionId,
        nextOffset: null,
        damage: null,
        turns: [0, 1].map((i) => ({
          entryId: `u-${sessionId}-${i}`,
          promptPreview: `rail ${sessionId} ${i}`,
        })),
      },
    });

  const treeBefore = treeRequests.length;
  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  await waitFor(() => treeRequests.length > treeBefore);
  const adoptedTree = treeRequests[treeBefore];
  expect(adoptedTree.sessionId).toBe("s2");
  expect(adoptedTree.sessionFile).toBe(S2);

  // Snapshot arrives first, then the page response.
  const snapshot = await pendingSnapshot("s2");
  answerSnapshot(ws, snapshot, { sessionFile: S2, sessionId: "s2" });
  await idle(20);
  answerPage(ws, pagesFor("s2")[0], { entries: entriesFor("s2") });

  await waitFor(() => document.getElementById("messages").textContent.includes("prompt s2"));
  await waitFor(() => infoPanel().textContent.includes("Info s2"));
  await waitFor(() => navigationRequests.some((request) => request.sessionId === "s2"));
  const adoptedIndex = navigationRequests.find((request) => request.sessionId === "s2");
  expect(adoptedIndex.sessionFile).toBe(S2);
  answerIndex(adoptedIndex, "s2");
  await waitFor(() => railLabels().includes("rail s2 0"));
  answerIndex(oldIndex, "s1");
  await idle();
  expect(railLabels()).toEqual(["rail s2 0", "rail s2 1"]);
  const failedNotice = infoPanel().querySelector(".info-panel-tree-failed");
  expect(failedNotice === null || failedNotice.hidden).toBe(true);
  expect(infoPanel().textContent).not.toContain("History failed to load");
});

test("opening a history session from the sidebar shows history on first open and retries leaf_unknown when the anchor arrives", async () => {
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  const ws = await boot("paged-tabs-open-leaf-unknown", { answerBootSnapshot: false });
  await waitFor(() => document.getElementById("tabs-empty-state")?.hidden === false);
  const infoTab = document.getElementById("file-sidebar-info-tab");
  expect(infoTab.classList.contains("hidden")).toBe(true);
  expect(treeRequests).toHaveLength(0);

  const fullBefore = fullRequests.length;
  document.querySelector('#session-tab-bar [data-action="open"]').click();
  await waitFor(() => document.querySelectorAll(".tabs-open-title").length > 0);
  [...document.querySelectorAll(".tabs-open-title")]
    .find((element) => element.textContent.includes("Second session"))
    .click();

  await waitFor(() => pagesFor("s2").length >= 1);
  const firstPage = pagesFor("s2")[0];
  expect(firstPage.sessionFile).toBe(S2);
  await waitFor(() => expect(infoTab.classList.contains("hidden")).toBe(false));
  openInfoTab();
  await idle(20);
  // Info is correct at adoption (no stale Pi id yet).
  await waitFor(() => infoPanel().textContent.includes("Info s2"));

  // The runtime's leaf anchor is not published yet: a transient wait must
  // never show the explicit failure or a fake welcome page.
  ws.reply({
    type: "error",
    requestId: firstPage.requestId,
    error: { code: "leaf_unknown", message: "No authoritative session leaf is available yet" },
  });
  await idle(30);

  let messages = document.getElementById("messages");
  expect(messages.querySelector(".welcome")).toBeNull();
  expect(messages.querySelector(".error-message")).toBeNull();
  expect(messages.textContent).not.toContain("History failed to load");
  expect(messages.textContent).toContain("Loading history");
  expect(globalThis.__picotPagedHistory.active()).toBe(true);

  const snapshot = await pendingSnapshot("s2");
  answerSnapshot(ws, snapshot, { sessionFile: S2, sessionId: "s2" });
  await idle(20);
  expect(document.getElementById("messages").querySelector(".welcome")).toBeNull();
  expect(document.getElementById("messages").querySelector(".error-message")).toBeNull();

  // Pi reports its authoritative leaf; the page retry must start by itself.
  ws.event(TARGET2, {
    type: "session_leaf",
    reason: "session_start",
    leafState: "known",
    leafId: "a-s2",
    branchGeneration: 0,
    sessionFile: S2,
    sessionId: "s2",
    runtimeInstanceId: "inst-two",
    checkpoint: null,
  });
  await waitFor(() => pagesFor("s2").length >= 2);
  answerPage(ws, pagesFor("s2").at(-1), { entries: entriesFor("s2") });

  messages = document.getElementById("messages");
  await waitFor(() => messages.textContent.includes("prompt s2"));
  expect(messages.querySelector(".welcome")).toBeNull();
  expect(messages.querySelector(".error-message")).toBeNull();
  expect(messages.textContent).not.toContain("Loading history");
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab-label')?.textContent,
  ).toBe("Second session");
  expect(fullRequests.slice(fullBefore)).toHaveLength(0);
  expect(
    runtimeRequests.filter((frame) =>
      ["get_messages", "get_entries"].includes(frame.command?.type),
    ),
  ).toHaveLength(0);
});

test("a permanent paged history failure shows the explicit error, not a welcome page", async () => {
  const ws = await boot("paged-tabs-permanent-error");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);

  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  ws.reply({
    type: "error",
    requestId: pagesFor("s2")[0].requestId,
    error: { code: "broken_chain", message: "damaged session" },
  });

  const messages = document.getElementById("messages");
  await waitFor(() => messages.textContent.includes("History failed to load"));
  expect(messages.querySelector(".error-message")).not.toBeNull();
  expect(messages.querySelector(".welcome")).toBeNull();
  await idle(30);
  expect(pagesFor("s2")).toHaveLength(1);
});

test("an advisor notify during paged history loading waits for content and stays after it", async () => {
  const ws = await boot("paged-tabs-deferred-notify");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);

  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  const advisorMessage = "Advisor restored: anthropic/claude-opus-4-6, high";
  ws.event(TARGET2, {
    type: "extension_ui_request",
    id: "advisor-restore-1",
    method: "notify",
    message: advisorMessage,
    notifyType: "info",
  });
  await idle(30);

  const messages = document.getElementById("messages");
  expect(messages.textContent).not.toContain("Advisor restored");
  expect(messages.querySelector(".error-message")).toBeNull();
  expect(messages.querySelector(".welcome")).toBeNull();

  answerPage(ws, pagesFor("s2")[0], { entries: entriesFor("s2") });
  await waitFor(() => messages.textContent.includes("prompt s2"));
  const notice = messages.querySelector(".system-message");
  expect(notice).not.toBeNull();
  expect(notice.textContent).toContain(advisorMessage);
  expect(messages.querySelector(".error-message")).toBeNull();
  const historyNode = messages.querySelector("[data-entry-id]");
  expect(historyNode).not.toBeNull();
  expect(
    historyNode.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

test("paged history loading defers error notifies but never blocks dialogs", async () => {
  const ws = await boot("paged-tabs-deferred-error-dialog");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);

  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  const page = pagesFor("s2")[0];

  ws.event(TARGET2, {
    type: "extension_ui_request",
    id: "err-note-1",
    method: "notify",
    message: "Extension failed to initialize",
    notifyType: "error",
  });
  ws.event(TARGET2, {
    type: "extension_ui_request",
    id: "confirm-1",
    method: "confirm",
    title: "Allow dangerous action?",
  });
  await waitFor(() =>
    document.getElementById("dialog-container").textContent.includes("Allow dangerous action?"),
  );
  expect(document.getElementById("dialog-container").classList.contains("hidden")).toBe(false);
  const messages = document.getElementById("messages");
  expect(messages.querySelector(".welcome")).toBeNull();
  expect(messages.querySelector(".error-message")).toBeNull();

  answerPage(ws, page, { entries: entriesFor("s2") });
  await waitFor(() => messages.textContent.includes("prompt s2"));
  await waitFor(() => messages.textContent.includes("Extension failed to initialize"));
  expect(messages.querySelector(".error-message")?.textContent).toContain(
    "Extension failed to initialize",
  );
  expect(document.getElementById("dialog-container").textContent).toContain(
    "Allow dangerous action?",
  );
});

test("a session_leaf checkpoint during the in-flight initial page does not discard the first render", async () => {
  const ws = await boot("paged-tabs-leaf-during-initial-load");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);

  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  const snapshot = await pendingSnapshot("s2");
  answerSnapshot(ws, snapshot, { sessionFile: S2, sessionId: "s2" });
  await idle(20);

  ws.event(TARGET2, {
    type: "session_leaf",
    reason: "turn_end",
    leafState: "known",
    leafId: "a-s2",
    branchGeneration: 0,
    sessionFile: S2,
    sessionId: "s2",
    runtimeInstanceId: "inst-two",
    checkpoint: { leafId: "a-s2", entryIds: ["u-s2", "a-s2"] },
  });
  await idle(30);

  const requests = pagesFor("s2");
  // The leaf anchor may reset the unknown branch identity and re-request.
  if (requests.length > 1) {
    answerPage(ws, requests[0], { entries: entriesFor("s2-stale") });
  }
  answerPage(ws, requests.at(-1), { entries: entriesFor("s2") });

  await waitFor(() => document.getElementById("messages").textContent.includes("prompt s2"));
  expect(document.getElementById("messages").textContent).not.toContain("prompt s2-stale");
});

test("a second checkpoint arriving while a tail resync is in flight is not lost", async () => {
  const ws = await boot("paged-tabs-checkpoint-during-resync");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);
  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  const snapshot = await pendingSnapshot("s2");
  answerSnapshot(ws, snapshot, { sessionFile: S2, sessionId: "s2" });
  answerPage(ws, pagesFor("s2")[0], { entries: entriesFor("s2") });
  await waitFor(() => document.getElementById("messages").textContent.includes("prompt s2"));

  ws.event(TARGET2, {
    type: "session_leaf",
    reason: "turn_end",
    leafState: "known",
    leafId: "a-s2-one",
    branchGeneration: 0,
    sessionFile: S2,
    sessionId: "s2",
    runtimeInstanceId: "inst-two",
    checkpoint: { leafId: "a-s2-one", entryIds: ["u-s2", "a-s2"] },
  });
  await waitFor(() => pagesFor("s2").length >= 2);
  const firstResync = pagesFor("s2").at(-1);

  // A newer checkpoint lands before the first resync response.
  ws.event(TARGET2, {
    type: "session_leaf",
    reason: "turn_end",
    leafState: "known",
    leafId: "a-s2-two",
    branchGeneration: 0,
    sessionFile: S2,
    sessionId: "s2",
    runtimeInstanceId: "inst-two",
    checkpoint: {
      leafId: "a-s2-two",
      entryIds: ["u-s2", "a-s2", "u-s2-two", "a-s2-two"],
    },
  });
  await idle(20);
  answerPage(ws, firstResync, {
    entries: [
      ...entriesFor("s2"),
      {
        id: "u-s2-two",
        parentId: "a-s2",
        type: "message",
        message: { role: "user", content: "prompt s2 checkpoint one" },
      },
    ],
  });
  await waitFor(() => pagesFor("s2").length >= 3);
  answerPage(ws, pagesFor("s2").at(-1), {
    entries: [
      ...entriesFor("s2"),
      {
        id: "u-s2-two",
        parentId: "a-s2",
        type: "message",
        message: { role: "user", content: "prompt s2 checkpoint two" },
      },
    ],
  });
  await waitFor(() =>
    document.getElementById("messages").textContent.includes("prompt s2 checkpoint two"),
  );
});

test("switching from a tab with a newer branch generation to another tab renders it on first switch", async () => {
  const ws = await boot("paged-tabs-branch-generation");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);
  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  answerPage(ws, pagesFor("s2")[0], { entries: entriesFor("s2"), branchGeneration: 0 });
  await waitFor(() => document.getElementById("messages").textContent.includes("prompt s2"));

  ws.event(TARGET2, {
    type: "session_leaf",
    reason: "session_tree",
    leafState: "known",
    leafId: "a-s2",
    branchGeneration: 1,
    sessionFile: S2,
    sessionId: "s2",
    runtimeInstanceId: "inst-two",
    checkpoint: null,
  });
  await waitFor(() => pagesFor("s2").length >= 2);
  answerPage(ws, pagesFor("s2").at(-1), {
    entries: entriesFor("s2-branch1"),
    branchGeneration: 1,
  });
  await waitFor(() =>
    document.getElementById("messages").textContent.includes("prompt s2-branch1"),
  );

  const snapshot = await pendingSnapshot("s1");
  answerSnapshot(ws, snapshot, { sessionFile: S1, sessionId: "s1" });
  const beforeS1 = pagesFor("s1").length;
  clickTab("s1");
  await waitFor(() => pagesFor("s1").length > beforeS1);
  answerPage(ws, pagesFor("s1").at(-1), { entries: entriesFor("s1"), branchGeneration: 0 });
  await waitFor(() => document.getElementById("messages").textContent.includes("prompt s1"));
  expect(document.getElementById("messages").textContent).not.toContain("prompt s2");
});

test("A to B to A discards the abandoned tab's late page response", async () => {
  const ws = await boot("paged-tabs-a-b-a");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);

  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  const pageB = pagesFor("s2")[0];
  const beforeA = pagesFor("s1").length;
  clickTab("s1");
  await waitFor(() => pagesFor("s1").length > beforeA);
  const pageA = pagesFor("s1").at(-1);

  const snapshotA = await pendingSnapshot("s1");
  answerSnapshot(ws, snapshotA, { sessionFile: S1, sessionId: "s1" });
  await idle(20);
  answerPage(ws, pageB, { entries: entriesFor("s2-stale") });
  answerPage(ws, pageA, { entries: entriesFor("s1") });

  const messages = document.getElementById("messages");
  await waitFor(() => messages.textContent.includes("prompt s1"));
  await idle(30);
  expect(messages.textContent).not.toContain("prompt s2-stale");
  expect(messages.querySelector(".welcome")).toBeNull();
});

test("a leaf_unknown anchor that never arrives becomes an explicit error after the wait timeout", async () => {
  const ws = await boot("paged-tabs-leaf-unknown-timeout");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);
  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  const firstPage = pagesFor("s2")[0];
  vi.useFakeTimers();
  try {
    ws.reply({
      type: "error",
      requestId: firstPage.requestId,
      error: { code: "leaf_unknown", message: "No authoritative session leaf is available yet" },
    });
    await vi.advanceTimersByTimeAsync(1);
    const messages = document.getElementById("messages");
    expect(messages.textContent).toContain("Loading history");
    expect(messages.querySelector(".error-message")).toBeNull();
    expect(messages.querySelector(".welcome")).toBeNull();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(messages.textContent).toContain("History failed to load");
    expect(messages.querySelector(".error-message")).not.toBeNull();
    expect(messages.querySelector(".welcome")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("a deferred notify is dropped when the tab switches before the page renders", async () => {
  const ws = await boot("paged-tabs-deferred-notify-switch");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);

  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  ws.event(TARGET2, {
    type: "extension_ui_request",
    id: "advisor-restore-switched",
    method: "notify",
    message: "Advisor restored: anthropic/claude-opus-4-6, high",
    notifyType: "info",
  });
  await idle(20);

  const beforeS1 = pagesFor("s1").length;
  clickTab("s1");
  await waitFor(() => pagesFor("s1").length > beforeS1);
  answerPage(ws, pagesFor("s1").at(-1), { entries: entriesFor("s1") });
  const messages = document.getElementById("messages");
  await waitFor(() => messages.textContent.includes("prompt s1"));
  expect(messages.textContent).not.toContain("Advisor restored");
  expect(messages.querySelector(".error-message")).toBeNull();
});

test("Info locate to an older page returns to the newest page via the floating down arrow", async () => {
  const ws = await boot("paged-tabs-return-latest");
  await waitFor(() => document.querySelectorAll(".chat-tab-item").length === 2);
  harness.treeHandler = (envelope) => {
    if (envelope.sessionId !== "s2") return { tree: lightTreeFor(envelope.sessionId) };
    return {
      tree: {
        entries: [
          {
            id: "u0",
            parentId: null,
            type: "message",
            message: { role: "user", content: "older prompt" },
          },
          {
            id: "a0",
            parentId: "u0",
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "older answer" }] },
          },
          {
            id: "u-s2",
            parentId: "a0",
            type: "message",
            message: { role: "user", content: "latest prompt" },
          },
          {
            id: "a-s2",
            parentId: "u-s2",
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "latest answer" }] },
          },
        ],
        leafId: "a-s2",
        leafState: "known",
        truncated: false,
        damage: null,
      },
    };
  };
  clickTab("s2");
  await waitFor(() => pagesFor("s2").length >= 1);
  answerPage(ws, pagesFor("s2")[0], { entries: entriesFor("s2") });
  await waitFor(() => document.getElementById("messages").textContent.includes("prompt s2"));

  openInfoTab();
  await waitFor(() => infoPanel().textContent.includes("older prompt"));
  const row = [...infoPanel().querySelectorAll(".info-panel-row")].find(
    (candidate) => candidate.dataset.entryId === "u0",
  );
  expect(row).not.toBeNull();
  const beforeLocate = pagesFor("s2").length;
  row.click();
  await waitFor(() => pagesFor("s2").length > beforeLocate);
  const locate = pagesFor("s2").at(-1);
  expect(locate.entryId).toBe("u0");
  expect(locate.before).toBeUndefined();
  expect(locate.maxTurns).toBe(5);
  expect(locate.after).toBeUndefined();
  expect(locate.newer).toBeUndefined();
  answerPage(ws, locate, {
    entries: [
      {
        id: "u0",
        parentId: null,
        type: "message",
        message: { role: "user", content: "prompt older" },
      },
      {
        id: "a0",
        parentId: "u0",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "answer older" }] },
      },
    ],
  });
  const messages = document.getElementById("messages");
  await waitFor(() => messages.textContent.includes("prompt older"));
  expect(globalThis.__picotPagedHistory.state.atLatest).toBe(false);

  // No top banner and no bidirectional newer controls exist.
  expect(messages.querySelector(".history-banner, .history-newer, .load-newer")).toBeNull();
  expect(messages.textContent).not.toMatch(/viewing earlier history|load newer|back to latest/i);

  // A checkpoint while the located older window is open must not trigger an
  // automatic tail/newer request.
  const beforeCheckpoint = pagesFor("s2").length;
  ws.event(TARGET2, {
    type: "session_leaf",
    reason: "turn_end",
    leafState: "known",
    leafId: "a-s2",
    branchGeneration: 0,
    sessionFile: S2,
    sessionId: "s2",
    runtimeInstanceId: "inst-two",
    checkpoint: { leafId: "a-s2", entryIds: ["u-s2", "a-s2"] },
  });
  await idle(40);
  expect(pagesFor("s2").length).toBe(beforeCheckpoint);
  messages.scrollTop = 0;
  messages.dispatchEvent(new Event("scroll"));
  await idle(20);
  expect(pagesFor("s2").length).toBe(beforeCheckpoint);

  // The floating down arrow loads the latest page (fresh tail included) and
  // lands at the bottom.
  document.getElementById("scroll-bottom-btn").click();
  await waitFor(() => pagesFor("s2").length > beforeCheckpoint);
  const latest = pagesFor("s2").at(-1);
  expect(latest.entryId).toBeUndefined();
  expect(latest.before).toBeUndefined();
  expect(latest.maxTurns).toBe(5);
  expect(latest.sessionFile).toBe(S2);
  answerPage(ws, latest, {
    entries: [
      {
        id: "u-s2",
        parentId: "a0",
        type: "message",
        message: { role: "user", content: "prompt s2" },
      },
      {
        id: "a-s2",
        parentId: "u-s2",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "answer s2" }] },
      },
      {
        id: "u-new",
        parentId: "a-s2",
        type: "message",
        message: { role: "user", content: "new message while older" },
      },
      {
        id: "a-new",
        parentId: "u-new",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "new answer while older" }] },
      },
    ],
  });
  await waitFor(() => messages.textContent.includes("new message while older"));
  expect(messages.textContent).not.toContain("prompt older");
  expect(globalThis.__picotPagedHistory.state.atLatest).toBe(true);
  expect(document.getElementById("scroll-bottom-btn").classList.contains("hidden")).toBe(true);
  expect(fullRequests.filter((request) => request.sessionId === "s2")).toHaveLength(0);
});

test("cold start snapshot historyMode paged loads the initial page without prepare", async () => {
  const ws = await boot("paged-tabs-cold-start", { answerBootSnapshot: false });
  const snapshot = await pendingSnapshot("s1");
  answerSnapshot(ws, snapshot, { sessionFile: S1, sessionId: "s1", historyMode: "paged" });
  await waitFor(() => pagesFor("s1").length >= 1);
  const initial = pagesFor("s1")[0];
  expect(initial.sessionFile).toBe(S1);
  expect(initial.maxTurns).toBe(5);
  answerPage(ws, initial, { entries: entriesFor("s1") });
  await waitFor(() => document.getElementById("messages").textContent.includes("prompt s1"));
  expect(fullRequests.filter((request) => request.sessionId === "s1")).toHaveLength(0);
});
