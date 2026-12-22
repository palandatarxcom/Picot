// ABOUTME: Renders Daemon runtime master-detail with stable runtime selection.
// ABOUTME: Reads JSONL session names per workspace, rejecting stale or hidden-page results.

import {
  formatClockTime,
  formatCostEstimate,
  formatTokenCount,
  normalizeSessionStats,
} from "../ui/session-insights.js";
import { displayNativePath, normalizeLocalPath } from "../workspace/path-utils.js";

export const runtimeKey = (agent) =>
  JSON.stringify([agent?.workspaceId, agent?.sessionId, agent?.instanceId]);

/**
 * A workspace heading has to stay recognisable inside one narrow column, so a
 * deep absolute path keeps its last two segments and ellipsises the rest. The
 * full path stays available as the heading's tooltip.
 * The registry's canonical roots are Rust `canonicalize` output — Windows
 * verbatim `\\?\E:\...` — so the label normalizes first and renders in the
 * platform's native separators.
 */
export function workspaceLabel(path, { platform } = {}) {
  const normalized = normalizeLocalPath(typeof path === "string" ? path.trim() : "");
  if (!normalized) return "";
  const segments = normalized.split("/").filter(Boolean);
  if (!normalized.startsWith("/") || segments.length <= 2) {
    return displayNativePath(normalized, { platform });
  }
  return `…/${displayNativePath(segments.slice(-2).join("/"), { platform })}`;
}

