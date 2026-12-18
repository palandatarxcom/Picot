// ABOUTME: jsdom UI tests for server-paged main-chat history: initial mirror
// ABOUTME: page, incremental older-page prepend, gate removal and load-all cancel.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));
const wsInstances = [];
const dataRequests = [];

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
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
        capabilities: { native: true, management: true, historyPaging: true },
      });
      return;
    }
    if (envelope.type === "runtime_subscribe") {
      this.reply({ type: "runtime_subscribed", requestId: envelope.requestId });
      return;
    }
    if (envelope.type === "data_request") {
      dataRequests.push(envelope);
      return;
    }
    if (envelope.type === "host_request") {
      let response = null;
      if (envelope.operation === "workspace.list") response = { workspaces: [], removed: [] };
      else if (envelope.operation === "runtime_instances") response = { instances: [] };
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

const target = { workspaceId: "w1", sessionId: "s1", instanceId: "primary" };
const sessionFile = "/sessions/s1.jsonl";

function turnEntries(indices) {
  const entries = [];
  for (const i of indices) {
    entries.push({
      id: `u${i}`,
      parentId: null,
      type: "message",
      message: { role: "user", content: `prompt ${i}` },
    });
    entries.push({
      id: `a${i}`,
      parentId: `u${i}`,
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: `answer ${i}` }] },
    });
  }
  return entries;
}

function pagePayload({ indices, before = null, hasMore = false, branchGeneration = 0 }) {
  const entries = turnEntries(indices);
  return {
    type: "data_response",
    operation: "read_session_messages_page",
    status: "complete",
    entries,
    turns: indices.map((_, index) => ({ start: index * 2, end: index * 2 + 2 })),
    before,
    hasMore,
    omitted: false,
    branch: {
      leafState: "known",
      leafId: `a${indices.at(-1)}`,
      branchGeneration,
      runtimeInstanceId: "primary",
      fileId: "1:2",
    },
  };
}

async function waitFor(predicate, timeout = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

function answerPage(ws, request, payload) {
  ws.reply({ ...payload, requestId: request.requestId });
}

test("paged main chat renders 5 turns, prepends older page incrementally and removes the last gate", async () => {
  await import("./app.js?paged-history-flow");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() =>
    dataRequests.some((frame) => frame.operation === "read_session_messages_page"),
  );
  const initial = dataRequests.at(-1);
  expect(initial.args ?? initial).toMatchObject({
    workspaceId: "w1",
    sessionId: "s1",
    sessionFile,
    maxTurns: 5,
  });
  answerPage(ws, initial, pagePayload({ indices: [4, 5, 6, 7, 8], before: "c2", hasMore: true }));
  await loadPromise;

  const messages = document.getElementById("messages");
  const users = () => [...messages.querySelectorAll(".message.user")];
  expect(users()).toHaveLength(5);
  expect(users()[0].textContent).toContain("prompt 4");
  const gate = messages.querySelector(".history-gate");
  expect(gate).not.toBeNull();
  expect(gate.querySelector(".history-gate-btn").textContent).toBe("Load older history");
  expect(gate.textContent).not.toMatch(/\(\d+\)/);

  // Keep a reference to the already-mounted turn: incremental prepend must
  // keep it connected and compensate the scroll anchor instead of rebuilding.
  const oldTurnNode = messages.querySelector("[data-turn-id]");
  const oldTurnId = oldTurnNode.dataset.turnId;
  messages.scrollTop = 40;

  gate.querySelector(".history-gate-btn").click();
  await waitFor(
    () => dataRequests.filter((f) => f.operation === "read_session_messages_page").length === 2,
  );
  const older = dataRequests.at(-1);
  expect(older.before).toBe("c2");
  expect(older.maxTurns).toBe(2);
  expect(older.sessionFile).toBeUndefined();
  answerPage(ws, older, pagePayload({ indices: [2, 3], before: null, hasMore: false }));
  await waitFor(() => users().length === 7);

  expect(users()[0].textContent).toContain("prompt 2");
  expect(users()[1].textContent).toContain("prompt 3");
  expect(oldTurnNode.isConnected).toBe(true);
  expect(messages.querySelector(`[data-turn-id="${oldTurnId}"]`)).toBe(oldTurnNode);
  // Last page removes the gate control and its auto-reveal listener.
  expect(messages.querySelector(".history-gate")).toBeNull();
});

