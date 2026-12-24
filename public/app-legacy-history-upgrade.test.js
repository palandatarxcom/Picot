// ABOUTME: jsdom tests for legacy history sessions auto-upgrading to paged when
// ABOUTME: legacy disk/Info reads return truncated, with per-session persistence
// ABOUTME: and stale/concurrent/identity guards.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));
const W1 = "/w1";
const S1 = "/sessions/s1.jsonl";
const S2 = "/sessions/s2.jsonl";
const S1_ALT = "/sessions/s1-alt.jsonl";

const wsInstances = [];
const dataRequests = [];
const runtimeRequests = [];

let sequence = 0;
let prepareGeneration = 0;

const server = {
  holdDisk: false,
  holdTree: false,
  diskBySession: new Map(),
  treeBySession: new Map(),
  metaBySession: new Map(),
  getEntriesBySession: new Map(),
  snapshotMessagesBySession: new Map(),
  historyModeBySession: new Map(),
  prepareHistoryMode: "legacy",
  pendingDisk: [],
  pendingTree: [],
};

function makeEntries(prefix, count) {
  const entries = [];
  const messages = [];
  for (let i = 0; i < count; i += 1) {
    const userId = `${prefix}-u${i}`;
    const answerId = `${prefix}-a${i}`;
    const parent = i === 0 ? null : `${prefix}-a${i - 1}`;
    entries.push(
      {
        id: userId,
        parentId: parent,
        type: "message",
        message: { role: "user", content: `${prefix} prompt ${i}` },
      },
      {
        id: answerId,
        parentId: userId,
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: `${prefix} answer ${i}` }] },
      },
    );
    messages.push(
      { role: "user", content: `${prefix} prompt ${i}`, entryId: userId },
      {
        role: "assistant",
        content: [{ type: "text", text: `${prefix} answer ${i}` }],
        entryId: answerId,
      },
    );
  }
  return { entries, messages, leafId: entries.at(-1)?.id ?? null };
}

function sessionData(prefix, count = 7) {
  const data = makeEntries(prefix, count);
  return {
    entries: data.entries,
    diskMessages: data.messages,
    leafId: data.leafId,
    snapshotMessages: data.messages.map(({ entryId: _entryId, ...message }) => message),
  };
}

function sessionIdForFile(file) {
  if (file === S2) return "s2";
  if (file === S1_ALT) return "s1";
  return "s1";
}

function fileForSession(sessionId) {
  return sessionId === "s2" ? S2 : S1;
}

function dataForSession(sessionId) {
  return sessionId === "s2" ? sessionData("s2", 7) : sessionData("s1", 7);
}

function treeMetaFor(prefix, count) {
  const data = makeEntries(prefix, count);
  return {
    entries: data.entries.map((entry) => ({
      ...entry,
      message: {
        ...entry.message,
        content:
          typeof entry.message.content === "string"
            ? entry.message.content
            : entry.message.content[0].text,
      },
    })),
    leafId: data.leafId,
    leafState: "known",
    truncated: false,
    damage: null,
  };
}

