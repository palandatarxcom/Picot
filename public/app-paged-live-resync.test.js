// ABOUTME: Reproduces paged live-run checkpoint churn: server tail resyncs
// ABOUTME: defer during a run, merge once at settle, and keep the live turn mounted.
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
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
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
  vi.useRealTimers();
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

function simpleTurnEntries(startTurn, count) {
  const entries = [];
  const turns = [];
  for (let i = startTurn; i < startTurn + count; i += 1) {
    const start = entries.length;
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
    turns.push({ start, end: entries.length });
  }
  return { entries, turns };
}

function pagePayload({ entries, turns, before = null, hasMore = false }) {
  return {
    type: "data_response",
    operation: "read_session_messages_page",
    status: "complete",
    entries,
    turns,
    before,
    hasMore,
    omitted: false,
    branch: {
      leafState: "known",
      leafId: entries.at(-1)?.id ?? null,
      branchGeneration: 0,
      runtimeInstanceId: "primary",
      fileId: "1:2",
    },
  };
}

function initialPayload() {
  const { entries, turns } = simpleTurnEntries(4, 5);
  return pagePayload({ entries, turns, before: "c2", hasMore: true });
}

/** The latest five turns (5..9) where turn 9 grows one tool cycle per call. */
function latestTailPayload(toolCount, { before = "c1", hasMore = true } = {}) {
  const base = simpleTurnEntries(5, 4);
  const entries = base.entries;
  const turns = base.turns;
  const turnStart = entries.length;
  entries.push({
    id: "u9",
    parentId: null,
    type: "message",
    message: { role: "user", content: "new task" },
  });
  for (let t = 1; t <= toolCount; t += 1) {
    const content = [];
    if (t === 1) content.push({ type: "thinking", thinking: "reason 1" });
    content.push({
      type: "toolCall",
      id: `call-${t}`,
      name: "bash",
      arguments: { command: `echo ${t}` },
    });
    entries.push({
      id: `a9-${t}`,
      parentId: t === 1 ? "u9" : `r9-${t - 1}`,
      type: "message",
      message: { role: "assistant", content },
    });
    entries.push({
      id: `r9-${t}`,
      parentId: `a9-${t}`,
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: `call-${t}`,
        content: [{ type: "text", text: `out ${t}` }],
        isError: false,
      },
    });
  }
  turns.push({ start: turnStart, end: entries.length });
  return pagePayload({ entries, turns, before, hasMore });
}

/** Like installScrollProbe but scrollHeight reflects the real DOM: zero while
 *  the transcript holds no turn sections (the mid-surgery empty phase), and
 *  `growTranscript` models late-landing content raising the height. */
const lateContent = { extraHeight: 0 };

function installDynamicScrollProbe(messages) {
  let scrollTop = 0;
  const writes = [];
  Object.defineProperty(messages, "clientHeight", { configurable: true, value: 800 });
  Object.defineProperty(messages, "scrollHeight", {
    configurable: true,
    get: () => (messages.querySelector("[data-turn-id]") ? 3000 + lateContent.extraHeight : 0),
  });
  Object.defineProperty(messages, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value) => {
      writes.push(Number(value));
      scrollTop = Number(value);
    },
  });
  return writes;
}

function growTranscript() {
  lateContent.extraHeight = 2000;
}

async function waitFor(predicate, timeout = 2000) {
  for (let elapsed = 0; elapsed <= timeout; elapsed += 1) {
    if (predicate()) return;
    await vi.advanceTimersByTimeAsync(1);
  }
  if (predicate()) return;
  throw new Error("waitFor timed out");
}

function answerPage(ws, request, payload) {
  ws.reply({ ...payload, requestId: request.requestId });
}

function pages() {
  return dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
}

function installScrollProbe(messages) {
  let scrollTop = 0;
  const writes = [];
  Object.defineProperty(messages, "scrollHeight", { configurable: true, value: 3000 });
  Object.defineProperty(messages, "clientHeight", { configurable: true, value: 800 });
  Object.defineProperty(messages, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value) => {
      writes.push(Number(value));
      scrollTop = Number(value);
    },
  });
  return writes;
}

