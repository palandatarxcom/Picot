// ABOUTME: Publishes per-project unclosed-tab counts to the sidebar, newest read wins.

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
 * Every project row counts that project's unclosed tabs, restored but never
 * started included. Both shells (workspace and landing) draw the same rows, so
 * both publish from the same read.
 *
 * A failed read publishes nothing (a failure is not "no project has tabs"),
 * and a read started before a newer one that already drew is dropped instead
 * of overwriting fresher numbers.
 *
 * @param {object} opts
 * @param {function} [opts.list] `preference.list(prefix)`; absent on shells
 *   without the preference listing (a device).
 * @param {object} opts.sidebar the sidebar whose rows are being counted.
 * @param {function} [opts.liveTabCount] `() => ({workspaceId, count}|null)` for
 *   the project THIS shell owns, whose stored set may lag its open tabs.
 * @returns {function(): Promise<boolean>} publish; true when it drew.
 */
export function createProjectTabCountsPublisher({ list, sidebar, liveTabCount = null }) {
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
    }
    // An older answer must not overwrite a newer one that already landed.
    if (mine < drawn) return false;
    drawn = mine;
    const counts = new Map();
    for (const [key, doc] of Object.entries(stored)) {
      counts.set(findRowId(sidebar, String(key).slice(PREFIX.length)), doc?.tabs?.length ?? 0);
    }
    const live = liveTabCount?.();
    if (live?.workspaceId) counts.set(findRowId(sidebar, live.workspaceId), live.count);
    sidebar.setTabsProjectMeta({ counts });
    return true;
  };
}