function makeSnapshot(target, requestId, overrides = {}) {
  const sessionId = target?.sessionId || "s1";
  const file =
    overrides.sessionFile ?? server.fileBySession?.get?.(sessionId) ?? fileForSession(sessionId);
  const historyMode =
    overrides.historyMode ?? server.historyModeBySession.get(sessionId) ?? "legacy";
  const messages =
    overrides.messages ??
    server.snapshotMessagesBySession.get(sessionId) ??
    dataForSession(sessionId).snapshotMessages;
  return {
    type: "runtime_snapshot",
    protocolVersion: 2,
    requestId: requestId || `snap-${++sequence}`,
    sequence: ++sequence,
    target: target || { workspaceId: "w1", sessionId, instanceId: `inst-${sessionId}` },
    historyMode,
    sessionBytes: historyMode === "paged" ? 17 * 1024 * 1024 : 16 * 1024 * 1024,
    state: {
      lifecycle: "Idle",
      pi: {
        sessionFile: file,
        sessionId,
        isStreaming: false,
        model: { provider: "anthropic", id: "claude-test" },
      },
      messages: historyMode === "legacy" ? messages : [],
    },
  };
}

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
  replyData(envelope, payload) {
    this.reply({
      type: "data_response",
      requestId: envelope.requestId,
      operation: envelope.operation,
      ...payload,
    });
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
      this.reply(makeSnapshot(envelope.target, envelope.requestId));
      return;
    }
    if (envelope.type === "runtime_request") {
      runtimeRequests.push(envelope);
      if (envelope.command?.type === "get_entries") {
        const sessionId = envelope.target?.sessionId || "s1";
        const data = server.getEntriesBySession.get(sessionId) ?? {
          entries: [],
          leafId: null,
        };
        this.reply({
          type: "runtime_response",
          requestId: envelope.requestId,
          ok: true,
          response: { success: true, data },
        });
        return;
      }
      this.reply({
        type: "runtime_response",
        requestId: envelope.requestId,
        ok: true,
        response: { success: true, data: {} },
      });
      return;
    }
    if (envelope.type === "data_request") {
      dataRequests.push(envelope);
      if (envelope.operation === "read_session_messages") {
        if (server.holdDisk) {
          server.pendingDisk.push(envelope);
          return;
        }
        const file = envelope.sessionFile || fileForSession(envelope.sessionId);
        const config =
          server.diskBySession.get(file) || server.diskBySession.get(envelope.sessionId);
        if (typeof config === "function") {
          config(envelope, this);
          return;
        }
        const sessionDataValue = dataForSession(envelope.sessionId);
        this.replyData(envelope, {
          messages: config?.messages ?? sessionDataValue.diskMessages,
          truncated: Boolean(config?.truncated),
        });
        return;
      }
      if (envelope.operation === "read_session_messages_page") return;
      if (envelope.operation === "read_session_tree_meta") {
        const sessionId = envelope.sessionId || "s1";
        const tree = server.metaBySession.get(sessionId) ?? treeMetaFor(sessionId, 7);
        if (tree?.error) {
          this.reply({ type: "error", requestId: envelope.requestId, error: tree.error });
          return;
        }
        this.replyData(envelope, { tree });
        return;
      }
      if (envelope.operation === "read_session_tree") {
        if (server.holdTree) {
          server.pendingTree.push(envelope);
          return;
        }
        const sessionId = envelope.sessionId || "s1";
        const treeConfig = server.treeBySession.get(sessionId);
        if (typeof treeConfig === "function") {
          treeConfig(envelope, this);
          return;
        }
        const defaultData = dataForSession(sessionId);
        this.replyData(envelope, {
          tree: treeConfig ?? {
            entries: defaultData.entries,
            leafId: defaultData.leafId,
            truncated: false,
          },
        });
        return;
      }
      this.replyData(envelope, { ok: true });
      return;
    }
    if (envelope.type === "host_request") {
      const respond = (response) =>
        this.reply({
          type: "host_response",
          requestId: envelope.requestId,
          ok: true,
          response,
        });
      switch (envelope.operation) {
        case "workspace.list":
          respond({ workspaces: [], removed: [] });
          return;
        case "runtime_instances":
          respond({ instances: [] });
          return;
        case "workspace_target_prepare": {
          const sessionPath = envelope.args?.sessionPath || "";
          const match = /\/sessions\/([^/]+)\.jsonl$/.exec(sessionPath);
          const sessionId = match ? sessionIdForFile(sessionPath) : "s1";
          prepareGeneration += 1;
          respond({
            classification: "same",
            transitionGeneration: prepareGeneration,
            targetOrigin: `${globalThis.location.origin}/workspaces/w1/sessions/${sessionId}`,
            targetWorkspaceId: "w1",
            targetSessionId: sessionId,
            targetInstanceId: sessionId === "s2" ? "inst-two" : "inst-one",
            historyMode: server.prepareHistoryMode,
            sessionBytes:
              server.prepareHistoryMode === "paged" ? 17 * 1024 * 1024 : 16 * 1024 * 1024,
          });
          return;
        }
        case "workspace_transition_commit":
          respond({ workspaceGeneration: 9 });
          return;
        case "workspace_transition_cancel":
          respond({ cancelled: true });
          return;
        case "session_run_observation_get":
          respond({ observation: null, degraded: false });
          return;
        case "ephemeral_bootstrap":
          respond([]);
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

beforeEach(async () => {
  wsInstances.length = 0;
  dataRequests.length = 0;
  runtimeRequests.length = 0;
  sequence = 0;
  prepareGeneration = 0;
  server.holdDisk = false;
  server.holdTree = false;
  server.diskBySession = new Map();
  server.treeBySession = new Map();
  server.metaBySession = new Map();
  server.getEntriesBySession = new Map();
  server.snapshotMessagesBySession = new Map();
  server.historyModeBySession = new Map();
  server.prepareHistoryMode = "legacy";
  server.pendingDisk = [];
  server.pendingTree = [];
  server.snapshotMessagesBySession.set("s1", [{ role: "user", content: "LEGACY-SNAPSHOT-S1" }]);
  server.snapshotMessagesBySession.set("s2", [{ role: "user", content: "LEGACY-SNAPSHOT-S2" }]);
  window.history.pushState(null, "", "/workspaces/w1/sessions/s1");
  document.documentElement.innerHTML = readFileSync(
    join(process.cwd(), "public/index.html"),
    "utf8",
  );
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
        JSON.stringify({ workspaceId: "w1", sessionId: "s1", instanceId: "inst-one" }),
      );
    }
    return new Response(JSON.stringify({}), { status: 404 });
  });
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
  delete globalThis.WebSocket;
  delete globalThis.fetch;
  delete globalThis.requestAnimationFrame;
  delete globalThis.ResizeObserver;
});

