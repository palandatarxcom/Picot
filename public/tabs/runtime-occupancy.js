import { sameLocalPath } from "../workspace/path-utils.js";

// ABOUTME: Matches a session against the daemon's authoritative runtime occupancy.
// ABOUTME: Absent-from-list is never "stopped"; a host file claim never authorizes removal.

const stripProjectId = (value) => String(value || "").replace(/^(ws|workspace|history|path):/, "");

/**
 * The occupancy probe the tab controller's close path awaits (B7). The sidebar
 * summary is a display surface and does not carry Closing runtimes, so "absent
 * from the list" never means "gone".
 *
 * @param {object} opts
 * @param {function} opts.canManage exact-stop capability of this shell.
 * @param {function} opts.occupancy `() => Promise<{occupancy: object[]}>`
 *   (the daemon's authoritative live + closing + claimed list).
 */
export function createOccupancyFor({ canManage, occupancy }) {
  return async function occupancyFor({ sessionId, sessionFile, workspaceId } = {}) {
    if (!canManage()) return null;
    try {
      const reply = await occupancy();
      const rows = Array.isArray(reply?.occupancy) ? reply.occupancy : [];
      const wantedProject = stripProjectId(workspaceId);
      const matchesTarget = (row) =>
        (row?.sessionId && row.sessionId === sessionId) ||
        (sessionFile && sameLocalPath(row?.sessionFile, sessionFile));
      // A project-qualified row wins: same-session-id collisions across
      // projects are real, so it must belong to this close's project.
      const projectMatch = rows.find((row) => {
        const rowProject = stripProjectId(row?.workspaceId);
        if (!rowProject) return false;
        if (wantedProject && rowProject !== wantedProject) return false;
        return matchesTarget(row);
      });
      if (projectMatch) {
        return {
          present: true,
          workspaceId: projectMatch.workspaceId ?? null,
          sessionId: projectMatch.sessionId ?? null,
          instanceId: projectMatch.instanceId ?? null,
          closing: projectMatch.closing === true,
        };
      }
      // Host file-claim rows carry no project identity (`workspaceId: null`,
      // closing claims). A matching file claim proves the session is NOT
      // provably absent; it can never authorize a stop, only refuse removal.
      const claimMatch = rows.find(
        (row) =>
          !row?.workspaceId &&
          row?.sessionFile &&
          sessionFile &&
          sameLocalPath(row.sessionFile, sessionFile),
      );
      if (claimMatch) {
        return {
          present: true,
          unknown: true,
          workspaceId: null,
          sessionId: null,
          instanceId: null,
          closing: claimMatch.closing === true,
        };
      }
      return { present: false };
    } catch (error) {
      // A failed probe is not "dormant": report it as unknown.
      console.warn("[tabs] occupancy read failed:", error);
      return null;
    }
  };
}
