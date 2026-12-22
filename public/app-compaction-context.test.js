// ABOUTME: Verifies compact success keeps the Context entry/popover visible,
// ABOUTME: clears stale context, and triggers a background resample.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";

vi.mock("./image-attachments.js", () => ({
  processImageFile: async (file) => ({ data: "FAKE-BASE64", mimeType: file?.type || "image/png" }),
  processImagePayload: async (payload) => ({
    data: payload?.data ?? "FAKE-BASE64",
    mimeType: payload?.mimeType || "image/png",
  }),
  isSupportedImageMime: () => true,
}));

vi.mock("./session/onboarding.js", () => ({
  getOnboardingState: () => ({
    canQuery: true,
    canType: true,
    needsProject: false,
    needsModel: false,
    message: "",
  }),
}));

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));
const SESSION_FILE = "/tmp/w1/20261017_090000_compact.jsonl";
const target = { workspaceId: "w1", sessionId: "s1", instanceId: "primary" };

const wsInstances = [];
const transportState = { compacted: false, projectionCount: 0, statsGated: false };

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor() {
    super();
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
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
    this.sent.push(envelope);
    if (envelope.type === "hello") {
      this.reply({ type: "hello_ack", protocolVersion: 2 });
      return;
    }
    if (envelope.type === "runtime_subscribe") {
      this.reply({ type: "runtime_subscribed", requestId: envelope.requestId });
      return;
    }
    if (envelope.type === "runtime_snapshot_request") {
      this.reply({
        type: "runtime_snapshot",
        requestId: envelope.requestId,
        target: envelope.target,
        state: {
          lifecycle: "Idle",
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Hello" }],
              usage: {
                input: 51400,
                output: 10,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 51410,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              timestamp: 1700000000000,
              stopReason: "stop",
            },
          ],
          stats: {},
          pi: { sessionFile: SESSION_FILE, isStreaming: false },
        },
      });
      return;
    }
    if (envelope.type === "host_request") {
      let response = null;
      if (envelope.operation === "workspace.list") response = { workspaces: [], removed: [] };
      else if (envelope.operation === "runtime_instances") response = { instances: [] };
      if (response) {
        this.reply({
          type: "host_response",
          requestId: envelope.requestId,
          ok: true,
          response,
        });
      }
      return;
    }
    if (envelope.type === "data_request") {
      if (envelope.operation === "session_stats") {
        if (transportState.statsGated) {
          this.reply({
            type: "data_response",
            protocolVersion: 2,
            requestId: envelope.requestId,
            operation: "session_stats",
            stats: null,
          });
          return;
        }
        const contextUsage = transportState.compacted
          ? { tokens: null, contextWindow: 80000, percent: null }
          : { tokens: 51400, contextWindow: 80000, percent: 64.3 };
        this.reply({
          type: "data_response",
          protocolVersion: 2,
          requestId: envelope.requestId,
          operation: "session_stats",
          stats: {
            sessionFile: SESSION_FILE,
            tokens: {
              input: 900000,
              output: 100000,
              cacheRead: 800000,
              cacheWrite: 40000,
              total: 1840000,
            },
            cost: 2.84,
            totalMessages: 2,
            userMessages: 1,
            assistantMessages: 1,
            toolResults: 0,
            contextUsage,
          },
        });
        return;
      }
      if (envelope.operation === "context_projection") {
        transportState.projectionCount += 1;
        this.reply({
          type: "data_response",
          protocolVersion: 2,
          requestId: envelope.requestId,
          operation: "context_projection",
          projection: {
            version: 1,
            charsPerToken: 4,
            capturedAt: Date.now(),
            sessionFile: SESSION_FILE,
            leafId: "leaf-1",
            model: { provider: "acme", id: "m1" },
            revision: `rev-${transportState.projectionCount}`,
            system: { status: "ok", chars: 40, tokens: 10 },
            tools: { status: "ok", chars: 80, tokens: 20, activeCount: 1, missingCount: 0 },
            history: {
              status: "ok",
              chars: 120,
              tokens: 30,
              partial: false,
              uncovered: { reasoning: false, unknownBlocks: false, unknownRoles: false },
            },
            images: { status: "ok", count: 0 },
            textAttachments: { status: "unknown" },
            lastRequest: { status: "unknown" },
          },
        });
      }
      return;
    }
    if (envelope.type === "runtime_request") {
      const command = envelope.command || {};
      if (command.type === "get_session_stats") {
        const contextUsage = transportState.compacted
          ? { tokens: null, contextWindow: 80000, percent: null }
          : { tokens: 51400, contextWindow: 80000, percent: 64.3 };
        this.reply({
          type: "runtime_response",
          requestId: envelope.requestId,
          response: {
            success: true,
            data: {
              sessionFile: SESSION_FILE,
              tokens: {
                input: 900000,
                output: 100000,
                cacheRead: 800000,
                cacheWrite: 40000,
                total: 1840000,
              },
              cost: 2.84,
              totalMessages: 2,
              userMessages: 1,
              assistantMessages: 1,
              toolResults: 0,
              contextUsage,
            },
          },
        });
        return;
      }
      this.reply({
        type: "runtime_response",
        requestId: envelope.requestId,
        response: { success: true, data: {} },
      });
    }
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

