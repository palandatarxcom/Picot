// ABOUTME: Verifies the shared on-demand config runtime: lazy idempotent spawn,
// ABOUTME: gateway proxies, notify routing, lease-based release, close during
// ABOUTME: spawn/pending commands, and stale-instance rebuild.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setupConfigRuntime } from "./config-runtime.js";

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

function makeHarness({ spawnResults } = {}) {
  const wsClient = new FakeWsClient();
  const results = spawnResults ?? [{ instanceId: "inst-1", generation: 7, kind: "config" }];
  let index = 0;
  const transport = {
    spawnConfigRuntime: vi.fn(() => {
      const next = results[Math.min(index, results.length - 1)];
      index += 1;
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    }),
    closeEphemeral: vi.fn(() => Promise.resolve(null)),
  };
  const runtime = setupConfigRuntime({ transport, wsClient });
  return { runtime, transport, wsClient };
}

function answerConfig(wsClient, { ok = true, data = {} } = {}) {
  const send = wsClient.ephemeralSends.at(-1);
  const idMatch = send?.payload?.message?.match(/"id":"(cfg-[^"]+)"/);
  if (!idMatch) throw new Error("no config request in flight");
  wsClient.dispatchEvent(
    new CustomEvent("ephemeralEvent", {
      detail: {
        requestId: `ep-${wsClient.ephemeralSends.length}`,
        payload: {
          type: "extension_ui_request",
          message: JSON.stringify({ __picotConfig: idMatch[1], ok, data }),
        },
      },
    }),
  );
  return idMatch[1];
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test("proxies spawn the runtime lazily and only once", async () => {
  const { runtime, transport, wsClient } = makeHarness();
  expect(transport.spawnConfigRuntime).not.toHaveBeenCalled();
  const first = runtime.configGateway.call("list_model_catalog").catch((error) => error);
  const second = runtime.configGateway.call("mcp_list_servers").catch((error) => error);
  await runtime.ensure();
  await runtime.ensure();
  expect(transport.spawnConfigRuntime).toHaveBeenCalledTimes(1);
  expect(runtime.descriptor()).toEqual({ instanceId: "inst-1", generation: 7, kind: "config" });
  await vi.advanceTimersByTimeAsync(5);
  const sent = wsClient.ephemeralSends.map((entry) => entry.payload?.message);
  expect(sent.filter((message) => String(message).includes("list_model_catalog")).length).toBe(1);
  expect(sent.filter((message) => String(message).includes("mcp_list_servers")).length).toBe(1);
  expect(wsClient.ephemeralSends.every((entry) => entry.instanceId === "inst-1")).toBe(true);
  expect(wsClient.ephemeralSends.every((entry) => entry.generation === 7)).toBe(true);
  expect(runtime.oauthGateway.command).toBeInstanceOf(Function);
  await vi.advanceTimersByTimeAsync(30_100);
  expect(String(await first)).toMatch(/timed out/);
  expect(String(await second)).toMatch(/timed out/);
});

test("a failed spawn resets so the next activation retries", async () => {
  const { runtime, transport } = makeHarness({
    spawnResults: [
      new Error("spawn failed"),
      { instanceId: "inst-2", generation: 2, kind: "config" },
    ],
  });
  await expect(runtime.ensure()).rejects.toThrow("spawn failed");
  await expect(runtime.ensure()).resolves.toEqual({
    instanceId: "inst-2",
    generation: 2,
    kind: "config",
  });
  expect(transport.spawnConfigRuntime).toHaveBeenCalledTimes(2);
});

test("ephemeral notify frames route into the config gateway", async () => {
  const { runtime, wsClient } = makeHarness();
  await runtime.ensure();
  const pending = runtime.configGateway.call("list_model_catalog");
  await vi.advanceTimersByTimeAsync(5);
  answerConfig(wsClient, { data: { providers: [] } });
  await expect(pending).resolves.toEqual({ ok: true, data: { providers: [] } });
});

