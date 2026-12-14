// ABOUTME: Reusable sidebar region and workspace-group DOM builders for PINNED and PROJECTS.
// ABOUTME: Safe textContent-only rendering with disclosure semantics and inert hostile labels.

import { t } from "./i18n.js";
import { createIcon } from "./icons.js";
import { displayNativePath } from "./workspace/path-utils.js";

const FOLDER_CLOSED_ICON =
  '<svg class="folder-closed-icon" width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';

const FOLDER_OPEN_ICON =
  '<svg class="folder-open-icon" width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 14l1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>';

// Static disclosure arrow for sidebar section headers (PINNED, PROJECTS).
// Points right when collapsed; CSS rotates it 90deg to
// point down when expanded.

function createFolderIcon() {
  const icon = document.createElement("span");
  icon.className = "chevron folder-icon";
  icon.setAttribute("aria-hidden", "true");
  const doc = new DOMParser().parseFromString(
    `${FOLDER_CLOSED_ICON}${FOLDER_OPEN_ICON}`,
    "text/html",
  );
  icon.append(...doc.body.childNodes);
  return icon;
}

/**
 * Builds disclosure arrow shared by sidebar section headers.
 * Exported so section builders render
 * the exact same icon contract as buildSidebarSection.
 */
export function createSectionChevron() {
  const chevron = document.createElement("span");
  chevron.className = "chevron section-chevron";
  chevron.setAttribute("aria-hidden", "true");
  const icon = createIcon("chevron-right", { size: 16 });
  if (icon) chevron.appendChild(icon);
  return chevron;
}

function flipDisclosure(header, body, onToggle) {
  const next = header.getAttribute("aria-expanded") !== "true";
  header.setAttribute("aria-expanded", String(next));
  header.classList.toggle("collapsed", !next);
  body.classList.toggle("collapsed", !next);
  onToggle?.(next);
}

/**
 * Wires disclosure semantics onto a header/body pair.
 *
 * The header receives role=button, tabindex, and aria-expanded. Pointer
 * clicks, Enter, and Space all toggle the collapsed state. Clicks that
 * originate inside a nested <button> (new-chat, delete-all, etc.) are
 * ignored so action buttons never trigger folding.
 */
function wireDisclosure(header, body, expanded, onToggle) {
  header.setAttribute("role", "button");
  header.tabIndex = 0;
  header.setAttribute("aria-expanded", String(expanded));
  header.classList.toggle("collapsed", !expanded);
  body.classList.toggle("collapsed", !expanded);

  const runToggle = () => flipDisclosure(header, body, onToggle);

  header.addEventListener("click", (event) => {
    if (event.target.closest("button")) return;
    runToggle();
  });

  header.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    runToggle();
  });
}

/**
 * Builds a collapsible sidebar region section (PINNED or PROJECTS).
 *
 * @param {object}  opts
 * @param {string}  opts.region          Region slug used for CSS classes.
 * @param {string}  opts.titleKey        i18n key for the section title.
 * @param {object}  [opts.titleParams]   Interpolation params for titleKey.
 * @param {number}  [opts.count]         Optional count badge value.
 * @param {boolean} [opts.expanded=true] Initial expanded state.
 * @param {function} [opts.onToggle]     Called with the new expanded boolean.
 * @param {function} [opts.renderSessions] Receives the sessions container element.
 * @param {function} [opts.renderFooter]  Receives a footer element (shown only when provided).
 * @returns {{ section: HTMLElement, header: HTMLElement, sessionsContainer: HTMLElement }}
 */
export function buildSidebarSection({
  region,
  titleKey,
  titleParams,
  count = null,
  expanded = true,
  onToggle = null,
  renderSessions = null,
  renderFooter = null,
}) {
  const section = document.createElement("div");
  section.className = `sidebar-section sidebar-section-${region}`;

  const header = document.createElement("div");
  header.className = `project-header sidebar-section-header sidebar-section-header-${region}`;

  header.appendChild(createSectionChevron());

  const title = document.createElement("span");
  title.className = "sidebar-section-title";
  title.textContent = t(titleKey, titleParams || {});
  header.appendChild(title);

  if (typeof count === "number") {
    const countEl = document.createElement("span");
    countEl.className = "project-count sidebar-section-count";
    countEl.textContent = String(count);
    header.appendChild(countEl);
  }

  section.appendChild(header);

  const sessionsContainer = document.createElement("div");
  sessionsContainer.className = "project-sessions sidebar-section-sessions";

  if (renderSessions) {
    renderSessions(sessionsContainer);
  }

  wireDisclosure(header, sessionsContainer, expanded, onToggle);

  section.appendChild(sessionsContainer);

  if (renderFooter) {
    const footer = document.createElement("div");
    footer.className = "sidebar-section-footer";
    renderFooter(footer);
    section.appendChild(footer);
  }

  return { section, header, sessionsContainer };
}