test("load-all cancel stops requesting further pages and stale older responses are ignored", async () => {
  await import("./app.js?paged-history-loadall");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  const pageRequests = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  await waitFor(() => pageRequests().length >= 1);
  answerPage(
    ws,
    pageRequests()[0],
    pagePayload({ indices: [4, 5, 6, 7, 8], before: "c2", hasMore: true }),
  );
  await loadPromise;
  const beforeCount = pageRequests().length;
  const allPromise = globalThis.__picotPagedHistory.all();
  await waitFor(() => pageRequests().length > beforeCount);
  const firstPage = pageRequests().at(-1);
  globalThis.__picotPagedHistory.state.cancelLoadAll();
  answerPage(ws, firstPage, pagePayload({ indices: [2, 3], before: "c1", hasMore: true }));
  await allPromise;
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(pageRequests().length).toBe(beforeCount + 1);
});

test("Info locate requests an unloaded entry via read_session_messages_page entryId", async () => {
  await import("./app.js?paged-history-locate");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  await waitFor(() => pages().length >= 1);
  answerPage(ws, pages()[0], pagePayload({ indices: [4, 5], hasMore: false }));
  await loadPromise;

  const locatePromise = globalThis.__picotPagedHistory.locate("u0");
  await waitFor(() => pages().length >= 2);
  const locate = pages().at(-1);
  expect(locate.entryId).toBe("u0");
  expect(locate.maxTurns).toBe(5);
  expect(locate.before).toBeUndefined();
  answerPage(ws, locate, pagePayload({ indices: [0], hasMore: false }));
  const anchor = await locatePromise;
  expect(anchor).not.toBeNull();
  expect(document.getElementById("messages").textContent).toContain("prompt 0");
});

test("session_tree branch generation change resets and refetches the paged transcript", async () => {
  await import("./app.js?paged-history-branch");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(ws, pages()[0], pagePayload({ indices: [4, 5], hasMore: false }));
  await loadPromise;
  expect(document.getElementById("messages").textContent).toContain("prompt 4");

  globalThis.__picotPagedHistory.leaf({
    type: "session_leaf",
    reason: "session_tree",
    leafState: "known",
    leafId: "a1",
    branchGeneration: 1,
    sessionFile,
    sessionId: "s1",
    runtimeInstanceId: "primary",
  });
  await waitFor(() => pages().length >= 2);
  answerPage(
    ws,
    pages().at(-1),
    pagePayload({ indices: [0, 1], hasMore: false, branchGeneration: 1 }),
  );
  await waitFor(() => document.getElementById("messages").textContent.includes("prompt 1"));
  expect(document.getElementById("messages").textContent).not.toContain("prompt 4");
});

