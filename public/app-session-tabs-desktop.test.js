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
  // A registry read a test can hold open, to prove a late answer cannot take
  // over a project the user already switched to.
  workspaceListGate: null,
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
  // Recorded session paths the host cannot prepare (file deleted/renamed away).
  failPreparePaths: [],
  // Empty-project bindings the host refuses, by target cwd (prepare failed).
  failBindPaths: [],
  // Adding a project through the toolbar picker: what the host picks and what
  // the registry returns for it.
  pickPath: null,
  addedWorkspace: null,
  // Per-session snapshot facts (a session nobody opened yet has no default).
  sessionFilesById: {},
  snapshotMessages: {},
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
            sessionFile:
              harness.sessionFilesById[sessionId] ??
              (envelope.target?.sessionId === "s2" ? S2 : S1),
            isStreaming: false,
            sessionId,
            model: { provider: "anthropic", id: "claude-test" },
          },
          messages: harness.snapshotMessages[sessionId] ?? [],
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
          if (harness.workspaceListGate) {
            harness.workspaceListGate.then(() =>
              respond({ workspaces: harness.workspaces, removed: [] }),
            );
          } else {
            respond({ workspaces: harness.workspaces, removed: [] });
          }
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
          if (envelope.args?.bindOnly) {
            // Empty-project entry: a Registered binding owns a workspace-only
            // route and no runtime, exactly as the host answers it.
            if (harness.failBindPaths.includes(envelope.args?.targetCwd)) {
              this.reply({
                type: "host_response",
                requestId: envelope.requestId,
                ok: false,
                error: "workspace binding refused",
              });
              return;
            }
            const added = harness.addedWorkspace;
            // The bound project is the one the target cwd names, so a fixture
            // with several projects gets its own route back.
            const target = (harness.workspaces || []).find(
              (row) => (row.canonicalPath || row.path) === envelope.args?.targetCwd,
            );
            const workspaceId = added?.workspaceId ?? target?.workspaceId ?? W1_ID;
            respond({
              classification: "cross",
              transitionGeneration: 210,
              targetOrigin: `${globalThis.location.origin}/workspaces/${workspaceId}`,
              targetWorkspaceId: workspaceId,
              targetSessionId: null,
              targetCwd: envelope.args?.targetCwd ?? "",
            });
            return;
          }
          if (harness.failPreparePaths.includes(envelope.args?.sessionPath)) {
            // The recorded file is gone: the host cannot prepare that session.
            this.reply({
              type: "host_response",
              requestId: envelope.requestId,
              ok: false,
              error: "session file not found",
            });
            return;
          }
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
        case "pick_folder":
          respond(harness.pickPath);
          return;
        case "workspace.add":
          respond({ added: true, workspace: harness.addedWorkspace });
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
  harness.failPreparePaths = [];
  harness.failBindPaths = [];
  harness.workspaceListGate = null;
  harness.pickPath = null;
  harness.addedWorkspace = null;
  harness.sessionFilesById = {};
  harness.snapshotMessages = {};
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
      // Titles ride along as a display cache (Dr. Lin 2026-12-02): no history
      // read on entry, so this is what a restored tab is labelled with.
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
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
  // The title the user picked is what a later restore has to show: entry reads
  // no history, so the pick must be the label that gets stored.
  expect(document.querySelector(".chat-tab-item .chat-tab-label").textContent).toBe(
    "First session",
  );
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

