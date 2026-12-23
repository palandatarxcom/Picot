// ABOUTME: Verifies cross-workspace session selection adopts the target in place.
// ABOUTME: The document stays alive: pushState replaces location.assign navigation.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n, setMessages } from "./i18n.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));
const zhMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/zh.json"), "utf8"));

const wsInstances = [];
let sequence = 0;
// When true, workspace_transition_commit replies with an error — lets a test
// hold the prepare-success/commit-failure shape of a switch.
let commitFails = false;

const S2 = "/pi/sessions/w2/s2.jsonl";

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
      this.reply({
        type: "runtime_snapshot",
        protocolVersion: 2,
        requestId: envelope.requestId,
        sequence: ++sequence,
        target: envelope.target,
        state: {
          lifecycle: "Idle",
          pi: {
            sessionFile: S2,
            isStreaming: false,
            sessionId: envelope.target?.sessionId || null,
            model: { provider: "anthropic", id: "claude-test" },
          },
          messages: [],
        },
      });
      return;
    }
    if (envelope.type === "data_request") {
      if (envelope.operation === "workspace_sessions") {
        const first = envelope.workspaceId === "w1-uuid";
        this.reply({
          type: "data_response",
          requestId: envelope.requestId,
          ok: true,
          path: first ? "/w1" : "/w2",
          dirName: first ? "w1" : "w2",
          sessions: first
            ? [{ filePath: "/sessions/h1.jsonl", name: "H1" }]
            : [{ filePath: "/sessions/h2.jsonl", name: "H2" }],
          sessionCount: 1,
        });
        return;
      }
      this.reply({ type: "data_response", requestId: envelope.requestId, ok: true, messages: [] });
      return;
    }
    if (envelope.type === "runtime_request") {
      const data = envelope.command?.type === "get_commands" ? { commands: [] } : {};
      this.reply({
        type: "runtime_response",
        requestId: envelope.requestId,
        response: { success: true, data },
      });
      return;
    }
    if (envelope.type === "host_request") {
      let response = null;
      if (envelope.operation === "workspace.list")
        response = {
          workspaces: [
            { workspaceId: "w1-uuid", canonicalPath: "/w1" },
            { workspaceId: "w2-uuid", canonicalPath: "/w2" },
          ],
          removed: [],
        };
      else if (envelope.operation === "runtime_instances") {
        // Production timing: a freshly spawned runtime stays invisible to
        // this summary until Pi's first get_state lands (a session-<uuid>
        // id never matches a JSONL header), so spawn races see an empty list.
        response = { instances: [] };
      } else if (envelope.operation === "workspace_target_prepare") {
        // Same-workspace spawns (Cmd+T on the current cwd) answer "same"
        // with the workspace's own target; everything else is a cross add.
        const same = envelope.args?.targetCwd === "/w1";
        response = same
          ? {
              classification: "same",
              transitionGeneration: 7,
              targetWorkspaceId: "w1-uuid",
              targetSessionId: "s1-new",
              targetInstanceId: "instance-new",
              targetOrigin: `${globalThis.location.origin}/workspaces/w1-uuid/sessions/s1-new`,
            }
          : {
              classification: "cross",
              transitionGeneration: 7,
              targetWorkspaceId: "w2",
              targetSessionId: "s2",
              targetInstanceId: "instance-2",
              targetOrigin: `${globalThis.location.origin}/workspaces/w2/sessions/s2`,
            };
      } else if (envelope.operation === "workspace_transition_commit") {
        if (commitFails) {
          this.reply({
            type: "host_response",
            requestId: envelope.requestId,
            ok: false,
            error: "commit exploded",
          });
          return;
        }
        response = {
          targetOrigin: `${globalThis.location.origin}/workspaces/w2/sessions/s2`,
          workspaceGeneration: 9,
        };
      } else if (envelope.operation === "ephemeral_bootstrap") {
        response = [];
      } else if (envelope.operation === "pick_folder") {
        response = "/w2";
      } else if (envelope.operation === "workspace.add") {
        response = {
          added: true,
          workspace: { workspaceId: "w2-uuid", canonicalPath: "/w2" },
        };
      } else if (envelope.operation === "workspace.remove") {
        response = { removed: true };
      } else if (envelope.operation === "workspace_transition_cancel") {
        response = { cancelled: true };
      }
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
  sequence = 0;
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

const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

test("a failed commit cancels the prepared workspace transition", async () => {
  // Regression (Windows field report 2026-12-09): a commit failure left the
  // prepared transition pending forever, so every later switch in this
  // window died on "a workspace transition is already in progress". The
  // catch must cancel the generation it prepared.
  commitFails = true;
  try {
    await import("./app.js?cross-commit-cancel");
    const ws = wsInstances.at(-1);
    await settle();
    globalThis.__picotSessionView.setFileBrowserWorkspacePath("/w1");
    await globalThis.__picotSessionView.select({ filePath: S2, cwd: "/w2" }, { path: "/w2" });
    await settle();
    const cancel = ws.sent.find(
      (frame) =>
        frame.type === "host_request" &&
        frame.operation === "workspace_transition_cancel" &&
        frame.args?.transitionGeneration === 7,
    );
    expect(cancel).toBeTruthy();
    expect(document.getElementById("messages")?.textContent).toContain("Failed to switch session");
  } finally {
    commitFails = false;
  }
});

test("cross-workspace select adopts the target in place instead of navigating", async () => {
  await import("./app.js?cross-inplace");
  const ws = wsInstances.at(-1);
  await settle();

  // The file browser currently shows workspace w1's tree, so selecting a
  // session whose cwd is w2 takes the cross-workspace branch.
  globalThis.__picotSessionView.setFileBrowserWorkspacePath("/w1");
  const workspaceListCallsBefore = ws.sent.filter(
    (frame) => frame.type === "host_request" && frame.operation === "workspace.list",
  ).length;

  await globalThis.__picotSessionView.select({ filePath: S2, cwd: "/w2" }, { path: "/w2" });
  await settle();

  // 1. No full-page navigation: jsdom has no real assign, so the legacy path
  //    would abort in navigateInWindow and leave the route untouched. The
  //    pathname check below therefore fails red until the switch is in place.
  // 2. The canonical route moved to the adopted runtime (pushState).
  expect(window.location.pathname).toBe("/workspaces/w2/sessions/s2");
  // 3. The runtime channel re-targeted to the prepared w2/s2 instance.
  const subscribed = ws.sent.some(
    (frame) =>
      frame.type === "runtime_subscribe" &&
      frame.target?.workspaceId === "w2" &&
      frame.target?.sessionId === "s2" &&
      frame.target?.instanceId === "instance-2",
  );
  expect(subscribed).toBe(true);
  // 4. The terminal rebinding carries the committed workspace generation, so
  //    the frozen panel can reattach without a page reload.
  const terminalList = ws.sent.find(
    (frame) =>
      frame.type === "terminal_command" &&
      frame.payload?.type === "terminal_list" &&
      frame.workspaceGeneration === 9,
  );
  expect(terminalList).toBeTruthy();
  // 5. The sidebar data refreshed for the new workspace.
  const workspaceListCallsAfter = ws.sent.filter(
    (frame) => frame.type === "host_request" && frame.operation === "workspace.list",
  ).length;
  expect(workspaceListCallsAfter).toBeGreaterThan(workspaceListCallsBefore);
});

test("a spawned new session adopts in place and releases the ephemeral locks", async () => {
  await import("./app.js?cross-inplace-spawn");
  const ws = wsInstances.at(-1);
  await settle();

  // Cmd+T drives the header "+ New Session" path: spawnFreshSession with
  // forceNewSession, then the in-place adoption tail.
  const input = document.getElementById("message-input");
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "t", metaKey: true, bubbles: true, cancelable: true }),
  );
  // The launch is light: no full-screen swap overlay, but the composer is
  // busy so a prompt cannot race the adoption into the outgoing runtime.
  expect(document.body.classList.contains("swapping-instance")).toBe(false);
  expect(input.disabled).toBe(true);
  await settle(200);

  const prepare = ws.sent.find(
    (frame) => frame.type === "host_request" && frame.operation === "workspace_target_prepare",
  );
  expect(prepare?.args?.forceNewSession).toBe(true);
  // The document survived: the route moved to the spawned runtime (Cmd+T
  // targets the current cwd, so this mock answers the same-workspace arm).
  expect(window.location.pathname).toBe("/workspaces/w1-uuid/sessions/s1-new");
  const subscribed = ws.sent.some(
    (frame) =>
      frame.type === "runtime_subscribe" &&
      frame.target?.sessionId === "s1-new" &&
      frame.target?.instanceId === "instance-new",
  );
  expect(subscribed).toBe(true);
  // The adoption released the ephemeral surfaces: the rebind pulled the
  // owner's ephemeral descriptors instead of leaving them locked.
  const ephemeralBootstraps = ws.sent.filter(
    (frame) => frame.type === "host_request" && frame.operation === "ephemeral_bootstrap",
  );
  expect(ephemeralBootstraps.length).toBeGreaterThanOrEqual(1);
  // The composer is live again and the spawned session has a pending
  // provisional row (the old boot-time placeholder, now owned by adoption).
  expect(input.disabled).toBe(false);
  expect(globalThis.__picotSidebar.isProvisionalPending()).toBe(true);
});