async function waitFor(predicate, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

function idle(ms = 40) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function messages() {
  return document.getElementById("messages");
}

function infoPanel() {
  return document.getElementById("info-panel");
}

function diskRequests() {
  return dataRequests.filter((frame) => frame.operation === "read_session_messages");
}

function pageRequests() {
  return dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
}

function treeRequests() {
  return dataRequests.filter((frame) => frame.operation === "read_session_tree");
}

function metaRequests() {
  return dataRequests.filter((frame) => frame.operation === "read_session_tree_meta");
}

function answerDisk(ws, request, { messages: diskMessages = [], truncated = false } = {}) {
  ws.replyData(request, { messages: diskMessages, truncated });
}

function answerTree(ws, request, tree) {
  ws.replyData(request, { tree });
}

function answerPage(
  ws,
  request,
  { entries = [], branchGeneration = 0, hasMore = false, before = null, status = "complete" } = {},
) {
  if (status !== "complete") {
    ws.reply({
      type: "error",
      requestId: request.requestId,
      error: { code: status, message: status },
    });
    return;
  }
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
      runtimeInstanceId: request.sessionId === "s2" ? "inst-two" : "inst-one",
      fileId: "1:2",
    },
  });
}

async function importApp(query) {
  if (query === "legacy-upgrade-info-truncated")
    await import("./app.js?legacy-upgrade-info-truncated");
  else if (query === "legacy-upgrade-disk-truncated")
    await import("./app.js?legacy-upgrade-disk-truncated");
  else if (query === "legacy-upgrade-concurrent")
    await import("./app.js?legacy-upgrade-concurrent");
  else if (query === "legacy-upgrade-switch-stale")
    await import("./app.js?legacy-upgrade-switch-stale");
  else if (query === "legacy-upgrade-a-b-a") await import("./app.js?legacy-upgrade-a-b-a");
  else if (query === "legacy-upgrade-file-identity")
    await import("./app.js?legacy-upgrade-file-identity");
  else if (query === "legacy-disk-windows-alias")
    await import("./app.js?legacy-disk-windows-alias");
  else if (query === "legacy-upgrade-switch-back")
    await import("./app.js?legacy-upgrade-switch-back");
  else if (query === "legacy-upgrade-meta-truncated")
    await import("./app.js?legacy-upgrade-meta-truncated");
  else if (query === "legacy-upgrade-snapshot-only")
    await import("./app.js?legacy-upgrade-snapshot-only");
}

async function boot(query) {
  await importApp(query);
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await waitFor(() => wsInstances.length > 0);
  return ws;
}

async function selectSession(filePath, _sessionId) {
  globalThis.__picotSessionView.setFileBrowserWorkspacePath(W1);
  return globalThis.__picotSessionView.select({ filePath, cwd: W1 }, { path: W1 });
}

