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
  // Paged-history capability (off unless a test asks for it) and synthetic
  // sidebar search hits.
  historyPaging: false,
  failLastWorkspaceWrite: false,
  lastWorkspaceGate: null,
  sessionFilesGate: null,
  prepareFailGate: null,
  snapshotHistoryMode: null,
  pageHistoryResponder: null,
  searchResults: [],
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
  projectDocReadGatesByKey: {},
  sessionTabsPutGate: null,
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
  gitPullGate: null,
  gitPullResponse: null,
  // A host that cannot answer the per-project tab-count listing.
  failPreferenceList: false,
  // Opt-in model list: without a model the onboarding gate refuses every send,
  // so a test that exercises the send path asks for these first.
  availableModels: null,
  // Opt-in /picot-config catalog answer: lets the picker filter enabled models.
  modelCatalog: null,
  // Per-session snapshot models; an explicit null means pi reports none.
  snapshotModels: {},
  // Per-session get_state models; absent means pi reports no model.
  stateModels: {},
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
  workspaceSessionFiles: {},
  prepareTargets: {},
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
          ...(harness.historyPaging ? { historyPaging: true } : {}),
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
        ...(harness.snapshotHistoryMode ? { historyMode: harness.snapshotHistoryMode } : {}),
        state: {
          lifecycle: "Idle",
          pi: {
            sessionFile:
              harness.workspaceSessionFiles?.[
                `${envelope.target?.workspaceId || ""}/${sessionId}`
              ] ??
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
            model: Object.hasOwn(harness.snapshotModels, sessionId)
              ? harness.snapshotModels[sessionId]
              : { provider: "anthropic", id: "claude-test" },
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
      if (envelope.operation === "read_session_messages_page" && harness.pageHistoryResponder) {
        const reply = harness.pageHistoryResponder(envelope);
        if (reply) {
          this.reply({
            type: "data_response",
            requestId: envelope.requestId,
            operation: "read_session_messages_page",
            ...reply,
          });
          return;
        }
      }
      if (envelope.operation === "search_sessions") {
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          ok: true,
          results: harness.searchResults ?? [],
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
      if (
        envelope.command?.type === "get_state" &&
        harness.stateModels[envelope.target?.sessionId]
      ) {
        this.reply({
          type: "runtime_response",
          requestId: envelope.requestId,
          response: {
            success: true,
            data: { model: harness.stateModels[envelope.target.sessionId] },
          },
        });
        return;
      }
      if (
        harness.modelCatalog &&
        envelope.command?.type === "prompt" &&
        String(envelope.command.message ?? "").startsWith("/picot-config")
      ) {
        const payload = JSON.parse(envelope.command.message.replace("/picot-config", "").trim());
        this.reply({
          type: "runtime_response",
          requestId: envelope.requestId,
          response: { success: true, data: {} },
        });
        const answer = {
          __picotConfig: payload.id,
          ok: true,
          data:
            payload.op === "list_model_catalog"
              ? { providers: harness.modelCatalog }
              : payload.op === "list_scoped_models"
                ? { modelIds: [] }
                : {},
        };
        sequence += 1;
        this.reply({
          type: "runtime_event",
          protocolVersion: 2,
          sequence,
          target: envelope.target,
          event: { type: "extension_ui_request", message: JSON.stringify(answer) },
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
            const heldForProject = harness.projectDocReadGatesByKey?.[envelope.args.key]?.shift();
            const gate =
              heldForProject ??
              (envelope.args.key === `ui.sessionTabs.project.${W2_ID}`
                ? harness.projectDocReadGates.shift()
                : null);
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
          if (envelope.args?.key === "ui.sessionTabs.lastWorkspace" && harness.lastWorkspaceGate) {
            const args = envelope.args;
            harness.lastWorkspaceGate.push({
              args,
              ok: () => {
                harness.tabsPuts.push(args);
                respond({ ok: true, revision: 2 });
              },
              fail: () =>
                this.reply({
                  type: "host_response",
                  requestId: envelope.requestId,
                  ok: false,
                  error: "preference write failed",
                }),
            });
            return;
          }
          if (
            envelope.args?.key === "ui.sessionTabs.lastWorkspace" &&
            harness.failLastWorkspaceWrite
          ) {
            this.reply({
              type: "host_response",
              requestId: envelope.requestId,
              ok: false,
              error: "preference write failed",
            });
            return;
          }
          harness.tabsPuts.push(envelope.args);
          respond({ ok: true, revision: 2 });
          return;
        case "session_tabs_put": {
          const args = envelope.args;
          if (harness.sessionTabsPutGate) {
            const gate = harness.sessionTabsPutGate;
            harness.sessionTabsPutGate = null;
            gate.arrived = true;
            gate.promise.then(() => {
              harness.tabsPuts.push(args);
              respond({ ok: true, revision: 2 });
            });
            return;
          }
          harness.tabsPuts.push(args);
          respond({ ok: true, revision: 2 });
          return;
        }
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
          const statuses = () => {
            const forced = harness.sessionFileStates ? harness.sessionFileStates.shift() : null;
            return paths.map((path) => ({
              path,
              state: harness.unknownSessionFiles.includes(path)
                ? "unknown"
                : harness.absentSessionFiles.includes(path)
                  ? "absent"
                  : (forced ?? "present"),
            }));
          };
          if (harness.sessionFilesGate) {
            harness.sessionFilesGate.push({
              paths: [...paths],
              released: false,
              ok: () => respond({ statuses: statuses() }),
              fail: () =>
                this.reply({
                  type: "host_response",
                  requestId: envelope.requestId,
                  ok: false,
                  error: "session files unavailable",
                }),
            });
            return;
          }
          respond({ statuses: statuses() });
          return;
        }
        case "session_run_observation_get":
          respond({ observation: null, degraded: false });
          return;
        case "workspace_target_prepare": {
          harness.pendingBindWorkspaceId = null;
          const override = harness.prepareTargets?.[envelope.args?.sessionPath];
          if (override) {
            respond({
              classification: "cross",
              transitionGeneration: 200,
              targetOrigin: `${globalThis.location.origin}/workspaces/${override.workspaceId}/sessions/${override.sessionId}`,
              targetWorkspaceId: override.workspaceId,
              targetSessionId: override.sessionId,
              targetInstanceId: override.instanceId,
              targetCwd: override.cwd ?? W1,
            });
            return;
          }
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
            const fail = () =>
              this.reply({
                type: "host_response",
                requestId: envelope.requestId,
                ok: false,
                error: "session file not found",
              });
            const gate = harness.prepareFailGate;
            harness.prepareFailGate = null;
            if (gate) gate.then(fail);
            else fail();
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
          // A cross-project attach (no forceNewSession) reuses the target
          // project's live runtime, as the host does.
          if (
            !envelope.args?.forceNewSession &&
            !envelope.args?.sessionPath &&
            spawnProject &&
            harness.workspaces.length > 1
          ) {
            const reuse = (harness.instances || []).find(
              (instance) => instance.workspaceId === spawnProject.workspaceId,
            );
            if (reuse) {
              respond({
                classification: "cross",
                transitionGeneration: 200,
                targetOrigin: `${globalThis.location.origin}/workspaces/${reuse.workspaceId}/sessions/${reuse.sessionId}`,
                targetWorkspaceId: reuse.workspaceId,
                targetSessionId: reuse.sessionId,
                targetInstanceId: reuse.instanceId,
                targetCwd: envelope.args.targetCwd,
              });
              return;
            }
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
        case "git_pull": {
          const response = harness.gitPullResponse ?? {
            ok: true,
            outcome: {
              remote: "origin",
              branch: "main",
              upstream: "refs/heads/main",
              updated: true,
            },
          };
          const gate = harness.gitPullGate;
          harness.gitPullGate = null;
          if (gate) gate.then(() => respond(response));
          else respond(response);
          return;
        }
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
  spawnSequence = 0;
  ipc.calls.length = 0;
  harness.stopOutcome = "ok";
  harness.chatInterface = "tabs";
  harness.historyPaging = false;
  harness.failLastWorkspaceWrite = false;
  harness.lastWorkspaceGate = null;
  harness.sessionFilesGate = null;
  harness.prepareFailGate = null;
  harness.snapshotHistoryMode = null;
  harness.pageHistoryResponder = null;
  harness.searchResults = [];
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
  harness.modelCatalog = null;
  harness.snapshotModels = {};
  harness.stateModels = {};
  harness.instancesOnCommit = [];
  harness.failPreparePaths = [];
  harness.failBindPaths = [];
  harness.workspaceListGate = null;
  harness.snapshotGate = null;
  harness.bindGate = null;
  harness.pickPath = null;
  harness.addedWorkspace = null;
  harness.sessionFilesById = { fresh: "/sessions/w1-fresh.jsonl" };
  harness.workspaceSessionFiles = {};
  harness.prepareTargets = {};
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
  harness.projectDocReadGatesByKey = {};
  harness.sessionTabsPutGate = null;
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
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.CSS = { escape: (value) => String(value) };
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

test("the first session opened in an empty project sizes the composer to two rows", async () => {
  // A project with no open tab hides `.input-area` (tabs-empty-project), so a
  // composer measured during that first adoption reads scrollHeight = 0. That
  // hidden measurement must never be pinned as the composer's fixed height.
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  await bootApp();
  await afterBoot();
  const empty = document.getElementById("tabs-empty-state");
  await vi.waitFor(() => expect(empty.hidden).toBe(false), { timeout: 10000 });
  const input = document.getElementById("message-input");
  Object.defineProperty(input, "scrollHeight", {
    configurable: true,
    get: () => (document.body.classList.contains("tabs-empty-project") ? 0 : 62),
  });

  document.querySelector('#session-tab-bar [data-action="open"]').click();
  await vi.waitFor(
    () => expect(document.querySelectorAll(".tabs-open-title").length).toBeGreaterThan(0),
    { timeout: 10000 },
  );
  [...document.querySelectorAll(".tabs-open-title")]
    .find((element) => element.textContent.includes("First session"))
    .click();

  await vi.waitFor(() =>
    expect(document.body.classList.contains("tabs-empty-project")).toBe(false),
  );
  expect(input.value).toBe("");
  expect(input.style.height).toBe("62px");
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
      expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s1`);
      expect(document.querySelector(".tabs-current")?.dataset.workspaceId).toBe(`ws:${W1_ID}`);
      expect(document.getElementById("workspace-indicator")?.textContent).toBe(W1);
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

test("switching tabs keeps a restored announced-path record until the user closes it", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      // A restored announced path that is absent on disk could be a draft OR a
      // history file later deleted; an adopted record is never auto-retired.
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
  await vi.waitFor(() => expect(provisionalTabIds()).toContain("s1"), { timeout: 3000 });
  await idle(120);
  // It stayed open: absence plus having been adopted cannot prove it never landed.
  expect(provisionalTabIds()).toContain("fresh");
  // Only the user's explicit close removes it.
  document.querySelector('.chat-tab-item[data-session-id="fresh"] .chat-tab-close').click();
  await vi.waitFor(() => expect(provisionalTabIds()).not.toContain("fresh"), { timeout: 3000 });
});

test("switching projects closes an in-window spawn draft and writes the source set", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.tabsDoc = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  };
  harness.projectDocs = {
    [`ui.sessionTabs.project.${W2_ID}`]: { revision: 1, tabs: [], activeSessionId: null },
  };
  await import("./app.js?tabs-desktop-provisional-cross-project");
  await afterBoot();
  await expectTabsMounted();
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            Array.isArray(put.tabs) &&
            put.tabs.some((tab) => String(tab.sessionId).startsWith("spawn-")),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const draftId = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1)
    .tabs.find((tab) => String(tab.sessionId).startsWith("spawn-")).sessionId;

  [...document.querySelectorAll(".workspace-header")]
    .find((header) => header.textContent.includes("w2"))
    .click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            Array.isArray(put.tabs) &&
            !put.tabs.some((tab) => tab.sessionId === draftId),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  // The source project really was written: the draft is gone, the kept tab stays.
  const written = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1);
  expect(written).toBeDefined();
  expect(written.tabs.map((tab) => tab.sessionId)).not.toContain(draftId);
  expect(written.tabs.map((tab) => tab.sessionId)).toContain("s1");
  expect(provisionalTabIds()).toEqual([]);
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

test("the discarded input of an in-window spawn draft is dropped without a prompt", async () => {
  harness.tabsDoc = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  };
  await import("./app.js?tabs-desktop-provisional-draft");
  await afterBoot();
  await expectTabsMounted();
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () => expect(provisionalTabIds().some((id) => id.startsWith("spawn-"))).toBe(true),
    { timeout: 3000 },
  );
  const draftId = provisionalTabIds().find((id) => id.startsWith("spawn-"));
  const input = document.getElementById("message-input");
  input.value = "half-typed thought";
  input.dispatchEvent(new Event("input", { bubbles: true }));

  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await vi.waitFor(() => expect(provisionalTabIds()).not.toContain(draftId), { timeout: 3000 });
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

test("pull sends the click generation and drops a late result after a workspace switch", async () => {
  harness.gitStatus = { branch: "main", changes: 0 };
  let releasePull;
  harness.gitPullGate = new Promise((resolve) => {
    releasePull = resolve;
  });
  harness.gitPullResponse = { ok: false, error: "pull_dirty" };
  await import("./app.js?tabs-desktop-git-pull");
  const socket = await afterBoot();
  await expectTabsMounted();
  await vi.waitFor(() => expect(socket.frames("git_status").length).toBeGreaterThan(0), {
    timeout: 10000,
  });
  await vi.waitFor(() => expect(document.querySelector(".git-panel-pull")).not.toBeNull(), {
    timeout: 10000,
  });

  document.querySelector(".git-panel-pull").click();
  await vi.waitFor(() => expect(socket.frames("git_pull")).toHaveLength(1), {
    timeout: 10000,
  });
  expect(socket.frames("git_pull")[0].args).toEqual({ workspaceGeneration: 9 });
  expect(document.querySelector(".git-panel-pull").disabled).toBe(true);

  socket.reply({ type: "owner_bootstrap", workspaceGeneration: 10, instances: [] });
  await vi.waitFor(() => expect(document.querySelector(".git-panel-pull").disabled).toBe(false), {
    timeout: 10000,
  });
  releasePull();
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(document.querySelector(".git-panel-pull-error")).toBeNull();
  expect(document.querySelector(".git-panel-pull-result")).toBeNull();
});

test("switching to an empty project clears the previous workspace pull state", async () => {
  addedProjectFixture();
  harness.gitStatus = { branch: "main", changes: 0 };
  harness.gitPullResponse = {
    ok: true,
    outcome: {
      remote: "origin",
      branch: "main",
      upstream: "refs/heads/main",
      updated: true,
    },
  };
  await import("./app.js?tabs-desktop-empty-project-clears-pull");
  const socket = await afterBoot();
  await expectTabsMounted();
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  await vi.waitFor(() => expect(socket.frames("git_status").length).toBeGreaterThan(0), {
    timeout: 10000,
  });
  await vi.waitFor(() => expect(document.querySelector(".git-panel-pull")).not.toBeNull(), {
    timeout: 10000,
  });

  document.querySelector(".git-panel-pull").click();
  await vi.waitFor(() => expect(document.querySelector(".git-panel-pull-result")).not.toBeNull(), {
    timeout: 10000,
  });

  await globalThis.__picotSidebar.addProjectViaPicker();
  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}`), {
    timeout: 10000,
  });
  await vi.waitFor(
    () => {
      expect(document.querySelector(".git-panel-pull-result")).toBeNull();
      expect(document.querySelector(".git-panel-pull")?.disabled).toBe(false);
    },
    { timeout: 10000 },
  );

  let releasePull;
  harness.gitPullGate = new Promise((resolve) => {
    releasePull = resolve;
  });
  harness.gitPullResponse = { ok: false, error: "pull_dirty" };
  document.querySelector(".git-panel-pull").click();
  await vi.waitFor(() => expect(socket.frames("git_pull")).toHaveLength(2), { timeout: 10000 });
  expect(document.querySelector(".git-panel-pull").disabled).toBe(true);

  document
    .querySelector(`.workspace-group[data-workspace-id="ws:${W1_ID}"] .workspace-header`)
    .click();
  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W1_ID}`), {
    timeout: 10000,
  });
  await vi.waitFor(
    () => {
      expect(document.querySelector(".git-panel-pull")?.disabled).toBe(false);
      expect(document.querySelector(".git-panel-pull-error")).toBeNull();
      expect(document.querySelector(".git-panel-pull-result")).toBeNull();
    },
    { timeout: 10000 },
  );

  releasePull();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(document.querySelector(".git-panel-pull-error")).toBeNull();
  expect(document.querySelector(".git-panel-pull-result")).toBeNull();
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

test("the successor project row expands when it lands after a close", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = emptyProjectDoc();
  await import("./app.js?tabs-desktop-close-successor-expands");
  await afterBoot();
  await expectTabsMounted();
  expect(globalThis.__picotSidebar.isWorkspaceExpanded(W2_ID)).toBe(false);

  harness.workspaces = [registryRow(W2_ID, W2, "w2")];
  await closeProjectFromSidebar(W1_ID);
  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}`), {
    timeout: 3000,
  });
  await vi.waitFor(() => expect(globalThis.__picotSidebar.isWorkspaceExpanded(W2_ID)).toBe(true), {
    timeout: 3000,
  });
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

async function waitClassicProjects(waitForRowId = W1_ID) {
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W1_ID), {
    timeout: 3000,
  });
  await vi.waitFor(
    () => expect(document.getElementById("workspace-indicator")?.textContent).toBe(W1),
    { timeout: 3000 },
  );
  await vi.waitFor(
    () =>
      expect(
        globalThis.__picotSidebar
          .projects()
          .some((item) => String(item.workspaceId).includes(waitForRowId)),
      ).toBe(true),
    { timeout: 3000 },
  );
}

// Dr. Lin's rule: opening/registering a project always enters its static page.
// Classic registration must bind the project empty — a spawned runtime without
// a session file makes the host refuse every later open of that project's
// history ("runtime identity for this session is unverified; retry").
test("classic: adding a project binds it empty and shows the static welcome without spawning", async () => {
  addedProjectFixture();
  const socket = await bootClassic(() => import("./app.js?classic-add-project-empty"));
  const preparesBefore = socket.frames("workspace_target_prepare").length;

  await globalThis.__picotSidebar.addProjectViaPicker();

  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}`), {
    timeout: 3000,
  });
  await vi.waitFor(
    () =>
      expect(document.querySelector("#messages .welcome-workspace")?.textContent).toContain("/w2"),
    { timeout: 3000 },
  );

  // Only a bindOnly prepare: the added project becomes the window's project
  // and shows its static welcome page; no runtime is spawned.
  const prepares = socket.frames("workspace_target_prepare").slice(preparesBefore);
  expect(prepares.map((frame) => frame.args?.bindOnly)).toEqual([true]);
  expect(prepares.filter((frame) => frame.args?.forceNewSession === true)).toEqual([]);
  expect(prepares[0].args.targetCwd).toBe(W2);
  expect(harness.boundWorkspaceId).toBe(W2_ID);
  expect(document.getElementById("message-input").disabled).toBe(true);
  expect(
    globalThis.__picotSidebar.projects().some((item) => String(item.workspaceId).includes(W2_ID)),
  ).toBe(true);
});

test("classic: opening the added project's history after registration succeeds", async () => {
  addedProjectFixture({
    snapshotMessages: {
      b1: [
        { role: "user", content: [{ type: "text", text: "hello from w2" }] },
        { role: "assistant", content: [{ type: "text", text: "w2 reply" }] },
      ],
    },
  });
  const socket = await bootClassic(() => import("./app.js?classic-add-project-history"));

  await globalThis.__picotSidebar.addProjectViaPicker();
  await vi.waitFor(() => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}`), {
    timeout: 3000,
  });
  await vi.waitFor(() => expect(classicRow(W2_B1)).not.toBeNull(), { timeout: 3000 });

  const preparesBefore = socket.frames("workspace_target_prepare").length;
  classicRow(W2_B1).click();

  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}/sessions/b1`),
    { timeout: 3000 },
  );
  // The history open prepares by sessionPath on a project with no spawned
  // runtime — the host fail-closed guard is never tripped.
  const opens = socket.frames("workspace_target_prepare").slice(preparesBefore);
  expect(opens).toHaveLength(1);
  expect(opens[0].args?.sessionPath).toBe(W2_B1);
  expect(opens[0].args?.forceNewSession).toBe(false);
  expect(socket.frames("workspace_target_prepare").some((f) => f.args?.forceNewSession)).toBe(
    false,
  );
  expect(document.getElementById("messages").textContent).not.toContain("unverified");
});

test("classic: a workspace-only route with no open tab renders the static welcome", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = emptyProjectDoc();
  // No live runtime: the page boots from the registry row alone.
  harness.instances = [];
  const socket = await bootClassic(() => import("./app.js?classic-workspace-only-empty"), {
    route: `/workspaces/${W1_ID}`,
    noBootstrap: true,
  });

  await vi.waitFor(
    () =>
      expect(document.querySelector("#messages .welcome-workspace")?.textContent).toContain("/w1"),
    { timeout: 3000 },
  );
  // The empty project keeps its workspace-only route, renders the static
  // welcome and opens no session (composer inert until a session is opened).
  await vi.waitFor(() => expect(document.getElementById("message-input").disabled).toBe(true), {
    timeout: 3000,
  });
  expect(window.location.pathname).toBe(`/workspaces/${W1_ID}`);
  expect(socket.frames("workspace_target_prepare")).toEqual([]);
});

test("classic: closing the foreground project navigates to the landing page", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  await bootClassic(() => import("./app.js?classic-close-foreground-landing"));
  await waitClassicProjects();
  const landed = trackLandingNavigation();

  await closeProjectFromSidebar(W1_ID);

  await vi.waitFor(() => expect(landed).toHaveLength(1), { timeout: 3000 });
  expect(new URL(landed[0]).pathname).toBe("/");
  expect(
    globalThis.__picotSidebar.projects().some((item) => String(item.workspaceId).includes(W1_ID)),
  ).toBe(false);
});

test("classic: closing a background project only drops its row", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  await bootClassic(() => import("./app.js?classic-close-background-row"));
  await waitClassicProjects(W2_ID);
  const landed = trackLandingNavigation();

  await closeProjectFromSidebar(W2_ID);
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(landed).toEqual([]);
  expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s1`);
  expect(
    globalThis.__picotSidebar.projects().some((item) => String(item.workspaceId).includes(W2_ID)),
  ).toBe(false);
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W1_ID);
});

