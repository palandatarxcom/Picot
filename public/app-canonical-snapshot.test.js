// ABOUTME: Reproduces the full canonical-page snapshot chain against the
// ABOUTME: production document: bootstrap target echo, hello_ack, subscribe,
// ABOUTME: runtime_snapshot with Pi AgentMessage payloads, and history render.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const enMessages = JSON.parse(readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"));

const BOOTSTRAP_TARGET = {
  workspaceId: "ws-uuid-1",
  sessionId: "session-a",
  instanceId: "instance-1",
  ownerId: "owner-1",
  workspaceGeneration: 2,
};

// Pi get_messages returns AgentMessage objects (no {type:"message"} wrapper).
// The snapshot must bridge them into the session-file entry shape the
// renderer consumes, or every entry is dropped and the transcript stays empty.
const AGENT_MESSAGES = [
  {
    id: "entry-1",
    role: "user",
    content: [{ type: "text", text: "hello from snapshot" }],
  },
  {
    id: "entry-2",
    role: "assistant",
    content: [{ type: "text", text: "snapshot reply" }],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
  },
];

function hostSnapshotFrame() {
  return {
    type: "runtime_snapshot",
    requestId: "snapshot-1",
    target: BOOTSTRAP_TARGET,
    sequence: 1,
    state: {
      lifecycle: "Ready",
      pi: {
        model: { id: "claude-sonnet", provider: "anthropic", contextWindow: 200000 },
        thinkingLevel: "off",
        isStreaming: false,
        sessionFile: "/pi/sessions/--ws-1--/session-a.jsonl",
        sessionId: "pi-session-id",
      },
      messages: AGENT_MESSAGES,
      stats: {
        sessionFile: "/pi/sessions/--ws-1--/session-a.jsonl",
        tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
        cost: 0.01,
      },
    },
  };
}

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];
  // Test toggle: when true the fake host never answers snapshot requests,
  // simulating a runtime that is still spawning.
  static suppressSnapshot = false;
  static omitSnapshotFile = false;
  // Test fixture: disk transcript served for read_session_messages requests.
  static diskMessages = null;
  static diskTruncated = false;
  // Test fixture: tree served for read_session_tree requests.
  static treeData = null;
  // When set, read_session_tree replies this error text with ok:false —
  // the shape the host swaps in when the payload exceeds the frame limit.
  static treeError = null;
  // Test fixture: payload for runtime get_entries requests. "fail" forces
  // the fallback to the disk data plane.
  static getEntriesData = null;
  // When set, runtime get_entries replies this error text with ok:false —
  // the shape a frame-limit rejection takes on the live tree source.
  static getEntriesReject = null;
  // When set, read_session_tree replies are parked for this many ms — lets a
  // test hold an OLD refresh's disk answer while a NEWER refresh completes.
  static treeDelayMs = 0;
  // Test fixtures: hold get_entries / read_session_tree replies until the
  // test releases them, so in-flight loading states are observable. Held
  // replies capture the payload as of send time, in send order.
  static holdGetEntries = false;
  static heldGetEntries = [];
  static holdTree = false;
  static heldTree = [];
  // F1 fixtures: hold bridge (config) acks, disk replies, and fork replies
  // until the test releases them, so late-arrival races are observable.
  static holdBridge = false;
  static heldBridge = [];
  static holdDisk = false;
  static heldDisk = [];
  static holdFork = false;
  static heldFork = [];
  // When set, fork replies `{ success: false, error }` like a rejected runtime.
  static forkError = null;
  static forkCancelled = false;

  constructor() {
    super();
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    FakeWebSocket.instances.push(this);
    // connect() assigns onopen synchronously after construction; the
    // microtask fires after that assignment, mirroring a real socket open.
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    });
  }

  reply(frame) {
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(frame) }));
  }

  send(message) {
    const frame = JSON.parse(message);
    this.sent.push(frame);
    if (frame.type === "hello") {
      this.reply({ type: "hello_ack", protocolVersion: 2 });
      return;
    }
    if (frame.type === "runtime_subscribe") {
      this.reply({
        type: "runtime_subscribed",
        requestId: frame.requestId,
      });
      return;
    }
    if (frame.type === "runtime_snapshot_request") {
      if (FakeWebSocket.suppressSnapshot) return;
      const reply = hostSnapshotFrame();
      if (FakeWebSocket.omitSnapshotFile) {
        delete reply.state.pi.sessionFile;
        delete reply.state.stats.sessionFile;
      }
      reply.requestId = frame.requestId;
      this.reply(reply);
      return;
    }
    if (frame.type === "host_request") {
      let response = null;
      if (frame.operation === "workspace.list") {
        response = {
          workspaces: [
            {
              workspaceId: "ws-uuid-1",
              canonicalPath: "/work/repo",
              displayName: "repo",
              pinned: false,
              lastOpenedAt: 100,
            },
          ],
          removed: [],
        };
      } else if (frame.operation === "runtime_instances") {
        response = { instances: [] };
      } else if (frame.operation === "list_skill_inventory") {
        response = { skills: [] };
      } else if (frame.operation === "workspace_target_prepare") {
        response = {
          classification: "same",
          transitionGeneration: 7,
          targetWorkspaceId: "ws-uuid-1",
          targetSessionId: "session-b",
          targetInstanceId: "instance-2",
          targetOrigin: `${globalThis.location.origin}/workspaces/ws-uuid-1/sessions/session-b`,
        };
      } else if (frame.operation === "workspace_transition_commit") {
        response = {
          targetOrigin: `${globalThis.location.origin}/workspaces/ws-uuid-1/sessions/session-b`,
          workspaceGeneration: 3,
        };
      }
      if (response) {
        this.reply({
          type: "host_response",
          requestId: frame.requestId,
          ok: true,
          response,
        });
      }
      return;
    }
    if (frame.type === "runtime_request" && frame.command?.type === "prompt") {
      const msg = String(frame.command?.message || "");
      if (msg.includes("/picot-config")) {
        const deliverBridge = () => {
          this.reply({
            type: "runtime_response",
            requestId: frame.requestId,
            ok: true,
            response: { success: true },
          });
          // The bridge answers asynchronously via a __picotConfig notify event
          // (extension ctx.ui.notify), consumed by the config gateway.
          const parsed = JSON.parse(msg.replace("/picot-config ", ""));
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                type: "runtime_event",
                target: BOOTSTRAP_TARGET,
                sequence: 9000 + this.sent.length,
                event: {
                  type: "extension_ui_request",
                  method: "notify",
                  message: JSON.stringify({
                    __picotConfig: parsed.id,
                    ok: true,
                    data: msg.includes('"op":"list_package_skill_inventory"')
                      ? { packages: [], diagnostics: [] }
                      : {},
                  }),
                },
              }),
            });
          });
        };
        if (FakeWebSocket.holdBridge) FakeWebSocket.heldBridge.push(deliverBridge);
        else deliverBridge();
        return;
      }
    }
    if (frame.type === "runtime_request" && frame.command?.type === "fork") {
      if (FakeWebSocket.forkError) {
        this.reply({
          type: "runtime_response",
          requestId: frame.requestId,
          ok: true,
          response: { success: false, error: FakeWebSocket.forkError },
        });
        return;
      }
      const replyFrame = {
        type: "runtime_response",
        requestId: frame.requestId,
        ok: true,
        response: { success: true, data: { cancelled: FakeWebSocket.forkCancelled } },
      };
      if (FakeWebSocket.holdFork) FakeWebSocket.heldFork.push(() => this.reply(replyFrame));
      else this.reply(replyFrame);
      return;
    }
    if (frame.type === "runtime_request" && frame.command?.type === "get_entries") {
      if (FakeWebSocket.getEntriesReject) {
        this.reply({
          type: "runtime_response",
          requestId: frame.requestId,
          ok: false,
          error: FakeWebSocket.getEntriesReject,
        });
        return;
      }
      const fail = FakeWebSocket.getEntriesData === "fail";
      const replyFrame = {
        type: "runtime_response",
        requestId: frame.requestId,
        ok: true,
        response: {
          success: !fail,
          data: fail ? null : (FakeWebSocket.getEntriesData ?? { entries: [], leafId: null }),
        },
      };
      if (FakeWebSocket.holdGetEntries) {
        FakeWebSocket.heldGetEntries.push(() => this.reply(replyFrame));
      } else {
        this.reply(replyFrame);
      }
      return;
    }
    if (frame.type === "data_request") {
      if (frame.operation === "read_session_messages" && FakeWebSocket.diskMessages) {
        const replyFrame = {
          type: "data_response",
          requestId: frame.requestId,
          ok: true,
          messages: FakeWebSocket.diskMessages,
          truncated: FakeWebSocket.diskTruncated === true,
        };
        if (FakeWebSocket.holdDisk) FakeWebSocket.heldDisk.push(() => this.reply(replyFrame));
        else this.reply(replyFrame);
        return;
      }
      if (frame.operation === "read_session_tree") {
        // Capture the fixture at request time: a parked reply answers with
        // the state the host had WHEN ASKED, not whenever it finally lands.
        const treeError = FakeWebSocket.treeError;
        const treeData = FakeWebSocket.treeData;
        const replyFrame = treeError
          ? {
              type: "data_response",
              requestId: frame.requestId,
              ok: false,
              error: treeError,
            }
          : {
              type: "data_response",
              requestId: frame.requestId,
              ok: true,
              tree: treeData,
            };
        const reply = () => this.reply(replyFrame);
        if (FakeWebSocket.holdTree) {
          FakeWebSocket.heldTree.push(reply);
        } else if (FakeWebSocket.treeDelayMs > 0) {
          // Park the answer when a test holds this refresh's disk reply open.
          setTimeout(reply, FakeWebSocket.treeDelayMs);
        } else {
          reply();
        }
        return;
      }
      if (frame.operation === "workspace_info") {
        this.reply({
          type: "data_response",
          requestId: frame.requestId,
          ok: true,
          isGit: false,
        });
      } else {
        // Generic ack for every other data op so no request dangles.
        this.reply({
          type: "data_response",
          requestId: frame.requestId,
          ok: true,
        });
      }
      return;
    }
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

