// ABOUTME: jsdom UI tests for the paged-host Info tree: lightweight metadata
// ABOUTME: op on historyPaging hosts, explicit failures, truncation and locate.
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
  static historyPaging = true;
  static treeMetaData = null;
  static treeMetaError = null;
  static legacyTreeData = null;
  static legacyGetEntries = "fail";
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
    if (envelope.type === "runtime_request") {
      if (envelope.command?.type === "get_entries") {
        const fail = FakeWebSocket.legacyGetEntries === "fail";
        this.reply({
          type: "runtime_response",
          requestId: envelope.requestId,
          ok: true,
          response: {
            success: !fail,
            data: fail ? null : FakeWebSocket.legacyGetEntries,
          },
        });
      }
      return;
    }
    if (envelope.type === "data_request") {
      dataRequests.push(envelope);
      if (envelope.operation === "read_session_tree_meta") {
        if (FakeWebSocket.treeMetaError) {
          this.reply({
            type: "error",
            requestId: envelope.requestId,
            error: FakeWebSocket.treeMetaError,
          });
        } else {
          this.reply({
            type: "data_response",
            requestId: envelope.requestId,
            operation: "read_session_tree_meta",
            tree: FakeWebSocket.treeMetaData,
          });
        }
        return;
      }
      if (envelope.operation === "read_session_tree") {
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          operation: "read_session_tree",
          tree: FakeWebSocket.legacyTreeData,
        });
        return;
      }
      if (envelope.operation === "read_session_messages_page") {
        return;
      }
      this.reply({ type: "data_response", requestId: envelope.requestId, ok: true });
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
  FakeWebSocket.historyPaging = true;
  FakeWebSocket.treeMetaData = null;
  FakeWebSocket.treeMetaError = null;
  FakeWebSocket.legacyTreeData = null;
  FakeWebSocket.legacyGetEntries = "fail";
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

function metaEntry(id, parentId, role, content, extra = {}) {
  return {
    id,
    parentId,
    type: "message",
    message: { role, content, ...extra },
  };
}

function lightTree(entries, leafId, extra = {}) {
  return { entries, leafId, leafState: leafId ? "known" : "null", truncated: false, ...extra };
}

