// ABOUTME: Covers the background-panel activity poller lifecycle and row mapping.
// ABOUTME: Fake runtime + fake panel: gates, throttling, label mapping, failure fallback.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubagentActivityPoller } from "./subagent-activity-poller.js";

function createPanel(runs = []) {
  const element = document.createElement("section");
  document.body.append(element);
  const panel = {
    element,
    provider: null,
    refreshes: 0,
    setActivityProvider(fn) {
      panel.provider = fn;
    },
    refreshActivity() {
      panel.refreshes += 1;
    },
    hasRunningRows: () => runs.some((run) => run.state === "running"),
    runs: () => runs,
    /** A new snapshot frame rebuilds the row objects; the labels stay. */
    repaint(next) {
      runs.length = 0;
      runs.push(...next);
    },
  };
  return panel;
}

function createHarness({ runs = [], sessionId = "s1" } = {}) {
  const requests = [];
  let resolveRequest = null;
  let currentTarget = { workspaceId: "w", sessionId, instanceId: "i" };
  const runtime = {
    request: vi.fn((command, target, options) => {
      requests.push({ command, target, options });
      return new Promise((resolve) => {
        resolveRequest = resolve;
      });
    }),
  };
  const poller = new SubagentActivityPoller({
    runtime,
    getTarget: () => currentTarget,
    intervalMs: 1000,
    timeoutMs: 5000,
  });
  const harness = {
    requests,
    runtime,
    poller,
    panel: createPanel(runs),
    setTarget(session) {
      currentTarget = { workspaceId: "w", sessionId: session, instanceId: "i" };
    },
    settleTransport() {
      resolveRequest?.({ acceptance: "accepted" });
      resolveRequest = null;
    },
    reply(payload) {
      const message = JSON.stringify({
        __picotSubagentActivity: harness.lastRequestId(),
        ...payload,
      });
      poller.consumeFrame({ event: { type: "extension_ui_request", method: "notify", message } });
      harness.settleTransport();
    },
    lastRequestId() {
      return JSON.parse(requests.at(-1).command.message.split(" ").slice(1).join(" ")).id;
    },
  };
  return harness;
}

const runningRun = { label: "worker", state: "running" };