// Dr. Lin 2026-12-02: switching projects used to reconcile the recorded set by
// listing the whole project history. Entry now reads the recorded ids/paths and
// nothing else, and the label comes from the record.
test("switching projects never reads the project's session history", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 2,
      tabs: [
        { sessionId: "b1", sessionFile: "/sessions/w2-b1.jsonl", title: "Beta session" },
        { sessionId: "b2", sessionFile: "/sessions/w2-b2.jsonl" },
      ],
      activeSessionId: "b1",
    },
  };
  // Nothing to list: the switch must not ask. The restored active tab needs its
  // live runtime, exactly as the host reports it.
  harness.sessionsByWorkspace[W2_ID] = [];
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
  await import("./app.js?tabs-desktop-switch-reads-record");
  const socket = await afterBoot();
  await expectTabsMounted();

  const w2Header = () =>
    [...document.querySelectorAll(".workspace-header")].find((header) =>
      header.parentElement.dataset.workspaceId.includes(W2_ID),
    );
  w2Header().click();
  await vi.waitFor(
    () =>
      expect(
        [...document.querySelectorAll(".chat-tab-item")].map((node) => node.dataset.sessionId),
      ).toEqual(["b1", "b2"]),
    { timeout: 3000 },
  );

  expect(socket.frames("workspace_sessions")).toEqual([]);
  expect(socket.frames("session_files_status")).toEqual([]);
  // The switch cost is the recorded document: one preference read.
  const docReads = socket
    .frames("preference.get")
    .filter((frame) => frame.args?.key === `ui.sessionTabs.project.${W2_ID}`);
  expect(docReads).toHaveLength(1);
  const label = (sessionId) =>
    document.querySelector(`.chat-tab-item[data-session-id="${sessionId}"] .chat-tab-label`)
      .textContent;
  expect(label("b1")).toBe("Beta session");
  // A record without a title stays unnamed instead of borrowing another one.
  expect(label("b2")).toBe("Untitled session");
});

test("a restored tab whose file is gone is kept until the user closes it", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [{ sessionId: "ghost", sessionFile: "/sessions/ghost.jsonl" }],
    activeSessionId: "ghost",
  };
  harness.instances = [];
  harness.occupancy = [];
  harness.failPreparePaths = ["/sessions/ghost.jsonl"];
  await import("./app.js?tabs-desktop-missing-file");
  const socket = await afterBoot();
  await expectTabsMounted();

  // The restore failure is visible, and the record is left exactly as stored:
  // nothing is dropped, nothing is written back.
  await vi.waitFor(
    () =>
      expect(document.querySelector(".error-message")?.textContent ?? "").toContain(
        "Failed to switch session",
      ),
    { timeout: 3000 },
  );
  expect(document.querySelector('.chat-tab-item[data-session-id="ghost"]')).not.toBeNull();
  expect(socket.frames("session_tabs_put")).toEqual([]);

  // Only the user's close removes it.
  document.querySelector('.chat-tab-item[data-session-id="ghost"] .chat-tab-close').click();
  await vi.waitFor(
    () => expect(document.querySelector('.chat-tab-item[data-session-id="ghost"]')).toBeNull(),
    { timeout: 3000 },
  );
  const puts = socket.frames("session_tabs_put");
  expect(puts).toHaveLength(1);
  expect(puts[0].args.tabs).toEqual([]);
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