async function waitFor(predicate, timeout = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

async function boot(query, historyMode = "paged") {
  if (query === "paged-info-meta") await import("./app.js?paged-info-meta");
  else if (query === "paged-info-truncated") await import("./app.js?paged-info-truncated");
  else if (query === "paged-info-failure") await import("./app.js?paged-info-failure");
  else if (query === "paged-info-legacy-host") await import("./app.js?paged-info-legacy-host");
  else if (query === "paged-info-legacy-mode") await import("./app.js?paged-info-legacy-mode");
  else if (query === "paged-info-locate") await import("./app.js?paged-info-locate");
  else if (query === "paged-info-locate-busy") await import("./app.js?paged-info-locate-busy");
  else if (query === "paged-info-locate-busy-switch")
    await import("./app.js?paged-info-locate-busy-switch");
  else if (query === "paged-info-locate-failure")
    await import("./app.js?paged-info-locate-failure");
  else if (query === "paged-info-locate-no-anchor")
    await import("./app.js?paged-info-locate-no-anchor");
  const ws = wsInstances.at(-1);
  await waitFor(() => globalThis.__picotPagedHistory && ws.readyState === FakeWebSocket.OPEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.__picotPagedHistory.setMode(historyMode);
  return ws;
}

function metaRequests() {
  return dataRequests.filter((frame) => frame.operation === "read_session_tree_meta");
}

function legacyRequests() {
  return dataRequests.filter((frame) => frame.operation === "read_session_tree");
}

function getEntriesRequests(ws) {
  return ws.sent.filter(
    (frame) => frame.type === "runtime_request" && frame.command?.type === "get_entries",
  );
}

function infoPanel() {
  return document.getElementById("info-panel");
}

test("historyPaging Info open uses the lightweight meta op and never fetches full trees", async () => {
  FakeWebSocket.treeMetaData = lightTree(
    [
      metaEntry("u1", null, "user", "meta question"),
      metaEntry("a1", "u1", "assistant", "meta answer"),
    ],
    "a1",
  );
  const ws = await boot("paged-info-meta");
  // Hidden Info does not fetch anything.
  expect(metaRequests()).toHaveLength(0);
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => metaRequests().length >= 1);
  await waitFor(() => infoPanel().textContent.includes("meta question"));
  const request = metaRequests().at(-1);
  expect(request).toMatchObject({ workspaceId: "w1", sessionId: "s1" });
  expect(request.operation).toBe("read_session_tree_meta");
  // No full-tree legacy path on a paged host.
  expect(legacyRequests()).toHaveLength(0);
  expect(getEntriesRequests(ws)).toHaveLength(0);
  // Rendered rows come from the metadata projection.
  const rows = [...infoPanel().querySelectorAll(".info-panel-row")].map(
    (row) => row.dataset.entryId,
  );
  expect(rows).toEqual(["u1"]);
  const leaf = infoPanel().querySelector('[data-entry-id="u1"]');
  expect(leaf.classList.contains("current-leaf")).toBe(true);

  // Hiding Info then refreshing from the hidden state does not request.
  document.getElementById("file-sidebar-files-tab").click();
  dataRequests.length = 0;
  document.getElementById("info-panel-refresh").click();
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(metaRequests()).toHaveLength(0);
});

test("historyPaging Info truncated/damaged metadata shows the partial-history notice", async () => {
  FakeWebSocket.treeMetaData = lightTree(
    [metaEntry("u1", null, "user", "partial question")],
    "u1",
    { truncated: true, damage: { kind: "truncated_tail", offset: 123 } },
  );
  await boot("paged-info-truncated");
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => infoPanel().textContent.includes("partial question"));
  const notice = infoPanel().querySelector(".info-panel-truncated-notice");
  expect(notice.hidden).toBe(false);
  expect(infoPanel().querySelector(".info-panel-tree-failed").hidden).toBe(true);
});

test("historyPaging Info failure is explicit, never a fake empty state or full fallback", async () => {
  FakeWebSocket.treeMetaData = lightTree([metaEntry("u1", null, "user", "seed question")], "u1");
  const ws = await boot("paged-info-failure");
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => infoPanel().textContent.includes("seed question"));

  FakeWebSocket.treeMetaError = {
    code: "broken_chain",
    message: "Parent entry lost is missing",
  };
  document.getElementById("info-panel-refresh").click();
  await waitFor(() => infoPanel().querySelector(".info-panel-tree-failed").hidden === false);
  const panel = infoPanel();
  expect(panel.querySelector(".info-panel-tree-failed").hidden).toBe(false);
  expect(panel.textContent).not.toContain("No messages yet");
  expect(panel.textContent).not.toContain("seed question");
  expect(legacyRequests()).toHaveLength(0);
  expect(getEntriesRequests(ws)).toHaveLength(0);

  // Recovery on the next successful metadata refresh clears the failure.
  FakeWebSocket.treeMetaError = null;
  FakeWebSocket.treeMetaData = lightTree(
    [metaEntry("u2", null, "user", "recovered question")],
    "u2",
  );
  document.getElementById("info-panel-refresh").click();
  await waitFor(() => panel.textContent.includes("recovered question"));
  expect(panel.querySelector(".info-panel-tree-failed").hidden).toBe(true);
});

test("old host without historyPaging keeps the get_entries/read_session_tree fallback", async () => {
  FakeWebSocket.historyPaging = false;
  FakeWebSocket.legacyTreeData = {
    entries: [metaEntry("f1", null, "user", "legacy tree question")],
    leafId: "f1",
    truncated: false,
  };
  await boot("paged-info-legacy-host");
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => infoPanel().textContent.includes("legacy tree question"));
  expect(legacyRequests().length).toBeGreaterThan(0);
  expect(metaRequests()).toHaveLength(0);
});

