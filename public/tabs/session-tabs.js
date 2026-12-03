// ABOUTME: Pure open/activate/close rules for one workspace's session tab set.

export function emptyTabState() {
  return { tabs: [], activeSessionId: null };
}

function tabEntry(source) {
  const sessionId = typeof source?.sessionId === "string" ? source.sessionId : "";
  if (!sessionId) return null;
  const sessionFile = typeof source?.sessionFile === "string" ? source.sessionFile : "";
  // `title` is a DISPLAY CACHE of the name the session file carries (Dr. Lin
  // 2026-12-02): entry no longer lists history, so the record supplies labels.
  // It never decides a rename.
  const title = typeof source?.title === "string" ? source.title.trim() : "";
  return {
    sessionId,
    ...(sessionFile ? { sessionFile } : {}),
    ...(title ? { title } : {}),
  };
}

export function normalizeTabState(source) {
  const seen = new Set();
  const byFile = new Map();
  const tabs = [];
  const activeSource = typeof source?.activeSessionId === "string" ? source.activeSessionId : null;
  let active = activeSource;
  for (const entry of Array.isArray(source?.tabs) ? source.tabs : []) {
    const tab = tabEntry(entry);
    if (!tab || seen.has(tab.sessionId)) continue;
    // One session file is one tab; the active id follows the kept record when
    // the dropped duplicate was the active one.
    if (tab.sessionFile && byFile.has(tab.sessionFile)) {
      if (activeSource === tab.sessionId) active = byFile.get(tab.sessionFile);
      continue;
    }
    seen.add(tab.sessionId);
    if (tab.sessionFile) byFile.set(tab.sessionFile, tab.sessionId);
    tabs.push(tab);
  }
  return { tabs, activeSessionId: active && seen.has(active) ? active : null };
}

export function findTab(state, sessionId) {
  return state?.tabs?.find((tab) => tab.sessionId === sessionId) ?? null;
}

/**
 * Open = append when new, activate when already open. A tab already open under
 * another id for the same file is the same session: it keeps its record and
 * gains the title it was picked with.
 */
export function openTab(state, tab) {
  const entry = tabEntry(tab);
  const current = normalizeTabState(state);
  if (!entry) return current;
  const existing =
    findTab(current, entry.sessionId) ??
    (entry.sessionFile
      ? current.tabs.find((item) => item.sessionFile === entry.sessionFile)
      : null);
  if (existing) {
    return {
      tabs: current.tabs.map((item) =>
        item.sessionId === existing.sessionId
          ? {
              ...existing,
              ...(entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
              ...(entry.title ? { title: entry.title } : {}),
            }
          : item,
      ),
      activeSessionId: existing.sessionId,
    };
  }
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
