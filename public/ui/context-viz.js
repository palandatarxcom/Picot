// ABOUTME: Renders the composer Context popover from committed Pi session insights.
// ABOUTME: Keeps missing values unknown and limits category shares to classified text.

import { t } from "../i18n.js";
import { createIcon } from "../icons.js";
import {
  formatClockTime,
  formatCostEstimate,
  formatEstimateTokens,
  formatTokenCount,
} from "./session-insights.js";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function contextText(usage) {
  const tokens = finiteNonNegative(usage?.tokens);
  const window = finiteNonNegative(usage?.contextWindow);
  if (tokens !== null && window !== null) {
    return `${formatTokenCount(tokens)} / ${formatTokenCount(window)}`;
  }
  if (tokens !== null) return formatTokenCount(tokens);
  if (window !== null) return `${t("context.unknownValue")} / ${formatTokenCount(window)}`;
  return t("context.unknownValue");
}

function appendStatRow(parent, className, label, value) {
  const row = el("div", className);
  row.append(el("dt", "", label), el("dd", "", value));
  parent.append(row);
  return row;
}

function renderContextSection(state) {
  const section = el("section", "context-use");
  const usage = state.context?.usage ?? null;
  const tokens = finiteNonNegative(usage?.tokens);
  const window = finiteNonNegative(usage?.contextWindow);
  const percent = finiteNonNegative(usage?.percent);
  const known = usage !== null && tokens !== null && percent !== null;

  const head = el("div", "context-use-head");
  head.append(
    el("span", "", t("context.currentEstimate")),
    el("strong", "", usage ? contextText(usage) : t("context.unknownValue")),
  );
  section.append(head);

  if (known && window !== null && window > 0) {
    const bar = el("div", "context-capacity");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", `${contextText(usage)} (${Math.round(percent)}%)`);
    const fill = el("div", "context-capacity-fill");
    fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    bar.append(fill);
    section.append(bar);
    section.append(
      el("p", "context-use-note", t("context.windowNote", { pct: Math.round(percent) })),
    );
  } else {
    const unknown = el("div", "context-unknown-state");
    unknown.append(
      el("strong", "", t("context.currentUnknown")),
      el("span", "", t("context.currentUnknownNote")),
    );
    section.append(unknown);
  }
  const sampledTime = formatClockTime(state.contextSampledAt ?? state.context?.sampledAt);
  if (sampledTime) {
    section.append(
      el("p", "context-use-note", t("context.snapshotSampled", { time: sampledTime })),
    );
  }
  return section;
}