test("new host legacy session keeps the old Info tree path and never calls meta", async () => {
  FakeWebSocket.historyPaging = true;
  FakeWebSocket.legacyGetEntries = {
    entries: [metaEntry("r1", null, "user", "legacy-mode question")],
    leafId: "r1",
  };
  const ws = await boot("paged-info-legacy-mode", "legacy");
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => infoPanel().textContent.includes("legacy-mode question"));
  expect(getEntriesRequests(ws).length).toBeGreaterThan(0);
  expect(metaRequests()).toHaveLength(0);
  expect(legacyRequests()).toHaveLength(0);
});

test("Info row click on an unloaded active entry still locates through the page op", async () => {
  FakeWebSocket.treeMetaData = lightTree(
    [
      metaEntry("u0", null, "user", "older prompt"),
      metaEntry("a0", "u0", "assistant", "older answer"),
      metaEntry("u1", "a0", "user", "newer prompt"),
      metaEntry("a1", "u1", "assistant", "newer answer"),
    ],
    "a1",
  );
  const ws = await boot("paged-info-locate");
  const target = { workspaceId: "w1", sessionId: "s1", instanceId: "primary" };
  const pageRequests = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  // Seed the paged transcript with the newest turn only.
  const load = globalThis.__picotPagedHistory.load(target, "/sessions/s1.jsonl");
  await waitFor(() => pageRequests().length >= 1);
  const initial = pageRequests()[0];
  ws.reply({
    type: "data_response",
    requestId: initial.requestId,
    operation: "read_session_messages_page",
    status: "complete",
    entries: [
      {
        id: "u1",
        parentId: "a0",
        type: "message",
        message: { role: "user", content: "newer prompt" },
      },
      {
        id: "a1",
        parentId: "u1",
        type: "message",
        message: { role: "assistant", content: "newer answer" },
      },
    ],
    turns: [{ start: 0, end: 2 }],
    before: null,
    hasMore: false,
    omitted: false,
    branch: {
      leafState: "known",
      leafId: "a1",
      branchGeneration: 0,
      runtimeInstanceId: "primary",
      fileId: "1:2",
    },
  });
  await load;

  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => infoPanel().querySelector('[data-entry-id="u0"]'));
  infoPanel().querySelector('[data-entry-id="u0"]').click();
  await waitFor(() => pageRequests().length >= 2);
  const locate = pageRequests().at(-1);
  expect(locate.entryId).toBe("u0");
  ws.reply({
    type: "data_response",
    requestId: locate.requestId,
    operation: "read_session_messages_page",
    status: "complete",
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
        message: { role: "assistant", content: "older answer" },
      },
    ],
    turns: [{ start: 0, end: 2 }],
    before: null,
    hasMore: false,
    omitted: false,
    branch: {
      leafState: "known",
      leafId: "a1",
      branchGeneration: 0,
      runtimeInstanceId: "primary",
      fileId: "1:2",
    },
  });
  await waitFor(() => document.getElementById("messages").textContent.includes("older prompt"));
  expect(legacyRequests()).toHaveLength(0);
});

function pageResponse(ws, request, { entries, turns, leafId = entries.at(-1)?.id ?? null }) {
  ws.reply({
    type: "data_response",
    requestId: request.requestId,
    operation: "read_session_messages_page",
    status: "complete",
    entries,
    turns,
    before: null,
    hasMore: false,
    omitted: false,
    branch: {
      leafState: "known",
      leafId,
      branchGeneration: 0,
      runtimeInstanceId: "primary",
      fileId: "1:2",
    },
  });
}

function locateTreeMeta() {
  return lightTree(
    [
      metaEntry("u0", null, "user", "older prompt"),
      metaEntry("a0", "u0", "assistant", "older answer"),
      metaEntry("u1", "a0", "user", "newer prompt"),
      metaEntry("a1", "u1", "assistant", "newer answer"),
    ],
    "a1",
  );
}

const locateTarget = { workspaceId: "w1", sessionId: "s1", instanceId: "primary" };

