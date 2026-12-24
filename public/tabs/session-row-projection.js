import { sameLocalPath } from "../workspace/path-utils.js";

// ABOUTME: Read-only classic sidebar row projection shared by shell, landing and Focus.
// ABOUTME: Decides the open tint and the six-state light from one snapshot.

/** Highest first: the same priority the task projection uses. */
const STATE_PRECEDENCE = ["waiting", "failed", "working", "unread"];

/** An open record for this history row: by session id first, then by file. */
export function findOpenTab(tabs, session) {
  if (!Array.isArray(tabs) || !session) return null;
  const id = session.id ?? session.sessionId ?? "";
  if (id) {
    const byId = tabs.find((tab) => tab && tab.sessionId === id);
    if (byId) return byId;
  }
  const file = session.filePath || "";
  if (file) {
    return (
      tabs.find(
        (tab) =>
          tab && (sameLocalPath(tab.sessionFile, file) || sameLocalPath(tab.sessionId, file)),
      ) ?? null
    );
  }
  return null;
}

/**
 * One row's state. Unopened rows show only the three attention states (never
 * working / idle / unknown). `unknown` and the grey `idle` light belong to open
 * rows only; idle needs the truly adopted current row with a confirmed idle
 * runtime, so a delayed restore row never fakes it.
 */
export function resolveRowState({
  open = false,
  taskState = null,
  legacyState = null,
  current = false,
  idleConfirmed = false,
} = {}) {
  // Task facts are the authority whenever the projection has them; the
  // sidebar's own attention/unread sets are only the no-facts fallback, so
  // classic cannot disagree with the tab lights.
  const state = taskState ?? legacyState;
  const concrete = STATE_PRECEDENCE.includes(state) ? state : null;
  if (!open) return concrete && concrete !== "working" ? concrete : null;
  if (concrete) return concrete;
  if (state === "unknown") return "unknown";
  if (state === "idle") return current && idleConfirmed ? "idle" : null;
  return null;
}

/**
 * Build the single read-only projection `buildSessionItem` consumes.
 * Callers own the raw inputs: the accepted open set and the task state.
 */
export function projectSessionRow({
  session,
  tabs = [],
  taskState = null,
  legacyState = null,
  current = false,
  idleConfirmed = false,
} = {}) {
  const tab = findOpenTab(tabs, session);
  const open = Boolean(tab);
  const isCurrent = open && Boolean(current);
  return {
    open,
    current: isCurrent,
    state: resolveRowState({ open, taskState, legacyState, current: isCurrent, idleConfirmed }),
  };
}