test("legacy Info tree truncated auto-upgrades to paged meta, latest page and locate", async () => {
  server.diskBySession.set(S1, {
    messages: dataForSession("s1").diskMessages,
    truncated: false,
  });
  server.getEntriesBySession.set("s1", { entries: [], leafId: null });
  server.treeBySession.set("s1", {
    entries: [
      {
        id: "s1-old",
        parentId: null,
        type: "message",
        message: { role: "user", content: "legacy truncated tree head" },
      },
    ],
    leafId: "s1-old",
    truncated: true,
  });
  server.metaBySession.set("s1", {
    entries: [
      {
        id: "meta-u0",
        parentId: null,
        type: "message",
        message: { role: "user", content: "meta full older history" },
      },
      {
        id: "meta-a0",
        parentId: "meta-u0",
        type: "message",
        message: { role: "assistant", content: "meta full older answer" },
      },
      {
        id: "meta-u42",
        parentId: "meta-a0",
        type: "message",
        message: { role: "user", content: "another unloaded turn" },
      },
    ],
    leafId: "meta-u42",
    leafState: "known",
    truncated: false,
    damage: null,
  });

  const ws = await boot("legacy-upgrade-info-truncated");
  await waitFor(() => messages().textContent.includes("s1 prompt 6"));
  expect(pageRequests()).toHaveLength(0);
  expect(metaRequests()).toHaveLength(0);

  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => treeRequests().length >= 1);
  await waitFor(() => pageRequests().length === 1);
  await waitFor(() => metaRequests().length === 1);
  expect(treeRequests().some((frame) => frame.view === "info")).toBe(true);

  const initialPage = pageRequests()[0];
  expect(initialPage.maxTurns).toBe(5);
  expect(initialPage.sessionId).toBe("s1");
  expect(initialPage.sessionFile).toBe(S1);
  expect(initialPage.before).toBeUndefined();
  expect(initialPage.entryId).toBeUndefined();
  expect(metaRequests()[0]).toMatchObject({
    workspaceId: "w1",
    sessionId: "s1",
    sessionFile: S1,
  });

  // The truncated legacy tree is never painted as the final Info state.
  expect(infoPanel().textContent).not.toContain("legacy truncated tree head");
  await waitFor(() => infoPanel().textContent.includes("meta full older history"));
  answerPage(ws, initialPage, {
    entries: [
      {
        id: "s1-paged-u",
        parentId: null,
        type: "message",
        message: { role: "user", content: "PAGED-LATEST-S1" },
      },
      {
        id: "s1-paged-a",
        parentId: "s1-paged-u",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "paged latest answer" }] },
      },
    ],
  });
  await waitFor(() => messages().textContent.includes("PAGED-LATEST-S1"));
  // The legacy snapshot content was replaced by the paged latest page.
  expect(messages().textContent).not.toContain("LEGACY-SNAPSHOT-S1");
  const notice = infoPanel().querySelector(".info-panel-truncated-notice");
  expect(notice?.hidden ?? true).toBe(true);
  expect(infoPanel().textContent).not.toContain("Some history content wasn't loaded.");

  // Minimal unidirectional paged surface: no banner / newer-page controls.
  expect(messages().querySelector(".history-banner, .history-newer, .load-newer")).toBeNull();

  // Info click locates a historical entry through the paged op.
  const oldRow = [...infoPanel().querySelectorAll(".info-panel-row")].find(
    (row) => row.dataset.entryId === "meta-u0",
  );
  expect(oldRow).toBeTruthy();
  oldRow.click();
  await waitFor(() => pageRequests().length >= 2);
  const locate = pageRequests().at(-1);
  expect(locate.entryId).toBe("meta-u0");
  expect(locate.before).toBeUndefined();
  expect(locate.maxTurns).toBe(5);
  answerPage(ws, locate, {
    entries: [
      {
        id: "meta-u0",
        parentId: null,
        type: "message",
        message: { role: "user", content: "located older page content" },
      },
    ],
  });
  await waitFor(() => messages().textContent.includes("located older page content"));
  expect(globalThis.__picotPagedHistory.state.atLatest).toBe(false);
  expect(messages().querySelector(".history-banner, .history-newer, .load-newer")).toBeNull();

  const searchHit = document.createElement("div");
  searchHit.dataset.entryId = "meta-u42";
  searchHit.scrollIntoView = vi.fn();
  document.body.prepend(searchHit);
  const laterRow = infoPanel().querySelector('[data-entry-id="meta-u42"]');
  laterRow.click();
  await waitFor(() => pageRequests().length === 3);
  expect(pageRequests()[2].entryId).toBe("meta-u42");
  answerPage(ws, pageRequests()[2], {
    entries: [
      {
        id: "meta-u42",
        parentId: "meta-a0",
        type: "message",
        message: { role: "user", content: "LOCATED-42" },
      },
    ],
  });
  await waitFor(() => messages().querySelector('[data-entry-id="meta-u42"].info-panel-flash'));
  expect(searchHit.scrollIntoView).not.toHaveBeenCalled();

  // The floating down arrow returns to the latest page.
  document.getElementById("scroll-bottom-btn").click();
  await waitFor(() => pageRequests().length >= 4);
  const returned = pageRequests().at(-1);
  expect(returned.entryId).toBeUndefined();
  expect(returned.before).toBeUndefined();
  expect(returned.maxTurns).toBe(5);
  answerPage(ws, returned, {
    entries: [
      {
        id: "s1-returned-u",
        parentId: null,
        type: "message",
        message: { role: "user", content: "RETURNED-LATEST-S1" },
      },
    ],
  });
  await waitFor(() => messages().textContent.includes("RETURNED-LATEST-S1"));
  expect(globalThis.__picotPagedHistory.state.atLatest).toBe(true);
  laterRow.click();
  await waitFor(() => pageRequests().length === 5);
  expect(pageRequests()[4].entryId).toBe("meta-u42");
  answerPage(ws, pageRequests()[4], {
    entries: [
      {
        id: "meta-u42",
        parentId: "meta-a0",
        type: "message",
        message: { role: "user", content: "LOCATED-42-AGAIN" },
      },
    ],
  });
  await waitFor(() => messages().textContent.includes("LOCATED-42-AGAIN"));
  expect(searchHit.scrollIntoView).not.toHaveBeenCalled();
  expect(diskRequests()).toHaveLength(1);
});