describe("SubagentActivityPoller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("polls once per second while a running row is visible", async () => {
    const harness = createHarness({ runs: [runningRun] });
    harness.poller.attach(harness.panel);

    expect(harness.requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0].command.message.startsWith("/picot-subagent-activity ")).toBe(true);
    expect(harness.requests[0].options.idempotencyKey).toBe(harness.lastRequestId());

    // One request in flight at a time: later ticks must not stack up.
    await vi.advanceTimersByTimeAsync(3000);
    expect(harness.requests).toHaveLength(1);
  });

  it("skips polling when nothing runs, the panel hides, the runtime hides, or the document hides", async () => {
    const idle = createHarness({ runs: [{ label: "worker", state: "complete" }] });
    idle.poller.attach(idle.panel);
    await vi.advanceTimersByTimeAsync(2000);
    expect(idle.requests).toHaveLength(0);

    const busy = createHarness({ runs: [runningRun] });
    busy.poller.attach(busy.panel);
    await vi.advanceTimersByTimeAsync(2000);
    expect(busy.requests).toHaveLength(1);

    busy.panel.element.classList.add("hidden");
    await vi.advanceTimersByTimeAsync(2000);
    expect(busy.requests).toHaveLength(1);

    busy.panel.element.classList.remove("hidden");
    busy.panel.element.classList.add("widget-mirror-runtime-hidden");
    await vi.advanceTimersByTimeAsync(2000);
    expect(busy.requests).toHaveLength(1);

    busy.panel.element.classList.remove("widget-mirror-runtime-hidden");
    busy.panel.element.remove();
    await vi.advanceTimersByTimeAsync(2000);
    expect(busy.requests).toHaveLength(1);

    document.body.append(busy.panel.element);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await vi.advanceTimersByTimeAsync(2000);
    expect(busy.requests).toHaveLength(1);
    visibility.mockRestore();
  });

  it("maps activity lines onto rows by label then state, dropping the rest", async () => {
    const runs = [
      { label: "worker", state: "running" },
      { label: "worker", state: "running" },
      { label: "auditor", state: "queued" },
    ];
    const harness = createHarness({ runs });
    harness.poller.attach(harness.panel);
    await vi.advanceTimersByTimeAsync(1000);
    harness.reply({
      runs: [
        { id: "a", label: "worker", state: "running", lines: ["newest", "older", "third"] },
        { id: "b", label: "worker", state: "running", lines: ["b newest"] },
        { id: "c", label: "unknown", state: "running", lines: ["dropped"] },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.panel.provider(runs[0])).toEqual(["newest", "older"]);
    expect(harness.panel.provider(runs[1])).toEqual(["b newest"]);
    expect(harness.panel.provider(runs[2])).toBeNull();
    expect(harness.panel.refreshes).toBeGreaterThan(0);
  });

  it("keeps activity attached when a snapshot repaint rebuilds the rows", async () => {
    const runs = [{ label: "worker", state: "running" }];
    const harness = createHarness({ runs });
    harness.poller.attach(harness.panel);
    await vi.advanceTimersByTimeAsync(1000);
    harness.reply({
      runs: [{ id: "a", label: "worker", state: "running", lines: ["first line"] }],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.panel.provider(runs[0])).toEqual(["first line"]);

    const repainted = { label: "worker", state: "running" };
    harness.panel.repaint([repainted]);
    expect(harness.panel.provider(repainted)).toEqual(["first line"]);
  });

  it("keeps the last activity when a poll fails", async () => {
    const runs = [runningRun];
    const harness = createHarness({ runs });
    harness.poller.attach(harness.panel);
    await vi.advanceTimersByTimeAsync(1000);
    harness.reply({
      runs: [{ id: "a", label: "worker", state: "running", lines: ["first line"] }],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.panel.provider(runs[0])).toEqual(["first line"]);

    await vi.advanceTimersByTimeAsync(1000);
    harness.reply({ runs: [], error: "pi-subagents status failed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.panel.provider(runs[0])).toEqual(["first line"]);

    // A timeout is silent too, and releases the in-flight gate.
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(harness.panel.provider(runs[0])).toEqual(["first line"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(harness.requests).toHaveLength(4);
  });

  it("clears activity when the runtime target changes", async () => {
    const runs = [runningRun];
    const harness = createHarness({ runs });
    harness.poller.attach(harness.panel);
    await vi.advanceTimersByTimeAsync(1000);
    harness.reply({
      runs: [{ id: "a", label: "worker", state: "running", lines: ["first line"] }],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.panel.provider(runs[0])).toEqual(["first line"]);

    harness.setTarget("s2");
    await vi.advanceTimersByTimeAsync(1000);
    expect(harness.panel.provider(runs[0])).toBeNull();
    expect(harness.requests.at(-1).target.sessionId).toBe("s2");
  });

  it("stops polling after stop()", async () => {
    const harness = createHarness({ runs: [runningRun] });
    harness.poller.attach(harness.panel);
    await vi.advanceTimersByTimeAsync(1000);
    harness.poller.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(harness.requests).toHaveLength(1);
  });

  it("consumes only its own notify frames", () => {
    const harness = createHarness({ runs: [runningRun] });
    harness.poller.attach(harness.panel);

    expect(
      harness.poller.consumeFrame({
        event: {
          type: "extension_ui_request",
          method: "notify",
          message: '{"__picotConfig":"c1"}',
        },
      }),
    ).toBe(false);
    expect(
      harness.poller.consumeFrame({
        event: { type: "extension_ui_request", method: "notify", message: "not json" },
      }),
    ).toBe(false);
    expect(harness.poller.consumeFrame({ event: { type: "message_update" } })).toBe(false);
    // A stray activity frame is swallowed so it never renders as a chat message.
    expect(
      harness.poller.consumeFrame({
        event: {
          type: "extension_ui_request",
          method: "notify",
          message: '{"__picotSubagentActivity":"someone-else","runs":[]}',
        },
      }),
    ).toBe(true);
  });
});
