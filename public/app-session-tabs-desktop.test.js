// ABOUTME: Desktop app-level evidence for the tabbed shell: closing a tab stops its
// ABOUTME: exact runtime, and a tab keeps its session name across activation.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));

const W1_ID = "w1-uuid";
const W1 = "/w1";
const W2_ID = "w2-uuid";
const W2 = "/w2";
const S1 = "/sessions/w1-s1.jsonl";
const S2 = "/sessions/w1-s2.jsonl";
const S2_TARGET = { workspaceId: W1_ID, sessionId: "s2", instanceId: "inst-two" };

const wsInstances = [];
let sequence = 0;

const harness = {
  instances: [],
  occupancy: [],
  stopOutcome: "ok",
  sessionsByWorkspace: {},
  tabsDoc: { revision: 1, tabs: [], activeSessionId: null },
  // Registry rows the sidebar lists, and the per-project tab documents the
  // daemon would return for `preference.list`.
  workspaces: [{ workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false }],
  projectDocs: {},
};

/** Desktop IPC: only the two daemon ops the tab shell calls are real here. */
const ipc = { calls: [] };

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor() {
    super();
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.timers = new Set();
    wsInstances.push(this);
    this.#later(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    });
  }

  #later(callback) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      callback();
    }, 0);
    this.timers.add(timer);
    return timer;
  }

  reply(frame) {
    this.#later(() => this.onmessage?.({ data: JSON.stringify(frame) }));
  }

  frames(operation) {
    return this.sent.filter((frame) => frame.operation === operation);
  }

  /** A data-plane runtime event, exactly the frame shape the host forwards. */
  event(target, event) {
    sequence += 1;
    this.reply({ type: "runtime_event", protocolVersion: 2, sequence, target, event });
  }

  snapshotTargets() {
    return this.sent
      .filter((frame) => frame.type === "runtime_snapshot_request")
      .map((frame) => frame.target);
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
        },
      });
      return;
    }
    if (envelope.type === "runtime_subscribe") {
      this.reply({ type: "runtime_subscribed", requestId: envelope.requestId });
      return;
    }
    if (envelope.type === "runtime_snapshot_request") {
      const sessionId = envelope.target?.sessionId || "s1";
      this.reply({
        type: "runtime_snapshot",
        protocolVersion: 2,
        requestId: envelope.requestId,
        sequence: ++sequence,
        target: envelope.target,
        state: {
          lifecycle: "Idle",
          pi: {
            sessionFile: envelope.target?.sessionId === "s2" ? S2 : S1,
            isStreaming: false,
            sessionId,
            model: { provider: "anthropic", id: "claude-test" },
          },
          messages: [],
        },
      });
      return;
    }
    if (envelope.type === "data_request") {
      if (envelope.operation === "workspace_sessions") {
        const raw = String(envelope.workspaceId || "");
        const bare = raw.replace(/^(ws|workspace|history|path):/, "");
        const sessions =
          harness.sessionsByWorkspace[raw] ?? harness.sessionsByWorkspace[bare] ?? [];
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          ok: true,
          path: W1,
          dirName: "project",
          sessions,
          sessionCount: sessions.length,
        });
        return;
      }
      this.reply({
        type: "data_response",
        requestId: envelope.requestId,
        ok: true,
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
        case "runtime_instances":
          respond({ instances: harness.instances });
          return;
        case "preference.get":
          if (envelope.args?.key === "ui.chatInterface") {
            respond({ value: "tabs" });
            return;
          }
          if (envelope.args?.key === "ui.sessionTabs.lastWorkspace") {
            respond({ value: { workspaceId: W1_ID } });
            return;
          }
          if (String(envelope.args?.key || "").startsWith("ui.sessionTabs.project.")) {
            respond({ value: harness.tabsDoc });
            return;
          }
          respond({ value: null });
          return;
        case "preference.set":
        case "session_tabs_put":
          respond({ ok: true, revision: 2 });
          return;
        case "session_files_status":
          respond({
            statuses: (envelope.args?.filePaths || []).map((path) => ({
              path,
              state: "present",
            })),
          });
          return;
        case "session_run_observation_get":
          respond({ observation: null, degraded: false });
          return;
        case "workspace_target_prepare": {
          const sessionId = envelope.args?.sessionPath === S2 ? "s2" : "s1";
          respond({
            classification: "cross",
            transitionGeneration: 200,
            targetOrigin: `${globalThis.location.origin}/workspaces/${W1_ID}/sessions/${sessionId}`,
            targetWorkspaceId: W1_ID,
            targetSessionId: sessionId,
            targetInstanceId: `inst-${sessionId}`,
            targetCwd: W1,
          });
          return;
        }
        case "workspace_transition_commit":
          respond({ workspaceGeneration: 9 });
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

function clearAllCookies() {
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0]?.trim();
    if (name) document.cookie = `${name}=; Max-Age=0; path=/`;
  }
}

