// ABOUTME: Coordinates one workspace's session tabs: persistence, activation, close.
// ABOUTME: Close stops the exact runtime and confirms interruption of active work.

import { sessionTitle } from "./open-session-dialog.js";
import { normalizeTabDoc } from "./session-tab-store.js";
import { activateTab, closeTab, findTab, normalizeTabState, openTab } from "./session-tabs.js";

/**
 * Every lifecycle action is injected, so this module owns no spawn/stop logic:
 * - activateSession({sessionId, sessionFile, workspaceId, cwd}) → the existing
 *   prepare → commit → adopt path for that session.
 * - runtimeStateFor(sessionId) → "working" | "idle" | "unknown" | null, read
 *   from the authoritative runtime list at close time.
 * - runtimeTargetFor(sessionId) → {instanceId} | null for the exact stop triple.
 * - stopRuntime({workspaceId, sessionId, instanceId}) → existing exact stop.
 * - listSessions(workspaceId) → session array, or null when unreadable.
 * - notify(message, {tone}) → user-visible message.
 */
export function createSessionTabController({
  store,
  activateSession,
  runtimeStateFor,
  runtimeTargetFor,
  occupancyFor = null,
  stopRuntime,
  confirmStopWorking,
  listSessions,
  filesStatus = null,
  notify,
  onEmptyActive = null,
  canCloseRuntime = () => true,
  getCwd = () => null,
}) {
  let current = null; // { workspaceId, cwd, doc, unavailable:Set<string> }
  let titles = new Map();

  const apply = (next) => {
    if (!current) return;
    current.doc = { ...normalizeTabState(next), revision: current.doc.revision };
  };

  const view = () => ({
    tabs: (current?.doc.tabs ?? []).map((tab) => ({
      sessionId: tab.sessionId,
      sessionFile: tab.sessionFile ?? "",
      title: titles.get(tab.sessionId) ?? "",
      unavailable: current?.unavailable.has(tab.sessionId) ?? false,
    })),
    activeSessionId: current?.doc.activeSessionId ?? null,
  });

  async function persistNow() {
    if (!current) return;
    // The save belongs to one document of one project. Another window can close
    // the project while it is in flight (`forget` drops `current`), and the user
    // can switch projects or sessions: a late reply must not touch whatever is
    // current by then, and must not read a released document.
    const savedWorkspaceId = current.workspaceId;
    const savedDoc = current.doc;
    const saved = await store.saveProject(savedWorkspaceId, savedDoc);
    if (!saved?.ok) {
      if (saved?.reason === "revision_conflict") {
        // Another window moved this set: adopt the stored truth instead of
        // overwriting it, and say so rather than silently dropping the edit.
        // A newer local edit (a queued save) is not superseded by a stale
        // reply, so the adoption only happens for the same document.
        if (!current || current.doc !== savedDoc) return;
        current.doc = normalizeTabDoc(saved.current);
        current.unavailable.clear();
        notify("tabs.notice.revisionConflict", { tone: "warning" });
        return;
      }
      if (!current || current.workspaceId !== savedWorkspaceId) return;
      notify("tabs.notice.saveFailed", { tone: "error" });
      return;
    }
    // The write landed: the stored revision is now the one the next save must
    // build on, even when the local document moved on while this save ran (the
    // queued save would otherwise write a pre-adoption revision and be rejected
    // as a conflict in a single window).
    if (!current || current.workspaceId !== savedWorkspaceId) return;
    current.doc = { ...current.doc, revision: saved.revision };
  }

  // Saves are serialized and each one writes the revision the previous save
  // produced. One user switch legitimately persists twice (the adoption chain
  // re-shows the session without awaiting it), and the second save built on the
  // pre-adoption revision was rejected as a revision conflict — the user saw
  // "changed in another window" in a single window. Genuine cross-window writes
  // still lose the compare-and-set in the store.
  let persistChain = Promise.resolve();
  function persist() {
    const workspaceId = current?.workspaceId ?? null;
    const run = persistChain.then(() => {
      // The project may have changed while this save was queued: a late write
      // must never land on the set that is now on screen.
      if (!current || current.workspaceId !== workspaceId) return;
      return persistNow();
    });
    persistChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /**
   * Drop only tabs whose file the host PROVES absent, and re-point moved files.
   *
   * The visible history list is not proof of absence (it hides files that fail
   * to parse or classify), so the host's per-path existence answer wins when it
   * is available: only `absent` (filesystem NotFound) drops a tab; `unknown`
   * keeps it and marks the tab unavailable instead.
   */
  async function reconcile() {
    const canProve = typeof filesStatus === "function";
    const changed = await dropProvenAbsentTabs();
    // The listing migrates provisional ids and re-points moved files. It may
    // only decide absence when no existence machinery exists at all: otherwise
    // a file missing from the visible list (unparsed, unclassified) is not gone.
    const relinked = await migrateAndRelinkFromListing({ dropMissing: !canProve });
    return changed || relinked;
  }

  /**
   * Host-proven existence only: `absent` means the filesystem said NotFound.
   * `unknown` keeps the tab and shows it as unavailable. When the proof itself
   * fails, nothing is dropped — a read error must never masquerade as absence.
   */
  async function dropProvenAbsentTabs() {
    const loaded = current;
    if (!loaded) return false;
    const recorded = loaded.doc.tabs
      .map((tab) => tab.sessionFile)
      .filter((file) => typeof file === "string" && file);
    if (recorded.length === 0 || typeof filesStatus !== "function") return false;
    const answers = await Promise.resolve(filesStatus(recorded)).catch(() => null);
    // The project can be closed (or another set loaded) while the answer is
    // pending: a reply may only be applied to the document it asked about.
    if (!Array.isArray(answers) || current?.doc !== loaded.doc) return false;
    const stateOf = new Map(answers.map((entry) => [entry?.path, entry?.state]));
    const kept = [];
    let dropped = false;
    for (const tab of loaded.doc.tabs) {
      const state = tab.sessionFile ? stateOf.get(tab.sessionFile) : undefined;
      if (state === "absent") {
        dropped = true;
        continue;
      }
      kept.push(tab);
      if (state === "unknown") loaded.unavailable.add(tab.sessionId);
    }
    if (!dropped) return false;
    const active = kept.some((tab) => tab.sessionId === loaded.doc.activeSessionId)
      ? loaded.doc.activeSessionId
      : (kept[0]?.sessionId ?? null);
    apply({ tabs: kept, activeSessionId: active });
    return true;
  }

  /**
   * The listing provides each session's persistent id and file path. A tab that
   * still carries the provisional runtime id is migrated to the persistent id
   * (matched by the file it already points at), so the same session is never
   * both open and listed as history.
   */
  async function migrateAndRelinkFromListing({ dropMissing = true } = {}) {
    const loaded = current;
    if (!loaded) return false;
    const listed = await listSessions(loaded.workspaceId).catch(() => null);
    if (!Array.isArray(listed) || current?.doc !== loaded.doc) return false;
    const byId = new Map(listed.map((entry) => [entry.id, entry]));
    const byPath = new Map(
      listed.filter((entry) => entry?.filePath).map((entry) => [entry.filePath, entry]),
    );
    const tabs = [];
    const migrated = new Map();
    for (const tab of loaded.doc.tabs) {
      let found = byId.get(tab.sessionId);
      let sessionId = tab.sessionId;
      if (!found && tab.sessionFile) {
        const byFile = byPath.get(tab.sessionFile);
        if (byFile?.id) {
          found = byFile;
          sessionId = byFile.id;
          migrated.set(tab.sessionId, byFile.id);
        }
      }
      if (!found) {
        if (dropMissing) continue;
        tabs.push(tab);
        continue;
      }
      if (tabs.some((entry) => entry.sessionId === sessionId)) continue;
      // "No title in the listing" is unknown, not a rename to blank: a tab that
      // already shows a name must keep it (field defect: labels became
      // "Untitled session" after switching tabs).
      const foundTitle = sessionTitle(found);
      if (foundTitle) titles.set(sessionId, foundTitle);
      tabs.push({ sessionId, ...(found.filePath ? { sessionFile: found.filePath } : {}) });
    }
    const activeId = migrated.get(loaded.doc.activeSessionId) ?? loaded.doc.activeSessionId;
    const active = tabs.some((tab) => tab.sessionId === activeId)
      ? activeId
      : (tabs[0]?.sessionId ?? null);
    const changed = migrated.size > 0 || tabs.length !== loaded.doc.tabs.length;
    apply({ tabs, activeSessionId: active });
    return changed;
  }

  const controller = {
    view,
    runtimeBySessionId() {
      const result = {};
      for (const tab of current?.doc.tabs ?? []) {
        const state = runtimeStateFor(tab.sessionId);
        if (state === "working" || state === "idle") result[tab.sessionId] = state;
      }
      return result;
    },
    /** The project whose set is currently loaded (null before entry). */
    currentWorkspaceId() {
      return current?.workspaceId ?? null;
    },
    /**
     * Stop coordinating a project's set (its registry row is gone). A queued
     * save finds no current document and is dropped, so a closed project can
     * never be written back into the database from this window.
     */
    forget(workspaceId) {
      if (!current) return;
      if (workspaceId && current.workspaceId !== workspaceId) return;
      current = null;
      titles = new Map();
    },
    /** Ids of every open tab: the Open dialog hides exactly these. */
    openSessionIds() {
      return new Set((current?.doc.tabs ?? []).map((tab) => tab.sessionId));
    },
    /** Paths of every open tab (a tab may still carry a provisional id). */
    openSessionFiles() {
      return new Set(
        (current?.doc.tabs ?? [])
          .map((tab) => tab.sessionFile)
          .filter((file) => typeof file === "string" && file),
      );
    },
    /**
     * Adopt the persistent session id the host proved for a file. A tab created
     * from a fresh spawn starts with the provisional runtime id; once the Pi
     * header id is known, the record must follow it or the same session would be
     * both "open" and listed as history.
     */
    async rebindSession(oldSessionId, { sessionId, sessionFile }) {
      if (!current || !sessionId || !oldSessionId || oldSessionId === sessionId) return view();
      const tabs = current.doc.tabs.slice();
      const index = tabs.findIndex((tab) => tab.sessionId === oldSessionId);
      if (index === -1) return view();
      const duplicate = tabs.findIndex((tab) => tab.sessionId === sessionId);
      const wasActive = current.doc.activeSessionId === oldSessionId;
      if (duplicate !== -1) {
        // Both records exist: keep the persistent one, drop the provisional.
        tabs.splice(index, 1);
      } else {
        tabs[index] = {
          sessionId,
          ...(sessionFile
            ? { sessionFile }
            : tabs[index].sessionFile
              ? { sessionFile: tabs[index].sessionFile }
              : {}),
        };
      }
      if (titles.has(oldSessionId)) {
        titles.set(sessionId, titles.get(oldSessionId));
        titles.delete(oldSessionId);
      }
      apply({
        tabs,
        activeSessionId: wasActive ? sessionId : current.doc.activeSessionId,
      });
      await persist();
      return view();
    },
    /** Record the session file a fresh spawn revealed after the tab was made. */
    async noteSessionFile(sessionId, sessionFile) {
      if (!current || !sessionId || !sessionFile) return view();
      const tab = findTab(current.doc, sessionId);
      if (!tab || tab.sessionFile === sessionFile) return view();
      apply({
        tabs: current.doc.tabs.map((entry) =>
          entry.sessionId === sessionId ? { ...entry, sessionFile } : entry,
        ),
        activeSessionId: current.doc.activeSessionId,
      });
      await persist();
      return view();
    },

    noteTitle(sessionId, title) {
      const named = typeof title === "string" ? title.trim() : "";
      if (sessionId && named) titles.set(sessionId, named);
    },

    /**
     * Enter a project: load its set, and only when asked, verify the recorded
     * files and start the active tab. A tab is dropped only when the session
     * listing succeeded and no longer contains it; an unreadable bucket keeps
     * every tab (unknown is not absent).
     */
    async enterWorkspace({ workspaceId, cwd, startActive = false, verifySessions = false }) {
      const doc = await store.loadProject(workspaceId);
      // Re-entering the same project keeps names already resolved: a listing
      // that fails or lags must not rename that project's tabs to "Untitled".
      if (current?.workspaceId !== workspaceId) titles = new Map();
      current = { workspaceId, cwd: cwd ?? null, doc, unavailable: new Set() };
      void store.saveLastWorkspaceId(workspaceId);
      if (verifySessions && (await reconcile())) await persist();
      if (startActive) await controller.activate(current.doc.activeSessionId);
      return view();
    },

    /**
     * Activate an open tab. `start` false only re-points the foreground without
     * spawning (restore of non-active tabs never starts a runtime).
     */
    async activate(sessionId, { start = true } = {}) {
      if (!current || !sessionId) return view();
      const tab = findTab(current.doc, sessionId);
      if (!tab) return view();
      apply(activateTab(current.doc, sessionId));
      // This call owns one document: another window can close the project
      // while the activation runs, so the reply may only be applied to the
      // document this call started on.
      const doc = current.doc;
      if (start) {
        try {
          await activateSession({
            sessionId: tab.sessionId,
            sessionFile: tab.sessionFile ?? "",
            workspaceId: current.workspaceId,
            cwd: current.cwd ?? getCwd(),
          });
          if (current?.doc === doc) current.unavailable.delete(sessionId);
        } catch (error) {
          if (current?.doc === doc) {
            current.unavailable.add(sessionId);
            notify(`tabs.notice.activateFailed:${String(error?.message || error)}`, {
              tone: "error",
            });
          }
          // A closed project has nothing left to report to.
          if (!current) return view();
          await persist();
          return view();
        }
      }
      await persist();
      return view();
    },

    /**
     * Record a just-spawned session as a tab. The spawn already adopted the
     * runtime, so this only adds the record (no second prepare/commit).
     */
    async addSession({ sessionId, sessionFile, title }) {
      if (!current || !sessionId) return view();
      apply(openTab(current.doc, { sessionId, sessionFile }));
      if (title) titles.set(sessionId, title);
      await persist();
      return view();
    },

    /** The user picked a history entry (Open). */
    async openSession({ sessionId, sessionFile, title }) {
      if (!current || !sessionId) return view();
      apply(openTab(current.doc, { sessionId, sessionFile }));
      if (title) titles.set(sessionId, title);
      return controller.activate(sessionId);
    },

    /**
     * Close one tab. Re-reads the authoritative runtime state first:
     * - no live runtime: only the record is removed;
     * - idle: the exact runtime is stopped, then the record is removed;
     * - working: confirm before stopping the exact runtime;
     * - unknown (unreadable list, unprovable instance): refused.
     *
     * A shell without the exact-stop capability has no close path at all: this
     * refuses at the API level, so no menu, shortcut or stale control can turn
     * into a hidden close that leaves the runtime running.
     */
    async close(sessionId) {
      if (!current) return view();
      if (!canCloseRuntime()) {
        notify("tabs.notice.closeUnavailable", { tone: "warning" });
        return view();
      }
      const tab = findTab(current.doc, sessionId);
      if (!tab) return view();

      // Authoritative occupancy first (B7): the display list omits `Closing`
      // runtimes and runtimes known only through a file claim, so "absent from
      // the list" must never be read as "stopped".
      if (typeof occupancyFor === "function") {
        const occupancy = await Promise.resolve(
          occupancyFor({ sessionId, sessionFile: tab.sessionFile ?? "" }),
        ).catch(() => null);
        // Another window can close the project while the probe runs; a released
        // document has no tab left to close.
        if (!current) return view();
        if (occupancy === null) {
          notify("tabs.notice.stateUnknown", { tone: "error" });
          return view();
        }
        if (occupancy.present === false) {
          // Proven dormant: only the record goes away.
          apply(closeTab(current.doc, sessionId));
          titles.delete(sessionId);
          current.unavailable.delete(sessionId);
          await persist();
          if (!current) return view();
          if (current.doc.activeSessionId === null) await onEmptyActive?.();
          return view();
        }
        if (occupancy.present === true && occupancy.closing === true) {
          // Already shutting down: a second stop is a lie about completion.
          notify("tabs.notice.stopInProgress", { tone: "warning" });
          return view();
        }
        if (occupancy.present === true && occupancy.instanceId) {
          const approvedByOccupancy = runtimeStateFor(sessionId);
          if (approvedByOccupancy === "working" && !(await confirmStopWorking())) return view();
          if (!current) return view();
          try {
            await stopRuntime({
              workspaceId: occupancy.workspaceId ?? current.workspaceId,
              sessionId: occupancy.sessionId ?? sessionId,
              instanceId: occupancy.instanceId,
            });
          } catch (error) {
            notify(`tabs.notice.stopFailed:${String(error?.message || error)}`, {
              tone: "error",
            });
            return view();
          }
          if (!current) return view();
          const wasActiveOccupancy = current.doc.activeSessionId === sessionId;
          apply(closeTab(current.doc, sessionId));
          titles.delete(sessionId);
          current.unavailable.delete(sessionId);
          await persist();
          if (!current) return view();
          if (wasActiveOccupancy) {
            const next = current.doc.activeSessionId;
            if (next) await controller.activate(next);
            else await onEmptyActive?.();
          }
          return view();
        }
      }

      const state = runtimeStateFor(sessionId);
      if (state === "unknown") {
        notify("tabs.notice.stateUnknown", { tone: "error" });
        return view();
      }
      if (state === "working" && !(await confirmStopWorking())) return view();
      if (!current) return view();
      if (state === "idle" || state === "working") {
        const target = runtimeTargetFor(sessionId);
        if (!target?.instanceId) {
          notify("tabs.notice.stateUnknown", { tone: "error" });
          return view();
        }
        try {
          await stopRuntime({
            // The runtime's own identity is authoritative: a tab may have been
            // migrated to the persistent header id and to a display workspace
            // id, and the host matches all three fields exactly.
            workspaceId: target.workspaceId ?? current.workspaceId,
            sessionId: target.sessionId ?? sessionId,
            instanceId: target.instanceId,
          });
        } catch (error) {
          notify(`tabs.notice.stopFailed:${String(error?.message || error)}`, { tone: "error" });
          return view();
        }
        if (!current) return view();
      }
      const wasActive = current.doc.activeSessionId === sessionId;
      apply(closeTab(current.doc, sessionId));
      titles.delete(sessionId);
      current.unavailable.delete(sessionId);
      await persist();
      if (!current) return view();
      // Closing the active tab must move the foreground to the neighbour the
      // rules picked, or leave a real empty state; renaming the label is not a
      // session switch.
      if (wasActive) {
        const next = current.doc.activeSessionId;
        if (next) await controller.activate(next);
        else await onEmptyActive?.();
      }
      return view();
    },
  };
  return controller;
}