beforeEach(async () => {
  // Canonical route page: the shell boots at /workspaces/:wid/sessions/:sid,
  // bootstraps its target from the host, and renders the runtime snapshot.
  window.history.pushState(null, "", "/workspaces/ws-uuid-1/sessions/session-a");

  const fixture = new DOMParser().parseFromString(
    readFileSync(join(process.cwd(), "public/index.html"), "utf8"),
    "text/html",
  );
  document.documentElement.replaceChildren(...fixture.documentElement.childNodes);
  const storage = new Map();
  storage.set("ui.chatInterface", "classic");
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
    if (url.startsWith("/locales/en.json")) {
      return new Response(JSON.stringify(enMessages));
    }
    if (url.startsWith("/v2/bootstrap")) {
      return new Response(JSON.stringify(BOOTSTRAP_TARGET));
    }
    return new Response(JSON.stringify({}), { status: 404 });
  });
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  globalThis.requestAnimationFrame = (callback) => callback();
  window.requestAnimationFrame = globalThis.requestAnimationFrame;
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
  window.history.pushState(null, "", "/");
  document.documentElement.replaceChildren();
  delete globalThis.WebSocket;
  delete globalThis.fetch;
  delete globalThis.requestAnimationFrame;
  delete globalThis.ResizeObserver;
});

test("canonical page renders history from the runtime snapshot", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  await import("./app.js?canonical-snapshot");

  // The snapshot's AgentMessages must surface in the transcript.
  await vi.waitFor(() => {
    expect(document.getElementById("messages").textContent).toContain("hello from snapshot");
    expect(document.getElementById("messages").textContent).toContain("snapshot reply");
  });

  // Viewing the live session must not lock the composer into mirror-readonly.
  // (The composer may still be disabled by onboarding when no API key is
  // configured — that is product behavior, not a snapshot-chain bug.)
  const inputArea = document.querySelector(".input-area");
  expect(inputArea.classList.contains("mirror-readonly")).toBe(false);

  // Every host reply type is recognized (no unknown-frame warnings).
  expect(warn).not.toHaveBeenCalledWith(
    expect.stringContaining("Unknown HostServer v2 message type"),
  );

  // Frames carry only the routing triple; owner/generation are host-side.
  const socket = FakeWebSocket.instances.at(-1);
  const snapshotRequest = socket.sent.find((frame) => frame.type === "runtime_snapshot_request");
  expect(snapshotRequest.target).toEqual({
    workspaceId: "ws-uuid-1",
    sessionId: "session-a",
    instanceId: "instance-1",
  });

  // Workspace identity flows natively: the snapshot's DB uuid resolves the
  // registry row's display path for the toolbar indicator...
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("/work/repo");
  });
  // ...and data-plane frames carry the DB uuid, never a display id.
  const dataFrames = socket.sent.filter((frame) => frame.type === "data_request");
  expect(dataFrames.length).toBeGreaterThan(0);
  expect(
    dataFrames.every(
      (frame) => frame.workspaceId === undefined || frame.workspaceId === "ws-uuid-1",
    ),
  ).toBe(true);
});

test("a foreground snapshot re-fetches the authoritative tree instead of poisoning it", async () => {
  await import("./app.js?info-tree-sync");
  const socket = FakeWebSocket.instances.at(-1);

  // Open the Info panel: the first snapshot arrived while the panel was
  // hidden, so opening immediately fetches pi's live tree.
  document.getElementById("file-sidebar-info-tab").click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const treeRequests = () =>
    socket.sent.filter(
      (frame) => frame.type === "data_request" && frame.operation === "read_session_tree",
    );
  const afterOpen = treeRequests().length;
  expect(afterOpen).toBeGreaterThanOrEqual(1);

  // A second foreground snapshot arrives while the panel is open. Snapshot
  // messages carry no entry ids (verified against pi 0.84.2: get_messages
  // returns {role, content, timestamp}), so absorbing them as a clean sync
  // would poison the cache into an unbuildable tree.
  socket.onmessage({
    data: JSON.stringify({
      type: "runtime_snapshot",
      target: BOOTSTRAP_TARGET,
      sequence: 2,
      state: {
        pi: {},
        messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
        stats: {},
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The tree is re-fetched from the session FILE via the data plane, never
  // absorbed from the runtime snapshot's id-less messages.
  expect(treeRequests().length).toBe(afterOpen + 1);
});

test("disk upgrade re-renders the transcript with entry-id anchors", async () => {
  // Disk holds one MORE message than the snapshot: the transcript must
  // upgrade to the disk render — the upgrade carries stable entry ids,
  // which is what makes Info-panel click-to-locate (and fork/edit) work.
  FakeWebSocket.diskMessages = [
    { role: "user", entryId: "d1", content: [{ type: "text", text: "disk question" }] },
    {
      role: "assistant",
      entryId: "d2",
      content: [{ type: "text", text: "disk answer" }],
    },
    {
      role: "assistant",
      entryId: "d3",
      content: [{ type: "text", text: "disk final word" }],
    },
  ];
  try {
    await import("./app.js?disk-upgrade");
    const socket = FakeWebSocket.instances.at(-1);

    // The snapshot rendered its (id-less in production) messages; the app
    // then asks the host data plane for the id-bearing disk transcript.
    const upgradeRequest = await vi.waitFor(() => {
      const frame = socket.sent.find(
        (frame) => frame.type === "data_request" && frame.operation === "read_session_messages",
      );
      expect(frame).toBeTruthy();
      return frame;
    });
    expect(upgradeRequest.workspaceId).toBe("ws-uuid-1");
    expect(upgradeRequest.sessionId).toBe("session-a");

    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("disk final word");
    });
    // The upgrade REPLACES the snapshot render (caller-owned clear), never
    // appends after it: snapshot-only content must be gone, or the tail's
    // last messages appear duplicated at the top of the transcript.
    expect(document.getElementById("messages").textContent).not.toContain("hello from snapshot");
    const anchors = document.querySelectorAll("#messages [data-entry-id]");
    // d2 and d3 are consecutive assistants in one turn: the renderer keeps
    // only the final answer (d3) as a row — user d1 + final d3 are anchored.
    const anchorIds = [...anchors].map((el) => el.dataset.entryId);
    expect(anchorIds).toContain("d1");
    expect(anchorIds).toContain("d3");
    expect(anchorIds).not.toContain("d2");
  } finally {
    FakeWebSocket.diskMessages = null;
  }
});

test("a truncated disk read does not paint as the whole session", async () => {
  // A very long session's disk read hits the host's byte budget and comes
  // back with the newest turns only. Painting that as the whole transcript
  // would silently start mid-conversation, so the snapshot must win.
  FakeWebSocket.diskMessages = [
    { role: "user", entryId: "x1", content: [{ type: "text", text: "truncated disk tail" }] },
  ];
  FakeWebSocket.diskTruncated = true;
  try {
    await import("./app.js?disk-truncated");
    // The snapshot stays on screen: the truncated tail never replaces it.
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("hello from snapshot");
    });
    expect(document.getElementById("messages").textContent).not.toContain("truncated disk tail");
  } finally {
    FakeWebSocket.diskMessages = null;
    FakeWebSocket.diskTruncated = false;
  }
});

test("a disk read that merely TIES the snapshot still upgrades for entry-id anchors", async () => {
  // A settled session's file count EQUALS the snapshot count; upgrading only
  // on a strictly longer disk read would leave the common case anchorless
  // and Info-panel click-to-locate dead. On a tie the id-bearing disk render
  // wins (upstream renders disk first for exactly this reason).
  FakeWebSocket.diskMessages = [
    { role: "user", entryId: "t1", content: [{ type: "text", text: "tie disk question" }] },
    {
      role: "assistant",
      entryId: "t2",
      content: [{ type: "text", text: "tie disk answer" }],
    },
  ];
  try {
    await import("./app.js?disk-tie");
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("tie disk answer");
    });
    const anchors = document.querySelectorAll("#messages [data-entry-id]");
    expect([...anchors].some((el) => el.dataset.entryId === "t1")).toBe(true);
  } finally {
    FakeWebSocket.diskMessages = null;
  }
});

