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
  targetCwd: W1,
  projectDocs: {},
  // The Git status answer the host pushes for the probed workspace (null = not
  // a repository / never probed).
  gitStatus: null,
  failWorkspaceList: 0,
  // A host that cannot answer the live-runtime list: the tab state is UNKNOWN,
  // never "nothing runs".
  failRuntimeInstances: false,
  // How long the host takes to answer a status probe, and whether that answer
  // still carries the previous workspace generation.
  gitDelayMs: 0,
  gitGenerationOffset: 0,
  // A host that cannot answer the per-project tab-count listing.
  failPreferenceList: false,
  // Runtimes that only exist AFTER an open commits: a session nobody has opened
  // has no runtime row in the live list yet.
  instancesOnCommit: [],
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
          if (harness.failWorkspaceList > 0) {
            harness.failWorkspaceList -= 1;
            this.reply({
              type: "host_response",
              requestId: envelope.requestId,
              ok: false,
              error: "registry read failed",
            });
            return;
          }
          respond({ workspaces: harness.workspaces, removed: [] });
          return;
        case "preference.list": {
          if (harness.failPreferenceList) {
            this.reply({
              type: "host_response",
              requestId: envelope.requestId,
              ok: false,
              error: "preference list unavailable",
            });
            return;
          }
          const prefix = envelope.args?.prefix ?? "";
          const preferences = {};
          for (const [key, value] of Object.entries(harness.projectDocs)) {
            if (key.startsWith(prefix)) preferences[key] = value;
          }
          respond({ preferences });
          return;
        }
        case "runtime_instances":
          if (harness.failRuntimeInstances) {
            this.reply({
              type: "host_response",
              requestId: envelope.requestId,
              ok: false,
              error: "runtime list unavailable",
            });
            return;
          }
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
            // A project's own document, exactly as the daemon stores it.
            respond({ value: harness.projectDocs[String(envelope.args.key)] ?? harness.tabsDoc });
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
          // A second project's session lives in W2: the prepare answer names the
          // workspace it really belongs to, as the host does.
          const secondProject = envelope.args?.sessionPath === "/sessions/w2-b1.jsonl";
          const sessionId = secondProject ? "b1" : envelope.args?.sessionPath === S2 ? "s2" : "s1";
          const workspaceId = secondProject ? W2_ID : W1_ID;
          respond({
            classification: "cross",
            transitionGeneration: 200,
            targetOrigin: `${globalThis.location.origin}/workspaces/${workspaceId}/sessions/${sessionId}`,
            targetWorkspaceId: workspaceId,
            targetSessionId: sessionId,
            targetInstanceId: `inst-${sessionId}`,
            targetCwd: secondProject ? W2 : harness.targetCwd,
          });
          return;
        }
        case "workspace_transition_commit": {
          respond({ workspaceGeneration: 9 });
          if (harness.instancesOnCommit.length > 0) {
            harness.instances = [...harness.instances, ...harness.instancesOnCommit];
            harness.instancesOnCommit = [];
          }
          return;
        }
        case "git_status":
          if (!harness.gitStatus) {
            this.reply({
              type: "git_command_failed",
              requestId: envelope.requestId,
              workspaceGeneration: envelope.workspaceGeneration,
              error: "not a git repository",
            });
            return;
          }
          // The host pushes the status as its own frame; it is not correlated
          // with a host_response.
          {
            const answer = {
              type: "git_status",
              workspaceGeneration: envelope.workspaceGeneration + harness.gitGenerationOffset,
              snapshot: {
                snapshotId: "snap-1",
                branch: harness.gitStatus.branch,
                counts: {
                  staged: 0,
                  changes: harness.gitStatus.changes,
                  untracked: 0,
                  conflicted: 0,
                },
                entries: [],
              },
            };
            if (harness.gitDelayMs > 0) setTimeout(() => this.reply(answer), harness.gitDelayMs);
            else this.reply(answer);
          }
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
  harness.failWorkspaceList = 0;
  harness.failRuntimeInstances = false;
  harness.gitDelayMs = 0;
  harness.gitGenerationOffset = 0;
  harness.failPreferenceList = false;
  harness.instancesOnCommit = [];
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
        JSON.stringify({
          workspaceId: W1_ID,
          sessionId: "s1",
          instanceId: "inst-current",
          // The real bootstrap answers with the owner's workspace generation;
          // without it the Git command gate stays closed and no status is sent.
          workspaceGeneration: 9,
        }),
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