test("adding a workspace via the picker binds it empty instead of spawning", async () => {
  await import("./app.js?cross-inplace-readd");
  const ws = wsInstances.at(-1);
  await settle();

  const control = (operation) =>
    ws.sent.filter(
      (frame) =>
        (frame.type === "host_request" || frame.type === "data_request") &&
        frame.operation === operation,
    );

  // Pick a workspace via the picker: pick_folder → workspace.add → prepare
  // (bindOnly, no runtime) → commit → workspace-only route with the static
  // welcome. The launch is light: no full-screen swap overlay covers the page.
  const pickerPromise = globalThis.__picotSidebar.addProjectViaPicker();
  expect(document.body.classList.contains("swapping-instance")).toBe(false);
  await pickerPromise;
  await settle(200);

  expect(control("pick_folder").length).toBeGreaterThanOrEqual(1);
  expect(control("workspace.add").length).toBeGreaterThanOrEqual(1);
  const prepare = control("workspace_target_prepare").at(-1);
  expect(prepare?.args?.bindOnly).toBe(true);
  expect(prepare?.args?.forceNewSession).toBe(false);
  expect(control("workspace_transition_commit").length).toBeGreaterThanOrEqual(1);
  // The document survived: the route moved onto the added workspace's
  // workspace-only page and no session runtime was adopted.
  expect(window.location.pathname).toBe("/workspaces/w2-uuid");
  expect(document.querySelector("#messages .welcome")).not.toBeNull();
  expect(
    ws.sent.some((frame) => frame.type === "runtime_subscribe" && frame.target?.sessionId === "s2"),
  ).toBe(false);
});

