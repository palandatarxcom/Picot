// ABOUTME: Publishes per-project unclosed-tab counts and open sets to the sidebar.
// ABOUTME: Newest accepted read wins; failures never zero a project's badge.

const PREFIX = "ui.sessionTabs.project.";

const stripIdPrefix = (value) => String(value || "").replace(/^(ws|workspace|history|path):/, "");

/**
 * A row is keyed by its display id; the stored sets use the registry id. A
 * page whose rows were not loaded yet still gets the right key: the display id
 * is derived from the registry id (`ws:<uuid>`, see mergeRegistryWorkspaces).
 */
export function findRowId(sidebar, workspaceId) {
  const wanted = stripIdPrefix(workspaceId);
  const row = (sidebar?.projects || []).find(
    (item) =>
      stripIdPrefix(item?.workspaceId) === wanted || stripIdPrefix(item?.registryId) === wanted,
  );
  return row?.workspaceId ?? `ws:${wanted}`;
}

/**
 * Read every known project's stored document through the store's strict read.
 * A backend failure throws, so a publisher rejects instead of publishing
 * zeros that would wipe existing badges/tints.
 */
export async function readStoredProjectDocs({ store, projects = [] } = {}) {
  const docs = {};
  for (const row of projects || []) {
    const workspaceId = stripIdPrefix(row?.registryId || row?.workspaceId || "");
    if (!workspaceId) continue;
    docs[`${PREFIX}${workspaceId}`] = await store.loadProjectStrict(workspaceId);
  }
  return docs;
}

/**
 * Every project row counts that project's unclosed tabs, restored but never
 * started included. Both shells (workspace and landing) draw the same rows, so
 * both publish from the same read — the accepted read is also the classic
 * sidebar's read-only open set.
 *
 * A failed read publishes nothing (a failure is not "no project has tabs"),
 * and a read started before a newer one that already drew is dropped instead
 * of overwriting fresher numbers.
 *
 * @param {object} opts
 * @param {function} [opts.list] `preference.list(prefix)`; absent on shells
 *   without the preference listing (a device).
 * @param {object} opts.sidebar the sidebar whose rows are being counted.
 * @param {function} [opts.liveTabCount] `() => ({workspaceId, count, tabs?, activeSessionId?})`
 *   for the project THIS shell owns, whose stored set may lag its open tabs.
 * @param {function} [opts.readProjects] shell-local fallback for a host without
 *   a preference listing: returns `{workspaceId → doc}` read through the same store.
 * @returns {function(): Promise<boolean>} publish; true when it drew.
 */
export function createProjectTabCountsPublisher({
  list,
  sidebar,
  liveTabCount = null,
  readProjects = null,
}) {
  let issued = 0;
  let drawn = 0;
  return async function publish() {
    const mine = ++issued;
    let stored = {};
    if (typeof list === "function") {
      try {
        stored = (await list(PREFIX)) || {};
      } catch (error) {
        console.warn("[tabs] project tab counts read failed:", error);
        return false;
      }
    } else if (typeof readProjects === "function") {
      try {
        stored = (await readProjects()) || {};
      } catch (error) {
        console.warn("[tabs] project tab counts read failed:", error);
        return false;
      }
    }
    // An older answer must not overwrite a newer one that already landed.
    if (mine < drawn) return false;
    drawn = mine;
    const counts = new Map();
    const openSets = new Map();
    for (const [key, doc] of Object.entries(stored)) {
      const canonical = String(key).startsWith(PREFIX) ? String(key).slice(PREFIX.length) : key;
      const rowId = findRowId(sidebar, canonical);
      counts.set(rowId, doc?.tabs?.length ?? 0);
      openSets.set(rowId, {
        tabs: Array.isArray(doc?.tabs) ? doc.tabs : [],
        activeSessionId: doc?.activeSessionId ?? null,
      });
    }
    const live = liveTabCount?.();
    if (live?.workspaceId) {
      const rowId = findRowId(sidebar, live.workspaceId);
      counts.set(rowId, live.count ?? live.tabs?.length ?? 0);
      if (Array.isArray(live.tabs)) {
        openSets.set(rowId, {
          tabs: live.tabs,
          activeSessionId: live.activeSessionId ?? null,
        });
      }
    }
    sidebar.setTabsProjectMeta({ counts, openSets });
    return true;
  };
}