function pageEntry(id, role, content, parentId = null) {
  return {
    id,
    parentId,
    type: "message",
    message: { role, content },
  };
}

test("Info click during an in-flight page waits, locates once and scrolls once", async () => {
  FakeWebSocket.treeMetaData = locateTreeMeta();
  const ws = await boot("paged-info-locate-busy");
  const pageRequests = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const load = globalThis.__picotPagedHistory.load(locateTarget, "/sessions/s1.jsonl");
  await waitFor(() => pageRequests().length >= 1);
  // Initial page stays pending: the history is busy loading.
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => infoPanel().querySelector('[data-entry-id="u0"]'));
  infoPanel().querySelector('[data-entry-id="u0"]').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(pageRequests().length).toBe(1);
  // Settle the initial tail page; the queued locate runs once afterwards.
  pageResponse(ws, pageRequests()[0], {
    entries: [
      pageEntry("u1", "user", "newer prompt", "a0"),
      pageEntry("a1", "assistant", "newer answer", "u1"),
    ],
    turns: [{ start: 0, end: 2 }],
  });
  await load;
  const messages = document.getElementById("messages");
  messages.scrollTop = 100;
  Object.defineProperty(messages, "scrollHeight", { configurable: true, value: 2000 });
  Object.defineProperty(messages, "clientHeight", { configurable: true, value: 500 });
  messages.scrollTo = vi.fn(({ top: target } = {}) => {
    if (typeof target === "number") messages.scrollTop = target;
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
  await waitFor(() => pageRequests().length >= 2);
  const locate = pageRequests().at(-1);
  expect(locate.entryId).toBe("u0");
  expect(locate.sessionFile).toBe("/sessions/s1.jsonl");
  expect(locate.maxTurns).toBe(5);
  try {
    pageResponse(ws, locate, {
      entries: [
        pageEntry("u0", "user", "older prompt"),
        pageEntry("a0", "assistant", "older answer", "u0"),
      ],
      turns: [{ start: 0, end: 2 }],
      leafId: "a1",
    });
    await waitFor(() => messages.textContent.includes("older prompt"));
    const targetAnchor = [...document.querySelectorAll("[data-entry-id='u0']")].at(-1);
    expect(targetAnchor).toBeTruthy();
    expect(messages.scrollTo).toHaveBeenCalledWith({ top: 450, behavior: "smooth" });
    const locateScrolls = messages.scrollTo.mock.calls.filter(([opts]) => opts?.top === 450);
    expect(locateScrolls).toHaveLength(1);
    // The locate render's delayed bottom-anchor passes must not override the
    // target position after scrollToPagedEntry aligned the entry to the top.
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(messages.scrollTop).toBe(450);
    expect(messages.scrollTo.mock.calls.filter(([opts]) => opts?.top === 450)).toHaveLength(1);
    expect(pageRequests().filter((frame) => frame.entryId === "u0")).toHaveLength(1);
  } finally {
    Element.prototype.getBoundingClientRect = originalRect;
  }
});

test("a queued Info locate is discarded when the session switches before it runs", async () => {
  FakeWebSocket.treeMetaData = locateTreeMeta();
  const ws = await boot("paged-info-locate-busy-switch");
  const pageRequests = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const firstLoad = globalThis.__picotPagedHistory.load(locateTarget, "/sessions/s1.jsonl");
  await waitFor(() => pageRequests().length >= 1);
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => infoPanel().querySelector('[data-entry-id="u0"]'));
  infoPanel().querySelector('[data-entry-id="u0"]').click();
  // Switch to another session before the first page ever settles.
  const secondLoad = globalThis.__picotPagedHistory.load(
    { workspaceId: "w1", sessionId: "s2", instanceId: "primary" },
    "/sessions/s2.jsonl",
  );
  await waitFor(() => pageRequests().some((frame) => frame.sessionId === "s2"));
  pageResponse(
    ws,
    pageRequests().find((frame) => frame.sessionId === "s2"),
    {
      entries: [
        pageEntry("u7", "user", "s2 prompt"),
        pageEntry("a7", "assistant", "s2 answer", "u7"),
      ],
      turns: [{ start: 0, end: 2 }],
    },
  );
  await secondLoad;
  // The abandoned session's late page lands afterwards.
  pageResponse(ws, pageRequests()[0], {
    entries: [
      pageEntry("u1", "user", "stale s1 prompt"),
      pageEntry("a1", "assistant", "stale s1 answer", "u1"),
    ],
    turns: [{ start: 0, end: 2 }],
  });
  await firstLoad.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(
    pageRequests().filter((frame) => frame.sessionId === "s1" && frame.entryId === "u0"),
  ).toHaveLength(0);
  const messages = document.getElementById("messages");
  expect(messages.textContent).toContain("s2 prompt");
  expect(messages.textContent).not.toContain("older prompt");
});