// Dr. Lin field report 2026-11-30: a session opened and activated from history
// (and the project restored on launch) showed no ring at all, because the live
// runtime list had not been read on that path yet. The ring of the tab the user
// is looking at must appear; a runtime list that could not be read stays
// UNKNOWN and must never be painted as idle.
const idleRing = (sessionId) =>
  document.querySelector(`.chat-tab-item[data-session-id="${sessionId}"] .chat-tab`)
    ? dotState(sessionId)
    : null;

test("opening a history session activates it with its idle ring", async () => {
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  await import("./app.js?tabs-desktop-history-idle");
  await afterBoot();
  const empty = document.getElementById("tabs-empty-state");
  await vi.waitFor(() => expect(empty.hidden).toBe(false), { timeout: 3000 });

  document.querySelector('#session-tab-bar [data-action="open"]').click();
  await vi.waitFor(
    () => expect(document.querySelectorAll(".tabs-open-title").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  [...document.querySelectorAll(".tabs-open-title")]
    .find((element) => element.textContent.includes("Second session"))
    .click();

  await vi.waitFor(() => expect(idleRing("s2")).toBe("idle"), { timeout: 3000 });
  // Only the tab the user is looking at carries the ring.
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s2"]').classList.contains("active"),
  ).toBe(true);
});
// Cold open: the session the user picks from history is not running yet, so the
// live list read BEFORE the open cannot contain it. A read placed there finds
// nothing and the tab keeps no ring; only a read after the open sees the
// runtime the open just started.
test("opening a cold history session rings idle once its runtime exists", async () => {
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  harness.instances = harness.instances.filter((instance) => instance.sessionId !== "s2");
  // The runtime the open spawns, exactly as the host then reports it.
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-s2",
      sessionFile: S2,
      cwd: W1,
      streaming: false,
    },
  ];
  await import("./app.js?tabs-desktop-cold-history-idle");
  await afterBoot();
  const empty = document.getElementById("tabs-empty-state");
  await vi.waitFor(() => expect(empty.hidden).toBe(false), { timeout: 3000 });

  document.querySelector('#session-tab-bar [data-action="open"]').click();
  await vi.waitFor(
    () => expect(document.querySelectorAll(".tabs-open-title").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  [...document.querySelectorAll(".tabs-open-title")]
    .find((element) => element.textContent.includes("Second session"))
    .click();

  await vi.waitFor(() => expect(idleRing("s2")).toBe("idle"), { timeout: 3000 });
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s2"]').classList.contains("active"),
  ).toBe(true);
});

test("entering another project shows its restored tab's idle ring", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 2,
      tabs: [{ sessionId: "b1", sessionFile: "/sessions/w2-b1.jsonl" }],
      activeSessionId: "b1",
    },
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: "/sessions/w2-b1.jsonl", cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.instances = [
    ...harness.instances,
    {
      workspaceId: W2_ID,
      sessionId: "b1",
      instanceId: "inst-b1",
      sessionFile: "/sessions/w2-b1.jsonl",
      cwd: W2,
      streaming: false,
    },
  ];
  await import("./app.js?tabs-desktop-project-ring");
  await afterBoot();
  await expectTabsMounted();

  const w2Header = () =>
    [...document.querySelectorAll(".workspace-header")].find((header) =>
      header.parentElement.dataset.workspaceId.includes(W2_ID),
    );
  w2Header().click();
  await vi.waitFor(() => expect(idleRing("b1")).toBe("idle"), { timeout: 3000 });
  expect([...document.querySelectorAll(".chat-tab-item")].map((n) => n.dataset.sessionId)).toEqual([
    "b1",
  ]);
  expect([...document.querySelectorAll(".chat-tab-item")].map((n) => n.dataset.sessionId)).toEqual([
    "b1",
  ]);
});

// The same cold case one step later: a restored tab nobody has opened yet has
// no runtime either, and selecting it is what starts one.
test("selecting a restored tab that is not running rings idle once it starts", async () => {
  harness.instances = harness.instances.filter((instance) => instance.sessionId !== "s2");
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-s2",
      sessionFile: S2,
      cwd: W1,
      streaming: false,
    },
  ];
  await import("./app.js?tabs-desktop-cold-restored-tab-idle");
  await afterBoot();
  await expectTabsMounted();
  expect(idleRing("s2")).toBe("none");

  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();

  await vi.waitFor(() => expect(idleRing("s2")).toBe("idle"), { timeout: 3000 });
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s2"]').classList.contains("active"),
  ).toBe(true);
});

