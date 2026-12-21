// ABOUTME: Landing evidence for tabbed project rows: every project's tab count
// ABOUTME: comes from the stored sets on THIS page, and a named close drops one
// ABOUTME: row instead of reloading the whole registry.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));

const W1_ID = "w1-uuid";
const W2_ID = "w2-uuid";
const W1 = "/w1";
const W2 = "/w2";

const harness = {
  workspaces: [],
  projectDocs: {},
  interfaceMode: "tabs",
  instances: [],
  occupancy: [],
  stops: [],
};

const wsInstances = [];

/** Desktop IPC + the v2 WS control plane, trimmed to what landing uses. */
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

  frames(operation) {
    return this.sent.filter((frame) => frame.operation === operation);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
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
          navigation: true,
          git: true,
          terminal: true,
          management: true,
          ...(harness.capabilities ?? {}),
        },
      });
      return;
    }
    if (envelope.type === "runtime_subscribe") {
      this.reply({ type: "runtime_subscribed", requestId: envelope.requestId });
      return;
    }
    if (envelope.type === "data_request") {
      this.reply({
        type: "data_response",
        requestId: envelope.requestId,
        ok: true,
        path: W1,
        dirName: "project",
        sessions: harness.sessionsByWorkspace?.[envelope.workspaceId] ?? [],
        sessionCount: harness.sessionsByWorkspace?.[envelope.workspaceId]?.length ?? 0,
        isGit: false,
        messages: [],
      });
      return;
    }
    if (envelope.type === "runtime_request") {
      this.reply({
        type: "runtime_response",
        requestId: envelope.requestId,
        response: { success: true, data: {} },
      });
      return;
    }
    if (envelope.type === "host_request") {
      const respond = (response) =>
        this.reply({ type: "host_response", requestId: envelope.requestId, ok: true, response });
      switch (envelope.operation) {
        case "workspace.list":
          respond({ workspaces: harness.workspaces, removed: [] });
          return;
        case "preference.list": {
          const prefix = envelope.args?.prefix ?? "";
          const preferences = {};
          for (const [key, value] of Object.entries(harness.projectDocs)) {
            if (key.startsWith(prefix)) preferences[key] = value;
          }
          respond({ preferences });
          return;
        }
        case "preference.get":
          respond({
            value:
              envelope.args?.key === "ui.chatInterface"
                ? harness.interfaceMode
                : (harness.projectDocs[envelope.args?.key] ?? null),
          });
          return;
        case "preference.set":
          if (envelope.args?.key) harness.projectDocs[envelope.args.key] = envelope.args.value;
          respond({});
          return;
        case "runtime_instances":
          respond({ instances: harness.instances });
          return;
        default:
          respond({});
      }
      return;
    }
    if (envelope.type === "runtime_snapshot_request") {
      this.reply({
        type: "runtime_snapshot",
        protocolVersion: 2,
        requestId: envelope.requestId,
        sequence: 1,
        target: envelope.target,
        state: {
          lifecycle: "Idle",
          pi: { sessionFile: "/sessions/w1-s1.jsonl", isStreaming: false, sessionId: "s1" },
          messages: [],
        },
      });
    }
  }
}

