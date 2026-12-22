// ABOUTME: Tests session insight formatting and identity-safe refresh behavior.
// ABOUTME: Covers session switches, concurrent reads, and missing usage data.
import { describe, expect, it, vi } from "vitest";
import {
  createSessionInsights,
  formatClockTime,
  formatCostEstimate,
  formatEstimateTokens,
  formatTokenCount,
  normalizeSessionStats,
} from "./session-insights.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const stats = (overrides = {}) => ({
  sessionFile: "/tmp/s1.jsonl",
  sessionId: "pi-s1",
  tokens: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, total: 160 },
  cost: 0.5,
  contextUsage: { tokens: 80, contextWindow: 1000, percent: 8 },
  ...overrides,
});

const projection = (overrides = {}) => ({
  version: 1,
  capturedAt: 1000,
  charsPerToken: 4,
  sessionId: "pi-s1",
  sessionFile: "/tmp/s1.jsonl",
  leafId: "leaf-1",
  model: { provider: "acme", id: "m1" },
  revision: "rev-1",
  system: { status: "ok", chars: 40, tokens: 10 },
  tools: { status: "ok", chars: 80, tokens: 20, activeCount: 1, missingCount: 0 },
  history: {
    status: "ok",
    chars: 120,
    tokens: 30,
    partial: false,
    uncovered: { reasoning: false, unknownBlocks: false, unknownRoles: false },
  },
  images: { status: "ok", count: 0 },
  textAttachments: { status: "unknown" },
  lastRequest: { status: "unknown" },
  ...overrides,
});

function make({ statsImpl, projectionImpl, identity } = {}) {
  let current = identity ?? {
    target: { workspaceId: "w1", sessionId: "s1", instanceId: "i1" },
    sessionFile: "/tmp/s1.jsonl",
    model: { provider: "acme", id: "m1" },
  };
  let chatOpen = false;
  let infoVisible = false;
  const requestStats = vi.fn(statsImpl ?? (() => Promise.resolve(stats())));
  const requestProjection = vi.fn(projectionImpl ?? (() => Promise.resolve(projection())));
  const onChange = vi.fn();
  const insights = createSessionInsights({
    requestStats,
    requestProjection,
    getIdentity: () => current,
    isChatOpen: () => chatOpen,
    isInfoVisible: () => infoVisible,
    onChange,
    now: () => 5000,
  });
  return {
    insights,
    requestStats,
    requestProjection,
    onChange,
    setIdentity(next) {
      current = next;
    },
    setVisibility({ chat = chatOpen, info = infoVisible }) {
      chatOpen = chat;
      infoVisible = info;
    },
  };
}

describe("session insight formatting", () => {
  it("formats compact token counts, sub-1 estimates, cost, and clock time", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1200)).toBe("1.2k");
    expect(formatTokenCount(1_840_000)).toBe("1.84M");
    expect(formatEstimateTokens({ status: "ok", chars: 0, tokens: 0 })).toBe("0");
    expect(formatEstimateTokens({ status: "ok", chars: 1, tokens: 0 })).toBe("<1");
    expect(formatEstimateTokens({ status: "unknown", chars: null, tokens: null })).toBeNull();
    expect(formatCostEstimate(2.84)).toBe("$2.84");
    expect(formatCostEstimate(0.0042)).toBe("$0.0042");
    expect(formatCostEstimate(null)).toBeNull();
    const time = new Date(2026, 0, 2, 3, 4, 5).getTime();
    expect(formatClockTime(time)).toBe("03:04:05");
    expect(formatClockTime(null)).toBeNull();
  });

  it("normalizes stats without turning missing fields or missing prices into zero", () => {
    expect(normalizeSessionStats(null)).toBeNull();
    expect(normalizeSessionStats({})).toMatchObject({
      sessionFile: null,
      tokens: null,
      totalTokens: null,
      cost: null,
      contextUsage: null,
    });
    expect(normalizeSessionStats(stats())).toMatchObject({
      sessionFile: "/tmp/s1.jsonl",
      totalTokens: 160,
      cost: 0.5,
      contextUsage: { tokens: 80, contextWindow: 1000, percent: 8 },
    });
    // Non-zero tokens with cost 0 means no usable price — not "free".
    const noPrice = normalizeSessionStats(stats({ cost: 0 }));
    expect(noPrice.totalTokens).toBe(160);
    expect(noPrice.cost).toBeNull();
    // A provably empty session (no recorded messages) keeps zero cost/tokens.
    const empty = normalizeSessionStats(
      stats({
        cost: 0,
        totalMessages: 0,
        userMessages: 0,
        assistantMessages: 0,
        toolResults: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        contextUsage: null,
      }),
    );
    expect(empty.totalTokens).toBe(0);
    expect(empty.cost).toBe(0);
    // Missing usage on a session with messages is unknown, never zero.
    const missingUsage = normalizeSessionStats(
      stats({
        cost: 0,
        totalMessages: 1,
        userMessages: 1,
        assistantMessages: 1,
        toolResults: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        contextUsage: null,
      }),
    );
    expect(missingUsage.totalTokens).toBeNull();
    expect(missingUsage.cost).toBeNull();
    // Without counts, all-zero stats cannot be distinguished from missing usage.
    const noCounts = normalizeSessionStats(
      stats({
        cost: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        contextUsage: null,
      }),
    );
    expect(noCounts.totalTokens).toBeNull();
    expect(noCounts.cost).toBeNull();
    // Compact leaves contextUsage with null tokens/percent; no zero is invented.
    const compacted = normalizeSessionStats(
      stats({ contextUsage: { tokens: null, contextWindow: 128000, percent: null } }),
    );
    expect(compacted.contextUsage).toEqual({
      tokens: null,
      contextWindow: 128000,
      percent: null,
    });
  });
});

