// ABOUTME: Task-workbench sidebar shown when a workspace enters Focus mode.
// ABOUTME: Renders back/new-task controls, a workspace info card, and a session list.
import { t } from "../i18n.js";
import { createIcon } from "../icons.js";
import { formatSessionTime } from "./build-session-item.js";
import { buildFlattenedSessionTree } from "./session-tree-model.js";

const INITIAL_LIMIT = 5;
const STEP = 10;

function folderNameOf(project) {
  if (!project) return "";
  if (project.folderName) return project.folderName;
  if (project.dirName) return project.dirName;
  const path = typeof project.path === "string" ? project.path : "";
  const segments = path.split(/[/\\]/).filter(Boolean);
  return segments[segments.length - 1] || path;
}

function createIconRow(rowClass, iconClass, valueClass, iconName = null) {
  const row = document.createElement("div");
  row.className = `wqi-row ${rowClass}`;
  const icon = document.createElement("span");
  icon.className = iconClass;
  icon.setAttribute("aria-hidden", "true");
  const glyph = iconName ? createIcon(iconName, { size: 22 }) : null;
  if (glyph) icon.append(glyph);
  const value = document.createElement("span");
  value.className = `wqi-row-value ${valueClass}`;
  row.append(icon, value);
  return { row, value };
}

export class WorkspaceFocusSidebar {
  constructor(container, options = {}) {
    this.container = container;
    this.project = options.project || null;
    this.activeSessionFile = options.activeSessionFile || null;
    this.unread = options.unread instanceof Set ? options.unread : new Set();
    this.streaming = options.streaming instanceof Set ? options.streaming : new Set();
    this.buildSessionItem = options.buildSessionItem || null;
    // Same read-only row projection the normal sidebar rows consume.
    this.rowProjectionFor = options.rowProjectionFor || null;
    this.renameBlockedReason = options.renameBlockedReason || null;
    this.createIcon = options.createIcon || createIcon;
    this.cardInfo = options.cardInfo || null;
    this.onBack = options.onBack || null;
    this.onNewTask = options.onNewTask || null;
    this.onSessionSelect = options.onSessionSelect || null;
    this.onContextMenu = options.onContextMenu || null;
    this.onRename = options.onRename || null;
    this.canCloseSession = options.canCloseSession || null;
    this.onCloseSession = options.onCloseSession || null;
    this.registerStatusItem = options.registerStatusItem || null;
    this.initialLimit = INITIAL_LIMIT;
    this.step = STEP;
    // Default to fully expanded so the active session is never hidden, even
    // when it is an older entry beyond the initial limit.
    this.visibleCount = Number.POSITIVE_INFINITY;
  }

  setProjectState({ project, activeSessionFile, unread, streaming, cardInfo } = {}) {
    if (project !== undefined) this.project = project;
    if (activeSessionFile !== undefined) this.activeSessionFile = activeSessionFile;
    if (unread !== undefined) this.unread = unread instanceof Set ? unread : new Set();
    if (streaming !== undefined) this.streaming = streaming instanceof Set ? streaming : new Set();
    if (cardInfo !== undefined) this.cardInfo = cardInfo;
  }

  render() {
    if (!this.root) {
      this._createRoot();
    }
    this._updateCard();
    this._updateSessions();
    this._updateToggle();
  }

  _createRoot() {
    const root = document.createElement("div");
    root.className = "workspace-focus-sidebar";

    const back = document.createElement("button");
    back.type = "button";
    back.className = "focus-back-btn";
    const backIcon = document.createElement("span");
    backIcon.className = "focus-back-icon";
    backIcon.setAttribute("aria-hidden", "true");
    const backGlyph = createIcon("chevron-left", { size: 14 });
    if (backGlyph) backIcon.appendChild(backGlyph);
    back.appendChild(backIcon);
    const backLabel = document.createElement("span");
    backLabel.textContent = t("workspace.back");
    back.appendChild(backLabel);
    back.addEventListener("click", () => this.onBack?.());
    root.appendChild(back);

    // Workspace info card — same shape/content as the sidebar hover card
    // (.workspace-quick-info), but without the Pin/Unpin control.
    root.appendChild(this._buildCard());

    const newTask = document.createElement("button");
    newTask.type = "button";
    newTask.className = "focus-new-task-btn";
    newTask.textContent = t("workspace.newTask");
    newTask.addEventListener("click", () => this.onNewTask?.(this.project));
    root.appendChild(newTask);

    const list = document.createElement("div");
    list.className = "focus-session-list";
    root.appendChild(list);

    this.root = root;
    this.card = root.querySelector(".workspace-focus-card");
    this.sessionList = root.querySelector(".focus-session-list");
    this.toggleRow = null;
    this.sessionNodes = new Map();
    this.container.replaceChildren(root);
    this._updateSessions();
    this._updateToggle();
  }

  _updateCard() {
    const next = this._buildCard();
    this.card.replaceChildren(...next.childNodes);
  }

  _updateSessions() {
    const sessions = Array.isArray(this.project?.sessions) ? this.project.sessions : [];
    const rows = buildFlattenedSessionTree(sessions).slice(0, this.visibleCount);
    const nextNodes = new Map();
    for (const row of rows) {
      const { session } = row;
      const key = session.filePath;
      const signature = JSON.stringify([
        key,
        session.name ?? null,
        session.firstMessage ?? null,
        session.mtime ?? null,
        session.lastActivityAt ?? null,
        row.depth,
        row.isLast,
        row.ancestorKey,
        session.filePath === this.activeSessionFile,
        this.unread.has(key),
        this.streaming.has(key),
        this.rowProjectionKey(session),
      ]);
      const cached = this.sessionNodes.get(key);
      const item = cached?.signature === signature ? cached.item : this._buildSessionItem(row);
      if (cached && cached.item !== item) cached.item.remove();
      nextNodes.set(key, { signature, item });
      this.sessionList.appendChild(item);
    }
    for (const [key, cached] of this.sessionNodes) {
      if (!nextNodes.has(key)) cached.item.remove();
    }
    this.sessionNodes = nextNodes;
  }

