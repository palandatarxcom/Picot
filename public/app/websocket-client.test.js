import { describe, expect, test, vi } from "vitest";
import { resolveWebSocketUrl, WebSocketClient } from "./websocket-client.js";

describe("resolveWebSocketUrl", () => {
  // pi-lens-ignore: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket
  test("uses the current HostServer origin and canonical v2 path", () => {
    expect(
      resolveWebSocketUrl({
        location: { protocol: "https:", host: "studio.local", search: "?brokerWs=ws://evil/ws" }, // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket -- rejected URL test input, never connected
      }),
    ).toBe("wss://studio.local/v2/ws");
  });

  test("uses HTTP WebSocket protocol for local HostServer", () => {
    expect(
      resolveWebSocketUrl({
        location: { protocol: "http:", host: "127.0.0.1:47821", search: "" },
      }),
    ).toBe("ws://127.0.0.1:47821/v2/ws");
  });
});

describe("WebSocketClient control commands", () => {
  function openClient() {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    return { client, sent };
  }

  test("sendControl emits a host_request envelope and resolves on host_response", async () => {
    const { client, sent } = openClient();
    const result = client.sendControl("get_pi_version", {});

    expect(sent[0]).toMatchObject({
      type: "host_request",
      operation: "get_pi_version",
      requestId: "ctl-1",
      protocolVersion: 2,
    });

    client.handleMessage({
      type: "host_response",
      requestId: "ctl-1",
      ok: true,
      result: "1.2.3",
    });
    await expect(result).resolves.toBe("1.2.3");
  });

  test.each([
    "open_workspace",
    "new_session",
    "switch_session",
    "fork",
    "navigate_tree",
    "stop_instance",
    "spawn_session_process",
  ])("canonicalizes %s as host lifecycle control", (command) => {
    const { client, sent } = openClient();
    client.protocolVersion = 2;
    client.workspaceId = "workspace-a";
    client.sessionId = "session-a";
    client.sendControl(command, {});
    expect(sent[0]).toMatchObject({ type: "host_request", operation: command });
    expect(sent[0].type).not.toBe("runtime_request");
  });

  test("sendControl rejects on an error control_response", async () => {
    const { client } = openClient();
    const result = client.sendControl("new_session", {});
    client.handleMessage({
      type: "host_response",
      requestId: "ctl-1",
      ok: false,
      error: "boom",
    });
    await expect(result).rejects.toThrow("boom");
  });

  test("control_progress frames invoke the onProgress callback", async () => {
    const { client } = openClient();
    const events = [];
    const result = client.sendControl(
      "download_and_install_update",
      {},
      { onProgress: (data) => events.push(data), timeoutMs: 0 },
    );

    client.handleMessage({
      type: "control_progress",
      requestId: "ctl-1",
      data: { phase: "started", contentLength: 100 },
    });
    client.handleMessage({
      type: "control_progress",
      requestId: "ctl-1",
      data: { phase: "progress", downloaded: 50, contentLength: 100 },
    });
    client.handleMessage({
      type: "host_response",
      requestId: "ctl-1",
      ok: true,
      result: { installed: true },
    });

    await expect(result).resolves.toEqual({ installed: true });
    expect(events).toEqual([
      { phase: "started", contentLength: 100 },
      { phase: "progress", downloaded: 50, contentLength: 100 },
    ]);
  });

  test("the hello_ack handshake authenticates the HostServer connection", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const seen = [];
    client.addEventListener("hostCapabilities", (event) => seen.push(event.detail));

    client.handleMessage({ type: "hello_ack", protocolVersion: 2 });

    expect(client.authenticated).toBe(true);
    expect(client.capabilities).toEqual({ native: true, class: "native" });
    expect(seen).toEqual([{ native: true, class: "native" }]);
  });

  test("hello presents injected desktop capability, then connected fires after hello_ack", () => {
    const sent = [];
    globalThis.__PICOT_NATIVE_CAPABILITY__ = "secret-cap";
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const connected = [];
    client.addEventListener("connected", () => connected.push(true));
    client.ws = { readyState: WebSocket.OPEN, send: (m) => sent.push(JSON.parse(m)) };
    client._pendingConnect = true;
    client._sendClientHello();
    expect(sent[0]).toMatchObject({
      type: "hello",
      protocolVersion: 2,
      clientType: "desktop",
      desktopCapability: "secret-cap",
    });
    expect(globalThis.__PICOT_NATIVE_CAPABILITY__).toBeUndefined();
    expect(connected).toEqual([]);
    client.handleMessage({ type: "hello_ack", protocolVersion: 2 });
    expect(client.authenticated).toBe(true);
    expect(connected).toEqual([true]);
    delete globalThis.__PICOT_NATIVE_CAPABILITY__;
  });

  test("hello reuses cached desktop capability after reconnect", () => {
    const sent = [];
    globalThis.__PICOT_NATIVE_CAPABILITY__ = "secret-cap";
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = { readyState: WebSocket.OPEN, send: (m) => sent.push(JSON.parse(m)) };

    client._sendClientHello();
    client.ws = { readyState: WebSocket.OPEN, send: (m) => sent.push(JSON.parse(m)) };
    client._sendClientHello();

    expect(sent).toHaveLength(2);
    expect(sent[0].desktopCapability).toBe("secret-cap");
    expect(sent[1].desktopCapability).toBe("secret-cap");
    delete globalThis.__PICOT_NATIVE_CAPABILITY__;
  });

  test("hello omits desktop capability when host injection is absent", () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = { readyState: WebSocket.OPEN, send: (m) => sent.push(JSON.parse(m)) };
    client._sendClientHello();
    expect(sent[0]).toMatchObject({
      type: "hello",
      protocolVersion: 2,
      clientType: "desktop",
      desktopCapability: null,
    });
  });

  test("a bridge-identity hello carries no desktop capability", () => {
    const sent = [];
    globalThis.__PICOT_NATIVE_CAPABILITY__ = "secret-cap";
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", { identity: "bridge" });
    client.ws = { readyState: WebSocket.OPEN, send: (m) => sent.push(JSON.parse(m)) };
    client._sendClientHello();
    delete globalThis.__PICOT_NATIVE_CAPABILITY__;

    expect(sent[0]).toMatchObject({ type: "hello" });
    expect(sent[0].desktopCapability).toBeUndefined();
  });

  test("hello_ack capabilities come from the injected reader", () => {
    const seen = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", {
      capabilitiesFromAck: (ack) => ({ native: false, management: ack.capabilities?.management }),
    });
    client.addEventListener("hostCapabilities", (event) => seen.push(event.detail));
    client.handleMessage({ type: "hello_ack", capabilities: { management: false } });
    expect(seen).toEqual([{ native: false, management: false }]);
  });

  test("handshake rejections surface as hostError frames", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const seen = [];
    client.addEventListener("hostError", (event) => seen.push(event.detail));
    client.handleMessage({
      type: "error",
      error: { code: "unauthorized_device", message: "Device token rejected" },
    });
    expect(seen).toEqual([
      { requestId: undefined, code: "unauthorized_device", message: "Device token rejected" },
    ]);
  });

  test("sendEphemeral wraps an ephemeral_command envelope and returns its requestId", () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = { readyState: WebSocket.OPEN, send: (m) => sent.push(JSON.parse(m)) };
    const id = client.sendEphemeral("inst-1", 3, { type: "prompt", message: "hi" });
    expect(id).toBe("ep-1");
    expect(sent[0]).toMatchObject({
      type: "ephemeral_command",
      ephemeralInstanceId: "inst-1",
      generation: 3,
      payload: { type: "prompt", message: "hi" },
    });
    expect(sent[0].ownerId).toBeUndefined();
    expect(sent[0].cwd).toBeUndefined();
    expect(sent[0].sourcePort).toBeUndefined();
  });

  // The landing config runtime spawns before the page calls connect(), so its
  // first command is issued while the socket is still CONNECTING. That is a
  // wait, not a failure: the frame is queued and flushed after the hello
  // instead of reporting "config runtime transport unavailable".
  test("sendEphemeral queues the frame while the socket is still connecting", () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const socket = { readyState: WebSocket.CONNECTING, send: (m) => sent.push(JSON.parse(m)) };
    client.ws = socket;

    const id = client.sendEphemeral("inst-1", 3, { type: "config_request", op: "list_models" });
    expect(id).toBe("ep-1");
    expect(sent).toEqual([]);
    expect(client.pendingEphemeral).toHaveLength(1);

    socket.readyState = WebSocket.OPEN;
    client.flushPendingEphemeral();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "ephemeral_command",
      requestId: "ep-1",
      ephemeralInstanceId: "inst-1",
      payload: { type: "config_request", op: "list_models" },
    });
    expect(client.pendingEphemeral).toHaveLength(0);
  });

  test("a queued ephemeral frame is reported when the socket dies first", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = { readyState: WebSocket.CONNECTING, send: () => {} };
    const seen = [];
    client.addEventListener("ephemeralCommandFailed", (event) => seen.push(event.detail));
    const id = client.sendEphemeral("inst-1", 3, { type: "config_request", op: "list_models" });

    client.rejectAllEphemeral(new Error("WebSocket disconnected"));

    expect(client.pendingEphemeral).toHaveLength(0);
    expect(seen).toEqual([{ requestId: id, error: "WebSocket disconnected" }]);
  });

  test("sendEphemeral still refuses when there is no socket at all", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    expect(client.sendEphemeral("inst-1", 3, { type: "prompt" })).toBeNull();
  });

  test("ephemeral_event, ephemeral_snapshot, and ephemeral_command_failed dispatch events", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const events = [];
    const fails = [];
    client.addEventListener("ephemeralEvent", (e) => events.push(e.detail));
    client.addEventListener("ephemeralCommandFailed", (e) => fails.push(e.detail));
    client.handleMessage({ type: "ephemeral_event", instanceId: "i", generation: 1, payload: {} });
    client.handleMessage({ type: "ephemeral_snapshot", instanceId: "i", generation: 1 });
    client.handleMessage({ type: "ephemeral_command_failed", requestId: "ep-1", error: "x" });
    expect(events).toHaveLength(2);
    expect(fails).toHaveLength(1);
  });

  test("disconnecting rejects pending control requests", async () => {
    const { client } = openClient();
    const result = client.sendControl("get_pi_version", {});
    client.rejectAllControls(new Error("WebSocket disconnected"));
    await expect(result).rejects.toThrow("WebSocket disconnected");
  });

  test("git_command_ack dispatches a correlated Git acknowledgement", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const acknowledgements = [];
    client.addEventListener("gitCommandAck", (event) => acknowledgements.push(event.detail));

    client.handleMessage({
      type: "git_command_ack",
      requestId: "git-7",
      workspaceGeneration: 4,
    });

    expect(acknowledgements).toEqual([
      { type: "git_command_ack", requestId: "git-7", workspaceGeneration: 4 },
    ]);
  });

  test("mcpLoginUpdate frames dispatch an owner-scoped event instead of logging as unknown", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const updates = [];
    client.addEventListener("mcpLoginUpdate", (event) => updates.push(event.detail));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    client.handleMessage({
      type: "mcpLoginUpdate",
      payload: { operationId: "op-1", status: "pending", authUrl: "https://auth.test/x" },
    });

    expect(updates).toEqual([
      {
        type: "mcpLoginUpdate",
        payload: { operationId: "op-1", status: "pending", authUrl: "https://auth.test/x" },
      },
    ]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("idempotency key uniqueness across page loads", () => {
  test("two client instances never reuse a key for the same counter value", () => {
    // A page reload restarts the request counter; without a per-instance
    // epoch the new page re-submits the old page's `ui-req-N` keys and the
    // host registry rejects them as Expired once the records age out.
    const makeSent = () => {
      const sent = [];
      const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
      client.ws = {
        readyState: WebSocket.OPEN,
        send: (message) => sent.push(JSON.parse(message)),
      };
      client.setRoutingContext({
        workspaceId: "workspace:/tmp/project",
        sessionId: "/tmp/project/session-a.jsonl",
      });
      client.send({ type: "mirror_sync_request" });
      return { client, sent };
    };
    const first = makeSent();
    const second = makeSent();
    expect(first.sent[0].requestId).toBe(second.sent[0].requestId);
    expect(first.sent[0].idempotencyKey).not.toBe(second.sent[0].idempotencyKey);
  });
});

describe("WebSocketClient broker routing", () => {
  test("wraps commands with the current session route", () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.setRoutingContext({
      workspaceId: "workspace:/tmp/project",
      sessionId: "/tmp/project/session-a.jsonl",
    });

    client.send({ type: "mirror_sync_request" });

    expect(sent).toEqual([
      {
        type: "runtime_request",
        protocolVersion: 2,
        requestId: "req-1",
        target: {
          workspaceId: "workspace:/tmp/project",
          sessionId: "/tmp/project/session-a.jsonl",
          instanceId: "primary",
        },
        command: { type: "mirror_sync_request" },
        // Keys carry a per-page epoch: a reloaded page must never reuse the
        // previous page's keys (the host registry hard-rejects expired ones).
        idempotencyKey: expect.stringMatching(/^ui-.+-req-1$/),
      },
    ]);
  });

  test("forwards sequenced runtime events to v2 listeners", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const events = [];
    client.addEventListener("runtimeEvent", (event) => events.push(event.detail));

    client.handleMessage({
      type: "runtime_event",
      target: {
        workspaceId: "workspace:/tmp/project",
        sessionId: "/tmp/project/session-b.jsonl",
        instanceId: "47822",
      },
      sequence: 1,
      event: { type: "agent_start" },
    });

    expect(events).toEqual([
      {
        type: "runtime_event",
        target: {
          workspaceId: "workspace:/tmp/project",
          sessionId: "/tmp/project/session-b.jsonl",
          instanceId: "47822",
        },
        sequence: 1,
        event: { type: "agent_start" },
      },
    ]);
  });

  test("can clear the current session route for a new active process", () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.setRoutingContext({
      workspaceId: "workspace:/tmp/project",
      sessionId: "/tmp/project/session-a.jsonl",
    });
    client.setRoutingContext({ sessionId: null });

    client.send({ type: "prompt", message: "hello" });

    expect(sent[0].target.sessionId).toBeNull();
    expect(sent[0].target.workspaceId).toBe("workspace:/tmp/project");
  });

  test("runtime snapshots do not hijack the routing context", () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    // User is actively viewing session A on port 47821.
    client.setRoutingContext({
      workspaceId: "workspace:/tmp/project",
      sessionId: "/tmp/project/session-a.jsonl",
      instanceId: "47821",
    });

    // A background snapshot cannot alter client routing context.
    client.handleMessage({
      type: "runtime_snapshot",
      target: {
        workspaceId: "workspace:/tmp/project",
        sessionId: "/tmp/project/session-b.jsonl",
        instanceId: "secondary",
      },
      state: { messages: [], stats: {}, pi: {} },
    });

    // The next command must still target session A, not the background B.
    client.send({ type: "prompt", message: "hello" });
    expect(sent[0].target.sessionId).toBe("/tmp/project/session-a.jsonl");
    expect(sent[0].target.instanceId).toBe("47821");
  });

  test("runtime snapshots surface target instance to v2 listeners", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const syncs = [];
    client.addEventListener("runtimeSnapshot", (event) => syncs.push(event.detail));

    client.handleMessage({
      type: "runtime_snapshot",
      target: {
        sessionId: "/tmp/project/session-b.jsonl",
        instanceId: "secondary",
      },
      state: { messages: [], stats: {}, pi: {} },
    });

    expect(syncs).toHaveLength(1);
    expect(syncs[0].target.instanceId).toBe("secondary");
  });

  test("adopts an in-place target after canonical bootstrap", async () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.canonicalRoute = true;
    client.workspaceId = "ws-uuid-1";
    client.sessionId = "session-a";

    client.setRoutingContext({
      workspaceId: "ws-uuid-1",
      sessionId: "session-b",
      instanceId: "instance-b",
    });

    expect(client.getRuntimeTarget()).toEqual({
      workspaceId: "ws-uuid-1",
      sessionId: "session-b",
      instanceId: "instance-b",
    });
  });

  test("frames carry the routing triple with the bootstrap instance", async () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    // Canonical page: bootstrap supplies the authoritative routing identity.
    client.canonicalRoute = true;
    client.workspaceId = "ws-uuid-1";
    client.sessionId = "session-a";
    await client.loadCanonicalTarget(async () => ({
      ok: true,
      json: async () => ({
        workspaceId: "ws-uuid-1",
        sessionId: "session-a",
        instanceId: "instance-1",
        ownerId: "owner-1",
        workspaceGeneration: 3,
      }),
    }));

    const sent = [];
    client.ws = { readyState: WebSocket.OPEN, send: (m) => sent.push(JSON.parse(m)) };
    client.send({ type: "get_state" });

    // Wire frames carry only the routing triple; owner/generation stay
    // host-side (host derives them from the live runtime on admission).
    expect(sent[0].target).toEqual({
      workspaceId: "ws-uuid-1",
      sessionId: "session-a",
      instanceId: "instance-1",
    });
  });

  test("send returns the requestId for runtime requests", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = { readyState: WebSocket.OPEN, send: () => {} };

    expect(client.send({ type: "prompt", message: "hello" })).toBe("req-1");
    // Caller payload cannot override transport correlation IDs.
    expect(client.send({ type: "runtime_request", requestId: "req-custom" })).toBe("req-2");
    // Not connected: nothing is sent and there is no requestId to track.
    client.ws = { readyState: WebSocket.CLOSED, send: () => {} };
    expect(client.send({ type: "prompt", message: "later" })).toBeNull();
  });

  test("sendRuntimeWithId exposes the requestId beside the correlated response", async () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const sent = [];
    client.setRoutingContext({
      workspaceId: "workspace-a",
      sessionId: "session-a",
      instanceId: "47821",
    });
    client.ws = { readyState: WebSocket.OPEN, send: (m) => sent.push(JSON.parse(m)) };

    const { requestId, response } = client.sendRuntimeWithId({ type: "prompt", message: "hi" });
    expect(requestId).toBe("req-1");
    expect(sent[0]).toMatchObject({
      type: "runtime_request",
      requestId: "req-1",
      command: { type: "prompt", message: "hi" },
    });

    client.handleMessage({
      type: "runtime_response",
      requestId: "req-1",
      response: { success: true },
    });
    await expect(response).resolves.toEqual({ success: true });
  });

  test("sendRuntimeWithId rejects the response promise on failure replies", async () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = { readyState: WebSocket.OPEN, send: () => {} };
    const { requestId, response } = client.sendRuntimeWithId({ type: "prompt", message: "hi" });

    client.handleMessage({
      type: "runtime_response",
      requestId,
      response: { success: false, error: "no active run" },
    });
    await expect(response).resolves.toMatchObject({ success: false, error: "no active run" });
  });

  test("structured runtime errors reject pending requests", async () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = { readyState: WebSocket.OPEN, send: () => {} };
    const pending = client.sendRuntime({ type: "prompt", message: "hello" });

    client.handleMessage({
      type: "error",
      requestId: "req-1",
      error: { code: "upstream_unavailable", message: "Runtime unavailable" },
    });

    await expect(pending).rejects.toThrow("Runtime unavailable");
  });

  test("normalizes v2 responses and forwards sequenced runtime events", async () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.setRoutingContext({
      workspaceId: "workspace-a",
      sessionId: "session-a",
      instanceId: "47821",
    });
    const events = [];
    const syncs = [];
    client.addEventListener("runtimeEvent", (event) => events.push(event.detail));
    client.addEventListener("runtimeSnapshot", (event) => syncs.push(event.detail));
    client.handleMessage({
      type: "runtime_event",
      sequence: 4,
      target: { workspaceId: "workspace-a", sessionId: "session-a", instanceId: "47821" },
      event: { type: "message_update", text_delta: "hi" },
    });
    client.handleMessage({
      type: "runtime_snapshot",
      sequence: 5,
      target: { workspaceId: "workspace-a", sessionId: "session-a", instanceId: "47821" },
      state: { pi: { isStreaming: false }, messages: [{ role: "user" }], stats: { total: 1 } },
    });
    expect(events[0]).toMatchObject({
      type: "runtime_event",
      target: { workspaceId: "workspace-a", sessionId: "session-a", instanceId: "47821" },
      sequence: 4,
      event: { type: "message_update", text_delta: "hi" },
    });
    expect(syncs[0]).toMatchObject({
      type: "runtime_snapshot",
      sequence: 5,
      target: { workspaceId: "workspace-a", sessionId: "session-a", instanceId: "47821" },
      state: {
        messages: [{ role: "user" }],
        stats: { total: 1 },
      },
    });

    client.ws = { readyState: WebSocket.OPEN, send: () => {} };
    const result = client.sendControl("get_pi_version", {});
    client.handleMessage({
      type: "host_response",
      requestId: "ctl-1",
      operation: "get_pi_version",
      response: { version: "0.84.2" },
    });
    await expect(result).resolves.toEqual({ version: "0.84.2" });
  });

  test("sendRuntime raw:true resolves the full envelope, not data", async () => {
    // abort's verdict lives at the top level (`success`, no `data` payload):
    // the default unwrap would erase it.
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: 1,
      send: (raw) => {
        const envelope = JSON.parse(raw);
        queueMicrotask(() =>
          client.handleMessage({
            type: "runtime_response",
            requestId: envelope.requestId,
            response: { type: "response", command: "abort", success: true },
          }),
        );
      },
    };
    const reply = await client.sendRuntime({ type: "abort" }, { raw: true, timeoutMs: 1000 });
    expect(reply).toEqual({ type: "response", command: "abort", success: true });
  });

  test("forwards runtime_started owner events to refresh subscriptions", () => {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    const events = [];
    client.addEventListener("runtimeStarted", (event) => events.push(event.detail));
    client.handleMessage({
      type: "runtime_started",
      workspaceId: "workspace-a",
      sessionId: "session-a",
      instanceId: "instance-a",
    });
    expect(events).toEqual([
      {
        type: "runtime_started",
        workspaceId: "workspace-a",
        sessionId: "session-a",
        instanceId: "instance-a",
      },
    ]);
  });

  test("sequence gap requests one authoritative snapshot for current target", () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.setRoutingContext({
      workspaceId: "workspace-a",
      sessionId: "session-a",
      instanceId: "47821",
    });
    client.handleMessage({
      type: "error",
      error: { code: "event_sequence_gap", message: "missed" },
    });
    client.handleMessage({
      type: "error",
      error: { code: "event_sequence_gap", message: "missed again" },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "runtime_snapshot_request",
      target: { workspaceId: "workspace-a", sessionId: "session-a", instanceId: "47821" },
    });
  });

  test("subscribes to and snapshots a background runtime with its exact target", () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    const background = {
      workspaceId: "workspace-a",
      sessionId: "session-background",
      instanceId: "instance-background",
    };

    client.subscribeRuntimeTarget(background);
    client.requestRuntimeSnapshot(background);

    expect(sent).toEqual([
      expect.objectContaining({ type: "runtime_subscribe", target: background }),
      expect.objectContaining({ type: "runtime_snapshot_request", target: background }),
    ]);
  });

  test("wraps commands with the active runtime instance", () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.setRoutingContext({
      workspaceId: "workspace:/tmp/project",
      sessionId: "/tmp/project/session-a.jsonl",
      instanceId: "47822",
    });

    client.send({ type: "mirror_sync_request" });

    expect(sent[0].target.instanceId).toBe("47822");
  });

  test("sendRuntime honors an explicit target instead of the current route", async () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.setRoutingContext({
      workspaceId: "workspace-a",
      sessionId: "session-a",
      instanceId: "instance-a",
    });
    const target = {
      workspaceId: "workspace-a",
      sessionId: "session-b",
      instanceId: "instance-b",
    };

    const pending = client.sendRuntime({ type: "prompt", message: "config" }, target, {
      idempotencyKey: "config-request",
    });

    expect(sent[0]).toMatchObject({ target, idempotencyKey: "config-request" });
    client.handleMessage({
      type: "runtime_response",
      requestId: sent[0].requestId,
      response: { success: true, data: {} },
    });
    await expect(pending).resolves.toEqual({});
  });

  test("runtime_response controlResponse carries the request's bound target", async () => {
    // The wire reply has no target; the pending entry remembers the triple the
    // request was bound to. The config readiness gate keys off this re-attached
    // triple to treat a successful round-trip as a liveness proof for that
    // exact runtime — never for whatever runtime happens to be routed now.
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.setRoutingContext({
      workspaceId: "workspace-a",
      sessionId: "session-a",
      instanceId: "instance-a",
    });
    const boundTarget = {
      workspaceId: "workspace-a",
      sessionId: "session-b",
      instanceId: "instance-b",
    };
    let observed = null;
    client.addEventListener("controlResponse", (e) => {
      observed = e.detail;
    });

    const pending = client.sendRuntime({ type: "get_state" }, boundTarget);
    client.handleMessage({
      type: "runtime_response",
      requestId: sent[0].requestId,
      response: { success: true, data: { sessionFile: "/pi/b.jsonl" } },
    });
    await expect(pending).resolves.toEqual({ sessionFile: "/pi/b.jsonl" });
    expect(observed).toMatchObject({ type: "runtime_response", target: boundTarget });
  });

  test("sendRuntime correlates the v2 runtime reply and yields its data", async () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.setRoutingContext({
      workspaceId: "workspace-a",
      sessionId: "session-a",
      instanceId: "47821",
    });

    const pending = client.sendRuntime({ type: "set_model", provider: "p", modelId: "m" });
    // Protocol shape comes from the host's RoutedAction::Runtime reply: the Pi
    // answer sits under `response`, next to acceptance/operationId.
    expect(sent[0]).toMatchObject({
      type: "runtime_request",
      protocolVersion: 2,
      target: { workspaceId: "workspace-a", sessionId: "session-a", instanceId: "47821" },
      command: { type: "set_model", provider: "p", modelId: "m" },
    });
    expect(sent[0].idempotencyKey).toBe(`ui-${client.requestEpoch}-${sent[0].requestId}`);
    client.handleMessage({
      type: "runtime_response",
      requestId: sent[0].requestId,
      acceptance: "accepted_pending",
      operationId: "op-1",
      response: { type: "response", command: "set_model", success: true, data: { model: "m" } },
    });

    await expect(pending).resolves.toEqual({ model: "m" });
    expect(client.pendingControls.size).toBe(0);
  });

  test("sendRuntime rejects with the runtime error text so retry logic still matches", async () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.setRoutingContext({ workspaceId: "workspace-a", sessionId: "session-a" });

    const pending = client.sendRuntime({ type: "set_model" });
    client.handleMessage({
      type: "runtime_response",
      requestId: sent[0].requestId,
      response: { success: false, error: "No context available" },
    });

    await expect(pending).rejects.toThrow("No context available");
  });

  test("sendData yields the data_response payload without its envelope", async () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.setRoutingContext({ workspaceId: "workspace-a", sessionId: "session-a" });

    const pending = client.sendData("file_mentions", { query: "src" });
    expect(sent[0]).toMatchObject({
      type: "data_request",
      protocolVersion: 2,
      operation: "file_mentions",
      workspaceId: "workspace-a",
      query: "src",
    });
    client.handleMessage({
      type: "data_response",
      requestId: sent[0].requestId,
      operation: "file_mentions",
      entries: [{ name: "a.ts", relativePath: "src/a.ts", kind: "file" }],
    });

    await expect(pending).resolves.toEqual({
      operation: "file_mentions",
      entries: [{ name: "a.ts", relativePath: "src/a.ts", kind: "file" }],
    });
  });

  test("structured error frames expose the machine code to callers", async () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.setRoutingContext({ workspaceId: "workspace-a", sessionId: "session-a" });

    const pending = client.sendData("file_write", { path: "a.ts" });
    client.handleMessage({
      type: "error",
      requestId: sent[0].requestId,
      error: { code: "file_conflict", message: "File changed on disk" },
    });

    const error = await pending.catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("File changed on disk");
    // The preview panel branches on the code, never on the human message.
    expect(error.code).toBe("file_conflict");
  });

  test("non-v2 WebSocket endpoints are rejected", () => {
    expect(() => new WebSocketClient("ws://127.0.0.1:49000/ws")).toThrow(
      "HostServer v2 WebSocket URL required",
    );
  });

  test("v2 clients provide data and runtime request helpers", async () => {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws");
    client.ws = { readyState: WebSocket.OPEN, send: (message) => sent.push(JSON.parse(message)) };

    const dataPending = client.sendData("file_read", {});
    expect(sent[0]).toMatchObject({ type: "data_request", protocolVersion: 2 });
    client.handleMessage({
      type: "data_response",
      requestId: sent[0].requestId,
      path: "a.ts",
    });
    await expect(dataPending).resolves.toMatchObject({ path: "a.ts" });

    const runtimePending = client.sendRuntime({ type: "get_state" });
    expect(sent[1]).toMatchObject({ type: "runtime_request", protocolVersion: 2 });
    client.handleMessage({
      type: "runtime_response",
      requestId: sent[1].requestId,
      response: { success: true, data: { isStreaming: false } },
    });
    await expect(runtimePending).resolves.toEqual({ isStreaming: false });
  });
});

