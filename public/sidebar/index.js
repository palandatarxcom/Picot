// ABOUTME: Lists sessions grouped by project and handles session switching.
// ABOUTME: Coordinates pinned workspaces and live session state for the sidebar.

/**
 * Session Sidebar - Lists sessions grouped by project, handles switching
 */

import { onLocaleChange, t } from "../i18n.js";
import { createIcon } from "../icons.js";
import { isMacOSRuntime } from "../platform.js";
import { buildSidebarSection, buildSidebarWorkspaceGroup } from "../sidebar-workspace-group.js";
import { findOpenTab, resolveRowState } from "../tabs/session-row-projection.js";
import { cacheSidebarProjects } from "../workspace/nav-state-cache.js";
import { basenameLocalPath } from "../workspace/path-utils.js";
import {
  mergeRegistryWorkspaces,
  registryPinsFromProjects,
  resolvePinnedWorkspaceGroups,
  workspacePathKey,
} from "../workspace-projects.js";
import {
  applySessionItemActionVisibility,
  applySessionItemProjection,
  buildSessionItem as buildSessionItemNode,
  formatSessionTime,
  getSessionDisplayTitle,
} from "./build-session-item.js";
import { provisionalMatchesPersistedFile } from "./provisional-identity.js";
import { buildFlattenedSessionTree } from "./session-tree-model.js";