test("legacy disk truncated upgrades to paged and ignores a late legacy snapshot", async () => {
  server.diskBySession.set(S1, {
    messages: [{ role: "user", content: "truncated disk tail", entryId: "trunc-u" }],
    truncated: true,
  });

  const ws = await boot("legacy-upgrade-disk-truncated");
  await waitFor(() => pageRequests().length === 1);
  const initial = pageRequests()[0];
  expect(initial.sessionId).toBe("s1");
  expect(initial.sessionFile).toBe(S1);
  expect(initial.maxTurns).toBe(5);
  expect(initial.before).toBeUndefined();
  expect(initial.entryId).toBeUndefined();
  expect(diskRequests()).toHaveLength(1);
  expect(metaRequests()).toHaveLength(0);
  await idle(20);
  expect(messages().textContent).not.toContain("truncated disk tail");

  answerPage(ws, initial, {
    entries: [
      {
        id: "paged-u",
        parentId: null,
        type: "message",
        message: { role: "user", content: "PAGED-LATEST-DISK" },
      },
      {
        id: "paged-a",
        parentId: "paged-u",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "paged disk answer" }] },
      },
    ],
  });
  await waitFor(() => messages().textContent.includes("PAGED-LATEST-DISK"));

  // A later host snapshot still says legacy and carries legacy messages.
  ws.reply(
    makeSnapshot(
      { workspaceId: "w1", sessionId: "s1", instanceId: "inst-one" },
      "late-legacy-snapshot",
      {
        sessionFile: S1,
        historyMode: "legacy",
        messages: [{ role: "user", content: "LATE-LEGACY-SNAPSHOT" }],
      },
    ),
  );
  await idle(60);
  expect(messages().textContent).toContain("PAGED-LATEST-DISK");
  expect(messages().textContent).not.toContain("LATE-LEGACY-SNAPSHOT");
  expect(messages().textContent).not.toContain("LEGACY-SNAPSHOT-S1");
  expect(pageRequests()).toHaveLength(1);
  expect(diskRequests()).toHaveLength(1);
  expect(globalThis.__picotPagedHistory.active()).toBe(true);
  expect(messages().querySelector(".history-banner, .history-newer, .load-newer")).toBeNull();
});