test("checkpoint tail resync preserves older loaded turns and replaces only the overlapping tail", async () => {
  await import("./app.js?paged-history-tail-resync");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(
    ws,
    pages()[0],
    pagePayload({ indices: [4, 5, 6, 7, 8], before: "c2", hasMore: true }),
  );
  await loadPromise;

  document.querySelector(".history-gate-btn").click();
  await waitFor(() => pages().length >= 2);
  answerPage(ws, pages().at(-1), pagePayload({ indices: [2, 3], before: "c1", hasMore: true }));
  await waitFor(() => document.getElementById("messages").textContent.includes("prompt 2"));
  const messages = document.getElementById("messages");
  const olderTurn = [...messages.querySelectorAll("[data-turn-id]")].find((el) =>
    el.textContent.includes("prompt 2"),
  );
  expect(olderTurn).toBeTruthy();

  globalThis.__picotPagedHistory.leaf({
    type: "session_leaf",
    reason: "turn_end",
    leafState: "known",
    leafId: "a9",
    branchGeneration: 0,
    sessionFile,
    sessionId: "s1",
    runtimeInstanceId: "primary",
    checkpoint: { leafId: "a9", entryIds: ["u9", "a9"] },
  });
  await waitFor(() => pages().length >= 3);
  const resync = pages().at(-1);
  expect(resync.before).toBeUndefined();
  expect(resync.maxTurns).toBe(5);
  answerPage(ws, resync, pagePayload({ indices: [4, 5, 6, 7, 8, 9], hasMore: false }));
  await waitFor(() =>
    [...messages.querySelectorAll(".message.user")].some((el) =>
      el.textContent.includes("prompt 9"),
    ),
  );
  const userTexts = [...messages.querySelectorAll(".message.user")].map((el) => el.textContent);
  expect(userTexts.filter((text) => text.includes("prompt 4"))).toHaveLength(1);
  expect(userTexts.filter((text) => text.includes("prompt 9"))).toHaveLength(1);
  expect(userTexts[0]).toContain("prompt 2");
  expect(olderTurn.isConnected).toBe(true);
});

test("a sequence-gap error frame triggers paged tail resync without full transcript fallback", async () => {
  await import("./app.js?paged-history-sequence-gap");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(
    ws,
    pages()[0],
    pagePayload({ indices: [4, 5, 6, 7, 8], before: "c2", hasMore: true }),
  );
  await loadPromise;

  const fullRequests = () =>
    dataRequests.filter(
      (frame) =>
        frame.operation === "read_session_messages" || frame.operation === "read_session_tree",
    );
  const fullBefore = fullRequests().length;

  ws.onmessage({
    data: JSON.stringify({
      type: "error",
      error: { code: "event_sequence_gap", message: "Runtime events were missed" },
    }),
  });
  await waitFor(() => pages().length >= 2);
  const resync = pages().at(-1);
  expect(resync.before).toBeUndefined();
  expect(resync.maxTurns).toBe(5);
  answerPage(ws, resync, pagePayload({ indices: [4, 5, 6, 7, 8, 9], hasMore: false }));
  await waitFor(() => document.getElementById("messages").textContent.includes("prompt 9"));
  expect(fullRequests()).toHaveLength(fullBefore);
});

test("paged history prefetches the next page and reveals it locally at the top scroll", async () => {
  await import("./app.js?paged-history-prefetch");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(
    ws,
    pages()[0],
    pagePayload({ indices: [4, 5, 6, 7, 8], before: "c2", hasMore: true }),
  );
  await loadPromise;
  const messages = document.getElementById("messages");
  Object.defineProperty(messages, "scrollHeight", { configurable: true, value: 3000 });
  Object.defineProperty(messages, "clientHeight", { configurable: true, value: 800 });
  // Scrolling within ~600px of the top prefetches the next older page.
  messages.scrollTop = 500;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 2);
  const prefetch = pages().at(-1);
  expect(prefetch.before).toBe("c2");
  expect(prefetch.maxTurns).toBe(2);
  expect(prefetch.sessionFile).toBeUndefined();
  // Waiting for the next page exposes no clickable gate buttons.
  expect(messages.querySelector(".history-gate-btn").disabled).toBe(true);
  expect(messages.querySelector(".history-gate-all").disabled).toBe(true);
  answerPage(ws, prefetch, pagePayload({ indices: [2, 3], before: "c1", hasMore: true }));
  await waitFor(() => globalThis.__picotPagedHistory.state.prefetched !== null);
  // Cached but not rendered: the transcript still shows the initial page.
  expect(messages.textContent).not.toContain("prompt 2");
  expect(pages().length).toBe(2);
  const oldTurnNode = messages.querySelector("[data-turn-id]");
  // Real scroll to the top: the cached page prepends locally with no wait.
  messages.scrollTop = 40;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => messages.textContent.includes("prompt 2"));
  expect(pages().length).toBe(2);
  expect(oldTurnNode.isConnected).toBe(true);
  expect(messages.textContent).toContain("prompt 3");
  // Scrolling near the top again prefetches the following page.
  messages.scrollTop = 500;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 3);
  expect(pages().at(-1).before).toBe("c1");
});

