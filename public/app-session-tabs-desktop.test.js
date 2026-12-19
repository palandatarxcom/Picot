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
let spawnSequence = 0;

const harness = {
  instances: [],
  occupancy: [],
  stopOutcome: "ok",
  sessionsByWorkspace: {},
  tabsDoc: { revision: 1, tabs: [], activeSessionId: null },
  // Registry rows the sidebar lists, and the per-project tab documents the
  // daemon would return for `preference.list`.
  workspaces: [{ workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false }],
  // The saved launch-mode preference the DB answers for `ui.chatInterface`.
  chatInterface: "tabs",
  failChatInterfaceRead: 0,
  // A registry read a test can hold open, to prove a late answer cannot take
  // over a project the user already switched to.
  workspaceListGate: null,
  // A snapshot answer a test can hold open: the config gate opens on the first
  // foreground snapshot, so a test about the gate must own that frame.
  snapshotGate: null,
  // A bind the test can hold open, to prove a row action never runs against a
  // switch that has not landed yet.
  bindGate: null,
  targetCwd: W1,
  projectDocs: {},
  projectDocReadGates: [],
  // The Git status answer the host pushes for the probed workspace (null = not
  // a repository / never probed).
  gitStatus: null,
  failWorkspaceList: 0,
  // A host that cannot answer the live-runtime list: the tab state is UNKNOWN,
  // never "nothing runs".
  failRuntimeInstances: false,
  // Host task facts (spec §2.2.3): the fact snapshot rows, the daemon identity,
  // its ordering tag, and the "viewed" confirmations this window sent.
  taskFacts: [],
  taskIncarnation: "daemon-a",
  taskSequence: 0,
  viewedAcks: [],
  // When set, live-list answers are parked here until the test releases them.
  runtimeInstancesGate: null,
  // Every recorded tab document the shell wrote (cross-project checks).
  tabsPuts: [],
  // Session-file existence as the host reports it (desktop-only op).
  absentSessionFiles: [],
  unknownSessionFiles: [],
  failSessionFilesStatus: false,
  sessionFileStates: null,
  sessionFileStatusCalls: [],
  // How long the host takes to answer a status probe, and whether that answer
  // still carries the previous workspace generation.
  gitDelayMs: 0,
  gitGenerationOffset: 0,
  // A host that cannot answer the per-project tab-count listing.
  failPreferenceList: false,
  // Opt-in model list: without a model the onboarding gate refuses every send,
  // so a test that exercises the send path asks for these first.
  availableModels: null,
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
  savedTitles: {},
  // The workspace an owner is CURRENTLY bound to, exactly as the host tracks
  // it: `data_request` authorization compares the frame's workspaceId against
  // this (host_server `owner_currently_registered_to`), so a request that
  // still names the previous project is refused with `unauthorized_target`.
  boundWorkspaceId: W1_ID,
  refusedListFiles: [],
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
      const frame = {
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
              (envelope.target?.sessionId === "s2"
                ? S2
                : // A runtime spawned by a test has written no JSONL yet: claiming
                  // the fixture's S1 here is a lie the app would believe, and the
                  // fresh tab would lose its record to the session that owns S1.
                  sessionId.startsWith("spawn-")
                  ? null
                  : S1),
            isStreaming: false,
            sessionId,
            model: { provider: "anthropic", id: "claude-test" },
          },
          messages: harness.snapshotMessages[sessionId] ?? [],
        },
      };
      // A held answer leaves the config gate closed: readiness opens on the
      // first foreground snapshot, so a test about that gate owns this frame.
      if (harness.snapshotGate) harness.snapshotGate.then(() => this.reply(frame));
      else this.reply(frame);
      return;
    }
    if (envelope.type === "data_request") {
      // Workspace-bound data op: a frame naming a workspace the owner is not
      // bound to is refused, never answered — the host's authorization.
      if (
        envelope.operation === "list_files" &&
        envelope.workspaceId !== harness.boundWorkspaceId
      ) {
        harness.refusedListFiles.push(envelope.workspaceId ?? null);
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          ok: false,
          errorCode: "unauthorized_target",
          error: "Workspace is not authorized",
        });
        return;
      }
      if (envelope.operation === "read_saved_session_title") {
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          ok: true,
          title: harness.savedTitles[envelope.sessionFile] ?? null,
        });
        return;
      }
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
      if (harness.availableModels && envelope.command?.type === "get_available_models") {
        this.reply({
          type: "runtime_response",
          requestId: envelope.requestId,
          response: { success: true, data: { models: harness.availableModels } },
        });
        return;
      }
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
          if (harness.runtimeInstancesGate) {
            // The test decides when (and whether) this answer lands.
            const requestId = envelope.requestId;
            harness.runtimeInstancesGate.push({
              ok: () =>
                respond({
                  instances: harness.instances,
                  taskFacts: harness.taskFacts ?? [],
                  taskIncarnation: harness.taskIncarnation ?? "daemon-a",
                  taskSequence: harness.taskSequence ?? 0,
                }),
              fail: () =>
                this.reply({
                  type: "host_response",
                  requestId,
                  ok: false,
                  error: "runtime list unavailable",
                }),
            });
            return;
          }
          respond({
            instances: harness.instances,
            taskFacts: harness.taskFacts ?? [],
            taskIncarnation: harness.taskIncarnation ?? "daemon-a",
            taskSequence: harness.taskSequence ?? 0,
          });
          return;
        case "session_task_viewed": {
          const ackArgs = envelope.args || {};
          harness.viewedAcks.push({
            workspaceId: ackArgs.workspaceId,
            sessionId: ackArgs.sessionId,
            resultEpoch: ackArgs.resultEpoch ?? null,
            incarnation: ackArgs.incarnation ?? null,
          });
          respond({ sequence: 1 });
          // The host publishes the new read watermark as a fact (spec §2.2.5).
          const confirmed = (harness.taskFacts ?? []).find(
            (row) => row.workspaceId === ackArgs.workspaceId && row.sessionId === ackArgs.sessionId,
          ) ?? {
            workspaceId: ackArgs.workspaceId,
            sessionId: ackArgs.sessionId,
            instanceId: "inst-current",
            pendingRequests: 0,
            running: false,
            outcome: "finished",
            resultEpoch: Number(ackArgs.resultEpoch) || 0,
            viewedEpoch: 0,
            failedEpoch: 0,
          };
          confirmed.viewedEpoch = Math.max(
            Number(confirmed.viewedEpoch) || 0,
            Number(ackArgs.resultEpoch) || 0,
          );
          // Facts travel as their own host frame, never as a runtime event.
          this.reply({
            type: "session_task_fact",
            incarnation: ackArgs.incarnation,
            ...confirmed,
            // Always newest: the host's watermark supersedes whatever fact the
            // test injected.
            sequence: 1e12,
          });
          return;
        }
        case "preference.get":
          if (envelope.args?.key === "ui.chatInterface") {
            // A host whose DB refuses this read, once per pending count.
            if (harness.failChatInterfaceRead > 0) {
              harness.failChatInterfaceRead -= 1;
              this.reply({
                type: "host_response",
                requestId: envelope.requestId,
                ok: false,
                error: "preference read failed",
              });
              return;
            }
            respond({ value: harness.chatInterface });
            return;
          }
          if (envelope.args?.key === "ui.sessionTabs.lastWorkspace") {
            respond({ value: { workspaceId: W1_ID } });
            return;
          }
          if (String(envelope.args?.key || "").startsWith("ui.sessionTabs.project.")) {
            // A project's own document, exactly as the daemon stores it.
            const gate =
              envelope.args.key === `ui.sessionTabs.project.${W2_ID}`
                ? harness.projectDocReadGates.shift()
                : null;
            if (gate) {
              gate.then(() =>
                respond({
                  value: harness.projectDocs[String(envelope.args.key)] ?? harness.tabsDoc,
                }),
              );
              return;
            }
            respond({ value: harness.projectDocs[String(envelope.args.key)] ?? harness.tabsDoc });
            return;
          }
          respond({ value: null });
          return;
        case "preference.set":
        case "session_tabs_put":
          harness.tabsPuts.push(envelope.args);
          respond({ ok: true, revision: 2 });
          return;
        case "session_files_status": {
          const paths = envelope.args?.filePaths || [];
          harness.sessionFileStatusCalls.push(paths);
          if (harness.failSessionFilesStatus) {
            this.reply({
              type: "host_response",
              requestId: envelope.requestId,
              ok: false,
              error: "session files unavailable",
            });
            return;
          }
          const forced = harness.sessionFileStates ? harness.sessionFileStates.shift() : null;
          respond({
            statuses: paths.map((path) => ({
              path,
              state: harness.unknownSessionFiles.includes(path)
                ? "unknown"
                : harness.absentSessionFiles.includes(path)
                  ? "absent"
                  : (forced ?? "present"),
            })),
          });
          return;
        }
        case "session_run_observation_get":
          respond({ observation: null, degraded: false });
          return;
        case "workspace_target_prepare": {
          harness.pendingBindWorkspaceId = null;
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
            const answer = () => {
              harness.pendingBindWorkspaceId = workspaceId;
              respond({
                classification: "cross",
                transitionGeneration: 210,
                targetOrigin: `${globalThis.location.origin}/workspaces/${workspaceId}`,
                targetWorkspaceId: workspaceId,
                targetSessionId: null,
                targetCwd: envelope.args?.targetCwd ?? "",
              });
            };
            // A held bind answers only when the test releases it: a switch that
            // is still in flight must be observable as such.
            const gate = harness.bindGate;
            harness.bindGate = null;
            if (gate) gate.then(answer);
            else answer();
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
          // A new session spawns in the cwd it was asked for: the answer names
          // that project and a runtime nobody has opened yet.
          const spawnProject = (harness.workspaces || []).find(
            (row) => (row.canonicalPath || row.path) === envelope.args?.targetCwd,
          );
          if (envelope.args?.forceNewSession && spawnProject) {
            spawnSequence += 1;
            const spawnedSessionId = `spawn-${spawnSequence}`;
            respond({
              classification: "cross",
              transitionGeneration: 200,
              targetOrigin: `${globalThis.location.origin}/workspaces/${spawnProject.workspaceId}/sessions/${spawnedSessionId}`,
              targetWorkspaceId: spawnProject.workspaceId,
              targetSessionId: spawnedSessionId,
              targetInstanceId: `inst-${spawnedSessionId}`,
              targetCwd: envelope.args.targetCwd,
            });
            return;
          }
          // A second project's session lives in W2: the prepare answer names the
          // workspace it really belongs to, as the host does.
          const secondProject = envelope.args?.sessionPath === "/sessions/w2-b1.jsonl";
          const sessionId =
            envelope.args?.sessionPath === "/sessions/w1-fresh.jsonl"
              ? "fresh"
              : secondProject
                ? "b1"
                : envelope.args?.sessionPath === S2
                  ? "s2"
                  : "s1";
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
          // The commit IS the binding move, host-side.
          harness.boundWorkspaceId = harness.pendingBindWorkspaceId ?? harness.boundWorkspaceId;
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
  harness.chatInterface = "tabs";
  harness.failChatInterfaceRead = 0;
  harness.failWorkspaceList = 0;
  harness.failRuntimeInstances = false;
  harness.taskFacts = [];
  harness.taskIncarnation = "daemon-a";
  harness.taskSequence = 0;
  harness.viewedAcks = [];
  harness.runtimeInstancesGate = null;
  harness.tabsPuts = [];
  harness.absentSessionFiles = [];
  harness.unknownSessionFiles = [];
  harness.failSessionFilesStatus = false;
  harness.sessionFileStates = null;
  harness.sessionFileStatusCalls = [];
  harness.gitDelayMs = 0;
  harness.gitGenerationOffset = 0;
  harness.failPreferenceList = false;
  harness.availableModels = null;
  harness.instancesOnCommit = [];
  harness.failPreparePaths = [];
  harness.failBindPaths = [];
  harness.workspaceListGate = null;
  harness.snapshotGate = null;
  harness.bindGate = null;
  harness.pickPath = null;
  harness.addedWorkspace = null;
  harness.sessionFilesById = { fresh: "/sessions/w1-fresh.jsonl" };
  harness.snapshotMessages = {};
  harness.savedTitles = {};
  harness.boundWorkspaceId = W1_ID;
  harness.pendingBindWorkspaceId = null;
  harness.refusedListFiles = [];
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
  harness.projectDocReadGates = [];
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
          if (harness.stopOutcome === "working-at-stop" && args.requireIdle === true) {
            throw new Error("agent.stop refused: runtime is working");
          }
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

test("a runtime that starts working after the idle probe is not stopped or closed", async () => {
  harness.stopOutcome = "working-at-stop";
  await import("./app.js?tabs-desktop-close-refused");
  await afterBoot();
  await expectTabsMounted();

  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab-close').click();

  await vi.waitFor(() => {
    const stops = ipc.calls.filter((call) => call.command === "daemon_agent_stop");
    expect(stops).toHaveLength(1);
    expect(stops[0].args.requireIdle).toBe(true);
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

test("a foreground session name event updates and saves the matching tab", async () => {
  await import("./app.js?tabs-desktop-foreground-session-name");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.event(FG_TARGET, { type: "session_info_changed", name: "New title" });
  await vi.waitFor(() => {
    expect(
      document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab-label')?.textContent,
    ).toBe("New title");
  });
  await vi.waitFor(() =>
    expect(
      harness.tabsPuts.some((put) =>
        put.tabs?.some((tab) => tab.sessionId === "s1" && tab.title === "New title"),
      ),
    ).toBe(true),
  );
});

test("a background session name event updates its own tab without renaming the foreground", async () => {
  await import("./app.js?tabs-desktop-background-session-name");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.event(S2_TARGET, { type: "session_info_changed", name: "Generated title" });
  await vi.waitFor(() => {
    expect(
      document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab-label')?.textContent,
    ).toBe("Generated title");
  });
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab-label')?.textContent,
  ).toBe("First session");
  await vi.waitFor(() =>
    expect(
      harness.tabsPuts.some((put) =>
        put.tabs?.some((tab) => tab.sessionId === "s2" && tab.title === "Generated title"),
      ),
    ).toBe(true),
  );
});

test("a late name event from an old instance does not rename its replacement", async () => {
  await import("./app.js?tabs-desktop-stale-session-name");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.event(
    { workspaceId: W1_ID, sessionId: "s2", instanceId: "retired-instance" },
    { type: "session_info_changed", name: "Stale title" },
  );
  await idle(250);
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab-label')?.textContent,
  ).toBe("Second session");
});

test("a new instance's name is retained when the cached runtime list is stale", async () => {
  await import("./app.js?tabs-desktop-new-instance-session-name");
  const socket = await afterBoot();
  await expectTabsMounted();
  harness.instances = harness.instances.map((instance) =>
    instance.sessionId === "s2" ? { ...instance, instanceId: "inst-new" } : instance,
  );
  socket.event(
    { workspaceId: W1_ID, sessionId: "s2", instanceId: "inst-new" },
    { type: "session_info_changed", name: "New instance title" },
  );
  await vi.waitFor(() => {
    expect(
      document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab-label')?.textContent,
    ).toBe("New instance title");
  });
});

test("a delayed instance verification cannot replace a newer name", async () => {
  await import("./app.js?tabs-desktop-delayed-session-name");
  const socket = await afterBoot();
  await expectTabsMounted();
  harness.runtimeInstancesGate = [];
  socket.event(
    { workspaceId: W1_ID, sessionId: "s2", instanceId: "retired-instance" },
    { type: "session_info_changed", name: "Old title" },
  );
  await vi.waitFor(() => expect(harness.runtimeInstancesGate.length).toBeGreaterThan(0));
  socket.event(S2_TARGET, { type: "session_info_changed", name: "Latest title" });
  await vi.waitFor(() =>
    expect(
      document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab-label')?.textContent,
    ).toBe("Latest title"),
  );
  harness.instances = harness.instances.map((instance) =>
    instance.sessionId === "s2" ? { ...instance, instanceId: "retired-instance" } : instance,
  );
  for (const request of harness.runtimeInstancesGate) request.ok();
  harness.runtimeInstancesGate = null;
  await idle(200);
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab-label')?.textContent,
  ).toBe("Latest title");
});

test("a name event for another project saves that project's tab title", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 1,
      tabs: [{ sessionId: "b1", sessionFile: "/sessions/w2-b1.jsonl" }],
      activeSessionId: "b1",
    },
  };
  await import("./app.js?tabs-desktop-other-project-session-name");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.event(
    { workspaceId: W2_ID, sessionId: "b1", instanceId: "inst-b1" },
    { type: "session_info_changed", name: "Other project title" },
  );
  await vi.waitFor(() => {
    expect(
      harness.tabsPuts.some(
        (put) =>
          put.workspaceId === W2_ID &&
          put.tabs?.some((tab) => tab.sessionId === "b1" && tab.title === "Other project title"),
      ),
    ).toBe(true);
  });
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab-label')?.textContent,
  ).toBe("First session");
});