async function loadInitialPage(ws, payload = initialPayload()) {
  const loadPromise = globalThis.__picotPagedHistory.load(target, sessionFile);
  await waitFor(() => pages().length >= 1);
  answerPage(ws, pages()[0], payload);
  await vi.advanceTimersByTimeAsync(1);
  await loadPromise;
  // Flush scroll-anchor's 80/160ms settle passes under explicit control.
  await vi.advanceTimersByTimeAsync(200);
}

async function establishAnchor(ws, payload = initialPayload()) {
  const before = pages().length;
  sendRuntimeEvent(ws, {
    type: "session_leaf",
    reason: "session_start",
    leafState: "known",
    leafId: payload.entries.at(-1)?.id ?? null,
    branchGeneration: 0,
    sessionFile,
    sessionId: "s1",
    runtimeInstanceId: "primary",
    checkpoint: null,
  });
  await waitFor(() => pages().length > before);
  const request = pages().at(-1);
  expect(request.before).toBeUndefined();
  expect(request.maxTurns).toBe(5);
  answerPage(ws, request, payload);
  await vi.advanceTimersByTimeAsync(1);
}

async function sendToolRound(ws, n) {
  sendRuntimeEvent(ws, { type: "message_start", message: { role: "assistant", content: [] } });
  sendRuntimeEvent(ws, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: `call-${n}`,
          name: "bash",
          arguments: { command: `echo ${n}` },
        },
      ],
    },
    entryId: `a9-${n}`,
  });
  sendRuntimeEvent(ws, {
    type: "tool_execution_start",
    toolCallId: `call-${n}`,
    toolName: "bash",
    args: { command: `echo ${n}` },
  });
  sendRuntimeEvent(ws, {
    type: "tool_execution_end",
    toolCallId: `call-${n}`,
    toolName: "bash",
    result: { content: [{ type: "text", text: `out ${n}` }] },
    isError: false,
    durationMs: 5,
  });
  await vi.advanceTimersByTimeAsync(1);
}

function sendTurnEndLeaf(ws, n) {
  sendRuntimeEvent(ws, {
    type: "session_leaf",
    reason: "turn_end",
    leafState: "known",
    leafId: `r9-${n}`,
    branchGeneration: 0,
    sessionFile,
    sessionId: "s1",
    runtimeInstanceId: "primary",
    checkpoint: { leafId: `r9-${n}`, entryIds: [`a9-${n}`, `r9-${n}`] },
  });
}

async function runToolCycle(ws, n) {
  await sendToolRound(ws, n);
  sendTurnEndLeaf(ws, n);
  await vi.advanceTimersByTimeAsync(1);
}

function userScrollsUp(messages) {
  messages.dispatchEvent(new Event("wheel"));
  messages.scrollTop = 120;
  messages.dispatchEvent(new Event("scroll"));
}

