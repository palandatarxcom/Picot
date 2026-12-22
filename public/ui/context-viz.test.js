// ABOUTME: Verifies the context popover shows Pi context, classified estimates,
// ABOUTME: last provider request, and session totals without inventing values.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setMessages } from "../i18n.js";
import { setupContextViz } from "./context-viz.js";

const MESSAGES = {
  context: {
    currentEstimate: "Pi current-context estimate",
    currentUnknown: "Current context estimate unavailable",
    currentUnknownNote:
      "Pi context usage or the model's nominal window is missing. No ratio or zero is inferred.",
    windowNote: "Approx. {pct}% of the model's nominal window · not provider-measured occupancy.",
    compositionTitle: "Content categories",
    estimatedBadge: "Estimated",
    classifiedSubtotal: "Classified text estimate · {value}",
    categorySystem: "System prompt",
    categoryTools: "Tool definitions",
    categoryHistory: "Session messages + tool results",
    categoryUnknown: "Unknown",
    knownTextOnly: "Known text only",
    sharesNote: "Shares apply only to this classified subtotal, not total context use.",
    methodNote:
      "Fixed 4 characters per token; tool schemas and results are separate categories. Images and provider-added content are unscaled.",
    noComposition: "Composition unavailable",
    loading: "Loading…",
    unknownRowImages: "Images / non-text",
    unknownRowTextAttachments: "Text attachments",
    unknownRowReasoning: "Reasoning / extension blocks",
    unknownRowProvider: "Provider-added / transformed content",
    unknownValue: "Unknown",
    imagesValue: "Count: {count} · tokens unknown",
    textAttachmentsValue: "Unknown (no source boundary)",
    reasoningValue: "Not counted · unknown",
    lastRequestTitle: "Last API request",
    lastRequestInput: "Input (incl. cache)",
    lastRequestOutput: "Output",
    lastRequestCacheRead: "Cache read",
    lastRequestCacheWrite: "Cache write",
    lastRequestCompleted: "Completed {time}",
    lastRequestCompletedUnknown: "Completion time unknown",
    lastRequestUnknown: "Unknown",
    snapshotSampled: "Snapshot sampled {time}",
    sessionTotalsTitle: "Session cumulative, separate from current context",
    sessionTokens: "Session cumulative tokens",
    sessionCost: "Session cumulative cost estimate",
    sessionTotalsNote:
      "Across recorded usage in this session; Compact does not clear it. Cost is an estimate, not a bill.",
  },
  status: { compacting: "Compacting..." },
  misc: { compact: "Compact" },
};

beforeEach(() => {
  document.body.innerHTML = `
    <button id="usage"></button>
    <div id="viz" class="hidden">
      <div id="context-viz-body"></div>
      <button id="context-viz-compact">Compact</button>
    </div>`;
  setMessages(MESSAGES);
});

function fullState(overrides = {}) {
  return {
    totals: {
      tokens: {
        input: 900_000,
        output: 100_000,
        cacheRead: 800_000,
        cacheWrite: 40_000,
        total: 1_840_000,
      },
      totalTokens: 1_840_000,
      cost: 2.84,
      sampledAt: 5000,
    },
    context: {
      usage: { tokens: 51_400, contextWindow: 80_000, percent: 64.3 },
      sampledAt: 5000,
    },
    projection: {
      version: 1,
      capturedAt: 5000,
      charsPerToken: 4,
      sessionFile: "/tmp/s1.jsonl",
      leafId: "leaf-1",
      model: { provider: "acme", id: "m1" },
      revision: "rev-1",
      system: { status: "ok", chars: 25_600, tokens: 6400 },
      tools: { status: "ok", chars: 36_400, tokens: 9100, activeCount: 2, missingCount: 0 },
      history: {
        status: "ok",
        chars: 112_400,
        tokens: 28_100,
        partial: false,
        uncovered: { reasoning: false, unknownBlocks: false, unknownRoles: false },
      },
      images: { status: "ok", count: 2 },
      textAttachments: { status: "unknown" },
      lastRequest: {
        status: "ok",
        provider: "acme",
        model: "m1",
        input: 130,
        output: 5,
        cacheRead: 20,
        cacheWrite: 10,
        startedAt: new Date(2026, 0, 2, 3, 4, 5).getTime() - 1000,
        completedAt: new Date(2026, 0, 2, 3, 4, 5).getTime(),
      },
    },
    loadingStats: false,
    loadingProjection: false,
    statsError: null,
    projectionError: null,
    ...overrides,
  };
}