test("a runtime list that cannot be read never paints an idle ring", async () => {
  harness.failRuntimeInstances = true;
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  await import("./app.js?tabs-desktop-idle-unknown");
  await afterBoot();
  const empty = document.getElementById("tabs-empty-state");
  await vi.waitFor(() => expect(empty.hidden).toBe(false), { timeout: 3000 });

  document.querySelector('#session-tab-bar [data-action="open"]').click();
  await vi.waitFor(
    () => expect(document.querySelectorAll(".tabs-open-title").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  [...document.querySelectorAll(".tabs-open-title")]
    .find((element) => element.textContent.includes("First session"))
    .click();

  await vi.waitFor(() => expect(idleRing("s1")).not.toBe(null), { timeout: 3000 });
  expect(idleRing("s1")).not.toBe("idle");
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
  // s1 is the active tab and its runtime is live and idle: it carries the still
  // ring of the tab the user is looking at. s2 has not been looked up yet.
  expect(dotState("s1")).toBe("idle");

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

// Field defect (Dr. Lin 2026-11-30): clicking the sidebar refresh button made
// Dr. Lin 2026-12-01: the project row shows no Git information, in either
// interface. Refreshing it on every project switch cost more than the line was
// worth. The Git PANEL keeps its own probe and is not touched here.
test("the project row carries no Git information", async () => {
  harness.gitStatus = { branch: "main", changes: 1 };
  await import("./app.js?tabs-desktop-no-sidebar-git");
  const socket = await afterBoot();
  await expectTabsMounted();

  // The Git panel's probe did answer: the toolbar branch pill has the branch.
  await vi.waitFor(
    () =>
      expect(document.getElementById("git-branch-indicator").classList.contains("hidden")).toBe(
        false,
      ),
    { timeout: 3000 },
  );
  expect(socket.frames("git_status").length).toBeGreaterThan(0);
  // … and none of it reached the sidebar row.
  expect(document.querySelector(".workspace-git")).toBeNull();
  const row = document.querySelector(".workspace-group");
  expect(row.textContent).not.toContain("main");
});

// A sidebar data refresh is not a repository read: the row it redraws has no
// Git state to refresh.
test("refreshing the sidebar asks the host for no Git status", async () => {
  harness.gitStatus = { branch: "main", changes: 1 };
  await import("./app.js?tabs-desktop-refresh-no-git");
  const socket = await afterBoot();
  await expectTabsMounted();
  await vi.waitFor(() => expect(socket.frames("git_status").length).toBeGreaterThan(0), {
    timeout: 3000,
  });
  const probed = socket.frames("git_status").length;

  document.getElementById("refresh-sessions-btn").click();
  const button = document.getElementById("refresh-sessions-btn");
  await vi.waitFor(() => expect(button.disabled).toBe(false), { timeout: 3000 });
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(socket.frames("git_status").length).toBe(probed);
});

// The probe that stays: entering a project is a workspace switch, and the Git
// panel's view of that workspace is what the host answer feeds.
test("entering another project keeps exactly one Git probe for the panel", async () => {
  harness.gitStatus = { branch: "main", changes: 1 };
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 2,
      tabs: [{ sessionId: "b1", sessionFile: "/sessions/w2-b1.jsonl" }],
      activeSessionId: "b1",
    },
  };
  await import("./app.js?tabs-desktop-switch-one-git-probe");
  const socket = await afterBoot();
  await expectTabsMounted();
  await vi.waitFor(() => expect(socket.frames("git_status").length).toBeGreaterThan(0), {
    timeout: 3000,
  });
  const probed = socket.frames("git_status").length;

  [...document.querySelectorAll(".workspace-header")]
    .find((header) => header.parentElement.dataset.workspaceId.includes(W2_ID))
    .click();

  await vi.waitFor(() => expect(socket.frames("git_status").length).toBe(probed + 1), {
    timeout: 3000,
  });
  expect(document.querySelector(".workspace-git")).toBeNull();
});

// A refresh is the sidebar's data reload. A FAILED registry read is not a host
// without a registry: downgrading the rows to live-only rows dropped the
// project's id and its tab count (proved by the count going to 0 on this path).
test("a failed registry read during a refresh keeps the project row and its count", async () => {
  await import("./app.js?tabs-desktop-refresh-registry-fail");
  await afterBoot();
  await expectTabsMounted();
  const countText = () => document.querySelector(".workspace-count")?.textContent ?? null;
  await vi.waitFor(() => expect(countText()).toBe("2"), { timeout: 3000 });

  harness.failWorkspaceList = 1;
  document.getElementById("refresh-sessions-btn").click();
  const button = document.getElementById("refresh-sessions-btn");
  await vi.waitFor(() => expect(button.disabled).toBe(false), { timeout: 3000 });
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(document.querySelectorAll(".workspace-header")).toHaveLength(1);
  expect(countText()).toBe("2");
});

// A project can be closed from another window (Dr. Lin 2026-11-30: the close
// covers every window's sessions of that project). A window whose project is
// gone must leave it — the tab projection is dropped and the chat surface
// cleared before the page returns to landing. The host's own registry answer
// decides, never a guess. (The landing navigation itself is a page navigation
// that jsdom refuses, so it is only observable in a real WebView.)
test("a project closed elsewhere makes this window leave the project", async () => {
  await import("./app.js?tabs-desktop-project-closed");
  const socket = await afterBoot();
  await expectTabsMounted();
  // The other window's close already cleared the row on the host.
  harness.workspaces = [];
  socket.reply({ type: "registry_changed", reason: "removed" });
  await vi.waitFor(
    () => {
      expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(0);
      expect(document.body.classList.contains("tabs-empty-project")).toBe(true);
    },
    { timeout: 3000 },
  );
});

// Dr. Lin field report 2026-11-30: closing project A emptied project B's tab
// count. The close is now named on the wire, so a window that is not inside the
// closed project drops that one row and leaves every other row (node, count,
// fold state) alone.
test("closing another project leaves this window's project and count untouched", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 4,
      tabs: [
        { sessionId: "b1", sessionFile: "/sessions/w2-b1.jsonl" },
        { sessionId: "b2", sessionFile: "/sessions/w2-b2.jsonl" },
        { sessionId: "b3", sessionFile: "/sessions/w2-b3.jsonl" },
        { sessionId: "b4", sessionFile: "/sessions/w2-b4.jsonl" },
      ],
      activeSessionId: "b1",
    },
  };
  await import("./app.js?tabs-desktop-close-other");
  const socket = await afterBoot();
  await expectTabsMounted();

  const counts = () =>
    [...document.querySelectorAll(".workspace-count")].map((element) => element.textContent);
  await vi.waitFor(() => expect(counts()).toEqual(["2", "4"]), { timeout: 3000 });
  const rowBefore = document.querySelectorAll(".workspace-group")[0];
  const listCalls = socket.frames("workspace.list").length;

  socket.reply({ type: "registry_changed", reason: "removed", workspaceId: W2_ID });
  await vi.waitFor(() => expect(document.querySelectorAll(".workspace-group")).toHaveLength(1), {
    timeout: 3000,
  });

  // This window's project keeps its row (same node), its count and its tabs.
  expect(document.querySelectorAll(".workspace-group")[0]).toBe(rowBefore);
  expect(counts()).toEqual(["2"]);
  expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(2);
  // The close removes a row; it does not reload the registry.
  expect(socket.frames("workspace.list").length).toBe(listCalls);
});