test("a failed prefetch leaves the manual gate buttons usable without retry storm", async () => {
  await import("./app.js?paged-history-prefetch-fail");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(
    ws,
    pages()[0],
    pagePayload({ indices: [4, 5, 6, 7, 8], before: "c2", hasMore: true }),
  );
  await loadPromise;
  const messages = document.getElementById("messages");
  messages.scrollTop = 500;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 2);
  const prefetch = pages().at(-1);
  ws.reply({
    type: "error",
    requestId: prefetch.requestId,
    error: { code: "session_read_failed", message: "boom" },
  });
  await waitFor(() => messages.querySelector(".history-gate-btn").disabled === false);
  expect(messages.querySelector(".history-gate-all").disabled).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(pages().length).toBe(2);
  messages.querySelector(".history-gate-btn").click();
  await waitFor(() => pages().length >= 3);
  const manual = pages().at(-1);
  expect(manual.before).toBe("c2");
  answerPage(ws, manual, pagePayload({ indices: [2, 3], before: null, hasMore: false }));
  await waitFor(() => messages.textContent.includes("prompt 2"));
});

test("switching sessions discards a cached prefetch page", async () => {
  await import("./app.js?paged-history-prefetch-switch");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(
    ws,
    pages()[0],
    pagePayload({ indices: [4, 5, 6, 7, 8], before: "c2", hasMore: true }),
  );
  await loadPromise;
  const messages = document.getElementById("messages");
  messages.scrollTop = 500;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 2);
  answerPage(ws, pages().at(-1), pagePayload({ indices: [2, 3], before: "c1", hasMore: true }));
  await waitFor(() => globalThis.__picotPagedHistory.state.prefetched !== null);
  expect(messages.textContent).not.toContain("prompt 2");

  const switchLoad = globalThis.__picotPagedHistory.load(
    { workspaceId: "w1", sessionId: "s2", instanceId: "primary" },
    "/sessions/s2.jsonl",
  );
  await waitFor(() => pages().some((frame) => frame.sessionId === "s2"));
  expect(globalThis.__picotPagedHistory.state.prefetched).toBeNull();
  expect(globalThis.__picotPagedHistory.state.identity.sessionId).toBe("s2");
  answerPage(
    ws,
    pages().find((frame) => frame.sessionId === "s2"),
    pagePayload({ indices: [9], hasMore: false }),
  );
  await switchLoad;
  await waitFor(() => messages.textContent.includes("prompt 9"));
  expect(messages.textContent).not.toContain("prompt 2");
});

test("a branch anchor reset discards a cached prefetch page", async () => {
  await import("./app.js?paged-history-prefetch-branch");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(
    ws,
    pages()[0],
    pagePayload({ indices: [4, 5, 6, 7, 8], before: "c2", hasMore: true }),
  );
  await loadPromise;
  const messages = document.getElementById("messages");
  messages.scrollTop = 500;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 2);
  answerPage(ws, pages().at(-1), pagePayload({ indices: [2, 3], before: "c1", hasMore: true }));
  await waitFor(() => globalThis.__picotPagedHistory.state.prefetched !== null);

  globalThis.__picotPagedHistory.leaf({
    type: "session_leaf",
    reason: "session_tree",
    leafState: "known",
    leafId: "a1",
    branchGeneration: 1,
    sessionFile,
    sessionId: "s1",
    runtimeInstanceId: "primary",
  });
  expect(globalThis.__picotPagedHistory.state.prefetched).toBeNull();
  await waitFor(() => pages().length >= 3);
  const refreshed = pages().at(-1);
  expect(refreshed.before).toBeUndefined();
  answerPage(ws, refreshed, pagePayload({ indices: [0, 1], hasMore: false, branchGeneration: 1 }));
  await waitFor(() => messages.textContent.includes("prompt 1"));
  expect(messages.textContent).not.toContain("prompt 2");
});