test("classic: another window closing this project sends it to landing", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  const socket = await bootClassic(() => import("./app.js?classic-close-other-window-landing"));
  await waitClassicProjects();
  const landed = trackLandingNavigation();

  harness.workspaces = [registryRow(W2_ID, W2, "w2")];
  socket.reply({ type: "registry_changed", reason: "removed", workspaceId: W1_ID });

  await vi.waitFor(() => expect(landed).toHaveLength(1), { timeout: 3000 });
  expect(new URL(landed[0]).pathname).toBe("/");
  expect(
    globalThis.__picotSidebar.projects().some((item) => String(item.workspaceId).includes(W1_ID)),
  ).toBe(false);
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

// ── Classic mode: the sidebar rows are the open session set ───────────────
test("classic: a history row click opens it in the shared set and adopts once", async () => {
  harness.chatInterface = "classic";
  document.cookie = "picot-chat-interface-applied=classic; path=/";
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  };
  await import("./app.js?classic-open-row");
  const socket = await afterBoot();
  await globalThis.__picotSidebar.expandWorkspace(W1_ID);
  await vi.waitFor(
    () => expect(document.querySelector(`.session-item[data-file-path="${S2}"]`)).not.toBeNull(),
    { timeout: 3000 },
  );
  const preparesBefore = socket.frames("workspace_target_prepare").length;
  document.querySelector(`.session-item[data-file-path="${S2}"]`).click();
  await vi.waitFor(
    () => expect(harness.tabsPuts.some((put) => put?.activeSessionId === "s2")).toBe(true),
    { timeout: 3000 },
  );
  // One adoption for this click (and its post-adoption sync never re-prepares).
  const prepares = socket.frames("workspace_target_prepare").slice(preparesBefore);
  expect(prepares).toHaveLength(1);
  expect(prepares[0].args?.sessionPath).toBe(S2);
  const row = document.querySelector(`.session-item[data-file-path="${S2}"]`);
  await vi.waitFor(() => expect(row.classList.contains("session-open")).toBe(true), {
    timeout: 3000,
  });
  expect(row.classList.contains("active")).toBe(true);
});

async function bootClassic(
  loadApp,
  { tabs = null, activeSessionId = null, route = null, noBootstrap = false } = {},
) {
  harness.chatInterface = "classic";
  document.cookie = "picot-chat-interface-applied=classic; path=/";
  if (noBootstrap) {
    const baseFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input) => {
      if (String(input).startsWith("/v2/bootstrap")) {
        return new Response(JSON.stringify({}), { status: 404 });
      }
      return baseFetch(input);
    });
  }
  if (tabs) {
    harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
      revision: 1,
      tabs,
      activeSessionId,
    };
  }
  if (route) window.history.pushState(null, "", route);
  await loadApp();
  const socket = await afterBoot();
  await vi.waitFor(() => expect(globalThis.__picotSidebar).toBeDefined(), { timeout: 3000 });
  await vi.waitFor(() => expect(globalThis.__picotSessionView.classicReady()).toBe(true), {
    timeout: 3000,
  });
  return socket;
}

async function expandClassicWorkspace(workspaceId = W1_ID) {
  await globalThis.__picotSidebar.expandWorkspace(workspaceId);
  await vi.waitFor(
    () =>
      expect(
        document.querySelector(
          `.session-item[data-file-path="${S1}"], .session-item[data-file-path="${S2}"]`,
        ),
      ).not.toBeNull(),
    { timeout: 3000 },
  );
}

function classicRow(filePath) {
  return document.querySelector(`.session-item[data-file-path="${filePath}"]`);
}

function classicRowMenu(filePath) {
  const row = classicRow(filePath);
  expect(row).not.toBeNull();
  row.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  return [...document.querySelectorAll(".sidebar-context-menu .context-menu-item")];
}

const waitClassic = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

test("classic: a repeated select never adds a duplicate tab or a second prepare", async () => {
  const socket = await bootClassic(() => import("./app.js?classic-repeat-select"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  // The saved tab joined the history rows as one opened row.
  await vi.waitFor(() => expect(classicRow(S2)).not.toBeNull(), { timeout: 3000 });
  classicRow(S2).click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some((put) => put?.activeSessionId === "s2" && put?.workspaceId === W1_ID),
      ).toBe(true),
    { timeout: 3000 },
  );
  const preparesAfterFirst = socket.frames("workspace_target_prepare").length;
  classicRow(S2).click();
  await waitClassic(150);
  const lastPut = harness.tabsPuts.filter((put) => put?.workspaceId === W1_ID).at(-1);
  expect(lastPut.tabs.map((tab) => tab.sessionId)).toEqual(["s1", "s2"]);
  expect(socket.frames("workspace_target_prepare").length).toBe(preparesAfterFirst);
});

test("classic: closing the current row moves to its right neighbour, then to the left", async () => {
  await bootClassic(() => import("./app.js?classic-close-neighbour"), {
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  await vi.waitFor(() => expect(classicRow(S1).dataset.state).toBe("idle"), { timeout: 3000 });

  // Close the active s1: the neighbour is s2, and s2 is really activated.
  const labels = classicRowMenu(S1).map((button) => button.textContent);
  expect(labels).toContain(enMessages.tabs.openClose);
  expect(labels).not.toContain(enMessages.sidebar.rename);
  document.querySelectorAll(".sidebar-context-menu .context-menu-item").forEach((button) => {
    if (button.textContent === enMessages.tabs.openClose) button.click();
  });
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s2`),
    { timeout: 3000 },
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID && put?.activeSessionId === "s2" && put?.tabs?.length === 1,
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  expect(ipc.calls.some((call) => call.command === "daemon_agent_stop")).toBe(true);

  // Close the last one: it has a left neighbour only when another exists; here
  // the set becomes empty and the static welcome replaces the old chat.
  classicRowMenu(S2);
  document.querySelectorAll(".sidebar-context-menu .context-menu-item").forEach((button) => {
    if (button.textContent === enMessages.tabs.openClose) button.click();
  });
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID && put?.tabs?.length === 0 && put?.activeSessionId === null,
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  await vi.waitFor(() => expect(document.getElementById("message-input").disabled).toBe(true), {
    timeout: 3000,
  });
  expect(document.querySelector(".session-item.active")).toBeNull();
  // No session was created to fill the empty set.
  const spawns = harness.tabsPuts.some((put) =>
    (put?.tabs || []).some((tab) => String(tab.sessionId).startsWith("spawn-")),
  );
  expect(spawns).toBe(false);
});

test("classic: closing a middle tab chooses the left neighbour when no right one exists", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1")];
  harness.sessionsByWorkspace[W1_ID] = [
    { id: "s1", filePath: S1, cwd: W1, name: "First session", mtime: 3 },
    { id: "s2", filePath: S2, cwd: W1, name: "Second session", mtime: 2 },
  ];
  await bootClassic(() => import("./app.js?classic-close-left-neighbour"), {
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s2",
  });
  await expandClassicWorkspace();
  classicRowMenu(S2);
  document.querySelectorAll(".sidebar-context-menu .context-menu-item").forEach((button) => {
    if (button.textContent === enMessages.tabs.openClose) button.click();
  });
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s1`),
    { timeout: 3000 },
  );
});

test("classic: cold start expands only the active session's project", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: W2_B1, cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "b1", sessionFile: W2_B1, title: "Beta session" }],
    activeSessionId: "b1",
  };
  await bootClassic(() => import("./app.js?classic-auto-expand-open-sessions"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  const headerFor = (workspaceId) =>
    document.querySelector(
      `.workspace-group[data-workspace-id="ws:${workspaceId}"] .workspace-header`,
    );

  // Only the foreground project (the restored active session's owner)
  // expands; a background project with a stored open set stays collapsed —
  // its open count badge is the visible hint, not forced expansion.
  await vi.waitFor(() => expect(headerFor(W1_ID)?.getAttribute("aria-expanded")).toBe("true"), {
    timeout: 3000,
  });
  expect(headerFor(W2_ID)?.getAttribute("aria-expanded")).toBe("false");
});

test("classic: opening a session expands its project row and a later collapse sticks", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1")];
  await bootClassic(() => import("./app.js?classic-open-expands-project"), {
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  const header = () =>
    document.querySelector(`.workspace-group[data-workspace-id="ws:${W1_ID}"] .workspace-header`);
  await vi.waitFor(() => expect(header()?.getAttribute("aria-expanded")).toBe("true"), {
    timeout: 3000,
  });
  header().click();
  expect(header()?.getAttribute("aria-expanded")).toBe("false");

  // The loaded rows still exist (hidden) under the collapsed group; opening
  // one runs openClassicSession and must expand its project row again.
  classicRow(S2).click();
  await vi.waitFor(() => expect(header()?.getAttribute("aria-expanded")).toBe("true"), {
    timeout: 3000,
  });
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some((put) => put?.workspaceId === W1_ID && put?.activeSessionId === "s2"),
      ).toBe(true),
    { timeout: 3000 },
  );

  // The expand is one-shot at the open event: collapsing afterwards sticks.
  header().click();
  expect(header()?.getAttribute("aria-expanded")).toBe("false");
  await waitClassic(120);
  expect(header()?.getAttribute("aria-expanded")).toBe("false");
});

