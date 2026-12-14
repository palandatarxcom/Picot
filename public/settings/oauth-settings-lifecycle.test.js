// ABOUTME: Interleaving tests for the OAuth dialog against the shared on-demand
// ABOUTME: config runtime: closing Settings mid-login, runtime retirement, and
// ABOUTME: instance/generation isolation across a rebuild.

import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setupConfigRuntime } from "./config-runtime.js";
import { createModelsOAuthLoginDialog } from "./models-oauth-login.js";

class FakeWsClient extends EventTarget {
  constructor() {
    super();
    this.ephemeralSends = [];
  }

  sendEphemeral(instanceId, generation, payload) {
    this.ephemeralSends.push({ instanceId, generation, payload });
    return `ep-${this.ephemeralSends.length}`;
  }
}

function makeRuntime() {
  const wsClient = new FakeWsClient();
  let spawns = 0;
  const transport = {
    spawnConfigRuntime: vi.fn(async () => {
      spawns += 1;
      return { instanceId: `inst-${spawns}`, generation: spawns, kind: "config" };
    }),
    closeEphemeral: vi.fn(async () => null),
  };
  const runtime = setupConfigRuntime({ transport, wsClient });
  return { runtime, transport, wsClient };
}

function lastSend(wsClient) {
  return wsClient.ephemeralSends.at(-1);
}

/** Answer the newest /picot-config command as the runtime's bridge would. */
function respond(wsClient, { ok = true, data = {}, send = lastSend(wsClient) } = {}) {
  const id = String(send?.payload?.message ?? "").match(/"id":"([^"]+)"/)?.[1];
  wsClient.dispatchEvent(
    new CustomEvent("ephemeralEvent", {
      detail: {
        requestId: `ep-${wsClient.ephemeralSends.length}`,
        instanceId: send.instanceId,
        generation: send.generation,
        payload: {
          type: "extension_ui_request",
          message: JSON.stringify({ __picotConfig: id, ok, data }),
        },
      },
    }),
  );
  return id;
}

