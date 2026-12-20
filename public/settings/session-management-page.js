// ABOUTME: Settings · session management page: discovery, filters, rename, archive.
// ABOUTME: Protection and cascade truth come from the host; this page only renders them.

import { t } from "../i18n.js";
import { guardComposerArrowInsertion } from "../ui/composer-caret-guard.js";
import { formatFileSize } from "../ui/file-size.js";
import { showContextMenu } from "../workspace/file-context-menu.js";

const DAY_MS = 86_400_000;

const escapeHtml = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
  );

// Local date parts: the custom range uses local midnights, so the displayed day
// must be the local day, not the UTC one.
const formatDay = (ms) => {
  if (ms == null) return t("settings.sessions.timeUnknown");
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const daysAgo = (ms) => Math.floor((Date.now() - ms) / DAY_MS);

const kindLabel = (kind) => t(`settings.sessions.kind.${kind}`);

/**
 * @param {object} options
 * @param {HTMLElement} options.container  mount point inside the Settings panel
 * @param {object} options.transport       host control transport
 */
export function setupSessionManagementPage({ container, transport }) {
  const state = {
    projects: [],
    protectedPaths: new Set(),
    protectionUnknown: 0,
    selection: new Set(),
    loaded: false,
    busy: false,
    handoff: null,
    handoffGenerating: false,
    // Collapse state is per project path / per main-session path. Children start
    // collapsed: a store with many subagent runs must not open with every child
    // row expanded.
    collapsedProjects: new Set(),
    expandedSessions: new Set(),
    // Monotonic guard for the archive preview: a result that arrives after the
    // dialog was closed (or superseded) must not touch it.
    previewRequest: 0,
    previewPending: false,
    archiveRequest: 0,
    archiveRunning: false,
    archiveButtonsBefore: null,
    feedbackTimer: null,
  };

  container.innerHTML = `
    <div class="session-management">
      <aside class="sm-alert" data-role="directory-alert" role="status" hidden></aside>
      <p class="sm-warning" data-role="protection-unknown" role="status" hidden></p>
      <p class="sm-summary" data-role="summary"></p>
      <section class="sm-controls" aria-label="${escapeHtml(t("settings.sessions.filtersLabel"))}">
        <label class="sm-control">
          <span>${escapeHtml(t("settings.sessions.searchLabel"))}</span>
          <input class="ui-input" type="search" data-role="search" autocomplete="off" spellcheck="false" placeholder="${escapeHtml(t("settings.sessions.searchPlaceholder"))}">
        </label>
        <label class="sm-control">
          <span>${escapeHtml(t("settings.sessions.kindFilterLabel"))}</span>
          <select class="ui-select" data-role="kind">
            <option value="all">${escapeHtml(t("settings.sessions.kindFilter.all"))}</option>
            <option value="main">${escapeHtml(t("settings.sessions.kind.main"))}</option>
            <option value="child">${escapeHtml(t("settings.sessions.kind.child"))}</option>
            <option value="orphan">${escapeHtml(t("settings.sessions.kind.orphan"))}</option>
          </select>
        </label>
        <label class="sm-control">
          <span>${escapeHtml(t("settings.sessions.activityFilterLabel"))}</span>
          <select class="ui-select" data-role="activity">
            <option value="all">${escapeHtml(t("settings.sessions.activityFilter.all"))}</option>
            <option value="90">${escapeHtml(t("settings.sessions.activityFilter.olderThan90"))}</option>
            <option value="custom">${escapeHtml(t("settings.sessions.activityFilter.custom"))}</option>
          </select>
        </label>
        <label class="sm-control">
          <span>${escapeHtml(t("settings.sessions.directoryFilterLabel"))}</span>
          <select class="ui-select" data-role="directory">
            <option value="all">${escapeHtml(t("settings.sessions.directoryFilter.all"))}</option>
            <option value="unavailable">${escapeHtml(t("settings.sessions.directoryFilter.unavailable"))}</option>
          </select>
        </label>
        <div class="sm-range" data-role="range" hidden>
          <label><span>${escapeHtml(t("settings.sessions.rangeFrom"))}</span><input class="ui-input" type="date" data-role="from"></label>
          <label><span>${escapeHtml(t("settings.sessions.rangeTo"))}</span><input class="ui-input" type="date" data-role="to"></label>
        </div>
        <p class="sm-warning" data-role="range-hint" role="alert" hidden></p>
        <button class="ui-button ui-button--secondary ui-button--sm" type="button" data-role="search-run">${escapeHtml(t("settings.sessions.searchButton"))}</button>
        <button class="ui-button ui-button--secondary ui-button--sm sm-filter-reset" type="button" data-role="reset" disabled>${escapeHtml(t("settings.sessions.resetFilters"))}</button>
      </section>
      <div class="sm-selection">
        <label class="sm-select-visible">
          <input type="checkbox" data-role="select-visible">
          <span>${escapeHtml(t("settings.sessions.selectVisible"))}</span>
        </label>
        <span data-role="selection-status" aria-live="polite">${escapeHtml(t("settings.sessions.selectedCount", { count: 0 }))}</span>
        <button class="ui-button ui-button--secondary ui-button--sm" type="button" data-role="clear" disabled>${escapeHtml(t("settings.sessions.clearSelection"))}</button>
        <button class="ui-button ui-button--secondary ui-button--sm" type="button" data-role="archive" disabled>${escapeHtml(t("settings.sessions.archivePreview"))}</button>
        <label class="sm-expand-switch">
          <input type="checkbox" class="skills-switch" data-role="expand-all-projects">
          <span>${escapeHtml(t("settings.sessions.expandAllProjects"))}</span>
        </label>
      </div>
      <div class="sm-feedback" data-role="feedback" role="status" aria-live="polite"></div>
      <div class="sm-tree" data-role="tree"></div>
      <p class="sm-footnote">${escapeHtml(t("settings.sessions.footnote"))}</p>
      <dialog class="dialog sm-dialog" data-role="archive-dialog" aria-labelledby="sm-archive-title">
        <div class="sm-dialog-body">
          <h2 id="sm-archive-title">${escapeHtml(t("settings.sessions.archiveTitle"))}</h2>
          <div data-role="archive-content"></div>
          <div class="sm-result" data-role="archive-result" hidden></div>
          <div class="dialog-actions">
            <button class="dialog-pill" type="button" data-role="archive-cancel">${escapeHtml(t("settings.sessions.archiveCancel"))}</button>
            <button class="dialog-pill dialog-pill--primary" type="button" data-role="archive-confirm">${escapeHtml(t("settings.sessions.archiveConfirm"))}</button>
          </div>
        </div>
      </dialog>
      <dialog class="dialog sm-dialog" data-role="handoff-dialog" aria-labelledby="sm-handoff-title">
        <div class="sm-dialog-body">
          <h2 id="sm-handoff-title">${escapeHtml(t("settings.sessions.handoff.title"))}</h2>
          <p class="sm-subline" data-role="handoff-subtitle"></p>
          <p class="sm-warning">${escapeHtml(t("settings.sessions.handoff.costNote"))}</p>
          <div class="dialog-actions">
            <button class="dialog-pill dialog-pill--primary" type="button" data-role="handoff-generate">${escapeHtml(t("settings.sessions.handoff.generate"))}</button>
          </div>
          <label class="sm-control" data-role="handoff-result" hidden>
            <span>${escapeHtml(t("settings.sessions.handoff.contextLabel"))}</span>
            <textarea class="ui-textarea sm-textarea" rows="12" data-role="handoff-context" spellcheck="false"></textarea>
          </label>
          <fieldset class="sm-modes" data-role="handoff-modes" hidden>
            <legend>${escapeHtml(t("settings.sessions.handoff.targetLabel"))}</legend>
            <label><input type="radio" name="handoff-target" value="file" checked>${escapeHtml(t("settings.sessions.handoff.targetFile"))}</label>
            <label><input type="radio" name="handoff-target" value="new-session" data-role="handoff-target-new">${escapeHtml(t("settings.sessions.handoff.targetNewSession"))}</label>
          </fieldset>
          <p class="sm-warning" data-role="handoff-unavailable" hidden>${escapeHtml(t("settings.sessions.handoff.newSessionUnavailable"))}</p>
          <div class="dialog-actions">
            <button class="dialog-pill" type="button" data-role="handoff-close">${escapeHtml(t("settings.sessions.handoff.close"))}</button>
            <button class="dialog-pill dialog-pill--primary" type="button" data-role="handoff-save" disabled>${escapeHtml(t("settings.sessions.handoff.saveFile"))}</button>
            <button class="dialog-pill dialog-pill--primary" type="button" data-role="handoff-new-session" hidden>${escapeHtml(t("settings.sessions.handoff.createNewSession"))}</button>
          </div>
          <p class="sm-footnote">${escapeHtml(t("settings.sessions.handoff.limitNote"))}</p>
        </div>
      </dialog>
      <dialog class="dialog sm-dialog" data-role="detail-dialog" aria-labelledby="sm-detail-title">
        <div class="sm-dialog-body">
          <h2 id="sm-detail-title" data-role="detail-title"></h2>
          <div data-role="detail-content"></div>
          <div class="dialog-actions">
            <button class="dialog-pill" type="button" data-role="detail-close">${escapeHtml(t("settings.sessions.detailClose"))}</button>
          </div>
        </div>
      </dialog>
    </div>
  `;

  const $ = (role) => container.querySelector(`[data-role="${role}"]`);
  const search = $("search");
  // Same WKWebView arrow-key guard as the dialog search inputs: an arrow at
  // either text end must not insert its legacy C0 control character.
  guardComposerArrowInsertion(search);
  const kind = $("kind");
  const activity = $("activity");
  const directory = $("directory");
  const range = $("range");
  const tree = $("tree");
  const feedback = $("feedback");
  const archiveDialog = $("archive-dialog");
  const detailDialog = $("detail-dialog");
  const handoffDialog = $("handoff-dialog");
  const handoffContext = $("handoff-context");
  let rowMenu = null;

  // One pass per catalog load: path -> session and parentPath -> protected
  // parents, so row rendering and protection checks stay O(sessions) overall.
  let sessionIndex = null;

  const invalidateSessionIndex = () => {
    sessionIndex = null;
  };

  const getSessionIndex = () => {
    if (sessionIndex) return sessionIndex;
    const all = [];
    const byPath = new Map();
    const blockedParents = new Set();
    for (const project of state.projects) {
      for (const session of project.sessions) {
        const entry = { project, session };
        all.push(entry);
        if (!byPath.has(session.path)) byPath.set(session.path, entry);
        if (session.parentPath != null && state.protectedPaths.has(session.path)) {
          blockedParents.add(session.parentPath);
        }
      }
    }
    sessionIndex = { all, byPath, blockedParents };
    return sessionIndex;
  };

  const allSessions = () => getSessionIndex().all;

  const findSession = (path) => getSessionIndex().byPath.get(path);

  const isProtected = (session) => state.protectedPaths.has(session.path);

  const isGroupBlocked = (session) =>
    session.kind === "main" && getSessionIndex().blockedParents.has(session.path);

  const isArchivable = (session) => !isProtected(session) && !isGroupBlocked(session);

  const filtersActive = () =>
    search.value.trim() !== "" ||
    kind.value !== "all" ||
    activity.value !== "all" ||
    directory.value !== "all";

  // A date input that the browser cannot parse yields "" and is treated as
  // "no boundary"; a reversed range is a user error, so it matches nothing and
  // the page says why, instead of silently showing everything.
  const parsedDay = (value, endOfDay) => {
    if (!value) return null;
    const ms = Date.parse(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00"}`);
    return Number.isNaN(ms) ? null : ms;
  };
  const rangeBounds = () => ({
    from: parsedDay($("from").value, false),
    to: parsedDay($("to").value, true),
  });
  const rangeReversed = () => {
    const { from, to } = rangeBounds();
    return from != null && to != null && from > to;
  };

  function activityMatches(session) {
    if (activity.value === "all") return true;
    const { from, to } = rangeBounds();
    if (activity.value === "90") {
      // A record without any time is "time unknown": never claim it falls
      // inside a time range.
      if (session.lastActivityMs == null) return false;
      return daysAgo(session.lastActivityMs) > 90;
    }
    if (rangeReversed()) return false;
    if (session.lastActivityMs == null) return false;
    if (from != null && session.lastActivityMs < from) return false;
    if (to != null && session.lastActivityMs > to) return false;
    return true;
  }

  function matches(project, session) {
    const query = search.value.trim().toLowerCase();
    if (query && !`${session.name ?? ""} ${project.path ?? ""}`.toLowerCase().includes(query)) {
      return false;
    }
    if (kind.value !== "all" && session.kind !== kind.value) return false;
    if (directory.value === "unavailable" && project.dirStatus === "available") return false;
    return activityMatches(session);
  }

  function childToggleMarkup(session, childCount) {
    if (session.kind !== "main" || childCount === 0) return "";
    const expanded = state.expandedSessions.has(session.path);
    return `<button class="ui-button ui-button--secondary ui-button--sm sm-child-toggle" type="button" data-children="${escapeHtml(session.path)}" aria-expanded="${expanded}" aria-label="${escapeHtml(`${t("settings.sessions.kind.child")} (${childCount})`)}"><span class="sm-caret${expanded ? " is-open" : ""}" aria-hidden="true"></span>${childCount}</button>`;
  }

  function rowMarkup(session, { nested = false, childCount = 0 } = {}) {
    const archivable = isArchivable(session);
    const checked = state.selection.has(session.path);
    const tags = [];
    if (isGroupBlocked(session)) tags.push(t("settings.sessions.state.groupProtected"));
    else if (isProtected(session)) tags.push(t("settings.sessions.state.protected"));
    const parentName = session.parentPath
      ? (findSession(session.parentPath)?.session.name ?? t("settings.sessions.orphanParent"))
      : "";
    const subline =
      session.kind === "child"
        ? t("settings.sessions.parentLine", { name: parentName })
        : (session.firstMessagePreview ?? "");
    const sizeLabel = formatFileSize(session.sizeBytes) ?? t("settings.sessions.sizeUnknown");
    return `
      <div class="sm-row${nested ? " is-child" : ""}" data-path="${escapeHtml(session.path)}">
        <input type="checkbox" data-select="${escapeHtml(session.path)}" aria-label="${escapeHtml(t("settings.sessions.selectRow", { name: session.name ?? t("settings.sessions.untitled") }))}"${checked ? " checked" : ""}${archivable ? "" : " disabled"}>
        ${childToggleMarkup(session, childCount)}
        <div class="sm-copy">
          <span class="sm-title">${escapeHtml(session.name ?? session.firstMessagePreview ?? t("settings.sessions.untitled"))}</span>
          <span class="sm-subline">${escapeHtml(subline)}</span>
        </div>
        <span class="sm-kind">${escapeHtml(kindLabel(session.kind))}</span>
        <span class="sm-size">${escapeHtml(sizeLabel)}</span>
        <time class="sm-time" datetime="${escapeHtml(formatDay(session.lastActivityMs))}">${escapeHtml(formatDay(session.lastActivityMs))} · ${escapeHtml(t("settings.sessions.daysAgo", { days: session.lastActivityMs == null ? "-" : daysAgo(session.lastActivityMs) }))}</time>
        <span class="sm-state">${escapeHtml(tags.join(" · "))}</span>
        <span class="sm-actions">
          <button class="ui-button ui-button--secondary ui-button--sm sm-menu-trigger" type="button" data-menu="${escapeHtml(session.path)}" aria-haspopup="menu" aria-expanded="false" aria-label="${escapeHtml(t("settings.sessions.rowActions", { name: session.name ?? session.firstMessagePreview ?? t("settings.sessions.untitled") }))}">…</button>
        </span>
      </div>`;
  }

  function projectMarkup(project) {
    const visible = project.sessions.filter((session) => matches(project, session));
    if (visible.length === 0) return "";
    const visiblePaths = new Set(visible.map((session) => session.path));
    const mains = [];
    const orphanRows = [];
    const looseChildren = [];
    const visibleChildrenByParent = new Map();
    for (const session of visible) {
      if (session.kind === "main") {
        mains.push(session);
      } else if (session.kind === "orphan") {
        orphanRows.push(session);
      } else if (session.kind === "child") {
        if (session.parentPath && visiblePaths.has(session.parentPath)) {
          let siblings = visibleChildrenByParent.get(session.parentPath);
          if (!siblings) {
            siblings = [];
            visibleChildrenByParent.set(session.parentPath, siblings);
          }
          siblings.push(session);
        } else {
          looseChildren.push(session);
        }
      }
    }
    const projectName = project.path ?? t("settings.sessions.unknownProject");
    const projectKey = project.path ?? "";
    const collapsed = state.collapsedProjects.has(projectKey);
    const projectArchivable = visible.filter(isArchivable);
    const projectSelectable = projectArchivable.filter((session) =>
      state.selection.has(session.path),
    ).length;
    const projectSelect =
      projectArchivable.length > 0
        ? `<label class="sm-project-select"><input type="checkbox" data-select-project="${escapeHtml(projectKey)}"${projectSelectable === projectArchivable.length ? " checked" : ""} aria-label="${escapeHtml(t("settings.sessions.selectProject", { name: projectName }))}"><span>${escapeHtml(t("settings.sessions.selectProjectLabel"))}</span></label>`
        : "";
    const status =
      project.dirStatus === "available"
        ? ""
        : `<span class="sm-project-status">${escapeHtml(t(`settings.sessions.directoryStatus.${project.dirStatus}`))}</span>`;
    const childrenFor = (main) => visibleChildrenByParent.get(main.path) ?? [];
    const childList = (main) => {
      const children = childrenFor(main);
      if (children.length === 0 || !state.expandedSessions.has(main.path)) return "";
      return `<div class="sm-children">${children
        .map((child) => rowMarkup(child, { nested: true }))
        .join("")}</div>`;
    };
    // Collapsed: the header keeps the project name and path (and the directory
    // status), so a folded card still identifies its project.
    const body = collapsed
      ? ""
      : `${mains
          .map(
            (main) => rowMarkup(main, { childCount: childrenFor(main).length }) + childList(main),
          )
          .join("")}${looseChildren.map((child) => rowMarkup(child)).join("")}${
          orphanRows.length
            ? `<div class="sm-orphan-head">${escapeHtml(t("settings.sessions.orphanHeading"))}</div>${orphanRows
                .map((orphan) => rowMarkup(orphan))
                .join("")}`
            : ""
        }`;
    return `
      <section class="sm-project${collapsed ? " is-collapsed" : ""}">
        <header class="sm-project-head">
          <button class="sm-project-toggle" type="button" data-project="${escapeHtml(projectKey)}" aria-expanded="${!collapsed}">
            <span class="sm-caret${collapsed ? "" : " is-open"}" aria-hidden="true"></span>
            <strong>${escapeHtml(projectName)}</strong>
            <span class="sm-project-path">${escapeHtml(project.path ?? "")}</span>
          </button>
          ${status}
          ${projectSelect}
        </header>
        ${body}
      </section>`;
  }

  function closeRowMenu() {
    const menu = rowMenu;
    rowMenu = null;
    menu?.close();
  }

  function openDetail(path) {
    // The transcript arrives asynchronously; the dialog opens on metadata.
    void renderDetail(path);
    if (typeof detailDialog.showModal === "function") detailDialog.showModal();
  }

  function openRowMenu(trigger, path) {
    if (rowMenu?.path === path) {
      rowMenu.close();
      return;
    }
    const found = findSession(path);
    if (!found) return;
    const { session } = found;
    const archivable = isArchivable(session);
    const name = session.name ?? session.firstMessagePreview ?? t("settings.sessions.untitled");
    const items = [
      { label: t("settings.sessions.view"), onSelect: () => openDetail(path) },
      {
        label: t("settings.sessions.rename"),
        disabled: !archivable,
        onSelect: () => beginRename(path),
      },
    ];
    if (session.kind === "main") {
      items.push({
        label: t("settings.sessions.handoff.button"),
        disabled: !archivable,
        onSelect: () => openHandoff(path),
      });
    }
    const rect = trigger.getBoundingClientRect();
    const entry = { path, close: null };
    rowMenu = entry;
    entry.close = showContextMenu({
      clientX: rect.left,
      clientY: rect.bottom + 4,
      items,
      label: t("settings.sessions.rowActions", { name }),
      trigger,
      onClose: () => {
        if (rowMenu === entry) rowMenu = null;
        trigger.setAttribute("aria-expanded", "false");
      },
    });
    trigger.setAttribute("aria-expanded", "true");
    document.querySelector(".sidebar-context-menu .context-menu-item:not(:disabled)")?.focus();
  }

  function render() {
    closeRowMenu();
    const projects = state.projects
      .map((project) => ({ project, markup: projectMarkup(project) }))
      .filter((entry) => entry.markup !== "");
    tree.innerHTML = projects.length
      ? projects.map((entry) => entry.markup).join("")
      : `<p class="sm-empty">${escapeHtml(t("settings.sessions.empty"))}</p>`;
    const unavailable = state.projects.filter((project) => project.dirStatus !== "available");
    const alert = $("directory-alert");
    if (unavailable.length > 0) {
      alert.hidden = false;
      alert.innerHTML = `<strong>${escapeHtml(t("settings.sessions.directoryAlertTitle"))}</strong><p>${escapeHtml(
        t("settings.sessions.directoryAlertBody", {
          projects: unavailable
            .map((project) => project.path ?? t("settings.sessions.unknownProject"))
            .join(", "),
        }),
      )}</p>`;
    } else {
      alert.hidden = true;
      alert.innerHTML = "";
    }
    const sessions = allSessions();
    const protectedCount = sessions.filter(({ session }) => isProtected(session)).length;
    $("summary").textContent = t("settings.sessions.summary", {
      projects: state.projects.length,
      sessions: sessions.length,
      protected: protectedCount,
    });
    $("selection-status").textContent = t("settings.sessions.selectedCount", {
      count: state.selection.size,
    });
    $("clear").disabled = state.selection.size === 0;
    $("archive").disabled = state.selection.size === 0 || state.busy || state.previewPending;
    $("reset").disabled = !filtersActive();
    const expandAll = $("expand-all-projects");
    expandAll.disabled = state.projects.length === 0;
    expandAll.checked =
      state.projects.length > 0 &&
      state.projects.every((project) => !state.collapsedProjects.has(project.path ?? ""));
    // Picot could not identify every open/running session: the page must say so,
    // because mutations are refused while that is true.
    const unknown = $("protection-unknown");
    unknown.hidden = state.protectionUnknown === 0;
    if (!unknown.hidden) {
      unknown.textContent = t("settings.sessions.protectionUnknown", {
        count: state.protectionUnknown,
      });
    }
    const hint = $("range-hint");
    hint.hidden = activity.value !== "custom" || !rangeReversed();
    if (!hint.hidden) hint.textContent = t("settings.sessions.rangeReversed");
    range.hidden = activity.value !== "custom";
  }

  async function load(timing = null) {
    if (state.busy) return;
    state.busy = true;
    showFeedback(t("settings.sessions.loading"));
    let payloadChars = 0;
    try {
      if (timing) timing.t1 = performance.now();
      const result = await transport.sessionManagementCatalog();
      if (timing) {
        timing.t2 = performance.now();
        payloadChars = JSON.stringify(result ?? null)?.length ?? 0;
      }
      state.projects = Array.isArray(result?.projects) ? result.projects : [];
      state.protectedPaths = new Set(result?.protectedPaths ?? []);
      state.protectionUnknown = Number(result?.protectionUnknown ?? 0);
      state.loaded = true;
      invalidateSessionIndex();
      // Protection can change between scans: drop selections that are no longer
      // archivable instead of keeping a stale, unexecutable selection.
      for (const path of [...state.selection]) {
        const found = findSession(path);
        if (!found || !isArchivable(found.session)) state.selection.delete(path);
      }
      showFeedback("");
      if (timing) timing.t3 = performance.now();
    } catch (error) {
      if (timing && timing.t2 === undefined) timing.t2 = performance.now();
      state.projects = [];
      invalidateSessionIndex();
      showFeedback(
        t("settings.sessions.loadFailed", {
          reason: error?.message ?? String(error),
        }),
        "error",
      );
      if (timing) timing.t3 = performance.now();
    } finally {
      state.busy = false;
      render();
      if (timing) {
        timing.t4 = performance.now();
        const span = (start, end) => (end - start).toFixed(1);
        console.info(
          `[SessionMgmt] timing click_to_request_ms=${span(timing.t0, timing.t1)} request_ms=${span(timing.t1, timing.t2)} state_update_ms=${span(timing.t2, timing.t3)} render_ms=${span(timing.t3, timing.t4)} total_ms=${span(timing.t0, timing.t4)} payload_chars=${payloadChars}`,
        );
      }
    }
  }

  // Feedback kinds: a rename success is tinted and dismisses itself after a
  // short delay; a failure stays put so it remains readable. Every new
  // message cancels the pending dismissal first, so a stale timer can never
  // clear a newer message.
  function showFeedback(message, kind = "") {
    if (state.feedbackTimer !== null) {
      clearTimeout(state.feedbackTimer);
      state.feedbackTimer = null;
    }
    feedback.className = `sm-feedback${kind ? ` is-${kind}` : ""}`;
    feedback.textContent = message;
    if (kind === "success" && message) {
      const timer = setTimeout(() => {
        if (state.feedbackTimer !== timer) return;
        state.feedbackTimer = null;
        feedback.className = "sm-feedback";
        feedback.textContent = "";
      }, 3000);
      state.feedbackTimer = timer;
    }
  }

  async function renderDetail(path) {
    const found = findSession(path);
    if (!found) return;
    const { project, session } = found;
    $("detail-title").textContent =
      session.name ?? session.firstMessagePreview ?? t("settings.sessions.untitled");
    $("detail-content").innerHTML = `
      <dl class="sm-detail">
        <dt>${escapeHtml(t("settings.sessions.detail.kind"))}</dt><dd>${escapeHtml(kindLabel(session.kind))}</dd>
        <dt>${escapeHtml(t("settings.sessions.detail.project"))}</dt><dd>${escapeHtml(project.path ?? t("settings.sessions.unknownProject"))}</dd>
        <dt>${escapeHtml(t("settings.sessions.detail.directory"))}</dt><dd>${escapeHtml(t(`settings.sessions.directoryStatus.${project.dirStatus}`))}</dd>
        <dt>${escapeHtml(t("settings.sessions.detail.created"))}</dt><dd>${escapeHtml(session.createdAt ? formatDay(Date.parse(session.createdAt)) : t("settings.sessions.timeUnknown"))}</dd>
        <dt>${escapeHtml(t("settings.sessions.detail.lastActivity"))}</dt><dd>${escapeHtml(formatDay(session.lastActivityMs))}</dd>
        <dt>${escapeHtml(t("settings.sessions.detail.path"))}</dt><dd class="sm-path">${escapeHtml(session.path)}</dd>
      </dl>
      <div class="sm-transcript" data-role="detail-transcript">${escapeHtml(t("settings.sessions.detail.loadingTranscript"))}</div>
      <p class="sm-footnote">${escapeHtml(t("settings.sessions.detail.limitNote"))}</p>`;
    try {
      const result = await transport.sessionManagementTranscript(session.path);
      const messages = result?.messages ?? [];
      $("detail-transcript").innerHTML = messages.length
        ? `${messages
            .map(
              (message) =>
                `<p class="sm-message is-${escapeHtml(message.role)}"><span class="sm-message-role">${escapeHtml(
                  t(`settings.sessions.detail.role.${message.role}`),
                )}</span>${escapeHtml(message.text)}</p>`,
            )
            .join("")}${
            result?.truncated
              ? `<p class="sm-footnote">${escapeHtml(t("settings.sessions.detail.truncated"))}</p>`
              : ""
          }${
            result?.truncatedMessages
              ? `<p class="sm-footnote" data-role="detail-truncated-messages">${escapeHtml(
                  t("settings.sessions.detail.truncatedMessages", {
                    count: result.truncatedMessages,
                  }),
                )}</p>`
              : ""
          }`
        : `<p class="sm-subline">${escapeHtml(t("settings.sessions.detail.noMessages"))}</p>`;
    } catch (error) {
      $("detail-transcript").innerHTML = `<p class="sm-subline">${escapeHtml(
        t("settings.sessions.detail.transcriptFailed", { reason: error?.message ?? String(error) }),
      )}</p>`;
    }
  }

  // Sessions the current filters show: a cascaded child outside them must be
  // visible as such before the user confirms.
  const visiblePaths = () =>
    new Set(
      state.projects.flatMap((project) =>
        project.sessions
          .filter((session) => matches(project, session))
          .map((session) => session.path),
      ),
    );

  async function previewArchive() {
    if (state.selection.size === 0 || state.previewPending) return;
    // The host computes a whole-store plan; the click must show feedback at once,
    // so the dialog opens in its loading state before the RPC starts.
    const requestId = ++state.previewRequest;
    state.previewPending = true;
    $("archive").disabled = true;
    resetArchiveResult();
    $("archive-confirm").disabled = true;
    $("archive-content").innerHTML =
      `<p class="sm-subline" data-role="archive-loading">${escapeHtml(
        t("settings.sessions.archiveLoading"),
      )}</p>`;
    if (typeof archiveDialog.showModal === "function") archiveDialog.showModal();
    try {
      const plan = await transport.sessionManagementArchivePreview([...state.selection]);
      // The user closed the dialog (or a newer preview started) while the scan
      // ran: drop this result instead of reviving a closed dialog.
      if (requestId !== state.previewRequest) return;
      const items = plan?.items ?? [];
      const skipped = plan?.skipped ?? [];
      const visible = visiblePaths();
      const count = (kind) => items.filter((item) => item.kind === kind).length;
      const cascaded = items.filter((item) => item.cascadedFrom);
      const hidden = cascaded.filter((item) => !visible.has(item.path));
      $("archive-content").innerHTML = `
        <p>${escapeHtml(
          t("settings.sessions.archiveSummary", {
            main: count("main"),
            child: count("child") + count("orphan"),
            cascaded: cascaded.length,
          }),
        )}</p>
        <ul class="sm-plan">${items
          .map(
            (item) =>
              `<li><span>${escapeHtml(item.name ?? t("settings.sessions.untitled"))}</span><span class="sm-kind">${escapeHtml(kindLabel(item.kind))}</span>${
                item.cascadedFrom
                  ? `<span class="sm-cascade">${escapeHtml(
                      visible.has(item.path)
                        ? t("settings.sessions.archiveCascaded")
                        : t("settings.sessions.archiveCascadedHidden"),
                    )}</span>`
                  : ""
              }</li>`,
          )
          .join("")}</ul>
        ${
          hidden.length
            ? `<p class="sm-warning">${escapeHtml(
                t("settings.sessions.archiveHiddenCount", { count: hidden.length }),
              )}</p>`
            : ""
        }
        ${
          skipped.length
            ? `<div class="sm-skipped"><strong>${escapeHtml(t("settings.sessions.archiveSkippedTitle"))}</strong><ul>${skipped
                .map(
                  (entry) =>
                    `<li>${escapeHtml(entry.path)} — ${escapeHtml(t(`settings.sessions.archiveSkipReason.${entry.reason}`))}</li>`,
                )
                .join("")}</ul></div>`
            : ""
        }
        <p class="sm-footnote">${escapeHtml(t("settings.sessions.archiveLimitNote"))}</p>`;
      $("archive-confirm").disabled = items.length === 0;
    } catch (error) {
      if (requestId !== state.previewRequest) return;
      // The failure belongs to the dialog the user is looking at: they must see
      // why the preview is empty and still have the close action.
      $("archive-content").innerHTML =
        `<p class="sm-warning" data-role="archive-error">${escapeHtml(
          t("settings.sessions.archivePreviewFailed", {
            reason: error?.message ?? String(error),
          }),
        )}</p>`;
      $("archive-confirm").disabled = true;
    } finally {
      if (requestId === state.previewRequest) {
        state.previewPending = false;
        render();
      }
    }
  }

  // The archive outcome belongs to the dialog the user confirmed in: per-item
  // success/failure is rendered there, and the page feedback is not used for it.
  function resetArchiveResult() {
    const result = $("archive-result");
    result.hidden = true;
    result.innerHTML = "";
    $("archive-confirm").hidden = false;
  }

  function showArchiveResult(lines) {
    const result = $("archive-result");
    result.hidden = false;
    result.innerHTML = lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("");
    // Nothing left to confirm: the remaining action is closing the dialog.
    $("archive-confirm").hidden = true;
  }

  // While the host moves files the dialog must not accept a second submission,
  // and the old outcome must not revive a dialog the user closed meanwhile.
  function setArchiveRunning(running) {
    const buttons = [$("archive-confirm"), $("archive-cancel")];
    if (running) {
      state.archiveButtonsBefore = buttons.map((button) => button.disabled);
      for (const button of buttons) button.disabled = true;
      return;
    }
    const before = state.archiveButtonsBefore ?? [true, false];
    buttons.forEach((button, index) => {
      button.disabled = before[index] ?? false;
    });
    state.archiveButtonsBefore = null;
  }

  async function runArchive() {
    if (state.busy || state.archiveRunning) return;
    const requestId = ++state.archiveRequest;
    state.busy = true;
    state.archiveRunning = true;
    setArchiveRunning(true);
    try {
      const result = await transport.sessionManagementArchive([...state.selection]);
      if (requestId !== state.archiveRequest) return;
      const outcomes = result?.outcomes ?? [];
      const skipped = result?.skipped ?? [];
      const moved = outcomes.filter((entry) => entry.ok);
      const failures = outcomes.filter((entry) => !entry.ok);
      const nameOf = (path) => findSession(path)?.session.name ?? path;
      const lines = [
        t("settings.sessions.archiveMoved", { count: moved.length }),
        ...moved.map((entry) => `✓ ${nameOf(entry.path)}`),
        ...failures.map(
          (entry) =>
            `✗ ${nameOf(entry.path)} — ${entry.error ?? t("settings.sessions.archiveFailureUnknown")}`,
        ),
        // Skips are re-evaluated at execution time, so their reasons are the
        // authoritative ones (a session may have been opened after the preview).
        ...skipped.map(
          (entry) =>
            `– ${entry.path} — ${t(`settings.sessions.archiveSkipReason.${entry.reason}`)}`,
        ),
      ];
      // Only successful items leave the selection; failures stay selected so a
      // retry does not require re-picking them.
      const failedPaths = new Set(failures.map((entry) => entry.path));
      state.selection = new Set([...state.selection].filter((path) => failedPaths.has(path)));
      state.archiveRunning = false;
      setArchiveRunning(false);
      state.busy = false;
      showArchiveResult(lines);
      await load();
      return;
    } catch (error) {
      if (requestId !== state.archiveRequest) return;
      state.archiveRunning = false;
      setArchiveRunning(false);
      state.busy = false;
      showArchiveResult([
        t("settings.sessions.archiveFailed", {
          reason: error?.message ?? String(error),
        }),
      ]);
      render();
      return;
    }
  }

  function beginRename(path) {
    const found = findSession(path);
    const row = [...tree.querySelectorAll("[data-path]")].find(
      (candidate) => candidate.dataset.path === path,
    );
    if (!found || !row) return;
    const copy = row.querySelector(".sm-copy");
    if (!copy || copy.querySelector(".sm-rename")) return;
    copy.innerHTML = `
      <span class="sm-rename">
        <input class="ui-input" type="text" maxlength="200" data-role="rename-input" value="${escapeHtml(found.session.name ?? "")}">
        <button class="ui-button ui-button--secondary ui-button--sm" type="button" data-role="rename-save">${escapeHtml(t("settings.sessions.renameSave"))}</button>
        <button class="ui-button ui-button--secondary ui-button--sm" type="button" data-role="rename-cancel">${escapeHtml(t("settings.sessions.renameCancel"))}</button>
      </span>`;
    const input = copy.querySelector('[data-role="rename-input"]');
    input.focus();
    input.select();
    // The rename editor is rebuilt per beginRename and dropped by render(),
    // so the guard listeners die with this node (same pattern as the dialog
    // search inputs guardComposerArrowInsertion was added to).
    guardComposerArrowInsertion(input);
    const save = async () => {
      const name = input.value.trim();
      if (!name) return;
      try {
        await transport.sessionManagementRename(path, name);
        found.session.name = name;
        showFeedback(t("settings.sessions.renamed", { name }), "success");
      } catch (error) {
        showFeedback(
          t("settings.sessions.renameFailed", { reason: error?.message ?? String(error) }),
          "error",
        );
      }
      render();
    };
    copy.querySelector('[data-role="rename-save"]').addEventListener("click", save);
    copy.querySelector('[data-role="rename-cancel"]').addEventListener("click", render);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") void save();
      if (event.key === "Escape") render();
    });
  }
  // The search button only re-runs the current filter values (typing already
  // auto-filters via the input listener below).
  container.addEventListener("click", (event) => {
    if (event.target.closest('[data-role="search-run"]')) {
      render();
    }
  });

  container.addEventListener("change", (event) => {
    const project = event.target.closest("[data-select-project]");
    if (project) {
      const name = project.dataset.selectProject;
      const target = state.projects.find((item) => (item.path ?? "") === name);
      const eligible = (target?.sessions ?? []).filter(
        (session) => matches(target, session) && isArchivable(session),
      );
      if (project.checked) {
        for (const session of eligible) state.selection.add(session.path);
      } else {
        for (const session of target?.sessions ?? []) state.selection.delete(session.path);
      }
      render();
      return;
    }
    const select = event.target.closest("[data-select]");
    if (select) {
      if (select.checked) state.selection.add(select.dataset.select);
      else state.selection.delete(select.dataset.select);
      render();
      return;
    }
    render();
  });

  container.addEventListener("input", (event) => {
    if (event.target === search || event.target.closest('[data-role="range"]')) render();
  });

  tree.addEventListener("click", (event) => {
    const projectToggle = event.target.closest("[data-project]");
    if (projectToggle) {
      const key = projectToggle.dataset.project;
      if (state.collapsedProjects.has(key)) state.collapsedProjects.delete(key);
      else state.collapsedProjects.add(key);
      render();
      return;
    }
    const childToggle = event.target.closest("[data-children]");
    if (childToggle) {
      const key = childToggle.dataset.children;
      if (state.expandedSessions.has(key)) state.expandedSessions.delete(key);
      else state.expandedSessions.add(key);
      render();
      return;
    }
    const menu = event.target.closest("[data-menu]");
    if (menu) openRowMenu(menu, menu.dataset.menu);
  });

  function openHandoff(path) {
    const found = findSession(path);
    if (!found) return;
    const { project, session } = found;
    state.handoff = { path, project: project.path };
    $("handoff-subtitle").textContent =
      session.name ?? session.firstMessagePreview ?? t("settings.sessions.untitled");
    handoffContext.value = "";
    $("handoff-result").hidden = true;
    $("handoff-modes").hidden = true;
    $("handoff-save").disabled = true;
    $("handoff-new-session").hidden = true;
    // The new-session output needs the project directory: Pi writes the
    // session into that project's bucket, so a missing directory cannot host it.
    const projectAvailable = project.dirStatus === "available";
    $("handoff-unavailable").hidden = true;
    const newSessionTarget = $("handoff-target-new");
    newSessionTarget.disabled = !projectAvailable;
    newSessionTarget.checked = false;
    if (!projectAvailable) $("handoff-unavailable").hidden = false;
    $("handoff-generate").disabled = false;
    $("handoff-generate").textContent = t("settings.sessions.handoff.generate");
    showFeedback("");
    setHandoffGenerating(false);
    if (typeof handoffDialog.showModal === "function") handoffDialog.showModal();
  }

  // While the model runs, the dialog must not be closable: the user cannot tell
  // whether the generated text was lost. Esc, the close button and a backdrop
  // click are all refused until the run finishes or fails.
  function setHandoffGenerating(generating) {
    state.handoffGenerating = generating;
    $("handoff-close").disabled = generating;
    // The edited context must not change under a running generation: the model
    // output would then no longer belong to what the box shows.
    handoffContext.disabled = generating;
    $("handoff-save").disabled = generating || handoffContext.value.trim() === "";
    $("handoff-new-session").disabled = generating || handoffContext.value.trim() === "";
    handoffDialog.dataset.generating = String(generating);
  }

  async function generateHandoff() {
    if (!state.handoff || state.busy) return;
    state.busy = true;
    setHandoffGenerating(true);
    $("handoff-generate").disabled = true;
    $("handoff-generate").textContent = t("settings.sessions.handoff.generating");
    showFeedback("");
    let failure = "";
    try {
      const result = await transport.sessionHandoffGenerate(state.handoff.path);
      handoffContext.value = result?.context ?? "";
      $("handoff-result").hidden = false;
      $("handoff-modes").hidden = false;
      $("handoff-save").disabled = handoffContext.value.trim() === "";
      applyHandoffTarget();
    } catch (error) {
      failure = t("settings.sessions.handoff.failed", {
        reason: error?.message ?? String(error),
      });
    } finally {
      state.busy = false;
      setHandoffGenerating(false);
      $("handoff-generate").disabled = false;
      $("handoff-generate").textContent = t("settings.sessions.handoff.regenerate");
      // Protection depends on the generation flag that just cleared; the
      // rescan would otherwise clear the failure message.
      await load();
      if (failure) showFeedback(failure);
    }
  }

  function applyHandoffTarget() {
    const createNew = $("handoff-target-new").checked;
    $("handoff-save").hidden = createNew;
    $("handoff-new-session").hidden = !createNew;
    $("handoff-new-session").disabled = handoffContext.value.trim() === "";
  }

  async function createHandoffSession() {
    const context = handoffContext.value.trim();
    if (!context || !state.handoff || state.busy) return;
    state.busy = true;
    $("handoff-new-session").disabled = true;
    let message = "";
    try {
      const result = await transport.sessionHandoffNewSession(state.handoff.path, context);
      message = result?.error
        ? // Created but the first message failed: say so, or the user will
          // repeat the operation thinking nothing happened.
          t("settings.sessions.handoff.createdButFailed", {
            path: result.sessionFile,
            reason: result.error,
          })
        : t("settings.sessions.handoff.created", { path: result?.sessionFile ?? "" });
    } catch (error) {
      message = t("settings.sessions.handoff.createFailed", {
        reason: error?.message ?? String(error),
      });
    } finally {
      state.busy = false;
      $("handoff-new-session").disabled = false;
      // No tab is opened by design; the rescan surfaces the new session in the
      // list, and runs before the message so it cannot clear it.
      await load();
      showFeedback(message);
    }
  }

  async function saveHandoff() {
    const contents = handoffContext.value.trim();
    if (!contents || state.busy) return;
    state.busy = true;
    try {
      // The native dialog picks the path; a cancel returns null and writes
      // nothing, so the edited text stays in the box for another attempt.
      const saved = await transport.sessionHandoffSave(
        contents,
        `handoff-${Date.now()}.md`,
        state.handoff?.project ?? null,
      );
      showFeedback(
        saved == null
          ? t("settings.sessions.handoff.saveCanceled")
          : t("settings.sessions.handoff.saved", { path: saved }),
      );
    } catch (error) {
      showFeedback(
        t("settings.sessions.handoff.saveFailed", { reason: error?.message ?? String(error) }),
      );
    } finally {
      state.busy = false;
    }
  }

  $("reset").addEventListener("click", () => {
    search.value = "";
    kind.value = "all";
    activity.value = "all";
    directory.value = "all";
    $("from").value = "";
    $("to").value = "";
    render();
  });
  $("select-visible").addEventListener("change", (event) => {
    const visible = allSessions().filter(
      ({ project, session }) => matches(project, session) && isArchivable(session),
    );
    if (event.target.checked) for (const { session } of visible) state.selection.add(session.path);
    else for (const { session } of visible) state.selection.delete(session.path);
    event.target.checked = false;
    render();
  });
  $("expand-all-projects").addEventListener("change", (event) => {
    for (const project of state.projects) {
      const key = project.path ?? "";
      if (event.target.checked) state.collapsedProjects.delete(key);
      else state.collapsedProjects.add(key);
    }
    render();
  });
  $("clear").addEventListener("click", () => {
    state.selection.clear();
    render();
  });
  $("archive").addEventListener("click", () => void previewArchive());
  $("archive-cancel").addEventListener("click", () => archiveDialog.close());
  // Closing while the scan runs: the pending result must not reopen or rewrite
  // the dialog, and the page must not stay disabled.
  archiveDialog.addEventListener("close", () => {
    if (!state.previewPending && !state.archiveRunning) return;
    // Invalidate both pending flows: a late preview or archive outcome must not
    // write into (or reopen) a dialog the user already closed, and the page must
    // not stay disabled.
    state.previewRequest += 1;
    state.archiveRequest += 1;
    state.previewPending = false;
    state.archiveRunning = false;
    state.busy = false;
    $("archive-confirm").disabled = true;
    $("archive-cancel").disabled = false;
    state.archiveButtonsBefore = null;
    resetArchiveResult();
    render();
  });
  $("archive-confirm").addEventListener("click", () => void runArchive());
  $("detail-close").addEventListener("click", () => detailDialog.close());
  handoffDialog.addEventListener("cancel", (event) => {
    if (state.handoffGenerating) event.preventDefault();
  });
  handoffDialog.addEventListener("click", (event) => {
    // A click on the dialog element itself is a backdrop click.
    if (state.handoffGenerating && event.target === handoffDialog) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  $("handoff-generate").addEventListener("click", () => void generateHandoff());
  $("handoff-target-new").addEventListener("change", applyHandoffTarget);
  handoffDialog.addEventListener("change", (event) => {
    if (event.target.name === "handoff-target") applyHandoffTarget();
  });
  $("handoff-new-session").addEventListener("click", () => void createHandoffSession());
  $("handoff-save").addEventListener("click", () => void saveHandoff());
  $("handoff-close").addEventListener("click", () => {
    if (state.handoffGenerating) return;
    if (typeof handoffDialog.close === "function") handoffDialog.close();
  });

  return {
    /** Reload on every entry: protection depends on what runs right now. */
    async activate() {
      const timing = { t0: performance.now() };
      // Every entry opens at the default all-expanded view instead of
      // inheriting the previous visit's collapse state.
      state.collapsedProjects.clear();
      await load(timing);
    },
    leave() {
      closeRowMenu();
      for (const dialog of [archiveDialog, detailDialog]) {
        if (dialog.open) dialog.close();
      }
      // A running handoff keeps its dialog: the generated text only exists here.
      if (handoffDialog.open && !state.handoffGenerating) handoffDialog.close();
    },
  };
}