test("a registry_changed arriving mid-launch still refreshes the sidebar", async () => {
  await import("./app.js?cross-inplace-bucket-race");
  const ws = wsInstances.at(-1);
  await settle();

  const control = (operation) =>
    ws.sent.filter(
      (frame) =>
        (frame.type === "host_request" || frame.type === "data_request") &&
        frame.operation === operation,
    );

  // The host broadcasts registry_changed twice around a spawn: the add
  // itself, and the session-bucket record once Pi's first get_state lands.
  // The bucket one can arrive while the launch flow is still in flight
  // (workspaceLaunchInProgress), which is exactly when a re-added
  // workspace's history rows need the refresh to appear.
  const originalSend = ws.send.bind(ws);
  let addRequest = null;
  ws.send = (raw) => {
    const envelope = JSON.parse(raw);
    if (envelope.type === "host_request" && envelope.operation === "workspace.add") {
      // Hold the add reply: the launch stays mid-flight
      // (workspaceLaunchInProgress), isolating the registry event's effect.
      addRequest = envelope;
      // Synchronous delivery, strictly before the add reply resolves — the
      // mid-launch window where the old guard swallowed the refresh.
      ws.onmessage({
        data: JSON.stringify({
          type: "registry_changed",
          reason: "session_bucket_recorded",
        }),
      });
      return;
    }
    return originalSend(raw);
  };

  const listsBefore = control("workspace.list").length;
  // Drive the real toolbar button: it is what raises
  // workspaceLaunchInProgress around the picker flow.
  document.getElementById("add-project-btn").click();
  await new Promise((resolve) => setTimeout(resolve, 200));

  // While the launch is still awaiting the add reply, the registry event
  // must have refreshed the sidebar's registry data — swallowing it here
  // hides a re-added workspace's history when the bucket record lands fast.
  expect(control("workspace.list").length).toBeGreaterThan(listsBefore);

  // Release the launch: answer the held add and let the flow finish.
  if (addRequest) {
    ws.reply({
      type: "host_response",
      requestId: addRequest.requestId,
      ok: true,
      response: {
        added: true,
        workspace: { workspaceId: "w2-uuid", canonicalPath: "/w2" },
      },
    });
  }
  ws.send = originalSend;
  await new Promise((resolve) => setTimeout(resolve, 400));
});

