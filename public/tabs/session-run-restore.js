// ABOUTME: Decides what a relaunch may say about a session's last run.
// ABOUTME: Evidence-based only: no record or lost write means unknown, never "interrupted".

export const RESTORE_NOTICE = Object.freeze({
  NONE: "none",
  RECONNECTED: "reconnected",
  INTERRUPTED: "interrupted",
  UNKNOWN: "unknown",
});

const EVIDENCE_STATES = new Set(["working", "settled", "stopped", "crashed"]);

/**
 * @param {{
 *   observation: {state?: string, reason?: string, instanceId?: string}|null,
 *   degraded?: boolean,
 *   liveInstances?: Array<{sessionId?: string, instanceId?: string}>,
 * }} input
 * @returns {{kind: string, reason?: string}}
 */
export function restoreNotice({ observation = null, degraded = false, liveInstances = [] } = {}) {
  // A lost observation write means the stored record may be stale: say unknown
  // instead of turning a stale `working` into a confident interruption claim.
  if (degraded) return { kind: RESTORE_NOTICE.UNKNOWN, reason: "observation-lost" };

  const state = typeof observation?.state === "string" ? observation.state : "";
  if (!EVIDENCE_STATES.has(state)) {
    // No record at all, or a record this build cannot interpret.
    return {
      kind: RESTORE_NOTICE.UNKNOWN,
      reason: observation ? "unreadable-record" : "no-record",
    };
  }

  // Only the SAME instance still running proves a reconnect. A different
  // instance for the same session is a replacement runtime: it says nothing
  // about whether the previous run finished, so the recorded evidence decides.
  const live = Array.isArray(liveInstances)
    ? liveInstances.some(
        (instance) =>
          instance?.sessionId === observation?.sessionId &&
          (!observation?.instanceId || instance?.instanceId === observation.instanceId),
      )
    : false;
  if (live) return { kind: RESTORE_NOTICE.RECONNECTED, reason: state };

  if (state === "settled") return { kind: RESTORE_NOTICE.NONE, reason: state };
  if (state === "stopped" && observation?.reason !== "explicit-stop-working") {
    // The user stopped an idle session: that is a normal end, not an
    // interruption. Only a stop observed WHILE working can have cut a task.
    return { kind: RESTORE_NOTICE.NONE, reason: "stopped-idle" };
  }
  return { kind: RESTORE_NOTICE.INTERRUPTED, reason: observation?.reason || state };
}