beforeEach(async () => {
  wsInstances.length = 0;
  sequence = 0;
  ipc.calls.length = 0;
  harness.stopOutcome = "ok";
  // Real instances carry their workspace: the background event router resolves a
  // runtime's jsonl row through this list, so the fixture must look like one.
  harness.instances = [
    {
      workspaceId: W1_ID,
      sessionId: "s1",
      instanceId: "inst-current",
      sessionFile: S1,
      cwd: W1,
      streaming: false,
    },
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-two",
      sessionFile: S2,
      cwd: W1,
      streaming: false,
    },
  ];
  harness.occupancy = [
    {
      workspaceId: W1_ID,
      sessionId: "s1",
      instanceId: "inst-current",
      sessionFile: S1,
      state: "Idle",
      closing: false,
    },
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-two",
      sessionFile: S2,
      state: "Idle",
      closing: false,
    },
  ];
  harness.sessionsByWorkspace = {
    [W1_ID]: [
      { id: "s1", filePath: S1, cwd: W1, name: "First session", mtime: 2 },
      { id: "s2", filePath: S2, cwd: W1, name: "Second session", mtime: 1 },
    ],
  };
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1 },
      { sessionId: "s2", sessionFile: S2 },
    ],
    activeSessionId: "s1",
  };
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
  ];
  harness.projectDocs = {};
  window.history.pushState(null, "", `/workspaces/${W1_ID}/sessions/s1`);
  document.documentElement.innerHTML = readFileSync(
    join(process.cwd(), "public/index.html"),
    "utf8",
  );
  clearAllCookies();
  document.cookie = "picot-chat-interface-applied=tabs; path=/";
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
        JSON.stringify({ workspaceId: W1_ID, sessionId: "s1", instanceId: "inst-current" }),
      );
    }
    return new Response(JSON.stringify({}), { status: 404 });
  });
  globalThis.__TAURI__ = {
    core: {
      invoke: vi.fn(async (command, args) => {
        ipc.calls.push({ command, args });
        if (command === "daemon_agent_occupancy") return { occupancy: harness.occupancy };
        if (command === "daemon_agent_stop") {
          if (harness.stopOutcome === "error") throw new Error("agent.stop refused");
          return { stopped: true };
        }
        return {};
      }),
    },
  };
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
  for (const socket of wsInstances) socket.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.replaceChildren();
  clearAllCookies();
  delete globalThis.WebSocket;
  delete globalThis.fetch;
  delete globalThis.requestAnimationFrame;
  delete globalThis.ResizeObserver;
  delete globalThis.__TAURI__;
});

async function afterBoot() {
  await vi.waitFor(() => expect(wsInstances.at(-1)).toBeDefined(), { timeout: 2000 });
  return wsInstances.at(-1);
}

async function expectTabsMounted() {
  await vi.waitFor(
    () => {
      expect(document.querySelectorAll(".chat-tab-item").length).toBeGreaterThan(0);
    },
    { timeout: 3000 },
  );
}

test("closing an idle tab stops its exact runtime and drops the tab", async () => {
  await import("./app.js?tabs-desktop-close");
  const socket = await afterBoot();
  await expectTabsMounted();

  const tab = document.querySelector('.chat-tab-item[data-session-id="s2"]');
  const close = tab.querySelector(".chat-tab-close");
  expect(close).not.toBeNull();
  close.click();

  await vi.waitFor(() => {
    expect(ipc.calls.filter((call) => call.command === "daemon_agent_stop")).toHaveLength(1);
  });
  const stop = ipc.calls.find((call) => call.command === "daemon_agent_stop");
  expect(stop.args).toEqual({
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    requireIdle: true,
  });
  await vi.waitFor(() => {
    expect(document.querySelector('.chat-tab-item[data-session-id="s2"]')).toBeNull();
  });
  expect(ipc.calls.filter((call) => call.command === "daemon_agent_stop")).toHaveLength(1);
  // Only the closed tab went away and the neighbour became the active tab.
  expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(1);
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s1"]')?.classList.contains("active"),
  ).toBe(true);
  expect(socket.snapshotTargets().some((target) => target?.sessionId === "s1")).toBe(true);
});