/** Stream one __picotOauth event frame for a given instance. */
function emitOauth(wsClient, { send, id, event }) {
  wsClient.dispatchEvent(
    new CustomEvent("ephemeralEvent", {
      detail: {
        instanceId: send.instanceId,
        generation: send.generation,
        payload: {
          type: "extension_ui_request",
          message: JSON.stringify({ __picotOauth: id, event }),
        },
      },
    }),
  );
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function mountDialog(runtime) {
  let unsubscribe = null;
  const onTerminal = vi.fn(() => {
    unsubscribe?.();
    unsubscribe = null;
  });
  const dialog = createModelsOAuthLoginDialog({
    command: (cmd) => runtime.oauthGateway.command(cmd),
    subscribe: (listener) => {
      unsubscribe = runtime.oauthGateway.subscribe(listener);
      return unsubscribe;
    },
    openExternal: () => {},
    copyText: () => {},
    onSuccess: () => {},
    onTerminal,
  });
  return { dialog, onTerminal };
}

function dialogRoot() {
  return document.querySelector(".oauth-login-dialog");
}

function action(name) {
  return document.querySelector(`[data-action="${name}"]`);
}

describe("OAuth login across Settings close and runtime retirement", () => {
  let dom;

  beforeEach(() => {
    dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.CustomEvent = dom.window.CustomEvent;
  });

  afterEach(() => {
    vi.useRealTimers();
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.CustomEvent;
  });

  test("closing Settings mid-login keeps the runtime alive and cancel still ends it", async () => {
    const { runtime, transport, wsClient } = makeRuntime();
    const { dialog, onTerminal } = mountDialog(runtime);

    runtime.retain(); // Settings open
    void dialog.start();
    await flush();
    expect(transport.spawnConfigRuntime).toHaveBeenCalledTimes(1);
    const startSend = lastSend(wsClient);
    respond(wsClient, { data: { operationId: "op-1", state: "starting" } });
    await flush();
    expect(action("oauth-cancel")).not.toBeNull();

    // Settings closes while the device flow is still running.
    runtime.release();
    await flush();
    expect(transport.closeEphemeral).not.toHaveBeenCalled();

    // Cancel still reaches the live runtime and ends the dialog.
    action("oauth-cancel").click();
    await flush();
    const cancelSend = lastSend(wsClient);
    expect(String(cancelSend.payload.message)).toContain("cancel_oauth_login");
    respond(wsClient, { data: { state: "cancelled" } });
    emitOauth(wsClient, {
      send: startSend,
      id: "oa-1",
      event: { type: "oauth_login_cancelled", operationId: "op-1" },
    });
    await flush();

    expect(onTerminal).toHaveBeenCalled();
    expect(action("oauth-close")).not.toBeNull();
    // The login's own hold is gone, so the released runtime now closes once.
    await vi.waitFor(() => expect(transport.closeEphemeral).toHaveBeenCalledTimes(1));
    expect(transport.closeEphemeral).toHaveBeenCalledWith("inst-1", 1);
  });

  test("retiring the runtime terminates the login instead of stranding it", async () => {
    const { runtime, wsClient } = makeRuntime();
    const { dialog, onTerminal } = mountDialog(runtime);

    runtime.retain();
    void dialog.start();
    await flush();
    respond(wsClient, { data: { operationId: "op-1", state: "starting" } });
    await flush();
    expect(action("oauth-cancel")).not.toBeNull();
    expect(action("oauth-close")).toBeNull();

    // A workspace transition sweeps the instance: no event will ever arrive.
    runtime.invalidate("workspace changed");
    await flush();

    expect(onTerminal).toHaveBeenCalled();
    expect(action("oauth-close")).not.toBeNull();
    expect(dialogRoot().textContent).not.toContain("preparing");
  });

  test("closing the login dialog gives the runtime back", async () => {
    const { runtime, transport, wsClient } = makeRuntime();
    const { dialog } = mountDialog(runtime);

    runtime.retain(); // Settings open
    void dialog.start();
    await flush();
    respond(wsClient, { data: { operationId: "op-1" } });
    await flush();
    expect(action("oauth-cancel")).not.toBeNull();

    // The user dismisses the dialog; no terminal event will ever arrive.
    dialog.destroy();
    runtime.release(); // Settings closes
    await vi.waitFor(() => expect(transport.closeEphemeral).toHaveBeenCalledTimes(1));
  });

  test("a login cut off by a workspace transition leaves no phantom lease", async () => {
    const { runtime, transport, wsClient } = makeRuntime();
    const { dialog } = mountDialog(runtime);

    void dialog.start();
    await flush();
    respond(wsClient, { data: { operationId: "op-1" } });
    await flush();

    // Workspace transition sweeps the instance while the login is live: the
    // operation's own hold must be returned, not leaked.
    runtime.invalidate("workspace changed");
    await flush();

    runtime.retain(); // Settings still open
    await runtime.ensure(); // fresh instance for the next request
    runtime.release(); // Settings closes
    await vi.waitFor(() => expect(transport.closeEphemeral).toHaveBeenCalledTimes(1));
    expect(transport.closeEphemeral).toHaveBeenCalledWith("inst-2", 2);
  });

  test("a reply from a retired instance never settles the new request", async () => {
    const { runtime, wsClient } = makeRuntime();

    const first = runtime.oauthGateway.command({ type: "start_oauth_login" });
    await flush();
    const staleSend = lastSend(wsClient);

    runtime.invalidate("workspace changed");
    await expect(first).rejects.toThrow(/workspace changed/);

    const second = runtime.oauthGateway.command({ type: "start_oauth_login" });
    await flush();
    const freshSend = lastSend(wsClient);
    expect(freshSend.instanceId).toBe("inst-2");
    // Both instances mint `oa-1`: only the frame's instance identifies it.
    const freshId = String(freshSend.payload.message).match(/"id":"([^"]+)"/)?.[1];
    expect(freshId).toBe("oa-1");

    let settled;
    second.then((value) => {
      settled = value;
    });

    // The retired instance's late reply must not resolve the new request.
    respond(wsClient, { send: staleSend, data: { operationId: "OLD" } });
    await flush();
    expect(settled).toBeUndefined();

    respond(wsClient, { send: freshSend, data: { operationId: "NEW" } });
    await flush();
    expect(settled).toMatchObject({ success: true, data: { operationId: "NEW" } });
  });

  test("a subscriber registered before a rebuild keeps receiving events", async () => {
    const { runtime, wsClient } = makeRuntime();
    const seen = [];
    runtime.oauthGateway.subscribe((frame) => seen.push(frame.event));

    const first = runtime.oauthGateway.command({ type: "start_oauth_login" });
    await flush();
    respond(wsClient, { data: { operationId: "op-1" } });
    await expect(first).resolves.toMatchObject({ success: true });

    runtime.invalidate("workspace changed");
    const second = runtime.oauthGateway.command({ type: "start_oauth_login" });
    await flush();
    const freshSend = lastSend(wsClient);
    respond(wsClient, { send: freshSend, data: { operationId: "op-2" } });
    await expect(second).resolves.toMatchObject({ success: true });

    emitOauth(wsClient, {
      send: freshSend,
      id: "oa-1",
      event: { type: "oauth_login_device_code", operationId: "op-2", userCode: "NEW-CODE" },
    });
    expect(seen.map((event) => event.type)).toContain("oauth_login_device_code");
    expect(seen.at(-1)).toMatchObject({ userCode: "NEW-CODE" });
  });
});