describe("session insights controller", () => {
  it("refreshes visible session totals when a snapshot resets an in-flight read", async () => {
    const first = deferred();
    const { insights, requestStats, setVisibility } = make({
      statsImpl: vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(stats()),
    });
    setVisibility({ info: true });
    const read = insights.refreshStats();
    insights.handleSessionReset();
    first.resolve(stats());
    await read;
    expect(requestStats).toHaveBeenCalledTimes(2);
    expect(insights.getState().totals).toMatchObject({ totalTokens: 160, cost: 0.5 });
  });

  it("clears the previous session totals and refreshes the new visible session", async () => {
    const next = deferred();
    const { insights, setIdentity, setVisibility } = make({
      statsImpl: vi.fn().mockResolvedValueOnce(stats()).mockReturnValueOnce(next.promise),
    });
    setVisibility({ info: true });
    await insights.refreshStats();
    setIdentity({
      target: { workspaceId: "w1", sessionId: "s2", instanceId: "i2" },
      sessionFile: "/tmp/s2.jsonl",
    });
    insights.handleSessionReset();
    expect(insights.getState().totals).toBeNull();
    next.resolve(stats({ sessionFile: "/tmp/s2.jsonl", cost: 1.25 }));
    await vi.waitFor(() => expect(insights.getState().totals?.cost).toBe(1.25));
  });

  it("coalesces in-flight stats requests for the same target and identity", async () => {
    const pending = deferred();
    const { insights, requestStats } = make({ statsImpl: () => pending.promise });
    const first = insights.refreshStats();
    const second = insights.refreshStats();
    expect(requestStats).toHaveBeenCalledTimes(1);
    pending.resolve(stats());
    await Promise.all([first, second]);
    expect(insights.getState().totals).toMatchObject({ totalTokens: 160, cost: 0.5 });
    expect(insights.getState().context.usage).toEqual({
      tokens: 80,
      contextWindow: 1000,
      percent: 8,
    });
  });

  it("drops late responses after a session switch and hides old totals", async () => {
    const pending = deferred();
    const { insights, setIdentity } = make({ statsImpl: () => pending.promise });
    const first = insights.refreshStats();
    setIdentity({
      target: { workspaceId: "w1", sessionId: "s2", instanceId: "i2" },
      sessionFile: "/tmp/s2.jsonl",
      model: { provider: "acme", id: "m1" },
    });
    insights.reset();
    pending.resolve(stats());
    await first;
    expect(insights.getState().totals).toBeNull();
    expect(insights.getState().context).toBeNull();
  });

  it("drops a stale response and follows up once after the in-flight read settles", async () => {
    const firstPending = deferred();
    const secondPending = deferred();
    let calls = 0;
    const harness = make({
      statsImpl: () => {
        calls += 1;
        return calls === 1 ? firstPending.promise : secondPending.promise;
      },
    });
    harness.setVisibility({ chat: true, info: false });
    const { insights } = harness;
    const first = insights.refreshStats();
    insights.invalidateContext();
    const second = insights.refreshStats();
    // One in-flight read per target: the follow-up waits for the first to settle.
    expect(calls).toBe(1);
    firstPending.resolve(stats());
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(insights.getState().totals).toBeNull();
    secondPending.resolve(
      stats({
        tokens: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
        cost: 1,
      }),
    );
    await Promise.all([first, second]);
    expect(insights.getState().totals.totalTokens).toBe(2);
  });

  it("keeps one in-flight projection per target and follows up once with the latest version", async () => {
    const firstPending = deferred();
    const secondPending = deferred();
    let calls = 0;
    const harness = make({
      projectionImpl: () => {
        calls += 1;
        return calls === 1 ? firstPending.promise : secondPending.promise;
      },
    });
    harness.setVisibility({ chat: true, info: false });
    const { insights } = harness;
    const first = insights.refreshProjection();
    expect(calls).toBe(1);
    insights.committedChange();
    const second = insights.refreshProjection();
    insights.committedChange();
    const third = insights.refreshProjection();
    expect(calls).toBe(1);
    firstPending.resolve(projection({ revision: "rev-old" }));
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(insights.getState().projection).toBeNull();
    secondPending.resolve(projection({ revision: "rev-latest" }));
    await Promise.all([first, second, third]);
    expect(calls).toBe(2);
    expect(insights.getState().projection.revision).toBe("rev-latest");
  });

  it("does not start a queued projection follow-up after the chat popover closes", async () => {
    const firstPending = deferred();
    let calls = 0;
    const harness = make({
      projectionImpl: () => {
        calls += 1;
        return calls === 1
          ? firstPending.promise
          : Promise.resolve(projection({ revision: "rev-2" }));
      },
    });
    harness.setVisibility({ chat: true, info: true });
    const { insights } = harness;
    const first = insights.refreshProjection();
    insights.committedChange();
    insights.refreshProjection();
    harness.setVisibility({ chat: false, info: true });
    firstPending.resolve(projection({ revision: "rev-1" }));
    await first;
    expect(calls).toBe(1);
    expect(insights.getState().projection).toBeNull();
  });

  it("does not start a queued stats follow-up when neither chat nor Info is visible", async () => {
    const firstPending = deferred();
    let calls = 0;
    const harness = make({
      statsImpl: () => {
        calls += 1;
        return calls === 1
          ? firstPending.promise
          : Promise.resolve(
              stats({
                tokens: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
                cost: 1,
              }),
            );
      },
    });
    harness.setVisibility({ chat: true, info: true });
    const { insights } = harness;
    const first = insights.refreshStats();
    insights.invalidateContext();
    insights.refreshStats();
    harness.setVisibility({ chat: false, info: false });
    firstPending.resolve(stats());
    await first;
    expect(calls).toBe(1);
    expect(insights.getState().totals).toBeNull();
  });

  it("keeps queued stats follow-up when Info remains visible after chat closes", async () => {
    const firstPending = deferred();
    let calls = 0;
    const harness = make({
      statsImpl: () => {
        calls += 1;
        return calls === 1
          ? firstPending.promise
          : Promise.resolve(
              stats({
                tokens: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0, total: 3 },
                cost: 1,
              }),
            );
      },
    });
    harness.setVisibility({ chat: true, info: true });
    const { insights } = harness;
    const first = insights.refreshStats();
    insights.invalidateContext();
    insights.refreshStats();
    harness.setVisibility({ chat: false, info: true });
    firstPending.resolve(stats());
    await first;
    expect(calls).toBe(2);
    expect(insights.getState().totals.totalTokens).toBe(3);
  });

  it("invalidates the old projection on a committed change but keeps timestamped context", async () => {
    let impl = () => Promise.resolve(stats());
    const harness = make({ statsImpl: () => impl() });
    const { insights } = harness;
    harness.setVisibility({ chat: true, info: false });
    await insights.refreshChat();
    expect(insights.getState().context.usage.tokens).toBe(80);
    expect(insights.getState().contextSampledAt).toBe(5000);
    expect(insights.getState().projection.revision).toBe("rev-1");
    insights.committedChange();
    expect(insights.getState().projection).toBeNull();
    expect(insights.getState().context.usage.tokens).toBe(80);
    expect(insights.getState().contextSampledAt).toBe(5000);

    const pending = deferred();
    impl = () => pending.promise;
    const refresh = insights.refreshForVisible();
    expect(insights.getState().totals.totalTokens).toBe(160);
    expect(insights.getState().projection).toBeNull();
    pending.resolve(stats({ contextUsage: { tokens: 90, contextWindow: 1000, percent: 9 } }));
    await refresh;
    expect(insights.getState().context.usage.tokens).toBe(90);
    expect(insights.getState().projection.revision).toBe("rev-1");
  });

  it("validates projection identity/model and replaces on a new revision", async () => {
    let impl = () => Promise.resolve(projection());
    const { insights } = make({ projectionImpl: () => impl() });
    await insights.refreshProjection();
    expect(insights.getState().projection.revision).toBe("rev-1");

    impl = () => Promise.resolve(projection({ revision: "rev-2" }));
    await insights.refreshProjection();
    expect(insights.getState().projection.revision).toBe("rev-2");

    // Model mismatch from a foreign snapshot is dropped.
    impl = () =>
      Promise.resolve(projection({ revision: "rev-3", model: { provider: "other", id: "m9" } }));
    await insights.refreshProjection();
    expect(insights.getState().projection.revision).toBe("rev-2");

    // A session-file mismatch is dropped too.
    impl = () =>
      Promise.resolve(projection({ revision: "rev-4", sessionFile: "/tmp/other.jsonl" }));
    await insights.refreshProjection();
    expect(insights.getState().projection.revision).toBe("rev-2");
  });

  it("keeps totals and projection unknown until the session file is confirmed", async () => {
    const harness = make({
      identity: {
        target: { workspaceId: "w1", sessionId: "s1", instanceId: "i1" },
        sessionFile: null,
        model: { provider: "acme", id: "m1" },
      },
      statsImpl: () => Promise.resolve(stats({ sessionFile: null })),
      projectionImpl: () => Promise.resolve(projection({ sessionFile: null })),
    });
    await harness.insights.refreshChat();
    const state = harness.insights.getState();
    expect(state.totals).toBeNull();
    expect(state.context).toBeNull();
    expect(state.projection).toBeNull();
  });

  it("invalidates context and projection on a model switch while keeping cumulative totals", async () => {
    const harness = make();
    const { insights } = harness;
    await insights.refreshChat();
    expect(insights.getState().context.usage.tokens).toBe(80);
    expect(insights.getState().projection).not.toBeNull();

    harness.setIdentity({
      target: { workspaceId: "w1", sessionId: "s1", instanceId: "i1" },
      sessionFile: "/tmp/s1.jsonl",
      model: { provider: "acme", id: "m2" },
    });
    insights.invalidateContext();
    const state = insights.getState();
    expect(state.totals.totalTokens).toBe(160);
    expect(state.context).toBeNull();
    expect(state.projection).toBeNull();
  });

  it("after compact shows unknown context until new stats arrive but keeps cumulative", async () => {
    let impl = () => Promise.resolve(stats());
    const harness = make({ statsImpl: () => impl() });
    const { insights } = harness;
    harness.setVisibility({ chat: true, info: true });
    await insights.refreshChat();
    // Pi reports null tokens/percent after compact.
    impl = () =>
      Promise.resolve(
        stats({
          tokens: { input: 110, output: 25, cacheRead: 30, cacheWrite: 10, total: 175 },
          contextUsage: { tokens: null, contextWindow: 1000, percent: null },
        }),
      );
    insights.invalidateContext();
    await insights.refreshForVisible();
    const state = insights.getState();
    expect(state.totals.totalTokens).toBe(175);
    expect(state.context.usage).toEqual({
      tokens: null,
      contextWindow: 1000,
      percent: null,
    });
  });

  it("refreshes only visible consumers and clears to unknown on read failure", async () => {
    let fail = false;
    const harness = make({
      statsImpl: () => (fail ? Promise.reject(new Error("timeout")) : Promise.resolve(stats())),
      projectionImpl: () =>
        fail ? Promise.reject(new Error("timeout")) : Promise.resolve(projection()),
    });
    const { insights, requestStats, requestProjection } = harness;
    harness.setVisibility({ chat: true, info: false });
    await insights.refreshForVisible();
    expect(requestStats).toHaveBeenCalledTimes(1);
    expect(requestProjection).toHaveBeenCalledTimes(1);

    requestStats.mockClear();
    requestProjection.mockClear();
    harness.setVisibility({ chat: false, info: true });
    await insights.refreshForVisible();
    expect(requestStats).toHaveBeenCalledTimes(1);
    expect(requestProjection).toHaveBeenCalledTimes(0);

    harness.setVisibility({ chat: true, info: true });
    insights.invalidateContext();
    fail = true;
    await insights.refreshForVisible();
    const state = insights.getState();
    expect(state.totals).toBeNull();
    expect(state.context).toBeNull();
    expect(state.projection).toBeNull();
    expect(state.statsError).toContain("timeout");
    expect(state.projectionError).toContain("timeout");
  });
});
