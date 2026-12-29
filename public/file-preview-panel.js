// ABOUTME: Coordinates file preview tabs, transient chat tabs, and panel layout.
// ABOUTME: Owns dirty-buffer settlement, renderer lifecycle, and tab interactions.

/**
 * File Preview Panel — orchestrator module.
 *
 * Owns panel lifecycle, tab bar rendering, active-tab selection, panel
 * enlarge/collapse, splitter behavior, dirty/save/auto-save/conflict flows,
 * floating toolbar, and renderer mounting. Does NOT own directory listing,
 * Markdown parsing, or CodeMirror configuration.
 */

import {
  closePane,
  hideAllPanes,
  showPane,
  syncPane,
} from "./browser-pane/browser-pane-manager.js";
import { createBrowserTabRenderer } from "./browser-pane/browser-tab-renderer.js";
import { classifyFilePath } from "./file-language.js";
import { createFileRenderer } from "./file-preview-renderers.js";
import { FileTabState } from "./file-tab-state.js";
import { createFileTypeIcon } from "./file-type-icons.js";
import { createGitDiffRenderer } from "./git-diff-renderer.js";
import { onLocaleChange, t } from "./i18n.js";
import { createIcon, setButtonIcon } from "./icons.js";
import {
  localPathKey,
  normalizeLocalPath,
  relativeLocalPath,
  sameLocalPath,
} from "./workspace/path-utils.js";

/** Full-window host overlays (all toggle a `hidden` class on themselves).
 * Native panes must hide while any of them is up — z-index cannot lift
 * host DOM above the OS-level child webviews. */
const FULL_WINDOW_OVERLAY_SELECTORS = [
  "#settings-panel",
  "#dialog-container",
  "#session-search-overlay",
  "#lan-qr-modal",
];

const AUTO_SAVE_DELAY = 1500;
const DEFAULT_PANEL_RATIO = 0.42;
const MIN_PANEL_WIDTH = 320;

function appendCloseIcon(button) {
  setButtonIcon(button, "x", { size: 10 });
}

function appendTabBarActionIcon(button, icon) {
  if (icon === "chat-plus") button.appendChild(createIcon("message-square-plus", { size: 14 }));
}

function standardBase64(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
}

export class FilePreviewPanel {
  constructor({
    panel,
    resizer,
    tabBar,
    content,
    mainContainer,
    onOpenDesktop,
    onCopyText,
    onStateChange,
    confirmDirty,
    resolveConflict,
    storage,
    transport,
    workspaceRoot,
    maxWidthPx,
  } = {}) {
    this.panel = panel;
    // Injected budget (px) keeping the chat column at its own minimum; the
    // ratio cap alone let the preview eat the conversation on a wide window.
    this.maxWidthPx = typeof maxWidthPx === "function" ? maxWidthPx : null;
    this.resizer = resizer;
    this.tabBar = tabBar;
    this.content = content;
    this.mainContainer = mainContainer;
    // The content region is the single tabpanel for every tab strip tab. It
    // swaps which content is visible on activation rather than rendering one
    // panel per tab, so the panel role + label live here permanently.
    if (this.content) {
      this.content.setAttribute("role", "tabpanel");
      if (!this.content.id) this.content.id = "file-preview-tabpanel";
      this.content.setAttribute("aria-label", t("files.preview.tabpanelLabel"));
    }
    this.onOpenDesktop = onOpenDesktop || (() => {});
    this.transport = transport || null;
    this.onCopyText = onCopyText || ((text) => navigator.clipboard?.writeText(text));
    this.onStateChange = onStateChange || (() => {});
    this.confirmDirty = confirmDirty || ((tabs, reason) => this._showDirtyDialog(tabs, reason));
    this.resolveConflict = resolveConflict || ((tab) => this._showConflictDialog(tab));

    if (storage !== undefined) {
      this.storage = storage;
    } else {
      try {
        this.storage = globalThis.window?.localStorage ?? null;
      } catch {
        this.storage = null;
      }
    }
    this.state = new FileTabState({ storage: this.storage });
    this.currentRenderer = null;
    this.workspaceRoot = normalizeLocalPath(workspaceRoot) || "";
    this.loadTokens = new Map();
    // Authenticated raw bytes cached per tab (data URLs for img/pdf.js).
    this.rawDataUrls = new Map();
    this.loadAbortControllers = new Map();
    this.savePromises = new Map();
    this.autoSaveTimers = new Map();
    this.autoSaveEnabled = true;
    this.wrapLines = false;
    this.diffUnified = true;
    this.panelOpen = false;
    this.enlarged = false;
    this.panelRatio = DEFAULT_PANEL_RATIO;
    this.toolbarOpen = false;
    this.goToLineInputOpen = false;
    this.transientStatus = "";
    this.cleanupListeners = [];
    // A neighbouring panel moving this one (the file sidebar animating its
    // margin) shifts every rect without resizing anything, so no observer can
    // see it; the app announces when such a layout has settled.
    this._onLayoutSettled = () => this._syncActiveBrowserPane();
    window.addEventListener("picot-layout-settled", this._onLayoutSettled);
    // Full-window host overlays vs native child webviews: the panes always
    // paint above host DOM, so any overlay that covers the chat area must
    // hide them until it closes. Every root below toggles a `hidden` class
    // on itself; the lightbox appends itself to <body> instead, hence the
    // extra body childList observer.
    this._overlayObservers = [];
    for (const selector of FULL_WINDOW_OVERLAY_SELECTORS) {
      const el = document.querySelector(selector);
      if (!el) continue;
      const observer = new MutationObserver(() => this._syncOverlayPanes());
      observer.observe(el, { attributes: true, attributeFilter: ["class"] });
      this._overlayObservers.push(observer);
    }
    this._lightboxObserver = new MutationObserver(() => this._syncOverlayPanes());
    this._lightboxObserver.observe(document.body, { childList: true });
    this.activeDialogCancel = null;
    // Transient (non-file) content tabs — Side Chats — projected into the same
    // tab strip as file tabs but never persisted to FileTabState.
    this.transientTabs = new Map();
    this.diffTabs = new Map();
    // Discriminated active content: { kind: "file" | "transient", id } | null.
    this.activeContent = null;
    // Tab-bar actions (e.g. "New Side Chat") registered by an external manager.
    this.tabBarActions = new Map();
    this._interactionLocked = false;
    this._riskVersion = 0;

    this._restorePreferences();
    this._setupListeners();
    this._setupResizer();
    this._setupControls();
    this._unsubscribeLocale = onLocaleChange(() => {
      this._renderTabBar();
      this._renderToolbar();
    });
  }

  async setWorkspaceRoot(root) {
    const normalized = normalizeLocalPath(root) || "/";
    if (sameLocalPath(normalized, this.workspaceRoot)) return true;

    this._captureActiveRenderer();
    const dirtyTabs = this.state.getTabs().filter((tab) => tab.dirty);
    if (dirtyTabs.length > 0) {
      const settled = await this._settleDirtyTabs(dirtyTabs, "workspace");
      if (!settled) return false;
    }

    this._abortAllTabLoads();
    this._destroyRenderer();
    this.diffTabs.clear();
    this.workspaceRoot = normalized;
    this.state.load(normalized);
    this._renderTabBar();
    this._renderToolbar();

    if (this.state.getTabs().length === 0) {
      this.activeContent = null;
      this._closePanel();
      return true;
    }

    const activeTab = this.state.getActiveTab();
    this.activeContent = activeTab ? { kind: "file", id: activeTab.id } : null;
    // Defer opening the panel until the restored tab's content loads. During
    // a foreground workspace switch the persisted tabs can belong to a
    // workspace the current server is not scoped to, so the content fetch
    // returns 403; opening first would flash the panel open with a load
    // error before the authoritative state closes it again. Only open on a
    // successful load that is still the current workspace.
    if (activeTab) {
      const loaded = await this._loadTabContent(activeTab);
      if (loaded && sameLocalPath(this.workspaceRoot, normalized)) {
        this._openPanel();
      } else if (sameLocalPath(this.workspaceRoot, normalized)) {
        this.activeContent = null;
      }
    }
    return true;
  }

  async openFile(filePath, metadata = {}) {
    const normalizedPath = normalizeLocalPath(filePath);
    const existing = this.state
      .getTabs()
      .find((tab) => sameLocalPath(tab.filePath, normalizedPath));
    const currentTab = this.state.getActiveTab();
    if (this.activeContent?.kind === "transient") this._deactivateCurrent();

    if (existing) {
      if (currentTab?.id !== existing.id) {
        if (currentTab?.loading) this._abortTabLoad(currentTab.id);
        this._captureActiveRenderer();
        this.state.selectTab(existing.id);
        if (existing.content === null && existing.loading) {
          this._abortTabLoad(existing.id);
          this.state.updateTab(existing.id, { loading: false, error: null, errorDetail: null });
        }
      }
      this._openPanel();
      this._renderTabBar();
      const freshExisting = this.state.getTab(existing.id);
      if (freshExisting?.content === null && !freshExisting.loading) {
        await this._loadTabContent(freshExisting);
      } else if (currentTab?.id !== existing.id || !this.currentRenderer) {
        await this._mountRenderer(freshExisting);
      }
      this.activeContent = { kind: "file", id: existing.id };
      this._renderTabBar();
      return existing;
    }

    if (currentTab?.loading) this._abortTabLoad(currentTab.id);
    this._captureActiveRenderer();
    // Loading-neutral open: no editor mode, toolbar, or edit affordance
    // until the host response settles content and editability.
    const tab = this.state.openFile(normalizedPath, {
      ...metadata,
      mode: "preview",
      loading: true,
    });
    this._openPanel();
    this._renderTabBar();
    // Mount the loading presentation immediately; the settled response
    // replaces it (loading-neutral open, spec 2026-09-17).
    await this._mountRenderer(tab);
    await this._loadTabContent(tab);
    this.activeContent = { kind: "file", id: tab.id };
    this._renderTabBar();
    return tab;
  }

