import {
  basenameLocalPath,
  normalizeLocalPath,
  relativeLocalPath,
  sameLocalPath,
} from "./workspace/path-utils.js";

export class FileTabState {
  /**
   * @param opts.storage — injectable storage (defaults to localStorage)
   * @param opts.storageKey — key under which tab snapshots are persisted
   */
  constructor({ storage, storageKey = "picot-file-tabs" } = {}) {
    if (storage !== undefined) {
      this.storage = storage;
    } else {
      try {
        this.storage = globalThis.document?.defaultView?.localStorage ?? null;
      } catch {
        this.storage = null;
      }
    }
    this.storageKey = storageKey;
    this.workspaceRoot = null;
    this.tabs = [];
    this.activeTabId = null;
    this._listeners = new Set();
  }

  /**
   * Load persisted tab state for the given workspace root.
   * Clears any previously loaded state.
   */
  load(workspaceRoot) {
    const normalized = this._normalizeRoot(workspaceRoot);
    this.workspaceRoot = normalized;
    this.tabs = [];
    this.activeTabId = null;

    const snapshot = this._readSnapshot();
    if (!snapshot) return;

    const rootState = snapshot.byRoot?.[normalized];
    if (!rootState) return;

    const idMap = new Map();
    this.tabs = (rootState.tabs || [])
      .filter((tab) => tab && typeof tab.id === "string" && typeof tab.filePath === "string")
      .map((tab) => {
        const kind = tab.kind || "file";
        const isUrl = kind === "browser" && /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(tab.filePath);
        const filePath = isUrl ? tab.filePath : normalizeLocalPath(tab.filePath) || tab.filePath;
        const id = isUrl ? tab.id : kind === "browser" ? `browser:${filePath}` : `file:${filePath}`;
        idMap.set(tab.id, id);
        return {
          id,
          kind,
          ...(tab.url ? { url: tab.url } : {}),
          filePath,
          fileName: tab.fileName || basenameLocalPath(filePath) || filePath,
          mode: tab.mode || "preview",
          content: null,
          originalContent: null,
          dirty: false,
          loading: false,
          saving: false,
          conflict: false,
          error: null,
          mtimeMs: null,
          editable: null,
          renderAs: null,
          truncated: false,
          isBinary: false,
          mimeType: null,
          size: null,
          saveError: null,
          errorDetail: null,
        };
      });
    const mappedActiveTabId = idMap.get(rootState.activeTabId) ?? rootState.activeTabId;
    this.activeTabId = this.tabs.some((tab) => tab.id === mappedActiveTabId)
      ? mappedActiveTabId
      : (this.tabs[0]?.id ?? null);
  }

  /**
   * Open a file tab (or select it if already open).
   * Returns the tab object.
   */
  openFile(filePath, metadata = {}) {
    const normalizedPath = this._normalizePath(filePath);
    const tabId = `file:${normalizedPath}`;

    const existing = this.tabs.find(
      (tab) =>
        tab.id === tabId || (tab.kind === "file" && sameLocalPath(tab.filePath, normalizedPath)),
    );
    if (existing) {
      this.activeTabId = existing.id;
      this.persist();
      this._notify();
      return existing;
    }

    const tab = {
      id: tabId,
      kind: "file",
      filePath: normalizedPath,
      fileName: metadata.fileName || basenameLocalPath(normalizedPath) || normalizedPath,
      mode: metadata.mode || "preview",
      content: null,
      originalContent: null,
      dirty: false,
      loading: Boolean(metadata.loading),
      saving: false,
      conflict: false,
      error: null,
      mtimeMs: null,
      editable: metadata.editable ?? null,
      renderAs: metadata.renderAs ?? null,
      truncated: Boolean(metadata.truncated),
      isBinary: Boolean(metadata.isBinary),
      mimeType: metadata.mimeType || null,
      size: metadata.size ?? null,
      saveError: null,
      errorDetail: null,
    };

    this.tabs.push(tab);
    this.activeTabId = tabId;
    this._notify();
    this.persist();
    return tab;
  }