test("closing this window's project with no project left sends it back to landing", async () => {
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

// ── P7b: the neighbour takes over when this window's project closes ────────
const W3_ID = "w3-uuid";
const W3 = "/w3";
const W4_ID = "w4-uuid";
const W4 = "/w4";
const W2_B1 = "/sessions/w2-b1.jsonl";

function registryRow(workspaceId, path, name) {
  return { workspaceId, canonicalPath: path, displayName: name, pinned: false };
}

/** Record landing navigations without losing the live location fields. */
function trackLandingNavigation() {
  const real = window.location;
  const calls = [];
  const wrapper = {
    get href() {
      return real.href;
    },
    get origin() {
      return real.origin;
    },
    get protocol() {
      return real.protocol;
    },
    get host() {
      return real.host;
    },
    get pathname() {
      return real.pathname;
    },
    get search() {
      return real.search;
    },
    get hash() {
      return real.hash;
    },
    assign: (url) => calls.push(String(url)),
    replace: (url) => real.replace(url),
    reload: () => real.reload(),
    toString: () => real.toString(),
  };
  Object.defineProperty(window, "location", { configurable: true, value: wrapper });
  return calls;
}

/** A project nobody opened: the host answers its set as empty, not as W1's. */
function emptyProjectDoc() {
  return { revision: 1, tabs: [], activeSessionId: null };
}

const tabIds = () =>
  [...document.querySelectorAll(".chat-tab-item")].map((item) => item.dataset.sessionId);

/** Close a project through the sidebar's own menu path, accepting its confirm. */
async function closeProjectFromSidebar(workspaceId) {
  const row = globalThis.__picotSidebar
    .projects()
    .find((item) => String(item.workspaceId).includes(workspaceId));
  const closing = globalThis.__picotSidebar.closeProject(row);
  await vi.waitFor(() => expect(document.querySelector(".sidebar-confirm-yes")).not.toBeNull(), {
    timeout: 3000,
  });
  document.querySelector(".sidebar-confirm-yes").click();
  await closing;
}

test("closing this window's project opens the next project in the sidebar order", async () => {
  harness.workspaces = [
    registryRow(W1_ID, W1, "w1"),
    registryRow(W2_ID, W2, "w2"),
    registryRow(W3_ID, W3, "w3"),
  ];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 2,
    tabs: [{ sessionId: "b1", sessionFile: W2_B1 }],
    activeSessionId: "b1",
  };
  harness.instances = [
    ...harness.instances,
    {
      workspaceId: W2_ID,
      sessionId: "b1",
      instanceId: "inst-b1",
      sessionFile: W2_B1,
      cwd: W2,
      streaming: false,
    },
  ];
  await import("./app.js?tabs-desktop-close-own-next");
  const socket = await afterBoot();
  await expectTabsMounted();

  // The host's registry no longer lists the closed project.
  harness.workspaces = [registryRow(W2_ID, W2, "w2"), registryRow(W3_ID, W3, "w3")];
  await closeProjectFromSidebar(W1_ID);

  // The NEXT project (`w2`, not the first registered row and not `w3`) takes
  // over, with its own tabs and its active session restored.
  await vi.waitFor(() => expect(tabIds()).toEqual(["b1"]), { timeout: 3000 });
  expect(
    socket.frames("workspace_target_prepare").map((frame) => frame.args?.sessionPath),
  ).toContain(W2_B1);
  expect(
    document
      .querySelector(`.workspace-group[data-workspace-id="ws:${W2_ID}"]`)
      ?.classList.contains("tabs-current"),
  ).toBe(true);
  expect(document.body.classList.contains("tabs-empty-project")).toBe(false);
});

test("with no project after it, the previous project takes over", async () => {
  harness.workspaces = [registryRow(W2_ID, W2, "w2"), registryRow(W1_ID, W1, "w1")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  await import("./app.js?tabs-desktop-close-own-previous");
  await afterBoot();
  await expectTabsMounted();

  harness.workspaces = [registryRow(W2_ID, W2, "w2")];
  await closeProjectFromSidebar(W1_ID);

  // The closed project was the last row: the previous one is entered empty.
  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}`), {
    timeout: 3000,
  });
  expect(document.body.classList.contains("tabs-empty-project")).toBe(true);
  expect(tabIds()).toEqual([]);
});

test("closing another project from this window keeps the current project", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  await import("./app.js?tabs-desktop-close-other-keeps-current");
  const socket = await afterBoot();
  await expectTabsMounted();
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  harness.workspaces = [registryRow(W1_ID, W1, "w1")];
  await closeProjectFromSidebar(W2_ID);
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Not this window's project: no switch, no restart, same tabs.
  expect(tabIds()).toEqual(["s1", "s2"]);
  expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s1`);
  expect(socket.frames("workspace_target_prepare").length).toBe(preparesBefore);
});

test("a failed registry read during the close leaves the window where it is", async () => {
  await import("./app.js?tabs-desktop-close-own-read-fail");
  const socket = await afterBoot();
  await expectTabsMounted();

  // The host says the project is gone, but the registry cannot be read back: an
  // unreadable registry is no proof of where to go, so nothing is dropped.
  harness.workspaces = [];
  harness.failWorkspaceList = 1;
  socket.reply({ type: "registry_changed", reason: "removed", workspaceId: W1_ID });
  await new Promise((resolve) => setTimeout(resolve, 200));

  expect(tabIds()).toEqual(["s1", "s2"]);
  expect(document.body.classList.contains("tabs-empty-project")).toBe(false);
});

