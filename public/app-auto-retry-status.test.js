// ABOUTME: Connection status stays independent from auto-retry events; Pi's own
// ABOUTME: model-error message stays the in-conversation retry signal.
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
const SESSION_FILE = "/tmp/w1/20261017_090000_aaa.jsonl";
const target = { workspaceId: "w1", sessionId: "s1", instanceId: "primary" };
const backgroundTarget = { workspaceId: "w1", sessionId: "s2", instanceId: "secondary" };

const wsInstances = [];
let sequenceCounter = 0;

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
        protocolVersion: 2,
        requestId: envelope.requestId,
        target: envelope.target,
        state: {
          lifecycle: "Idle",
          pi: { sessionFile: SESSION_FILE, isStreaming: false },
          messages: [],
        },
      });
      return;
    }
    if (envelope.type === "host_request") {
      let response = null;
      if (envelope.operation === "workspace.list") response = { workspaces: [], removed: [] };
      else if (envelope.operation === "runtime_instances") response = { instances: [] };
      if (response) {
        this.reply({ type: "host_response", requestId: envelope.requestId, ok: true, response });
      }
      return;
    }
    if (envelope.type === "runtime_request") {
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
  sequenceCounter = 0;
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
  delete globalThis.requestAnimationFrame;
  delete globalThis.ResizeObserver;
});

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

function runtimeEvent(ws, event, targetOverride = target) {
  sequenceCounter += 1;
  ws.onmessage({
    data: JSON.stringify({
      type: "runtime_event",
      protocolVersion: 2,
      sequence: sequenceCounter,
      target: targetOverride,
      event,
    }),
  });
}

async function bootApp() {
  const ws = wsInstances.at(-1);
  await settle(80);
  return ws;
}

test("Pi's model-error message renders in the conversation while auto-retry events leave connection status alone", async () => {
  await import("./app.js?auto-retry-pi-error-message");
  const ws = await bootApp();
  const connectionText = document.getElementById("status-text");
  expect(connectionText.textContent).toBe(enMessages.status.connected);

  runtimeEvent(ws, { type: "agent_start" });
  runtimeEvent(ws, {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "" }],
      provider: "anthropic",
      model: "claude-test",
      stopReason: "error",
      errorMessage: "529 overloaded",
    },
  });
  await settle();

  const errorMessage = document.querySelector("#messages .error-message");
  expect(errorMessage).not.toBeNull();
  expect(errorMessage.textContent).toContain("[anthropic/claude-test] 529 overloaded");

  runtimeEvent(ws, { type: "agent_end", aborted: false, willRetry: true });
  runtimeEvent(ws, {
    type: "auto_retry_start",
    attempt: 1,
    maxAttempts: 3,
    delayMs: 100,
    errorMessage: "529 overloaded",
  });
  await settle();
  expect(connectionText.textContent).toBe(enMessages.status.connected);
  expect(document.getElementById("header-task-summary").textContent).not.toContain("Retrying");
  expect(document.querySelector("#messages .error-message")?.textContent).toContain(
    "529 overloaded",
  );

  runtimeEvent(ws, { type: "auto_retry_end", success: true, attempt: 1 });
  await settle();
  expect(connectionText.textContent).toBe(enMessages.status.connected);
});

test("background runtime retry events never touch the foreground connection status", async () => {
  await import("./app.js?auto-retry-background-status");
  const ws = await bootApp();
  const connectionText = document.getElementById("status-text");
  const foregroundBefore = document.getElementById("messages").textContent;

  runtimeEvent(ws, { type: "agent_start" }, backgroundTarget);
  runtimeEvent(ws, { type: "agent_end", aborted: false, willRetry: true }, backgroundTarget);
  runtimeEvent(ws, { type: "auto_retry_start", attempt: 1, maxAttempts: 3 }, backgroundTarget);
  await settle();

  expect(connectionText.textContent).toBe(enMessages.status.connected);
  expect(document.getElementById("messages").textContent).toBe(foregroundBefore);

  runtimeEvent(ws, { type: "auto_retry_end", success: false, attempt: 1 }, backgroundTarget);
  await settle();
  expect(connectionText.textContent).toBe(enMessages.status.connected);
});