test("classic: startup restores only the stored active session, without spawning", async () => {
  // No live runtime yet: the restored active is spawned by its own select.
  harness.instances = [];
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "s2",
      instanceId: "inst-two",
      sessionFile: S2,
      cwd: W1,
      streaming: false,
    },
  ];
  const socket = await bootClassic(() => import("./app.js?classic-restore-active"), {
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s2",
    route: `/workspaces/${W1_ID}`,
    noBootstrap: true,
  });
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s2`),
    { timeout: 3000 },
  );
  const prepares = socket.frames("workspace_target_prepare");
  expect(prepares.map((frame) => frame.args?.sessionPath)).toEqual([S2]);
  expect(prepares.some((frame) => frame.args?.forceNewSession)).toBe(false);
});

test("classic: an explicit route wins over the stored active session", async () => {
  const socket = await bootClassic(() => import("./app.js?classic-route-wins"), {
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s2",
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some((put) => put?.workspaceId === W1_ID && put?.activeSessionId === "s1"),
      ).toBe(true),
    { timeout: 3000 },
  );
  expect(socket.frames("workspace_target_prepare")).toEqual([]);
});

test("classic: a failed select keeps the row unread and the previous row current", async () => {
  const socket = await bootClassic(() => import("./app.js?classic-failed-select-unread"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  // A background run finishes on s2: the unread light is on before the click.
  const target2 = { workspaceId: W1_ID, sessionId: "s2", instanceId: "inst-two" };
  socket.event(target2, { type: "agent_start" });
  socket.event(target2, { type: "agent_end" });
  await vi.waitFor(() => expect(globalThis.__picotSidebar.unreadFiles()).toContain(S2), {
    timeout: 3000,
  });
  await vi.waitFor(() => expect(classicRow(S2).dataset.state).toBe("unread"), { timeout: 3000 });

  harness.failPreparePaths.push(S2);
  classicRow(S2).click();
  await vi.waitFor(
    () =>
      expect(document.getElementById("messages").textContent).toContain("Failed to switch session"),
    { timeout: 3000 },
  );
  await vi.waitFor(() => expect(globalThis.__picotSidebar.unreadFiles()).toContain(S2), {
    timeout: 3000,
  });
  expect(sidebarActiveRow()).toBe(S1);
});

function sidebarActiveRow() {
  return document.querySelector(".session-item.active")?.dataset.filePath ?? null;
}

test("classic: a Windows session row reads unread state saved under a path alias", async () => {
  const file = "C:/Pi/Sessions/Second.jsonl";
  localStorage.setItem(
    "pi-studio-unread",
    JSON.stringify([String.raw`\\?\c:\pi\sessions\second.jsonl`]),
  );
  harness.sessionsByWorkspace[W1_ID] = [
    { id: "s1", filePath: S1, cwd: W1, name: "first", mtime: 2 },
    { id: "s2", filePath: file, cwd: W1, name: "second", mtime: 1 },
  ];
  await bootClassic(() => import("./app.js?classic-windows-unread-alias"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  await vi.waitFor(() => expect(classicRow(file)?.dataset.state).toBe("unread"));
});

test("classic: host task facts outrank a stale failed attention light", async () => {
  localStorage.setItem("pi-studio-unread", JSON.stringify([S2]));
  const socket = await bootClassic(() => import("./app.js?classic-task-facts-priority"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  await vi.waitFor(() => expect(classicRow(S2)).not.toBeNull(), { timeout: 3000 });

  // No task fact for s2: the sidebar's own unread mark still paints green.
  await vi.waitFor(() => expect(classicRow(S2).dataset.state).toBe("unread"), { timeout: 3000 });

  // A failed background run: the legacy red attention is on.
  socket.event(S2_TARGET, {
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "boom" },
  });
  socket.event(S2_TARGET, { type: "agent_end" });
  await vi.waitFor(() => expect(classicRow(S2).dataset.state).toBe("failed"), { timeout: 3000 });

  // Host facts say the result was viewed and nothing runs: the task
  // projection is idle, so the row must not keep painting legacy red.
  socket.reply({
    type: "session_task_fact",
    incarnation: "daemon-a",
    workspaceId: W1_ID,
    sessionId: "s2",
    instanceId: "inst-two",
    pendingRequests: 0,
    running: false,
    outcome: "finished",
    resultEpoch: 1,
    viewedEpoch: 1,
    failedEpoch: 0,
    sequence: 5,
  });
  await vi.waitFor(() => expect(classicRow(S2).dataset.state).toBe("none"), { timeout: 3000 });
  expect(classicRow(S2).classList.contains("session-open")).toBe(false);
});

test("classic: a cross-project New chat forces a fresh session and grows that project's open set", async () => {
  harness.workspaces = [
    { workspaceId: W1_ID, canonicalPath: W1, displayName: "w1", pinned: false },
    { workspaceId: W2_ID, canonicalPath: W2, displayName: "w2", pinned: false },
  ];
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: "/sessions/w2-b1.jsonl", cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.instances.push({
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    sessionFile: "/sessions/w2-b1.jsonl",
    cwd: W2,
    streaming: false,
  });
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "b1", sessionFile: "/sessions/w2-b1.jsonl", title: "Beta session" }],
    activeSessionId: "b1",
  };
  const socket = await bootClassic(() => import("./app.js?classic-cross-project-new-chat"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  const w2Group = () =>
    [...document.querySelectorAll(".workspace-group")].find((group) =>
      group.querySelector(".workspace-name")?.textContent?.startsWith("w2"),
    );
  await vi.waitFor(() => expect(w2Group()).toBeTruthy(), { timeout: 3000 });
  await vi.waitFor(
    () => expect(w2Group().querySelector(".workspace-count").textContent).toBe("1"),
    {
      timeout: 3000,
    },
  );

  w2Group()
    .querySelector(".workspace-header")
    .dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  const item = [...document.querySelectorAll(".sidebar-context-menu .context-menu-item")].find(
    (button) => button.textContent === enMessages.tabs.newAction,
  );
  expect(item).toBeTruthy();
  item.click();

  await vi.waitFor(
    () => expect(socket.frames("workspace_target_prepare").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  const prepare = socket.frames("workspace_target_prepare").at(-1);
  // Even though w2 already has a live runtime (b1), New chat spawns a new one.
  expect(prepare.args).toMatchObject({
    targetCwd: W2,
    forceNewSession: true,
    reuseExisting: false,
  });
  const isSpawn = (tab) => String(tab?.sessionId || "").startsWith("spawn-");
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) => put?.workspaceId === W2_ID && (put?.tabs || []).some(isSpawn),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  // The existing runtime stayed its own tab; the new spawn joined beside it.
  const latestPut = harness.tabsPuts.filter((put) => put?.workspaceId === W2_ID).at(-1);
  expect(latestPut.tabs).toHaveLength(2);
  expect(latestPut.tabs[0].sessionId).toBe("b1");
  expect(isSpawn(latestPut.tabs[1])).toBe(true);
  await vi.waitFor(
    () => expect(w2Group().querySelector(".workspace-count").textContent).toBe("2"),
    { timeout: 3000 },
  );
});

test("classic: a restored tab whose file is gone gets a synthetic row and is closable", async () => {
  const gone = "/sessions/gone.jsonl";
  harness.instances = [];
  harness.failPreparePaths.push(gone);
  await bootClassic(() => import("./app.js?classic-missing-file"), {
    tabs: [{ sessionId: "gone", sessionFile: gone, title: "Deleted session" }],
    activeSessionId: "gone",
    route: `/workspaces/${W1_ID}`,
    noBootstrap: true,
  });
  await expandClassicWorkspace();
  await vi.waitFor(() => expect(classicRow(gone)).not.toBeNull(), { timeout: 3000 });
  const row = classicRow(gone);
  expect(row.querySelector(".session-title").textContent).toBe("Deleted session");
  expect(row.classList.contains("session-open")).toBe(true);
  expect(row.dataset.state).toBe("none");
  expect(sidebarActiveRow()).toBeNull();

  const labels = classicRowMenu(gone).map((button) => button.textContent);
  expect(labels).toContain(enMessages.tabs.openClose);
  document.querySelectorAll(".sidebar-context-menu .context-menu-item").forEach((button) => {
    if (button.textContent === enMessages.tabs.openClose) button.click();
  });
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) => put?.workspaceId === W1_ID && (put?.tabs || []).length === 0,
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  // Occupancy proved no runtime: no stop was issued and no file deleted.
  expect(ipc.calls.some((call) => call.command === "daemon_agent_stop")).toBe(false);
  await vi.waitFor(() => expect(document.getElementById("message-input").disabled).toBe(true), {
    timeout: 3000,
  });
});

test("classic: switching projects enters that project's own set and background close never moves the foreground", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: "/sessions/w2-b1.jsonl", cwd: W2, name: "Beta session", mtime: 1 },
  ];
  await bootClassic(() => import("./app.js?classic-cross-project"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await expandClassicWorkspace(W1_ID);

  // Open w2's history row: the controller enters w2's document, never carrying
  // w1's open set across.
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(
        document.querySelector('.session-item[data-file-path="/sessions/w2-b1.jsonl"]'),
      ).not.toBeNull(),
    { timeout: 3000 },
  );
  document.querySelector('.session-item[data-file-path="/sessions/w2-b1.jsonl"]').click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W2_ID &&
            (put?.tabs || []).some((tab) => tab.sessionId === "b1") &&
            !(put?.tabs || []).some((tab) => tab.sessionId === "s1"),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}/sessions/b1`),
    { timeout: 3000 },
  );

  // w1 is now a background project: its stored row still shows open, and the
  // menu Close closes it through a one-shot controller without moving this
  // window's foreground or rewriting lastWorkspace.
  await vi.waitFor(() => expect(classicRow(S1)).not.toBeNull(), { timeout: 3000 });
  await vi.waitFor(() => expect(classicRow(S1).classList.contains("session-open")).toBe(true), {
    timeout: 3000,
  });
  const lastWorkspaceWrites = () =>
    harness.tabsPuts.filter((put) => put?.key === "ui.sessionTabs.lastWorkspace").length;
  const writesBefore = lastWorkspaceWrites();
  classicRowMenu(S1);
  document.querySelectorAll(".sidebar-context-menu .context-menu-item").forEach((button) => {
    if (button.textContent === enMessages.tabs.openClose) button.click();
  });
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) => put?.workspaceId === W1_ID && (put?.tabs || []).length === 0,
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  expect(lastWorkspaceWrites()).toBe(writesBefore);
  expect(window.location.pathname).toBe(`/workspaces/${W2_ID}/sessions/b1`);
  expect(ipc.calls.some((call) => call.command === "daemon_agent_stop")).toBe(true);
});

test("classic: the set written in classic is the same document tabs mode reads", async () => {
  await bootClassic(() => import("./app.js?classic-before-mode-switch"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  classicRow(S2).click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            put?.activeSessionId === "s2" &&
            (put?.tabs || []).length === 2,
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const last = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1);
  // Persist exactly what classic wrote, then relaunch in tabs mode.
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 2,
    tabs: last.tabs,
    activeSessionId: last.activeSessionId,
  };
  harness.chatInterface = "tabs";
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
  harness.instancesOnCommit = [];
  harness.tabsPuts = [];
  document.documentElement.innerHTML = readFileSync(
    join(process.cwd(), "public/index.html"),
    "utf8",
  );
  clearAllCookies();
  document.cookie = "picot-chat-interface-applied=tabs; path=/";
  window.history.pushState(null, "", `/workspaces/${W1_ID}/sessions/s2`);
  await import("./app.js?tabs-after-classic-mode-switch");
  await afterBoot();
  await expectTabsMounted();
  const ids = [...document.querySelectorAll(".chat-tab-item")].map(
    (node) => node.dataset.sessionId,
  );
  expect(ids).toEqual(["s1", "s2"]);
  expect(
    document.querySelector('.chat-tab-item[data-session-id="s2"]').classList.contains("active"),
  ).toBe(true);
});

test("classic: a failed switch keeps the foreground draft and its provisional row", async () => {
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "spawn-1",
      instanceId: "inst-spawn-1",
      sessionFile: "",
      cwd: W1,
      streaming: false,
    },
  ];
  await bootClassic(() => import("./app.js?classic-failed-switch-draft"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  // Cmd+T spawns a fresh, unpersisted session: the foreground draft.
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put?.tabs || []).some((tab) => String(tab.sessionId).startsWith("spawn-")),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  expect(globalThis.__picotSidebar.isProvisionalPending()).toBe(true);
  const draftId = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1)
    .tabs.find((tab) => String(tab.sessionId).startsWith("spawn-")).sessionId;

  await expandClassicWorkspace(W1_ID);
  await vi.waitFor(() => expect(classicRow(S2)).not.toBeNull(), { timeout: 3000 });
  harness.failPreparePaths.push(S2);
  classicRow(S2).click();
  await vi.waitFor(
    () =>
      expect(document.getElementById("messages").textContent).toContain("Failed to switch session"),
    { timeout: 3000 },
  );
  await waitClassic(100);
  const lastPut = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1);
  expect(lastPut.tabs.some((tab) => tab.sessionId === draftId)).toBe(true);
  expect(lastPut.activeSessionId).toBe(draftId);
  expect(globalThis.__picotSidebar.isProvisionalPending()).toBe(true);
});

test("classic: a cross-project switch retires the source draft, never a deleted history record", async () => {
  const draftFile = "/sessions/w1-draft.jsonl";
  const ghostFile = "/sessions/w1-ghost.jsonl";
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      // No title, no history row, never presented: host absent == provably
      // trace-less draft (the narrow exception).
      { sessionId: "draft", sessionFile: draftFile },
      // A cached title is a landing trace: a deleted history record stays.
      { sessionId: "ghost", sessionFile: ghostFile, title: "Deleted history" },
    ],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: "/sessions/w2-b1.jsonl", cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.absentSessionFiles = [draftFile, ghostFile];
  await bootClassic(() => import("./app.js?classic-source-draft-retire"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(
        document.querySelector('.session-item[data-file-path="/sessions/w2-b1.jsonl"]'),
      ).not.toBeNull(),
    { timeout: 3000 },
  );
  document.querySelector('.session-item[data-file-path="/sessions/w2-b1.jsonl"]').click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            Array.isArray(put.tabs) &&
            !put.tabs.some((tab) => tab.sessionId === "draft"),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const sourcePut = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1);
  const ids = sourcePut.tabs.map((tab) => tab.sessionId);
  expect(ids).not.toContain("draft");
  // A restored record whose history file was later deleted stays open.
  expect(ids).toContain("ghost");
  expect(ids).toContain("s1");
  const targetPut = harness.tabsPuts
    .filter((put) => put?.workspaceId === W2_ID && Array.isArray(put.tabs))
    .at(-1);
  expect(targetPut.tabs.map((tab) => tab.sessionId)).toEqual(["b1"]);
  // A proven cross-project switch commits the restore pointer to the target.
  expect(
    harness.tabsPuts.some(
      (put) => put?.key === "ui.sessionTabs.lastWorkspace" && put?.value?.workspaceId === W2_ID,
    ),
  ).toBe(true);
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W2_ID);
});

