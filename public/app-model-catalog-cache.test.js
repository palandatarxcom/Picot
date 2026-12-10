// ABOUTME: Verifies the composer paints the cached model catalog before the runtime answers.
// ABOUTME: Cached rows must stay unpickable so no switch can be attempted from historical data.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { writeCatalogCache } from "./models/catalog-cache.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));

const CACHED_PROVIDERS = [
  {
    provider: "anthropic",
    displayName: "Anthropic",
    configured: true,
    source: "stored",
    models: [
      {
        provider: "anthropic",
        id: "claude-sonnet",
        name: "Claude Sonnet",
        contextWindow: 200000,
        available: true,
        visible: true,
        health: { status: "healthy" },
      },
    ],
  },
];

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor() {
    super();
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  send(message) {
    const frame = JSON.parse(message);
    this.sent.push(frame);
    // No runtime snapshot is ever supplied: the config gateway stays unready,
    // which is exactly the cold start this cache exists for.
    if (frame.type === "data_request" && frame.operation === "workspace.list") {
      queueMicrotask(() =>
        this.onmessage?.({
          data: JSON.stringify({
            type: "data_response",
            requestId: frame.requestId,
            ok: true,
            workspaces: [],
            removed: [],
          }),
        }),
      );
    }
    if (frame.type === "host_request" && frame.operation === "runtime_instances") {
      queueMicrotask(() =>
        this.onmessage?.({
          data: JSON.stringify({
            type: "host_response",
            requestId: frame.requestId,
            ok: true,
            response: { instances: [] },
          }),
        }),
      );
    }
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

let storage;

beforeEach(() => {
  const fixture = new DOMParser().parseFromString(
    readFileSync(join(process.cwd(), "public/index.html"), "utf8"),
    "text/html",
  );
  document.documentElement.replaceChildren(...fixture.documentElement.childNodes);
  storage = new Map();
  const storageApi = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear(),
  };
  vi.stubGlobal("localStorage", storageApi);
  vi.stubGlobal("sessionStorage", storageApi);
  globalThis.WebSocket = FakeWebSocket;
  globalThis.fetch = vi.fn(async (input) => {
    if (String(input) === "/locales/en.json") {
      return new Response(JSON.stringify(enMessages));
    }
    return new Response(JSON.stringify({}), { status: 404 });
  });
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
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
  document.documentElement.replaceChildren();
  delete globalThis.WebSocket;
  delete globalThis.fetch;
  delete globalThis.requestAnimationFrame;
  delete globalThis.ResizeObserver;
});

test("the composer shows cached model rows, unpickable, while the runtime is down", async () => {
  expect(writeCatalogCache(CACHED_PROVIDERS, { requestedAt: 0 })).toBe(true);

  await import("./app.js?model-catalog-cache-preview");
  const socket = FakeWebSocket.instances.at(-1);
  socket.readyState = FakeWebSocket.OPEN;
  socket.onmessage({ data: JSON.stringify({ type: "hello_ack", protocolVersion: 2 }) });

  document.getElementById("model-dropdown-btn").click();
  const menu = document.getElementById("model-dropdown-menu");

  expect(menu.querySelector(".model-dropdown-stale-notice").textContent).toBe(
    enMessages.models.historicalNotice,
  );
  // Items arrive after the scoped-model call settles, which fails without a runtime.
  await vi.waitFor(() => {
    expect(menu.querySelector(".model-dropdown-item")).not.toBeNull();
  });
  const item = menu.querySelector(".model-dropdown-item");
  expect(item.textContent).toContain("claude-sonnet");
  expect(item.getAttribute("aria-disabled")).toBe("true");

  item.click();
  // A historical row must never become a live model switch.
  expect(socket.sent.some((frame) => frame.type === "set_model")).toBe(false);
  expect(socket.sent.some((frame) => frame.content?.type === "set_model")).toBe(false);
});

test("the composer stays on the live loading path when nothing is cached", async () => {
  expect(writeCatalogCache(CACHED_PROVIDERS, { requestedAt: 0 })).toBe(true);
  storage.clear();

  await import("./app.js?model-catalog-cache-empty");
  const socket = FakeWebSocket.instances.at(-1);
  socket.readyState = FakeWebSocket.OPEN;
  socket.onmessage({ data: JSON.stringify({ type: "hello_ack", protocolVersion: 2 }) });

  document.getElementById("model-dropdown-btn").click();
  const menu = document.getElementById("model-dropdown-menu");

  expect(menu.querySelector(".model-dropdown-stale-notice")).toBeNull();
  await vi.waitFor(() => {
    expect(menu.querySelector(".model-dropdown-empty")).not.toBeNull();
  });
  expect(menu.querySelector(".model-dropdown-item")).toBeNull();
});