function makeViz({
  state = fullState(),
  requestCompact = vi.fn(),
  compactState = "idle",
  requestRefresh = vi.fn(),
} = {}) {
  let currentState = state;
  let currentCompact = compactState;
  const api = setupContextViz({
    tokenUsageEl: document.getElementById("usage"),
    contextViz: document.getElementById("viz"),
    getState: () => currentState,
    requestRefresh,
    requestCompact,
    getCompactState: () => currentCompact,
  });
  return {
    api,
    requestCompact,
    requestRefresh,
    setState(next) {
      currentState = next;
      api.sync();
    },
    setCompact(next) {
      currentCompact = next;
      api.sync();
    },
    body: () => document.getElementById("context-viz-body"),
  };
}

describe("context popover anchoring", () => {
  it("centres the popover on the donut and clamps it into the viewport", () => {
    const { api } = makeViz();
    const viz = document.getElementById("viz");
    const donut = document.getElementById("usage");
    Object.defineProperty(viz, "offsetWidth", { configurable: true, get: () => 320 });
    Object.defineProperty(viz, "offsetHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 768 });

    let rect = { left: 487, right: 513, width: 26, top: 700, bottom: 726 };
    donut.getBoundingClientRect = () => rect;
    donut.click();
    expect(viz.classList.contains("hidden")).toBe(false);
    expect(viz.style.left).toBe("340px");
    expect(viz.style.right).toBe("auto");

    donut.click();
    rect = { left: 950, right: 976, width: 26, top: 700, bottom: 726 };
    donut.click();
    expect(viz.style.left).toBe("672px");
    api.invalidateUsage();
  });
});

describe("context compact action", () => {
  it("keeps the popover open and disables Compact while the request is busy", () => {
    const { requestCompact, setCompact } = makeViz();
    document.getElementById("usage").click();
    document.getElementById("context-viz-compact").click();

    expect(requestCompact).toHaveBeenCalledTimes(1);
    setCompact("requested");
    const button = document.getElementById("context-viz-compact");
    expect(document.getElementById("viz").classList.contains("hidden")).toBe(false);
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe("Compacting...");
  });

  it("closes and clears stale details after successful usage invalidation", () => {
    const { api, body } = makeViz();
    document.getElementById("usage").click();
    expect(document.getElementById("viz").classList.contains("hidden")).toBe(false);

    api.invalidateUsage();

    expect(document.getElementById("viz").classList.contains("hidden")).toBe(true);
    expect(body().children).toHaveLength(0);
  });

  it("refreshes on open", () => {
    const { requestRefresh } = makeViz();
    document.getElementById("usage").click();
    expect(requestRefresh).toHaveBeenCalledTimes(1);
  });
});

describe("context popover content", () => {
  it("renders the Pi context estimate, classified categories, last request, and session totals", () => {
    const { body } = makeViz();
    document.getElementById("usage").click();
    const text = body().textContent;
    const head = body().querySelector(".composition-head");
    expect(head?.textContent).toBe("Content categories · Estimated");
    expect(head?.querySelector(".estimate-badge")).toBeNull();
    expect(head?.querySelector("button, [role=button]")).toBeNull();
    expect(head?.querySelector(".composition-estimate")?.tagName).toBe("SPAN");
    expect(head?.querySelector(".composition-estimate")?.textContent).toBe(" · Estimated");
    expect(text).toContain("51.4k / 80k");
    expect(text).toContain("Approx. 64%");
    expect(text).toContain("Classified text estimate · 43.6k");
    expect(text).toContain("System prompt");
    expect(text).toContain("6.4k · 15%");
    expect(text).toContain("Tool definitions");
    expect(text).toContain("9.1k · 21%");
    expect(text).toContain("Session messages + tool results");
    expect(text).toContain("28.1k · 64%");
    expect(text).toContain("Images / non-text");
    expect(text).toContain("Count: 2 · tokens unknown");
    expect(text).toContain("Text attachments");
    expect(text).toContain("Unknown (no source boundary)");
    expect(text).toContain("Last API request");
    expect(text).toContain("Input (incl. cache)");
    expect(text).toContain("130");
    expect(text).toContain("Output");
    expect(text).toContain("Completed 03:04:05");
    expect(text).toContain("Session cumulative, separate from current context");
    expect(text).toContain("1.84M tokens");
    expect(text).toContain("$2.84 estimated cost");
    expect(text).not.toContain("Available");
  });

  it("shows unknown instead of zero for missing compacted context and hides the bar", () => {
    const state = fullState({
      context: { usage: { tokens: null, contextWindow: 128_000, percent: null }, sampledAt: 5000 },
    });
    const { body } = makeViz({ state });
    document.getElementById("usage").click();
    const text = body().textContent;
    expect(text).toContain("Current context estimate unavailable");
    expect(text).toContain("Unknown");
    expect(text).not.toContain("0 /");
    expect(body().querySelector(".context-capacity-fill")).toBeNull();
  });

  it("marks partial categories and omits the ratio bar when no classified text is measurable", () => {
    const partial = fullState({
      projection: {
        ...fullState().projection,
        system: { status: "partial", chars: 10, tokens: 3 },
        tools: { status: "unknown", chars: null, tokens: null, activeCount: 2, missingCount: 1 },
        history: { status: "ok", chars: 0, tokens: 0, partial: false, uncovered: {} },
      },
    });
    const first = makeViz({ state: partial });
    document.getElementById("usage").click();
    expect(first.body().textContent).toContain("Known text only");
    expect(first.body().textContent).toContain("Unknown");
    expect(first.body().querySelectorAll(".composition-bar-segment")).toHaveLength(1);

    const none = fullState({
      projection: {
        ...fullState().projection,
        system: { status: "unknown", chars: null, tokens: null },
        tools: { status: "unknown", chars: null, tokens: null, activeCount: 1, missingCount: 1 },
        history: { status: "unknown", chars: null, tokens: null, partial: false, uncovered: {} },
      },
    });
    document.body.innerHTML = `<button id="usage"></button><div id="viz" class="hidden"><div id="context-viz-body"></div><button id="context-viz-compact">Compact</button></div>`;
    const second = makeViz({ state: none });
    document.getElementById("usage").click();
    expect(second.body().querySelectorAll(".composition-bar-segment")).toHaveLength(0);
  });

  it("shows unknown for missing session totals and unavailable projections", () => {
    const state = fullState({
      totals: { tokens: null, totalTokens: null, cost: null, sampledAt: null },
      projection: null,
      projectionError: "timeout",
    });
    const { body } = makeViz({ state });
    document.getElementById("usage").click();
    const text = body().textContent;
    expect(text).toContain("Composition unavailable");
    expect(text).not.toContain("$0.00");
    expect(text.match(/Unknown/g)?.length).toBeGreaterThan(1);
  });

  it("shows the snapshot sampling time alongside a retained context snapshot", () => {
    const sampledAt = new Date(2026, 0, 2, 3, 4, 5).getTime();
    const state = fullState({
      context: {
        usage: { tokens: 51_400, contextWindow: 80_000, percent: 64.3 },
        sampledAt,
      },
      contextSampledAt: sampledAt,
    });
    const { body } = makeViz({ state });
    document.getElementById("usage").click();
    expect(body().textContent).toContain("Snapshot sampled 03:04:05");
  });

  it("marks a model-mismatched last request unknown without showing its numbers", () => {
    const state = fullState({
      projection: { ...fullState().projection, lastRequest: { status: "model_mismatch" } },
    });
    const { body } = makeViz({ state });
    document.getElementById("usage").click();
    const text = body().textContent;
    expect(text).toContain("Last API request");
    expect(text).not.toContain("Input (incl. cache)");
  });
});

describe("context popover layout and classification colors", () => {
  const stylesheet = readFileSync(resolve("public/style.css"), "utf8");
  function ruleBody(selector) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = stylesheet.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
    return match?.[1] ?? "";
  }

  it("leaves scrollbar room on the scrolling body", () => {
    const body = ruleBody(".context-viz-body");
    expect(body).toContain("overflow-y: auto");
    expect(body).toContain("padding-right: var(--space-3)");
    expect(body).not.toContain("padding-right: var(--space-0-5)");
  });

  it("reuses the task-analysis theme colors for bar segments and legend dots", () => {
    const colors = [
      [".segment-system", "var(--thinking-accent-text)"],
      [".segment-tools", "var(--tool-accent-text)"],
      [".segment-history", "var(--warning)"],
      [".context-legend-dot.segment-system", "var(--thinking-accent-text)"],
      [".context-legend-dot.segment-tools", "var(--tool-accent-text)"],
      [".context-legend-dot.segment-history", "var(--warning)"],
    ];
    for (const [selector, color] of colors) {
      expect(ruleBody(selector), selector).toContain(`background: ${color};`);
    }
    expect(ruleBody(".estimate-badge")).toBe("");
    const qualifier = ruleBody(".composition-estimate");
    expect(qualifier).toContain("color: var(--text-dim)");
    expect(qualifier).toContain("font-weight: 400");
    expect(qualifier).not.toMatch(/border|background|padding/);
  });
});