test("closing a tab whose runtime is already gone stops nothing", async () => {
  harness.instances = [];
  harness.occupancy = [];
  await import("./app.js?tabs-desktop-close-dormant");
  await afterBoot();
  await expectTabsMounted();

  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab-close').click();

  await vi.waitFor(() => {
    expect(document.querySelector('.chat-tab-item[data-session-id="s2"]')).toBeNull();
  });
  expect(ipc.calls.filter((call) => call.command === "daemon_agent_stop")).toHaveLength(0);
});

test("a refused stop keeps the tab and reports it", async () => {
  harness.stopOutcome = "error";
  await import("./app.js?tabs-desktop-close-refused");
  await afterBoot();
  await expectTabsMounted();

  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab-close').click();

  await vi.waitFor(() => {
    expect(ipc.calls.filter((call) => call.command === "daemon_agent_stop")).toHaveLength(1);
  });
  // A stop that did not happen must never look like a closed tab.
  expect(document.querySelector('.chat-tab-item[data-session-id="s2"]')).not.toBeNull();
});

test("activating a tab keeps that tab's session name", async () => {
  await import("./app.js?tabs-desktop-names");
  await afterBoot();
  await expectTabsMounted();

  const label = (sessionId) =>
    document
      .querySelector(`.chat-tab-item[data-session-id="${sessionId}"] .chat-tab-label`)
      ?.textContent.trim();
  expect(label("s1")).toBe("First session");
  expect(label("s2")).toBe("Second session");

  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await vi.waitFor(() => {
    expect(
      document.querySelector('.chat-tab-item[data-session-id="s2"]')?.classList.contains("active"),
    ).toBe(true);
  });
  expect(label("s1")).toBe("First session");
  expect(label("s2")).toBe("Second session");

  // A→B→A: the returning activation must not lose either name.
  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await vi.waitFor(() => {
    expect(
      document.querySelector('.chat-tab-item[data-session-id="s1"]')?.classList.contains("active"),
    ).toBe(true);
  });
  expect(label("s1")).toBe("First session");
  expect(label("s2")).toBe("Second session");
});

test("the static empty state yields to the session the user opened", async () => {
  // A project with no open tab shows the static surface …
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  await import("./app.js?tabs-desktop-empty-open");
  await afterBoot();
  const empty = document.getElementById("tabs-empty-state");
  await vi.waitFor(() => expect(empty.hidden).toBe(false), { timeout: 3000 });
  expect(document.body.classList.contains("tabs-empty-project")).toBe(true);

  document.querySelector('#session-tab-bar [data-action="open"]').click();
  await vi.waitFor(
    () => expect(document.querySelectorAll(".tabs-open-title").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  [...document.querySelectorAll(".tabs-open-title")]
    .find((element) => element.textContent.includes("First session"))
    .click();

  // … and gets out of the way as soon as that tab exists: an empty state left
  // above the history is the field defect.
  await vi.waitFor(() => {
    expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(1);
    expect(empty.hidden).toBe(true);
    expect(document.body.classList.contains("tabs-empty-project")).toBe(false);
  });
});

test("closing the last tab returns to the static empty state", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: S1 }],
    activeSessionId: "s1",
  };
  harness.instances = [
    { sessionId: "s1", instanceId: "inst-current", sessionFile: S1, cwd: W1, streaming: false },
  ];
  harness.occupancy = [
    {
      workspaceId: W1_ID,
      sessionId: "s1",
      instanceId: "inst-current",
      sessionFile: S1,
      state: "Ready",
      closing: false,
    },
  ];
  await import("./app.js?tabs-desktop-close-last");
  const socket = await afterBoot();
  await expectTabsMounted();
  // The restore of the active tab must finish before the click, or its pending
  // adoption would re-add the tab this test just closed.
  await vi.waitFor(() =>
    expect(socket.snapshotTargets().some((target) => target?.sessionId === "s1")).toBe(true),
  );

  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab-close').click();

  const empty = document.getElementById("tabs-empty-state");
  await vi.waitFor(() => {
    expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(0);
    expect(empty.hidden).toBe(false);
    expect(document.body.classList.contains("tabs-empty-project")).toBe(true);
  });
  expect(ipc.calls.filter((call) => call.command === "daemon_agent_stop")).toHaveLength(1);
});

