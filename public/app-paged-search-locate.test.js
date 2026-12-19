// ABOUTME: jsdom UI tests for sidebar full-text search hitting paged history:
// ABOUTME: entryId locate, stale switch discard, branch notice, old-host compat.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));
const wsInstances = [];
const dataRequests = [];
const hostRequests = [];
const runtimeRequests = [];

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static historyPaging = true;
  static searchResults = [];
  static prepared = new Map();
  static sessionModes = new Map();
  static snapshotSeq = 0;

  constructor() {
    super();
    this.readyState = FakeWebSocket.CONNECTING;
    wsInstances.push(this);
    setTimeout(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    }, 0);
  }
  reply(frame) {
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(frame) }), 0);
  }
  send(raw) {
    const envelope = JSON.parse(raw);
    if (envelope.type === "hello") {
      this.reply({
        type: "hello_ack",
        protocolVersion: 2,
        capabilities: {
          native: true,
          management: true,
          ...(FakeWebSocket.historyPaging ? { historyPaging: true } : {}),
        },
      });
      return;
    }
    if (envelope.type === "runtime_subscribe") {
      this.reply({ type: "runtime_subscribed", requestId: envelope.requestId });
      return;
    }
    if (envelope.type === "runtime_snapshot_request") {
      this.reply({
        type: "runtime_snapshot",
        protocolVersion: 2,
        requestId: envelope.requestId,
        sequence: ++FakeWebSocket.snapshotSeq,
        target: envelope.target,
        historyMode: FakeWebSocket.sessionModes.get(envelope.target?.sessionId) || "legacy",
        sessionBytes: null,
        state: {
          lifecycle: "Idle",
          pi: {
            sessionFile: envelope.target?.sessionId
              ? `/sessions/${envelope.target.sessionId}.jsonl`
              : null,
            isStreaming: false,
            sessionId: envelope.target?.sessionId ?? null,
          },
          messages: [],
        },
      });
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
      dataRequests.push(envelope);
      if (envelope.operation === "search_sessions") {
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          operation: "search_sessions",
          results: FakeWebSocket.searchResults,
        });
        return;
      }
      if (envelope.operation === "read_session_messages_page") {
        return;
      }
      if (envelope.operation === "read_session_messages") {
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          operation: "read_session_messages",
          messages: [],
        });
        return;
      }
      this.reply({ type: "data_response", requestId: envelope.requestId, ok: true });
      return;
    }
    if (envelope.type === "host_request") {
      hostRequests.push(envelope);
      let response = null;
      if (envelope.operation === "workspace.list") response = { workspaces: [], removed: [] };
      else if (envelope.operation === "runtime_instances") response = { instances: [] };
      else if (envelope.operation === "workspace_target_prepare") {
        const sessionPath = envelope.args?.sessionPath || "";
        const match = /\/sessions\/([^/]+)\.jsonl$/.exec(sessionPath);
        const targetSessionId = match ? match[1] : "s2";
        const generation = hostRequests.filter(
          (frame) => frame.operation === "workspace_target_prepare",
        ).length;
        FakeWebSocket.prepared.set(generation, targetSessionId);
        FakeWebSocket.sessionModes.set(targetSessionId, "paged");
        response = {
          classification: "same",
          transitionGeneration: generation,
          targetWorkspaceId: "w1",
          targetSessionId,
          targetInstanceId: "primary",
          historyMode: "paged",
          sessionBytes: 170 * 1024 * 1024,
          targetOrigin: `${globalThis.location.origin}/workspaces/w1/sessions/${targetSessionId}`,
        };
      } else if (envelope.operation === "workspace_transition_commit") {
        const targetSessionId =
          FakeWebSocket.prepared.get(envelope.args?.transitionGeneration) || "s1";
        response = {
          targetOrigin: `${globalThis.location.origin}/workspaces/w1/sessions/${targetSessionId}`,
          workspaceGeneration: 9,
        };
      } else if (envelope.operation === "ephemeral_bootstrap") {
        response = [];
      } else if (envelope.operation === "workspace_transition_cancel") {
        response = { cancelled: true };
      } else if (envelope.operation === "pick_folder") {
        response = "/";
      }
      if (response) {
        this.reply({ type: "host_response", requestId: envelope.requestId, ok: true, response });
      }
    }
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