test("a new background runtime maps its title to the saved tab by session file", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 1,
      tabs: [{ sessionId: "header-b", sessionFile: "/sessions/w2-b1.jsonl" }],
      activeSessionId: "header-b",
    },
  };
  await import("./app.js?tabs-desktop-name-new-background-runtime");
  const socket = await afterBoot();
  await expectTabsMounted();
  harness.instances.push({
    workspaceId: W2_ID,
    sessionId: "temporary-b",
    instanceId: "inst-new-b",
    sessionFile: "/sessions/w2-b1.jsonl",
    cwd: W2,
    streaming: true,
  });
  socket.event(
    { workspaceId: W2_ID, sessionId: "temporary-b", instanceId: "inst-new-b" },
    { type: "session_info_changed", name: "Background name" },
  );
  await vi.waitFor(() =>
    expect(
      harness.tabsPuts.some(
        (put) =>
          put.workspaceId === W2_ID &&
          put.tabs?.some((tab) => tab.sessionId === "header-b" && tab.title === "Background name"),
      ),
    ).toBe(true),
  );
});

test("a delayed name read cannot overwrite a newer background project name", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 1,
      tabs: [{ sessionId: "b1", sessionFile: "/sessions/w2-b1.jsonl" }],
      activeSessionId: "b1",
    },
  };
  await import("./app.js?tabs-desktop-name-read-race");
  const socket = await afterBoot();
  await expectTabsMounted();
  let releaseOld;
  harness.projectDocReadGates.push(
    new Promise((resolve) => {
      releaseOld = resolve;
    }),
  );
  const target = { workspaceId: W2_ID, sessionId: "b1", instanceId: "inst-b1" };
  const before = socket.frames("preference.get").length;
  socket.event(target, { type: "session_info_changed", name: "Older title" });
  await vi.waitFor(() => expect(socket.frames("preference.get").length).toBeGreaterThan(before));
  socket.event(target, { type: "session_info_changed", name: "Newer title" });
  await vi.waitFor(() =>
    expect(
      harness.tabsPuts.some(
        (put) => put.workspaceId === W2_ID && put.tabs?.some((tab) => tab.title === "Newer title"),
      ),
    ).toBe(true),
  );
  releaseOld();
  await idle(250);
  expect(harness.tabsPuts.filter((put) => put.workspaceId === W2_ID).at(-1)?.tabs[0]?.title).toBe(
    "Newer title",
  );
});

test("the static empty state yields to the session the user opened", async () => {
  // A project with no open tab shows the static surface …
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  await import("./app.js?tabs-desktop-empty-open");
  await afterBoot();
  const empty = document.getElementById("tabs-empty-state");
  await vi.waitFor(() => expect(empty.hidden).toBe(false), { timeout: 3000 });
  expect(document.body.classList.contains("tabs-empty-project")).toBe(true);
  const infoTab = document.getElementById("file-sidebar-info-tab");
  expect(infoTab.classList.contains("hidden")).toBe(true);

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
    expect(infoTab.classList.contains("hidden")).toBe(false);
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
  // The only host question is the bounded existence check of the tabs being
  // left (never a history listing); the host reports them present, so nothing
  // is closed.
  expect(socket.frames("session_files_status").length).toBeLessThanOrEqual(1);
  expect(
    [...document.querySelectorAll(".chat-tab-item")].map((node) => node.dataset.sessionId),
  ).toEqual(["b1", "b2"]);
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

test("opening a tab whose session id was rebound adopts the matching file", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "provisional-s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s1",
  };
  harness.snapshotMessages = {
    s1: [{ role: "user", content: [{ type: "text", text: "Only session one" }] }],
    s2: [{ role: "user", content: [{ type: "text", text: "Only session two" }] }],
  };
  await import("./app.js?tabs-desktop-rebound-activation");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.event(S2_TARGET, { type: "agent_start" });
  document.querySelector('.chat-tab-item[data-session-id="provisional-s2"] .chat-tab').click();
  const errors = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.textContent?.includes("This session could not be opened"))
          errors.push(node.textContent);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  await vi.waitFor(
    () => {
      const tab = document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab');
      expect(tab?.getAttribute("aria-selected")).toBe("true");
      expect(tab?.dataset.unavailable).toBeUndefined();
    },
    { timeout: 3000 },
  );
  await vi.waitFor(() => {
    expect(document.getElementById("messages")?.textContent).toContain("Only session two");
    expect(document.getElementById("messages")?.textContent).not.toContain("Only session one");
  });
  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await vi.waitFor(() => {
    expect(document.getElementById("messages")?.textContent).toContain("Only session one");
    expect(document.getElementById("messages")?.textContent).not.toContain("Only session two");
  });
  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await vi.waitFor(() => {
    expect(document.getElementById("messages")?.textContent).toContain("Only session two");
    expect(document.getElementById("messages")?.textContent).not.toContain("Only session one");
  });
  await idle(300);
  observer.disconnect();
  expect(errors).toEqual([]);
  expect(document.body.textContent).not.toContain("This session could not be opened");
});

test("a failed project session activation keeps the source project and its chat", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: {
      revision: 1,
      tabs: [{ sessionId: "b1", sessionFile: "/sessions/w2-b1.jsonl", title: "B session" }],
      activeSessionId: "b1",
    },
  };
  harness.failPreparePaths = ["/sessions/w2-b1.jsonl"];
  await import("./app.js?tabs-desktop-failed-project-session");
  await afterBoot();
  await expectTabsMounted();
  const header = [...document.querySelectorAll(".workspace-header")].find((node) =>
    node.parentElement.dataset.workspaceId.includes(W2_ID),
  );
  header.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Failed to switch session"), {
    timeout: 3000,
  });
  await vi.waitFor(
    () => {
      expect(
        document
          .querySelector('.chat-tab-item[data-session-id="s1"]')
          ?.classList.contains("active"),
      ).toBe(true);
      expect(document.querySelector('.chat-tab-item[data-session-id="b1"]')).toBeNull();
    },
    { timeout: 3000 },
  );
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
  harness.snapshotMessages.s1 = Array.from({ length: 6 }, (_, i) => ({
    role: "user",
    content: `rail turn ${i}`,
    entryId: `rail-u${i}`,
  }));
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
  const infoTab = document.getElementById("file-sidebar-info-tab");
  const filesTab = document.getElementById("file-sidebar-files-tab");
  const infoPanel = document.getElementById("info-panel");
  await vi.waitFor(() => expect(infoTab.classList.contains("hidden")).toBe(false));
  infoTab.click();
  expect(infoTab.getAttribute("aria-selected")).toBe("true");
  expect(infoPanel.classList.contains("hidden")).toBe(false);
  await vi.waitFor(() =>
    expect(socket.snapshotTargets().some((target) => target?.sessionId === "s1")).toBe(true),
  );

  const labels = () =>
    [...document.querySelectorAll("#conv-nav-track [role=option]")].map(
      (option) => option.ariaLabel,
    );
  await vi.waitFor(() => expect(labels()).toContain("rail turn 0"));
  expect(labels()).toHaveLength(6);
  expect(document.querySelector('#messages [data-entry-id="rail-u0"]')).toBeNull();
  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab-close').click();

  const empty = document.getElementById("tabs-empty-state");
  await vi.waitFor(() => {
    expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(0);
    expect(empty.hidden).toBe(false);
    expect(document.body.classList.contains("tabs-empty-project")).toBe(true);
  });
  expect(infoTab.classList.contains("hidden")).toBe(true);
  expect(infoTab.getAttribute("aria-selected")).toBe("false");
  expect(filesTab.getAttribute("aria-selected")).toBe("true");
  expect(infoPanel.classList.contains("hidden")).toBe(true);
  expect(ipc.calls.filter((call) => call.command === "daemon_agent_stop")).toHaveLength(1);
  expect(labels()).toEqual([]);
  openProjectRowMenu(W1_ID)[1].click();
  await vi.waitFor(() =>
    expect(document.querySelector('.chat-tab-item[data-session-id^="spawn-"]')).not.toBeNull(),
  );
  expect(labels()).toEqual([]);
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

  // A retry of the same session starts a run, but the failure nobody has
  // looked at yet outranks it (spec §2.2.1): the light stays red.
  socket.event(S2_TARGET, { type: "agent_start" });
  // Let the frame land: the assertion must see the run, not the old render.
  await idle(50);
  expect(dotState("s2")).toBe("failed");

  // Viewing the failure clears that one mark and reveals the run below it.
  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await vi.waitFor(() => expect(dotState("s2")).toBe("working"), { timeout: 3000 });

  // The user's own interrupt ends a run, it does not fail or finish one.
  socket.event(S2_TARGET, { type: "agent_settled", aborted: true });
  await vi.waitFor(() => expect(dotState("s2")).toBe("idle"));
});