  /**
   * Open (or focus) a browser tab (spec 2026-09-22). Office tabs carry the
   * workspace file so their watch server lifecycle follows the tab.
   */
  async openBrowserTab(url, opts = {}) {
    const file = typeof opts.file === "string" && opts.file ? normalizeLocalPath(opts.file) : "";
    const options = file ? { ...opts, file } : opts;
    const existing = this.state
      .getTabs()
      .find(
        (tab) =>
          tab.kind === "browser" &&
          (file ? sameLocalPath(tab.filePath, file) : tab.id === `browser:${url}`),
      );
    if (this.activeContent?.kind === "transient") this._deactivateCurrent();
    if (existing && existing.id === this.state.activeTabId && this.currentRenderer) {
      this._openPanel();
      this._renderTabBar();
      return existing;
    }
    this._captureActiveRenderer();
    const tab = this.state.openBrowserTab(url, options);
    this._openPanel();
    this._renderTabBar();
    await this._mountRenderer(tab);
    this.activeContent = { kind: "file", id: tab.id };
    this._renderTabBar();
    return tab;
  }

  /**
   * Open a file the agent just wrote. Reloads an existing clean tab so the
   * live preview (including HTML iframes) picks up disk changes; leaves a
   * dirty tab alone aside from focusing it.
   */
  async revealWrite(filePath) {
    const normalizedPath = normalizeLocalPath(filePath);
    if (!normalizedPath) return null;
    const existing = this.state
      .getTabs()
      .find((tab) => sameLocalPath(tab.filePath, normalizedPath));
    if (!existing) {
      // New file: the turn-end chips row under the assistant message is the
      // entry point; writes never force the preview panel open.
      return null;
    }
    if (existing.dirty) {
      // The user is editing this file; focus it so the concurrent agent write
      // is noticed, but never overwrite unsaved edits.
      return this.openFile(normalizedPath);
    }
    // Existing clean tab: silently reload from disk (hot-refresh an HTML
    // iframe, refresh text) without forcing the panel open or stealing the
    // active tab.
    await this._reloadTab(existing.id, { skipConfirmation: true });
    return this.state.getTab(existing.id);
  }

  async closePanel() {
    this._captureActiveRenderer();
    const dirtyTabs = this.state.getTabs().filter((tab) => tab.dirty);
    if (dirtyTabs.length > 0) {
      const settled = await this._settleDirtyTabs(dirtyTabs, "panel");
      if (!settled) return false;
    }
    this._closePanel();
    return true;
  }

  /**
   * Close every file and diff tab after one shared dirty-changes confirmation.
   * Side Chat (transient) tabs are live chat surfaces with their own close
   * semantics, so they stay; when one remains the panel keeps showing it, and
   * otherwise the panel hides itself.
   */
  async closeAllTabs() {
    if (this.state.getTabs().length === 0 && this.diffTabs.size === 0) return false;
    this._captureActiveRenderer();
    const dirtyTabs = this.state.getTabs().filter((tab) => tab.dirty);
    if (dirtyTabs.length > 0) {
      const settled = await this._settleDirtyTabs(dirtyTabs, "panel");
      if (!settled) return false;
    }

    if (this.activeContent?.kind === "file") this._destroyRenderer();
    else this._deactivateCurrent();

    for (const tab of this.state.getTabs()) {
      if (tab.kind === "browser") this._teardownBrowserTab(tab);
      this._clearAutoSave(tab.id);
      this._abortTabLoad(tab.id);
      this.loadTokens.delete(tab.id);
      this.state.closeTab(tab.id);
    }
    this.diffTabs.clear();

    const remainingTransient = Array.from(this.transientTabs.keys()).pop() || null;
    if (remainingTransient) {
      this.activateContent({ kind: "transient", id: remainingTransient });
    } else {
      this.activeContent = null;
      this._closePanel();
    }
    this._renderTabBar();
    this._renderToolbar();
    return true;
  }

  enlarge() {
    this.enlarged = true;
    this.panel.classList.add("enlarged");
    this.panel.classList.remove("collapsed");
    if (this.mainContainer) this.mainContainer.classList.add("preview-enlarged");
    this._savePreferences();
    this._updateControlButtons();
    this._syncActiveBrowserPaneAfterLayout();
  }

  collapse() {
    this.enlarged = false;
    this.panel.classList.remove("enlarged");
    if (this.mainContainer) this.mainContainer.classList.remove("preview-enlarged");
    this._savePreferences();
    this._updateControlButtons();
    this._updatePanelWidth();
    this._syncActiveBrowserPaneAfterLayout();
  }

  destroy() {
    window.removeEventListener("picot-layout-settled", this._onLayoutSettled);
    for (const observer of this._overlayObservers ?? []) observer.disconnect();
    this._overlayObservers = [];
    this._lightboxObserver?.disconnect();
    this._lightboxObserver = null;
    this._cancelPaneLayoutSync?.();
    this._cancelPaneLayoutSync = null;
    for (const timer of this.autoSaveTimers.values()) clearTimeout(timer);
    this.autoSaveTimers.clear();
    this._abortAllTabLoads();
    this.loadTokens.clear();
    this.rawDataUrls.clear();
    // Panes die with the panel; the office watch servers must die too, or
    // closing a workspace window leaves officecli processes (and their
    // ports) alive for the rest of the app's life.
    const stoppedWatches = new Set();
    for (const tab of this.state.getTabs()) {
      if (tab.kind !== "browser") continue;
      closePane(tab.id, this.transport);
      const watchKey = tab.filePath ? localPathKey(tab.filePath) : "";
      if (tab.filePath && tab.filePath !== tab.url && !stoppedWatches.has(watchKey)) {
        stoppedWatches.add(watchKey);
        this.transport?.officecliWatchStop?.({ file: tab.filePath }).catch(() => {});
      }
    }
    this._destroyRenderer();
    this.activeDialogCancel?.();
    this.activeDialogCancel = null;

    for (const cleanup of this.cleanupListeners.splice(0)) cleanup();
    this._unsubscribeState?.();
    this._unsubscribeLocale?.();
  }

  // ── Transient content tabs + close-risk participant APIs ────────────────

  openDiff(descriptor) {
    const id = "git-diff";
    const diffDescriptor = { ...descriptor, unified: descriptor.unified ?? this.diffUnified, id };
    this.diffUnified = diffDescriptor.unified;
    this.diffTabs.set(id, diffDescriptor);
    this._deactivateCurrent();
    this.activeContent = { kind: "diff", id };
    this._destroyRenderer();
    this.currentRenderer = createGitDiffRenderer({ ...diffDescriptor, wrapLines: this.wrapLines });
    this.currentRenderer.mount(this.content);
    this._openPanel();
    this._renderTabBar();
    this._renderToolbar();
    return id;
  }

  registerTransientTab(descriptor) {
    if (!descriptor?.id) return;
    this.transientTabs.set(descriptor.id, { ...descriptor });
    this._renderTabBar();
  }

  updateTransientTab(id, visualState = {}) {
    const entry = this.transientTabs.get(id);
    if (!entry) return;
    Object.assign(entry, visualState);
    this._renderTabBar();
  }

  activateContent({ kind, id } = {}) {
    if (kind !== "file" && kind !== "transient" && kind !== "diff") return;
    if (kind === "diff") {
      const descriptor = this.diffTabs.get(id);
      if (descriptor) this.openDiff(descriptor);
      return;
    }
    if (kind === "transient") {
      const entry = this.transientTabs.get(id);
      if (!entry) return;
      this._deactivateCurrent();
      if (this.content && entry.contentElement) {
        this.content.appendChild(entry.contentElement);
      }
      entry.onActivate?.();
      this.activeContent = { kind: "transient", id };
      this._openPanel();
      this._renderTabBar();
      this._renderToolbar();
    } else {
      this._deactivateCurrent();
      void this._selectTab(id).then(() => {
        this.activeContent = { kind: "file", id };
        this._notifyStateChange();
        this._renderTabBar();
      });
    }
  }

  requestCloseTransientTab(id) {
    const entry = this.transientTabs.get(id);
    return entry?.onRequestClose?.();
  }

  closeDiffTab(id) {
    if (!this.diffTabs.has(id)) return false;
    const wasActive = this.activeContent?.kind === "diff" && this.activeContent.id === id;
    const ids = Array.from(this.diffTabs.keys());
    const index = ids.indexOf(id);
    this.diffTabs.delete(id);
    if (wasActive) {
      this._deactivateCurrent();
      const next = ids[index + 1] || ids[index - 1];
      if (next) this.activateContent({ kind: "diff", id: next });
      else if (this.state.getActiveTab())
        this.activateContent({ kind: "file", id: this.state.activeTabId });
      else this._closePanel();
    }
    this._renderTabBar();
    return true;
  }

  unregisterTransientTab(id) {
    const entry = this.transientTabs.get(id);
    if (!entry) return;
    const wasActive = this.activeContent?.kind === "transient" && this.activeContent.id === id;
    const transientOrder = Array.from(this.transientTabs.keys());
    const closedIndex = transientOrder.indexOf(id);
    if (wasActive) this._deactivateCurrent();
    this.transientTabs.delete(id);
    this._renderTabBar();
    if (wasActive) {
      const nextTransient =
        transientOrder[closedIndex + 1] || transientOrder[closedIndex - 1] || null;
      if (nextTransient) {
        this.activateContent({ kind: "transient", id: nextTransient });
        Array.from(this.tabBar?.querySelectorAll("[data-transient-id]") || [])
          .find((tab) => tab.dataset.transientId === nextTransient)
          ?.focus();
      } else if (this.state.getActiveTab()) {
        this.activateContent({ kind: "file", id: this.state.activeTabId });
      } else {
        document.getElementById("side-chat-btn")?.focus();
      }
    }
    // If no tabs remain, hide the panel.
    if (this.transientTabs.size === 0 && this.state.getTabs().length === 0) {
      this._closePanel();
    }
  }

