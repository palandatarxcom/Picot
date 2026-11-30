// ABOUTME: App-level tabs evidence: the harness drives registry → runtime → adopt, so a
// ABOUTME: non-mounted surface is a red test and adoption success is asserted, not assumed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { initI18n } from "./i18n.js";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));

const W1_ID = "w1-uuid";
const W2_ID = "w2-uuid";
const W1 = "/w1";
const W2 = "/w2";
const S1 = "/sessions/w1-s1.jsonl";
const S1B = "/sessions/w1-s2.jsonl";
const S2 = "/sessions/w2-s2.jsonl";

const wsInstances = [];
let sequence = 0;
let prepareCount = 0;

/** Per-test protocol switches (a real daemon would answer these differently). */
const harness = {
  management: false,
  prepareOutcome: "ok",
  observation: null,
  degraded: false,
  instances: [],
  sessionsByWorkspace: {},
  tabsDoc: { revision: 1, tabs: [{ sessionId: "s1", sessionFile: S1 }], activeSessionId: "s1" },
};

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

  runtimeCommands() {
    return this.sent
      .filter((frame) => frame.type === "runtime_request")
      .map((frame) => frame.command?.type);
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
          management: harness.management,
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
            sessionFile: S1,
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
          path: bare === W2_ID ? W2 : W1,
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
      const fail = (error) =>
        this.reply({ type: "host_response", requestId: envelope.requestId, ok: false, error });
      switch (envelope.operation) {
        case "workspace.list":
          respond({
            workspaces: [
              { workspaceId: W1_ID, canonicalPath: W1 },
              { workspaceId: W2_ID, canonicalPath: W2 },
            ],
            removed: [],
          });
          return;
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
            const owner = String(envelope.args.key).split(".").pop();
            if (owner !== W1_ID) {
              respond({ value: null });
              return;
            }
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
          respond({ observation: harness.observation, degraded: harness.degraded });
          return;
        case "workspace_target_prepare": {
          if (harness.prepareOutcome === "error") {
            fail("spawn failed");
            return;
          }
          if (harness.prepareOutcome === "focused") {
            respond({
              classification: "cross",
              focusedExisting: true,
              workspaceId: W1_ID,
              sessionId: "s1",
            });
            return;
          }
          // A real reply carries the whole triple it spawned/selected.
          prepareCount += 1;
          const targetCwd = envelope.args?.targetCwd || W1;
          const workspaceId = targetCwd === W2 ? W2_ID : W1_ID;
          const sessionId = envelope.args?.sessionPath === S2 ? "s2" : `spawn-${prepareCount}`;
          const instanceId = `inst-${prepareCount}`;
          respond({
            classification: "cross",
            transitionGeneration: 200 + prepareCount,
            targetOrigin: `${globalThis.location.origin}/workspaces/${workspaceId}/sessions/${sessionId}`,
            targetWorkspaceId: workspaceId,
            targetSessionId: sessionId,
            targetInstanceId: instanceId,
            targetCwd,
          });
          return;
        }
        case "workspace_transition_commit":
          respond({ workspaceGeneration: 9 });
          return;
        case "workspace_transition_cancel":
          respond({ ok: true });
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
  prepareCount = 0;
  harness.management = false;
  harness.prepareOutcome = "ok";
  harness.observation = null;
  harness.degraded = false;
  harness.instances = [
    { sessionId: "s1", instanceId: "inst-current", sessionFile: S1, cwd: W1, streaming: false },
  ];
  harness.sessionsByWorkspace = {
    [W1_ID]: [{ id: "same", filePath: S1B, cwd: W1, name: "Same project", mtime: 2 }],
    [W2_ID]: [{ id: "other", filePath: S2, cwd: W2, name: "Other project", mtime: 1 }],
  };
  window.history.pushState(null, "", `/workspaces/${W1_ID}/sessions/s1?mobile=1`);
  document.documentElement.innerHTML = readFileSync(
    join(process.cwd(), "public/index.html"),
    "utf8",
  );
  // A cached boot is a REAL user path, so the sidebar cache is cleared between
  // tests (a leftover row would silently decide what mounts) and one test seeds
  // it deliberately.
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
});

async function afterBoot() {
  await vi.waitFor(() => expect(wsInstances.at(-1)).toBeDefined(), { timeout: 2000 });
  return wsInstances.at(-1);
}

/** Guard: a non-mounted surface must fail here, never silently pass. */
async function expectTabsMounted() {
  await vi.waitFor(
    () => {
      expect(document.querySelector('[data-action="open"]')).not.toBeNull();
      expect(document.querySelector('[data-action="new"]')).not.toBeNull();
    },
    { timeout: 3000 },
  );
}