test("classic: a refused draft close keeps both the tab and the sidebar placeholder", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: "/sessions/w2-b1.jsonl", cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.sessionFilesById.b1 = "/sessions/w2-b1.jsonl";
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "spawn-1",
      instanceId: "inst-spawn-1",
      sessionFile: "",
      cwd: W1,
      streaming: false,
    },
  ];
  await bootClassic(() => import("./app.js?classic-refused-draft-close"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put?.tabs || []).some((tab) => String(tab.sessionId).startsWith("spawn-")),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const draftWrite = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1);
  const draftId = draftWrite.tabs.find((tab) =>
    String(tab.sessionId).startsWith("spawn-"),
  ).sessionId;
  // The daemon's stored document now carries the draft (a background read must
  // see the same source set this window wrote).
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 3,
    tabs: draftWrite.tabs,
    activeSessionId: draftWrite.activeSessionId,
  };
  // The daemon is already shutting the draft's runtime down: close refuses.
  harness.occupancy = [
    ...harness.occupancy,
    {
      workspaceId: W1_ID,
      sessionId: draftId,
      instanceId: `inst-${draftId}`,
      sessionFile: "",
      state: "Idle",
      closing: true,
    },
  ];
  await expandClassicWorkspace(W1_ID);
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(
        document.querySelector('.session-item[data-file-path="/sessions/w2-b1.jsonl"]'),
      ).not.toBeNull(),
    { timeout: 3000 },
  );
  document.querySelector('.session-item[data-file-path="/sessions/w2-b1.jsonl"]').click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) => put?.workspaceId === W2_ID && Array.isArray(put.tabs) && put.tabs.length === 1,
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  await waitClassic(200);
  expect(globalThis.__picotSidebar.isProvisionalPending()).toBe(true);
  const sourceWrites = harness.tabsPuts.filter(
    (put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs),
  );
  // A refused close never writes the draft away.
  expect(
    sourceWrites.slice(1).every((put) => put.tabs.some((tab) => tab.sessionId === draftId)),
  ).toBe(true);
  expect(
    ipc.calls.some(
      (call) => call.command === "daemon_agent_stop" && call.args?.instanceId === `inst-${draftId}`,
    ),
  ).toBe(false);
});

test("classic: occupancy is project-scoped so an identical session id in another project is not stopped", async () => {
  const w1Dup = "/sessions/w1-dup.jsonl";
  const w2Dup = "/sessions/w2-dup.jsonl";
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: w1Dup, title: "W1 dup" }],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: w2Dup, title: "W2 dup" }],
    activeSessionId: "s1",
  };
  harness.sessionsByWorkspace[W1_ID] = [
    { id: "s1", filePath: w1Dup, cwd: W1, name: "W1 dup", mtime: 2 },
  ];
  harness.instances = [
    {
      workspaceId: W2_ID,
      sessionId: "s1",
      instanceId: "inst-w2",
      sessionFile: w2Dup,
      cwd: W2,
      streaming: false,
    },
    {
      workspaceId: W1_ID,
      sessionId: "s1",
      instanceId: "inst-w1",
      sessionFile: w1Dup,
      cwd: W1,
      streaming: false,
    },
  ];
  harness.occupancy = [
    {
      workspaceId: W2_ID,
      sessionId: "s1",
      instanceId: "inst-w2",
      sessionFile: w2Dup,
      state: "Idle",
      closing: false,
    },
    {
      workspaceId: W1_ID,
      sessionId: "s1",
      instanceId: "inst-w1",
      sessionFile: w1Dup,
      state: "Idle",
      closing: false,
    },
  ];
  await bootClassic(() => import("./app.js?classic-occupancy-project"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await globalThis.__picotSidebar.expandWorkspace(W1_ID);
  await vi.waitFor(() => expect(classicRow(w1Dup)).not.toBeNull(), { timeout: 3000 });
  classicRowMenu(w1Dup);
  document.querySelectorAll(".sidebar-context-menu .context-menu-item").forEach((button) => {
    if (button.textContent === enMessages.tabs.openClose) button.click();
  });
  await vi.waitFor(
    () =>
      expect(
        ipc.calls.some(
          (call) =>
            call.command === "daemon_agent_stop" &&
            call.args?.instanceId === "inst-w1" &&
            call.args?.workspaceId === W1_ID,
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  expect(
    ipc.calls.some(
      (call) => call.command === "daemon_agent_stop" && call.args?.instanceId === "inst-w2",
    ),
  ).toBe(false);
});

test("classic: a search hit carries entryId through the normal open wiring", async () => {
  harness.historyPaging = true;
  harness.searchResults = [
    {
      sessionId: "s2",
      sessionName: "Second session",
      firstMessage: "older prompt",
      filePath: S2,
      project: W1,
      entryId: "u0",
      matches: [{ role: "user", snippet: "find needle", entryId: "u0" }],
    },
  ];
  await bootClassic(() => import("./app.js?classic-search-entry-id"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace(W1_ID);
  const input = document.getElementById("session-search-input");
  input.value = "needle";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector(".search-result-item")).not.toBeNull(), {
    timeout: 3000,
  });
  document.querySelector(".search-result-item").click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some((put) => put?.workspaceId === W1_ID && put?.activeSessionId === "s2"),
      ).toBe(true),
    { timeout: 3000 },
  );
  await vi.waitFor(
    () => expect(globalThis.__picotSessionView.pendingSearchLocate()?.entryId).toBe("u0"),
    { timeout: 3000 },
  );
  expect(globalThis.__picotSessionView.pendingSearchLocate()?.sessionFile).toBe(S2);
});

test("classic: a stopped open row keeps its tint with no light, and clicking it reopens", async () => {
  await bootClassic(() => import("./app.js?classic-stopped-state"), {
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s1",
  });
  const socket = wsInstances.at(-1);
  await expandClassicWorkspace(W1_ID);
  const target2 = { workspaceId: W1_ID, sessionId: "s2", instanceId: "inst-two" };
  socket.event(target2, { type: "agent_start" });
  socket.event(target2, { type: "agent_end" });
  await vi.waitFor(() => expect(classicRow(S2).dataset.state).toBe("unread"), { timeout: 3000 });
  expect(classicRow(S2).classList.contains("session-open")).toBe(true);

  // Background runtime stops: the row light dies, tint and unread state remain.
  socket.event(target2, { type: "runtime_stopped" });
  await vi.waitFor(() => expect(classicRow(S2).dataset.state).toBe("none"), { timeout: 3000 });
  expect(classicRow(S2).classList.contains("session-open")).toBe(true);
  expect(globalThis.__picotSidebar.unreadFiles()).toContain(S2);

  // Foreground runtime stops: even with the cached instance list still naming
  // the old instance, the click must reopen (never take the healthy shortcut).
  const target1 = { workspaceId: W1_ID, sessionId: "s1", instanceId: "inst-current" };
  socket.event(target1, { type: "runtime_stopped" });
  await vi.waitFor(() => expect(classicRow(S1).dataset.state).toBe("none"), { timeout: 3000 });
  expect(classicRow(S1).classList.contains("session-open")).toBe(true);
  const preparesBefore = socket.frames("workspace_target_prepare").length;
  classicRow(S1).click();
  await vi.waitFor(
    () => expect(socket.frames("workspace_target_prepare").length).toBeGreaterThan(preparesBefore),
    { timeout: 3000 },
  );
  await vi.waitFor(() => expect(classicRow(S1).dataset.state).toBe("idle"), { timeout: 3000 });
});

test("classic: an async close re-checks the project after the instance refresh", async () => {
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  };
  // Same session id as the W1 tab: a stale close would hit this W2 member.
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: "/sessions/w2-b1.jsonl", title: "W2 s1" }],
    activeSessionId: "s1",
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "s1", filePath: "/sessions/w2-b1.jsonl", cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.workspaceSessionFiles[`${W2_ID}/s1`] = "/sessions/w2-b1.jsonl";
  harness.prepareTargets["/sessions/w2-b1.jsonl"] = {
    workspaceId: W2_ID,
    sessionId: "s1",
    instanceId: "inst-w2",
    cwd: W2,
  };
  await bootClassic(() => import("./app.js?classic-close-recheck"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await expandClassicWorkspace(W1_ID);
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(
        document.querySelector('.session-item[data-file-path="/sessions/w2-b1.jsonl"]'),
      ).not.toBeNull(),
    { timeout: 3000 },
  );
  harness.runtimeInstancesGate = [];
  classicRowMenu(S1);
  document.querySelectorAll(".sidebar-context-menu .context-menu-item").forEach((button) => {
    if (button.textContent === enMessages.tabs.openClose) button.click();
  });
  await vi.waitFor(() => expect(harness.runtimeInstancesGate.length).toBeGreaterThan(0), {
    timeout: 3000,
  });
  const closeGate = harness.runtimeInstancesGate.splice(0, 1)[0];
  // Let later refreshes answer normally; only the close's refresh stays held.
  harness.runtimeInstancesGate = null;
  // Another open lands while the close's refresh is still in flight.
  document.querySelector('.session-item[data-file-path="/sessions/w2-b1.jsonl"]').click();
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}/sessions/s1`),
    { timeout: 3000 },
  );
  closeGate.ok();
  await waitClassic(150);
  expect(
    ipc.calls.some(
      (call) => call.command === "daemon_agent_stop" && call.args?.workspaceId === W1_ID,
    ),
  ).toBe(false);
  const sourcePut = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1);
  expect(sourcePut?.tabs?.map((tab) => tab.sessionId) ?? ["s1"]).toContain("s1");
  // The W2 member with the same session id was not closed by the stale click.
  expect(
    harness.tabsPuts.some(
      (put) => put?.workspaceId === W2_ID && Array.isArray(put.tabs) && put.tabs.length === 0,
    ),
  ).toBe(false);
});

test("classic: a project-less file occupancy claim refuses close instead of dropping the record", async () => {
  await bootClassic(() => import("./app.js?classic-file-claim-occupancy"), {
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace(W1_ID);
  await vi.waitFor(() => expect(classicRow(S2)).not.toBeNull(), { timeout: 3000 });
  // Host file-claim row: no project/session/instance identity, only the file.
  harness.occupancy = [
    {
      workspaceId: null,
      sessionId: null,
      instanceId: null,
      state: "Unknown",
      sessionFile: S2,
      closing: true,
    },
  ];
  classicRowMenu(S2);
  document.querySelectorAll(".sidebar-context-menu .context-menu-item").forEach((button) => {
    if (button.textContent === enMessages.tabs.openClose) button.click();
  });
  await vi.waitFor(
    () =>
      expect(document.getElementById("messages").textContent).toContain(
        enMessages.tabs.notice.stateUnknown,
      ),
    { timeout: 3000 },
  );
  await waitClassic(120);
  expect(ipc.calls.some((call) => call.command === "daemon_agent_stop")).toBe(false);
  expect(
    harness.tabsPuts.every(
      (put) => !Array.isArray(put?.tabs) || put.tabs.some((tab) => tab.sessionId === "s2"),
    ),
  ).toBe(true);
});

test("classic: a same-id cross-project failed switch never retires the source draft", async () => {
  const w2File = "/sessions/w2-b1.jsonl";
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }, { sessionId: "draft" }],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: w2File, title: "W2 s1" }],
    activeSessionId: "s1",
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "s1", filePath: w2File, cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.workspaceSessionFiles[`${W2_ID}/s1`] = w2File;
  harness.failPreparePaths.push(w2File);
  await bootClassic(() => import("./app.js?classic-same-id-failed-switch"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelector(`.session-item[data-file-path="${w2File}"]`)).not.toBeNull(),
    { timeout: 3000 },
  );
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(
    () =>
      expect(document.getElementById("messages").textContent).toContain("Failed to switch session"),
    { timeout: 3000 },
  );
  await waitClassic(180);
  expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s1`);
  const sourceWrites = harness.tabsPuts.filter(
    (put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs),
  );
  expect(sourceWrites.every((put) => put.tabs.some((tab) => tab.sessionId === "draft"))).toBe(true);
  // The failed switch is not a commit point: controller and restore pointer
  // both stay on the source project.
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W1_ID);
  expect(
    harness.tabsPuts.some(
      (put) => put?.key === "ui.sessionTabs.lastWorkspace" && put?.value?.workspaceId === W2_ID,
    ),
  ).toBe(false);
  const lastPointer = harness.tabsPuts
    .filter((put) => put?.key === "ui.sessionTabs.lastWorkspace")
    .at(-1);
  expect(lastPointer?.value?.workspaceId ?? W1_ID).toBe(W1_ID);
});

test("classic: an externally deleted adopted live history tab is not retired as a draft", async () => {
  const histFile = "/sessions/w1-hist.jsonl";
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "hist", sessionFile: histFile, title: "History item" },
    ],
    activeSessionId: "s1",
  };
  harness.sessionsByWorkspace[W1_ID] = [
    { id: "s1", filePath: S1, cwd: W1, name: "First session", mtime: 2 },
    { id: "hist", filePath: histFile, cwd: W1, name: "History item", mtime: 1 },
  ];
  harness.sessionFilesById.hist = histFile;
  harness.prepareTargets[histFile] = {
    workspaceId: W1_ID,
    sessionId: "hist",
    instanceId: "inst-hist",
    cwd: W1,
  };
  harness.instances = [
    ...harness.instances,
    {
      workspaceId: W1_ID,
      sessionId: "hist",
      instanceId: "inst-hist",
      sessionFile: histFile,
      cwd: W1,
      streaming: false,
    },
  ];
  await bootClassic(() => import("./app.js?classic-deleted-history-draft"), {
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "hist", sessionFile: histFile, title: "History item" },
    ],
    activeSessionId: "s1",
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await expandClassicWorkspace(W1_ID);
  await vi.waitFor(() => expect(classicRow(histFile)).not.toBeNull(), { timeout: 3000 });
  classicRow(histFile).click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) => put?.workspaceId === W1_ID && put?.activeSessionId === "hist",
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  // Externally deleted afterwards; it still has adoption + live history.
  harness.absentSessionFiles.push(histFile);
  classicRow(S1).click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some((put) => put?.workspaceId === W1_ID && put?.activeSessionId === "s1"),
      ).toBe(true),
    { timeout: 3000 },
  );
  await waitClassic(150);
  const lastPut = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1);
  expect(lastPut.tabs.map((tab) => tab.sessionId)).toContain("hist");
  expect(lastPut.tabs.map((tab) => tab.sessionId)).toContain("s1");
});

test("classic: an in-window spawn draft still retires on a successful switch", async () => {
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "spawn-1",
      instanceId: "inst-spawn-1",
      sessionFile: "",
      cwd: W1,
      streaming: false,
    },
  ];
  await bootClassic(() => import("./app.js?classic-spawn-draft-retires"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put.tabs || []).some((tab) => String(tab.sessionId).startsWith("spawn-")),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const draftId = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1)
    .tabs.find((tab) => String(tab.sessionId).startsWith("spawn-")).sessionId;
  await expandClassicWorkspace(W1_ID);
  await vi.waitFor(() => expect(classicRow(S1)).not.toBeNull(), { timeout: 3000 });
  classicRow(S1).click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            Array.isArray(put.tabs) &&
            !put.tabs.some((tab) => tab.sessionId === draftId),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  expect(globalThis.__picotSidebar.isProvisionalPending()).toBe(false);
});