test("a failed tab-count read never turns another project's count into 0", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 4,
      tabs: [
        { sessionId: "b1", sessionFile: "/sessions/w2-b1.jsonl" },
        { sessionId: "b2", sessionFile: "/sessions/w2-b2.jsonl" },
        { sessionId: "b3", sessionFile: "/sessions/w2-b3.jsonl" },
        { sessionId: "b4", sessionFile: "/sessions/w2-b4.jsonl" },
      ],
      activeSessionId: "b1",
    },
  };
  await import("./app.js?tabs-desktop-count-read-fail");
  await afterBoot();
  await expectTabsMounted();
  const counts = () =>
    [...document.querySelectorAll(".workspace-count")].map((element) => element.textContent);
  await vi.waitFor(() => expect(counts()).toEqual(["2", "4"]), { timeout: 3000 });

  // The count listing fails; the row the user is not in must keep the number it
  // was already showing instead of dropping to 0.
  harness.failPreferenceList = true;
  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(counts()).toEqual(["2", "4"]);
});

test("a named close of this window's own project still sends it back to landing", async () => {
  await import("./app.js?tabs-desktop-close-own");
  const socket = await afterBoot();
  await expectTabsMounted();
  harness.workspaces = [];
  socket.reply({ type: "registry_changed", reason: "removed", workspaceId: W1_ID });
  await vi.waitFor(
    () => {
      expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(0);
      expect(document.body.classList.contains("tabs-empty-project")).toBe(true);
    },
    { timeout: 3000 },
  );
});

test("a registry change that still lists the project keeps the window in place", async () => {
  await import("./app.js?tabs-desktop-project-still-listed");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply({ type: "registry_changed", reason: "added" });
  await vi.waitFor(() =>
    expect(
      socket.sent.filter((frame) => frame.operation === "workspace.list").length,
    ).toBeGreaterThan(1),
  );
  // Same project, still listed: the window keeps its tabs and its surface.
  expect(document.querySelectorAll(".chat-tab-item").length).toBeGreaterThan(0);
  expect(document.body.classList.contains("tabs-empty-project")).toBe(false);
});