test("a same-workspace spawn keeps the loaded history on screen", async () => {
  await import("./app.js?same-spawn-history");
  const ws = wsInstances.at(-1);
  await settle();

  // The registry row carries an id so its history can load, and the
  // sessions op answers one persisted session.
  const control = (operation) =>
    ws.sent.filter(
      (frame) =>
        (frame.type === "host_request" || frame.type === "data_request") &&
        frame.operation === operation,
    );
  const expanded = await globalThis.__picotSidebar.expandWorkspace("w1-uuid");
  expect(expanded).toBe(true);
  await settle();
  const historyItem = document.querySelector(".session-item[data-file-path='/sessions/h1.jsonl']");
  expect(historyItem).not.toBeNull();

  const listCalls = control("workspace.list").length;
  const sessionCalls = control("workspace_sessions").length;

  // Cmd+T spawns into the SAME workspace: the history list is unchanged
  // and must stay on screen — no blanking, no re-fetch round trip.
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "t", metaKey: true, bubbles: true, cancelable: true }),
  );
  await settle(200);

  expect(
    document.querySelector(".session-item[data-file-path='/sessions/h1.jsonl']"),
  ).not.toBeNull();
  expect(globalThis.__picotSidebar.hasLoadedSessions("w1-uuid")).toBe(true);
  expect(control("workspace.list").length).toBe(listCalls);
  expect(control("workspace_sessions").length).toBe(sessionCalls);
});

test("expanding ANOTHER workspace right after a same-workspace spawn", async () => {
  await import("./app.js?same-spawn-then-expand");
  await settle();

  // 1. Same-workspace spawn (the "+" button path).
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "t", metaKey: true, bubbles: true, cancelable: true }),
  );
  await settle(200);

  // 2. Expand the OTHER workspace: its history must appear on first click.
  const expanded = await globalThis.__picotSidebar.expandWorkspace("w2-uuid");
  expect(expanded).toBe(true);
  await settle(200);

  const item = document.querySelector(".session-item[data-file-path='/sessions/h2.jsonl']");
  expect(item).not.toBeNull();
});

test("a same-workspace spawn does not rebuild the history row nodes", async () => {
  await import("./app.js?same-spawn-node-stability");
  await settle();

  // Load the history so its item nodes exist.
  const expanded = await globalThis.__picotSidebar.expandWorkspace("w1-uuid");
  expect(expanded).toBe(true);
  await settle();
  const historyBefore = document.querySelector(
    ".session-item[data-file-path='/sessions/h1.jsonl']",
  );
  expect(historyBefore).not.toBeNull();

  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "t", metaKey: true, bubbles: true, cancelable: true }),
  );
  await settle(200);

  // The provisional row joins; the history item must keep its exact node.
  const historyAfter = document.querySelector(".session-item[data-file-path='/sessions/h1.jsonl']");
  expect(historyAfter).toBe(historyBefore);
});