test("classic: searching the current healthy session still runs the locate request", async () => {
  harness.historyPaging = true;
  harness.snapshotHistoryMode = "paged";
  const branch = {
    leafState: "known",
    leafId: "a1",
    branchGeneration: 0,
    runtimeInstanceId: "inst-current",
    fileId: "1:2",
  };
  const pageEntry = (id, role, text) => ({
    id,
    parentId: null,
    type: "message",
    message: {
      role,
      content: role === "assistant" ? [{ type: "text", text }] : text,
    },
  });
  harness.pageHistoryResponder = (envelope) => ({
    status: "complete",
    entries:
      envelope.entryId === "u0"
        ? [pageEntry("u0", "user", "older prompt"), pageEntry("a1", "assistant", "newer answer")]
        : [pageEntry("a1", "assistant", "newer answer")],
    turns: [{ start: 0, end: 1 }],
    before: null,
    hasMore: false,
    omitted: false,
    branch,
  });
  harness.searchResults = [
    {
      sessionId: "s1",
      sessionName: "First session",
      filePath: S1,
      project: W1,
      entryId: "u0",
      matches: [{ role: "user", snippet: "find needle", entryId: "u0" }],
    },
  ];
  const socket = await bootClassic(() => import("./app.js?classic-search-current"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace(W1_ID);
  await vi.waitFor(
    () =>
      expect(
        socket.sent.some(
          (frame) =>
            frame.type === "data_request" &&
            frame.operation === "read_session_messages_page" &&
            !frame.entryId,
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  await waitClassic(100);
  const preparseBefore = socket.frames("workspace_target_prepare").length;
  const input = document.getElementById("session-search-input");
  input.value = "needle";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector(".search-result-item")).not.toBeNull(), {
    timeout: 3000,
  });
  document.querySelector(".search-result-item").click();
  await vi.waitFor(
    () =>
      expect(
        socket.sent.some(
          (frame) =>
            frame.type === "data_request" &&
            frame.operation === "read_session_messages_page" &&
            frame.entryId === "u0",
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  expect(socket.frames("workspace_target_prepare").length).toBe(preparseBefore);
});

test("classic: a background stop with an unresolved file never locks the foreground draft", async () => {
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "spawn-1",
      instanceId: "inst-spawn-1",
      sessionFile: "",
      cwd: W1,
      streaming: false,
    },
  ];
  await bootClassic(() => import("./app.js?classic-bg-stop-null-key"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  const socket = wsInstances.at(-1);
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put.tabs || []).some((tab) => String(tab.sessionId).startsWith("spawn-")),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const draftId = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1)
    .tabs.find((tab) => String(tab.sessionId).startsWith("spawn-")).sessionId;
  // A background instance with no resolvable file stops: it never owns the
  // foreground's null-file stop key.
  socket.event(
    { workspaceId: W1_ID, sessionId: "bg-unresolved", instanceId: "inst-bg" },
    { type: "runtime_stopped" },
  );
  await waitClassic(80);
  // Force a UI pass for the foreground draft; it must remain usable.
  socket.event(
    { workspaceId: W1_ID, sessionId: draftId, instanceId: `inst-${draftId}` },
    { type: "agent_start" },
  );
  await waitClassic(100);
  expect(document.getElementById("message-input").disabled).toBe(false);
  expect(document.querySelector(".input-area").classList.contains("session-stopped")).toBe(false);
  expect(document.querySelector(".session-stopped-banner")).toBeNull();
});

test("classic: the null stop key is written and cleared only by foreground-owned events", async () => {
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "spawn-1",
      instanceId: "inst-spawn-1",
      sessionFile: "",
      cwd: W1,
      streaming: false,
    },
  ];
  await bootClassic(() => import("./app.js?classic-null-stop-ownership"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  const socket = wsInstances.at(-1);
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put.tabs || []).some((tab) => String(tab.sessionId).startsWith("spawn-")),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const draftId = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1)
    .tabs.find((tab) => String(tab.sessionId).startsWith("spawn-")).sessionId;
  const draftTarget = {
    workspaceId: W1_ID,
    sessionId: draftId,
    instanceId: `inst-${draftId}`,
  };
  // Foreground stop of the fileless draft writes the null key (composer dead).
  socket.event(draftTarget, { type: "runtime_stopped" });
  await vi.waitFor(() => expect(document.getElementById("message-input").disabled).toBe(true), {
    timeout: 3000,
  });
  // A background runtimeStarted with an unresolved file must NOT clear it.
  socket.reply({
    type: "runtime_started",
    workspaceId: W1_ID,
    sessionId: "bg-unresolved",
    instanceId: "inst-bg",
  });
  await waitClassic(120);
  socket.event(draftTarget, { type: "agent_start" });
  await vi.waitFor(() => expect(document.getElementById("message-input").disabled).toBe(true), {
    timeout: 3000,
  });
  // The foreground runtime's own runtimeStarted clears the null key.
  socket.reply({
    type: "runtime_started",
    workspaceId: W1_ID,
    sessionId: draftId,
    instanceId: `inst-${draftId}`,
  });
  await waitClassic(150);
  socket.event(draftTarget, { type: "agent_start" });
  await waitClassic(100);
  expect(document.getElementById("message-input").disabled).toBe(false);
});

test("classic: a spawned draft that landed (title) and was deleted externally is no longer a draft", async () => {
  const draftFile = "/sessions/w1-landed-draft.jsonl";
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "spawn-1",
      instanceId: "inst-spawn-1",
      sessionFile: "",
      cwd: W1,
      streaming: false,
    },
  ];
  await bootClassic(() => import("./app.js?classic-landed-draft-trace"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  const socket = wsInstances.at(-1);
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put.tabs || []).some((tab) => String(tab.sessionId).startsWith("spawn-")),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const draftId = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1)
    .tabs.find((tab) => String(tab.sessionId).startsWith("spawn-")).sessionId;
  const draftTarget = {
    workspaceId: W1_ID,
    sessionId: draftId,
    instanceId: `inst-${draftId}`,
  };
  // The fresh spawn announces its JSONL path.
  socket.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    requestId: "manual-landed-snapshot",
    sequence: 9001,
    target: draftTarget,
    state: {
      lifecycle: "Idle",
      pi: {
        sessionFile: draftFile,
        isStreaming: false,
        sessionId: draftId,
        model: { provider: "anthropic", id: "claude-test" },
      },
      messages: [],
    },
  });
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put.tabs || []).some(
              (tab) => tab.sessionId === draftId && tab.sessionFile === draftFile,
            ),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  // A landed session has a cached title (the proof it wrote history).
  socket.event(draftTarget, {
    type: "session_info_changed",
    name: "Landed draft",
    sessionFile: draftFile,
  });
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put.tabs || []).some(
              (tab) => tab.sessionId === draftId && tab.title === "Landed draft",
            ),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  // The history file is deleted externally afterwards.
  harness.absentSessionFiles.push(draftFile);
  await expandClassicWorkspace(W1_ID);
  await vi.waitFor(() => expect(classicRow(S1)).not.toBeNull(), { timeout: 3000 });
  classicRow(S1).click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some((put) => put?.workspaceId === W1_ID && put?.activeSessionId === "s1"),
      ).toBe(true),
    { timeout: 3000 },
  );
  await waitClassic(150);
  const laterPuts = harness.tabsPuts.filter(
    (put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs),
  );
  expect(
    laterPuts
      .slice(Math.max(0, laterPuts.length - 2))
      .every((put) => put.tabs.some((tab) => tab.sessionId === draftId)),
  ).toBe(true);
});

test("tabs: a draft re-activated while retirement probes are pending is not closed", async () => {
  const draftFile = "/sessions/w1-retire-draft.jsonl";
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "spawn-1",
      instanceId: "inst-spawn-1",
      sessionFile: "",
      cwd: W1,
      streaming: false,
    },
  ];
  await import("./app.js?tabs-retire-reactivated-guard");
  await afterBoot();
  await expectTabsMounted();
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put.tabs || []).some((tab) => String(tab.sessionId).startsWith("spawn-")),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const draftId = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1)
    .tabs.find((tab) => String(tab.sessionId).startsWith("spawn-")).sessionId;
  const socket = wsInstances.at(-1);
  const draftTarget = {
    workspaceId: W1_ID,
    sessionId: draftId,
    instanceId: `inst-${draftId}`,
  };
  harness.workspaceSessionFiles[`${W1_ID}/${draftId}`] = draftFile;
  harness.prepareTargets[draftFile] = {
    workspaceId: W1_ID,
    sessionId: draftId,
    instanceId: `inst-${draftId}`,
    cwd: W1,
  };
  // The spawn announces its not-yet-written path (so retirement will ask the
  // host for its status).
  socket.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    requestId: "manual-retire-snapshot",
    sequence: 9002,
    target: draftTarget,
    state: {
      lifecycle: "Idle",
      pi: {
        sessionFile: draftFile,
        isStreaming: false,
        sessionId: draftId,
        model: { provider: "anthropic", id: "claude-test" },
      },
      messages: [],
    },
  });
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put.tabs || []).some(
              (tab) => tab.sessionId === draftId && tab.sessionFile === draftFile,
            ),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  harness.absentSessionFiles.push(draftFile);
  harness.sessionFilesGate = [];
  // Switch away: retirement starts and waits for the absence probe.
  document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab').click();
  await vi.waitFor(() => expect(harness.sessionFilesGate.length).toBeGreaterThan(0), {
    timeout: 3000,
  });
  // While retirement waits, the user re-activates the draft tab.
  document.querySelector(`.chat-tab-item[data-session-id="${draftId}"] .chat-tab`).click();
  await vi.waitFor(
    () => expect(document.querySelector(".chat-tab-item.active")?.dataset.sessionId).toBe(draftId),
    { timeout: 3000 },
  );
  for (let index = 0; index < 4; index += 1) {
    const pending = harness.sessionFilesGate.splice(0);
    for (const entry of pending) entry.ok();
    await waitClassic(40);
  }
  harness.sessionFilesGate = null;
  await waitClassic(150);
  expect(document.querySelector(`.chat-tab-item[data-session-id="${draftId}"]`)).not.toBeNull();
  expect(document.querySelector(".chat-tab-item.active")?.dataset.sessionId).toBe(draftId);
});

test("classic: a lastWorkspace write failure after proven adoption keeps route and controller on the target", async () => {
  const w2File = "/sessions/w2-b1.jsonl";
  const draftFile = "/sessions/w1-pointer-draft.jsonl";
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "draft", sessionFile: draftFile },
    ],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: w2File, cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.prepareTargets[w2File] = {
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    cwd: W2,
  };
  harness.sessionFilesById.b1 = w2File;
  harness.absentSessionFiles.push(draftFile);
  harness.failLastWorkspaceWrite = true;
  await bootClassic(() => import("./app.js?classic-pointer-write-failure"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelector(`.session-item[data-file-path="${w2File}"]`)).not.toBeNull(),
    { timeout: 3000 },
  );
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W2_ID}/sessions/b1`),
    { timeout: 3000 },
  );
  await waitClassic(200);
  // Adoption succeeded: route + controller stay on W2 even though the restore
  // pointer write failed; the pointer stays at its previous W1 value.
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W2_ID);
  expect(window.location.pathname).toBe(`/workspaces/${W2_ID}/sessions/b1`);
  expect(
    harness.tabsPuts.some(
      (put) => put?.key === "ui.sessionTabs.lastWorkspace" && put?.value?.workspaceId === W2_ID,
    ),
  ).toBe(false);
  const lastPointer = harness.tabsPuts
    .filter((put) => put?.key === "ui.sessionTabs.lastWorkspace")
    .at(-1);
  expect(lastPointer?.value?.workspaceId ?? W1_ID).toBe(W1_ID);
  // The successful switch still completed its source-draft retirement.
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            Array.isArray(put.tabs) &&
            !put.tabs.some((tab) => tab.sessionId === "draft"),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
});

test("classic: a refused draft close stops the whole retirement batch", async () => {
  await bootClassic(() => import("./app.js?classic-refused-batch-stop"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  for (let index = 0; index < 2; index += 1) {
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "t",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    const seen = index + 1;
    await vi.waitFor(
      () => {
        const last = harness.tabsPuts
          .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
          .at(-1);
        const spawns = (last?.tabs || []).filter((tab) =>
          String(tab.sessionId).startsWith("spawn-"),
        );
        expect(spawns).toHaveLength(seen);
      },
      { timeout: 3000 },
    );
  }
  const draftIds = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1)
    .tabs.filter((tab) => String(tab.sessionId).startsWith("spawn-"))
    .map((tab) => tab.sessionId);
  expect(draftIds).toHaveLength(2);
  // The first draft's close is refused (closing runtime already recorded).
  harness.occupancy = [
    ...harness.occupancy,
    {
      workspaceId: W1_ID,
      sessionId: draftIds[0],
      instanceId: "inst-closing-first",
      sessionFile: "",
      state: "Idle",
      closing: true,
    },
  ];
  await expandClassicWorkspace(W1_ID);
  await vi.waitFor(() => expect(classicRow(S1)).not.toBeNull(), { timeout: 3000 });
  const writesBeforeSwitch = harness.tabsPuts.length;
  classicRow(S1).click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some((put) => put?.workspaceId === W1_ID && put?.activeSessionId === "s1"),
      ).toBe(true),
    { timeout: 3000 },
  );
  await waitClassic(250);
  const writes = harness.tabsPuts
    .slice(writesBeforeSwitch)
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs));
  // The refused first close must stop the batch: the second draft is never
  // closed by this retirement.
  expect(writes.length).toBeGreaterThan(0);
  expect(
    writes.every((put) => draftIds.every((id) => put.tabs.some((tab) => tab.sessionId === id))),
  ).toBe(true);
});

test("classic: returning to the source project while its background retirement waits aborts the batch", async () => {
  const draftFile = "/sessions/w1-bg-draft.jsonl";
  const w2File = "/sessions/w2-b1.jsonl";
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "draft", sessionFile: draftFile },
    ],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: w2File, cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.prepareTargets[w2File] = {
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    cwd: W2,
  };
  harness.sessionFilesById.b1 = w2File;
  harness.absentSessionFiles.push(draftFile);
  await bootClassic(() => import("./app.js?classic-bg-return-abort"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await expandClassicWorkspace(W1_ID);
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${w2File}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  harness.sessionFilesGate = [];
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(() => expect(harness.sessionFilesGate.length).toBeGreaterThan(0), {
    timeout: 3000,
  });
  // While the source project's background retirement waits on the absence
  // probe, the real foreground returns to the source project.
  classicRow(S1).click();
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s1`),
    { timeout: 3000 },
  );
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W1_ID), {
    timeout: 3000,
  });
  for (let index = 0; index < 4; index += 1) {
    const pending = harness.sessionFilesGate.splice(0);
    for (const entry of pending) entry.ok();
    await waitClassic(40);
  }
  harness.sessionFilesGate = null;
  await waitClassic(150);
  const writes = harness.tabsPuts.filter(
    (put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs),
  );
  expect(writes.every((put) => put.tabs.some((tab) => tab.sessionId === "draft"))).toBe(true);
});

test("classic: persisted evidence is project-scoped and cleared when leaving a project", async () => {
  const w1Same = "/sessions/w1-same.jsonl";
  const w1Draft = "/sessions/w1-draft-evidence.jsonl";
  const w2File = "/sessions/w2-b1.jsonl";
  const w2Same = "/sessions/w2-same.jsonl";
  const w2b2 = "/sessions/w2-b2.jsonl";
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "same", sessionFile: w1Same, title: "W1 history" },
      { sessionId: "draft", sessionFile: w1Draft },
    ],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [
      { sessionId: "b1", sessionFile: w2File, title: "Beta one" },
      { sessionId: "same", sessionFile: w2Same },
    ],
    activeSessionId: "b1",
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: w2File, cwd: W2, name: "Beta one", mtime: 2 },
    { id: "b2", filePath: w2b2, cwd: W2, name: "Beta two", mtime: 1 },
  ];
  harness.prepareTargets[w2File] = {
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    cwd: W2,
  };
  harness.prepareTargets[w2b2] = {
    workspaceId: W2_ID,
    sessionId: "b2",
    instanceId: "inst-b2",
    cwd: W2,
  };
  harness.sessionFilesById.b1 = w2File;
  harness.sessionFilesById.b2 = w2b2;
  harness.absentSessionFiles.push(w1Draft, w2Same);
  await bootClassic(() => import("./app.js?classic-evidence-project-scope"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await expandClassicWorkspace(W1_ID);
  await vi.waitFor(() => expect(classicRow(S1)).not.toBeNull(), { timeout: 3000 });
  // A W1 retirement pass records W1's persisted trace for id/file "same".
  classicRow(S1).click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            Array.isArray(put.tabs) &&
            !put.tabs.some((tab) => tab.sessionId === "draft"),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  expect(globalThis.__picotSessionView.draftEvidenceCount()).toBeGreaterThan(0);

  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${w2File}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  // Leaving W1 keeps evidence for records still OPEN in W1 (w1same), while
  // other project-local evidence is bounded/cleared.
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W2_ID), {
    timeout: 3000,
  });
  await waitClassic(200);
  expect(globalThis.__picotSessionView.draftEvidenceCount()).toBeGreaterThan(0);
  // In W2, the trace-less "same" draft must not be shielded by W1's old trace.
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${w2b2}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  document.querySelector(`.session-item[data-file-path="${w2b2}"]`).click();
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W2_ID &&
            Array.isArray(put.tabs) &&
            !put.tabs.some((tab) => tab.sessionId === "same"),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
});