function renderComposition(state) {
  const section = el("section", "context-composition");
  const projection = state.projection;
  if (!projection) {
    section.append(
      el(
        "p",
        "composition-note",
        state.loadingProjection ? t("context.loading") : t("context.noComposition"),
      ),
    );
    return section;
  }

  const head = el("div", "composition-head");
  const title = el("span", "composition-title");
  title.append(
    document.createTextNode(t("context.compositionTitle")),
    el("span", "composition-estimate", ` · ${t("context.estimatedBadge")}`),
  );
  head.append(title);
  section.append(head);

  const categories = [
    {
      key: "system",
      label: t("context.categorySystem"),
      category: projection.system,
    },
    {
      key: "tools",
      label: t("context.categoryTools"),
      category: projection.tools,
    },
    {
      key: "history",
      label: t("context.categoryHistory"),
      category: projection.history,
    },
  ].map((entry) => {
    const status = entry.category?.status;
    const tokens = status === "unknown" ? null : finiteNonNegative(entry.category?.tokens);
    return {
      ...entry,
      tokens,
      status,
      partial: status === "partial" || entry.category?.partial === true,
      text: formatEstimateTokens(entry.category),
    };
  });
  const measurable = categories.filter((category) => category.tokens !== null);
  const subtotal = measurable.reduce((sum, category) => sum + category.tokens, 0);

  section.append(
    el(
      "p",
      "composition-subtotal",
      t("context.classifiedSubtotal", { value: formatTokenCount(subtotal) }),
    ),
  );

  if (subtotal > 0) {
    const bar = el("div", "composition-bar");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", t("context.compositionTitle"));
    for (const category of measurable) {
      if (category.tokens <= 0) continue;
      const segment = el("span", `composition-bar-segment segment-${category.key}`);
      segment.style.width = `${(category.tokens / subtotal) * 100}%`;
      bar.append(segment);
    }
    section.append(bar);
  }

  const legend = el("div", "context-legend");
  for (const category of categories) {
    const row = el("div", "context-legend-item");
    const left = el("span", "context-legend-left");
    const dot = el("span", `context-legend-dot segment-${category.key}`);
    left.append(dot, document.createTextNode(category.label));
    if (category.partial) {
      left.append(el("span", "context-partial-marker", ` · ${t("context.knownTextOnly")}`));
    }
    const value =
      category.tokens !== null
        ? subtotal > 0
          ? `${category.text ?? "0"} · ${Math.round((category.tokens / subtotal) * 100)}%`
          : (category.text ?? "0")
        : t("context.categoryUnknown");
    row.append(left, el("span", "context-legend-value", value));
    legend.append(row);
  }
  section.append(legend);
  section.append(el("p", "composition-note", t("context.sharesNote")));
  section.append(el("p", "context-method-note", t("context.methodNote")));
  return section;
}

function renderUnknownSources(state) {
  const wrapper = el("div", "context-unknown");
  const projection = state.projection;
  let imagesValue = t("context.unknownValue");
  if (projection?.images?.status === "ok") {
    const count = finiteNonNegative(projection.images.count);
    if (count !== null) imagesValue = t("context.imagesValue", { count });
  }
  const rows = [
    [t("context.unknownRowImages"), imagesValue],
    [
      t("context.unknownRowTextAttachments"),
      projection ? t("context.textAttachmentsValue") : t("context.unknownValue"),
    ],
    [
      t("context.unknownRowReasoning"),
      projection ? t("context.reasoningValue") : t("context.unknownValue"),
    ],
    [t("context.unknownRowProvider"), t("context.unknownValue")],
  ];
  for (const [label, value] of rows) {
    const row = el("div", "unknown-row");
    row.append(el("span", "", label), el("strong", "", value));
    wrapper.append(row);
  }
  return wrapper;
}

function renderLastRequest(state) {
  const section = el("section", "context-last-request");
  section.append(el("h3", "context-section-title", t("context.lastRequestTitle")));
  const last = state.projection?.lastRequest;
  if (last?.status === "ok") {
    const list = el("dl", "context-facts");
    appendStatRow(
      list,
      "context-fact",
      t("context.lastRequestInput"),
      formatTokenCount(last.input) ?? "—",
    );
    appendStatRow(
      list,
      "context-fact",
      t("context.lastRequestOutput"),
      formatTokenCount(last.output) ?? "—",
    );
    appendStatRow(
      list,
      "context-fact",
      t("context.lastRequestCacheRead"),
      formatTokenCount(last.cacheRead) ?? "—",
    );
    appendStatRow(
      list,
      "context-fact",
      t("context.lastRequestCacheWrite"),
      formatTokenCount(last.cacheWrite) ?? "—",
    );
    section.append(list);
    const time = formatClockTime(last.completedAt);
    section.append(
      el(
        "p",
        "context-use-note",
        time
          ? t("context.lastRequestCompleted", { time })
          : t("context.lastRequestCompletedUnknown"),
      ),
    );
  } else {
    section.append(el("p", "context-use-note", t("context.lastRequestUnknown")));
  }
  return section;
}