  showPanel() {
    this._openPanel();
  }

  hidePanel() {
    this._closePanel();
  }

  /**
   * Whether the given workspace has any persisted file tabs in storage, without
   * switching the active state. See FileTabState.hasTabsForRoot.
   */
  hasPersistedTabs(workspaceRoot) {
    return this.state.hasTabsForRoot?.(workspaceRoot) ?? false;
  }

  // Close-risk participant contract consumed by the window close coordinator.
  getCloseRisk() {
    this._riskVersion += 1;
    return {
      version: 3,
      riskVersion: this._riskVersion,
      dirtyFiles: this.state
        .getTabs()
        .filter((tab) => tab.dirty)
        .map((tab) => ({ id: tab.id, name: tab.fileName })),
    };
  }

  setInteractionLocked(locked) {
    this._interactionLocked = Boolean(locked);
    if (this.content) this.content.inert = this._interactionLocked;
    this._renderTabBar();
  }

  async settleCloseRisk(decision) {
    if (decision === "cancel") return this.getCloseRisk();
    const dirtyTabs = this.state.getTabs().filter((tab) => tab.dirty);
    if (dirtyTabs.length === 0) return this.getCloseRisk();
    if (decision === "discard") {
      for (const tab of dirtyTabs) {
        this.state.updateTab(tab.id, { content: tab.originalContent ?? "", dirty: false });
      }
      return this.getCloseRisk();
    }
    // decision === "save": flush every dirty tab.
    for (const tab of dirtyTabs) {
      await this._saveTab(tab.id).catch(() => {});
    }
    return this.getCloseRisk();
  }

  // Tab-bar action adapter so an external manager (SideChatManager) can place a
  // control (e.g. "New Side Chat") inside the tab strip without owning DOM.
  registerTabBarAction(actionId, { label, labelKey, onClick, icon = "" } = {}) {
    if (!actionId) return;
    this.tabBarActions.set(actionId, {
      label,
      labelKey,
      onClick,
      icon,
      enabled: true,
      visible: true,
      disabledReason: "",
    });
    this._renderTabBar();
  }

  setTabBarActionEnabled(actionId, enabled, disabledReason = "") {
    const action = this.tabBarActions.get(actionId);
    if (!action) return;
    action.enabled = Boolean(enabled);
    action.disabledReason = disabledReason;
    this._renderTabBar();
  }

  setTabBarActionVisible(actionId, visible) {
    const action = this.tabBarActions.get(actionId);
    if (!action) return;
    action.visible = Boolean(visible);
    this._renderTabBar();
  }

  _deactivateCurrent() {
    if (this.activeContent?.kind === "transient") {
      const entry = this.transientTabs.get(this.activeContent.id);
      entry?.onDeactivate?.();
      entry?.contentElement?.remove();
    } else if (this.activeContent?.kind === "file" || this.currentRenderer) {
      this._captureActiveRenderer();
      this._destroyRenderer();
      // Match the transient branch's element removal: clear any file renderer
      // DOM left in the content node so it cannot overlap a subsequently
      // mounted transient (Side Chat) view. _mountRenderer already does this
      // before re-mounting a file; only the deactivation path was missing it.
      this.content?.replaceChildren();
    }
    this.activeContent = null;
  }

  _notifyStateChange() {
    this.onStateChange({
      panelOpen: this.panelOpen,
      activeContent: this.activeContent,
    });
  }

  _openPanel() {
    this.panelOpen = true;
    this.panel?.classList.remove("collapsed");
    this.resizer?.classList.remove("collapsed");
    this._updatePanelWidth();
    this._updateControlButtons();
    this._renderToolbar();
    this._notifyStateChange();
  }

  _closePanel() {
    this.panelOpen = false;
    this.enlarged = false;
    this.panel?.classList.add("collapsed");
    this.panel?.classList.remove("enlarged");
    // Native child webviews float above the host DOM; CSS collapse cannot
    // hide them. Hide every pane before tearing down the active renderer.
    hideAllPanes();
    this.resizer?.classList.add("collapsed");
    this.mainContainer?.classList.remove("preview-enlarged");
    if (this.activeContent) this._deactivateCurrent();
    this._destroyRenderer();
    this.content?.replaceChildren();
    this._updateControlButtons();
    this._renderToolbar();
    this._notifyStateChange();
  }

  _destroyRenderer() {
    if (!this.currentRenderer) return;
    // Browser renderers keep their native webview alive across tab switches;
    // file renderers tear down completely.
    if (typeof this.currentRenderer.detach === "function") {
      this.currentRenderer.detach();
    } else {
      this.currentRenderer.destroy();
    }
    this.currentRenderer = null;
  }

  _captureActiveRenderer() {
    const tab = this.state.getActiveTab();
    const value = this.currentRenderer?.getValue?.();
    if (!tab || typeof value !== "string" || value === tab.content) return;
    this.state.updateTab(tab.id, {
      content: value,
      dirty: value !== (tab.originalContent ?? ""),
    });
  }

  _updateControlButtons() {
    const enlargeBtn = document.getElementById("file-preview-enlarge");
    const collapseBtn = document.getElementById("file-preview-collapse");
    enlargeBtn?.classList.toggle("hidden", this.enlarged);
    collapseBtn?.classList.toggle("hidden", !this.enlarged);
  }

  /** Re-push the active browser pane's rect after an external layout shift. */
  _syncActiveBrowserPane() {
    const tab = this.state.getActiveTab();
    if (tab?.kind === "browser") void syncPane(tab.id).catch(() => {});
  }

  /** Hide the native panes while any full-window overlay is up; restore the
   * active one only once every overlay is down again. */
  _syncOverlayPanes() {
    const overlayUp =
      FULL_WINDOW_OVERLAY_SELECTORS.some((selector) => {
        const el = document.querySelector(selector);
        return el !== null && !el.classList.contains("hidden");
      }) ||
      [...document.body.children].some((el) => el.classList?.contains("image-lightbox-overlay"));
    if (overlayUp) {
      hideAllPanes();
      return;
    }
    const tab = this.state.getActiveTab();
    if (this.panelOpen && tab?.kind === "browser") {
      showPane(tab.id, true);
      void syncPane(tab.id).catch(() => {});
    }
  }