test("classic: a pending lastWorkspace write is discarded and cannot outlive a return to the source project", async () => {
  const draftFile = "/sessions/w1-pointer-draft.jsonl";
  const w2File = "/sessions/w2-b1.jsonl";
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "draft", sessionFile: draftFile },
    ],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: w2File, cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.prepareTargets[w2File] = {
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    cwd: W2,
  };
  harness.sessionFilesById.b1 = w2File;
  harness.absentSessionFiles.push(draftFile);
  await bootClassic(() => import("./app.js?classic-pointer-pending-return"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await expandClassicWorkspace(W1_ID);
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${w2File}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  harness.lastWorkspaceGate = [];
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(() => expect(harness.lastWorkspaceGate.length).toBeGreaterThan(0), {
    timeout: 3000,
  });
  const heldWrite = harness.lastWorkspaceGate.splice(0, 1)[0];
  harness.lastWorkspaceGate = null;
  // The user returns to the source project while the target's pointer write
  // is still in flight.
  await globalThis.__picotSessionView.select({ filePath: S1, cwd: W1 }, { path: W1 });
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s1`),
    {
      timeout: 3000,
    },
  );
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W1_ID), {
    timeout: 3000,
  });
  heldWrite.ok();
  await waitClassic(350);
  // The stale W2 pointer write was discarded and repaired to the current
  // foreground project; the final restore pointer is W1.
  const pointerWrites = harness.tabsPuts.filter(
    (put) => put?.key === "ui.sessionTabs.lastWorkspace",
  );
  expect(pointerWrites.at(-1)?.value?.workspaceId).toBe(W1_ID);
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W1_ID);
  expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s1`);
  // The old switch's retirement used its captured commit-point generation and
  // therefore never retired the source draft after the foreground returned.
  const w1Writes = harness.tabsPuts.filter(
    (put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs),
  );
  expect(w1Writes.every((put) => put.tabs.some((tab) => tab.sessionId === "draft"))).toBe(true);
});

test("mirror route commits bump the foreground generation only on actual target changes", async () => {
  const s3File = "/sessions/w1-s3.jsonl";
  harness.instances = [
    ...harness.instances,
    {
      workspaceId: W1_ID,
      sessionId: "s3",
      instanceId: "inst-s3",
      sessionFile: s3File,
      cwd: W1,
      streaming: false,
    },
  ];
  harness.sessionFilesById.s3 = s3File;
  harness.workspaceSessionFiles[`${W1_ID}/s3`] = s3File;
  await import("./app.js?tabs-desktop-mirror-generation");
  const socket = await afterBoot();
  await expectTabsMounted();
  socket.reply(mirrorTakeOver());
  await vi.waitFor(() => expect(document.querySelector(".tabs-mirror-banner")).not.toBeNull());
  await waitClassic(100);
  const gen = () => globalThis.__picotSessionView.foregroundGeneration();
  // Same active session: project_tabs_changed changes no route target → no bump.
  const genBeforeSame = gen();
  socket.reply({
    type: "project_tabs_changed",
    workspaceId: W1_ID,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s1",
  });
  await waitClassic(100);
  expect(gen()).toBe(genBeforeSame);

  // Holder switches active tab: mirror route target changes → bump; the
  // promoted snapshot's route commit also counts when it actually moves the
  // routing target.
  let releaseSnapshot;
  harness.snapshotGate = new Promise((resolve) => {
    releaseSnapshot = resolve;
  });
  const genBeforeSwitch = gen();
  socket.reply(holderTabSet());
  await vi.waitFor(
    () =>
      expect(
        document.querySelector('.chat-tab-item[data-session-id="s3"]').classList.contains("active"),
      ).toBe(true),
    { timeout: 3000 },
  );
  await vi.waitFor(() => expect(gen()).toBeGreaterThan(genBeforeSwitch), { timeout: 3000 });
  const genAfterMirrorSwitch = gen();
  harness.snapshotGate = null;
  releaseSnapshot();
  await vi.waitFor(() => expect(gen()).toBeGreaterThan(genAfterMirrorSwitch), { timeout: 3000 });
  const genAfterSnapshotRoute = gen();
  // A snapshot naming the already-current target does not bump again.
  socket.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    requestId: "mirror-same-target",
    sequence: 9100,
    target: { workspaceId: W1_ID, sessionId: "s3", instanceId: "inst-s3" },
    state: {
      lifecycle: "Idle",
      pi: {
        sessionFile: s3File,
        isStreaming: false,
        sessionId: "s3",
        model: { provider: "anthropic", id: "claude-test" },
      },
      messages: [],
    },
  });
  await waitClassic(120);
  expect(gen()).toBe(genAfterSnapshotRoute);
});

test("classic: open-record evidence survives leaving until the record itself is closed", async () => {
  const draftFile = "/sessions/w1-open-evidence.jsonl";
  const w2File = "/sessions/w2-b1.jsonl";
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: w2File, cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.prepareTargets[w2File] = {
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    cwd: W2,
  };
  harness.sessionFilesById.b1 = w2File;
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "spawn-1",
      instanceId: "inst-spawn-1",
      sessionFile: "",
      cwd: W1,
      streaming: false,
    },
  ];
  await bootClassic(() => import("./app.js?classic-evidence-lifetime"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  const socket = wsInstances.at(-1);
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put.tabs || []).some((tab) => String(tab.sessionId).startsWith("spawn-")),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const draftId = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1)
    .tabs.find((tab) => String(tab.sessionId).startsWith("spawn-")).sessionId;
  const draftTarget = {
    workspaceId: W1_ID,
    sessionId: draftId,
    instanceId: `inst-${draftId}`,
  };
  // Announce the JSONL path (present on disk: the host reports it present).
  socket.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    requestId: "manual-open-evidence-snapshot",
    sequence: 9201,
    target: draftTarget,
    state: {
      lifecycle: "Idle",
      pi: {
        sessionFile: draftFile,
        isStreaming: false,
        sessionId: draftId,
        model: { provider: "anthropic", id: "claude-test" },
      },
      messages: [],
    },
  });
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            (put.tabs || []).some(
              (tab) => tab.sessionId === draftId && tab.sessionFile === draftFile,
            ),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const latestW1Doc = () => {
    const put = harness.tabsPuts
      .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
      .at(-1);
    return { revision: 2, tabs: put.tabs, activeSessionId: put.activeSessionId };
  };
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = latestW1Doc();

  // A W1 retirement pass probes the draft while the host reports it present,
  // recording persisted evidence; switching to s1 leaves the draft open.
  await expandClassicWorkspace(W1_ID);
  await vi.waitFor(() => expect(classicRow(S1)).not.toBeNull(), { timeout: 3000 });
  classicRow(S1).click();
  await vi.waitFor(
    () =>
      expect(harness.sessionFileStatusCalls.some((paths) => paths.includes(draftFile))).toBe(true),
    { timeout: 3000 },
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some((put) => put?.workspaceId === W1_ID && put?.activeSessionId === "s1"),
      ).toBe(true),
    { timeout: 3000 },
  );
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = latestW1Doc();
  expect(globalThis.__picotSessionView.draftEvidenceCount()).toBeGreaterThan(0);

  // The file is deleted externally afterwards.
  harness.absentSessionFiles.push(draftFile);
  // Leave W1 for W2: the open draft's evidence must survive the project leave.
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${w2File}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W2_ID), {
    timeout: 3000,
  });
  await waitClassic(200);
  const w1StillOpenDoc = harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`];
  expect(w1StillOpenDoc.tabs.some((tab) => tab.sessionId === draftId)).toBe(true);

  // Returning to W1 and leaving it again must not treat the trace-less draft
  // as a never-persisted draft: its retained evidence keeps it open.
  await classicRow(S1).click();
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W1_ID), {
    timeout: 3000,
  });
  await waitClassic(150);
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W2_ID), {
    timeout: 3000,
  });
  await waitClassic(250);
  const w1Writes = harness.tabsPuts.filter(
    (put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs),
  );
  expect(w1Writes.every((put) => put.tabs.some((tab) => tab.sessionId === draftId))).toBe(true);
});

test("classic: pointer compensation targets the adopted project, never a temporary entry", async () => {
  const w2File = "/sessions/w2-b1.jsonl";
  const w3File = "/sessions/w3-c1.jsonl";
  harness.workspaces = [
    registryRow(W1_ID, W1, "w1"),
    registryRow(W2_ID, W2, "w2"),
    registryRow(W3_ID, W3, "w3"),
  ];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.projectDocs[`ui.sessionTabs.project.${W3_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: w2File, cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.sessionsByWorkspace[W3_ID] = [
    { id: "c1", filePath: w3File, cwd: W3, name: "Gamma session", mtime: 1 },
  ];
  harness.prepareTargets[w2File] = {
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    cwd: W2,
  };
  harness.sessionFilesById.b1 = w2File;
  harness.failPreparePaths.push(w3File);
  await bootClassic(() => import("./app.js?classic-pointer-temporary-entry"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  for (const id of [W2_ID, W3_ID]) {
    await globalThis.__picotSidebar.expandWorkspace(id);
  }
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${w2File}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${w3File}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  harness.lastWorkspaceGate = [];
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(() => expect(harness.lastWorkspaceGate.length).toBeGreaterThan(0), {
    timeout: 3000,
  });
  const heldPointerWrite = harness.lastWorkspaceGate.splice(0, 1)[0];
  harness.lastWorkspaceGate = null;
  // B is adopted; its pointer write is pending. Now a temporary C entry starts
  // (controller provisionally enters C, then its prepare answer is held).
  let releasePrepareFailure;
  harness.prepareFailGate = new Promise((resolve) => {
    releasePrepareFailure = resolve;
  });
  document.querySelector(`.session-item[data-file-path="${w3File}"]`).click();
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W3_ID), {
    timeout: 3000,
  });
  // Release B's pointer write while the controller temporarily holds C.
  heldPointerWrite.ok();
  await waitClassic(150);
  // C's prepare then fails; controller rolls back to the adopted project B.
  releasePrepareFailure();
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W2_ID), {
    timeout: 3000,
  });
  await waitClassic(150);
  const pointerWrites = harness.tabsPuts.filter(
    (put) => put?.key === "ui.sessionTabs.lastWorkspace",
  );
  // Compensation never writes the temporarily entered project C.
  expect(pointerWrites.some((put) => put?.value?.workspaceId === W3_ID)).toBe(false);
  expect(pointerWrites.at(-1)?.value?.workspaceId).toBe(W2_ID);
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W2_ID);
  expect(window.location.pathname).toBe(`/workspaces/${W2_ID}/sessions/b1`);
});

test("classic: a cancelled source retirement never clears evidence opened after the return", async () => {
  const oldDraftFile = "/sessions/w1-old-draft.jsonl";
  const newDraftFile = "/sessions/w1-new-draft.jsonl";
  const w2File = "/sessions/w2-b1.jsonl";
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "oldDraft", sessionFile: oldDraftFile },
    ],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: w2File, cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.prepareTargets[w2File] = {
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    cwd: W2,
  };
  harness.sessionFilesById.b1 = w2File;
  harness.absentSessionFiles.push(oldDraftFile);
  harness.instancesOnCommit = [
    {
      workspaceId: W1_ID,
      sessionId: "spawn-1",
      instanceId: "inst-spawn-1",
      sessionFile: "",
      cwd: W1,
      streaming: false,
    },
  ];
  await bootClassic(() => import("./app.js?classic-cancelled-retirement-evidence"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  const socket = wsInstances.at(-1);
  await expandClassicWorkspace(W1_ID);
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${w2File}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  harness.sessionFilesGate = [];
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(
    () =>
      expect(harness.sessionFilesGate.some((gate) => gate.paths.includes(oldDraftFile))).toBe(true),
    { timeout: 3000 },
  );
  const staleRetirementGate = harness.sessionFilesGate.find((gate) =>
    gate.paths.includes(oldDraftFile),
  );
  // The foreground returns to W1 while the W2 switch's source retirement waits.
  classicRow(S1).click();
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W1_ID), {
    timeout: 3000,
  });
  await waitClassic(100);
  // A new record is opened in W1 and its host file is present when a later
  // W1 retirement probes it, recording evidence for the new record.
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key: "t",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            Array.isArray(put.tabs) &&
            put.tabs.some((tab) => String(tab.sessionId).startsWith("spawn-")),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  const newDraftId = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1)
    .tabs.find((tab) => String(tab.sessionId).startsWith("spawn-")).sessionId;
  socket.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    requestId: "manual-new-record-snapshot",
    sequence: 9301,
    target: { workspaceId: W1_ID, sessionId: newDraftId, instanceId: `inst-${newDraftId}` },
    state: {
      lifecycle: "Idle",
      pi: {
        sessionFile: newDraftFile,
        isStreaming: false,
        sessionId: newDraftId,
        model: { provider: "anthropic", id: "claude-test" },
      },
      messages: [],
    },
  });
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            Array.isArray(put.tabs) &&
            put.tabs.some(
              (tab) => tab.sessionId === newDraftId && tab.sessionFile === newDraftFile,
            ),
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  await vi.waitFor(() => expect(classicRow(S2)).not.toBeNull(), { timeout: 3000 });
  classicRow(S2).click();
  for (let index = 0; index < 6; index += 1) {
    for (const gate of harness.sessionFilesGate) {
      if (gate === staleRetirementGate || gate.released) continue;
      gate.released = true;
      gate.ok();
    }
    await waitClassic(40);
  }
  await vi.waitFor(
    () =>
      expect(
        globalThis.__picotSessionView.draftEvidenceKeys().some((key) => key.includes(newDraftFile)),
      ).toBe(true),
    { timeout: 3000 },
  );
  // Now release the stale source retirement's absence probe: its batch was
  // cancelled by the foreground return, so the new record's evidence survives.
  staleRetirementGate.released = true;
  staleRetirementGate.ok();
  for (let index = 0; index < 4; index += 1) {
    for (const gate of harness.sessionFilesGate) {
      if (gate.released) continue;
      gate.released = true;
      gate.ok();
    }
    await waitClassic(40);
  }
  await waitClassic(200);
  harness.sessionFilesGate = null;
  expect(
    globalThis.__picotSessionView.draftEvidenceKeys().some((key) => key.includes(newDraftFile)),
  ).toBe(true);
  const lastW1Put = harness.tabsPuts
    .filter((put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs))
    .at(-1);
  expect(lastW1Put.tabs.some((tab) => tab.sessionId === newDraftId)).toBe(true);
});