test("a cached boot still assembles tabs (display id vs registry uuid)", async () => {
  // Exactly what the sidebar cache holds: the UI display id, no registryId.
  const { cacheSidebarProjects } = await import("./workspace/nav-state-cache.js");
  cacheSidebarProjects([
    { path: W1, workspaceId: `ws:${W1_ID}`, source: "registry", sessions: [], sessionCount: 1 },
  ]);
  await import("./app.js?tabs-cached-boot");
  const socket = await afterBoot();
  await expectTabsMounted();
  // The cached row must not stop the authoritative registry load.
  expect(socket.frames("workspace.list").length).toBeGreaterThanOrEqual(1);
});

test("mobile New spawns an independent runtime, adopts it and keeps the route", async () => {
  await import("./app.js?tabs-mobile-new");
  const socket = await afterBoot();
  await expectTabsMounted();

  document.querySelector('[data-action="new"]').click();
  await vi.waitFor(
    () => expect(socket.frames("workspace_target_prepare").length).toBeGreaterThanOrEqual(1),
    { timeout: 3000 },
  );
  expect(socket.frames("workspace_target_prepare").at(-1).args.forceNewSession).toBe(true);

  await vi.waitFor(
    () => expect(socket.frames("workspace_transition_commit").length).toBeGreaterThanOrEqual(1),
    { timeout: 3000 },
  );
  // Real adoption: the route moved to the prepared triple and mobile is kept,
  // and the snapshot asked for exactly that target.
  await vi.waitFor(
    () => {
      const sessionId = window.location.pathname.split("/sessions/")[1] || "";
      expect(sessionId).toMatch(/^spawn-/);
      expect(window.location.pathname).toContain(`/sessions/${sessionId}`);
      expect(window.location.search).toContain("mobile=1");
      expect(socket.snapshotTargets().some((target) => target?.sessionId === sessionId)).toBe(true);
    },
    { timeout: 3000 },
  );
  expect(socket.runtimeCommands()).not.toContain("new_session");
  expect(document.body.textContent).not.toContain("Prepared session runtime is unavailable");
});