test("message_end refreshes the open Info panel from pi's live tree", async () => {
  // Upstream contract: a persisted user or final assistant message triggers a
  // full tree refresh of the OPEN panel from pi's live get_entries snapshot —
  // no incremental append machinery, no staleness windows.
  await import("./app.js?boundary-refresh");
  const socket = FakeWebSocket.instances.at(-1);
  document.getElementById("file-sidebar-info-tab").click();
  const treeRequests = () =>
    socket.sent.filter(
      (frame) => frame.type === "data_request" && frame.operation === "read_session_tree",
    );
  await vi.waitFor(() => expect(treeRequests().length).toBeGreaterThanOrEqual(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  socket.sent.length = 0;
  expect(treeRequests().length).toBe(0);

  socket.onmessage({
    data: JSON.stringify({
      type: "runtime_event",
      target: BOOTSTRAP_TARGET,
      sequence: 9,
      event: {
        type: "message_end",
        entryId: "e2",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "turn answer" }],
          stopReason: "stop",
        },
      },
    }),
  });
  await vi.waitFor(() => expect(treeRequests().length).toBe(1));
});

test("pi's live tree is the panel's primary source", async () => {
  // Upstream contract: prefer pi's live get_entries — the full tree WITH the
  // authoritative active leaf (Resume/Edit flip the panel immediately). The
  // session-file read is not consulted while the runtime serves.
  FakeWebSocket.getEntriesData = {
    entries: [
      {
        type: "message",
        id: "e1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "live seed question" }] },
      },
    ],
    leafId: "e1",
  };
  try {
    await import("./app.js?tree-primary");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("live seed question");
    });
    const socket = FakeWebSocket.instances.at(-1);
    expect(
      socket.sent.some(
        (frame) => frame.type === "data_request" && frame.operation === "read_session_tree",
      ),
    ).toBe(false);
  } finally {
    FakeWebSocket.getEntriesData = null;
    FakeWebSocket.treeData = null;
  }
});

test("a runtime with no live tree falls back to the session file", async () => {
  // Runtime get_entries fails (or returns empty): the host data plane reads
  // the session file and serves the tree.
  FakeWebSocket.getEntriesData = "fail";
  FakeWebSocket.treeData = {
    entries: [
      {
        type: "message",
        id: "f1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "file only question" }] },
      },
    ],
    leafId: "f1",
    truncated: true,
  };
  try {
    await import("./app.js?tree-file-fallback");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("file only question");
    });
    const socket = FakeWebSocket.instances.at(-1);
    const treeFrames = socket.sent.filter(
      (frame) => frame.type === "data_request" && frame.operation === "read_session_tree",
    );
    expect(treeFrames.length).toBeGreaterThan(0);
    // The Info panel's disk fallback asks for the bounded info view (the
    // Task Debugger's plain call may also appear; it stays view-less).
    expect(treeFrames.some((frame) => frame.view === "info")).toBe(true);
    // The truncated flag reaches the panel as the partial-history notice.
    const notice = document
      .getElementById("info-panel")
      ?.querySelector(".info-panel-truncated-notice");
    expect(notice).not.toBeNull();
    expect(notice.hidden).toBe(false);
  } finally {
    FakeWebSocket.getEntriesData = null;
    FakeWebSocket.treeData = null;
  }
});

test("an unreadable history clears the panel instead of keeping the previous session's tree", async () => {
  // Corrupt-after-compaction shape: the runtime serves no entries AND the
  // session file yields no tree. The panel must never keep showing the
  // PREVIOUS session's history (Dr. Lin 2026-12-07).
  FakeWebSocket.getEntriesData = {
    entries: [
      {
        type: "message",
        id: "p1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "previous session question" }] },
      },
    ],
    leafId: "p1",
  };
  try {
    await import("./app.js?tree-failure-clears");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain(
        "previous session question",
      );
    });
    FakeWebSocket.getEntriesData = "fail";
    FakeWebSocket.treeData = null;
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).not.toContain(
        "previous session question",
      );
    });
  } finally {
    FakeWebSocket.getEntriesData = null;
    FakeWebSocket.treeData = null;
  }
});

test("a payload-limited session skips the runtime tree on later refreshes", async () => {
  // Dr. Lin 2026-12-07 real session: the live tree frame exceeds the RPC
  // limit and the disk response exceeds the outbound limit. After one such
  // round-trip, later refreshes go straight to the disk source instead of
  // re-paying the runtime attempt every time.
  FakeWebSocket.getEntriesData = "fail";
  FakeWebSocket.treeError = "Outbound payload exceeds protocol limit";
  try {
    await import("./app.js?tree-skip-live");
    const socket = FakeWebSocket.instances.at(-1);
    document.getElementById("file-sidebar-info-tab").click();
    const getEntries = () =>
      socket.sent.filter(
        (frame) => frame.type === "runtime_request" && frame.command?.type === "get_entries",
      );
    await vi.waitFor(() => expect(getEntries().length).toBeGreaterThanOrEqual(1));
    await new Promise((resolve) => setTimeout(resolve, 80));
    socket.sent.length = 0;
    document.getElementById("file-sidebar-info-tab").click();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(getEntries().length).toBe(0);
    expect(
      socket.sent.some(
        (frame) => frame.type === "data_request" && frame.operation === "read_session_tree",
      ),
    ).toBe(true);
  } finally {
    FakeWebSocket.getEntriesData = null;
    FakeWebSocket.treeError = null;
  }
});

test("a stale refresh's late failure cannot wipe a newer refresh's tree", async () => {
  // Refresh A parks its disk reply; refresh B completes with the live tree.
  // When A's failure finally lands it must do nothing: the seq guard keeps
  // B's fresh tree on the panel (架构狮 P2, 2026-12-07).
  FakeWebSocket.getEntriesData = "fail";
  FakeWebSocket.treeError = "Outbound payload exceeds protocol limit";
  FakeWebSocket.treeDelayMs = 250;
  try {
    await import("./app.js?tree-stale-failure");
    const socket = FakeWebSocket.instances.at(-1);
    document.getElementById("file-sidebar-info-tab").click();
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Newer refresh: the runtime now serves; the disk fixture is moot.
    FakeWebSocket.getEntriesData = {
      entries: [
        {
          type: "message",
          id: "n1",
          parentId: null,
          message: { role: "user", content: [{ type: "text", text: "newer live tree" }] },
        },
      ],
      leafId: "n1",
    };
    FakeWebSocket.treeError = null;
    FakeWebSocket.treeDelayMs = 0;
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("newer live tree");
    });
    // A's captured failure lands now.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(document.getElementById("info-panel")?.textContent).toContain("newer live tree");
    expect(socket.sent.length).toBeGreaterThan(0);
  } finally {
    FakeWebSocket.getEntriesData = null;
    FakeWebSocket.treeError = null;
    FakeWebSocket.treeDelayMs = 0;
  }
});