beforeEach(async () => {
  wsInstances.length = 0;
  // The launch-mode cookie would otherwise freeze an earlier test's mode.
  document.cookie = "picot-chat-interface-applied=; Max-Age=0; path=/";
  harness.interfaceMode = "tabs";
  harness.capabilities = null;
  harness.instances = [];
  harness.occupancy = [];
  harness.stops = [];
  harness.sessionsByWorkspace = {};
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  // A keeps one tab, B keeps four: the numbers Dr. Lin's report is about.
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W1_ID}`]: {
      revision: 2,
      tabs: [{ sessionId: "a1", sessionFile: "/sessions/w1-a1.jsonl" }],
      activeSessionId: "a1",
    },
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 2,
      tabs: [
        { sessionId: "b1", sessionFile: "/sessions/w2-b1.jsonl" },
        { sessionId: "b2", sessionFile: "/sessions/w2-b2.jsonl" },
        { sessionId: "b3", sessionFile: "/sessions/w2-b3.jsonl" },
        { sessionId: "b4", sessionFile: "/sessions/w2-b4.jsonl" },
      ],
      activeSessionId: "b1",
    },
  };
  window.history.pushState(null, "", "/");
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
      return new Response(JSON.stringify({ workspaceId: null, instanceId: null }));
    }
    return new Response(JSON.stringify({}), { status: 404 });
  });
  globalThis.__TAURI__ = {
    core: {
      invoke: vi.fn(async (command, args) => {
        if (command === "daemon_agent_occupancy") return { occupancy: harness.occupancy };
        if (command === "daemon_agent_stop") {
          harness.stops.push(args);
          return { stopped: true };
        }
        return { occupancy: [] };
      }),
    },
  };
  await initI18n();
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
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
  for (const socket of wsInstances) socket.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.replaceChildren();
  delete globalThis.WebSocket;
  delete globalThis.fetch;
  delete globalThis.requestAnimationFrame;
  delete globalThis.ResizeObserver;
  delete globalThis.__TAURI__;
});

const rowCounts = () =>
  [...document.querySelectorAll(".workspace-count")].map((element) => element.textContent);

async function landingReady() {
  await vi.waitFor(() => expect(wsInstances.at(-1)).toBeDefined(), { timeout: 3000 });
  await vi.waitFor(() => expect(document.querySelectorAll(".workspace-group").length).toBe(2), {
    timeout: 3000,
  });
  return wsInstances.at(-1);
}

// Dr. Lin field report 2026-11-30: closing the current project A sends the
// window to landing, where every OTHER project showed 0 tabs. The counts live
// in the stored sets; this page must publish them before drawing the rows.
test("landing shows every project's stored tab count", async () => {
  await import("./landing.js?tabs-counts-publish");
  await landingReady();
  await vi.waitFor(() => expect(rowCounts()).toEqual(["1", "4"]), { timeout: 3000 });
});

// Closing another project from this page: the broadcast names it, so only that
// row leaves. A full reload would re-read every count and is exactly what
// emptied B's number.
test("a named close drops that one row and keeps the other count", async () => {
  await import("./landing.js?tabs-counts-named-close");
  const socket = await landingReady();
  await vi.waitFor(() => expect(rowCounts()).toEqual(["1", "4"]), { timeout: 3000 });
  const rowBefore = document.querySelectorAll(".workspace-group")[0];
  const listCalls = socket.frames("workspace.list").length;

  harness.workspaces = [{ ...harness.workspaces[0] }];
  socket.reply({ type: "registry_changed", reason: "removed", workspaceId: W2_ID });
  await vi.waitFor(() => expect(document.querySelectorAll(".workspace-group")).toHaveLength(1), {
    timeout: 3000,
  });

  expect(document.querySelectorAll(".workspace-group")[0]).toBe(rowBefore);
  expect(rowCounts()).toEqual(["1"]);
  expect(socket.frames("workspace.list").length).toBe(listCalls);
});

// The other half of the contract: an unnamed registry change is still a full
// reload (the host's own answer decides what the list holds).
test("an unnamed registry change still reloads the list", async () => {
  await import("./landing.js?tabs-counts-unnamed-close");
  const socket = await landingReady();
  await vi.waitFor(() => expect(rowCounts()).toEqual(["1", "4"]), { timeout: 3000 });
  const listCalls = socket.frames("workspace.list").length;

  harness.workspaces = [{ ...harness.workspaces[0] }];
  socket.reply({ type: "registry_changed", reason: "removed" });
  await vi.waitFor(() => expect(document.querySelectorAll(".workspace-group")).toHaveLength(1), {
    timeout: 3000,
  });
  expect(socket.frames("workspace.list").length).toBeGreaterThan(listCalls);
});

/** Expand the first project row and return the rendered row for one file. */
async function expandProjectRow(filePath) {
  document.querySelector(".workspace-group .workspace-header").click();
  await vi.waitFor(
    () =>
      expect(document.querySelector(`.session-item[data-file-path="${filePath}"]`)).not.toBeNull(),
    { timeout: 3000 },
  );
  return document.querySelector(`.session-item[data-file-path="${filePath}"]`);
}

function openRowContextMenu(row) {
  row.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  return [...document.querySelectorAll(".sidebar-context-menu .context-menu-item")];
}

// Spec line 19: a landing open row closes through the same safe chain as the
// main window — occupancy first, then the exact requireIdle stop, then out of
// the stored set (count and tint follow).
test("classic landing: closing an open row stops its runtime and shrinks the set", async () => {
  harness.interfaceMode = "classic";
  harness.occupancy = [
    {
      workspaceId: W1_ID,
      sessionId: "a1",
      sessionFile: "/sessions/w1-a1.jsonl",
      instanceId: "inst-a1",
      closing: false,
    },
  ];
  harness.instances = [
    {
      workspaceId: W1_ID,
      sessionId: "a1",
      sessionFile: "/sessions/w1-a1.jsonl",
      instanceId: "inst-a1",
      streaming: false,
    },
  ];
  await import("./landing.js?landing-close-open-row");
  await landingReady();
  await vi.waitFor(() => expect(rowCounts()).toEqual(["1", "4"]), { timeout: 3000 });

  const row = await expandProjectRow("/sessions/w1-a1.jsonl");
  expect(row.classList.contains("session-open")).toBe(true);
  const closeButton = openRowContextMenu(row).find(
    (button) => button.textContent === enMessages.tabs.openClose,
  );
  expect(closeButton).toBeTruthy();

  closeButton.click();
  await vi.waitFor(() => expect(harness.stops).toHaveLength(1), { timeout: 3000 });
  expect(harness.stops[0]).toMatchObject({
    workspaceId: W1_ID,
    sessionId: "a1",
    instanceId: "inst-a1",
    requireIdle: true,
  });
  await vi.waitFor(() => expect(rowCounts()).toEqual(["0", "4"]), { timeout: 3000 });
  expect(harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`].tabs).toEqual([]);
});