function readJsonArray(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function createActionIcon(kind, options = {}) {
  const size = typeof options === "number" ? options : options.size || 16;
  const iconName = kind === "folder" ? "folder" : kind;
  return createIcon(iconName, { size });
}

function appendHighlightedText(container, text, query) {
  const source = String(text || "");
  if (!query) {
    container.textContent = source;
    return;
  }
  const expression = new RegExp(query.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&"), "gi");
  let cursor = 0;
  for (const match of source.matchAll(expression)) {
    if (match.index > cursor)
      container.appendChild(document.createTextNode(source.slice(cursor, match.index)));
    const mark = document.createElement("mark");
    mark.textContent = match[0];
    container.appendChild(mark);
    cursor = match.index + match[0].length;
  }
  if (cursor < source.length) container.appendChild(document.createTextNode(source.slice(cursor)));
}

/**
 * Reconcile a container's children to the desired sequence by node
 * reference: a child already in place is never touched, so unchanged DOM
 * subtrees keep the WebView's layout cache across re-renders. Moves are
 * normalized by a final pass that drops any node absent from `desired`.
 */
function reconcileChildren(container, desired) {
  for (let index = 0; index < desired.length; index += 1) {
    if (container.children[index] === desired[index]) continue;
    if (index >= container.children.length) {
      container.appendChild(desired[index]);
    } else {
      container.insertBefore(desired[index], container.children[index]);
    }
  }
  while (container.children.length > desired.length) {
    container.lastElementChild.remove();
  }
  const keep = new Set(desired);
  for (const child of [...container.children]) {
    if (!keep.has(child)) child.remove();
  }
}

export class SessionSidebar {
  constructor(container, onSessionSelect, onNewChat, options = {}) {
    this.projectSessionInitialLimit = 5;
    this.projectSessionStep = 10;
    this.container = container;
    // Provisional-row retirement happens at the app-level selection choke
    // point (app.js handleSessionSelect) so the Focus sidebar — which wires
    // its own onSessionSelect — shares the same behavior.
    this.onSessionSelect = onSessionSelect;
    this.onNewChat = onNewChat;
    this.onOpenProject = options.onOpenProject || null;
    this.onRegisterWorkspace = options.onRegisterWorkspace || null;
    this.onSessionNotice = options.onSessionNotice || null;
    this.onSessionDeleted = options.onSessionDeleted || null;
    this.getLiveInstances = options.getLiveInstances || null;
    this.getFocusWorkspacePath = options.getFocusWorkspacePath || null;
    this.isFocusActive = options.isFocusActive || null;
    this.onFocusRefresh = options.onFocusRefresh || null;
    this.onWorkspaceFocus = options.onWorkspaceFocus || null;
    // Multi-window §5 entry 2: workspace-level "open in new window". Only the
    // landing wires it (project list); app windows keep the spec's three
    // entries via the session menu below.
    this.onOpenWorkspaceNewWindow = options.onOpenWorkspaceNewWindow || null;
    // Explicit focus-enable seam. Landing passes `() => source === "registry"`
    // to enable Focus for every registered row (there is no active session or
    // current workspace); callers that omit it keep the classic
    // active-session-or-current-workspace gating.
    this.canFocusWorkspace = options.canFocusWorkspace || null;
    this.isCurrentWorkspace = options.isCurrentWorkspace || null;
    this.activeSessionFile = null;
    this.projects = [];
    // Instance-level fold state. Workspaces default to collapsed (empty set =
    // none expanded); only IDs added here render expanded. Kept in memory only,
    // so a fresh app start always begins with every workspace collapsed while
    // subsequent reloads (refresh button, + new session, workspace pin/unpin) preserve
    // the user's current expand/collapse choices.
    this.expandedWorkspaces = new Set();
    this.pinnedCollapsed = false;
    this.projectsCollapsed = false;
    this.searchQuery = "";
    // Tabbed interface: the sidebar keeps project/Git rows only. No session
    // rows, no search box, no per-project history preload — session history
    // belongs to the Open dialog and the tab set.
    this.tabsMode = options.tabsMode === true;
    // Tabbed sidebar facts: per-project unclosed tab counts, pushed by the
    // shell — the only layer that knows the tab sets.
    // `tasks` is the per-project task rollup of the same shell: {state,
    // incomplete} (spec §2.2.2). Counts and task states answer different
    // questions and are never merged.
    this.tabsProjectMeta = { counts: new Map(), tasks: new Map(), openSets: new Map() };
    // Classic rows: one read-only projection per row (open/current/state)
    // from the shell. Without one, the sidebar derives the same shape from
    // its own sets and the published open sets.
    this.sessionRowProjection = options.sessionRowProjection || null;
    // Foreground open set for a loaded project; background projects fall back
    // to the published snapshot.
    this.openedTabsFor = options.openedTabsFor || null;
    // Close from the row menu is a shell action: the shell re-checks project,
    // membership and exact-stop capability when the click lands.
    this.canCloseSession = options.canCloseSession || null;
    this.onCloseSession = options.onCloseSession || null;
    this.onWorkspaceStopped = options.onWorkspaceStopped || null;
    // Tabbed interface: a project header click enters that project, so its own
    // tab set (and active tab) is restored without spawning a runtime.
    this.onTabProjectEnter = options.onTabProjectEnter || null;
    // Tabbed interface: the shell takes the window out of a project the host
    // just closed (tab projection, chat surface, landing).
    this.onProjectClosed = options.onProjectClosed || null;
    // Tabbed interface: the project row's menu offers the tab bar's two
    // entries for THAT row's project. The shell owns the switch and the
    // dialog, so a row can never act on the project it is not.
    this.onOpenProjectSession = options.onOpenProjectSession || null;
    this.onNewProjectSession = options.onNewProjectSession || null;
    this.unread = new Set(readJsonArray("pi-studio-unread"));
    // Pending-view states that outlive a run: "failed" (the run ended in an
    // error) and "waiting" (a blocking request needs this session). Cleared by
    // the same act as unread — viewing the session. Dr. Lin 2026-11-30 scheme.
    this.attention = new Map();
    this.transport = options.transport || null;
    // Per-workspace lazy session cache keyed by canonical path; invalidated
    // by local session mutations and refreshed per workspace on demand.
    this.workspaceSessionsCache = new Map();
    this._registryBusyRows = new Set();
    this._registryBusyPromises = new Map();
    this._registrySessionLoadGeneration = 0;
    this._refreshPromise = null;
    this._refreshQueue = Promise.resolve();
    this._queuedRefreshes = new Map();
    this._refreshRegistryAvailable = null;
    this._refreshScopeKey = null;
    // A fresh native runtime exists before Pi persists its first JSONL. Keep
    // one read-only row so its owning workspace and active chat stay visible.
    this.provisionalSession = null;
    // Keyed-DOM row caches so routine refreshes reuse unchanged nodes
    // (hover/scroll/overlays survive) instead of rebuilding the whole tree.
    this._projectRowCache = new Map();
    this._pinnedSectionCache = null;
    this._registryPins = null;
    this.statusItemsByPath = new Map();
    this.streamingFiles = new Set();
    // Last runtimeInstances() result; feeds isLiveSession between refreshes.
    this.liveInstancesSnapshot = [];
    this.projectVisibleSessionCounts = new Map();
    this.contextMenu = null;
    // The one open sidebar confirm (stop / delete), if any: the slot makes
    // "only one modal at a time" an invariant instead of a convention, so a
    // stale confirm can never be read as the dialog of a later action.
    this.confirmDialog = null;
    // `loadSeq` counts issued loads; `loadCommitted` is the highest seq that has
    // actually rendered. We discard a response only when a *newer* one has
    // already committed (out-of-order arrival), never just because a newer load
    // was issued — an in-flight later load must not starve an earlier fetch that
    // already returned fresh data (e.g. the first response that observes a
    // brand-new session's just-written .jsonl).
    this.loadSeq = 0;
    this.loadCommitted = 0;
    this.loadInvalidatedThrough = 0;

    // Close context menu on click anywhere
    document.addEventListener("click", () => {
      this.closeContextMenu();
    });
    document.addEventListener("contextmenu", (e) => {
      if (!e.target.closest(".workspace-header, .sidebar-context-menu")) this.closeContextMenu();
    });

    this.unsubscribeLocaleChange = onLocaleChange(() => {
      if (!this.container || this.container.children.length === 0) return;
      if (this.loadSeq > this.loadCommitted) return; // load in-flight
      const savedScroll = this.container.scrollTop;
      this.render();
      this.container.scrollTop = savedScroll;
    });
  }

  saveUnread() {
    localStorage.setItem("pi-studio-unread", JSON.stringify(Array.from(this.unread)));
  }

  noteSessionName(filePath, name, target = null) {
    if (
      !filePath &&
      this.provisionalSession &&
      target &&
      this.provisionalSession.workspaceId === target.workspaceId &&
      this.provisionalSession?.sessionId === target?.sessionId
    ) {
      filePath = this.provisionalSession.filePath;
    }
    if (!filePath || typeof name !== "string" || !name.trim()) return;
    const title = name.trim();
    if (this.provisionalSession?.filePath === filePath) this.provisionalSession.name = title;
    for (const project of this.projects) {
      for (const session of project.sessions || []) {
        if (session.filePath === filePath) session.name = title;
      }
    }
    this.container.querySelectorAll(".session-item").forEach((row) => {
      if (row.dataset.filePath !== filePath) return;
      row.dataset.name = title.toLowerCase();
      const label = row.querySelector(".session-title");
      if (label) {
        label.textContent = title;
        label.title = title;
      }
    });
  }

  isUnread(filePath) {
    return this.unread.has(filePath);
  }

  attentionFor(filePath) {
    return this.attention.get(filePath) ?? null;
  }

  setAttention(filePath, kind) {
    if (!filePath || filePath === this.activeSessionFile) return;
    if (this.attention.get(filePath) === kind) return;
    this.attention.set(filePath, kind);
    this.applyStatusToItem(filePath);
  }

  clearAttention(filePath) {
    if (!filePath || !this.attention.delete(filePath)) return;
    this.applyStatusToItem(filePath);
  }

  isStreaming(filePath) {
    return this.streamingFiles.has(filePath);
  }

  markUnread(filePath) {
    if (!filePath) return;
    if (filePath === this.activeSessionFile) return;
    if (this.unread.has(filePath)) return;
    this.unread.add(filePath);
    this.saveUnread();
    this.applyStatusToItem(filePath);
  }

  markRead(filePath) {
    if (!filePath) return;
    const hadUnread = this.unread.delete(filePath);
    // Tabs mode: looking at a session reads its results; it does not answer a
    // request that still waits for the user (spec §2.2.1).
    const keepsWaiting = this.tabsMode && this.attention.get(filePath) === "waiting";
    const hadAttention = keepsWaiting ? false : this.attention.delete(filePath);
    if (!hadUnread && !hadAttention) return;
    if (hadUnread) this.saveUnread();
    this.applyStatusToItem(filePath);
  }

  setStreaming(filePath, streaming) {
    if (!filePath) return;
    const had = this.streamingFiles.has(filePath);
    if (streaming && !had) {
      this.streamingFiles.add(filePath);
    } else if (!streaming && had) {
      this.streamingFiles.delete(filePath);
    } else {
      return;
    }
    this.applyStatusToItem(filePath);
  }

  clearStreaming() {
    if (this.streamingFiles.size === 0) return;
    const files = Array.from(this.streamingFiles);
    this.streamingFiles.clear();
    files.forEach((f) => {
      this.applyStatusToItem(f);
    });
  }

  rebuildStatusIndex() {
    this.statusItemsByPath = new Map();
    for (const item of this.container.querySelectorAll(".session-item[data-file-path]")) {
      const filePath = item.dataset.filePath;
      if (!filePath) continue;
      const items = this.statusItemsByPath.get(filePath) || new Set();
      items.add(item);
      this.statusItemsByPath.set(filePath, items);
    }
  }

  applyStatusToItem(filePath) {
    const items = this.statusItemsByPath?.get(filePath) || [];
    let rowProjection = null;
    for (const project of this.projects) {
      const session = (project?.sessions || []).find((row) => row?.filePath === filePath);
      if (!session) continue;
      rowProjection = this.rowProjectionFor(session, project);
      break;
    }
    items.forEach((el) => {
      if (!el.isConnected) return;
      el.classList.toggle("unread", this.unread.has(filePath));
      el.classList.toggle("streaming", this.streamingFiles.has(filePath));
      el.classList.toggle("mirror-live", this.streamingFiles.has(filePath));
      el.classList.toggle("failed", this.attention.get(filePath) === "failed");
      el.classList.toggle("waiting", this.attention.get(filePath) === "waiting");
      applySessionItemProjection(el, rowProjection);
    });
    // Streaming/live flips re-evaluate the action gate on the rendered row,
    // so a session that just started working loses its buttons in place.
    const renameBlocked = Boolean(this.renameBlockedReason(filePath));
    const deleteBlocked = Boolean(this.deletionBlockedReason(filePath));
    items.forEach((el) => {
      if (!el.isConnected) return;
      applySessionItemActionVisibility(el, { renameBlocked, deleteBlocked });
    });
  }

  async deleteSession(filePath) {
    if (!filePath) return false;
    const blocked = this.deletionBlockedReason(filePath);
    if (blocked) {
      this.onSessionNotice?.(blocked);
      return false;
    }
    const ok = await this.confirmSessionDeletion(1);
    if (!ok) return false;

    let deleted = false;
    try {
      if (typeof this.transport?.sessionDeleteBatch !== "function") {
        throw new Error("Host session delete unavailable");
      }
      const data = await this.transport.sessionDeleteBatch([filePath]);
      const running = new Set(data.running || []);
      const errors = new Set(data.errors || []);
      if (running.has(filePath)) {
        this.onSessionNotice?.(t("sidebar.deleteSessionRunning"));
        return false;
      }
      deleted = !errors.has(filePath);
    } catch (err) {
      console.error("[Sidebar] deleteSession failed:", err);
      this.onSessionNotice?.(t("sidebar.deleteSessionFailed"));
      return false;
    }
    if (!deleted) {
      this.onSessionNotice?.(t("sidebar.deleteSessionFailed"));
      return false;
    }
    // The owning registry row may serve its session list from the lazy cache;
    // drop that entry so the reload below cannot resurrect the deleted file.
    const owner = this.projects.find(
      (project) =>
        Array.isArray(project.sessions) &&
        project.sessions.some((session) => session?.filePath === filePath),
    );
    if (owner?.source === "registry") this.invalidateWorkspaceSessions(owner.path);
    this.onSessionDeleted?.(filePath);
    await this.refresh();
    return true;
  }

  async confirmSessionDeletion(count) {
    const message =
      count === 1
        ? t("sidebar.deleteSessionConfirmOne", { count })
        : t("sidebar.deleteSessionConfirmMany", { count });
    return this.showFallbackConfirmDialog(message);
  }

  confirmWorkspaceDeletion(workspaceName, count) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "sidebar-confirm-overlay";
      const dialog = document.createElement("div");
      dialog.className = "sidebar-confirm-dialog workspace-delete-confirm-dialog";
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-label", t("sidebar.deleteWorkspaceMainSessions"));

      const message = document.createElement("div");
      message.className = "sidebar-confirm-message";
      message.textContent = t("sidebar.deleteWorkspaceMainSessionsConfirm", { count });

      const prompt = document.createElement("div");
      prompt.className = "workspace-delete-confirm-prompt";
      prompt.textContent = t("sidebar.deleteWorkspaceNamePrompt");

      const expected = document.createElement("code");
      expected.className = "workspace-delete-confirm-name";
      expected.textContent = workspaceName;

      const label = document.createElement("label");
      label.className = "workspace-delete-confirm-label";
      label.textContent = t("sidebar.deleteWorkspaceNameLabel");
      const input = document.createElement("input");
      input.type = "text";
      input.className = "workspace-delete-confirm-input";
      input.autocomplete = "off";
      input.setAttribute("aria-label", t("sidebar.deleteWorkspaceNameLabel"));
      label.appendChild(input);

      const warning = document.createElement("div");
      warning.className = "workspace-delete-warning";
      warning.hidden = true;
      warning.textContent = t("sidebar.deleteWorkspaceNameWarning");

      const actions = document.createElement("div");
      actions.className = "sidebar-confirm-actions";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "sidebar-confirm-no";
      cancel.textContent = t("actions.cancel");
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.className = "sidebar-confirm-yes";
      confirm.textContent = t("actions.delete");
      actions.append(cancel, confirm);
      dialog.append(message, prompt, expected, label, warning, actions);
      overlay.appendChild(dialog);

      // Same single-modal invariant as the stop confirm: this dialog owns the
      // slot while it is open, and settles exactly once.
      let settled = false;
      let releaseConfirm = () => {};
      const cleanup = (result) => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKeyDown);
        overlay.remove();
        releaseConfirm();
        resolve(result);
      };
      const onKeyDown = (event) => {
        if (event.key === "Escape") cleanup(false);
      };
      const updateWarning = () => {
        warning.hidden = input.value.length === 0 || input.value === workspaceName;
      };
      input.addEventListener("input", updateWarning);
      cancel.addEventListener("click", () => cleanup(false));
      confirm.addEventListener("click", () => {
        if (input.value !== workspaceName) {
          warning.hidden = false;
          input.focus();
          return;
        }
        cleanup(true);
      });
      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) cleanup(false);
      });
      document.addEventListener("keydown", onKeyDown);
      document.body.appendChild(overlay);
      releaseConfirm = this.openConfirmDialog(() => cleanup(false));
      input.focus();
    });
  }

  showFallbackConfirmDialog(message) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "sidebar-confirm-overlay";
      const dialog = document.createElement("div");
      dialog.className = "sidebar-confirm-dialog";
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-label", t("sidebar.deleteSessionAriaLabel"));
      const messageElement = document.createElement("div");
      messageElement.className = "sidebar-confirm-message";
      messageElement.textContent = message;
      const actions = document.createElement("div");
      actions.className = "sidebar-confirm-actions";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "sidebar-confirm-no";
      cancel.textContent = t("actions.cancel");
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.className = "sidebar-confirm-yes";
      confirm.textContent = t("actions.delete");
      actions.append(cancel, confirm);
      dialog.append(messageElement, actions);
      overlay.appendChild(dialog);

      // Same single-modal invariant as the stop confirm: this dialog owns the
      // slot while it is open, and settles exactly once.
      let settled = false;
      let releaseConfirm = () => {};
      const cleanup = (result) => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKeyDown);
        overlay.remove();
        releaseConfirm();
        resolve(result);
      };

      const onKeyDown = (event) => {
        if (event.key === "Escape") cleanup(false);
      };

      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) cleanup(false);
      });

      overlay.querySelector(".sidebar-confirm-no").addEventListener("click", () => cleanup(false));
      overlay.querySelector(".sidebar-confirm-yes").addEventListener("click", () => cleanup(true));

      document.addEventListener("keydown", onKeyDown);
      document.body.appendChild(overlay);
      releaseConfirm = this.openConfirmDialog(() => cleanup(false));
    });
  }

  isRegistryAvailable() {
    return Boolean(
      this.transport?.available &&
        this.transport.capabilities?.native &&
        typeof this.transport.listWorkspaces === "function",
    );
  }

  // Listing a host's registry rides the navigation face; changing it rides the
  // management face, which a paired remote page never has (D2). Using the list
  // gate for the mutations offered a dead "add project" / "remove" on a remote
  // host page: the op came back `forbidden_class` and nothing explained why.
  canManageRegistry() {
    return this.isRegistryAvailable() && Boolean(this.transport?.capabilities?.management);
  }

  async loadRegistryProjects(seq) {
    const [listResult, instances] = await Promise.all([
      this.transport.listWorkspaces(),
      this.fetchLiveInstances(),
    ]);
    if (seq <= this.loadInvalidatedThrough || seq < this.loadCommitted) return this.projects;
    const rows = Array.isArray(listResult?.workspaces) ? listResult.workspaces : [];
    const removedRows = Array.isArray(listResult?.removed) ? listResult.removed : [];
    const merged = mergeRegistryWorkspaces(rows, instances, this.projects);

    for (const reconciliation of merged.reconciliations) {
      if (this.expandedWorkspaces.delete(reconciliation.fromId)) {
        this.expandedWorkspaces.add(reconciliation.toId);
      }
    }
    // Lazy cache survives refreshes; attach cached sessions immediately so
    // expanded rows do not flash empty while the network round-trip runs.
    for (const project of merged.projects) {
      if (project.source !== "registry") continue;
      const cached = this.workspaceSessionsCache.get(workspacePathKey(project.path));
      if (cached) project.sessions = cached;
    }

    this._registryPins = registryPinsFromProjects(merged.projects);
    this.loadCommitted = seq;
    this.projects = merged.projects;
    this.applyProvisionalSession();

    if (removedRows.length > 0) {
      this.onSessionNotice?.(t("sidebar.workspaceMissingRemoved"));
    }

    this.render();
    try {
      cacheSidebarProjects(this.projects);
    } catch {
      /* caching is best-effort */
    }

    // Refresh sessions for every currently expanded registry row.
    for (const project of this.projects) {
      if (
        project.source === "registry" &&
        this.isWorkspaceExpanded(project) &&
        !this._registryBusyRows.has(project.workspaceId) &&
        !this.workspaceSessionsCache.has(workspacePathKey(project.path))
      ) {
        void this.ensureWorkspaceSessions(project);
      }
    }
    return this.projects;
  }

  /**
   * Lazily load one registry workspace's sessions on first expand.
   * Cache key is the canonical path; invalidation clears exactly that path.
   */
  async ensureWorkspaceSessions(project, { force = false } = {}) {
    // Tabbed interface: history is loaded on demand by the Open dialog instead.
    if (this.tabsMode) return;
    if (project?.source !== "registry") return;
    const loadGeneration = this._registrySessionLoadGeneration;
    const cacheKey = workspacePathKey(project.path);
    if (!cacheKey) return;
    // Host-bound identity is the raw DB uuid (registryId). The merged display
    // id carries a `ws:` prefix for UI identity; sending it to the host makes
    // workspace_root fail with workspace_not_found and the row stays empty.
    const hostWorkspaceId = project.registryId || project.workspaceId;
    const inFlight = this._registryBusyPromises.get(project.workspaceId);
    if (inFlight) {
      if (!force) return;
      await inFlight;
    }
    if (!force && this.workspaceSessionsCache.has(cacheKey)) {
      project.sessions = this.workspaceSessionsCache.get(cacheKey);
      this.applyOpenedSessionRows(project);
      this.render();
      return;
    }
    this._registryBusyRows.add(project.workspaceId);
    const loadPromise = (async () => {
      try {
        if (typeof this.transport?.workspaceSessions !== "function") {
          throw new Error("Host workspace sessions unavailable");
        }
        const data = await this.transport.workspaceSessions(hostWorkspaceId);
        if (loadGeneration !== this._registrySessionLoadGeneration) {
          console.debug("[Sidebar] session load dropped (generation moved)", {
            workspaceId: project.workspaceId,
            capturedGeneration: loadGeneration,
            currentGeneration: this._registrySessionLoadGeneration,
          });
          // The answer straddled a registry refresh (generation bump): the
          // payload is stale, but the refresh's own re-ensure was blocked by
          // THIS in-flight request, so nobody else will re-fetch — without a
          // retry here the expanded row stays blank until the user collapses
          // and re-expands it (cold-boot field defect). Fire-and-forget under
          // the current generation; consecutive refreshes merely queue a few
          // more retries, each of which lands or retries again.
          // Resolve the CURRENT row object: a refresh may have replaced the
          // projects array while this request was in flight, and writing the
          // retry's answer into the stale closure object would leave the
          // rendered (new) row blank.
          const current =
            this.projects.find((candidate) => candidate.workspaceId === project.workspaceId) ||
            project;
          console.debug("[Sidebar] session load retrying under current generation", {
            workspaceId: project.workspaceId,
          });
          this.ensureWorkspaceSessions(current, { force: true }).catch(() => {});
          return;
        }
        const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
        this.workspaceSessionsCache.set(cacheKey, sessions);
        project.dirName = data?.dirName ?? null;
        project.sessionCount = typeof data?.sessionCount === "number" ? data.sessionCount : null;
        project.sessions = sessions;
        this.applyProvisionalSession();
        this.applyOpenedSessionRows(project);
        this.render();
      } catch (error) {
        console.error("[Sidebar] workspace session load failed:", error);
      } finally {
        this._registryBusyRows.delete(project.workspaceId);
        this._registryBusyPromises.delete(project.workspaceId);
      }
    })();
    this._registryBusyPromises.set(project.workspaceId, loadPromise);
    await loadPromise;
  }

  /**
   * Keep one synthetic row for every open record whose session file has no
   * history row: the restored file may be gone, and the user must still be
   * able to click (retry) or close it. Deduped against the complete loaded
   * cache and the current provisional row — never against paged-visible rows
   * only — and never written back into the history cache.
   */
  applyOpenedSessionRows(project) {
    if (!project || !Array.isArray(project.sessions) || this.tabsMode) return;
    const key = workspacePathKey(project.path);
    if (project.source === "registry" && !this.workspaceSessionsCache.has(key)) return;
    const rows = project.sessions.filter((session) => !session?.openSynthetic);
    const liveTabs = this.openedTabsFor?.(project);
    const tabs = Array.isArray(liveTabs)
      ? liveTabs
      : (this.tabsProjectMeta.openSets?.get(project.workspaceId)?.tabs ?? []);
    const provisional = this.provisionalSession;
    for (const tab of tabs) {
      const file = tab?.sessionFile || "";
      // A bare runtime id is never a file path: no synthetic row.
      if (!file) continue;
      if (
        rows.some(
          (session) =>
            session?.filePath === file || (tab.sessionId && session?.id === tab.sessionId),
        )
      ) {
        continue;
      }
      if (
        provisional &&
        (provisional.filePath === file || provisional.sessionId === tab.sessionId)
      ) {
        continue;
      }
      rows.push({
        filePath: file,
        id: tab.sessionId,
        name: tab.title || t("tabs.untitled"),
        sessionFile: file,
        mtime: 0,
        openSynthetic: true,
      });
    }
    project.sessions = rows;
  }

  /** Drop the cached history of one workspace; next expand refetches it. */
  invalidateWorkspaceSessions(path) {
    const key = workspacePathKey(path);
    if (key) this.workspaceSessionsCache.delete(key);
    for (const project of this.projects) {
      if (project.source === "registry" && workspacePathKey(project.path) === key) {
        project.sessions = [];
      }
    }
  }

  /**
   * Single sidebar data-refresh entry. Startup, the refresh button,
   * registry-change broadcasts, sidebar mutations, and new-session
   * persistence all use this path. It reloads registry rows, invalidates
   * expanded-row caches, preserves keyed row/fold state, and re-warms counts.
   * Selecting an existing session is not a data refresh: it only changes the
   * active row and loads chat history in the main surface.
   */
  refresh(options = {}) {
    const targetKey = workspacePathKey(options.workspacePath);
    const registryAvailable = this.isRegistryAvailable();
    if (
      this._refreshPromise &&
      this._refreshRegistryAvailable === registryAvailable &&
      this._refreshScopeKey === targetKey
    ) {
      return this._refreshPromise;
    }
    const queued = this._queuedRefreshes.get(targetKey);
    if (queued) return queued;
    const refreshPromise = this._refreshQueue.then(() => {
      this._queuedRefreshes.delete(targetKey);
      return this._startRefresh(options);
    });
    this._queuedRefreshes.set(targetKey, refreshPromise);
    this._refreshQueue = refreshPromise.catch(() => {});
    return refreshPromise;
  }

  _startRefresh({ workspacePath = null } = {}) {
    const targetKey = workspacePathKey(workspacePath);
    const registryAvailable = this.isRegistryAvailable();
    // Coalesce before changing the request generation. Otherwise a second
    // click invalidates the first refresh's in-flight list response, then
    // returns its promise; expanded rows stay visibly empty until retry.
    if (
      this._refreshPromise &&
      this._refreshRegistryAvailable === registryAvailable &&
      this._refreshScopeKey === targetKey
    ) {
      return this._refreshPromise;
    }
    this._registrySessionLoadGeneration += 1;
    const focusWorkspacePath = workspacePathKey(this.getFocusWorkspacePath?.());
    const shouldRefreshProject = (project) =>
      this.isWorkspaceExpanded(project) ||
      (focusWorkspacePath && workspacePathKey(project.path) === focusWorkspacePath);
    this._registryBusyRows.clear();
    for (const project of this.projects) {
      if (
        project.source === "registry" &&
        shouldRefreshProject(project) &&
        (!targetKey || workspacePathKey(project.path) === targetKey)
      ) {
        this.workspaceSessionsCache.delete(workspacePathKey(project.path));
      }
    }
    // A newly persisted session can belong to a collapsed row. Invalidate its
    // cache too; the next expansion must not serve the pre-persistence list.
    if (targetKey) this.invalidateWorkspaceSessions(workspacePath);
    const refreshPromise = this.loadSessions()
      .then(async (projects) => {
        const targets = (projects || []).filter(
          (project) =>
            project.source === "registry" &&
            shouldRefreshProject(project) &&
            (!targetKey || workspacePathKey(project.path) === targetKey),
        );
        await Promise.all(targets.map((project) => this.ensureWorkspaceSessions(project)));
        return projects;
      })
      .finally(() => {
        if (this._refreshPromise === refreshPromise) {
          this._refreshPromise = null;
          this._refreshRegistryAvailable = null;
          this._refreshScopeKey = null;
        }
      });
    this._refreshPromise = refreshPromise;
    this._refreshRegistryAvailable = registryAvailable;
    this._refreshScopeKey = targetKey;
    return refreshPromise;
  }

  setProvisionalSession({ workspaceId, sessionId, sessionFile = null } = {}) {
    if (typeof workspaceId !== "string" || !workspaceId) return;
    const filePath = typeof sessionFile === "string" && sessionFile ? sessionFile : sessionId;
    if (typeof filePath !== "string" || !filePath) return;
    this.provisionalSession = {
      workspaceId,
      sessionId,
      filePath,
      name: t("sidebar.newSession"),
      timestamp: new Date().toISOString(),
      mtime: Date.now(),
      provisional: true,
    };
    this.applyProvisionalSession();
    this.render();
  }

  applyProvisionalSession() {
    const pending = this.provisionalSession;
    // Exactly one placeholder can be live per page. Any other provisional row
    // is stale UI state: a placeholder hydrated from the previous page's cache
    // (whose key may be a bare runtime id the host cannot canonicalize, so
    // selecting it fails with "Selected session is unavailable") or one left
    // behind by an earlier render cycle. Drop them all before reconciling.
    for (const project of this.projects) {
      if (!Array.isArray(project?.sessions)) continue;
      if (!project.sessions.some((session) => session?.provisional && session !== pending)) {
        continue;
      }
      project.sessions = project.sessions.filter(
        (session) => !session?.provisional || session === pending,
      );
    }
    if (!pending) return;
    const project = this.projects.find(
      (candidate) =>
        candidate?.registryId === pending.workspaceId ||
        candidate?.workspaceId === pending.workspaceId,
    );
    if (!project) return;
    const sessions = Array.isArray(project.sessions) ? project.sessions : [];
    if (
      sessions.some(
        (session) =>
          !session?.provisional &&
          (session?.filePath === pending.filePath ||
            session?.id === pending.sessionId ||
            // A restart reloads the route for an already-persisted session.
            // The placeholder is keyed by the runtime session id, which never
            // equals the scanned absolute path — match it through the file
            // name instead of leaving an unselectable "New chat" row next to
            // the persisted session.
            provisionalMatchesPersistedFile(session?.filePath, pending.sessionId)),
      )
    ) {
      this.provisionalSession = null;
      return;
    }
    project.sessions = [pending, ...sessions.filter((session) => !session?.provisional)];
    if (typeof project.sessionCount === "number") {
      project.sessionCount = Math.max(project.sessionCount, project.sessions.length);
    }
  }

  /** Drop the provisional row and its pending state: the unpersisted
    this.provisionalSession = null;
  /** Rebind the provisional row to the runtime's persisted JSONL path.
   * The route session id and the scanned row never compare equal (runtime
   * id vs absolute file path), so without this every later refresh
   * re-inserts the placeholder next to the persisted row. Call once the
   * mirror learns the real file; if the scanned list already has it, the
   * placeholder converges away on the spot. */
  rebindProvisionalSession(filePath) {
    const pending = this.provisionalSession;
    if (!pending || typeof filePath !== "string" || !filePath || pending.filePath === filePath) {
      return;
    }
    for (const project of this.projects) {
      if (!Array.isArray(project?.sessions)) continue;
      project.sessions = project.sessions.filter((session) => session !== pending);
    }
    pending.filePath = filePath;
    this.applyProvisionalSession();
    this.render();
  }

  retireProvisionalSession() {
    const pending = this.provisionalSession;
    if (!pending) return;
    this.provisionalSession = null;
    for (const project of this.projects) {
      if (!Array.isArray(project?.sessions)) continue;
      project.sessions = project.sessions.filter(
        (session) => session?.filePath !== pending.filePath,
      );
    }
  }

  async fetchLiveInstances() {
    try {
      const data = await this.transport?.runtimeInstances?.();
      const instances = Array.isArray(data?.instances) ? data.instances : [];
      this.liveInstancesSnapshot = instances;
      return instances;
    } catch {
      return [];
    }
  }

  /**
   * Load (or reload) the session list. On native desktops the source is the
   * DB registry via broker `workspace.list`. Browser/LAN surfaces fall back
   * to live-instance visibility only; history browsing is desktop-native.
   */
  async loadSessions({ retries = 4, retryDelayMs = 250, quiet = false } = {}) {
    void retries;
    void retryDelayMs;
    const seq = ++this.loadSeq;
    if (this.isRegistryAvailable()) {
      try {
        return await this.loadRegistryProjects(seq);
      } catch (error) {
        // A FAILED registry read is not a host without a registry. Downgrading
        // here replaced every real row with a live-only one, which lost the
        // project's id and its tab count (Dr. Lin field report 2026-11-30: the
        // current project's count read 0 after a refresh). Keep
        // the rows this page already has; the failure is logged and the next
        // refresh retries.
        console.error("[Sidebar] registry load failed:", error);
        return this.projects;
      }
    }
    // Browser/LAN surface: no broker-native access. Live windows stay visible;
    // history browsing requires the desktop registry by design.
    return this.loadLiveOnlySessions(seq, { quiet });
  }

  async loadLiveOnlySessions(seq, { quiet = false } = {}) {
    if (!quiet) this.renderSkeleton();
    const instances = await this.fetchLiveInstances();
    if (seq <= this.loadInvalidatedThrough || seq < this.loadCommitted) return this.projects;
    const merged = mergeRegistryWorkspaces([], instances, this.projects);
    for (const reconciliation of merged.reconciliations) {
      if (this.expandedWorkspaces.delete(reconciliation.fromId)) {
        this.expandedWorkspaces.add(reconciliation.toId);
      }
    }
    this._registryPins = null;
    this.loadCommitted = seq;
    this.projects = merged.projects;
    this.render();
    return this.projects;
  }

  renderSkeleton() {
    this.container.replaceChildren();
    for (let index = 0; index < 6; index += 1) {
      const skeleton = document.createElement("div");
      skeleton.className = "session-skeleton";
      const title = document.createElement("div");
      title.className = "session-skeleton-title";
      const meta = document.createElement("div");
      title.textContent = "";
      skeleton.append(title, meta);
      this.container.appendChild(skeleton);
    }
  }

  invalidateSessionLoads() {
    this.loadInvalidatedThrough = Math.max(this.loadInvalidatedThrough, this.loadSeq);
  }

  setSearchQuery(query) {
    this.searchQuery = query.toLowerCase().trim();

    // Clear pending full-text search
    if (this._searchTimer) clearTimeout(this._searchTimer);

    if (!this.searchQuery) {
      this._searchResults = null;
      this.applySearch();
      return;
    }

    // Instant: filter titles
    this.applySearch();

    // Debounced: full-text search (300ms)
    if (this.searchQuery.length >= 2) {
      this._searchTimer = setTimeout(() => this.fullTextSearch(this.searchQuery), 300);
    }
  }

  async fullTextSearch(query) {
    // Don't search if query changed since debounce
    if (query !== this.searchQuery) return;

    try {
      // Scope full-text search to the currently listed project paths so the
      // result surface matches what the sidebar shows.
      if (typeof this.transport?.searchSessions !== "function") {
        throw new Error("Host session search unavailable");
      }
      const data = await this.transport.searchSessions(query);
      if (query !== this.searchQuery) return; // stale

      this._searchResults = data.results || [];
      this.renderSearchResults();
    } catch (err) {
      console.error("[Sidebar] Search failed:", err);
      if (query !== this.searchQuery) return; // stale
      this._searchResults = [];
      this.renderSearchResults();
      this.onSessionNotice?.(t("sidebar.searchFailed"));
    }
  }

  renderSearchResults() {
    // Remove previous search results section
    const existing = this.container.querySelector(".search-results-group");
    if (existing) existing.remove();
    if (!this._searchResults || this._searchResults.length === 0) return;

    const group = document.createElement("div");
    group.className = "search-results-group";

    const header = document.createElement("div");
    header.className = "project-header search-results-header";
    const searchIcon = document.createElement("span");
    searchIcon.setAttribute("aria-hidden", "true");
    const searchGlyph = createActionIcon("search", 14);
    if (searchGlyph) searchIcon.appendChild(searchGlyph);
    const label = document.createElement("span");
    label.textContent = t("sidebar.messageMatches");
    const count = document.createElement("span");
    count.className = "project-count";
    count.textContent = String(this._searchResults.length);
    header.append(searchIcon, label, count);
    group.appendChild(header);

    const sessionsDiv = document.createElement("div");
    sessionsDiv.className = "project-sessions";

    for (const result of this._searchResults) {
      const entryId =
        (typeof result.entryId === "string" && result.entryId) ||
        (typeof result.matches?.[0]?.entryId === "string" && result.matches[0].entryId) ||
        null;
      const item = document.createElement("div");
      item.className = "session-item search-result-item";
      item.dataset.filePath = result.filePath;
      item.dataset.name = String(result.sessionName || "").toLowerCase();
      item.dataset.firstMessage = String(result.firstMessage || "").toLowerCase();
      if (entryId) item.dataset.entryId = entryId;

      if (result.filePath === this.activeSessionFile) {
        item.classList.add("active");
      }

      const title = getSessionDisplayTitle({
        name: result.sessionName,
        firstMessage: result.firstMessage,
      });
      const snippet = result.matches[0]?.snippet || "";
      const matchCount = result.matches.length;
      const time = this.formatTime(result.sessionTimestamp);

      const titleRow = document.createElement("div");
      titleRow.className = "session-title-row";
      const titleElement = document.createElement("div");
      titleElement.className = "session-title";
      titleElement.title = title;
      titleElement.textContent = title;
      titleRow.appendChild(titleElement);
      const renameBlocked = this.renameBlockedReason(result.filePath);
      const renameButton = document.createElement("button");
      renameButton.type = "button";
      renameButton.className = "session-rename-btn";
      renameButton.title = renameBlocked || t("sidebar.rename");
      renameButton.setAttribute("aria-label", renameBlocked || t("sidebar.renameSessionAriaLabel"));
      if (renameBlocked) {
        renameButton.disabled = true;
        renameButton.classList.add("action-hidden");
      }
      const renameIcon = createActionIcon("pencil", 13);
      if (renameIcon) renameButton.appendChild(renameIcon);
      renameButton.addEventListener("click", (event) => {
        event.stopPropagation();
        if (renameButton.disabled) return;
        this.startRename(item, {
          filePath: result.filePath,
          name: result.sessionName || "",
          firstMessage: result.firstMessage || "",
        });
      });
      titleRow.appendChild(renameButton);
      const snippetElement = document.createElement("div");
      snippetElement.className = "search-snippet";
      appendHighlightedText(snippetElement, snippet, this.searchQuery);
      const meta = document.createElement("div");
      meta.className = "session-meta";
      meta.textContent = time;
      if (matchCount > 1) meta.append(` · ${t("sidebar.matchCount", { count: matchCount })}`);
      item.append(titleRow, snippetElement, meta);

      // Find the matching project/session to pass to onSessionSelect
      item.addEventListener("contextmenu", (event) => {
        // Search rows keep their old look: no tint, no Close entry.
        this.showSessionContextMenu(
          event,
          item,
          {
            filePath: result.filePath,
            name: result.sessionName || "",
            firstMessage: result.firstMessage || "",
          },
          { suppressClose: true },
        );
      });
      item.addEventListener("click", () => {
        const searchOptions = entryId ? { entryId } : undefined;
        for (const project of this.projects) {
          const session = project.sessions.find(
            (s) =>
              s.filePath === result.filePath ||
              (result.sessionId &&
                (s.id === result.sessionId || s.sessionId === result.sessionId)) ||
              (typeof result.fileName === "string" &&
                result.fileName &&
                typeof s.filePath === "string" &&
                (s.filePath === result.fileName || s.filePath.endsWith(`/${result.fileName}`))),
          );
          if (session) {
            this.revealSessionInWorkspace(project, session);
            if (searchOptions) this.onSessionSelect(session, project, searchOptions);
            else this.onSessionSelect(session, project);
            return;
          }
        }
        // Session not in loaded list (unlikely) — try switching by path
        const session = { filePath: result.filePath, name: result.sessionName };
        const project = { path: result.project };
        if (searchOptions) this.onSessionSelect(session, project, searchOptions);
        else this.onSessionSelect(session, project);
      });

      sessionsDiv.appendChild(item);
    }

    group.appendChild(sessionsDiv);
    // Insert at top of container
    this.container.insertBefore(group, this.container.firstChild);
    this.rebuildStatusIndex();
  }

  highlightMatch(text, query) {
    const fragment = document.createDocumentFragment();
    appendHighlightedText(fragment, text, query);
    return fragment;
  }
  applySearch() {
    if (!this.searchQuery) {
      this.container.querySelectorAll(".session-item").forEach((el) => {
        el.classList.remove("hidden");
      });
      this.container.querySelectorAll(".project-group, .pinned-group").forEach((el) => {
        el.style.display = "";
      });
      const searchGroup = this.container.querySelector(".search-results-group");
      if (searchGroup) searchGroup.remove();
      return;
    }

    this.container.querySelectorAll(".project-group").forEach((group) => {
      let hasVisible = false;
      const projectMatches = (group.dataset.projectSearchText || "").includes(this.searchQuery);
      group.querySelectorAll(".session-item").forEach((item) => {
        const matches = projectMatches || this.sessionItemMatchesSearch(item);
        item.classList.toggle("hidden", !matches);
        if (matches) hasVisible = true;
      });
      group.style.display = hasVisible ? "" : "none";
    });
  }

  sessionItemMatchesSearch(item) {
    const searchable = [
      item.dataset.name || "",
      item.dataset.firstMessage || "",
      item.dataset.projectSearchText || "",
    ];
    return searchable.some((value) => value.includes(this.searchQuery));
  }

  setActive(filePath) {
    if (this.activeSessionFile === filePath) return;
    this.activeSessionFile = filePath;
    if (filePath && this.unread.has(filePath)) {
      this.unread.delete(filePath);
      this.saveUnread();
    }
    // Opening a session is reading it: a failure or a waiting request it was
    // flagged for is now in front of the user.
    // In tabs mode only the results are read: a request that still waits for
    // an answer keeps its light until it is answered or cancelled.
    if (filePath && !(this.tabsMode && this.attention.get(filePath) === "waiting")) {
      this.attention.delete(filePath);
    }
    // Workspace header actions depend on which project owns the active
    // session. Render through the keyed row cache so the Focus button appears
    // immediately without a sidebar data refresh.
    this.render();
  }

  clearActive() {
    this.activeSessionFile = null;
    this.container.querySelectorAll(".session-item").forEach((el) => {
      el.classList.remove("active");
    });
    this.container.querySelectorAll(".session-item[data-file-path]").forEach((el) => {
      this.applyStatusToItem(el.dataset.filePath);
    });
  }

  // ═══════════════════════════════════════
  // Context Menu
  // ═══════════════════════════════════════

  showWorkspaceContextMenu(event, workspace) {
    event.preventDefault();
    // One action at a time: a confirm left open from the previous action must
    // not outlive this new one (PM finding B9).
    this.closeConfirmDialog();
    this.closeContextMenu();

    const registryRow = workspace?.source === "registry";
    const isPinned = Boolean(registryRow && workspace.pinned);
    const items = [
      // Classic rows: new chat moved from the header "+" into this menu.
      ...(!this.tabsMode && this.onNewChat
        ? [
            {
              iconKind: "message-square-plus",
              label: t("sidebar.newChat", { path: this.workspaceDisplayName(workspace) }),
              action: () => this.onNewChat(workspace),
            },
          ]
        : []),
      // Tabbed mode: the tab bar's own two entries, scoped to THIS row's
      // project (Dr. Lin 2026-12-04). Registry rows only — a live-only row has
      // no workspace id, and the shell cannot enter a project it cannot name.
      ...(this.tabsMode && registryRow && this.onOpenProjectSession && this.onNewProjectSession
        ? [
            {
              iconKind: "message-square",
              label: t("tabs.openAction"),
              action: () => this.onOpenProjectSession(workspace),
            },
            {
              iconKind: "message-square-plus",
              label: t("tabs.newAction"),
              action: () => this.onNewProjectSession(workspace),
            },
          ]
        : []),
      ...(registryRow && this.canManageRegistry()
        ? [
            {
              iconKind: "pin",
              label: isPinned ? t("sidebar.unpinWorkspace") : t("sidebar.pinWorkspace"),
              action: () => void this.toggleWorkspacePin(workspace, isPinned),
            },
          ]
        : []),
      {
        iconKind: "folder",
        // macOS calls the system file manager Finder; other platforms get the
        // neutral name instead of leaking macOS wording.
        label: t(isMacOSRuntime() ? "sidebar.openInFinder" : "sidebar.openInFileManager"),
        action: () => this.onOpenProject?.(workspace),
      },
      // Multi-window §5 entry 2 (landing project list): registry-backed rows
      // only — open_workspace fails closed for unregistered roots, so a
      // live-only row would render a permanently dead item.
      ...(!this.tabsMode &&
      registryRow &&
      this.isRegistryAvailable() &&
      this.onOpenWorkspaceNewWindow
        ? [
            {
              iconKind: "external-link",
              label: t("sidebar.openInNewWindow"),
              action: () => this.onOpenWorkspaceNewWindow(workspace),
            },
          ]
        : []),
      // Stop Running (plan T7/D6, Dr. Lin decision 2): the one user path that
      // ends a single workspace's Pi runtime. Closing a window detaches
      // instead of stopping, so without this entry a background workspace's
      // runtime could not be stopped at all. Absent when nothing runs there
      // (nothing to stop) and on live-only rows (no registered id the host
      // would act on), never a permanently dead item. Tabs mode hides it: the
      // project entry there is "Close project", which already ends the
      // project's runtimes and its tabs together, so a stop-only entry would
      // leave the user with tabs whose runtime is gone (Dr. Lin 2026-12-01).
      ...(this.canStopWorkspace(workspace) && !this.tabsMode
        ? [
            {
              iconKind: "square",
              label: t("sidebar.stopWorkspace"),
              action: () => void this.stopWorkspace(workspace),
            },
          ]
        : []),
      // Registry rows offer list-removal without touching the directory or
      // its session files — unlike the destructive batch delete below. The
      // current workspace itself is never removable: its window cannot be
      // closed, so un-registering it would strand a live row permanently.
      // Tabs mode omits it entirely: un-registering there would leave the
      // project's open tabs and runtime behind, so it closes the project
      // instead (Dr. Lin field report 2026-11-30).
      ...(registryRow && this.canManageRegistry() && !this.tabsMode
        ? [
            {
              iconKind: "x",
              label: t("sidebar.removeFromList"),
              disabledReason: this.isCurrentWorkspace?.(workspace)
                ? t("sidebar.removeDisabledCurrent")
                : null,
              action: () => void this.removeFromList(workspace),
            },
          ]
        : []),
      // Tabbed mode: one entry that closes the project as a whole (every open
      // tab and its runtime, Side Chats, then the list row) replaces the batch
      // session delete, which would delete history behind the open tabs.
      ...(registryRow && this.tabsMode
        ? [
            {
              iconKind: "x",
              label: t("sidebar.closeProject"),
              action: () => void this.closeProject(workspace),
            },
          ]
        : []),
      ...(this.tabsMode
        ? []
        : [
            {
              iconKind: "trash-2",
              label: t("sidebar.deleteWorkspaceMainSessions"),
              action: () => this.deleteWorkspaceSessions(workspace),
            },
          ]),
    ];

    const menu = document.createElement("div");
    menu.className = "sidebar-context-menu";
    menu.setAttribute("role", "menu");
    for (const item of items) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "context-menu-item";
      row.setAttribute("role", "menuitem");

      const icon = document.createElement("span");
      icon.className = `context-menu-icon${item.iconClass ? ` ${item.iconClass}` : ""}`;
      icon.setAttribute("aria-hidden", "true");
      if (item.iconKind) {
        const iconNode = createActionIcon(item.iconKind);
        if (iconNode) icon.appendChild(iconNode);
      }
      const label = document.createElement("span");
      label.textContent = item.label;
      row.append(icon, label);
      if (item.disabledReason) {
        row.disabled = true;
        row.title = item.disabledReason;
        row.setAttribute("aria-label", item.disabledReason);
      }
      row.addEventListener("click", (clickEvent) => {
        clickEvent.stopPropagation();
        this.closeContextMenu();
        item.action();
      });
      menu.appendChild(row);
    }

    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    let x = event.clientX;
    let y = event.clientY;
    if (x + rect.width > window.innerWidth) x = window.innerWidth - rect.width - 8;
    if (y + rect.height > window.innerHeight) y = window.innerHeight - rect.height - 8;
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    this.contextMenu = menu;
  }

  /**
   * DB pin/unpin for registry rows; cookie store stays the browser fallback.
   * Refresh reloads server-side ordering (pinned DESC, last_opened DESC).
   */
  async toggleWorkspacePin(workspace, currentlyPinned) {
    if (workspace?.source !== "registry" || !this.canManageRegistry()) return;
    try {
      await this.transport.setWorkspacePinned(workspace.registryId, !currentlyPinned);
    } catch (error) {
      console.error("[Sidebar] workspace pin failed:", error);
      return;
    }
    await this.refresh();
  }

  /**
   * Live runtimes still attached to this workspace row. The sidebar's running
   * set — never the existence of a window — is what the stop entry keys on:
   * closing a window detaches without stopping (plan D6/T7).
   */
  workspaceRunningInstances(workspace) {
    return Array.isArray(workspace?.runningInstances) ? workspace.runningInstances : [];
  }

  /** The workspace's display name for dialogs and notices (path as a fallback). */
  workspaceDisplayName(workspace) {
    return (
      workspace?.folderName ||
      basenameLocalPath(workspace?.path) ||
      workspace?.path ||
      t("sidebar.unavailable")
    );
  }

  /**
   * Whether this row offers "Stop Running" (plan D6/T7, Dr. Lin decision 2): a
   * registry row with at least one live runtime, on a native transport that can
   * carry the op. A live-only row (removed from the list, agent still running)
   * has no registered id the host would act on, so it shows no entry rather
   * than one that could only fail; with nothing running there is nothing to
   * stop, so the entry is absent instead of permanently disabled.
   */
  canStopWorkspace(workspace) {
    return Boolean(
      workspace?.source === "registry" &&
        workspace.registryId &&
        this.canManageRegistry() &&
        typeof this.transport?.stopWorkspace === "function" &&
        this.workspaceRunningInstances(workspace).length > 0,
    );
  }

  /**
   * Confirm dialog for closing a project. Names the project and says what the
   * close ends: every open tab and running session (Side Chats included), and
   * the row itself. History is kept, so the message never claims deletion.
   */
  confirmProjectClose(workspaceName, live) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "sidebar-confirm-overlay";
      const dialog = document.createElement("div");
      dialog.className = "sidebar-confirm-dialog";
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-label", t("sidebar.closeProject"));

      const message = document.createElement("div");
      message.className = "sidebar-confirm-message";
      message.textContent = t("sidebar.closeProjectConfirm", { workspace: workspaceName });
      dialog.appendChild(message);
      if (live.some((instance) => instance?.streaming)) {
        const busy = document.createElement("div");
        busy.className = "sidebar-confirm-message";
        busy.textContent = t("sidebar.closeProjectWorking");
        dialog.appendChild(busy);
      }

      const actions = document.createElement("div");
      actions.className = "sidebar-confirm-actions";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "sidebar-confirm-no";
      cancel.textContent = t("actions.cancel");
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.className = "sidebar-confirm-yes";
      confirm.textContent = t("sidebar.closeProject");
      actions.append(cancel, confirm);
      dialog.appendChild(actions);
      overlay.appendChild(dialog);

      let settled = false;
      let releaseConfirm = () => {};
      const cleanup = (result) => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKeyDown);
        overlay.remove();
        releaseConfirm();
        resolve(result);
      };
      const onKeyDown = (event) => {
        if (event.key === "Escape") cleanup(false);
      };
      cancel.addEventListener("click", () => cleanup(false));
      confirm.addEventListener("click", () => cleanup(true));
      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) cleanup(false);
      });
      document.addEventListener("keydown", onKeyDown);
      document.body.appendChild(overlay);
      releaseConfirm = this.openConfirmDialog(() => cleanup(false));
    });
  }

  /**
   * Close one project (Dr. Lin 2026-11-30): the host stops every runtime it
   * owns and clears its tab record and registry row in one step. Cancel writes
   * nothing; a refusal keeps the row and reports why, and this window only
   * leaves the project once the host confirmed the close.
   */
  async closeProject(workspace) {
    if (workspace?.source !== "registry" || !this.canManageRegistry()) return;
    if (typeof this.transport?.projectClose !== "function") return;
    const live = this.workspaceRunningInstances(workspace);
    const workspaceName = this.workspaceDisplayName(workspace);
    if (!(await this.confirmProjectClose(workspaceName, live))) return;
    try {
      await this.transport.projectClose(workspace.registryId);
    } catch (error) {
      console.error("[Sidebar] close project failed:", error);
      this.onSessionNotice?.(
        t("sidebar.closeProjectPartial", { reason: String(error?.message || error) }),
      );
      return;
    }
    // The shell takes the window out of the closed project (the tab set and
    // the chat surface cannot outlive the row).
    await this.onProjectClosed?.(workspace);
    // No list reload: re-reading every project's tab count published 0 for the
    // projects this window is not in (Dr. Lin field report 2026-11-30). The
    // closed row — and only that row — leaves this window's list.
    this.removeProjectRow(workspace);
  }

  /**
   * Drop one project's row without reloading the list. A close, from this
   * window or broadcast by another one, removes exactly that row: its cached
   * history, fold state and tab count. Every other row keeps its DOM node,
   * scroll position and count.
   */
  removeProjectRow(workspace) {
    const workspaceId = workspace?.workspaceId;
    if (!workspaceId) return false;
    // A refresh already on the wire answers with a list built before this
    // row left; committing it put the closed project straight back. Drop those
    // answers instead of reloading: every other row keeps its node.
    this.invalidateSessionLoads();
    this.invalidateWorkspaceSessions(workspace.path);
    this.expandedWorkspaces.delete(this.getWorkspaceExpansionKey(workspace));
    this._projectRowCache.delete(workspaceId);
    this.tabsProjectMeta.counts.delete(workspaceId);
    // Match by id: a list refresh landing while the close confirm is open
    // replaces the project objects, so the closed row may no longer be the
    // same reference.
    const remaining = this.projects.filter((item) => item?.workspaceId !== workspaceId);
    if (remaining.length === this.projects.length) return false;
    this.projects = remaining;
    // The pin outlived the row and rendered the closed project as an
    // unavailable pinned group; the cookie snapshot painted it again on the
    // next navigation.
    this._registryPins = (this._registryPins ?? []).filter((pin) => pin?.id !== workspaceId);
    this.render();
    cacheSidebarProjects(this.projects);
    return true;
  }
  /**
   * Confirm dialog for the stop entry: names the workspace and what is running
   * there, because stopping ends whatever the runtime was doing. The confirm
   * button is labelled with the stop action, not with `actions.delete`.
   */
  confirmWorkspaceStop(workspaceName, live) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "sidebar-confirm-overlay";
      const dialog = document.createElement("div");
      dialog.className = "sidebar-confirm-dialog";
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      dialog.setAttribute("aria-label", t("sidebar.stopWorkspace"));

      const message = document.createElement("div");
      message.className = "sidebar-confirm-message";
      message.textContent = t("sidebar.stopWorkspaceConfirm", {
        workspace: workspaceName,
        count: live.length,
      });
      dialog.appendChild(message);
      // The running *state*, not just the count: a mid-turn stop kills the turn.
      if (live.some((instance) => instance?.streaming)) {
        const busy = document.createElement("div");
        busy.className = "sidebar-confirm-message";
        busy.textContent = t("sidebar.stopWorkspaceStreaming");
        dialog.appendChild(busy);
      }

      const actions = document.createElement("div");
      actions.className = "sidebar-confirm-actions";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "sidebar-confirm-no";
      cancel.textContent = t("actions.cancel");
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.className = "sidebar-confirm-yes";
      confirm.textContent = t("sidebar.stopWorkspace");
      actions.append(cancel, confirm);
      dialog.appendChild(actions);
      overlay.appendChild(dialog);

      // Settling is idempotent: the dialog can be closed by its own buttons,
      // by Escape, or by the next action dismissing it as stale, and the first
      // of those wins.
      let settled = false;
      let releaseConfirm = () => {};
      const cleanup = (result) => {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKeyDown);
        overlay.remove();
        releaseConfirm();
        resolve(result);
      };
      const onKeyDown = (event) => {
        if (event.key === "Escape") cleanup(false);
      };
      cancel.addEventListener("click", () => cleanup(false));
      confirm.addEventListener("click", () => cleanup(true));
      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) cleanup(false);
      });
      document.addEventListener("keydown", onKeyDown);
      document.body.appendChild(overlay);
      releaseConfirm = this.openConfirmDialog(() => cleanup(false));
    });
  }

  /**
   * Stop one workspace's runtime (plan D6/T7). Deliberately allowed for the
   * current workspace, unlike list-removal: the row stays registered and the
   * open window degrades to the ordinary stopped-session state — the host
   * publishes `runtime_stopped` for the session it rendered, so the green dot
   * and queue pills go with the process.
   */
  async stopWorkspace(workspace) {
    if (!this.canStopWorkspace(workspace)) return;
    const live = this.workspaceRunningInstances(workspace);
    const workspaceName = this.workspaceDisplayName(workspace);
    if (!(await this.confirmWorkspaceStop(workspaceName, live))) return;
    try {
      await this.transport.stopWorkspace(workspace.registryId);
    } catch (error) {
      console.error("[Sidebar] stop workspace failed:", error);
      this.onSessionNotice?.(t("sidebar.stopWorkspaceFailed"));
      return;
    }
    // The stopped runtime drops out of the inventory; its streaming light is
    // gone with it, and the shell refreshes instance-derived state without
    // touching the open set.
    for (const instance of live) {
      if (instance?.sessionFile) this.setStreaming(instance.sessionFile, false);
    }
    this.onWorkspaceStopped?.(workspace, live);
    try {
      await this.refresh({ workspacePath: workspace.path });
    } catch (error) {
      // A reload failure must not swallow the outcome the user just confirmed.
      console.error("[Sidebar] refresh after workspace stop failed:", error);
    }
    this.onSessionNotice?.(
      t("sidebar.stopWorkspaceStopped", { workspace: workspaceName, count: live.length }),
    );
  }

  /** Remove a registry row only; directories and session files untouched. */
  async removeFromList(workspace) {
    if (workspace?.source !== "registry" || !this.canManageRegistry()) return;
    // The current workspace's window cannot be closed; refuse the
    // un-registration rather than stranding a live row the user cannot
    // dismiss (mirrors the delete-disabled protections on sessions).
    if (this.isCurrentWorkspace?.(workspace)) {
      this.onSessionNotice?.(t("sidebar.removeDisabledCurrent"));
      return;
    }
    let removed = false;
    try {
      await this.transport.removeWorkspace(workspace.registryId);
      this.invalidateWorkspaceSessions(workspace.path);
      this.expandedWorkspaces.delete(workspace.workspaceId);
      this._projectRowCache.delete(workspace.workspaceId);
      removed = true;
    } catch (error) {
      console.error("[Sidebar] remove from list failed:", error);
    } finally {
      await this.refresh();
    }
    if (!removed) return;
    // After the reload a still-running window keeps a temporary live row;
    // say so instead of implying the workspace vanished entirely.
    const key = workspacePathKey(workspace.path);
    const stillRunning = this.projects.some(
      (project) => project.source === "live" && workspacePathKey(project.path) === key,
    );
    this.onSessionNotice?.(
      t(stillRunning ? "sidebar.removedFromListStillRunning" : "sidebar.removedFromList"),
    );
  }

  /** Toolbar entry: pick a folder via broker, register it, expand the row. */
  async addProjectViaPicker() {
    if (!this.canManageRegistry()) {
      this.onSessionNotice?.(t("sidebar.addProjectDesktopOnly"));
      return;
    }
    let pickedPath = "";
    try {
      const picked = await this.transport.pickFolder();
      pickedPath = typeof picked === "string" ? picked : (picked?.path ?? "");
    } catch (error) {
      // Only a CANCEL resolves empty (the native picker answers `null`). A
      // rejection means the picker never answered — the forwarded surface op
      // failed — and treating that as a cancel made the first "add project"
      // look like a button that does nothing (Dr. Lin 2026-12-04 field report).
      this.onSessionNotice?.(`${t("sidebar.addFailed")}: ${String(error?.message || error)}`);
      return;
    }
    if (!pickedPath) return;
    let result;
    try {
      result = await this.transport.addWorkspace(pickedPath);
    } catch (error) {
      this.onSessionNotice?.(`${t("sidebar.addFailed")}: ${String(error?.message || error)}`);
      return;
    }
    const added = result?.added !== false;
    if (result?.workspace?.workspaceId) {
      const workspaceId = `ws:${result.workspace.workspaceId}`;
      this.expandedWorkspaces.add(workspaceId);
    }
    // Tabs mode: a registered project has no open tab, so it is entered as the
    // empty project it is (P5) — never by starting its first session. A session
    // spawned here runs with no session file, so the host cannot prove which
    // JSONL it writes and its fail-closed prepare guard then refuses every open
    // of that project's history ("runtime identity … is unverified; retry").
    // Registry row first: the Open dialog resolves the project from these rows.
    if (this.tabsMode && typeof this.onTabProjectEnter === "function") {
      await this.refresh();
      const entered = this.projects.find(
        (candidate) =>
          result?.workspace?.workspaceId && candidate.registryId === result.workspace.workspaceId,
      ) ?? { ...result?.workspace, path: result?.workspace?.canonicalPath || pickedPath };
      this.onTabProjectEnter(entered);
      return;
    }
    if (typeof this.onRegisterWorkspace === "function") {
      const launched = await this.onRegisterWorkspace(
        result?.workspace?.canonicalPath || pickedPath,
      );
      if (launched !== false) return;
    }
    // Non-native callers retain the old local refresh behavior. Native callers
    // navigate to the new owner-bound session, whose first sidebar load is the
    // authoritative refresh and avoids rendering an empty intermediate row.
    await this.refresh();
    if (added && result?.workspace?.workspaceId) {
      const project = this.projects.find(
        (candidate) =>
          candidate.source === "registry" && candidate.registryId === result.workspace.workspaceId,
      );
      if (project) await this.ensureWorkspaceSessions(project);
    }
  }

  deletionBlockedReason(filePath) {
    if (filePath === this.activeSessionFile) return t("sidebar.deleteDisabledActive");
    if (this.streamingFiles.has(filePath)) return t("sidebar.deleteDisabledStreaming");
    if (this.isLiveSession(filePath)) return t("sidebar.deleteDisabledRunning");
    return null;
  }

  /** Rename is blocked only while the session is the open one or has a
   * running turn. An idle session with a background runtime stays renameable:
   * renaming appends one `session_info` name event instead of rewriting the
   * transcript. (Delete is stricter and still refuses live runtimes.) */
  renameBlockedReason(filePath) {
    if (filePath === this.activeSessionFile) return t("sidebar.renameDisabledActive");
    if (this.streamingFiles.has(filePath)) return t("sidebar.renameDisabledStreaming");
    return null;
  }

  isLiveSession(filePath) {
    const live =
      typeof this.getLiveInstances === "function"
        ? this.getLiveInstances()
        : this.liveInstancesSnapshot;
    return Array.isArray(live) && live.some((instance) => instance?.sessionFile === filePath);
  }

  // Deletes every deletable session of a workspace in one confirmed batch.
  // Paths the server reports as `running` or `errors` remain protected;
  // only confirmed deletions are removed after the session list reloads.
  async deleteWorkspaceSessions(workspace) {
    if (!workspace) return;
    const inFlight = this._registryBusyPromises.get(workspace.workspaceId);
    if (inFlight) await inFlight;
    const currentWorkspace =
      this.projects.find(
        (project) => workspacePathKey(project.path) === workspacePathKey(workspace.path),
      ) || workspace;
    const workspaceKey = workspacePathKey(currentWorkspace.path);
    if (
      currentWorkspace.source === "registry" &&
      (inFlight ||
        (!this.workspaceSessionsCache.has(workspaceKey) &&
          (!Array.isArray(currentWorkspace.sessions) || currentWorkspace.sessions.length === 0)))
    ) {
      await this.ensureWorkspaceSessions(currentWorkspace, { force: true });
    }
    const filePaths = (currentWorkspace.sessions || [])
      .map((session) => session?.filePath)
      .filter(
        (filePath) =>
          typeof filePath === "string" && filePath && this.deletionBlockedReason(filePath) === null,
      );
    if (filePaths.length === 0) return;
    const workspaceName =
      currentWorkspace?.folderName ||
      basenameLocalPath(currentWorkspace?.path) ||
      currentWorkspace?.path ||
      t("sidebar.unavailable");
    const ok = await this.confirmWorkspaceDeletion(workspaceName, filePaths.length);
    if (!ok) return;

    let data = { deleted: 0, running: [], errors: [] };
    try {
      if (typeof this.transport?.sessionDeleteBatch !== "function") {
        throw new Error("Host session delete unavailable");
      }
      data = await this.transport.sessionDeleteBatch(filePaths);
      if ((data.running || []).length > 0) {
        this.onSessionNotice?.(t("sidebar.deleteSessionRunning"));
      }
    } catch (err) {
      console.error("[Sidebar] deleteWorkspaceSessions failed:", err);
      this.onSessionNotice?.(t("sidebar.deleteSessionFailed"));
    }

    // A batch that deleted nothing while reporting per-path errors is a
    // failure, not a silent no-op: every confirmed path was rejected.
    if (data.deleted === 0 && (data.errors || []).length > 0) {
      this.onSessionNotice?.(t("sidebar.deleteSessionFailed"));
    }

    // Batch deletes must invalidate this workspace's cache or the reload
    // below would restore the deleted sessions from it (ghost entries).
    this.invalidateWorkspaceSessions(workspace?.path);
    for (const filePath of filePaths) {
      if (!(data.errors || []).includes(filePath)) this.onSessionDeleted?.(filePath);
    }
    await this.refresh({ workspacePath: currentWorkspace.path });
  }

  closeContextMenu() {
    if (this.contextMenu) {
      this.contextMenu.remove();
      this.contextMenu = null;
    }
  }

  /**
   * Register the confirm this call just opened and return the release for its
   * own cleanup. Opening a second confirm (or asking to close) settles the
   * pending one as cancelled first, so two modals can never be on screen.
   */
  openConfirmDialog(cancel) {
    this.closeConfirmDialog();
    const entry = { cancel };
    this.confirmDialog = entry;
    return () => {
      if (this.confirmDialog === entry) this.confirmDialog = null;
    };
  }

  /**
   * Settle an open confirm as cancelled.
   *
   * The confirms are modal overlays, but a synthetic or dispatched click can
   * reach an action behind one (a test harness, `element.click()`). Every
   * workspace/session action therefore starts by dismissing whatever confirm is
   * still open: otherwise the leftover "Stop Running?" dialog reads as *the
   * dialog that action opened* (PM finding B9).
   */
  closeConfirmDialog() {
    const pending = this.confirmDialog;
    if (!pending) return;
    this.confirmDialog = null;
    pending.cancel();
  }

  showSessionContextMenu(event, itemEl, session, options = {}) {
    event?.preventDefault();
    this.closeConfirmDialog();
    this.closeContextMenu();
    if (!session?.filePath) return;
    const provisional = session.provisional === true;
    const project =
      options.project ||
      this.projects.find((candidate) =>
        (candidate.sessions || []).some((row) => row.filePath === session.filePath),
      ) ||
      null;
    // Menu eligibility is decided separately from rename permission: the
    // read-only projection says whether this row is open, and the shell's
    // callback says whether this window can stop an exact runtime at all.
    const projection =
      options.rowProjection ?? options.projection ?? this.rowProjectionFor(session, project);
    const renameBlocked = provisional ? true : Boolean(this.renameBlockedReason(session.filePath));
    const showClose = Boolean(
      !options.suppressClose &&
        projection?.open &&
        typeof this.onCloseSession === "function" &&
        (typeof this.canCloseSession !== "function" || this.canCloseSession(session, project)),
    );
    const menu = document.createElement("div");
    menu.className = "sidebar-context-menu";
    menu.setAttribute("role", "menu");
    let hasItem = false;
    if (!provisional && typeof this.transport?.openWorkspace === "function") {
      // Multi-window §5 entry 3: any session can ask for its own window. The
      // daemon's reuse/take-over chain (§6) decides spawn vs. hand-over.
      hasItem = true;
      const openInWindow = document.createElement("button");
      openInWindow.type = "button";
      openInWindow.className = "context-menu-item";
      openInWindow.setAttribute("role", "menuitem");
      openInWindow.textContent = t("sidebar.openInNewWindow");
      openInWindow.addEventListener("click", async (clickEvent) => {
        clickEvent.stopPropagation();
        this.closeContextMenu();
        const owner = this.projects.find((candidate) =>
          (candidate.sessions || []).some((row) => row.filePath === session.filePath),
        );
        const cwd = owner?.path || session?.cwd || "";
        try {
          await this.transport.openWorkspace(cwd, {
            sessionPath: session.filePath,
            openWindow: true,
          });
        } catch {
          this.onSessionNotice?.(t("sidebar.openInNewWindowFailed"));
        }
      });
      menu.appendChild(openInWindow);
    }
    if (showClose) {
      hasItem = true;
      const closeSession = document.createElement("button");
      closeSession.type = "button";
      closeSession.className = "context-menu-item";
      closeSession.setAttribute("role", "menuitem");
      closeSession.textContent = t("tabs.openClose");
      closeSession.addEventListener("click", (clickEvent) => {
        clickEvent.stopPropagation();
        this.closeContextMenu();
        // The shell re-checks project, membership and capability on click.
        this.onCloseSession(session, project);
      });
      menu.appendChild(closeSession);
    }
    if (!provisional && !renameBlocked) {
      hasItem = true;
      const rename = document.createElement("button");
      rename.type = "button";
      rename.className = "context-menu-item";
      rename.setAttribute("role", "menuitem");
      rename.textContent = t("sidebar.rename");
      rename.addEventListener("click", (clickEvent) => {
        clickEvent.stopPropagation();
        this.closeContextMenu();
        this.startRename(itemEl, session);
      });
      menu.appendChild(rename);
    }
    if (!hasItem) return;
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    const anchor = event || itemEl.getBoundingClientRect();
    const clientX = event ? event.clientX : anchor.left;
    const clientY = event ? event.clientY : anchor.bottom;
    const x = Math.min(clientX, window.innerWidth - rect.width - 8);
    const y = Math.min(clientY, window.innerHeight - rect.height - 8);
    menu.style.left = `${Math.max(8, x)}px`;
    menu.style.top = `${Math.max(8, y)}px`;
    this.contextMenu = menu;
  }

  renameSession(filePath, session, itemEl) {
    const targetItem =
      itemEl ||
      Array.from(this.container.querySelectorAll(".session-item")).find(
        (item) => item.dataset.filePath === filePath,
      );
    if (targetItem) this.startRename(targetItem, { ...session, filePath });
  }

  startRename(itemEl, session = null) {
    const filePath = session?.filePath || itemEl?.dataset?.filePath;
    if (filePath && this.renameBlockedReason(filePath)) return;
    const titleEl = itemEl.querySelector(".session-title");
    if (!titleEl || itemEl.querySelector(".session-rename-input")) return;
    const target = session ||
      this.projects
        .flatMap((project) => project.sessions || [])
        .find((candidate) => candidate.filePath === itemEl.dataset.filePath) || {
        filePath: itemEl.dataset.filePath,
        name: itemEl.dataset.name || "",
        firstMessage: itemEl.dataset.firstMessage || "",
      };
    const currentName = target.name || "";
    const input = document.createElement("input");
    input.className = "session-rename-input";
    input.value = currentName;
    input.placeholder = target.firstMessage || t("sidebar.renameInputPlaceholder");
    input.setAttribute("aria-label", t("sidebar.renameSessionAriaLabel"));
    titleEl.replaceWith(input);
    input.focus();
    input.select();

    let finished = false;
    let submitting = false;
    const showError = (message) => {
      let error = itemEl.querySelector(".session-rename-error");
      if (!error) {
        error = document.createElement("div");
        error.className = "session-rename-error";
        input.parentElement?.appendChild(error);
      }
      error.textContent = message;
    };
    const restore = () => {
      if (finished) return;
      finished = true;
      const replacement = document.createElement("div");
      replacement.className = "session-title";
      replacement.title = getSessionDisplayTitle(target);
      replacement.textContent = getSessionDisplayTitle(target);
      input.replaceWith(replacement);
      itemEl.querySelector(".session-rename-error")?.remove();
    };
    let canRetry = false;
    const commit = async () => {
      if (submitting || finished) return;
      const newName = input.value.trim();
      if (!newName) {
        showError(t("sidebar.renameErrorInvalid"));
        input.focus();
        return;
      }
      if (newName === currentName) {
        restore();
        return;
      }
      submitting = true;
      input.disabled = true;
      input.classList.add("busy");
      try {
        try {
          if (typeof this.transport?.sessionRename !== "function") {
            throw new Error("Host session rename unavailable");
          }
          await this.transport.sessionRename(target.filePath, newName);
        } catch (error) {
          canRetry = error?.code === "session_rename_failed";
          throw error;
        }
        this.invalidateSessionLoads();
        target.name = newName;
        for (const project of this.projects) {
          for (const candidate of project.sessions || []) {
            if (candidate.filePath === target.filePath) candidate.name = newName;
          }
        }
        this.container.querySelectorAll(".session-item").forEach((row) => {
          if (row.dataset.filePath !== target.filePath) return;
          row.dataset.name = newName.toLowerCase();
          const title = row.querySelector(".session-title");
          if (title) {
            title.textContent = newName;
            title.title = newName;
          }
        });
        restore();
        await this.refresh();
      } catch (error) {
        submitting = false;
        input.disabled = false;
        input.classList.remove("busy");
        const message = error instanceof Error ? error.message : t("sidebar.renameErrorServer");
        showError(message);
        if (
          canRetry &&
          !itemEl.querySelector(".session-rename-retry") &&
          input.disabled === false
        ) {
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "session-rename-retry";
          retry.textContent = t("sidebar.renameRetry");
          const keepEditorFocused = (event) => event.preventDefault();
          retry.addEventListener("pointerdown", keepEditorFocused);
          retry.addEventListener("mousedown", keepEditorFocused);
          retry.addEventListener("click", () => commit());
          itemEl.querySelector(".session-rename-error")?.append(" ", retry);
        }
        input.focus();
      }
    };
    input.addEventListener("blur", () => {
      if (!submitting) restore();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        restore();
      }
    });
  }

  async exportSession(session) {
    try {
      const sessionId = session?.id;
      if (!sessionId || !this.transport?.exportSession) return;
      // A remote host has no session-export face (D2 / T1 inventory): never
      // ask an app-bridge page for a desktop-only one-shot export grant.
      if (this.transport?.wsClient?.identity === "bridge") return;
      const result = await this.transport.exportSession(sessionId);
      if (!result?.exportUrl) return;
      const response = await fetch(result.exportUrl);
      if (!response.ok) return;
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${sessionId}.html`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error("[Sidebar] session export failed:", error);
    }
  }

  // ═══════════════════════════════════════
  // Render
  // ═══════════════════════════════════════

  buildSessionItem(session, project, options = {}) {
    const {
      showDeleteButton = false,
      deletionBlockedReason = null,
      renameBlockedReason = null,
      onDelete = null,
      treeDepth = 0,
      treeIsLast = true,
      treeAncestorChain = null,
    } = options;
    const isProvisional = session?.provisional === true;
    const onSelect =
      !isProvisional && this.onSessionSelect
        ? (selectedSession, selectedProject) =>
            this.onSessionSelect(selectedSession, selectedProject)
        : null;
    const rowProjection = options.rowProjection ?? this.rowProjectionFor(session, project);
    return buildSessionItemNode({
      session,
      project,
      isActive:
        session?.provisional === true ||
        session.filePath === this.activeSessionFile ||
        Boolean(rowProjection?.current),
      isUnread: this.unread.has(session.filePath),
      isStreaming: this.streamingFiles.has(session.filePath),
      attention: this.attention.get(session.filePath) ?? null,
      rowProjection,
      showPinButton: false,
      showDeleteButton: isProvisional ? false : showDeleteButton,
      deletionBlockedReason: deletionBlockedReason ?? this.deletionBlockedReason(session.filePath),
      renameBlockedReason: renameBlockedReason ?? this.renameBlockedReason(session.filePath),
      projectSearchText: this.getProjectSearchText(project),
      formattedTime: this.formatTime(session.mtime ?? session.timestamp),
      treeDepth,
      treeIsLast,
      treeAncestorChain,
      onSelect,
      onDelete: isProvisional ? null : onDelete || ((filePath) => this.deleteSession(filePath)),
      onRename: isProvisional
        ? null
        : (filePath, session, item) => this.renameSession(filePath, session, item),
      onContextMenu: (event, item, session) =>
        this.showSessionContextMenu(event, item, session, { project }),
      createIcon: createActionIcon,
    });
  }

  getProjectVisibilityKey(project) {
    return project?.path || project?.dirName || "";
  }

  /**
   * Pinned-workspace render state on native desktops: DB registry rows.
   */
  getRenderablePinState() {
    // Pinned-workspace render state now comes solely from DB registry rows.
    return { workspaces: this._registryPins ?? [] };
  }

  // Snapshot of pinned workspace IDs, used to detect newly-pinned workspaces
  // across pin-store notifications. Falls back to getRenderableState for stubs
  // that do not expose getState.
  snapshotPinnedWorkspaceIds() {
    return new Set(
      (this.getRenderablePinState().workspaces || []).map((w) => w?.id).filter(Boolean),
    );
  }

  // Stable expansion key for a workspace record. Prefers the canonical
  // workspaceId; falls back to the path/dirName visibility key so test
  // fixtures and live-only workspaces without an id still track distinctly.
  getWorkspaceExpansionKey(workspace) {
    return workspace?.workspaceId || this.getProjectVisibilityKey(workspace) || "";
  }

  isWorkspaceExpanded(workspace) {
    const key = this.getWorkspaceExpansionKey(workspace);
    return Boolean(key) && this.expandedWorkspaces.has(key);
  }

  /** Launch mode is sampled after transport attach, so it lands post-construct. */
  setTabsMode(enabled) {
    const next = enabled === true;
    if (this.tabsMode === next) return;
    this.tabsMode = next;
    this.workspaceSessionsCache.clear();
    // Row signatures do not include the mode, so cached project rows would keep
    // their classic session children drawn. Drop the cache on a mode change.
    this._projectRowCache.clear();
    this._pinnedSectionCache = null;
    this.render();
  }

  /**
   * Per-project unclosed tab counts. Only a changed map redraws: the row cache
   * is signature-gated (the count is part of it), so an unchanged publish
   * leaves every row's DOM node, fold state and scroll alone.
   */
  setTabsProjectMeta({ counts = null, openSets = null } = {}) {
    let changed = false;
    let nextCounts = this.tabsProjectMeta.counts;
    if (counts) {
      const next = counts instanceof Map ? counts : new Map(Object.entries(counts));
      const previous = nextCounts;
      const unchanged =
        previous.size === next.size &&
        [...next].every(([workspaceId, count]) => previous.get(workspaceId) === count);
      if (!unchanged) {
        nextCounts = next;
        changed = true;
      }
    }
    let nextOpenSets = this.tabsProjectMeta.openSets;
    if (openSets) {
      const source = openSets instanceof Map ? openSets : new Map(Object.entries(openSets));
      const next = new Map();
      for (const [workspaceId, entry] of source) {
        if (!entry) continue;
        next.set(
          workspaceId,
          Array.isArray(entry)
            ? { tabs: entry, activeSessionId: null }
            : { tabs: entry.tabs || [], activeSessionId: entry.activeSessionId ?? null },
        );
      }
      const previous = nextOpenSets;
      const unchanged =
        previous.size === next.size &&
        [...next].every(
          ([workspaceId, entry]) =>
            JSON.stringify(previous.get(workspaceId) ?? null) === JSON.stringify(entry),
        );
      if (!unchanged) {
        nextOpenSets = next;
        changed = true;
      }
    }
    if (!changed) return false;
    this.tabsProjectMeta = { ...this.tabsProjectMeta, counts: nextCounts, openSets: nextOpenSets };
    this.render();
    return true;
  }

  /** Shell-supplied read-only row projection (classic rows / pinned / Focus). */
  setSessionRowProjection(projection) {
    this.sessionRowProjection = typeof projection === "function" ? projection : null;
  }

  /**
   * One classic row's read-only projection. The shell supplies the shared
   * task/open view; without it the sidebar derives open membership from the
   * published open sets and the three attention states from its own sets.
   */
  rowProjectionFor(session, project) {
    if (!session) return null;
    if (typeof this.sessionRowProjection === "function") {
      const projection = this.sessionRowProjection(session, project);
      if (projection) return projection;
    }
    const file = session.filePath || "";
    const openSet = this.tabsProjectMeta.openSets?.get(project?.workspaceId || "") ?? null;
    const opened = Boolean(findOpenTab(openSet?.tabs || [], session));
    const attention = this.attention.get(file) ?? null;
    const legacyState =
      attention === "waiting"
        ? "waiting"
        : attention === "failed"
          ? "failed"
          : opened && this.streamingFiles.has(file)
            ? "working"
            : this.unread.has(file)
              ? "unread"
              : null;
    const current = opened && file === this.activeSessionFile;
    return {
      open: opened,
      current,
      state: resolveRowState({ open: opened, legacyState, current, idleConfirmed: false }),
    };
  }

  /** Cache-key fields of one row's projection (open/current/state). */
  rowProjectionKey(session, project) {
    const projection = session ? this.rowProjectionFor(session, project) : null;
    return projection
      ? [projection.open === true, projection.current === true, projection.state ?? null]
      : null;
  }

  /**
   * Per-project task rollup, owned by the shell's single task-state
   * projection. Same rule as the counts: unchanged input redraws nothing.
   */
  setTabsProjectTasks(tasks) {
    const next = tasks instanceof Map ? tasks : new Map(Object.entries(tasks ?? {}));
    const previous = this.tabsProjectMeta.tasks;
    const same = (entry) => JSON.stringify(entry?.[1] ?? null);
    const unchanged =
      previous.size === next.size &&
      [...next].every(
        ([workspaceId, entry]) =>
          same([workspaceId, previous.get(workspaceId)]) === same([workspaceId, entry]),
      );
    if (unchanged) return false;
    this.tabsProjectMeta = { ...this.tabsProjectMeta, tasks: next };
    this.render();
    return true;
  }

  /** Tabs mode: treat opening a project row as entering that project. */
  enterTabProject(workspace) {
    if (!this.tabsMode || !workspace?.workspaceId) return;
    this.setWorkspaceExpanded(workspace, true);
    this.onTabProjectEnter?.(workspace);
  }

  setWorkspaceExpanded(workspace, expanded) {
    const key = this.getWorkspaceExpansionKey(workspace);
    if (!key) return;
    if (expanded) {
      this.expandedWorkspaces.add(key);
      // Registry rows load their history lazily on first expansion.
      void this.ensureWorkspaceSessions(workspace);
    } else {
      this.expandedWorkspaces.delete(key);
    }
  }

  /** A search hit can live under a collapsed workspace group: expand the
   *  group and center the row, so the selected session is actually visible
   *  instead of highlighted somewhere the user cannot see. */
  revealSessionInWorkspace(project, session) {
    const key = this.getWorkspaceExpansionKey(project);
    if (key && !this.expandedWorkspaces.has(key)) {
      this.setWorkspaceExpanded(project, true);
      this.render();
    }
    requestAnimationFrame(() => {
      const row = this.container.querySelector(
        `.session-item[data-file-path="${CSS.escape(session.filePath)}"]`,
      );
      row?.scrollIntoView({ block: "center" });
    });
  }

  getProjectVisibleSessionCount(project, sessionCount) {
    const key = this.getProjectVisibilityKey(project);
    const stored = this.projectVisibleSessionCounts.get(key);
    if (typeof stored === "number" && Number.isFinite(stored)) {
      return Math.max(this.projectSessionInitialLimit, Math.min(sessionCount, Math.floor(stored)));
    }
    return Math.min(sessionCount, this.projectSessionInitialLimit);
  }

  setProjectVisibleSessionCount(project, sessionCount) {
    const key = this.getProjectVisibilityKey(project);
    if (!key) return;
    this.projectVisibleSessionCounts.set(
      key,
      Math.max(this.projectSessionInitialLimit, sessionCount),
    );
  }

  buildProjectSessionsToggleRow(project, visibleCount, totalCount) {
    const hasMore = visibleCount < totalCount;
    const canShowLess = visibleCount > this.projectSessionInitialLimit;
    if (!hasMore && !canShowLess) return null;

    const toggleRow = document.createElement("div");
    toggleRow.className = "project-sessions-toggle-row";

    if (hasMore) {
      const showMoreButton = document.createElement("button");
      showMoreButton.type = "button";
      showMoreButton.className = "project-sessions-toggle";
      showMoreButton.textContent = t("sidebar.showMore");
      showMoreButton.addEventListener("click", (event) => {
        event.stopPropagation();
        this.setProjectVisibleSessionCount(project, visibleCount + this.projectSessionStep);
        this.render();
      });
      toggleRow.appendChild(showMoreButton);
    }

    if (canShowLess) {
      const showLessButton = document.createElement("button");
      showLessButton.type = "button";
      showLessButton.className = "project-sessions-toggle project-sessions-toggle-less";
      showLessButton.textContent = t("sidebar.showLess");
      showLessButton.addEventListener("click", (event) => {
        event.stopPropagation();
        this.setProjectVisibleSessionCount(
          project,
          Math.max(this.projectSessionInitialLimit, visibleCount - this.projectSessionStep),
        );
        this.render();
      });
      toggleRow.appendChild(showLessButton);
    }

    return toggleRow;
  }
  renderPinnedSection() {
    const state = this.getRenderablePinState();
    const pinnedGroups = resolvePinnedWorkspaceGroups({
      pinState: state,
      projects: this.projects,
    });
    const { section } = buildSidebarSection({
      region: "pinned",
      titleKey: "sidebar.pinned",
      count: pinnedGroups.length,
      expanded: !this.pinnedCollapsed,
      onToggle: (expanded) => {
        this.pinnedCollapsed = !expanded;
      },
      renderSessions: (body) => {
        for (const pinned of pinnedGroups) {
          const workspace = pinned.workspace;
          const unavailableFilePath = pinned.sessions[0]?.filePath || "";
          const workspacePath = workspace?.path || "";
          const folderName =
            workspace?.folderName ||
            basenameLocalPath(workspacePath) ||
            unavailableFilePath ||
            t("sidebar.unavailable");
          const workspaceId = workspace?.workspaceId || `pinned-session:${unavailableFilePath}`;
          // Expansion and lazy-load must carry the full registry project
          // (source/path/registryId). A bare {workspaceId} object makes
          // ensureWorkspaceSessions bail at its source!="registry" guard,
          // so a pinned workspace expands to an empty session list until
          // it is unpinned back into the Projects region.
          const expansionWorkspace = workspace || { workspaceId };
          const pinnedActive =
            !pinned.unavailable &&
            Array.isArray(pinned.sessions) &&
            pinned.sessions.some((s) => s?.filePath === this.activeSessionFile);
          const pinnedCurrent = !pinned.unavailable && this.isCurrentWorkspace?.(workspace);
          const focusEnabled = this._workspaceFocusEnabled(
            workspace,
            pinnedActive || pinnedCurrent,
          );
          const pinnedTabsCount = this.tabsProjectMeta.counts.get(workspaceId) ?? 0;
          const { group } = buildSidebarWorkspaceGroup({
            workspaceId,
            folderName,
            workspacePath,
            // Both modes show the project's unclosed tab count in the badge,
            // restored-but-never-started included; history pagination reads
            // the session rows, never this badge.
            sessionCount: pinnedTabsCount,
            expanded: this.isWorkspaceExpanded(expansionWorkspace),
            entryOnly: this.tabsMode,
            current: this.tabsMode && Boolean(pinnedCurrent),
            metaPath: this.tabsMode ? workspacePath : "",
            onToggle: (expanded) => {
              this.setWorkspaceExpanded(expansionWorkspace, expanded);
              // Pinned rows are project entries too; leaving them fold-only hid
              // the project's tab set behind a dead click.
              if (expanded) this.enterTabProject(expansionWorkspace);
            },
            onContextMenu:
              !pinned.unavailable && workspace
                ? (event) => this.showWorkspaceContextMenu(event, workspace)
                : null,
            onMoreActions:
              !pinned.unavailable && workspace
                ? (event) => this.showWorkspaceContextMenu(event, workspace)
                : null,
            focusEnabled,
            onFocus: focusEnabled ? () => this.onWorkspaceFocus?.(workspace) : null,
            renderSessions: (container) => {
              if (this.tabsMode) return;
              if (pinned.unavailable) {
                const unavailable = document.createElement("div");
                unavailable.className = "pinned-unavailable";
                unavailable.textContent =
                  workspacePath || unavailableFilePath || t("sidebar.unavailable");
                container.appendChild(unavailable);

                const staleHint = document.createElement("div");
                staleHint.className = "pinned-unavailable";
                staleHint.textContent = t("sidebar.removedFromList");
                container.appendChild(staleHint);
                return;
              }

              const pinnedSessions = pinned.sessions;
              const pinnedRows = buildFlattenedSessionTree(pinnedSessions);
              const pinnedVisibleCount = this.getProjectVisibleSessionCount(
                workspace,
                pinnedRows.length,
              );
              const pinnedToRender = pinnedRows.slice(0, pinnedVisibleCount);
              for (const row of pinnedToRender) {
                container.appendChild(
                  this.buildSessionItem(row.session, workspace, {
                    showDeleteButton: true,
                    treeDepth: row.depth,
                    treeIsLast: row.isLast,
                    treeAncestorChain: row.ancestorChain,
                  }),
                );
              }
              const pinnedToggle = this.buildProjectSessionsToggleRow(
                workspace,
                pinnedToRender.length,
                pinnedRows.length,
              );
              if (pinnedToggle) container.appendChild(pinnedToggle);
            },
          });
          group.classList.add("pinned-workspace-group");

          body.appendChild(group);
        }
      },
    });
    section.className = `pinned-group ${section.className}`;
    this.container.appendChild(section);
  }

  /**
   * Build-or-reuse one workspace row keyed by workspaceId. A matching
   * signature returns the previous DOM node so hover state, scroll position
   * inside long lists, and quick-info overlays survive routine refreshes.
   */
  projectRowNode(project) {
    const visibleSessions = project.sessions || [];
    const visibleRows = buildFlattenedSessionTree(visibleSessions);
    // Pagination ("show more") mutates only the visible slice; include it in
    // the signature so those clicks still rebuild/reuse the correct DOM.
    const visibleCount = this.getProjectVisibleSessionCount(project, visibleRows.length);
    // Two-level signatures: the row SKELETON (header/count/expansion)
    // gates the group-node reuse, and the session ENTRIES gate an item-level
    // diff inside the reused group. A provisional row joining the list (or an
    // unread/streaming dot flipping) used to rebuild the whole group — every
    // history item node replaced — which read as the list blanking and
    // repainting on "+" (field defect).
    const searchMode = this.searchQuery ? "searching" : "browse";
    // Tabbed rows report the project's open tab set, not its history: a
    // restored-but-never-started tab counts, a closed one does not.
    const tabsCount = this.tabsProjectMeta.counts.get(project.workspaceId) ?? 0;
    const tabsCurrent = this.tabsMode && Boolean(this.isCurrentWorkspace?.(project));
    const rowSignature = JSON.stringify([
      project.workspaceId,
      project.folderName || "",
      project.path || "",
      this.isWorkspaceExpanded(project),
      searchMode,
      tabsCount,
      tabsCurrent,
      this.tabsMode ? (this.tabsProjectMeta.tasks.get(project.workspaceId) ?? null) : null,
      project.workspaceId === "" ? String(Math.random()) : "stable", // live rows always rebuild
    ]);
    const sessionsSignature = JSON.stringify([
      visibleCount,
      visibleRows.map((row) => [
        row.session.filePath,
        row.session.name ?? null,
        row.session.parentSession ?? null,
        Number(row.session.mtime) || 0,
        row.depth,
        row.ancestorKey,
        Boolean(row.session.isRunning),
        row.session.port ?? null,
        this.unread.has(row.session.filePath),
        this.streamingFiles?.has(row.session.filePath) || false,
        row.session.filePath === this.activeSessionFile,
        this.isLiveSession(row.session.filePath), // delete gate reads the live snapshot
        this.rowProjectionKey(row.session, project),
      ]),
    ]);
    const cached = this._projectRowCache.get(project.workspaceId);
    if (cached && cached.signature === rowSignature) {
      if (cached.sessionsSignature !== sessionsSignature && cached.sessionsContainer) {
        this._reconcileSessionItems(cached, project, visibleRows, visibleCount);
        cached.sessionsSignature = sessionsSignature;
      }
      return cached;
    }

    const sessionsToRender = this.searchQuery ? visibleRows : visibleRows.slice(0, visibleCount);
    const projectActive = Array.isArray(project.sessions)
      ? project.sessions.some((s) => s?.filePath === this.activeSessionFile)
      : false;
    const focusEnabled = this._workspaceFocusEnabled(
      project,
      projectActive || this.isCurrentWorkspace?.(project),
    );
    let sessionsContainer = null;
    const { group } = buildSidebarWorkspaceGroup({
      workspaceId: project.workspaceId,
      folderName:
        project.folderName ||
        basenameLocalPath(project.path) ||
        project.path ||
        t("sidebar.unavailable"),
      workspacePath: project.path,
      // The project badge is the unclosed tab count in both modes; history
      // pagination uses the session rows, never this number.
      sessionCount: tabsCount,
      expanded: this.isWorkspaceExpanded(project),
      // Tabs mode: directory + Git under the name, an entry-only header, and
      // a highlighted current project.
      entryOnly: this.tabsMode,
      current: tabsCurrent,
      metaPath: this.tabsMode ? project.path || "" : "",
      taskState: this.tabsMode
        ? (this.tabsProjectMeta.tasks.get(project.workspaceId) ?? null)
        : null,
      onToggle: (expanded) => {
        if (this.tabsMode) {
          // Tabs mode: the project row IS the entry action. Collapsing it would
          // make a second visit to the same project take two clicks (A→B→A).
          this.setWorkspaceExpanded(project, true);
          this.enterTabProject(project);
          return;
        }
        this.setWorkspaceExpanded(project, expanded);
      },
      onContextMenu: (event) => this.showWorkspaceContextMenu(event, project),
      onMoreActions: (event) => this.showWorkspaceContextMenu(event, project),
      focusEnabled,
      onFocus: focusEnabled ? () => this.onWorkspaceFocus?.(project) : null,
      renderSessions: (sessionsDiv) => {
        if (this.tabsMode) return;
        sessionsContainer = sessionsDiv;
        reconcileChildren(
          sessionsDiv,
          this._buildSessionItemNodes(project, sessionsToRender, visibleRows),
        );
      },
    });
    group.dataset.projectSearchText = this.getProjectSearchText(project);
    const entry = {
      signature: rowSignature,
      sessionsSignature,
      group,
      sessionsContainer,
    };
    this._projectRowCache.set(project.workspaceId, entry);
    return entry;
  }

  /** Desired session-item nodes for one workspace row (items + toggle row).
   * Items are cached per (workspace, filePath) keyed by the same fields the
   * row signature tracks: an unchanged entry returns its existing node, so
   * the item-level diff keeps history nodes across a provisional row joining
   * or a status dot flipping. Only the Projects region uses this cache — the
   * pinned region rebuilds per render and must not fight over the nodes. */
  _buildSessionItemNodes(project, sessionsToRender, visibleRows) {
    const desired = [];
    if (!this._sessionItemNodes) this._sessionItemNodes = new Map();
    const cache = this._sessionItemNodes;
    const liveKeys = new Set();
    for (const row of sessionsToRender) {
      const itemKey = `${project.workspaceId}::${row.session.filePath}`;
      const signature = JSON.stringify([
        row.session.filePath,
        row.session.name ?? null,
        row.session.parentSession ?? null,
        Number(row.session.mtime) || 0,
        row.depth,
        row.ancestorKey,
        Boolean(row.session.isRunning),
        row.session.port ?? null,
        this.unread.has(row.session.filePath),
        this.streamingFiles?.has(row.session.filePath) || false,
        row.session.filePath === this.activeSessionFile,
        this.isLiveSession(row.session.filePath),
        this.rowProjectionKey(row.session, project),
      ]);
      liveKeys.add(itemKey);
      const cached = cache.get(itemKey);
      if (cached && cached.signature === signature) {
        desired.push(cached.node);
        continue;
      }
      const node = this.buildSessionItem(row.session, project, {
        showDeleteButton: true,
        treeDepth: row.depth,
        treeIsLast: row.isLast,
        treeAncestorChain: row.ancestorChain,
      });
      cache.set(itemKey, { signature, node });
      desired.push(node);
    }
    // Drop cache entries whose rows left this workspace's visible list.
    for (const key of [...cache.keys()]) {
      if (key.startsWith(`${project.workspaceId}::`) && !liveKeys.has(key)) {
        cache.delete(key);
      }
    }
    if (!this.searchQuery) {
      const toggleRow = this.buildProjectSessionsToggleRow(
        project,
        sessionsToRender.length,
        visibleRows.length,
      );
      if (toggleRow) desired.push(toggleRow);
    }
    return desired;
  }

  /** Item-level diff inside a reused group node: only changed entries swap. */
  _reconcileSessionItems(cached, project, visibleRows, visibleCount) {
    const sessionsToRender = this.searchQuery ? visibleRows : visibleRows.slice(0, visibleCount);
    reconcileChildren(
      cached.sessionsContainer,
      this._buildSessionItemNodes(project, sessionsToRender, visibleRows),
    );
  }

  /**
   * Whether the Focus entry renders for this workspace row. The explicit
   * `canFocusWorkspace` seam wins when provided; otherwise the classic
   * active-session-or-current-workspace predicate applies.
   */
  _workspaceFocusEnabled(project, activeOrCurrent) {
    if (this.canFocusWorkspace) return Boolean(this.canFocusWorkspace(project));
    return Boolean(activeOrCurrent) && !!this.onWorkspaceFocus;
  }

  render() {
    // While Focus mode owns the sidebar, delegate any render request to the
    // focus view instead of rebuilding the normal session list. This keeps
    // loadSessions()/setActive() refreshes from clobbering the focus view.
    if (this.isFocusActive?.() && typeof this.onFocusRefresh === "function") {
      this.onFocusRefresh();
      return;
    }
    if (!this.tabsMode) {
      for (const project of this.projects) this.applyOpenedSessionRows(project);
    }
    const projectRows = this.projects.filter(
      (project) => project.source !== "registry" || !project.pinned,
    );
    // Structural reflow budget: the projects section is a persistent
    // skeleton — a steady-state render touches only the title/count text
    // and the collapsed classes, and row groups reconcile by node
    // reference. A full-tree replaceChildren on every mirror_sync used to
    // drop the WebView's layout cache for the whole sidebar, which read as
    // a visible stall when a workspace with 100+ sessions expanded.
    let section;
    if (!this._projectsSectionEl) {
      // First render: clear whatever the static shell left in the container
      // (index.html's "loading sessions…" placeholder, or a skeleton). The
      // steady-state path below never clears, so this one-shot sweep is what
      // retires the placeholder (field regression from render stabilization).
      this.container.replaceChildren();
      const built = buildSidebarSection({
        region: "projects",
        titleKey: "sidebar.projects",
        count: projectRows.length,
        expanded: !this.projectsCollapsed,
        onToggle: (expanded) => {
          this.projectsCollapsed = !expanded;
        },
      });
      section = built.section;
      section.className = `projects-group ${section.className}`;
      this._projectsSectionEl = section;
      this._projectsGroupEl = built.sessionsContainer;
      this._projectsSectionHeaderEl = built.header;
    } else {
      section = this._projectsSectionEl;
      // Skeleton updates: locale may change the title, the count tracks the
      // registry, and the collapsed flag follows this.projectsCollapsed.
      const titleEl = section.querySelector(".sidebar-section-title");
      if (titleEl) titleEl.textContent = t("sidebar.projects");
      const countEl = section.querySelector(".sidebar-section-count");
      if (countEl) countEl.textContent = String(projectRows.length);
      this._projectsSectionHeaderEl.classList.toggle("collapsed", this.projectsCollapsed);
      this._projectsGroupEl.classList.toggle("collapsed", this.projectsCollapsed);
      this._projectsSectionHeaderEl.setAttribute("aria-expanded", String(!this.projectsCollapsed));
    }
    const seenRowKeys = new Set();
    const desiredGroups = [];
    for (const project of projectRows) {
      seenRowKeys.add(project.workspaceId);
      const { group } = this.projectRowNode(project);
      desiredGroups.push(group);
    }
    // Drop cached nodes for rows that disappeared (removed live rows, etc.)
    for (const cacheKey of [...this._projectRowCache.keys()]) {
      if (!seenRowKeys.has(cacheKey)) this._projectRowCache.delete(cacheKey);
    }
    reconcileChildren(this._projectsGroupEl, desiredGroups);

    // Pinned rows keep no per-row cache, so their section rebuilds each
    // render — but it swaps within its own slot, leaving the persistent
    // projects section (and its layout cache) untouched.
    const previousPinned = this.container.querySelector(":scope > .pinned-group");
    const pinnedMount = document.createDocumentFragment();
    const realContainer = this.container;
    this.container = pinnedMount;
    try {
      this.renderPinnedSection();
    } finally {
      this.container = realContainer;
    }
    if (!realContainer.contains(section)) realContainer.appendChild(section);
    const pinnedSection = pinnedMount.firstElementChild;
    if (pinnedSection) {
      if (previousPinned && previousPinned !== pinnedSection) {
        realContainer.replaceChild(pinnedSection, previousPinned);
      } else if (!previousPinned) {
        realContainer.insertBefore(pinnedSection, section);
      }
    } else if (previousPinned) {
      previousPinned.remove();
    }

    const pinState = this.getRenderablePinState();
    if (this.projects.length === 0 && pinState.workspaces.length === 0) {
      this.renderEmptyState({ append: true });
    } else {
      this.container.querySelector(".session-empty-state")?.remove();
    }
    for (const [cacheKey, cached] of this._projectRowCache) {
      if (!this.projects.some((project) => project.workspaceId === cacheKey)) {
        this._projectRowCache.delete(cacheKey);
      } else if (cached) {
        void cached;
      }
    }

    if (this.searchQuery) this.applySearch();
    this.rebuildStatusIndex();
  }

  renderEmptyState({ append = false } = {}) {
    const empty = document.createElement("div");
    empty.className = "session-empty-state";
    const hint = document.createElement("div");
    hint.className = "session-empty-hint";
    hint.textContent = t("sidebar.emptyRegistryHint");
    empty.appendChild(hint);
    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "session-empty-open-project";
    const addProjectLabel = t("sidebar.addProject");
    openButton.title = addProjectLabel;
    openButton.setAttribute("aria-label", addProjectLabel);
    openButton.textContent = `+${addProjectLabel}`;
    openButton.addEventListener("click", () => this.onOpenProject?.());
    empty.appendChild(openButton);
    if (append) this.container.appendChild(empty);
    else this.container.replaceChildren(empty);
  }

  getProjectSearchText(project) {
    const path = typeof project?.path === "string" ? project.path : "";
    const dirName = typeof project?.dirName === "string" ? project.dirName : "";
    const shortPath = basenameLocalPath(path) || path;
    return [shortPath, dirName, path].join(" ").toLowerCase();
  }

  formatTime(isoTimestamp) {
    return formatSessionTime(isoTimestamp);
  }
}