test("per-tool-call checkpoints defer during a live run and merge into one resync at settle", async () => {
  await import("./app.js?paged-live-resync");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await vi.advanceTimersByTimeAsync(20);

  await loadInitialPage(ws);
  await establishAnchor(ws);

  const messages = document.getElementById("messages");
  const scrollWrites = installScrollProbe(messages);
  // The reader scrolled up: following is suspended.
  userScrollsUp(messages);
  scrollWrites.length = 0;

  const mountedTurn = messages.querySelector("[data-turn-id]");
  expect(mountedTurn.textContent).toContain("prompt 4");
  const requestsBeforeRun = pages().length;

  sendRuntimeEvent(ws, { type: "agent_start" });
  const liveTurn = messages.querySelector("[data-turn-id^='local-']");
  expect(liveTurn).toBeTruthy();

  for (const n of [1, 2, 3]) {
    await runToolCycle(ws, n);
    // No server checkpoint reconciliation while the run is active.
    expect(pages().length).toBe(requestsBeforeRun);
    expect(liveTurn.isConnected).toBe(true);
    const liveCard = messages.querySelector(`.tool-card[data-tool-call-id="call-${n}"]`);
    expect(liveCard?.isConnected).toBe(true);
    expect(liveCard.closest("section.turn")).toBe(liveTurn);
    // Live tool cards must not yank a reader who scrolled away.
    expect(scrollWrites).toEqual([]);
    expect(messages.scrollTop).toBe(120);
  }

  sendRuntimeEvent(ws, { type: "agent_end", aborted: false, willRetry: false });
  sendRuntimeEvent(ws, { type: "agent_settled", aborted: false });
  await waitFor(() => pages().length === requestsBeforeRun + 1);
  const settleResync = pages().at(-1);
  expect(settleResync.before).toBeUndefined();
  expect(settleResync.maxTurns).toBe(5);
  expect(settleResync.sessionFile).toBe(sessionFile);

  answerPage(ws, settleResync, latestTailPayload(3));
  await vi.advanceTimersByTimeAsync(1);

  // The settled tail replace keeps the already-loaded prefix node and renders
  // the persisted tool cards through the real history-card path.
  expect(mountedTurn.isConnected).toBe(true);
  const firstHistoryCard = messages.querySelector('.tool-card[data-tool-call-id="call-1"]');
  expect(firstHistoryCard?.isConnected).toBe(true);
  expect(firstHistoryCard.closest("section.turn")).not.toBe(liveTurn);
  expect(firstHistoryCard.querySelector(".tool-summary").textContent).toContain("out 1");
  const historyCard2 = messages.querySelector('.tool-card[data-tool-call-id="call-2"]');
  expect(historyCard2.querySelector(".tool-summary").textContent).toContain("out 2");
  expect(
    [...messages.querySelectorAll(".message.user")].filter((el) =>
      el.textContent.includes("new task"),
    ),
  ).toHaveLength(1);
  // History tool cards never pull the viewport to the bottom.
  expect(scrollWrites).toEqual([]);
  expect(messages.scrollTop).toBe(120);
});

test("a latest-five-turn window never rebuilds mid-run; one settle resync updates it", async () => {
  await import("./app.js?paged-live-resync-latest-window");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await vi.advanceTimersByTimeAsync(20);

  const initial = latestTailPayload(0);
  await loadInitialPage(ws, initial);
  await establishAnchor(ws, initial);

  const messages = document.getElementById("messages");
  const scrollWrites = installScrollProbe(messages);
  userScrollsUp(messages);
  scrollWrites.length = 0;

  const mountedTurn = messages.querySelector("[data-turn-id]");
  expect(mountedTurn.textContent).toContain("prompt 5");
  const requestsBeforeRun = pages().length;

  sendRuntimeEvent(ws, { type: "agent_start" });
  const liveTurn = messages.querySelector("[data-turn-id^='local-']");
  expect(liveTurn).toBeTruthy();

  for (const n of [1, 2, 3]) {
    await runToolCycle(ws, n);
    expect(pages().length).toBe(requestsBeforeRun);
    expect(mountedTurn.isConnected).toBe(true);
    expect(liveTurn.isConnected).toBe(true);
    expect(messages.querySelector(`.tool-card[data-tool-call-id="call-${n}"]`)?.isConnected).toBe(
      true,
    );
  }

  sendRuntimeEvent(ws, { type: "agent_end", aborted: false, willRetry: false });
  sendRuntimeEvent(ws, { type: "agent_settled", aborted: false });
  await waitFor(() => pages().length === requestsBeforeRun + 1);
  // Still mounted while the single settle resync is in flight.
  expect(mountedTurn.isConnected).toBe(true);
  answerPage(ws, pages().at(-1), latestTailPayload(3));
  await vi.advanceTimersByTimeAsync(1);

  expect(
    [...messages.querySelectorAll(".message.user")].filter((el) =>
      el.textContent.includes("new task"),
    ),
  ).toHaveLength(1);
  for (const n of [1, 2, 3]) {
    const cards = messages.querySelectorAll(`.tool-card[data-tool-call-id="call-${n}"]`);
    expect(cards).toHaveLength(1);
    expect(cards[0].querySelector(".tool-summary").textContent).toContain(`out ${n}`);
  }
  expect(scrollWrites).toEqual([]);
  expect(messages.scrollTop).toBe(120);
});

