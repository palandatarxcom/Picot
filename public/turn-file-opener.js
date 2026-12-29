// ABOUTME: Opens a turn file as a working-tree diff, falling back to file preview.
// ABOUTME: Resolves the Git snapshot by request id before requesting the diff.

import { localPathKey, normalizeLocalPath, relativeLocalPath } from "./workspace/path-utils.js";

export function findWorkingTreeDiffEntry(snapshot, filePath, workspaceRoot) {
  const root = normalizeLocalPath(workspaceRoot);
  const file = normalizeLocalPath(filePath);
  if (!root || !file) return null;
  const relative = /^(?:\/|[A-Za-z]:\/|\/\/)/.test(file) ? relativeLocalPath(file, root) : file;
  if (!relative) return null;
  const key = localPathKey(relative);
  return (
    snapshot?.entries?.find(
      (entry) =>
        entry.entryKind !== "unmerged" &&
        localPathKey(normalizeLocalPath(entry.displayPath)) === key,
    ) ?? null
  );
}

export function createTurnFileOpener({
  getWorkspacePath,
  gitPanel,
  openFile,
  timeoutMs = 4000,
} = {}) {
  const pending = new Map();

  function finish(item, result) {
    if (result === "diff") {
      item.resolve("diff");
      return;
    }
    Promise.resolve()
      .then(() => openFile(item.filePath))
      .catch(() => {})
      .finally(() => item.resolve("preview"));
  }

  function settle(requestId, result) {
    const item = pending.get(requestId);
    if (!item) return false;
    pending.delete(requestId);
    clearTimeout(item.timer);
    finish(item, result);
    return true;
  }

  function open(filePath) {
    return new Promise((resolve) => {
      const requestId = gitPanel?.refresh?.();
      if (!requestId) {
        Promise.resolve()
          .then(() => openFile(filePath))
          .catch(() => {})
          .finally(() => resolve("preview"));
        return;
      }
      const timer = setTimeout(() => settle(requestId, "preview"), timeoutMs);
      pending.set(requestId, { filePath, resolve, timer });
    });
  }

  function handleStatus(detail) {
    const requestId = detail?.requestId;
    const item = pending.get(requestId);
    if (!item) return false;
    const entry = findWorkingTreeDiffEntry(detail.snapshot, item.filePath, getWorkspacePath?.());
    pending.delete(requestId);
    clearTimeout(item.timer);
    const diffRequestId =
      entry && gitPanel.requestDiff?.(entry, entry.entryKind === "untracked" ? null : "head");
    if (!diffRequestId) {
      finish(item, "preview");
      return true;
    }
    const timer = setTimeout(() => settle(diffRequestId, "preview"), timeoutMs);
    pending.set(diffRequestId, { filePath: item.filePath, resolve: item.resolve, timer });
    return true;
  }
  function handleDiff(detail) {
    return settle(detail?.requestId, "diff");
  }

  function handleFailure(detail) {
    return settle(detail?.requestId, "preview");
  }

  function dispose() {
    for (const requestId of [...pending.keys()]) settle(requestId, "preview");
  }

  return { open, handleStatus, handleDiff, handleFailure, dispose };
}