test("a live frame-limit rejection downgrades to disk and skips later live attempts", async () => {
  // Dr. Lin's 22 MiB session: the live tree frame cannot cross the RPC
  // limit while the budget-windowed disk tail succeeds. The session must
  // land in the oversized set on the FIRST refresh, so later refreshes go
  // straight to disk instead of re-paying the live attempt (架构狮 P2).
  FakeWebSocket.getEntriesReject = "Pi RPC frame exceeded 16777216 bytes";
  FakeWebSocket.treeData = {
    entries: [
      {
        type: "message",
        id: "d1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "disk tail window" }] },
      },
    ],
    leafId: "d1",
  };
  try {
    await import("./app.js?tree-live-reject-downgrade");
    const socket = FakeWebSocket.instances.at(-1);
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("disk tail window");
    });
    const getEntries = () =>
      socket.sent.filter(
        (frame) => frame.type === "runtime_request" && frame.command?.type === "get_entries",
      );
    // Concurrent refreshes (tab click + snapshot sync) may each attempt the
    // live source before the first disk downgrade marks the session.
    expect(getEntries().length).toBeGreaterThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    socket.sent.length = 0;
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("disk tail window");
    });
    expect(getEntries().length).toBe(0);
  } finally {
    FakeWebSocket.getEntriesReject = null;
    FakeWebSocket.treeData = null;
  }
});

test("a transient live failure downgrades to disk but keeps trying the live source", async () => {
  // 架构狮 P2 re-review: a quick RPC failure (spawn raced, transient
  // unavailability) is NOT a frame limit. The panel downgrades to the disk
  // tree for this refresh, and the next refresh must still attempt the
  // live source.
  FakeWebSocket.getEntriesReject = "Prepared session runtime is unavailable";
  FakeWebSocket.treeData = {
    entries: [
      {
        type: "message",
        id: "t1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "transient disk tree" }] },
      },
    ],
    leafId: "t1",
  };
  try {
    await import("./app.js?tree-transient-live");
    const socket = FakeWebSocket.instances.at(-1);
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("transient disk tree");
    });
    const getEntries = () =>
      socket.sent.filter(
        (frame) => frame.type === "runtime_request" && frame.command?.type === "get_entries",
      );
    const afterFirst = getEntries().length;
    expect(afterFirst).toBeGreaterThanOrEqual(1);
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(getEntries().length).toBeGreaterThan(afterFirst);
    });
  } finally {
    FakeWebSocket.getEntriesReject = null;
    FakeWebSocket.treeData = null;
  }
});

test("a full live timeout downgrades to disk and skips later live attempts", async () => {
  // The observed shape of a frame-dropped live tree (pi drops the oversized
  // reply, the pending request never resolves): a full client timeout.
  // That is the frame-limit signal, so the session is marked and later
  // refreshes go straight to disk. The text is rejected instantly here to
  // keep the test fast; the production path waits out the timer first.
  FakeWebSocket.getEntriesReject = 'Runtime command "get_entries" timed out';
  FakeWebSocket.treeData = {
    entries: [
      {
        type: "message",
        id: "o1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "timeout disk tree" }] },
      },
    ],
    leafId: "o1",
  };
  try {
    await import("./app.js?tree-timeout-downgrade");
    const socket = FakeWebSocket.instances.at(-1);
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("timeout disk tree");
    });
    const getEntries = () =>
      socket.sent.filter(
        (frame) => frame.type === "runtime_request" && frame.command?.type === "get_entries",
      );
    expect(getEntries().length).toBeGreaterThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    socket.sent.length = 0;
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("timeout disk tree");
    });
    expect(getEntries().length).toBe(0);
  } finally {
    FakeWebSocket.getEntriesReject = null;
    FakeWebSocket.treeData = null;
  }
});

// ── Info panel history loading notice ─────────────────────────────────
// The tree refresh is a two-stage async load (live get_entries, then the
// session-file fallback). While either stage is in flight the history area
// must say it is loading instead of showing an empty state; the notice must
// clear on success, empty result, and failure, and a stale request must
// never clear the notice owned by the request that superseded it.

function infoLoadingNotice() {
  return document.getElementById("info-panel")?.querySelector(".info-panel-loading-notice");
}

function treeEntry(id, text) {
  return {
    type: "message",
    id,
    parentId: null,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function resetTreeLoadingFixtures() {
  FakeWebSocket.getEntriesData = null;
  FakeWebSocket.treeData = null;
  FakeWebSocket.holdGetEntries = false;
  FakeWebSocket.heldGetEntries = [];
  FakeWebSocket.holdTree = false;
  FakeWebSocket.heldTree = [];
}

test("info history shows loading while get_entries is in flight and clears on success", async () => {
  FakeWebSocket.getEntriesData = {
    entries: [treeEntry("e1", "delayed live question")],
    leafId: "e1",
  };
  FakeWebSocket.holdGetEntries = true;
  try {
    await import("./app.js?tree-loading-live");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => expect(FakeWebSocket.heldGetEntries.length).toBeGreaterThanOrEqual(1));
    const notice = infoLoadingNotice();
    expect(notice).not.toBeNull();
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe("Loading history…");
    // Release in a loop: startup-chain refreshes may queue behind the first.
    await vi.waitFor(() => {
      for (const release of FakeWebSocket.heldGetEntries.splice(0)) release();
      expect(document.getElementById("info-panel")?.textContent).toContain("delayed live question");
      expect(infoLoadingNotice().hidden).toBe(true);
    });
  } finally {
    resetTreeLoadingFixtures();
  }
});

test("info history loading spans the session-file fallback stage", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  FakeWebSocket.getEntriesData = "fail";
  FakeWebSocket.treeData = {
    entries: [treeEntry("f1", "file fallback question")],
    leafId: "f1",
    truncated: true,
  };
  FakeWebSocket.holdTree = true;
  try {
    await import("./app.js?tree-loading-fallback");
    document.getElementById("file-sidebar-info-tab").click();
    // The live stage already failed; the file stage is still in flight and
    // the notice must still be up.
    await vi.waitFor(() => expect(FakeWebSocket.heldTree.length).toBeGreaterThanOrEqual(1));
    expect(infoLoadingNotice().hidden).toBe(false);
    for (const release of FakeWebSocket.heldTree.splice(0)) release();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain(
        "file fallback question",
      );
      expect(infoLoadingNotice().hidden).toBe(true);
    });
    // The truncated notice from the disk snapshot survives the load.
    const truncated = document
      .getElementById("info-panel")
      ?.querySelector(".info-panel-truncated-notice");
    expect(truncated.hidden).toBe(false);
  } finally {
    resetTreeLoadingFixtures();
  }
});

test("info history loading clears when both sources fail", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  FakeWebSocket.getEntriesData = "fail";
  FakeWebSocket.holdGetEntries = true;
  try {
    await import("./app.js?tree-loading-failure");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => expect(FakeWebSocket.heldGetEntries.length).toBeGreaterThanOrEqual(1));
    expect(infoLoadingNotice().hidden).toBe(false);
    await vi.waitFor(() => {
      for (const release of FakeWebSocket.heldGetEntries.splice(0)) release();
      expect(infoLoadingNotice().hidden).toBe(true);
    });
    // F6: a double failure is an explicit failure state once loading ends —
    // never the empty state (that is reserved for confirmed-empty reads).
    expect(infoFailedNotice()?.hidden).toBe(false);
    expect(document.getElementById("info-panel")?.textContent).not.toContain("No messages yet");
  } finally {
    resetTreeLoadingFixtures();
  }
});