test("disk and Info truncated arriving together upgrade once and request one paged initial page", async () => {
  server.holdDisk = true;
  server.holdTree = true;
  server.getEntriesBySession.set("s1", { entries: [], leafId: null });
  server.treeBySession.set("s1", {
    entries: [],
    leafId: null,
    truncated: true,
  });
  server.metaBySession.set("s1", {
    entries: [
      {
        id: "only-u",
        parentId: null,
        type: "message",
        message: { role: "user", content: "ONE-META-TREE" },
      },
    ],
    leafId: "only-u",
    leafState: "known",
    truncated: false,
    damage: null,
  });

  const ws = await boot("legacy-upgrade-concurrent");
  await waitFor(() => server.pendingDisk.length === 1);
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => server.pendingTree.length >= 1);
  await idle(30);

  answerDisk(ws, server.pendingDisk[0], {
    messages: [{ role: "user", content: "truncated disk tail", entryId: "t1" }],
    truncated: true,
  });
  for (const pending of server.pendingTree.splice(0)) {
    answerTree(ws, pending, { entries: [], leafId: null, truncated: true });
  }

  await waitFor(() => pageRequests().length === 1);
  await waitFor(() => metaRequests().length === 1);
  await idle(40);
  expect(pageRequests()).toHaveLength(1);
  expect(metaRequests()).toHaveLength(1);
  expect(diskRequests()).toHaveLength(1);
  answerPage(ws, pageRequests()[0], {
    entries: [
      {
        id: "only-u",
        parentId: null,
        type: "message",
        message: { role: "user", content: "ONE-PAGED-INITIAL" },
      },
    ],
  });
  await waitFor(() => messages().textContent.includes("ONE-PAGED-INITIAL"));
  await waitFor(() => infoPanel().textContent.includes("ONE-META-TREE"));
  const notice = infoPanel().querySelector(".info-panel-truncated-notice");
  expect(notice?.hidden ?? true).toBe(true);
  expect(pageRequests()).toHaveLength(1);
  expect(metaRequests()).toHaveLength(1);
});

test("a late truncated reply from a session switched away never upgrades the current session", async () => {
  server.holdDisk = true;
  server.snapshotMessagesBySession.set("s2", [{ role: "user", content: "s2 legacy snapshot" }]);

  const ws = await boot("legacy-upgrade-switch-stale");
  await waitFor(() => server.pendingDisk.length === 1);
  const staleS1 = server.pendingDisk[0];

  server.holdDisk = false;
  server.diskBySession.set(S2, {
    messages: dataForSession("s2").diskMessages,
    truncated: false,
  });
  await selectSession(S2, "s2");
  await waitFor(() => messages().textContent.includes("s2 prompt 6"));
  expect(pageRequests()).toHaveLength(0);

  answerDisk(ws, staleS1, {
    messages: [{ role: "user", content: "LATE-TRUNCATED-S1", entryId: "late-u" }],
    truncated: true,
  });
  await idle(60);
  expect(pageRequests()).toHaveLength(0);
  expect(messages().textContent).toContain("s2 prompt 6");
  expect(messages().textContent).not.toContain("LATE-TRUNCATED-S1");
  expect(globalThis.__picotPagedHistory.active()).toBe(false);

  // Switching back to s1 shows the old threshold decision: still legacy.
  server.diskBySession.set(S1, {
    messages: dataForSession("s1").diskMessages,
    truncated: false,
  });
  await selectSession(S1, "s1");
  await waitFor(() => messages().textContent.includes("s1 prompt 6"));
  expect(pageRequests()).toHaveLength(0);
  expect(diskRequests().filter((frame) => frame.sessionId === "s1")).toHaveLength(2);
});

test("A to B to A drops an earlier session's late truncated reply", async () => {
  server.holdDisk = true;
  const ws = await boot("legacy-upgrade-a-b-a");
  await waitFor(() => server.pendingDisk.length === 1);
  const firstS1 = server.pendingDisk.shift();

  server.holdDisk = false;
  await selectSession(S2, "s2");
  await waitFor(() => messages().textContent.includes("s2 prompt 6"));
  server.holdDisk = true;
  await selectSession(S1, "s1");
  await waitFor(() => server.pendingDisk.length === 1);
  const secondS1 = server.pendingDisk.shift();

  answerDisk(ws, firstS1, {
    messages: [{ role: "user", content: "OLD-A-TRUNCATED", entryId: "old-a" }],
    truncated: true,
  });
  await idle(50);
  expect(pageRequests()).toHaveLength(0);

  answerDisk(ws, secondS1, {
    messages: dataForSession("s1").diskMessages,
    truncated: false,
  });
  await waitFor(() => messages().textContent.includes("s1 prompt 6"));
  expect(pageRequests()).toHaveLength(0);
  expect(messages().textContent).not.toContain("OLD-A-TRUNCATED");
});

