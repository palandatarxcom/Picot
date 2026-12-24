// ABOUTME: Normalizes Pi session stats and coordinates on-demand context projections.
// ABOUTME: One active-session controller serves chat, Info totals, and tests with identity guards.
import { localPathKey } from "../workspace/path-utils.js";

export const CONTEXT_PROJECTION_VERSION = 1;
export const CHARS_PER_TOKEN = 4;

const finiteNonNegative = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

const finitePositive = (value) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

function trimNumber(value, digits) {
  return Number(value.toFixed(digits)).toString();
}

export function formatTokenCount(value) {
  const n = finiteNonNegative(value);
  if (n === null) return null;
  if (n >= 1_000_000_000) return `${trimNumber(n / 1_000_000_000, 2)}B`;
  if (n >= 1_000_000) return `${trimNumber(n / 1_000_000, 2)}M`;
  if (n >= 1_000) return `${trimNumber(n / 1_000, 1)}k`;
  return String(Math.round(n));
}

export function formatCostEstimate(cost) {
  const n = finiteNonNegative(cost);
  if (n === null) return null;
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

export function formatClockTime(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatEstimateTokens(category) {
  if (!category || category.status === "unknown") return null;
  const tokens = finiteNonNegative(category.tokens);
  if (tokens === null) return null;
  if (tokens === 0 && typeof category.chars === "number" && category.chars > 0) return "<1";
  return formatTokenCount(tokens);
}

export function normalizeSessionStats(raw, options = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawTokens = raw.tokens && typeof raw.tokens === "object" ? raw.tokens : null;
  let tokens = null;
  if (rawTokens) {
    const input = finiteNonNegative(rawTokens.input);
    const output = finiteNonNegative(rawTokens.output);
    const cacheRead = finiteNonNegative(rawTokens.cacheRead);
    const cacheWrite = finiteNonNegative(rawTokens.cacheWrite);
    const total = finiteNonNegative(rawTokens.total);
    if (
      input !== null &&
      output !== null &&
      cacheRead !== null &&
      cacheWrite !== null &&
      total !== null
    ) {
      tokens = { input, output, cacheRead, cacheWrite, total };
    }
  }
  // Pi initializes cumulative totals at zero; all-zero stats are only provably
  // empty when the session has no recorded messages at all. Otherwise a
  // missing usage report is indistinguishable from a true zero.
  const totalMessages = finiteNonNegative(raw.totalMessages);
  const userMessages = finiteNonNegative(raw.userMessages);
  const assistantMessages = finiteNonNegative(raw.assistantMessages);
  const toolResults = finiteNonNegative(raw.toolResults);
  const provenEmpty =
    totalMessages === 0 && userMessages === 0 && assistantMessages === 0 && toolResults === 0;
  if (tokens && tokens.total === 0 && !provenEmpty) {
    tokens = null;
  }
  const totalTokens = tokens ? tokens.total : null;

  const rawCost = finiteNonNegative(raw.cost);
  // A non-zero usage total with cost 0 means Pi had no usable price — not free.
  const cost = rawCost === null ? null : rawCost === 0 && totalTokens !== 0 ? null : rawCost;

  let contextUsage = null;
  if (raw.contextUsage && typeof raw.contextUsage === "object") {
    contextUsage = {
      tokens: finiteNonNegative(raw.contextUsage.tokens),
      contextWindow: finitePositive(raw.contextUsage.contextWindow),
      percent:
        typeof raw.contextUsage.percent === "number" &&
        Number.isFinite(raw.contextUsage.percent) &&
        raw.contextUsage.percent >= 0
          ? raw.contextUsage.percent
          : null,
    };
  }

  const sessionFile =
    typeof raw.sessionFile === "string" && raw.sessionFile
      ? localPathKey(raw.sessionFile) || null
      : null;
  const sessionId = typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : null;
  const sampledAt =
    typeof options.sampledAt === "number" && Number.isFinite(options.sampledAt)
      ? options.sampledAt
      : typeof raw.sampledAt === "number" && Number.isFinite(raw.sampledAt)
        ? raw.sampledAt
        : null;

  return {
    sessionFile,
    sessionId,
    tokens,
    totalTokens,
    cost,
    contextUsage,
    sampledAt,
    modelKey: options.modelKey ?? null,
  };
}

function modelKeyOf(model) {
  return model && typeof model.provider === "string" && typeof model.id === "string"
    ? `${model.provider}\u0000${model.id}`
    : null;
}

function normalizeProjectionSnapshot(raw, identity, version) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.version !== CONTEXT_PROJECTION_VERSION) return null;
  if (raw.charsPerToken !== CHARS_PER_TOKEN) return null;
  const rawModel = raw.model && typeof raw.model === "object" ? raw.model : null;
  const projectionModel =
    rawModel && typeof rawModel.provider === "string" && typeof rawModel.id === "string"
      ? { provider: rawModel.provider, id: rawModel.id }
      : null;
  const projectionModelKey = modelKeyOf(projectionModel);
  if (identity.modelKey !== null && projectionModelKey !== identity.modelKey) return null;
  const sessionFile =
    typeof raw.sessionFile === "string" && raw.sessionFile
      ? localPathKey(raw.sessionFile) || null
      : null;
  if (identity.sessionFile === null || sessionFile !== identity.sessionFile) return null;
  if (typeof raw.capturedAt !== "number" || !Number.isFinite(raw.capturedAt)) return null;
  if (!raw.system || typeof raw.system !== "object") return null;
  if (!raw.tools || typeof raw.tools !== "object") return null;
  if (!raw.history || typeof raw.history !== "object") return null;
  if (typeof raw.revision !== "string" || !raw.revision) return null;
  return {
    data: raw,
    identityKey: identity.key,
    modelKey: projectionModelKey ?? identity.modelKey,
    leafId: typeof raw.leafId === "string" ? raw.leafId : null,
    revision: raw.revision,
    sampledAt: raw.capturedAt,
    version,
  };
}