test("a stale info-tree response neither clears loading nor paints over the newer tree", async () => {
  FakeWebSocket.holdGetEntries = true;
  FakeWebSocket.getEntriesData = {
    entries: [treeEntry("old1", "stale old question")],
    leafId: "old1",
  };
  try {
    await import("./app.js?tree-loading-race");
    const socket = FakeWebSocket.instances.at(-1);
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => expect(FakeWebSocket.heldGetEntries.length).toBeGreaterThanOrEqual(1));
    const staleCount = FakeWebSocket.heldGetEntries.length;
    FakeWebSocket.getEntriesData = {
      entries: [treeEntry("new1", "fresh new question")],
      leafId: "new1",
    };
    socket.onmessage({
      data: JSON.stringify({
        type: "runtime_event",
        target: BOOTSTRAP_TARGET,
        sequence: 9,
        event: {
          type: "message_end",
          entryId: "new1",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "turn answer" }],
            stopReason: "stop",
          },
        },
      }),
    });
    await vi.waitFor(() => expect(FakeWebSocket.heldGetEntries.length).toBeGreaterThan(staleCount));
    // The stale requests finish while the newer one is still in flight.
    for (const release of FakeWebSocket.heldGetEntries.slice(0, staleCount)) release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(infoLoadingNotice().hidden).toBe(false);
    expect(document.getElementById("info-panel")?.textContent).not.toContain("stale old question");
    for (const release of FakeWebSocket.heldGetEntries.slice(staleCount)) release();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("fresh new question");
      expect(infoLoadingNotice().hidden).toBe(true);
    });
    expect(document.getElementById("info-panel")?.textContent).not.toContain("stale old question");
  } finally {
    resetTreeLoadingFixtures();
  }
});

test("closing the info panel mid-load still clears loading when the request ends", async () => {
  FakeWebSocket.holdGetEntries = true;
  FakeWebSocket.getEntriesData = {
    entries: [treeEntry("e1", "close mid load question")],
    leafId: "e1",
  };
  try {
    await import("./app.js?tree-loading-close");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => expect(FakeWebSocket.heldGetEntries.length).toBeGreaterThanOrEqual(1));
    expect(infoLoadingNotice().hidden).toBe(false);
    document.getElementById("file-sidebar-files-tab").click();
    for (const release of FakeWebSocket.heldGetEntries.splice(0)) release();
    await vi.waitFor(() => expect(infoLoadingNotice().hidden).toBe(true));
  } finally {
    resetTreeLoadingFixtures();
  }
});

test("switching session clears the previous tree while the new history loads", async () => {
  FakeWebSocket.getEntriesData = {
    entries: [treeEntry("a1", "session A question")],
    leafId: "a1",
  };
  try {
    await import("./app.js?tree-loading-switch");
    const socket = FakeWebSocket.instances.at(-1);
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("session A question");
    });
    FakeWebSocket.holdGetEntries = true;
    FakeWebSocket.getEntriesData = {
      entries: [treeEntry("b1", "session B question")],
      leafId: "b1",
    };
    // A foreground snapshot for a different session file: the in-place
    // switch path re-fetches the tree for the new session.
    socket.onmessage({
      data: JSON.stringify({
        type: "runtime_snapshot",
        target: BOOTSTRAP_TARGET,
        sequence: 3,
        state: {
          lifecycle: "Ready",
          pi: {
            sessionFile: "/pi/sessions/--ws-1--/session-b.jsonl",
            sessionId: "pi-session-b",
          },
          messages: [],
          stats: { sessionFile: "/pi/sessions/--ws-1--/session-b.jsonl" },
        },
      }),
    });
    await vi.waitFor(() => expect(FakeWebSocket.heldGetEntries.length).toBeGreaterThanOrEqual(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(infoLoadingNotice().hidden).toBe(false);
    const panelText = document.getElementById("info-panel")?.textContent ?? "";
    expect(panelText).not.toContain("session A question");
    expect(panelText).not.toContain("No messages yet");
    for (const release of FakeWebSocket.heldGetEntries.splice(0)) release();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("session B question");
      expect(infoLoadingNotice().hidden).toBe(true);
    });
  } finally {
    resetTreeLoadingFixtures();
  }
});

test("disk history is fetched once at startup, not re-fetched per sync", async () => {
  FakeWebSocket.diskMessages = [
    { role: "user", entryId: "f1", content: [{ type: "text", text: "fetch once question" }] },
    {
      role: "assistant",
      entryId: "f2",
      content: [{ type: "text", text: "fetch once answer" }],
    },
  ];
  try {
    await import("./app.js?disk-once");
    const socket = FakeWebSocket.instances.at(-1);
    const diskRequests = () =>
      socket.sent.filter(
        (frame) => frame.type === "data_request" && frame.operation === "read_session_messages",
      );
    await vi.waitFor(() => expect(diskRequests().length).toBe(1));
    // A later mirror sync for the same session must NOT re-fetch the disk
    // history: upstream captures it once per switch and chooses between the
    // two sources at render time.
    socket.onmessage({
      data: JSON.stringify({
        type: "runtime_snapshot",
        target: BOOTSTRAP_TARGET,
        sequence: 3,
        state: {
          pi: {},
          messages: [{ role: "user", content: [{ type: "text", text: "y" }] }],
          stats: {},
        },
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(diskRequests().length).toBe(1);
  } finally {
    FakeWebSocket.diskMessages = null;
  }
});

test("tree navigation (edit/resume) goes through the config bridge and re-anchors the transcript", async () => {
  // Native migration overwrote the Resume/Edit path with a native RPC pi
  // does not have ("Unknown command: navigate_tree"). Upstream calls the
  // /picot-config bridge. After navigating, pi's active branch is the
  // authority but the file's last-message tip chain still points at the OLD
  // branch — the transcript must re-anchor from pi's live entries (flat,
  // id-bearing, pi-owned leafId), not the stale disk chain.
  FakeWebSocket.getEntriesData = {
    entries: [
      {
        type: "message",
        id: "r1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "resumed branch question" }] },
      },
      {
        type: "message",
        id: "r2",
        parentId: "r1",
        message: { role: "assistant", content: [{ type: "text", text: "resumed branch answer" }] },
      },
      {
        type: "message",
        id: "old1",
        parentId: "r1",
        message: { role: "assistant", content: [{ type: "text", text: "old branch tail" }] },
      },
    ],
    leafId: "r2",
  };
  try {
    await import("./app.js?navigate-bridge");
    const socket = FakeWebSocket.instances.at(-1);
    const nativeNav = () =>
      socket.sent.filter(
        (frame) => frame.type === "runtime_request" && frame.command?.type === "navigate_tree",
      );
    const bridgeNav = () =>
      socket.sent.filter(
        (frame) =>
          frame.type === "runtime_request" &&
          frame.command?.type === "prompt" &&
          String(frame.command?.message || "").includes('"op":"navigate_tree"'),
      );
    expect(bridgeNav()).toHaveLength(0);

    document
      .getElementById("messages")
      .dispatchEvent(
        new CustomEvent("messageedit", { detail: { entryId: "r1", text: "edit me" } }),
      );

    await vi.waitFor(() => expect(bridgeNav()).toHaveLength(1));
    expect(nativeNav()).toHaveLength(0);
    // Transcript re-anchored from pi's live entries: the resumed branch
    // renders with anchors; the old-branch sibling does not.
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("resumed branch answer");
    });
    expect(document.getElementById("messages").textContent).not.toContain("old branch tail");
    const anchors = document.querySelectorAll("#messages [data-entry-id]");
    expect([...anchors].some((el) => el.dataset.entryId === "r1")).toBe(true);
  } finally {
    FakeWebSocket.getEntriesData = null;
  }
});

test("cold-start navigation keeps the live branch when the snapshot confirms its file", async () => {
  FakeWebSocket.omitSnapshotFile = true;
  FakeWebSocket.getEntriesData = {
    entries: [
      {
        type: "message",
        id: "r1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "resumed question" }] },
      },
      {
        type: "message",
        id: "r2",
        parentId: "r1",
        message: { role: "assistant", content: [{ type: "text", text: "resumed answer" }] },
      },
    ],
    leafId: "r2",
  };
  try {
    await import("./app.js?unknown-file-navigation");
    const socket = FakeWebSocket.instances.at(-1);
    await vi.waitFor(() => {
      expect(socket.sent.some((frame) => frame.type === "runtime_snapshot_request")).toBe(true);
    });
    const snapshotsBefore = socket.sent.filter(
      (frame) => frame.type === "runtime_snapshot_request",
    ).length;
    FakeWebSocket.omitSnapshotFile = false;
    FakeWebSocket.suppressSnapshot = true;
    document
      .getElementById("messages")
      .dispatchEvent(new CustomEvent("messageedit", { detail: { entryId: "r1", text: "edit" } }));
    await vi.waitFor(() => {
      expect(
        socket.sent.filter((frame) => frame.type === "runtime_snapshot_request").length,
      ).toBeGreaterThan(snapshotsBefore);
      expect(document.getElementById("messages").textContent).toContain("resumed answer");
    });
    const snapshot = hostSnapshotFrame();
    snapshot.requestId = socket.sent
      .filter((frame) => frame.type === "runtime_snapshot_request")
      .at(-1).requestId;
    socket.onmessage({ data: JSON.stringify(snapshot) });
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("resumed answer");
      expect(document.getElementById("messages").textContent).not.toContain("hello from snapshot");
    });
  } finally {
    FakeWebSocket.omitSnapshotFile = false;
    FakeWebSocket.suppressSnapshot = false;
    FakeWebSocket.getEntriesData = null;
  }
});

