import { sameLocalPath } from "../workspace/path-utils.js";

// ABOUTME: Coordinates one workspace's session tabs: persistence, activation, close.
// ABOUTME: Close stops the exact runtime; a running turn is refused, never interrupted.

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
 * - occupancyFor({sessionId, sessionFile, workspaceId}) → authoritative live/closing state.
 * - store → the tab document. Nothing here reads project history: entering a
 *   project costs one document read (Dr. Lin 2026-12-02).
 * - notify(message, {tone}) → user-visible message.
 */
export function createSessionTabController({
  store,
  activateSession,
  runtimeStateFor,
  runtimeTargetFor,
  occupancyFor = null,
  stopRuntime,
  notify,
  onEmptyActive = null,
  canCloseRuntime = () => true,
  getCwd = () => null,
}) {
  let current = null; // { workspaceId, cwd, doc, unavailable:Set<string> }
  // Projects another window took over (design §5-§7): this window only watches
  // them until it selects the project again. The take-over broadcast is the
  // only writer; nothing here sniffs an error text for it.
  const mirrorProjects = new Set();
  let activationGeneration = 0;
  let titles = new Map();
  let titleRevision = 0;
  const rememberTitle = (sessionId, title) => {
    titles.set(sessionId, { value: title, revision: ++titleRevision });
  };
  // Entries reach `current.doc` only through `apply`, so this flag means
  // exactly "the stored document is behind the screen". Entering writes nothing.
  let dirty = false;

  const apply = (next) => {
    if (!current) return;
    const state = normalizeTabState(next);
    if (sameState(current.doc, state)) return;
    current.doc = { ...state, revision: current.doc.revision };
    dirty = true;
  };

  const view = () => ({
    tabs: (current?.doc.tabs ?? []).map((tab) => ({
      sessionId: tab.sessionId,
      sessionFile: tab.sessionFile ?? "",
      title: titles.get(tab.sessionId)?.value ?? tab.title ?? "",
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
        dirty = false;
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
    // An edit made while this save ran is still pending; otherwise the stored
    // document is now what the screen shows.
    dirty = current.doc !== savedDoc;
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
    // A no-op edit (re-activating the tab already in front, a title that did
    // not change) must not spend a database write or move the revision.
    if (!dirty) return persistChain;
    const workspaceId = current?.workspaceId ?? null;
    const run = persistChain.then(() => {
      // The project may have changed while this save was queued: a late write
      // must never land on the set that is now on screen.
      if (!current || current.workspaceId !== workspaceId) return;
      // A queued save is only one document's worth of truth: the edit it was
      // queued for may already be stored by the save ahead of it (add then
      // activate of the same tab), which would rewrite the same tabs and
      // active id and move the revision for nothing.
      if (!dirty) return;
      return persistNow();
    });
    persistChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** Same tabs, same order, same active id, same labels: nothing to write. */
  function sameState(a, b) {
    if ((a?.activeSessionId ?? null) !== (b?.activeSessionId ?? null)) return false;
    if ((a?.tabs?.length ?? 0) !== b.tabs.length) return false;
    return b.tabs.every((tab, index) => {
      const other = a.tabs[index];
      return (
        other.sessionId === tab.sessionId &&
        sameLocalPath(other.sessionFile, tab.sessionFile) &&
        (other.title ?? "") === (tab.title ?? "")
      );
    });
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
      mirrorProjects.delete(current.workspaceId);
      current = null;
      titles = new Map();
    },
    /** A project another window now controls: read-only mirror in this window. */
    setProjectMirror(workspaceId, on) {
      if (!workspaceId) return;
      if (on) mirrorProjects.add(workspaceId);
      else mirrorProjects.delete(workspaceId);
    },
    isProjectMirror(workspaceId) {
      return Boolean(workspaceId) && mirrorProjects.has(workspaceId);
    },
    /**
     * The holder window's set, pushed by the host (design §7). A mirror only
     * watches: the set is replaced as given — never saved, never activated —
     * because the document and every runtime behind it are the holder's.
     */
    adoptRemoteSet({ workspaceId, tabs, activeSessionId }) {
      if (!current || current.workspaceId !== workspaceId) return view();
      if (!mirrorProjects.has(workspaceId)) return view();
      const state = normalizeTabState({ tabs, activeSessionId });
      current.doc = { ...state, revision: current.doc.revision };
      current.unavailable.clear();
      return view();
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
        // Both records exist: keep the persistent one, drop the provisional —
        // but what only the provisional record carried (path, label) survives.
        const kept = tabs[duplicate];
        tabs[duplicate] = {
          ...kept,
          ...(kept.sessionFile || !tabs[index].sessionFile
            ? {}
            : { sessionFile: tabs[index].sessionFile }),
          ...(kept.title || !tabs[index].title ? {} : { title: tabs[index].title }),
        };
        tabs.splice(index, 1);
      } else {
        tabs[index] = {
          ...tabs[index],
          sessionId,
          ...(sessionFile ? { sessionFile } : {}),
        };
      }
      const previousTitle = titles.get(oldSessionId);
      const reboundTitle = titles.get(sessionId);
      const latestTitle =
        (previousTitle?.revision ?? 0) > (reboundTitle?.revision ?? 0)
          ? previousTitle
          : reboundTitle;
      if (latestTitle) {
        titles.set(sessionId, latestTitle);
        const reboundIndex = tabs.findIndex((tab) => tab.sessionId === sessionId);
        tabs[reboundIndex] = { ...tabs[reboundIndex], title: latestTitle.value };
      }
      titles.delete(oldSessionId);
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
      if (!tab || sameLocalPath(tab.sessionFile, sessionFile)) return view();
      apply({
        tabs: current.doc.tabs.map((entry) =>
          entry.sessionId === sessionId ? { ...entry, sessionFile } : entry,
        ),
        activeSessionId: current.doc.activeSessionId,
      });
      await persist();
      return view();
    },

    /**
     * Record a name learned from the session file (an Open pick, the sidebar's
     * cached row). The name is also kept in the record as the label a restore
     * starts from (Dr. Lin 2026-12-02); writing only happens when it changed.
     */
    noteTitle(sessionId, title) {
      const named = typeof title === "string" ? title.trim() : "";
      if (!sessionId || !named) return;
      rememberTitle(sessionId, named);
      const tab = current ? findTab(current.doc, sessionId) : null;
      if (!tab || tab.title === named) return;
      apply({
        tabs: current.doc.tabs.map((entry) =>
          entry.sessionId === sessionId ? { ...entry, title: named } : entry,
        ),
        activeSessionId: current.doc.activeSessionId,
      });
      return persist();
    },

    /**
     * Enter a project: read its recorded set and start the active tab when
     * asked. Nothing is verified here — no history listing, no file-existence
     * proof (Dr. Lin 2026-12-02). A recorded session that is gone is discovered
     * when the tab is opened and keeps its record until the user closes it.
     */
    async enterWorkspace({
      workspaceId,
      cwd,
      startActive = false,
      persistLastWorkspace = true,
      commitGuard = null,
    }) {
      const doc = await store.loadProject(workspaceId);
      // Ownership check covers the document commit itself: a stale caller
      // whose project read resolves after a newer foreground adoption must
      // not re-enter its old document over the new one.
      if (typeof commitGuard === "function" && !commitGuard()) return null;
      if (current?.workspaceId !== workspaceId) titles = new Map();
      current = { workspaceId, cwd: cwd ?? null, doc, unavailable: new Set() };
      dirty = false;
      // A background document (another project's set, a one-shot close) must
      // never move the remembered workspace of THIS window.
      if (persistLastWorkspace) void store.saveLastWorkspaceId(workspaceId);
      if (startActive) await controller.activate(current.doc.activeSessionId);
      return view();
    },

    /**
     * Activate an open tab. `start` false only re-points the foreground without
     * spawning (restore of non-active tabs never starts a runtime).
     */
    async activate(sessionId, { start = true, routeOptions = null } = {}) {
      if (!current || !sessionId) return view();
      const tab = findTab(current.doc, sessionId);
      if (!tab) return view();
      const project = current;
      const generation = ++activationGeneration;
      const previousSessionId = current.doc.activeSessionId;
      apply(activateTab(current.doc, sessionId));
      // A later selection or project entry supersedes this activation, but a
      // title update in the same project does not.
      if (start) {
        try {
          await activateSession({
            sessionId: tab.sessionId,
            sessionFile: tab.sessionFile ?? "",
            workspaceId: current.workspaceId,
            cwd: current.cwd ?? getCwd(),
            routeOptions,
          });
          if (current === project && generation === activationGeneration) {
            current.unavailable.delete(sessionId);
          }
        } catch (error) {
          if (current === project && generation === activationGeneration) {
            current.unavailable.add(sessionId);
            if (previousSessionId && previousSessionId !== sessionId) {
              apply(activateTab(current.doc, previousSessionId));
            }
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
      // A known title rides into the record: entry no longer reads history.
      apply(openTab(current.doc, { sessionId, sessionFile, title }));
      if (title) rememberTitle(sessionId, title);
      await persist();
      return view();
    },

    /** The user picked a history entry (Open). */
    async openSession({ sessionId, sessionFile, title, routeOptions = null }) {
      if (!current || !sessionId) return view();
      const previousSessionId = current.doc.activeSessionId;
      const opened = openTab(current.doc, { sessionId, sessionFile, title });
      const openedSessionId = opened.activeSessionId;
      apply({ ...opened, activeSessionId: previousSessionId || openedSessionId });
      if (title) rememberTitle(openedSessionId, title);
      return controller.activate(openedSessionId, { routeOptions });
    },

    /**
     * Close one tab. Re-reads the authoritative runtime state first:
     * - no live runtime: only the record is removed;
     * - idle: the exact runtime is stopped, then the record is removed;
     * - working: refused — a running turn is not closable (P6/§6.4);
     * - unknown (unreadable list, unprovable instance): refused.
     *
     * A shell without the exact-stop capability has no close path at all: this
     * refuses at the API level, so no menu, shortcut or stale control can turn
     * into a hidden close that leaves the runtime running.
     */
    async close(sessionId, { guard = null } = {}) {
      if (!current) return view();
      const guardAllows = () => (typeof guard === "function" ? guard() !== false : true);
      // The close belongs to the document loaded here: `forget` drops it and
      // `enterWorkspace` builds a fresh one while an await below still runs, so
      // every resumption proves the document is unchanged. A stale reply must
      // not edit, save or activate anything in the set that is current by then.
      const ctx = current;
      const live = () => current === ctx;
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
          occupancyFor({
            sessionId,
            sessionFile: tab.sessionFile ?? "",
            workspaceId: current.workspaceId,
          }),
        ).catch(() => null);
        // Another window can close the project while the probe runs; a replaced
        // document has no tab left to close. An automatic retirement's guard
        // is re-evaluated after every await so a re-activated draft survives.
        if (!live()) return view();
        if (!guardAllows()) return view();
        if (occupancy === null || occupancy.unknown === true) {
          notify("tabs.notice.stateUnknown", { tone: "error" });
          return view();
        }
        if (occupancy.present === false) {
          // Proven dormant: only the record goes away — but if it was the tab in
          // front (a restore that failed leaves exactly this: active, no
          // runtime), the foreground still has to follow the neighbour.
          const wasActiveDormant = current.doc.activeSessionId === sessionId;
          apply(closeTab(current.doc, sessionId));
          titles.delete(sessionId);
          current.unavailable.delete(sessionId);
          await persist();
          if (!live()) return view();
          const next = wasActiveDormant ? current.doc.activeSessionId : null;
          if (next) await controller.activate(next);
          else if (current.doc.activeSessionId === null) await onEmptyActive?.();
          return view();
        }
        if (occupancy.present === true && occupancy.closing === true) {
          // Already shutting down: a second stop is a lie about completion.
          notify("tabs.notice.stopInProgress", { tone: "warning" });
          return view();
        }
        if (occupancy.present === true && occupancy.instanceId) {
          // The state can change between the render and this click: a session
          // that turned busy is refused, never interrupted from here.
          if (runtimeStateFor(sessionId) === "working") {
            notify("tabs.notice.busyNotClosable", { tone: "warning" });
            return view();
          }
          if (!live()) return view();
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
          if (!live()) return view();
          if (!guardAllows()) return view();
          const wasActiveOccupancy = current.doc.activeSessionId === sessionId;
          apply(closeTab(current.doc, sessionId));
          titles.delete(sessionId);
          current.unavailable.delete(sessionId);
          await persist();
          if (!live()) return view();
          if (wasActiveOccupancy) {
            const next = current.doc.activeSessionId;
            if (next) await controller.activate(next);
            else await onEmptyActive?.();
          }
          return view();
        }
      }

      if (!guardAllows()) return view();
      const state = runtimeStateFor(sessionId);
      if (state === "unknown") {
        notify("tabs.notice.stateUnknown", { tone: "error" });
        return view();
      }
      if (state === "working") {
        notify("tabs.notice.busyNotClosable", { tone: "warning" });
        return view();
      }
      if (state === "idle") {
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
        if (!live()) return view();
        if (!guardAllows()) return view();
      }
      if (!guardAllows()) return view();
      const wasActive = current.doc.activeSessionId === sessionId;
      apply(closeTab(current.doc, sessionId));
      titles.delete(sessionId);
      current.unavailable.delete(sessionId);
      await persist();
      if (!live()) return view();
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