test("event_sequence_gap during a live run recovers immediately and keeps the live turn attached", async () => {
  await import("./app.js?paged-live-resync-gap");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await vi.advanceTimersByTimeAsync(20);

  await loadInitialPage(ws);
  await establishAnchor(ws);
  const requestsBeforeRun = pages().length;

  sendRuntimeEvent(ws, { type: "agent_start" });
  const liveTurn = messagesTurn(ws);
  await runToolCycle(ws, 1);
  expect(pages().length).toBe(requestsBeforeRun);
  expect(liveTurn.isConnected).toBe(true);

  ws.onmessage({
    data: JSON.stringify({
      type: "error",
      error: { code: "event_sequence_gap", message: "Runtime events were missed" },
    }),
  });
  await waitFor(() => pages().length === requestsBeforeRun + 1);
  const gapResync = pages().at(-1);
  expect(gapResync.before).toBeUndefined();
  expect(gapResync.maxTurns).toBe(5);

  answerPage(ws, gapResync, latestTailPayload(1));
  await vi.advanceTimersByTimeAsync(1);

  const messages = document.getElementById("messages");
  expect(messages.querySelector('.tool-card[data-tool-call-id="call-1"]')?.isConnected).toBe(true);
  const adoptedLiveTurn = messages.querySelector("[data-turn-id^='local-']");
  expect(adoptedLiveTurn).toBeTruthy();
  expect(adoptedLiveTurn.querySelector(".turn-status")?.classList.contains("live")).toBe(true);

  // Live output after the gap still lands in a connected live turn.
  await sendToolRound(ws, 2);
  const nextCard = messages.querySelector('.tool-card[data-tool-call-id="call-2"]');
  expect(nextCard?.isConnected).toBe(true);
  expect(nextCard.closest("section.turn")).toBe(adoptedLiveTurn);

  sendTurnEndLeaf(ws, 2);
  expect(pages().length).toBe(requestsBeforeRun + 1);
  sendRuntimeEvent(ws, { type: "agent_end", aborted: false, willRetry: false });
  sendRuntimeEvent(ws, { type: "agent_settled", aborted: false });
  await waitFor(() => pages().length === requestsBeforeRun + 2);
  answerPage(ws, pages().at(-1), latestTailPayload(2));
  await vi.advanceTimersByTimeAsync(1);
  expect(messages.querySelectorAll('.tool-card[data-tool-call-id="call-2"]')).toHaveLength(1);
});

function messagesTurn() {
  return document.getElementById("messages").querySelector("[data-turn-id^='local-']");
}