test("a tile '+' on an expanded non-current workspace keeps its history", async () => {
  // Dr. Lin's exact sequence: open a session in workspace A, expand B's
  // list, then click B's tile "+" — B's list must not blank out.
  await import("./app.js?tile-plus-cross-workspace");
  await settle();

  // A session is open in w1 (the boot route), and w2's history is loaded.
  const expanded = await globalThis.__picotSidebar.expandWorkspace("w2-uuid");
  expect(expanded).toBe(true);
  await settle();
  const historyBefore = document.querySelector(
    ".session-item[data-file-path='/sessions/h2.jsonl']",
  );
  expect(historyBefore).not.toBeNull();

  const control = (operation) =>
    wsInstances
      .at(-1)
      .sent.filter(
        (frame) =>
          (frame.type === "host_request" || frame.type === "data_request") &&
          frame.operation === operation,
      );
  const listCalls = control("workspace.list").length;

  // The tile "+" on w2 (owner still bound to w1) answers "cross" from the
  // host; the loaded history must survive the adoption anyway.
  await globalThis.__picotSidebar.newProjectChat({ path: "/w2", source: "registry" });
  await settle(200);

  expect(document.querySelector(".session-item[data-file-path='/sessions/h2.jsonl']")).toBe(
    historyBefore,
  );
  expect(control("workspace.list").length).toBe(listCalls);
});

// ── Classic-mode take-over (design §8) ────────────────────────────────────
// A classic window shows one session and has no tab controller, so the mirror
// state is per session, keyed by the host broadcast's sessionId. The window is
// read-only while another window owns it: banner, dead composer, take-back.

/** The host's take-over broadcast for the session this window is showing. */
const takenOver = (sessionId = "s1") => ({
  type: "project_control_changed",
  workspaceId: "w1",
  sessionId,
  fromOwner: "native-workspace-w1-uuid",
  toOwner: "native-workspace-w1-uuid-2",
});

/** The launch-mode cookie the app samples once at boot (unknown defaults tabs). */
const applyLaunchMode = (mode) => {
  document.cookie = `picot-chat-interface-applied=${mode}; path=/`;
};

test("a classic window mirrors the session another window took over", async () => {
  applyLaunchMode("classic");
  await import("./app.js?classic-mirror-flip");
  const ws = wsInstances.at(-1);
  await settle();
  expect(document.querySelector(".classic-mirror-banner")).toBeNull();
  expect(document.querySelector(".classic-take-back")).toBeNull();
  expect(document.getElementById("chat-form").classList.contains("hidden")).toBe(false);

  ws.reply(takenOver());

  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).not.toBeNull());
  const banner = document.querySelector(".classic-mirror-banner");
  const hint = banner.querySelector('[role="status"]');
  expect(hint.textContent).toContain(enMessages.workspace.controlTakenOver);
  // §8: the banner above the transcript carries the take-back button beside
  // its hint; the status node holds text only and the composer row stays hidden.
  const takeBack = banner.querySelector(".classic-take-back");
  expect(takeBack).not.toBeNull();
  expect(takeBack.tagName).toBe("BUTTON");
  expect(takeBack.type).toBe("button");
  expect(takeBack.textContent).toBe(enMessages.workspace.takeBackControl);
  expect(hint.contains(takeBack)).toBe(false);
  expect(hint.compareDocumentPosition(takeBack) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(document.querySelector(".input-area .classic-take-back")).toBeNull();
  expect(document.getElementById("chat-form").classList.contains("hidden")).toBe(true);
  expect(document.getElementById("message-input").disabled).toBe(true);
  expect(document.getElementById("send-btn").disabled).toBe(true);
});

test("the classic mirror's take-back button uses the Chinese label", async () => {
  applyLaunchMode("classic");
  await import("./app.js?classic-mirror-zh");
  const ws = wsInstances.at(-1);
  await settle();
  setMessages(zhMessages);
  try {
    ws.reply(takenOver());
    await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).not.toBeNull());
    const banner = document.querySelector(".classic-mirror-banner");
    const hint = banner.querySelector('[role="status"]');
    const takeBack = banner.querySelector(".classic-take-back");
    expect(hint.textContent).toBe(zhMessages.workspace.controlTakenOver);
    expect(takeBack.textContent).toBe("重新控制");
    expect(hint.compareDocumentPosition(takeBack) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector(".input-area .classic-take-back")).toBeNull();
  } finally {
    setMessages(enMessages);
  }
});