test("a close answer that lands after the user switched projects is dropped", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 2,
    tabs: [{ sessionId: "b1", sessionFile: W2_B1 }],
    activeSessionId: "b1",
  };
  harness.instances = [
    ...harness.instances,
    {
      workspaceId: W2_ID,
      sessionId: "b1",
      instanceId: "inst-b1",
      sessionFile: W2_B1,
      cwd: W2,
      streaming: false,
    },
  ];
  await import("./app.js?tabs-desktop-close-own-race");
  const socket = await afterBoot();
  await expectTabsMounted();

  let release = () => {};
  harness.workspaceListGate = new Promise((resolve) => {
    release = resolve;
  });
  harness.workspaces = [registryRow(W2_ID, W2, "w2")];
  socket.reply({ type: "registry_changed", reason: "removed", workspaceId: W1_ID });
  await new Promise((resolve) => setTimeout(resolve, 50));

  // The user picks the other project while the close's registry read is still
  // in flight; its late answer must not take the window over.
  [...document.querySelectorAll(".workspace-header")]
    .find((header) => header.parentElement.dataset.workspaceId.includes(W2_ID))
    .click();
  await vi.waitFor(() => expect(tabIds()).toEqual(["b1"]), { timeout: 3000 });
  release();
  await new Promise((resolve) => setTimeout(resolve, 200));

  expect(tabIds()).toEqual(["b1"]);
  expect(
    document
      .querySelector(`.workspace-group[data-workspace-id="ws:${W2_ID}"]`)
      ?.classList.contains("tabs-current"),
  ).toBe(true);
});

// P7b, the gap a review found: the immediate neighbour can be gone too (closed
// from another window in the same breath). The scan continues DOWN the
// pre-close order for the first project the registry still lists, and only
// when nothing below survives does it look UP. Landing is reserved for an
// empty registry, not for "the neighbour disappeared".
test("a vanished neighbour hands the window to the next surviving project below", async () => {
  harness.workspaces = [
    registryRow(W1_ID, W1, "w1"),
    registryRow(W2_ID, W2, "w2"),
    registryRow(W3_ID, W3, "w3"),
  ];
  harness.projectDocs[`ui.sessionTabs.project.${W3_ID}`] = emptyProjectDoc();
  await import("./app.js?tabs-desktop-close-neighbour-gone-below");
  await afterBoot();
  await expectTabsMounted();

  // A and B are both gone by the time the registry answers; C survives.
  harness.workspaces = [registryRow(W3_ID, W3, "w3")];
  await closeProjectFromSidebar(W1_ID);
  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W3_ID}`), {
    timeout: 3000,
  });
  expect(document.body.classList.contains("tabs-empty-project")).toBe(true);
  expect(tabIds()).toEqual([]);
});

test("with nothing below, a vanished neighbour hands it to the next survivor above", async () => {
  // Order: C, B, A(current). A closes and B is gone too: C is above A but is the
  // only survivor, so the scan must climb past B.
  harness.workspaces = [
    registryRow(W3_ID, W3, "w3"),
    registryRow(W2_ID, W2, "w2"),
    registryRow(W1_ID, W1, "w1"),
  ];
  harness.projectDocs[`ui.sessionTabs.project.${W3_ID}`] = emptyProjectDoc();
  await import("./app.js?tabs-desktop-close-neighbour-gone-above");
  await afterBoot();
  await expectTabsMounted();

  harness.workspaces = [registryRow(W3_ID, W3, "w3")];
  await closeProjectFromSidebar(W1_ID);

  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W3_ID}`), {
    timeout: 3000,
  });
  expect(document.body.classList.contains("tabs-empty-project")).toBe(true);
});