test("a settle that lands while an older page is loading reconciles after that page", async () => {
  await import("./app.js?paged-live-resync-older-loading");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await vi.advanceTimersByTimeAsync(20);

  await loadInitialPage(ws);
  await establishAnchor(ws);
  const messages = document.getElementById("messages");
  const requestsBeforeRun = pages().length;

  sendRuntimeEvent(ws, { type: "agent_start" });
  sendTurnEndLeaf(ws, 1);
  await vi.advanceTimersByTimeAsync(1);
  expect(pages().length).toBe(requestsBeforeRun);

  messages.querySelector(".history-gate-btn").click();
  await waitFor(() => pages().length === requestsBeforeRun + 1);
  const older = pages().at(-1);
  expect(older.before).toBe("c2");
  expect(older.maxTurns).toBe(2);

  // The settle lands while the older page request is still in flight.
  sendRuntimeEvent(ws, { type: "agent_end", aborted: false, willRetry: false });
  sendRuntimeEvent(ws, { type: "agent_settled", aborted: false });
  await vi.advanceTimersByTimeAsync(1);
  expect(pages().length).toBe(requestsBeforeRun + 1);

  const olderPage = simpleTurnEntries(2, 2);
  answerPage(
    ws,
    older,
    pagePayload({
      entries: olderPage.entries,
      turns: olderPage.turns,
      before: "c1",
      hasMore: true,
    }),
  );
  await waitFor(() => pages().length === requestsBeforeRun + 2);
  const settleResync = pages().at(-1);
  expect(settleResync.before).toBeUndefined();
  expect(settleResync.maxTurns).toBe(5);
  const olderTurn = messages.querySelector('[data-turn-id="u2"]');
  expect(olderTurn).toBeTruthy();

  answerPage(ws, settleResync, latestTailPayload(0));
  await vi.advanceTimersByTimeAsync(1);
  expect(messages.querySelector('[data-turn-id="u2"]')).toBe(olderTurn);
  expect(olderTurn.isConnected).toBe(true);
  expect(messages.textContent).toContain("new task");
});

test("switching into a running tab defers checkpoints and keeps a waiting questionnaire mounted", async () => {
  await import("./app.js?paged-live-resync-running-tab");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await vi.advanceTimersByTimeAsync(20);

  const initial = latestTailPayload(0);
  await loadInitialPage(ws, initial);
  await establishAnchor(ws, initial);
  const requestsBeforeRun = pages().length;

  // Foreground snapshot reports an already-running session (no agent_start
  // will be replayed after switching tabs).
  ws.onmessage({
    data: JSON.stringify({
      type: "runtime_snapshot",
      protocolVersion: 2,
      requestId: "snapshot-running-1",
      sequence: ++runtimeSequence,
      target,
      historyMode: "paged",
      state: {
        lifecycle: "Working",
        pi: {
          sessionFile,
          sessionId: "s1",
          isStreaming: true,
          model: { provider: "test", id: "test-model" },
        },
        messages: [],
      },
    }),
  });
  await vi.advanceTimersByTimeAsync(50);

  const messages = document.getElementById("messages");
  const adoptedTurn = messagesTurn();
  expect(adoptedTurn).toBeTruthy();

  sendRuntimeEvent(ws, {
    type: "tool_execution_start",
    toolCallId: "ask-1",
    toolName: "ask_user_question",
    args: {
      questions: [{ id: "q1", prompt: "Pick one", options: ["a", "b"] }],
    },
  });
  const questionnaire = messages.querySelector(".questionnaire-inline");
  expect(questionnaire).toBeTruthy();
  expect(questionnaire.closest("section.turn")).toBe(adoptedTurn);

  sendTurnEndLeaf(ws, 1);
  await vi.advanceTimersByTimeAsync(1);
  expect(pages().length).toBe(requestsBeforeRun);
  expect(questionnaire.isConnected).toBe(true);
  expect(adoptedTurn.isConnected).toBe(true);

  sendRuntimeEvent(ws, {
    type: "tool_execution_end",
    toolCallId: "ask-1",
    toolName: "ask_user_question",
    result: { content: [{ type: "text", text: "a" }] },
    isError: false,
  });
  sendRuntimeEvent(ws, { type: "agent_end", aborted: false, willRetry: true });
  sendRuntimeEvent(ws, { type: "agent_end", aborted: false, willRetry: false });
  sendRuntimeEvent(ws, { type: "agent_settled", aborted: false });
  await waitFor(() => pages().length === requestsBeforeRun + 1);
  answerPage(ws, pages().at(-1), latestTailPayload(1));
  await vi.advanceTimersByTimeAsync(1);
  expect(messages.querySelector('.tool-card[data-tool-call-id="call-1"]')?.isConnected).toBe(true);
});