const FG_TARGET = { workspaceId: W1_ID, sessionId: "s1", instanceId: "inst-current" };
const projectDot = (name) =>
  [...document.querySelectorAll(".workspace-group")]
    .find((group) => group.querySelector(".workspace-name")?.textContent === name)
    ?.querySelector(".project-task-dot")?.dataset.state;
const toolbarDot = () => document.getElementById("header-task-tag")?.dataset.state;
const toolbarText = () => document.getElementById("header-task-tag")?.textContent;

test("a waiting request outlives a look at the tab and ends when it is answered", async () => {
  await import("./app.js?tabs-desktop-waiting-answer");
  const socket = await afterBoot();
  await expectTabsMounted();

  // The request belongs to the ACTIVE session: the user is looking straight at
  // the card, and it still reads as waiting until the answer goes back.
  socket.event(FG_TARGET, {
    type: "extension_ui_request",
    method: "confirm",
    id: "req-fg",
    title: "Allow this command?",
  });
  await vi.waitFor(() => expect(dotState("s1")).toBe("waiting"));

  // Looking elsewhere and coming back is not an answer.
  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await vi.waitFor(() =>
    expect(
      document.querySelector('.chat-tab-item[data-session-id="s2"]').classList.contains("active"),
    ).toBe(true),
  );
  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await vi.waitFor(() =>
    expect(
      document.querySelector('.chat-tab-item[data-session-id="s1"]').classList.contains("active"),
    ).toBe(true),
  );
  expect(dotState("s1")).toBe("waiting");

  // The authoritative answer clears it.
  document.querySelector(".dialog-yes").click();
  await vi.waitFor(() => expect(dotState("s1")).not.toBe("waiting"), { timeout: 3000 });
  expect(socket.sent.some((frame) => frame.command?.type === "extension_ui_response")).toBe(true);
});

test("a background request is yellow for its own session and keeps the project orange", async () => {
  await import("./app.js?tabs-desktop-waiting-bg");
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
  expect(projectDot("w1")).toBe("waiting");

  // Cancelling the run is one authoritative end of the wait; looking at the
  // tab is not.
  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await vi.waitFor(() => expect(dotState("s2")).toBe("waiting"));
  socket.event(S2_TARGET, { type: "runtime_stopped", reason: "owner_stop" });
  await vi.waitFor(() => expect(dotState("s2")).not.toBe("waiting"));
});

test("the toolbar carries the four task words and nothing when idle", async () => {
  await import("./app.js?tabs-desktop-toolbar");
  const socket = await afterBoot();
  await expectTabsMounted();

  // Idle: no task light, and NO task text (the title still says idle).
  await vi.waitFor(() => expect(toolbarDot()).toBe("none"));
  expect(toolbarText()).toBe("");

  socket.event(S2_TARGET, { type: "agent_start" });
  await vi.waitFor(() => expect(toolbarDot()).toBe("working"));
  expect(toolbarText()).toBe("Running");

  // A pending request outranks the run that produced it.
  socket.event(S2_TARGET, {
    type: "extension_ui_request",
    method: "confirm",
    id: "req-bg",
    title: "Allow this command?",
  });
  await vi.waitFor(() => expect(toolbarDot()).toBe("waiting"));
  expect(toolbarText()).toBe("Waiting for reply");
});

test("the toolbar tag uses the task colour words and nothing else", async () => {
  await import("./app.js?tabs-desktop-toolbar-tag-words");
  const socket = await afterBoot();
  await expectTabsMounted();
  const tag = () => document.getElementById("header-task-tag");

  // Running: blue tag with the running word.
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    pendingRequests: 0,
    running: true,
    outcome: null,
    resultEpoch: 0,
    viewedEpoch: 0,
    failedEpoch: 0,
    sequence: 30,
  });
  await vi.waitFor(() => expect(tag().dataset.state).toBe("working"));
  expect(tag().textContent).toBe("Running");
  expect(tag().hidden).toBe(false);

  // Waiting outranks the run.
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    pendingRequests: 1,
    running: true,
    outcome: null,
    resultEpoch: 0,
    viewedEpoch: 0,
    failedEpoch: 0,
    sequence: 31,
  });
  await vi.waitFor(() => expect(tag().textContent).toBe("Waiting for reply"));

  // A failure waiting to be reviewed.
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    pendingRequests: 0,
    running: false,
    outcome: "failed",
    resultEpoch: 1,
    viewedEpoch: 0,
    failedEpoch: 1,
    sequence: 32,
  });
  await vi.waitFor(() => expect(tag().textContent).toBe("Failed"));

  // A finished, unread result.
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    pendingRequests: 0,
    running: false,
    outcome: "finished",
    resultEpoch: 3,
    viewedEpoch: 2,
    failedEpoch: 1,
    sequence: 33,
  });
  // The unviewed failure still outranks the finish (priority).
  await vi.waitFor(() => expect(tag().textContent).toBe("Failed"));
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    pendingRequests: 0,
    running: false,
    outcome: "finished",
    resultEpoch: 3,
    viewedEpoch: 2,
    failedEpoch: 0,
    sequence: 34,
  });
  await vi.waitFor(() => expect(tag().textContent).toBe("Finished"));
  expect(tag().dataset.state).toBe("unread");

  // Idle: the tag is gone (no light, no words).
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    pendingRequests: 0,
    running: false,
    outcome: "finished",
    resultEpoch: 3,
    viewedEpoch: 3,
    failedEpoch: 0,
    sequence: 35,
  });
  await vi.waitFor(() => expect(tag().hidden).toBe(true));
  expect(tag().textContent).toBe("");
});

test("the toolbar light is the current project row's light, never another project's", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.taskSequence = 5;
  harness.taskFacts = [
    {
      workspaceId: W2_ID,
      sessionId: "b1",
      instanceId: "inst-b1",
      pendingRequests: 1,
      running: true,
      outcome: null,
      resultEpoch: 0,
      viewedEpoch: 0,
      failedEpoch: 0,
    },
  ];
  harness.instances = [
    ...harness.instances,
    {
      workspaceId: W2_ID,
      sessionId: "b1",
      instanceId: "inst-b1",
      sessionFile: "/sessions/w2-b1.jsonl",
      cwd: W2,
      streaming: true,
    },
  ];
  await import("./app.js?tabs-desktop-toolbar-same-source");
  await afterBoot();
  await expectTabsMounted();

  // The other project waits; this one is idle. The toolbar must not borrow it.
  await vi.waitFor(() => expect(projectDot("w2")).toBe("waiting"));
  expect(projectDot("w1")).toBeUndefined();
  expect(toolbarDot()).toBe("none");
  expect(toolbarText()).toBe("");
});

test("each project row rolls up its own sessions, not just the open tab", async () => {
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
  await import("./app.js?tabs-desktop-project-rollup");
  const socket = await afterBoot();
  await expectTabsMounted();

  // This window's project runs; the other project's session waits.
  socket.event(S2_TARGET, { type: "agent_start" });
  socket.event(
    { workspaceId: W2_ID, sessionId: "b1", instanceId: "inst-b1" },
    { type: "extension_ui_request", method: "confirm", id: "req-b1", title: "Allow?" },
  );
  await vi.waitFor(() => expect(projectDot("w2")).toBe("waiting"));
  expect(projectDot("w1")).toBe("working");
  // The other project's orange must not leak into this window's toolbar.
  expect(toolbarDot()).toBe("working");

  // A session with no tab of its own still counts for its project.
  socket.event(
    { workspaceId: W1_ID, sessionId: "s9", instanceId: "inst-nine" },
    { type: "agent_start" },
  );
  await vi.waitFor(() => expect(projectDot("w1")).toBe("working"));
});

test("another window's live session is watched for activity, never for its dialogs", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  // W2's session is live but belongs to no tab of this window: another window
  // holds it, so this window may watch its activity and must not claim to know
  // that nothing is waiting in it.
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
  await import("./app.js?tabs-desktop-foreign-runtime");
  const socket = await afterBoot();
  await expectTabsMounted();

  await vi.waitFor(
    () =>
      expect(
        socket.sent.some(
          (frame) => frame.type === "runtime_subscribe" && frame.target?.sessionId === "b1",
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  // Activity facts from that runtime do reach this window …
  socket.event(
    { workspaceId: W2_ID, sessionId: "b1", instanceId: "inst-b1" },
    { type: "agent_start" },
  );
  await vi.waitFor(() => expect(projectDot("w2")).toBe("working"));
  // … but the project stays marked unconfirmed, because a blocking request in
  // that window is not visible here (spec §2.2.4).
  const row = [...document.querySelectorAll(".workspace-group")].find(
    (group) => group.querySelector(".workspace-name")?.textContent === "w2",
  );
  expect(row.querySelector(".project-task-dot").getAttribute("aria-label")).toContain(
    "unconfirmed",
  );
});

test("a host fact shows another window's wait without any dialog body", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.taskSequence = 5;
  harness.taskFacts = [
    {
      workspaceId: W2_ID,
      sessionId: "b1",
      instanceId: "inst-b1",
      pendingRequests: 1,
      running: true,
      outcome: null,
      resultEpoch: 0,
      viewedEpoch: 0,
    },
  ];
  harness.instances = [
    ...harness.instances,
    {
      workspaceId: W2_ID,
      sessionId: "b1",
      instanceId: "inst-b1",
      sessionFile: "/sessions/w2-b1.jsonl",
      cwd: W2,
      streaming: true,
    },
  ];
  await import("./app.js?tabs-desktop-task-fact");
  const socket = await afterBoot();
  await expectTabsMounted();

  // The count is proof: the row is orange and no longer "unconfirmed".
  await vi.waitFor(() => expect(projectDot("w2")).toBe("waiting"));
  const row = [...document.querySelectorAll(".workspace-group")].find(
    (group) => group.querySelector(".workspace-name")?.textContent === "w2",
  );
  expect(row.querySelector(".project-task-dot").getAttribute("aria-label")).not.toContain(
    "unconfirmed",
  );

  // The authoritative answer lands as a later fact: every window clears.
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    pendingRequests: 0,
    running: true,
    outcome: null,
    resultEpoch: 0,
    viewedEpoch: 0,
    sequence: 6,
  });
  await vi.waitFor(() => expect(projectDot("w2")).not.toBe("waiting"));
});

test("another window's viewed result clears this one, but never a newer result", async () => {
  await import("./app.js?tabs-desktop-cross-viewed");
  const socket = await afterBoot();
  await expectTabsMounted();

  // Result version 4 of s2 is published by the host …
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    pendingRequests: 0,
    running: false,
    outcome: "finished",
    resultEpoch: 4,
    viewedEpoch: 0,
    sequence: 11,
  });
  await vi.waitFor(() => expect(dotState("s2")).toBe("unread"));

  // … a late confirmation for result 3 does not clear it …
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    pendingRequests: 0,
    running: false,
    outcome: "finished",
    resultEpoch: 4,
    viewedEpoch: 3,
    sequence: 12,
  });
  await idle(50);
  expect(dotState("s2")).toBe("unread");

  // … and the confirmation for THIS result does.
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    pendingRequests: 0,
    running: false,
    outcome: "finished",
    resultEpoch: 4,
    viewedEpoch: 4,
    sequence: 13,
  });
  await vi.waitFor(() => expect(dotState("s2")).not.toBe("unread"));
});