test("a different file with the same session id does not inherit the paged override", async () => {
  server.diskBySession.set(S1, {
    messages: [{ role: "user", content: "truncated s1 disk", entryId: "t1" }],
    truncated: true,
  });
  const ws = await boot("legacy-upgrade-file-identity");
  await waitFor(() => pageRequests().length === 1);
  answerPage(ws, pageRequests()[0], {
    entries: [
      {
        id: "file1-u",
        parentId: null,
        type: "message",
        message: { role: "user", content: "PAGED-FILE-S1" },
      },
    ],
  });
  await waitFor(() => messages().textContent.includes("PAGED-FILE-S1"));

  // The adopted file must hydrate its own entry anchor, not reuse the paged
  // override (or the transcript) from the previous file with the same id.
  server.diskBySession.set(S1_ALT, {
    messages: [{ role: "user", content: "ALT-FILE-DISK", entryId: "alt-u" }],
    truncated: false,
  });
  ws.reply(
    makeSnapshot(
      { workspaceId: "w1", sessionId: "s1", instanceId: "inst-one" },
      "alt-file-snapshot",
      {
        sessionFile: S1_ALT,
        historyMode: "legacy",
        messages: [{ role: "user", content: "ALT-FILE-LEGACY-SNAPSHOT" }],
      },
    ),
  );
  await waitFor(() => messages().querySelector('[data-entry-id="alt-u"]'));
  expect(messages().querySelector('[data-entry-id="alt-u"]').textContent).toContain(
    "ALT-FILE-DISK",
  );
  expect(messages().textContent).not.toContain("PAGED-FILE-S1");
  expect(pageRequests()).toHaveLength(1);
  expect(diskRequests().map((request) => request.sessionFile)).toEqual([S1, S1_ALT]);
});

test("legacy history coalesces Windows aliases in flight and retries after failure", async () => {
  const ws = await boot("legacy-disk-windows-alias");
  await waitFor(() => messages().querySelector('[data-entry-id="s1-u6"]'));
  server.holdDisk = true;
  const target = { workspaceId: "w1", sessionId: "s1", instanceId: "inst-one" };
  const original = String.raw`\\?\C:\Pi\Sessions\Alt.jsonl`;
  const alias = "c:/pi/sessions/alt.jsonl";
  const snapshot = (sessionFile) => ws.reply(makeSnapshot(target, null, { sessionFile }));

  snapshot(original);
  await waitFor(() => server.pendingDisk.length === 1);
  snapshot(alias);
  await idle(80);
  expect(server.pendingDisk.map((request) => request.sessionFile)).toEqual([original]);

  ws.reply({ type: "error", requestId: server.pendingDisk[0].requestId, error: "temporary" });
  await waitFor(() => globalThis.__picotSessionDebug.diskFetch?.status.startsWith("failed:"));
  snapshot(alias);
  await waitFor(() => server.pendingDisk.length === 2);
  expect(server.pendingDisk[1].sessionFile).toBe(alias);
  answerDisk(ws, server.pendingDisk[1], {
    messages: [{ role: "user", content: "Retried Windows anchor", entryId: "retry-u" }],
  });
  await waitFor(() => messages().querySelector('[data-entry-id="retry-u"]'));
  snapshot(original);
  await idle(80);
  expect(messages().querySelector('[data-entry-id="retry-u"]')).not.toBeNull();
  expect(server.pendingDisk).toHaveLength(2);
  expect(pageRequests()).toHaveLength(0);
});

