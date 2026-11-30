// ABOUTME: Pure open/activate/close rules for one workspace's session tab set.

export function emptyTabState() {
  return { tabs: [], activeSessionId: null };
}

function tabEntry(source) {
  const sessionId = typeof source?.sessionId === "string" ? source.sessionId : "";
  if (!sessionId) return null;
  const sessionFile = typeof source?.sessionFile === "string" ? source.sessionFile : "";
  return sessionFile ? { sessionId, sessionFile } : { sessionId };
}

/** De-duplicate by session id; the active id must name a tab that exists. */
export function normalizeTabState(source) {
  const seen = new Set();
  const tabs = [];
  for (const entry of Array.isArray(source?.tabs) ? source.tabs : []) {
    const tab = tabEntry(entry);
    if (!tab || seen.has(tab.sessionId)) continue;
    seen.add(tab.sessionId);
    tabs.push(tab);
  }
  const active = typeof source?.activeSessionId === "string" ? source.activeSessionId : null;
  return { tabs, activeSessionId: active && seen.has(active) ? active : null };
}

export function findTab(state, sessionId) {
  return state?.tabs?.find((tab) => tab.sessionId === sessionId) ?? null;
}

/** Open = append when new, activate when already open. Never duplicates. */
export function openTab(state, tab) {
  const entry = tabEntry(tab);
  const current = normalizeTabState(state);
  if (!entry) return current;
  const existing = findTab(current, entry.sessionId);
  if (existing) return { ...current, activeSessionId: entry.sessionId };
  return { tabs: [...current.tabs, entry], activeSessionId: entry.sessionId };
}

export function activateTab(state, sessionId) {
  const current = normalizeTabState(state);
  if (!findTab(current, sessionId)) return current;
  return { ...current, activeSessionId: sessionId };
}

/** Closing the active tab selects its right neighbour, else its left one. */
export function closeTab(state, sessionId) {
  const current = normalizeTabState(state);
  const index = current.tabs.findIndex((tab) => tab.sessionId === sessionId);
  if (index === -1) return current;
  const tabs = current.tabs.filter((tab) => tab.sessionId !== sessionId);
  if (current.activeSessionId !== sessionId)
    return { tabs, activeSessionId: current.activeSessionId };
  const neighbour = tabs[index] ?? tabs[index - 1] ?? null;
  return { tabs, activeSessionId: neighbour?.sessionId ?? null };
}

/**
 * A `workspace_sessions` payload is authoritative about absence only when the
 * host resolved every file in the bucket. The host reports `sessionCount` as a
 * number only in that case: an unrecorded bucket, an unreadable directory, or
 * a single file that failed to parse all yield `null` (see
 * `read_workspace_session_bucket`). Anything else must be treated as unknown —
 * a tab may then be kept, never auto-dropped.
 */
export function trustedSessionList(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.sessionCount !== "number") return null;
  if (!Array.isArray(payload.sessions)) return null;
  return payload.sessions;
}

/**
 * Did an activation actually reach the target? The legacy switch entry points
 * return quietly on documented no-ops (focused elsewhere, cancelled by the
 * leave guard, failed adopt), so the caller must verify the routing target
 * instead of assuming the tab switched.
 */
export function activationReached(target, sessionId) {
  if (!target || typeof sessionId !== "string" || !sessionId) return false;
  return target.sessionId === sessionId;
}

/**
 * Status light per tab, from the SAME facts the sidebar uses: a running
 * session is streaming, an unread background session stays unread. Neither
 * depends on which tab is selected, and a restored-but-unstarted tab (no
 * runtime, no file) has no light at all.
 *
 * Dr. Lin 2026-11-30 scheme: a blocking request for the user (yellow) outranks
 * everything, a final failure (red) outranks its own unread marker, and a run
 * in progress (blue) outranks a finished-but-unseen turn (green).
 */
export function tabStatuses(
  tabs,
  { runtimeBySessionId = {}, isUnread = () => false, attentionFor = () => null } = {},
) {
  const statuses = {};
  for (const tab of tabs ?? []) {
    const runtime = runtimeBySessionId[tab.sessionId];
    const attention = tab.sessionFile ? attentionFor(tab.sessionFile) : null;
    if (attention === "waiting") statuses[tab.sessionId] = "waiting";
    else if (attention === "failed") statuses[tab.sessionId] = "failed";
    else if (runtime === "working") statuses[tab.sessionId] = "working";
    else if (tab.sessionFile && isUnread(tab.sessionFile)) statuses[tab.sessionId] = "unread";
    else if (runtime === "idle") statuses[tab.sessionId] = "idle";
  }
  return statuses;
}