test("mobile same-project Open adopts the chosen history", async () => {
  await import("./app.js?tabs-mobile-open-same");
  const socket = await afterBoot();
  await expectTabsMounted();

  document.querySelector('[data-action="open"]').click();
  await vi.waitFor(
    () => expect(document.querySelectorAll(".tabs-open-title").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  [...document.querySelectorAll(".tabs-open-title")]
    .find((element) => element.textContent.includes("Same project"))
    .click();

  await vi.waitFor(() => {
    const prepared = socket
      .frames("workspace_target_prepare")
      .find((frame) => frame.args?.sessionPath === S1B);
    expect(prepared).toBeDefined();
    expect(prepared.args.targetCwd).toBe(W1);
  });
  await vi.waitFor(() => {
    const sessionId = "spawn-1";
    expect(window.location.pathname).toContain(`/sessions/${sessionId}`);
    expect(socket.snapshotTargets().some((target) => target?.sessionId === sessionId)).toBe(true);
  });
  expect(socket.runtimeCommands()).not.toContain("new_session");
});

test("mobile cross-project Open enters the other project first", async () => {
  await import("./app.js?tabs-mobile-open-cross");
  const socket = await afterBoot();
  await expectTabsMounted();

  // Real project entry: click the OTHER project's header in the sidebar.
  const other = [...document.querySelectorAll(".workspace-header")].find((header) =>
    header.textContent.includes("w2"),
  );
  expect(other).toBeDefined();
  other.click();
  await vi.waitFor(() => expect(document.querySelector('[data-action="open"]')).not.toBeNull());

  document.querySelector('[data-action="open"]').click();
  // The dialog asks the CURRENT project, so the list request must belong to W2.
  await vi.waitFor(() =>
    expect(
      socket
        .frames("workspace_sessions")
        .some((frame) => String(frame.workspaceId || "").endsWith(W2_ID)),
    ).toBe(true),
  );
  await vi.waitFor(() => {
    const titles = [...document.querySelectorAll(".tabs-open-title")].map((element) =>
      element.textContent.trim(),
    );
    expect(titles.some((title) => title.includes("Other project"))).toBe(true);
  });
  [...document.querySelectorAll(".tabs-open-title")]
    .find((element) => element.textContent.includes("Other project"))
    .click();

  await vi.waitFor(() => {
    const prepared = socket
      .frames("workspace_target_prepare")
      .find((frame) => frame.args?.sessionPath === S2);
    expect(prepared).toBeDefined();
    expect(prepared.args.targetCwd).toBe(W2);
  });
  expect(socket.runtimeCommands()).not.toContain("new_session");
});

test("a rejected prepare changes nothing and sends no new_session", async () => {
  await import("./app.js?tabs-mobile-open-fail");
  const socket = await afterBoot();
  await expectTabsMounted();
  harness.prepareOutcome = "error";
  const commitsBefore = socket.frames("workspace_transition_commit").length;
  const pathBefore = window.location.pathname;

  document.querySelector('[data-action="open"]').click();
  await vi.waitFor(
    () => expect(document.querySelectorAll(".tabs-open-title").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  [...document.querySelectorAll(".tabs-open-title")]
    .find((element) => element.textContent.includes("Same project"))
    .click();
  await vi.waitFor(() =>
    expect(socket.frames("workspace_target_prepare").some((f) => f.args?.sessionPath === S1B)).toBe(
      true,
    ),
  );

  expect(socket.frames("workspace_transition_commit").length).toBe(commitsBefore);
  // The source target survives a failed open (no half-switched identity).
  expect(window.location.pathname).toBe(pathBefore);
  expect(socket.runtimeCommands()).not.toContain("new_session");
  await expectTabsMounted();
});

test("focused-existing leaves the source target untouched", async () => {
  await import("./app.js?tabs-mobile-focused");
  const socket = await afterBoot();
  await expectTabsMounted();
  harness.prepareOutcome = "focused";
  const commitsBefore = socket.frames("workspace_transition_commit").length;
  const pathBefore = window.location.pathname;

  document.querySelector('[data-action="open"]').click();
  await vi.waitFor(
    () => expect(document.querySelectorAll(".tabs-open-title").length).toBeGreaterThan(0),
    { timeout: 3000 },
  );
  [...document.querySelectorAll(".tabs-open-title")]
    .find((element) => element.textContent.includes("Same project"))
    .click();
  await vi.waitFor(() =>
    expect(
      socket.frames("workspace_target_prepare").some((frame) => frame.args?.sessionPath === S1B),
    ).toBe(true),
  );

  expect(socket.frames("workspace_transition_commit").length).toBe(commitsBefore);
  expect(window.location.pathname).toBe(pathBefore);
});

test("a mobile shell never calls the desktop run-fact op", async () => {
  await import("./app.js?tabs-mobile-no-observation");
  const socket = await afterBoot();
  await expectTabsMounted();
  expect(socket.frames("session_run_observation_get")).toHaveLength(0);
});

test("desktop restore shows the interruption notice from stored facts", async () => {
  harness.management = true;
  document.cookie = "picot-chat-interface-applied=; Max-Age=0; path=/";
  harness.observation = {
    workspaceId: W1_ID,
    sessionId: "s1",
    instanceId: "inst-old",
    state: "working",
    reason: null,
  };
  await import("./app.js?tabs-desktop-interrupted");
  const socket = await afterBoot();
  await expectTabsMounted();

  await vi.waitFor(() =>
    expect(socket.frames("session_run_observation_get").length).toBeGreaterThanOrEqual(1),
  );
  const ask = socket.frames("session_run_observation_get")[0];
  expect(ask.args.workspaceId).toBe(W1_ID);
  expect(ask.args.sessionId).toBe("s1");

  await vi.waitFor(() => {
    const banner = document.querySelector("#session-stopped-banner");
    expect(banner).not.toBeNull();
    expect(banner.dataset.kind).toBe("interrupted");
  });
  // An informational notice must not gate sending, and nothing is replayed.
  expect(document.getElementById("message-input").disabled).toBe(false);
  expect(socket.runtimeCommands()).not.toContain("prompt");
});

test("desktop restore degrades a lost observation write to unknown", async () => {
  harness.management = true;
  document.cookie = "picot-chat-interface-applied=; Max-Age=0; path=/";
  harness.observation = {
    workspaceId: W1_ID,
    sessionId: "s1",
    instanceId: "inst-old",
    state: "working",
    reason: null,
  };
  harness.degraded = true;
  await import("./app.js?tabs-desktop-unknown");
  await afterBoot();
  await expectTabsMounted();

  await vi.waitFor(() => {
    const banner = document.querySelector("#session-stopped-banner");
    expect(banner).not.toBeNull();
    expect(banner.dataset.kind).toBe("unknown");
  });
  expect(document.getElementById("message-input").disabled).toBe(false);
});

test("a workspace-only route reloads into the empty project with zero spawn", async () => {
  // The route the empty-project entry leaves behind: no session segment.
  window.history.pushState(null, "", `/workspaces/${W1_ID}?mobile=1`);
  harness.sessionsByWorkspace = { [W1_ID]: [], [W2_ID]: [] };
  harness.tabsDoc = { revision: 1, tabs: [], activeSessionId: null };
  // Mobile shells keep the tab set in host-scoped local storage; a reload reads
  // it from there (the preference store is desktop-only).
  localStorage.setItem(
    "local:ui.sessionTabs.lastWorkspace",
    JSON.stringify({ workspaceId: W1_ID }),
  );
  localStorage.setItem(
    `local:ui.sessionTabs.project.${W1_ID}`,
    JSON.stringify({ revision: 1, tabs: [], activeSessionId: null }),
  );
  await import("./app.js?tabs-workspace-only-reload");
  const socket = await afterBoot();
  await expectTabsMounted();
  // No runtime is selected and none is created for an empty project.
  expect(socket.frames("workspace_target_prepare")).toHaveLength(0);
  expect(socket.runtimeCommands()).not.toContain("new_session");
  // The surface shows the static empty state, not a stale session.
  expect(document.querySelector(".chat-tabs-empty")).not.toBeNull();
});
