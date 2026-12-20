// ABOUTME: jsdom tests for normal sessions on a historyPaging-capable host:
// ABOUTME: host historyMode=legacy (<= 16 MiB threshold) keeps the original full-history path,
// ABOUTME: local five-turn gate, complete turn rail, Info old tree and no page ops.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));
const W1 = "/w1";
const S1 = "/sessions/s1.jsonl";
const S2 = "/sessions/s2.jsonl";
const wsInstances = [];
const dataRequests = [];
const runtimeRequests = [];
let sequence = 0;
let prepareGeneration = 0;

function makeSession(prefix, count) {
  const entries = [];
  const snapshotMessages = [];
  const diskMessages = [];
  for (let i = 0; i < count; i += 1) {
    const userId = `${prefix}-u${i}`;
    const answerId = `${prefix}-a${i}`;
    const parentAnswer = i === 0 ? null : `${prefix}-a${i - 1}`;
    if (i === count - 1) {
      const callsId = `${prefix}-calls`;
      const tools = [
        {
          type: "toolCall",
          id: `${prefix}-call-write`,
          name: "write",
          arguments: { path: `src/${prefix}.js`, content: "const a = 1;\nconst b = 2;" },
        },
        {
          type: "toolCall",
          id: `${prefix}-call-edit`,
          name: "edit",
          arguments: { path: `src/${prefix}-legacy.js` },
        },
        {
          type: "toolCall",
          id: `${prefix}-call-read`,
          name: "read",
          arguments: { path: "shot.png" },
        },
        {
          type: "toolCall",
          id: `${prefix}-call-orphan`,
          name: "edit",
          arguments: { path: "src/orphan.js" },
        },
      ];
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";
      const results = [
        {
          id: `${prefix}-tr-write`,
          message: {
            role: "toolResult",
            toolCallId: `${prefix}-call-write`,
            content: [{ type: "text", text: "Wrote file" }],
            isError: false,
          },
        },
        {
          id: `${prefix}-tr-edit`,
          message: {
            role: "toolResult",
            toolCallId: `${prefix}-call-edit`,
            content: [{ type: "text", text: "ok" }],
            details: { diff: "-1 old value\n+1 new value" },
          },
        },
        {
          id: `${prefix}-tr-read`,
          message: {
            role: "toolResult",
            toolCallId: `${prefix}-call-read`,
            content: [
              { type: "text", text: "ok" },
              { type: "image", data: png, mimeType: "image/png" },
            ],
            isError: false,
          },
        },
      ];
      entries.push(
        {
          id: userId,
          parentId: parentAnswer,
          type: "message",
          message: { role: "user", content: `${prefix} prompt ${i}` },
        },
        {
          id: callsId,
          parentId: userId,
          type: "message",
          message: { role: "assistant", content: tools },
        },
        ...results.map((result, index) => ({
          id: result.id,
          parentId: index === 0 ? callsId : results[index - 1].id,
          type: "message",
          message: result.message,
        })),
        {
          id: answerId,
          parentId: results.at(-1).id,
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: `${prefix} answer ${i}` }],
          },
        },
      );
      snapshotMessages.push(
        { role: "user", content: `${prefix} prompt ${i}` },
        { role: "assistant", content: tools },
        ...results.map((result) => result.message),
        { role: "assistant", content: [{ type: "text", text: `${prefix} answer ${i}` }] },
      );
      diskMessages.push(
        { role: "user", content: `${prefix} prompt ${i}`, entryId: userId },
        { role: "assistant", content: tools, entryId: callsId },
        ...results.map((result) => ({ ...result.message, entryId: result.id })),
        {
          role: "assistant",
          content: [{ type: "text", text: `${prefix} answer ${i}` }],
          entryId: answerId,
        },
      );
      continue;
    }
    entries.push(
      {
        id: userId,
        parentId: parentAnswer,
        type: "message",
        message: { role: "user", content: `${prefix} prompt ${i}` },
      },
      {
        id: answerId,
        parentId: userId,
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `${prefix} answer ${i}` }],
        },
      },
    );
    snapshotMessages.push(
      { role: "user", content: `${prefix} prompt ${i}` },
      { role: "assistant", content: [{ type: "text", text: `${prefix} answer ${i}` }] },
    );
    diskMessages.push(
      { role: "user", content: `${prefix} prompt ${i}`, entryId: userId },
      {
        role: "assistant",
        content: [{ type: "text", text: `${prefix} answer ${i}` }],
        entryId: answerId,
      },
    );
  }
  return { entries, snapshotMessages, diskMessages, leafId: `${prefix}-a${count - 1}` };
}

const sessions = {
  s1: { file: S1, prefix: "s1", data: makeSession("s1", 7) },
  s2: { file: S2, prefix: "s2", data: makeSession("s2", 7) },
};