  /**
   * Select a tab by id. Returns true if the tab exists and was selected.
   */
  selectTab(tabId) {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab) return false;
    this.activeTabId = tabId;
    this.persist();
    this._notify();
    return true;
  }

  /**
   * Update a tab with a patch object. Only known fields are updated.
   * Returns true if the tab was found.
   */
  updateTab(tabId, patch) {
    const idx = this.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return false;
    this.tabs[idx] = { ...this.tabs[idx], ...patch };
    this._notify();
    return true;
  }

  getTab(tabId) {
    return this.tabs.find((t) => t.id === tabId) || null;
  }

  getTabs() {
    return [...this.tabs];
  }

  /**
   * Whether any persisted tabs exist for the given workspace root, without
   * loading or switching the active state. Lets callers decide whether a
   * cross-workspace switch should immediately collapse the editor panel
   * (target has no persisted tabs) instead of waiting for the authoritative
   * setWorkspaceRoot driven by mirror_sync.
   */
  hasTabsForRoot(workspaceRoot) {
    const normalized = this._normalizeRoot(workspaceRoot);
    if (!normalized) return false;
    const snapshot = this._readSnapshot();
    if (!snapshot) return false;
    const rootState = snapshot.byRoot?.[normalized];
    return Array.isArray(rootState?.tabs) && rootState.tabs.length > 0;
  }

  getActiveTab() {
    if (!this.activeTabId) return null;
    return this.getTab(this.activeTabId);
  }

  /**
   * Close a tab. Returns the next tab id to activate, or null if no tabs remain.
   */
  closeTab(tabId) {
    const idx = this.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return { closed: false, nextTabId: null };

    this.tabs.splice(idx, 1);

    let nextTabId = null;
    if (this.activeTabId === tabId) {
      // Prefer right neighbor, then left neighbor.
      if (this.tabs.length > 0) {
        const nextIdx = Math.min(idx, this.tabs.length - 1);
        nextTabId = this.tabs[nextIdx].id;
      }
      this.activeTabId = nextTabId;
    } else {
      // If the closed tab wasn't active, keep current selection.
      nextTabId = this.activeTabId;
    }

    this._notify();
    this.persist();
    return { closed: true, nextTabId };
  }

  /**
   * Move every file tab that lives at or under `oldPath` to the matching
   * position under `newPath`. Used when the Files panel renames a file or a
   * directory: the bytes are unchanged, only the path is. Returns how many
   * tabs were retargeted.
   */
  renamePathPrefix(oldPath, newPath) {
    const from = this._normalizePath(oldPath);
    const to = this._normalizePath(newPath);
    if (!from || !to || sameLocalPath(from, to)) return 0;
    const base = to.endsWith("/") ? to : `${to}/`;
    const rewrittenIds = new Map();
    this.tabs = this.tabs.map((tab) => {
      if (tab.kind !== "file") return tab;
      const relative = relativeLocalPath(tab.filePath, from);
      if (relative === null) return tab;
      const nextPath = relative ? `${base}${relative}` : to;
      const nextId = `file:${nextPath}`;
      rewrittenIds.set(tab.id, nextId);
      return {
        ...tab,
        id: nextId,
        filePath: nextPath,
        fileName: basenameLocalPath(nextPath) || nextPath,
      };
    });
    if (rewrittenIds.size === 0) return 0;
    // The active tab is a rewritten tab too; its id changed with its path.
    this.activeTabId = rewrittenIds.get(this.activeTabId) ?? this.activeTabId;
    this.persist();
    this._notify();
    return rewrittenIds.size;
  }

  /**
   * Close every file tab at or under `path`, for a path that no longer exists.
   */
  closePathPrefix(path) {
    const prefix = this._normalizePath(path);
    if (!prefix) return 0;
    const doomed = this.tabs.filter(
      (tab) => tab.kind === "file" && relativeLocalPath(tab.filePath, prefix) !== null,
    );
    for (const tab of doomed) this.closeTab(tab.id);
    return doomed.length;
  }

  /**
   * Open a browser tab (spec 2026-09-22) pointing at `url`. For office
   * files, `file` is the workspace file the watch server renders; the URL
   * then refreshes when the tab is reopened via the office entry point.
   */
  openBrowserTab(url, { file, fileName } = {}) {
    const filePath = typeof file === "string" && file ? normalizeLocalPath(file) || file : "";
    const tabId = `browser:${filePath || url}`;
    const existing = this.tabs.find(
      (tab) =>
        tab.id === tabId ||
        (filePath && tab.kind === "browser" && sameLocalPath(tab.filePath, filePath)),
    );
    if (existing) {
      if (url !== existing.url) this.updateTab(existing.id, { url });
      this.activeTabId = existing.id;
      this.persist();
      this._notify();
      // updateTab replaces the tab object; return the fresh instance.
      return this.getTab(existing.id);
    }
    const tab = {
      id: tabId,
      kind: "browser",
      url,
      filePath: filePath || url,
      fileName: fileName || hostOf(url) || url,
      mode: "preview",
      content: null,
      originalContent: null,
      dirty: false,
      loading: false,
      saving: false,
      conflict: false,
      error: null,
      mtimeMs: null,
      editable: null,
      renderAs: null,
      truncated: false,
      isBinary: false,
      mimeType: null,
      size: null,
      saveError: null,
      errorDetail: null,
    };
    this.tabs.push(tab);
    this.activeTabId = tabId;
    this.persist();
    this._notify();
    return tab;
  }

  /** Subscribe to state changes. Returns an unsubscribe function. */
  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  /**
   * Persist the current state (sans dirty content) to storage.
   */
  persist() {
    if (!this.storage || !this.workspaceRoot) return;

    const snapshot = this._readSnapshot() || { byRoot: {} };

    snapshot.byRoot[this.workspaceRoot] = {
      tabs: this.tabs.map((t) => ({
        id: t.id,
        kind: t.kind,
        filePath: t.filePath,
        fileName: t.fileName,
        mode: t.mode,
        ...(t.url ? { url: t.url } : {}),
      })),
      activeTabId: this.activeTabId,
      touchedAt: Date.now(),
    };

    // Clamp to 20 most recently touched roots.
    const entries = Object.entries(snapshot.byRoot);
    if (entries.length > 20) {
      entries.sort((a, b) => (b[1].touchedAt || 0) - (a[1].touchedAt || 0));
      snapshot.byRoot = Object.fromEntries(entries.slice(0, 20));
    }

    try {
      this.storage.setItem(this.storageKey, JSON.stringify(snapshot));
    } catch {
      // Storage full or unavailable — non-fatal.
    }
  }

  // ─── Private helpers ────────────────────────────────────────────────

  _normalizeRoot(root) {
    if (typeof root !== "string") return "";
    return normalizeLocalPath(root) || "/";
  }

  _normalizePath(filePath) {
    return normalizeLocalPath(filePath);
  }

  _readSnapshot() {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !parsed.byRoot) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  _notify() {
    for (const listener of this._listeners) {
      try {
        listener();
      } catch {
        // Listener error — non-fatal.
      }
    }
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
