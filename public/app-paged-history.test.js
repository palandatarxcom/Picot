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
  runtimeSequence = 0;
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
let runtimeSequence = 0;

function sendRuntimeEvent(ws, event) {
  runtimeSequence += 1;
  ws.onmessage({
    data: JSON.stringify({
      type: "runtime_event",
      protocolVersion: 2,
      sequence: runtimeSequence,
      target,
      event,
    }),
  });
}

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

function pagePayload({
  indices,
  before = null,
  hasMore = false,
  after,
  hasNewer,
  branchGeneration = 0,
}) {
  const entries = turnEntries(indices);
  return {
    type: "data_response",
    operation: "read_session_messages_page",
    status: "complete",
    entries,
    turns: indices.map((_, index) => ({ start: index * 2, end: index * 2 + 2 })),
    before,
    hasMore,
    ...(after !== undefined ? { after } : {}),
    ...(hasNewer !== undefined ? { hasNewer } : {}),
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

test("load-all cancel stops further requests without skipping the in-flight older page", async () => {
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
  expect(document.querySelector("#messages").textContent).toContain("prompt 2");
  const next = globalThis.__picotPagedHistory.older();
  await waitFor(() => pageRequests().length === beforeCount + 2);
  expect(pageRequests().at(-1).before).toBe("c1");
  answerPage(ws, pageRequests().at(-1), pagePayload({ indices: [0, 1] }));
  await next;
  expect(
    [...document.querySelectorAll("#messages [data-turn-id]")].map((el) => el.dataset.turnId),
  ).toEqual(Array.from({ length: 9 }, (_, i) => `u${i}`));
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

  // A usable leaf is already known (avoid the first-anchor immediate path):
  // this checkpoint is an ordinary mid-run persistence checkpoint.
  globalThis.__picotPagedHistory.state.anchor = {
    leafState: "known",
    leafId: "a8",
    branchGeneration: 0,
    sessionFile,
    sessionId: "s1",
    runtimeInstanceId: "primary",
  };
  sendRuntimeEvent(ws, { type: "agent_start" });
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
  await new Promise((resolve) => setTimeout(resolve, 30));
  // Mid-run checkpoints defer; the authoritative settle consumes the resync.
  expect(pages().length).toBe(2);
  sendRuntimeEvent(ws, { type: "agent_end", aborted: false, willRetry: false });
  sendRuntimeEvent(ws, { type: "agent_settled", aborted: false });
  await waitFor(() => pages().length >= 3);
  const resync = pages().at(-1);
  expect(resync.before).toBeUndefined();
  expect(resync.maxTurns).toBe(5);
  answerPage(
    ws,
    resync,
    pagePayload({ indices: [4, 5, 6, 7, 8, 9], before: "tail-before", hasMore: true }),
  );
  await waitFor(() =>
    [...messages.querySelectorAll(".message.user")].some((el) =>
      el.textContent.includes("prompt 9"),
    ),
  );
  const userTexts = [...messages.querySelectorAll(".message.user")].map((el) => el.textContent);
  expect(userTexts.filter((text) => text.includes("prompt 4"))).toHaveLength(1);
  expect(userTexts.filter((text) => text.includes("prompt 9"))).toHaveLength(1);
  messages.querySelector(".history-gate-btn").click();
  await waitFor(() => pages().length === 4);
  expect(pages()[3].before).toBe("c1");
  answerPage(ws, pages()[3], pagePayload({ indices: [2, 3], before: "advanced", hasMore: true }));
  const button = () => messages.querySelector(".history-gate-btn:not(:disabled)");
  await waitFor(button);
  button().click();
  await waitFor(() => pages().length === 5);
  expect(pages()[4].before).toBe("advanced");
  answerPage(ws, pages()[4], pagePayload({ indices: [0, 1] }));
  await waitFor(() => messages.textContent.includes("prompt 0"));
  expect([...messages.querySelectorAll("[data-turn-id]")].map((el) => el.dataset.turnId)).toEqual(
    Array.from({ length: 10 }, (_, i) => `u${i}`),
  );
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

test("a 96px top scroll loads the next older page directly without a proximity prefetch cache", async () => {
  await import("./app.js?paged-history-auto-older");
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
  // No 600px proximity prefetch: a mid-list scroll makes no request.
  messages.scrollTop = 500;
  messages.dispatchEvent(new Event("scroll"));
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(pages().length).toBe(1);
  // Crossing the 96px top threshold requests the next older page directly;
  // gate buttons stay disabled while the request is in flight.
  messages.scrollTop = 40;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 2);
  const older = pages().at(-1);
  expect(older.before).toBe("c2");
  expect(older.maxTurns).toBe(2);
  expect(older.sessionFile).toBeUndefined();
  expect(messages.querySelector(".history-gate-btn").disabled).toBe(true);
  expect(messages.querySelector(".history-gate-all").disabled).toBe(true);
  const oldTurnNode = messages.querySelector("[data-turn-id]");
  answerPage(ws, older, pagePayload({ indices: [2, 3], before: "c1", hasMore: true }));
  await waitFor(() => messages.textContent.includes("prompt 2"));
  expect(oldTurnNode.isConnected).toBe(true);
  expect(messages.textContent).toContain("prompt 3");
  // The manual gate button requests the following page from the new cursor.
  messages.querySelector(".history-gate-btn").click();
  await waitFor(() => pages().length >= 3);
  expect(pages().at(-1).before).toBe("c1");
});

test("a failed automatic older-page load leaves the manual gate buttons usable without retry storm", async () => {
  await import("./app.js?paged-history-auto-older-fail");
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
  messages.scrollTop = 40;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 2);
  const auto = pages().at(-1);
  ws.reply({
    type: "error",
    requestId: auto.requestId,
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

test("switching sessions resets the paged window and drops the previous cursor", async () => {
  await import("./app.js?paged-history-switch");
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

  const switchLoad = globalThis.__picotPagedHistory.load(
    { workspaceId: "w1", sessionId: "s2", instanceId: "primary" },
    "/sessions/s2.jsonl",
  );
  await waitFor(() => pages().some((frame) => frame.sessionId === "s2"));
  expect(globalThis.__picotPagedHistory.state.identity.sessionId).toBe("s2");
  expect(globalThis.__picotPagedHistory.state.atLatest).toBe(true);
  answerPage(
    ws,
    pages().find((frame) => frame.sessionId === "s2"),
    pagePayload({ indices: [9], hasMore: false }),
  );
  await switchLoad;
  const messages = document.getElementById("messages");
  await waitFor(() => messages.textContent.includes("prompt 9"));
  expect(messages.textContent).not.toContain("prompt 4");
  expect(globalThis.__picotPagedHistory.state.before).toBeNull();
});

test("a branch anchor reset drops loaded older pages and refetches the active branch", async () => {
  await import("./app.js?paged-history-branch-reset");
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
  messages.scrollTop = 40;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 2);
  answerPage(ws, pages().at(-1), pagePayload({ indices: [2, 3], before: "c1", hasMore: true }));
  await waitFor(() => messages.textContent.includes("prompt 2"));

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
  await waitFor(() => pages().length >= 3);
  const refreshed = pages().at(-1);
  expect(refreshed.before).toBeUndefined();
  answerPage(ws, refreshed, pagePayload({ indices: [0, 1], hasMore: false, branchGeneration: 1 }));
  await waitFor(() => messages.textContent.includes("prompt 1"));
  expect(messages.textContent).not.toContain("prompt 2");
  expect(messages.textContent).not.toContain("prompt 4");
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
  messages.scrollTop = 40;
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
  // The next request uses the new cursor; a second invalidation is not
  // retried again (recovery is one-shot until a cursor page succeeds).
  messages.querySelector(".history-gate-btn").click();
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
  messages.querySelector(".history-gate-btn").click();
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

test("a session_leaf file change resets the paged identity and refetches the new file", async () => {
  await import("./app.js?paged-history-file-change");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(ws, pages()[0], pagePayload({ indices: [4, 5], hasMore: false }));
  await loadPromise;
  await waitFor(() => document.getElementById("messages").textContent.includes("prompt 4"));

  globalThis.__picotPagedHistory.leaf({
    type: "session_leaf",
    reason: "session_tree",
    leafState: "known",
    leafId: "a1",
    branchGeneration: 1,
    sessionFile: "/sessions/s1-fork.jsonl",
    sessionId: "s1",
    runtimeInstanceId: "primary",
  });
  await waitFor(() => pages().length >= 2);
  const refetched = pages().at(-1);
  expect(refetched.before).toBeUndefined();
  expect(refetched.sessionFile).toBe("/sessions/s1-fork.jsonl");
  expect(refetched.maxTurns).toBe(5);
  answerPage(ws, refetched, pagePayload({ indices: [0, 1], hasMore: false, branchGeneration: 1 }));
  const messages = document.getElementById("messages");
  await waitFor(() => messages.textContent.includes("prompt 1"));
  expect(messages.textContent).not.toContain("prompt 4");
  expect(globalThis.__picotPagedHistory.state.identity.sessionFile).toBe("/sessions/s1-fork.jsonl");
  expect(globalThis.__picotPagedHistory.state.atLatest).toBe(true);
});

test("a mounted click supersedes a pending locate before it can replace the transcript", async () => {
  await import("./app.js?paged-history-locate-race");
  const ws = wsInstances.at(-1);
  await waitFor(() => ws.readyState === FakeWebSocket.OPEN);
  const pages = () => dataRequests.filter((f) => f.operation === "read_session_messages_page");
  const history = globalThis.__picotPagedHistory;
  const initial = history.load(target, sessionFile);
  await waitFor(() => pages().length === 1);
  answerPage(ws, pages()[0], pagePayload({ indices: [78, 79] }));
  await initial;
  const old = history.locate("u0");
  await waitFor(() => pages().length === 2);
  expect((await history.locate("u79"))?.dataset.entryId).toBe("u79");
  answerPage(ws, pages()[1], pagePayload({ indices: [0] }));
  expect(await old).toBeNull();
  expect(
    [...document.querySelectorAll("#messages [data-turn-id]")].map((el) => el.dataset.turnId),
  ).toEqual(["u78", "u79"]);
});

test("locate resumes after the automatic scan budget and scrolls to its original target", async () => {
  await import("./app.js?paged-history-locate-continue");
  const ws = wsInstances.at(-1);
  await waitFor(() => ws.readyState === FakeWebSocket.OPEN);
  const pages = () => dataRequests.filter((f) => f.operation === "read_session_messages_page");
  const history = globalThis.__picotPagedHistory;
  const initial = history.load(target, sessionFile);
  await waitFor(() => pages().length === 1);
  answerPage(ws, pages()[0], pagePayload({ indices: [78, 79] }));
  await initial;
  const result = history.locate("u42");
  for (let i = 1; i <= 6; i++) {
    await waitFor(() => pages().length === i + 1);
    answerPage(ws, pages()[i], {
      type: "data_response",
      operation: "read_session_messages_page",
      status: "in_progress",
      before: `scan-${i}`,
      hasMore: null,
    });
  }
  await waitFor(() => document.querySelector(".history-gate-all:not(:disabled)"));
  document.querySelector(".history-gate-all").click();
  await waitFor(() => pages().length === 8);
  expect(pages()[7].before).toBe("scan-6");
  expect(pages()[7].entryId).toBeUndefined();
  answerPage(ws, pages()[7], pagePayload({ indices: [41, 42] }));
  expect((await result)?.dataset.entryId).toBe("u42");
});

test("omitted content is announced even when there are no older turns", async () => {
  await import("./app.js?paged-history-omitted");
  const ws = wsInstances.at(-1);
  await waitFor(() => ws.readyState === FakeWebSocket.OPEN);
  const pages = () => dataRequests.filter((f) => f.operation === "read_session_messages_page");
  const history = globalThis.__picotPagedHistory;
  const initial = history.load(target, sessionFile);
  await waitFor(() => pages().length === 1);
  answerPage(ws, pages()[0], { ...pagePayload({ indices: [0] }), omitted: true });
  await initial;
  expect(document.querySelector("#messages .history-gate")).toBeNull();
  expect(document.querySelector("#messages").textContent).toMatch(/omitted/i);
  const changed = history.load(target, sessionFile);
  await waitFor(() => pages().length === 2);
  answerPage(ws, pages()[1], pagePayload({ indices: [2], before: "older", hasMore: true }));
  await changed;
  expect(document.querySelector("#messages .history-gate")).not.toBeNull();
  expect(document.querySelector("#messages").textContent).not.toMatch(/omitted/i);
});

test("invalidated older cursor never joins a non-overlapping tail onto the old window", async () => {
  await import("./app.js?paged-history-cursor-disjoint");
  const ws = wsInstances.at(-1);
  await waitFor(() => ws.readyState === FakeWebSocket.OPEN);
  const pages = () => dataRequests.filter((f) => f.operation === "read_session_messages_page");
  const history = globalThis.__picotPagedHistory;
  const initial = history.load(target, sessionFile);
  await waitFor(() => pages().length === 1);
  answerPage(ws, pages()[0], pagePayload({ indices: [10, 11], before: "old", hasMore: true }));
  await initial;
  const older = history.older();
  await waitFor(() => pages().length === 2);
  ws.reply({
    type: "error",
    requestId: pages()[1].requestId,
    error: { code: "cursor_file_changed", message: "Session file changed" },
  });
  await waitFor(() => pages().length === 3);
  answerPage(
    ws,
    pages()[2],
    pagePayload({ indices: [78, 79, 80, 81], before: "fresh", hasMore: true }),
  );
  await older;
  expect(
    [...document.querySelectorAll("#messages [data-turn-id]")].map((el) => el.dataset.turnId),
  ).toEqual(["u78", "u79", "u80", "u81"]);
  const next = history.older();
  await waitFor(() => pages().length === 4);
  expect(pages()[3].before).toBe("fresh");
  answerPage(ws, pages()[3], pagePayload({ indices: [76, 77], hasMore: false }));
  await next;
  expect(
    [...document.querySelectorAll("#messages [data-turn-id]")].map((el) => el.dataset.turnId),
  ).toEqual(["u76", "u77", "u78", "u79", "u80", "u81"]);
});

test("paged rail lists all chunks of the active history and locates an unmounted turn", async () => {
  await import("./app.js?paged-history-full-rail");
  const ws = wsInstances.at(-1);
  await waitFor(() => ws.readyState === FakeWebSocket.OPEN);
  const pages = () => dataRequests.filter((f) => f.operation === "read_session_messages_page");
  const indexes = () => dataRequests.filter((f) => f.operation === "read_session_navigation");
  const history = globalThis.__picotPagedHistory;
  const nav = document.querySelector("#conv-nav-track");
  const labels = () => [...nav.querySelectorAll("[role=option]")].map((el) => el.ariaLabel);
  const indexReply = (request, indices, version, nextOffset = null) =>
    ws.reply({
      type: "data_response",
      operation: request.operation,
      requestId: request.requestId,
      tree: {
        version,
        nextOffset,
        turns: indices.map((i) => ({
          entryId: `u${i}`,
          promptPreview: `prompt ${i}`,
          answerPreview: `answer ${i}`,
        })),
      },
    });
  const initial = history.load(target, sessionFile);
  await waitFor(() => pages().length === 1);
  answerPage(ws, pages()[0], pagePayload({ indices: [78, 79] }));
  await initial;
  await waitFor(() => indexes().length === 1);
  indexReply(indexes()[0], [0, 42], "old-branch", 2);
  await waitFor(() => indexes().length === 2);
  expect(labels()).toEqual([]);
  expect(indexes()[1]).toMatchObject({ offset: 2, version: "old-branch", sessionFile });
  indexReply(indexes()[1], [78, 79], "old-branch");
  await waitFor(() => labels().length === 4);
  expect(labels()).toEqual(["prompt 0", "prompt 42", "prompt 78", "prompt 79"]);
  for (const key of ["Home", "Enter"]) nav.dispatchEvent(new KeyboardEvent("keydown", { key }));
  await waitFor(() => pages().length === 2);
  expect(pages()[1].entryId).toBe("u0");
  answerPage(ws, pages()[1], pagePayload({ indices: [0] }));
  await waitFor(() => document.querySelector('#messages [data-entry-id="u0"]'));
  expect(labels()).toHaveLength(4);

  history.leaf({
    type: "session_leaf",
    reason: "session_tree",
    leafState: "known",
    leafId: "a2",
    branchGeneration: 1,
    sessionFile,
    sessionId: "s1",
    runtimeInstanceId: "primary",
  });
  expect(labels()).toEqual([]);
  await waitFor(() => pages().length === 3 && indexes().length === 3);
  answerPage(ws, pages()[2], pagePayload({ indices: [1, 2], branchGeneration: 1 }));
  indexReply(indexes()[2], [1, 2], "new-branch");
  await waitFor(() => labels().length === 2);
  expect(labels()).toEqual(["prompt 1", "prompt 2"]);
});

test("returning to latest cancels a paused locate and a switch discards a later in-flight locate", async () => {
  await import("./app.js?paged-history-cancel-locate");
  const ws = wsInstances.at(-1);
  await waitFor(() => ws.readyState === FakeWebSocket.OPEN);
  const pages = () => dataRequests.filter((f) => f.operation === "read_session_messages_page");
  const history = globalThis.__picotPagedHistory;
  const initial = history.load(target, sessionFile);
  await waitFor(() => pages().length === 1);
  answerPage(ws, pages()[0], pagePayload({ indices: [78, 79] }));
  await initial;
  const paused = history.locate("u42");
  for (let i = 1; i <= 6; i++) {
    await waitFor(() => pages().length === i + 1);
    answerPage(ws, pages()[i], {
      type: "data_response",
      operation: "read_session_messages_page",
      status: "in_progress",
      before: `pause-${i}`,
      hasMore: null,
    });
  }
  await waitFor(() => document.querySelector(".history-gate-btn:not(:disabled)"));
  await history.returnToLatest();
  expect(await paused).toBeNull();
  expect(document.querySelector(".history-gate")).toBeNull();
  const pending = history.locate("u0");
  await waitFor(() => pages().length === 8);
  const switching = history.load({ ...target, sessionId: "s2" }, "/sessions/s2.jsonl");
  await waitFor(() => pages().length === 9);
  expect(await pending).toBeNull();
  answerPage(ws, pages()[8], pagePayload({ indices: [99] }));
  await switching;
  answerPage(ws, pages()[7], pagePayload({ indices: [0] }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(
    [...document.querySelectorAll("#messages [data-turn-id]")].map((el) => el.dataset.turnId),
  ).toEqual(["u99"]);
});

test("scrolling down after an older locate loads newer pages until latest", async () => {
  await import("./app.js?paged-history-bi-scroll");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const pages = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const history = globalThis.__picotPagedHistory;
  const initial = history.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(
    ws,
    pages()[0],
    pagePayload({ indices: [8, 9], before: "b0", hasMore: true, after: null, hasNewer: false }),
  );
  await initial;

  const locate = history.locate("u2");
  await waitFor(() => pages().length >= 2);
  expect(pages()[1].entryId).toBe("u2");
  answerPage(
    ws,
    pages()[1],
    pagePayload({
      indices: [2, 3],
      before: "b1",
      hasMore: true,
      after: "n1",
      hasNewer: true,
    }),
  );
  expect((await locate)?.dataset.entryId).toBe("u2");
  const messages = document.getElementById("messages");
  await waitFor(() => messages.textContent.includes("prompt 2"));
  expect(history.state.atLatest).toBe(false);
  expect(history.state.hasNewer).toBe(true);
  const oldTurnNode = messages.querySelector("[data-turn-id]");
  Object.defineProperty(messages, "scrollHeight", { configurable: true, value: 3000 });
  Object.defineProperty(messages, "clientHeight", { configurable: true, value: 800 });

  messages.scrollTop = 500;
  messages.dispatchEvent(new Event("scroll"));
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(pages().length).toBe(2);

  messages.scrollTop = 2100;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 3);
  const newer = pages()[2];
  expect(newer.after).toBe("n1");
  expect(newer.before).toBeUndefined();
  expect(newer.maxTurns).toBe(2);
  expect(newer.sessionFile).toBeUndefined();
  answerPage(
    ws,
    newer,
    pagePayload({
      indices: [4, 5],
      before: "b1",
      hasMore: true,
      after: "n2",
      hasNewer: true,
    }),
  );
  await waitFor(() => messages.textContent.includes("prompt 4"));
  expect(oldTurnNode.isConnected).toBe(true);
  expect(messages.textContent).not.toContain("prompt 6");
  expect(history.state.entries.map((item) => item.id)).toEqual([
    "u2",
    "a2",
    "u3",
    "a3",
    "u4",
    "a4",
    "u5",
    "a5",
  ]);

  messages.scrollTop = 2150;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => pages().length >= 4);
  const latest = pages()[3];
  expect(latest.after).toBe("n2");
  answerPage(
    ws,
    latest,
    pagePayload({
      indices: [6, 7],
      before: "b1",
      hasMore: true,
      after: null,
      hasNewer: false,
    }),
  );
  await waitFor(() => messages.textContent.includes("prompt 6"));
  expect(history.state.hasNewer).toBe(false);
  expect(history.state.atLatest).toBe(true);
  expect(history.state.after).toBeNull();
  messages.scrollTop = 2190;
  messages.dispatchEvent(new Event("scroll"));
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(pages().length).toBe(4);
});

test("paged history renders tool previews/media and older pages preserve them", async () => {
  await import("./app.js?paged-tool-previews");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() =>
    dataRequests.some((frame) => frame.operation === "read_session_messages_page"),
  );
  const initial = dataRequests.at(-1);
  const entries = [
    {
      id: "pu1",
      parentId: null,
      type: "message",
      message: { role: "user", content: "paged tool prompt" },
    },
    {
      id: "pc1",
      parentId: "pu1",
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "p-write",
            name: "write",
            arguments: { path: "src/a.js", content: "const x = 1;\nconst y = 2;" },
          },
          {
            type: "toolCall",
            id: "p-edit",
            name: "edit",
            arguments: { path: "src/b.js" },
          },
          {
            type: "toolCall",
            id: "p-read",
            name: "read",
            arguments: { path: "shot.png" },
          },
        ],
      },
    },
    {
      id: "pr1",
      parentId: "pc1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "p-write",
        content: [{ type: "text", text: "Wrote file" }],
        isError: false,
      },
    },
    {
      id: "pr2",
      parentId: "pr1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "p-edit",
        content: [{ type: "text", text: "ok" }],
        details: { diff: "-1 const old = 1;\n+1 const next = 1;" },
        isError: false,
      },
    },
    {
      id: "pr3",
      parentId: "pr2",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "p-read",
        content: [
          { type: "text", text: "ok" },
          { type: "image", data: png, mimeType: "image/png" },
        ],
        isError: false,
      },
    },
    {
      id: "pa1",
      parentId: "pr3",
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "paged answer" }] },
    },
  ];
  answerPage(ws, initial, {
    ...pagePayload({ indices: [], before: "cursor-1", hasMore: true }),
    entries,
    turns: [{ start: 0, end: entries.length }],
  });
  await loadPromise;
  await waitFor(() => document.getElementById("messages").textContent.includes("paged answer"));

  const messages = document.getElementById("messages");
  const writeCard = messages.querySelector('.tool-card[data-tool-call-id="p-write"]');
  expect(writeCard.querySelectorAll(".tool-preview-row").length).toBe(2);
  expect(writeCard.querySelector(".tool-summary").textContent).toContain("const x = 1;");
  const editCard = messages.querySelector('.tool-card[data-tool-call-id="p-edit"]');
  expect(editCard.querySelectorAll(".tool-preview-row").length).toBe(2);
  expect(editCard.querySelector(".tool-preview-row.diff-removed")).not.toBeNull();
  const turnNode = messages.querySelector("[data-turn-id]");
  const img = turnNode.querySelector(".turn-media img.tool-media-image");
  expect(img).not.toBeNull();
  expect(img.closest(".process-details-body")).toBeNull();

  // Gate click prepends an older page; the mounted turn/media stay intact.
  const gate = messages.querySelector(".history-gate");
  expect(gate).not.toBeNull();
  gate.querySelector(".history-gate-btn").click();
  await waitFor(
    () => dataRequests.filter((f) => f.operation === "read_session_messages_page").length === 2,
  );
  const older = dataRequests.at(-1);
  const olderEntries = [
    {
      id: "ou1",
      parentId: null,
      type: "message",
      message: { role: "user", content: "older prompt" },
    },
    {
      id: "oa1",
      parentId: "ou1",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "o-bash", name: "bash", arguments: { command: "seq" } }],
      },
    },
    {
      id: "or1",
      parentId: "oa1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "o-bash",
        content: [{ type: "text", text: "one\ntwo\nthree\nfour" }],
        isError: false,
      },
    },
    {
      id: "oa2",
      parentId: "or1",
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "older answer" }] },
    },
  ];
  answerPage(ws, older, {
    ...pagePayload({ indices: [], before: null, hasMore: false }),
    entries: olderEntries,
    turns: [{ start: 0, end: olderEntries.length }],
  });
  await waitFor(() => messages.textContent.includes("older answer"));
  expect(turnNode.isConnected).toBe(true);
  expect(turnNode.querySelector(".turn-media img.tool-media-image")).toBe(img);
  const bashCard = messages.querySelector('.tool-card[data-tool-call-id="o-bash"]');
  expect(bashCard.querySelectorAll(".tool-summary-line").length).toBe(3);
  expect(bashCard.querySelector(".tool-summary").textContent).toContain("four");
});