test("a mirrored classic session keeps rendering its live stream", async () => {
  applyLaunchMode("classic");
  await import("./app.js?classic-mirror-stream");
  const ws = wsInstances.at(-1);
  await settle();
  ws.reply(takenOver());
  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).not.toBeNull());

  // The take-over rebound owner and generation but left the runtime triple
  // intact, so this window's own subscription keeps delivering frames that look
  // foreground. A mirror still paints them (design §7/§8) — content is read-only
  // visibility, not a send right.
  ws.reply({
    type: "runtime_snapshot",
    protocolVersion: 2,
    sequence: 9101,
    target: { workspaceId: "w1", sessionId: "s1", instanceId: "primary" },
    state: {
      lifecycle: "Working",
      pi: {
        sessionFile: S2,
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
  // Painting the stream must not be mistaken for gaining control back.
  expect(document.querySelector(".classic-mirror-banner")).not.toBeNull();
});

test("the classic mirror's take-back re-selects the session and clears the banner", async () => {
  applyLaunchMode("classic");
  await import("./app.js?classic-mirror-take-back");
  const ws = wsInstances.at(-1);
  await settle();
  ws.reply(takenOver());
  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).not.toBeNull());

  const preparesBefore = ws.sent.filter(
    (frame) => frame.type === "host_request" && frame.operation === "workspace_target_prepare",
  ).length;
  // The workspace path the real boot resolves from workspace.list — jsdom
  // cannot run that load, so the take-back's cwd is seeded.
  globalThis.__picotSessionView.setForegroundWorkspacePath("/w1");
  document.querySelector(".classic-take-back").click();

  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).toBeNull());
  // The take-back is the ordinary select flow: the host rebinds to this window
  // (design §6 — any select is a take-over) and the adoption clears the mirror.
  const prepares = ws.sent.filter(
    (frame) => frame.type === "host_request" && frame.operation === "workspace_target_prepare",
  );
  expect(prepares.length).toBeGreaterThan(preparesBefore);
  expect(prepares.at(-1).args?.sessionPath).toBe(S2);
  expect(document.getElementById("chat-form").classList.contains("hidden")).toBe(false);
});

const classicPrepares = (ws) =>
  ws.sent.filter(
    (frame) => frame.type === "host_request" && frame.operation === "workspace_target_prepare",
  );

test("focusing a mirrored classic window takes the session back", async () => {
  applyLaunchMode("classic");
  await import("./app.js?classic-mirror-focus-take-back");
  const ws = wsInstances.at(-1);
  await settle();
  ws.reply(takenOver());
  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).not.toBeNull());
  globalThis.__picotSessionView.setForegroundWorkspacePath("/w1");
  const preparesBefore = classicPrepares(ws).length;

  // Only the window's own focus triggers the take-back; it issues the same
  // select as the manual button (design §6) and the adoption clears the mirror.
  window.dispatchEvent(new Event("focus"));

  await vi.waitFor(() => expect(classicPrepares(ws).length).toBeGreaterThan(preparesBefore));
  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).toBeNull(), {
    timeout: 3000,
  });
  expect(classicPrepares(ws).at(-1).args?.sessionPath).toBe(S2);
  expect(document.getElementById("chat-form").classList.contains("hidden")).toBe(false);
  expect(document.getElementById("message-input").disabled).toBe(false);

  // Once the mirror is gone, another focus changes nothing.
  const preparesAfter = classicPrepares(ws).length;
  window.dispatchEvent(new Event("focus"));
  await settle(200);
  expect(classicPrepares(ws).length).toBe(preparesAfter);
});

test("focusing a classic window that holds its session does not take back", async () => {
  applyLaunchMode("classic");
  await import("./app.js?classic-mirror-focus-not-mirrored");
  const ws = wsInstances.at(-1);
  await settle(200);
  const preparesBefore = classicPrepares(ws).length;
  const inputDisabledBefore = document.getElementById("message-input").disabled;

  window.dispatchEvent(new Event("focus"));
  await settle(200);

  expect(classicPrepares(ws).length).toBe(preparesBefore);
  expect(document.querySelector(".classic-mirror-banner")).toBeNull();
  expect(document.getElementById("message-input").disabled).toBe(inputDisabledBefore);
});