test("an upgraded session stays paged after switching away and back despite legacy host mode", async () => {
  server.diskBySession.set(S1, {
    messages: [{ role: "user", content: "truncated s1 disk", entryId: "t1" }],
    truncated: true,
  });
  const ws = await boot("legacy-upgrade-switch-back");
  await waitFor(() => pageRequests().length === 1);
  answerPage(ws, pageRequests()[0], {
    entries: [
      {
        id: "first-u",
        parentId: null,
        type: "message",
        message: { role: "user", content: "PAGED-S1-FIRST" },
      },
    ],
  });
  await waitFor(() => messages().textContent.includes("PAGED-S1-FIRST"));

  server.diskBySession.set(S2, {
    messages: dataForSession("s2").diskMessages,
    truncated: false,
  });
  await selectSession(S2, "s2");
  await waitFor(() => messages().textContent.includes("s2 prompt 6"));
  // s2 remains on the legacy threshold path with its local gate.
  expect(pageRequests().filter((frame) => frame.sessionId === "s2")).toHaveLength(0);
  expect(messages().querySelector(".history-gate")).not.toBeNull();

  server.snapshotMessagesBySession.set("s1", [
    { role: "user", content: "LEGACY-SNAPSHOT-AFTER-RETURN" },
  ]);
  server.diskBySession.set(S1, {
    messages: dataForSession("s1").diskMessages,
    truncated: false,
  });
  await selectSession(S1, "s1");
  await waitFor(() => pageRequests().filter((frame) => frame.sessionId === "s1").length === 2);
  const returnedPage = pageRequests().filter((frame) => frame.sessionId === "s1")[1];
  expect(returnedPage.maxTurns).toBe(5);
  expect(returnedPage.sessionFile).toBe(S1);
  expect(returnedPage.before).toBeUndefined();
  expect(returnedPage.entryId).toBeUndefined();
  // No second legacy read for the reopened session.
  expect(diskRequests().filter((frame) => frame.sessionId === "s1")).toHaveLength(1);

  answerPage(ws, returnedPage, {
    entries: [
      {
        id: "return-u",
        parentId: null,
        type: "message",
        message: { role: "user", content: "PAGED-S1-RETURN" },
      },
    ],
  });
  await waitFor(() => messages().textContent.includes("PAGED-S1-RETURN"));
  await idle(40);
  expect(messages().textContent).not.toContain("LEGACY-SNAPSHOT-AFTER-RETURN");
  expect(pageRequests().filter((frame) => frame.sessionId === "s1")).toHaveLength(2);
  expect(diskRequests().filter((frame) => frame.sessionId === "s1")).toHaveLength(1);
});

test("paged meta truncation still shows the partial-history notice without re-upgrading", async () => {
  server.diskBySession.set(S1, {
    messages: dataForSession("s1").diskMessages,
    truncated: false,
  });
  server.getEntriesBySession.set("s1", { entries: [], leafId: null });
  server.treeBySession.set("s1", {
    entries: [],
    leafId: null,
    truncated: true,
  });
  server.metaBySession.set("s1", {
    entries: [
      {
        id: "meta-partial",
        parentId: null,
        type: "message",
        message: { role: "user", content: "PARTIAL-META-ENTRY" },
      },
    ],
    leafId: "meta-partial",
    leafState: "known",
    truncated: true,
    damage: { kind: "truncated_tail", offset: 123 },
  });

  const ws = await boot("legacy-upgrade-meta-truncated");
  await waitFor(() => messages().textContent.includes("s1 prompt 6"));
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => pageRequests().length === 1);
  await waitFor(() => metaRequests().length === 1);
  await waitFor(() => infoPanel().textContent.includes("PARTIAL-META-ENTRY"));
  const notice = infoPanel().querySelector(".info-panel-truncated-notice");
  expect(notice.hidden).toBe(false);
  expect(infoPanel().querySelector(".info-panel-tree-failed").hidden).toBe(true);

  answerPage(ws, pageRequests()[0], {
    entries: [
      {
        id: "meta-partial",
        parentId: null,
        type: "message",
        message: { role: "user", content: "PARTIAL-META-ENTRY" },
      },
    ],
  });
  await waitFor(() => messages().textContent.includes("PARTIAL-META-ENTRY"));
  await idle(60);
  expect(pageRequests()).toHaveLength(1);
  expect(metaRequests()).toHaveLength(1);
  expect(treeRequests().filter((frame) => frame.view === "info")).toHaveLength(1);
});

test("a truncated legacy snapshot alone upgrades once without painting its tail", async () => {
  server.holdDisk = true;
  const ws = await boot("legacy-upgrade-snapshot-only");
  await waitFor(() => diskRequests().length === 1);
  const runtime = { workspaceId: "w1", sessionId: "s1", instanceId: "inst-one" };
  const snapshot = makeSnapshot(runtime, null, {
    messages: [{ role: "user", content: "TRUNCATED-SNAPSHOT-TAIL", entryId: "truncated-u" }],
  });
  ws.reply({ ...snapshot, truncated: true });
  await waitFor(() => pageRequests().length === 1);
  expect(messages().textContent).not.toContain("TRUNCATED-SNAPSHOT-TAIL");
  answerPage(ws, pageRequests()[0], { entries: dataForSession("s1").entries });
  await waitFor(() => messages().textContent.includes("s1 prompt 6"));
  ws.reply({ ...snapshot, sequence: ++sequence, truncated: true });
  await idle();
  expect(pageRequests()).toHaveLength(1);
  expect(messages().textContent).not.toContain("TRUNCATED-SNAPSHOT-TAIL");
});