// Contract 2 (T1 inventory row `/v2/bootstrap`): a remote host has no HTTP data
// plane, so the canonical triple comes back over the restricted WS op. The op's
// schema is fixed host-side — any extra field is refused, so the frame must not
// ride the ordinary `sendData()` envelope either.
describe("WebSocketClient remote canonical bootstrap", () => {
  function remoteClient() {
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", {
      identity: "bridge",
    });
    client.canonicalRoute = true;
    client.workspaceId = "ws-1";
    client.sessionId = "session-1";
    const sent = [];
    client.ws = { readyState: WebSocket.OPEN, send: (message) => sent.push(JSON.parse(message)) };
    return { client, sent };
  }

  test("resolves the target over workspace.bootstrap and never over HTTP", async () => {
    const { client, sent } = remoteClient();
    const http = vi.fn();
    const pending = client.loadCanonicalTarget(http);

    expect(sent[0]).toEqual({
      type: "data_request",
      requestId: "req-1",
      operation: "workspace.bootstrap",
      workspaceId: "ws-1",
      sessionId: "session-1",
    });

    client.handleMessage({
      type: "data_response",
      requestId: "req-1",
      operation: "workspace.bootstrap",
      target: { workspaceId: "ws-1", sessionId: "session-1", instanceId: "instance-9" },
    });
    await expect(pending).resolves.toMatchObject({
      workspaceId: "ws-1",
      sessionId: "session-1",
      instanceId: "instance-9",
    });
    expect(http).not.toHaveBeenCalled();
    expect(client.getRuntimeTarget()).toMatchObject({ instanceId: "instance-9" });
  });

  test("a refused bootstrap rejects instead of falling back to HTTP", async () => {
    const { client } = remoteClient();
    const http = vi.fn();
    const pending = client.loadCanonicalTarget(http);

    client.handleMessage({
      type: "error",
      requestId: "req-1",
      error: { code: "runtime_not_found", message: "No live runtime for that session" },
    });

    await expect(pending).rejects.toThrow("No live runtime for that session");
    expect(http).not.toHaveBeenCalled();
  });
});