test("switching to a session reads it, whatever the focus or rendering", async () => {
  // A finished result the window never watched stream: opening the session is
  // the read (spec §2.2.5) — no focus, scroll or node requirement.
  harness.taskSequence = 4;
  harness.taskFacts = [
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-two",
      pendingRequests: 0,
      running: false,
      outcome: "finished",
      resultEpoch: 3,
      viewedEpoch: 0,
      failedEpoch: 0,
    },
  ];
  await import("./app.js?tabs-desktop-activation-reads");
  await afterBoot();
  await expectTabsMounted();
  await idle(80);
  // s1 is the activated session: nothing was read for s2 yet.
  expect(harness.viewedAcks.filter((ack) => ack.sessionId === "s2")).toHaveLength(0);

  // The window is in the background (no focus, hidden document).
  window.dispatchEvent(new Event("blur"));
  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();

  await vi.waitFor(
    () =>
      expect(harness.viewedAcks.filter((ack) => ack.sessionId === "s2").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  const ack = harness.viewedAcks.filter((item) => item.sessionId === "s2").at(-1);
  expect(ack.resultEpoch).toBe(3);
  expect(ack.incarnation).toBe("daemon-a");
});

test("the activated session's own completion is read without focus or rendering", async () => {
  await import("./app.js?tabs-desktop-active-completes");
  const socket = await afterBoot();
  await expectTabsMounted();

  // A run on the activated session s1 finishes: the light never reads unread
  // and the read watermark advances without any focus/rendering proof.
  socket.event(FG_TARGET, { type: "agent_start" });
  await vi.waitFor(() => expect(dotState("s1")).toBe("working"));
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s1",
    instanceId: "inst-current",
    pendingRequests: 0,
    running: false,
    outcome: "finished",
    resultEpoch: 2,
    viewedEpoch: 0,
    failedEpoch: 0,
    sequence: 9,
  });
  await vi.waitFor(
    () =>
      expect(
        harness.viewedAcks.some((ack) => ack.sessionId === "s1" && ack.resultEpoch === 2),
      ).toBe(true),
    { timeout: 3000 },
  );
  // The host publishes the new read watermark; the light settles to idle
  // without any focus, scroll or rendering requirement.
  await vi.waitFor(() => expect(dotState("s1")).toBe("idle"), { timeout: 3000 });
});

test("a failed switch keeps the session that is actually still adopted", async () => {
  // s2 cannot be prepared: the window stays on s1, which remains the adopted
  // session and must keep being read automatically.
  harness.failPreparePaths = ["/sessions/w1-s2.jsonl"];
  await import("./app.js?tabs-desktop-failed-switch-keeps-read");
  const socket = await afterBoot();
  await expectTabsMounted();

  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await idle(200);

  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s1",
    instanceId: "inst-current",
    pendingRequests: 0,
    running: false,
    outcome: "finished",
    resultEpoch: 4,
    viewedEpoch: 0,
    failedEpoch: 0,
    sequence: 50,
  });
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s1"]')?.classList.contains("active"),
  ).toBe(true);
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab')?.dataset.unavailable,
  ).toBe("true");
  await vi.waitFor(
    () =>
      expect(
        harness.viewedAcks.some((ack) => ack.sessionId === "s1" && ack.resultEpoch === 4),
      ).toBe(true),
    { timeout: 3000 },
  );
});

test("a stale read failure never marks the recovered state incomplete", async () => {
  harness.taskFacts = [
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-two",
      pendingRequests: 0,
      running: true,
      outcome: null,
      resultEpoch: 0,
      viewedEpoch: 0,
      failedEpoch: 0,
    },
  ];
  harness.taskSequence = 4;
  await import("./app.js?tabs-desktop-stale-failure");
  const socket = await afterBoot();
  await expectTabsMounted();
  await vi.waitFor(() => expect(dotState("s2")).toBe("working"));

  harness.runtimeInstancesGate = [];
  socket.reply({ type: "task_facts_stale", reason: "lagged" });
  await vi.waitFor(() => expect(harness.runtimeInstancesGate.length).toBe(1));
  socket.reply({ type: "task_facts_stale", reason: "lagged" });
  await vi.waitFor(() => expect(harness.runtimeInstancesGate.length).toBe(2));
  const [older, newer] = harness.runtimeInstancesGate.splice(0);
  // The current read recovers the facts …
  newer.ok();
  await vi.waitFor(() =>
    expect(document.getElementById("header-task-summary").title).not.toContain("unconfirmed"),
  );
  // … and the superseded one fails afterwards: it must not undo that.
  older.fail();
  await idle(150);
  expect(document.getElementById("header-task-summary").title).not.toContain("unconfirmed");
  expect(dotState("s2")).toBe("working");
});

const provisionalTabIds = () =>
  [...document.querySelectorAll(".chat-tab-item")].map((node) => node.dataset.sessionId);

test("switching tabs closes a new session that has no history yet", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      // A brand-new session: Pi ANNOUNCED this path but the file is not on
      // disk yet — the real shape Dr. Lin hit (never an empty path fixture).
      { sessionId: "fresh", sessionFile: "/sessions/w1-fresh.jsonl", title: "New session" },
    ],
    activeSessionId: "fresh",
  };
  harness.instances = [
    ...harness.instances,
    {
      workspaceId: W1_ID,
      sessionId: "fresh",
      instanceId: "inst-fresh",
      sessionFile: "",
      cwd: W1,
      streaming: false,
    },
  ];
  harness.absentSessionFiles = ["/sessions/w1-fresh.jsonl"];
  await import("./app.js?tabs-desktop-provisional-same-project");
  await afterBoot();
  await expectTabsMounted();
  expect(provisionalTabIds()).toContain("fresh");

  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await vi.waitFor(() => expect(provisionalTabIds()).not.toContain("fresh"), { timeout: 3000 });
});

test("switching projects closes a new session that has no history yet", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      {
        sessionId: "fresh",
        sessionFile: "/sessions/w1-fresh.jsonl",
        title: "New session",
      },
    ],
    activeSessionId: "fresh",
  };
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: { revision: 1, tabs: [], activeSessionId: null },
  };
  harness.absentSessionFiles = ["/sessions/w1-fresh.jsonl"];
  await import("./app.js?tabs-desktop-provisional-cross-project");
  await afterBoot();
  await expectTabsMounted();
  expect(provisionalTabIds()).toEqual(["fresh"]);

  [...document.querySelectorAll(".workspace-header")]
    .find((header) => header.textContent.includes("w2"))
    .click();
  await vi.waitFor(() => expect(provisionalTabIds()).toEqual([]), { timeout: 3000 });
  // The leaving project's recorded set was written without the empty tab.
  const written = harness.tabsPuts.filter((put) => put.workspaceId === W1_ID).at(-1);
  expect(written?.tabs?.map((tab) => tab.sessionId) ?? []).not.toContain("fresh");
});

test("an announced path the host reports as UNKNOWN keeps the tab", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      {
        sessionId: "fresh",
        sessionFile: "/sessions/w1-fresh.jsonl",
        title: "New session",
      },
    ],
    activeSessionId: "fresh",
  };
  // The host cannot prove it either way: never discard on a guess.
  harness.unknownSessionFiles = ["/sessions/w1-fresh.jsonl"];
  await import("./app.js?tabs-desktop-provisional-unknown");
  await afterBoot();
  await expectTabsMounted();

  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await idle(200);
  expect(provisionalTabIds()).toContain("fresh");
});

test("a failed existence read keeps the tab", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      {
        sessionId: "fresh",
        sessionFile: "/sessions/w1-fresh.jsonl",
        title: "New session",
      },
    ],
    activeSessionId: "fresh",
  };
  harness.failSessionFilesStatus = true;
  await import("./app.js?tabs-desktop-provisional-status-failed");
  await afterBoot();
  await expectTabsMounted();

  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await idle(200);
  expect(provisionalTabIds()).toContain("fresh");
});

test("history that appears between the check and the close keeps the tab", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      {
        sessionId: "fresh",
        sessionFile: "/sessions/w1-fresh.jsonl",
        title: "New session",
      },
    ],
    activeSessionId: "fresh",
  };
  // First answer: absent. Re-check before closing: the file is there now.
  harness.sessionFileStates = ["absent", "present"];
  await import("./app.js?tabs-desktop-provisional-race");
  await afterBoot();
  await expectTabsMounted();

  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await idle(250);
  expect(provisionalTabIds()).toContain("fresh");
});

test("a session that already has history is never closed by the switch", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s2",
  };
  await import("./app.js?tabs-desktop-history-survives");
  await afterBoot();
  await expectTabsMounted();

  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await idle(120);
  expect(provisionalTabIds()).toEqual(["s1", "s2"]);
});

test("a new session whose run is under way is not closed by the switch", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      {
        sessionId: "fresh",
        sessionFile: "/sessions/w1-fresh.jsonl",
        title: "New session",
      },
    ],
    activeSessionId: "fresh",
  };
  harness.instances = [
    ...harness.instances,
    {
      workspaceId: W1_ID,
      sessionId: "fresh",
      instanceId: "inst-fresh",
      sessionFile: "",
      cwd: W1,
      streaming: true,
    },
  ];
  harness.absentSessionFiles = ["/sessions/w1-fresh.jsonl"];
  await import("./app.js?tabs-desktop-provisional-busy");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.event(
    { workspaceId: W1_ID, sessionId: "fresh", instanceId: "inst-fresh" },
    { type: "agent_start" },
  );
  await idle(80);

  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await idle(150);
  // Work in progress is not discarded: the session stays.
  expect(provisionalTabIds()).toContain("fresh");
});

test("a failed switch keeps the empty session open", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      {
        sessionId: "fresh",
        sessionFile: "/sessions/w1-fresh.jsonl",
        title: "New session",
      },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "fresh",
  };
  // s2 cannot be prepared, so switching to it fails while `fresh` is the tab
  // the window really is on.
  harness.failPreparePaths = ["/sessions/w1-s2.jsonl"];
  harness.absentSessionFiles = ["/sessions/w1-fresh.jsonl"];
  await import("./app.js?tabs-desktop-provisional-failed-switch");
  await afterBoot();
  await expectTabsMounted();

  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await idle(200);
  expect(provisionalTabIds()).toContain("fresh");
});

test("the discarded input of an empty session is dropped without a prompt", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      {
        sessionId: "fresh",
        sessionFile: "/sessions/w1-fresh.jsonl",
        title: "New session",
      },
    ],
    activeSessionId: "fresh",
  };
  harness.absentSessionFiles = ["/sessions/w1-fresh.jsonl"];
  await import("./app.js?tabs-desktop-provisional-draft");
  await afterBoot();
  await expectTabsMounted();
  const input = document.getElementById("message-input");
  input.value = "half-typed thought";
  input.dispatchEvent(new Event("input", { bubbles: true }));

  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await vi.waitFor(() => expect(provisionalTabIds()).not.toContain("fresh"), { timeout: 3000 });
  // No confirmation dialog was raised for the discarded draft.
  expect(document.querySelector("#dialog-container .dialog")).toBeNull();
});

test("a stale-fact notice invalidates the lights until the facts are re-read", async () => {
  harness.taskFacts = [
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-two",
      pendingRequests: 0,
      running: true,
      outcome: null,
      resultEpoch: 0,
      viewedEpoch: 0,
      failedEpoch: 0,
    },
  ];
  harness.taskSequence = 4;
  await import("./app.js?tabs-desktop-stale-facts");
  const socket = await afterBoot();
  await expectTabsMounted();
  await vi.waitFor(() => expect(dotState("s2")).toBe("working"));
  const reads = socket.frames("runtime_instances").length;

  // The host says a fact was dropped, and the reconciliation read cannot
  // answer: nothing may keep claiming to be live or complete.
  harness.failRuntimeInstances = true;
  socket.reply({ type: "task_facts_stale", reason: "lagged" });
  await vi.waitFor(() => expect(socket.frames("runtime_instances").length).toBeGreaterThan(reads));
  // Known words stay visible while unconfirmed (Dr. Lin 2026-12-07); the
  // summary container still carries the warning.
  await vi.waitFor(() => expect(toolbarText()).toBe(enMessages.tabs.taskStatus.working));
  expect(document.getElementById("header-task-summary").getAttribute("aria-label")).toContain(
    "unconfirmed",
  );
  // The SESSION light keeps its original stale semantics: unknown, not a live
  // claim (spec §2.2.4 / F4); the project rollup keeps the last known colour.
  expect(dotState("s2")).toBe("unknown");
  expect(projectDot("w1")).toBe("working");
});