test("a compacted session's summary-inflated snapshot never displaces the anchored disk render", async () => {
  // pi's get_messages synthesizes compactionSummary messages, so a compacted
  // session's snapshot can count MORE entries than the file's message chain
  // while containing less content. The count heuristic would then pick the
  // id-less snapshot on every sync and wipe the transcript anchors. The
  // session file is the history source of truth (Dr. Lin's contract): matching
  // disk history wins unconditionally.
  FakeWebSocket.diskMessages = [
    { role: "user", entryId: "c1", content: [{ type: "text", text: "compacted turn question" }] },
    {
      role: "assistant",
      entryId: "c2",
      content: [{ type: "text", text: "compacted turn answer" }],
    },
  ];
  try {
    await import("./app.js?compaction-count");
    const socket = FakeWebSocket.instances.at(-1);
    // A post-disk mirror sync whose snapshot is "longer" (summary inflation):
    // 3 entries vs the disk chain's 2.
    await vi.waitFor(() =>
      expect(
        socket.sent.some(
          (f) => f.type === "data_request" && f.operation === "read_session_messages",
        ),
      ).toBe(true),
    );
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("compacted turn answer");
    });
    socket.onmessage({
      data: JSON.stringify({
        type: "runtime_snapshot",
        target: BOOTSTRAP_TARGET,
        sequence: 4,
        state: {
          pi: { sessionFile: "/pi/sessions/session-a.jsonl" },
          messages: [
            { role: "compactionSummary", content: [{ type: "text", text: "summary blob" }] },
            { role: "user", content: [{ type: "text", text: "compacted turn question" }] },
            { role: "assistant", content: [{ type: "text", text: "compacted turn answer" }] },
          ],
          stats: {},
        },
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    // The disk render survives: anchors intact, snapshot-only content absent.
    expect(document.getElementById("messages").textContent).toContain("compacted turn answer");
    expect(document.getElementById("messages").textContent).not.toContain("summary blob");
    expect(
      [...document.querySelectorAll("#messages [data-entry-id]")].some(
        (el) => el.dataset.entryId === "c1",
      ),
    ).toBe(true);
  } finally {
    FakeWebSocket.diskMessages = null;
  }
});

test("tree navigation flips the Info panel's active branch to pi's live leaf", async () => {
  // After a Resume, pi's active leaf is the resumed branch — but the session
  // file still ends with the abandoned branch's messages, so read_session_tree's
  // file-tip leaf keeps pointing at the OLD branch. The panel must follow pi's
  // live leaf (get_entries), not the file tip.
  const u1 = {
    type: "message",
    id: "u1",
    parentId: null,
    message: { role: "user", content: [{ type: "text", text: "root question" }] },
  };
  const b1 = {
    type: "message",
    id: "b1",
    parentId: "u1",
    message: { role: "assistant", content: [{ type: "text", text: "resumed branch answer" }] },
  };
  const a1 = {
    type: "message",
    id: "a1",
    parentId: "u1",
    message: { role: "assistant", content: [{ type: "text", text: "abandoned branch answer" }] },
  };
  // File order: the abandoned branch's message is LAST (appended later), so
  // the file-tip leaf is a1.
  FakeWebSocket.treeData = { entries: [u1, b1, a1], leafId: "a1" };
  // Before navigation pi's live leaf agrees with the file tip; after the
  // bridge navigate it becomes b1.
  FakeWebSocket.getEntriesData = { entries: [u1, b1, a1], leafId: "a1" };
  try {
    await import("./app.js?panel-leaf-flip");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      const current = document.querySelector("#info-panel .info-panel-row.current-leaf");
      expect(current?.dataset.entryId).toBe("u1");
      expect(current?.textContent).toContain("abandoned branch answer");
    });

    expect(document.querySelector("#info-panel .info-panel-branch")?.dataset.branchId).toBe("b1");

    // pi navigated to b1: its live leaf flips.
    FakeWebSocket.getEntriesData = { entries: [u1, b1, a1], leafId: "b1" };
    document
      .getElementById("messages")
      .dispatchEvent(new CustomEvent("messageedit", { detail: { entryId: "u1", text: "edit" } }));

    await vi.waitFor(() => {
      const current = document.querySelector("#info-panel .info-panel-row.current-leaf");
      expect(current?.dataset.entryId).toBe("u1");
      expect(current?.textContent).toContain("resumed branch answer");
    });
    const current = document.querySelector("#info-panel .info-panel-row.current-leaf");
    expect(current?.dataset.entryId).toBe("u1");
    expect(document.querySelector("#info-panel .info-panel-branch")?.dataset.branchId).toBe("a1");
  } finally {
    FakeWebSocket.treeData = null;
    FakeWebSocket.getEntriesData = null;
  }
});