function sessionByFile(file) {
  return Object.values(sessions).find((item) => item.file === file) || null;
}

function sessionById(sessionId) {
  return sessions[sessionId] || null;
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
      const session = sessionById(envelope.target?.sessionId) || sessions.s1;
      this.reply({
        type: "runtime_snapshot",
        protocolVersion: 2,
        requestId: envelope.requestId,
        sequence: ++sequence,
        target: envelope.target,
        historyMode: "legacy",
        sessionBytes: 16 * 1024 * 1024,
        state: {
          lifecycle: "Idle",
          pi: {
            sessionFile: session.file,
            sessionId: envelope.target?.sessionId || "s1",
            isStreaming: false,
            model: { provider: "anthropic", id: "claude-test" },
          },
          messages: session.data.snapshotMessages,
        },
      });
      return;
    }
    if (envelope.type === "runtime_request") {
      runtimeRequests.push(envelope);
      if (envelope.command?.type === "get_entries") {
        const session =
          sessionById(envelope.target?.sessionId) ||
          sessionById(envelope.command?.sessionId) ||
          sessions.s1;
        this.reply({
          type: "runtime_response",
          requestId: envelope.requestId,
          ok: true,
          response: {
            success: true,
            data: { entries: session.data.entries, leafId: session.data.leafId },
          },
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
        const session = sessionByFile(envelope.sessionFile) || sessionById(envelope.sessionId);
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          operation: "read_session_messages",
          messages: session?.data.diskMessages || [],
        });
        return;
      }
      if (envelope.operation === "read_session_messages_page") return;
      if (envelope.operation === "read_session_tree_meta") {
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          operation: "read_session_tree_meta",
          tree: { entries: [], leafId: null },
        });
        return;
      }
      if (envelope.operation === "read_session_tree") {
        const session = sessionByFile(envelope.sessionFile) || sessions.s1;
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          operation: "read_session_tree",
          tree: { entries: session.data.entries, leafId: session.data.leafId },
        });
        return;
      }
      this.reply({ type: "data_response", requestId: envelope.requestId, ok: true });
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
          const sessionId = match ? match[1] : "s1";
          prepareGeneration += 1;
          respond({
            classification: "same",
            transitionGeneration: prepareGeneration,
            targetOrigin: `${globalThis.location.origin}/workspaces/w1/sessions/${sessionId}`,
            targetWorkspaceId: "w1",
            targetSessionId: sessionId,
            targetInstanceId: sessionId === "s2" ? "inst-two" : "inst-one",
            historyMode: "legacy",
            sessionBytes: 16 * 1024 * 1024,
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

function pageRequests() {
  return dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
}

function metaRequests() {
  return dataRequests.filter((frame) => frame.operation === "read_session_tree_meta");
}

function getEntriesRequests() {
  return runtimeRequests.filter((frame) => frame.command?.type === "get_entries");
}

function railLabels() {
  return [...document.querySelectorAll("#conv-nav-track .conv-nav-dot")].map((dot) =>
    dot.getAttribute("aria-label"),
  );
}

test("legacy historyMode keeps full history, local gate, local Info locate and never pages", async () => {
  await import("./app.js?legacy-history-mode");
  const ws = wsInstances.at(-1);
  await waitFor(() => ws.readyState === FakeWebSocket.OPEN);
  await globalThis.__picotPagedHistory;
  await waitFor(() => document.getElementById("messages").textContent.includes("s1 prompt 6"));
  await waitFor(() => document.querySelector('#messages [data-entry-id="s1-u6"]') !== null);

  const messages = document.getElementById("messages");
  // Local five-turn gate: newest 5 mounted, 2 older turns folded.
  expect(messages.querySelectorAll(".message.user")).toHaveLength(5);
  const gate = messages.querySelector(".history-gate");
  expect(gate).not.toBeNull();
  expect(gate.textContent).toContain("2");
  // The navigation registry already knows every turn of the full history.
  const labels = railLabels();
  expect(labels.some((label) => (label || "").includes("s1 prompt 0"))).toBe(true);
  expect(labels.some((label) => (label || "").includes("s1 prompt 6"))).toBe(true);

  // Info uses the legacy get_entries tree, never the paged metadata op.
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => infoPanelText().includes("s1 prompt 0"));
  expect(getEntriesRequests().length).toBeGreaterThan(0);
  expect(metaRequests()).toHaveLength(0);

  // Clicking a folded turn in Info reveals it through the local gate.
  const oldRow = document.querySelector('#info-panel .info-panel-row[data-entry-id="s1-u0"]');
  expect(oldRow).not.toBeNull();
  oldRow.click();
  await waitFor(() => messages.textContent.includes("s1 prompt 0"));
  await waitFor(() => messages.querySelectorAll(".message.user").length === 7);
  expect(messages.querySelector(".history-gate")).toBeNull();
  expect(messages.querySelector('[data-entry-id="s1-u0"]')).not.toBeNull();
  expect(pageRequests()).toHaveLength(0);

  // Switch to another normal session via the sidebar selection path.
  globalThis.__picotSessionView.setFileBrowserWorkspacePath(W1);
  const adopted = await globalThis.__picotSessionView.select(
    { filePath: S2, cwd: W1 },
    { path: W1 },
  );
  expect(adopted?.sessionId).toBe("s2");
  await waitFor(() => messages.textContent.includes("s2 prompt 6"));
  await waitFor(() => messages.querySelector('[data-entry-id="s2-u6"]') !== null);

  // The new session renders its newest 5 locally; the old content is gone.
  expect(messages.textContent).not.toContain("s1 prompt");
  expect(messages.querySelectorAll(".message.user")).toHaveLength(5);
  const switchGate = messages.querySelector(".history-gate");
  expect(switchGate).not.toBeNull();
  expect(switchGate.textContent).toContain("2");
  const switchLabels = railLabels();
  expect(switchLabels.some((label) => (label || "").includes("s2 prompt 0"))).toBe(true);
  expect(switchLabels.some((label) => (label || "").includes("s2 prompt 6"))).toBe(true);

  // Local auto-reveal at the top threshold mounts the next batch with no
  // network request and 96px rule.
  messages.scrollTop = 40;
  messages.dispatchEvent(new Event("scroll"));
  await waitFor(() => messages.querySelectorAll(".message.user").length === 7);
  expect(messages.querySelector(".history-gate")).toBeNull();
  expect(pageRequests()).toHaveLength(0);
  expect(metaRequests()).toHaveLength(0);
  // The switch refreshed Info through the old tree path for the new session.
  expect(getEntriesRequests().length).toBeGreaterThan(0);
});

function infoPanelText() {
  return document.getElementById("info-panel").textContent;
}

test("legacy history renders matched tool previews/media and degrades missing metadata", async () => {
  await import("./app.js?legacy-tool-previews");
  const ws = wsInstances.at(-1);
  await waitFor(() => ws.readyState === FakeWebSocket.OPEN);
  await globalThis.__picotPagedHistory;
  await waitFor(() => document.getElementById("messages").textContent.includes("s1 prompt 6"));
  await waitFor(() => document.querySelector('#messages [data-entry-id="s1-u6"]') !== null);

  const messages = document.getElementById("messages");
  const writeCard = messages.querySelector('.tool-card[data-tool-call-id="s1-call-write"]');
  expect(writeCard).not.toBeNull();
  expect(writeCard.querySelectorAll(".tool-preview-row").length).toBe(2);
  expect(writeCard.querySelector(".tool-summary").textContent).toContain("const a = 1;");
  expect(writeCard.querySelector(".tool-card-body").classList.contains("expanded")).toBe(false);

  // History success requires an explicit isError === false; missing metadata
  // and unmatched calls never produce red/green diffs.
  const editCard = messages.querySelector('.tool-card[data-tool-call-id="s1-call-edit"]');
  expect(editCard).not.toBeNull();
  expect(editCard.querySelector(".tool-preview")).toBeNull();
  const orphanCard = messages.querySelector('.tool-card[data-tool-call-id="s1-call-orphan"]');
  expect(orphanCard).not.toBeNull();
  expect(orphanCard.querySelector(".tool-preview")).toBeNull();

  const readCard = messages.querySelector('.tool-card[data-tool-call-id="s1-call-read"]');
  expect(readCard).not.toBeNull();
  const img = readCard.closest(".tool-card").querySelector("img.tool-media-image");
  expect(img).toBeNull();
  const turn = messages.querySelector("section.turn:last-of-type");
  const railImg = turn.querySelector(".turn-media img.tool-media-image");
  expect(railImg).not.toBeNull();
  expect(railImg.closest(".process-details-body")).toBeNull();
  expect(railImg.closest(".tool-card-body")).toBeNull();

  // Expanding the card keeps the image mounted once; folding the rail keeps it visible.
  readCard.querySelector(".tool-card-header").click();
  expect(turn.querySelectorAll(".turn-media img.tool-media-image").length).toBe(1);
  const railToggle = turn.querySelector(".process-details-toggle");
  if (railToggle.getAttribute("aria-expanded") === "true") railToggle.click();
  expect(turn.querySelector(".turn-media img.tool-media-image")).toBe(railImg);

  writeCard.querySelector(".tool-card-header").click();
  expect(writeCard.querySelector(".tool-args").textContent).toContain("const a = 1;");
  expect(writeCard.querySelector(".tool-output").textContent).toContain("Wrote file");
});