test("a live-list answer from before an invalidation never lands", async () => {
  harness.taskFacts = [
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-two",
      pendingRequests: 0,
      running: true,
      outcome: null,
      resultEpoch: 0,
      viewedEpoch: 0,
      failedEpoch: 0,
    },
  ];
  harness.taskSequence = 4;
  await import("./app.js?tabs-desktop-inflight-read");
  const socket = await afterBoot();
  await expectTabsMounted();
  await vi.waitFor(() => expect(dotState("s2")).toBe("working"));

  // Hold the read open, then invalidate twice: the answer belongs to a stale
  // generation and must not be applied (spec §2.2.4).
  harness.runtimeInstancesGate = [];
  socket.reply({ type: "task_facts_stale", reason: "lagged" });
  await vi.waitFor(() => expect(harness.runtimeInstancesGate.length).toBeGreaterThan(0));
  socket.reply({ type: "task_facts_stale", reason: "lagged" });
  await idle(80);
  const parked = [...harness.runtimeInstancesGate];
  harness.runtimeInstancesGate.length = 0;
  expect(parked.length).toBeGreaterThan(1);
  // Release the OLDEST answer only: it belongs to an invalidated generation and
  // must be dropped even though it arrives last.
  parked[0].ok();
  await idle(120);
  expect(document.getElementById("header-task-summary").title).toContain("unconfirmed");

  // A later, current read still reconciles: the guard is not a permanent gate.
  harness.runtimeInstancesGate = null;
  socket.reply({ type: "task_facts_stale", reason: "lagged" });
  await vi.waitFor(
    () => expect(document.getElementById("header-task-summary").title).not.toContain("unconfirmed"),
    { timeout: 4000 },
  );
});

test("an incomplete rollup keeps its known colour, still shows the words and says so in the title", async () => {
  harness.taskFacts = [
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-two",
      pendingRequests: 0,
      running: true,
      outcome: null,
      resultEpoch: 0,
      viewedEpoch: 0,
      failedEpoch: 0,
    },
  ];
  harness.taskSequence = 4;
  await import("./app.js?tabs-desktop-incomplete-known");
  const socket = await afterBoot();
  await expectTabsMounted();
  await vi.waitFor(() => expect(toolbarDot()).toBe("working"));

  // A dropped fact makes the rollup unconfirmed: the LAST KNOWN colour and
  // words stay (Dr. Lin 2026-12-07), and the title says unconfirmed.
  harness.failRuntimeInstances = true;
  socket.reply({ type: "task_facts_stale", reason: "lagged" });
  await vi.waitFor(() =>
    expect(document.getElementById("header-task-summary").title).toContain("unconfirmed"),
  );
  // Dr. Lin 2026-12-07: unconfirmed but known keeps the WORDS on the toolbar,
  // not only the colour.
  expect(toolbarText()).toBe(enMessages.tabs.taskStatus.working);
  expect(toolbarDot()).toBe("working");
  expect(projectDot("w1")).toBe("working");
});

test("an unconfirmed rollup with no known state shows no light at all", async () => {
  harness.taskFacts = [];
  await import("./app.js?tabs-desktop-incomplete-unknown");
  const socket = await afterBoot();
  await expectTabsMounted();

  harness.failRuntimeInstances = true;
  socket.reply({ type: "task_facts_stale", reason: "lagged" });
  await idle(150);
  // No grey ring, no placeholder: simply no task light.
  expect(toolbarDot()).toBe("none");
  expect(toolbarText()).toBe("");
  expect(projectDot("w1")).toBeUndefined();
});

test("the connection status keeps its text and has no dot in any state", async () => {
  await import("./app.js?tabs-desktop-connection-text");
  await afterBoot();
  await expectTabsMounted();
  expect(document.getElementById("status-text").textContent).not.toBe("");
  // The indicator element is gone: connection is text only (spec §2.2.4).
  expect(document.getElementById("status-indicator")).toBeNull();
});

test("the tabbed task summary is really visible (no leftover hidden class)", async () => {
  await import("./app.js?tabs-desktop-summary-visible");
  await afterBoot();
  await expectTabsMounted();
  const summary = document.getElementById("header-task-summary");
  // `.hidden { display: none !important }` in style.css: the class must go, not
  // just the property, or production CSS keeps the whole rollup invisible.
  expect(summary.classList.contains("hidden")).toBe(false);
  expect(summary.hidden).toBe(false);
});

test("a dropped connection keeps its own words when the task state updates", async () => {
  await import("./app.js?tabs-desktop-connection-words");
  const socket = await afterBoot();
  await expectTabsMounted();
  expect(document.getElementById("status-text").textContent).toBe(enMessages.status.connected);

  socket.readyState = FakeWebSocket.CLOSED;
  socket.onclose?.({ code: 1006 });
  await vi.waitFor(() =>
    expect(document.getElementById("status-text").textContent).toBe(enMessages.status.disconnected),
  );

  // A run starting afterwards must not turn the connection text into a task
  // word or back into "Connected" (spec A37).
  socket.event(FG_TARGET, { type: "agent_start" });
  await idle(80);
  expect(document.getElementById("status-text").textContent).toBe(enMessages.status.disconnected);
});

test("an unconfirmed rollup explains itself on the summary container, not a hidden dot", async () => {
  await import("./app.js?tabs-desktop-summary-a11y");
  const socket = await afterBoot();
  await expectTabsMounted();

  harness.failRuntimeInstances = true;
  socket.reply({ type: "task_facts_stale", reason: "lagged" });
  await vi.waitFor(() =>
    expect(document.getElementById("header-task-summary").getAttribute("aria-label")).toContain(
      "unconfirmed",
    ),
  );
  // The dot itself stays decorative.
  expect(document.getElementById("header-task-dot")).toBeNull();
});

test("an unreadable runtime list marks the rollup incomplete instead of idle", async () => {
  harness.failRuntimeInstances = true;
  await import("./app.js?tabs-desktop-rollup-unknown");
  await afterBoot();
  await expectTabsMounted();

  // The tab cannot be confirmed as idle, and the toolbar says so in words
  // instead of showing a light that would read as "nothing is happening".
  await vi.waitFor(() => expect(toolbarDot()).toBe("none"), { timeout: 3000 });
  expect(toolbarText()).toBe("");
  expect(document.getElementById("header-task-summary").title).toContain("unconfirmed");
  expect(dotState("s1")).not.toBe("idle");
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

test("restored tabs recover missing titles from their recorded files and persist them", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1 },
      { sessionId: "s2", sessionFile: S2, title: "Already saved" },
    ],
    activeSessionId: "s1",
  };
  harness.savedTitles[S1] = "Recovered title";
  await import("./app.js?tabs-desktop-title-recovery");
  const socket = await afterBoot();
  await vi.waitFor(() =>
    expect(document.querySelector('[data-session-id="s1"] .chat-tab-label')?.textContent).toBe(
      "Recovered title",
    ),
  );
  await vi.waitFor(() =>
    expect(
      socket
        .frames("session_tabs_put")
        .some((frame) =>
          frame.args.tabs.some((tab) => tab.sessionId === "s1" && tab.title === "Recovered title"),
        ),
    ).toBe(true),
  );
  expect(socket.frames("read_saved_session_title").map((frame) => frame.sessionFile)).toEqual([S1]);
});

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