test("a focus in a tabs window whose tab interface is not mounted yet does not take the classic take-back", async () => {
  applyLaunchMode("tabs");
  await import("./app.js?classic-mirror-focus-tabs-unmounted");
  const ws = wsInstances.at(-1);
  await settle();
  // The launch mode is tabs, but project resolution never finished, so the
  // tab interface is still unmounted while the control broadcast arrives.
  ws.reply(takenOver());
  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).not.toBeNull());
  globalThis.__picotSessionView.setForegroundWorkspacePath("/w1");
  const preparesBefore = classicPrepares(ws).length;

  window.dispatchEvent(new Event("focus"));
  await settle(300);

  expect(classicPrepares(ws).length).toBe(preparesBefore);
});

test("a second focus while the classic take-back is in flight does not queue another request", async () => {
  applyLaunchMode("classic");
  await import("./app.js?classic-mirror-focus-dedupe");
  const ws = wsInstances.at(-1);
  await settle();
  ws.reply(takenOver());
  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).not.toBeNull());
  globalThis.__picotSessionView.setForegroundWorkspacePath("/w1");
  const preparesBefore = classicPrepares(ws).length;

  const reply = ws.reply.bind(ws);
  let releasePrepare = null;
  vi.spyOn(ws, "reply").mockImplementation((frame) => {
    const request = ws.sent.find((sent) => sent.requestId === frame.requestId);
    if (frame.type === "host_response" && request?.operation === "workspace_target_prepare") {
      releasePrepare = () => reply(frame);
      return;
    }
    reply(frame);
  });

  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(releasePrepare).toBeTypeOf("function"));
  expect(classicPrepares(ws).length).toBe(preparesBefore + 1);
  window.dispatchEvent(new Event("focus"));
  await settle(200);
  expect(classicPrepares(ws).length).toBe(preparesBefore + 1);

  releasePrepare();
  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).toBeNull(), {
    timeout: 3000,
  });
  expect(document.getElementById("message-input").disabled).toBe(false);
});

test("a failed focus take-back keeps the classic mirror read-only with its manual button", async () => {
  applyLaunchMode("classic");
  await import("./app.js?classic-mirror-focus-failure");
  const ws = wsInstances.at(-1);
  await settle();
  ws.reply(takenOver());
  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).not.toBeNull());
  globalThis.__picotSessionView.setForegroundWorkspacePath("/w1");
  const preparesBefore = classicPrepares(ws).length;

  commitFails = true;
  try {
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(classicPrepares(ws).length).toBeGreaterThan(preparesBefore));
    await settle(200);
    expect(document.querySelector(".classic-mirror-banner")).not.toBeNull();
    expect(document.querySelector(".classic-take-back")).not.toBeNull();
    expect(document.getElementById("message-input").disabled).toBe(true);
    expect(document.getElementById("chat-form").classList.contains("hidden")).toBe(true);
  } finally {
    commitFails = false;
  }

  // The failed attempt released the in-flight guard: the next focus retries.
  const preparesAfterFailure = classicPrepares(ws).length;
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).toBeNull(), {
    timeout: 3000,
  });
  expect(classicPrepares(ws).length).toBeGreaterThan(preparesAfterFailure);
});

test("a mirrored classic session cannot send", async () => {
  applyLaunchMode("classic");
  await import("./app.js?classic-mirror-send-guard");
  const ws = wsInstances.at(-1);
  await settle();
  ws.reply(takenOver());
  await vi.waitFor(() => expect(document.querySelector(".classic-mirror-banner")).not.toBeNull());

  const prompts = () =>
    ws.sent.filter(
      (frame) =>
        frame.type === "runtime_request" &&
        ["prompt", "steer", "follow_up"].includes(frame.command?.type),
    ).length;
  const before = prompts();
  const input = document.getElementById("message-input");
  input.value = "this must not reach another window's runtime";
  input.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  // Alt+Enter queues a follow-up on the same dead composer.
  input.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true }),
  );
  await settle(200);
  expect(prompts()).toBe(before);
});