export function setupDaemonRuntimes({
  root,
  t,
  stateLabel,
  onStop,
  onSelect,
  loadWorkspaceSessions,
  loadRuntimeInsights,
}) {
  const groups = root.getElementById("daemon-agents");
  const empty = root.getElementById("daemon-agents-empty");
  const content = root.getElementById("daemon-runtime-content");
  const detailEmpty = root.getElementById("daemon-runtime-empty");
  const stop = root.getElementById("btn-daemon-agent-stop");
  const field = (name) => root.getElementById(`daemon-detail-${name}`);
  let agents = [];
  let selected = null;
  const names = new Map();
  const generations = new Map();
  const pending = new Map();
  const nameNodes = new Map();
  let lastStoppingId = null;
  let insight = { key: null, status: "idle", data: null, error: null };
  let insightGeneration = 0;

  const current = () => agents.find((agent) => runtimeKey(agent) === selected);
  const shortId = (agent) => String(agent.sessionId ?? "—").slice(0, 8);
  const nameFor = (agent) => {
    const result = names.get(agent.workspaceId);
    const name = result?.sessions?.find((session) => session.id === agent.sessionId)?.name;
    return typeof name === "string" ? name.trim() : "";
  };
  const nameText = (agent) => {
    const result = names.get(agent.workspaceId);
    if (!result) return t("settings.daemon.sessionNameLoading");
    if (result.failed) return t("settings.daemon.sessionNameUnavailable");
    return nameFor(agent) || "—";
  };

  function renderNames() {
    for (const agent of agents) {
      const node = nameNodes.get(runtimeKey(agent));
      if (node) node.textContent = nameFor(agent) || shortId(agent);
    }
    const agent = current();
    if (agent) field("session-name").textContent = nameText(agent);
  }

  const finiteNonNegative = (value) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const finitePositive = (value) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

  function contextValue(usage) {
    const unknown = t("settings.daemon.unknown");
    const tokens = finiteNonNegative(usage?.tokens);
    const window = finitePositive(usage?.contextWindow);
    if (tokens !== null && window !== null) {
      return `${formatTokenCount(tokens)} / ${formatTokenCount(window)}`;
    }
    if (tokens !== null) return formatTokenCount(tokens);
    if (window !== null) return `${unknown} / ${formatTokenCount(window)}`;
    return unknown;
  }

  function renderInsight() {
    const unknown = t("settings.daemon.unknown");
    const loading = t("settings.daemon.loadingInsights");
    const active = insight.key === selected ? insight : { status: "idle", data: null, error: null };
    const data = active.status === "ready" ? active.data : null;
    const isLoading = active.status === "loading";
    const loadingOrUnknown = isLoading ? loading : unknown;
    const contextEl = field("context");
    if (contextEl) {
      contextEl.textContent = isLoading
        ? loading
        : active.status === "ready" && data?.contextUsage
          ? contextValue(data.contextUsage)
          : unknown;
    }
    const sampledEl = field("context-sampled");
    if (sampledEl) {
      sampledEl.textContent = isLoading
        ? loading
        : data?.sampledAt != null
          ? (formatClockTime(data.sampledAt) ?? unknown)
          : unknown;
    }
    const tokensEl = field("session-tokens");
    if (tokensEl) {
      tokensEl.textContent =
        !isLoading && data?.totalTokens != null
          ? (formatTokenCount(data.totalTokens) ?? unknown)
          : loadingOrUnknown;
    }
    const costEl = field("session-cost");
    if (costEl) {
      costEl.textContent =
        !isLoading && data?.cost != null
          ? (formatCostEstimate(data.cost) ?? unknown)
          : loadingOrUnknown;
    }
    const noteEl = field("insights-note");
    if (noteEl) {
      const usage = data?.contextUsage;
      const hasContext =
        Boolean(usage) &&
        finiteNonNegative(usage.tokens) !== null &&
        finitePositive(usage.contextWindow) !== null &&
        finiteNonNegative(usage.percent) !== null;
      noteEl.textContent = isLoading
        ? loading
        : active.status === "error"
          ? t("settings.daemon.insightsUnavailable", { reason: active.error })
          : active.status === "ready" && !hasContext
            ? t("settings.daemon.contextUnavailable")
            : t("settings.daemon.insightsNote");
    }
  }

  function normalizeRuntimeInsights(payload, agent) {
    if (!payload || typeof payload !== "object") return null;
    if (
      payload.workspaceId !== agent.workspaceId ||
      payload.sessionId !== agent.sessionId ||
      payload.instanceId !== agent.instanceId
    ) {
      return null;
    }
    return normalizeSessionStats(payload, { sampledAt: payload.sampledAt });
  }

  function ensureInsights() {
    const agent = current();
    if (!agent) {
      if (insight.key !== null) {
        insightGeneration += 1;
        insight = { key: null, status: "idle", data: null, error: null };
      }
      return;
    }
    const key = runtimeKey(agent);
    if (insight.key === key && insight.status !== "idle") return;
    if (typeof loadRuntimeInsights !== "function") return;
    const generation = ++insightGeneration;
    insight = { key, status: "loading", data: null, error: null };
    renderDetail();
    Promise.resolve()
      .then(() => loadRuntimeInsights(agent))
      .then((payload) => {
        if (generation !== insightGeneration || selected !== key) return;
        const normalized = normalizeRuntimeInsights(payload, agent);
        if (!normalized) throw new Error("invalid runtime insights payload");
        insight = { key, status: "ready", data: normalized, error: null };
        renderDetail();
      })
      .catch((error) => {
        if (generation !== insightGeneration || selected !== key) return;
        insight = {
          key,
          status: "error",
          data: null,
          error: String(error?.message ?? error ?? "unavailable"),
        };
        renderDetail();
      });
  }

  function renderDetail(stoppingId = lastStoppingId) {
    const agent = current();
    content.hidden = !agent;
    detailEmpty.hidden = !!agent;
    if (!agent) return;
    stop.textContent = t(
      stoppingId !== null && agent.instanceId === stoppingId
        ? "settings.daemon.stoppingAgent"
        : "settings.daemon.stopAgent",
    );
    for (const [key, value] of Object.entries({
      "runtime-id": agent.instanceId,
      "session-name": nameText(agent),
      "session-id": agent.sessionId,
      workspace: agent.workspaceId,
      state: stateLabel(agent.state),
      cwd: displayNativePath(agent.cwd) || null,
    })) {
      field(key).textContent = value ?? "—";
    }
    field("state").dataset.tone = tone(agent.state);
    renderInsight();
  }

  function tone(state) {
    return state === "working" ? "ok" : state === "crashed" ? "error" : "";
  }

  stop.addEventListener("click", () => {
    const agent = current();
    if (agent && !stop.disabled) onStop(agent);
  });

  return {
    render(nextAgents, { busy, stoppingId }) {
      lastStoppingId = stoppingId;
      const focused = root.activeElement?.closest(".daemon-runtime-row");
      const focusedKey = groups.contains(focused) ? focused.dataset.runtimeKey : null;
      agents = nextAgents;
      if (!current()) {
        selected = agents.length ? runtimeKey(agents[0]) : null;
        onSelect();
      }
      nameNodes.clear();
      const workspaces = new Map();
      for (const agent of agents) {
        if (!workspaces.has(agent.workspaceId)) workspaces.set(agent.workspaceId, []);
        workspaces.get(agent.workspaceId).push(agent);
      }
      const nodes = [];
      for (const workspaceAgents of workspaces.values()) {
        const heading = root.createElement("h4");
        heading.className = "pkg-manager-group-header";
        heading.style.whiteSpace = "normal";
        heading.style.overflowWrap = "anywhere";
        const workspace = workspaceAgents[0];
        const fullPath = displayNativePath(workspace.cwd || workspace.workspaceId || "");
        heading.textContent = workspaceLabel(fullPath) || "—";
        heading.title = fullPath;
        nodes.push(heading);
        for (const agent of workspaceAgents) {
          const key = runtimeKey(agent);
          const row = root.createElement("button");
          row.type = "button";
          row.className = "pkg-manager-sidebar-row daemon-runtime-row";
          row.dataset.runtimeKey = key;
          row.classList.toggle("is-selected", key === selected);
          row.setAttribute("aria-pressed", String(key === selected));
          const name = root.createElement("span");
          name.className = "pkg-manager-sidebar-name";
          nameNodes.set(key, name);
          const meta = root.createElement("span");
          meta.className = "pkg-manager-sidebar-meta";
          const id = root.createElement("span");
          id.className = "daemon-runtime-session-id";
          id.textContent = shortId(agent);
          const badge = root.createElement("span");
          badge.className = "pill settings-static-value daemon-agent-state";
          badge.textContent = stateLabel(agent.state);
          badge.dataset.tone = tone(agent.state);
          meta.append(id, badge);
          row.append(name, meta);
          row.addEventListener("click", () => {
            const changed = selected !== key;
            if (changed) onSelect();
            selected = key;
            if (!changed && insight.key === key && insight.status === "error") {
              insightGeneration += 1;
              insight = { key: null, status: "idle", data: null, error: null };
            }
            for (const candidate of groups.querySelectorAll(".daemon-runtime-row")) {
              candidate.classList.toggle("is-selected", candidate === row);
              candidate.setAttribute("aria-pressed", String(candidate === row));
            }
            renderDetail(stoppingId);
            ensureInsights();
          });
          nodes.push(row);
        }
      }
      empty.textContent = t("settings.daemon.agentsEmpty");
      empty.hidden = agents.length > 0;
      groups.replaceChildren(...nodes, empty);
      if (focusedKey) {
        const target = nameNodes.get(focusedKey) || nameNodes.get(selected);
        target?.parentElement.focus({ preventScroll: true });
      }
      stop.disabled = busy || stoppingId !== null;
      renderDetail(stoppingId);
      renderNames();
      ensureInsights();
    },
    refreshNames() {
      // A malformed agent without a workspaceId must not trigger a whole-registry
      // scan every poll, so it simply has no workspace to look names up in.
      const live = new Set(agents.map((agent) => agent.workspaceId).filter(Boolean));
      // A workspace gone from the current agents invalidates its in-flight scan
      // and cached name; a rejoin bumps to a new generation, so the old scan's
      // late response dies. Ordinary status ticks never get here for a live
      // workspace: a still-relevant scan stays valid across polls.
      for (const workspaceId of new Set([...pending.keys(), ...names.keys()])) {
        if (live.has(workspaceId)) continue;
        generations.set(workspaceId, (generations.get(workspaceId) ?? 0) + 1);
        names.delete(workspaceId);
      }
      renderNames();
      for (const workspaceId of live) {
        // A bucket scan cannot be cancelled. Do not overlap it; retry on the next visible poll.
        if (pending.has(workspaceId)) continue;
        const generation = generations.get(workspaceId) ?? 0;
        const request = Promise.resolve().then(() => loadWorkspaceSessions(workspaceId));
        pending.set(workspaceId, request);
        const apply = (result) => {
          if ((generations.get(workspaceId) ?? 0) !== generation) return;
          names.set(workspaceId, result);
          renderNames();
        };
        void request
          .then(
            (result) => apply({ sessions: Array.isArray(result?.sessions) ? result.sessions : [] }),
            () => apply({ failed: true }),
          )
          .finally(() => pending.delete(workspaceId));
      }
    },
    invalidate() {
      insightGeneration += 1;
      insight = { key: null, status: "idle", data: null, error: null };
      for (const workspaceId of pending.keys()) {
        generations.set(workspaceId, (generations.get(workspaceId) ?? 0) + 1);
      }
    },
  };
}