export function createSessionInsights({
  requestStats,
  requestProjection,
  getIdentity,
  isChatOpen = () => false,
  isInfoVisible = () => false,
  onChange = () => {},
  now = () => Date.now(),
}) {
  let version = 0;
  let state = {
    stats: null,
    projection: null,
    statsError: null,
    projectionError: null,
  };
  // One in-flight read per target/identity. A newer refresh requested while a
  // read is in flight marks it pending; the loop then rereads only the latest
  // version after the current request settles.
  const inflightStats = new Map();
  const inflightProjection = new Map();

  function readIdentity() {
    const raw = getIdentity?.() ?? null;
    const target = raw?.target;
    if (!target?.workspaceId || !target?.sessionId) return null;
    const normalizedTarget = {
      workspaceId: target.workspaceId,
      sessionId: target.sessionId,
      instanceId: target.instanceId ?? "",
    };
    const sessionFile =
      typeof raw.sessionFile === "string" && raw.sessionFile
        ? localPathKey(raw.sessionFile) || null
        : null;
    const model =
      raw.model &&
      typeof raw.model.provider === "string" &&
      raw.model.provider &&
      typeof raw.model.id === "string" &&
      raw.model.id
        ? { provider: raw.model.provider, id: raw.model.id }
        : null;
    return {
      target: normalizedTarget,
      sessionFile,
      model,
      modelKey: modelKeyOf(model),
      key: JSON.stringify([
        normalizedTarget.workspaceId,
        normalizedTarget.sessionId,
        normalizedTarget.instanceId,
        sessionFile,
      ]),
    };
  }

  function enqueueRefresh(kind) {
    const inflight = kind === "stats" ? inflightStats : inflightProjection;
    const identity = readIdentity();
    if (!identity) return Promise.resolve();
    const existing = inflight.get(identity.key);
    if (existing) {
      if (existing.version !== version || existing.modelKey !== (identity.modelKey ?? null)) {
        existing.pending = true;
      }
      return existing.promise;
    }
    const entry = {
      key: identity.key,
      version,
      modelKey: identity.modelKey ?? null,
      pending: false,
      promise: null,
    };
    inflight.set(identity.key, entry);
    if (kind === "stats") state.statsError = null;
    else state.projectionError = null;
    onChange();
    entry.promise = (async () => {
      try {
        while (true) {
          const currentIdentity = readIdentity();
          if (!currentIdentity || currentIdentity.key !== entry.key) break;
          entry.pending = false;
          const capturedVersion = version;
          const capturedModelKey = currentIdentity.modelKey ?? null;
          entry.version = capturedVersion;
          entry.modelKey = capturedModelKey;
          let outcome;
          try {
            const raw =
              kind === "stats"
                ? await requestStats({
                    target: { ...currentIdentity.target },
                    identity: currentIdentity,
                  })
                : await requestProjection({
                    target: { ...currentIdentity.target },
                    identity: currentIdentity,
                  });
            outcome = { ok: true, raw };
          } catch (error) {
            outcome = { ok: false, error };
          }
          const latestIdentity = readIdentity();
          const stillCurrent =
            latestIdentity &&
            latestIdentity.key === entry.key &&
            version === capturedVersion &&
            (latestIdentity.modelKey ?? null) === capturedModelKey;
          if (stillCurrent) {
            if (kind === "stats") {
              if (outcome.ok) {
                const normalized = normalizeSessionStats(outcome.raw, {
                  sampledAt: now(),
                  modelKey: latestIdentity.modelKey,
                });
                if (
                  !normalized ||
                  latestIdentity.sessionFile === null ||
                  (normalized.sessionFile ?? null) !== latestIdentity.sessionFile
                ) {
                  // identity not yet proven; keep previous snapshot (if any)
                } else {
                  state.stats = {
                    ...normalized,
                    identityKey: latestIdentity.key,
                    modelKey: latestIdentity.modelKey,
                    sampledAt: normalized.sampledAt ?? now(),
                    version: capturedVersion,
                  };
                  state.statsError = null;
                }
              } else {
                state.stats = null;
                state.statsError = String(
                  outcome.error?.message ?? outcome.error ?? "session stats unavailable",
                );
              }
            } else if (outcome.ok) {
              const snapshot = normalizeProjectionSnapshot(
                outcome.raw,
                latestIdentity,
                capturedVersion,
              );
              if (snapshot) {
                state.projection = snapshot;
                state.projectionError = null;
              }
            } else {
              state.projection = null;
              state.projectionError = String(
                outcome.error?.message ?? outcome.error ?? "context projection unavailable",
              );
            }
          }
          if (!entry.pending) break;
          // Re-check the relevant entry before spending a queued reread:
          // projection belongs to the chat popover; stats are still needed by
          // either the chat popover or the visible Info panel.
          const stillNeeded =
            kind === "projection" ? isChatOpen() : isChatOpen() || isInfoVisible();
          if (!stillNeeded) break;
        }
      } finally {
        if (inflight.get(entry.key) === entry) inflight.delete(entry.key);
        onChange();
      }
    })();
    return entry.promise;
  }

  function refreshStats() {
    return enqueueRefresh("stats");
  }

  function refreshProjection() {
    return enqueueRefresh("projection");
  }

  function invalidateContext() {
    version += 1;
    state.stats = state.stats ? { ...state.stats, contextUsage: null } : null;
    state.projection = null;
    state.projectionError = null;
    onChange();
  }

  function committedChange() {
    version += 1;
    state.projection = null;
    state.projectionError = null;
    state.statsError = null;
    onChange();
  }

  function reset() {
    version += 1;
    state = {
      stats: null,
      projection: null,
      statsError: null,
      projectionError: null,
    };
    onChange();
  }

  function handleSessionReset() {
    const identity = readIdentity();
    const seenKey = state.stats?.identityKey ?? state.projection?.identityKey ?? null;
    if (!identity || (seenKey && seenKey !== identity.key)) {
      reset();
    } else {
      version += 1;
      state.stats = state.stats ? { ...state.stats, contextUsage: null } : null;
      state.projection = null;
      state.projectionError = null;
      onChange();
    }
    void refreshForVisible();
  }

  function refreshChat() {
    return Promise.all([refreshStats(), refreshProjection()]).then(() => undefined);
  }

  function refreshForVisible() {
    const tasks = [];
    if (isInfoVisible() || isChatOpen()) tasks.push(refreshStats());
    if (isChatOpen()) tasks.push(refreshProjection());
    return Promise.all(tasks).then(() => undefined);
  }

  function getState() {
    const identity = readIdentity();
    const stats =
      state.stats && identity && state.stats.identityKey === identity.key ? state.stats : null;
    const modelMatches =
      stats &&
      (identity.modelKey === null ||
        stats.modelKey === null ||
        stats.modelKey === identity.modelKey);
    const contextUsage = stats && modelMatches ? stats.contextUsage : null;
    const context = contextUsage ? { usage: contextUsage, sampledAt: stats.sampledAt } : null;
    const projection =
      state.projection &&
      identity &&
      state.projection.identityKey === identity.key &&
      (identity.modelKey === null ||
        state.projection.modelKey === null ||
        state.projection.modelKey === identity.modelKey)
        ? state.projection
        : null;
    return {
      totals: stats
        ? {
            sessionFile: stats.sessionFile,
            tokens: stats.tokens,
            totalTokens: stats.totalTokens,
            cost: stats.cost,
            sampledAt: stats.sampledAt,
          }
        : null,
      context,
      contextSampledAt: context ? stats.sampledAt : null,
      projection: projection ? projection.data : null,
      projectionSnapshot: projection,
      projectionSampledAt: projection ? projection.sampledAt : null,
      loadingStats: Boolean(identity && inflightStats.has(identity.key)),
      loadingProjection: Boolean(identity && inflightProjection.has(identity.key)),
      statsError: state.statsError,
      projectionError: state.projectionError,
    };
  }

  return {
    getState,
    refreshStats,
    refreshProjection,
    refreshChat,
    refreshForVisible,
    invalidateContext,
    committedChange,
    handleSessionReset,
    reset,
  };
}