test("a survivor only the newest registry knows about is taken instead of landing", async () => {
  // This window only ever showed A, so its captured order names no successor;
  // the registry (another window added D) still has a project to show.
  harness.workspaces = [registryRow(W1_ID, W1, "w1")];
  harness.projectDocs[`ui.sessionTabs.project.${W4_ID}`] = emptyProjectDoc();
  await import("./app.js?tabs-desktop-close-survivor-only-in-registry");
  await afterBoot();
  await expectTabsMounted();

  harness.workspaces = [registryRow(W4_ID, W4, "w4")];
  await closeProjectFromSidebar(W1_ID);

  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W4_ID}`), {
    timeout: 3000,
  });
});

// The other half of the same rule: a binding the host refuses must never be
// painted as an entered project. The window keeps the surface it had and shows
// the failure instead of an empty chat that belongs to nobody.
// §6.1: a failed switch keeps the source. A refused binding must not clear the
// project the window was already showing, and must not navigate away from it.
test("a refused binding keeps the project the window was already showing", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = emptyProjectDoc();
  await import("./app.js?tabs-desktop-bind-refused");
  await afterBoot();
  await expectTabsMounted();
  const landed = trackLandingNavigation();
  harness.failBindPaths = [W2];

  [...document.querySelectorAll(".workspace-header")]
    .find((header) => header.parentElement.dataset.workspaceId.includes(W2_ID))
    .click();
  await vi.waitFor(
    () =>
      expect(document.querySelector(".error-message")?.textContent ?? "").toContain(
        "Failed to switch session",
      ),
    { timeout: 3000 },
  );

  // The source project is untouched: same tabs, same active tab, no empty
  // project surface, no landing navigation, no fabricated current project.
  expect(tabIds()).toEqual(["s1", "s2"]);
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s1"]')?.classList.contains("active"),
  ).toBe(true);
  expect(document.body.classList.contains("tabs-empty-project")).toBe(false);
  expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s1`);
  expect(new URL(landed.at(-1) ?? window.location.href).pathname).not.toBe("/");
});

// The close flow has no source to restore (the project is gone), so a refused
// candidate must hand the window to the NEXT candidate instead of stopping.
test("a refused neighbour binding hands the close to the next candidate", async () => {
  harness.workspaces = [
    registryRow(W1_ID, W1, "w1"),
    registryRow(W2_ID, W2, "w2"),
    registryRow(W3_ID, W3, "w3"),
  ];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = emptyProjectDoc();
  harness.projectDocs[`ui.sessionTabs.project.${W3_ID}`] = emptyProjectDoc();
  await import("./app.js?tabs-desktop-close-refused-then-next");
  await afterBoot();
  await expectTabsMounted();

  harness.workspaces = [registryRow(W2_ID, W2, "w2"), registryRow(W3_ID, W3, "w3")];
  harness.failBindPaths = [W2];
  await closeProjectFromSidebar(W1_ID);

  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W3_ID}`), {
    timeout: 3000,
  });
  expect(document.body.classList.contains("tabs-empty-project")).toBe(true);
});

// Every candidate refused while the registry still lists projects: the closed
// project cannot stay, but the landing page would claim "no project at all".
test("when every candidate refuses, the window stays instead of landing", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = emptyProjectDoc();
  await import("./app.js?tabs-desktop-close-all-candidates-refused");
  await afterBoot();
  await expectTabsMounted();
  const landed = trackLandingNavigation();

  harness.workspaces = [registryRow(W2_ID, W2, "w2")];
  harness.failBindPaths = [W2];
  await closeProjectFromSidebar(W1_ID);
  await new Promise((resolve) => setTimeout(resolve, 200));

  // No project this window is on (the closed one is gone), but no landing
  // either: the closed project's projection is dropped and the failure is shown.
  expect(tabIds()).toEqual([]);
  expect(new URL(landed.at(-1) ?? window.location.href).pathname).not.toBe("/");
  expect(document.querySelector(".error-message")?.textContent ?? "").toContain(
    "Failed to switch session",
  );
  // The other project is still listed and still clickable.
  expect(document.querySelectorAll(".workspace-group")).toHaveLength(1);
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

// Dr. Lin field report 2026-12-02: adding a project started its first session.
// That runtime is spawned with no session file, so the host cannot prove which
// JSONL it writes and the fail-closed prepare guard then refuses every open of
// that project's history ("runtime identity for this session is unverified;
// retry"). Adding a project must only register it: the tabbed shell shows the
// project's static page and starts nothing.
const W2_S1 = "/sessions/w2-b1.jsonl";

function addedProjectFixture({ snapshotMessages = {} } = {}) {
  harness.pickPath = W2;
  harness.addedWorkspace = { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2" };
  // The host lists the project once it is added.
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  // A project nobody opened has an empty recorded set.
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: W2_S1, cwd: W2, name: "Beta session", mtime: 3 },
  ];
  harness.sessionFilesById = { b1: W2_S1 };
  harness.snapshotMessages = snapshotMessages;
}

test("adding a project in tabs mode enters it empty and starts no session", async () => {
  addedProjectFixture();
  await import("./app.js?tabs-desktop-add-project");
  const socket = await afterBoot();
  await expectTabsMounted();
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  await globalThis.__picotSidebar.addProjectViaPicker();

  // P5: the added project becomes the window's project, showing its static page
  // on the workspace-only route (a reload restores it without spawning).
  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}`), {
    timeout: 3000,
  });
  await vi.waitFor(
    () => {
      expect(document.body.classList.contains("tabs-empty-project")).toBe(true);
      expect(document.getElementById("tabs-empty-state").hidden).toBe(false);
    },
    { timeout: 3000 },
  );
  expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(0);
  // The classic register seam spawns a primary session; tabs mode must not.
  const prepares = socket.frames("workspace_target_prepare").slice(preparesBefore);
  expect(prepares.filter((frame) => frame.args?.forceNewSession === true)).toEqual([]);
  expect(prepares.map((frame) => frame.args?.bindOnly)).toEqual([true]);
  expect(prepares[0].args.targetCwd).toBe(W2);
  expect(
    document
      .querySelector(`.workspace-group[data-workspace-id="ws:${W2_ID}"]`)
      ?.classList.contains("tabs-current"),
  ).toBe(true);
});