test("/picot-config reads wait for a foreground snapshot before dispatching", async () => {
  // Since 8c84b0b the Skills tab no longer activates eagerly at startup;
  // the readiness gate still defers any config read (e.g. the user opening
  // Settings → Skills) until the CURRENT target's first foreground snapshot
  // proves the runtime live.
  FakeWebSocket.suppressSnapshot = true;
  try {
    await import("./app.js?config-gate");
    const socket = FakeWebSocket.instances.at(-1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const configFrames = () =>
      socket.sent.filter(
        (frame) =>
          frame.type === "runtime_request" &&
          String(frame.command?.message || "").includes("list_package_skill_inventory"),
      );

    // A user-initiated package-skills read queues behind the gate: no
    // snapshot has proven the runtime live yet, so nothing dispatches.
    // (Discovered-skills inventory rides host control ops since the
    // landing single-path switch; the packages sub-tab is the bridge
    // consumer this gate still protects.)
    document.getElementById("settings-btn").click();
    document.querySelector('[data-settings-tab="skills"]').click();
    document.querySelector('[data-skills-page-tab="packages"]').click();
    expect(configFrames()).toHaveLength(0);

    // Deliver the first foreground snapshot: the gate opens and exactly the
    // queued inventory read dispatches. The reply must carry the PENDING
    // snapshot request's id — snapshot ids share the client's request
    // counter, so a hardcoded "snapshot-1" breaks whenever an earlier
    // startup request consumed a number.
    const snapshotRequest = socket.sent.find((frame) => frame.type === "runtime_snapshot_request");
    expect(snapshotRequest).toBeTruthy();
    const snapshot = hostSnapshotFrame();
    snapshot.requestId = snapshotRequest.requestId;
    socket.reply(snapshot);
    await vi.waitFor(() => expect(configFrames()).toHaveLength(1));
    expect(configFrames()[0].command.type).toBe("prompt");
  } finally {
    FakeWebSocket.suppressSnapshot = false;
  }
});

// ── F1: late Resume/Edit/Fork/disk replies must never land in a session the
// user has since switched away from (and back to). Identity is frozen at
// dispatch (route triple + confirmed file + foreground sequence); an ack
// whose frozen identity is no longer foreground changes no UI.
function fileSwitchSnapshot(socket, file, text, sequence) {
  socket.onmessage({
    data: JSON.stringify({
      type: "runtime_snapshot",
      target: BOOTSTRAP_TARGET,
      sequence,
      state: {
        lifecycle: "Ready",
        pi: {
          sessionFile: file,
          sessionId: `pi-${file}`,
          isStreaming: false,
        },
        messages: [{ id: `m-${sequence}`, role: "user", content: [{ type: "text", text }] }],
        stats: { sessionFile: file },
      },
    }),
  });
}

test("Resume rejects the abandoned disk tip after a Windows file alias change", async () => {
  const u1 = {
    type: "message",
    id: "u1",
    parentId: null,
    message: { role: "user", content: "root question" },
  };
  const reply = (id, text) => ({
    type: "message",
    id,
    parentId: "u1",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
  const tree = {
    entries: [u1, reply("resume", "resumed answer"), reply("tip", "abandoned tip")],
    leafId: "tip",
  };
  FakeWebSocket.getEntriesData = tree;
  try {
    await import("./app.js?resume-windows-alias");
    const socket = FakeWebSocket.instances.at(-1);
    FakeWebSocket.suppressSnapshot = true;
    fileSwitchSnapshot(socket, String.raw`\\?\C:\Pi\Sessions\A.jsonl`, "before Resume", 43);
    document.getElementById("file-sidebar-info-tab").click();
    const branch = () => document.querySelector('#info-panel [data-branch-id="resume"]');
    await vi.waitFor(() => expect(branch()).not.toBeNull());
    branch().querySelector(".info-panel-branch-summary").click();
    const resume = branch().querySelector(".info-panel-resume");
    expect(resume.disabled).toBe(false);

    FakeWebSocket.getEntriesData = "fail";
    FakeWebSocket.treeData = tree;
    FakeWebSocket.diskMessages = [{ role: "user", content: "wrong disk tip", entryId: "tip" }];
    const count = (operation) =>
      socket.sent.filter((frame) => frame.operation === operation).length;
    const diskReads = count("read_session_messages");
    const treeReads = count("read_session_tree");
    const snapshots = () =>
      socket.sent.filter((frame) => frame.type === "runtime_snapshot_request").length;
    const before = snapshots();
    resume.click();
    await vi.waitFor(() => expect(snapshots()).toBeGreaterThan(before));

    fileSwitchSnapshot(socket, "c:/pi/sessions/a.jsonl", "resumed snapshot", 44);
    await vi.waitFor(() =>
      expect(document.querySelector('#info-panel [role="alert"]')).not.toBeNull(),
    );
    expect(document.getElementById("messages").textContent).toContain("resumed snapshot");
    expect(document.getElementById("messages").textContent).not.toContain("wrong disk tip");
    expect(count("read_session_messages")).toBe(diskReads);
    expect(count("read_session_tree")).toBe(treeReads);
  } finally {
    FakeWebSocket.suppressSnapshot = false;
    FakeWebSocket.diskMessages = null;
    FakeWebSocket.treeData = null;
    FakeWebSocket.getEntriesData = null;
  }
});

test("F1: a late Edit ack after A-B-A switches neither prefills nor re-anchors", async () => {
  FakeWebSocket.getEntriesData = {
    entries: [
      {
        type: "message",
        id: "r1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "resumed branch question" }] },
      },
      {
        type: "message",
        id: "r2",
        parentId: "r1",
        message: { role: "assistant", content: [{ type: "text", text: "resumed branch answer" }] },
      },
    ],
    leafId: "r2",
  };
  try {
    await import("./app.js?f1-edit-late-aba");
    const socket = FakeWebSocket.instances.at(-1);
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("hello from snapshot");
    });
    const input = document.getElementById("message-input");
    FakeWebSocket.holdBridge = true;
    document
      .getElementById("messages")
      .dispatchEvent(
        new CustomEvent("messageedit", { detail: { entryId: "r1", text: "A edit text" } }),
      );
    await vi.waitFor(() => expect(FakeWebSocket.heldBridge.length).toBe(1));
    fileSwitchSnapshot(socket, "/pi/sessions/--ws-1--/session-b.jsonl", "B question", 41);
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("B question");
    });
    fileSwitchSnapshot(socket, "/pi/sessions/--ws-1--/session-a.jsonl", "A again question", 42);
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("A again question");
    });
    for (const release of FakeWebSocket.heldBridge.splice(0)) release();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(input.value).not.toContain("A edit text");
    expect(document.getElementById("messages").textContent).not.toContain("resumed branch answer");
    expect(document.getElementById("messages").textContent).toContain("A again question");
  } finally {
    FakeWebSocket.holdBridge = false;
    FakeWebSocket.heldBridge = [];
    FakeWebSocket.getEntriesData = null;
  }
});

test("F1: a late disk reply for the previous file never paints the switched transcript", async () => {
  FakeWebSocket.diskMessages = [
    { role: "user", entryId: "da1", content: [{ type: "text", text: "A DISK ONLY question" }] },
    {
      role: "assistant",
      entryId: "da2",
      content: [{ type: "text", text: "A DISK ONLY answer" }],
    },
  ];
  FakeWebSocket.holdDisk = true;
  try {
    await import("./app.js?f1-disk-late");
    const socket = FakeWebSocket.instances.at(-1);
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("hello from snapshot");
    });
    await vi.waitFor(() => expect(FakeWebSocket.heldDisk.length).toBeGreaterThanOrEqual(1));
    const repliesForA = FakeWebSocket.heldDisk.splice(0);
    // The mock captures the reply at request time. Once B is confirmed, its
    // own hydration must return B's history, even with the same routing id.
    FakeWebSocket.diskMessages = [{ role: "user", entryId: "db1", content: "B question" }];
    fileSwitchSnapshot(socket, "/pi/sessions/--ws-1--/session-b.jsonl", "B question", 43);
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("B question");
    });
    await vi.waitFor(() => expect(FakeWebSocket.heldDisk).toHaveLength(1));
    for (const release of repliesForA) release();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(document.getElementById("messages").textContent).not.toContain("A DISK ONLY");
    expect(document.getElementById("messages").textContent).toContain("B question");
    FakeWebSocket.heldDisk.shift()();
    await vi.waitFor(() =>
      expect(document.querySelector('#messages [data-entry-id="db1"]')).not.toBeNull(),
    );
  } finally {
    FakeWebSocket.holdDisk = false;
    FakeWebSocket.heldDisk = [];
    FakeWebSocket.diskMessages = null;
  }
});

test("F1: a late Fork ack after switching does not prefill the new session composer", async () => {
  try {
    await import("./app.js?f1-fork-late");
    const socket = FakeWebSocket.instances.at(-1);
    const snapshotRequests = () =>
      socket.sent.filter((frame) => frame.type === "runtime_snapshot_request").length;
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("hello from snapshot");
    });
    const input = document.getElementById("message-input");
    FakeWebSocket.holdFork = true;
    document
      .getElementById("messages")
      .dispatchEvent(
        new CustomEvent("messagefork", { detail: { entryId: "entry-1", text: "fork me A" } }),
      );
    await vi.waitFor(() => expect(FakeWebSocket.heldFork.length).toBe(1));
    fileSwitchSnapshot(socket, "/pi/sessions/--ws-1--/session-b.jsonl", "B question", 44);
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("B question");
    });
    const snapshotsBeforeAck = snapshotRequests();
    for (const release of FakeWebSocket.heldFork.splice(0)) release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    fileSwitchSnapshot(socket, "/pi/sessions/--ws-1--/session-c.jsonl", "C question", 45);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(input.value).not.toContain("fork me A");
    expect(snapshotRequests()).toBe(snapshotsBeforeAck);
  } finally {
    FakeWebSocket.holdFork = false;
    FakeWebSocket.heldFork = [];
  }
});

test("F1: a successful fork requests a fresh canonical snapshot", async () => {
  await import("./app.js?fork-success-snapshot");
  const socket = FakeWebSocket.instances.at(-1);
  await vi.waitFor(() => {
    expect(document.getElementById("messages").textContent).toContain("hello from snapshot");
  });
  const snapshotRequests = () =>
    socket.sent.filter((frame) => frame.type === "runtime_snapshot_request");
  const before = snapshotRequests().length;
  document
    .getElementById("messages")
    .dispatchEvent(
      new CustomEvent("messagefork", { detail: { entryId: "entry-1", text: "fork me A" } }),
    );
  await vi.waitFor(() => expect(snapshotRequests().length).toBeGreaterThan(before));
  expect(snapshotRequests().at(-1).target).toEqual({
    workspaceId: "ws-uuid-1",
    sessionId: "session-a",
    instanceId: "instance-1",
  });
  fileSwitchSnapshot(socket, "/pi/sessions/--ws-1--/session-fork.jsonl", "forked history", 46);
  await vi.waitFor(() => {
    expect(document.getElementById("messages").textContent).toContain("forked history");
    expect(document.getElementById("message-input").value).toBe("fork me A");
  });
});