test("a failed Info locate stops immediately with the branch notice and no retry loop", async () => {
  FakeWebSocket.treeMetaData = locateTreeMeta();
  const ws = await boot("paged-info-locate-failure");
  const pageRequests = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const load = globalThis.__picotPagedHistory.load(locateTarget, "/sessions/s1.jsonl");
  await waitFor(() => pageRequests().length >= 1);
  pageResponse(ws, pageRequests()[0], {
    entries: [
      pageEntry("u1", "user", "newer prompt", "a0"),
      pageEntry("a1", "assistant", "newer answer", "u1"),
    ],
    turns: [{ start: 0, end: 2 }],
  });
  await load;
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => infoPanel().querySelector('[data-entry-id="u0"]'));
  infoPanel().querySelector('[data-entry-id="u0"]').click();
  await waitFor(() => pageRequests().length >= 2);
  const locate = pageRequests().at(-1);
  expect(locate.entryId).toBe("u0");
  ws.reply({
    type: "error",
    requestId: locate.requestId,
    error: { code: "entry_not_active", message: "Entry is not on the active branch" },
  });
  const messages = document.getElementById("messages");
  await waitFor(() => messages.textContent.includes("This entry is on another branch"));
  expect(messages.textContent).toContain("newer prompt");
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(pageRequests().filter((frame) => frame.entryId === "u0")).toHaveLength(1);
  expect(pageRequests().length).toBe(2);
});

test("a locate reply missing its target keeps the existing page and stops without retrying", async () => {
  FakeWebSocket.treeMetaData = locateTreeMeta();
  const ws = await boot("paged-info-locate-no-anchor");
  const pageRequests = () =>
    dataRequests.filter((frame) => frame.operation === "read_session_messages_page");
  const load = globalThis.__picotPagedHistory.load(locateTarget, "/sessions/s1.jsonl");
  await waitFor(() => pageRequests().length >= 1);
  pageResponse(ws, pageRequests()[0], {
    entries: [
      pageEntry("u1", "user", "newer prompt"),
      pageEntry("a1", "assistant", "newer answer", "u1"),
    ],
    turns: [{ start: 0, end: 2 }],
  });
  await load;
  document.getElementById("file-sidebar-info-tab").click();
  await waitFor(() => infoPanel().querySelector('[data-entry-id="u0"]'));
  infoPanel().querySelector('[data-entry-id="u0"]').click();
  await waitFor(() => pageRequests().length >= 2);
  const locate = pageRequests().at(-1);
  // Host answers the target page without the target entry: no anchor exists.
  pageResponse(ws, locate, {
    entries: [
      pageEntry("u9", "user", "unexpected prompt"),
      pageEntry("a9", "assistant", "unexpected answer", "u9"),
    ],
    turns: [{ start: 0, end: 2 }],
  });
  const messages = document.getElementById("messages");
  await waitFor(() => messages.textContent.includes("History failed to load"));
  expect(messages.textContent).toContain("newer prompt");
  expect(messages.textContent).not.toContain("unexpected prompt");
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(pageRequests().filter((frame) => frame.entryId === "u0")).toHaveLength(1);
  expect(pageRequests()).toHaveLength(2);
});