function renderSessionTotals(state) {
  const section = el("section", "context-session-total");
  section.append(el("h3", "context-section-title", t("context.sessionTotalsTitle")));
  const totals = state.totals;
  const totalTokens = finiteNonNegative(totals?.totalTokens);
  const cost = finiteNonNegative(totals?.cost);
  const tokensText =
    totalTokens !== null ? `${formatTokenCount(totalTokens)} tokens` : t("context.unknownValue");
  const costText =
    cost !== null ? `${formatCostEstimate(cost)} estimated cost` : t("context.unknownValue");
  const rows = el("div", "context-session-rows");
  const tokenRow = el("div", "context-session-row");
  tokenRow.append(el("span", "", t("context.sessionTokens")), el("strong", "", tokensText));
  const costRow = el("div", "context-session-row");
  costRow.append(el("span", "", t("context.sessionCost")), el("strong", "", costText));
  rows.append(tokenRow, costRow);
  section.append(rows);
  section.append(el("p", "context-use-note", t("context.sessionTotalsNote")));
  return section;
}

export function setupContextViz({
  tokenUsageEl,
  contextViz,
  getState = () => ({}),
  requestRefresh = () => {},
  requestCompact = () => false,
  getCompactState = () => "idle",
}) {
  const body =
    contextViz.querySelector("#context-viz-body") ??
    contextViz.insertBefore(el("div", "context-viz-body"), contextViz.firstChild);
  if (!body.id) body.id = "context-viz-body";
  const compactBtn =
    contextViz.querySelector("#context-viz-compact") ??
    document.getElementById("context-viz-compact");

  function render() {
    const state = getState() ?? {};
    body.replaceChildren(
      renderContextSection(state),
      renderComposition(state),
      renderUnknownSources(state),
      renderLastRequest(state),
      renderSessionTotals(state),
    );
  }

  function sync() {
    render();
    if (!compactBtn) return;
    const busy = getCompactState() !== "idle";
    compactBtn.disabled = busy;
    const compactIcon = createIcon("text-collapse", { size: 14 });
    const compactLabel = document.createTextNode(busy ? t("status.compacting") : t("misc.compact"));
    compactBtn.replaceChildren();
    if (compactIcon) compactBtn.append(compactIcon, compactLabel);
    else compactBtn.appendChild(compactLabel);
    compactBtn.setAttribute("aria-busy", String(busy));
  }

  if (contextViz.parentElement && contextViz.parentElement !== document.body) {
    document.body.appendChild(contextViz);
  }

  function positionAndShow() {
    const rect = tokenUsageEl.getBoundingClientRect();
    contextViz.style.position = "fixed";
    contextViz.classList.remove("hidden");
    const width = contextViz.offsetWidth;
    const centered = rect.left + rect.width / 2 - width / 2;
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    contextViz.style.left = `${Math.min(Math.max(8, centered), maxLeft)}px`;
    contextViz.style.right = "auto";
    const height = contextViz.offsetHeight;
    if (rect.bottom + 8 + height > window.innerHeight) {
      contextViz.style.top = "auto";
      contextViz.style.bottom = `${window.innerHeight - rect.top + 8}px`;
    } else {
      contextViz.style.bottom = "auto";
      contextViz.style.top = `${rect.bottom + 8}px`;
    }
  }

  tokenUsageEl.addEventListener("click", (e) => {
    e.stopPropagation();
    const isHidden = contextViz.classList.contains("hidden");
    if (isHidden) {
      requestRefresh();
      sync();
      positionAndShow();
    } else {
      contextViz.classList.add("hidden");
    }
  });

  document.addEventListener("click", (e) => {
    if (!contextViz.contains(e.target) && e.target !== tokenUsageEl) {
      contextViz.classList.add("hidden");
    }
  });

  if (compactBtn) {
    compactBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (getCompactState() === "idle") requestCompact();
      sync();
    });
  }

  const api = {
    sync,
    invalidateUsage() {
      contextViz.classList.add("hidden");
      body.replaceChildren();
    },
  };
  _updateFn = sync;
  sync();
  return api;
}

let _updateFn = null;

export function repaintContextViz() {
  _updateFn?.();
}