describe("canonical bootstrap query (Remote terminal context)", () => {
  function bridgeClient(route = { workspaceId: "w-page", sessionId: "s-page" }) {
    const sent = [];
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", { identity: "bridge" });
    client.ws = {
      readyState: WebSocket.OPEN,
      send: (message) => sent.push(JSON.parse(message)),
    };
    client.workspaceId = route.workspaceId;
    client.sessionId = route.sessionId;
    client._instanceIdValue = "i-page";
    return { client, sent };
  }

  test("sends the captured ids and applies nothing to routing", async () => {
    const { client, sent } = bridgeClient();
    const subscribe = vi.spyOn(client, "_subscribeCanonicalTarget");
    const snapshot = vi.spyOn(client, "_requestCanonicalSnapshot");
    const before = client.getRuntimeTarget();

    const pending = client.queryCanonicalTarget({ workspaceId: "w-other", sessionId: "s-other" });
    const frame = sent.at(-1);
    expect(frame).toMatchObject({
      type: "data_request",
      operation: "workspace.bootstrap",
      workspaceId: "w-other",
      sessionId: "s-other",
    });

    client.handleMessage({
      type: "data_response",
      requestId: frame.requestId,
      operation: "workspace.bootstrap",
      target: { workspaceId: "w-other", sessionId: "s-other", instanceId: "i-other" },
    });
    await expect(pending).resolves.toMatchObject({ instanceId: "i-other" });

    // Side-effect free: the page keeps its own route, subscriptions, snapshot.
    expect(client.getRuntimeTarget()).toEqual(before);
    expect(subscribe).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  });

  test("a refused query rejects with the host's code instead of a fabricated target", async () => {
    const { client, sent } = bridgeClient();
    const pending = client.queryCanonicalTarget({ workspaceId: "w-page", sessionId: "s-page" });
    const frame = sent.at(-1);
    client.handleMessage({
      type: "error",
      requestId: frame.requestId,
      error: { code: "runtime_not_found", message: "Runtime target is not running" },
    });
    await expect(pending).rejects.toMatchObject({ code: "runtime_not_found" });
  });

  test("a query without a workspace or session is answered locally", async () => {
    const { client, sent } = bridgeClient();
    await expect(client.queryCanonicalTarget({})).resolves.toBeNull();
    expect(sent).toHaveLength(0);
  });

  test("connectionEpoch advances with every authenticated ack", async () => {
    const { client } = bridgeClient();
    expect(client.connectionEpoch).toBe(0);
    client.handleMessage({ type: "hello_ack", protocolVersion: 2, capabilities: {} });
    expect(client.connectionEpoch).toBe(1);
    client.handleMessage({ type: "hello_ack", protocolVersion: 2, capabilities: {} });
    expect(client.connectionEpoch).toBe(2);
  });
});

