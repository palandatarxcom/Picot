// ABOUTME: Persists each workspace's open session tabs and active id.
// ABOUTME: Backend-agnostic: daemon preferences when available, else local storage.

import { normalizeTabState } from "./session-tabs.js";

export const TAB_STORE_PREFIX = "ui.sessionTabs";
export const LAST_WORKSPACE_KEY = `${TAB_STORE_PREFIX}.lastWorkspace`;

export function projectKey(workspaceId) {
  return `${TAB_STORE_PREFIX}.project.${workspaceId}`;
}

/**
 * Sanitize one stored document. Unknown shapes degrade to an empty set instead
 * of throwing: a corrupt row must never take the whole sidebar down. The tab
 * rules own the entry shape (id, recorded file, cached title) and one tab per
 * session file, so a stale duplicate cannot come back as two tabs.
 */
export function normalizeTabDoc(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    revision: Number.isInteger(source.revision) && source.revision >= 0 ? source.revision : 0,
    ...normalizeTabState(source),
  };
}

/**
 * One store per document. Writes are chained so two saves never interleave
 * their read-modify-write, and a stale revision is rejected with the current
 * document (the caller re-reads instead of clobbering another window's set).
 */
export function createSessionTabStore({ backend }) {
  let chain = Promise.resolve();
  // A failed read must block the next write: writing "revision 0" over a set
  // we could not read would destroy the user's recovery position.
  const readFailures = new Set();

  const readStrict = async (key) => {
    const value = await backend.get(key);
    readFailures.delete(key);
    return normalizeTabDoc(value);
  };

  const read = async (key) => {
    try {
      return await readStrict(key);
    } catch (error) {
      console.error("[tabs] tab store read failed:", error);
      readFailures.add(key);
      return normalizeTabDoc(null);
    }
  };

  const write = (key, doc) =>
    chain.then(async () => {
      const current = await read(key);
      if (readFailures.has(key)) {
        return { ok: false, reason: "read_failed" };
      }
      // A backend that can compare-and-set does the check and the write in one
      // atomic host step, so two windows cannot both win revision N.
      if (typeof backend.compareAndSet === "function") {
        try {
          // The expectation is the revision the caller's snapshot was based
          // on, NOT the one just read: a stale window must lose.
          const result = await backend.compareAndSet(key, {
            revision: doc.revision,
            expectedRevision: doc.revision,
            value: { tabs: doc.tabs, activeSessionId: doc.activeSessionId },
          });
          if (!result?.ok) {
            return {
              ok: false,
              reason: result?.reason ?? "revision_conflict",
              current: normalizeTabDoc(result?.current),
            };
          }
          return { ok: true, revision: Number(result.revision ?? doc.revision + 1) };
        } catch (error) {
          return { ok: false, reason: "write_failed", error: String(error?.message || error) };
        }
      }
      if (current.revision !== doc.revision) {
        return { ok: false, reason: "revision_conflict", current };
      }
      const next = normalizeTabDoc({ ...doc, revision: current.revision + 1 });
      try {
        await backend.set(key, next);
      } catch (error) {
        return { ok: false, reason: "write_failed", error: String(error?.message || error) };
      }
      return { ok: true, revision: next.revision };
    });

  return {
    loadProject(workspaceId) {
      return read(projectKey(workspaceId));
    },
    /**
     * Same read, but a backend failure propagates instead of degrading to an
     * empty document: callers that project the stored set (badges, row tint)
     * must be able to tell "cannot read" from "no open sessions".
     */
    async loadProjectStrict(workspaceId) {
      const key = projectKey(workspaceId);
      try {
        return await readStrict(key);
      } catch (error) {
        readFailures.add(key);
        throw error;
      }
    },
    saveProject(workspaceId, doc) {
      const run = write(projectKey(workspaceId), normalizeTabDoc(doc));
      chain = run.then(
        () => {},
        () => {},
      );
      return run;
    },
    async loadLastWorkspaceId() {
      try {
        const value = await backend.get(LAST_WORKSPACE_KEY);
        const id = typeof value?.workspaceId === "string" ? value.workspaceId : null;
        return id || null;
      } catch (error) {
        console.error("[tabs] last workspace read failed:", error);
        return null;
      }
    },
    async saveLastWorkspaceId(workspaceId) {
      if (typeof workspaceId !== "string" || !workspaceId) return { ok: false };
      try {
        await backend.set(LAST_WORKSPACE_KEY, { workspaceId });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: String(error?.message || error) };
      }
    },
  };
}

/**
 * Desktop: the daemon DB is the persistence of record. `compareAndSet` uses the
 * daemon's atomic revision-checked write (`session_tabs_put`), so the tab set
 * has one authority across windows instead of a read-then-write race.
 */
export function preferenceTabBackend({ client, compareAndSet = null }) {
  return {
    get: (key) => client.get(key),
    set: (key, value) => client.set(key, value),
    remove: (key) => client.remove(key),
    ...(compareAndSet ? { compareAndSet } : {}),
  };
}

/**
 * Remote / browser shells cannot reach preference controls (host_control is
 * desktop-only), so tab metadata lives in this shell's own storage. Same
 * document shape, so the UI layer never branches on the backend.
 */
export function localStorageTabBackend({ storage = globalThis.localStorage, scope = "" } = {}) {
  // Keys are scoped per host: two paired/desktop hosts must never share a tab
  // set, and this is shell-local UI state — NOT the database of record.
  const scoped = (key) => (scope ? `${scope}:${key}` : key);
  const parse = (raw) => {
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };
  return {
    get: async (key) => parse(storage?.getItem?.(scoped(key))),
    set: async (key, value) => {
      storage?.setItem?.(scoped(key), JSON.stringify(value));
    },
    remove: async (key) => {
      storage?.removeItem?.(scoped(key));
    },
  };
}