beforeEach(async () => {
  wsInstances.length = 0;
  dataRequests.length = 0;
  hostRequests.length = 0;
  runtimeRequests.length = 0;
  FakeWebSocket.historyPaging = true;
  FakeWebSocket.searchResults = [];
  FakeWebSocket.prepared = new Map();
  FakeWebSocket.sessionModes = new Map();
  FakeWebSocket.snapshotSeq = 0;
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
        JSON.stringify({ workspaceId: "w1", sessionId: "s1", instanceId: "primary" }),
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.innerHTML = "";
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

function pages() {
  return dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
}

function entry(id, role, text) {
  return {
    id,
    parentId: null,
    type: "message",
    message: {
      role,
      content: role === "assistant" ? [{ type: "text", text }] : text,
    },
  };
}

function branch(leafId) {
  return {
    leafState: "known",
    leafId,
    branchGeneration: 0,
    runtimeInstanceId: "primary",
    fileId: "1:2",
  };
}

function pagePayload({ entries, turns, leafId = entries.at(-1)?.id ?? null, hasMore = false }) {
  return {
    type: "data_response",
    operation: "read_session_messages_page",
    status: "complete",
    entries,
    turns,
    before: null,
    hasMore,
    omitted: false,
    branch: branch(leafId),
  };
}

function answerPage(ws, request, payload) {
  ws.reply({ ...payload, requestId: request.requestId });
}

function searchHitResult() {
  return {
    sessionId: "s2",
    sessionName: "Target session",
    firstMessage: "older prompt",
    sessionTimestamp: "2026-01-01T00:00:00.000Z",
    filePath: "/sessions/s2.jsonl",
    project: "/work/w1",
    entryId: "u0",
    matches: [{ role: "user", snippet: "find needle", entryId: "u0" }],
  };
}

async function boot(query) {
  if (query === "paged-search-locate") await import("./app.js?paged-search-locate");
  else if (query === "paged-search-stale-switch")
    await import("./app.js?paged-search-stale-switch");
  else if (query === "paged-search-locate-branch")
    await import("./app.js?paged-search-locate-branch");
  else if (query === "paged-search-locate-load-fail")
    await import("./app.js?paged-search-locate-load-fail");
  else if (query === "paged-search-locate-leaf-unknown")
    await import("./app.js?paged-search-locate-leaf-unknown");
  else if (query === "paged-search-old-host") await import("./app.js?paged-search-old-host");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.__picotSessionView.setFileBrowserWorkspacePath("/work/w1");
  return ws;
}

async function openSearchHit() {
  FakeWebSocket.searchResults = [searchHitResult()];
  const input = document.getElementById("session-search-input");
  input.value = "needle";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await waitFor(() => dataRequests.some((frame) => frame.operation === "search_sessions"));
  await waitFor(() => document.querySelector(".search-result-item"));
  const item = document.querySelector(".search-result-item");
  expect(item.dataset.entryId).toBe("u0");
  item.click();
  await waitFor(() => pages().some((frame) => frame.sessionId === "s2"));
  return pages().find((frame) => frame.sessionId === "s2");
}

function assertNoFullTranscriptPaths() {
  const forbiddenData = new Set([
    "read_session_messages",
    "read_session_tree",
    "read_session_tree_meta",
  ]);
  expect(
    dataRequests.filter((frame) => frame.sessionId === "s2" && forbiddenData.has(frame.operation)),
  ).toHaveLength(0);
  const forbiddenRuntime = new Set(["get_messages", "get_entries"]);
  expect(runtimeRequests.filter((frame) => forbiddenRuntime.has(frame.command?.type))).toHaveLength(
    0,
  );
}

test("search hit keeps entryId through async open and locates the unloaded turn by page op", async () => {
  const ws = await boot("paged-search-locate");
  const initialRequest = await openSearchHit();
  expect(initialRequest.sessionFile).toBe("/sessions/s2.jsonl");
  expect(initialRequest.entryId).toBeUndefined();
  expect(initialRequest.maxTurns).toBe(5);

  answerPage(
    ws,
    initialRequest,
    pagePayload({
      entries: [
        { ...entry("u4", "user", "newer prompt"), parentId: "a3" },
        { ...entry("a4", "assistant", "newer answer"), parentId: "u4" },
      ],
      turns: [{ start: 0, end: 2 }],
      leafId: "a4",
    }),
  );
  await waitFor(() => pages().length >= 2);
  const locate = pages().at(-1);
  expect(locate.sessionId).toBe("s2");
  expect(locate.entryId).toBe("u0");
  expect(locate.maxTurns).toBe(5);
  expect(locate.before).toBeUndefined();
  expect(document.getElementById("messages").textContent).toContain("newer prompt");

  const messages = document.getElementById("messages");
  messages.scrollTop = 100;
  Object.defineProperty(messages, "scrollHeight", { configurable: true, value: 2000 });
  Object.defineProperty(messages, "clientHeight", { configurable: true, value: 500 });
  messages.scrollTo = vi.fn(({ top: targetTop } = {}) => {
    if (typeof targetTop === "number") messages.scrollTop = targetTop;
  });
  const originalRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    if (this.dataset?.entryId === "u0") {
      const viewportTop = 450 - messages.scrollTop;
      return {
        top: viewportTop,
        bottom: viewportTop + 100,
        left: 0,
        right: 0,
        width: 0,
        height: 100,
      };
    }
    if (this.id === "messages") {
      return { top: 0, bottom: 500, left: 0, right: 0, width: 0, height: 500 };
    }
    return originalRect.call(this);
  };
  try {
    answerPage(
      ws,
      locate,
      pagePayload({
        entries: [
          { ...entry("u0", "user", "older prompt"), parentId: null },
          { ...entry("a0", "assistant", "older answer"), parentId: "u0" },
        ],
        turns: [{ start: 0, end: 2 }],
        leafId: "a0",
      }),
    );
    await waitFor(() => messages.textContent.includes("older answer"));
  } finally {
    Element.prototype.getBoundingClientRect = originalRect;
  }
  expect(messages.textContent).toContain("older prompt");
  const target = [...document.querySelectorAll("[data-entry-id='u0']")].at(-1);
  expect(target).toBeTruthy();
  expect(messages.scrollTo).toHaveBeenCalledWith({ top: 450, behavior: "smooth" });
  expect(messages.scrollTop).toBe(450);
  assertNoFullTranscriptPaths();
});

test("search locate pending request is discarded when another session is selected", async () => {
  const ws = await boot("paged-search-stale-switch");
  const staleInitial = await openSearchHit();

  await globalThis.__picotSessionView.select(
    { filePath: "/sessions/s3.jsonl", cwd: "/work/w1" },
    { path: "/work/w1" },
  );
  await waitFor(() => pages().some((frame) => frame.sessionId === "s3"));
  const newerInitial = pages().find((frame) => frame.sessionId === "s3");
  expect(newerInitial).toBeTruthy();

  answerPage(
    ws,
    staleInitial,
    pagePayload({
      entries: [
        { ...entry("u4", "user", "stale prompt"), parentId: "a3" },
        { ...entry("a4", "assistant", "stale answer"), parentId: "u4" },
      ],
      turns: [{ start: 0, end: 2 }],
      leafId: "a4",
    }),
  );
  answerPage(
    ws,
    newerInitial,
    pagePayload({
      entries: [
        { ...entry("u7", "user", "selected s3 prompt"), parentId: null },
        { ...entry("a7", "assistant", "selected s3 answer"), parentId: "u7" },
      ],
      turns: [{ start: 0, end: 2 }],
      leafId: "a7",
    }),
  );
  await waitFor(() =>
    document.getElementById("messages").textContent.includes("selected s3 answer"),
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(
    pages().filter((frame) => frame.entryId === "u0" && frame.requestId !== staleInitial.requestId),
  ).toHaveLength(0);
  expect(document.getElementById("messages").textContent).not.toContain("stale prompt");
  expect(document.getElementById("messages").textContent).toContain("selected s3 prompt");
  assertNoFullTranscriptPaths();
});

test("search locate on an inactive branch shows the branch notice and keeps loaded page", async () => {
  const ws = await boot("paged-search-locate-branch");
  const initialRequest = await openSearchHit();
  answerPage(
    ws,
    initialRequest,
    pagePayload({
      entries: [
        { ...entry("u4", "user", "kept prompt"), parentId: "a3" },
        { ...entry("a4", "assistant", "kept answer"), parentId: "u4" },
      ],
      turns: [{ start: 0, end: 2 }],
      leafId: "a4",
    }),
  );
  await waitFor(() => pages().length >= 2);
  const locate = pages().at(-1);
  expect(locate.entryId).toBe("u0");
  ws.reply({
    type: "error",
    requestId: locate.requestId,
    error: { code: "entry_not_active", message: "entry is on another branch" },
  });
  await waitFor(() =>
    document.getElementById("messages").textContent.includes("This entry is on another branch"),
  );
  const text = document.getElementById("messages").textContent;
  expect(text).toContain("kept prompt");
  expect(text).not.toContain("No messages yet");
  assertNoFullTranscriptPaths();
});

test("search hit initial page failure is explicit, never a fake empty/welcome state", async () => {
  const ws = await boot("paged-search-locate-load-fail");
  const initial = await openSearchHit();
  ws.reply({
    type: "error",
    requestId: initial.requestId,
    error: { code: "broken_chain", message: "damaged session" },
  });
  await waitFor(() =>
    document
      .getElementById("messages")
      .textContent.includes("History failed to load — use Refresh to retry."),
  );
  const messages = document.getElementById("messages");
  expect(messages.textContent).not.toContain("Type a message below to start chatting");
  expect(messages.querySelector(".welcome")).toBeNull();
  assertNoFullTranscriptPaths();
});

test("old host without historyPaging keeps the legacy open path and never locates by page", async () => {
  FakeWebSocket.historyPaging = false;
  await boot("paged-search-old-host");
  FakeWebSocket.searchResults = [searchHitResult()];
  const input = document.getElementById("session-search-input");
  input.value = "needle";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await waitFor(() => dataRequests.some((frame) => frame.operation === "search_sessions"));
  await waitFor(() => document.querySelector(".search-result-item"));
  document.querySelector(".search-result-item").click();
  await waitFor(() =>
    dataRequests.some(
      (frame) =>
        frame.operation === "read_session_messages" &&
        frame.sessionId === "s2" &&
        frame.sessionFile === "/sessions/s2.jsonl",
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(pages()).toHaveLength(0);
  expect(
    dataRequests.filter(
      (frame) => frame.operation === "read_session_messages" && frame.sessionId === "s2",
    ),
  ).toHaveLength(1);
});

test("a leaf_unknown wait keeps the pending search locate and runs it after the anchor arrives", async () => {
  const ws = await boot("paged-search-locate-leaf-unknown");
  const initialRequest = await openSearchHit();
  expect(initialRequest.sessionFile).toBe("/sessions/s2.jsonl");

  ws.reply({
    type: "error",
    requestId: initialRequest.requestId,
    error: { code: "leaf_unknown", message: "No authoritative session leaf is available yet" },
  });
  await waitFor(() => document.getElementById("messages").textContent.includes("Loading history"));
  const messages = document.getElementById("messages");
  expect(messages.querySelector(".error-message")).toBeNull();
  expect(messages.querySelector(".welcome")).toBeNull();

  ws.reply({
    type: "runtime_event",
    protocolVersion: 2,
    sequence: ++FakeWebSocket.snapshotSeq,
    target: { workspaceId: "w1", sessionId: "s2", instanceId: "primary" },
    event: {
      type: "session_leaf",
      reason: "session_start",
      leafState: "known",
      leafId: "a4",
      branchGeneration: 0,
      sessionFile: "/sessions/s2.jsonl",
      sessionId: "s2",
      runtimeInstanceId: "primary",
      checkpoint: null,
    },
  });
  await waitFor(() => pages().filter((frame) => frame.sessionId === "s2").length >= 2);
  const retry = pages()
    .filter((frame) => frame.sessionId === "s2")
    .at(-1);
  expect(retry.entryId).toBeUndefined();
  answerPage(
    ws,
    retry,
    pagePayload({
      entries: [
        { ...entry("u4", "user", "newer prompt"), parentId: "a3" },
        { ...entry("a4", "assistant", "newer answer"), parentId: "u4" },
      ],
      turns: [{ start: 0, end: 2 }],
      leafId: "a4",
    }),
  );
  await waitFor(() => pages().some((frame) => frame.sessionId === "s2" && frame.entryId === "u0"));
  const locate = pages().find((frame) => frame.sessionId === "s2" && frame.entryId === "u0");
  expect(locate.maxTurns).toBe(5);
  await waitFor(() => messages.textContent.includes("newer prompt"));
  expect(messages.querySelector(".error-message")).toBeNull();
  assertNoFullTranscriptPaths();
});