describe("bridge grant admission", () => {
  const GRANT = "bg1_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
  const OTHER = "bg1_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq";

  /** Lets the provider promise chain (adoption + then) settle. */
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  /** A real-enough WebSocket so `connect()` can construct it. */
  function installSockets() {
    const created = [];
    class FakeSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        created.push(this);
      }
      send(message) {
        this.sent.push(JSON.parse(message));
      }
      close() {
        this.readyState = 3;
      }
      open() {
        this.readyState = 1;
        this.onopen?.();
      }
    }
    const previous = globalThis.WebSocket;
    globalThis.WebSocket = FakeSocket;
    return { created, restore: () => (globalThis.WebSocket = previous) };
  }

  test("a bridge attempt awaits its provider before opening any socket", async () => {
    const { created, restore } = installSockets();
    const secret = `bg1_${"A".repeat(43)}`;
    let release;
    const provider = vi.fn(() => new Promise((resolve) => (release = resolve)));
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", {
      identity: "bridge",
      bridgeGrantProvider: provider,
    });
    try {
      client.connect();
      expect(provider).toHaveBeenCalledTimes(1);
      expect(created).toHaveLength(0);
      release(secret);
      await flush();
      expect(created).toHaveLength(1);
      created[0].open();
      expect(created[0].sent[0]).toMatchObject({ type: "hello", bridgeGrant: secret });
      expect(created[0].sent[0].desktopCapability).toBeUndefined();
    } finally {
      restore();
    }
  });

  test("a stale attempt that resolves after a reconnect opens no socket", async () => {
    const { created, restore } = installSockets();
    const resolvers = [];
    const provider = vi.fn(() => new Promise((resolve) => resolvers.push(resolve)));
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", {
      identity: "bridge",
      bridgeGrantProvider: provider,
    });
    try {
      client.connect();
      // The socket never opened; a fresh attempt starts while the first is pending.
      client.connectionState = "closed";
      client.connect();
      expect(provider).toHaveBeenCalledTimes(2);
      resolvers[0](GRANT);
      await flush();
      expect(created).toHaveLength(0);
      resolvers[1](OTHER);
      await flush();
      expect(created).toHaveLength(1);
      created[0].open();
      expect(created[0].sent[0].bridgeGrant).toBe(OTHER);
    } finally {
      restore();
    }
  });

  test("every reconnect asks the command for a fresh grant", async () => {
    const { created, restore } = installSockets();
    const provider = vi.fn(async () => GRANT);
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", {
      identity: "bridge",
      bridgeGrantProvider: provider,
    });
    try {
      client.connect();
      await flush();
      created[0].open();
      expect(created[0].sent[0].bridgeGrant).toBe(GRANT);
      // A dropped socket reconnects: the grant is reissued, never reused.
      provider.mockResolvedValue(OTHER);
      created[0].readyState = 3;
      client.connectionState = "closed";
      client.connect();
      await flush();
      created[1].open();
      expect(created[1].sent[0].bridgeGrant).toBe(OTHER);
      expect(provider).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  test("a rejected, missing or malformed grant opens no socket and reports a fixed error", async () => {
    const { created, restore } = installSockets();
    const cases = [
      { name: "rejected command", provider: () => Promise.reject(new Error("ipc leaked secret")) },
      { name: "no provider", provider: undefined },
      { name: "not a grant", provider: async () => "deviceToken" },
      { name: "null grant", provider: async () => null },
      { name: "undefined grant", provider: async () => undefined },
      { name: "non-string grant", provider: async () => 42 },
    ];
    try {
      for (const { name, provider } of cases) {
        created.length = 0;
        const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", {
          identity: "bridge",
          bridgeGrantProvider: provider,
        });
        const errors = [];
        client.addEventListener("error", (event) => errors.push(event.detail));
        client.connect();
        await flush();
        expect(created, name).toHaveLength(0);
        expect(client.connectionState, name).toBe("closed");
        expect(errors, name).toEqual([{ code: "bridge_grant_unavailable" }]);
        client.disconnect();
      }
    } finally {
      restore();
    }
  });

  test("stale socket callbacks cannot overwrite a replacement attempt", async () => {
    const { created, restore } = installSockets();
    const first = `bg1_${"A".repeat(43)}`;
    const second = `bg1_${"B".repeat(43)}`;
    const provider = vi.fn(async () => first);
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", {
      identity: "bridge",
      bridgeGrantProvider: provider,
    });
    const disconnected = vi.fn();
    client.addEventListener("disconnected", disconnected);
    try {
      client.connect();
      await flush();
      created[0].open();
      expect(client.connectionState).toBe("open");

      // The first socket dies at transport level; the replacement connects.
      client.connectionState = "closed";
      client.ws.readyState = 3;
      provider.mockResolvedValue(second);
      client.connect();
      await flush();
      created[1].open();
      expect(client.connectionState).toBe("open");
      expect(client.ws).toBe(created[1]);
      const hellos = created[1].sent.filter((frame) => frame.type === "hello");
      expect(hellos).toHaveLength(1);
      expect(hellos[0].bridgeGrant).toBe(second);

      // The old socket's late close must not close the new attempt, schedule a
      // retry, or resurrect the old grant's hello path.
      const retries = vi.spyOn(client, "attemptReconnect");
      created[0].onclose({ code: 1006 });
      created[0].onopen?.();
      created[0].onmessage({ data: '{"type":"hello_ack"}' });
      expect(client.connectionState).toBe("open");
      expect(client.ws).toBe(created[1]);
      expect(retries).not.toHaveBeenCalled();
      expect(disconnected).not.toHaveBeenCalled();
      retries.mockRestore();
    } finally {
      restore();
    }
  });

  test("a disconnected attempt issues no socket when its grant arrives late", async () => {
    const { created, restore } = installSockets();
    let release;
    const provider = vi.fn(() => new Promise((resolve) => (release = resolve)));
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", {
      identity: "bridge",
      bridgeGrantProvider: provider,
    });
    try {
      client.connect();
      client.disconnect();
      release(GRANT);
      await flush();
      expect(created).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test("the issued grant is never cached on the client outside its attempt", async () => {
    const { created, restore } = installSockets();
    const secret = `bg1_${"Q".repeat(43)}`;
    const client = new WebSocketClient("ws://127.0.0.1:49000/v2/ws", {
      identity: "bridge",
      bridgeGrantProvider: async () => secret,
    });
    try {
      client.connect();
      await flush();
      created[0].open();
      // The socket's own `sent` frames are the wire, not client state: a real
      // WebSocket exposes no such field. Everything else on the instance must be
      // grant-free, and the provider itself is a function, never the secret.
      const own = Object.entries(client).filter(([key]) => key !== "ws");
      expect(JSON.stringify(own)).not.toContain(secret);
      expect(typeof client._bridgeGrantProvider).toBe("function");
    } finally {
      restore();
    }
  });
});