test("oauth subscribe defers until the runtime exists", async () => {
  const { runtime, wsClient } = makeHarness();
  const events = [];
  const unsubscribe = runtime.oauthGateway.subscribe((event) => events.push(event));
  await runtime.ensure();
  wsClient.dispatchEvent(
    new CustomEvent("ephemeralEvent", {
      detail: {
        payload: {
          type: "extension_ui_request",
          message: JSON.stringify({ __picotOauth: "oa-1", event: { type: "started" } }),
        },
      },
    }),
  );
  unsubscribe();
  expect(events.length).toBe(1);
  expect(events[0]).toEqual({ event: { type: "started" } });
});

test("oauth command responses resolve the oauth gateway, not the config gateway", async () => {
  const { runtime, wsClient } = makeHarness();
  await runtime.ensure();
  const pending = runtime.oauthGateway.command({ type: "get_oauth_login_capabilities" });
  await vi.advanceTimersByTimeAsync(5);
  const send = wsClient.ephemeralSends.at(-1);
  const idMatch = send?.payload?.message?.match(/"id":"(oa-[^"]+)"/);
  expect(idMatch).toBeTruthy();
  wsClient.dispatchEvent(
    new CustomEvent("ephemeralEvent", {
      detail: {
        payload: {
          type: "extension_ui_request",
          message: JSON.stringify({
            __picotConfig: idMatch[1],
            ok: true,
            data: { providers: [{ providerId: "openai-codex", deviceCode: true }] },
          }),
        },
      },
    }),
  );
  await expect(pending).resolves.toEqual({
    success: true,
    data: { providers: [{ providerId: "openai-codex", deviceCode: true }] },
  });
});

test("a failed ephemeral command reports the host error instead of timing out", async () => {
  const { runtime, wsClient } = makeHarness();
  await runtime.ensure();
  const pending = runtime.configGateway.call("list_model_catalog").catch((error) => error);
  await vi.advanceTimersByTimeAsync(5);
  const requestId = `ep-${wsClient.ephemeralSends.length}`;
  wsClient.dispatchEvent(
    new CustomEvent("ephemeralCommandFailed", {
      detail: {
        type: "ephemeral_command_failed",
        requestId,
        error: "Runtime mutation requires an idempotency key",
      },
    }),
  );
  await expect(pending).resolves.toMatchObject({
    message: "Runtime mutation requires an idempotency key",
  });
});

test("release without a spawn never spawns and never closes", async () => {
  const { runtime, transport } = makeHarness();
  runtime.retain();
  runtime.release();
  expect(transport.spawnConfigRuntime).not.toHaveBeenCalled();
  expect(transport.closeEphemeral).not.toHaveBeenCalled();
  expect(runtime.descriptor()).toBeNull();
});

test("release closes the instance and a later call spawns a new one", async () => {
  const { runtime, transport } = makeHarness({
    spawnResults: [
      { instanceId: "inst-1", generation: 7, kind: "config" },
      { instanceId: "inst-2", generation: 9, kind: "config" },
    ],
  });
  runtime.retain();
  await runtime.ensure();
  runtime.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.closeEphemeral).toHaveBeenCalledWith("inst-1", 7);
  expect(runtime.descriptor()).toBeNull();
  runtime.retain();
  await expect(runtime.ensure()).resolves.toMatchObject({ instanceId: "inst-2" });
  expect(transport.spawnConfigRuntime).toHaveBeenCalledTimes(2);
});

test("a second lease keeps the instance alive", async () => {
  const { runtime, transport } = makeHarness();
  runtime.retain();
  runtime.retain();
  await runtime.ensure();
  runtime.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.closeEphemeral).not.toHaveBeenCalled();
  runtime.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.closeEphemeral).toHaveBeenCalledTimes(1);
});

test("release during an in-flight spawn closes the instance once it lands", async () => {
  const { runtime, transport } = makeHarness();
  runtime.retain();
  const spawning = runtime.ensure();
  runtime.release();
  await spawning;
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.closeEphemeral).toHaveBeenCalledWith("inst-1", 7);
  expect(runtime.descriptor()).toBeNull();
});