test("app-owned pointer queue prevents a stale compensation from overwriting a newer sync adoption", async () => {
  const w2File = "/sessions/w2-b1.jsonl";
  const w3File = "/sessions/w3-c1.jsonl";
  const w4File = "/sessions/w4-d1.jsonl";
  harness.workspaces = [
    registryRow(W1_ID, W1, "w1"),
    registryRow(W2_ID, W2, "w2"),
    registryRow(W3_ID, W3, "w3"),
    registryRow(W4_ID, W4, "w4"),
  ];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  };
  for (const id of [W2_ID, W3_ID, W4_ID]) {
    harness.projectDocs[`ui.sessionTabs.project.${id}`] = {
      revision: 1,
      tabs: [],
      activeSessionId: null,
    };
  }
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: w2File, cwd: W2, name: "B", mtime: 3 },
  ];
  harness.sessionsByWorkspace[W3_ID] = [
    { id: "c1", filePath: w3File, cwd: W3, name: "C", mtime: 2 },
  ];
  harness.sessionsByWorkspace[W4_ID] = [
    { id: "d1", filePath: w4File, cwd: W4, name: "D", mtime: 1 },
  ];
  harness.prepareTargets[w2File] = {
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    cwd: W2,
  };
  harness.prepareTargets[w3File] = {
    workspaceId: W3_ID,
    sessionId: "c1",
    instanceId: "inst-c1",
    cwd: W3,
  };
  harness.prepareTargets[w4File] = {
    workspaceId: W4_ID,
    sessionId: "d1",
    instanceId: "inst-d1",
    cwd: W4,
  };
  harness.sessionFilesById.b1 = w2File;
  harness.sessionFilesById.c1 = w3File;
  harness.sessionFilesById.d1 = w4File;
  await bootClassic(() => import("./app.js?classic-pointer-queue-order"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  for (const id of [W2_ID, W3_ID, W4_ID]) {
    await globalThis.__picotSidebar.expandWorkspace(id);
  }
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${w4File}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  const pointerGate = () => harness.lastWorkspaceGate;
  harness.lastWorkspaceGate = [];
  // B adopted; its pointer write is held.
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(() => expect(pointerGate().length).toBe(1), { timeout: 3000 });
  const gateB = pointerGate().splice(0, 1)[0];
  // C is adopted while B's pointer write is still pending (C's pointer write
  // queues behind B in the app-owned chain).
  document.querySelector(`.session-item[data-file-path="${w3File}"]`).click();
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W3_ID}/sessions/c1`),
    {
      timeout: 3000,
    },
  );
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W3_ID), {
    timeout: 3000,
  });
  // Release B's write: it is stale now, so its compensation writes the newly
  // adopted project C; hold that compensation write.
  gateB.ok();
  await vi.waitFor(
    () => expect(pointerGate().some((gate) => gate.args?.value?.workspaceId === W3_ID)).toBe(true),
    { timeout: 3000 },
  );
  const gateCCompensation = pointerGate().find((gate) => gate.args?.value?.workspaceId === W3_ID);
  pointerGate().splice(pointerGate().indexOf(gateCCompensation), 1);
  // D is adopted through syncSessionTabsAfterAdoption's ui.enter path while
  // C's compensation write is still pending.
  await globalThis.__picotSessionView.select({ filePath: w4File, cwd: W4 }, { path: W4 });
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W4_ID}/sessions/d1`),
    {
      timeout: 3000,
    },
  );
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID), {
    timeout: 3000,
  });
  await waitClassic(80);
  // Any direct D pointer write (old bypass) would be pending in the gate; a
  // queued D write appears only after C's compensation is released.
  const directGates = pointerGate().splice(0);
  // From here all later pointer writes respond immediately.
  harness.lastWorkspaceGate = null;
  for (const gate of directGates) gate.ok();
  await waitClassic(40);
  gateCCompensation.ok();
  await waitClassic(250);
  const pointerWrites = harness.tabsPuts.filter(
    (put) => put?.key === "ui.sessionTabs.lastWorkspace",
  );
  expect(pointerWrites.at(-1)?.value?.workspaceId).toBe(W4_ID);
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID);
});

test("classic: an interrupted source retirement skips project-level evidence cleanup", async () => {
  const draftOneFile = "/sessions/w1-refused-1.jsonl";
  const draftTwoFile = "/sessions/w1-refused-2.jsonl";
  const evidenceFile = "/sessions/w1-evidence.jsonl";
  const w2File = "/sessions/w2-b1.jsonl";
  harness.workspaces = [registryRow(W1_ID, W1, "w1"), registryRow(W2_ID, W2, "w2")];
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 1,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "d1", sessionFile: draftOneFile },
      { sessionId: "d2", sessionFile: draftTwoFile },
      { sessionId: "ev", sessionFile: evidenceFile },
    ],
    activeSessionId: "s1",
  };
  harness.projectDocs[`ui.sessionTabs.project.${W2_ID}`] = {
    revision: 1,
    tabs: [],
    activeSessionId: null,
  };
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: w2File, cwd: W2, name: "Beta session", mtime: 1 },
  ];
  harness.prepareTargets[w2File] = {
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    cwd: W2,
  };
  harness.sessionFilesById.b1 = w2File;
  harness.absentSessionFiles.push(draftOneFile, draftTwoFile);
  harness.occupancy = [
    ...harness.occupancy,
    {
      workspaceId: W1_ID,
      sessionId: "d1",
      instanceId: "inst-d1",
      sessionFile: draftOneFile,
      state: "Idle",
      closing: true,
    },
  ];
  await bootClassic(() => import("./app.js?classic-interrupted-retirement-cleanup"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await expandClassicWorkspace(W1_ID);
  // A foreground W1 retirement pass probes all open records: the present file
  // records evidence for "ev" while the first draft's close is refused.
  await vi.waitFor(() => expect(classicRow(S2)).not.toBeNull(), { timeout: 3000 });
  classicRow(S2).click();
  await vi.waitFor(
    () =>
      expect(
        globalThis.__picotSessionView.draftEvidenceKeys().some((key) => key.includes(evidenceFile)),
      ).toBe(true),
    { timeout: 3000 },
  );
  // The fake daemon DB no longer lists "ev" as open; a completed cross-project
  // cleanup would read this document and drop its evidence.
  harness.projectDocs[`ui.sessionTabs.project.${W1_ID}`] = {
    revision: 2,
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "d1", sessionFile: draftOneFile },
      { sessionId: "d2", sessionFile: draftTwoFile },
    ],
    activeSessionId: "s1",
  };
  await globalThis.__picotSidebar.expandWorkspace(W2_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${w2File}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  document.querySelector(`.session-item[data-file-path="${w2File}"]`).click();
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W2_ID), {
    timeout: 3000,
  });
  await waitClassic(250);
  // First close was refused → batch completed=false → no project-level cleanup
  // ran, so the evidence key survives.
  expect(
    globalThis.__picotSessionView.draftEvidenceKeys().some((key) => key.includes(evidenceFile)),
  ).toBe(true);
});

test("classic: an adoption sync whose project read resolves late leaves the newer foreground untouched", async () => {
  const cFile = "/sessions/w3-c1.jsonl";
  const dFile = "/sessions/w4-d1.jsonl";
  harness.workspaces = [
    registryRow(W1_ID, W1, "w1"),
    registryRow(W2_ID, W2, "w2"),
    registryRow(W3_ID, W3, "w3"),
    registryRow(W4_ID, W4, "w4"),
  ];
  for (const id of [W1_ID, W2_ID, W3_ID, W4_ID]) {
    harness.projectDocs[`ui.sessionTabs.project.${id}`] = {
      revision: 1,
      tabs: id === W1_ID ? [{ sessionId: "s1", sessionFile: S1, title: "First session" }] : [],
      activeSessionId: id === W1_ID ? "s1" : null,
    };
  }
  harness.sessionsByWorkspace[W3_ID] = [
    { id: "c1", filePath: cFile, cwd: W3, name: "C", mtime: 2 },
  ];
  harness.sessionsByWorkspace[W4_ID] = [
    { id: "d1", filePath: dFile, cwd: W4, name: "D", mtime: 1 },
  ];
  harness.prepareTargets[cFile] = {
    workspaceId: W3_ID,
    sessionId: "c1",
    instanceId: "inst-c1",
    cwd: W3,
  };
  harness.prepareTargets[dFile] = {
    workspaceId: W4_ID,
    sessionId: "d1",
    instanceId: "inst-d1",
    cwd: W4,
  };
  harness.sessionFilesById.c1 = cFile;
  harness.sessionFilesById.d1 = dFile;
  await bootClassic(() => import("./app.js?classic-stale-sync-ownership"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  // Hold C's project-document read: its adoption sync is stuck in ui.enter.
  let releaseCRead;
  const cReadGate = new Promise((resolve) => {
    releaseCRead = resolve;
  });
  const cDocKey = `ui.sessionTabs.project.${W3_ID}`;
  harness.projectDocReadGatesByKey[cDocKey] = [cReadGate];
  await globalThis.__picotSessionView.select({ filePath: cFile, cwd: W3 }, { path: W3 });
  await vi.waitFor(() => expect(harness.projectDocReadGatesByKey[cDocKey].length).toBe(0), {
    timeout: 3000,
  });
  // D adopts while C's project read is still held.
  await globalThis.__picotSessionView.select({ filePath: dFile, cwd: W4 }, { path: W4 });
  await vi.waitFor(
    () => {
      expect(window.location.pathname).toBe(`/workspaces/${W4_ID}/sessions/d1`);
      expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID);
      const pointers = harness.tabsPuts.filter(
        (put) => put?.key === "ui.sessionTabs.lastWorkspace",
      );
      expect(pointers.at(-1)?.value?.workspaceId).toBe(W4_ID);
    },
    { timeout: 3000 },
  );
  // Release C's stale read: controller, route and pointer must all stay on D.
  releaseCRead();
  await waitClassic(250);
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID);
  expect(window.location.pathname).toBe(`/workspaces/${W4_ID}/sessions/d1`);
  const pointers = harness.tabsPuts.filter((put) => put?.key === "ui.sessionTabs.lastWorkspace");
  expect(pointers.at(-1)?.value?.workspaceId).toBe(W4_ID);
});