/**
 * Builds a single workspace group with a disclosure header, folder name,
 * session count, and an optional new-chat button. Used inside both PINNED
 * and PROJECTS regions.
 *
 * All dynamic values (folder name, path, count, labels) are assigned via
 * textContent or DOM properties — never innerHTML — so HTML-like content
 * is rendered as inert text.
 *
 * @param {object}  opts
 * @param {string}  opts.workspaceId         Stable ID for data-workspace-id.
 * @param {string}  opts.folderName          Folder name to display (inert text).
 * @param {string}  [opts.workspacePath]     Full path for the tooltip (inert).
 * @param {number}  [opts.sessionCount=0]    Session count.
 * @param {boolean} [opts.expanded=false]    Initial expanded state.
 * @param {function} [opts.onToggle]         Called with the new expanded boolean.
 * @param {function} [opts.onNewChat]        New-chat callback (button shown only when provided).
 * @param {function} [opts.onContextMenu]    Workspace context-menu callback.
 * @param {function} [opts.onMoreActions]    Workspace actions-button callback.
 * @param {string}  [opts.newChatTitleKey]   i18n key for the new-chat aria-label.
 * @param {string}  [opts.moreActionsTitleKey] i18n key for the actions-button aria-label.
 * @param {function} [opts.renderSessions]   Receives the sessions container element.
 * @param {function} [opts.renderFooter]     Receives a footer element (shown only when provided).
 * @returns {{ group: HTMLElement, header: HTMLElement, sessionsContainer: HTMLElement }}
 */