// Dr. Lin field re-test 2026-12-04: after binding an empty project the Files
// tree refreshed BEFORE the client route moved, so the first `list_files` still
// named the project the window had just left. The host authorizes the owner's
// CURRENT binding and refused it (`unauthorized_target`); clicking refresh
// again worked. The route has to move before any workspace-scoped I/O.
test("binding an empty project routes the first file request to it", async () => {
  addedProjectFixture();
  await import("./app.js?tabs-desktop-bind-route-before-io");
  const socket = await afterBoot();
  await expectTabsMounted();
  const before = socket.sent.length;

  await globalThis.__picotSidebar.addProjectViaPicker();
  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}`), {
    timeout: 3000,
  });

  const listFiles = () =>
    socket.sent
      .slice(before)
      .filter((frame) => frame.type === "data_request" && frame.operation === "list_files");
  await vi.waitFor(() => expect(listFiles().length).toBeGreaterThan(0), { timeout: 3000 });
  expect(listFiles()[0].workspaceId).toBe(W2_ID);
  expect(harness.refusedListFiles).toEqual([]);
});

// Dr. Lin field re-test 2026-12-04: reloading an EMPTY project page showed no
// project path, no sidebar highlight, no toolbar and no panels. A
// `/workspaces/<id>` route carries no session, so this document boots with no
// runtime target and nothing pointed the workspace-scoped surfaces at the
// project the registry already lists. The sync must not bind again and must not
// create a session.
test("an empty project page restores its path, highlight and panels", async () => {
  harness.workspaces = [registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = emptyProjectDoc();
  window.history.pushState(null, "", `/workspaces/${W2_ID}`);
  // The page exists because the owner was ALREADY bound to this project by the
  // transition that navigated here; the host still authorizes every data op
  // against that binding.
  harness.boundWorkspaceId = W2_ID;
  await import("./app.js?tabs-desktop-empty-project-page");
  const socket = await afterBoot();

  // The static empty page, not a chat surface.
  await vi.waitFor(
    () => expect(document.body.classList.contains("tabs-empty-project")).toBe(true),
    { timeout: 3000 },
  );
  const row = document.querySelector(`.workspace-group[data-workspace-id="ws:${W2_ID}"]`);
  await vi.waitFor(() => expect(row.classList.contains("tabs-current")).toBe(true), {
    timeout: 3000,
  });
  const indicator = document.getElementById("workspace-indicator");
  expect(indicator.hidden).toBe(false);
  expect(indicator.textContent).toBe(W2);

  // Panels follow the same project, and the request is authorized.
  const listFiles = socket.sent.filter(
    (frame) => frame.type === "data_request" && frame.operation === "list_files",
  );
  await vi.waitFor(() => expect(listFiles.length).toBeGreaterThan(0), { timeout: 3000 });
  expect(listFiles[0].workspaceId).toBe(W2_ID);
  expect(harness.refusedListFiles).toEqual([]);

  // No second bind, no session: reloading the page is not a transition.
  expect(socket.frames("workspace_target_prepare")).toEqual([]);
  expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(0);
});

// ── The project row's menu (Dr. Lin 2026-12-04) ──────────────────────────
// Tabs mode repeats the tab bar's two entries on every project row. The row
// decides the project: a non-current row is entered first (the same serialized
// switch a row click performs), and the action only runs on a proven switch so
// it can never land on the project the window is leaving.
const projectRow = (workspaceId) =>
  document.querySelector(`.workspace-group[data-workspace-id="ws:${workspaceId}"]`);

function openProjectRowMenu(workspaceId) {
  projectRow(workspaceId).querySelector(".workspace-more-actions-btn").click();
  return [...document.querySelectorAll(".context-menu-item")];
}

test("Open session on another project's row enters that project and lists its history", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: "/sessions/w2-b1.jsonl", cwd: W2, name: "Beta session", mtime: 1 },
  ];
  await import("./app.js?tabs-desktop-row-menu-open");
  const socket = await afterBoot();
  await expectTabsMounted();

  const items = openProjectRowMenu(W2_ID);
  expect(items.slice(0, 2).map((node) => node.textContent.trim())).toEqual([
    "Open session",
    "New session",
  ]);
  items[0].click();

  await vi.waitFor(() => expect(projectRow(W2_ID).classList.contains("tabs-current")).toBe(true), {
    timeout: 3000,
  });
  await vi.waitFor(
    () =>
      expect(
        [...document.querySelectorAll(".tabs-open-title")].map((node) => node.textContent.trim()),
      ).toContain("Beta session"),
    { timeout: 3000 },
  );
  // Every history read names the clicked project, never the one it left.
  expect(socket.frames("workspace_sessions").map((frame) => frame.workspaceId)).toEqual([W2_ID]);
});

test("Open session on this window's own row lists this project without a switch", async () => {
  // An empty project, so its history is all still openable.
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  harness.workspaces = [registryRow(W1_ID, W1, "w1")];
  await import("./app.js?tabs-desktop-row-menu-open-current");
  const socket = await afterBoot();
  await vi.waitFor(() => expect(document.getElementById("tabs-empty-state").hidden).toBe(false), {
    timeout: 3000,
  });
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  openProjectRowMenu(W1_ID)[0].click();

  await vi.waitFor(
    () => expect(document.querySelectorAll(".tabs-open-title").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  // Already current: no re-entry, no second bind, the tabs stay as they are.
  expect(socket.frames("workspace_target_prepare").length).toBe(preparesBefore);
  expect(socket.frames("workspace_sessions").map((frame) => frame.workspaceId)).toEqual([W1_ID]);
});

// The click must answer for the ROW it came from, even when a switch to another
// project was already in flight: the pending entry lands first, the row's
// project is re-proven (and re-entered when the entry took the window away),
// and only then does the action run (`forProjectRow`).
test("Open session on the current row survives a switch that was already in flight", async () => {
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: "/sessions/w2-b1.jsonl", cwd: W2, name: "Beta session", mtime: 1 },
  ];
  await import("./app.js?tabs-desktop-row-menu-open-race");
  const socket = await afterBoot();
  await vi.waitFor(() => expect(document.getElementById("tabs-empty-state").hidden).toBe(false), {
    timeout: 3000,
  });

  // W1 is current; the user has already asked for W2 and that entry has not
  // landed yet when the row menu is used in the same tick.
  projectRow(W2_ID).querySelector(".workspace-header").click();
  openProjectRowMenu(W1_ID)[0].click();

  await vi.waitFor(
    () =>
      expect(
        [...document.querySelectorAll(".tabs-open-title")].map((node) => node.textContent.trim()),
      ).toContain("First session"),
    { timeout: 3000 },
  );
  const titles = [...document.querySelectorAll(".tabs-open-title")].map((node) =>
    node.textContent.trim(),
  );
  // The dialog of the project that took over meanwhile would be a wrong answer.
  expect(titles).not.toContain("Beta session");
  expect(projectRow(W1_ID).classList.contains("tabs-current")).toBe(true);
  expect(socket.frames("workspace_sessions").map((frame) => frame.workspaceId)).toEqual([W1_ID]);
});

test("New session on the current row waits out a switch in flight, then starts on the row's project", async () => {
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  // The switch to W2 is issued and held at its bind, so it is provably still in
  // flight when the row menu is used.
  let releaseSwitch;
  harness.bindGate = new Promise((resolve) => {
    releaseSwitch = resolve;
  });
  await import("./app.js?tabs-desktop-row-menu-new-race");
  const socket = await afterBoot();
  await vi.waitFor(() => expect(document.getElementById("tabs-empty-state").hidden).toBe(false), {
    timeout: 3000,
  });
  const preparesBefore = socket.frames("workspace_target_prepare").length;
  const spawns = () =>
    socket.frames("workspace_target_prepare").filter((frame) => frame.args?.forceNewSession);

  projectRow(W2_ID).querySelector(".workspace-header").click();
  openProjectRowMenu(W1_ID)[1].click();

  // The pending bind is on the wire and unanswered: nothing may spawn yet, and
  // least of all against the project that is still taking the window over.
  await vi.waitFor(
    () => expect(socket.frames("workspace_target_prepare").length).toBeGreaterThan(preparesBefore),
    { timeout: 3000 },
  );
  expect(spawns()).toEqual([]);

  releaseSwitch();
  await vi.waitFor(() => expect(spawns()).not.toHaveLength(0), { timeout: 3000 });
  // The spawn belongs to the row's project, never to the one that took over.
  expect(spawns().at(-1).args.targetCwd).toBe(W1);
  await vi.waitFor(() => expect(projectRow(W1_ID).classList.contains("tabs-current")).toBe(true), {
    timeout: 3000,
  });
});

test("a refused switch from that menu opens nothing and keeps the current project", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  // W2 has no open tab, so entering it needs the empty-project binding — and
  // the host refuses it.
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.failBindPaths = [W2];
  await import("./app.js?tabs-desktop-row-menu-refused");
  const socket = await afterBoot();
  await expectTabsMounted();

  openProjectRowMenu(W2_ID)[0].click();

  await vi.waitFor(
    () =>
      expect(document.querySelector(".error-message")?.textContent ?? "").toContain(
        "Failed to switch",
      ),
    { timeout: 3000 },
  );
  // A dialog opened on a failed switch would query the WRONG project.
  expect(document.querySelectorAll(".tabs-open-title")).toHaveLength(0);
  expect(socket.frames("workspace_sessions")).toEqual([]);
  expect(projectRow(W1_ID).classList.contains("tabs-current")).toBe(true);
});

test("New session on another project's row starts that project's session", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  await import("./app.js?tabs-desktop-row-menu-new");
  const socket = await afterBoot();
  await expectTabsMounted();
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  openProjectRowMenu(W2_ID)[1].click();

  await vi.waitFor(
    () => expect(socket.frames("workspace_target_prepare").length).toBeGreaterThan(preparesBefore),
    { timeout: 3000 },
  );
  const prepare = socket.frames("workspace_target_prepare").at(-1);
  // The spawn belongs to the clicked project, not to the one the window was on.
  expect(prepare.args.targetCwd).toBe(W2);
  expect(prepare.args.forceNewSession).toBe(true);
  await vi.waitFor(() => expect(window.location.pathname).toContain(`/workspaces/${W2_ID}`), {
    timeout: 3000,
  });
});

// Dr. Lin field report 2026-12-10: a mirrored project is read-only, but its row
// menu still acted on it — Open listed and New spawned, so this window ended up
// holding a fresh tab of a project another window controlled (one project, two
// controllers). Every entry that acts on the project takes it back first, then
// runs: select the held session (§6), and only a proven take-back continues.
test("Open session on a mirrored project's row takes the project back first", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.sessionsByWorkspace[W1_ID] = [
    { id: "s1", filePath: S1, cwd: W1, name: "First session", mtime: 2 },
    { id: "s2", filePath: S2, cwd: W1, name: "Second session", mtime: 1 },
    // Not open here, so the dialog lists it once the take-back lands.
    { id: "s3", filePath: "/sessions/w1-s3.jsonl", cwd: W1, name: "Third session", mtime: 0 },
  ];
  await import("./app.js?tabs-desktop-mirror-row-open");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  openProjectRowMenu(W1_ID)[0].click();

  await vi.waitFor(
    () => expect(socket.frames("workspace_target_prepare").length).toBeGreaterThan(preparesBefore),
    { timeout: 3000 },
  );
  // The first thing the row does is the take-back: the held session is selected
  // again — not a second controller invented for another window's project.
  const [takeBack] = socket.frames("workspace_target_prepare").slice(preparesBefore);
  expect(takeBack.args.sessionPath).toBe(S1);
  expect(takeBack.args.forceNewSession).toBeFalsy();
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).toBeNull(), {
    timeout: 3000,
  });
  // Control is this window's again, so the action it was asked for finally runs.
  await vi.waitFor(
    () =>
      expect(
        [...document.querySelectorAll(".tabs-open-title")].map((node) => node.textContent.trim()),
      ).toContain("Third session"),
    { timeout: 3000 },
  );
  expect(socket.frames("workspace_sessions").map((frame) => frame.workspaceId)).toEqual([W1_ID]);
});

test("New session on a mirrored project's row takes the project back before spawning", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  await import("./app.js?tabs-desktop-mirror-row-new");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  openProjectRowMenu(W1_ID)[1].click();

  await vi.waitFor(
    () =>
      expect(
        socket
          .frames("workspace_target_prepare")
          .slice(preparesBefore)
          .some((frame) => frame.args?.forceNewSession === true),
      ).toBe(true),
    { timeout: 3000 },
  );
  const prepares = socket.frames("workspace_target_prepare").slice(preparesBefore);
  // Take-back first, spawn second: the new tab lands in the tab set this window
  // just took back, never beside it.
  expect(prepares[0].args.sessionPath).toBe(S1);
  expect(prepares.findIndex((frame) => frame.args?.forceNewSession === true)).toBeGreaterThan(0);
  const spawn = prepares.find((frame) => frame.args?.forceNewSession === true);
  expect(spawn.args.targetCwd).toBe(W1);
  await vi.waitFor(() => expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(3), {
    timeout: 3000,
  });
});

// Settings → Appearance reads the SAVED launch mode, not whatever this window
// sampled: after a relaunch in classic, the select must show classic again.
test("a relaunch in classic shows classic in Settings, not the tabs default", async () => {
  harness.chatInterface = "classic";
  clearAllCookies();
  await import("./app.js?tabs-desktop-settings-reads-saved-mode");
  const socket = await afterBoot();
  await vi.waitFor(() => expect(socket.frames("preference.get").length).toBeGreaterThan(0), {
    timeout: 3000,
  });
  // The launch really is classic: no tab bar was mounted.
  expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(0);

  document.getElementById("settings-btn").click();
  await vi.waitFor(
    () => expect(document.getElementById("settings-chat-interface-mode").value).toBe("classic"),
    { timeout: 3000 },
  );
  // Opening Settings re-reads the saved mode: one read for the launch, one for
  // the panel. A single read means the select still shows the value it sampled
  // before the host handshake, when the DB was not reachable yet.
  expect(
    socket.frames("preference.get").filter((frame) => frame.args?.key === "ui.chatInterface"),
  ).toHaveLength(2);
});

// Saving the mode writes the preference only; the window keeps the mode it
// sampled at launch, so Settings never disagrees with the visible shell.
test("saving classic in Settings never switches the running tabs window", async () => {
  harness.chatInterface = "tabs";
  await import("./app.js?tabs-desktop-settings-save-no-switch");
  const socket = await afterBoot();
  await expectTabsMounted();

  document.getElementById("settings-btn").click();
  await vi.waitFor(
    () => expect(document.getElementById("settings-chat-interface-mode").value).toBe("tabs"),
    { timeout: 3000 },
  );
  const select = document.getElementById("settings-chat-interface-mode");
  select.value = "classic";
  select.dispatchEvent(new Event("change"));

  await vi.waitFor(
    () =>
      expect(
        socket.frames("preference.set").filter((frame) => frame.args?.key === "ui.chatInterface"),
      ).toHaveLength(1),
    { timeout: 3000 },
  );
  expect(
    socket.frames("preference.set").find((frame) => frame.args?.key === "ui.chatInterface").args
      .value,
  ).toBe("classic");
  // No hot switch: the tab bar this window launched with is still mounted.
  expect(document.querySelectorAll(".chat-tab-item").length).toBeGreaterThan(0);
});

// The reverse direction: a saved tabs mode comes back as tabs in Settings.
test("a relaunch in tabs shows tabs in Settings", async () => {
  harness.chatInterface = "tabs";
  clearAllCookies();
  await import("./app.js?tabs-desktop-settings-reads-tabs");
  await afterBoot();
  await expectTabsMounted();

  document.getElementById("settings-btn").click();
  await vi.waitFor(
    () => expect(document.getElementById("settings-chat-interface-mode").value).toBe("tabs"),
    { timeout: 3000 },
  );
});

// A DB that refuses the read is NOT "tabs is saved": the panel says it does not
// know, refuses to write over the unread value, and retries when reopened.
test("an unreadable launch mode shows unknown and retries on the next open", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  harness.chatInterface = "classic";
  clearAllCookies();
  await import("./app.js?tabs-desktop-settings-unreadable");
  const socket = await afterBoot();
  await vi.waitFor(
    () =>
      expect(
        socket.frames("preference.get").filter((frame) => frame.args?.key === "ui.chatInterface"),
      ).toHaveLength(1),
    { timeout: 3000 },
  );

  harness.failChatInterfaceRead = 1;
  document.getElementById("settings-btn").click();
  const select = document.getElementById("settings-chat-interface-mode");
  const note = document.getElementById("settings-chat-interface-mode-note");
  await vi.waitFor(() => expect(select.disabled).toBe(true), { timeout: 3000 });
  // No value is presented as the saved one, and the reason is announced.
  expect(select.value).not.toBe("tabs");
  expect(select.value).not.toBe("classic");
  expect(note.textContent).toBe(enMessages.settings.chat.interfaceModeReadFailed);
  expect(note.getAttribute("role")).toBe("status");
  expect(select.getAttribute("aria-describedby")).toBe("settings-chat-interface-mode-note");

  // A change cannot be written while the stored value is unread.
  select.value = "tabs";
  select.dispatchEvent(new Event("change"));
  expect(
    socket.frames("preference.set").filter((frame) => frame.args?.key === "ui.chatInterface"),
  ).toHaveLength(0);

  // Reopening Settings retries: the saved classic returns and the error clears.
  document.getElementById("settings-btn").click();
  await vi.waitFor(() => expect(select.value).toBe("classic"), { timeout: 3000 });
  expect(select.disabled).toBe(false);
  expect(note.textContent).toBe("");
});

test("a project another window took over becomes a read-only mirror", async () => {
  await import("./app.js?tabs-desktop-mirror-flip");
  const socket = await afterBoot();
  await expectTabsMounted();
  expect(document.querySelector(".tabs-mirror-banner")).toBeNull();
  expect(document.getElementById("message-input").disabled).toBe(false);
  // The fixture starts on W1, so this project's tabs ARE this window's group.
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s1"]')?.classList.contains("active"),
  ).toBe(true);

  // The host's take-over broadcast (`project_control_changed`, Task 1) is the
  // ONLY source of the mirror state: another window now owns this project.
  socket.reply({
    type: "project_control_changed",
    workspaceId: W1_ID,
    sessionId: "s1",
    fromOwner: "native-workspace-w1-uuid",
    toOwner: "native-workspace-w1-uuid-2",
  });

  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  const banner = document.querySelector(".tabs-mirror-banner");
  expect(banner.textContent).toContain(enMessages.workspace.controlTakenOver);
  // Dr. Lin 2026-12-10: focusing the window is the way back, so the banner is a
  // plain notice — control is gone AND how it comes back. No button.
  expect(banner.textContent).toContain(enMessages.workspace.focusToTakeBack);
  expect(banner.querySelector("button")).toBeNull();
  expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(2);
  expect(document.getElementById("message-input").disabled).toBe(true);
  expect(document.getElementById("send-btn").disabled).toBe(true);
});

test("a mirrored project keeps painting its session's live stream", async () => {
  await import("./app.js?tabs-desktop-mirror-stream");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply({
    type: "project_control_changed",
    workspaceId: W1_ID,
    sessionId: "s1",
    fromOwner: "native-workspace-w1-uuid",
    toOwner: "native-workspace-w1-uuid-2",
  });
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());

  // The mirror subscription keeps delivering the taken project's stream. The
  // take-over rebound the runtime, so the frame's instance no longer matches
  // this window's binding and it classifies as background — a mirror must
  // still paint it (design §7), while an unrelated session stays unpainted.
  socket.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    sequence: 9001,
    target: { workspaceId: W1_ID, sessionId: "s1", instanceId: "inst-after-takeover" },
    state: {
      lifecycle: "Working",
      pi: {
        sessionFile: S1,
        isStreaming: true,
        sessionId: "s1",
        model: { provider: "anthropic", id: "claude-test" },
      },
      messages: [{ role: "assistant", content: [{ type: "text", text: "streamed into mirror" }] }],
    },
  });
  await vi.waitFor(() => {
    expect(document.getElementById("messages").textContent).toContain("streamed into mirror");
  });

  // Another project's session is not this window's transcript, mirrored or not.
  socket.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    sequence: 9002,
    target: { workspaceId: W2_ID, sessionId: "b1", instanceId: "inst-b1" },
    state: {
      lifecycle: "Working",
      pi: { sessionFile: "/sessions/w2-b1.jsonl", isStreaming: true, sessionId: "b1" },
      messages: [{ role: "assistant", content: [{ type: "text", text: "other project's run" }] }],
    },
  });
  await idle(200);
  expect(document.getElementById("messages").textContent).not.toContain("other project's run");
});

test("clicking a mirrored tab takes the project back", async () => {
  await import("./app.js?tabs-desktop-mirror-take-back");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply({
    type: "project_control_changed",
    workspaceId: W1_ID,
    sessionId: "s1",
    fromOwner: "native-workspace-w1-uuid",
    toOwner: "native-workspace-w1-uuid-2",
  });
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  // Selecting the mirrored project is the take-back (§6) — the ACTIVE tab
  // included, whose runtime target this window still names.
  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();

  await vi.waitFor(() =>
    expect(socket.frames("workspace_target_prepare").length).toBeGreaterThan(preparesBefore),
  );
  // The host prepared this window's own target again, so it holds control.
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).toBeNull(), {
    timeout: 3000,
  });
  expect(document.getElementById("message-input").disabled).toBe(false);
});

const promptFrames = (socket) =>
  socket.sent.filter(
    (frame) =>
      frame.type === "runtime_request" &&
      frame.command?.type === "prompt" &&
      !String(frame.command.message ?? "").startsWith("/picot-config"),
  );

const typeInto = (text) => {
  const input = document.getElementById("message-input");
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return input;
};

const pressEnter = (input, init = {}) =>
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init }));

const mirrorTakeOver = () => ({
  type: "project_control_changed",
  workspaceId: W1_ID,
  sessionId: "s1",
  fromOwner: "native-workspace-w1-uuid",
  toOwner: "native-workspace-w1-uuid-2",
});

/** A composer that can send: the model list is what the onboarding gate needs. */
async function bootSending() {
  harness.availableModels = [{ provider: "anthropic", id: "claude-test", name: "Test model" }];
  const socket = await afterBoot();
  await expectTabsMounted();
  // The shell asks for the model list a second after the handshake; until it
  // lands the onboarding gate refuses every send, which is not what this tests.
  await vi.waitFor(
    () => expect(socket.sent.some((f) => f.command?.type === "get_available_models")).toBe(true),
    { timeout: 5000 },
  );
  await idle(100);
  return socket;
}

test("a mirrored project's composer sends nothing, steer and follow-up included", async () => {
  await import("./app.js?tabs-desktop-mirror-input-guard");
  const socket = await bootSending();

  // Control: this window's own project sends. Without it the assertions below
  // could pass because nothing was ever sendable.
  pressEnter(typeInto("my own project"));
  await vi.waitFor(() => expect(promptFrames(socket)).toHaveLength(1));
  const sent = promptFrames(socket).length;

  // A live run on the mirrored session: the only state that steers or queues.
  socket.event(FG_TARGET, { type: "agent_start" });
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  await vi.waitFor(() =>
    expect(document.getElementById("send-caret-btn").classList.contains("hidden")).toBe(false),
  );

  // `disabled` is a paint, not the guard: the send path itself must refuse, or
  // any programmatic Enter writes into the other window's runtime.
  const input = typeInto("write into another window's run");
  input.disabled = false;
  pressEnter(input);
  await idle(300);
  expect(promptFrames(socket)).toHaveLength(sent);
  expect(input.value).toBe("write into another window's run");

  // Option/Alt+Enter queues a follow-up: a mirror must not even park it.
  pressEnter(input, { altKey: true });
  await idle(300);
  expect(document.querySelectorAll(".queued-msg")).toHaveLength(0);
  expect(promptFrames(socket)).toHaveLength(sent);

  // The caret beside Send is the same follow-up entry.
  document.getElementById("send-caret-btn").click();
  await idle(300);
  expect(document.querySelectorAll(".queued-msg")).toHaveLength(0);
  expect(promptFrames(socket)).toHaveLength(sent);
});

test("a mirrored project's composer stays guarded after the run settles", async () => {
  await import("./app.js?tabs-desktop-mirror-input-guard-idle");
  const socket = await bootSending();
  socket.event(FG_TARGET, { type: "agent_start" });
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  socket.event(FG_TARGET, { type: "agent_settled" });
  await idle(200);
  const input = typeInto("idle mirror write");
  input.disabled = false;
  pressEnter(input);
  await idle(300);
  expect(promptFrames(socket)).toHaveLength(0);
  expect(input.value).toBe("idle mirror write");
});

test("a mirrored project's queued follow-up does not drain on an idle snapshot", async () => {
  await import("./app.js?tabs-desktop-mirror-drain-guard");
  const socket = await bootSending();
  // Queued while this window still holds the project — the positive control
  // that the queue is reachable at all.
  socket.event(FG_TARGET, { type: "agent_start" });
  await vi.waitFor(() =>
    expect(document.getElementById("send-caret-btn").classList.contains("hidden")).toBe(false),
  );
  pressEnter(typeInto("queued while mine"), { altKey: true });
  await vi.waitFor(() => expect(document.querySelectorAll(".queued-msg")).toHaveLength(1));
  const promptsBefore = promptFrames(socket).length;

  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  // The run ends — the mirror window watches its frames — and the idle snapshot
  // below is what releases a local queue today.
  socket.event(FG_TARGET, { type: "agent_end", messages: [], willRetry: false });
  await idle(50);

  // The mirror subscription keeps delivering the taken runtime's frames, and a
  // take-over leaves the triple unchanged — an idle one must not release this
  // window's queue into a runtime another window now owns.
  socket.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    sequence: 9101,
    target: FG_TARGET,
    state: {
      lifecycle: "Idle",
      pi: { sessionFile: S1, isStreaming: false, sessionId: "s1" },
      messages: [],
    },
  });
  await idle(300);
  expect(promptFrames(socket)).toHaveLength(promptsBefore);
  // The item keeps its place for the take-back.
  expect(document.querySelectorAll(".queued-msg")).toHaveLength(1);
});

test("a mirrored project's frames never open the configuration gate", async () => {
  // Hold every snapshot answer: the gate opens on the first foreground frame of
  // the routing triple, and this test decides which frame may be that one.
  let release = null;
  harness.snapshotGate = new Promise((resolve) => {
    release = resolve;
  });
  await import("./app.js?tabs-desktop-mirror-readiness");
  const socket = await afterBoot();
  await expectTabsMounted();

  // Opening another session of this project re-arms the gate: its deferred
  // configuration reads now wait for a frame proving the NEW triple live.
  document.querySelector('.chat-tab-item[data-session-id="s2"] .chat-tab').click();
  await vi.waitFor(() => expect(window.location.pathname).toContain("/sessions/s2"), {
    timeout: 3000,
  });
  await idle(100);
  expect(globalThis.__picotSessionView.configReady()).toBe(false);

  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());

  // A take-over rebinds owner and generation and leaves the triple intact, so
  // this frame is byte-identical to a foreground one. Identity decides: the
  // project is another window's mirror, and its frames prove nothing about the
  // runtime this window would then address.
  socket.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    sequence: 9102,
    target: S2_TARGET,
    state: {
      lifecycle: "Idle",
      pi: { sessionFile: S2, isStreaming: false, sessionId: "s2" },
      messages: [],
    },
  });
  await idle(300);
  expect(globalThis.__picotSessionView.configReady()).toBe(false);
  release();
});

test("focusing a mirrored window takes the project back", async () => {
  await import("./app.js?tabs-desktop-mirror-focus-take-back");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply({
    type: "project_control_changed",
    workspaceId: W1_ID,
    sessionId: "s1",
    fromOwner: "native-workspace-w1-uuid",
    toOwner: "native-workspace-w1-uuid-2",
  });
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  // Dr. Lin 2026-12-10: the window's own activation is the way back. It issues
  // the same select a tab click does (design §6), so the host rebinds this
  // window's target and the mirror ends with the adoption.
  window.dispatchEvent(new Event("focus"));

  await vi.waitFor(() =>
    expect(socket.frames("workspace_target_prepare").length).toBeGreaterThan(preparesBefore),
  );
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).toBeNull(), {
    timeout: 3000,
  });
  // Control adopted again: the composer is this window's.
  expect(document.getElementById("message-input").disabled).toBe(false);
});

test("Cmd+T waits for project control when focus take-back is still pending", async () => {
  await import("./app.js?tabs-desktop-mirror-new-shortcut");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply(mirrorTakeOver());
  const mirrorBanner = () => document.querySelector(".tabs-mirror-banner");
  await vi.waitFor(() => expect(mirrorBanner()).not.toBeNull());

  const offset = socket.frames("workspace_target_prepare").length;
  const prepares = () => socket.frames("workspace_target_prepare").slice(offset);
  const reply = socket.reply.bind(socket);
  let replyToFocus;
  vi.spyOn(socket, "reply").mockImplementation((frame) => {
    if (frame.type === "host_response" && frame.requestId === prepares()[0]?.requestId) {
      replyToFocus = () => reply(frame);
    } else {
      reply(frame);
    }
  });
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(replyToFocus).toBeTypeOf("function"));
  expect(prepares()[0].args.sessionPath).toBe(S1);

  const shortcut = new KeyboardEvent("keydown", {
    key: "t",
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  document.dispatchEvent(shortcut);
  expect(shortcut.defaultPrevented).toBe(true);
  expect(mirrorBanner()).not.toBeNull();
  await idle(0);
  expect(prepares().filter((frame) => frame.args.forceNewSession)).toEqual([]);

  replyToFocus();
  await vi.waitFor(() => expect(mirrorBanner()).toBeNull());
  await vi.waitFor(() =>
    expect(prepares().filter((frame) => frame.args.forceNewSession)).toHaveLength(1),
  );
  await vi.waitFor(() => expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(3));
});

// Dr. Lin 2026-12-10: a mirror's tab bar is the holder's tab set, live. Before
// this, the mirror kept its own stale copy and only caught up in one batch when
// focus took the project back — so tabs the holder opened or closed were
// invisible here.
const holderTabSet = () => ({
  type: "project_tabs_changed",
  workspaceId: W1_ID,
  tabs: [
    { sessionId: "s2", sessionFile: S2, title: "Second session" },
    { sessionId: "s3", sessionFile: "/sessions/w1-s3.jsonl", title: "Third session" },
  ],
  activeSessionId: "s3",
});

test("a mirrored project's tab bar follows the holder's tab set as it changes", async () => {
  await import("./app.js?tabs-desktop-mirror-tabs-live");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  const putsBefore = harness.tabsPuts.length;
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  socket.reply(holderTabSet());

  // The tab the holder opened appears here, with the label the event carried.
  await vi.waitFor(
    () => expect(document.querySelector('.chat-tab-item[data-session-id="s3"]')).not.toBeNull(),
    { timeout: 3000 },
  );
  // The one it closed is gone — no taking the project back first.
  expect(document.querySelector('.chat-tab-item[data-session-id="s1"]')).toBeNull();
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s3"] .chat-tab-label').textContent,
  ).toBe("Third session");
  // The holder's active session is the one marked here (the banner above the
  // tabs already says this window is read-only), and clicking it is the
  // take-back.
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s3"]').classList.contains("active"),
  ).toBe(true);
  // Watching is all: no runtime is adopted and nothing is written back.
  expect(socket.frames("workspace_target_prepare")).toHaveLength(preparesBefore);
  expect(harness.tabsPuts).toHaveLength(putsBefore);
});

test("a tab pushed into a mirrored project takes the project back when clicked", async () => {
  await import("./app.js?tabs-desktop-mirror-tabs-click");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  socket.reply(holderTabSet());
  await vi.waitFor(
    () => expect(document.querySelector('.chat-tab-item[data-session-id="s3"]')).not.toBeNull(),
    { timeout: 3000 },
  );
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  document.querySelector('.chat-tab-item[data-session-id="s3"] .chat-tab').click();

  await vi.waitFor(
    () => expect(socket.frames("workspace_target_prepare").length).toBeGreaterThan(preparesBefore),
    { timeout: 3000 },
  );
  // Clicking a mirrored tab is still the take-back (§6): the clicked session is
  // the one selected, never the one the stale view happened to have in front.
  const [takeBack] = socket.frames("workspace_target_prepare").slice(preparesBefore);
  expect(takeBack.args.sessionPath).toBe("/sessions/w1-s3.jsonl");
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).toBeNull(), {
    timeout: 3000,
  });
});

// Dr. Lin 2026-12-10: the holder switched tabs, so the session the mirror must
// show changed with it. Nothing else re-reads that session — its runtime is
// already live in the holder and emits nothing — so without this the mirror
// kept the previous tab's transcript under the newly active tab header.
const holderSwitchedToS2 = () => ({
  type: "project_tabs_changed",
  workspaceId: W1_ID,
  tabs: [
    { sessionId: "s1", sessionFile: S1, title: "First session" },
    { sessionId: "s2", sessionFile: S2, title: "Second session" },
  ],
  activeSessionId: "s2",
});

const framesFor = (socket, type, sessionId) =>
  socket.sent.filter((frame) => frame.type === type && frame.target?.sessionId === sessionId);

test("a mirrored project re-reads the session its holder switches to", async () => {
  await import("./app.js?tabs-desktop-mirror-follow-active");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  const subscribesBefore = framesFor(socket, "runtime_subscribe", "s2").length;
  const putsBefore = harness.tabsPuts.length;
  const snapshotsBefore = framesFor(socket, "runtime_snapshot_request", "s2").length;

  socket.reply(holderSwitchedToS2());

  // The mirror asks the new session's live runtime for its state, exactly as a
  // window that held the project would: subscribe, then read.
  await vi.waitFor(
    () =>
      expect(framesFor(socket, "runtime_subscribe", "s2").length).toBeGreaterThan(subscribesBefore),
    { timeout: 3000 },
  );
  await vi.waitFor(
    () =>
      expect(framesFor(socket, "runtime_snapshot_request", "s2").length).toBeGreaterThan(
        snapshotsBefore,
      ),
    { timeout: 3000 },
  );
  expect(framesFor(socket, "runtime_subscribe", "s2").at(-1).target).toEqual(S2_TARGET);
  // Watching is still all this window does: no runtime adopted, nothing saved.
  expect(socket.frames("workspace_target_prepare")).toHaveLength(0);
  expect(harness.tabsPuts).toHaveLength(putsBefore);
});

test("a mirrored project's content follows the session its holder switches to", async () => {
  harness.snapshotMessages = {
    s1: [{ role: "user", content: [{ type: "text", text: "Only session one" }] }],
    s2: [{ role: "user", content: [{ type: "text", text: "Only session two" }] }],
  };
  await import("./app.js?tabs-desktop-mirror-follow-content");
  const socket = await afterBoot();
  await expectTabsMounted();
  await vi.waitFor(() =>
    expect(document.getElementById("messages")?.textContent).toContain("Only session one"),
  );
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());

  socket.reply(holderSwitchedToS2());

  await vi.waitFor(
    () => {
      expect(document.getElementById("messages")?.textContent).toContain("Only session two");
      expect(document.getElementById("messages")?.textContent).not.toContain("Only session one");
    },
    { timeout: 3000 },
  );
  // The switch kept the surface read-only: this is still the holder's session.
  expect(document.getElementById("message-input").disabled).toBe(true);
  expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull();
});

// Dr. Lin 2026-12-10 (review of 47fefd1): the promoted snapshot switched the
// transcript once, but the run's live frames stayed background — bound to the
// holder's runtime — so the mirror froze at the switch while the session it
// shows kept streaming.
test("a mirrored project's live stream follows the session its holder switches to", async () => {
  harness.snapshotMessages = {
    s1: [{ role: "user", content: [{ type: "text", text: "Only session one" }] }],
    s2: [{ role: "user", content: [{ type: "text", text: "Only session two" }] }],
  };
  await import("./app.js?tabs-desktop-mirror-follow-live");
  const socket = await afterBoot();
  await expectTabsMounted();
  await vi.waitFor(() =>
    expect(document.getElementById("messages")?.textContent).toContain("Only session one"),
  );
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  socket.reply(holderSwitchedToS2());
  await vi.waitFor(() =>
    expect(document.getElementById("messages")?.textContent).toContain("Only session two"),
  );

  const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }] });
  socket.event(S2_TARGET, { type: "agent_start" });
  socket.event(S2_TARGET, { type: "message_start", message: assistant("") });
  socket.event(S2_TARGET, {
    type: "message_update",
    message: assistant("First streamed line"),
    assistantMessageEvent: { type: "text_delta", delta: "First streamed line" },
  });
  await vi.waitFor(
    () => expect(document.getElementById("messages")?.textContent).toContain("First streamed line"),
    { timeout: 3000 },
  );
  socket.event(S2_TARGET, {
    type: "message_update",
    message: assistant("First streamed lineSecond streamed line"),
    assistantMessageEvent: { type: "text_delta", delta: "Second streamed line" },
  });
  socket.event(S2_TARGET, {
    type: "message_end",
    message: assistant("First streamed lineSecond streamed line"),
    entryId: "e1",
  });
  await vi.waitFor(
    () =>
      expect(document.getElementById("messages")?.textContent).toContain("Second streamed line"),
    { timeout: 3000 },
  );

  // Watching only, still: no runtime adopted, no tab written, no composer.
  expect(socket.frames("workspace_target_prepare")).toHaveLength(0);
  expect(document.getElementById("message-input").disabled).toBe(true);
  expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull();
});

// Review of 47fefd1 (P2): the promoted snapshot re-points this window's routing
// triple at the holder's session (app.js handleMirrorSync), so a run that is
// already live streams here only while that binding holds. A session that is not
// running yet has no snapshot to arrive: the binding still names the session
// this window held, and the holder's frames for the shown tab were classified
// background — task light only, no transcript.
test("a mirrored project paints a run that starts after its holder switched to it", async () => {
  const S3 = "/sessions/w1-s3.jsonl";
  const S3_TARGET = { workspaceId: W1_ID, sessionId: "s3", instanceId: "inst-three" };
  harness.snapshotMessages = {
    s1: [{ role: "user", content: [{ type: "text", text: "Only session one" }] }],
  };
  await import("./app.js?tabs-desktop-mirror-follow-late-run");
  const socket = await afterBoot();
  await expectTabsMounted();
  await vi.waitFor(() =>
    expect(document.getElementById("messages")?.textContent).toContain("Only session one"),
  );
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());

  // The holder shows a tab whose runtime does not exist yet: nothing to read.
  socket.reply({
    type: "project_tabs_changed",
    workspaceId: W1_ID,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s3", sessionFile: S3, title: "Third session" },
    ],
    activeSessionId: "s3",
  });
  await vi.waitFor(() =>
    expect(
      document.querySelector('.chat-tab-item[data-session-id="s3"]')?.classList.contains("active"),
    ).toBe(true),
  );

  // The holder starts it and the run streams: these frames are the only source
  // of the transcript this mirror will ever have for that tab.
  harness.instances.push({
    workspaceId: W1_ID,
    sessionId: "s3",
    instanceId: "inst-three",
    sessionFile: S3,
    cwd: W1,
    streaming: true,
  });
  const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }] });
  socket.event(S3_TARGET, { type: "agent_start" });
  await idle(100);
  // The run's light belongs to the session the tab header shows. This window's
  // binding still names the session it held, and the frames carry no file, so
  // the shown tab's own record is what keeps the light off the wrong row.
  expect(globalThis.__picotSidebar.streamedFiles()).toEqual([S3]);
  socket.event(S3_TARGET, { type: "message_start", message: assistant("") });
  socket.event(S3_TARGET, {
    type: "message_update",
    message: assistant("Streamed into the third tab"),
    assistantMessageEvent: { type: "text_delta", delta: "Streamed into the third tab" },
  });
  await vi.waitFor(
    () =>
      expect(document.getElementById("messages")?.textContent).toContain(
        "Streamed into the third tab",
      ),
    { timeout: 3000 },
  );
  socket.event(S3_TARGET, {
    type: "message_end",
    message: assistant("Streamed into the third tab"),
    entryId: "e9",
  });
  socket.event(S3_TARGET, { type: "agent_end" });
  socket.event(S3_TARGET, { type: "agent_settled" });
  await idle(100);
  // Settled is the shown session's, never a settlement of the session this
  // window held before the holder switched.
  expect(globalThis.__picotSidebar.streamedFiles()).toEqual([]);
  expect(globalThis.__picotSidebar.unreadFiles()).toEqual([S3]);

  // Read-only throughout: nothing adopted, no tab written, no composer.
  expect(socket.frames("workspace_target_prepare")).toHaveLength(0);
  expect(document.getElementById("message-input").disabled).toBe(true);
  expect(document.querySelectorAll(".queued-msg")).toHaveLength(0);
});

test("a window that holds its project ignores another project's tab push", async () => {
  await import("./app.js?tabs-desktop-tabs-live-not-mirror");
  const socket = await afterBoot();
  await expectTabsMounted();

  socket.reply(holderTabSet());
  await idle(300);

  // Not a mirror: its own tab set is its own, and the push decides nothing.
  expect(document.querySelectorAll(".chat-tab-item")).toHaveLength(2);
  expect(document.querySelector('.chat-tab-item[data-session-id="s3"]')).toBeNull();
  expect(document.querySelector('.chat-tab-item[data-session-id="s1"]')).not.toBeNull();
});