test("F1: a cancelled fork does not request a snapshot or prefill", async () => {
  FakeWebSocket.forkCancelled = true;
  try {
    await import("./app.js?fork-cancel-no-snapshot");
    const socket = FakeWebSocket.instances.at(-1);
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("hello from snapshot");
    });
    const snapshotRequests = () =>
      socket.sent.filter((frame) => frame.type === "runtime_snapshot_request").length;
    const before = snapshotRequests();
    document
      .getElementById("messages")
      .dispatchEvent(
        new CustomEvent("messagefork", { detail: { entryId: "entry-1", text: "fork me A" } }),
      );
    await vi.waitFor(() =>
      expect(socket.sent.some((frame) => frame.command?.type === "fork")).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(snapshotRequests()).toBe(before);
    fileSwitchSnapshot(socket, "/pi/sessions/--ws-1--/session-c.jsonl", "C question", 45);
    await vi.waitFor(() =>
      expect(document.getElementById("messages").textContent).toContain("C question"),
    );
    expect(document.getElementById("message-input").value).not.toContain("fork me A");
  } finally {
    FakeWebSocket.forkCancelled = false;
  }
});

test("F1: a failed fork does not request a snapshot", async () => {
  FakeWebSocket.forkError = "fork boom";
  try {
    await import("./app.js?fork-failure-no-snapshot");
    const socket = FakeWebSocket.instances.at(-1);
    await vi.waitFor(() => {
      expect(document.getElementById("messages").textContent).toContain("hello from snapshot");
    });
    const snapshotRequests = () =>
      socket.sent.filter((frame) => frame.type === "runtime_snapshot_request").length;
    const before = snapshotRequests();
    document
      .getElementById("messages")
      .dispatchEvent(
        new CustomEvent("messagefork", { detail: { entryId: "entry-1", text: "fork me A" } }),
      );
    await vi.waitFor(() => {
      expect(document.querySelector("#messages .error-message")?.textContent ?? "").toContain(
        "Fork failed",
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(snapshotRequests()).toBe(before);
  } finally {
    FakeWebSocket.forkError = null;
  }
});

// ── F2: adoption itself (prepare/commit) clears the previous Info tree and
// starts loading for the new session — before any B snapshot arrives. Held
// stale A responses must not repaint or end B's loading.
test("F2: adopting session B clears A's info tree immediately and ignores late A replies", async () => {
  FakeWebSocket.getEntriesData = {
    entries: [treeEntry("a1", "session A question")],
    leafId: "a1",
  };
  try {
    await import("./app.js?f2-adoption-clear");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("session A question");
    });
    // Start a same-session A refresh and hold its (A-payload) reply.
    FakeWebSocket.holdGetEntries = true;
    document.getElementById("info-panel-refresh").click();
    await vi.waitFor(() => expect(FakeWebSocket.heldGetEntries.length).toBe(1));
    FakeWebSocket.getEntriesData = {
      entries: [treeEntry("b1", "session B question")],
      leafId: "b1",
    };
    FakeWebSocket.suppressSnapshot = true;
    globalThis.__picotSessionView.setFileBrowserWorkspacePath("/work/repo");
    await globalThis.__picotSessionView.select(
      { filePath: "/pi/sessions/--ws-1--/session-b.jsonl", cwd: "/work/repo" },
      { path: "/work/repo" },
    );
    // Adoption committed: B's refresh is in flight (held), panel must show
    // neither A's rows nor a fake empty state — only loading.
    await vi.waitFor(() => expect(FakeWebSocket.heldGetEntries.length).toBeGreaterThanOrEqual(2));
    const panelText = document.getElementById("info-panel")?.textContent ?? "";
    expect(panelText).not.toContain("session A question");
    expect(panelText).not.toContain("No messages yet");
    expect(infoLoadingNotice().hidden).toBe(false);
    // The held A reply lands late: B's loading state must not change.
    FakeWebSocket.heldGetEntries.splice(0, 1).forEach((release) => {
      release();
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(infoLoadingNotice().hidden).toBe(false);
    expect(document.getElementById("info-panel")?.textContent).not.toContain("session A question");
    // Release B's reply: B paints, loading ends.
    FakeWebSocket.heldGetEntries.splice(0).forEach((release) => {
      release();
    });
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("session B question");
      expect(infoLoadingNotice().hidden).toBe(true);
    });
  } finally {
    FakeWebSocket.suppressSnapshot = false;
    resetTreeLoadingFixtures();
  }
});

function infoFailedNotice() {
  return document.getElementById("info-panel")?.querySelector(".info-panel-tree-failed");
}

test("F6: double-source failure shows the failure notice, clears stale rows, recovers", async () => {
  FakeWebSocket.getEntriesData = {
    entries: [treeEntry("a1", "session A question")],
    leafId: "a1",
  };
  try {
    await import("./app.js?f6-failure-retain");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain("session A question");
    });
    FakeWebSocket.getEntriesData = "fail";
    FakeWebSocket.treeData = null;
    document.getElementById("info-panel-refresh").click();
    await vi.waitFor(() => {
      expect(infoLoadingNotice().hidden).toBe(true);
    });
    // Failure is explicit — never the empty state. The stale rows are
    // cleared (multi-tab retention: an unreadable history never keeps
    // showing the previous tree), superseding main's retain-rows rule.
    const failed = infoFailedNotice();
    expect(failed).toBeTruthy();
    expect(failed.hidden).toBe(false);
    expect(document.getElementById("info-panel").textContent).not.toContain("session A question");
    expect(document.getElementById("info-panel").textContent).not.toContain("No messages yet");
    // Recovery: a successful refresh clears the failure notice.
    FakeWebSocket.getEntriesData = {
      entries: [treeEntry("a1", "session A question")],
      leafId: "a1",
    };
    document.getElementById("info-panel-refresh").click();
    await vi.waitFor(() => {
      expect(infoLoadingNotice().hidden).toBe(true);
      expect(infoFailedNotice().hidden).toBe(true);
    });
  } finally {
    resetTreeLoadingFixtures();
  }
});

test("F6: first-load double failure shows failure, not the empty state", async () => {
  FakeWebSocket.getEntriesData = "fail";
  FakeWebSocket.treeData = null;
  try {
    await import("./app.js?f6-first-failure");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(infoLoadingNotice().hidden).toBe(true);
    });
    expect(infoFailedNotice()?.hidden).toBe(false);
    expect(document.getElementById("info-panel").textContent).not.toContain("No messages yet");
  } finally {
    resetTreeLoadingFixtures();
  }
});

test("F6: a confirmed empty history (live empty + file empty) shows the empty state", async () => {
  FakeWebSocket.getEntriesData = null;
  FakeWebSocket.treeData = { entries: [], leafId: null, truncated: false };
  try {
    await import("./app.js?f6-confirmed-empty");
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(infoLoadingNotice().hidden).toBe(true);
      expect(document.getElementById("info-panel").textContent).toContain("No messages yet");
    });
    expect(infoFailedNotice()?.hidden).not.toBe(false);
  } finally {
    FakeWebSocket.treeData = null;
    resetTreeLoadingFixtures();
  }
});

test("F6: the disk fallback locks to the confirmed file with pi's persistent session id", async () => {
  FakeWebSocket.getEntriesData = "fail";
  FakeWebSocket.treeData = {
    entries: [treeEntry("a1", "disk fallback question")],
    leafId: "a1",
    truncated: false,
  };
  try {
    await import("./app.js?f6-locked-file");
    const socket = FakeWebSocket.instances.at(-1);
    document.getElementById("file-sidebar-info-tab").click();
    await vi.waitFor(() => {
      expect(document.getElementById("info-panel")?.textContent).toContain(
        "disk fallback question",
      );
    });
    const frame = socket.sent
      .filter((f) => f.type === "data_request" && f.operation === "read_session_tree")
      .at(-1);
    expect(frame).toBeTruthy();
    expect(frame.view).toBe("info");
    expect(frame.sessionFile).toBe("/pi/sessions/--ws-1--/session-a.jsonl");
    expect(frame.sessionId).toBe("pi-session-id");
  } finally {
    FakeWebSocket.treeData = null;
    resetTreeLoadingFixtures();
  }
});