// Eligibility matches the main window: only an open member of the set can be
// closed, and a shell without the exact-stop capability renders no close item.
test("classic landing: a remote shell and a non-member row offer no Close", async () => {
  harness.interfaceMode = "classic";
  harness.capabilities = { management: false };
  harness.sessionsByWorkspace = {
    [W2_ID]: [{ filePath: "/sessions/w2-hist.jsonl", id: "hist", name: "History" }],
  };
  await import("./landing.js?landing-close-not-offered");
  await landingReady();
  await vi.waitFor(() => expect(rowCounts()).toEqual(["1", "4"]), { timeout: 3000 });

  // An open member on a shell without exact-stop capability: no Close item.
  const openRow = await expandProjectRow("/sessions/w1-a1.jsonl");
  expect(openRow.classList.contains("session-open")).toBe(true);
  expect(
    openRowContextMenu(openRow).some((button) => button.textContent === enMessages.tabs.openClose),
  ).toBe(false);

  // A history row outside the open set: no Close item either.
  document.querySelectorAll(".workspace-group .workspace-header")[1].click();
  await vi.waitFor(
    () =>
      expect(
        document.querySelector('.session-item[data-file-path="/sessions/w2-hist.jsonl"]'),
      ).not.toBeNull(),
    { timeout: 3000 },
  );
  const historyRow = document.querySelector(
    '.session-item[data-file-path="/sessions/w2-hist.jsonl"]',
  );
  expect(historyRow.classList.contains("session-open")).toBe(false);
  expect(
    openRowContextMenu(historyRow).some(
      (button) => button.textContent === enMessages.tabs.openClose,
    ),
  ).toBe(false);
});