test("release defers while a command is still in flight", async () => {
  const { runtime, transport, wsClient } = makeHarness();
  runtime.retain();
  const pending = runtime.configGateway.call("list_model_catalog");
  await vi.advanceTimersByTimeAsync(5);
  runtime.release();
  await vi.advanceTimersByTimeAsync(0);
  // The request is still pending: closing now would strand it.
  expect(transport.closeEphemeral).not.toHaveBeenCalled();
  answerConfig(wsClient, { data: { providers: [] } });
  await expect(pending).resolves.toMatchObject({ ok: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.closeEphemeral).toHaveBeenCalledWith("inst-1", 7);
});

test("a stale instance error rebuilds once and retries the call", async () => {
  const { runtime, transport, wsClient } = makeHarness({
    spawnResults: [
      { instanceId: "inst-1", generation: 7, kind: "config" },
      { instanceId: "inst-2", generation: 9, kind: "config" },
    ],
  });
  await runtime.ensure();
  const pending = runtime.configGateway.call("list_model_catalog");
  await vi.advanceTimersByTimeAsync(5);
  const requestId = `ep-${wsClient.ephemeralSends.length}`;
  wsClient.dispatchEvent(
    new CustomEvent("ephemeralCommandFailed", {
      detail: { type: "ephemeral_command_failed", requestId, error: "unknown ephemeral instance" },
    }),
  );
  await vi.advanceTimersByTimeAsync(5);
  expect(transport.spawnConfigRuntime).toHaveBeenCalledTimes(2);
  expect(wsClient.ephemeralSends.at(-1).instanceId).toBe("inst-2");
  // The retried request is answered by the rebuilt runtime.
  const retried = answerConfig(wsClient, { data: { providers: ["retry"] } });
  expect(retried).toBeTruthy();
  await expect(pending).resolves.toMatchObject({ ok: true, data: { providers: ["retry"] } });
});

test("reopening during a deferred close keeps the instance alive", async () => {
  const { runtime, transport, wsClient } = makeHarness();
  runtime.retain();
  const pending = runtime.configGateway.call("list_model_catalog");
  await vi.advanceTimersByTimeAsync(5);
  runtime.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.closeEphemeral).not.toHaveBeenCalled();

  // Settings reopened before the in-flight request settled: that new lease
  // must cancel the pending close, not lose a race against it.
  runtime.retain();
  answerConfig(wsClient, { data: { providers: [] } });
  await expect(pending).resolves.toMatchObject({ ok: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.closeEphemeral).not.toHaveBeenCalled();
  expect(runtime.descriptor()).toEqual({ instanceId: "inst-1", generation: 7, kind: "config" });
});

test("release while the spawn is still in flight leaves no orphan instance", async () => {
  const { runtime, transport, wsClient } = makeHarness({
    spawnResults: [
      { instanceId: "inst-1", generation: 7, kind: "config" },
      { instanceId: "inst-2", generation: 9, kind: "config" },
    ],
  });
  runtime.retain();
  const pending = runtime.configGateway.call("list_model_catalog").catch((error) => error);
  // Released while the first spawn is still landing.
  runtime.release();
  await vi.advanceTimersByTimeAsync(0);
  // The host refuses the frame for the instance that was just closed.
  const requestId = `ep-${wsClient.ephemeralSends.length}`;
  wsClient.dispatchEvent(
    new CustomEvent("ephemeralCommandFailed", {
      detail: { type: "ephemeral_command_failed", requestId, error: "unknown ephemeral instance" },
    }),
  );
  await vi.advanceTimersByTimeAsync(5);
  // The stale frame rebuilt the runtime for the retry; answer it.
  answerConfig(wsClient, { data: { providers: [] } });
  await expect(pending).resolves.toMatchObject({ ok: true });
  await vi.advanceTimersByTimeAsync(5);

  // Invariant: with no lease left, no spawned instance may stay alive.
  expect(runtime.descriptor()).toBeNull();
  expect(transport.closeEphemeral.mock.calls.length).toBe(
    transport.spawnConfigRuntime.mock.calls.length,
  );
});

test("invalidate drops the cached instance without closing it", async () => {
  const { runtime, transport } = makeHarness();
  await runtime.ensure();
  runtime.invalidate();
  expect(runtime.descriptor()).toBeNull();
  expect(transport.closeEphemeral).not.toHaveBeenCalled();
  await runtime.ensure();
  expect(transport.spawnConfigRuntime).toHaveBeenCalledTimes(2);
});