beforeEach(async () => {
  wsInstances.length = 0;
  transportState.compacted = false;
  transportState.projectionCount = 0;
  transportState.statsGated = false;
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
  globalThis.requestAnimationFrame = (callback) => callback();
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
  globalThis.requestAnimationFrame = undefined;
  globalThis.ResizeObserver = undefined;
});

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

let sequenceCounter = 1000;
function runtimeEvent(ws, event) {
  sequenceCounter += 1;
  ws.onmessage({
    data: JSON.stringify({
      type: "runtime_event",
      protocolVersion: 2,
      sequence: sequenceCounter,
      target,
      event,
    }),
  });
}

const countRequests = (ws, kind) =>
  ws.sent.filter((frame) => {
    if (kind === "stats") {
      return frame.type === "data_request" && frame.operation === "session_stats";
    }
    return frame.type === "data_request" && frame.operation === "context_projection";
  }).length;

async function bootWithOpenContext(query) {
  await (query === "compact-success"
    ? import("./app.js?compact-success")
    : import("./app.js?compact-failed"));
  const ws = wsInstances.at(-1);
  await settle(120);
  const tokenUsage = document.getElementById("token-usage");
  expect(tokenUsage.classList.contains("visible")).toBe(true);
  tokenUsage.click();
  await settle(80);
  expect(document.getElementById("context-viz").classList.contains("hidden")).toBe(false);
  expect(document.getElementById("context-viz-body").textContent).toContain("51.4k / 80k");
  return { ws, tokenUsage };
}

test("successful Pi compaction keeps the entry/popover and resamples unknown context", async () => {
  const { ws, tokenUsage } = await bootWithOpenContext("compact-success");
  const beforeStats = countRequests(ws, "stats");
  const beforeProjection = countRequests(ws, "projection");
  transportState.compacted = true;
  runtimeEvent(ws, {
    type: "compaction_end",
    reason: "manual",
    result: { summary: "compacted summary" },
    aborted: false,
    willRetry: false,
  });
  await settle(160);
  expect(tokenUsage.classList.contains("visible")).toBe(true);
  expect(document.getElementById("context-viz").classList.contains("hidden")).toBe(false);
  expect(countRequests(ws, "stats")).toBeGreaterThan(beforeStats);
  expect(countRequests(ws, "projection")).toBeGreaterThan(beforeProjection);
  const body = document.getElementById("context-viz-body").textContent;
  expect(body).toContain(enMessages.context.currentUnknown);
  expect(body).not.toContain("51.4k / 80k");
});

test("failed or aborted Pi compaction does not clear the retained context or resample", async () => {
  const { ws, tokenUsage } = await bootWithOpenContext("compact-failed");
  const beforeStats = countRequests(ws, "stats");
  const beforeProjection = countRequests(ws, "projection");
  runtimeEvent(ws, {
    type: "compaction_end",
    reason: "manual",
    result: undefined,
    aborted: false,
    willRetry: false,
    errorMessage: "Compaction failed: boom",
    // Legacy/foreign fields must not turn a failure into success.
    success: true,
  });
  await settle(120);
  expect(tokenUsage.classList.contains("visible")).toBe(true);
  expect(document.getElementById("context-viz").classList.contains("hidden")).toBe(false);
  expect(countRequests(ws, "stats")).toBe(beforeStats);
  expect(countRequests(ws, "projection")).toBe(beforeProjection);
  expect(document.getElementById("context-viz-body").textContent).toContain("51.4k / 80k");
});
test("header cumulative stays on native stats when insights stats are budget-gated", async () => {
  transportState.statsGated = true;
  await import("./app.js?header-cumulative-separated");
  const ws = wsInstances.at(-1);
  await settle(160);
  const sessionUsage = document.getElementById("session-usage");
  expect(
    ws.sent.some(
      (frame) => frame.type === "runtime_request" && frame.command?.type === "get_session_stats",
    ),
  ).toBe(true);
  expect(sessionUsage.classList.contains("visible")).toBe(true);
  expect(sessionUsage.textContent).toContain("900K");
  expect(sessionUsage.textContent).toContain("100K");
  expect(sessionUsage.textContent).toContain("800K");
});