test("a willRetry gap is not a settle: checkpoints stay deferred until agent_settled", async () => {
  await import("./app.js?paged-live-resync-retry");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await vi.advanceTimersByTimeAsync(20);

  await loadInitialPage(ws);
  await establishAnchor(ws);
  const requestsBeforeRun = pages().length;

  sendRuntimeEvent(ws, { type: "agent_start" });
  await runToolCycle(ws, 1);
  expect(pages().length).toBe(requestsBeforeRun);

  sendRuntimeEvent(ws, { type: "agent_end", aborted: false, willRetry: true });
  await vi.advanceTimersByTimeAsync(1);
  expect(pages().length).toBe(requestsBeforeRun);

  sendRuntimeEvent(ws, {
    type: "auto_retry_start",
    attempt: 1,
    maxAttempts: 3,
    delayMs: 100,
    errorMessage: "transient",
  });
  sendRuntimeEvent(ws, { type: "agent_start" });
  await runToolCycle(ws, 2);
  expect(pages().length).toBe(requestsBeforeRun);

  sendRuntimeEvent(ws, { type: "agent_end", aborted: false, willRetry: false });
  await vi.advanceTimersByTimeAsync(1);
  expect(pages().length).toBe(requestsBeforeRun);

  sendRuntimeEvent(ws, { type: "agent_settled", aborted: false });
  await waitFor(() => pages().length === requestsBeforeRun + 1);
  answerPage(ws, pages().at(-1), latestTailPayload(2));
  await vi.advanceTimersByTimeAsync(1);
  const messages = document.getElementById("messages");
  expect(messages.querySelectorAll('.tool-card[data-tool-call-id="call-1"]')).toHaveLength(1);
  expect(messages.querySelectorAll('.tool-card[data-tool-call-id="call-2"]')).toHaveLength(1);
});

test("a settle tail replace with thinking blocks never scrolls through the empty phase and lands a following reader at the bottom", async () => {
  await import("./app.js?paged-live-resync-thinking");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await vi.advanceTimersByTimeAsync(20);

  await loadInitialPage(ws);
  await establishAnchor(ws);

  const messages = document.getElementById("messages");
  const scrollWrites = installDynamicScrollProbe(messages);
  lateContent.extraHeight = 0;
  // The reader stayed at the bottom, following the run.
  messages.scrollTop = 2200;
  scrollWrites.length = 0;

  sendRuntimeEvent(ws, { type: "agent_start" });
  const liveTurn = messages.querySelector("[data-turn-id^='local-']");
  expect(liveTurn).toBeTruthy();
  await runToolCycle(ws, 1);
  await runToolCycle(ws, 2);
  expect(liveTurn.isConnected).toBe(true);

  sendRuntimeEvent(ws, { type: "agent_end", aborted: false, willRetry: false });
  sendRuntimeEvent(ws, { type: "agent_settled", aborted: false });
  await waitFor(() => pages().at(-1)?.before === undefined && pages().at(-1)?.maxTurns === 5);
  const settleResync = pages().at(-1);
  answerPage(ws, settleResync, latestTailPayload(2));
  await vi.advanceTimersByTimeAsync(1);

  // The persisted thinking block rendered through the history rail path.
  expect(messages.querySelectorAll(".thinking-block").length).toBeGreaterThan(0);
  // No write ever targeted the empty-phase "bottom" (scrollTop 0 while the
  // transcript was mid-surgery) — that write is the front-jump.
  expect(scrollWrites).not.toContain(0);
  // A following reader lands on the replaced tail's bottom, not the gate.
  expect(messages.scrollTop).toBe(2200);
  expect(messages.querySelector(".history-gate")).not.toBeNull();

  // Late-landing content (deferred notifies, async highlights) grows the
  // transcript after the swap; the settle passes must keep the following
  // reader on the bottom instead of stranding them above the new content.
  growTranscript();
  await vi.advanceTimersByTimeAsync(200);
  expect(messages.scrollTop).toBe(4200);
});