  _syncActiveBrowserPaneAfterLayout() {
    const tab = this.state.getActiveTab();
    if (tab?.kind !== "browser") return;
    this._cancelPaneLayoutSync?.();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      this.panel?.removeEventListener("transitionend", onTransitionEnd);
      this._cancelPaneLayoutSync = null;
      void syncPane(tab.id).catch(() => {});
    };
    const onTransitionEnd = (event) => {
      if (
        event.target === this.panel &&
        (event.propertyName === "width" || event.propertyName === "flex-basis")
      ) {
        finish();
      }
    };
    const timeoutId = setTimeout(finish, 200);
    this.panel?.addEventListener("transitionend", onTransitionEnd);
    this._cancelPaneLayoutSync = () => {
      settled = true;
      clearTimeout(timeoutId);
      this.panel?.removeEventListener("transitionend", onTransitionEnd);
    };
  }

  _availableWidth() {
    const layoutWidth = this.panel?.parentElement?.offsetWidth || 0;
    const combinedWidth = (this.mainContainer?.offsetWidth || 0) + (this.panel?.offsetWidth || 0);
    return layoutWidth || combinedWidth || this.mainContainer?.offsetWidth || 800;
  }

  _maxPanelWidth() {
    const ratioMax = this._availableWidth() * 0.7;
    const budget = this.maxWidthPx?.() ?? 0;
    return budget > 0 ? Math.min(ratioMax, budget) : ratioMax;
  }

  _applyPanelWidth(width) {
    const totalWidth = this._availableWidth();
    const maxWidth = Math.max(1, this._maxPanelWidth());
    const minWidth = Math.min(MIN_PANEL_WIDTH, maxWidth);
    const clampedWidth = Math.max(minWidth, Math.min(maxWidth, width));
    this.panelRatio = clampedWidth / totalWidth;
    this.panel.style.width = `${Math.round(clampedWidth)}px`;
    this.panel.style.flexBasis = `${Math.round(clampedWidth)}px`;
    this.resizer?.setAttribute("aria-valuenow", String(Math.round(this.panelRatio * 100)));
  }

  _updatePanelWidth() {
    if (!this.panel || this.enlarged) return;
    this._applyPanelWidth(this._availableWidth() * this.panelRatio);
  }

  _createTabElement({
    kind,
    id,
    label,
    title,
    icon,
    iconIsElement,
    dirty,
    conflict,
    isActive,
    onActivate,
    onClose,
  }) {
    // Standard tabs pattern: the tab element carries role="tab" and roving
    // tabindex. The close action is a sibling button (not a descendant), so
    // the tab element has no interactive descendants — Enter/Space activation
    // and keyboard close never conflict. Both controls live inside a shared
    // item wrapper that only groups them visually.
    //
    // The close button is overlaid on the type glyph (CSS) and swaps the glyph
    // for an X on hover/focus: one affordance instead of a glyph plus a
    // trailing X, and no second control competing with the tab for space.
    const item = document.createElement("div");
    item.className = "file-preview-tab-item";

    const tabEl = document.createElement("button");
    tabEl.type = "button";
    tabEl.className = `file-preview-tab ${kind}-tab${isActive ? " active" : ""}`;
    tabEl.dataset[kind === "diff" ? "diffId" : kind === "transient" ? "transientId" : "tabId"] = id;
    tabEl.setAttribute("role", "tab");
    tabEl.setAttribute("aria-selected", String(isActive));
    tabEl.setAttribute("aria-controls", "file-preview-tabpanel");
    tabEl.setAttribute("tabindex", isActive ? "0" : "-1");
    if (title) tabEl.title = title;
    tabEl.disabled = this._interactionLocked;

    if (icon) {
      const iconEl = document.createElement("span");
      iconEl.className = "file-preview-tab-icon";
      iconEl.setAttribute("aria-hidden", "true");
      if (iconIsElement && icon instanceof Node) {
        iconEl.appendChild(icon);
      } else {
        iconEl.textContent = icon;
      }
      tabEl.appendChild(iconEl);
    }

    const name = document.createElement("span");
    name.className = "file-preview-tab-name";
    name.textContent = label;
    if (title) name.title = title;
    tabEl.appendChild(name);

    if (dirty) {
      const dot = document.createElement("span");
      dot.className = "file-preview-tab-dirty";
      dot.textContent = "●";
      dot.title = t("files.unsaved.title");
      dot.setAttribute("aria-label", t("files.unsaved.title"));
      tabEl.appendChild(dot);
    }
    if (conflict) {
      const warning = document.createElement("span");
      warning.className = "file-preview-tab-conflict";
      warning.textContent = "⚠";
      warning.title = t("files.preview.conflict");
      warning.setAttribute("aria-label", t("files.preview.conflict"));
      tabEl.appendChild(warning);
    }

    tabEl.addEventListener("click", () => onActivate());
    tabEl.addEventListener("keydown", (event) => this._onTabKeydown(event));

    item.appendChild(tabEl);

    const closeBtn = document.createElement("button");
    closeBtn.className = "file-preview-tab-close";
    closeBtn.type = "button";
    closeBtn.title = t("files.preview.closeTab");
    closeBtn.setAttribute("aria-label", t("files.preview.closeTab"));
    closeBtn.disabled = this._interactionLocked;
    appendCloseIcon(closeBtn);
    closeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      onClose();
    });
    item.appendChild(closeBtn);

    return { item, tabEl };
  }

  /** Side Chat (transient) tabs reuse the main session tab DOM/CSS contract. */
  _createTransientTabElement({ id, entry, isActive }) {
    const title = entry.title || "";
    const fullTitle = entry.fullTitle || title;
    const item = document.createElement("div");
    item.className = "chat-tab-item transient-tab-item";
    item.classList.toggle("active", isActive);

    const tabEl = document.createElement("button");
    tabEl.type = "button";
    tabEl.className = "chat-tab";
    tabEl.dataset.transientId = id;
    tabEl.setAttribute("role", "tab");
    tabEl.setAttribute("aria-selected", String(isActive));
    tabEl.setAttribute("aria-controls", "file-preview-tabpanel");
    tabEl.setAttribute("tabindex", isActive ? "0" : "-1");
    if (fullTitle) tabEl.title = fullTitle;
    tabEl.disabled = this._interactionLocked;

    const state = entry.status === "streaming" ? "working" : entry.unread ? "unread" : "idle";
    const statusLabel =
      state === "working"
        ? t("ephemeral.generating")
        : state === "unread"
          ? t("ephemeral.unread")
          : t("tabs.status.idle");
    const status = document.createElement("span");
    status.className = "chat-tab-status";
    status.dataset.state = state;
    status.setAttribute("aria-label", statusLabel);
    status.title = statusLabel;
    tabEl.appendChild(status);

    const label = document.createElement("span");
    label.className = "chat-tab-label";
    label.textContent = title;
    if (fullTitle) label.title = fullTitle;
    tabEl.appendChild(label);

    tabEl.addEventListener("click", () => {
      if (!this._interactionLocked) this.activateContent({ kind: "transient", id });
    });
    tabEl.addEventListener("keydown", (event) => this._onTabKeydown(event));
    item.appendChild(tabEl);

    const closeBtn = document.createElement("button");
    closeBtn.className = "chat-tab-close";
    closeBtn.type = "button";
    const closeLabel = t("tabs.closeAction", { name: title || t("ephemeral.sideChat") });
    closeBtn.title = closeLabel;
    closeBtn.setAttribute("aria-label", closeLabel);
    closeBtn.disabled = this._interactionLocked;
    closeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      this.requestCloseTransientTab(id);
    });
    item.appendChild(closeBtn);

    return { item, tabEl };
  }

  _renderTabBar() {
    // Forced preview theme (Appearance) repaints preview surfaces only:
    // transient chat tabs (Side Chat) live inside this panel but follow the
    // app theme, so the palette swap is gated on a class toggled here from
    // the same state machine that owns content activation.
    const activeTab = this.state.getActiveTab();
    const activeType = activeTab ? classifyFilePath(activeTab.filePath).contentType : "";
    const sourcePreview =
      this.activeContent?.kind === "file" &&
      activeTab &&
      activeTab.renderAs !== "markdown" &&
      activeTab.kind !== "browser" &&
      ["text", "html"].includes(activeType);
    this.panel?.classList.toggle("preview-themed", Boolean(sourcePreview));
    if (!this.tabBar) return;
    this.tabBar.replaceChildren();
    this.tabBar.setAttribute("role", "tablist");

    for (const [id, entry] of this.diffTabs) {
      const isActive = this.activeContent?.kind === "diff" && this.activeContent.id === id;
      const { item, tabEl } = this._createTabElement({
        kind: "diff",
        id,
        label: entry.displayPath || "Diff",
        icon: this._getDiffIcon(),
        iconIsElement: true,
        isActive,
        onActivate: () => this.activateContent({ kind: "diff", id }),
        onClose: () => this.closeDiffTab(id),
      });
      this.tabBar.appendChild(item);
      // Expose the tab element for keyboard navigation; the item wrapper only
      // groups the tab and its close button.
      void tabEl;
    }

    // Transient (Side Chat) tabs render before file tabs and preserve
    // registration order. They are in-memory only — never FileTabState.
    for (const [id, entry] of this.transientTabs) {
      const isActive = this.activeContent?.kind === "transient" && this.activeContent.id === id;
      const { item } = this._createTransientTabElement({ id, entry, isActive });
      this.tabBar.appendChild(item);
    }

    for (const tab of this.state.getTabs()) {
      const isActive =
        this.activeContent?.kind === "file"
          ? this.activeContent.id === tab.id
          : this.activeContent == null && tab.id === this.state.activeTabId;
      const { item, tabEl } = this._createTabElement({
        kind: "file",
        id: tab.id,
        label: tab.fileName,
        title: tab.filePath,
        icon: tab.kind === "browser" ? this._getBrowserIcon() : this._getFileIcon(tab.fileName),
        iconIsElement: true,
        dirty: tab.dirty,
        conflict: tab.conflict,
        isActive,
        onActivate: () => {
          if (!this._interactionLocked) {
            void this._selectTab(tab.id).then(() => this._renderTabBar());
          }
        },
        onClose: () => void this._closeTab(tab.id),
      });
      // File tabs trigger re-render on activation, and the tab button now owns
      // the keyboard activation so Enter/Space are handled by the button itself.
      tabEl.addEventListener("keydown", (event) => {
        this._onTabKeydown(event);
      });
      this.tabBar.appendChild(item);
    }

    // Tab-bar actions (e.g. "New Side Chat") registered by an external manager.
    for (const [actionId, action] of this.tabBarActions) {
      if (action.visible === false) continue;
      const label = action.labelKey ? t(action.labelKey) : action.label || "";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `file-preview-tab-action${action.icon ? " icon-btn" : ""}`;
      btn.dataset.actionId = actionId;
      btn.setAttribute("aria-label", label);
      btn.title = action.disabledReason || label;
      if (action.icon) appendTabBarActionIcon(btn, action.icon);
      else btn.textContent = label;
      btn.disabled = !action.enabled || this._interactionLocked;
      btn.addEventListener("click", () => {
        if (action.enabled && !this._interactionLocked) action.onClick?.();
      });
      this.tabBar.appendChild(btn);
    }
    this._ensureRovingTabindex();
    // Close-all only makes sense while a file or diff tab exists; Side Chat
    // tabs are chat surfaces and stay out of its scope.
    this.controls?.closeAll?.classList.toggle(
      "hidden",
      this.state.getTabs().length === 0 && this.diffTabs.size === 0,
    );
  }

  _onTabKeydown(event) {
    if (this._interactionLocked) return;
    const tabs = Array.from(this.tabBar.querySelectorAll('[role="tab"]'));
    const current = tabs.indexOf(event.currentTarget);
    if (current < 0) return;
    let target = current;
    if (event.key === "ArrowRight") target = (current + 1) % tabs.length;
    else if (event.key === "ArrowLeft") target = (current - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") target = 0;
    else if (event.key === "End") target = tabs.length - 1;
    else return;
    event.preventDefault();
    const next = tabs[target];
    if (next) {
      next.focus();
      next.click();
      // Keep the focused tab visible when the tab strip overflows.
      next.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }

  // Roving tabindex: exactly one tab is in the tab order. If none is active,
  // make the first tab focusable so keyboard users can enter the strip.
  _ensureRovingTabindex() {
    if (!this.tabBar) return;
    const tabs = Array.from(this.tabBar.querySelectorAll('[role="tab"]'));
    if (tabs.length === 0) return;
    if (tabs.some((tab) => tab.getAttribute("tabindex") === "0")) return;
    tabs[0].setAttribute("tabindex", "0");
  }

  /**
   * The type glyph for a diff tab. Every tab needs one: the close button is
   * overlaid on the icon slot, so a tab without a glyph shows a bare X on
   * hover where its type icon should be.
   */
  _getDiffIcon() {
    const icon = createIcon("git-compare", { size: 14 });
    const span = document.createElement("span");
    span.className = "file-preview-tab-icon";
    span.setAttribute("aria-hidden", "true");
    if (icon) span.appendChild(icon);
    return span;
  }

  _getBrowserIcon() {
    const icon = document.createElement("span");
    icon.className = "file-tab-icon browser-tab-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "🌐";
    return icon;
  }

  _getFileIcon(fileName) {
    return createFileTypeIcon({ name: fileName });
  }

  async _selectTab(tabId) {
    const currentTab = this.state.getActiveTab();
    if (currentTab?.id === tabId) {
      // The file is already the persisted active tab, but a transient (Side
      // Chat) or diff view may be visually on top. Deactivate that overlay
      // and remount the file renderer so the content area reflects the tab.
      if (this.activeContent?.kind !== "file" || !this.currentRenderer) {
        this._deactivateCurrent();
        const tab = this.state.getTab(tabId);
        if (tab) await this._mountRenderer(tab);
      }
      this.activeContent = { kind: "file", id: tabId };
      return true;
    }
    if (this.activeContent?.kind === "transient") this._deactivateCurrent();
    if (currentTab?.loading) this._abortTabLoad(currentTab.id);
    this._captureActiveRenderer();
    if (!this.state.selectTab(tabId)) return false;

    const tab = this.state.getTab(tabId);
    if (!tab) return false;
    if (tab.content === null && !tab.loading) {
      await this._loadTabContent(tab);
    } else {
      await this._mountRenderer(tab);
    }
    this.activeContent = { kind: "file", id: tabId };
    return true;
  }

  /**
   * Retarget file tabs after the Files panel renamed `oldPath` to `newPath`.
   *
   * The bytes are the same file under a new name, so tabs are rewritten in
   * place: closing and reopening would drop the scroll position, the view mode,
   * and any unsaved edit that is still valid.
   */
  renameFilePathPrefix(oldPath, newPath) {
    if (this.state.renamePathPrefix(oldPath, newPath) === 0) return;
    const active = this.state.getActiveTab();
    if (active?.kind === "file" && this.activeContent?.kind === "file") {
      this.activeContent = { kind: "file", id: active.id };
      // The mounted renderer captured the old path; remount so a later save
      // writes to the file the user is actually looking at.
      void this._mountRenderer(active);
    }
    this._renderTabBar();
    this._updateControlButtons();
  }

  /**
   * Close every file tab at or under `path`, after the Files panel deleted it.
   *
   * No dirty prompt: the file is gone, so "save" is not an offer we can honour.
   * Discarding is the only truthful outcome.
   */
  async closeDeletedPathPrefix(path) {
    const prefix = normalizeLocalPath(path);
    if (!prefix) return;
    const doomed = this.state
      .getTabs()
      .filter((tab) => tab.kind === "file" && relativeLocalPath(tab.filePath, prefix) !== null);
    for (const tab of doomed) {
      if (tab.dirty) this.state.updateTab(tab.id, { dirty: false });
      await this._closeTab(tab.id);
    }
  }

  async _closeTab(tabId) {
    const tab = this.state.getTab(tabId);
    if (!tab) return false;
    if (tab.kind === "browser") this._teardownBrowserTab(tab);
    if (tab.id === this.state.activeTabId) this._captureActiveRenderer();

    const freshTab = this.state.getTab(tabId);
    if (freshTab?.dirty) {
      const settled = await this._settleDirtyTabs([freshTab], "tab");
      if (!settled) return false;
    }

    this._clearAutoSave(tabId);
    this._abortTabLoad(tabId);
    this.loadTokens.delete(tabId);
    const wasActive = this.state.activeTabId === tabId;
    if (wasActive) this._destroyRenderer();
    const result = this.state.closeTab(tabId);
    if (!result.closed) return false;

    if (result.nextTabId) {
      const nextTab = this.state.getTab(result.nextTabId);
      if (nextTab?.content === null && !nextTab.loading) {
        await this._loadTabContent(nextTab);
      } else if (wasActive && nextTab) {
        await this._mountRenderer(nextTab);
      }
      if (wasActive) {
        Array.from(this.tabBar?.querySelectorAll("[data-tab-id]") || [])
          .find((tab) => tab.dataset.tabId === result.nextTabId)
          ?.focus();
      }
    } else if (this.transientTabs.size > 0) {
      // The last file tab closed but a Side Chat (transient) tab remains:
      // keep the panel open and switch to the most recent transient tab.
      // Mirrors unregisterTransientTab's dual-empty check — only collapse
      // when neither file nor transient tabs remain.
      const lastTransient = Array.from(this.transientTabs.keys()).pop();
      if (lastTransient) {
        this.activateContent({ kind: "transient", id: lastTransient });
        Array.from(this.tabBar?.querySelectorAll("[data-transient-id]") || [])
          .find((tab) => tab.dataset.transientId === lastTransient)
          ?.focus();
      } else {
        this._closePanel();
        if (wasActive) document.getElementById("file-sidebar-toggle")?.focus();
      }
    } else if (this.diffTabs.size > 0) {
      // The last file tab closed but the Git diff tab remains: keep the panel
      // open and reactivate the diff view instead of collapsing.
      const lastDiff = Array.from(this.diffTabs.keys()).pop();
      if (lastDiff) {
        this.activateContent({ kind: "diff", id: lastDiff });
      } else {
        this._closePanel();
        if (wasActive) document.getElementById("file-sidebar-toggle")?.focus();
      }
    } else {
      this._closePanel();
      if (wasActive) document.getElementById("file-sidebar-toggle")?.focus();
    }
    return true;
  }

  /** Office upgrade flow (spec 2026-09-22 §4.4): markdown preview →
   * officecli watch → browser tab with annotation support. */
  async _openOfficeInBrowserTab(tab) {
    const relative = relativeLocalPath(tab.filePath, this.workspaceRoot);
    const absolute = relative === null ? tab.filePath : `${this.workspaceRoot}/${relative}`;
    try {
      const response = await this.transport.officecliWatchStart({ file: absolute });
      await this.openBrowserTab(response.url, { file: absolute, fileName: tab.fileName });
    } catch (error) {
      const message =
        error?.failure === "officecli_missing"
          ? t("files.browser.officecliMissing")
          : t("files.browser.watchStartFailed");
      window.dispatchEvent(new CustomEvent("picot-toast", { detail: { message } }));
    }
  }

  /** Close the pane and stop the office watch when its last tab closes. */
  _teardownBrowserTab(tab) {
    closePane(tab.id, this.transport);
    if (tab.filePath && tab.filePath !== tab.url) {
      const watchKey = localPathKey(tab.filePath);
      const watchStillUsed = this.state
        .getTabs()
        .some(
          (t) =>
            t.id !== tab.id &&
            t.kind === "browser" &&
            t.filePath &&
            localPathKey(t.filePath) === watchKey,
        );
      if (!watchStillUsed) {
        this.transport?.officecliWatchStop?.({ file: tab.filePath }).catch(() => {});
      }
    }
  }

  async _loadTabContent(tab) {
    this._abortTabLoad(tab.id);
    const token = (this.loadTokens.get(tab.id) || 0) + 1;
    this.loadTokens.set(tab.id, token);
    this.state.updateTab(tab.id, { loading: true, error: null, errorDetail: null });
    // A reload must drop cached raw bytes; the file may have changed.
    this.rawDataUrls.delete(tab.id);

    if (tab.kind === "browser") {
      // Browser tabs point at an external URL rendered by a native child
      // webview; there is no file content to load. Clear the loading flag:
      // a stuck flag makes the next mount short-circuit to "Loading…" and
      // never re-show the hidden native webview (annotation then no-ops).
      this.state.updateTab(tab.id, { loading: false });
      await this._mountIfActive(tab.id);
      return true;
    }

    const controller = new AbortController();
    this.loadAbortControllers.set(tab.id, controller);

    try {
      const relativePath = relativeLocalPath(tab.filePath, this.workspaceRoot);
      if (relativePath === null) throw new Error("File is outside workspace");
      if (!this.transport?.fileRead) throw new Error("Host file preview unavailable");
      const data = await this.transport.fileRead(relativePath, { signal: controller.signal });
      if (this.loadTokens.get(tab.id) !== token || !this.state.getTab(tab.id)) return false;
      const classification = classifyFilePath(tab.filePath);
      if (data.previewStatus === "conversionFailed") {
        this.state.updateTab(tab.id, {
          loading: false,
          content: null,
          originalContent: null,
          editable: false,
          mode: "preview",
          error: t("files.preview.unsupportedBinary"),
          errorDetail: null,
          isBinary: false,
        });
        await this._mountIfActive(tab.id);
        return false;
      }
      if (data.previewStatus === "ready") {
        // Trusted host directive: read-only converted Markdown, explicit on
        // every field so no editor affordance can flash first.
        this.state.updateTab(tab.id, {
          loading: false,
          content: data.content ?? "",
          originalContent: data.content ?? "",
          renderAs: "markdown",
          editable: false,
          mode: "preview",
          isBinary: false,
          truncated: false,
          dirty: false,
          error: null,
          errorDetail: null,
        });
        this.state.persist();
        await this._mountIfActive(tab.id);
        return true;
      }
      if (
        data.isBinary &&
        (classification.contentType === "text" || classification.contentType === "binary")
      ) {
        this.state.updateTab(tab.id, {
          loading: false,
          error: t("files.preview.unsupportedBinary"),
          errorDetail: null,
          isBinary: true,
          editable: false,
        });
        await this._mountIfActive(tab.id);
        return false;
      }

      const editable =
        data.editable !== false && classification.editable && !data.truncated && !data.isBinary;
      this.state.updateTab(tab.id, {
        loading: false,
        content: data.content ?? "",
        originalContent: data.content ?? "",
        renderAs: data.renderAs,
        mtimeMs: data.modifiedAtMs ?? data.mtimeMs,
        mimeType: data.mimeType,
        size: data.size,
        truncated: Boolean(data.truncated),
        isBinary: Boolean(data.isBinary),
        editable,
        dirty: false,
        conflict: false,
        saveError: null,
        error: null,
        errorDetail: null,
        // Loading-neutral open defaults to preview; the settled response
        // restores the classified edit default for editable text files.
        mode: editable
          ? tab.mode !== "preview"
            ? tab.mode
            : classification.contentType === "text"
              ? "edit"
              : "preview"
          : "preview",
      });
      this.state.persist();
      const settled = this.state.getTab(tab.id);
      if (settled?.editable) this._openToolbarForEditorTab(settled);
      await this._mountIfActive(tab.id);
      return true;
    } catch (error) {
      if (error?.name === "AbortError" || controller.signal.aborted) {
        if (this.loadTokens.get(tab.id) === token && this.state.getTab(tab.id)) {
          this.state.updateTab(tab.id, { loading: false, error: null, errorDetail: null });
        }
        return false;
      }
      if (this.loadTokens.get(tab.id) !== token || !this.state.getTab(tab.id)) return false;
      this.state.updateTab(tab.id, {
        loading: false,
        error: t("files.preview.loadError"),
        errorDetail: error instanceof Error ? error.message : String(error),
      });
      await this._mountIfActive(tab.id);
      return false;
    } finally {
      if (this.loadAbortControllers.get(tab.id) === controller) {
        this.loadAbortControllers.delete(tab.id);
      }
    }
  }

  _abortTabLoad(tabId) {
    if (!tabId) return;
    this.loadTokens.set(tabId, (this.loadTokens.get(tabId) || 0) + 1);
    const tab = this.state.getTab(tabId);
    if (tab?.content === null && tab.loading) {
      this.state.updateTab(tabId, { loading: false, error: null, errorDetail: null });
    }
    const controller = this.loadAbortControllers.get(tabId);
    if (!controller) return;
    this.loadAbortControllers.delete(tabId);
    controller.abort();
  }

  _abortAllTabLoads() {
    for (const tabId of this.loadAbortControllers.keys()) this._abortTabLoad(tabId);
  }

  async _mountIfActive(tabId) {
    if (this.state.activeTabId !== tabId) return;
    const tab = this.state.getTab(tabId);
    if (tab) await this._mountRenderer(tab);
  }

  async _mountRenderer(tab) {
    if (!tab || tab.id !== this.state.activeTabId || !this.content) return;
    this._destroyRenderer();
    this.content.replaceChildren();

    if (tab.loading) {
      const loadingEl = document.createElement("div");
      loadingEl.className = "file-preview-loading";
      loadingEl.textContent = t("files.preview.loading");
      this.content.appendChild(loadingEl);
      this._renderToolbar();
      return;
    }
    if (tab.error) {
      const errorEl = document.createElement("div");
      errorEl.className = "file-preview-error";
      errorEl.textContent = tab.error;
      this.content.appendChild(errorEl);
      this._renderToolbar();
      return;
    }

    if (tab.kind === "browser") {
      this.currentRenderer = createBrowserTabRenderer({
        tab,
        transport: this.transport,
      });
      this.currentRenderer.mount(this.content);
      this._renderToolbar();
      return;
    }

    this.currentRenderer = createFileRenderer({
      filePath: tab.filePath,
      fileName: tab.fileName,
      content: tab.content || "",
      mimeType: tab.mimeType,
      renderAs: tab.renderAs,
      mode: tab.mode || "preview",
      readOnly: tab.mode !== "edit" || !this._isEditable(tab),
      wrapLines: this.wrapLines,
      onChange: (newContent) => {
        if (this._interactionLocked) return;
        const freshTab = this.state.getTab(tab.id);
        if (!freshTab) return;
        const dirty = newContent !== (freshTab.originalContent ?? "");
        this.state.updateTab(tab.id, {
          content: newContent,
          dirty,
          saveError: null,
        });
        if (dirty) this._scheduleAutoSave(tab.id);
      },
      onModeChange: (mode) => {
        if (this._interactionLocked) return;
        this.state.updateTab(tab.id, { mode });
        this.state.persist();
      },
      rawUrl:
        classifyFilePath(tab.filePath).contentType === "image" ||
        classifyFilePath(tab.filePath).contentType === "pdf"
          ? await this._ensureRawDataUrl(tab)
          : this.transport?.fileRawUrl?.(relativeLocalPath(tab.filePath, this.workspaceRoot)),
      workspaceRoot: this.workspaceRoot,
      readImageRaw: (relativePath) => this._readRawBase64(relativePath),
      onOpenInBrowser: null,
      onError: (error) => {
        this.state.updateTab(tab.id, {
          error: t("files.preview.loadError"),
          errorDetail: error instanceof Error ? error.message : String(error),
        });
      },
    });
    this.currentRenderer.mount(this.content);
    this._renderToolbar();
  }

  /** Image/PDF previews render from data URLs fetched over the
   * authenticated data plane; only those paths pay the extra await so text
   * mounts keep their original synchronous ordering. */
  async _ensureRawDataUrl(tab) {
    const cached = this.rawDataUrls.get(tab.id);
    if (cached) return cached;
    const relativePath = relativeLocalPath(tab.filePath, this.workspaceRoot);
    if (relativePath === null) throw new Error("File is outside workspace");
    const base64 = await this._readRawBase64(relativePath);
    const url = `data:${tab.mimeType || "application/octet-stream"};base64,${base64}`;
    this.rawDataUrls.set(tab.id, url);
    return url;
  }

  /** Workspace-relative bytes as base64. Markdown previews inline their
   * images this way: subresource loads cannot carry the capability header. */
  async _readRawBase64(relativePath) {
    if (!this.transport?.fileRaw) throw new Error("Raw file preview unavailable");
    const data = await this.transport.fileRaw(relativePath);
    if (typeof data?.contentBase64 !== "string" || !data.contentBase64) {
      throw new Error("Raw file preview returned no bytes");
    }
    return standardBase64(data.contentBase64);
  }

  _isEditable(tab) {
    if (
      !tab ||
      tab.content === null ||
      tab.editable === false ||
      tab.truncated ||
      tab.isBinary ||
      tab.renderAs === "markdown"
    ) {
      return false;
    }
    return classifyFilePath(tab.filePath).editable;
  }

  _scheduleAutoSave(tabId) {
    const tab = this.state.getTab(tabId);
    if (!this.autoSaveEnabled || !tab?.dirty || tab.conflict || !this._isEditable(tab)) return;
    this._clearAutoSave(tabId);
    const timer = setTimeout(() => {
      this.autoSaveTimers.delete(tabId);
      void this._saveTab(tabId, { autoSave: true });
    }, AUTO_SAVE_DELAY);
    this.autoSaveTimers.set(tabId, timer);
  }

  _clearAutoSave(tabId) {
    const timer = this.autoSaveTimers.get(tabId);
    clearTimeout(timer);
    this.autoSaveTimers.delete(tabId);
  }

  async _saveTab(tabId, options = {}) {
    const inFlight = this.savePromises.get(tabId);
    if (inFlight) {
      await inFlight;
      const tab = this.state.getTab(tabId);
      if (tab?.dirty && !tab.conflict) return this._saveTab(tabId, options);
      return Boolean(tab && !tab.dirty);
    }

    const operation = this._performSave(tabId, options);
    this.savePromises.set(tabId, operation);
    try {
      return await operation;
    } finally {
      if (this.savePromises.get(tabId) === operation) this.savePromises.delete(tabId);
    }
  }

  async _performSave(tabId, { autoSave = false, force = false } = {}) {
    const tab = this.state.getTab(tabId);
    if (!tab?.dirty) return true;
    if (!this._isEditable(tab)) return false;

    if (tab.conflict && !force) {
      if (autoSave) return false;
      return this._resolveSaveConflict(tabId);
    }

    const savedContent = tab.content;
    const expectedMtimeMs = tab.mtimeMs;
    this.state.updateTab(tabId, { saving: true, saveError: null });

    try {
      const relativePath = relativeLocalPath(tab.filePath, this.workspaceRoot);
      if (relativePath === null) throw new Error("File is outside workspace");
      let data;
      try {
        if (!this.transport?.fileWrite) throw new Error("Host file save unavailable");
        data = await this.transport.fileWrite(relativePath, savedContent, {
          expectedModifiedAtMs: expectedMtimeMs,
          force,
        });
      } catch (error) {
        if (error?.code === "file_conflict" || /conflict/i.test(error?.message || "")) {
          this.state.updateTab(tabId, { saving: false, conflict: true });
          if (autoSave) return false;
          return this._resolveSaveConflict(tabId);
        }
        throw error;
      }

      if (data?.errorCode === "file_conflict") {
        this.state.updateTab(tabId, { saving: false, conflict: true });
        if (autoSave) return false;
        return this._resolveSaveConflict(tabId);
      }
      if (!data) {
        this.state.updateTab(tabId, {
          saving: false,
          saveError: t("files.preview.saveError"),
          errorDetail: "File save returned no result",
        });
        return false;
      }
      const current = this.state.getTab(tabId);
      if (!current) return false;
      this.state.updateTab(tabId, {
        saving: false,
        dirty: current.content !== savedContent,
        conflict: false,
        mtimeMs: data.modifiedAtMs ?? data.mtimeMs,
        originalContent: savedContent,
        saveError: null,
        errorDetail: null,
      });
      return true;
    } catch (error) {
      this.state.updateTab(tabId, {
        saving: false,
        saveError: t("files.preview.saveError"),
        errorDetail: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async _resolveSaveConflict(tabId) {
    const tab = this.state.getTab(tabId);
    if (!tab) return false;
    const action = await this.resolveConflict(tab);
    if (action === "overwrite") {
      this.state.updateTab(tabId, { conflict: false });
      return this._performSave(tabId, { force: true });
    }
    if (action === "reload") {
      return this._reloadTab(tabId, { skipConfirmation: true });
    }
    return false;
  }

  async _reloadTab(tabId, { skipConfirmation = false } = {}) {
    this._captureActiveRenderer();
    const tab = this.state.getTab(tabId);
    if (!tab) return false;
    if (tab.dirty && !skipConfirmation) {
      const settled = await this._settleDirtyTabs([tab], "reload");
      if (!settled) return false;
    }
    this._clearAutoSave(tabId);
    this.state.updateTab(tabId, {
      conflict: false,
      dirty: false,
      saveError: null,
    });
    return this._loadTabContent(this.state.getTab(tabId));
  }

  async _settleDirtyTabs(tabs, reason) {
    const action = await this.confirmDirty(tabs, reason);
    if (action === "cancel" || !action) return false;
    if (action === "save") {
      for (const tab of tabs) {
        const saved = await this._saveTab(tab.id);
        if (!saved || this.state.getTab(tab.id)?.dirty) return false;
      }
      return true;
    }
    if (action === "discard") {
      for (const tab of tabs) {
        this._clearAutoSave(tab.id);
        this.state.updateTab(tab.id, {
          content: tab.originalContent ?? "",
          dirty: false,
          conflict: false,
          saveError: null,
        });
      }
      return true;
    }
    return false;
  }

  async _setMode(mode) {
    const tab = this.state.getActiveTab();
    if (!tab || !["preview", "edit"].includes(mode)) return false;
    if (mode === "edit" && !this._isEditable(tab)) return false;
    if (tab.mode === mode) return true;
    this._captureActiveRenderer();
    this.state.updateTab(tab.id, { mode });
    this.state.persist();
    await this._mountRenderer(this.state.getTab(tab.id));
    return true;
  }

  _setupControls() {
    this.controls = {
      toolbar: document.getElementById("file-preview-toolbar"),
      toolbarToggle: document.getElementById("file-preview-toolbar-toggle"),
      enlarge: document.getElementById("file-preview-enlarge"),
      collapse: document.getElementById("file-preview-collapse"),
      closeAll: document.getElementById("file-preview-close-all"),
      close: document.getElementById("file-preview-close"),
      path: document.getElementById("file-preview-path"),
      preview: document.getElementById("file-preview-mode-preview"),
      save: document.getElementById("file-preview-save"),
      reload: document.getElementById("file-preview-reload"),
      search: document.getElementById("file-preview-search"),
      goToLine: document.getElementById("file-preview-go-to-line"),
      goToLineInput: document.getElementById("file-preview-go-to-line-input"),
      copy: document.getElementById("file-preview-copy"),
      openDesktop: document.getElementById("file-preview-open"),
      openBrowser: document.getElementById("file-preview-open-browser"),
      wrap: document.getElementById("file-preview-wrap"),
      diffUnified: document.getElementById("file-preview-diff-unified"),
      diffUnifiedLabel: document.getElementById("file-preview-diff-unified-label"),
      autoSave: document.getElementById("file-preview-autosave"),
      status: document.getElementById("file-preview-status"),
    };

    for (const [control, icon] of [
      [this.controls.preview, "pencil"],
      [this.controls.save, "save"],
      [this.controls.reload, "refresh"],
      [this.controls.search, "search"],
      [this.controls.goToLine, "list"],
      [this.controls.copy, "copy"],
      [this.controls.openDesktop, "external-link"],
      [this.controls.openBrowser, "globe"],
      [this.controls.toolbarToggle, "sliders"],
      [this.controls.enlarge, "maximize"],
      [this.controls.collapse, "minimize"],
      // Terminal-panel parity: the panel-hide control is a minimize bar, so it
      // can never be misread as "close all". The X belongs to close-all.
      [this.controls.close, "minus"],
      [this.controls.closeAll, "x"],
    ]) {
      setButtonIcon(control, icon, { size: 14 });
    }

    this._listen(document.getElementById("file-preview-enlarge"), "click", () => this.enlarge());
    this._listen(document.getElementById("file-preview-collapse"), "click", () => this.collapse());
    this._listen(document.getElementById("file-preview-close"), "click", () => {
      void this.closePanel();
    });
    this._listen(this.controls.closeAll, "click", () => {
      void this.closeAllTabs();
    });
    this._listen(this.controls.toolbarToggle, "click", () => {
      this.toolbarOpen = !this.toolbarOpen;
      this._renderToolbar();
    });
    this._listen(this.controls.preview, "click", () => {
      const mode = this.state.getActiveTab()?.mode === "edit" ? "preview" : "edit";
      void this._setMode(mode);
    });
    this._listen(this.controls.save, "click", () => {
      const tab = this.state.getActiveTab();
      if (tab) void this._saveTab(tab.id);
    });
    this._listen(this.controls.reload, "click", () => {
      const tab = this.state.getActiveTab();
      if (tab) void this._reloadTab(tab.id);
    });
    this._listen(this.controls.search, "click", () => this.currentRenderer?.openSearch?.());
    this._listen(this.controls.goToLine, "click", () => this._showGoToLineInput());
    this._listen(this.controls.goToLineInput, "keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        this._hideGoToLineInput();
        return;
      }
      if (event.key !== "Enter") return;
      event.preventDefault();
      const raw = event.target.value.trim();
      if (/^[1-9]\d*$/.test(raw)) {
        this.currentRenderer?.goToLine?.(Number(raw));
      }
      this._hideGoToLineInput();
    });
    this._listen(this.controls.goToLineInput, "blur", () => this._hideGoToLineInput());
    this._listen(this.controls.copy, "click", () => void this._copyActiveContent());
    this._listen(this.controls.openDesktop, "click", () => {
      const tab = this.state.getActiveTab();
      if (!tab) return;
      if (tab.kind === "browser") void this.transport?.openExternal?.(tab.url);
      else this.onOpenDesktop(tab.filePath);
    });
    this._listen(this.controls.openBrowser, "click", () => {
      const tab = this.state.getActiveTab();
      if (tab) void this._openOfficeInBrowserTab(tab);
    });
    this._listen(this.controls.diffUnified, "change", (event) => {
      this.diffUnified = Boolean(event.target.checked);
      const descriptor = this.diffTabs.get(this.activeContent?.id);
      if (descriptor) descriptor.unified = this.diffUnified;
      this.currentRenderer?.update?.({ unified: this.diffUnified });
      this._renderToolbar();
    });
    this._listen(this.controls.wrap, "change", (event) => {
      this.wrapLines = Boolean(event.target.checked);
      this.currentRenderer?.setWrapLines?.(this.wrapLines);
      if (this.activeContent?.kind === "diff")
        this.currentRenderer?.update?.({ wrapLines: this.wrapLines });
      this._savePreferences();
      this._renderToolbar();
    });
    this._listen(this.controls.autoSave, "change", (event) => {
      this.autoSaveEnabled = Boolean(event.target.checked);
      if (!this.autoSaveEnabled) {
        for (const tabId of this.autoSaveTimers.keys()) this._clearAutoSave(tabId);
      } else {
        const tab = this.state.getActiveTab();
        if (tab?.dirty) this._scheduleAutoSave(tab.id);
      }
      this._savePreferences();
      this._renderToolbar();
    });
    this._renderToolbar();
  }

  _listen(target, eventName, listener) {
    if (!target) return;
    target.addEventListener(eventName, listener);
    this.cleanupListeners.push(() => target.removeEventListener(eventName, listener));
  }

  _showGoToLineInput() {
    if (!this.controls?.goToLineInput || this.controls.goToLine?.disabled) return;
    this.goToLineInputOpen = true;
    this._renderToolbar();
    this.controls.goToLineInput.value = "";
    this.controls.goToLineInput.focus();
  }

  _hideGoToLineInput() {
    if (!this.goToLineInputOpen) return;
    this.goToLineInputOpen = false;
    this._renderToolbar();
  }

  async _copyActiveContent() {
    this._captureActiveRenderer();
    const tab = this.state.getActiveTab();
    if (!tab || typeof tab.content !== "string") return;
    try {
      await this.onCopyText(tab.content);
      this.transientStatus = t("messages.copied");
    } catch {
      this.transientStatus = t("files.preview.copyFailed");
    }
    this._renderToolbar();
    setTimeout(() => {
      this.transientStatus = "";
      this._renderToolbar();
    }, 1200);
  }

  _openToolbarForEditorTab(tab) {
    const classification = tab && classifyFilePath(tab.filePath);
    // The initial open occurs before the bounded content request has filled
    // `tab.content`/`editable`; classification is the only safe signal here.
    if (["markdown", "text", "html"].includes(classification?.contentType)) this.toolbarOpen = true;
  }

  _renderToolbar() {
    const controls = this.controls;
    if (!controls) return;
    const activeKind = this.activeContent?.kind ?? null;
    const isDiff = activeKind === "diff";
    const isTransient = activeKind === "transient";
    // Panel controls describe the content actually on screen. A Side Chat or
    // diff tab replaces the file view, and getActiveTab() would then hand back
    // the hidden last file tab — every file-scoped control (path, settings
    // toggle, editor toolbar, save/reload/search, status) must ignore it.
    // A null activeContent is a mid-transition or closed panel: keep the
    // previous behavior there so the file path renders in one pass.
    const tab = isDiff || isTransient ? null : this.state.getActiveTab();
    const contentType = tab ? classifyFilePath(tab.filePath).contentType : "";
    const isOfficePreview = tab?.renderAs === "markdown" && contentType !== "markdown";
    // A browser tab renders a live page, not source: its settings toggle (the
    // editor toolbar) has nothing to control, so it must not appear even
    // though the underlying file classifies as html.
    const isBrowserTab = tab?.kind === "browser";
    const settingsVisible =
      !isDiff &&
      !isBrowserTab &&
      ["markdown", "text", "html"].includes(contentType) &&
      !isOfficePreview;
    controls.toolbarToggle?.classList.toggle("hidden", !settingsVisible);
    controls.toolbarToggle?.setAttribute(
      "aria-expanded",
      String(settingsVisible && this.toolbarOpen),
    );
    if (isDiff) {
      const descriptor = this.diffTabs.get(this.activeContent?.id);
      if (descriptor) this.diffUnified = descriptor.unified !== false;
      this.currentRenderer?.update?.({ unified: this.diffUnified, wrapLines: this.wrapLines });
    }
    controls.diffUnifiedLabel?.classList.toggle("hidden", !isDiff);
    const editable = this._isEditable(tab);
    const relativePath = tab ? relativeLocalPath(tab.filePath, this.workspaceRoot) : null;
    if (controls.path) {
      const displayPath = relativePath ?? normalizeLocalPath(tab?.filePath || "");
      controls.path.textContent = displayPath;
      controls.path.title = displayPath;
      controls.path.classList.toggle("hidden", isDiff || !tab || !displayPath);
    }
    const hasText = typeof tab?.content === "string" && !tab?.isBinary;
    const hasEditor =
      hasText &&
      tab.renderAs !== "markdown" &&
      contentType !== "image" &&
      contentType !== "pdf" &&
      ((contentType !== "markdown" && contentType !== "html") || tab.mode === "edit");
    const editorToolbarVisible =
      isDiff || (editable && ["markdown", "text", "html"].includes(contentType));
    controls.openBrowser?.classList.toggle("hidden", !isOfficePreview || isDiff);
    controls.openBrowser?.toggleAttribute("disabled", !isOfficePreview || isDiff);
    controls.toolbar?.classList.toggle(
      "hidden",
      !editorToolbarVisible || (!isDiff && !this.toolbarOpen),
    );

    // Source-file controls belong to a file view; a diff or chat tab hides them
    // wholesale instead of leaving them bound to an invisible tab.
    const hideFileControls = isDiff || isTransient;
    for (const control of [
      controls.preview,
      controls.save,
      controls.reload,
      controls.search,
      controls.goToLine,
      controls.goToLineInput,
      controls.copy,
      controls.openDesktop,
      controls.autoSave,
    ]) {
      // A checkbox lives inside its own label, and the label carries the
      // caption: hiding the input alone leaves a visible "Auto-save" with no
      // control behind it (read-only diffs and chat tabs have nothing to save).
      const target = control?.closest?.(".file-preview-toolbar-check") ?? control;
      target?.classList.toggle("hidden", hideFileControls);
    }

    if (controls.preview) {
      const editing = tab?.mode === "edit";
      controls.preview.disabled = !editable;
      controls.preview.classList.toggle("active", editing);
      controls.preview.setAttribute("aria-pressed", String(editing));
      setButtonIcon(controls.preview, editing ? "eye" : "pencil", { size: 14 });
      const nextAction = t(editing ? "files.preview.preview" : "files.preview.edit");
      controls.preview.title = nextAction;
      controls.preview.setAttribute("aria-label", nextAction);
    }
    if (controls.save) controls.save.disabled = !tab?.dirty || !editable || tab.saving;
    if (controls.reload) controls.reload.disabled = !tab || tab.loading;
    if (controls.search) controls.search.disabled = !hasEditor;
    if (controls.goToLine) {
      controls.goToLine.disabled = !hasEditor;
      // `hideFileControls` must win here: without it this editor-scoped rule
      // resurrects the button a diff or chat tab just hid, leaving a dead
      // disabled control in a toolbar that has no editor behind it.
      controls.goToLine.classList.toggle(
        "hidden",
        hideFileControls || (hasEditor && this.goToLineInputOpen),
      );
    }
    if (controls.goToLineInput) {
      controls.goToLineInput.disabled = !hasEditor;
      controls.goToLineInput.classList.toggle(
        "hidden",
        hideFileControls || !hasEditor || !this.goToLineInputOpen,
      );
    }
    if (controls.copy) controls.copy.disabled = !hasText;
    if (controls.openDesktop) {
      controls.openDesktop.disabled = isDiff || !tab;
      controls.openDesktop.classList.toggle("hidden", isDiff || !tab);
      const label = t(
        tab?.kind === "browser" ? "files.preview.openExternal" : "files.preview.openDesktop",
      );
      controls.openDesktop.title = label;
      controls.openDesktop.setAttribute("aria-label", label);
    }
    if (controls.wrap) controls.wrap.checked = this.wrapLines;
    if (controls.diffUnified) controls.diffUnified.checked = this.diffUnified;
    if (controls.autoSave) controls.autoSave.checked = this.autoSaveEnabled;
    if (controls.status) {
      controls.status.textContent = this._toolbarStatus(tab, editable);
    }
  }

  _toolbarStatus(tab, editable) {
    if (this.transientStatus) return this.transientStatus;
    if (!tab) return "";
    if (tab.loading) return t("files.preview.loading");
    if (tab.saving) return t("files.preview.saving");
    if (tab.conflict) return t("files.preview.conflict");
    if (tab.saveError) return tab.saveError;
    if (tab.dirty) return t("files.unsaved.title");
    if (!editable) return t("files.preview.readOnly");
    return t("files.preview.saved");
  }

  _setupResizer() {
    if (!this.resizer) return;
    let dragging = false;
    let startX = 0;
    let startWidth = 0;

    const onMouseDown = (event) => {
      if (event.button !== 0) return;
      dragging = true;
      startX = event.clientX;
      startWidth = this.panel.offsetWidth;
      this.resizer.classList.add("dragging");
      document.body.classList.add("file-preview-resizing");
      event.preventDefault();
    };
    const onMouseMove = (event) => {
      if (!dragging) return;
      this._applyPanelWidth(startWidth + startX - event.clientX);
    };
    const finishDrag = () => {
      if (!dragging) return;
      dragging = false;
      this.resizer.classList.remove("dragging");
      document.body.classList.remove("file-preview-resizing");
      this._savePreferences();
    };
    const onKeyDown = (event) => {
      const currentWidth = this.panel.offsetWidth || this._availableWidth() * this.panelRatio;
      let nextWidth = currentWidth;
      if (event.key === "ArrowLeft") nextWidth += 16;
      else if (event.key === "ArrowRight") nextWidth -= 16;
      else if (event.key === "Home") nextWidth = MIN_PANEL_WIDTH;
      else if (event.key === "End") nextWidth = this._maxPanelWidth();
      else return;
      event.preventDefault();
      this._applyPanelWidth(nextWidth);
      this._savePreferences();
    };
    const onResize = () => this._updatePanelWidth();

    this._listen(this.resizer, "mousedown", onMouseDown);
    this._listen(document, "mousemove", onMouseMove);
    this._listen(document, "mouseup", finishDrag);
    this._listen(this.resizer, "keydown", onKeyDown);
    this._listen(window, "resize", onResize);
    this.cleanupListeners.push(() => {
      dragging = false;
      this.resizer.classList.remove("dragging");
      document.body.classList.remove("file-preview-resizing");
    });
  }

  _setupListeners() {
    this._unsubscribeState = this.state.subscribe(() => {
      this._renderTabBar();
      this._renderToolbar();
    });
  }

  _showDirtyDialog(tabs) {
    const message =
      tabs.length === 1
        ? t("files.unsaved.description")
        : t("files.unsaved.descriptionMultiple", { count: tabs.length });
    return this._showChoiceDialog({
      title: t("files.unsaved.title"),
      message,
      choices: [
        { action: "save", label: t("files.unsaved.save"), primary: true },
        { action: "discard", label: t("files.unsaved.discard") },
        { action: "cancel", label: t("files.unsaved.cancel") },
      ],
      cancelAction: "cancel",
    });
  }

  _showConflictDialog(tab) {
    return this._showChoiceDialog({
      title: t("files.preview.conflict"),
      message: t("files.preview.conflictMessage", { name: tab.fileName }),
      choices: [
        { action: "reload", label: t("files.preview.conflictReload") },
        {
          action: "overwrite",
          label: t("files.preview.conflictOverwrite"),
          primary: true,
        },
        { action: "cancel", label: t("files.unsaved.cancel") },
      ],
      cancelAction: "cancel",
    });
  }

  _showChoiceDialog({ title, message, choices, cancelAction }) {
    this.activeDialogCancel?.();
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "file-preview-dialog-overlay";
      const dialog = document.createElement("div");
      dialog.className = "file-preview-dialog";
      dialog.setAttribute("role", "alertdialog");
      dialog.setAttribute("aria-modal", "true");

      const heading = document.createElement("h3");
      heading.textContent = title;
      const body = document.createElement("p");
      body.textContent = message;
      const actions = document.createElement("div");
      actions.className = "file-preview-dialog-actions";
      dialog.append(heading, body, actions);
      overlay.appendChild(dialog);
      document.body.appendChild(overlay);

      let settled = false;
      const finish = (action) => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKeyDown);
        overlay.remove();
        this.activeDialogCancel = null;
        resolve(action);
      };
      const onKeyDown = (event) => {
        if (event.key === "Escape") finish(cancelAction);
      };
      document.addEventListener("keydown", onKeyDown);

      for (const choice of choices) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = `file-preview-dialog-button${choice.primary ? " primary" : ""}`;
        button.textContent = choice.label;
        button.addEventListener("click", () => finish(choice.action));
        actions.appendChild(button);
      }

      this.activeDialogCancel = () => finish(cancelAction);
      actions.querySelector(".primary")?.focus();
    });
  }

  _restorePreferences() {
    try {
      const storage = this.storage;
      if (!storage) return;
      const storedRatio = Number.parseFloat(storage.getItem("picot-preview-panel-ratio"));
      this.panelRatio = Number.isFinite(storedRatio)
        ? Math.max(0.2, Math.min(0.7, storedRatio))
        : DEFAULT_PANEL_RATIO;
      const storedWrap = storage.getItem("picot-preview-wrap");
      this.wrapLines = storedWrap === null ? true : storedWrap === "true";
      this.autoSaveEnabled = storage.getItem("picot-preview-autosave") !== "false";
    } catch {
      this.panelRatio = DEFAULT_PANEL_RATIO;
    }
  }

  _savePreferences() {
    try {
      const storage = this.storage;
      if (!storage) return;
      storage.setItem("picot-preview-panel-ratio", String(this.panelRatio));
      storage.setItem("picot-preview-wrap", String(this.wrapLines));
      storage.setItem("picot-preview-autosave", String(this.autoSaveEnabled));
    } catch {
      // Storage is optional in opaque WebView origins and private browsing.
    }
  }
}