test("classic: a queued pointer write skipped after an in-project reselect still repairs the adopted pointer", async () => {
  const bFile = "/sessions/w2-b1.jsonl";
  const cFile = "/sessions/w3-c1.jsonl";
  const d1File = "/sessions/w4-d1.jsonl";
  const d2File = "/sessions/w4-d2.jsonl";
  harness.workspaces = [
    registryRow(W1_ID, W1, "w1"),
    registryRow(W2_ID, W2, "w2"),
    registryRow(W3_ID, W3, "w3"),
    registryRow(W4_ID, W4, "w4"),
  ];
  for (const id of [W1_ID, W2_ID, W3_ID, W4_ID]) {
    harness.projectDocs[`ui.sessionTabs.project.${id}`] = {
      revision: 1,
      tabs: id === W1_ID ? [{ sessionId: "s1", sessionFile: S1, title: "First session" }] : [],
      activeSessionId: id === W1_ID ? "s1" : null,
    };
  }
  harness.sessionsByWorkspace[W2_ID] = [
    { id: "b1", filePath: bFile, cwd: W2, name: "B", mtime: 4 },
  ];
  harness.sessionsByWorkspace[W3_ID] = [
    { id: "c1", filePath: cFile, cwd: W3, name: "C", mtime: 3 },
  ];
  harness.sessionsByWorkspace[W4_ID] = [
    { id: "d1", filePath: d1File, cwd: W4, name: "D1", mtime: 2 },
    { id: "d2", filePath: d2File, cwd: W4, name: "D2", mtime: 1 },
  ];
  harness.prepareTargets[bFile] = {
    workspaceId: W2_ID,
    sessionId: "b1",
    instanceId: "inst-b1",
    cwd: W2,
  };
  harness.prepareTargets[cFile] = {
    workspaceId: W3_ID,
    sessionId: "c1",
    instanceId: "inst-c1",
    cwd: W3,
  };
  harness.prepareTargets[d1File] = {
    workspaceId: W4_ID,
    sessionId: "d1",
    instanceId: "inst-d1",
    cwd: W4,
  };
  harness.prepareTargets[d2File] = {
    workspaceId: W4_ID,
    sessionId: "d2",
    instanceId: "inst-d2",
    cwd: W4,
  };
  harness.sessionFilesById.b1 = bFile;
  harness.sessionFilesById.c1 = cFile;
  harness.sessionFilesById.d1 = d1File;
  harness.sessionFilesById.d2 = d2File;
  await bootClassic(() => import("./app.js?classic-skipped-pointer-compensation"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  const pointerGate = () => harness.lastWorkspaceGate;
  harness.lastWorkspaceGate = [];
  // B adopted; its pointer write is held.
  await globalThis.__picotSessionView.select({ filePath: bFile, cwd: W2 }, { path: W2 });
  await vi.waitFor(() => expect(pointerGate().length).toBe(1), { timeout: 3000 });
  const gateB = pointerGate().splice(0, 1)[0];
  // C adopted while B's write is pending: C's pointer write queues behind B.
  await globalThis.__picotSessionView.select({ filePath: cFile, cwd: W3 }, { path: W3 });
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W3_ID), {
    timeout: 3000,
  });
  // Release B: its stale completion compensates by writing C; hold that write.
  gateB.ok();
  await vi.waitFor(
    () => expect(pointerGate().some((gate) => gate.args?.value?.workspaceId === W3_ID)).toBe(true),
    { timeout: 3000 },
  );
  const gateCCompensation = pointerGate().find((gate) => gate.args?.value?.workspaceId === W3_ID);
  pointerGate().splice(pointerGate().indexOf(gateCCompensation), 1);
  // D adopts; its queued pointer write cannot start until C's compensation
  // resolves. Then the user reselects within D (same project), advancing the
  // foreground generation while D's write is still queued.
  await globalThis.__picotSessionView.select({ filePath: d1File, cwd: W4 }, { path: W4 });
  await vi.waitFor(() => expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID), {
    timeout: 3000,
  });
  await globalThis.__picotSessionView.select({ filePath: d2File, cwd: W4 }, { path: W4 });
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W4_ID}/sessions/d2`),
    { timeout: 3000 },
  );
  // Future requests answer immediately; releasing C's compensation lets the
  // queue drain: stale queued writes skip and must repair the adopted D.
  harness.lastWorkspaceGate = null;
  gateCCompensation.ok();
  await waitClassic(300);
  const pointers = harness.tabsPuts.filter((put) => put?.key === "ui.sessionTabs.lastWorkspace");
  expect(pointers.at(-1)?.value?.workspaceId).toBe(W4_ID);
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID);
});

test("classic: a failed-switch rollback whose source read resolves late leaves the newer adoption untouched", async () => {
  const cFile = "/sessions/w3-c1.jsonl";
  const dFile = "/sessions/w4-d1.jsonl";
  harness.workspaces = [
    registryRow(W1_ID, W1, "w1"),
    registryRow(W2_ID, W2, "w2"),
    registryRow(W3_ID, W3, "w3"),
    registryRow(W4_ID, W4, "w4"),
  ];
  for (const id of [W1_ID, W2_ID, W3_ID, W4_ID]) {
    harness.projectDocs[`ui.sessionTabs.project.${id}`] = {
      revision: 1,
      tabs: id === W1_ID ? [{ sessionId: "s1", sessionFile: S1, title: "First session" }] : [],
      activeSessionId: id === W1_ID ? "s1" : null,
    };
  }
  harness.sessionsByWorkspace[W3_ID] = [
    { id: "c1", filePath: cFile, cwd: W3, name: "C", mtime: 2 },
  ];
  harness.sessionsByWorkspace[W4_ID] = [
    { id: "d1", filePath: dFile, cwd: W4, name: "D", mtime: 1 },
  ];
  harness.prepareTargets[dFile] = {
    workspaceId: W4_ID,
    sessionId: "d1",
    instanceId: "inst-d1",
    cwd: W4,
  };
  harness.sessionFilesById.d1 = dFile;
  harness.failPreparePaths.push(cFile);
  await bootClassic(() => import("./app.js?classic-stale-rollback-ownership"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await globalThis.__picotSidebar.expandWorkspace(W3_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${cFile}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  // Hold the rollback's source-project document read.
  let releaseSourceRead;
  const sourceReadGate = new Promise((resolve) => {
    releaseSourceRead = resolve;
  });
  const sourceDocKey = `ui.sessionTabs.project.${W1_ID}`;
  harness.projectDocReadGatesByKey[sourceDocKey] = [sourceReadGate];
  document.querySelector(`.session-item[data-file-path="${cFile}"]`).click();
  await vi.waitFor(() => expect(harness.projectDocReadGatesByKey[sourceDocKey].length).toBe(0), {
    timeout: 3000,
  });
  // D adopts successfully while the failed switch's rollback read is held.
  await globalThis.__picotSessionView.select({ filePath: dFile, cwd: W4 }, { path: W4 });
  await vi.waitFor(
    () => {
      expect(window.location.pathname).toBe(`/workspaces/${W4_ID}/sessions/d1`);
      expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID);
      const pointers = harness.tabsPuts.filter(
        (put) => put?.key === "ui.sessionTabs.lastWorkspace",
      );
      expect(pointers.at(-1)?.value?.workspaceId).toBe(W4_ID);
    },
    { timeout: 3000 },
  );
  // Release the stale source read: rollback must skip, leaving D everywhere.
  releaseSourceRead();
  await waitClassic(250);
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID);
  expect(window.location.pathname).toBe(`/workspaces/${W4_ID}/sessions/d1`);
  const pointers = harness.tabsPuts.filter((put) => put?.key === "ui.sessionTabs.lastWorkspace");
  expect(pointers.at(-1)?.value?.workspaceId).toBe(W4_ID);
});

test("classic: a failed open whose persist answers after D adoption never self-proves from D's scene", async () => {
  const cFile = "/sessions/w3-c1.jsonl";
  const dFile = "/sessions/w4-d1.jsonl";
  harness.workspaces = [
    registryRow(W1_ID, W1, "w1"),
    registryRow(W3_ID, W3, "w3"),
    registryRow(W4_ID, W4, "w4"),
  ];
  for (const id of [W1_ID, W3_ID, W4_ID]) {
    harness.projectDocs[`ui.sessionTabs.project.${id}`] = {
      revision: 1,
      tabs: id === W1_ID ? [{ sessionId: "s1", sessionFile: S1, title: "First session" }] : [],
      activeSessionId: id === W1_ID ? "s1" : null,
    };
  }
  harness.sessionsByWorkspace[W3_ID] = [
    { id: "c1", filePath: cFile, cwd: W3, name: "C", mtime: 2 },
  ];
  harness.sessionsByWorkspace[W4_ID] = [
    { id: "d1", filePath: dFile, cwd: W4, name: "D", mtime: 1 },
  ];
  harness.prepareTargets[dFile] = {
    workspaceId: W4_ID,
    sessionId: "d1",
    instanceId: "inst-d1",
    cwd: W4,
  };
  harness.sessionFilesById.d1 = dFile;
  harness.failPreparePaths.push(cFile);
  await bootClassic(() => import("./app.js?classic-failed-open-late-persist"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await globalThis.__picotSidebar.expandWorkspace(W3_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${cFile}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  let releasePersist;
  const putGate = {
    arrived: false,
    promise: new Promise((resolve) => {
      releasePersist = resolve;
    }),
  };
  harness.sessionTabsPutGate = putGate;
  document.querySelector(`.session-item[data-file-path="${cFile}"]`).click();
  await vi.waitFor(() => expect(putGate.arrived).toBe(true), { timeout: 3000 });
  // D adopts successfully while C's failed open is still awaiting persist.
  await globalThis.__picotSessionView.select({ filePath: dFile, cwd: W4 }, { path: W4 });
  await vi.waitFor(
    () => {
      expect(window.location.pathname).toBe(`/workspaces/${W4_ID}/sessions/d1`);
      expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID);
      const pointers = harness.tabsPuts.filter(
        (put) => put?.key === "ui.sessionTabs.lastWorkspace",
      );
      expect(pointers.at(-1)?.value?.workspaceId).toBe(W4_ID);
    },
    { timeout: 3000 },
  );
  releasePersist();
  await waitClassic(250);
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID);
  expect(window.location.pathname).toBe(`/workspaces/${W4_ID}/sessions/d1`);
  const pointers = harness.tabsPuts.filter((put) => put?.key === "ui.sessionTabs.lastWorkspace");
  expect(pointers.at(-1)?.value?.workspaceId).toBe(W4_ID);
});

test("classic: a provisional entry whose project read resolves late abandons the whole open request", async () => {
  const cFile = "/sessions/w3-c1.jsonl";
  const dFile = "/sessions/w4-d1.jsonl";
  harness.workspaces = [
    registryRow(W1_ID, W1, "w1"),
    registryRow(W3_ID, W3, "w3"),
    registryRow(W4_ID, W4, "w4"),
  ];
  for (const id of [W1_ID, W3_ID, W4_ID]) {
    harness.projectDocs[`ui.sessionTabs.project.${id}`] = {
      revision: 1,
      tabs: id === W1_ID ? [{ sessionId: "s1", sessionFile: S1, title: "First session" }] : [],
      activeSessionId: id === W1_ID ? "s1" : null,
    };
  }
  harness.sessionsByWorkspace[W3_ID] = [
    { id: "c1", filePath: cFile, cwd: W3, name: "C", mtime: 2 },
  ];
  harness.sessionsByWorkspace[W4_ID] = [
    { id: "d1", filePath: dFile, cwd: W4, name: "D", mtime: 1 },
  ];
  harness.prepareTargets[dFile] = {
    workspaceId: W4_ID,
    sessionId: "d1",
    instanceId: "inst-d1",
    cwd: W4,
  };
  harness.sessionFilesById.d1 = dFile;
  harness.failPreparePaths.push(cFile);
  await bootClassic(() => import("./app.js?classic-provisional-entry-late-read"), {
    route: `/workspaces/${W1_ID}/sessions/s1`,
  });
  await globalThis.__picotSidebar.expandWorkspace(W3_ID);
  await vi.waitFor(
    () =>
      expect(document.querySelectorAll(`.session-item[data-file-path="${cFile}"]`).length).toBe(1),
    { timeout: 3000 },
  );
  let releaseCRead;
  const cReadGate = new Promise((resolve) => {
    releaseCRead = resolve;
  });
  const cDocKey = `ui.sessionTabs.project.${W3_ID}`;
  harness.projectDocReadGatesByKey[cDocKey] = [cReadGate];
  document.querySelector(`.session-item[data-file-path="${cFile}"]`).click();
  await vi.waitFor(() => expect(harness.projectDocReadGatesByKey[cDocKey].length).toBe(0), {
    timeout: 3000,
  });
  // D adopts while C's provisional project read is still held.
  await globalThis.__picotSessionView.select({ filePath: dFile, cwd: W4 }, { path: W4 });
  await vi.waitFor(
    () => {
      expect(window.location.pathname).toBe(`/workspaces/${W4_ID}/sessions/d1`);
      expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID);
      const pointers = harness.tabsPuts.filter(
        (put) => put?.key === "ui.sessionTabs.lastWorkspace",
      );
      expect(pointers.at(-1)?.value?.workspaceId).toBe(W4_ID);
    },
    { timeout: 3000 },
  );
  // Release the stale C read: the entire C request is abandoned.
  releaseCRead();
  await waitClassic(250);
  expect(globalThis.__picotSessionView.tabsWorkspaceId()).toBe(W4_ID);
  expect(window.location.pathname).toBe(`/workspaces/${W4_ID}/sessions/d1`);
  const pointers = harness.tabsPuts.filter((put) => put?.key === "ui.sessionTabs.lastWorkspace");
  expect(pointers.at(-1)?.value?.workspaceId).toBe(W4_ID);
  expect(document.getElementById("messages").textContent).not.toContain("Failed to switch session");
});

test("classic: the toolbar follows the current viewed session, not the project rollup", async () => {
  await bootClassic(() => import("./app.js?classic-toolbar-current-session"), {
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s1",
  });
  const socket = wsInstances.at(-1);
  await expandClassicWorkspace();
  const tag = () => document.getElementById("header-task-tag");

  // The viewed session A is running: the toolbar shows its state.
  socket.event(FG_TARGET, { type: "agent_start" });
  await vi.waitFor(() => expect(tag().textContent).toBe("Running"), { timeout: 3000 });
  expect(tag().hidden).toBe(false);

  // Switching to an idle session B clears the toolbar even though A still runs.
  classicRow(S2).click();
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s2`),
    {
      timeout: 3000,
    },
  );
  await vi.waitFor(() => expect(tag().hidden).toBe(true), { timeout: 3000 });
  expect(tag().textContent).toBe("");
  expect(tag().dataset.state).toBe("none");

  // Back on A it shows the running state again.
  classicRow(S1).click();
  await vi.waitFor(
    () => expect(window.location.pathname).toBe(`/workspaces/${W1_ID}/sessions/s1`),
    {
      timeout: 3000,
    },
  );
  await vi.waitFor(() => expect(tag().textContent).toBe("Running"), { timeout: 3000 });
  expect(tag().hidden).toBe(false);
});

test("classic: a working session lights the project row dot; all idle draws none", async () => {
  await bootClassic(() => import("./app.js?classic-project-row-dot"), {
    tabs: [
      { sessionId: "s1", sessionFile: S1, title: "First session" },
      { sessionId: "s2", sessionFile: S2, title: "Second session" },
    ],
    activeSessionId: "s1",
  });
  const socket = wsInstances.at(-1);
  await expandClassicWorkspace();
  const group = () =>
    [...document.querySelectorAll(".workspace-group")].find((node) =>
      node.querySelector(".workspace-name")?.textContent?.startsWith("w1"),
    );
  const dot = () => group()?.querySelector(".project-task-dot") ?? null;

  await vi.waitFor(() => expect(group()).toBeTruthy(), { timeout: 3000 });
  expect(dot()).toBeNull();

  socket.event(S2_TARGET, { type: "agent_start" });
  await vi.waitFor(() => expect(dot()?.dataset.state).toBe("working"), { timeout: 3000 });
});

test("classic: the row close control runs the exact-stop chain and shrinks the open set", async () => {
  await bootClassic(() => import("./app.js?classic-row-close-button"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  await vi.waitFor(() => expect(classicRow(S2)).not.toBeNull(), { timeout: 3000 });
  // A history row that is not open gets no close control.
  expect(classicRow(S2).querySelector(".session-close-btn")).toBeNull();

  const close = classicRow(S1).querySelector(".session-close-btn");
  expect(close).not.toBeNull();
  close.click();

  await vi.waitFor(
    () =>
      expect(
        ipc.calls.some(
          (call) =>
            call.command === "daemon_agent_stop" &&
            call.args?.workspaceId === W1_ID &&
            call.args?.sessionId === "s1" &&
            call.args?.instanceId === "inst-current" &&
            call.args?.requireIdle === true,
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  await vi.waitFor(
    () =>
      expect(
        harness.tabsPuts.some(
          (put) =>
            put?.workspaceId === W1_ID &&
            Array.isArray(put.tabs) &&
            put.tabs.length === 0 &&
            put.activeSessionId === null,
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
});

test("classic: the row close control refuses a working session and keeps it open", async () => {
  await bootClassic(() => import("./app.js?classic-row-close-working"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  const socket = wsInstances.at(-1);
  await expandClassicWorkspace();
  socket.event(FG_TARGET, { type: "agent_start" });
  await vi.waitFor(() => expect(classicRow(S1)?.dataset.state).toBe("working"), {
    timeout: 3000,
  });

  const close = classicRow(S1).querySelector(".session-close-btn");
  expect(close).not.toBeNull();
  close.click();

  await vi.waitFor(
    () =>
      expect(document.getElementById("messages").textContent).toContain(
        enMessages.tabs.notice.busyNotClosable,
      ),
    { timeout: 3000 },
  );
  expect(ipc.calls.some((call) => call.command === "daemon_agent_stop")).toBe(false);
  expect(
    harness.tabsPuts.some(
      (put) => put?.workspaceId === W1_ID && Array.isArray(put.tabs) && put.tabs.length === 0,
    ),
  ).toBe(false);
  expect(classicRow(S1).classList.contains("session-open")).toBe(true);
});

const STUBBED_MODELS = [
  { provider: "anthropic", id: "claude-old", name: "Old", contextWindow: 100000 },
  { provider: "anthropic", id: "claude-test", name: "Test", contextWindow: 200000 },
];
const VISIBLE_CATALOG = [
  {
    provider: "anthropic",
    models: [
      {
        provider: "anthropic",
        id: "claude-test",
        available: true,
        visible: true,
        contextWindow: 200000,
      },
    ],
  },
];

function openClassicNewSessionFromMenu() {
  document
    .querySelector(".workspace-header")
    .dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  const item = [...document.querySelectorAll(".sidebar-context-menu .context-menu-item")].find(
    (button) => button.textContent === enMessages.tabs.newAction,
  );
  expect(item).toBeTruthy();
  item.click();
}

async function waitBootModelFetch(socket) {
  // The handshake's one-second timer is the only boot model refresh; let it
  // land on s1 before measuring the spawned runtime's refresh.
  await vi.waitFor(
    () =>
      expect(
        socket.sent.some(
          (frame) =>
            frame.type === "runtime_request" &&
            frame.command?.type === "get_available_models" &&
            frame.target?.sessionId === "s1",
        ),
      ).toBe(true),
    { timeout: 3000 },
  );
  await idle(50);
}

test("classic: project menu New session refreshes model info for the spawned runtime", async () => {
  harness.availableModels = STUBBED_MODELS;
  harness.modelCatalog = VISIBLE_CATALOG;
  harness.snapshotModels.s1 = { provider: "anthropic", id: "claude-old" };
  harness.snapshotModels["spawn-1"] = null;
  harness.stateModels.s1 = { provider: "anthropic", id: "claude-old" };
  harness.stateModels["spawn-1"] = {
    provider: "anthropic",
    id: "claude-test",
    contextWindow: 200000,
  };
  const socket = await bootClassic(() => import("./app.js?classic-new-session-model"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  const label = () => document.getElementById("model-dropdown-label").textContent;
  await vi.waitFor(() => expect(label()).toBe("old"), { timeout: 3000 });
  await waitBootModelFetch(socket);

  openClassicNewSessionFromMenu();
  await vi.waitFor(
    () => expect(socket.snapshotTargets().some((t) => t?.sessionId === "spawn-1")).toBe(true),
    { timeout: 3000 },
  );
  const targeted = (type) =>
    socket.sent.some(
      (frame) =>
        frame.type === "runtime_request" &&
        frame.command?.type === type &&
        frame.target?.sessionId === "spawn-1",
    );
  await vi.waitFor(() => {
    expect(targeted("get_available_models")).toBe(true);
    expect(targeted("get_state")).toBe(true);
  });
  // The fresh runtime's get_state model replaced the previous session's label.
  await vi.waitFor(() => expect(label()).toBe("test"), { timeout: 3000 });
  document.getElementById("model-dropdown-btn").click();
  await vi.waitFor(() =>
    expect(
      document.querySelectorAll("#model-dropdown-menu .model-dropdown-item").length,
    ).toBeGreaterThan(0),
  );
  expect(document.getElementById("model-dropdown-menu").textContent).toContain("claude-test");
});

test("classic: a spawned runtime with no selected model adopts a visible model", async () => {
  harness.availableModels = STUBBED_MODELS;
  harness.modelCatalog = VISIBLE_CATALOG;
  harness.snapshotModels.s1 = { provider: "anthropic", id: "claude-old" };
  harness.snapshotModels["spawn-1"] = null;
  harness.stateModels.s1 = { provider: "anthropic", id: "claude-old" };
  const socket = await bootClassic(() => import("./app.js?classic-new-session-model-fallback"), {
    tabs: [{ sessionId: "s1", sessionFile: S1, title: "First session" }],
    activeSessionId: "s1",
  });
  await expandClassicWorkspace();
  const label = () => document.getElementById("model-dropdown-label").textContent;
  await vi.waitFor(() => expect(label()).toBe("old"), { timeout: 3000 });
  await waitBootModelFetch(socket);

  openClassicNewSessionFromMenu();
  await vi.waitFor(
    () => expect(socket.snapshotTargets().some((t) => t?.sessionId === "spawn-1")).toBe(true),
    { timeout: 3000 },
  );
  await vi.waitFor(() => {
    const setModel = socket.sent.find(
      (frame) =>
        frame.type === "runtime_request" &&
        frame.command?.type === "set_model" &&
        frame.target?.sessionId === "spawn-1",
    );
    expect(setModel?.command).toMatchObject({
      provider: "anthropic",
      modelId: "claude-test",
    });
  });
  await vi.waitFor(() => expect(label()).toBe("test"), { timeout: 3000 });
  document.getElementById("model-dropdown-btn").click();
  await vi.waitFor(() =>
    expect(
      document.querySelectorAll("#model-dropdown-menu .model-dropdown-item").length,
    ).toBeGreaterThan(0),
  );
});