test("a cursor_file_changed older response drops the cursor and refetches the tail once", async () => {
  await import("./app.js?paged-history-cursor-changed");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(
    ws,
    pages()[0],
    pagePayload({ indices: [4, 5, 6, 7, 8], before: "c2", hasMore: true }),
  );
  await loadPromise;
  const messages = document.getElementById("messages");
  messages.scrollTop = 500;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 2);
  const stale = pages().at(-1);
  expect(stale.before).toBe("c2");
  ws.reply({
    type: "error",
    requestId: stale.requestId,
    error: { code: "cursor_file_changed", message: "Session file changed" },
  });
  // One fresh tail request (no cursor, initial budget, confirmed hint).
  await waitFor(() => pages().length >= 3);
  const resync = pages().at(-1);
  expect(resync.before).toBeUndefined();
  expect(resync.maxTurns).toBe(5);
  expect(resync.sessionFile).toBe(sessionFile);
  answerPage(ws, resync, pagePayload({ indices: [4, 5, 6, 7, 8, 9], before: "c9", hasMore: true }));
  await waitFor(() => messages.textContent.includes("prompt 9"));
  expect(messages.textContent).toContain("prompt 4");
  expect(globalThis.__picotPagedHistory.state.prefetched).toBeNull();
  // The next prefetch uses the new cursor; a second invalidation is not
  // retried again (recovery is one-shot until a cursor page succeeds).
  messages.scrollTop = 300;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 4);
  const next = pages().at(-1);
  expect(next.before).toBe("c9");
  ws.reply({
    type: "error",
    requestId: next.requestId,
    error: { code: "cursor_file_changed", message: "Session file changed again" },
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(pages().length).toBe(4);
  const tailRequests = pages()
    .slice(1)
    .filter((frame) => frame.before === undefined && frame.maxTurns === 5);
  expect(tailRequests).toHaveLength(1);
  expect(globalThis.__picotPagedHistory.state.before).toBeNull();
});

test("short-viewport auto loading does not storm on repeated cursor_file_changed", async () => {
  await import("./app.js?paged-history-cursor-storm");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const messages = document.getElementById("messages");
  Object.defineProperty(messages, "scrollHeight", { configurable: true, value: 100 });
  Object.defineProperty(messages, "clientHeight", { configurable: true, value: 800 });
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(
    ws,
    pages()[0],
    pagePayload({ indices: [4, 5, 6, 7, 8], before: "c2", hasMore: true }),
  );
  await loadPromise;
  // The short viewport continues automatically with the older page.
  await waitFor(() => pages().length >= 2);
  const older = pages().at(-1);
  expect(older.before).toBe("c2");
  ws.reply({
    type: "error",
    requestId: older.requestId,
    error: { code: "cursor_file_changed", message: "Session file changed" },
  });
  await waitFor(() => pages().length >= 3);
  const resync = pages().at(-1);
  expect(resync.before).toBeUndefined();
  expect(resync.maxTurns).toBe(5);
  answerPage(ws, resync, pagePayload({ indices: [4, 5, 6, 7, 8, 9], before: "c9", hasMore: true }));
  await waitFor(() => messages.textContent.includes("prompt 9"));
  messages.scrollTop = 500;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 4);
  const afterRecovery = pages().at(-1);
  expect(afterRecovery.before).toBe("c9");
  ws.reply({
    type: "error",
    requestId: afterRecovery.requestId,
    error: { code: "cursor_file_changed", message: "Session file changed again" },
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(pages().length).toBe(4);
  expect(
    pages()
      .slice(1)
      .filter((frame) => frame.before === undefined && frame.maxTurns === 5),
  ).toHaveLength(1);
});