export function buildSidebarWorkspaceGroup({
  workspaceId,
  folderName,
  workspacePath,
  sessionCount = 0,
  expanded = false,
  entryOnly = false,
  current = false,
  metaPath = "",
  taskState = null,
  onToggle = null,
  onNewChat = null,
  onContextMenu = null,
  onMoreActions = null,
  focusEnabled = false,
  onFocus = null,
  newChatTitleKey = "sidebar.newChat",
  moreActionsTitleKey = "sidebar.workspaceActions",
  renderSessions = null,
  renderFooter = null,
}) {
  const group = document.createElement("div");
  group.className = "project-group workspace-group";
  if (current) group.classList.add("tabs-current");
  if (workspaceId) {
    group.dataset.workspaceId = workspaceId;
  }

  const header = document.createElement("div");
  header.className = "project-header workspace-header";

  header.appendChild(createFolderIcon());

  const nameEl = document.createElement("span");
  nameEl.className = "project-name workspace-name";
  nameEl.textContent = folderName;
  if (workspacePath) {
    const fullPath = displayNativePath(workspacePath);
    if (entryOnly) {
      // Tabbed rows name the project AND its full directory on hover, over the
      // whole non-control area of the row: name, path, folder icon and the
      // blank space between them (Dr. Lin field report: only the name
      // answered). The row's buttons keep their own tooltip and aria-label.
      header.title = `${folderName}\n${fullPath}`;
    } else {
      // The classic row keeps its single-line, path-only tooltip.
      nameEl.title = fullPath;
    }
  }
  // Tabbed rows carry the project's real directory under the name; the classic
  // row keeps its single-line header untouched.
  if (metaPath) {
    const copy = document.createElement("span");
    copy.className = "workspace-copy";
    copy.appendChild(nameEl);
    if (metaPath) {
      const pathEl = document.createElement("span");
      pathEl.className = "workspace-path";
      pathEl.textContent = displayNativePath(metaPath);
      copy.appendChild(pathEl);
    }
    header.appendChild(copy);
  } else {
    header.appendChild(nameEl);
  }

  const countEl = document.createElement("span");
  countEl.className = "project-count workspace-count";
  // Tabbed interface: the row's own task rollup over every session of the
  // project. Only a KNOWN state draws a light; an unconfirmed rollup keeps the
  // last known colour and marks it in its label, and an unknown one draws
  // nothing at all — never a grey placeholder ring (spec §2.2.2/§2.2.4).
  const taskLight = taskState?.state ?? null;
  if (taskLight) {
    const state = taskLight;
    const dot = document.createElement("span");
    dot.className = "project-task-dot";
    dot.dataset.state = state ?? "none";
    dot.setAttribute("role", "img");
    const words = t(`tabs.taskStatus.${state ?? "idle"}`);
    const label = taskState.incomplete ? `${words} — ${t("tabs.taskStatus.incomplete")}` : words;
    dot.title = label;
    dot.setAttribute(
      "aria-label",
      t("tabs.taskStatus.projectLabel", {
        name: folderName,
        status: label,
      }),
    );
    header.appendChild(dot);
  } else if (taskState?.incomplete) {
    // No known state, so no light: the row itself says the rollup is
    // unconfirmed in its existing tooltip, with no new visible text
    // (spec §2.2.4).
    const note = t("tabs.taskStatus.incomplete");
    header.title = header.title ? `${header.title}\n${note}` : note;
  }
  const countKnown = typeof sessionCount === "number";
  countEl.textContent = countKnown ? String(sessionCount) : "—";
  if (!countKnown) countEl.setAttribute("aria-label", t("sidebar.sessionCountPending"));
  header.appendChild(countEl);

  if (onContextMenu) {
    header.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      onContextMenu(event);
    });
  }

  if (onMoreActions) {
    const label = t(moreActionsTitleKey, { path: folderName });
    const moreActionsBtn = document.createElement("button");
    moreActionsBtn.type = "button";
    moreActionsBtn.className = "workspace-more-actions-btn";
    moreActionsBtn.title = label;
    moreActionsBtn.setAttribute("aria-label", label);
    const moreIcon = createIcon("ellipsis", { size: 14 });
    if (moreIcon) moreActionsBtn.replaceChildren(moreIcon);
    else moreActionsBtn.replaceChildren();
    moreActionsBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      onMoreActions(event);
    });
    header.appendChild(moreActionsBtn);
  }

  if (onNewChat) {
    const label = t(newChatTitleKey, { path: folderName });
    const newChatBtn = document.createElement("button");
    newChatBtn.type = "button";
    newChatBtn.className = "project-new-chat-btn workspace-new-chat-btn";
    newChatBtn.title = label;
    newChatBtn.setAttribute("aria-label", label);
    const newChatIcon = createIcon("plus", { size: 12 });
    if (newChatIcon) newChatBtn.replaceChildren(newChatIcon);
    newChatBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      onNewChat(event);
    });
    header.appendChild(newChatBtn);
  }

  if (focusEnabled && onFocus) {
    const label = t("workspace.focus");
    const focusBtn = document.createElement("button");
    focusBtn.type = "button";
    focusBtn.className = "workspace-focus-btn";
    focusBtn.title = label;
    focusBtn.setAttribute("aria-label", label);
    const focusIcon = createIcon("chevron-right", { size: 14 });
    if (focusIcon) focusBtn.replaceChildren(focusIcon);
    else focusBtn.replaceChildren();
    focusBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      onFocus(event);
    });
    header.appendChild(focusBtn);
  }

  group.appendChild(header);

  const sessionsContainer = document.createElement("div");
  sessionsContainer.className = "project-sessions workspace-sessions";

  if (renderSessions) {
    renderSessions(sessionsContainer);
  }

  if (entryOnly) {
    // Tabs mode: the row is an entry action, not a disclosure. Without an
    // aria-expanded flip the folder icon never toggles on click.
    header.setAttribute("role", "button");
    header.tabIndex = 0;
    if (current) header.setAttribute("aria-current", "page");
    // The folder icon reads the project's open tab set: a project with no open
    // tab shows the closed folder, one with tabs the open one. The row still
    // never folds (collapsed is used for the icon only).
    header.classList.toggle("collapsed", sessionCount === 0);
    const enter = () => onToggle?.(true);
    header.addEventListener("click", (event) => {
      if (event.target.closest("button")) return;
      enter();
    });
    header.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      enter();
    });
    sessionsContainer.classList.add("collapsed");
  } else {
    wireDisclosure(header, sessionsContainer, expanded, onToggle);
  }

  group.appendChild(sessionsContainer);

  if (renderFooter) {
    const footer = document.createElement("div");
    footer.className = "workspace-group-footer";
    renderFooter(footer);
    group.appendChild(footer);
  }

  return { group, header, sessionsContainer };
}