  _buildSessionItem(row) {
    const { session } = row;
    const rowProjection = this.rowProjectionFor?.(session, this.project) ?? null;
    const item = this.buildSessionItem({
      session,
      project: this.project,
      // Provisional rows force-highlight like the normal sidebar: after
      // "new task" the active file still points at the previous session
      // until Pi persists the new one. Selection-based retirement (app.js
      // handleSessionSelect) removes the row when the user switches away.
      isActive:
        session?.provisional === true ||
        session.filePath === this.activeSessionFile ||
        Boolean(rowProjection?.current),
      isUnread: this.unread.has(session.filePath),
      isStreaming: this.streaming.has(session.filePath),
      rowProjection,
      treeDepth: row.depth,
      treeIsLast: row.isLast,
      treeAncestorChain: row.ancestorChain,
      formattedTime: formatSessionTime(session.mtime ?? session.timestamp),
      showPinButton: false,
      renameBlockedReason: this.renameBlockedReason?.(session.filePath) ?? null,
      onSelect: (s, p) => this.onSessionSelect?.(s, p),
      onContextMenu: this.onContextMenu
        ? (event, item, session) => this.onContextMenu(event, item, session)
        : null,
      onRename: (filePath, targetSession, targetItem) =>
        this.onRename?.(filePath, targetSession, targetItem),
      onClose: this.closeEligible(session, rowProjection)
        ? (targetSession, targetProject) => this.onCloseSession(targetSession, targetProject)
        : null,
      createIcon: this.createIcon,
    });
    this.registerStatusItem?.(session.filePath, item);
    return item;
  }

  /** Open row + exact-stop capability: same rule as the normal sidebar rows. */
  closeEligible(session, projection = this.rowProjectionFor?.(session, this.project) ?? null) {
    return Boolean(
      projection?.open &&
        typeof this.onCloseSession === "function" &&
        (typeof this.canCloseSession !== "function" || this.canCloseSession(session, this.project)),
    );
  }

  /** Cache-key fields of one row's projection. */
  rowProjectionKey(session) {
    const projection = this.rowProjectionFor?.(session, this.project) ?? null;
    return projection
      ? [
          projection.open === true,
          projection.current === true,
          projection.state ?? null,
          this.closeEligible(session, projection),
        ]
      : null;
  }

  _updateToggle() {
    const sessions = Array.isArray(this.project?.sessions) ? this.project.sessions : [];
    const total = sessions.length;
    const hasMore = this.visibleCount < total;
    const canShowLess = this.visibleCount > this.initialLimit && total > this.initialLimit;
    if (!hasMore && !canShowLess) {
      this.toggleRow?.remove();
      this.toggleRow = null;
      return;
    }
    if (!this.toggleRow) {
      this.toggleRow = document.createElement("div");
      this.toggleRow.className = "focus-sessions-toggle-row";
      this.root.appendChild(this.toggleRow);
    }
    this.toggleRow.replaceChildren();
    if (hasMore) {
      const showMore = document.createElement("button");
      showMore.type = "button";
      showMore.className = "focus-sessions-toggle";
      showMore.textContent = t("workspace.showMore");
      showMore.addEventListener("click", () => {
        this.visibleCount += this.step;
        this.render();
      });
      this.toggleRow.appendChild(showMore);
    }
    if (canShowLess) {
      const showLess = document.createElement("button");
      showLess.type = "button";
      showLess.className = "focus-sessions-toggle focus-sessions-toggle-less";
      showLess.textContent = t("sidebar.showLess");
      showLess.addEventListener("click", () => {
        this.visibleCount = this.initialLimit;
        this.render();
      });
      this.toggleRow.appendChild(showLess);
    }
  }

  _buildCard() {
    const info = this.cardInfo || {};
    const card = document.createElement("div");
    card.className = "workspace-quick-info workspace-focus-card";

    const headerRow = document.createElement("div");
    headerRow.className = "wqi-header-row";
    const folderIcon = document.createElement("span");
    folderIcon.className = "wqi-folder-icon";
    folderIcon.setAttribute("aria-hidden", "true");
    const folderEl = document.createElement("span");
    folderEl.className = "wqi-folder-name";
    const folderName = info.folder || folderNameOf(this.project);
    folderEl.textContent =
      typeof info.historyCount === "number" ? `${folderName} (${info.historyCount})` : folderName;
    headerRow.append(folderIcon, folderEl);

    const content = document.createElement("div");
    content.className = "wqi-content";

    const countRow = createIconRow("wqi-count-row", "wqi-count-icon", "wqi-count");
    countRow.value.textContent = info.count != null ? String(info.count) : "";
    const pathRow = createIconRow("wqi-path-row", "wqi-path-icon", "wqi-path");
    pathRow.value.textContent = info.path || this.project?.path || "";
    content.append(countRow.row, pathRow.row);

    if (info.repository) {
      const gitRegion = document.createElement("div");
      gitRegion.className = "wqi-git-region";
      const repoRow = createIconRow("wqi-repo-row", "wqi-repo-icon", "wqi-repo", "git-info");
      repoRow.value.textContent = info.repository;
      gitRegion.appendChild(repoRow.row);
      content.appendChild(gitRegion);
    }

    card.append(headerRow, content);
    return card;
  }
}