test("switching between empty projects updates the current project highlight", async () => {
  addedProjectFixture();
  await import("./app.js?tabs-desktop-empty-project-highlight");
  await afterBoot();
  await expectTabsMounted();
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  await globalThis.__picotSidebar.addProjectViaPicker();
  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}`));
  const row = (id) => document.querySelector(`.workspace-group[data-workspace-id="ws:${id}"]`);
  row(W1_ID).querySelector(".workspace-header").click();
  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W1_ID}`));
  expect(row(W1_ID).classList.contains("tabs-current")).toBe(true);
  expect(row(W2_ID).classList.contains("tabs-current")).toBe(false);
});

test("the project just added opens its existing session with its name and history", async () => {
  addedProjectFixture({
    snapshotMessages: {
      b1: [
        { role: "user", content: [{ type: "text", text: "hello from w2" }] },
        { role: "assistant", content: [{ type: "text", text: "w2 reply" }] },
      ],
    },
  });
  // The session nobody opened yet has no runtime row until its open commits.
  harness.instancesOnCommit = [
    {
      workspaceId: W2_ID,
      sessionId: "b1",
      instanceId: "inst-b1",
      sessionFile: W2_S1,
      cwd: W2,
      streaming: false,
    },
  ];
  await import("./app.js?tabs-desktop-add-project-open");
  const socket = await afterBoot();
  await expectTabsMounted();

  await globalThis.__picotSidebar.addProjectViaPicker();
  await vi.waitFor(() => expect(document.getElementById("tabs-empty-state").hidden).toBe(false), {
    timeout: 3000,
  });

  const preparesBefore = socket.frames("workspace_target_prepare").length;
  document.querySelector('#session-tab-bar [data-action="open"]').click();
  await vi.waitFor(
    () => expect(document.querySelectorAll(".tabs-open-title").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  // Open lists the ADDED project's history, never the one the window came from.
  expect(
    [...document.querySelectorAll(".tabs-open-title")].map((node) => node.textContent),
  ).toEqual(["Beta session"]);
  [...document.querySelectorAll(".tabs-open-title")]
    .find((node) => node.textContent.includes("Beta session"))
    .click();

  await vi.waitFor(() => expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(1), {
    timeout: 3000,
  });
  // Opening a recorded history is not "start a new session": the prepared
  // target is that file.
  const [opened] = socket.frames("workspace_target_prepare").slice(preparesBefore);
  expect(opened.args.sessionPath).toBe(W2_S1);
  expect(opened.args.forceNewSession).toBe(false);
  expect(document.querySelector(".chat-tab-item .chat-tab-label").textContent).toBe("Beta session");
  await vi.waitFor(
    () => {
      expect(document.getElementById("messages").textContent).toContain("hello from w2");
      expect(document.getElementById("messages").textContent).toContain("w2 reply");
    },
    { timeout: 3000 },
  );
});