test("each project row reports that project's open tab count", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  // What the daemon stores: the CURRENT project (W1) and a project this window
  // is not looking at (W2). Both rows must read their own count.
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W1_ID}`]: {
      revision: 3,
      tabs: [
        { sessionId: "s1", sessionFile: S1 },
        { sessionId: "s2", sessionFile: S2 },
      ],
      activeSessionId: "s1",
    },
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 7,
      tabs: [{ sessionId: "other-1", sessionFile: "/sessions/w2-a.jsonl" }],
      activeSessionId: "other-1",
    },
  };
  await import("./app.js?tabs-desktop-project-counts");
  await afterBoot();
  await expectTabsMounted();

  const counts = () =>
    [...document.querySelectorAll(".workspace-count")].map((element) => element.textContent);
  await vi.waitFor(() => expect(counts()).toEqual(["2", "1"]), { timeout: 3000 });
});

// Dr. Lin 2026-11-30 state scheme, on the tab lights: running blue, finished
// but unseen green, final failure red, a request waiting for the user yellow,
// starting / idle no icon at all.
const dotState = (sessionId) =>
  document.querySelector(`.chat-tab-item[data-session-id="${sessionId}"] .chat-tab-status`)?.dataset
    .state;
const idle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

test("a retry gap never reads as finished, and the settle marks it unseen", async () => {
  await import("./app.js?tabs-desktop-retry-gap");
  const socket = await afterBoot();
  await expectTabsMounted();
  // s1 is the active tab, so its runtime is the foreground one; drive s2. A tab
  // whose runtime nobody has looked up yet carries no light at all.
  expect(dotState("s1") ?? "none").toBe("none");

  socket.event(S2_TARGET, { type: "agent_start" });
  await vi.waitFor(() => expect(dotState("s2")).toBe("working"));

  // Pi will retry: the low-level run ended but the session did not finish.
  socket.event(S2_TARGET, { type: "agent_end", messages: [], willRetry: true });
  await idle();
  expect(dotState("s2")).toBe("working");

  // agent_settled is the authoritative end: now it is finished and unseen.
  socket.event(S2_TARGET, { type: "agent_settled", aborted: false });
  await vi.waitFor(() => expect(dotState("s2")).toBe("unread"));

  // Opening the tab is reading it: the finished light goes away.
  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await vi.waitFor(() => expect(dotState("s2")).not.toBe("unread"), { timeout: 3000 });
});

test("a run that finally fails shows red, and a user abort does not", async () => {
  await import("./app.js?tabs-desktop-failure");
  const socket = await afterBoot();
  await expectTabsMounted();

  socket.event(S2_TARGET, { type: "agent_start" });
  await vi.waitFor(() => expect(dotState("s2")).toBe("working"));
  socket.event(S2_TARGET, {
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "provider exploded" },
  });
  // An error mid-run is not yet a failure: pi may auto-retry the same model.
  await idle();
  expect(dotState("s2")).toBe("working");
  socket.event(S2_TARGET, { type: "agent_settled", aborted: false });
  await vi.waitFor(() => expect(dotState("s2")).toBe("failed"));

  // The user's own interrupt ends a run, it does not fail one.
  socket.event(S2_TARGET, { type: "agent_start" });
  await vi.waitFor(() => expect(dotState("s2")).toBe("working"));
  socket.event(S2_TARGET, { type: "agent_settled", aborted: true });
  await vi.waitFor(() => expect(dotState("s2")).toBe("unread"));
});

test("a background request for the user is yellow until the tab is opened", async () => {
  await import("./app.js?tabs-desktop-waiting");
  const socket = await afterBoot();
  await expectTabsMounted();

  socket.event(S2_TARGET, { type: "agent_start" });
  await vi.waitFor(() => expect(dotState("s2")).toBe("working"));
  socket.event(S2_TARGET, {
    type: "extension_ui_request",
    method: "confirm",
    id: "req-1",
    title: "Allow this command?",
  });
  await vi.waitFor(() => expect(dotState("s2")).toBe("waiting"));

  // Opening the tab is the same act as reading it: the light clears.
  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await vi.waitFor(() => expect(dotState("s2")).not.toBe("waiting"), { timeout: 3000 });
});
