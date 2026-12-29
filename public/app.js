// ABOUTME: Orchestrates Picot's main chat, workspace, file, and ephemeral-chat modules.
// ABOUTME: Keeps feature state in focused modules and wires their lifecycle events.

/**
 * Main App - Ties everything together
 */

import { createChatInterfaceMode } from "./app/chat-interface-mode.js";
import { createClassicControlMirror } from "./app/classic-control-mirror.js";
import { createComposerDraftStore } from "./app/composer-draft-store.js";
import { resolveComposerSessionIdentity } from "./app/composer-session-identity.js";
import { describeHistoryGate, HistoryPageState } from "./app/history-page-state.js";
import {
  connectHost,
  HOST_PARAM,
  showBridgeUnsupportedNotice,
  supportsRemoteTerminal,
  watchCredentialInvalid,
} from "./app/host-connection.js";
import { installHostOriginFetch } from "./app/host-origin.js";
import { createPromptDelivery } from "./app/prompt-delivery.js";
import { readSessionNavigationIndex } from "./app/session-navigation-index.js";
import { createSessionStoppedBanner } from "./app/session-stopped-banner.js";
import { StateManager } from "./app/state.js";
import { initTransport } from "./app/transport.js";
import { createAppUpdater } from "./app/updater.js";
import { setupVoiceInput } from "./app/voice-input.js";
import { WebSocketClient } from "./app/websocket-client.js";
import {
  applyAppearanceToDom,
  defaultWebglRenderer,
  FONT_SIZE_LEVELS,
  loadAppearanceCookie,
  migrateLegacyTerminalPreferences,
  normalizeFontLevel,
  normalizePreviewThemeMode,
  normalizeScrollbackLimit,
  normalizeSmoothScrollDuration,
  normalizeThemeMode,
  saveAppearanceCookie,
  TERMINAL_FONT_SIZE_PX,
  TERMINAL_THEME_MODES,
} from "./appearance-preferences.js";
import { createBackgroundSessionFiles } from "./background-session-files.js";
import { setEditorHighlightTheme } from "./code-editor.js";
import { compactionEndOutcome, createCompactCoordinator } from "./compact-coordinator.js";
import { setupComposerCommandMenu } from "./composer-command-menu.js";
import { setupComposerFit } from "./composer-fit.js";
import { planFollowUpSend, planSteeringSend } from "./composer-follow-up.js";
import { setupComposerImageAttachments } from "./composer-image-attachments.js";
import { setupComposerPasteOffload } from "./composer-paste-offload.js";
import { EphemeralChatView } from "./ephemeral-chat-view.js";
import {
  createFilePreviewFollow,
  isSubagentTool,
  isWriteTool,
  subagentChangedFiles,
  writePathsFromToolCall,
} from "./file-preview-follow.js";
import { FilePreviewPanel } from "./file-preview-panel.js";
import { GitClient } from "./git-client.js";
import { GitPanel } from "./git-panel.js";
import { setupHostSwitcher } from "./host-switcher.js";
import {
  getLanguagePreference,
  initI18n,
  LANGUAGES,
  onLocaleChange,
  setLocale,
  t,
} from "./i18n.js";
import { createIcon, replaceButtonGlyph, setButtonIcon } from "./icons.js";
import { processImageFile, processImagePayload } from "./image-attachments.js";
import { InfoPanel } from "./info-panel.js";
import { setupLanQr } from "./lan-qr.js";
import { createLiveRuntimeSubscriptions } from "./live-runtime-subscriptions.js";
import { previewModels, readCatalogCache, writeCatalogCache } from "./models/catalog-cache.js";
import { getLastModel, setLastModel } from "./models/last-model-store.js";
import { openModelDropdownMenu } from "./models/model-dropdown.js";
import {
  filterModelsByCatalogVisibility,
  isSelectedModel,
  selectModel,
} from "./models/selection.js";
import { setupNotificationWindowEvents } from "./notification-window-events.js";
import { renderPackageInstallFailure } from "./packages/install-status.js";
import {
  createPreferencesClient,
  PREFERENCE_KEYS,
  reconcileRenderPreferences,
  saveUserRenderPreference,
} from "./preferences-client.js";
import {
  normalizeMarkdownThemeId,
  renderMarkdownThemeOptions,
  renderPreviewThemeOptions,
} from "./preview-themes.js";
import { QuickChatDialog } from "./quick-chat-dialog.js";
import { RemoteTerminalAttachment } from "./remote-terminal-attachment.js";
import { resolvePreparedRuntimeTarget } from "./session/in-place-runtime-target.js";
import {
  shouldRefreshSidebarForNewSession,
  shouldShowProvisionalSession,
} from "./session/new-session-refresh.js";
import { getOnboardingState } from "./session/onboarding.js";
import {
  confirmDeferredFileBrowserWorkspace,
  deferFileBrowserWorkspace,
  shouldSuppressFileBrowserLoad,
  shouldSuppressFileBrowserRefresh,
} from "./session/routing.js";
import { anchorHistoryToBottom } from "./session/scroll-anchor.js";
import { createScrollOwner } from "./session/scroll-ownership.js";
import { SessionUiStateStore } from "./session-ui-state.js";
import { setupChatInterfaceModeSelect } from "./settings/chat-interface-mode-select.js";
import { ConfigGateway, consumeConfigResponseFrame } from "./settings/config-gateway.js";
import { createConfigPlaneRouter } from "./settings/config-plane-router.js";
import { createConfigReadiness } from "./settings/config-readiness.js";
import { setupConfigRuntime } from "./settings/config-runtime.js";
import { setupDaemonSection, tauriDaemonTransport } from "./settings/daemon-section.js";
import { setupEnvironmentPage } from "./settings/environment-page.js";
import { setupExtensionsTabShell } from "./settings/extensions-tab-shell.js";
import { createMcpHostOps, setupMcpPage } from "./settings/mcp-page.js";
import { setupModelsPage } from "./settings/models-page.js";
import { createOauthGateway } from "./settings/oauth-gateway.js";
import { setupPackageBrowse } from "./settings/package-browse.js";
import { setupPackageManager } from "./settings/package-manager.js";
import { setupPackageSkillsTab } from "./settings/package-skills-tab.js";
import { setupPiPathToggle } from "./settings/pi-path-toggle.js";
import {
  clearSettingsSaveMessage,
  setSettingsSaveButtonSaving,
  showSettingsSaveError,
  showSettingsSaveSuccess,
} from "./settings/save-status.js";
import { setupSessionManagementPage } from "./settings/session-management-page.js";
import { setupSettingsConfig } from "./settings/settings-config.js";
import { setupSkillsInstallTab } from "./settings/skills-install-tab.js";
import { setupSkillsPage } from "./settings/skills-page.js";
import { setupSkillsTabShell } from "./settings/skills-tab-shell.js";
import { setupSubagentsTab } from "./settings/subagents-tab.js";
import {
  applyShowThinking,
  renderThinkingEffort,
  setupSettingsToggles,
  THINKING_LEVELS,
} from "./settings/toggles.js";
import { setupUsageTabs } from "./settings/usage-tabs.js";
import { SideChatManager } from "./side-chat-manager.js";
import { buildSessionItem } from "./sidebar/build-session-item.js";
import {
  clearFocusParam,
  FOCUS_WORKSPACE_PARAM,
  resolveFocusState,
  withFocusParam,
} from "./sidebar/focus-state.js";
import { SessionSidebar } from "./sidebar/index.js";
import { setupSidebarSearchControl } from "./sidebar/search-control.js";
import { WorkspaceFocusSidebar } from "./sidebar/workspace-focus-sidebar.js";
import {
  createMainSidebarResizer,
  createSidebarResizer,
  workspaceGutterWidth,
} from "./sidebar-resizer.js";
import { createChatEmptyState } from "./tabs/chat-empty-state.js";
import { createOpenSessionDialog, sessionTitle } from "./tabs/open-session-dialog.js";
import {
  createProjectTabCountsPublisher,
  findRowId,
  readStoredProjectDocs,
} from "./tabs/project-tab-counts.js";
import { createOccupancyFor } from "./tabs/runtime-occupancy.js";
import { findOpenTab, projectSessionRow } from "./tabs/session-row-projection.js";
import { RESTORE_NOTICE, restoreNotice } from "./tabs/session-run-restore.js";
import { createSessionTabBar } from "./tabs/session-tab-bar.js";
import { createSessionTabController } from "./tabs/session-tab-controller.js";
import {
  createSessionTabStore,
  localStorageTabBackend,
  preferenceTabBackend,
} from "./tabs/session-tab-store.js";
import { activationReached } from "./tabs/session-tabs.js";
import { createTaskStatus } from "./tabs/task-status.js";
import { createTurnFileOpener } from "./turn-file-opener.js";
import { createSessionInsights } from "./ui/session-insights.js";

// The tabbed interface's single task projection (tab lights, project rows,
// toolbar). Module-level: activation/read bookkeeping below may run before the
// tab shell is assembled.
const taskStatus = createTaskStatus();

import { createSessionTaskAnalysis } from "./task-debugger/session-task-analysis.js";
import { buildTurnsFromEntries } from "./task-debugger/turn-history.js";
import { createTurnTraceRecorder } from "./task-debugger/turn-trace.js";
import { createTaskNotifications } from "./task-notifications.js";
import { TerminalClient } from "./terminal-client.js";
import { loadTerminalFont, TERMINAL_FONT_FAMILY, TERMINAL_FONT_STACK } from "./terminal-font.js";
import { formatTerminalStartError, TerminalPanel } from "./terminal-panel.js";
import { TerminalSearch } from "./terminal-search.js";
import { TerminalStallWatchdog } from "./terminal-stall-watchdog.js";
import { resolveTerminalTheme, TerminalTab } from "./terminal-tab.js";
import { renderThemeGrid } from "./theme-grid.js";
import { applyTheme, getCurrentTheme, themes } from "./themes.js";
import { createHostFileMentionSearch, setupAtFileMention } from "./ui/at-file-mention.js";
import {
  BackgroundQuestionnaireStore,
  BLOCKING_UI_METHODS,
} from "./ui/background-questionnaire-store.js";
import { ChatFind } from "./ui/chat-find.js";
import { guardComposerArrowInsertion } from "./ui/composer-caret-guard.js";
import { createTriggerRouter } from "./ui/composer-triggers.js";
import { repaintContextViz, setupContextViz } from "./ui/context-viz.js";
import { createConversationNav } from "./ui/conversation-nav.js";
import { DialogHandler } from "./ui/dialogs.js";
import { showDomConfirm } from "./ui/dom-confirm.js";
import { createFollowUpQueue } from "./ui/follow-up-queue.js";
import { createHeaderStatusBar } from "./ui/header-status-bar.js";
import { disconnectGateAutoReveal, observeGateAutoReveal } from "./ui/history-gate-auto-reveal.js";
import { initImageLightbox } from "./ui/image-lightbox.js";
import { setupMessagesInsets } from "./ui/layout-insets.js";
import { MessageRenderer } from "./ui/message-renderer.js";
import { findPendingQuestionnaire } from "./ui/pending-questionnaire.js";
import { createPiQueuePark } from "./ui/pi-queue-park.js";
import { summarizeProcessGroup } from "./ui/process-group.js";
import { QuestionnaireCard } from "./ui/questionnaire-card.js";
import { isRpivTodoCommandNotify, RpivTodoMirrorPanel } from "./ui/rpiv-todo-mirror.js";
import { SafetyGuardDialog } from "./ui/safety-guard-dialog.js";
import { scrollElementToVisibleTop } from "./ui/scroll-to-visible-top.js";
import { setupScrollbarAutoHide } from "./ui/scrollbar-auto-hide.js";
import { insertSelectionAtCaret, setupSelectionActions } from "./ui/selection-actions.js";
import { setupSessionSearchDialog } from "./ui/session-search-dialog.js";
import { setupSkillSlashCommand } from "./ui/skill-slash-command.js";
import { SubagentActivityPoller } from "./ui/subagent-activity-poller.js";
import { SubagentAsyncMirrorPanel } from "./ui/subagent-async-mirror.js";
import { createThinkingBlockTracker } from "./ui/thinking-blocks.js";
import { setupThinkingEffortPopover } from "./ui/thinking-effort-popover.js";
import { ToolCardRenderer } from "./ui/tool-card.js";
import { createTurnSection } from "./ui/turn.js";
import { mountTurnFilesCard, renderTurnFilesCard } from "./ui/turn-files-card.js";
import {
  assistantHasText,
  HISTORY_FULL_MOUNT_TURNS,
  HISTORY_REVEAL_BATCH_TURNS,
  resolveTurnDurationMs,
  splitFinalAssistantBlocks,
  summarizeTurnRail,
} from "./ui/turn-model.js";
import { createWidgetMirrorRegistry, runtimeIdForTarget } from "./ui/widget-mirror-registry.js";
import { setupWorkspaceRailAlignment } from "./ui/workspace-rail-alignment.js";
import { WindowCloseCoordinator } from "./window-close-coordinator.js";
import {
  openFolderAsWorkspace,
  startInWindowNewSession,
  startNewProjectChat,
} from "./workspace/actions.js";
import { FileBrowser } from "./workspace/file-browser.js";
import {
  cacheSidebarProjects,
  consumeNavState,
  readCachedSidebarProjects,
} from "./workspace/nav-state-cache.js";
import {
  displayNativePath,
  localPathKey,
  normalizeLocalPath,
  sameLocalPath,
} from "./workspace/path-utils.js";
import {
  createWorkspaceActionsController,
  populateAppLogo as sharedPopulateAppLogo,
} from "./workspace-actions.js";
import {
  registryPinsFromProjects,
  workspaceIdsMatch,
  workspacePathKey,
} from "./workspace-projects.js";

// Initialize locale messages before constructing components that call t().
const savedTheme = getCurrentTheme();
applyTheme(savedTheme);
await initI18n();

const mobileClientMode = new URLSearchParams(window.location.search).get("mobile") === "1";
// Workspace Focus mode orchestration state.
// `currentFocusProject` is the project whose task-workspace sidebar is
// currently rendered; null while the normal sidebar is shown. It is the
// single in-memory mirror of the URL `focusWorkspaceId` param: navigation
// uses it to decide whether to carry focus across a same-workspace runtime route.
let currentFocusProject = null;
// Snapshot of the normal sidebar (scroll/search/expansion) captured on
// focus entry and restored on exit. Null outside an active focus session.
let normalSidebarSnapshot = null;
let currentFocusSidebar = null;
const navigateInWindow = (url, metadata = {}) => {
  let targetUrl;
  try {
    // Validate origin first so a cross-origin target is rejected before any
    // focus-param mutation runs. withFocusParam then keeps focusWorkspaceId
    // only when the target cwd equals the focused project's canonical path;
    // any stale param is stripped, so cross-workspace/unknown navigation
    // clears focus rather than carrying a dangling id onto the next page.
    const parsed = new URL(url, window.location.href);
    const currentUrl = new URL(window.location.href);
    if (
      parsed.protocol !== currentUrl.protocol ||
      parsed.hostname !== currentUrl.hostname ||
      parsed.username ||
      parsed.password
    ) {
      console.error("[navigation] rejected cross-origin target");
      return;
    }
    // A remote-host window never changes origin: the daemon's targetOrigin
    // names a route on its OWN loopback origin — a different machine's port
    // that shares this 127.0.0.1 hostname, so the guard above cannot see it.
    // Keep only the route and rebase it onto this page's origin; the host
    // param below keeps the window on its remote host.
    const hostParam = currentUrl.searchParams.get(HOST_PARAM);
    const route =
      hostParam && parsed.origin !== currentUrl.origin
        ? new URL(parsed.pathname + parsed.search + parsed.hash, currentUrl.href)
        : parsed;
    const requestedFocusId = currentUrl.searchParams.get(FOCUS_WORKSPACE_PARAM);
    // During navigation to a freshly spawned native runtime, the current
    // focus project has not been re-resolved yet on page load. Fall back to
    // focusWorkspaceId from the current URL; withFocusParam re-encodes it onto
    // the target
    // URL only when targetCwd matches that project's path, and strips it
    // otherwise. Once the new page boots and resolveFocusState runs,
    // currentFocusProject is repopulated from the sidebar and this fallback is
    // no longer exercised.
    const focusProject =
      currentFocusProject ||
      (requestedFocusId?.startsWith("workspace:")
        ? { path: requestedFocusId.slice("workspace:".length) }
        : null);
    targetUrl = withFocusParam(metadata.targetCwd, focusProject, route);
    // The host lives on this window's URL, not in the daemon's target origin:
    // dropping it here bounced a remote page back to the local host on every
    // session open.
    if (hostParam) targetUrl.searchParams.set(HOST_PARAM, hostParam);
    if (mobileClientMode) targetUrl.searchParams.set("mobile", "1");
  } catch {
    console.error("[navigation] rejected invalid target");
    return;
  }
  window.location.assign(targetUrl.toString());
};

// ──────────────────────────────────────────────────────────────────────
// Workspace Focus mode orchestration
// ──────────────────────────────────────────────────────────────────────
// Focus replaces the normal sidebar with a task-workbench view of a single
// workspace (back / new task / read-only session list). Its state lives only
// in the URL `focusWorkspaceId` param: it survives a same-workspace runtime route
// (New Task / parallel session) and is dropped on any cross-workspace nav.
// `currentFocusProject` is the in-memory mirror used by navigateInWindow.
function focusSidebarEl() {
  return document.getElementById("sidebar");
}

async function enterFocus(project) {
  if (!project) return;
  // Switching focus directly between two workspaces is rare (the focus button
  // is only shown for the active workspace), but guard against it so the prior
  // snapshot is not silently overwritten by the new workspace's focus view.
  if (currentFocusProject && currentFocusProject.path !== project.path) {
    currentFocusProject = null;
    normalSidebarSnapshot = null;
  }
  if (currentFocusProject?.path === project.path) return;
  // Close any open transient UI from the normal sidebar before snapshotting.
  sidebar.closeContextMenu?.();
  sidebar.quickInfo?.close?.();

  const sessionList = document.getElementById("session-list");
  // Make sure the snapshot reflects real DOM, not a loading skeleton, when
  // focus is entered during boot before the first render completed.
  if (!normalSidebarSnapshot) sidebar.render();
  normalSidebarSnapshot = {
    scrollTop: sessionList.scrollTop,
    searchQuery: sidebar.searchQuery,
    expandedWorkspaces: new Set(sidebar.expandedWorkspaces),
  };

  focusSidebarEl()?.classList.add("focus-mode");
  // Show a "Workspace" label after the logo while focus is active; removed on exit.
  const modeToggle = document.querySelector(".mode-toggle");
  if (modeToggle && !modeToggle.parentElement.querySelector(".sidebar-focus-brand")) {
    const brand = document.createElement("span");
    brand.className = "sidebar-focus-brand";
    brand.textContent = t("workspace.focusTitle");
    modeToggle.after(brand);
  }
  currentFocusProject = project;

  const focusCardInfo = {
    path: project.path,
    count:
      typeof project.sessionCount === "number"
        ? project.sessionCount
        : (project.sessions?.length ?? 0),
    historyCount: typeof project.sessionCount === "number" ? project.sessionCount : null,
  };
  const focusSidebar = new WorkspaceFocusSidebar(sessionList, {
    project,
    cardInfo: focusCardInfo,
    activeSessionFile: sidebar.activeSessionFile,
    unread: sidebar.unread,
    streaming: sidebar.streamingFiles,
    buildSessionItem,
    renameBlockedReason: (filePath) => sidebar.renameBlockedReason(filePath),
    createIcon,
    registerStatusItem: (filePath, item) => {
      const items = sidebar.statusItemsByPath.get(filePath) || new Set();
      items.add(item);
      sidebar.statusItemsByPath.set(filePath, items);
    },
    onBack: () => exitFocus(),
    onNewTask: (p) => {
      handleNewProjectChat(p);
    },
    onSessionSelect: handleSessionSelection,
    rowProjectionFor: (session, project) => classicSessionRowProjection(session, project),
    canCloseSession: sidebar.canCloseSession,
    onCloseSession: sidebar.onCloseSession,
    onContextMenu: (event, item, session) =>
      sidebar.showSessionContextMenu(event, item, session, { project }),
    onRename: (filePath, session, item) => sidebar.renameSession(filePath, session, item),
  });
  currentFocusSidebar = focusSidebar;
  focusSidebar.render();
  sidebar.rebuildStatusIndex();

  // Focus owns a complete session list, even when its normal workspace row was
  // collapsed and therefore had no history loaded yet.
  if (project.source === "registry") {
    await sidebar.ensureWorkspaceSessions(project);
    if (currentFocusProject?.path === project.path) refreshFocusView();
  }

  // Persist focus in the URL so a same-workspace port navigation carries it.
  try {
    const next = withFocusParam(project.path, currentFocusProject, window.location.href);
    if (next.toString() !== window.location.href) {
      history.replaceState(history.state, "", next.toString());
    }
  } catch {
    /* URL mutation is best-effort; focus still works in-memory. */
  }

  // Asynchronously enrich the focus info card with the git repository name.
  if (project.workspaceId) {
    // Registry rows carry DB uuids the DB-blind server cannot resolve;
    // translate to the canonical-path identity it accepts.
    fetchWorkspaceRepository(project.path ? `path:${project.path}` : project.workspaceId).then(
      (repository) => {
        if (!repository || !currentFocusSidebar) return;
        if (currentFocusProject?.path !== project.path) return;
        currentFocusSidebar.setProjectState({
          cardInfo: {
            ...(currentFocusSidebar.cardInfo || {}),
            path: project.path,
            count:
              typeof project.sessionCount === "number"
                ? project.sessionCount
                : (project.sessions?.length ?? 0),
            historyCount: typeof project.sessionCount === "number" ? project.sessionCount : null,
            repository,
          },
        });
        currentFocusSidebar.render();
        sidebar.rebuildStatusIndex();
      },
    );
  }
}

function exitFocus() {
  const snapshot = normalSidebarSnapshot;
  normalSidebarSnapshot = null;
  currentFocusSidebar = null;
  currentFocusProject = null;

  try {
    const cleaned = clearFocusParam(window.location.href);
    if (cleaned.toString() !== window.location.href) {
      history.replaceState(history.state, "", cleaned.toString());
    }
  } catch {
    /* best-effort */
  }

  document.querySelector(".sidebar-focus-brand")?.remove();
  focusSidebarEl()?.classList.remove("focus-mode");
  if (snapshot) {
    sidebar.expandedWorkspaces = snapshot.expandedWorkspaces;
    // Restore the search filter BEFORE render so the rebuilt list reflects it.
    sidebar.searchQuery = snapshot.searchQuery;
  }
  sidebar.render();
  if (snapshot) {
    const sessionList = document.getElementById("session-list");
    if (sessionList) sessionList.scrollTop = snapshot.scrollTop;
    const searchInput = document.getElementById("session-search-input");
    if (searchInput) searchInput.value = snapshot.searchQuery;
  }
}

// Refreshes the live focus view with the latest sidebar data. Called by
// SessionSidebar.render (via the isFocusActive/onFocusRefresh delegation) and
// by resolveAndApplyFocus when focus is already active on the matched
// workspace, so loadSessions()/setActive() updates reach the focus view
// instead of being dropped by the matched-state early return.
function refreshFocusView() {
  if (!currentFocusSidebar || !currentFocusProject) return;
  const project =
    sidebar.projects.find((p) => p?.path === currentFocusProject.path) || currentFocusProject;
  currentFocusSidebar.setProjectState({
    project,
    cardInfo: {
      ...(currentFocusSidebar.cardInfo || {}),
      path: project.path,
      count:
        typeof project.sessionCount === "number"
          ? project.sessionCount
          : (project.sessions?.length ?? 0),
      historyCount: typeof project.sessionCount === "number" ? project.sessionCount : null,
    },
    activeSessionFile: sidebar.activeSessionFile,
    unread: sidebar.unread,
    streaming: sidebar.streamingFiles,
  });
  currentFocusSidebar.render();
  sidebar.rebuildStatusIndex();
}

// Fetches the git repository name for the Focus workspace info card; returns
// null when the workspace is not a
// git repo or the request fails so the card simply omits the repo row.
async function fetchWorkspaceRepository(workspaceId) {
  if (!workspaceId) return null;
  try {
    const data = await transport.workspaceInfo();
    if (data?.isGit === true && data.repository) return data.repository;
    return null;
  } catch {
    return null;
  }
}

// Idempotent focus resolver called at boot and after every session/project
// data update. pending (active session or its project still unknown) never
// touches the UI; matched re-enters focus only when the resolved workspace
// differs from the one already focused; mismatched exits focus if active,
// otherwise just scrubs a residual URL param.
function resolveAndApplyFocus() {
  const requestedId = new URLSearchParams(window.location.search).get(FOCUS_WORKSPACE_PARAM);
  const { state, project } = resolveFocusState({
    requestedId,
    projects: sidebar.projects,
    activeSessionFile: sidebar.activeSessionFile,
    runtimeWorkspaceId: wsClient.getRuntimeTarget()?.workspaceId,
  });
  if (state === "pending") return;
  if (state === "matched") {
    if (currentFocusProject?.path === project.path) {
      refreshFocusView();
      return;
    }
    enterFocus(project);
    return;
  }
  if (currentFocusProject) {
    exitFocus();
    return;
  }
  try {
    const cleaned = clearFocusParam(window.location.href);
    if (cleaned.toString() !== window.location.href) {
      history.replaceState(history.state, "", cleaned.toString());
    }
  } catch {
    /* best-effort */
  }
}

// ──────────────────────────────────────────────────────────────────────
// Instance-swap overlay (landing → workspace only)
// ──────────────────────────────────────────────────────────────────────
// Workspace entries inside this document adopt their runtime in place, so
// app.js never raises the overlay anymore. It survives for the one flow
// that still full-page navigates: landing boots a different module graph,
// so landing's enterWorkspace raises it (landing.js) and THIS page may boot
// into it after that navigation — dismissBootSwapOverlayWhenReady below
// clears it once the socket connects.
function hideSwapOverlay() {
  try {
    sessionStorage.removeItem("pi-studio:swapping-instance");
  } catch {}
  document.body.classList.remove("swapping-instance");
  const overlay = document.getElementById("instance-swap-overlay");
  if (overlay) overlay.setAttribute("data-visible", "false");
}

// If the page booted into the overlay (because we just navigated from
// a previous instance), fade it out as soon as the WebSocket reaches
// the new pi. The post-connect wait avoids a brief flash of empty
// chat UI before the first workspace/session data finishes populating things.
function dismissBootSwapOverlayWhenReady() {
  if (!document.body.classList.contains("swapping-instance")) return;
  const fade = () => {
    requestAnimationFrame(() => {
      const overlay = document.getElementById("instance-swap-overlay");
      if (overlay) overlay.setAttribute("data-visible", "false");
      document.body.classList.remove("swapping-instance");
      try {
        sessionStorage.removeItem("pi-studio:swapping-instance");
      } catch {}
    });
  };
  const alreadyOpen = wsClient.ws && wsClient.ws.readyState === WebSocket.OPEN;
  if (alreadyOpen) {
    fade();
  } else {
    const onConnect = () => {
      wsClient.removeEventListener("connected", onConnect);
      fade();
    };
    wsClient.addEventListener("connected", onConnect);
  }
  setTimeout(() => {
    if (document.body.classList.contains("swapping-instance")) hideSwapOverlay();
  }, 5000);
}

// Initialize components
installHostOriginFetch(window);
// The window's host lives on its URL (`?host=<id>`); the local host resolves
// to today's origin socket, a remote one to its app-owned bridge socket.
const hostConnection = await connectHost({ env: window });
if (hostConnection.blocked) {
  // Mixed versions (plan 2026-11-10 T2): a bridge that cannot issue a window
  // grant is never dialed and never downgraded to Origin-only. The notice is
  // fixed; this module's startup stops here, so no socket and no transport
  // exist to leak an unauthenticated connection.
  showBridgeUnsupportedNotice(window);
  await new Promise(() => {
    /* never resolves: the rest of this entry module must not initialize */
  });
}
const wsClient = new WebSocketClient(hostConnection.wsUrl, hostConnection.clientOptions);
// Remote host: no HTTP data plane (contract 2 / T1 inventory), so the surfaces
// below disable rather than fall back to the local host.
const remoteHost = hostConnection.identity === "bridge";
// §2.5: only an explicit rejection invalidates a stored credential — stop
// retrying it (the host picker owns the visible state).
if (remoteHost) {
  watchCredentialInvalid(wsClient, () => wsClient.disconnect());
}
// Unified control transport: every process/window lifecycle and native op goes
// through HostServer v2 WebSocket. Pi runtime commands use runtime_request;
// host lifecycle uses host_request.
const transport = initTransport({ wsClient, env: window });

// One shared client serves startup reconciliation, user-initiated persistence,
// and the composer draft store; created early because the draft store (C4)
// reads it during session-restore code that can run before late init.
const preferencesClient = createPreferencesClient({ transport });
// Settings data-plane runtime adapter: /picot-config prompts ride the same v2
// runtime_request channel as chat; sendRuntime resolves with Pi's reply data.
const settingsRuntime = {
  request: (command, target, options) => wsClient.sendRuntime(command, target, options),
};
const getSettingsRuntimeTarget = () => wsClient.getRuntimeTarget();
// Startup configuration reads (the skills page activates eagerly) must not
// fire into a runtime that is still spawning. The gate opens with the first
// foreground snapshot of the CURRENT routing triple and re-arms whenever an
// in-page session adoption swaps the triple — readiness tracks the target,
// it never stays open for a runtime that has not proven itself live.
const configReadiness = createConfigReadiness({
  targetKeyOf: () => {
    const target = getSettingsRuntimeTarget();
    if (!target?.workspaceId || !target?.sessionId) return null;
    return [target.workspaceId, target.sessionId, target.instanceId ?? ""].join("\u0000");
  },
});
const configGateway = new ConfigGateway({
  runtime: settingsRuntime,
  getTarget: getSettingsRuntimeTarget,
  waitUntilReady: configReadiness.waitUntilReady,
});
// Background task rows borrow the same runtime adapter: `picot-subagent-activity`
// is an extension command, so this poll costs no model turn and no history write.
const subagentActivityPoller = new SubagentActivityPoller({
  runtime: settingsRuntime,
  getTarget: getSettingsRuntimeTarget,
});
// OAuth login flows share the config transport; their __picotOauth frames
// must be consumed before the config gateway sees them (design §5 M3).
const oauthGateway = createOauthGateway({
  runtime: settingsRuntime,
  getTarget: getSettingsRuntimeTarget,
});
// Settings config plane: models, MCP (global layer), package skills,
// configuration and extension settings ride an on-demand sessionless runtime
// (shared with Landing) instead of borrowing the chat runtime, so they work
// with no session and never disturb a running turn. Project-layer data stays
// marker-gated: only the live session runtime may read it (see the router).
const settingsConfigRuntime = setupConfigRuntime({ transport, wsClient });
const settingsConfigGateway = createConfigPlaneRouter({
  sessionGateway: configGateway,
  // Remote pages cannot spawn the sessionless runtime (native owner only).
  globalGateway: remoteHost ? null : settingsConfigRuntime.configGateway,
  hasSessionTarget: () => {
    const target = getSettingsRuntimeTarget();
    return Boolean(target?.workspaceId && target?.sessionId);
  },
});
const settingsOauthGateway = remoteHost ? oauthGateway : settingsConfigRuntime.oauthGateway;
// Release on Settings close must never stop a runtime another surface is
// using, so the panel holds one lease keyed by its own open state.
let settingsRuntimeLeased = false;
function leaseSettingsRuntime() {
  if (settingsRuntimeLeased) return;
  settingsRuntimeLeased = true;
  settingsConfigRuntime.retain();
}
function releaseSettingsRuntime() {
  if (!settingsRuntimeLeased) return;
  settingsRuntimeLeased = false;
  settingsConfigRuntime.release();
}
// The settings usage tab renders in THIS document (no iframe): the dashboard
// shares the main window's authenticated transport. It is imported
// dynamically AFTER initI18n so the custom-element upgrade (whose shell
// renders t() strings immediately) never runs against empty dictionaries —
// the old iframe loaded its own copy post-init for the same reason.
let settingsQuotaPanel = null;
{
  const { setCostDashboardTransport } = await import("./cost/dashboard.js");
  setCostDashboardTransport(transport);
  // Provider quota (spec 2026-09-22) is its own Settings tab: the gateway
  // lives in this document, so the section mounts here rather than inside the
  // cost dashboard's shadow root.
  const { createProviderQuotaPanel } = await import("./cost/provider-quota-panel.js");
  const { quotaLocaleBundle } = await import("./cost/quota-locale.js");
  settingsQuotaPanel = createProviderQuotaPanel(
    {
      container: () => globalThis.document?.getElementById("settings-provider-quota") ?? null,
      gateway: settingsConfigGateway,
      dataTransport: transport,
    },
    { locale: quotaLocaleBundle() },
  );
  window.addEventListener("localechange", () => settingsQuotaPanel?.render());
  void settingsQuotaPanel.loadReports();
}

// Usage page sub-tabs: the cost dashboard and the provider quota section are
// two views of one Settings page, each lazy-loading on first selection.
// Usage page sub-tabs (cost / provider quota). The switching itself lives in
// its own module so it is unit-testable and independent of this file's size.
setupUsageTabs({
  onSelect: (view) => {
    if (view === "quota") void settingsQuotaPanel?.loadReports();
    else void document.getElementById("settings-cost-dashboard")?.ensureLoaded?.();
  },
});
// Mobile LAN QR: header button + modal over the native pairing controls
// (token minted on open; visibility follows the running host's LAN bind).
setupLanQr({
  transport,
  setButtonIcon,
  replaceButtonGlyph,
  openExternalLink: (url) => void transport.openExternal(url),
});
let mirrorActiveSessionFile = null; // The live session file path from the TUI
// Pi's persisted session id (file-header identity) from the accepted
// mirror snapshot — distinct from the route runtime id. The Info disk
// fallback validates the confirmed file's header against THIS id.
let mirrorActivePiSessionId = null;
// F1 foreground identity: tree/disk operations freeze the routing triple +
// confirmed session file + foreground sequence at dispatch. Adopting a
// different route/instance, or confirming a different file for the same
// route, bumps the sequence — A->B->A therefore cannot resurrect an
// operation frozen for the first A (ids alone would match again).
// Declared before the canonical-route boot below: the startup disk fetch
// captures identity synchronously during module evaluation.
let foregroundSeq = 0;
let lastForegroundTriple = "";
let lastForegroundFile = "";
// Per-session history routing decided by the host (prepare reply / snapshot):
// only targets the host marked "paged" may use the page ops; an old host
// without the capability stays on the legacy path.
const historyModes = new Map();
// Sessions whose legacy disk/Info read came back truncated are upgraded to
// paged for this document's lifetime. The override outranks every later
// legacy prepare/snapshot and is keyed by workspace + session identity +
// confirmed file so another workspace/file with the same id cannot inherit it.
const pagedHistoryOverrides = new Map();
// New-host cold boot defers legacy disk hydration until the snapshot names
// the session's historyMode; one hydration only (adoption handles switches).
let canonicalBootHistoryPending = false;
let diskHistoryLoad = null;
let diskHistory = null;
function normalizeHistoryMode(value) {
  return value === "paged" || value === "legacy" ? value : null;
}
function historyTargetKey(target) {
  if (!target?.workspaceId || !target?.sessionId) return null;
  return `${target.workspaceId}\u0000${target.sessionId}`;
}
function rememberHistoryMode(target, mode) {
  const normalized = normalizeHistoryMode(mode);
  const key = historyTargetKey(target);
  if (!normalized || !key) return;
  historyModes.set(key, normalized);
}
function normalizeSessionIdentityFile(value) {
  return typeof value === "string" && value ? value : null;
}
function pagedHistoryOverrideMatches(record, target, sessionFile, persistentSessionId) {
  if (!record || record.workspaceId !== target.workspaceId) return false;
  const file = normalizeSessionIdentityFile(sessionFile);
  const persistent = normalizeSessionIdentityFile(persistentSessionId);
  if (record.persistentSessionId && persistent && record.persistentSessionId !== persistent) {
    return false;
  }
  // A known file on both sides is the strongest identity: a different file
  // with the same session id is another history, never this override.
  if (record.sessionFile && file) return sameLocalPath(record.sessionFile, file);
  if (record.sessionId === target.sessionId) return true;
  if (record.persistentSessionId && record.persistentSessionId === target.sessionId) return true;
  return Boolean(
    persistent && (record.sessionId === persistent || record.persistentSessionId === persistent),
  );
}
function pagedHistoryOverrideFor(target, sessionFile = null, persistentSessionId = null) {
  if (!target?.workspaceId || !target?.sessionId) return null;
  for (const record of pagedHistoryOverrides.values()) {
    if (pagedHistoryOverrideMatches(record, target, sessionFile, persistentSessionId)) {
      return record;
    }
  }
  return null;
}
function rememberPagedHistoryOverride(target, sessionFile = null, persistentSessionId = null) {
  if (!target?.workspaceId || !target?.sessionId) return false;
  if (pagedHistoryOverrideFor(target, sessionFile, persistentSessionId)) return false;
  const record = {
    workspaceId: target.workspaceId,
    sessionId: target.sessionId,
    sessionFile: normalizeSessionIdentityFile(sessionFile),
    persistentSessionId: normalizeSessionIdentityFile(persistentSessionId),
  };
  pagedHistoryOverrides.set(
    `${record.workspaceId}\u0000${record.sessionId}\u0000${localPathKey(record.sessionFile)}\u0000${record.persistentSessionId || ""}`,
    record,
  );
  return true;
}
function currentForegroundFileContext(target) {
  const current = wsClient.getRuntimeTarget?.();
  if (
    current &&
    target?.workspaceId === current.workspaceId &&
    target?.sessionId === current.sessionId &&
    (!target?.instanceId || !current.instanceId || target.instanceId === current.instanceId)
  ) {
    return {
      sessionFile: normalizeSessionIdentityFile(mirrorActiveSessionFile),
      persistentSessionId: normalizeSessionIdentityFile(mirrorActivePiSessionId),
    };
  }
  return { sessionFile: null, persistentSessionId: null };
}
function historyPagingCapable() {
  return wsClient?.capabilities?.historyPaging === true;
}
function historyModeForTarget(target, sessionFile = undefined, persistentSessionId = undefined) {
  if (!historyPagingCapable()) return "legacy";
  const key = historyTargetKey(target);
  if (!key) return null;
  const fallback = currentForegroundFileContext(target);
  const file =
    sessionFile === undefined ? fallback.sessionFile : normalizeSessionIdentityFile(sessionFile);
  const persistent =
    persistentSessionId === undefined
      ? fallback.persistentSessionId
      : normalizeSessionIdentityFile(persistentSessionId);
  if (pagedHistoryOverrideFor(target, file, persistent)) return "paged";
  return historyModes.get(key) ?? null;
}
function isPagedHistoryTarget(target, sessionFile = undefined, persistentSessionId = undefined) {
  return (
    historyPagingCapable() &&
    historyModeForTarget(target, sessionFile, persistentSessionId) === "paged"
  );
}
function isPagedHistoryForeground() {
  return isPagedHistoryTarget(wsClient?.getRuntimeTarget?.());
}
/** Legacy disk/Info truncation means the full-history path cannot deliver the
 * session: upgrade this foreground session to paged once and reload its latest
 * page. Idempotent; a stale identity or a newer file/session never upgrades. */
function upgradeLegacySessionToPaged(
  target,
  { sessionFile = null, persistentSessionId = null, identity = null } = {},
) {
  if (!historyPagingCapable() || !target?.workspaceId || !target?.sessionId) return false;
  const current = wsClient.getRuntimeTarget();
  if (
    !current ||
    current.workspaceId !== target.workspaceId ||
    current.sessionId !== target.sessionId ||
    (target.instanceId && current.instanceId && target.instanceId !== current.instanceId)
  ) {
    return false;
  }
  if (identity && !isForegroundIdentityCurrent(identity)) return false;
  const currentContext = currentForegroundFileContext(target);
  const file = normalizeSessionIdentityFile(sessionFile) || currentContext.sessionFile || null;
  const persistent =
    normalizeSessionIdentityFile(persistentSessionId) || currentContext.persistentSessionId || null;
  if (pagedHistoryOverrideFor(target, file, persistent)) return false;
  // The host already routed this target to paged via prepare/snapshot; normal
  // routing owns the initial page load (and avoids a duplicate request).
  if (historyModes.get(historyTargetKey(target)) === "paged") return false;
  if (!rememberPagedHistoryOverride(target, file, persistent)) return false;
  diskHistory = null;
  leavePagedHistory();
  void loadPagedHistory(target, file, { retry: 0 });
  if (infoPanel && !infoPanelEl?.classList.contains("hidden")) {
    void refreshInfoTree();
  }
  return true;
}
// Session file whose transcript is currently painted (null on Welcome).
// Edit/Fork buttons living in a stale transcript must not dispatch.
let renderedTranscriptFile = null;
// An accepted tree navigation leaves the file's last-message tip pointing
// at the abandoned branch until a new message lands on the live leaf.
// While this marker names the foreground identity, disk reads neither
// paint nor arbitrate over pi's live leaf.
let liveNavStaleDisk = null; // { key: string, seq: number }
let treeNavSeq = 0;
// Canonical workspace pages obtain host-derived runtime identity before opening
// Canonical workspace pages obtain host-derived runtime identity before opening
// the socket. Browser URL state never supplies instance or owner identity.
if (wsClient.canonicalRoute) {
  // A canonical route normally carries a desktop capability, but a deep link
  // opened in a plain browser tab — or a session whose runtime is not running —
  // has none: the host answers `/v2/bootstrap` with 401/404 and the page must
  // still render (from disk history) instead of failing module evaluation and
  // leaving a blank tab (PM finding C10①).
  try {
    const bootTarget = await wsClient.loadCanonicalTarget();
    // Stash the bootstrap generation for the async IIFE below: gitClient is
    // declared later in this module, so it cannot be referenced here.
    if (typeof bootTarget?.workspaceGeneration === "number") {
      globalThis.__picotBootWorkspaceGeneration = bootTarget.workspaceGeneration;
    }
  } catch (error) {
    console.warn("[App] no runtime for this deep link; rendering without one:", error);
  }
  // Upstream initial load: fetch the disk history in parallel with the
  // runtime — the file read does not wait for Pi to start.
  const canonicalTarget = wsClient.getRuntimeTarget();
  if (canonicalTarget?.workspaceId && canonicalTarget?.sessionId) {
    // Old hosts (no historyPaging capability) keep the original parallel disk
    // hydration. New hosts publish the per-session historyMode first: legacy
    // sessions then hydrate from disk and paged ones load pages on snapshot.
    const startCanonicalBootHistory = () => {
      if (!historyPagingCapable()) void maybeFetchLegacyDiskHistory(canonicalTarget);
      else canonicalBootHistoryPending = true;
    };
    if (wsClient.authenticated) startCanonicalBootHistory();
    else wsClient.addEventListener("hostCapabilities", startCanonicalBootHistory, { once: true });

    // Workspace-scoped panels (file tree, git status) previously waited for
    // the runtime snapshot's mirror_sync to supply the workspace file path.
    // On a remote host the snapshot may race with (or never reach) the
    // sidebar's async workspace-list load, leaving both panels empty. Resolve
    // the path directly from workspace.list — the same data op the sidebar
    // uses — and initialize the panels without depending on the runtime
    // event chain.
    void (async () => {
      try {
        const list = await transport._control("workspace.list", {});
        // Now past the first await — the module has finished loading, so
        // gitClient (declared at the GitClient construction site) is no
        // longer in the temporal dead zone. The desktop flow learns the
        // workspace generation from the owner_bootstrap event; a remote/bridge
        // connection never receives that event, so set it from the bootstrap
        // target here to unlock the git command gate.
        const bootGeneration = globalThis.__picotBootWorkspaceGeneration;
        if (typeof bootGeneration === "number") {
          gitClient.setWorkspaceGeneration(bootGeneration);
          delete globalThis.__picotBootWorkspaceGeneration;
        }
        const match = (list?.workspaces || []).find(
          (w) => w.workspaceId === canonicalTarget.workspaceId,
        );
        const workspacePath = match?.canonicalPath || "";
        if (!workspacePath) return;
        foregroundWorkspacePath = workspacePath;
        updateWorkspaceIndicator(workspacePath);
        if (workspacePath !== fileBrowserWorkspacePath) {
          await refreshFileBrowserForWorkspace(workspacePath, { force: true });
        }
        void gitPanel.refresh();
      } catch {
        // The sidebar's own workspace.list load (already in flight) will
        // populate the panels through its own path if this probe loses.
      }
    })();
  }
}
// `?mobile=1` is a browser client even if it reaches the desktop broker, so it
// must not use native workspace/window controls.
const nativeAvailable = () => !mobileClientMode && transport.capabilities.native;
const canUseSessionControl = () => transport.capabilities.native;
const state = new StateManager();
const messagesElement = document.getElementById("messages");
// sessionTreeActions: the main chat is the only persisted-session surface;
// its Fork/Edit buttons dispatch to app.js's transport handlers below.
// Scroll ownership (spec P3): one owner for the messages viewport, shared by
// both renderers so a user reading history is never fought by auto-follow.
const messagesScrollOwner = createScrollOwner({ container: messagesElement });
// Turn rendering is opted in via TURNS_RENDERING (see the live-turn block);
// the renderer itself stays surface-agnostic.
const messageRenderer = new MessageRenderer(messagesElement, {
  sessionTreeActions: true,
  showThinkingStepCount: true,
  scrollOwner: messagesScrollOwner,
});
const toolCardRenderer = new ToolCardRenderer(messagesElement, {
  enableFileRefs: true,
  scrollOwner: messagesScrollOwner,
});

// The scroll-to-bottom control re-arms following explicitly (rule 5). This
// button previously had no handler at all — the badge showed but did nothing.
const scrollBottomBtn = document.getElementById("scroll-bottom-btn");
scrollBottomBtn?.addEventListener("click", () => {
  // A located older paged window has dropped the newest tail: the arrow
  // restores the latest page (including any new messages) and lands at the
  // bottom. The latest window keeps the normal scroll-to-bottom behavior.
  if (pageHistoryActiveForForeground() && pageHistory.atLatest === false) {
    void returnToPagedLatest();
    return;
  }
  messagesScrollOwner.followBottom();
  scrollBottomBtn.classList.add("hidden");
  scrollBottomBadge.classList.add("hidden");
});
initImageLightbox(messagesElement);
const dialogHandler = new DialogHandler({
  container: document.getElementById("dialog-container"),
  notificationContainer: document.getElementById("messages"),
  send: sendRuntimeMessage,
});
// Rich bash-approval card (datarx-safety-guard-pi): first-shot interception
// before the generic dialog — long approval prompts must scroll, not stretch.
const safetyGuardDialog = new SafetyGuardDialog({
  container: document.getElementById("dialog-container"),
  // The approval belongs to the turn whose bash call triggered it: render it in
  // that turn's inline card slot so it scrolls with the conversation. With no
  // live turn to host it (replayed background request, transcript re-render,
  // abort) the card falls back to the modal container.
  resolveHost: () => activeTurn?.card?.host ?? null,
  send: sendRuntimeMessage,
});
const questionnaireCard = new QuestionnaireCard({
  // The question belongs to the live turn whose ask_user_question call
  // opened it: render in that turn's inline card slot (unified blocker slot,
  // same host as the safety-guard approval). Rebuilt cards (parked restore,
  // replayed request, transcript re-render) have no live turn; they anchor
  // at the transcript tail instead — never a modal popup.
  container: document.getElementById("dialog-container"),
  resolveHost: () => activeTurn?.card?.host ?? null,
  resolveFallbackHost: () => mountQuestionnaireStreamSlot(),
  send: sendRuntimeMessage,
  wsClient,
  confirmAbandon: ({ title, message }) => dialogHandler.showLocalConfirm({ title, message }),
  // A walker frame lost in transit would strand the agent forever (submit
  // drains nothing, pi never times out). One idempotent re-subscribe makes
  // the host replay its pending — i.e. still unanswered — dialogs.
  resubscribe: () => wsClient.requestPendingDialogReplay(),
});

// Stable inline slot for rebuilt questionnaires, re-appended to the transcript
// tail on every mount so the card scrolls with the conversation instead of
// popping a modal. `appendChild` on an already-attached node just moves it to
// the end, which is exactly the anchoring we want after new stream content.
const questionnaireStreamSlot = document.createElement("div");
questionnaireStreamSlot.className = "questionnaire-stream-slot hidden";
questionnaireStreamSlot.id = "questionnaire-stream-slot";
function mountQuestionnaireStreamSlot() {
  messagesElement.appendChild(questionnaireStreamSlot);
  return questionnaireStreamSlot;
}
// Backgrounded runtimes wait forever on extension_ui_response; park their
// questionnaire state here so the wait stays answerable after the user returns.
const backgroundQuestionnaires = new BackgroundQuestionnaireStore();
// Log-derived unanswered ask_user_question per session file: the durable
// counterpart to the park, so an arriving blocking request can rebuild the
// card even after a reload or a cross-workspace return. Recomputed by every
// transcript render (a tool result removes it) and read only for its own
// session.
const pendingQuestionsBySession = new Map();

function clearConversationRenderers() {
  teardownHistoryGate();
  // P5.1: the registry is session-scoped state; a view reset drops it so the
  // rail never lists another session's turns. Refresh immediately or the
  // rail keeps rendering the cleared registry's stale ticks until the next
  // registration happens to fire.
  turnRegistry.clear();
  turnAnchors.clear();
  convNav?.refresh();
  // P1.3: a session switch clears the pending optimistic bubble reference and
  // settles any still-open turn — a stale bubble can never cross sessions.
  closeLiveTurn();
  pendingUserEl = null;
  pendingUserKey = null;
  pendingPromptPreview = "";
  messageRenderer.clear();
  toolCardRenderer.clear();
}

// Session sidebar
const sidebar = new SessionSidebar(
  document.getElementById("session-list"),
  handleSessionSelection,
  handleNewProjectChat,
  {
    // Registry data source + workspace.* controls ride the broker transport.
    transport,
    onOpenProject: (project) => {
      if (!project?.path) return handleOpenFolder();
      return transport.openInApp(project.path);
    },
    onRegisterWorkspace: (targetCwd, workspace) => handleRegisteredWorkspace(targetCwd, workspace),
    // Focus mode is disabled for feedback (2026-09): entry button hidden by
    // omitting onWorkspaceFocus — _workspaceFocusEnabled() then yields false.
    // Focus machinery (enterFocus/WorkspaceFocusSidebar/URL param) stays.
    // To re-enable, restore: onWorkspaceFocus: (project) => enterFocus(project),
    // A project closed from this or another window: this window leaves it for
    // landing instead of keeping a project the host no longer lists.
    onProjectClosed: (workspace) => {
      void leaveClosedTabsProject(workspace);
    },
    isCurrentWorkspace: (project) => {
      const id = wsClient.workspaceId;
      if (project?.registryId && id && !/^(workspace|history|path):/.test(id)) {
        return workspaceIdsMatch(project, id);
      }
      const key = workspacePathKey(project?.path);
      return Boolean(key) && key === workspacePathKey(getCurrentWorkspacePath());
    },
    onSessionNotice: (message) => {
      if (typeof messageRenderer?.renderSystemMessage === "function") {
        messageRenderer.renderSystemMessage(message);
      } else {
        console.warn("[Sidebar] session notice:", message);
      }
    },
    // Tabbed interface: entering a project restores its tab set in place.
    onTabProjectEnter: (workspace) => void enterTabsProject(workspace),
    // Tabbed interface: the project row's menu carries the tab bar's two
    // entries for that row's project. Both enter the project first (the same
    // serialized switch a row click uses) and run nothing if the switch is
    // refused, so an action never lands on the project the window is leaving.
    onOpenProjectSession: (workspace) => void sessionTabsUi?.openProjectSession?.(workspace),
    onNewProjectSession: (workspace) => void sessionTabsUi?.newProjectSession?.(workspace),
    isFocusActive: () => currentFocusProject !== null,
    getFocusWorkspacePath: () => currentFocusProject?.path || null,
    onFocusRefresh: () => refreshFocusView(),
  },
);

// ── Super Agent wiring ──────────────────────────────────────────────────────
// Compatibility surface for Super Agent add-on Web Components.
window.__saNav = {
  get transport() {
    return transport;
  },
  navigateInWindow,
  startInWindowNewSession,
};

// ── Settings and dialogs ───────────────────────────────────────────────────

// UI elements
const messageInput = document.getElementById("message-input");
const chatForm = document.getElementById("chat-form");
// §8: a classic window has no tab controller, so the mirror of a session
// another window took over is this window's own state, keyed by session id.
// `classicTakeBackSessionId` is the take-back's own broadcast in flight.
let classicTakeBackSessionId = null;
const classicControlMirror = createClassicControlMirror({
  chatEl: messagesElement,
  formEl: chatForm,
  onTakeBack: () => takeBackClassicControl(),
});
const sessionUiState = new SessionUiStateStore({
  profileClient: {
    load: () => transport.loadSessionUiProfile(wsClient.sessionId),
    save: (profile) => transport.saveSessionUiProfile(wsClient.sessionId, profile),
  },
});
let activeUiSessionFile = null;
// One-shot gate-reveal seed consumed by the next renderSessionHistory.
const pendingRevealRestore = null;
// Monotonic counter bumped whenever restoreSessionUiState binds a different
// session. applySessionUiProfile captures it before each await and bails when
// the token changes, so a profile restore that resumes after the user has
// switched sessions cannot clobber the new session's model/thinking display.
let uiSessionGeneration = 0;
const sendBtn = document.getElementById("send-btn");
setButtonIcon(sendBtn, "send", { size: 16 });
const abortBtn = document.getElementById("abort-btn");
setButtonIcon(abortBtn, "square", { size: 16, filled: true });
// Connection is TEXT ONLY (spec §2.2.4): no status dot to paint.
const statusIndicator = null;
const statusText = document.getElementById("status-text");
const skillSlashMenu = document.getElementById("skill-slash-menu");
const atFileMentionMenu = document.getElementById("at-file-mention-menu");

const skillSlashPicker = setupSkillSlashCommand({
  input: messageInput,
  container: skillSlashMenu,
  loadSkills: async () => {
    const response = await rpcCommand({ type: "list_slash_commands" }, null, true);
    if (!response?.success) {
      throw new Error(response?.error || "Failed to load slash commands");
    }
    return response.data?.commands || [];
  },
});

// @-file mention completion runs router-driven on the main composer: the
// trigger router owns the only keydown listener (wired before the main
// Enter-to-send listener) so at most one picker can consume any key.
const atFileMentionPicker = setupAtFileMention({
  input: messageInput,
  container: atFileMentionMenu,
  getWorkspaceRoot: () => getCurrentWorkspacePath(),
  searchFiles: createHostFileMentionSearch(() => transport),
  router: true,
});
createTriggerRouter({
  input: messageInput,
  pickers: [
    { kind: "slash", ...skillSlashPicker },
    { kind: "mention", ...atFileMentionPicker },
  ],
});

const addProjectBtn = document.getElementById("add-project-btn");
if (addProjectBtn) {
  setButtonIcon(addProjectBtn, "folder-plus", { size: 16 });
  addProjectBtn.addEventListener("click", () => {
    if (workspaceLaunchInProgress) return;
    setWorkspaceLaunchInProgress(true);
    void sidebar.addProjectViaPicker().finally(() => setWorkspaceLaunchInProgress(false));
  });
}
const sidebarEl = document.getElementById("sidebar");
const sidebarToggle = document.getElementById("sidebar-toggle");
setButtonIcon(sidebarToggle, "menu", { size: 16 });
const sidebarOverlay = document.getElementById("sidebar-overlay");

const refreshSessionsBtn = document.getElementById("refresh-sessions-btn");
const sessionSearchInput = document.getElementById("session-search-input");
const sessionSearchClearBtn = document.getElementById("session-search-clear");
const sessionSearchOverlay = document.getElementById("session-search-overlay");
const sessionSearchDialog = document.getElementById("session-search-dialog");
const sessionSearchDialogInput = document.getElementById("session-search-dialog-input");
const sessionSearchResults = document.getElementById("session-search-results");
setButtonIcon(sessionSearchClearBtn, "x", { size: 12 });
const typingIndicator = document.getElementById("typing-indicator");

const sessionUsageEl = document.getElementById("session-usage");
const tokenUsageEl = document.getElementById("token-usage");
const contextDonutArc = document.getElementById("context-donut-arc");
const contextDonutLabel = document.getElementById("context-donut-label");
// Donut arc length for r=9 (matches the static SVG in index.html).
const CONTEXT_DONUT_CIRCUMFERENCE = 2 * Math.PI * 9;
setButtonIcon(refreshSessionsBtn, "refresh-cw", { size: 16 });
setButtonIcon(document.getElementById("quick-chat-btn"), "message-circle", { size: 16 });
const scrollBottomBadge = document.getElementById("scroll-bottom-badge");
// One arrow, on the button itself: the badge is a plain "New" label.
const scrollBottomIcon = document.querySelector("#scroll-bottom-btn .scroll-bottom-icon");
const scrollBottomIconNode = createIcon("arrow-down", { size: 16 });
if (scrollBottomIcon && scrollBottomIconNode)
  scrollBottomIcon.replaceChildren(scrollBottomIconNode);
const convNavEl = document.getElementById("conv-nav");
const convNavTrack = document.getElementById("conv-nav-track");

const convNavTooltip = document.getElementById("conv-nav-tooltip");
const convNavTooltipQ = document.getElementById("conv-nav-tooltip-q");
const convNavTooltipA = document.getElementById("conv-nav-tooltip-a");
const convNavTooltipSep = document.getElementById("conv-nav-tooltip-sep");
const messagesContainer = document.getElementById("messages");

// Reparent the nav tooltip to <body> so it escapes the main panel's stacking
// context — otherwise the side-chat and file-browser panels render above it.
if (convNavTooltip.parentElement && convNavTooltip.parentElement !== document.body) {
  document.body.appendChild(convNavTooltip);
}
const mainContainer = document.querySelector(".main");
const headerEl = document.querySelector(".header");
// In-conversation find (Cmd/Ctrl+F). The module owns the bar, the shortcut and
// the match Ranges; it no-ops on engines without the CSS Custom Highlight API.
const chatFind = new ChatFind({ host: mainContainer, scope: messagesElement });
chatFind.mount();
const inputAreaEl = document.querySelector(".input-area");
const settingsDragRegion = document.getElementById("settings-drag-region");

function startWindowDrag(e) {
  if (e.button !== 0) return;
  // The workspace-path and git-branch header pills open sidebar tabs on click.
  // They are divs, so startDragging on their mousedown would swallow the
  // click on Windows WebView2 before the click handler ever runs.
  if (
    e.target.closest(
      "button, a, input, select, textarea, [role=button], .workspace-indicator, .git-branch-indicator",
    )
  )
    return;
  window.__TAURI__?.window?.getCurrentWindow().startDragging();
}

headerEl?.addEventListener("mousedown", startWindowDrag);
settingsDragRegion?.addEventListener("mousedown", startWindowDrag);

setupMessagesInsets({
  main: mainContainer,
  messages: messagesContainer,
  header: headerEl,
  inputArea: inputAreaEl,
});

setupWorkspaceRailAlignment({
  appLayout: document.querySelector(".app-layout"),
  header: headerEl,
  target: mainContainer,
});

// Pane scrollbars draw their thumb only while scrolling (transcript, file
// list, git panel); the capture listener covers panels built after this runs.
setupScrollbarAutoHide();

// Ambient extension widgets are mirrored into panels owned by their Pi runtime.
const widgetMirrorRegistry = createWidgetMirrorRegistry({ container: inputAreaEl });
const backgroundSessionFiles = createBackgroundSessionFiles();
const liveRuntimeSubscriptions = createLiveRuntimeSubscriptions({
  transport,
  wsClient,
  sidebar,
  backgroundSessionFiles,
});
// Runtime spawns reach this page as owner events (same window owns every
// runtime it navigates to); each one may need a fresh subscription.
wsClient.addEventListener("runtimeStarted", (event) => {
  void liveRuntimeSubscriptions.refresh().then(() => {
    sessionTabsUi?.render();
    // A spawn is a new process, so its queue is empty by construction: a park
    // left behind by the runtime it replaced (or by a stop this page missed)
    // must not repaint. The refreshed instance summaries resolve the session
    // file the park is keyed by.
    const sessionFile = backgroundSessionFiles.resolve(event.detail);
    piQueuePark.forget(sessionFile);
    // The null stop key belongs to the foreground runtime alone: a background
    // runtimeStarted with an unresolved file must never clear (or set) it.
    const current = wsClient.getRuntimeTarget();
    const ownsForeground =
      Boolean(current) &&
      event.detail?.workspaceId === current.workspaceId &&
      event.detail?.sessionId === current.sessionId &&
      (!event.detail?.instanceId ||
        !current.instanceId ||
        event.detail.instanceId === current.instanceId);
    if (ownsForeground) sessionStoppedBanner.clear(sessionFile || null);
    else if (sessionFile) sessionStoppedBanner.clear(sessionFile);
    if (sessionFile && sameLocalPath(sessionFile, activeUiSessionFile)) {
      renderPiQueue(null);
      sessionStoppedBanner.sync(activeUiSessionFile);
      updateUI();
    }
  });
});
widgetMirrorRegistry.registerRenderer({
  widgetKey: "rpiv-todos",
  toolNames: ["todo"],
  matchesNotify: (message) => {
    const text = String(message ?? "");
    return isRpivTodoCommandNotify(text);
  },
  replay: (panel, messages) => panel.hydrateFromMessages(messages),
  createPanel: ({ container, widgetPlacement }) =>
    new RpivTodoMirrorPanel({ container, widgetPlacement, onClear: requestTodoClear }),
});

// pi-subagents background runs arrive as `subagent-async` snapshots; the panel
// owns its own state, so no replay and no notify suppression are wired.
widgetMirrorRegistry.registerRenderer({
  widgetKey: "subagent-async",
  toolNames: [],
  createPanel: ({ container, widgetPlacement }) => {
    const panel = new SubagentAsyncMirrorPanel({ container, widgetPlacement });
    subagentActivityPoller.attach(panel);
    return panel;
  },
});

async function requestTodoClear() {
  const confirmed = await dialogHandler.showLocalConfirm({
    title: t("todoMirror.clearConfirmTitle"),
    message: t("todoMirror.clearConfirmBody"),
  });
  if (!confirmed) return;
  const command = {
    type: "prompt",
    message: t("todoMirror.clearPrompt"),
  };
  if (state?.isStreaming) command.streamingBehavior = "followUp";
  wsClient.send(command);
}

// State tracking
let currentStreamingElement = null;
// When the live assistant element was created; the footer shows the
// elapsed time at finalize (pi's events carry no duration of their own).
let currentStreamingStartedAt = null;
let currentStreamingText = "";
// True while pi's auto-retry is re-hitting the same model after a transient
// error (429/overload/5xx). During this window the session stays bound to the
// failing model, so switching models won't take effect until the stuck run is
// aborted. Tracked from `auto_retry_start` / `auto_retry_end` events.
let isAutoRetrying = false;
// True when the most recent assistant turn ended with stopReason "error"
// (e.g. a rate-limit 429). Cleared once a fresh run starts or succeeds.
let lastTurnErrored = false;
// Per-session-file twin of `lastTurnErrored`, for background runtimes: a run
// whose last assistant message errored. It is only *consulted* at the
// authoritative settle, so an automatic retry never reads as "finished". A
// user abort clears it — an interrupt is not a failure. Dr. Lin 2026-11-30.
const runErroredFiles = new Set();
let lastInputTokens = 0;
let contextWindowSize = 0; // fetched from model info
const originalTitle = document.title;
let hasFocus = true;
let unreadCount = 0;
let isScrolledUp = false;
let lastSentMessage = null; // Track to avoid duplicate rendering in mirror mode
let lastUsage = null; // Full usage object for context visualiser
let contextVizController = null;
let sessionInsights = null;
const compactCoordinator = createCompactCoordinator({
  // An RPC acknowledgement only confirms dispatch. Keep status ownership with
  // the lifecycle coordinator rather than briefly reporting it as completed.
  send: () => wsClient.send({ type: "compact" }),
  onState: () => syncCompactControls(),
});
let viewingActiveSession = true; // Whether we're viewing the live session or a historical one
// The exact session whose transcript this window has actually PAINTED, with the
// result version it was painted at and the daemon that published it. A view
// confirmation names THIS version: a selected-but-loading (or failed) session
// presented nothing, and a newer result nobody has painted is not "viewed"
// (spec §2.2.1 "查看" 的定义).
// The session this window has SUCCESSFULLY activated (spec §2.2.5): the host
// confirmed the binding, this window adopted the route, and the current runtime
// target still is that session. Switching to a session is reading it; its later
// results are read too. No focus, scroll, node or content proof is involved.
let activatedSession = null;
let isMirrorMode = false; // Set when mirror_sync received
let workspaceLaunchInProgress = false;
// True while an in-place session launch (Cmd+T, sidebar new chat, workspace
// registration, Open Folder) is awaiting its spawned runtime. The composer
// must refuse input so a prompt cannot race the adoption into the outgoing
// runtime; no full-screen swap overlay — the page is not going anywhere.
let sessionLaunchBusy = false;
// When true, the next foreground message lifecycle events should reload the
// sidebar until the newly persisted session file appears in the list.
let pendingNewSessionRefresh = false;
let pendingNewSessionPreviousFile = null;
let newSessionRefreshPromise = null;
// A cross-workspace session switch changes host runtime scope asynchronously.
// Keep requested root until post-switch mirror snapshot confirms new session;
// loading earlier could read path against stale workspace and return 403.
let pendingFileBrowserWorkspace = null;
let sessionsLoaded = false;
// Serializes handleSessionSelect: the function is a long async sequence that
// mutates shared routing state (mirrorActiveSessionFile, viewingActiveSession).
// Two overlapping invocations (fast double-click on different sessions) would
// interleave their awaits and corrupt that state, so a second call queues behind the first.
let sessionSelectChain = Promise.resolve();
let deferredMirrorSync = null;
// A selection may render its saved JSONL before its pi process has completed a
// switch. Ignore the old process's same-port snapshot until it confirms the
// selected session, otherwise it clobbers the restored history (and its
// multi-turn navigator) with stale entries.
let pendingMirrorSessionFile = null;
// A fork's composer prefill, deferred until the post-fork mirror_sync has
// rebound activeUiSessionFile to the forked session file. Applying it right
// after the fork ack would be wiped by that snapshot's restoreSessionUiState
// (the new file's saved draft is empty), and persisting then would write the
// text into the pre-fork session's draft. previousSessionFile guards against
// consuming the prefill on an unrelated same-session snapshot.
let pendingPostSyncComposer = null;
// Set when a live Info-tree append failed (no cache / unknown parent /
// recalibration due); agent_end then falls back to a full get_session_tree
// sync instead of one per turn unconditionally.
// Sequence token for in-flight tree refreshes: stale responses are dropped
// (upstream's infoTreeSeq pattern).
let infoTreeSeq = 0;
// Sessions whose tree once exceeded a frame limit: refreshes skip the
// runtime get_entries attempt (a timeout-sized wait per refresh) and go
// straight to the budget-windowed disk source (Dr. Lin 2026-12-07).
const oversizedTreeSessions = new Set();
// What counts as frame-limit evidence: an explicit frame/payload rejection,
// or a FULL timeout — the observed shape of pi dropping an oversized reply
// (the frame never arrives, the request only ends via the timer). Quick RPC
// failures (spawn raced, transient unavailability) are NOT evidence and
// must keep retrying the live source (架构狮 2026-12-07).
const isTreeFrameLimitError = (text) =>
  /frame exceeded|payload|too large|protocol limit/i.test(text) || /timed out/i.test(text);
// Session identity the displayed Info tree belongs to (runtime session +
// session file). A refresh for a different identity clears the previous
// session's tree instead of showing it under the loading notice.
let infoTreeSessionKey = null;

function foregroundTripleOf(id) {
  return id
    ? `${id.workspaceId}\n${id.sessionId}\n${id.instanceId || ""}`
    : foregroundTripleKey(wsClient.getRuntimeTarget());
}
function foregroundTripleKey(target) {
  if (!target) return "";
  return `${target.workspaceId}\n${target.sessionId}\n${target.instanceId || ""}`;
}
function captureForegroundIdentity() {
  const t = wsClient.getRuntimeTarget();
  return {
    workspaceId: t?.workspaceId || "",
    sessionId: t?.sessionId || "",
    instanceId: t?.instanceId || "",
    sessionFile: mirrorActiveSessionFile || "",
    renderedFile: renderedTranscriptFile,
    seq: foregroundSeq,
    navSeq: treeNavSeq,
  };
}
function isForegroundIdentityCurrent(id) {
  if (!id || id.seq !== foregroundSeq) return false;
  const t = wsClient.getRuntimeTarget();
  if (!t) return false;
  if (
    t.workspaceId !== id.workspaceId ||
    t.sessionId !== id.sessionId ||
    (t.instanceId || "") !== id.instanceId
  ) {
    return false;
  }
  // A file unknown at dispatch may be confirmed later for the same route
  // (cold start); a known file must still be the foreground file.
  if (id.sessionFile && !sameLocalPath(mirrorActiveSessionFile, id.sessionFile)) return false;
  return true;
}
function noteForegroundAdoption({ allowForkPrefill = false } = {}) {
  const triple = foregroundTripleKey(wsClient.getRuntimeTarget());
  const file = mirrorActiveSessionFile || "";
  const changed =
    (lastForegroundTriple && triple && triple !== lastForegroundTriple) ||
    (lastForegroundFile && file && !sameLocalPath(file, lastForegroundFile));
  if (changed) {
    foregroundSeq += 1;
    clearNavigationIndex();
    liveNavStaleDisk = null;
    if (pendingPostSyncComposer && !allowForkPrefill) {
      pendingPostSyncComposer.invalidated = true;
    }
  }
  if (triple) lastForegroundTriple = triple;
  if (file) lastForegroundFile = file;
}
function markLiveNavStaleDisk(id) {
  treeNavSeq += 1;
  liveNavStaleDisk = {
    key: `${foregroundTripleOf(id)}\n${localPathKey(id.sessionFile || mirrorActiveSessionFile)}`,
    seq: treeNavSeq,
  };
}
function isLiveNavStaleDiskActiveFor(id) {
  if (!liveNavStaleDisk) return false;
  const file = localPathKey(id?.sessionFile || mirrorActiveSessionFile);
  return liveNavStaleDisk.key === `${foregroundTripleOf(id)}\n${file}`;
}
let lastRenderedWelcomeWorkspacePath = null;
let foregroundWorkspacePath = "";
function logSessionRoute(label, details = {}) {
  console.debug(`[Session route] ${label}`, {
    activeSessionFile: sidebar?.activeSessionFile || null,
    mirrorActiveSessionFile,
    viewingActiveSession,
    isStreaming: state?.isStreaming,
    wsSessionId: wsClient?.sessionId || null,
    ...details,
  });
}
const workspaceIndicatorEl = document.createElement("div");
workspaceIndicatorEl.id = "workspace-indicator";
workspaceIndicatorEl.className = "pill workspace-indicator hidden";
workspaceIndicatorEl.title = "";
document
  .querySelector(".header-right")
  ?.insertBefore(workspaceIndicatorEl, document.querySelector("#context-viz"));

const gitBranchEl = document.createElement("div");
gitBranchEl.id = "git-branch-indicator";
gitBranchEl.className = "pill git-branch-indicator hidden";
gitBranchEl.title = t("git.currentBranch");
const gitBranchIcon = createIcon("git-info", { size: 14 });
if (gitBranchIcon) gitBranchEl.append(gitBranchIcon);
const gitBranchLabel = document.createElement("span");
gitBranchEl.append(gitBranchLabel);
document
  .querySelector(".header-right")
  ?.insertBefore(gitBranchEl, document.querySelector("#context-viz"));

function updateGitBranchIndicator(branch = "") {
  const name = typeof branch === "string" ? branch.trim() : "";
  if (!name || fileSidebarGitTab.classList.contains("hidden")) {
    gitBranchEl.classList.add("hidden");
    gitBranchLabel.textContent = "";
    return;
  }
  gitBranchEl.classList.remove("hidden");
  gitBranchLabel.textContent = name;
  gitBranchEl.title = t("git.branchName", { name });
}

function refreshGitBranch() {
  updateGitBranchIndicator(gitPanel.snapshot?.branch || "");
}

function updateWorkspaceIndicator(path = "") {
  const normalizedPath = typeof path === "string" ? displayNativePath(path.trim()) : "";
  if (!normalizedPath) {
    workspaceIndicatorEl.classList.add("hidden");
    workspaceIndicatorEl.textContent = "";
    workspaceIndicatorEl.title = "";
    if (typeof refreshHeaderOpenAppButton === "function") refreshHeaderOpenAppButton();
    return;
  }
  workspaceIndicatorEl.classList.remove("hidden");
  workspaceIndicatorEl.textContent = normalizedPath;
  workspaceIndicatorEl.title = normalizedPath;
  if (typeof refreshHeaderOpenAppButton === "function") refreshHeaderOpenAppButton();
}

function getCurrentWorkspacePath() {
  return foregroundWorkspacePath;
}

function workspacePathFromId(workspaceId) {
  if (typeof workspaceId !== "string") return "";
  return workspaceId.startsWith("workspace:") ? workspaceId.slice("workspace:".length) : "";
}

function renderWorkspaceWelcome({ force = false } = {}) {
  teardownHistoryGate();
  renderedTranscriptFile = null;
  const workspacePath = getCurrentWorkspacePath();
  const welcomeVisible = Boolean(document.querySelector(".welcome"));
  if (!force && welcomeVisible && lastRenderedWelcomeWorkspacePath === workspacePath) {
    return;
  }
  messageRenderer.renderWelcome({ workspacePath });
  lastRenderedWelcomeWorkspacePath = workspacePath;
}

function hasAnySessionsLoaded() {
  return (
    Array.isArray(sidebar.projects) &&
    sidebar.projects.some(
      (project) => Array.isArray(project.sessions) && project.sessions.length > 0,
    )
  );
}

function setWorkspaceLaunchInProgress(inProgress) {
  workspaceLaunchInProgress = inProgress;
  if (addProjectBtn) {
    addProjectBtn.disabled = inProgress;
    addProjectBtn.setAttribute("aria-busy", inProgress ? "true" : "false");
  }
}

// File browser
const fileSidebar = document.getElementById("file-sidebar");
const fileSidebarToggle = document.getElementById("file-sidebar-toggle");
setButtonIcon(fileSidebarToggle, "panel-right", { size: 16 });
const fileSidebarClose = document.getElementById("file-sidebar-close");
const fileSidebarNewFile = document.getElementById("file-sidebar-new-file");
const fileSidebarNewFolder = document.getElementById("file-sidebar-new-folder");
const fileSidebarRefresh = document.getElementById("file-sidebar-refresh");
const fileSidebarPathRow = document.getElementById("file-sidebar-path-row");
const fileSidebarCopy = document.getElementById("file-sidebar-copy");
const fileSidebarToggleHidden = document.getElementById("file-sidebar-toggle-hidden");
const infoPanelRefresh = document.getElementById("info-panel-refresh");
const gitPanelRefresh = document.getElementById("git-panel-refresh");
const fileSidebarFinder = document.getElementById("file-sidebar-finder");
for (const [button, iconName, size] of [
  [fileSidebarClose, "x", 16],
  [fileSidebarNewFile, "file-plus", 16],
  [fileSidebarNewFolder, "folder-plus", 16],
  [fileSidebarRefresh, "refresh-cw", 16],
  [fileSidebarCopy, "copy", 16],
  [fileSidebarToggleHidden, "eye", 16],
  [infoPanelRefresh, "refresh-cw", 16],
  [gitPanelRefresh, "refresh-cw", 16],
  [fileSidebarFinder, "folder-open", 16],
  [document.getElementById("config-editor-close"), "x", 14],
]) {
  if (button) setButtonIcon(button, iconName, { size });
}
const fileSidebarInfoTab = document.getElementById("file-sidebar-info-tab");
const fileSidebarFilesTab = document.getElementById("file-sidebar-files-tab");
const fileSidebarGitTab = document.getElementById("file-sidebar-git-tab");
for (const [tab, iconName] of [
  [fileSidebarInfoTab, "circle-info"],
  [fileSidebarFilesTab, "folder"],
  [fileSidebarGitTab, "git-info"],
]) {
  const iconHost = tab?.querySelector(".file-sidebar-tab-icon");
  const icon = createIcon(iconName, { size: 14 });
  if (iconHost && icon) iconHost.replaceChildren(icon);
}
const fileList = document.getElementById("file-list");
const fileSidebarPath = document.getElementById("file-sidebar-path");
const gitPanelElement = document.getElementById("git-panel");
const gitClient = new GitClient({
  send: (message) => {
    // 1 === WebSocket.OPEN; the numeric literal avoids a live global lookup
    // that breaks in test environments where WebSocket is unstubbed.
    if (wsClient.ws && wsClient.ws.readyState === 1) {
      wsClient.ws.send(JSON.stringify(message));
    }
  },
  sendControl: (command, args, options) => wsClient.sendControl(command, args, options),
});
let latestGitDiffRequest = null;
let latestGitDiffDescriptor = null;
let latestGitCommitDiffRequest = null;
let latestGitCommitDiffDescriptor = null;
const gitPanel = new GitPanel({
  container: gitPanelElement,
  fileList,
  client: gitClient,
  showPull: () => !remoteHost && nativeAvailable() && transport.capabilities.management === true,
  onPullSettled: ({ ok, generation }) => {
    if (gitClient.generation !== generation) return;
    void gitPanel.refresh();
    if (ok) {
      void refreshFileBrowserForWorkspace(getCurrentWorkspacePath(), { force: true }).catch(
        (error) => {
          console.error("[App] Failed to refresh file browser after pull:", error);
        },
      );
    }
  },
  // The toolbar branch pill renders from the latest status snapshot; the
  // panel's onStatus hook fires on every setSnapshot.
  onStatus: () => refreshGitBranch(),
  openDiff: (entry) => filePreviewPanel.openDiff?.(entry),
  onDiffRequest: (requestId, descriptor) => {
    latestGitDiffRequest = requestId;
    latestGitDiffDescriptor = descriptor || null;
  },
  onHistoryDiffRequest: (requestId, descriptor) => {
    latestGitCommitDiffRequest = requestId;
    latestGitCommitDiffDescriptor = descriptor || null;
  },
});
wsClient.addEventListener("hostCapabilities", () => gitPanel.render());
const syncFileSidebarHiddenToggle = (showHidden) => {
  fileSidebarToggleHidden?.setAttribute("aria-pressed", String(showHidden));
};
// New file / new folder are honest about why they are unavailable: no project
// open, a mutation already in flight, or a host without the write data plane.
const fileBrowserActionButtons = [
  [fileSidebarNewFile, "files.newFile"],
  [fileSidebarNewFolder, "files.newFolder"],
];
const syncFileBrowserMutability = (canMutate) => {
  for (const [button, labelKey] of fileBrowserActionButtons) {
    if (!button) continue;
    button.disabled = !canMutate;
    // The tooltip carries the reason while the button is dead, and goes back to
    // naming the action when it is live.
    button.title = t(canMutate ? labelKey : "files.mutationsUnavailable");
  }
};

function absoluteWorkspacePath(relativePath) {
  const root = normalizeLocalPath(getCurrentWorkspacePath());
  if (!root) return relativePath;
  return relativePath === "." ? root : `${root.replace(/\/$/, "")}/${relativePath}`;
}

// Every workspace-file mutation crosses one boundary: the host does the
// filesystem work, the preview panel retargets its own tabs, and the tree only
// invalidates its own listings.
const workspaceFileMutations = {
  createEntry: (parentPath, name, kind) => transport.fileCreate(parentPath, name, kind),
  renameEntry: async (path, name) => {
    const result = await transport.fileRename(path, name);
    if (typeof result?.path === "string") {
      filePreviewPanel.renameFilePathPrefix(
        absoluteWorkspacePath(path),
        absoluteWorkspacePath(result.path),
      );
    }
    return result;
  },
  deleteEntry: async (path) => {
    const result = await transport.fileDelete(path);
    await filePreviewPanel.closeDeletedPathPrefix(absoluteWorkspacePath(path));
    return result;
  },
};
const fileBrowser = new FileBrowser(fileList, fileSidebarPath, messageInput, {
  onFileSelect: (filePath, metadata) => {
    void filePreviewPanel.openFile(filePath, metadata);
  },
  onShowHiddenChange: syncFileSidebarHiddenToggle,
  openPath: (filePath) => transport.openInApp(filePath),
  // Paths cross this boundary workspace-relative: the tree's keys, the host's
  // `list_files` argument and `file_create`'s parentPath are all the same
  // spelling, so no side re-derives the other's paths.
  listFiles: (path) => transport.listFiles(path),
  ...workspaceFileMutations,
  writesAvailable: () => nativeAvailable(),
  onMutabilityChange: syncFileBrowserMutability,
});
// i18n re-applies `data-i18n-title` on a locale change, which would overwrite
// the disabled reason; re-assert it.
onLocaleChange(() => syncFileBrowserMutability(fileBrowser.canMutate()));
const sideChatButton = document.getElementById("side-chat-btn");
const syncSideChatButton = ({ panelOpen, activeContent } = {}) => {
  const active = panelOpen === true && activeContent?.kind === "transient";
  sideChatButton?.setAttribute("aria-pressed", String(active));
};
const CHAT_MIN_FALLBACK_PX = 400;

/** The chat column's floor, read from the CSS var that owns the number. */
function chatMinPx() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--chat-min");
  const px = Number.parseFloat(raw);
  return Number.isFinite(px) && px > 0 ? px : CHAT_MIN_FALLBACK_PX;
}

/**
 * How wide one side panel may become without squeezing the chat column below
 * `--chat-min`. Every panel's maximum is derived from this single authority, so
 * no combination of preview + sidebars can starve the conversation.
 */
function sidePanelMaxWidth(excludeEl) {
  const row = [sidebarEl, fileSidebar, document.getElementById("file-preview-panel")];
  const used = row
    .filter((el) => el && el !== excludeEl && !el.classList.contains("collapsed"))
    .reduce((sum, el) => sum + el.offsetWidth, 0);
  // Rendered rails and the outer workspace gutter also consume layout width.
  return Math.max(200, window.innerWidth - chatMinPx() - used - workspaceGutterWidth());
}

const filePreviewPanel = new FilePreviewPanel({
  panel: document.getElementById("file-preview-panel"),
  resizer: document.getElementById("file-preview-resizer"),
  tabBar: document.getElementById("file-preview-tabs"),
  content: document.getElementById("file-preview-content"),
  mainContainer: document.querySelector(".main"),
  transport,
  maxWidthPx: () => sidePanelMaxWidth(document.getElementById("file-preview-panel")),
  onStateChange: syncSideChatButton,
  onOpenDesktop: (filePath) => {
    transport.openInApp(filePath).catch((error) => {
      console.error("[App] open in desktop failed:", error);
    });
  },
});
// Follow the agent's write-tool calls so the preview panel hot-reloads the
// file on disk (HTML iframes pick up edits without manual reopening).
// A burst of write tools (multi-file apply_patch, several writes in one
// turn) coalesces into one sidebar listing reload; only refresh a listing
// that is already rendered so a never-opened browser is not force-loaded.
let fileBrowserWorkspacePath = null;
let fileBrowserRefreshTimer = null;

function cancelFileBrowserRefresh() {
  if (fileBrowserRefreshTimer) {
    clearTimeout(fileBrowserRefreshTimer);
    fileBrowserRefreshTimer = null;
  }
}

function scheduleFileBrowserRefresh() {
  if (!fileBrowser.hasListing()) return;
  if (
    shouldSuppressFileBrowserRefresh({
      pendingWorkspace: pendingFileBrowserWorkspace,
      currentWorkspacePath: getCurrentWorkspacePath(),
      fileBrowserWorkspacePath,
    })
  ) {
    return;
  }
  cancelFileBrowserRefresh();
  fileBrowserRefreshTimer = setTimeout(() => {
    fileBrowserRefreshTimer = null;
    if (!fileBrowser.hasListing()) return;
    if (
      shouldSuppressFileBrowserRefresh({
        pendingWorkspace: pendingFileBrowserWorkspace,
        currentWorkspacePath: getCurrentWorkspacePath(),
        fileBrowserWorkspacePath,
      })
    ) {
      return;
    }
    fileBrowser.refresh().catch(() => {});
  }, 500);
}
const filePreviewFollow = createFilePreviewFollow({
  panel: filePreviewPanel,
  getWorkspacePath: async () => getCurrentWorkspacePath() || "",
  onWriteApplied: (rawPath) => {
    scheduleFileBrowserRefresh();
    state.addTurnWrite(rawPath);
  },
});
const turnFileOpener = createTurnFileOpener({
  getWorkspacePath: () => getCurrentWorkspacePath() || "",
  gitPanel,
  openFile: (path) => filePreviewFollow.openPath(path),
});

// ── Ephemeral chats (Side Chat + Quick Chat) + window close coordination ─────
function confirmEphemeralDiscard(_risks, _reason) {
  // Minimal confirmation; the full localized summary dialog lives in the close
  // coordinator for window close. Per-chat close uses this lightweight gate.
  // A DOM modal, never window.confirm: the Tauri WebView has no native
  // confirm bridge, so window.confirm resolves false without any UI and the
  // whole workspace transition cancels silently (field-verified as the
  // "first add of a fresh workspace does nothing" defect).
  return showDomConfirm(t("ephemeral.confirmDiscard"), { danger: true }).then((confirmed) =>
    confirmed ? "discard" : "cancel",
  );
}

function showCloseSummaryDialog(_risk) {
  return showDomConfirm(t("ephemeral.confirmCloseSummary"), { danger: true }).then((confirmed) =>
    confirmed ? "discard" : "cancel",
  );
}

const createEphemeralView = (runtime) =>
  new EphemeralChatView({
    runtime,
    kind: runtime.kind,
    toolsEnabled: runtime.kind === "side-chat",
    remoteHost,
    // Ephemeral chats share the window's owner workspace (served by the
    // main-session Pi), never the Quick Chat temporary cwd.
    getWorkspaceRoot: () => getCurrentWorkspacePath(),
    loadModelCatalog: () => configGateway.call("list_model_catalog"),
    configGateway,
    onOpenModelsSettings: () => openModelsSettings().catch(() => {}),
  });

// Side Chat defaults come from Pi's own settings — no main-session model
// inheritance (2026-09-30 decision).
const sideChatManager = new SideChatManager({
  transport,
  filePreviewPanel,
  confirmDiscard: confirmEphemeralDiscard,
  createView: createEphemeralView,
});
const quickChatDialog = new QuickChatDialog({
  transport,
  dialogRoot: document.getElementById("quick-chat-dialog-root"),
  chipRoot: document.getElementById("quick-chat-chip-root"),
  boundsElement: document.querySelector(".main"),
  confirmDiscard: confirmEphemeralDiscard,
  createView: createEphemeralView,
});
const windowCloseCoordinator = new WindowCloseCoordinator({
  transport,
  showSummaryDialog: showCloseSummaryDialog,
});
windowCloseCoordinator.registerParticipant("file", filePreviewPanel);
windowCloseCoordinator.registerParticipant("side", sideChatManager);
windowCloseCoordinator.registerParticipant("quick", quickChatDialog);

// ── Terminal panel (native owner only) ──────────────────────────────────────
// The host owns every PTY; the WebView owns xterm rendering. The panel is gated
// on native capability, so LAN/mobile clients render no terminal surface.

// ── Appearance preferences (Settings → Appearance) ─────────────────────
// The cookie cache is read synchronously at bootstrap for first paint; here
// we lift any legacy per-origin terminal preferences once, then keep every
// appearance setting on the cookie + DB dual-track like ui.theme.
migrateLegacyTerminalPreferences(typeof localStorage !== "undefined" ? localStorage : null);
const savedAppearance = loadAppearanceCookie();
let chatFontSizeLevel = savedAppearance.chatFontSize;
let previewFontSizeLevel = savedAppearance.previewFontSize;
let previewThemeMode = savedAppearance.previewTheme;
let markdownThemeMode = normalizeMarkdownThemeId(savedAppearance.markdownTheme);
let markdownFontSizeLevel = savedAppearance.markdownFontSize;
let terminalFontSizeLevel = savedAppearance.terminalFontSize;
// The inline bootstrap already set the CSS variables pre-paint; re-apply here
// so the CodeMirror highlight palette matches before any editor is created.
applyAppearanceDom();
// WebGL renderer is opt-in: absent preference falls back to the platform
// default (ON on macOS/Linux, OFF on Windows — see defaultWebglRenderer).
// Mutable: the Appearance page toggle updates these live.
let webglRendererEnabled =
  typeof savedAppearance.terminalWebglRenderer === "boolean"
    ? savedAppearance.terminalWebglRenderer
    : defaultWebglRenderer();
// Terminal color scheme: "system" follows the Picot theme; "light"/"dark"
// force canonical palettes. Default dark.
let terminalThemeMode = normalizeThemeMode(savedAppearance.terminalThemeMode);
let terminalFontSize = TERMINAL_FONT_SIZE_PX[terminalFontSizeLevel];
let terminalScrollbackLimit = normalizeScrollbackLimit(savedAppearance.terminalScrollbackLimit);
let terminalSmoothScrollDuration = normalizeSmoothScrollDuration(
  savedAppearance.terminalSmoothScrollDuration,
);
const terminalClient = new TerminalClient({
  // Per-tab recovery presentation lives in the panel; the client owns the gates.
  onRecoveryState: (terminalId, state, message) =>
    terminalPanel.setRecoveryState(terminalId, state, message),
  send: (envelope) => {
    if (wsClient.ws && wsClient.ws.readyState === WebSocket.OPEN) {
      try {
        wsClient.ws.send(JSON.stringify(envelope));
      } catch (err) {
        console.warn("[terminal] send failed:", err);
      }
    }
  },
  createTab: (terminalId, generation) =>
    new TerminalTab({
      terminalId,
      generation,
      container: terminalPanel.getTabContainer(terminalId),
      terminalFactory: () =>
        new globalThis.PicotXterm.Terminal({
          fontFamily: TERMINAL_FONT_STACK,
          fontSize: terminalFontSize,
          fontWeight: 400,
          scrollback: terminalScrollbackLimit,
          smoothScrollDuration: terminalSmoothScrollDuration,
        }),
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: terminalFontSize,
      loadFont: () =>
        loadTerminalFont({
          family: TERMINAL_FONT_FAMILY,
          fontSize: terminalFontSize,
        }),
      fitAddonFactory: () => new globalThis.PicotXterm.FitAddon(),
      serializeAddonFactory: () => new globalThis.PicotXterm.SerializeAddon(),
      searchAddonFactory: () => new globalThis.PicotXterm.SearchAddon(),
      unicode11AddonFactory: () => new globalThis.PicotXterm.Unicode11Addon(),
      webglAddonFactory: webglRendererEnabled ? () => new globalThis.PicotXterm.WebglAddon() : null,
      initialTheme: resolveTerminalTheme(terminalThemeMode),
      sendInput: (id, gen, b64) =>
        terminalClient.command({
          type: "terminal_input",
          terminalId: id,
          generation: gen,
          dataBase64: b64,
        }),
      sendResize: (id, gen, cols, rows) =>
        terminalClient.command({
          type: "terminal_resize",
          terminalId: id,
          generation: gen,
          cols,
          rows,
        }),
    }),
});
const terminalPanel = new TerminalPanel({
  native: nativeAvailable(),
  subscribeLocale: onLocaleChange,
  getAvailableHeight: () =>
    document.querySelector(".workspace")?.clientHeight ||
    document.querySelector(".workspace-content")?.clientHeight ||
    600,
  client: {
    create: (profileId) => terminalClient.command({ type: "terminal_create", profileId }),
    close: (id, gen) =>
      terminalClient.command({ type: "terminal_close", terminalId: id, generation: gen }),
    restart: (id, gen, profileId) =>
      terminalClient.command({
        type: "terminal_restart",
        terminalId: id,
        generation: gen,
        profileId,
      }),
    focusTab: (id) => terminalClient.tabs.get(id)?.tab?.focus?.(),
    refitTab: (id) => terminalClient.refitTab(id),
    refitAll: () => {
      for (const id of terminalClient.tabs.keys()) void terminalClient.refitTab(id);
    },
    setPanelHeight: (height) =>
      terminalClient.command({ type: "terminal_set_panel_height", heightPx: height }),
    checkpointAll: () => terminalClient.checkpointAll(),
    closeAll: async () => {
      const ids = [...terminalClient.tabs.keys()];
      // Await each host-acknowledged close (terminal_closed) instead of polling
      // the local cache; a timeout resolves null so Rust kill_owner still wins.
      const results = await Promise.all(
        ids.map(async (id) => {
          const entry = terminalClient.tabs.get(id);
          if (!entry) return null;
          return terminalClient.sendAndAwait(
            { type: "terminal_close", terminalId: id, generation: entry.generation },
            (msg) => msg.type === "terminal_closed" && msg.terminalId === id,
          );
        }),
      );
      if (results.some((result) => result === null)) {
        throw new Error("terminal close timed out");
      }
      terminalClient.reset();
      terminalPanel.setTabs([]);
    },
  },
});
// ── Remote terminal attachment (plan 2026-11-03 §4) ────────────────────────
// A remote-host page may only send terminal frames after it has proven, on the
// current connection: the approved binding revision, a freshly captured
// canonical target for *this page's* workspace/session, and the authoritative
// list for that target. Desktop keeps its generation handoff untouched.
const REMOTE_TERMINAL_REASON_MESSAGES = {
  protocol: () => t("terminal.remoteUnavailableProtocol"),
  runtime: () => t("terminal.remoteUnavailableRuntime"),
};
function applyRemoteTerminalState(state, detail = {}) {
  const reason = detail.reason || (state === "unavailable" ? "runtime" : null);
  let message = "";
  if (state === "attaching") message = t("terminal.remoteAttaching");
  else if (state === "blocked") message = t("terminal.remoteBindingBlocked");
  else if (state === "unavailable") message = REMOTE_TERMINAL_REASON_MESSAGES[reason]?.() || "";
  // One explicit recovery action per state: retry re-queries a live runtime,
  // reload re-navigates a page whose binding moved (D1). A protocol gap has no
  // client-side remedy, so it gets guidance only.
  let onRetry = null;
  let retryLabel = "";
  if (state === "unavailable" && reason === "runtime") {
    onRetry = () => void remoteTerminal?.retry();
  } else if (state === "blocked") {
    onRetry = () => globalThis.location?.reload?.();
    // Blocked means the page's binding moved (D1): the action re-navigates, so
    // it is labelled for what it does instead of a generic retry.
    retryLabel = t("terminal.reload");
  }
  // Anything but ready means the binding this projection described is gone
  // (plan §4, B3): drop its tabs/active/activity from the page. No frame is
  // sent, so daemon PTYs keep running, and the banner below stays visible.
  if (state !== "ready") terminalPanel.clearProjection?.();
  terminalPanel.setAvailability(state, { message, onRetry, retryLabel });
  terminalStallWatchdog.notify(state);
}
// A dropped re-attach leaves the panel saying "connecting" forever, or looking
// ready over a dead binding. The watchdog turns that silence into one hint.
const terminalStallWatchdog = new TerminalStallWatchdog({
  onStall: () => terminalPanel.showStallNotice?.(),
  onClear: () => terminalPanel.clearStallNotice?.(),
});
const remoteTerminal = remoteHost
  ? new RemoteTerminalAttachment({
      client: terminalClient,
      capabilities: () =>
        wsClient.authenticated
          ? {
              ...transport.capabilities,
              terminalBindingSupported: supportsRemoteTerminal(transport.capabilities),
            }
          : null,
      connectionEpoch: () => wsClient.connectionEpoch,
      route: () => {
        const target = wsClient.getRuntimeTarget();
        return target?.workspaceId && target?.sessionId
          ? { workspaceId: target.workspaceId, sessionId: target.sessionId }
          : null;
      },
      queryContext: (query) => wsClient.queryCanonicalTarget(query),
      onState: (state, detail) => applyRemoteTerminalState(state, detail),
    })
  : null;
const refreshRemoteTerminal = () => void remoteTerminal?.notifyConnection();

// Find bar for the terminal panel. Mounted lazily together with the panel
// (mountTerminalPanelIfNative) and opened via Cmd/Ctrl+F from the global
// keydown handler when the terminal has focus.
const terminalSearch = new TerminalSearch({
  getActiveTab: () => terminalClient.tabs.get(terminalPanel.activeTerminalId)?.tab ?? null,
});
// The panel is mounted only after the broker confirms native capability:
// `transport.capabilities.native` is false before the WS handshake completes,
// so mounting at module top would skip it on the desktop. The event listeners
// are registered once; only the DOM mount is gated on the capability.
function mountTerminalPanelIfNative() {
  if (!nativeAvailable() || terminalPanel.toggleEl) {
    return;
  }
  const workspaceEl = document.querySelector(".workspace") || document.body;
  const headerEl = document.querySelector(".workspace .header") || workspaceEl;
  const toolbarEl = headerEl.querySelector(".header-right") || headerEl;
  const sideChatToggle = toolbarEl.querySelector("#side-chat-btn");
  const fileSidebarToggle = toolbarEl.querySelector("#file-sidebar-toggle");
  if (sideChatToggle && fileSidebarToggle) {
    toolbarEl.insertBefore(sideChatToggle, fileSidebarToggle);
  }
  terminalPanel.native = true;
  terminalPanel.mount({ toggleContainer: toolbarEl, panelContainer: workspaceEl });
  terminalSearch.mount(terminalPanel.root);
  if (fileSidebarToggle && terminalPanel.toggleEl) {
    toolbarEl.insertBefore(terminalPanel.toggleEl, fileSidebarToggle);
  }
  windowCloseCoordinator.registerParticipant("terminal", terminalPanel);
}
if (remoteTerminal) {
  // Read the *current* authenticated state as well as subscribing: `connected`
  // already fired during the top-level canonical bootstrap, long before these
  // handlers existed (plan §4).
  wsClient.addEventListener("connected", refreshRemoteTerminal);
  wsClient.addEventListener("hostCapabilities", refreshRemoteTerminal);
  wsClient.addEventListener("disconnected", () => remoteTerminal.notifyDisconnect());
  refreshRemoteTerminal();
}
wsClient.addEventListener("terminalEvent", (event) => {
  const msg = event.detail || {};
  // Async PTY events arrive wrapped in a `terminal_event` envelope.
  if (msg.type === "terminal_event") {
    const payload = msg.payload || {};
    if (payload.type === "terminal_output") {
      terminalClient.applyOutput(payload);
      terminalPanel.markActivity(payload.terminalId);
    } else if (payload.type === "terminal_journal_resync") {
      // The host dropped a frame for this owner (transport lag) or the viewer
      // fell behind the delivery window: re-list once per burst. The notice
      // carries no terminal identity, so the list is this workspace's own.
      terminalClient.handleResync(payload);
    } else if (payload.type === "terminal_exited" || payload.type === "terminal_failed") {
      // Spec: preserve output and the exit code, offer Restart and Close. Keep
      // the tab; only the input gate closes. Restart replaces the generation.
      const code = Number(payload.exitCode);
      terminalClient.markExited(payload.terminalId, payload.generation, code);
      terminalPanel.markExited(payload.terminalId, code);
    }
    return;
  }
  // Synchronous command responses (terminal_created/listed/closed/...).
  terminalClient.resolveResponse(msg);
  // One epoch gate in front of every synchronous response (plan §4, R1): a reply
  // to a request issued before the last invalidation can neither rebuild tabs,
  // trigger another list, nor block a newer attachment.
  if (remoteTerminal && !remoteTerminal.ownsResponse(msg)) return;
  if (msg.type === "terminal_listed") {
    // A list that does not belong to the current attachment attempt (or that
    // arrives after invalidation) must not rebuild tabs or enable input.
    if (remoteTerminal && !remoteTerminal.acceptListed(msg)) return;
    // Replay is asynchronous: the attachment completes only after every listed
    // tab parsed its fixed replay target, and only if the attempt is still the
    // current one. A stale completion is inert by epoch.
    const epoch = terminalClient.epoch;
    const apply = async (listed) => {
      await terminalClient.applyListed(listed);
      if (epoch !== terminalClient.epoch) return;
      terminalPanel.setTabs(
        (listed.tabs || []).map((tab) => ({
          terminalId: tab.terminalId,
          generation: tab.generation,
          label: tab.label,
          profileId: tab.profileId,
          status: tab.status,
          historyGap: tab.historyGap,
          failReason: tab.failReason,
          exitCode: tab.exitCode ?? null,
        })),
      );
      if (Number.isFinite(listed.panelHeightPx)) {
        terminalPanel.setHeight(listed.panelHeightPx);
      }
    };
    const recovery = remoteTerminal
      ? remoteTerminal.applyAuthoritativeList(msg, apply)
      : apply(msg);
    void recovery.catch((error) => {
      if (epoch !== terminalClient.epoch) return;
      // Read the active tab at failure time; no active tab is a panel-level alert.
      terminalPanel.setRecoveryState(
        terminalPanel.activeTerminalId,
        "error",
        String(error?.message || error),
      );
    });
  } else if (
    msg.type === "terminal_created" ||
    msg.type === "terminal_restarted" ||
    msg.type === "terminal_closed"
  ) {
    terminalClient.command({ type: "terminal_list" });
  }
});
// Admission rejections carry the approved code (plan §3). They are terminal
// state, not transient command errors: retrying them with another list is the
// loop this branch exists to prevent.
const REMOTE_TERMINAL_REJECTIONS = new Set([
  "terminal_protocol_unsupported",
  "terminal_binding_invalid",
  "terminal_binding_mismatch",
  "terminal_runtime_unavailable",
]);
wsClient.addEventListener("terminalCommandFailed", (event) => {
  const detail = event.detail || {};
  const message = detail.error;
  const commandType = terminalClient.consumeCommandType(detail.requestId);
  if (remoteTerminal) {
    // Same epoch gate as success responses: a failure from an invalidated
    // attempt must not block the current one or start a list (R1).
    if (!remoteTerminal.ownsResponse(detail)) return;
    if (REMOTE_TERMINAL_REJECTIONS.has(detail.code)) {
      console.warn("[terminal] remote admission rejected:", detail);
      remoteTerminal.bindingRejected(detail.code, detail.requestId);
      return;
    }
  }
  console.warn("[terminal] command failed:", event.detail);
  if (
    (commandType === "terminal_create" || commandType === "terminal_restart") &&
    typeof message === "string" &&
    message
  ) {
    terminalPanel.showStartError?.(formatTerminalStartError(message));
  }
  // A rejected checkpoint must not re-list: the client owns the retry (halved
  // scrollback), and a list resets and replays every tab — a visible flash —
  // which used to loop once per second on a persistently rejected checkpoint.
  if (commandType !== "terminal_checkpoint") terminalClient.requestList();
});
mountTerminalPanelIfNative();

/**
 * Freeze the Remote terminal for a locally initiated workspace/session
 * transition (plan §4): user command entry points close *before* the commit,
 * the controlled checkpoint runs while the old binding is still valid, and the
 * binding is invalidated immediately before the commit so nothing can be sent
 * under it. Desktop has no remote attachment and keeps its behavior.
 */
async function beginTerminalTransition() {
  if (!remoteTerminal) {
    // Desktop keeps its original pre-commit checkpoint: the panel freezes and
    // checkpoints every running tab, and the caller cancels on refusal.
    await terminalPanel.beforeWorkspaceTransition?.();
    return;
  }
  await remoteTerminal.beginTransition(() => terminalPanel.beforeWorkspaceTransition?.());
}
function cancelTerminalTransition() {
  terminalPanel.cancelWorkspaceTransition?.();
  if (!remoteTerminal) return;
  // After `commitTerminalTransition` the binding is already gone, so the
  // attachment takes a fresh one instead of unfreezing a dead binding.
  void remoteTerminal.cancelTransition();
}
function commitTerminalTransition() {
  // Invalidate before the commit: no command may be sent under the old binding
  // while the host binds the new workspace/session. The panel stays frozen —
  // the checkpoint is done, but the binding is not replaced yet.
  if (!remoteTerminal) return;
  remoteTerminal.commitTransition();
}

/**
 * The host commit succeeded. Only now does the transition give its interaction
 * lock back: a cross-workspace navigation keeps the panel frozen until the page
 * leaves, and a page that stays reattaches to the new binding here. The release
 * is the transition's own hold, so a window-close transaction in flight stays
 * frozen (plan §4).
 */
function finishTerminalTransition({ reattach = false } = {}) {
  terminalPanel.finishWorkspaceTransition?.();
  if (reattach) refreshRemoteTerminal();
}
async function prepareEphemeralWorkspaceTransition() {
  quickChatDialog.setInteractionLocked(true);
  filePreviewPanel.setInteractionLocked(true);
  try {
    const accepted = await sideChatManager.prepareWorkspaceTransition();
    if (accepted) {
      sideChatManager.setInteractionLocked(true);
      await beginTerminalTransition();
    } else {
      quickChatDialog.setInteractionLocked(false);
      filePreviewPanel.setInteractionLocked(false);
    }
    return accepted;
  } catch (error) {
    sideChatManager.setInteractionLocked(false);
    quickChatDialog.setInteractionLocked(false);
    filePreviewPanel.setInteractionLocked(false);
    throw error;
  }
}

function cancelEphemeralWorkspaceTransition() {
  sideChatManager.setInteractionLocked(false);
  quickChatDialog.setInteractionLocked(false);
  filePreviewPanel.setInteractionLocked(false);
  cancelTerminalTransition();
}

wsClient.addEventListener("ownerBootstrap", async (event) => {
  if (!nativeAvailable()) return;
  // Owner bootstrap is the *desktop* generation handoff. On a remote-host page
  // the same owner id can receive the owner's broadcast, and letting it write
  // the terminal/Git generation would rebind this page to another window's
  // workspace. The ephemeral bootstrap below stays for both.
  if (!remoteHost && typeof event.detail?.workspaceGeneration === "number") {
    terminalClient.setWorkspaceGeneration(event.detail.workspaceGeneration);
    gitClient.setWorkspaceGeneration(event.detail.workspaceGeneration);
    // A workspace transition sweeps ephemeral config runtimes host-side: drop
    // the cached target so the next Settings request spawns a fresh one
    // instead of addressing a swept instance.
    settingsConfigRuntime.invalidate();
    // The generation is now known: (re)probe status unconditionally. Covers
    // both a panel-open click whose probe was swallowed pre-bootstrap and a
    // mirror sync that outran owner_bootstrap on a hidden panel.
    // Clear stale diff/AI/commit state so late responses from the previous
    // workspace cannot leak into the new one.
    latestGitDiffRequest = null;
    latestGitDiffDescriptor = null;
    latestGitCommitDiffRequest = null;
    latestGitCommitDiffDescriptor = null;
    gitPanel.aiSnapshot = null;
    gitPanel.commitMessage = "";
    gitPanel.pendingConfirmationToken = null;
    gitPanel.historyPanel?.clearSession();
    gitPanel.notGitRepo = false;
    gitPanel.gitUnavailable = false;
    // Push state belongs to the workspace that started it: a failure from the
    // previous one must not render as this one's.
    gitPanel.pushError = null;
    gitPanel.pushResult = null;
    gitPanel.pushInProgress = false;
    gitPanel.pendingPushRequestId = null;
    gitPanel.resetPull();
    void gitPanel.refresh();
    if (terminalPanel.toggleEl) terminalClient.requestList();
  }
  await rebindEphemeralFromBootstrap(event.detail?.instances);
});
// Fetch the owner's live ephemeral descriptors and rebind the side/quick chat
// surfaces. Shared by the owner_bootstrap greet and in-place workspace
// adoption, which gets no greet of its own (the socket stays open).
async function rebindEphemeralFromBootstrap(advertised = null) {
  try {
    const instances = Array.isArray(advertised)
      ? advertised
      : (await transport.getEphemeralBootstrap()) || [];
    sideChatManager.rebind(instances.filter((d) => d.kind === "side-chat"));
    const quick = instances.find((d) => d.kind === "quick-chat");
    if (quick) quickChatDialog.rebind(quick);
  } catch (err) {
    console.warn("[ephemeral] bootstrap fetch failed:", err);
  }
}
// Unified generation guard: every async Git response (status, AI, commit, diff,
// confirmation, failure, and write acknowledgement) must match the current
// workspace generation. A late response from a previous workspace is silently
// dropped so it can never overwrite the current UI state.
const gitResponseMatchesGeneration = (detail) =>
  detail?.workspaceGeneration != null && gitClient.generation === detail.workspaceGeneration;
wsClient.addEventListener("gitStatus", (event) => {
  if (!gitResponseMatchesGeneration(event.detail)) return;
  // A successful status probe proves this workspace is a Git repository, so
  // the Git entry is usable even if the workspace-info probe was inconclusive.
  syncGitTabVisibility(true);
  gitPanel.setSnapshot(event.detail.snapshot);
  turnFileOpener.handleStatus(event.detail);
});
wsClient.addEventListener("gitAiCommitMessage", (event) => {
  if (!gitResponseMatchesGeneration(event.detail)) return;
  // Out-of-order guard: a user can request AI twice in quick succession. The
  // older request may resolve after the newer one and would otherwise
  // overwrite the current dialog message and bound snapshot with stale data.
  if (event.detail?.requestId !== gitPanel.pendingAiRequestId) return;
  gitPanel.applyAiResult(event.detail?.snapshot, event.detail?.message);
});
wsClient.addEventListener("gitCommitConfirmationRequired", (event) => {
  if (!gitResponseMatchesGeneration(event.detail)) return;
  // A stale confirmation frame from commit A must not pollute the pending
  // token of the currently-active commit B.
  if (event.detail?.requestId !== gitPanel.pendingCommitRequestId) return;
  gitPanel.applyConfirmationToken(event.detail?.confirmationToken);
});
wsClient.addEventListener("gitCommitStarted", (event) => {
  if (!gitResponseMatchesGeneration(event.detail)) return;
  // A delayed started frame from a superseded commit must not flip the current
  // dialog back into the in-progress state.
  if (event.detail?.requestId !== gitPanel.pendingCommitRequestId) return;
  gitPanel.setCommitInProgress(true);
});
wsClient.addEventListener("gitDiff", (event) => {
  const requestId = event.detail?.requestId;
  const diff = event.detail?.diff;
  if (!diff || !requestId || requestId !== latestGitDiffRequest) return;
  if (!gitResponseMatchesGeneration(event.detail)) return;
  turnFileOpener.handleDiff(event.detail);
  filePreviewPanel.openDiff({ ...latestGitDiffDescriptor, ...diff });
});
wsClient.addEventListener("gitLog", (event) => {
  if (!gitResponseMatchesGeneration(event.detail)) return;
  gitPanel.historyPanel?.applyLog(event.detail);
});
wsClient.addEventListener("gitLogDetail", (event) => {
  if (!gitResponseMatchesGeneration(event.detail)) return;
  gitPanel.historyPanel?.applyLogDetail(event.detail);
});
wsClient.addEventListener("gitCommitDiff", (event) => {
  const requestId = event.detail?.requestId;
  const diff = event.detail?.diff;
  if (!diff || requestId !== latestGitCommitDiffRequest) return;
  if (!gitResponseMatchesGeneration(event.detail)) return;
  filePreviewPanel.openDiff({ ...latestGitCommitDiffDescriptor, ...diff });
});
wsClient.addEventListener("gitCommitResult", (event) => {
  if (!gitResponseMatchesGeneration(event.detail)) return;
  // A result frame from commit A must never close or clear the dialog state
  // of a later commit B. Bind every result to the currently-pending request;
  // applyCommitResult clears pendingCommitRequestId on acceptance.
  if (event.detail?.requestId !== gitPanel.pendingCommitRequestId) return;
  gitPanel.applyCommitResult(event.detail);
  if (event.detail?.status === "succeeded") void gitPanel.refresh();
});
wsClient.addEventListener("gitCommandAck", (event) => {
  if (!gitResponseMatchesGeneration(event.detail)) return;
  if (!gitClient.consumeWriteAck(event.detail)) return;
  void gitPanel.refresh();
});
wsClient.addEventListener("gitPush", (event) => {
  if (!gitResponseMatchesGeneration(event.detail)) return;
  if (!gitClient.consumePushOutcome(event.detail)) return;
  gitPanel.applyPushResult({ status: "succeeded", ...event.detail?.outcome });
  // A push moves the branch's ahead/behind counts; refresh so the panel does
  // not keep showing the pre-push divergence.
  void gitPanel.refresh();
});
wsClient.addEventListener("gitPushFailed", (event) => {
  if (!gitResponseMatchesGeneration(event.detail)) return;
  if (!gitClient.consumePushOutcome(event.detail)) return;
  gitPanel.applyPushResult({ status: "failed", error: event.detail?.error });
});
wsClient.addEventListener("gitCommandFailed", (event) => {
  console.warn("[git] command failed", event.detail);
  if (!gitResponseMatchesGeneration(event.detail)) return;
  turnFileOpener.handleFailure(event.detail);
  gitClient.consumeWriteFailure(event.detail);
  gitPanel.historyPanel?.handleFailure(event.detail?.requestId);
  // Only AI generation failure opens the commit dialog with an empty message so
  // the user can still write a commit message by hand.
  if (event.detail?.type === "git_ai_commit_message_failed") {
    // Out-of-order guard: ignore a stale AI failure that belongs to a request
    // the user has already superseded with a newer one.
    if (event.detail?.requestId !== gitPanel.pendingAiRequestId) return;
    gitPanel.applyAiFailure(event.detail?.error || t("git.aiFailed"));
    return;
  }
  // A commit failure (stale snapshot, hook rejection, invalid token) must end
  // the in-progress state so the dialog is retryable, with the error surfaced.
  if (event.detail?.requestId && event.detail.requestId === gitPanel.pendingCommitRequestId) {
    gitPanel.applyCommitFailure(event.detail?.error);
  }
  // A status probe against a non-repository workspace fails with git's
  // "not a git repository" error and never produces a git_status frame, so the
  // panel would otherwise sit on the generic "no status loaded" message.
  // Surface the real reason instead — but only for the current status probe,
  // never for stale or concurrent non-status failures.
  if (gitPanel.isStatusFailure(event.detail?.requestId)) {
    // Either failure proves the workspace has no readable branch: the stale
    // pill from a previous workspace must not survive the probe.
    updateGitBranchIndicator("");
    const error = typeof event.detail?.error === "string" ? event.detail.error : "";
    if (error === "git_not_found") {
      gitPanel.setGitUnavailable(true);
      syncGitTabVisibility(false);
    } else if (error.includes("not a git repository")) {
      gitPanel.setNotGitRepo(true);
      // The workspace is not a Git repository — remove the Git entry entirely
      // (and bounce out of the Git tab when it was active) instead of keeping a
      // dead panel that only renders the not-a-repository notice.
      syncGitTabVisibility(false);
    }
  }
});
wsClient.addEventListener("ephemeralEvent", (event) => {
  const { instanceId } = event.detail || {};
  const side = sideChatManager.chats.get(instanceId)?.runtime;
  if (side) {
    side.applySequencedEvent(event.detail);
    return;
  }
  if (quickChatDialog.runtime?.instanceId === instanceId) {
    quickChatDialog.runtime.applySequencedEvent(event.detail);
  }
});
wsClient.addEventListener("ephemeralCommandFailed", (event) => {
  const requestId = event.detail?.requestId;
  for (const chat of sideChatManager.chats.values()) {
    chat.runtime.handleCommandFailure(requestId);
  }
  quickChatDialog.runtime?.handleCommandFailure(requestId);
});
wsClient.addEventListener("windowCloseRequest", (event) => {
  windowCloseCoordinator.handleHostCloseRequest(event.detail?.requestId);
});

sideChatButton?.addEventListener("click", () => {
  if (nativeAvailable()) void sideChatManager.openMostRecent();
});
setButtonIcon(sideChatButton, "message-square", { size: 16 });
syncSideChatButton(filePreviewPanel);
document.getElementById("quick-chat-btn")?.addEventListener("click", () => {
  if (nativeAvailable()) void quickChatDialog.open();
});

async function refreshFileBrowserForWorkspace(
  path = getCurrentWorkspacePath(),
  { force = false } = {},
) {
  // During a cross-workspace session switch the host remains scoped to the
  // previous workspace until mirror snapshot confirms the new session. Defer
  // workspace-scoped loads until `handleMirrorSync` confirms the new scope.
  if (shouldSuppressFileBrowserLoad(pendingFileBrowserWorkspace)) return true;
  const normalized = typeof path === "string" ? path.trim() : "";
  if (!force && normalized === fileBrowserWorkspacePath) {
    return true;
  }
  const switched = await filePreviewPanel.setWorkspaceRoot(normalized);
  if (!switched) return false;

  const workspaceChanged = normalized !== fileBrowserWorkspacePath;
  if (workspaceChanged) fileBrowser.setWorkspaceRoot(normalized);
  const isCollapsed = fileSidebar.classList.contains("collapsed");
  if (isCollapsed && !force) {
    fileBrowserWorkspacePath = normalized;
    return true;
  }
  await fileBrowser.load();
  fileBrowserWorkspacePath = normalized;
  return true;
}

fileSidebarRefresh?.addEventListener("click", () => void fileBrowser.refresh());
fileSidebarToggleHidden?.addEventListener("click", () => {
  void fileBrowser.setShowHidden(!fileBrowser.showHidden);
});
infoPanelRefresh?.addEventListener("click", () => {
  void refreshInfoTree();
  void sessionInsights?.refreshStats();
});
gitPanelRefresh?.addEventListener("click", () => void gitPanel.refresh());

// The open/close of either side panel moves the preview panel without
// resizing it, so the native browser pane it hosts would keep a stale rect:
// ResizeObserver reports size, never position. Announce the settled layout so
// the preview panel can re-push the rect. One class observer covers every
// entry point (header toggle, tab pill, close button, restore-at-boot).
{
  const cancelSettle = new WeakMap();
  const announceLayoutSettled = (element) => {
    cancelSettle.get(element)?.();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      element.removeEventListener("transitionend", onTransitionEnd);
      cancelSettle.delete(element);
      window.dispatchEvent(new Event("picot-layout-settled"));
    };
    const onTransitionEnd = (event) => {
      if (event.target === element && event.propertyName === "margin-right") finish();
    };
    const timer = setTimeout(finish, 350);
    element.addEventListener("transitionend", onTransitionEnd);
    cancelSettle.set(element, () => {
      settled = true;
      clearTimeout(timer);
      element.removeEventListener("transitionend", onTransitionEnd);
    });
  };
  for (const element of [fileSidebar, sidebarEl]) {
    new MutationObserver(() => announceLayoutSettled(element)).observe(element, {
      attributes: true,
      attributeFilter: ["class"],
    });
  }
}

fileSidebarToggle.addEventListener("click", () => {
  const isCollapsed = fileSidebar.classList.toggle("collapsed");
  fileSidebarToggle.setAttribute("aria-pressed", String(!isCollapsed));
  if (!isCollapsed) {
    refreshFileBrowserForWorkspace(getCurrentWorkspacePath(), { force: true });
  }
  localStorage.setItem("pi-studio-file-sidebar", isCollapsed ? "closed" : "open");
});

const FILE_SIDEBAR_TAB_STORAGE_KEY = "pi-studio-file-sidebar-tab";

let sessionInfoTabAvailable = /^\/workspaces\/[^/]+\/sessions\/[^/]+(?:\/|$)/.test(
  window.location.pathname || "",
);

function setSessionInfoTabAvailable(available) {
  const next = Boolean(available);
  const changed = sessionInfoTabAvailable !== next;
  sessionInfoTabAvailable = next;
  fileSidebarInfoTab.classList.toggle("hidden", !next);
  if (!next && fileSidebarInfoTab.getAttribute("aria-selected") === "true") {
    setFileSidebarTab("files");
  }
  if (!next && changed && infoPanel) {
    infoPanel.updateSessionFile("");
    infoPanel.updateTree({ entries: [], leafId: null });
  }
}

function setFileSidebarTab(tab) {
  const unavailable =
    (tab === "info" && !sessionInfoTabAvailable) ||
    (tab === "git" && fileSidebarGitTab.classList.contains("hidden"));
  const resolved = unavailable ? "files" : tab;
  const showInfo = resolved === "info";
  const showGit = resolved === "git";
  fileSidebarInfoTab.classList.toggle("hidden", !sessionInfoTabAvailable);
  fileSidebarInfoTab.classList.toggle("active", showInfo);
  fileSidebarInfoTab.setAttribute("aria-selected", String(showInfo));
  fileSidebarFilesTab.classList.toggle("active", !showInfo && !showGit);
  fileSidebarFilesTab.setAttribute("aria-selected", String(!showInfo && !showGit));
  fileSidebarGitTab.classList.toggle("active", showGit);
  fileSidebarGitTab.setAttribute("aria-selected", String(showGit));
  infoPanelEl.classList.toggle("hidden", !showInfo);
  fileSidebarPathRow.classList.toggle("hidden", showInfo || showGit);
  fileList.classList.toggle("hidden", showInfo || showGit);
  gitPanelElement.classList.toggle("hidden", !showGit);
  fileSidebarNewFile.classList.toggle("hidden", showInfo || showGit);
  fileSidebarNewFolder.classList.toggle("hidden", showInfo || showGit);
  fileSidebarRefresh.classList.toggle("hidden", showInfo || showGit);
  fileSidebarToggleHidden.classList.toggle("hidden", showInfo || showGit);
  infoPanelRefresh.classList.toggle("hidden", !showInfo);
  gitPanelRefresh.classList.toggle("hidden", !showGit);
  document.getElementById("file-sidebar-finder").classList.toggle("hidden", showInfo || showGit);
  if (showInfo) {
    infoPanel.updateSessionFile(activeSessionFilePath());
    // Paged hosts load the Info tree through the lightweight metadata op;
    // Task Debugger history stays lazy until its dialog opens, so opening
    // Info never fires a full get_entries read.
    if (historyModeForTarget(wsClient.getRuntimeTarget()) === "legacy") taskAnalysis?.refresh();
    void refreshInfoTree();
    void sessionInsights?.refreshStats();
    infoPanel.scrollToSelectedEntry();
  }
  localStorage.setItem(FILE_SIDEBAR_TAB_STORAGE_KEY, resolved);
  if (showGit) {
    // Clear any stale snapshot from a previous workspace so the panel
    // never shows old data while waiting for a fresh status response.
    gitPanel.snapshot = null;
    gitPanel.notGitRepo = false;
    gitPanel.gitUnavailable = false;
    gitPanel.render();
    void gitPanel.refresh();
  }
}

// ── Git entry visibility ────────────────────────────────────────────
// Hide the file-sidebar Git tab for workspaces that are not Git
// repositories, so a non-Git project never shows a dead Git panel. The tab is
// driven by the authoritative, generation-guarded git status probe
// (gitStatus / git_command_failed on workspace entry and on open). The
// /api/workspace-info probe is only a seq-guarded fast-path hint: it hides the
// tab on an explicit non-Git answer and never forces the tab visible.
function syncGitTabVisibility(show) {
  fileSidebarGitTab?.classList.toggle("hidden", !show);
  if (!show) updateGitBranchIndicator("");
  // Bounce out of the Git tab when hiding it, so a non-Git workspace never
  // leaves the user staring at the empty panel.
  if (!show && fileSidebarGitTab?.getAttribute("aria-selected") === "true") {
    setFileSidebarTab("files");
  }
}

// Fast-path hint for the Git entry: when the workspace-info probe answers, it
// nudges the tab toward the right state, but it is never the source of truth.
// A non-OK / inconclusive probe leaves the tab as-is so the authoritative git
// status probe (gitPanel.refresh on workspace entry) decides. A stale response
// from a previous workspace (seq guard) must not re-show a just-hidden tab.
let gitEntryProbeSeq = 0;
// Last workspace path whose git status was probed on this page. A fresh
// page (session-click navigation) starts this at "", so the first foreground
// snapshot always re-probes even for the same workspace path.
let lastGitProbePath = "";
async function syncGitEntryForWorkspace(workspaceId) {
  if (!workspaceId) return;
  const seq = ++gitEntryProbeSeq;
  try {
    const data = await transport.workspaceInfo();
    if (seq !== gitEntryProbeSeq) return; // superseded by a newer workspace
    if (seq !== gitEntryProbeSeq) return;
    // Only an explicit non-Git answer hides the entry; anything inconclusive
    // (missing flag) defers to the git status probe.
    if (data && data.isGit === false) syncGitTabVisibility(false);
  } catch {
    // Failed fast-path: leave the tab alone; the git status probe drives it.
  }
}

/**
 * Expand the file sidebar and switch to the requested tab. Used by the
 * workspace-path and git-branch header pills so clicking them directly opens
 * the matching panel.
 *
 * The click is always an "open and focus" action — never a toggle. Even when
 * the sidebar was already open on the target tab we re-trigger the refresh
 * and flash the tab so the click is acknowledged rather than feeling inert.
 */
function openFileSidebarTab(tab) {
  if (tab === "git" && fileSidebarGitTab.classList.contains("hidden")) return;
  fileSidebar.classList.remove("collapsed");
  fileSidebarToggle.setAttribute("aria-pressed", "true");
  localStorage.setItem("pi-studio-file-sidebar", "open");
  setFileSidebarTab(tab);
  if (tab === "files") {
    void refreshFileBrowserForWorkspace(getCurrentWorkspacePath(), { force: true });
  }
  flashSidebarTab(tab);
}

function flashSidebarTab(tab) {
  const el =
    tab === "info" ? fileSidebarInfoTab : tab === "git" ? fileSidebarGitTab : fileSidebarFilesTab;
  if (!el) return;
  el.classList.remove("flash-highlight");
  // Reflow restarts the animation so repeated clicks re-flash.
  void el.offsetWidth;
  el.classList.add("flash-highlight");
  el.addEventListener("animationend", () => el.classList.remove("flash-highlight"), { once: true });
}

workspaceIndicatorEl.addEventListener("click", () => openFileSidebarTab("files"));
gitBranchEl.addEventListener("click", () => openFileSidebarTab("git"));

fileSidebarInfoTab.addEventListener("click", () => setFileSidebarTab("info"));
fileSidebarFilesTab.addEventListener("click", () => setFileSidebarTab("files"));
fileSidebarGitTab.addEventListener("click", () => setFileSidebarTab("git"));

fileSidebarClose.addEventListener("click", () => {
  fileSidebar.classList.add("collapsed");
  fileSidebarToggle.setAttribute("aria-pressed", "false");
  localStorage.setItem("pi-studio-file-sidebar", "closed");
});

fileSidebarNewFile?.addEventListener("click", () => fileBrowser.beginCreate("file"));
fileSidebarNewFolder?.addEventListener("click", () => fileBrowser.beginCreate("directory"));

document.getElementById("file-sidebar-finder").addEventListener("click", () => {
  const target = fileBrowser.getRevealTarget();
  if (target) {
    transport.openInApp(target).catch((error) => {
      console.error("[App] reveal in file manager failed:", error);
    });
  }
});

// ═══════════════════════════════════════
// "Open workspace in app" header control (VS Code / Cursor / Terminal / …)
// Mirrors the Codex-style split button in the chat header.
// ═══════════════════════════════════════
// Shared controller for every "open workspace in app" surface: the header
// split-button AND the Info panel's Workspace rows. Per the Info panel design
// invariant, app list loading, icon/monogram fallback, selection persistence,
// and the launch call live in ONE place (workspace-actions.js). Header keeps
// only its own chrome: button refresh + the dropdown menu.
let infoPanel = null; // assigned below; callbacks here may fire first
const workspaceActions = createWorkspaceActionsController({
  transport,
  isNativeAvailable: () => nativeAvailable(),
  getWorkspacePath: getCurrentWorkspacePath,
  storageKey: "pi-studio-open-app",
  onSelectionChange: () => refreshHeaderOpenAppButton(),
  onAppsLoaded: () => refreshHeaderOpenAppButton(),
});
// The file sidebar's copy button rides the same controller as the header — one
// implementation of "copy this workspace's path" across surfaces.
let fileSidebarCopyTimer = null;
fileSidebarCopy?.addEventListener("click", async () => {
  const copied = await workspaceActions.copyWorkspacePath();
  const label = copied ? t("files.copiedPath") : t("files.copyFailed");
  fileSidebarCopy.title = label;
  fileSidebarCopy.setAttribute("aria-label", label);
  clearTimeout(fileSidebarCopyTimer);
  fileSidebarCopyTimer = setTimeout(() => {
    const reset = t("files.copyAbsolutePath");
    fileSidebarCopy.title = reset;
    fileSidebarCopy.setAttribute("aria-label", reset);
  }, 1200);
});
const headerOpenApp = {
  el: document.getElementById("header-open-app"),
  btn: document.getElementById("header-open-app-btn"),
  logo: document.getElementById("header-open-app-logo"),
  toggle: document.getElementById("header-open-app-toggle"),
  menu: document.getElementById("header-open-app-menu"),
};
setButtonIcon(headerOpenApp.toggle, "chevron-down", { size: 10 });

function getSelectedOpenApp() {
  return workspaceActions.getSelectedApp();
}

function refreshHeaderOpenAppButton() {
  if (!headerOpenApp.el) return;
  const hasNative = nativeAvailable();
  const path = getCurrentWorkspacePath();
  const selected = getSelectedOpenApp();
  if (!hasNative || !selected || !path || workspaceActions.apps.length === 0) {
    headerOpenApp.el.classList.add("hidden");
    return;
  }
  headerOpenApp.el.classList.remove("hidden");
  sharedPopulateAppLogo(headerOpenApp.logo, selected);
  headerOpenApp.btn.title = t("nav.openWorkspaceInNamedApp", {
    path: displayNativePath(path),
    app: selected.label,
  });
  headerOpenApp.btn.setAttribute(
    "aria-label",
    t("nav.openWorkspaceInAppAria", { app: selected.label }),
  );
}

async function openWorkspaceInApp(app) {
  // The shared controller owns selection persistence and the transport call.
  await workspaceActions.openWorkspaceInApp(app);
}

function closeHeaderOpenAppMenu() {
  if (headerOpenApp.menu) headerOpenApp.menu.classList.add("hidden");
}

function toggleHeaderOpenAppMenu() {
  if (!headerOpenApp.menu) return;
  if (!headerOpenApp.menu.classList.contains("hidden")) {
    closeHeaderOpenAppMenu();
    return;
  }
  headerOpenApp.menu.replaceChildren();
  for (const app of workspaceActions.apps) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "header-open-app-menu-item";
    if (app.id === workspaceActions.selectedId) row.classList.add("active");
    row.title = t("nav.openInApp", { app: app.label });
    row.setAttribute("aria-label", t("nav.openInApp", { app: app.label }));
    const logo = document.createElement("span");
    logo.className = "header-open-app-logo";
    logo.setAttribute("aria-hidden", "true");
    sharedPopulateAppLogo(logo, app);
    const label = document.createElement("span");
    label.textContent = app.label;
    row.append(logo, label);
    row.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeHeaderOpenAppMenu();
      void openWorkspaceInApp(app);
    });
    headerOpenApp.menu.appendChild(row);
  }
  headerOpenApp.menu.classList.remove("hidden");
}

async function loadHeaderOpenApps() {
  // The shared controller loads, validates selection, and notifies listeners
  // (header refresh + Info panel row refresh).
  await workspaceActions.loadApps();
}

if (headerOpenApp.btn) {
  headerOpenApp.btn.addEventListener("click", (e) => {
    e.stopPropagation();
    void openWorkspaceInApp();
  });
}
if (headerOpenApp.toggle) {
  headerOpenApp.toggle.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleHeaderOpenAppMenu();
  });
}
document.addEventListener("click", () => closeHeaderOpenAppMenu());
void loadHeaderOpenApps();

// ═════════════════════════════════════
// Info panel (right column): workspace actions + Pi session tree
// ═════════════════════════════════════

const infoPanelEl = document.getElementById("info-panel");

/** Correlated request/response over the shared WS command channel. */
function wsRequest(command, timeoutMs = 15000, target = null) {
  // All runtime requests use v2 correlation. No legacy broker fallback exists.
  // An explicit target binds the command to a frozen routing triple so a
  // same-document adoption cannot retarget it mid-flight.
  return target
    ? wsClient.sendRuntime(command, target, { timeoutMs })
    : wsClient.sendRuntime(command, { timeoutMs });
}

/**
 * F2 adoption seam: the moment a new foreground identity is adopted, the
 * old Info tree stops belonging to the panel. Clear it (rows, selection,
 * expansion, pending locate, failure state) and repoint the file bar
 * synchronously; a visible panel enters loading and starts reading at
 * once instead of waiting for the snapshot. A hidden panel keeps the
 * cleared ownership — opening it re-reads. In-flight refreshes for the
 * previous identity are invalidated by the sequence bump.
 */
function beginInfoTreeForAdoptedSession(sessionFile) {
  if (!infoPanel) return;
  infoTreeSeq += 1;
  infoPanel.resetTreeForNewSession(sessionFile || "");
  if (infoPanelEl && !infoPanelEl.classList.contains("hidden")) {
    infoPanel.setTreeLoading(true);
    void refreshInfoTree();
    void sessionInsights?.refreshStats();
  } else {
    infoPanel.setTreeLoading(false);
  }
}

/** Authoritative light tree refresh (entries + leafId only, no chat re-render).
 * Upstream contract: prefer pi's live get_entries — the full tree WITH pi's
 * authoritative active leaf, so Resume/Edit flip the panel's active branch
 * immediately (the file's tip-derived leaf still points at the abandoned
 * branch until a new message lands). The host data plane reading the session
 * file is the fallback when the runtime cannot serve. Both sources return
 * the complete tree (verified against pi 0.84.2: get_entries ≈ full file). */
async function refreshInfoTree() {
  if (!infoPanel || !infoPanelEl || infoPanelEl.classList.contains("hidden")) return;
  if (wsClient.ws?.readyState !== 1) return;
  const target = wsClient.getRuntimeTarget();
  if (!target?.workspaceId || !target?.sessionId) return;
  const identity = captureForegroundIdentity();
  const seq = ++infoTreeSeq;
  const navSeq = treeNavSeq;
  const sessionKey = `${foregroundTripleOf(identity)}\n${localPathKey(identity.sessionFile)}`;
  if (infoTreeSessionKey !== sessionKey) {
    infoTreeSessionKey = sessionKey;
    // The tree on screen belongs to the previous session: clear it before
    // loading starts so it is never shown as the new session's history.
    // (Same-session refreshes keep their rows under the loading notice.)
    infoPanel.updateTree({ entries: [], leafId: null });
  }
  infoPanel.setTreeLoading(true);
  const historyMode = historyModeForTarget(
    target,
    mirrorActiveSessionFile,
    mirrorActivePiSessionId,
  );
  // A new host has not published this session's historyMode yet: wait for
  // the prepare/snapshot decision instead of guessing a tree source.
  if (historyMode === null) return;
  // A response paints only while its request still owns the panel: no newer
  // refresh started, and the frozen foreground identity is still current.
  // A stale completion neither paints nor touches loading/failure state.
  const isCurrent = () =>
    seq === infoTreeSeq && navSeq === treeNavSeq && isForegroundIdentityCurrent(identity);
  // A legacy tree cut by the host's budget cannot show the full session tree;
  // upgrade this foreground session to paged and let the metadata op reload.
  const upgradeIfTruncated = () => {
    if (!historyPagingCapable()) return false;
    if (
      upgradeLegacySessionToPaged(target, {
        sessionFile: mirrorActiveSessionFile,
        persistentSessionId: mirrorActivePiSessionId,
        identity,
      })
    ) {
      return true;
    }
    // A concurrent truncation source already upgraded this session: never
    // paint the stale truncated legacy tree over the paged one.
    return isPagedHistoryTarget(target, mirrorActiveSessionFile, mirrorActivePiSessionId);
  };
  let liveOkEmpty = false;
  let runtimeError = null;
  try {
    // Paged hosts serve the Info tree from the lightweight streaming metadata
    // op: projected previews/leaf only, no get_entries or full disk tree.
    if (historyMode === "paged") {
      try {
        const response = await transport.readSessionTreeMeta({
          workspaceId: target.workspaceId,
          sessionId: mirrorActivePiSessionId || target.sessionId,
          sessionFile: mirrorActiveSessionFile || null,
        });
        if (!isCurrent()) return;
        const tree = response?.tree;
        if (!Array.isArray(tree?.entries)) {
          throw new Error("read_session_tree_meta returned no entries");
        }
        sessionDebug.tree = {
          source: "session-file-meta",
          entries: tree.entries.length,
          session: target.sessionId,
          at: Date.now(),
        };
        infoPanel.updateTree({
          entries: tree.entries,
          leafId: tree.leafId ?? null,
          truncated: Boolean(tree.truncated) || Boolean(tree.damage),
        });
        return;
      } catch (error) {
        if (!isCurrent()) return;
        console.warn("[InfoPanel] tree refresh failed:", error);
        // No implicit full-tree fallback: clear stale rows and raise the
        // explicit failure notice instead of faking an empty history.
        infoPanel.updateTree({ entries: [], leafId: null });
        infoPanel.setTreeLoadFailed(true);
        return;
      }
    }
    // A session whose tree once exceeded a frame limit skips the runtime
    // get_entries attempt (a timeout-sized wait per refresh) and goes
    // straight to the budget-windowed disk source (Dr. Lin 2026-12-07).
    if (!oversizedTreeSessions.has(target.sessionId) || isLiveNavStaleDiskActiveFor(identity)) {
      try {
        const data = await wsRequest({ type: "get_entries" });
        if (!isCurrent()) return;
        if (data?.truncated === true || data?.tree?.truncated === true) {
          if (upgradeIfTruncated()) return;
        }
        if (Array.isArray(data?.entries) && data.entries.length > 0) {
          sessionDebug.tree = {
            source: "runtime",
            entries: data.entries.length,
            session: target.sessionId,
            at: Date.now(),
          };
          infoPanel.updateTree({ entries: data.entries, leafId: data.leafId ?? null });
          return;
        }
        if (Array.isArray(data?.entries)) {
          // A valid empty live tree is not yet proof of an empty history
          // (fresh spawn / wrong instance also answers empty) — the locked
          // file read below confirms or refutes it.
          liveOkEmpty = true;
        } else {
          throw new Error("Runtime get_entries returned no entries");
        }
      } catch (error) {
        runtimeError = error;
        if (!isCurrent()) return;
      }
    }
    if (!isCurrent()) return;
    if (isLiveNavStaleDiskActiveFor(identity)) {
      // Pi's branch moved, but the disk tip may still be on the abandoned branch.
      infoPanel.updateTree({ entries: [], leafId: null });
      infoPanel.setTreeLoadFailed(true);
      return;
    }
    try {
      const response = await wsClient.sendData("read_session_tree", {
        workspaceId: target.workspaceId,
        // With a confirmed file the read is LOCKED to it — the host
        // validates the file's header against pi's persistent session
        // id (never the route runtime id) and refuses to silently
        // rescan for another file. No confirmed file yet (cold start)
        // keeps the bucket lookup by the same persistent id.
        sessionId: mirrorActivePiSessionId || target.sessionId,
        sessionFile: mirrorActiveSessionFile || undefined,
        view: "info",
      });
      if (!isCurrent()) return;
      const tree = response?.tree;
      if (tree?.truncated === true && upgradeIfTruncated()) return;
      const entries = tree?.entries;
      if (Array.isArray(entries)) {
        // Any successful read is a confirmed history — including an empty
        // one (header-only file), which paints the empty state.
        sessionDebug.tree = {
          source: "session-file",
          entries: entries.length,
          session: target.sessionId,
          at: Date.now(),
        };
        // The live attempt died on frame-limit evidence (explicit rejection
        // or a full timeout) while the budget-windowed disk read succeeded:
        // the tree cannot cross the live frames, so later refreshes skip the
        // runtime source entirely. Quick RPC failures and fresh-spawn empty
        // entries keep retrying the live source.
        if (runtimeError && isTreeFrameLimitError(String(runtimeError?.message ?? ""))) {
          oversizedTreeSessions.add(target.sessionId);
        }
        infoPanel.updateTree({
          entries,
          leafId: tree?.leafId ?? null,
          truncated: Boolean(tree?.truncated),
        });
        return;
      }
      throw new Error("read_session_tree returned no entries");
    } catch (fileError) {
      if (!isCurrent()) return;
      const runtimeText = String(runtimeError?.message ?? runtimeError ?? "");
      const fileText = String(fileError?.message ?? fileError);
      // Frame-limit evidence on either source means the tree cannot cross
      // the frames: remember the session so later refreshes skip the runtime
      // attempt instead of re-paying it every refresh.
      if (isTreeFrameLimitError(runtimeText) || isTreeFrameLimitError(fileText)) {
        oversizedTreeSessions.add(target.sessionId);
      }
      // Confirmed-empty only: pi answered a valid empty live tree AND no
      // file has been confirmed for this session yet (brand-new chat whose
      // JSONL does not exist). Every other double failure is an explicit
      // failure state — never the empty state, and never decided by
      // matching error-message substrings.
      if (liveOkEmpty && !identity.sessionFile && !mirrorActiveSessionFile) {
        infoPanel.updateTree({ entries: [], leafId: null });
        return;
      }
      console.warn("[InfoPanel] tree refresh failed:", runtimeError, fileError);
      // History exists but is unreadable (e.g. corrupt after compaction):
      // never keep the previous tree on the panel (Dr. Lin 2026-12-07) —
      // clear the rows, then raise the failure notice over the empty panel.
      infoPanel.updateTree({ entries: [], leafId: null });
      infoPanel.setTreeLoadFailed(true);
    }
  } finally {
    // Only the newest request owns the indicator: a stale completion must
    // not clear the loading state of the request that superseded it. This
    // also runs while the panel is hidden, so closing mid-load still ends
    // in a cleared state.
    if (seq === infoTreeSeq) infoPanel.setTreeLoading(false);
  }
}

/** After an explicit tree navigation (Resume / Edit), pi's active branch is
 * the authority — but the session file's last-message tip chain still points
 * at the OLD branch until a new message lands, so the disk fallback would
 * resurrect it. Re-anchor from pi's live flat entries: walk the new leaf's
 * ancestor path, rebuild the transcript source WITH entry ids (locate keeps
 * working), and let the snapshot render's tie-break keep this render. */
function frozenBridgeOptions(identity) {
  return {
    target: {
      workspaceId: identity.workspaceId,
      sessionId: identity.sessionId,
      instanceId: identity.instanceId,
    },
    beforeSend: () => {
      if (!isForegroundIdentityCurrent(identity)) {
        throw new Error("stale foreground identity");
      }
    },
  };
}

async function reanchorAfterTreeNavigation(identity = captureForegroundIdentity()) {
  const target = wsClient.getRuntimeTarget();
  if (!target?.workspaceId || !target?.sessionId) return;
  clearNavigationIndex();
  if (isPagedHistoryForeground()) {
    diskHistory = null;
    void refreshPagedNavigation();
    await resyncPagedHistoryForBranch();
    if (
      isForegroundIdentityCurrent(identity) &&
      infoPanel &&
      !infoPanelEl?.classList.contains("hidden")
    ) {
      void refreshInfoTree();
    }
    return;
  }
  diskHistory = null;
  const navSeq = treeNavSeq;
  try {
    const live = await wsRequest({ type: "get_entries" }, 15000, {
      workspaceId: identity.workspaceId,
      sessionId: identity.sessionId,
      instanceId: identity.instanceId,
    });
    if (!isForegroundIdentityCurrent(identity) || navSeq !== treeNavSeq) return;
    const entries = Array.isArray(live?.entries) ? live.entries : [];
    const leafId = typeof live?.leafId === "string" ? live.leafId : null;
    // leafId null is the valid root-before empty path, not a failure.
    if (entries.length > 0) {
      const byId = new Map(entries.filter((e) => typeof e?.id === "string").map((e) => [e.id, e]));
      const activeIds = new Set();
      let cursor = byId.get(leafId);
      while (cursor && !activeIds.has(cursor.id)) {
        activeIds.add(cursor.id);
        cursor = typeof cursor.parentId === "string" ? byId.get(cursor.parentId) : undefined;
      }
      const pathEntries = entries.filter((e) => activeIds.has(e?.id));
      const keyFile = identity.sessionFile || mirrorActiveSessionFile;
      diskHistory = {
        key: legacyDiskHistoryKey(identity, keyFile),
        fileUnknown: !keyFile,
        liveNavSeq: navSeq,
        messages: pathEntries
          .filter((e) => e.type === "message" && e.message)
          .map((e) => ({ ...e.message, entryId: e.id })),
      };
      if (leafId) renderTranscriptEntries(pathEntries, { leafId });
      // The panel's active path must follow pi's live leaf: read_session_tree
      // derives its leaf from the file tip, which still points at the
      // abandoned branch until a new message lands on the resumed one.
      if (leafId) infoPanel?.updateTree({ entries, leafId });
    }
  } catch (_error) {
    // Live entries unavailable (e.g. temporary runtime): the plain snapshot
    // below still renders the correct branch, just without anchors.
  }
  if (isForegroundIdentityCurrent(identity) && navSeq === treeNavSeq) wsClient.requestSnapshot();
}

/** Resume an inactive branch: explicit Pi-native leaf switch, never a scroll. */
async function handleResumeBranch(entryId) {
  if (state.isStreaming) {
    messageRenderer.renderError(t("infoPanel.actionWhileStreaming"));
    return;
  }
  if (!canUseSessionControl()) {
    messageRenderer.renderError(t("infoPanel.actionDesktopOnly"));
    return;
  }
  const identity = captureForegroundIdentity();
  try {
    // Upstream contract: tree navigation rides the /picot-config bridge
    // (extension → pi ctx.navigateTree). A native `navigate_tree` RPC does
    // not exist in pi 0.84.2. The frozen identity binds dispatch and every
    // post-ack UI effect; a stale ack changes nothing on screen.
    await bridgeData(
      "navigate_tree",
      { targetId: entryId, summarize: false },
      frozenBridgeOptions(identity),
    );
    if (!isForegroundIdentityCurrent(identity)) return;
    markLiveNavStaleDisk(identity);
    // Per the design, resuming clears the composer because the old branch's
    // unsent input does not belong to the resumed branch. C4: the branch's
    // stored draft must go too, or C3's restore paths could resurrect it.
    messageInput.value = "";
    resizeComposerInput();
    void composerDraftStore.clear(composerIdentity());
    await reanchorAfterTreeNavigation(identity);
  } catch (err) {
    if (!isForegroundIdentityCurrent(identity)) return;
    messageRenderer.renderError(t("errors.treeNavigateFailed", { error: err }));
  }
}

// Passive per-turn trace: reads runtime frames the app already receives, so
// nothing is re-run and no model is asked anything. Spans are keyed per
// runtime target; the analysis panel merges this live trace with turns
// rebuilt from the saved session file (see loadHistoryTurnsForTarget).
const turnTrace = createTurnTraceRecorder();

/**
 * Rebuild this session's earlier turns for the task debugger. Same two
 * sources as the Info panel tree, for the same reason: pi owns the live
 * entry list, and the saved file answers when the runtime cannot. A session
 * that never persisted a file has no history turns - only live ones.
 */
async function loadHistoryTurnsForTaskDebugger() {
  const target = wsClient.getRuntimeTarget();
  const sessionId = target?.sessionId;
  if (!target?.workspaceId || !sessionId) return [];
  try {
    // Oversized sessions skip the live attempt — the tree cannot cross the
    // frame limit (same rule as the Info panel tree) — and rebuild from the
    // budget-windowed disk read below.
    if (!oversizedTreeSessions.has(sessionId)) {
      const data = await wsRequest({ type: "get_entries" });
      if (Array.isArray(data?.entries) && data.entries.length > 0) {
        if (wsClient.getRuntimeTarget()?.sessionId !== sessionId) return [];
        return buildTurnsFromEntries(data.entries, { target, leafId: data.leafId ?? null });
      }
      throw new Error("Runtime get_entries returned no entries");
    }
  } catch {
    if (!mirrorActiveSessionFile) return [];
  }
  const response = await wsClient
    .sendData("read_session_tree", { workspaceId: target.workspaceId, sessionId })
    .catch(() => null);
  if (wsClient.getRuntimeTarget()?.sessionId !== sessionId) return [];
  return buildTurnsFromEntries(response?.tree?.entries ?? [], {
    target,
    leafId: response?.tree?.leafId ?? null,
  });
}

// analyzeWithAi stays null: v3 has no throwaway-session spawn surface, and
// the mechanical timing/failure report needs no model round-trip.
// Task-completion OS notifications. The enabled flag is DB-backed
// (Settings → General, preferences table); the sync cache avoids an async
// round-trip per runtime frame.
let taskNotificationsEnabled = true;
const taskNotifications = createTaskNotifications(wsClient, () => taskNotificationsEnabled);

const taskAnalysis = infoPanelEl
  ? createSessionTaskAnalysis({
      getTurns: () => turnTrace.getTurns(wsClient.getRuntimeTarget()),
      loadHistoryTurns: loadHistoryTurnsForTaskDebugger,
      t,
    })
  : null;

if (infoPanelEl) {
  // Created before the InfoPanel that mounts its section element.
  infoPanel = new InfoPanel({
    panel: infoPanelEl,
    t,
    onNavigateLeaf: (entryId) => void handleResumeBranch(entryId),
    onSelectEntry: (entryId) => selectInfoEntry(entryId),
    isStreaming: () => state.isStreaming,
    // P2: a gate-folded turn reveals before the Info row locates its anchor.
    ensureEntryMounted: (entryId) => ensureEntryMounted(entryId),
    scrollContainer: messagesContainer,
    scrollHeaderEl: headerEl,
    scrollOwner: messagesScrollOwner,
    taskAnalysis,
  });
}

setSessionInfoTabAvailable(sessionInfoTabAvailable);

// Restore file sidebar state
const fileSidebarIsOpen = localStorage.getItem("pi-studio-file-sidebar") === "open";
fileSidebarToggle.setAttribute("aria-pressed", String(fileSidebarIsOpen));
if (fileSidebarIsOpen) {
  fileSidebar.classList.remove("collapsed");
  // Restore the previously selected sidebar tab (Files or Git) so a reopen
  // after close returns to the view the user left on. Defaults to Files.
  setFileSidebarTab(
    localStorage.getItem(FILE_SIDEBAR_TAB_STORAGE_KEY) === "git"
      ? "git"
      : localStorage.getItem(FILE_SIDEBAR_TAB_STORAGE_KEY) === "info"
        ? "info"
        : "files",
  );
  if (!gitPanelElement.classList.contains("hidden")) {
    // setFileSidebarTab already requests Git status when the Git tab is
    // restored; for Files, refresh the browser as before.
  } else {
    refreshFileBrowserForWorkspace(getCurrentWorkspacePath(), { force: true });
  }
}

// Resizable sidebars — drag handle on inner edge, persisted to localStorage.
// maxWidth is a function: the cap moves with the window and with the sibling
// panels, so the chat column keeps --chat-min no matter how the panels are set.
createMainSidebarResizer(sidebarEl, {
  maxWidth: () => Math.min(500, sidePanelMaxWidth(sidebarEl)),
});
createSidebarResizer({
  sidebarEl: fileSidebar,
  side: "right",
  storageKey: "picot-file-sidebar-width",
  minWidth: 200,
  maxWidth: () => Math.min(500, sidePanelMaxWidth(fileSidebar)),
});

// ═══════════════════════════════════════
// Focus tracking for tab title notifications
// ═══════════════════════════════════════

window.addEventListener("focus", () => {
  hasFocus = true;
  unreadCount = 0;
  document.title = originalTitle;
  // The result may already be on screen: becoming focused is what turns it
  // into a "view" (spec §2.2.1), so the lights and the confirmation are
  // re-evaluated now rather than on the next unrelated event.
  sessionTabsUi?.render();
});

window.addEventListener("blur", () => {
  hasFocus = false;
});

// Reconnect WebSocket when returning to the app (iOS suspends WS connections)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && wsClient.ws?.readyState !== WebSocket.OPEN) {
    console.log("[App] Returning to app, reconnecting...");
    wsClient.forceReconnect();
  }
});

// ═══════════════════════════════════════
// Conversation navigator rail (Codex-style)
// ═══════════════════════════════════════

// Legacy replay indexes the full transcript, including folded turns. Paged
// history gets its complete index separately; neither index owns DOM nodes.
const turnRegistry = new Map();
const turnAnchors = new Map();
let pageHistoryActive = false;
let pagedNavigationTurns = [];
let navigationSeq = 0;
let navigationKey = null;

function registerTurn({ mountedElement, ...entry }) {
  const existing = turnRegistry.get(entry.id);
  if (mountedElement) turnAnchors.set(entry.id, mountedElement);
  turnRegistry.set(entry.id, {
    ...existing,
    ...entry,
    promptPreview: entry.promptPreview ?? existing?.promptPreview ?? "",
    answerPreview: entry.answerPreview ?? existing?.answerPreview ?? "",
    entryId: entry.entryId ?? existing?.entryId ?? null,
    get mountedElement() {
      return turnAnchors.get(entry.id);
    },
  });
  convNav?.refresh();
}

function registryTurns() {
  return pageHistoryActiveForForeground() ? pagedNavigationTurns : [...turnRegistry.values()];
}

function clearNavigationIndex() {
  navigationSeq += 1;
  navigationKey = null;
  pagedNavigationTurns = [];
  turnRegistry.clear();
  turnAnchors.clear();
  convNav?.reset();
}

async function refreshPagedNavigation() {
  if (!pageHistoryActiveForForeground()) return;
  const identity = captureForegroundIdentity();
  const sessionFile = pageHistory.identity.sessionFile;
  if (!sessionFile || identity.sessionId !== pageHistory.identity.sessionId) return;
  const sessionId = mirrorActivePiSessionId || identity.sessionId;
  const key = JSON.stringify([
    identity.seq,
    sessionFile,
    sessionId,
    pageHistory.identity.branchGeneration,
    pageHistory.anchor?.leafId,
  ]);
  if (navigationKey === key) return;
  navigationKey = key;
  const seq = ++navigationSeq;
  const current = () => seq === navigationSeq && isForegroundIdentityCurrent(identity);
  try {
    const turns = await readSessionNavigationIndex(
      (continuation) =>
        wsClient.sendData("read_session_navigation", {
          workspaceId: identity.workspaceId,
          sessionId,
          sessionFile,
          ...continuation,
        }),
      current,
    );
    if (!turns || !current()) return;
    pagedNavigationTurns = turns.map((turn) => ({
      ...turn,
      id: turn.entryId,
      get mountedElement() {
        return turnAnchors.get(turn.entryId);
      },
    }));
    convNav.refresh();
  } catch (error) {
    if (!current()) return;
    navigationKey = null;
    pagedNavigationTurns = [];
    convNav.reset();
    if (error?.code !== "leaf_unknown")
      console.warn("[History] Navigation index unavailable:", error);
  }
}

/** Reveal turns so that turn index `turnIdx` is mounted; shared by the rail
 *  jump seam and the Info-panel entry seam. No-op when the gate is open. */
function revealTurnsUpTo(turnIdx) {
  const gate = historyGate;
  if (!gate?.control?.isConnected || !gate.renderTurn) return;
  if (turnIdx < 0 || turnIdx >= gate.turnCount) return;
  const needed = gate.turnCount - turnIdx; // turns from turnIdx to the end
  const previous = gate.revealedCount;
  gate.revealedCount = Math.max(gate.revealedCount, needed);
  const from = Math.max(0, gate.turnCount - gate.revealedCount);
  const to = gate.turnCount - previous;
  if (to > from) {
    const fragment = document.createDocumentFragment();
    for (let i = from; i < to; i++) gate.renderTurn(gate.turns[i], fragment);
    revealTurnFragment(fragment);
  }
}

// P2/P5 seam: a folded turn reveals through the gate, then its mounted
// element resolves for the rail's jump. Registry-mounted turns short-circuit.
function ensureTurnMounted(turnId) {
  if (pageHistoryActiveForForeground()) {
    return locatePagedEntry(turnId, { scroll: false }).then(
      (element) => element?.closest("[data-turn-id]") ?? element,
    );
  }
  const existing = turnAnchors.get(turnId);
  if (existing?.isConnected) return existing;
  const index = registryTurns().findIndex((turn) => turn.id === turnId);
  if (index >= 0) revealTurnsUpTo(index);
  return turnAnchors.get(turnId) ?? null;
}

/** Entry-id seam: any entry (user, answer, folded retry) reveals its turn. */
function findTranscriptEntryAnchor(entryId) {
  return [...messagesElement.querySelectorAll("[data-entry-id]")].find(
    (element) => element.dataset.entryId === entryId,
  );
}

function ensureEntryMounted(entryId) {
  if (typeof entryId !== "string" || !entryId) return null;
  if (pageHistoryActiveForForeground()) {
    return locatePagedEntry(entryId).then((element) => element && { element, scrolled: true });
  }
  const existing = findLegacyEntryAnchor(entryId);
  if (existing) return existing;
  const target = wsClient.getRuntimeTarget();
  const identity = captureForegroundIdentity();
  if (!identity.sessionFile || historyModeForTarget(target) !== "legacy") return null;
  const loading = maybeFetchLegacyDiskHistory(target, identity.sessionFile);
  return loading?.then(() =>
    isForegroundIdentityCurrent(identity) ? findLegacyEntryAnchor(entryId) : null,
  );
}

function findLegacyEntryAnchor(entryId) {
  if (!sameLocalPath(renderedTranscriptFile, mirrorActiveSessionFile)) return null;
  if (
    isLiveNavStaleDiskActiveFor(captureForegroundIdentity()) &&
    diskHistory?.liveNavSeq !== treeNavSeq
  ) {
    return null;
  }
  const existing = findTranscriptEntryAnchor(entryId);
  if (existing) return existing;
  const gate = historyGate;
  if (!gate) return null;
  const idx = gate.messageEntryIds.indexOf(entryId);
  if (idx < 0) return null;
  const turnIdx = gate.turns.findIndex(([start, end]) => idx >= start && idx < end);
  if (turnIdx < 0) return null;
  revealTurnsUpTo(turnIdx);
  return (
    findTranscriptEntryAnchor(entryId) ??
    findTranscriptEntryAnchor(gate.messageEntryIds[gate.turns[turnIdx][0]])
  );
}

const convNav = createConversationNav({
  navEl: convNavEl,
  trackEl: convNavTrack,
  tooltipEl: convNavTooltip,
  tooltipQEl: convNavTooltipQ,
  tooltipAEl: convNavTooltipA,
  tooltipSepEl: convNavTooltipSep,
  container: messagesContainer,
  headerEl,
  getTurns: registryTurns,
  ensureTurnMounted,
  onSelectTurn: (turn) => {
    if (turn.mountedElement?.isConnected) flashJumpHighlight(turn.mountedElement);
    if (turn.entryId) selectInfoEntry(turn.entryId, { scroll: true });
  },
  scrollOwner: messagesScrollOwner,
  t,
});

function jumpToPreviousUserMessage() {
  const idx = convNav.getActiveIndex();
  if (idx > 0) void convNav.jumpTo(idx - 1);
}

// Jumps to the next conversation's user message. At (or past) the last turn
// it scrolls all the way to the bottom instead — so the full final reply is
// visible without an extra click.
function jumpToNextConversationOrBottom() {
  const turns = registryTurns();
  const nextIdx = convNav.getActiveIndex() + 1;
  if (nextIdx <= turns.length - 1) {
    void convNav.jumpTo(nextIdx);
  } else {
    messagesScrollOwner.followBottom();
    scrollBottomBadge.classList.add("hidden");
  }
}

// ── Scroll wiring: the new-message badge stays distance-based; the rail
// owns its own coalesced spy (module) and refreshes via mutation/resize.
messagesContainer.addEventListener("scroll", () => {
  const threshold = 150;
  const atBottom =
    messagesContainer.scrollHeight - messagesContainer.scrollTop - messagesContainer.clientHeight <
    threshold;
  isScrolledUp = !atBottom;
  if (atBottom) scrollBottomBadge.classList.add("hidden");
  // The jump-to-bottom button is position-driven only (Paseo semantics);
  // new messages stay the badge's job.
  // In a located older paged window it also means "return to the latest page",
  // so it stays available even when the older window is scrolled to its end.
  const olderPagedWindow = pageHistoryActiveForForeground() && pageHistory.atLatest === false;
  scrollBottomBtn?.classList.toggle("hidden", atBottom && !olderPagedWindow);
});
window.addEventListener("resize", () => convNav.refresh());

function flashJumpHighlight(target) {
  target.classList.remove("message-jump-highlight");
  void target.offsetWidth; // force reflow so re-triggering the animation replays
  target.classList.add("message-jump-highlight");
  target.addEventListener("animationend", () => target.classList.remove("message-jump-highlight"), {
    once: true,
  });
}

function selectInfoEntry(entryId, { scroll = false } = {}) {
  infoPanel?.selectEntry(entryId);
  if (scroll) infoPanel?.scrollToSelectedEntry();
}

// ── Session fork via "Fork from here" button on user messages ──────────────
// Tool-card file references dispatch "previewfile" bubbles from the message
// container; open (or refresh) the file preview for that path.
messagesContainer.addEventListener("previewfile", (event) => {
  const path = event.detail?.path;
  if (path) void filePreviewFollow.openPath(path).catch(() => {});
});
// Turn file chips open the working-tree diff; the trailing control opens the full file.
messagesContainer.addEventListener("click", (event) => {
  const preview = event.target.closest(".turn-files-open-file");
  if (preview?.dataset.path) {
    event.stopPropagation();
    void filePreviewFollow.openPath(preview.dataset.path).catch(() => {});
    return;
  }
  const row = event.target.closest(".turn-files-row");
  if (!row?.dataset.path) return;
  event.stopPropagation();
  if (row.dataset.open === "preview") {
    void filePreviewFollow.openPath(row.dataset.path).catch(() => {});
  } else {
    void turnFileOpener.open(row.dataset.path);
  }
});
messagesContainer.addEventListener("messagefork", async (e) => {
  const { entryId, text } = e.detail || {};
  if (!entryId) return;
  if (state.isStreaming) {
    messageRenderer.renderError(t("infoPanel.actionWhileStreaming"));
    return;
  }
  if (!canUseSessionControl()) {
    messageRenderer.renderError(t("infoPanel.actionDesktopOnly"));
    return;
  }
  // F1: buttons in a stale transcript (painted for another file than the
  // foreground one) must never dispatch into the new route.
  const identity = captureForegroundIdentity();
  if (identity.renderedFile && !sameLocalPath(identity.renderedFile, mirrorActiveSessionFile))
    return;
  const btn = e.target.closest(".message-fork-btn");
  if (btn) {
    btn.disabled = true;
    btn.classList.add("forking");
  }
  try {
    // pi forks natively in-place (same process/port) and emits
    // `session_start { reason: "fork" }`; the canonical snapshot requested
    // below re-renders the forked history and updates routing. We also nudge
    // the sidebar so the new forked session file appears in the list.
    const result = await wsRequest({ type: "fork", entryId }, 15000, {
      workspaceId: identity.workspaceId,
      sessionId: identity.sessionId,
      instanceId: identity.instanceId,
    });
    if (result?.cancelled || !isForegroundIdentityCurrent(identity)) return;
    refreshSidebarAfterUserPrompt();
    // Legacy history ignores session_leaf; the snapshot adopts the forked file.
    wsClient.requestSnapshot();
    // Design: after a fork the composer is prefilled with the forked user
    // message's text, awaiting edits — never auto-sent. Deferred to the
    // post-fork mirror_sync because the snapshot restores the new file's
    // (empty) draft after this ack, which would wipe an immediate prefill.
    if (typeof text === "string" && text) {
      pendingPostSyncComposer = { text, previousSessionFile: activeUiSessionFile };
      messageInput.focus();
    }
  } catch (err) {
    if (!isForegroundIdentityCurrent(identity)) return;
    messageRenderer.renderError(t("errors.forkFailed", { error: err }));
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove("forking");
    }
  }
});

// Edit-and-branch: pi's native /tree select on a user message — the leaf
// moves to that entry's parent and the original prompt lands in the composer;
// only the user's submit creates the sibling branch.
messagesContainer.addEventListener("messageedit", async (e) => {
  const { entryId, text } = e.detail || {};
  if (!entryId) return;
  if (state.isStreaming) {
    messageRenderer.renderError(t("infoPanel.actionWhileStreaming"));
    return;
  }
  if (!canUseSessionControl()) {
    messageRenderer.renderError(t("infoPanel.actionDesktopOnly"));
    return;
  }
  const identity = captureForegroundIdentity();
  if (identity.renderedFile && !sameLocalPath(identity.renderedFile, mirrorActiveSessionFile))
    return;
  const btn = e.target.closest(".message-edit-btn");
  if (btn) btn.disabled = true;
  try {
    // Dispatches /picot-config navigate_tree → pi ctx.navigateTree(userEntry):
    // leaf = the user entry's parent, editorText = the original prompt. The
    // old branch's descendants become the Info tree's inactive branch.
    // Frozen identity binds dispatch; a stale ack neither prefills nor
    // re-anchors the session that replaced this one.
    await bridgeData(
      "navigate_tree",
      { targetId: entryId, summarize: false },
      frozenBridgeOptions(identity),
    );
    if (!isForegroundIdentityCurrent(identity)) return;
    markLiveNavStaleDisk(identity);
    if (typeof text === "string") {
      messageInput.value = text;
      resizeComposerInput();
      messageInput.focus();
    }
    await reanchorAfterTreeNavigation(identity);
  } catch (err) {
    if (!isForegroundIdentityCurrent(identity)) return;
    messageRenderer.renderError(t("errors.treeNavigateFailed", { error: err }));
    if (btn) btn.disabled = false;
  }
});

function showNewMessageBadge() {
  if (isScrolledUp) {
    scrollBottomBadge.classList.remove("hidden");
  }
}

// ═══════════════════════════════════════
// WebSocket event handlers
// ═══════════════════════════════════════

wsClient.addEventListener("connected", () => {
  updateConnectionStatus("connected");
  // Fetch model context window size for token % display
  setTimeout(fetchContextWindow, 1000);
  // Terminal reattachment is triggered after owner_bootstrap supplies the
  // current workspace generation. Sending before that token is known would
  // make a cross-workspace reload use generation zero.
});

wsClient.addEventListener("disconnected", () => {
  updateConnectionStatus("disconnected");
  sidebar.clearStreaming();

  // If the streaming state is still true 3 s after disconnect (pi likely
  // crashed — agent_end won't re-fire after reconnect), unlock the UI.
  // Brief intentional reconnects (Case 1 session switch) complete in < 100 ms
  // so they are unaffected by the 3-second gate.
  setTimeout(() => {
    if (wsClient.connectionState !== "open" && state.isStreaming) {
      state.setStreaming(false);
      showTypingIndicator(false);
      updateUI();
      // The run's agent_end will never re-fire; settle the live turn so no
      // spinner or 1s status timer survives the disconnect.
      if (activeTurn) settleLiveTurn();
    }
  }, 3000);
});

wsClient.addEventListener("reconnectFailed", () => {
  updateConnectionStatus("disconnected");
  messageRenderer.renderError(t("errors.connectionLost"));
});

wsClient.addEventListener("runtimeError", (e) => {
  const { requestId, code, message } = e.detail || {};
  if (!requestId || !promptDelivery.get(requestId)) return;
  promptDelivery.rejectByRequestId(requestId, { code, message });
});

// A task-completion OS notification was clicked. Inside the app the click is
// routed by the app-side Rust executor (multi-window §7's single decision
// point): this window is a passive receiver, or every window would move. A
// plain browser tab — no app process to decide — keeps the self-routing
// fallback (the __TAURI__ presence check mirrors the daemon section's
// ipcAvailable idea).
wsClient.addEventListener("notificationActivated", (e) => {
  if (window.__TAURI__) return;
  const { sessionFile, cwd } = e.detail || {};
  if (!sessionFile) return;
  // Re-selecting the already-active session would bump restore tokens and
  // can disturb a live turn; the click's only job is bringing it to view.
  if (wsClient.getRuntimeTarget()?.sessionId === sessionFile) return;
  if (wsClient.connectionState !== "open") return;
  try {
    void handleSessionSelection({ filePath: sessionFile, cwd: cwd || undefined });
  } catch (error) {
    console.error("[Notifications] failed to route to the finished session:", error);
  }
});

// The receiving half of the Rust executor's picks (multi-window §7): rule 2's
// in-window navigation and rule 3's open-chain request arrive as DOM events.
setupNotificationWindowEvents({
  handleSessionSelect,
  transport,
  onNotice: (message) => {
    if (typeof messageRenderer?.renderSystemMessage === "function") {
      messageRenderer.renderSystemMessage(message);
    }
  },
});

wsClient.addEventListener("runtimeEvent", (e) => {
  const frame = e.detail;
  if (!frame?.event) return;
  // Exact-target runtime loss invalidates the Remote terminal binding; a late
  // event from an older instance leaves a newer binding alone (plan §4).
  remoteTerminal?.handleRuntimeEvent(frame);
  // M3 mutual exclusion: OAuth envelopes are consumed first and never reach
  // the config gateway or chat rendering; config responses follow.
  if (oauthGateway.consumeFrame(frame)) return;
  if (consumeConfigResponseFrame(configGateway, frame)) return;
  if (subagentActivityPoller.consumeFrame(frame)) return;
  // Fired for foreground AND background runtimes: a task that finishes while
  // its window is not focused is exactly the case an OS notification covers.
  // Runs after the consume gates so OAuth/config envelopes never pair here.
  taskNotifications.handleRuntimeFrame(frame);
  handleRPCEvent({
    ...frame.event,
    __target: frame.target,
    __sequence: frame.sequence,
  });
});

// Any successful runtime round-trip to the CURRENT triple is the same
// liveness proof a foreground snapshot provides. Snapshots remain the
// primary opener, but rare orderings can strand a live runtime unproven —
// a snapshot classified background after a rapid switch, a restarted
// runtime whose flow never re-snapshots — and every config call then dies
// as "timed out waiting for runtime". Strict full-triple match: a reply
// bound to another runtime never opens this gate.
wsClient.addEventListener("controlResponse", (e) => {
  const detail = e.detail || {};
  if (detail.type !== "runtime_response" || detail.ok === false || !detail.target) return;
  const current = wsClient.getRuntimeTarget();
  if (
    current &&
    detail.target.workspaceId === current.workspaceId &&
    detail.target.sessionId === current.sessionId &&
    (detail.target.instanceId ?? "") === (current.instanceId ?? "") &&
    ownsRuntimeFrame(current)
  ) {
    configReadiness.noteForegroundSnapshot("runtime-response");
  }
});

/**
 * Whether a runtime frame may count as evidence about THIS window's runtime. A
 * take-over rebinds owner and generation but leaves the triple intact
 * (host_server / native_pi_manager), so a deposed window's frames are
 * byte-identical to foreground ones: identity decides, never the triple.
 */
function ownsRuntimeFrame(frameTarget) {
  if (sessionTabs?.isProjectMirror(frameTarget?.workspaceId)) return false;
  // §8: a classic window's mirrored session is another window's now. Its frames
  // still arrive and still render, but they prove nothing this window may act on.
  return !classicControlMirror.isMirrored(frameTarget?.sessionId);
}

// Host-published task facts (spec §2.2.3), desktop windows only: the blocking
// dialog COUNT (never a body), whether the session runs, the newest result
// version and whether anyone viewed it. A view confirmation comes back as such
// a fact — there is no separate "viewed" push to trust.
wsClient.addEventListener("taskFact", (e) => {
  taskStatus.noteTaskFact(e.detail || {});
  // Rendering re-evaluates the activated session, which confirms the new
  // version at once (spec §2.2.5): no blue flash, no focus requirement.
  sessionTabsUi?.render();
});

// A project's control moved to another window (design §5, host take-over):
// this window stops acting on it and only watches. This broadcast is the ONLY
// source of mirror state — no error text is ever read for it.
let controlRequestWorkspaceId = null;
wsClient.addEventListener("projectControlChanged", (e) => {
  const workspaceId = canonicalWorkspaceId({ workspaceId: e.detail?.workspaceId });
  if (!workspaceId) return;
  // This window's own select answers with the same event while it is still in
  // flight: that one is this window GAINING control, not losing it.
  if (controlRequestWorkspaceId === workspaceId) return;
  // Classic mode (design §8): one session per window, so the mirror is keyed by
  // session and held here — there is no tab controller to hold it. The event of
  // this window's own take-back select is skipped: it is GAINING control.
  const sessionId = e.detail?.sessionId;
  if (!tabsInterfaceMounted && sessionId && sessionId === wsClient.getRuntimeTarget()?.sessionId) {
    if (classicTakeBackSessionId !== sessionId) {
      classicControlMirror.mark(sessionId);
      updateUI();
    }
    return;
  }
  sessionTabs?.setProjectMirror(workspaceId, true);
  sessionTabsUi?.render();
  updateUI();
});

// The holder window's tab set, pushed as a fact (design §7). A mirror paints
// what is actually open — a tab opened or closed elsewhere appears or goes
// here at once, instead of waiting for focus to take the project back. Only a
// mirror of THAT project reacts; a window holding its own project ignores it,
// because its set is its own. Nothing is adopted or saved: a mirror watches.
wsClient.addEventListener("projectTabsChanged", (e) => {
  const workspaceId = canonicalWorkspaceId({ workspaceId: e.detail?.workspaceId });
  if (!workspaceId || !sessionTabs?.isProjectMirror(workspaceId)) return;
  const previousActive = sessionTabs.view().activeSessionId;
  const previousRoute = wsClient.getRuntimeTarget();
  sessionTabs.adoptRemoteSet({
    workspaceId,
    tabs: e.detail?.tabs,
    activeSessionId: e.detail?.activeSessionId,
  });
  // §7: the holder switched tabs, so the session this mirror paints moved with
  // it. Its runtime is already live in the holder and emits nothing on a
  // switch, so nothing would ever reach this window: read its state here.
  const activeSessionId = sessionTabs.view().activeSessionId;
  if (activeSessionId && activeSessionId !== previousActive) {
    // Only an actual foreground route-target change counts as an activation.
    if (
      (previousRoute?.sessionId ?? null) !== activeSessionId ||
      (previousRoute?.workspaceId &&
        normalizedWorkspaceId(previousRoute.workspaceId) !== normalizedWorkspaceId(workspaceId))
    ) {
      noteForegroundActivation();
    }
    followMirroredActiveSession(workspaceId, activeSessionId);
  }
  sessionTabsUi?.render();
});

wsClient.addEventListener("hostError", (event) => {
  if (event.detail?.code !== "event_sequence_gap") return;
  if (!pageHistoryActiveForForeground()) return;
  // The socket reports a missed runtime-event burst as an error frame, not a
  // runtime_event. Route it into the paged live state so the tail is rebuilt
  // from disk instead of silently showing a stale active turn.
  handlePagedLeafEvent({ type: "event_sequence_gap" });
});

wsClient.addEventListener("runtimeSnapshot", (e) => {
  const frame = e.detail;
  const snapshotState = frame?.state || {};
  const pi = snapshotState.pi && typeof snapshotState.pi === "object" ? snapshotState.pi : {};
  const snapshotTarget = frame?.target;
  const currentTarget = wsClient.getRuntimeTarget();
  const isBackgroundSnapshot =
    snapshotTarget &&
    currentTarget &&
    (snapshotTarget.workspaceId !== currentTarget.workspaceId ||
      snapshotTarget.sessionId !== currentTarget.sessionId ||
      snapshotTarget.instanceId !== currentTarget.instanceId);
  if (isBackgroundSnapshot) {
    const sessionFile = pi.sessionFile || snapshotTarget.sessionId;
    if (sessionFile) sidebar.setStreaming(sessionFile, Boolean(pi.isStreaming));
    // §7: the mirror subscription keeps delivering the taken project's stream.
    // The take-over rebound the runtime, so its frames no longer match this
    // window's binding; a mirrored project still paints the session it shows.
    // Any other session keeps today's behaviour: a light, never the transcript.
    if (!mirrorFrameForActiveTab(snapshotTarget)) return;
  } else if (ownsRuntimeFrame(snapshotTarget)) {
    // First foreground snapshot proves the current runtime target is live:
    // release its deferred configuration reads and fail-fast stale waiters.
    // A take-over rebinds owner and generation but leaves the triple intact
    // (host_server/native_pi_manager), so a deposed window's frames still LOOK
    // foreground: identity decides, not the triple, and a mirrored project's
    // frames prove nothing about the runtime this window would then address.
    configReadiness.noteForegroundSnapshot();
  }
  handleMirrorSync({
    ...pi,
    mirrorRender: isBackgroundSnapshot === true,
    historyMode: frame.historyMode,
    truncated: frame.truncated === true,
    sessionBytes: frame.sessionBytes,
    workspaceId: frame.target?.workspaceId,
    // The host state machine is the authority on "this run is going": it flips
    // to Working on agent_start and back to Idle on agent_end/agent_settled.
    // Pi's own `isStreaming` is an instantaneous `!isIdle()` sample that can read
    // false in the gaps between messages and tool calls of a live run.
    lifecycle: snapshotState.lifecycle,
    // Preserve Pi's persisted session identity from `get_state`; route
    // runtime identity is separate and must never overwrite `sessionId`.
    instanceId: frame.target?.instanceId,
    sequence: frame.sequence,
    // Keep route runtime identity separate from Pi's persisted session file.
    // Native targets use `session-*`; Pi mirror state uses an absolute .jsonl
    // path. Mixing them makes a foreground snapshot look like background data.
    runtimeWorkspaceId: frame.target?.workspaceId,
    runtimeSessionId: frame.target?.sessionId,
    runtimeInstanceId: frame.target?.instanceId,
    // Pi's get_messages returns bare AgentMessage objects; the renderer
    // consumes session-file entries ({type:"message", message}). Without
    // this bridge every snapshot entry is dropped and the transcript stays
    // empty with no error.
    entries: (snapshotState.messages || []).map((message) => ({
      id: typeof message?.id === "string" ? message.id : null,
      parentId: typeof message?.parentId === "string" ? message.parentId : null,
      type: "message",
      message,
    })),
    messages: snapshotState.messages || [],
    stats: snapshotState.stats || {},
  });
});

// ═══════════════════════════════════════
// RPC event handlers
// ═══════════════════════════════════════

// ═══════════════════════════════════════
// Task-state projection feed (tabbed interface)
// ═══════════════════════════════════════

/** The identity a runtime frame belongs to: workspace + session (+ instance). */
function taskIdentity(target, sessionFile) {
  return {
    workspaceId: target?.workspaceId || "",
    sessionId: target?.sessionId || "",
    sessionFile: sessionFile || "",
    instanceId: target?.instanceId || "",
  };
}

function noteTaskSettled(identity, event) {
  // The failure verdict is the same one `noteRunSettled` uses: a latched error
  // on a run the user did not abort. An abort fails nothing.
  const aborted = event?.aborted === true;
  const failed =
    !aborted &&
    Boolean(identity.sessionFile && runErroredFiles.has(localPathKey(identity.sessionFile)));
  taskStatus.noteFinished(identity, { failed, aborted, instanceId: identity.instanceId });
}

/**
 * Fold one runtime frame into the task projection. Runs BEFORE the frame is
 * dispatched, so the failure latch (`runErroredFiles`) is still set when a
 * settle is classified.
 */
function noteTaskEvent(event, sessionFile) {
  const identity = taskIdentity(event?.__target || null, sessionFile);
  switch (event?.type) {
    case "agent_start":
      taskStatus.noteWorking(identity, { instanceId: identity.instanceId });
      break;
    case "agent_end":
      // `willRetry` keeps the run: Pi continues on its own, so this is not an
      // end and must never create a finished light (spec §2.2.1).
      if (event.willRetry === true) break;
      noteTaskSettled(identity, event);
      break;
    case "agent_settled":
      noteTaskSettled(identity, event);
      break;
    case "extension_ui_request":
      if (event.method && BLOCKING_UI_METHODS.has(event.method) && event.id) {
        taskStatus.noteWaiting(identity, event.id);
        // The wait is a new light on three surfaces; the handlers below do not
        // redraw for a dialog (they never had a light to update before).
        sessionTabsUi?.render();
      }
      break;
    case "tool_execution_end":
      // The request whose tool just ended is no longer waiting for anything.
      taskStatus.resolveWaitingFor(identity);
      break;
    case "runtime_stopped":
    case "runtime_crashed":
      // The runtime is gone: its pending requests are cancelled with it, and
      // the run it was holding is not a failure the user produced.
      taskStatus.resolveWaitingFor(identity);
      taskStatus.noteFinished(identity, { aborted: true, instanceId: identity.instanceId });
      break;
  }
}

// A blocking request is answered exactly when its response leaves the client:
// that is the only act that clears the session's waiting light (spec §2.2.1).
function sendRuntimeMessage(message) {
  if (message?.type === "extension_ui_response" && message.id) {
    taskStatus.resolveWaiting(message.id);
    sessionTabsUi?.render();
  }
  wsClient.send(message);
}

const latestSessionNameEvents = new Map();

function handleRPCEvent(event) {
  const eventTarget = event?.__target || null;
  const currentTarget = wsClient.getRuntimeTarget();
  const eventBelongsToCurrentRuntime =
    !eventTarget ||
    !currentTarget ||
    (eventTarget.workspaceId === currentTarget.workspaceId &&
      eventTarget.sessionId === currentTarget.sessionId &&
      (!eventTarget.instanceId || eventTarget.instanceId === currentTarget.instanceId));
  // §7: a mirror paints the session its tab header shows, and that runtime is
  // the holder's. Its frames arrive bound to another triple (the binding only
  // re-points once a snapshot lands), so identity cannot be the gate: the same
  // render path a foreground frame takes is. Rendering only — the composer and
  // dialog guards still key off the mirror flag, nothing is adopted.
  const rendersMirroredActiveSession =
    !eventBelongsToCurrentRuntime && mirrorFrameForActiveTab(eventTarget);
  if (rendersMirroredActiveSession) {
    // The stream names the shown session before its snapshot can: the lights
    // below must key off that file, not the previous tab's. Frames carry no
    // file and a runtime this window never listed has no remembered mapping, so
    // the tab record — the one the header itself is painted from — is the last
    // word rather than the file left over from the session this window held.
    const shownTab = sessionTabs
      .view()
      .tabs.find((tab) => tab.sessionId === eventTarget?.sessionId);
    const file =
      event?.sessionFile || backgroundSessionFiles.resolve(eventTarget) || shownTab?.sessionFile;
    if (file) mirrorActiveSessionFile = file;
  }
  const eventSessionFile =
    event?.sessionFile ||
    (eventBelongsToCurrentRuntime || rendersMirroredActiveSession
      ? mirrorActiveSessionFile
      : null) ||
    null;
  const eventRuntimeId = runtimeIdForTarget(eventTarget || currentTarget);
  if (pageHistoryActiveForForeground() && event.type !== "session_leaf") {
    const applied = pageHistory.applyLiveEvent(event);
    if (applied.resync) {
      if (event.type === "event_sequence_gap" || event.type === "protocol_error") {
        pagedImmediateResyncPending = true;
      }
      consumePendingPagedResync();
    }
  }
  noteTaskEvent(
    event,
    eventBelongsToCurrentRuntime
      ? eventSessionFile
      : event?.sessionFile || backgroundSessionFiles.resolve(eventTarget),
  );
  if (
    event.type === "session_info_changed" &&
    typeof event.name === "string" &&
    event.name.trim()
  ) {
    const knownSessionInstance =
      currentTarget?.workspaceId === eventTarget?.workspaceId &&
      currentTarget?.sessionId === eventTarget?.sessionId
        ? currentTarget
        : sidebar.liveInstancesSnapshot.find(
            (instance) =>
              instance.workspaceId === eventTarget?.workspaceId &&
              instance.sessionId === eventTarget?.sessionId,
          );
    const key = `${eventTarget?.workspaceId || ""}\0${eventTarget?.sessionId || ""}`;
    const ticket = Symbol();
    latestSessionNameEvents.set(key, ticket);
    const applyName = (instance) => {
      if (latestSessionNameEvents.get(key) !== ticket) return;
      const file =
        (eventBelongsToCurrentRuntime
          ? eventSessionFile
          : event?.sessionFile || backgroundSessionFiles.resolve(eventTarget)) ||
        instance?.sessionFile;
      sidebar.noteSessionName(file, event.name, eventTarget);
      if (eventTarget?.workspaceId && eventTarget?.sessionId) {
        const update = sessionTabsUi?.setSessionTitle(
          eventTarget.workspaceId,
          eventTarget.sessionId,
          file,
          event.name,
          () => latestSessionNameEvents.get(key) === ticket,
        );
        if (update) {
          void update.finally(() => {
            if (latestSessionNameEvents.get(key) === ticket) latestSessionNameEvents.delete(key);
          });
          return;
        }
      }
      latestSessionNameEvents.delete(key);
    };
    const mismatchedInstance = Boolean(
      knownSessionInstance?.instanceId &&
        eventTarget?.instanceId &&
        knownSessionInstance.instanceId !== eventTarget.instanceId,
    );
    if (
      mismatchedInstance ||
      (!knownSessionInstance && !eventBelongsToCurrentRuntime && eventTarget?.instanceId)
    ) {
      void transport
        .runtimeInstances()
        .then((result) => {
          const actual = result?.instances?.find(
            (instance) =>
              instance.workspaceId === eventTarget.workspaceId &&
              instance.sessionId === eventTarget.sessionId &&
              instance.instanceId === eventTarget.instanceId,
          );
          if (actual || !mismatchedInstance) applyName(actual);
          else if (latestSessionNameEvents.get(key) === ticket) latestSessionNameEvents.delete(key);
        })
        .catch((error) => {
          if (latestSessionNameEvents.get(key) === ticket) latestSessionNameEvents.delete(key);
          console.warn("[tabs] session name verification failed:", error);
        });
    } else {
      applyName(knownSessionInstance);
    }
  }

  // Every frame feeds the task projection exactly once, before dispatch: the
  // foreground switch below would otherwise double-count or skip it.
  if (!eventBelongsToCurrentRuntime) {
    // Sidebar rows are keyed by the jsonl sessionFile, which pi's native
    // events never carry — resolve it from the remembered instance/mirror
    // mapping or the green dot keyed in the foreground can never be cleared.
    if (!rendersMirroredActiveSession) {
      handleBackgroundRPCEvent(
        event?.sessionFile || backgroundSessionFiles.resolve(eventTarget),
        event,
        eventRuntimeId,
      );
      return;
    }
  }
  if (eventBelongsToCurrentRuntime && eventTarget?.sessionId && mirrorActiveSessionFile) {
    // Learn the mapping while this runtime is foreground so a later
    // background agent_end can find the same row the foreground
    // agent_start lit up.
    backgroundSessionFiles.remember(eventTarget, mirrorActiveSessionFile);
  }

  // While user previews a different session, suppress live rendering so
  // history view is not overwritten by another runtime's output.
  widgetMirrorRegistry.handleRuntimeChange(eventRuntimeId);
  turnTrace.handleRuntimeFrame({ target: eventTarget || currentTarget, event });

  switch (event.type) {
    case "agent_start":
      handleAgentStart(event);
      taskAnalysis?.setStreaming(true);
      sessionTabsUi?.render();
      break;
    case "agent_end":
      handleAgentEnd(event);
      taskAnalysis?.setStreaming(false);
      sessionTabsUi?.render();
      if (pendingNewSessionRefresh) {
        scheduleNewSessionSidebarRefresh(event);
      }
      break;
    case "agent_settled":
      handleAgentSettled(event);
      taskAnalysis?.setStreaming(false);
      break;
    case "message_start":
      handleMessageStart(event.message);
      // Refresh the sidebar as soon as the new session is persisted. Pi writes
      // the brand-new session's .jsonl on the first user message round-trip, so
      // refreshing on the user message (not just the assistant turn) makes the
      // session — with its first message as the title — show up immediately.
      if (pendingNewSessionRefresh) {
        scheduleNewSessionSidebarRefresh(event);
      }
      break;
    case "message_update":
      handleMessageUpdate(event);
      break;
    case "message_end":
      handleMessageEnd(event.message, eventSessionFile, event.entryId);
      if (pendingNewSessionRefresh) {
        scheduleNewSessionSidebarRefresh(event);
      }
      break;
    case "tool_execution_start":
      handleToolExecutionStart(event);
      break;
    case "tool_execution_update":
      handleToolExecutionUpdate(event);
      break;
    case "tool_execution_end":
      handleToolExecutionEnd(event);
      break;
    case "compaction_start":
      handleCompactionStart();
      break;
    case "compaction_end":
      handleCompactionEnd(event);
      break;
    case "queue_update":
      piQueuePark.set(mirrorActiveSessionFile, event);
      renderPiQueue(event);
      break;
    case "runtime_stopped":
    case "runtime_crashed":
      // The process that held the queued messages is gone, so its pills must
      // not outlive it: returning to that session spawns a fresh runtime.
      piQueuePark.forget(eventSessionFile);
      if (!tabsInterfaceMounted) {
        // Classic: only refresh the instances/state and clear the ended
        // runtime's streaming — this never closes the session or its row.
        if (eventSessionFile) sidebar.setStreaming(eventSessionFile, false);
        void sessionTabsCore?.refreshLiveInstances().then(() => renderClassicSessionRows());
      }
      sessionTabsUi?.render();
      renderPiQueue(piQueuePark.get(activeUiSessionFile));
      // B′ in-place stopped state: the runtime behind this view is gone, so
      // no streaming UI may survive it and the composer is dead — the host
      // rejects sends to a stopped runtime (unauthorized_target), so the
      // composer must not offer a send that cannot succeed.
      {
        // The null stop key is written only by THIS foreground target's own
        // event; a mirrored/background frame may mark only a real file.
        const ownsForegroundStopKey = Boolean(currentTarget) && eventBelongsToCurrentRuntime;
        if (ownsForegroundStopKey) {
          sessionStoppedBanner.mark(
            eventSessionFile,
            event.type === "runtime_crashed" ? "crashed" : "stopped",
          );
        } else if (eventSessionFile) {
          sessionStoppedBanner.mark(
            eventSessionFile,
            event.type === "runtime_crashed" ? "crashed" : "stopped",
          );
        }
      }
      if (sameLocalPath(eventSessionFile, activeUiSessionFile)) {
        if (state.isStreaming) {
          state.setStreaming(false);
          showTypingIndicator(false);
          currentStreamingElement = null;
          currentStreamingText = "";
        }
        taskAnalysis?.setStreaming(false);
        // The open turn can never complete: fold it as aborted, not settled.
        if (activeTurn) closeLiveTurn();
        agentRunActive = false;
        consumePendingPagedResync();
        sessionStoppedBanner.sync(activeUiSessionFile);
        updateUI();
      }
      break;
    case "auto_retry_start":
      handleAutoRetryStart(event);
      break;
    case "auto_retry_end":
      handleAutoRetryEnd(event);
      break;
    case "extension_ui_request":
      handleExtensionUIRequest(event, eventRuntimeId);
      break;
    case "extension_error":
      messageRenderer.renderError(t("errors.extensionError", { error: event.error }));
      break;
    case "session_name":
      handleSessionNameEvent(event);
      break;
    case "entry_appended":
      if (!agentRunActive && !state.isStreaming) noteInsightsCommittedChange();
      break;
    case "session_leaf":
      handlePagedLeafEvent(event);
      break;
    case "session_tree":
      clearNavigationIndex();
      if (pageHistoryActiveForForeground()) {
        void refreshPagedNavigation();
        // Pi moved the active leaf natively: the paged history re-reads the
        // new active branch from the host leaf anchor; no full snapshot.
        void resyncPagedHistoryForBranch();
      } else {
        const identity = captureForegroundIdentity();
        markLiveNavStaleDisk(identity);
        void reanchorAfterTreeNavigation(identity);
      }
      sessionInsights?.invalidateContext();
      sessionInsights?.refreshForVisible();
      break;
  }
}

function handleSessionNameEvent(event) {
  if (!event.name) return;
  const activeItem = document.querySelector(".session-item.active .session-title");
  if (activeItem) activeItem.textContent = event.name;
}

function handleBackgroundRPCEvent(sessionFile, event, runtimeId) {
  switch (event.type) {
    case "agent_start":
      // A fresh run supersedes the row's pending-view flag: it is running now.
      runErroredFiles.delete(localPathKey(sessionFile));
      sidebar.clearAttention(sessionFile);
      sidebar.setStreaming(sessionFile, true);
      sessionTabsUi?.render();
      break;
    case "agent_end":
      // `willRetry` means Pi continues on its own: the run has not finished, so
      // the row keeps its running light instead of flashing "finished".
      if (event?.willRetry === true) break;
      sidebar.setStreaming(sessionFile, false);
      noteRunSettled(sessionFile, event);
      sessionTabsUi?.render();
      break;
    case "agent_settled":
      sidebar.setStreaming(sessionFile, false);
      noteRunSettled(sessionFile, event);
      sessionTabsUi?.render();
      break;
    case "message_end":
      // Latch only. This handler is the one place a background failure shows
      // up; the dot is written at the settle, never mid-run.
      if (event.message?.role === "assistant" && sessionFile) {
        const key = localPathKey(sessionFile);
        if (event.message.stopReason === "error") runErroredFiles.add(key);
        else runErroredFiles.delete(key);
      }
      break;
    case "queue_update":
      // A backgrounded runtime can still dequeue a steer into its running turn:
      // park the report so the pills are truthful when the user returns.
      piQueuePark.set(sessionFile, event);
      break;
    case "runtime_stopped":
    case "runtime_crashed":
      // The host stops the runtime (window destroy, owner revoke, restart):
      // the green dot must not outlive its process, and neither may its queue.
      sidebar.setStreaming(sessionFile, false);
      piQueuePark.forget(sessionFile);
      // An explicit stop is a state of its own: suppress the row light (tint
      // stays) and forbid the healthy routing-target shortcut.
      // A background instance never owns the foreground's null stop key; an
      // unresolved file simply cannot be marked.
      if (sessionFile) {
        sessionStoppedBanner.mark(
          sessionFile,
          event.type === "runtime_crashed" ? "crashed" : "stopped",
        );
      }
      sessionTabsUi?.render();
      break;
    case "tool_execution_start":
      // ask_user_question in a background session parks its card state; the
      // walker's requests queue until the user returns to that session.
      backgroundQuestionnaires.parkToolStart(sessionFile, runtimeId, event);
      break;
    case "tool_execution_end":
      // The parked questionnaire's tool finished elsewhere (answered, aborted,
      // or errored): its parked entry must not replay against a dead call.
      backgroundQuestionnaires.handleToolEnd(sessionFile, runtimeId, event.toolCallId);
      if (!event.isError) {
        widgetMirrorRegistry.handleToolResult(event.toolName, event.result, runtimeId);
      }
      break;
    case "extension_ui_request":
      if (event.method === "setWidget") {
        widgetMirrorRegistry.handleWidgetRequest(event, runtimeId);
      } else if (event.method === "notify") {
        widgetMirrorRegistry.handleCommandNotify(event.message, runtimeId);
      } else if (backgroundQuestionnaires.queueRequest(sessionFile, runtimeId, event)) {
        // Blocking walker request from a background runtime: queue it and
        // badge the session instead of popping a modal for the wrong session.
        if (sessionFile) {
          sidebar.markUnread(sessionFile);
          // The run did not finish, it waits for the user: yellow, not green.
          sidebar.setAttention(sessionFile, "waiting");
          sessionTabsUi?.render();
        }
      }
      break;
  }
}

function handleCompactionStart() {
  compactCoordinator.started();
  const el = document.createElement("div");
  el.className = "system-message compaction-message";
  el.id = "compaction-indicator";
  const spinner = document.createElement("span");
  spinner.className = "compaction-spinner";
  spinner.textContent = "⟳";
  el.replaceChildren(spinner, document.createTextNode(` ${t("status.compacting")}`));
  messagesContainer.appendChild(el);
  scrollToBottom();
}

function handleCompactionEnd(event) {
  const outcome = compactionEndOutcome(event);
  compactCoordinator.ended({ success: outcome.succeeded, error: outcome.error || undefined });
  const indicator = document.getElementById("compaction-indicator");
  if (outcome.succeeded) {
    if (indicator) {
      indicator.textContent = outcome.summary
        ? t("status.compactedWithSummary", { summary: outcome.summary })
        : t("status.compacted");
      indicator.classList.add("compaction-done");
    }
    // Pi has replaced its context. Clear stale legacy usage but keep the
    // Context entry and an open popover: they display unknown and resample.
    lastInputTokens = 0;
    lastUsage = null;
    headerStatusBar?.sync({ currentUsage: null });
    sessionInsights?.invalidateContext();
    updateTokenUsage();
    sessionInsights?.refreshForVisible();
    return;
  }

  const error = outcome.error || t("errors.compactionFailed");
  if (indicator) {
    indicator.textContent = t("errors.compactionFailedDetail", { error });
    indicator.classList.add("compaction-done");
  } else {
    messageRenderer.renderError(t("errors.compactionFailedDetail", { error }));
  }
}

/**
 * Refresh the sidebar after a brand-new session's first message round-trips.
 *
 * Pi only persists a new session's .jsonl on the first message round-trip, and
 * The session surface can briefly answer *successfully* without the new file yet
 * (loadSessions' built-in retry only covers fetch failures, not "fetched but
 * the row isn't there"). So we reload, and if the freshly created session still
 * isn't in the list, retry a few times with a short backoff before giving up.
 */
function scheduleNewSessionSidebarRefresh(event) {
  if (newSessionRefreshPromise) return newSessionRefreshPromise;
  newSessionRefreshPromise = refreshSidebarForNewSession(event).finally(() => {
    newSessionRefreshPromise = null;
  });
  return newSessionRefreshPromise;
}

async function refreshSidebarForNewSession(event = null, attempt = 0) {
  // Cached registry rows would mask the brand-new session file: refresh the
  // current workspace's cache first so the reload below can observe it.
  const workspacePath = getCurrentWorkspacePath();
  const projects = await sidebar.refresh({ workspacePath }).catch(() => null);

  const liveFile = getCurrentLiveSessionFile(event);
  if (liveFile) {
    // The native route session ID identifies the runtime, while a scanned row
    // identifies its JSONL by absolute filePath. Resolve either identity from
    // the response this refresh fetched; otherwise fresh rows never replace
    // the provisional row and their streaming indicator stays orphaned.
    const found = (projects || sidebar.projects)
      .flatMap((project) => project.sessions || [])
      .find((session) => sameLocalPath(session.filePath, liveFile) || session.id === liveFile);
    if (found?.filePath) {
      if (sidebar.isStreaming(liveFile)) {
        sidebar.setStreaming(liveFile, false);
        sidebar.setStreaming(found.filePath, true);
      }
      // Rebind, not just null the state: the placeholder object was already
      // re-inserted into project.sessions by the refresh above and would
      // otherwise keep rendering next to the persisted row until the next
      // full list rebuild.
      sidebar.rebindProvisionalSession(found.filePath);
      sidebar.setActive(found.filePath);
      restoreSessionUiState(found.filePath);
      resolveAndApplyFocus();
      // The new session may not have had a stable identity when its first
      // assistant event arrived. Once the persisted file is known, hydrate
      // the authoritative aggregate for the new session.
      void hydrateHeaderSessionStats();
      pendingNewSessionRefresh = false;
      pendingNewSessionPreviousFile = null;
      return;
    }
  }

  if (attempt < 4) {
    await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    return refreshSidebarForNewSession(event, attempt + 1);
  }
}

function getCurrentLiveSessionFile(event = null) {
  // Once mirror_sync has supplied Pi's persisted JSONL path, it is the UI
  // identity. The route target remains a runtime ID for fresh, unpersisted
  // sessions and is only a fallback for the provisional green indicator.
  return [mirrorActiveSessionFile, event?.__target?.sessionId].find(
    (file) => file && file !== pendingNewSessionPreviousFile,
  );
}

// ── Live turn orchestration (spec P1) ──────────────────────────────────────
// The main window renders each agent run into one <section class="turn">:
// optimistic user bubble + status header + rail (thinking/tools/demoted text)
// + final answer. This replaces collapseCompletedTurn()'s post-hoc surgery —
// content lands in the right slot as it arrives.
const TURNS_RENDERING = true; // opt-in; reverting restores flat rendering

let activeTurn = null;
let activeTurnStartedAt = null;
let pendingUserEl = null; // optimistic user bubble awaiting agent_start claim
let pendingUserKey = null; // runtime key the bubble was rendered under
let pendingPromptPreview = ""; // prompt text for the turn registry at open
let turnRailSteps = 0;
let turnRailToolCalls = 0;
// Live thinking blocks of the OPEN assistant message, one per content block
// (thinking → tool_use → thinking inside one message stays two blocks).
const thinkingBlocks = createThinkingBlockTracker();

function runtimeKeyOf(target) {
  if (!target?.workspaceId || !target?.sessionId) return "route";
  return `${target.workspaceId}/${target.sessionId}/${target.instanceId ?? "primary"}`;
}

function closeLiveTurn({ settled = false } = {}) {
  // A card hosted by this turn cannot outlive it: re-home a still-pending
  // blocker (approval or questionnaire) in the modal container before the
  // transcript drops the turn, or its runtime would wait on
  // extension_ui_response forever.
  safetyGuardDialog.rehost();
  questionnaireCard.rehost();
  if (!activeTurn) return;
  // A turn adopted mid-run can end before it produced anything (the run ended
  // while its session was coming back): an empty rail label, an empty answer
  // and a status row with no clock would all just leave gaps, so drop it.
  if (turnProducedNothing(activeTurn)) {
    activeTurn.status.destroy();
    activeTurn.element.remove();
    activeTurn = null;
    activeTurnStartedAt = null;
    pendingUserEl = null;
    pendingUserKey = null;
    return;
  }
  if (!settled) {
    // A turn that never saw agent_end (reconnect, session switch): settle it
    // with no duration rather than leaving a live spinner behind.
    activeTurn.status.setSettled(null);
  }
  activeTurn.rail.setLabel(
    summarizeTurnRail(
      turnRailSteps,
      turnRailToolCalls,
      resolveTurnDurationMs({ startedAt: activeTurnStartedAt, completedAt: Date.now() }),
    ),
  );
  activeTurn.rail.setDisclosure(false);
  activeTurn.status.destroy();
  activeTurn = null;
  activeTurnStartedAt = null;
  pendingUserEl = null;
  pendingUserKey = null;
}

function turnProducedNothing(turn) {
  return (
    turn.element.querySelector(".message.user") === null &&
    turn.rail.host.childElementCount === 0 &&
    turn.answer.host.childElementCount === 0 &&
    !turn.card.host?.childElementCount
  );
}

function openLiveTurn(event = null, { deferElapsed = false } = {}) {
  if (!TURNS_RENDERING) return;
  // A new live turn must never be removed by an in-flight tail resync started
  // for the previous run/settle: invalidate it and keep the need for settle.
  if (pageHistoryActiveForForeground() && pageHistory.pending?.mode === "resync") {
    pageHistoryLoadToken += 1;
    pageHistory.markResyncNeeded();
  }
  closeLiveTurn();
  // A new turn streams its own thinking blocks: an adopted turn can resume
  // mid-message, so the previous turn's blocks must not leak into it.
  thinkingBlocks.reset();
  // Adoption (a session returning to the front mid-run) has no known start:
  // Pi never re-emits agent_start, so the clock waits for the first live output
  // instead of counting from the moment we mounted the turn.
  activeTurnStartedAt = deferElapsed ? null : Date.now();
  activeTurn = createTurnSection({
    turnId: null,
    modelLabel: currentModelId || "",
    startedAt: activeTurnStartedAt,
  });
  // Claim the optimistic user bubble only when it was rendered under the
  // runtime this event belongs to; otherwise this is an assistant-origin turn
  // and the stale bubble stays flat (cleared on session switch/agent end).
  if (pendingUserEl?.isConnected) {
    const eventKey = runtimeKeyOf(event?.__target || wsClient.getRuntimeTarget());
    if (!pendingUserKey || !eventKey || pendingUserKey === eventKey) {
      activeTurn.claimUserElement(pendingUserEl);
    }
  }
  pendingUserEl = null;
  pendingUserKey = null;
  messagesElement.appendChild(activeTurn.element);
  activeTurn.status.setLive();
  turnRailSteps = 0;
  turnRailToolCalls = 0;
  registerTurn({
    id: activeTurn.id,
    promptPreview: pendingPromptPreview,
    mountedElement: activeTurn.element,
  });
  pendingPromptPreview = "";
}

/**
 * The first live output of a run whose turn was adopted counts from here: the
 * reader was elsewhere for the earlier part of the run, and Pi reports no run
 * start, so a clock that only counts what was watched never lies.
 */
function startAdoptedTurnClock() {
  if (!activeTurn || activeTurnStartedAt !== null) return;
  activeTurnStartedAt = Date.now();
  activeTurn.status.beginElapsed(activeTurnStartedAt);
}

/**
 * Adopting a session whose Pi run is still going must not read as a finished
 * transcript: history rendering has no status row and folds every rail
 * ("history rails render folded"), and Pi never re-emits `agent_start`, so
 * without a live turn the run's remaining output appends flat with no working
 * indicator — a run blocked on a question then looks dead. Its rail is empty
 * (this run's earlier rows are already persisted history above it); its clock
 * starts at the first live output.
 */
function maybeOpenAdoptedLiveTurn() {
  if (!state.isStreaming || activeTurn) return;
  openLiveTurn(null, { deferElapsed: true });
}

function settleLiveTurn() {
  if (!activeTurn) return;
  const duration = resolveTurnDurationMs({
    startedAt: activeTurnStartedAt,
    completedAt: Date.now(),
  });
  activeTurn.status.setSettled(duration);
  registerTurn({
    id: activeTurn.id,
    answerPreview: activeTurn.answer.host.textContent ?? "",
  });
  closeLiveTurn({ settled: true });
}

/**
 * Live expression of classifyTurnSegments: when a tool call starts, the
 * answer slot's open text segment is demoted into the rail (at most once per
 * element), preserving arrival order exactly like history rendering.
 */
function demoteAnswerSegmentIntoRail() {
  if (!activeTurn) return;
  const host = activeTurn.answer.host;
  const el = host.lastElementChild;
  if (!el?.classList?.contains("assistant") || el.dataset.turnDemoted) return;
  el.dataset.turnDemoted = "true";
  // Rail rows carry no toolbar and use the settled (history) styling — the
  // same contract history rail rows render under.
  el.querySelector(".message-actions")?.remove();
  el.classList.add("history");
  activeTurn.rail.host.appendChild(el);
  turnRailSteps += 1;
}

/**
 * The only place a run's "finished" state is written: `agent_end` ends one
 * low-level run and a retry may follow, so its dot must not flip to finished.
 * A run that ended in an error becomes a failure the user still has to see; a
 * user abort does not (Dr. Lin 2026-11-30).
 */
function noteRunSettled(filePath, event) {
  const key = localPathKey(filePath);
  if (!key) return;
  const failed = event?.aborted !== true && runErroredFiles.has(key);
  runErroredFiles.delete(key);
  if (failed) sidebar.setAttention(filePath, "failed");
  sidebar.markUnread(filePath);
}

function handleAgentSettled(event = null) {
  // 兜底：agent_end 正常已处理；此处仅在其未到达（如重连后不再重发）时
  // 确保 streaming/typing 状态归位。幂等，无副作用（不重复通知/markUnread）。
  agentRunActive = false;
  state.setStreaming(false);
  showTypingIndicator(false);
  const live = getCurrentLiveSessionFile();
  if (live) {
    sidebar.setStreaming(live, false);
    // Settled is the only moment "finished" is true. A run that ended in an
    // error becomes a failure the user still has to look at; a user abort is
    // not a failure.
    noteRunSettled(live, event);
    sessionTabsUi?.render();
  }
  // The turn's fold now happens structurally at settle time (P1): if
  // agent_end was missed, settle whatever turn is still open.
  if (activeTurn) settleLiveTurn();
  // Deferred checkpoint resync waits for the live turn to close and runs
  // before any follow-up drain can open the next run's turn.
  consumePendingPagedResync();
  // Files-card fallback for a missed agent_end. settleTurnWrites() drains, so
  // whichever path runs first renders the card and the second sees an empty
  // list and returns: the two paths are idempotent by construction.
  void appendTurnFilesCard();
  // Committed session state changed: refresh visible context/session readers.
  noteInsightsCommittedChange();
  // agent_settled is the authoritative "run fully done" signal (no retry,
  // compaction retry, or queued continuation remains): the local follow-up
  // queue drains here — never on the optimistic idle that abort applies.
  maybeDrainFollowUpQueue();
}

function handleAgentStart(event = null) {
  agentRunActive = true;
  state.setStreaming(true);
  showTypingIndicator(true);
  openLiveTurn(event);
  // A dispatched follow-up's run began: the drain guard releases so the next
  // settled signal may drain the following item.
  followUpDrainInFlight = false;
  // A fresh run is under way — clear any prior error latch so a normal turn
  // isn't treated as "stuck on a failed model" by the model switcher.
  lastTurnErrored = false;
  updateUI();
  const live = getCurrentLiveSessionFile(event);
  if (live) {
    // A fresh run supersedes whatever the row was flagged for: it is running
    // now, and a failure the user retried must not stay red.
    runErroredFiles.delete(localPathKey(live));
    sidebar.clearAttention(live);
    sidebar.setStreaming(live, true);
  }
}

// pi's auto-retry is re-hitting the SAME model after a transient error. The
// session is busy on the failing model during the backoff; surface that so the
// UI doesn't look idle and the model switcher knows to abort before switching.
function handleAutoRetryStart() {
  agentRunActive = true;
  isAutoRetrying = true;
  lastTurnErrored = true;
  state.setStreaming(true);
  showTypingIndicator(true);
  updateUI();
}

function handleAutoRetryEnd(event = null) {
  isAutoRetrying = false;
  // Success clears the error latch; a final failure keeps it so the next model
  // switch aborts the dead run.
  if (event?.success) lastTurnErrored = false;
  updateUI();
}

function handleAgentEnd(event = null) {
  state.setStreaming(false);
  showTypingIndicator(false);
  currentStreamingElement = null;
  currentStreamingText = "";
  updateUI();

  const live = getCurrentLiveSessionFile(event);
  if (live) {
    sidebar.setStreaming(live, false);
    // `willRetry` means Pi continues on its own: this run has not finished, so
    // the row must not read as "finished" during the retry gap. The settle
    // signal writes the finished dot (see noteRunSettled).
    if (event?.willRetry !== true) noteRunSettled(live, event);
  }

  // Notify via tab title if unfocused
  if (!hasFocus) {
    unreadCount++;
    document.title = `(${unreadCount}) ● ${originalTitle}`;
  }

  // P1: the finished turn settles structurally — status header gets its
  // duration, the rail folds to its summary label. agent_end is the normal
  // completion path; handleAgentSettled covers a missed agent_end.
  settleLiveTurn();
  void appendTurnFilesCard();
}

let lastTurnAssistantElement = null;
/**
 * Turn files card (2026-09-19 spec): the turn's written files render as a
 * collapsed card after the answer, one row per file with frozen-at-turn-end
 * git stats. Stats come from ONE host query (working-tree cumulative); any
 * failure — non-git workspace, git error, transport down — degrades to a
 * plain file list, never blocking the transcript.
 */
async function appendTurnFilesCard() {
  const writes = state.settleTurnWrites();
  if (!writes.length) {
    lastTurnAssistantElement = null;
    return;
  }
  const host = lastTurnAssistantElement?.isConnected ? lastTurnAssistantElement : null;
  lastTurnAssistantElement = null;
  if (!host) return;
  let statsByPath = null;
  let statsUnavailable = false;
  try {
    const result = await transport.gitTurnStats(writes.map((entry) => entry.filePath));
    // The op echoes one entry per requested path, so a short or absent array is
    // a contract violation: a failed read, not "nothing changed".
    if (Array.isArray(result?.files) && result.files.length === writes.length) {
      statsByPath = new Map(result.files.map((file) => [file.path, file]));
    } else {
      statsUnavailable = true;
    }
  } catch {
    // Non-git workspace, git failure, or timeout: the card says the stats are
    // unavailable rather than looking like "nothing changed" (2026-09-19 spec).
    statsUnavailable = true;
  }
  const card = renderTurnFilesCard({ writes, statsByPath, statsUnavailable });
  if (card && host.isConnected) mountTurnFilesCard(host, card);
}

let currentStreamingThinking = "";

// Rail thinking rows whose segment is still streaming. A key leaves the set
// when its segment ends (first non-thinking event of the message, or
// message_end) and the row collapses to a summary; clearing the set keeps a row
// the reader re-opened open.
const openThinkingKeys = new Set();

function handleMessageStart(message) {
  startAdoptedTurnClock();
  if (message.role === "assistant") {
    currentStreamingText = "";
    currentStreamingThinking = "";
    thinkingBlocks.reset();
    // P1: a live turn's new assistant segment opens in the answer slot.
    currentStreamingElement = messageRenderer.renderAssistantMessage(
      { content: "" },
      true,
      false,
      activeTurn?.answer?.host ?? null,
    );
  } else if (message.role === "user") {
    if (!lastSentMessage || getMessageText(message) !== lastSentMessage) {
      const content = getMessageText(message);
      const images = getMessageImages(message);
      if (content || images.length > 0) {
        const echoEl = renderNavigableUserMessage({ content, images, timestamp: Date.now() });
        // A steer renders no optimistic bubble, and pi emits agent_start BEFORE
        // the user echo (probe: 0.4s agent_start, 0.4s message_start(user)). So
        // this echo is the open turn's only user row: claim it into the turn,
        // above status/rail/answer, or the prompt would render below the very
        // answer it steered.
        if (echoEl && activeTurn) {
          if (!activeTurn.element.querySelector(".message.user")) {
            activeTurn.claimUserElement(echoEl);
          } else {
            // Delivered INSIDE the same run (a follow-up or steer drained
            // mid-turn): pi sends no agent_start for it, so this user message is
            // the turn boundary. Without a fresh turn the next task's answer
            // keeps appending to the previous turn's answer slot and this prompt
            // strands below it.
            // The previous task did finish here, so settle it with its real
            // duration rather than leaving its status row blank.
            settleLiveTurn();
            openLiveTurn(null);
            activeTurn?.claimUserElement(echoEl);
          }
          // Seed the navigator preview from the echo actually claimed: a
          // steer/follow-up has no optimistic bubble, so the preview
          // registered at open is empty and the rail would label this turn
          // with the generic fallback instead of its prompt.
          if (activeTurn) {
            registerTurn({ id: activeTurn.id, promptPreview: content });
          }
        }
      }
    }
    lastSentMessage = null;
  }
}

function getMessageText(message) {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

function getMessageImages(message) {
  if (!Array.isArray(message?.content)) return [];
  return message.content
    .filter((block) => block?.type === "image")
    .map((block) => ({
      data: block.source?.data || block.data || "",
      mimeType: block.source?.media_type || block.media_type || "image/png",
    }));
}

function renderNavigableUserMessage({ content, images, isHistory = false, timestamp }) {
  const element = messageRenderer.renderUserMessage(
    { content: content || "", images, timestamp },
    isHistory,
  );
  return element;
}

function getAssistantText(message) {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text || "")
    .join("\n");
}

function ensureStreamingAssistantElement(message = null) {
  if (currentStreamingElement) return currentStreamingElement;
  currentStreamingText = getAssistantText(message);
  const thinkingRows = thinkingBlocks.apply({ message });
  currentStreamingThinking = thinkingBlocks.text();
  // P1: with a live turn open, the assistant segment renders into the turn's
  // answer slot; demotion moves it into the rail when a tool call follows.
  const turnHost = activeTurn?.answer?.host ?? null;
  currentStreamingElement = messageRenderer.renderAssistantMessage(
    { content: "" },
    true,
    false,
    turnHost,
  );
  currentStreamingStartedAt = Date.now();
  if (activeTurn) {
    for (const row of thinkingRows) {
      messageRenderer.renderStreamingThinkingInto(activeTurn.rail.host, row.text, row.key);
    }
  } else if (currentStreamingThinking) {
    messageRenderer.updateStreamingThinking(currentStreamingElement, currentStreamingThinking);
  }
  if (currentStreamingText) {
    messageRenderer.updateStreamingMessage(currentStreamingElement, currentStreamingText);
  }
  return currentStreamingElement;
}

function handleMessageUpdate(event) {
  startAdoptedTurnClock();
  const { assistantMessageEvent, message } = event;
  if (message?.role === "assistant") {
    ensureStreamingAssistantElement(message);
  }

  if (assistantMessageEvent.type === "thinking_delta") {
    // P1: thinking renders into the rail, never inside .message-content — one
    // row per thinking content block, so the separate reasoning segments of a
    // turn stay separate rows instead of merging into the first one.
    const thinkingRows = thinkingBlocks.apply({
      delta: assistantMessageEvent.delta,
      contentIndex: assistantMessageEvent.contentIndex,
      message,
    });
    currentStreamingThinking = thinkingBlocks.text();
    if (activeTurn) {
      for (const row of thinkingRows) {
        openThinkingKeys.add(row.key);
        messageRenderer.renderStreamingThinkingInto(activeTurn.rail.host, row.text, row.key);
      }
    } else if (currentStreamingElement) {
      messageRenderer.updateStreamingThinking(currentStreamingElement, currentStreamingThinking);
    }
  } else {
    // Any other event of this message ends the streaming reasoning segment: its
    // rail row collapses to a summary (the reader can re-open it). The keys are
    // forgotten here, so a re-opened row is not collapsed again by the next
    // text delta.
    if (openThinkingKeys.size > 0) {
      messageRenderer.collapseRailThinking(activeTurn?.rail.host ?? null, openThinkingKeys);
      openThinkingKeys.clear();
    }
    if (assistantMessageEvent.type === "text_delta") {
      currentStreamingText =
        getAssistantText(message) || currentStreamingText + assistantMessageEvent.delta;
      if (currentStreamingElement) {
        messageRenderer.updateStreamingMessage(currentStreamingElement, currentStreamingText);
      }
    }
  }
}

function handleMessageEnd(message, eventSessionFile = null, entryId = null) {
  // A live persisted message lands on pi's live leaf: the file tip now
  // represents the current branch again, so disk reads may paint once
  // more for this identity (F1 stale-disk marker retirement).
  if (
    liveNavStaleDisk &&
    eventSessionFile &&
    sameLocalPath(eventSessionFile, mirrorActiveSessionFile)
  ) {
    liveNavStaleDisk = null;
  }
  if (message?.role === "user" && entryId) {
    // Pi persisted user entry and included leaf id. Tag live-rendered element
    // so Info-tree scroll and
    // Fork/Edit work immediately, before the next full snapshot.
    const untagged = messagesContainer.querySelector(".message.user:not([data-entry-id])");
    if (untagged) untagged.dataset.entryId = entryId;
  }
  // Live-turn Info-tree update (upstream contract): a persisted user or final
  // assistant message refreshes the OPEN panel from pi's live tree;
  // toolResult activity does not trigger a refresh.
  if (message?.role === "user" || message?.role === "assistant") {
    void refreshInfoTree();
  }
  if (message?.role === "assistant" && message?.stopReason === "error") {
    const provider = message?.provider ? String(message.provider) : "unknown";
    const model = message?.model ? String(message.model) : "unknown";
    const errorMessage = message?.errorMessage
      ? String(message.errorMessage)
      : t("errors.modelRequestFailed");
    messageRenderer.renderError(
      t("errors.modelRequestFailedDetail", { provider, model, message: errorMessage }),
    );
    // Latch the error so a subsequent model switch aborts the stuck run
    // (pi may still be auto-retrying this same failing model).
    lastTurnErrored = true;
  } else if (message?.role === "assistant") {
    lastTurnErrored = false;
  }
  if (message?.role === "assistant" && eventSessionFile) {
    // Same latch, keyed by the session the sidebar and tab bar know.
    const key = localPathKey(eventSessionFile);
    if (message?.stopReason === "error") runErroredFiles.add(key);
    else runErroredFiles.delete(key);
  }
  if (!currentStreamingElement && message?.role === "assistant") {
    ensureStreamingAssistantElement(message);
  }
  if (message?.role === "assistant" && activeTurn) {
    // The final message is authoritative for its thinking blocks — reconcile
    // the rail rows with it so the live turn reads like the history render.
    for (const row of thinkingBlocks.apply({ message })) {
      messageRenderer.renderStreamingThinkingInto(activeTurn.rail.host, row.text, row.key);
    }
    // The message is finished: every reasoning segment of it is a summary row
    // now, whatever event ordering brought the turn here.
    messageRenderer.collapseRailThinking(activeTurn.rail.host);
    openThinkingKeys.clear();
  }
  if (currentStreamingElement) {
    // Pass usage info for cost display
    const usage = message?.usage || null;
    // P1: with a live turn open the rail already owns the thinking block —
    // finalize must not rebuild it inside .message-content (duplicate render
    // of the same thinking in rail AND answer). Flat rendering keeps it.
    messageRenderer.finalizeStreamingMessage(
      currentStreamingElement,
      usage,
      activeTurn ? "" : currentStreamingThinking,
      currentStreamingStartedAt === null ? null : Date.now() - currentStreamingStartedAt,
    );
    // Remember the turn's latest assistant element; agent_end settles the
    // turn's writes and renders the chips row under it (a turn may contain
    // several assistant messages — only the last one gets the row).
    lastTurnAssistantElement = currentStreamingElement;
    if (entryId) lastTurnAssistantElement.dataset.entryId = entryId;
    currentStreamingElement = null;
    currentStreamingThinking = "";
    currentStreamingStartedAt = null;

    // Track current-context usage only. Session aggregate tokens have a
    // single owner in headerStatusBar and are never derived from rendering.
    if (usage?.input) {
      lastInputTokens = usage.input + (usage.cacheRead || 0);
      lastUsage = usage;
    }
    // Extend the authoritative session aggregate with this live completion
    // only. If the session identity has not hydrated yet, request the
    // authoritative snapshot instead of risking an unscoped increment.
    const sessionFile = eventSessionFile || activeSessionFileForStatusBar();
    const applied = headerStatusBar?.applyLiveUsage(
      {
        input: usage?.input || 0,
        output: usage?.output || 0,
        cacheRead: usage?.cacheRead || 0,
        cacheWrite: usage?.cacheWrite || 0,
      },
      { sessionFile },
    );
    if (applied === false) void hydrateHeaderSessionStats();
    headerStatusBar?.sync({ currentUsage: lastUsage });
    updateTokenUsage();
    showNewMessageBadge();
  }
}

function handleToolExecutionStart(event) {
  startAdoptedTurnClock();
  const { toolCallId, toolName, args } = event;
  if (questionnaireCard.handleToolExecutionStart(event)) {
    // The inline card lands at the stream tail: bring it into view like any
    // other new stream content.
    messagesScrollOwner.scrollToBottom();
  }

  state.addToolExecution(toolCallId, {
    toolName,
    args,
    status: "pending",
  });

  if (activeTurn) {
    demoteAnswerSegmentIntoRail();
    turnRailSteps += 1;
    turnRailToolCalls += 1;
    toolCardRenderer.createToolCard(state.getToolExecution(toolCallId), activeTurn.rail.host, {
      mediaHost: activeTurn.media?.host ?? null,
    });
  } else {
    toolCardRenderer.createToolCard(state.getToolExecution(toolCallId));
  }
  filePreviewFollow.onToolStart(event);
}

function handleToolExecutionUpdate(event) {
  const { toolCallId, partialResult } = event;

  state.updateToolExecution(toolCallId, {
    status: "streaming",
    partialResult,
  });

  toolCardRenderer.updateToolCard(state.getToolExecution(toolCallId));
}

function handleToolExecutionEnd(event) {
  // The question is answered (or errored): its log-derived entry must not
  // rebuild a card for the next blocking request.
  questionnaireCard.handleToolExecutionEnd(event);
  const { toolCallId, result, isError } = event;
  const pendingKey = sessionKeyForDialogs();
  if (pendingQuestionsBySession.get(pendingKey)?.toolCallId === toolCallId) {
    pendingQuestionsBySession.delete(pendingKey);
  }

  state.updateToolExecution(toolCallId, {
    status: isError ? "error" : "complete",
    result,
    isError,
  });

  toolCardRenderer.finalizeToolCard(toolCallId, result, isError);
  // Follow the agent's writes so the live preview (e.g. HTML iframes)
  // reflects disk changes without manual reopening. The callback records
  // successful in-workspace writes for the turn-end file chips row (it
  // already gates on success + workspace containment).
  void filePreviewFollow.onToolEnd(event).catch(() => {});
  if (!isError) {
    widgetMirrorRegistry.handleToolResult(
      event.toolName,
      result,
      runtimeIdForTarget(event.__target || wsClient.getRuntimeTarget()),
    );
  }
}

/**
 * A blocking request whose questionnaire card nothing rebuilt — the in-memory
 * park is gone (page reload, cross-workspace return) or its delivery never
 * reached this page — still has its questions in the session log. Rebuild the
 * card from there and hand it the request, so the walker's wait stays
 * answerable instead of degrading to one plain dialog per question.
 *
 * Only this session's log entry is eligible, and the card's own matcher decides
 * whether the request belongs to it: a mismatch rolls the card back and the
 * plain dialog path takes over, so a stale entry can never swallow another
 * tool's dialog.
 */
function adoptLoggedPendingQuestionnaire(request) {
  if (questionnaireCard.isActive()) return false;
  // Only the walker's answerable methods can belong to a questionnaire; the
  // non-blocking frames (notify/setWidget/setStatus) never do.
  if (request?.method !== "select" && request?.method !== "input") return false;
  const pending = pendingQuestionsBySession.get(sessionKeyForDialogs());
  if (!pending) return false;
  const started = questionnaireCard.start({
    toolCallId: pending.toolCallId,
    toolName: "ask_user_question",
    args: { questions: pending.questions },
  });
  if (!started) return false;
  if (questionnaireCard.handleExtensionUIRequest(request)) {
    // The rebuilt card is anchored at the stream tail: bring it into view.
    messagesScrollOwner.scrollToBottom();
    return true;
  }
  questionnaireCard.teardown({ cancelPending: false });
  return false;
}

/** The identity dialogs and the parked/looked-up questionnaire share. */
function sessionKeyForDialogs() {
  return activeUiSessionFile ?? mirrorActiveSessionFile ?? null;
}

function handleExtensionUIRequest(
  event,
  runtimeId = runtimeIdForTarget(event?.__target || wsClient.getRuntimeTarget()),
) {
  if (questionnaireCard.handleExtensionUIRequest(event)) return;
  if (safetyGuardDialog.handleExtensionUIRequest(event)) return;
  if (adoptLoggedPendingQuestionnaire(event)) return;
  switch (event.method) {
    case "select":
      dialogHandler.showSelect(event);
      break;
    case "confirm":
      dialogHandler.showConfirm(event);
      break;
    case "input":
      dialogHandler.showInput(event);
      break;
    case "editor":
      dialogHandler.showEditor(event);
      break;
    case "notify":
      // Suppress /todos only when the matching runtime has visible mirrored state.
      if (widgetMirrorRegistry.handleCommandNotify(event.message, runtimeId)) break;
      // A non-blocking notify must not land in the transcript while paged
      // history is loading/rendering: it would flash ahead of the content or
      // be wiped by the first render. Defer until the page settles, keeping
      // the runtime/identity so a switch drops another session's notice.
      if (pagedHistoryDeferringExtensionNotify()) {
        deferredExtensionNotifies.push({
          event,
          runtimeId,
          identity: captureForegroundIdentity(),
          target: event.__target || wsClient.getRuntimeTarget(),
        });
        break;
      }
      dialogHandler.showNotification(event);
      break;
    case "setStatus":
      break;
    case "setWidget":
      widgetMirrorRegistry.handleWidgetRequest(event, runtimeId);
      break;
    default:
      console.warn("[App] Unknown extension UI method:", event.method);
  }
}

// ═══════════════════════════════════════
// Input handling — textarea with auto-resize
// ═══════════════════════════════════════

chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  sendMessage();
});

messageInput.addEventListener("keydown", (e) => {
  // IME composition uses Enter to confirm candidates; never send during composition.
  // Some WebKit/IME combinations report Enter candidate confirmation with
  // `isComposing === false` but `keyCode === 229`, so keep the legacy fallback.
  const isImeComposing = e.isComposing || e.keyCode === 229;
  if (isImeComposing) return;

  // Option/Alt+Enter queues a follow-up while a run is streaming (C5). The
  // interception must precede the plain-Enter branch, which would otherwise
  // treat Alt+Enter as a normal send.
  if (e.key === "Enter" && e.altKey && !e.shiftKey) {
    e.preventDefault();
    void sendFollowUp();
    return;
  }

  // Enter sends, Shift+Enter inserts newline
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

// WKWebView (Tauri 2) can turn an unconsumed arrow keyDown into insertText
// with the legacy C0 encoding (U+001D = right …): strip it at the composer.
guardComposerArrowInsertion(messageInput);

function resizeComposerInput() {
  messageInput.style.height = "auto";
  const height = messageInput.scrollHeight;
  // A hidden composer (tabs-empty-project hides .input-area) reports 0; keep
  // the auto height so the settled layout uses rows=2 instead of pinning 0.
  if (height > 0) messageInput.style.height = `${Math.min(height, 160)}px`;
}

// Auto-resize textarea; unsent text persists per session as a C4 draft.
messageInput.addEventListener("input", () => {
  resizeComposerInput();
  scheduleDraftSave();
});

// Floating Copy / Add to chat bar for selections in answers and tool output.
// The module owns the bar; this layer only lands the piece in the composer
// draft (never sends) — its "input" event drives resize, draft save and send state.
setupSelectionActions({ container: messagesElement });
document.addEventListener("selection-insert", (event) => {
  insertSelectionAtCaret(messageInput, event.detail?.text);
});

// ═══════════════════════════════════════
// Image attachment
// ═══════════════════════════════════════

const attachBtn = document.getElementById("attach-btn");
setButtonIcon(attachBtn, "plus", { size: 16 });
const imageInput = document.getElementById("image-input");
const imagePreviews = document.getElementById("image-previews");
const composerCard = document.getElementById("composer-card");

// Image attachments: attach button, native picker, paste/drop, previews.
// Uses the shared helper so the main chat and ephemeral chats stay in lockstep.
// The file-tree drag handler (text/plain path mention) stays inline because it
// is main-chat-only behavior; only the image portion delegates to the helper.
const mainPasteOffload = setupComposerPasteOffload({
  textarea: messageInput,
  container: composerCard,
  offload: async (content) => {
    const response = await fetch("/v2/paste-offload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok)
      throw new Error(
        result?.error?.code || result?.error || `Paste offload failed: ${response.status}`,
      );
    return result?.path;
  },
  disabledReason: remoteHost ? t("input.pasteRemoteDisabled") : null,
  t,
});
const mainImageAttachments = setupComposerImageAttachments({
  document,
  composerCard,
  textarea: messageInput,
  attachBtn,
  imageInput,
  imagePreviews,
  processImageFile,
  processImagePayload,
  pickImageFiles: (cwd) => transport.pickImageFiles(cwd),
  getWorkspacePath: getCurrentWorkspacePath,
  isNativeAvailable: nativeAvailable,
  onError: (message) => messageRenderer.renderError(message),
  t,
});
composerCard.addEventListener(
  "drop",
  (e) => {
    // File Tree drag: text/plain carries an absolute path. Image drops are
    // handled by mainImageAttachments already; this listener only intercepts
    // text/plain path mentions before the helper runs.
    const rawPath = e.dataTransfer.getData("text/plain");
    if (rawPath && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(rawPath)) {
      if (fileBrowser.insertFileMention(rawPath)) {
        e.stopPropagation();
      }
    }
  },
  true,
);

// ═══════════════════════════════════════
// Send message (with images)
// ═══════════════════════════════════════

// Direct sends are delivery-recorded (C3): the composer's text and attachments
// are released only on Pi's correlated acceptance, restored on rejection, and
// surfaced as an unconfirmed pill when no reply arrives within 8s.
const attachmentCommandImage = (img) => ({
  type: "image",
  data: img.data,
  mimeType: img.mimeType || "image/png",
});

function composerIdentity() {
  return resolveComposerSessionIdentity({
    activeUiSessionFile,
    runtimeTarget: wsClient.getRuntimeTarget(),
  });
}

const promptDelivery = createPromptDelivery({
  send: (cmd) => wsClient.sendRuntimeWithId(cmd),
  onAccept: (record, { late }) => {
    updateUI();
    // A pull-back already restored the text on purpose; never fight it.
    if (late && record.pulledBack) return;
    // The reply can land after a session switch, where the composer shows the
    // incoming identity's own draft: mutating it (and its stored draft below)
    // would delete work that has nothing to do with this send. Same guard as
    // onReject.
    if (record.sessionIdentity && record.sessionIdentity !== composerIdentity()) return;
    if (messageInput.value === record.textAtSend) {
      messageInput.value = "";
      resizeComposerInput();
    }
    if (record.imageSources.length > 0) {
      mainImageAttachments.removePendingImages(record.imageSources);
      // A session switch stashed the same image objects for the sending
      // identity; consume them there too or switching back would resurrect
      // already-accepted attachments.
      if (record.sessionIdentity && attachmentStash.has(record.sessionIdentity)) {
        const remaining = attachmentStash
          .get(record.sessionIdentity)
          .filter((img) => !record.imageSources.includes(img));
        if (remaining.length > 0) attachmentStash.set(record.sessionIdentity, remaining);
        else attachmentStash.delete(record.sessionIdentity);
      }
    }
    if (record.sessionIdentity) {
      const stored = composerDraftStore.get(record.sessionIdentity);
      if (stored === record.textAtSend || stored === record.text) {
        void composerDraftStore.clear(record.sessionIdentity);
      }
    }
    renderQueuedMessages();
  },
  onReject: (record, reason) => {
    updateUI();
    // Only a rejection of a send dispatched while idle may unlock the
    // streaming UI: that run never started. A dispatch made mid-run
    // (follow_up, or a direct send racing a run) must not end another
    // run's streaming state.
    if (record.streamingAtDispatch === false) {
      state.setStreaming(false);
      showTypingIndicator(false);
    }
    messageRenderer.renderError(
      reason?.code === "command_too_large"
        ? t("errors.messageTooLarge")
        : t("errors.messageNotDelivered", { detail: reason?.message || reason?.code || "" }),
    );
    // A dispatched follow-up item returns to the HEAD of its queue (D6,
    // 2026-09-26 spec): its text belongs to the queue, not the composer, and
    // in-order retry must not jump behind items that never left.
    // Pulled back first? The user already holds the text in the composer —
    // re-queueing would duplicate it in both places.
    if (record.meta?.followUpQueue && record.pulledBack) {
      followUpDrainInFlight = false;
      renderQueuedMessages();
      return;
    }
    const requeued = record.meta?.followUpQueue;
    if (requeued) {
      followUpQueue.unshift(requeued.key, requeued.item);
      // Images went with the item; put them back in the previews, but only
      // when this identity still owns the composer — a switched session
      // keeps them on the queued item instead of leaking into another
      // session's composer.
      if (
        Array.isArray(requeued.item.images) &&
        requeued.item.images.length > 0 &&
        record.sessionIdentity === composerIdentity()
      ) {
        mainImageAttachments.replacePendingImages([
          ...mainImageAttachments.getPendingImages(),
          ...requeued.item.images,
        ]);
      }
      followUpDrainInFlight = false;
      renderQueuedMessages();
      return;
    }
    if (record.pulledBack) return; // text already back in the composer
    if (record.sessionIdentity && record.sessionIdentity !== composerIdentity()) {
      // The visible composer now belongs to another session: never touch its
      // DOM. The failed text goes back to the sending identity's draft store,
      // and only where it cannot overwrite a newer draft (an empty store, or
      // one still holding exactly the failed send's own text).
      const stored = composerDraftStore.get(record.sessionIdentity);
      if (!stored || stored === record.textAtSend) {
        void composerDraftStore.save(record.sessionIdentity, record.text);
      }
      renderQueuedMessages();
      return;
    }
    const current = messageInput.value;
    if (!current.trim()) {
      messageInput.value = record.text;
    } else if (current !== record.textAtSend) {
      // Newer draft wins position; the failed text is appended after it.
      messageInput.value = `${current}\n${record.text}`;
    }
    resizeComposerInput();
    // A rejected drain-dispatch never sees agent_start, which is what
    // releases the drain guard — release it here or the queue stalls until
    // the next unrelated run.
    followUpDrainInFlight = false;
    renderQueuedMessages();
  },
  onUnconfirmed: () => {
    updateUI();
    renderQueuedMessages();
  },
});

// ── Per-session composer drafts (C4) ──────────────────────────────────────
// Drafts are keyed by the composer session identity, debounced while typing,
// and force-saved at every edge where the page may stop running. Attachments
// are stashed in memory per identity (persisting image bytes is out of scope).
const composerDraftStore = createComposerDraftStore({ preferences: preferencesClient });
void composerDraftStore.loadAll();
const attachmentStash = new Map(); // identity -> pending image objects
let draftSaveTimer = null;

function scheduleDraftSave() {
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => {
    draftSaveTimer = null;
    const text = messageInput.value;
    if (text.trim()) void composerDraftStore.save(composerIdentity(), text);
    else void composerDraftStore.clear(composerIdentity());
  }, 300);
}

/** Force-save the draft. Resolves false when a reload would lose it (F-04):
 *  the host switch respects that, pagehide/visibilitychange ignore it. */
async function flushDraftNow() {
  if (draftSaveTimer) {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = null;
  }
  const text = messageInput.value;
  if (text.trim()) return composerDraftStore.save(composerIdentity(), text);
  return composerDraftStore.clear(composerIdentity());
}

window.addEventListener("pagehide", flushDraftNow);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushDraftNow();
});

// Session switch: the outgoing identity's draft/attachments are captured
// synchronously (a pending timer is not a saved draft), then the incoming
// identity's state restores. The composer text is REPLACED unconditionally:
// whatever it held belongs to the outgoing identity, so keeping it would leak
// (and let the user send) one session's draft while authoring for another.
// A cross-page swap-navigation draft was already force-saved for its own
// identity before navigation; the incoming session's own draft is what shows.
function switchComposerIdentityState(previousIdentity) {
  if (draftSaveTimer) {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = null;
  }
  const outgoing = messageInput.value;
  if (outgoing.trim()) void composerDraftStore.save(previousIdentity, outgoing);
  else void composerDraftStore.clear(previousIdentity);
  const outgoingImages = mainImageAttachments.getPendingImages();
  if (outgoingImages.length > 0) attachmentStash.set(previousIdentity, outgoingImages);
  else attachmentStash.delete(previousIdentity);

  // The pi queue pills (and their Clear-queue button) belong to the runtime
  // that produced them. This seam is where every session-identity change lands
  // — including the in-page same-workspace switch, which does not reload the
  // page — so the previous session's queue must not stay on screen as if it
  // were the new session's. The incoming session's own parked queue paints in
  // its place: pi re-emits queue_update only on mutation, so the park (not pi)
  // restores a queue that is still live in the runtime we are returning to.
  renderPiQueue(piQueuePark.get(activeUiSessionFile));
  // The local follow-up queue is keyed by session file: repaint it for the
  // incoming identity at the same seam.
  renderQueuedMessages();

  const nextIdentity = composerIdentity();
  mainImageAttachments.replacePendingImages(attachmentStash.get(nextIdentity) || []);
  setComposerDraft(composerDraftStore.get(nextIdentity) || "");
}

function refreshSidebarAfterUserPrompt() {
  sidebar.refresh().catch(() => {});
}

function markPendingNewSessionRefresh() {
  pendingNewSessionRefresh = shouldRefreshSidebarForNewSession({ mirrorActiveSessionFile });
}

function subscribeToLiveRuntimeTargets() {
  void liveRuntimeSubscriptions.refresh();
}

/**
 * §5/§7: another window owns the project on screen, so this composer may not
 * act on it. The disabled input is a paint — every send path re-checks here,
 * including after each await it holds the composer across.
 */
function mirroredComposer() {
  if (sessionTabs?.isProjectMirror(sessionTabs.currentWorkspaceId())) return true;
  // Classic windows have no project-level mirror: the session IS the scope.
  return classicControlMirror.isMirrored(wsClient.getRuntimeTarget()?.sessionId);
}

function sendMessage() {
  if (mainPasteOffload.isBusy()) return;
  if (mirroredComposer()) return;
  if (!currentOnboardingState().canQuery) return;
  // The stopped session's runtime is gone and cannot be respawned by a send.
  if (sessionStoppedBanner.isStopped(activeUiSessionFile)) return;
  // One correlated send at a time: the delivery record owns the input until
  // acceptance/rejection settles, so a second Enter cannot double-send.
  if (promptDelivery.hasAwaiting(composerIdentity())) return;

  const message = messageInput.value.trim();
  if (!message) return;

  if (state.isStreaming) {
    // Streaming-Enter sends REAL steering (2026-09-19 steering spec): the
    // local client-side queue is gone — the message goes to pi now and is
    // injected between tool calls; the "Steer" pill comes from queue_update.
    // sendSteering builds its own command and attachment snapshot, so this
    // branch returns before the direct-send work below.
    void sendSteering();
    return;
  }

  const cmd = {
    type: "prompt",
    message,
  };

  // Snapshot pending attachments without consuming them: previews stay up,
  // acceptance removes exactly these, and a rejection leaves them pending.
  const imageSources = [...mainImageAttachments.getPendingImages()];
  if (imageSources.length > 0) {
    cmd.images = imageSources.map(attachmentCommandImage);
  }

  lastSentMessage = message;
  // Direct sends are immediate. Mark a fresh runtime here too, or its
  // first persisted JSONL never triggers refreshSidebarForNewSession() and
  // appears only after the user manually refreshes the sidebar.
  markPendingNewSessionRefresh();
  const optimisticEl = renderNavigableUserMessage({
    content: message,
    images: cmd.images,
    timestamp: Date.now(),
  });
  // P1: the bubble awaits agent_start's claim into the open turn; the key
  // stops a stale bubble from crossing sessions/runtimes.
  pendingUserEl = optimisticEl;
  pendingUserKey = runtimeKeyOf(wsClient.getRuntimeTarget());
  pendingPromptPreview = message;
  promptDelivery.dispatch(cmd, {
    kind: "prompt",
    text: message,
    textAtSend: messageInput.value,
    images: cmd.images || [],
    imageSources,
    sessionIdentity: composerIdentity(),
    streamingAtDispatch: state.isStreaming,
  });
}

// ── Follow-up queue send (C5) ──────────────────────────────────────────────
// `follow_up` only queues inside pi; extension commands cannot be queued
// (they execute immediately even mid-run), so the send intent consults the
// same get_commands registry the composer menu reads.
let extensionCommandNames = null; // Set<string> | null (null = registry not loaded)

// The probe rides the send path (steer/follow_up intent): a busy pi must not
// hold Enter hostage behind the 15s default — 2s caps the wait. The composer
// MENU's catalog load keeps its own long timeout (it has a loading state).
const EXTENSION_COMMAND_PROBE_TIMEOUT_MS = 2000;

async function loadExtensionCommandNames() {
  if (extensionCommandNames) return extensionCommandNames;
  try {
    const data = await wsRequest({ type: "get_commands" }, EXTENSION_COMMAND_PROBE_TIMEOUT_MS);
    extensionCommandNames = new Set(
      (Array.isArray(data?.commands) ? data.commands : [])
        .filter((command) => command?.source === "extension" && typeof command?.name === "string")
        .map((command) => command.name.replace(/^\//, "").toLowerCase()),
    );
  } catch {
    // Transient timeout: stay unloaded so the next send retries — caching an
    // empty registry permanently would misclassify extension commands as
    // steerable text. This call degrades to "no extension commands"; a wrong
    // steer is rejected by pi and restored by the C3 record.
    return new Set();
  }
  return extensionCommandNames;
}

function firstCommandToken(message) {
  const match = String(message).match(/^\/([^\s]+)/);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Streaming-Enter send (2026-09-19 steering spec): plain text goes as
 * `prompt + streamingBehavior:"steer"` (delivered between tool calls, before
 * the next LLM call — genuine mid-run course correction); an extension
 * command goes as a bare prompt (the protocol executes those immediately
 * even mid-run). No optimistic bubble — the "Steer" pill renders from
 * queue_update; delivery rides the C3 record like every other send.
 */
async function sendSteering() {
  if (mainPasteOffload.isBusy()) return;
  if (mirroredComposer()) return;
  if (!currentOnboardingState().canQuery) return;
  if (promptDelivery.hasAwaiting(composerIdentity())) return;
  const message = messageInput.value.trim();
  if (!message) return;

  const token = firstCommandToken(message);
  const extensionCommand = token ? (await loadExtensionCommandNames()).has(token) : false;
  // The probe above is a round trip, so another Enter can have taken the
  // delivery record while it was in flight — dispatching here would deliver the
  // same steer twice.
  if (promptDelivery.hasAwaiting(composerIdentity())) return;
  // A take-over can land during that probe: re-read the mirror state, or this
  // window steers a runtime it no longer controls.
  if (mirroredComposer()) return;
  const intent = planSteeringSend({ streaming: state.isStreaming, extensionCommand });
  if (intent === "direct") {
    sendMessage(); // not streaming (or fell idle between keypress and here)
    return;
  }

  const cmd = { type: "prompt", message };
  if (intent === "steer") cmd.streamingBehavior = "steer";
  // intent === "prompt-now": extension commands execute immediately, even
  // during streaming — a bare prompt is the protocol-sanctioned form.
  const imageSources = [...mainImageAttachments.getPendingImages()];
  if (imageSources.length > 0) {
    cmd.images = imageSources.map(attachmentCommandImage);
  }
  promptDelivery.dispatch(cmd, {
    kind: intent === "steer" ? "steer" : "prompt",
    text: message,
    textAtSend: messageInput.value,
    images: cmd.images || [],
    imageSources,
    sessionIdentity: composerIdentity(),
    // A steer (or a mid-run extension command) is dispatched while a run is
    // active: a rejection must not unlock that run's streaming state.
    streamingAtDispatch: state.isStreaming,
  });
}

async function sendFollowUp() {
  if (mainPasteOffload.isBusy()) return;
  if (mirroredComposer()) return;
  if (!currentOnboardingState().canQuery) return;
  if (promptDelivery.hasAwaiting(composerIdentity())) return;
  const message = messageInput.value.trim();
  if (!message) return;

  const token = firstCommandToken(message);
  const extensionCommand = token ? (await loadExtensionCommandNames()).has(token) : false;
  // Same in-flight window as sendSteering: re-check before dispatching.
  if (promptDelivery.hasAwaiting(composerIdentity())) return;
  if (mirroredComposer()) return;
  if (planFollowUpSend({ streaming: state.isStreaming, extensionCommand }) === "direct") {
    // Idle (user intent is delivery) or an extension command (executes
    // immediately): the plain Enter path is the correct behavior.
    sendMessage();
    return;
  }

  // Streaming: the follow-up parks in Picot's own queue (2026-09-26 spec) —
  // pi's follow_up bucket has no per-item protocol (clear_queue is all-or-
  // nothing), so the queue this UI edits and drains lives client-side. No
  // wire frame, no C3 record: the item is local until drained or sent now.
  const imageSources = [...mainImageAttachments.getPendingImages()];
  followUpQueue.append(sessionKeyForDialogs(), { text: message, images: imageSources });
  if (imageSources.length > 0) mainImageAttachments.replacePendingImages([]);
  messageInput.value = "";
  messageInput.dispatchEvent(new Event("input", { bubbles: true }));
  renderQueuedMessages();
}

/**
 * Send one queued follow-up outside the composer. Idle sends take the direct
 * prompt path (optimistic bubble included); a run in progress gets the item as
 * a steer — "send now" never aborts the current task (spec D4). Rejection is
 * C3's: the item's text returns to the composer, it is not re-queued.
 */
function dispatchFollowUpItem(item, queueKey = sessionKeyForDialogs() ?? "") {
  const images = Array.isArray(item.images) ? item.images : [];
  const cmd = { type: "prompt", message: item.text };
  if (images.length > 0) cmd.images = images.map(attachmentCommandImage);
  if (state.isStreaming) cmd.streamingBehavior = "steer";
  if (!state.isStreaming) {
    markPendingNewSessionRefresh();
    // Match direct sends: the optimistic user bubble already represents Pi's
    // upcoming message_start(user), so do not render its echo a second time.
    lastSentMessage = item.text;
    // Same claim-into-turn contract as sendMessage: the bubble waits for
    // agent_start to fold into the open turn's user row.
    pendingUserEl = renderNavigableUserMessage({
      content: item.text,
      images: cmd.images,
      timestamp: Date.now(),
    });
    pendingUserKey = runtimeKeyOf(wsClient.getRuntimeTarget());
    pendingPromptPreview = item.text;
  }
  promptDelivery.dispatch(cmd, {
    kind: state.isStreaming ? "steer" : "prompt",
    text: item.text,
    textAtSend: "",
    images: cmd.images || [],
    imageSources: images,
    sessionIdentity: composerIdentity(),
    streamingAtDispatch: state.isStreaming,
    // The rejection path re-queues the item (D6, 2026-09-26 spec) instead of
    // dumping its text into the composer.
    meta: { followUpQueue: { key: queueKey, item } },
  });
}

/** Drain one queued follow-up once the run is authoritatively done. */
function maybeDrainFollowUpQueue() {
  if (followUpDrainInFlight || state.isStreaming) return;
  // §7: a mirrored project's run belongs to another window; its idle snapshot
  // must not release this window's queue into that runtime. The items wait for
  // the take-back.
  if (mirroredComposer()) return;
  // A delivery still in flight owns the send slot; the item keeps its place
  // and the next settled signal retries the drain.
  if (promptDelivery.hasAwaiting(composerIdentity())) return;
  // No known session file yet (pre-snapshot): an anonymous bucket still
  // holds the items so they render and drain instead of vanishing.
  const key = sessionKeyForDialogs() ?? "";
  const next = followUpQueue.shift(key);
  if (!next) return;
  followUpDrainInFlight = true;
  dispatchFollowUpItem(next);
  renderQueuedMessages();
}

// The park mirrors pi's live queue for a session whose runtime is backgrounded;
// see ARCHITECTURE on runtimes surviving session switches.
const piQueuePark = createPiQueuePark();

// B′ in-place stopped state: sessions whose runtime died keep their view,
// but the view must say so (banner) and the composer stays dead until a
// fresh runtime spawns — sending cannot respawn (host rejects dead targets).
const sessionStoppedBanner = createSessionStoppedBanner({ chatEl: messagesElement });

// Follow-ups queue Picot-side (2026-09-26 spec): pi's queue protocol is
// all-or-nothing, so per-item edit/delete needs a client-owned truth keyed by
// session file. Enter-while-streaming still goes to pi as a steer directly.
const followUpQueue = createFollowUpQueue();
// One drain in flight at a time: mirror-sync and the disk render both funnel
// into the same idle check, and a second shift before agent_start would send
// two prompts racing each other.
let followUpDrainInFlight = false;

const queuedMessagesEl = document.getElementById("queued-messages");

function followUpQueueRow(item) {
  const row = document.createElement("div");
  row.className = "queued-msg followup-msg";
  const label = document.createElement("span");
  label.className = "queued-msg-label";
  label.textContent = t("queue.followUp");
  const text = document.createElement("span");
  text.className = "queued-msg-text";
  text.textContent = item.text;
  row.append(label, text);
  const actions = document.createElement("span");
  actions.className = "queued-msg-actions";
  const action = (iconName, labelKey, handler) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "queued-msg-action";
    button.setAttribute("aria-label", t(labelKey));
    button.title = t(labelKey);
    const icon = createIcon(iconName, { size: 12 });
    if (icon) button.appendChild(icon);
    button.addEventListener("click", handler);
    actions.appendChild(button);
  };
  action("pencil", "queue.edit", () => {
    if (!followUpQueue.remove(sessionKeyForDialogs(), item.id)) return;
    // Restore convention shared with clear_queue's refill: empty composer
    // takes the text as-is, a draft keeps its position and the item appends.
    if (!messageInput.value.trim()) messageInput.value = item.text;
    else if (!messageInput.value.includes(item.text))
      messageInput.value = `${messageInput.value}\n${item.text}`;
    if (item.images?.length) {
      // A rejected dispatch may have restored these same objects to the
      // previews already; append only what is genuinely missing.
      const pending = mainImageAttachments.getPendingImages();
      const missing = item.images.filter((img) => !pending.includes(img));
      if (missing.length) {
        mainImageAttachments.replacePendingImages([...pending, ...missing]);
      }
    }
    messageInput.dispatchEvent(new Event("input", { bubbles: true }));
    renderQueuedMessages();
    messageInput.focus();
  });
  action("trash-2", "queue.delete", () => {
    followUpQueue.remove(sessionKeyForDialogs(), item.id);
    renderQueuedMessages();
  });
  action("arrow-up", "queue.sendNow", () => {
    // One correlated send at a time (same contract as Enter): a delivery
    // still awaiting Pi's reply owns the composer's send slot.
    if (promptDelivery.hasAwaiting(composerIdentity())) return;
    if (!followUpQueue.remove(sessionKeyForDialogs(), item.id)) return;
    dispatchFollowUpItem(item);
    renderQueuedMessages();
  });
  row.appendChild(actions);
  return row;
}

function renderQueuedMessages() {
  // This area renders two sources: Picot's own follow-up queue (editable,
  // per-item) and C3's unconfirmed-delivery pills (click to pull back).
  queuedMessagesEl.replaceChildren();
  const queueKey = sessionKeyForDialogs() ?? "";
  const queuedItems = followUpQueue.items(queueKey);
  const unconfirmedRecords = promptDelivery.unconfirmed();
  if (unconfirmedRecords.length === 0 && queuedItems.length === 0) {
    queuedMessagesEl.classList.add("hidden");
    return;
  }
  queuedMessagesEl.classList.remove("hidden");
  for (const item of queuedItems) queuedMessagesEl.appendChild(followUpQueueRow(item));
  for (const record of unconfirmedRecords) {
    const item = document.createElement("div");
    item.className = "queued-msg unconfirmed-msg";
    item.title = t("queue.unconfirmedSend");
    const label = document.createElement("span");
    label.className = "queued-msg-label";
    label.textContent = t("queue.unconfirmedSend");
    const message = document.createElement("span");
    message.className = "queued-msg-text";
    message.textContent = record.text;
    item.append(label, message);
    // Clicking the pill restores its text without sending.
    item.addEventListener("click", () => {
      if (!promptDelivery.pullBack(record.requestId)) return;
      if (!messageInput.value.trim()) messageInput.value = record.text;
      else if (!messageInput.value.includes(record.text))
        messageInput.value = `${messageInput.value}\n${record.text}`;
      messageInput.dispatchEvent(new Event("input", { bubbles: true }));
      // The record is gone, so the pill must not survive this render pass.
      renderQueuedMessages();
      messageInput.focus();
    });
    queuedMessagesEl.appendChild(item);
  }
}

function renderPiQueue(queue) {
  // pi 侧 steer/followUp 队列（queue_update 事件）。本地客户端队列已删除
  // （2026-09-19 steering spec）：Enter=steer、Alt+Enter=follow_up 都排 pi 队列，
  // 这里是唯一的队列展示面，pill 只读；清空走 clear_queue（Q2-A）。
  // Accepts a live queue_update event or the session's parked report.
  const steering = Array.isArray(queue?.steering) ? queue.steering : [];
  const followUp = Array.isArray(queue?.followUp) ? queue.followUp : [];
  const el = getOrCreatePiQueueEl();
  el.replaceChildren();
  const items = [
    ...steering.map((msg) => ({ kind: t("queue.steering"), msg })),
    ...followUp.map((msg) => ({ kind: t("queue.followUp"), msg })),
  ];
  if (items.length === 0) {
    el.classList.add("hidden");
    return;
  }
  el.classList.remove("hidden");
  // Header with the one protocol-supported cancel: clear_queue removes ALL
  // queued steering+followUp and returns their text, which lands back in the
  // composer (Q2-A — per-item removal does not exist).
  const header = document.createElement("div");
  header.className = "pi-queue-header";
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "pi-queue-clear";
  clear.textContent = t("queue.clearQueue");
  clear.setAttribute("aria-label", t("queue.clearQueue"));
  clear.addEventListener("click", () => void clearPiQueueAndRestore());
  header.appendChild(clear);
  el.appendChild(header);
  for (const { kind, msg } of items) {
    const item = document.createElement("div");
    item.className = "queued-msg pi-queued-msg";
    const label = document.createElement("span");
    label.className = "queued-msg-label";
    label.textContent = kind;
    const text = document.createElement("span");
    text.className = "queued-msg-text";
    text.textContent = msg;
    item.append(label, text);
    el.appendChild(item);
  }
}

function getOrCreatePiQueueEl() {
  let el = document.getElementById("pi-queue");
  if (!el) {
    el = document.createElement("div");
    el.id = "pi-queue";
    el.className = "hidden";
    queuedMessagesEl.insertAdjacentElement("afterend", el);
  }
  return el;
}

abortBtn.addEventListener("click", () => {
  abortCurrentRun();
});

// ═══════════════════════════════════════
// Command Palette
// ═══════════════════════════════════════

const commandBtn = document.getElementById("command-btn");
setButtonIcon(commandBtn, "bot", { size: 16 });
const commandPalette = document.getElementById("command-palette");
const commandList = document.getElementById("command-list");

const commands = [
  {
    icon: "text-collapse",
    label: t("input.compact"),
    desc: t("input.compactDesc"),
    action: () => requestCompact(),
  },
  // Session export rides a desktop-only host op (D2): a remote host hides it.
  ...(remoteHost
    ? []
    : [
        {
          icon: "clipboard",
          label: t("input.exportHtml"),
          desc: t("input.exportHtmlDesc"),
          action: () => rpcExportHtml(),
        },
      ]),
  {
    icon: "bar-chart",
    label: t("input.sessionStats"),
    desc: t("input.sessionStatsDesc"),
    action: () => showSessionStats(),
  },
  {
    icon: "chevrons-down",
    label: t("input.expandAllTools"),
    desc: t("input.expandAllToolsDesc"),
    action: () => {
      setAllProcessRailsExpanded(true);
      toolCardRenderer.expandAll();
    },
  },
  {
    icon: "chevrons-up",
    label: t("input.collapseAllTools"),
    desc: t("input.collapseAllToolsDesc"),
    action: () => {
      setAllProcessRailsExpanded(false);
      toolCardRenderer.collapseAll();
    },
  },
];

/**
 * Expand/collapse every process rail on screen. A collapsed rail group hides
 * all of its cards, so card-level expansion alone has no visible effect —
 * the group wrappers must toggle too (covers live .turn-rail and history
 * .process-details-group alike; both share the process-details base class).
 */
function setAllProcessRailsExpanded(expanded) {
  messagesElement.querySelectorAll(".process-details-group").forEach((el) => {
    el.classList.toggle("expanded", expanded);
    el.querySelector(".process-details-toggle")?.setAttribute("aria-expanded", String(expanded));
  });
}
const mainCommandMenu = setupComposerCommandMenu({
  button: commandBtn,
  menu: commandPalette,
  list: commandList,
  getCommands: () => commands,
  document,
  createIcon,
});

// Split send button (2026-09-19 manual review): the caret beside Send is a
// DIRECT delayed-send control — no dropdown, no floating widget. The click
// shares sendFollowUp with Option/Alt+Enter, so idle degrades to a direct
// send and extension commands take the normal path automatically.
const sendCaretBtn = document.getElementById("send-caret-btn");
setButtonIcon(sendCaretBtn, "chevron-up", { size: 12 });
sendCaretBtn.addEventListener("click", () => void sendFollowUp());

// Commands the embedded Pi RPC protocol answers directly (pi `docs/rpc.md`).
// The native runtime forwards these as a v2 `runtime_request`; there is no
// longer an in-Pi HTTP handler to POST them to.
const RUNTIME_RPC_COMMANDS = new Set([
  "set_model",
  "cycle_model",
  "get_available_models",
  "get_available_thinking_levels",
  "set_thinking_level",
  "cycle_thinking_level",
  "set_auto_compaction",
  "set_session_name",
  "get_session_stats",
  "get_state",
  "new_session",
  // pi 0.84.4+: removes ALL queued steering/followUp and returns their text
  // (queue clearing, 2026-09-19 steering spec). The host forwards runtime
  // commands verbatim — this table is the only gate.
  "clear_queue",
]);

// Commands owned by the Rust host control plane rather than the runtime. A Map
// keeps the lookup prototype-free without depending on `Object.hasOwn`, which is
// newer than the WebKit baseline this WebView targets.
const HOST_CONTROL_COMMANDS = new Map([
  ["get_pi_version", () => transport.getPiVersion()],
  ["get_app_version", () => transport.getAppVersion()],
  ["is_dev", () => transport.isDev()],
]);

// Skills surfaces were retired with /api/rpc and are now native host
// controls; the slash-command list reads the runtime's own command registry
// (get_commands). Skills and prompt templates are the expansion-type entries
// (both expand on send; extension commands execute code and stay excluded),
// so a `/skill:` or `/template` typed in the composer always matches Pi.
const RUNTIME_GET_COMMANDS_TIMEOUT_MS = 15000;
async function listSlashCommandsViaRuntime() {
  const data = await wsRequest({ type: "get_commands" }, RUNTIME_GET_COMMANDS_TIMEOUT_MS);
  const commands = Array.isArray(data?.commands) ? data.commands : [];
  return {
    commands: commands
      .filter(
        (command) =>
          (command?.source === "skill" || command?.source === "prompt") &&
          typeof command?.name === "string" &&
          command.name.length > 0,
      )
      .map((command) => ({
        command: `/${command.name}`,
        name: command.name.replace(/^skill:/, ""),
        description: typeof command?.description === "string" ? command.description.trim() : "",
        scope: command?.location === "project" ? "project" : "personal",
        kind: command.source === "prompt" ? "prompt" : "skill",
      })),
  };
}
// Skill/settings inventory ops ride the /picot-config bridge: the live Pi
// process owns skill discovery and settings mutation, so scopes resolve
// against the active workspace exactly as chat does. The bridge resolves
// { ok, data }; rpcCommand callers expect the bare data payload.
const bridgeData = (op, params, options = {}) =>
  settingsConfigGateway.call(op, params, options).then((result) => {
    if (!result?.ok) throw new Error(result?.error || `${op} failed`);
    return result.data ?? {};
  });
const SKILL_HOST_COMMANDS = new Map([
  ["list_slash_commands", () => listSlashCommandsViaRuntime()],
  // Discovered-skills inventory: host control ops (no Pi runtime needed,
  // works at landing). The package-skills entries below stay on the bridge —
  // their inventory/mutation carries project-delta semantics that only the
  // bridge implementation has (the host port drifted).
  ["list_skill_inventory", (cmd) => transport.listSkillInventory(cmd.scope)],
  [
    "list_package_skill_inventory",
    (cmd) => bridgeData("list_package_skill_inventory", { scope: cmd.scope }),
  ],
  ["set_skill_enabled", (cmd) => transport.setSkillEnabled(cmd.scope, cmd.target, cmd.enabled)],
  [
    "set_package_skill_enabled",
    (cmd) =>
      bridgeData("set_package_skill_enabled", {
        scope: cmd.scope,
        target: cmd.target,
        enabled: cmd.enabled,
      }),
  ],
  [
    "set_default_thinking_level",
    (cmd) => bridgeData("set_default_thinking_level", { level: cmd.level }),
  ],
  ["get_default_auto_compaction", () => bridgeData("get_default_auto_compaction", {})],
  [
    "set_default_auto_compaction",
    (cmd) => bridgeData("set_default_auto_compaction", { enabled: cmd.enabled }),
  ],
  ["get_default_codemode", () => bridgeData("get_default_codemode", {})],
  ["set_default_codemode", (cmd) => bridgeData("set_default_codemode", { enabled: cmd.enabled })],
]);

function nativeRpcCommand(cmd) {
  const type = cmd?.type;
  if (RUNTIME_RPC_COMMANDS.has(type)) {
    return wsRequest(cmd).then(
      (data) => ({ success: true, data: data ?? {} }),
      (error) => ({ success: false, error: error?.message || String(error) }),
    );
  }
  const control = HOST_CONTROL_COMMANDS.get(type);
  if (control) {
    return Promise.resolve(control()).then(
      (data) => ({ success: true, data: data ?? {} }),
      (error) => ({ success: false, error: error?.message || String(error) }),
    );
  }
  if (SKILL_HOST_COMMANDS.has(type) || typeof type !== "string") {
    const handler = SKILL_HOST_COMMANDS.get(type);
    if (!handler) {
      return Promise.resolve({
        success: false,
        error: `${type} has no native runtime implementation`,
      });
    }
    return Promise.resolve()
      .then(() => handler(cmd))
      .then(
        (data) => ({ success: true, data: data ?? {} }),
        (error) => ({ success: false, error: error?.message || String(error) }),
      );
  }
  if (typeof type !== "string") {
    return Promise.resolve({
      success: false,
      error: `${type || "command"} has no native runtime implementation`,
    });
  }
  return Promise.resolve({ success: false, error: `Unknown command: ${type}` });
}

/**
 * Adopt a just-selected model in the composer: labels, thinking level, and the
 * context-window bookkeeping. Shared by the model dropdown and the
 * fresh-session inheritance path so both leave identical state behind.
 */
function applySelectedComposerModel(selectedModel) {
  applyModelIdentity(selectedModel.provider, selectedModel.id);
  if (selectedModel.thinkingLevel) {
    currentThinkingLevel = selectedModel.thinkingLevel;
  }
  saveCurrentSessionProfile();
  updateThinkingBtn();
  updateModelLabel();
  if (selectedModel.contextWindow) {
    contextWindowSize = selectedModel.contextWindow;
    updateTokenUsage();
  }
}

/**
 * Give a brand-new session the model the user picked last, instead of pi's
 * built-in default. Only called for sessions with no history of their own:
 * replaying set_model into a session that has one would rewrite the harness
 * state pi just restored from that session's record.
 */
async function inheritLastModel() {
  if (!isMirrorMode || !wsClient.getRuntimeTarget()) return;
  const last = getLastModel();
  if (!last) return;
  if (last.provider === currentModelProvider && last.modelId === currentModelId) return;
  // The enabled list is only filled by fetchModelInfo(). Without this wait a
  // cold start looks the model up in an empty list and silently skips the very
  // inheritance this exists for; the generation guard drops the work if the
  // session moved on while the list was loading.
  const generation = uiSessionGeneration;
  if (!hasLoadedAvailableModels) {
    await fetchModelInfo();
    if (generation !== uiSessionGeneration) return;
  }
  // A model the user has not enabled (or one that is gone with its provider)
  // must not wedge startup: skip it and leave pi's default in place. Curation
  // applies to NEW sessions, which is exactly this path.
  const model = visibleModels.find((entry) =>
    isSelectedModel(entry, { provider: last.provider, modelId: last.modelId }),
  );
  if (!model) {
    console.warn(
      "[Models] last selected model is not in the enabled list; keeping pi's default:",
      `${last.provider}/${last.modelId}`,
    );
    return;
  }
  // Reuse the dropdown's switch path: it retries while a cold session is still
  // starting up ("No context available") and reports failures the same way.
  await selectModel({
    model,
    rpcCommand,
    refreshModelInfo: fetchModelInfo,
    applySelectedModel: applySelectedComposerModel,
  });
}

async function rpcCommand(cmd, statusMsg, silent = false) {
  try {
    if (statusMsg && !silent) writeTransientStatus(statusMsg);
    const data = await nativeRpcCommand(cmd);
    if (data.success && !silent) {
      writeTransientStatus(t("status.done"));
      setTimeout(() => {
        writeTransientStatus(t("status.connected"));
      }, 2000);
    } else if (!data.success) {
      console.error("rpcCommand failed:", cmd.type, data.error);
      if (!silent) {
        writeTransientStatus(data.error || t("status.failed"));
        setTimeout(() => {
          writeTransientStatus(t("status.connected"));
        }, 3000);
      }
    }
    return data;
  } catch (e) {
    console.error("rpcCommand error:", cmd.type, e);
    if (!silent) {
      writeTransientStatus(t("status.error"));
      setTimeout(() => {
        writeTransientStatus(t("status.connected"));
      }, 3000);
    }
  }
}

async function rpcExportHtml() {
  try {
    writeTransientStatus(t("status.exporting"));
    // export_html has no native runtime route; the host session_export grant
    // supplies the HTML, which the native save dialog writes to the user's pick.
    const savedPath = await transport.saveSessionExport(
      wsClient.sessionId,
      getCurrentWorkspacePath(),
    );
    if (savedPath) writeTransientStatus(t("status.done"));
  } catch (error) {
    console.error("session export failed:", error);
    writeTransientStatus(t("status.failed"));
  }
  setTimeout(() => {
    writeTransientStatus(t("status.connected"));
  }, 4000);
}

async function showSessionStats() {
  let data;
  try {
    writeTransientStatus(t("status.loadingStats"));
    // rpcCommand re-wraps the runtime reply into { success, data } — the
    // bare wsRequest shape (already-unwrapped data) never matched the old
    // envelope check, so stats silently never rendered.
    data = await rpcCommand({ type: "get_session_stats" }, null, true);
  } catch (error) {
    console.error("session stats failed:", error);
    writeTransientStatus(t("status.failed"));
    return;
  }
  if (data?.success && data.data) {
    const s = data.data;
    const lines = [
      t("status.sessionStatsTitle"),
      t("status.sessionStatsMessages", {
        total: s.totalMessages,
        user: s.userMessages,
        assistant: s.assistantMessages,
      }),
      t("status.sessionStatsToolCalls", { count: s.toolCalls }),
    ];
    if (s.tokens) {
      lines.push(t("status.sessionStatsContext", { tokens: (s.tokens.input / 1000).toFixed(1) }));
    }
    messageRenderer.renderSystemMessage(lines.join("\n"));
  }
}

// ═══════════════════════════════════════
// Model Picker
// ═══════════════════════════════════════

const modelDropdown = document.getElementById("model-dropdown");
const modelDropdownBtn = document.getElementById("model-dropdown-btn");
const modelDropdownLabel = document.getElementById("model-dropdown-label");
const modelDropdownChevron = modelDropdownBtn?.querySelector(".model-dropdown-chevron");
if (modelDropdownChevron) {
  const icon = createIcon("chevron-down", { size: 10 });
  if (icon) {
    icon.classList.add("model-dropdown-chevron");
    modelDropdownChevron.replaceWith(icon);
  }
}
const modelDropdownMenu = document.getElementById("model-dropdown-menu");
const thinkingBtn = document.getElementById("thinking-btn");
let thinkingPopover = null;
function updateThinkingBtn() {
  // The button shows only the level word (upstream composer shape); the
  // template exists so a locale may still prepend a word if it ever needs one.
  thinkingBtn.textContent = t("settings.thinkingCompact", {
    level: currentThinkingLevel || t("settings.off"),
  });
  thinkingBtn.title = t("settings.thinkingTitle");
  thinkingBtn.setAttribute(
    "aria-label",
    t("settings.thinkingAriaLabel", { level: currentThinkingLevel || t("settings.off") }),
  );
  thinkingBtn.classList.toggle("off", currentThinkingLevel === "off");
  thinkingPopover?.refresh();
}
let currentModelProvider = "";
let currentModelId = "";

/** Adopt the active composer model identity and expire model-bound insights. */
function applyModelIdentity(provider, id) {
  const nextProvider = typeof provider === "string" ? provider : "";
  const nextId = typeof id === "string" ? id : "";
  const changed = nextProvider !== currentModelProvider || nextId !== currentModelId;
  currentModelProvider = nextProvider;
  currentModelId = nextId;
  if (changed) {
    sessionInsights?.invalidateContext();
    sessionInsights?.refreshForVisible();
  }
  return changed;
}
// Every model the registry reports as runnable (credentials present). Used to
// resolve a session's own model: pinning, restore and profile snapshots must
// still find a model the user has not enabled, or a pinned session silently
// falls back to pi's default.
let availableModels = [];
// The curated subset the composer picker offers. Visibility is opt-in, so this
// is what the dropdown renders and what a NEW session may inherit.
let visibleModels = [];
// True while the last catalog read failed: an empty picker then means "your
// list could not be read", not "you enabled nothing".
let modelsCatalogUnavailable = false;
let hasLoadedAvailableModels = false;
let didAutoOpenEmptyModelsDropdown = false;
// Refresh hook for the currently open model dropdown: the live catalog can land
// while a historical (cache-painted) menu is on screen.
let modelDropdownRefresh = null;
let currentThinkingLevel = "off";
let currentDefaultThinkingLevel = "medium";

function currentOnboardingState() {
  return getOnboardingState({
    hasSessions: hasAnySessionsLoaded(),
    workspacePath: getCurrentWorkspacePath(),
    availableModels,
  });
}

function openModelsSettings() {
  return openSettings("models").then(() => {
    selectSettingsTab("models");
  });
}

function updateOnboardingUI() {
  const onboarding = currentOnboardingState();
  const needsSetup = !onboarding.canQuery;
  composerCard.classList.toggle("onboarding-disabled", needsSetup);
  if (needsSetup) {
    messageInput.placeholder = onboarding.message;
  }
  return onboarding;
}

async function filterConfiguredModels(models) {
  // Stamped before the read: a slower reply must not replace a newer one.
  const requestedAt = Date.now();
  try {
    const catalog = await configGateway.call("list_model_catalog");
    const visible = filterModelsByCatalogVisibility(models, catalog);
    if (catalog?.ok) writeCatalogCache(catalog.data?.providers, { requestedAt });
    modelsCatalogUnavailable = false;
    return visible;
  } catch (error) {
    console.warn("[Models] Failed to load configured model visibility:", error);
    // Fail closed: an unreadable catalog must not re-expose every available
    // model after the user curated the list. The next refresh repopulates it.
    modelsCatalogUnavailable = true;
    return [];
  }
}

/**
 * Rows from the last live catalog, or [] once a live list has arrived. Display
 * only: nothing here feeds availableModels/visibleModels, so a fallback
 * set_model, onboarding, or an inherited model can never come from the cache.
 */
function previewCatalogModels() {
  if (hasLoadedAvailableModels) return [];
  return previewModels(readCatalogCache());
}

async function fetchModelInfo() {
  // A snapshot, profile restore, or last-model inheritance can bind a model
  // while this read is in flight; that newer choice outranks a stale reply.
  const selectionBefore = `${currentModelProvider}\u0000${currentModelId}`;
  try {
    const [modelsResult, stateResult] = await Promise.all([
      rpcCommand({ type: "get_available_models" }, null, true),
      rpcCommand({ type: "get_state" }, null, true),
    ]);
    const modelsData = modelsResult || {};
    const stateData = stateResult || {};

    if (modelsData.success && Array.isArray(modelsData.data?.models)) {
      availableModels = modelsData.data.models;
      visibleModels = await filterConfiguredModels(availableModels);
      hasLoadedAvailableModels = true;
      if (visibleModels.length > 0) {
        didAutoOpenEmptyModelsDropdown = false;
      }
    }
    if (stateData.success && stateData.data) {
      const selectionMoved = `${currentModelProvider}\u0000${currentModelId}` !== selectionBefore;
      const reportedModel = stateData.data.model;
      if (!selectionMoved) {
        if (reportedModel) {
          applyModelIdentity(reportedModel.provider, reportedModel.id);
        }
        const reportedEntry = reportedModel
          ? availableModels.find((entry) =>
              isSelectedModel(entry, {
                provider: currentModelProvider,
                modelId: currentModelId,
              }),
            )
          : null;
        // pi reports no model (a fresh runtime) or one the registry does not
        // know (config change, removed provider). Fall back only within the
        // curated list: picking an un-enabled model here would move the session
        // off the user's choice. A no-model runtime prefers the last manual pick.
        let fallbackModel = null;
        if (!reportedModel) {
          const last = visibleModels.length > 0 ? getLastModel() : null;
          fallbackModel =
            (last &&
              visibleModels.find((entry) =>
                isSelectedModel(entry, { provider: last.provider, modelId: last.modelId }),
              )) ||
            visibleModels[0] ||
            null;
        } else if (!reportedEntry && visibleModels.length > 0) {
          fallbackModel = visibleModels[0];
        }
        if (fallbackModel) {
          const resp = await rpcCommand({
            type: "set_model",
            provider: fallbackModel.provider,
            modelId: fallbackModel.id,
          });
          if (
            resp?.success &&
            `${currentModelProvider}\u0000${currentModelId}` === selectionBefore
          ) {
            applyModelIdentity(fallbackModel.provider, fallbackModel.id);
            if (fallbackModel.contextWindow) {
              contextWindowSize = fallbackModel.contextWindow;
              updateTokenUsage();
            }
          }
        } else if (reportedEntry) {
          updateModelLabel();
          if (reportedEntry.contextWindow) {
            contextWindowSize = reportedEntry.contextWindow;
            updateTokenUsage();
          }
        }
      }
      if (stateData.data.thinkingLevel) {
        currentThinkingLevel = stateData.data.thinkingLevel;
        updateThinkingBtn();
      }
      if (stateData.data.defaultThinkingLevel) {
        currentDefaultThinkingLevel = stateData.data.defaultThinkingLevel;
      }
    }
  } catch (_e) {
    // ignore
  } finally {
    updateModelLabel();
    updateUI();
    // The rows a historical menu painted are no longer the best knowledge once
    // the live list has landed; re-render instead of waiting for a reopen.
    if (hasLoadedAvailableModels) modelDropdownRefresh?.({ modelsStale: false });
    maybeAutoOpenEmptyModelsDropdown();
  }
}

function maybeAutoOpenEmptyModelsDropdown() {
  if (
    hasLoadedAvailableModels &&
    visibleModels.length === 0 &&
    !didAutoOpenEmptyModelsDropdown &&
    modelDropdownMenu.classList.contains("hidden") &&
    settingsPanel.classList.contains("hidden")
  ) {
    didAutoOpenEmptyModelsDropdown = true;
    openModelDropdown();
  }
}

function updateModelLabel() {
  const shortName = currentModelId.replace(/^claude-/, "").replace(/-\d{8}$/, "");
  modelDropdownLabel.textContent = shortName || t("misc.model");
}

function toggleModelDropdown() {
  const isOpen = !modelDropdownMenu.classList.contains("hidden");
  if (isOpen) {
    closeModelDropdown();
  } else {
    openModelDropdown();
  }
}

function openModelDropdown() {
  // Before the first live list arrives, the cached rows stand in for the
  // catalog. They are historical: the dropdown renders them unpickable, and
  // nothing else in the composer reads them.
  const previewingModels = previewCatalogModels();
  const controller = openModelDropdownMenu({
    doc: document,
    dropdown: modelDropdown,
    menu: modelDropdownMenu,
    // Read through the live flag: once the runtime answers, the cached rows
    // must stop standing in for the catalog even in an already-open menu.
    loadModels: () => (hasLoadedAvailableModels ? visibleModels : previewingModels),
    modelsStale: previewingModels.length > 0,
    isSelected: (m) =>
      isSelectedModel(m, { provider: currentModelProvider, modelId: currentModelId }),
    onPick: async (m) => {
      closeModelDropdown();
      // If the session is stuck auto-retrying the current (failing) model, or
      // the last turn errored out, the in-flight run stays bound to the old
      // model and the switch would have no visible effect. Abort the dead run
      // first so the new model applies to the next prompt immediately. A
      // healthy stream is left untouched — we only interrupt retry/error runs.
      if (isAutoRetrying || lastTurnErrored) {
        // Route through the confirmed stop: an optimistic unlock over a
        // dropped abort strands a blue composer on a run pi never
        // stopped (the 2026-09-26 fix's very bug class).
        await abortCurrentRun();
        isAutoRetrying = false;
        lastTurnErrored = false;
      }
      const result = await selectModel({
        model: m,
        rpcCommand,
        refreshModelInfo: fetchModelInfo,
        applySelectedModel: (selectedModel) => {
          // Remember the manual pick so future new sessions inherit it.
          setLastModel(selectedModel);
          applySelectedComposerModel(selectedModel);
        },
      });
      if (!result?.success) {
        messageRenderer.renderError(`Model switch failed: ${result?.error || "unknown error"}`);
      }
    },
    configGateway,
    onOpenSettingsClick: () => {
      closeModelDropdown();
      openModelsSettings().catch(() => {});
    },
    modelsUnavailable: modelsCatalogUnavailable,
    close: closeModelDropdown,
    t,
  });
  modelDropdownRefresh = controller?.refresh ?? null;
}

function closeModelDropdown() {
  modelDropdownMenu.classList.add("hidden");
  modelDropdown.classList.remove("open");
  modelDropdownRefresh = null;
}

modelDropdownBtn.addEventListener("click", toggleModelDropdown);

// Close dropdown on outside click
document.addEventListener("click", (e) => {
  if (!modelDropdown.contains(e.target)) {
    closeModelDropdown();
  }
});

// Thinking level button — opens a floating segmented slider. Selecting a dot
// applies that level to the current session only (never the global default).
async function loadComposerThinkingLevels() {
  const data = await rpcCommand({ type: "get_available_thinking_levels" }, null, true);
  if (!data?.success) throw new Error(data?.error || t("errors.requestFailed"));
  const levels = data.data?.levels;
  if (!Array.isArray(levels) || levels.length === 0) {
    throw new Error(t("errors.requestFailed"));
  }
  return levels;
}

thinkingPopover = setupThinkingEffortPopover({
  doc: document,
  trigger: thinkingBtn,
  t,
  getState: () => ({ level: currentThinkingLevel || "off" }),
  loadLevels: () => loadComposerThinkingLevels(),
  onSelect: async (level) => {
    const data = await rpcCommand({ type: "set_thinking_level", level }, null, true);
    if (!data?.success) {
      messageRenderer.renderError(t("errors.requestFailed"));
      return;
    }
    currentThinkingLevel = data.data?.level || level;
    saveCurrentSessionProfile();
    updateThinkingBtn();
  },
});

// ═══════════════════════════════════════
// Keyboard shortcuts
// ═══════════════════════════════════════

document.addEventListener("keydown", (e) => {
  // Escape — Abort streaming, or close sidebar on mobile
  if (e.key === "Escape") {
    // Close palettes/panels first
    if (!settingsPanel.classList.contains("hidden")) {
      closeSettings();
      return;
    }
    if (!commandPalette.classList.contains("hidden")) {
      mainCommandMenu.close();
      return;
    }
    if (!modelDropdownMenu.classList.contains("hidden")) {
      closeModelDropdown();
      return;
    }

    if (state.isStreaming) {
      abortCurrentRun();
    } else if (!sidebarEl.classList.contains("collapsed") && window.innerWidth <= 768) {
      toggleSidebar();
    }
  }

  // / — Focus message input (when not already in an input)
  if (e.key === "/" && !isInInput()) {
    e.preventDefault();
    messageInput.focus();
  }

  // Cmd/Ctrl+F — Terminal find bar, only when the terminal panel is expanded
  // and focus is already inside it; otherwise the browser's native find stays.
  if (
    (e.key === "f" || e.key === "F") &&
    (e.metaKey || e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey &&
    terminalPanel.isExpanded() &&
    terminalPanel.root?.contains(document.activeElement)
  ) {
    e.preventDefault();
    terminalSearch.open();
  }

  // Cmd+T (macOS) / Ctrl+T (Windows/Linux) — Start a new chat session in
  // the current workspace. Use the tab bar's + when it is mounted so the
  // shortcut cannot spawn before this window takes back a mirrored project.
  // We intentionally do NOT gate on isInInput() so the shortcut works
  // even while the user is typing in the composer. Cmd+N is New Window and
  // belongs to the native menu (Rust side); it never reaches the webview.
  if ((e.key === "t" || e.key === "T") && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    (sessionTabsUi?.newTab ?? newSession)().catch((_err) => {
      messageRenderer.renderError(t("errors.newSessionFailed"));
    });
  }

  // Cmd+Option+I (macOS) / Ctrl+Alt+I (Windows/Linux) — Open webview inspector.
  if ((e.key === "i" || e.key === "I") && (e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey) {
    e.preventDefault();
    if (nativeAvailable()) {
      transport.openDevtools().catch((err) => {
        messageRenderer.renderError(t("errors.failedToOpenInspector", { error: err }));
      });
    }
  }

  // Cmd/Ctrl+Up — Jump to the previous conversation (skip typing in inputs).
  if (e.key === "ArrowUp" && (e.metaKey || e.ctrlKey) && !isInInput()) {
    e.preventDefault();
    jumpToPreviousUserMessage();
  }

  // Cmd/Ctrl+Down — Jump to the next conversation, or the bottom if this is
  // already the last one.
  if (e.key === "ArrowDown" && (e.metaKey || e.ctrlKey) && !isInInput()) {
    e.preventDefault();
    jumpToNextConversationOrBottom();
  }
});

function isInInput() {
  const tag = document.activeElement?.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || document.activeElement?.isContentEditable;
}

// ═══════════════════════════════════════
// Sidebar
// ═══════════════════════════════════════

function isMobile() {
  return window.innerWidth <= 768;
}

function updateSidebarToggleIcon() {
  // Icon is a static inline SVG in index.html; keep it as-is regardless of
  // sidebar open/closed state. (Previously this overwrote the SVG with the
  // "\u2630" text glyph on first toggle, changing the icon's appearance.)
}

function toggleSidebar() {
  sidebarEl.classList.toggle("collapsed");
  sidebarOverlay.classList.toggle(
    "visible",
    !sidebarEl.classList.contains("collapsed") && isMobile(),
  );
  updateSidebarToggleIcon();
}

sidebarToggle.addEventListener("click", toggleSidebar);

sidebarOverlay.addEventListener("click", () => {
  sidebarEl.classList.add("collapsed");
  sidebarOverlay.classList.remove("visible");
  updateSidebarToggleIcon();
});

refreshSessionsBtn.addEventListener("click", () => {
  if (isMobile()) {
    location.reload();
    return;
  }
  // Static glyph policy: refresh never spins. A pending refresh disables the
  // button and flips aria-busy so assistive tech announces the busy state.
  // Rebind any provisional row to the mirror-known file first: the toolbar
  // refresh path itself cannot map a runtime id to a scanned file.
  if (mirrorActiveSessionFile && sidebar.provisionalSession) {
    sidebar.rebindProvisionalSession(mirrorActiveSessionFile);
  }
  refreshSessionsBtn.disabled = true;
  refreshSessionsBtn.setAttribute("aria-busy", "true");
  sidebar
    .refresh()
    // No Git probe here: the sidebar draws no Git state, so a sidebar data
    // refresh must not cost a repository read. The Git panel asks for itself
    // (workspace entry, its own refresh button, and after writes).
    .then(() => {
      if (isMirrorMode) updateMirrorLiveIndicator();
    })
    .catch((error) => {
      console.error("[Sessions] refresh failed:", error);
    })
    .finally(() => {
      refreshSessionsBtn.disabled = false;
      refreshSessionsBtn.removeAttribute("aria-busy");
    });
});

// Swipe from left edge to open sidebar on mobile
(function initSwipeGesture() {
  let touchStartX = 0;
  let touchStartY = 0;
  let tracking = false;

  document.addEventListener(
    "touchstart",
    (e) => {
      const touch = e.touches[0];
      // Only track swipes starting within 20px of left edge
      if (touch.clientX < 20 && isMobile() && sidebarEl.classList.contains("collapsed")) {
        touchStartX = touch.clientX;
        touchStartY = touch.clientY;
        tracking = true;
      }
    },
    { passive: true },
  );

  document.addEventListener(
    "touchmove",
    (e) => {
      if (!tracking) return;
      const touch = e.touches[0];
      const dx = touch.clientX - touchStartX;
      const dy = Math.abs(touch.clientY - touchStartY);
      // If vertical movement dominates, cancel
      if (dy > dx) {
        tracking = false;
      }
    },
    { passive: true },
  );

  document.addEventListener(
    "touchend",
    (e) => {
      if (!tracking) return;
      tracking = false;
      const touch = e.changedTouches[0];
      const dx = touch.clientX - touchStartX;
      if (dx > 60) {
        sidebarEl.classList.remove("collapsed");
        sidebarOverlay.classList.add("visible");
      }
    },
    { passive: true },
  );
})();

// Session search
setupSidebarSearchControl({
  input: sessionSearchInput,
  clearButton: sessionSearchClearBtn,
  onChange: (value) => sidebar.setSearchQuery(value),
});

// Cmd/Ctrl-K spotlight dialog overlay. Reuses the sidebar search input as
// the trigger so focus, click, and the global shortcut all open the same
// dialog. The sidebar in-line filter keeps running in parallel — the dialog
// only changes the visible affordance.
function flattenSidebarSessionsToSearchRows() {
  const currentPath = getCurrentWorkspacePath();
  const rows = [];
  for (const project of sidebar?.projects ?? []) {
    const projectName = project.folderName || project.dirName || "";
    const projectPath = project.path || project.dirName || "";
    const isCurrentWorkspace = !!currentPath && projectPath === currentPath;
    for (const session of project.sessions ?? []) {
      if (!session?.filePath) continue;
      rows.push({
        id: session.filePath,
        name: session.name || "",
        firstMessage: session.firstMessage || "",
        projectName,
        projectPath,
        isCurrentWorkspace,
      });
    }
  }
  return rows;
}

setupSessionSearchDialog({
  triggerInput: sessionSearchInput,
  triggerClear: sessionSearchClearBtn,
  overlay: sessionSearchOverlay,
  dialog: sessionSearchDialog,
  input: sessionSearchDialogInput,
  list: sessionSearchResults,
  // v3 has no message-level search RPC; the dialog tolerates `data` being
  // absent and falls back to title-only matching.
  data: undefined,
  getWorkspaceId: () => undefined,
  getSessions: flattenSidebarSessionsToSearchRows,
  onSelect: (session) => {
    if (!session?.id) return;
    for (const project of sidebar?.projects ?? []) {
      const target = (project.sessions ?? []).find((item) =>
        sameLocalPath(item.filePath, session.id),
      );
      if (target) {
        // A collapsed workspace group hides the row the search jumps to:
        // expand the group and center the row before the select lands.
        sidebar?.revealSessionInWorkspace?.(project, target);
        void handleSessionSelection(target, project);
        return;
      }
    }
  },
});

/**
 * Reset the chat surface to a fresh "new session" view inside the current window.
 * Clears renderers/state, unmarks the active sidebar item and refreshes the list
 * so the newly created session shows up once pi writes its first message to disk.
 */
function setComposerDraft(value) {
  messageInput.value = value || "";
  resizeComposerInput();
}

/** The session file the Info panel reports: the active mirror first, then the
 * sidebar's selected row (the pair the removed header popover read). */
function activeSessionFilePath() {
  return mirrorActiveSessionFile || sidebar.activeSessionFile || "";
}

function restoreSessionUiState(sessionFile, previousIdentity = composerIdentity()) {
  const next = sessionFile || null;
  // Bump the guard token only when the bound session actually changes, so
  // repeated restores of the same session don't needlessly invalidate an
  // in-flight profile restore.
  if (!sameLocalPath(next, activeUiSessionFile)) {
    activeUiSessionFile = next;
    taskAnalysis?.resetHistory();
    uiSessionGeneration += 1;
    switchComposerIdentityState(previousIdentity);
    infoPanel?.updateSessionFile(next || "");
  }
}

function saveCurrentSessionProfile() {
  if (!activeUiSessionFile) return;
  const model = availableModels.find((entry) =>
    isSelectedModel(entry, { provider: currentModelProvider, modelId: currentModelId }),
  );
  if (!model?.provider || !model.id) return;
  void sessionUiState.saveProfile({
    provider: model.provider,
    modelId: model.id,
    thinkingLevel: currentThinkingLevel || "off",
  });
}

async function applySessionUiProfile(sessionFile) {
  // pi's set_model / set_thinking_level reconfigure the harness bound to the
  // CURRENT active session (writes are deferred to that session's pending
  // writes when mid-turn), not a global defaults file. Because this runs in
  // the foreground mirror_sync path, the active pi session is the one we just
  // restored, so the profile sticks to its session and never leaks into Pi's
  // global config or another session.
  restoreSessionUiState(sessionFile);
  const generation = uiSessionGeneration;
  const reported = {
    provider: currentModelProvider,
    modelId: currentModelId,
    thinkingLevel: currentThinkingLevel || "off",
  };
  const profile = await sessionUiState.loadProfile();
  if (generation !== uiSessionGeneration) return;
  if (!profile) {
    // Snapshot-on-first-see: pi restores sessions that never had an explicit
    // model/thinking change from the GLOBAL defaults, and pi's setModel /
    // setThinkingLevel also rewrite those defaults. So changing model/thinking
    // in session A silently drifts the defaults that a never-customized
    // session B restores from. Snapshotting every viewed session's reported
    // state pins it: the next restore replays this profile instead of
    // inheriting whatever default session A last wrote.
    snapshotReportedProfile(reported);
    return;
  }
  if (!hasLoadedAvailableModels) {
    await fetchModelInfo();
    if (generation !== uiSessionGeneration) return;
  }
  const model = availableModels.find(
    (entry) => entry.provider === profile.provider && entry.id === profile.modelId,
  );
  if (!model) {
    // availableModels may not have loaded yet during cold mirror_sync. Log
    // instead of silently dropping context window.
    console.warn(
      "[session-ui] profile model not yet in registry:",
      `${profile.provider}/${profile.modelId}`,
    );
  }
  // Short-circuit when the restored state already matches the profile: pi
  // restored this session's own settings (or the snapshot equals them), so
  // replaying set_model/set_thinking_level would only rewrite pi's GLOBAL
  // defaults with this session's values for no user-visible gain.
  // A historical profile may refer to a model removed from current config.
  // Keep transcript restore independent: do not send an invalid set_model;
  // still restore thinking level when runtime accepts it.
  const modelAvailable = Boolean(model);
  const modelAlreadyMatches =
    (reported.provider === profile.provider && reported.modelId === profile.modelId) ||
    !modelAvailable;
  const thinkingAlreadyMatches = reported.thinkingLevel === profile.thinkingLevel;
  if (modelAlreadyMatches && thinkingAlreadyMatches) return;
  const modelResult = modelAlreadyMatches
    ? { success: true, data: null }
    : await rpcCommand(
        { type: "set_model", provider: profile.provider, modelId: profile.modelId },
        null,
        true,
      );
  // The user may have switched sessions while set_model was in flight. If so,
  // abandon this restore so it cannot overwrite the now-active session's UI.
  if (generation !== uiSessionGeneration) return;
  if (modelResult?.success) {
    applyModelIdentity(profile.provider, profile.modelId);
    if (modelResult.data?.thinkingLevel) {
      currentThinkingLevel = modelResult.data.thinkingLevel;
    }
    updateThinkingBtn();
    updateModelLabel();
    const contextWindow = model?.contextWindow;
    if (contextWindow) {
      contextWindowSize = contextWindow;
      updateTokenUsage();
    }
  }
  if (profile.thinkingLevel && !thinkingAlreadyMatches) {
    const thinkingResult = await rpcCommand(
      { type: "set_thinking_level", level: profile.thinkingLevel },
      null,
      true,
    );
    if (generation !== uiSessionGeneration) return;
    if (thinkingResult?.success) {
      currentThinkingLevel = thinkingResult.data?.level || profile.thinkingLevel;
      updateThinkingBtn();
    }
    // Re-pinning after a successful replay keeps the profile's updated_at
    // fresh and captures any clamping the runtime applied, so the next
    // restore replays exactly what this session last showed.
    if (generation === uiSessionGeneration) saveCurrentSessionProfile();
  }
}

function snapshotReportedProfile(reported) {
  // Only pin when the model registry can resolve a provider for the reported
  // id; a cold-start race (mirror_sync before /api/models) simply skips this
  // snapshot and retries on the next sync.
  const model = availableModels.find((entry) =>
    isSelectedModel(entry, { provider: reported.provider, modelId: reported.modelId }),
  );
  if (!model?.provider || !model.id) return;
  void sessionUiState.saveProfile({
    provider: model.provider,
    modelId: model.id,
    thinkingLevel: reported.thinkingLevel,
  });
}

/**
 * Park the visible questionnaire before a session switch clears it. The
 * previous runtime keeps waiting on extension_ui_response; parkActive hands
 * its card state to the per-session store so restore can rebuild it when the
 * user returns. Keyed by the leaving session's file, falling back to its
 * runtime id when no mirror sync has landed yet.
 */
function parkActiveQuestionnaire() {
  if (!questionnaireCard.isActive()) return;
  const previousFile = mirrorActiveSessionFile || sidebar.activeSessionFile || null;
  const previousRuntimeId = runtimeIdForTarget(wsClient.getRuntimeTarget());
  backgroundQuestionnaires.parkActive(
    previousFile,
    previousRuntimeId,
    questionnaireCard.captureAndClear(),
  );
}

async function resetUiForNewSession() {
  parkActiveQuestionnaire();
  questionnaireCard.handleSessionSwitch();
  pendingNewSessionPreviousFile = mirrorActiveSessionFile || sidebar.activeSessionFile || null;
  state.reset();
  leavePagedHistory();
  clearNavigationIndex();
  clearConversationRenderers();
  filePreviewFollow.clear();
  cancelFileBrowserRefresh();
  renderWorkspaceWelcome();
  sidebar.clearActive();
  setSessionInfoTabAvailable(true);
  resolveAndApplyFocus();
  mirrorActiveSessionFile = null;
  viewingActiveSession = true;
  restoreSessionUiState(null);
  updateMirrorInputState();
  updateUI();

  // A brand-new session starts with no prior aggregate or context usage.
  resetHeaderStatusBar();

  // Existing Pi sessions already expose a persisted JSONL path. Only a fresh
  // runtime needs one discovery refresh after its first message round-trip.
  markPendingNewSessionRefresh();
}

/** Run one in-place session launch with light feedback: the composer locks
 * with a starting hint while the spawned runtime is awaited. Shared by every
 * in-place launch entry (Cmd+T, sidebar new chat, workspace registration,
 * Open Folder) so none of them raises the full-screen swap overlay — the
 * page never leaves. Re-entry while a launch is in flight is refused. */
async function withSessionLaunchBusy(launch) {
  if (sessionLaunchBusy) return null;
  sessionLaunchBusy = true;
  updateUI();
  try {
    return await launch();
  } finally {
    sessionLaunchBusy = false;
    updateUI();
    if (!isMobile()) messageInput.focus();
  }
}

async function newSession() {
  // Tabbed interface: every new session is its own runtime. The single-process
  // `new_session` fallback below would REPLACE the current tab's session, so a
  // tabs shell (including a mobile shell, which has the navigation face) always
  // takes the spawn path — even while the tabs UI is still initializing.
  if (tabbedRuntimeFlow()) {
    // Spawn a fresh headless pi for the current cwd and adopt it in place.
    // One pi process drives one active session (multi-task model), so a new
    // task needs its own process; the previously-attached runtime keeps
    // running in the background. In-place adoption replaces the old
    // full-page navigation: no white flash, no extension re-initialization.
    await withSessionLaunchBusy(() =>
      startInWindowNewSession({
        transport,
        getCurrentCwd: () =>
          getCurrentWorkspacePath() ||
          sidebar.projects.find((project) => project.path === foregroundWorkspacePath)?.path ||
          sidebar.projects.find((project) => project.source === "registry")?.path ||
          "",
        navigate: navigateInWindow,
        adoptPrepared: adoptSpawnedSessionInPlace,
        renderError: (message) => messageRenderer.renderError(message),
      }),
    );
    return;
  }

  if (chatInterfaceMode.isTabs()) {
    // Tabs mode without a navigation face cannot create an independent runtime:
    // say so instead of silently replacing the current session.
    messageRenderer.renderError(t("tabs.newUnavailable"));
    return;
  }

  // Browser/dev fallback: classic in-place "new session" against the same
  // pi process (no Tauri windows available in this mode).
  lastInputTokens = 0;
  resetHeaderStatusBar();
  updateTokenUsage();
  const data = await rpcCommand({ type: "new_session" }, t("status.startingNewSession"));
  if (data?.success === false || data?.data?.cancelled) {
    messageRenderer.renderError(data?.error || t("errors.newSessionCancelled"));
    return;
  }
  await resetUiForNewSession();

  if (isMobile()) {
    sidebarEl.classList.add("collapsed");
    sidebarOverlay.classList.remove("visible");
  }
  if (!isMobile()) messageInput.focus();
}

async function handleNewProjectChat(project) {
  if (workspaceLaunchInProgress) return;
  setWorkspaceLaunchInProgress(true);
  try {
    if (!canUseSessionControl()) {
      const targetPath = project?.path || "";
      const currentPath = getCurrentWorkspacePath();
      const singleProject =
        Array.isArray(sidebar.projects) && sidebar.projects.length === 1
          ? sidebar.projects[0]
          : null;
      const isCurrentProject =
        !targetPath ||
        targetPath === currentPath ||
        (!currentPath && singleProject?.path === targetPath);
      if (isCurrentProject) {
        await newSession();
      } else {
        messageRenderer.renderError(t("errors.mobileBrokerRequired"));
      }
      if (isMobile()) {
        sidebarEl.classList.add("collapsed");
        sidebarOverlay.classList.remove("visible");
      }
      return;
    }

    // Prefer reuse: same project => in-place new_session on current process,
    // even while streaming (pi's new_session RPC aborts/settles the active
    // turn safely). Only mobile mode keeps the spawn path (its window model
    // cannot reuse the current process).
    const launched = await withSessionLaunchBusy(() =>
      startNewProjectChat({
        project,
        transport,
        getCurrentCwd: getCurrentWorkspacePath,
        shouldSpawnParallel: () => mobileClientMode,
        navigate: navigateInWindow,
        adoptPrepared: adoptSpawnedSessionInPlace,
        beforeWorkspaceCommit: () => commitTerminalTransition(),
        beforeWorkspaceTransition: prepareEphemeralWorkspaceTransition,
        onWorkspaceTransitionCancelled: cancelEphemeralWorkspaceTransition,
        renderError: (message) => messageRenderer.renderError(message),
      }),
    );
    if (!launched) return;

    if (isMobile()) {
      sidebarEl.classList.add("collapsed");
      sidebarOverlay.classList.remove("visible");
    }
  } finally {
    setWorkspaceLaunchInProgress(false);
  }
}

/**
 * §8: the classic mirror's way back. A take-back IS the ordinary select flow —
 * re-selecting the session rebinds its runtime to this window (design §6), and
 * the adoption that follows clears the mirror.
 */
async function takeBackClassicControl() {
  const sessionId = wsClient.getRuntimeTarget()?.sessionId;
  // The mirrored session is the one this window shows (the mirror flips only
  // for it), so its file is the active session's.
  const filePath = activeSessionFilePath();
  if (!filePath || !sessionId) return;
  // The take-over this select triggers broadcasts to every window, this one
  // included: while the select is in flight it is this window GAINING control.
  classicTakeBackSessionId = sessionId;
  try {
    const adopted = await handleSessionSelect({ filePath, cwd: getCurrentWorkspacePath() }, null);
    // Adopted means this window holds the session again; a refused or cancelled
    // select leaves the mirror in place.
    if (adopted) {
      classicControlMirror.clear(sessionId);
      updateUI();
    }
  } finally {
    classicTakeBackSessionId = null;
  }
}

// Focusing the window is the classic mirror's way back, aligned with the tabs
// window's focus take-back. Only the window's own focus triggers it — a
// background event never takes control back — and a focus arriving while a
// take-back is in flight must not queue a second one. A refused take-back
// leaves the mirror painted; the next focus tries again. The mode gate is the
// loaded launch mode, not `tabsInterfaceMounted`: a tabs window whose project
// is still resolving has not mounted yet, and an unknown mode reports the
// tabs default, so neither may fall into the classic take-back.
let classicFocusTakeBackInFlight = false;
window.addEventListener("focus", () => {
  if (chatInterfaceMode.current() !== "classic") return;
  if (classicFocusTakeBackInFlight || classicTakeBackSessionId) return;
  const sessionId = wsClient.getRuntimeTarget()?.sessionId;
  if (!sessionId || !classicControlMirror.isMirrored(sessionId)) return;
  classicFocusTakeBackInFlight = true;
  void takeBackClassicControl()
    .catch((error) => console.warn("[classic] focus take-back failed:", error))
    .finally(() => {
      classicFocusTakeBackInFlight = false;
    });
});

// Public entry point: serializes selections so overlapping clicks don't
// interleave their awaits and corrupt shared routing state.
function handleSessionSelect(session, project, options = {}) {
  // A switch starts with no activation until the new target is really adopted —
  // but a FAILED or cancelled switch leaves the previous session adopted, so its
  // identity is kept aside and restored when the target never moved.
  const previousActivation = activatedSession;
  const selectedFile = session?.filePath || "";
  const selectedKey = localPathKey(selectedFile);
  const previousActiveFile = sidebar.activeSessionFile;
  const previousRead = selectedFile
    ? {
        unread: sidebar.isUnread(selectedFile),
        attention: sidebar.attentionFor(selectedFile),
      }
    : null;
  clearActivatedSession();
  // The provisional row is no longer retired here: both modes retire an empty
  // session only through the safe close path (idle + proven absent + exact
  // stop), and identity convergence clears the row when the real file lands.
  const run = sessionSelectChain.then(() => handleSessionSelectImpl(session, project, options));
  // Keep the chain alive even if this selection rejects.
  sessionSelectChain = run.catch(() => {});
  const restore = () => restoreActivatedSession(previousActivation);
  void run.then(restore, restore);
  const restoreOnFailure = (result) => {
    if (!previousRead) return result;
    if (result?.workspaceId && result?.sessionId) return result;
    // A failed/cancelled route never adopted the session: the previous row
    // stays current and an unread/attention mark is not cleared by the try.
    if (
      sameLocalPath(sidebar.activeSessionFile, selectedFile) &&
      !sameLocalPath(sidebar.activeSessionFile, previousActiveFile)
    ) {
      sidebar.activeSessionFile = previousActiveFile;
    }
    if (previousRead.unread && !sidebar.isUnread(selectedFile)) {
      sidebar.unread.add(selectedKey);
      sidebar.saveUnread?.();
    }
    if (previousRead.attention && sidebar.attentionFor(selectedFile) !== previousRead.attention) {
      sidebar.attention.set(selectedKey, previousRead.attention);
    }
    sidebar.render();
    return result;
  };
  return run.then(
    (result) => restoreOnFailure(result),
    (error) => {
      restoreOnFailure(null);
      throw error;
    },
  );
}

/** Classic rows open through the shared set; everything else keeps routing. */
function handleSessionSelection(session, project, options = {}) {
  if (!sessionTabsCore || tabsInterfaceMounted || chatInterfaceMode.isTabs()) {
    return handleSessionSelect(session, project, options);
  }
  return openClassicSession(session, project, options);
}

async function handleSessionSelectImpl(session, project, options = {}) {
  rememberSearchLocate(session?.filePath, options?.entryId);
  logSessionRoute("select:start", {
    selectedSession: session?.filePath,
    projectPath: project?.path,
    projectDir: project?.dirName,
  });
  // Drop the previous session's todo snapshot before any async work. The
  // history load below is the only path that re-hydrates the panel, and if
  // it fails or short-circuits (missing dirName/file, fetch error, no
  // entries) we don't want the prior turn's list still pinned in the composer.
  // Clear the previous runtime's ambient panels before loading the new history.
  widgetMirrorRegistry.handleSessionSwitch([]);
  parkActiveQuestionnaire();
  questionnaireCard.handleSessionSwitch();
  // Pending write-tool paths belong to the previous session's run; don't
  // let a stale toolCallId surface another session's file.
  filePreviewFollow.clear();
  cancelFileBrowserRefresh();
  const selectedWorkspacePath = session?.cwd || project?.path || "";
  const workspaceChanged =
    project?.registryId && wsClient.workspaceId
      ? !workspaceIdsMatch(project, wsClient.workspaceId)
      : !sameLocalPath(selectedWorkspacePath, foregroundWorkspacePath);
  const targetLiveInstance =
    wsClient.getRuntimeTarget()?.sessionId === session.filePath
      ? wsClient.getRuntimeTarget()
      : null;
  // Block file loads until the committed target can confirm its workspace.
  const deferredWorkspace = deferFileBrowserWorkspace(
    session.filePath,
    selectedWorkspacePath,
    fileBrowserWorkspacePath,
  );
  pendingFileBrowserWorkspace = deferredWorkspace;
  // Cross-workspace select: session's recorded cwd owns workspace label and
  // file tree, regardless of whether a runtime for it exists yet. The pending
  // token defers the file-tree load until mirror sync confirms target.
  if (
    selectedWorkspacePath &&
    (workspaceChanged || !sameLocalPath(selectedWorkspacePath, fileBrowserWorkspacePath))
  ) {
    // When the target workspace has no persisted file tabs, collapse the
    // editor panel immediately instead of waiting ~2-3s for mirror_sync to
    // drive setWorkspaceRoot. hasPersistedTabs peeks storage without
    // switching state, so switching back to a workspace that DOES have tabs
    // is left to setWorkspaceRoot (no collapse-then-reopen flicker).
    if (!filePreviewPanel.hasPersistedTabs?.(selectedWorkspacePath)) {
      filePreviewPanel.hidePanel();
    }
    // Cross-workspace selection keeps this document, same as the
    // same-workspace branch below: the workspace route shares this host's
    // origin, so prepare → commit → adopt in place replaces the navigation.
    let prepared = null;
    let adopted = null;
    try {
      prepared = await transport.prepareWorkspaceTarget(selectedWorkspacePath, {
        sessionPath: session.filePath,
        reuseExisting: Boolean(targetLiveInstance),
      });
      if (typeof prepared?.transitionGeneration !== "number") {
        throw new Error("Workspace transition was not prepared");
      }
      // Cross-workspace commits revoke the prior generation's grants (side
      // chats, exports, terminal). Settle their interaction before the
      // commit — the navigation path used to rely on page teardown instead.
      const settled = await prepareEphemeralWorkspaceTransition();
      if (!settled) {
        await transport.cancelWorkspaceTransition(prepared.transitionGeneration).catch(() => {});
        return;
      }
      await beginTerminalTransition();
      commitTerminalTransition();
      const committed = await transport.commitWorkspaceTransition(prepared.transitionGeneration);
      adopted = await adoptPreparedRuntimeInDocument(prepared, {
        sessionFile: session.filePath,
        selectedWorkspacePath,
        workspaceGeneration: committed?.workspaceGeneration,
        requestOwnership: options?.requestOwnership ?? null,
      });
      // A stale classic request was abandoned before route adoption: do not
      // run post-adoption workspace side effects for a target nobody adopted.
      if (!adopted) return null;
      void settleEphemeralForAdoptedWorkspace();
      sidebar.refresh({ workspacePath: selectedWorkspacePath });
      return adopted;
    } catch (error) {
      console.error("[Session route] workspace transition failed:", error);
      cancelTerminalTransition();
      cancelEphemeralWorkspaceTransition();
      if (prepared?.transitionGeneration != null) {
        await transport.cancelWorkspaceTransition(prepared.transitionGeneration).catch(() => {});
      }
      messageRenderer.renderError(t("errors.failedToSwitchSession", { error }));
      return;
    } finally {
      if (!adopted && pendingFileBrowserWorkspace === deferredWorkspace) {
        pendingFileBrowserWorkspace = null;
      }
    }
  }

  // Native transitions above navigate to a host-origin workspace route. The
  // remaining path is browser/dev compatibility only.
  // Must not run on the native path: it names the session by its jsonl PATH,
  // while the native path below adopts the host-prepared target whose identity
  // is the runtime session id. The path form left a window in which a config
  // call keyed the readiness gate on an identity no opener ever matches — the
  // call then died as "Runtime target changed before configuration was sent" or
  // burned the gateway's 30s timeout, leaving the model list empty.
  if (!nativeAvailable() && !tabbedRuntimeFlow() && session.filePath) {
    const previousIdentity = composerIdentity();
    wsClient.setRoutingContext({
      workspaceId: `workspace:${selectedWorkspacePath || getCurrentWorkspacePath() || "unknown"}`,
      sessionId: session.filePath,
    });
    sidebar.setActive(session.filePath);
    setSessionInfoTabAvailable(true);
    restoreSessionUiState(session.filePath, previousIdentity);
    resolveAndApplyFocus();
  }
  logSessionRoute("select:routed", {
    selectedSession: session.filePath,
    targetLiveInstance,
  });
  lastInputTokens = 0;
  resetHeaderStatusBar();
  updateTokenUsage();

  // A Pi process owns one active session. Same-workspace selection adopts the
  // target runtime in this document: no WebView reload, no extension bootstrap
  // warnings, and no flash before the snapshot atomically replaces history.
  if (tabbedRuntimeFlow() && session.filePath) {
    let prepared = null;
    try {
      prepared = await transport.prepareWorkspaceTarget(selectedWorkspacePath, {
        sessionPath: session.filePath,
        reuseExisting: Boolean(targetLiveInstance),
      });
      if (typeof prepared?.transitionGeneration !== "number") {
        throw new Error("Session runtime transition was not prepared");
      }
      // Same-workspace selection keeps the page: invalidate the old binding
      // before the commit, then reattach to the prepared target.
      await beginTerminalTransition();
      commitTerminalTransition();
      await transport.commitWorkspaceTransition(prepared.transitionGeneration);
      return await adoptPreparedRuntimeInDocument(prepared, {
        sessionFile: session.filePath,
        selectedWorkspacePath,
        requestOwnership: options?.requestOwnership ?? null,
      });
    } catch (error) {
      console.error("[Session route] runtime transition failed:", error);
      cancelTerminalTransition();
      if (prepared?.transitionGeneration != null) {
        await transport.cancelWorkspaceTransition(prepared.transitionGeneration).catch(() => {});
      }
      messageRenderer.renderError(t("errors.failedToSwitchSession", { error }));
    }
    return;
  }

  // Native runtime owns session selection; the browser-only transport has no
  // supported session-switch fallback.

  // Close sidebar on mobile after selecting
  if (isMobile()) {
    sidebarEl.classList.add("collapsed");
    sidebarOverlay.classList.remove("visible");
  }
}

// ──────────────────────────────────────────────────────────────────────
// In-place runtime adoption
// ──────────────────────────────────────────────────────────────────────
// Both session-select branches converge here after prepare → commit: the
// prepared runtime triple replaces the routing context, the canonical route
// moves via pushState, and the runtime channel re-subscribes. The document
// never reloads. `workspaceGeneration` is set on cross-workspace adoption:
// the owner_bootstrap greet fires once per socket, so the terminal/Git
// generation clients must rebind from the commit reply instead.
async function adoptPreparedRuntimeInDocument(
  prepared,
  {
    sessionFile = null,
    selectedWorkspacePath = "",
    workspaceGeneration = null,
    requestOwnership = null,
  } = {},
) {
  const instances = (await transport.runtimeInstances())?.instances || [];
  const target = resolvePreparedRuntimeTarget(instances, prepared);
  if (!target) throw new Error("Prepared session runtime is unavailable");
  // A classic open request carries its click-time ownership through every
  // adoption await: if another path took the foreground while the runtime
  // list was in flight, abandon before touching route/controller/runtime.
  if (requestOwnership && !requestOwnership.owns()) return null;
  canonicalBootHistoryPending = false;
  const preparedHistoryMode = normalizeHistoryMode(prepared?.historyMode);
  if (preparedHistoryMode) rememberHistoryMode(target, preparedHistoryMode);
  // Keep reload and browser navigation anchored to the adopted runtime.
  // The target comes from host prepare/commit, never sidebar input.
  const targetRoute = new URL(
    `/workspaces/${encodeURIComponent(target.workspaceId)}/sessions/${encodeURIComponent(target.sessionId)}`,
    window.location.href,
  );
  // The host lives on this window's URL, not in the daemon's target origin
  // (same contract as navigateInWindow): dropping it here would bounce a
  // remote page back to the local host on the next reload or in-app link.
  const hostParam = new URLSearchParams(window.location.search).get(HOST_PARAM);
  if (hostParam) targetRoute.searchParams.set(HOST_PARAM, hostParam);
  if (mobileClientMode) targetRoute.searchParams.set("mobile", "1");
  history.pushState(
    null,
    "",
    withFocusParam(selectedWorkspacePath, currentFocusProject, targetRoute).toString(),
  );
  if (typeof workspaceGeneration === "number") {
    terminalClient.setWorkspaceGeneration(workspaceGeneration);
    gitClient.setWorkspaceGeneration(workspaceGeneration);
    gitPanel.resetPull();
    if (terminalPanel.toggleEl) terminalClient.requestList();
  }
  // A foreground runtime exists again: the empty-tab gate must not outlive it,
  // no matter which entry (Open, New, landing restore) adopted it.
  tabsEmptyState = false;
  const previousComposerIdentity = composerIdentity();
  wsClient.setRoutingContext(target);
  const workspacePath =
    sidebar.projects.find((project) => workspaceIdsMatch(project, target.workspaceId))?.path ||
    selectedWorkspacePath;
  if (workspacePath) {
    foregroundWorkspacePath = workspacePath;
    updateWorkspaceIndicator(workspacePath);
  }
  if (sessionFile) {
    sidebar.setActive(sessionFile);
    restoreSessionUiState(sessionFile, previousComposerIdentity);
    resolveAndApplyFocus();
  }
  sidebar.render();
  // A committed select is this window's control again (§5/§6): the take-over
  // broadcast that mirrored the project (or, in classic mode, the session) ends
  // with the adoption.
  sessionTabs?.setProjectMirror(target.workspaceId, false);
  classicControlMirror.clear(target.sessionId);
  sessionTabsUi?.render();
  updateUI();
  // The real adoption boundary: the host confirmed the binding, this window
  // adopted the route and the target now names the session. Reading starts
  // here (spec §2.2.5) — no focus, scroll or rendering requirement.
  noteForegroundActivation();
  noteAdoptedProject(target.workspaceId);
  noteActivatedSession({
    workspaceId: target.workspaceId,
    sessionId: target.sessionId,
    sessionFile,
  });
  requestOwnership?.noteOwnCommit?.();
  void syncSessionTabsAfterAdoption(target, sessionFile, requestOwnership);
  mirrorActiveSessionFile = sessionFile;
  // A successful adoption means a live runtime is (re)attached: the stopped
  // banner/latch ends with it, including the foreground's null-file key (the
  // old unknown-file foreground target is gone).
  sessionStoppedBanner.clear(null);
  if (sessionFile) sessionStoppedBanner.clear(sessionFile);
  // The Pi-persisted session id belongs to the session this window just left:
  // Info reads before the new snapshot must use the adopted target id, never
  // the previous file's header id (which fails as session_file_mismatch).
  mirrorActivePiSessionId = null;
  pendingMirrorSessionFile = sessionFile;
  // F1: a user-initiated adoption invalidates operations frozen for the
  // previous foreground identity (and any fork prefill awaiting it).
  noteForegroundAdoption();
  beginInfoTreeForAdoptedSession(sessionFile);
  viewingActiveSession = true;
  setSessionInfoTabAvailable(true);
  updateMirrorInputState();
  wsClient.subscribeRuntimeTarget(target);
  wsClient.requestRuntimeSnapshot(target);
  const historyMode = historyModeForTarget(target, sessionFile, mirrorActivePiSessionId);
  if (historyMode === "paged") {
    diskHistory = null;
    // The paged op owns the main transcript; the snapshot above is metadata only.
    void loadPagedHistory(target, sessionFile);
  } else if (historyMode === "legacy") {
    leavePagedHistory();
    clearPendingSearchLocate();
    if (sessionFile) void maybeFetchLegacyDiskHistory(target, sessionFile);
  }
  finishTerminalTransition({ reattach: true });
  return target;
}

// Release the ephemeral interaction locks raised for a cross-workspace commit
// and rebuild this workspace's ephemeral surfaces. The full-page navigation
// path never needed this — the next page booted unlocked — but in-place
// adoption keeps this document, so it must unlock itself.
async function settleEphemeralForAdoptedWorkspace() {
  sideChatManager.setInteractionLocked(false);
  quickChatDialog.setInteractionLocked(false);
  filePreviewPanel.setInteractionLocked(false);
  await rebindEphemeralFromBootstrap();
}

// Spawn-tail adapter for workspace/actions.js: adopt the freshly spawned
// runtime in place and reset the chat surface for the brand-new session.
// The swap overlay raised before prepare comes down in actions.js on success.
async function adoptSpawnedSessionInPlace(prepared, { targetCwd, workspaceGeneration } = {}) {
  // Positive spawn provenance, recorded before adoption so the post-adoption
  // sync sees this session as an in-window draft, never as history.
  sessionTabsCore?.noteSpawnDraft?.({
    workspaceId: prepared?.targetWorkspaceId,
    sessionId: prepared?.targetSessionId,
  });
  if (targetCwd && !filePreviewPanel.hasPersistedTabs?.(targetCwd)) {
    filePreviewPanel.hidePanel();
  }
  widgetMirrorRegistry.handleSessionSwitch([]);
  await adoptPreparedRuntimeInDocument(prepared, {
    selectedWorkspacePath: targetCwd || "",
    workspaceGeneration,
  });
  await resetUiForNewSession();
  // A spawned runtime starts with its own model state; refresh the picker
  // against it so a new session never opens with an empty selector.
  void fetchModelInfo();
  // The full-page boot used to show a provisional "New Session" row via
  // refreshInitialSidebar; in-place adoption owns that now. The row rides
  // the pending state and materializes on the refresh below (or the next
  // one), then rebinds to the real JSONL once Pi writes it.
  const spawnTarget = wsClient.getRuntimeTarget();
  if (shouldShowProvisionalSession({ runtimeTarget: spawnTarget })) {
    sidebar.setProvisionalSession({
      workspaceId: spawnTarget.workspaceId,
      sessionId: spawnTarget.sessionId,
    });
  }
  console.debug("[Session route] spawnAdopt:done", {
    targetCwd,
    runtimeTarget: spawnTarget?.sessionId,
  });
  // Refresh only when the target workspace's history is NOT already in
  // memory. The Rust "same/cross" classification follows the OWNER binding,
  // so a tile "+" on an expanded non-current workspace answers "cross" even
  // though its history is loaded — refreshing there blanks the list (the
  // three-stage flash: list vanishes, "New chat" alone, history returns
  // after two serial RPCs).
  const targetProject = sidebar.projects.find(
    (item) => workspacePathKey(item.path) === workspacePathKey(targetCwd),
  );
  const historyLoaded = Array.isArray(targetProject?.sessions) && targetProject.sessions.length > 0;
  if (historyLoaded) {
    sidebar.applyProvisionalSession();
    sidebar.render();
  } else if (targetCwd) {
    sidebar.refresh({ workspacePath: targetCwd });
  }
  // The spawn entries lock ephemeral interaction for a cross-workspace
  // commit via beforeWorkspaceTransition (workspace/actions.js); the page
  // that used to unlock them by being destroyed no longer exists, so this
  // adapter owns the release and rebind, same as the select branch.
  void settleEphemeralForAdoptedWorkspace();
}

// ═══════════════════════════════════════
// Mirror mode sync
// ═══════════════════════════════════════

/**
 * Rebuild a parked background questionnaire now that its session is the
 * foreground runtime. Card state (or the parked tool args) recreates the
 * card, then queued walker requests replay in arrival order — an
 * already-submitted card drains them immediately.
 */
function restoreParkedQuestionnaire(sessionFile, runtimeId) {
  const entry = backgroundQuestionnaires.take(sessionFile, runtimeId);
  if (!entry) return;
  let revealed = false;
  if (entry.cardState) {
    revealed = questionnaireCard.restore(entry.cardState);
  } else if (Array.isArray(entry.questions) && entry.questions.length > 0) {
    revealed = questionnaireCard.start({
      toolCallId: entry.toolCallId,
      toolName: "ask_user_question",
      args: { questions: entry.questions },
    });
  }
  if (revealed) messagesScrollOwner.scrollToBottom();
  for (const request of entry.queuedRequests) {
    handleExtensionUIRequest(request, runtimeId);
  }
}

/**
 * Record the session whose transcript this window has really painted, together
 * with the result version known at that moment. `settled` marks the paint that
 * a run's own end caused (its result streamed into this transcript).
 */
/**
 * Record the session this window has successfully activated, then confirm its
 * current read version. Callers must have verified the real adoption boundary
 * (`wsClient.getRuntimeTarget()` names this session); an optimistic tab
 * selection is not one.
 */
function noteActivatedSession({ workspaceId, sessionId, sessionFile }) {
  if (!workspaceId || !sessionId) return;
  activatedSession = {
    workspaceId,
    sessionId,
    sessionFile: sessionFile || "",
  };
  confirmReadNow();
}

/**
 * A switch that failed, was cancelled or was superseded did not move the
 * target: the session this window really has adopted keeps being read
 * (spec §2.2.5). A newer, successful activation wins over the old one.
 */
function restoreActivatedSession(previous) {
  if (!previous) return;
  if (activatedSession && activatedSession.sessionId !== previous.sessionId) return;
  const target = wsClient.getRuntimeTarget();
  if (!target?.sessionId || target.sessionId !== previous.sessionId) return;
  if (previous.workspaceId && target.workspaceId && target.workspaceId !== previous.workspaceId) {
    return;
  }
  activatedSession = previous;
  confirmReadNow();
}

/** The activated session is no longer the adopted target. */
function clearActivatedSession() {
  activatedSession = null;
}

/** Read watermarks this window already confirmed (per daemon/session). */
const ackedTaskReads = new Map();

/**
 * Confirm the read watermark of the session this window successfully activated
 * (spec §2.2.5). Reading is an activation fact, not a rendering fact: no focus,
 * scroll, node or content proof is involved. The host accepts
 * `0 < resultEpoch <= current` for the same daemon.
 */
function confirmReadNow() {
  if (!activatedSessionIsCurrent()) return;
  const identity = {
    workspaceId: activatedSession.workspaceId,
    sessionId: activatedSession.sessionId,
    sessionFile: activatedSession.sessionFile || "",
  };
  const epoch = taskStatus.pendingViewEpoch(identity);
  if (!epoch) return;
  const incarnation = taskStatus.factVersion(identity)?.incarnation || "";
  if (!incarnation) return;
  const key = `${incarnation}/${identity.workspaceId}/${identity.sessionId}`;
  // The read face is the management plane: a shell without it never confirms
  // (remote keeps only the facts it can read).
  if (!transport?.capabilities?.management) return;
  if ((ackedTaskReads.get(key) || 0) >= epoch) return;
  ackedTaskReads.set(key, epoch);
  void transport
    .sessionTaskViewed({
      workspaceId: identity.workspaceId,
      sessionId: identity.sessionId,
      resultEpoch: epoch,
      incarnation,
    })
    .catch((error) => {
      // Not remembered as read: the next fact/render retries this version.
      if ((ackedTaskReads.get(key) || 0) === epoch) ackedTaskReads.delete(key);
      console.warn("[tabs] viewed confirmation refused:", error);
    });
}

/** Still the session this window adopted? (Late/unrelated callbacks must not read for it.) */
function activatedSessionIsCurrent() {
  if (!activatedSession) return false;
  const target = wsClient.getRuntimeTarget();
  return (
    Boolean(target?.sessionId) &&
    target.sessionId === activatedSession.sessionId &&
    (!activatedSession.workspaceId || target.workspaceId === activatedSession.workspaceId)
  );
}

function handleMirrorSync(data) {
  logSessionRoute("mirrorSync:received", {
    sessionFile: data.sessionFile,
    sessionId: data.sessionId,
    workspaceId: data.workspaceId,
    entries: data.entries?.length || 0,
    isStreaming: data.isStreaming,
  });
  if (!sessionsLoaded) {
    deferredMirrorSync = data;
    return;
  }
  const fileBeforeSync = mirrorActiveSessionFile;

  // The broker broadcasts every upstream's `mirror_sync` to all UI clients,
  // including snapshots a *background* pi process emits on its own
  // `session_start` (e.g. the previously-running session that keeps streaming
  // after the user switched to an older session). Such a stray snapshot must
  // NOT hijack the foreground UI: applying it would clobber the rendered
  // history AND — critically — reset the routing context to the background
  // process's session, causing the user's next message to be sent into
  // that previous session instead of the one they're now viewing.
  const receivedSessionFile = data.sessionFile || data.stats?.sessionFile || null;
  const snapshotTarget = {
    workspaceId: data.runtimeWorkspaceId || data.workspaceId || null,
    sessionId: data.runtimeSessionId || data.sessionId || null,
    instanceId: data.runtimeInstanceId || data.instanceId || null,
  };
  const snapshotHistoryModeValue = normalizeHistoryMode(data.historyMode);
  if (snapshotHistoryModeValue) rememberHistoryMode(snapshotTarget, snapshotHistoryModeValue);
  // A per-session paged override outranks the host's legacy snapshot: the
  // upgraded session must never fall back to legacy messages or local gating.
  const snapshotHistoryMode =
    historyModeForTarget(snapshotTarget, receivedSessionFile, data.sessionId) ??
    snapshotHistoryModeValue;
  const currentTarget = wsClient.getRuntimeTarget();
  const snapshotRuntimeId = runtimeIdForTarget(
    currentTarget || {
      workspaceId: data.runtimeWorkspaceId || data.workspaceId,
      sessionId: data.runtimeSessionId || data.sessionId,
      instanceId: data.runtimeInstanceId || data.instanceId,
    },
  );
  widgetMirrorRegistry.handleRuntimeChange(snapshotRuntimeId);
  const snapshotBelongsToCurrentRuntime =
    data.runtimeWorkspaceId === currentTarget?.workspaceId &&
    data.runtimeSessionId === currentTarget?.sessionId &&
    (!data.runtimeInstanceId || data.runtimeInstanceId === currentTarget?.instanceId);
  const pendingSessionMatches =
    pendingMirrorSessionFile && sameLocalPath(pendingMirrorSessionFile, receivedSessionFile);
  const appliedForegroundSession =
    // A promoted mirror frame is this project's own session by construction
    // (`mirrorSnapshotForActiveTab` checked it), so it paints here too.
    data.mirrorRender === true ||
    snapshotBelongsToCurrentRuntime ||
    pendingSessionMatches ||
    (!currentTarget && Boolean(receivedSessionFile));
  if (appliedForegroundSession && receivedSessionFile) {
    const previousMirrorFile = mirrorActiveSessionFile;
    mirrorActiveSessionFile = receivedSessionFile;
    mirrorActivePiSessionId = data.sessionId || null;
    // Follow-ups queued before the first snapshot sit in the anonymous
    // bucket; adopt them into the session's bucket or they would never
    // render or drain (they are the oldest, so they go in front).
    followUpQueue.migrate("", receivedSessionFile);
    // The provisional "new chat" row is keyed by the runtime session id,
    // which never equals the scanned JSONL path. Rebind it to the real file
    // now so the next sidebar refresh converges the placeholder into the
    // persisted row instead of showing both.
    sidebar.rebindProvisionalSession(receivedSessionFile);
    sidebar.setActive(receivedSessionFile);
    if (!tabsInterfaceMounted) setSessionInfoTabAvailable(true);
    restoreSessionUiState(receivedSessionFile);
    resolveAndApplyFocus();
    // An in-place switch keeps this document, so nothing re-fires the Info
    // tab's loaders the way a full-page reload's tab restore did. The tree
    // refresh itself runs after the routing commit below (beginInfoTree…
    // at adoption + the post-render refresh) — never before it, where the
    // read would capture the previous session's target.
    if (
      !sameLocalPath(previousMirrorFile, receivedSessionFile) &&
      infoPanel &&
      !infoPanelEl.classList.contains("hidden")
    ) {
      if (snapshotHistoryMode === "legacy") taskAnalysis?.refresh();
    }
  }
  if (!appliedForegroundSession) {
    logSessionRoute("mirrorSync:ignored-background", {
      sessionFile: receivedSessionFile,
    });
    const bgFile = data.sessionFile || data.stats?.sessionFile || data.runtimeSessionId;
    if (bgFile) {
      const bgStreaming = Boolean(data.isStreaming);
      sidebar.setStreaming(bgFile, bgStreaming);
      updateMirrorLiveIndicator();
    }
    return;
  }

  // Consume a fork's deferred composer prefill. setSidebarActive above has
  // already rebound activeUiSessionFile and restored the saved draft, so this
  // is the first point where applying the prefill cannot be wiped — and
  // Apply the fork's explicit composer prefill after the new session is bound.
  if (pendingPostSyncComposer?.invalidated) pendingPostSyncComposer = null;
  if (
    pendingPostSyncComposer &&
    activeUiSessionFile !== pendingPostSyncComposer.previousSessionFile
  ) {
    const prefill = pendingPostSyncComposer;
    pendingPostSyncComposer = null;
    setComposerDraft(prefill.text);
  }

  if (
    pendingMirrorSessionFile &&
    (sameLocalPath(pendingMirrorSessionFile, receivedSessionFile) ||
      pendingMirrorSessionFile === data.sessionId)
  ) {
    pendingMirrorSessionFile = null;
  }

  console.log("[Mirror] Received state snapshot:", data.entries?.length, "entries");
  isMirrorMode = true;

  // Track the foreground session route.
  const pendingWorkspace = confirmDeferredFileBrowserWorkspace(
    pendingFileBrowserWorkspace,
    receivedSessionFile,
  );
  // The server's mirror workspace is authoritative. A sidebar project path can
  // differ from the session cwd (for example, when a session was moved or
  // imported), and using it would make host data reject the path as outside
  // the process workspace.
  // Host snapshot ids are registry DB uuids; display paths live in the
  // sidebar's registry rows (registryId -> path). The workspace: prefix is
  // a legacy display form no host operation resolves.
  const registryWorkspacePath = (workspaceId) =>
    sidebar.projects.find(
      (project) => project.source === "registry" && project.registryId === workspaceId,
    )?.path || "";
  const syncWorkspacePath =
    workspacePathFromId(data.workspaceId) ||
    registryWorkspacePath(data.workspaceId) ||
    pendingWorkspace?.path ||
    "";
  if (syncWorkspacePath) {
    const workspaceChanged =
      workspacePathKey(syncWorkspacePath) !== workspacePathKey(foregroundWorkspacePath);
    foregroundWorkspacePath = syncWorkspacePath;
    updateWorkspaceIndicator(syncWorkspacePath);
    infoPanel?.updateSessionFile(receivedSessionFile || "");
    // The path is painted into the sidebar's current-project highlight; a
    // render that ran before this assignment (sidebar.setActive above) must
    // not leave the old project highlighted after the foreground moved.
    if (workspaceChanged) sidebar.render();
  }
  if (pendingWorkspace) {
    pendingFileBrowserWorkspace = null;
  }
  // Host data operations resolve DB uuids — route the uuid, never the
  // path-prefixed display form (workspace:<path> fails workspace_root).
  const authoritativeWorkspaceId =
    data.workspaceId ||
    (syncWorkspacePath && `workspace:${syncWorkspacePath}`) ||
    `workspace:${getCurrentWorkspacePath() || "unknown"}`;
  const authoritativeSessionId =
    data.runtimeSessionId || data.sessionId || data.sessionFile || null;
  // Commit authoritative route before any host data or Git probe. Those v2
  // requests derive workspace scope from WebSocketClient's current route.
  const previousRoutingTarget = wsClient.getRuntimeTarget();
  wsClient.setRoutingContext({
    workspaceId: authoritativeWorkspaceId,
    sessionId: authoritativeSessionId,
    instanceId: data.instanceId,
  });
  wsClient.setRoutingContext({
    workspaceId: authoritativeWorkspaceId,
    sessionId: authoritativeSessionId,
    instanceId: data.instanceId,
  });
  if (
    (previousRoutingTarget?.sessionId ?? null) !== (authoritativeSessionId ?? null) ||
    (previousRoutingTarget?.workspaceId &&
      normalizedWorkspaceId(previousRoutingTarget.workspaceId) !==
        normalizedWorkspaceId(authoritativeWorkspaceId))
  ) {
    noteForegroundActivation();
  }
  // F1: a confirmed-file (or route) change bumps the foreground sequence so
  // operations frozen for the previous identity can never land here. A
  // pending fork prefill survives only its own fork-result sync (previous
  // file still the fork source); user adoption already invalidated it.
  noteForegroundAdoption({
    allowForkPrefill:
      sameLocalPath(pendingPostSyncComposer?.previousSessionFile, fileBeforeSync) &&
      !sameLocalPath(pendingPostSyncComposer?.previousSessionFile, receivedSessionFile),
  });
  // Apply the host's per-session historyMode for this foreground identity:
  // legacy keeps the full-history/disk path; paged starts the initial page
  // once per target (adoption already did, so a matching page state no-ops).
  const routingTarget = wsClient.getRuntimeTarget();
  if (data.truncated && snapshotBelongsToCurrentRuntime) {
    upgradeLegacySessionToPaged(routingTarget, {
      sessionFile: receivedSessionFile,
      persistentSessionId: mirrorActivePiSessionId,
      identity: captureForegroundIdentity(),
    });
  }
  const foregroundHistoryMode = historyModeForTarget(
    routingTarget,
    receivedSessionFile,
    mirrorActivePiSessionId,
  );
  if (foregroundHistoryMode === "paged") {
    canonicalBootHistoryPending = false;
    if (!pageHistoryMatchesTarget(routingTarget)) {
      leavePagedHistory();
      void loadPagedHistory(routingTarget, receivedSessionFile);
    }
  } else if (foregroundHistoryMode === "legacy") {
    leavePagedHistory();
    clearPendingSearchLocate();
    if (canonicalBootHistoryPending) {
      canonicalBootHistoryPending = false;
      maybeFetchLegacyDiskHistory(routingTarget, receivedSessionFile);
    }
  }
  // F2: a confirmed-file change ends the previous session's tree ownership
  // now (the post-render refresh below then re-reads for the new file).
  if (!sameLocalPath(fileBeforeSync, receivedSessionFile)) {
    beginInfoTreeForAdoptedSession(receivedSessionFile);
  }
  widgetMirrorRegistry.handleRuntimeChange(runtimeIdForTarget(wsClient.getRuntimeTarget()));
  // Refresh the file tree whenever the mirror-synced workspace differs from
  // the one currently shown. The select path defers its load to here (via
  // pendingWorkspace), but a workspace can also change without a deferred
  // token — e.g. a reload landing on a new runtime, or an in-place switch
  // whose pending token was cleared by an earlier sync. Force-refreshing on any
  // divergence is what keeps the tree in sync once the server's session_start
  // has rebound latestCtx to the right workspace.
  if (syncWorkspacePath && syncWorkspacePath !== lastGitProbePath) {
    // Probe the workspace's Git status whenever the foreground workspace
    // changes — INCLUDING re-entries of the same path on a fresh page, which
    // the file-tree diff below deliberately skips. The generation-guarded
    // git_status / git_command_failed result drives the Git tab's visibility
    // and the toolbar branch pill (refreshGitBranch reads the snapshot).
    gitPanel.snapshot = null;
    gitPanel.notGitRepo = false;
    gitPanel.gitUnavailable = false;
    // The old workspace's branch must not survive the switch: the probe that
    // follows either re-shows the pill with the new branch or clears it.
    updateGitBranchIndicator("");
    gitPanel.selected = new Set();
    gitPanel.commitMessage = "";
    gitPanel.pendingConfirmationToken = null;
    gitPanel.historyPanel?.clearSession();
    gitPanel.resetPull();
    // Mark the path probed only when the probe actually left the client:
    // refresh() returns null while the workspace generation is still unknown
    // (owner_bootstrap has not arrived), and swallowing the marker here would
    // permanently hide the branch pill for a git workspace.
    void gitPanel.refresh().then((probeId) => {
      if (probeId) lastGitProbePath = syncWorkspacePath;
    });
    void syncGitEntryForWorkspace(data.workspaceId);
  }
  if (syncWorkspacePath && syncWorkspacePath !== fileBrowserWorkspacePath) {
    void refreshFileBrowserForWorkspace(syncWorkspacePath, { force: true }).catch((error) => {
      console.error("[App] Failed to refresh file browser after session switch:", error);
    });
  }
  viewingActiveSession = true;
  // The snapshot's `isStreaming` comes from the pi process's instantaneous
  // `!ctx.isIdle()`, which can momentarily read false between messages / tool
  // calls of an agent run that is still actively going. The sidebar's
  // streaming set is driven by real `agent_start` / `agent_end` events and is
  // the more reliable signal for a background session we're switching into, so
  // OR the two: only treat the session as idle when both agree it is idle.
  const liveFile = data.sessionFile || data.stats?.sessionFile || mirrorActiveSessionFile;
  const sidebarStreaming = liveFile ? sidebar.isStreaming(liveFile) : false;
  // Three signals, OR'd: the host state machine (authoritative, event-driven),
  // the sidebar set (driven by agent_start/agent_end), and Pi's instantaneous
  // sample. Only when all of them say idle is the session treated as idle.
  const hostWorking = data.lifecycle === "Working";
  const isStreaming = hostWorking || Boolean(data.isStreaming) || sidebarStreaming;
  state.setStreaming(isStreaming);
  // A foreground snapshot proves the run is active even when this window
  // missed agent_start (e.g. switching back to a running tab).
  if (isStreaming) agentRunActive = true;
  showTypingIndicator(isStreaming);
  if (liveFile) sidebar.setStreaming(liveFile, isStreaming);
  // The tab may have been recorded before Pi wrote its JSONL (fresh spawn, no
  // file yet). Once the mirror names the file, fill it in so identity, close and
  // deletion protection all see the same session.
  // The tab's file is what THIS snapshot claims about its own runtime, never
  // the `mirrorActiveSessionFile` fallback folded into `liveFile`: that one
  // names the session this window showed before, and a spawned tab stamped with
  // it loses to the tab set's "one file, one tab" rule and disappears.
  const claimedSessionFile = data.sessionFile || data.stats?.sessionFile || "";
  if (claimedSessionFile && sessionTabsUi) {
    // The first argument is a session ID; the mirror only carries the path, so
    // the runtime target provides the identity this snapshot belongs to.
    const runtimeSessionId = wsClient.getRuntimeTarget()?.sessionId;
    if (runtimeSessionId)
      void sessionTabsUi.attachSessionFile(runtimeSessionId, claimedSessionFile);
  }
  updateMirrorInputState();
  updateMirrorLiveIndicator();
  updateUI();
  // The foreground snapshot has been applied and painted: this is the point a
  // result counts as presented in this window. Entry-anchored proofs from the
  // same read then name exactly which results the transcript contains.

  // Update model display
  if (data.model) {
    applyModelIdentity(data.model.provider, data.model.id);
    updateModelLabel();
    if (data.model.contextWindow) {
      contextWindowSize = data.model.contextWindow;
    }
  }

  // Update thinking level
  if (data.thinkingLevel) {
    currentThinkingLevel = data.thinkingLevel;
    updateThinkingBtn();
  }
  if (data.defaultThinkingLevel) {
    currentDefaultThinkingLevel = data.defaultThinkingLevel;
    renderThinkingEffort(currentDefaultThinkingLevel, {
      thinkingSteps: thinkingEffortSteps,
      thinkingMarker: thinkingEffortMarker,
      thinkingName: thinkingEffortName,
    });
  }
  void applySessionUiProfile(data.sessionFile || data.stats?.sessionFile || null);

  // Clear and render message history. A lifecycle event from the previous
  // route must not leave the newly selected session's compact controls busy.
  // The paged path owns its transcript (cleared when the paged session loads
  // and rendered by renderPagedHistory): a late metadata snapshot must not
  // wipe the already-rendered pages or paint a welcome over them.
  const pagedMainChat = pageHistoryActiveForForeground();
  if (!pagedMainChat) {
    compactCoordinator.reset();
    clearConversationRenderers();
  }
  lastInputTokens = 0;
  // Reset the aggregate before history replay; the authoritative hydration
  // runs after render so replayed totals never double-count.
  resetHeaderStatusBar();

  // Keep Welcome stable when there are already sessions in the sidebar and
  // the user has not explicitly selected one yet.
  if (!sidebar.activeSessionFile && hasAnySessionsLoaded()) {
    renderWorkspaceWelcome();
    updateTokenUsage();
    // The parked questionnaire belongs to exactly this session/runtime; with no
    // transcript to host it inline it falls back to the modal container.
    restoreParkedQuestionnaire(receivedSessionFile, snapshotRuntimeId);
    void hydrateHeaderSessionStats();
    return;
  }

  const snapshotEntries = data.entries || [];
  // Dr. Lin's contract: the session file is the history source of truth.
  // Matching disk history wins UNCONDITIONALLY — the count heuristic it
  // replaces let a compacted session's snapshot (inflated with synthesized
  // compactionSummary messages) displace the anchored disk render on every
  // sync. Live growth after load streams via message events, not syncs; the
  // snapshot serves only when no disk history exists (brand-new session).
  const diskMatches =
    diskHistory &&
    (diskHistory.fileUnknown
      ? legacyDiskHistoryKey(captureForegroundIdentity(), receivedSessionFile).startsWith(
          diskHistory.key,
        )
      : diskHistory.key ===
        legacyDiskHistoryKey(captureForegroundIdentity(), receivedSessionFile)) &&
    // After an accepted navigation the file tip still names the abandoned
    // branch: a disk-sourced cache must not arbitrate. The live-path cache
    // reanchor built from pi's entries (same navSeq) is pi-current, keep it.
    (!isLiveNavStaleDiskActiveFor({
      ...wsClient.getRuntimeTarget(),
      sessionFile: receivedSessionFile,
    }) ||
      diskHistory.liveNavSeq === liveNavStaleDisk?.seq);
  // A truncated disk read is NOT the whole session: the host cut it at its
  // byte budget (very long sessions exceed the transport frame ceiling), so
  // the snapshot wins when it has content — otherwise the transcript would
  // silently start mid-conversation. When the snapshot is empty too (the
  // same session can overflow the runtime frame), the truncated tail still
  // beats an empty view.
  const useDisk =
    Boolean(diskMatches) &&
    diskHistory.messages.length > 0 &&
    (!diskHistory.truncated || snapshotEntries.length === 0);
  if (!pagedMainChat && useDisk) {
    sessionDebug.hydrate = {
      source: "disk-fallback",
      snapshot: snapshotEntries.length,
      disk: diskHistory.messages.length,
      session: authoritativeSessionId,
      at: Date.now(),
    };
    renderSessionHistory(diskHistoryEntries(diskHistory.messages), {
      searchQuery: sidebar.searchQuery,
    });
  } else if (!pagedMainChat && snapshotEntries.length > 0) {
    sessionDebug.hydrate = {
      source: "snapshot",
      snapshot: snapshotEntries.length,
      disk: diskMatches ? diskHistory.messages.length : null,
      session: authoritativeSessionId,
      at: Date.now(),
    };
    renderSessionHistory(snapshotEntries, {
      searchQuery: sidebar.searchQuery,
      leafId: data.leafId,
    });
  } else if (pagedMainChat) {
    // The paged op owns the main-chat transcript; a metadata snapshot must
    // not clear, replace or welcome over it.
  } else {
    renderWorkspaceWelcome();
    // A brand-new session has no record of its own, so it inherits the last
    // manually selected model instead of falling back to pi's default.
    // Sessions with history keep whatever pi restored from their own record.
    void inheritLastModel();
  }

  // Snapshot entries are pi get_messages (no entry ids), so an anchor-less
  // snapshot paint would leave the Info panel unable to locate rows until a
  // disk render (diskHistoryEntries carries entryId) lands. When the adopted
  // session's disk hydration did not own this paint, start one for the
  // snapshot-confirmed file; legacyDiskHistoryKey makes it a no-op when the
  // same identity is already cached or in flight.
  if (!pagedMainChat && !useDisk && snapshotEntries.length > 0) {
    maybeFetchLegacyDiskHistory(wsClient.getRuntimeTarget(), receivedSessionFile);
  }

  // Snapshot messages carry no entry ids — they cannot build the session
  // tree. Re-fetch the authoritative tree after the snapshot confirms the Pi
  // session id; refreshInfoTree no-ops while the Info tab is hidden and the
  // tab-open click re-fetches. Paged hosts also read the lightweight meta op.
  void refreshInfoTree();

  updateTokenUsage();
  // The returning session's live turn (when its run is still going) now exists,
  // so a parked blocking prompt lands inline in it instead of in the modal
  // container shared with the plain dialogs.
  maybeOpenAdoptedLiveTurn();
  // The parked questionnaire (if any) belongs to exactly this session/runtime.
  restoreParkedQuestionnaire(receivedSessionFile, snapshotRuntimeId);
  // An authoritative idle snapshot also releases the local follow-up queue
  // (spec D5): a session that came back finished drains its pending items.
  if (!state.isStreaming) maybeDrainFollowUpQueue();
  // Hydrate the aggregate from the authoritative server totals now that
  // history replay is done. Repeated mirror syncs replace (never accumulate).
  void hydrateHeaderSessionStats();
}

// Session-load diagnostic: one-glance state for field debugging. Each
// decision overwrites its slot; read via JSON.stringify(window.__picotSessionDebug).
const sessionDebug = {
  hydrate: null, // { source, snapshot, disk, session, at }
  diskFetch: null, // { status, messages, session, at }
  tree: null, // { source, entries, session, at }
};
globalThis.__picotSessionDebug = sessionDebug;

// Test/inspection seam for the session select path and the config readiness
// gate it feeds (same pattern as __picotSessionDebug).
globalThis.__picotSessionView = {
  select: handleSessionSelect,
  // Test seam: classic assembly (shared open set + controller) is live.
  classicReady: () => Boolean(sessionTabsCore && !tabsInterfaceMounted),
  tabsWorkspaceId: () => sessionTabs?.currentWorkspaceId?.() ?? null,
  // Increments only on actual foreground activation/route/project change.
  foregroundGeneration: () => foregroundActivationGeneration,
  // Counts persisted landing-evidence keys only (not spawn/adopted sets).
  draftEvidenceCount: () => sessionTabsCore?.draftEvidenceCount?.() ?? 0,
  draftEvidenceKeys: () => sessionTabsCore?.draftEvidenceKeys?.() ?? [],
  pendingSearchLocate: () => pendingSearchLocate,
  configReady: () => configReadiness.isReady(),
  // Test seam for the same-workspace session branch: it compares against the
  // file browser's current workspace, which only a host-driven file-tree load
  // sets. jsdom cannot run that load, so the route tests seed the value instead
  // of faking the handler they assert.
  setFileBrowserWorkspacePath: (path) => {
    fileBrowserWorkspacePath = path;
  },
  // The same seam for the workspace path the real boot resolves from
  // workspace.list; a classic take-back re-selects with it (design §8).
  setForegroundWorkspacePath: (path) => {
    foregroundWorkspacePath = path;
  },
};
// Test seam for the registry mutation flows (remove/re-add) whose entry
// points live inside SessionSidebar but need the full app object graph.
globalThis.__picotSidebar = {
  addProjectViaPicker: () => sidebar.addProjectViaPicker(),
  // The rows this window shows, in sidebar order, and the close-project path.
  projects: () => sidebar.projects,
  closeProject: (workspace) => sidebar.closeProject(workspace),
  // Whether a spawned-but-unpersisted session row is pending materialization.
  isProvisionalPending: () => Boolean(sidebar.provisionalSession),
  // Expand one workspace row and load its history (the picker/expand path).
  expandWorkspace: (workspaceId) => {
    const project = sidebar.projects.find((item) => item.registryId === workspaceId);
    if (!project) return Promise.resolve(false);
    sidebar.setWorkspaceExpanded(project, true);
    return sidebar.ensureWorkspaceSessions(project).then(() => true);
  },
  isWorkspaceExpanded: (workspaceId) => {
    const project = tabsProjectRow(workspaceId);
    return Boolean(project && sidebar.isWorkspaceExpanded(project));
  },
  // The sidebar tile "+" path for one project (cross to the current one).
  newProjectChat: (project) => handleNewProjectChat(project),
  // The rows' session lights, keyed by jsonl path: a collapsed project renders
  // no row, so tests read the state instead of the DOM.
  streamedFiles: () => [...sidebar.streamingFiles],
  unreadFiles: () => [...sidebar.unread],
  // Whether one workspace's loaded history survived in memory.
  hasLoadedSessions: (workspaceId) => {
    const project = sidebar.projects.find((item) => item.registryId === workspaceId);
    return Array.isArray(project?.sessions) && project.sessions.length > 0;
  },
};
// Remote terminal attachment inspection: the state machine's own state plus the
// panel's rendered availability (no DOM scraping in tests).
globalThis.__picotRemoteTerminal = remoteTerminal
  ? {
      state: () => remoteTerminal.state,
      availability: () => terminalPanel.availability,
      retry: () => remoteTerminal.retry(),
    }
  : null;

// Upstream switch hydration state: the disk history captured once per
// startup/switch. The snapshot render compares against it instead of
// re-fetching (upstream's diskHistoryFallback).
// Main chat paged-history state, used only when the host marks this session
// `historyMode: "paged"`; normal sessions stay on the legacy full-history path.
const pageHistory = new HistoryPageState();
// Session-level run interval for paged checkpoint deferral. state.isStreaming
// drops at agent_end(willRetry) and on abort, so it cannot gate the resync.
let agentRunActive = false;
let pagedImmediateResyncPending = false;
let pageHistoryLoadToken = 0;
let pagedLocateIntent = null;
let pagedLocateDrainTimer = null;
const PAGED_CURSOR_RECOVERY_CODES = new Set(["cursor_file_changed", "session_file_changed"]);
let pendingSearchLocate = null;
let pendingSearchLocateSeq = 0;
const PAGED_HISTORY_ANCHOR_TIMEOUT_MS = 15_000;
let pagedHistoryWaitingLeaf = false;
let pagedHistoryAnchorTimer = null;
let pagedNewerScrollBound = false;
const PAGED_NEWER_LOAD_DISTANCE_PX = 200;
let deferredExtensionNotifies = [];

function ensurePagedNewerScrollListener() {
  if (pagedNewerScrollBound) return;
  pagedNewerScrollBound = true;
  messagesElement.addEventListener(
    "scroll",
    () => {
      if (!pageHistoryActiveForForeground() || pageHistory.loading) return;
      if (pageHistory.loadAllActive || pageHistory.stalled) return;
      if (messagesScrollOwner.lastScrollWasProgrammatic()) return;
      if (pageHistory.status === "in_progress" && pageHistory.retryMode !== "newer") {
        return;
      }
      if (pageHistory.hasNewer !== true || !pageHistory.after) return;
      const distance =
        messagesElement.scrollHeight - messagesElement.scrollTop - messagesElement.clientHeight;
      if (distance <= PAGED_NEWER_LOAD_DISTANCE_PX) void loadPagedNewerPage();
    },
    { passive: true },
  );
}

function pageHistoryActiveForForeground() {
  return pageHistoryActive && isPagedHistoryForeground();
}

function pageHistoryMatchesTarget(target) {
  if (!pageHistoryActive || !target) return false;
  const identity = pageHistory.identity;
  return (
    identity.workspaceId === (target.workspaceId || null) &&
    identity.sessionId === (target.sessionId || null) &&
    (!identity.runtimeInstanceId ||
      !target.instanceId ||
      identity.runtimeInstanceId === target.instanceId)
  );
}

function leavePagedHistory() {
  if (!pageHistoryActive && !pageHistory.loading && !pagedLocateIntent) return;
  pageHistoryLoadToken += 1;
  pageHistoryActive = false;
  clearNavigationIndex();
  clearPagedHistoryAnchorWait();
  cancelPagedLocate();
  if (pagedLocateDrainTimer !== null) {
    clearTimeout(pagedLocateDrainTimer);
    pagedLocateDrainTimer = null;
  }
  pageHistory.cancelLoadAll();
  pageHistory.resetPageHistory();
  agentRunActive = false;
  pagedImmediateResyncPending = false;
}

function clearPendingSearchLocate() {
  pendingSearchLocateSeq += 1;
  pendingSearchLocate = null;
}

function rememberSearchLocate(sessionFile, entryId) {
  pendingSearchLocateSeq += 1;
  if (!historyPagingCapable() || typeof entryId !== "string" || !entryId) {
    pendingSearchLocate = null;
    return;
  }
  pendingSearchLocate = {
    sessionFile: typeof sessionFile === "string" && sessionFile ? sessionFile : null,
    entryId,
    token: pendingSearchLocateSeq,
  };
}

function takePendingSearchLocate(sessionFile) {
  const pending = pendingSearchLocate;
  pendingSearchLocate = null;
  if (!pending) return null;
  if (pending.sessionFile && sessionFile && !sameLocalPath(pending.sessionFile, sessionFile)) {
    return null;
  }
  return pending;
}

function clearPagedHistoryAnchorWait() {
  pagedHistoryWaitingLeaf = false;
  if (pagedHistoryAnchorTimer !== null) {
    clearTimeout(pagedHistoryAnchorTimer);
    pagedHistoryAnchorTimer = null;
  }
}

function pagedHistoryDeferringExtensionNotify() {
  if (!pageHistoryActiveForForeground()) return false;
  return pageHistory.loading || pagedHistoryWaitingLeaf;
}

function deferredNotifyStillCurrent(item) {
  if (item.identity && isForegroundIdentityCurrent(item.identity)) return true;
  return Boolean(item.target && mirrorFrameForActiveTab(item.target));
}

function flushDeferredExtensionNotifies() {
  if (deferredExtensionNotifies.length === 0) return;
  if (pagedHistoryDeferringExtensionNotify()) return;
  const queued = deferredExtensionNotifies;
  deferredExtensionNotifies = [];
  for (const item of queued) {
    if (!deferredNotifyStillCurrent(item)) continue;
    if (widgetMirrorRegistry.handleCommandNotify(item.event.message, item.runtimeId)) continue;
    dialogHandler.showNotification(item.event);
  }
}

function showPagedHistoryLoading() {
  clearConversationRenderers();
  messageRenderer.renderSystemMessage(t("infoPanel.loadingHistory"));
}

function schedulePagedHistoryAnchorTimeout(loadToken) {
  if (pagedHistoryAnchorTimer !== null) clearTimeout(pagedHistoryAnchorTimer);
  pagedHistoryAnchorTimer = setTimeout(() => {
    pagedHistoryAnchorTimer = null;
    if (loadToken !== pageHistoryLoadToken || !pageHistoryActive) return;
    if (!pagedHistoryWaitingLeaf) return;
    clearPagedHistoryAnchorWait();
    if (pageHistory.entries.length === 0) {
      clearConversationRenderers();
      messageRenderer.renderError(t("infoPanel.historyLoadFailed"));
    }
    flushDeferredExtensionNotifies();
  }, PAGED_HISTORY_ANCHOR_TIMEOUT_MS);
}

function pageHistoryGateContext() {
  return {
    state: pageHistory,
    onOlder: () => void loadPagedOlderPage(),
    onAll: () => void loadPagedAllPages(),
  };
}

async function performPagedRequest(request, intent = null) {
  const result = await performPagedRequestInner(request, intent, 0);
  if (!pageHistory.loading) schedulePagedLocateDrain();
  return result;
}

async function performPagedRequestInner(request, intent, depth) {
  if (!request) return { accepted: false, reason: "invalid" };
  const loadToken = pageHistoryLoadToken;
  const identity = captureForegroundIdentity();
  try {
    const payload = await transport.readSessionMessagesPage({
      workspaceId: request.identity.workspaceId,
      sessionId: request.identity.sessionId,
      sessionFile: request.sessionFile,
      before: request.before,
      after: request.after,
      entryId: request.entryId,
      maxTurns: request.maxTurns,
      maxBytes: request.maxBytes ?? null,
    });
    if (
      loadToken !== pageHistoryLoadToken ||
      !isForegroundIdentityCurrent(identity) ||
      (intent && !pagedLocateIdentityCurrent(intent))
    ) {
      if (pageHistory.pending?.token === request.token) {
        pageHistory.pending = null;
        pageHistory.loading = false;
      }
      return { accepted: false, reason: "stale" };
    }
    let result = pageHistory.acceptPage(request, payload);
    if (result.accepted && result.status === "in_progress" && depth < 5) {
      const retry = pageHistory.buildRetryRequest();
      if (retry) result = await performPagedRequestInner(retry, intent, depth + 1);
    }
    return result;
  } catch (error) {
    if (pageHistory.pending?.token === request.token) {
      pageHistory.pending = null;
      pageHistory.loading = false;
      pageHistory.lastError = error?.code || error?.message || String(error);
    }
    return { accepted: false, reason: "error", error };
  }
}

function isPagedCursorInvalidated(result) {
  return (
    result?.accepted === false &&
    result?.reason === "error" &&
    PAGED_CURSOR_RECOVERY_CODES.has(result?.error?.code)
  );
}

function schedulePagedLocateDrain() {
  if (!pagedLocateIntent || pagedLocateIntent.started || pagedLocateDrainTimer !== null) return;
  pagedLocateDrainTimer = setTimeout(() => {
    pagedLocateDrainTimer = null;
    void drainQueuedPagedLocate();
  }, 0);
}

function pagedLocateIdentityCurrent(intent) {
  if (pagedLocateIntent !== intent || !pageHistoryActiveForForeground()) return false;
  const saved = intent.identity;
  const identity = pageHistory.identity;
  if (!saved || saved.uiGeneration !== identity.uiGeneration) return false;
  if (saved.workspaceId !== identity.workspaceId) return false;
  if (saved.sessionId !== identity.sessionId) return false;
  if (
    saved.sessionFile &&
    identity.sessionFile &&
    !sameLocalPath(saved.sessionFile, identity.sessionFile)
  ) {
    return false;
  }
  if (saved.runtimeInstanceId !== identity.runtimeInstanceId) return false;
  if (
    saved.branchGeneration !== null &&
    saved.branchGeneration !== undefined &&
    identity.branchGeneration !== null &&
    identity.branchGeneration !== undefined &&
    saved.branchGeneration !== identity.branchGeneration
  ) {
    return false;
  }
  if (intent.searchToken != null && intent.searchToken !== pendingSearchLocateSeq) return false;
  return true;
}

function cancelPagedLocate() {
  const intent = pagedLocateIntent;
  pagedLocateIntent = null;
  if (pageHistory.pending?.mode === "locate") {
    pageHistory.pending = null;
    pageHistory.loading = false;
  }
  if (pageHistory.retryMode === "locate") pageHistory.discardContinuation();
  intent?.resolve(null);
}

async function drainQueuedPagedLocate() {
  const intent = pagedLocateIntent;
  if (!intent || intent.started || pageHistory.loading || pageHistory.status === "in_progress")
    return;
  if (!pagedLocateIdentityCurrent(intent)) {
    cancelPagedLocate();
    return;
  }
  intent.started = true;
  await executePagedLocate(pageHistory.buildRequest("locate", intent), intent);
}

async function executePagedLocate(request, intent = pagedLocateIntent) {
  if (!intent || !pagedLocateIdentityCurrent(intent)) return { accepted: false, reason: "stale" };
  const result = await performPagedRequest(request, intent);
  // The accept path checks the same intent before mutating page state.
  if (!pagedLocateIdentityCurrent(intent)) {
    if (pagedLocateIntent === intent) cancelPagedLocate();
    return { accepted: false, reason: "stale" };
  }
  if (result.accepted && result.status === "in_progress") {
    updatePagedGateControl();
    consumePendingPagedResync();
    flushDeferredExtensionNotifies();
    return result;
  }
  pagedLocateIntent = null;
  if (result.accepted && result.status === "complete") {
    renderPagedHistory({ preserveScrollTarget: true });
    intent.resolve(
      intent.scroll ? scrollToPagedEntry(intent.entryId) : findPagedEntryAnchor(intent.entryId),
    );
  } else {
    pageHistory.discardContinuation();
    if (result.reason !== "stale" && result.reason !== "branch_changed") {
      const detail = `${result.error?.code || ""} ${result.error?.message || ""}`;
      messageRenderer.renderError(
        t(
          detail.includes("entry_not_active")
            ? "infoPanel.entryNotOnActiveBranch"
            : "infoPanel.historyLoadFailed",
        ),
      );
    }
    updatePagedGateControl();
    intent.resolve(null);
  }
  consumePendingPagedResync();
  flushDeferredExtensionNotifies();
  return result;
}

async function recoverInvalidatedPagedCursor() {
  if (!pageHistoryActiveForForeground()) return false;
  if (!pageHistory.dropInvalidatedCursor()) {
    updatePagedGateControl();
    return false;
  }
  updatePagedGateControl();
  const target = wsClient.getRuntimeTarget();
  if (!target?.workspaceId || !target?.sessionId) return false;
  if (pageHistory.entries.length > 0) {
    await resyncPagedHistoryTail();
  } else {
    await loadPagedHistory(target, mirrorActiveSessionFile, {
      preserveSession: true,
      retry: 0,
    });
  }
  return true;
}

function maybeAutoLoadPagedOlder() {
  if (
    pageHistoryActiveForForeground() &&
    pageHistory.hasMore === true &&
    !pageHistory.loading &&
    !pageHistory.loadAllActive &&
    !pageHistory.stalled &&
    messagesElement.scrollHeight > 0 &&
    messagesElement.scrollHeight <= messagesElement.clientHeight
  ) {
    void loadPagedOlderPage();
  }
}

function renderPagedHistory({
  autoOlder = true,
  flushNotifies = true,
  preserveScrollTarget = false,
} = {}) {
  ensurePagedNewerScrollListener();
  clearPagedHistoryAnchorWait();
  compactCoordinator.reset();
  clearConversationRenderers();
  lastInputTokens = 0;
  resetHeaderStatusBar();
  renderSessionHistory(pageHistory.entries, {
    searchQuery: sidebar.searchQuery,
    paged: pageHistoryGateContext(),
    preserveScrollTarget,
  });
  maybeOpenAdoptedLiveTurn();
  updateTokenUsage();
  void hydrateHeaderSessionStats();
  if (autoOlder) maybeAutoLoadPagedOlder();
  if (flushNotifies) flushDeferredExtensionNotifies();
}

/** A live checkpoint/anchor arrived while another page request was in
 * flight: consume the deferred resync once that request settles. */
function clearPagedResyncNeed() {
  pagedImmediateResyncPending = false;
  pageHistory.clearResyncNeed();
}

function consumePendingPagedResync() {
  if (!pageHistoryActiveForForeground() || !pageHistory.needsDiskResync) return;
  if (pageHistory.atLatest === false) {
    clearPagedResyncNeed();
    return;
  }
  if (pageHistory.loading || pageHistory.status === "in_progress") return;
  if (agentRunActive && !pagedImmediateResyncPending) return;
  pagedImmediateResyncPending = false;
  if (pageHistory.entries.length > 0) {
    void resyncPagedHistoryTail();
    return;
  }
  clearPagedResyncNeed();
  const target = wsClient.getRuntimeTarget();
  if (target) void loadPagedHistory(target, mirrorActiveSessionFile, { preserveSession: true });
}

async function loadPagedHistory(
  target,
  sessionFile = null,
  { preserveSession = false, retry = 0 } = {},
) {
  if (
    !isPagedHistoryTarget(target, sessionFile ?? mirrorActiveSessionFile) ||
    !target?.workspaceId ||
    !target?.sessionId
  ) {
    return;
  }
  if (preserveSession && pageHistoryActive && pageHistory.loading) return;
  const loadToken = ++pageHistoryLoadToken;
  clearPagedHistoryAnchorWait();
  const searchLocate = takePendingSearchLocate(sessionFile);
  if (!preserveSession || !pageHistoryActive) {
    clearNavigationIndex();
    cancelPagedLocate();
    agentRunActive = false;
    pagedImmediateResyncPending = false;
    // A different session owns the transcript from here: drop the previous
    // session's rendered nodes at adoption so a late snapshot cannot wipe the
    // new pages and no old-session content is attributed to the new tab.
    compactCoordinator.reset();
    clearConversationRenderers();
    lastInputTokens = 0;
    resetHeaderStatusBar();
    pageHistory.startSession({
      workspaceId: target.workspaceId,
      sessionId: target.sessionId,
      sessionFile: sessionFile || mirrorActiveSessionFile || null,
      runtimeInstanceId: target.instanceId ?? wsClient.getRuntimeTarget()?.instanceId ?? null,
      // Unknown until the host's page/anchor reports it: carrying the previous
      // tab's generation here rejects the new session's first page as
      // branch_changed.
      branchGeneration: null,
    });
  }
  pageHistoryActive = true;
  const request = pageHistory.buildRequest("initial");
  if (!request) return;
  const result = await performPagedRequest(request);
  if (loadToken !== pageHistoryLoadToken) return;
  const searchLocateCurrent =
    searchLocate && searchLocate.token === pendingSearchLocateSeq && !pendingSearchLocate;
  if (result?.accepted && (result.status === "complete" || result.status === "in_progress")) {
    void refreshPagedNavigation();
    if (!searchLocateCurrent) {
      renderPagedHistory();
      consumePendingPagedResync();
      return;
    }
    const alreadyLoaded = pageHistory.entries.some((entry) => entry?.id === searchLocate.entryId);
    renderPagedHistory({
      autoOlder: alreadyLoaded,
      flushNotifies: alreadyLoaded,
      preserveScrollTarget: true,
    });
    consumePendingPagedResync();
    if (alreadyLoaded) {
      void locateSearchHitEntry(searchLocate.entryId, searchLocate.token);
    } else {
      await locateSearchHitEntry(searchLocate.entryId, searchLocate.token);
      if (pageHistoryActive) maybeAutoLoadPagedOlder();
    }
    flushDeferredExtensionNotifies();
  } else if (result?.reason === "error" && result?.error?.code === "leaf_unknown") {
    // The runtime has not published its authoritative leaf yet: wait for the
    // session_leaf event instead of painting a failure (or a welcome page).
    // A pending search locate survives the wait and runs after the retry.
    if (searchLocateCurrent) pendingSearchLocate = searchLocate;
    if (pageHistory.needsDiskResync && pageHistory.entries.length === 0) {
      clearPagedResyncNeed();
      await loadPagedHistory(target, mirrorActiveSessionFile || sessionFile, {
        preserveSession: true,
      });
      return;
    }
    if (pageHistory.entries.length === 0) {
      pagedHistoryWaitingLeaf = true;
      showPagedHistoryLoading();
      schedulePagedHistoryAnchorTimeout(loadToken);
    }
    flushDeferredExtensionNotifies();
    return;
  } else if (result?.reason === "error" && searchLocateCurrent) {
    clearConversationRenderers();
    messageRenderer.renderError(t("infoPanel.historyLoadFailed"));
    flushDeferredExtensionNotifies();
  } else if (result?.reason === "error" && pageHistory.entries.length === 0) {
    // A paging error is explicit, never a welcome page: the session has
    // history, the read failed. A later leaf anchor retries automatically.
    clearConversationRenderers();
    messageRenderer.renderError(t("infoPanel.historyLoadFailed"));
    flushDeferredExtensionNotifies();
  } else if (
    isPagedCursorInvalidated(result) &&
    pageHistoryActive &&
    retry < 1 &&
    pageHistory.dropInvalidatedCursor()
  ) {
    // The consumed cursor died with a file rewrite: one fresh initial page.
    const nextTarget = wsClient.getRuntimeTarget();
    if (nextTarget) {
      await loadPagedHistory(nextTarget, mirrorActiveSessionFile, {
        preserveSession: true,
        retry: retry + 1,
      });
    }
  } else if (result?.reason === "branch_changed" && pageHistoryActive && retry < 1) {
    // acceptPage forgot the stale generation; re-request once so the host's
    // authoritative branch generation is adopted.
    const nextTarget = wsClient.getRuntimeTarget();
    if (nextTarget) {
      await loadPagedHistory(nextTarget, mirrorActiveSessionFile, {
        preserveSession: true,
        retry: retry + 1,
      });
    }
  } else if (result?.reason === "stale" && pageHistoryActive && !pageHistory.loading && retry < 1) {
    // The foreground identity moved while the request was in flight and no
    // newer load replaced this one: retry once against the settled identity.
    const nextTarget = wsClient.getRuntimeTarget();
    if (nextTarget) {
      await loadPagedHistory(nextTarget, mirrorActiveSessionFile, {
        preserveSession: true,
        retry: retry + 1,
      });
    }
  }
}

function ensurePagedGateControl(gateState) {
  let control = messagesElement.querySelector(".history-gate");
  if (control) return control;
  const paged = pageHistoryGateContext();
  control = document.createElement("div");
  control.className = "history-gate";
  const olderBtn = document.createElement("button");
  olderBtn.type = "button";
  olderBtn.className = "history-gate-btn";
  olderBtn.textContent = t(gateState.labelKey);
  olderBtn.disabled = gateState.disabled;
  olderBtn.addEventListener("click", () => paged.onOlder());
  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = "history-gate-all";
  allBtn.textContent = t("messages.loadAllHistory");
  allBtn.disabled = gateState.disabled;
  allBtn.addEventListener("click", () => paged.onAll());
  control.append(olderBtn, allBtn);
  messagesElement.insertBefore(control, messagesElement.firstChild);
  if (historyGate) historyGate.control = control;
  observeGateAutoReveal(
    messagesElement,
    () => {
      if (pageHistory.loading || pageHistory.hasMore !== true) return 0;
      paged.onOlder();
      return 1;
    },
    { isProgrammaticScroll: () => messagesScrollOwner.lastScrollWasProgrammatic() },
  );
  return control;
}

function updatePagedOmittedNotice() {
  let notice = messagesElement.querySelector(".history-omitted-notice");
  if (!pageHistory.omitted) {
    notice?.remove();
  } else if (!notice) {
    notice = document.createElement("p");
    notice.className = "history-omitted-notice";
    notice.setAttribute("role", "status");
    notice.textContent = t("messages.historyContentOmitted");
    const gate = messagesElement.querySelector(".history-gate");
    messagesElement.insertBefore(notice, gate?.nextSibling ?? messagesElement.firstChild);
  }
}

function updatePagedGateControl() {
  updatePagedOmittedNotice();
  const gateState = describeHistoryGate({
    status: pageHistory.status,
    hasMore: pageHistory.hasMore === true,
    loading: pageHistory.loading,
  });
  const control = messagesElement.querySelector(".history-gate");
  if (!gateState.visible) {
    control?.remove();
    disconnectGateAutoReveal();
    if (historyGate) historyGate.control = null;
    return;
  }
  const mounted = ensurePagedGateControl(gateState);
  const olderBtn = mounted.querySelector(".history-gate-btn");
  if (olderBtn) {
    olderBtn.textContent = t(gateState.labelKey);
    olderBtn.disabled = gateState.disabled;
  }
  const allBtn = mounted.querySelector(".history-gate-all");
  if (allBtn) allBtn.disabled = gateState.disabled;
}

function prependPagedEntries(entries, { autoOlder = true } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    updatePagedGateControl();
    flushDeferredExtensionNotifies();
    return;
  }
  const control = messagesElement.querySelector(".history-gate");
  const anchorEl =
    messagesElement.querySelector("[data-turn-id]") ||
    (control ? control.nextElementSibling : null);
  const anchorTop = anchorEl?.getBoundingClientRect?.().top;
  const fragment = document.createDocumentFragment();
  renderSessionHistory(entries, {
    incrementalOlder: true,
    targetRoot: fragment,
    paged: pageHistoryGateContext(),
  });
  const insertBefore = control ? control.nextSibling : messagesElement.firstChild;
  messagesElement.insertBefore(fragment, insertBefore);
  updatePagedGateControl();
  if (anchorEl?.isConnected && Number.isFinite(anchorTop)) {
    const desired = messagesElement.scrollTop + (anchorEl.getBoundingClientRect().top - anchorTop);
    const maxTop = Math.max(0, messagesElement.scrollHeight - messagesElement.clientHeight);
    messagesScrollOwner.noteProgrammatic(Math.min(Math.max(0, desired), maxTop));
    messagesElement.scrollTop = desired;
  } else {
    messagesScrollOwner.noteProgrammatic(messagesElement.scrollTop);
  }
  if (searchQueryActive()) messageRenderer.highlightSearchQuery(sidebar.searchQuery);
  if (
    autoOlder &&
    pageHistoryActiveForForeground() &&
    pageHistory.hasMore === true &&
    !pageHistory.loading &&
    !pageHistory.loadAllActive &&
    !pageHistory.stalled &&
    messagesElement.scrollHeight > 0 &&
    messagesElement.scrollHeight <= messagesElement.clientHeight
  ) {
    void loadPagedOlderPage();
  }
  flushDeferredExtensionNotifies();
}

function searchQueryActive() {
  return Boolean(sidebar.searchQuery);
}

async function loadPagedOlderPage() {
  if (!pageHistoryActiveForForeground() || pageHistory.loading) return;
  let request = null;
  if (pageHistory.status === "in_progress") {
    request = pageHistory.buildRetryRequest();
  } else if (pageHistory.hasMore === true && pageHistory.before && !pageHistory.stalled) {
    request = pageHistory.buildRequest("older");
  }
  if (!request) return;
  updatePagedGateControl();
  if (request.mode === "locate") {
    await executePagedLocate(request);
    return;
  }
  const result = await performPagedRequest(request);
  if (!pageHistoryActive) return;
  if (result?.accepted && result.status === "complete") {
    applyPagedResult(result);
  } else if (isPagedCursorInvalidated(result)) {
    await recoverInvalidatedPagedCursor();
  } else if (result?.reason === "error") {
    // Explicit failure: keep the rendered page and leave the gate's manual
    // buttons usable; never auto-retry from the short-viewport path.
    updatePagedGateControl();
  } else {
    updatePagedGateControl();
  }
  consumePendingPagedResync();
  flushDeferredExtensionNotifies();
}

function appendPagedNewerEntries(entries, { reachedLatest = false } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    updatePagedGateControl();
    flushDeferredExtensionNotifies();
    return;
  }
  const wasAtBottom =
    messagesElement.scrollHeight - messagesElement.scrollTop - messagesElement.clientHeight <= 2;
  const previousTop = messagesElement.scrollTop;
  const fragment = document.createDocumentFragment();
  renderSessionHistory(entries, {
    incrementalNewer: true,
    incrementalTail: reachedLatest,
    targetRoot: fragment,
    paged: pageHistoryGateContext(),
  });
  messagesElement.appendChild(fragment);
  updatePagedGateControl();
  const maxTop = Math.max(0, messagesElement.scrollHeight - messagesElement.clientHeight);
  if (wasAtBottom) {
    messagesScrollOwner.noteProgrammatic(maxTop);
    messagesElement.scrollTop = maxTop;
  } else {
    messagesScrollOwner.noteProgrammatic(previousTop);
    messagesElement.scrollTop = previousTop;
  }
  if (searchQueryActive()) messageRenderer.highlightSearchQuery(sidebar.searchQuery);
  flushDeferredExtensionNotifies();
}

async function loadPagedNewerPage() {
  if (!pageHistoryActiveForForeground() || pageHistory.loading) return;
  let request = null;
  if (pageHistory.status === "in_progress") {
    if (pageHistory.retryMode !== "newer") return;
    request = pageHistory.buildRetryRequest();
  } else if (pageHistory.hasNewer === true && pageHistory.after && !pageHistory.stalled) {
    request = pageHistory.buildRequest("newer");
  }
  if (!request) return;
  updatePagedGateControl();
  const result = await performPagedRequest(request);
  if (!pageHistoryActive) return;
  if (result?.accepted && result.status === "complete") {
    if (result.replaced) renderPagedHistory();
    else
      appendPagedNewerEntries(result.addedEntries, {
        reachedLatest: result.reachedLatest === true,
      });
  } else if (isPagedCursorInvalidated(result)) {
    await recoverInvalidatedPagedCursor();
  } else if (result?.reason === "error") {
    updatePagedGateControl();
  } else {
    updatePagedGateControl();
  }
  consumePendingPagedResync();
  flushDeferredExtensionNotifies();
}

async function loadPagedAllPages() {
  if (!pageHistoryActiveForForeground() || pageHistory.loading) return;
  const loadToken = pageHistoryLoadToken;
  const token = pageHistory.beginLoadAll();
  if (!token) return;
  const step = async () => {
    if (!pageHistory.loadAllTokenValid(token)) return;
    const next = pageHistory.nextLoadAllRequest(token);
    if (next.done || !next.request) {
      consumePendingPagedResync();
      return;
    }
    updatePagedGateControl();
    const locating = next.request.mode === "locate";
    const result = locating
      ? await executePagedLocate(next.request)
      : await performPagedRequest(next.request);
    if (loadToken !== pageHistoryLoadToken) return;
    if (result?.accepted && result.status === "complete") {
      // An accepted older page has consumed its cursor. Keep the DOM in
      // sync with that page even if cancellation stopped the Load All loop.
      if (!locating) applyPagedResult(result, { autoOlder: false });
      if (!pageHistory.loadAllTokenValid(token)) return;
      if (result.emptyProgress || pageHistory.hasMore !== true) {
        pageHistory.cancelLoadAll();
        consumePendingPagedResync();
        return;
      }
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      await step();
      return;
    }
    if (!pageHistory.loadAllTokenValid(token)) {
      updatePagedGateControl();
      return;
    }
    if (result?.accepted && result.status === "in_progress") {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await step();
      return;
    }
    pageHistory.cancelLoadAll();
    if (isPagedCursorInvalidated(result)) {
      await recoverInvalidatedPagedCursor();
      return;
    }
    updatePagedGateControl();
  };
  await step();
  consumePendingPagedResync();
  flushDeferredExtensionNotifies();
}

function handlePagedLeafEvent(event) {
  if (!pageHistoryActiveForForeground()) return;
  const previous = pageHistory.identity;
  const applied = pageHistory.applyLiveEvent(event);
  if (
    event.reason === "session_tree" ||
    (previous !== pageHistory.identity &&
      (!sameLocalPath(previous.sessionFile, pageHistory.identity.sessionFile) ||
        previous.branchGeneration !== null))
  ) {
    clearNavigationIndex();
  }
  if (applied.resync) void refreshPagedNavigation();
  if (pagedLocateIntent && !pagedLocateIdentityCurrent(pagedLocateIntent)) cancelPagedLocate();
  if (
    (event.reason === "session_tree" || applied.anchorArrived) &&
    infoPanel &&
    !infoPanelEl?.classList.contains("hidden")
  ) {
    void refreshInfoTree();
  }
  if (applied.resync) {
    // First usable leaf and branch/file resets reconcile immediately even
    // mid-run; ordinary persistence checkpoints wait for settle.
    if (
      applied.anchorArrived ||
      event.reason === "session_tree" ||
      event.type === "event_sequence_gap" ||
      event.type === "protocol_error" ||
      previous !== pageHistory.identity
    ) {
      pagedImmediateResyncPending = true;
    }
    consumePendingPagedResync();
  }
}

async function resyncPagedHistoryForBranch() {
  if (!pageHistoryActiveForForeground()) return;
  cancelPagedLocate();
  if (pageHistory.loading) return;
  pageHistory.discardContinuation();
  const target = wsClient.getRuntimeTarget();
  if (!target?.workspaceId || !target?.sessionId) return;
  clearPagedHistoryAnchorWait();
  clearPagedResyncNeed();
  const request = pageHistory.buildRequest("initial");
  if (!request) return;
  const loadToken = ++pageHistoryLoadToken;
  const result = await performPagedRequest(request);
  if (loadToken !== pageHistoryLoadToken) return;
  if (result?.accepted && (result.status === "complete" || result.status === "in_progress")) {
    renderPagedHistory();
    consumePendingPagedResync();
  }
  flushDeferredExtensionNotifies();
}
function findPagedEntryAnchor(entryId) {
  const index = pageHistory.entries.findIndex((entry) => entry?.id === entryId);
  if (index < 0) return null;
  const exact = findTranscriptEntryAnchor(entryId);
  if (exact) return exact;
  const turn = pageHistory.turns.find(
    (candidate) => index >= candidate.start && index < candidate.end,
  );
  if (!turn) return null;
  const turnId = turn.userEntryId ?? pageHistory.entries[turn.start]?.id;
  return (
    [...messagesElement.querySelectorAll("[data-turn-id]")].find(
      (element) => element.dataset.turnId === turnId,
    ) ?? null
  );
}

function scrollToPagedEntry(entryId) {
  const target = findPagedEntryAnchor(entryId);
  if (!target) return null;
  scrollElementToVisibleTop({
    container: messagesContainer,
    headerEl,
    scrollOwner: messagesScrollOwner,
    element: target,
    smooth: true,
  });
  return target;
}

function locateSearchHitEntry(entryId, searchToken = null) {
  return locatePagedEntry(entryId, { searchToken });
}

/**
 * A search hit whose session is already the healthy foreground target skips
 * re-adoption but still has to consume its entryId through the existing locate
 * path (load the paged window first if the page is not active yet).
 */
function locateSearchHitOnCurrentSession({ target, sessionFile, entryId } = {}) {
  if (!entryId || !target?.workspaceId || !target?.sessionId) return;
  rememberSearchLocate(sessionFile, entryId);
  if (!pendingSearchLocate) return;
  if (pageHistoryActiveForForeground()) {
    const pending = takePendingSearchLocate(sessionFile);
    if (pending) void locateSearchHitEntry(entryId, pending.token);
    return;
  }
  if (historyModeForTarget(target, sessionFile) === "paged") {
    void loadPagedHistory(target, sessionFile);
    return;
  }
  // A legacy session has no entry-level locate path: do not leave a stale
  // pending locate behind for the next route.
  clearPendingSearchLocate();
}

function locatePagedEntry(entryId, { searchToken = null, scroll = true } = {}) {
  if (!pageHistoryActiveForForeground()) return Promise.resolve(null);
  if (typeof entryId !== "string" || !entryId) return Promise.resolve(null);
  if (searchToken != null && searchToken !== pendingSearchLocateSeq) return Promise.resolve(null);
  cancelPagedLocate();
  if (pageHistory.entries.some((entry) => entry?.id === entryId)) {
    updatePagedGateControl();
    return Promise.resolve(scroll ? scrollToPagedEntry(entryId) : findPagedEntryAnchor(entryId));
  }
  const identity = { ...pageHistory.identity };
  return new Promise((resolve) => {
    pagedLocateIntent = { entryId, searchToken, scroll, identity, resolve, started: false };
    void drainQueuedPagedLocate();
  });
}

function applyPagedResult(result, options) {
  if (result.replaced) renderPagedHistory(options);
  else if (result.resync) applyPagedTailResync(result.tailEntries);
  else prependPagedEntries(result.addedEntries, options);
}

function applyPagedTailResync(tailEntries) {
  const tailIds = new Set(tailEntries.map((entry) => entry?.id).filter(Boolean));
  const sections = [...messagesElement.querySelectorAll("[data-turn-id]")];
  const firstOverlap = sections.findIndex((section) => tailIds.has(section.dataset.turnId));
  if (firstOverlap < 0) {
    renderPagedHistory();
    return;
  }
  // The reader's position must survive the swap: a bottom-following reader
  // lands on the replaced tail's bottom; a mid-history reader keeps their
  // offset. Removals alone would let the browser clamp mid-surgery.
  const wasAtBottom =
    messagesElement.scrollHeight - messagesElement.scrollTop - messagesElement.clientHeight <= 2;
  const previousTop = messagesElement.scrollTop;
  // A resync landing while the run is still live must not detach activeTurn:
  // close it (re-hosting blockers) and re-adopt after the tail.
  if (activeTurn) closeLiveTurn();
  for (const section of sections.slice(firstOverlap)) {
    const id = section.dataset.turnId;
    if (id) {
      turnRegistry.delete(id);
      turnAnchors.delete(id);
    }
    toolCardRenderer.forgetCardsIn(section);
    section.remove();
  }
  for (const id of tailIds) {
    turnRegistry.delete(id);
    turnAnchors.delete(id);
  }
  const fragment = document.createDocumentFragment();
  renderSessionHistory(tailEntries, {
    incrementalOlder: true,
    incrementalTail: true,
    targetRoot: fragment,
    paged: pageHistoryGateContext(),
  });
  messagesElement.appendChild(fragment);
  maybeOpenAdoptedLiveTurn();
  updatePagedGateControl();
  // Deferred notifies (subagent widgets, mirrors) must land BEFORE the
  // viewport is measured: their content is part of the tail the reader
  // returns to, and measuring first strands them above it.
  flushDeferredExtensionNotifies();
  const maxTop = Math.max(0, messagesElement.scrollHeight - messagesElement.clientHeight);
  if (wasAtBottom) {
    const landOnBottom = () => {
      const bottom = Math.max(0, messagesElement.scrollHeight - messagesElement.clientHeight);
      messagesScrollOwner.noteProgrammatic(bottom);
      messagesElement.scrollTop = bottom;
    };
    landOnBottom();
    // Late-landing content (async highlights, follow-up notify flushes) keeps
    // growing the tail for a few frames; bounded settle passes keep a
    // following reader on the bottom, mirroring the history anchor.
    setTimeout(() => requestAnimationFrame(landOnBottom), 80);
    setTimeout(() => requestAnimationFrame(landOnBottom), 160);
  } else if (messagesElement.scrollTop !== previousTop) {
    const restoredTop = Math.min(previousTop, maxTop);
    messagesScrollOwner.noteProgrammatic(restoredTop);
    messagesElement.scrollTop = restoredTop;
  }
}

async function resyncPagedHistoryTail() {
  if (!pageHistoryActiveForForeground() || pageHistory.status === "in_progress") return;
  const request = pageHistory.buildTailResyncRequest();
  if (!request) return;
  clearPagedHistoryAnchorWait();
  clearPagedResyncNeed();
  const result = await performPagedRequest(request);
  if (!pageHistoryActiveForForeground()) return;
  if (result?.accepted && result.status === "complete") {
    applyPagedResult(result);
  } else if (result?.accepted && result.status === "in_progress") {
    updatePagedGateControl();
  } else if (isPagedCursorInvalidated(result)) {
    // The recovery resync itself hit an invalidated cursor: clear it and stop.
    pageHistory.dropInvalidatedCursor();
    updatePagedGateControl();
  }
  consumePendingPagedResync();
  flushDeferredExtensionNotifies();
}

async function returnToPagedLatest() {
  if (!pageHistoryActiveForForeground()) return false;
  cancelPagedLocate();
  updatePagedGateControl();
  if (pageHistory.atLatest !== false || pageHistory.loading) return false;
  pageHistory.discardContinuation();
  const request = pageHistory.buildRequest("initial");
  if (!request) return false;
  clearPagedResyncNeed();
  updatePagedGateControl();
  const result = await performPagedRequest(request);
  if (!pageHistoryActiveForForeground()) return false;
  if (result?.accepted && result.status === "complete") {
    renderPagedHistory();
    messagesScrollOwner.followBottom();
    scrollBottomBtn?.classList.add("hidden");
    scrollBottomBadge?.classList.add("hidden");
    consumePendingPagedResync();
    flushDeferredExtensionNotifies();
    return true;
  }
  if (isPagedCursorInvalidated(result)) {
    await recoverInvalidatedPagedCursor();
    return false;
  }
  updatePagedGateControl();
  flushDeferredExtensionNotifies();
  return false;
}

globalThis.__picotPagedHistory = {
  state: pageHistory,
  load: (target, sessionFile = null) => {
    rememberHistoryMode(target, "paged");
    return loadPagedHistory(target, sessionFile);
  },
  setMode: (mode, target = wsClient.getRuntimeTarget()) => rememberHistoryMode(target, mode),
  older: () => loadPagedOlderPage(),
  newer: () => loadPagedNewerPage(),
  all: () => loadPagedAllPages(),
  returnToLatest: () => returnToPagedLatest(),
  leaf: (event) => handlePagedLeafEvent(event),
  render: () => renderPagedHistory(),
  locate: (entryId) => locatePagedEntry(entryId),
  active: () => pageHistoryActive,
};

function legacyDiskHistoryKey(identity, sessionFile) {
  const file = localPathKey(sessionFile);
  return `${identity.seq}\u0000${identity.workspaceId}\u0000${identity.sessionId}\u0000${identity.instanceId}\u0000${file}`;
}

/** Start one legacy disk hydration per foreground identity/file (cold boot
 * learns its legacy mode from the snapshot; adoption starts it directly). */
function maybeFetchLegacyDiskHistory(target, sessionFile = null) {
  if (!target?.workspaceId || !target?.sessionId) return;
  const identity = captureForegroundIdentity();
  if (sessionFile) identity.sessionFile = sessionFile;
  const modeFile = identity.sessionFile || null;
  if (isPagedHistoryTarget(target, modeFile) || isLiveNavStaleDiskActiveFor(identity)) return;
  const key = legacyDiskHistoryKey(identity, modeFile);
  if (diskHistory?.key === key) return;
  if (diskHistoryLoad?.key === key) return diskHistoryLoad.promise;
  const navSeq = treeNavSeq;
  const promise = fetchDiskHistory(target, sessionFile, identity, navSeq).finally(() => {
    if (diskHistoryLoad === load) diskHistoryLoad = null;
  });
  const load = { key, promise };
  diskHistoryLoad = load;
  return promise;
}

/** Map the data plane's disk messages (entryId-bearing) to session-file
 * entry shape for renderSessionHistory. */
function diskHistoryEntries(messages) {
  return messages.map((message) => ({
    id: typeof message?.entryId === "string" ? message.entryId : null,
    parentId: null,
    type: "message",
    message,
  }));
}

/** renderSessionHistory appends; the CALLER owns clearing. Every standalone
 * transcript re-render funnels through this so the pre-render reset sequence
 * is written exactly once — a path that skips it duplicates the previous
 * render's tail at the top of the transcript. */
function renderTranscriptEntries(entries, { leafId = null } = {}) {
  compactCoordinator.reset();
  clearConversationRenderers();
  lastInputTokens = 0;
  resetHeaderStatusBar();
  renderSessionHistory(entries, { searchQuery: sidebar.searchQuery, leafId });
  maybeOpenAdoptedLiveTurn();
  // Navigating back into a stopped session must repaint its truth.
  sessionStoppedBanner.sync(activeUiSessionFile);
}

/** Upstream switch hydration: read the session file in parallel with the
 * runtime (the file read does not wait for Pi to start), render it when it
 * lands, and keep it as the per-session source the snapshot render chooses
 * against. Best-effort: a session whose file does not exist yet (brand-new
 * chat) keeps the snapshot as the only source. */
async function fetchDiskHistory(target, sessionFile, identity, navSeq) {
  // F1: freeze the foreground identity BEFORE the read. The reply is
  // verified against it before anything is cached or painted — a disk
  // reply for a session the user has since left (even A->B->A, where ids
  // match again) must not overwrite the cache or the transcript.
  const modeFile = sessionFile || identity.sessionFile || mirrorActiveSessionFile || null;
  try {
    // Pass the sidebar's scanned JSONL path when known so the host skips its
    // bucket rescan; the host re-validates it and falls back to its own id
    // lookup, so a stale hint cannot fail the read.
    const data = await transport.readSessionMessages(target, sessionFile);
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    if (
      !isForegroundIdentityCurrent(identity) ||
      navSeq !== treeNavSeq ||
      isLiveNavStaleDiskActiveFor(identity)
    ) {
      sessionDebug.diskFetch = {
        status: "stale-skipped",
        messages: messages.length,
        session: target.sessionId,
        at: Date.now(),
      };
      return;
    }
    // Another truncation source upgraded this session while the legacy read
    // was in flight: the paged window owns the transcript now.
    if (isPagedHistoryTarget(target, modeFile)) return;
    if (data?.truncated) {
      if (historyPagingCapable()) {
        const upgraded = upgradeLegacySessionToPaged(target, {
          sessionFile: modeFile,
          persistentSessionId: mirrorActivePiSessionId,
          identity,
        });
        sessionDebug.diskFetch = {
          status: upgraded ? "truncated-upgraded" : "truncated-paged",
          messages: messages.length,
          session: target.sessionId,
          at: Date.now(),
        };
        return;
      }
      // Old hosts without historyPaging keep the original truncated-cache
      // behavior: the snapshot stays the source of truth.
    }
    if (messages.length === 0) {
      sessionDebug.diskFetch = {
        status: "empty",
        messages: 0,
        session: target.sessionId,
        at: Date.now(),
      };
      return;
    }
    // A truncated read carries only the newest turns (the host bounds the
    // reply to stay inside the transport frame ceiling). Painting that as
    // the whole session would silently hide the earlier history, so the
    // snapshot stays the source of truth for such sessions.
    const keyFile = identity.sessionFile || mirrorActiveSessionFile;
    diskHistory = {
      key: legacyDiskHistoryKey(identity, keyFile),
      fileUnknown: !keyFile,
      messages,
      truncated: Boolean(data?.truncated),
    };
    // A truncated read holds only the newest turns: painting it now would
    // replace a complete transcript with a mid-conversation tail. The
    // snapshot renders the session properly; the truncated tail is kept for
    // the arbitration above (used only when the snapshot has nothing).
    if (data?.truncated) {
      sessionDebug.diskFetch = {
        status: "truncated",
        messages: messages.length,
        session: target.sessionId,
        at: Date.now(),
      };
      return;
    }
    renderTranscriptEntries(diskHistoryEntries(messages));
    // A stopped session's transcript is restored from disk: the read state of
    // the session is decided by activation (spec §2.2.5), not by this render.
  } catch (error) {
    // Best-effort: brand-new sessions have no file; the snapshot serves.
    sessionDebug.diskFetch = {
      status: `failed: ${error?.message || error}`,
      session: target?.sessionId,
      at: Date.now(),
    };
    console.warn("[SESSION-LOAD] disk history failed:", error);
  }
}

// Mark sessions in the sidebar with a green dot only when actively streaming
function updateMirrorLiveIndicator() {
  document.querySelectorAll(".session-item").forEach((el) => {
    el.classList.toggle("mirror-live", sidebar.isStreaming(el.dataset.filePath));
  });
}

// Enable/disable input based on whether we're viewing the live session
function updateMirrorInputState() {
  if (!isMirrorMode) return;

  const inputArea = document.querySelector(".input-area");
  if (viewingActiveSession) {
    messageInput.disabled = sessionLaunchBusy;
    messageInput.placeholder = sessionLaunchBusy
      ? t("status.startingNewSession")
      : t("input.messagePlaceholder");
    inputArea?.classList.remove("mirror-readonly");
  } else {
    messageInput.disabled = true;
    messageInput.placeholder = t("input.mirrorReadOnly");
    inputArea?.classList.add("mirror-readonly");
  }
}

// ═══════════════════════════════════════
// Session history rendering
// ═══════════════════════════════════════

/** True when an assistant message has at least one text block worth showing. */
// assistantHasText / splitFinalAssistantBlocks moved to ui/turn-model.js so
// the live segment classifier and history rendering share one implementation.

/**
 * Render an assistant message's tool-call blocks as history cards. With a
 * targetContainer they land inside the turn's "Process details" group body
 * instead of the main messages flow. Returns the number of cards created.
 */
function historyTurnWrites(messages, start, end, toolResults, workspaceRoot) {
  // Mirror the live path: successful write-tool paths for the turn, in
  // first-write order, deduplicated. A line-based multi-file edit reports its
  // files on the tool result instead of its args, and a successful subagent
  // fan-out reports its files in the structured acceptance receipt, so all
  // three share one extractor per source. Paths are raw (often
  // workspace-relative); chips route through openPath which resolves them the
  // same way the live onWriteApplied path does.
  const writes = [];
  const seen = new Set();
  for (let i = start; i < end; i++) {
    const msg = messages[i];
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type !== "toolCall") continue;
      const result = toolResults.get(block.id);
      let paths;
      if (isSubagentTool(block.name)) {
        paths = subagentChangedFiles(result, block.arguments?.cwd, workspaceRoot);
      } else if (isWriteTool(block.name)) {
        paths = writePathsFromToolCall(block.arguments ?? {}, result);
      } else {
        continue;
      }
      for (const path of paths) {
        if (seen.has(path)) continue;
        seen.add(path);
        writes.push({ filePath: path });
      }
    }
  }
  return writes;
}

/** History rail rows: thinking renders as its own .thinking-block directly on
 *  the rail, the same DOM shape the live stream mounts — never nested in a
 *  demoted .message wrapper. */
function renderHistoryThinkingBlocks(blocks, targetContainer, keyPrefix) {
  let count = 0;
  for (const [index, block] of blocks.entries()) {
    if (block?.type !== "thinking") continue;
    messageRenderer.renderHistoryThinkingInto(
      targetContainer,
      block.thinking ?? "",
      `${keyPrefix}-${index}`,
    );
    count += 1;
  }
  return count;
}

function renderHistoryToolCallBlocks(blocks, toolResults, targetContainer, mediaHost = null) {
  let count = 0;
  for (const block of blocks) {
    if (block?.type !== "toolCall") continue;
    count += 1;
    const card = toolCardRenderer.createHistoryCard(
      { toolCallId: block.id, toolName: block.name, args: block.arguments ?? {} },
      targetContainer,
      mediaHost ? { mediaHost } : undefined,
    );
    const result = toolResults.get(block.id);
    if (result) toolCardRenderer.addHistoryResult(block.id, result, result.isError);
    void card;
  }
  return count;
}

// ── History fold gate (spec P2) ─────────────────────────────────────────────
// Only the newest HISTORY_FULL_MOUNT_TURNS settled turns mount; older turns
// sit behind one centred batch control. Revealing mounts incrementally before
// the control, preserving the viewport anchor; a search render mounts
// everything; the gate re-applies on the next plain render.
const HISTORY_GATE_BATCH_TURNS = 10; // load-all chunk size per frame

let historyGate = null;

function historyGateKey() {
  return activeUiSessionFile ?? mirrorActiveSessionFile ?? "transient";
}

/**
 * F7 gate teardown: runs BEFORE the chat is cleared or replaced by the
 * Welcome surface, while the old control is still the owner — drop the
 * auto-reveal listener and cancel any in-flight load-all chain, so a
 * queued scroll/rAF can neither throw against a detached control nor
 * insert stale turns into the next render. The revealed count lives on
 * the gate record and survives a same-session teardown; a session switch
 * replaces the record outright.
 */
function teardownHistoryGate() {
  disconnectGateAutoReveal();
  if (historyGate) historyGate.loadToken += 1;
}

function buildHistoryGateControl({ remaining, onOlder, onAll }) {
  const control = document.createElement("div");
  control.className = "history-gate";
  const older = document.createElement("button");
  older.type = "button";
  older.className = "history-gate-btn";
  older.textContent = `${t("messages.loadOlderHistory")} (${remaining})`;
  older.addEventListener("click", onOlder);
  const all = document.createElement("button");
  all.type = "button";
  all.className = "history-gate-all";
  all.textContent = t("messages.loadAllHistory");
  all.addEventListener("click", onAll);
  control.append(older, all);
  return control;
}

/**
 * Reveal a rendered turn fragment just below the gate control, leaving the
 * reader's viewport where it was. The control is the transcript's first
 * element and stays there: a reader who scrolled up to the newly mounted
 * history finds the control (and its remaining count) directly above,
 * instead of buried under the turns it just revealed.
 *
 * The first already-mounted turn below the control is the anchor: measure
 * its viewport top before the insert, then — after the insert AND the gate
 * update (which may remove the emptied control) — add only the displacement
 * still remaining. Native scroll anchoring (Chromium) may already have
 * compensated the insert, so measuring the anchor instead of the inserted
 * height avoids compensating twice; covering the gate removal avoids the
 * last-batch drift where the browser does not anchor. The compensation also
 * leaves the reveal room to run again: the reader scrolls up into the
 * threshold instead of sitting pinned at the top. No mounted turn below the
 * control means nothing in view can move.
 */
function revealTurnFragment(fragment, gate = historyGate) {
  // F7: only the gate record this fragment was created for may insert,
  // and only while it is still the current, connected gate.
  const control = gate?.control;
  if (!control?.isConnected || historyGate !== gate) return false;
  const anchor = control.nextElementSibling;
  const anchorTop = anchor?.getBoundingClientRect().top;
  control.parentNode.insertBefore(fragment, control.nextSibling);
  updateHistoryGateControl(gate);
  if (anchor?.isConnected && Number.isFinite(anchorTop)) {
    const desired = messagesElement.scrollTop + (anchor.getBoundingClientRect().top - anchorTop);
    // F8: record the actual clamped landing as programmatic BEFORE the
    // write, so the compensation echo scroll event is stamped by the
    // owner and never counts as a second user scroll-up.
    const maxTop = Math.max(0, messagesElement.scrollHeight - messagesElement.clientHeight);
    messagesScrollOwner.noteProgrammatic(Math.min(Math.max(0, desired), maxTop));
    messagesElement.scrollTop = desired;
  } else {
    // Native anchoring may already have shifted the viewport for this
    // insert; record the current landing so that layout scroll is
    // attributed programmatic too.
    messagesScrollOwner.noteProgrammatic(messagesElement.scrollTop);
  }
  return true;
}

function updateHistoryGateControl(gate = historyGate) {
  if (!gate?.control?.isConnected) return;
  const remaining = gate.turnCount - gate.revealedCount;
  if (remaining <= 0) {
    disconnectGateAutoReveal();
    gate.control.remove();
    return;
  }
  const btn = gate.control.querySelector(".history-gate-btn");
  if (btn) btn.textContent = `${t("messages.loadOlderHistory")} (${remaining})`;
}

function renderSessionHistory(
  entries,
  {
    searchQuery = "",
    leafId = null,
    paged = null,
    preserveScrollTarget = false,
    incrementalOlder = false,
    incrementalTail = false,
    incrementalNewer = false,
    targetRoot = null,
  } = {},
) {
  renderedTranscriptFile = mirrorActiveSessionFile;
  console.log(`[History] Rendering ${entries.length} entries`);
  // P5.1: the rail's turn source is this registry, rebuilt per render. A
  // session switch therefore resets it with the transcript.
  if (!incrementalOlder && !incrementalTail && !incrementalNewer) {
    turnRegistry.clear();
    turnAnchors.clear();
  }
  const existingTurnIds =
    incrementalOlder || incrementalNewer ? new Set(turnRegistry.keys()) : null;
  let userCount = 0,
    assistantCount = 0,
    toolCardCount = 0,
    toolResultCount = 0;

  // Active-branch filter (Info panel design): when Pi reported the active
  // leaf, the main chat renders ONLY the root→leaf ancestor path — sibling
  // branches live in the Info tree, never inline. Without a leafId (session
  // file previews) the previous render-all behavior applies. The ancestor
  // chain walks Pi's own parentId links; nothing is derived client-side.
  if (typeof leafId === "string" && leafId) {
    const byId = new Map();
    for (const entry of entries) {
      if (entry?.id) byId.set(entry.id, entry);
    }
    const activeIds = new Set();
    let cursor = byId.get(leafId);
    while (cursor && !activeIds.has(cursor.id)) {
      activeIds.add(cursor.id);
      cursor = typeof cursor.parentId === "string" ? byId.get(cursor.parentId) : undefined;
    }
    entries = entries.filter((entry) => activeIds.has(entry?.id));
  }

  // Flatten entries to bare messages; pre-index tool results by toolCallId so
  // tool cards can attach their result during rendering regardless of order.
  // Keep each message's Pi entry id alongside for Info-tree scroll anchors.
  const messages = [];
  const messageEntryIds = [];
  const toolResults = new Map();
  for (const entry of entries) {
    if (entry?.type !== "message") continue;
    const msg = entry.message;
    if (!msg) continue;
    messages.push(msg);
    messageEntryIds.push(typeof entry.id === "string" ? entry.id : null);
    if (msg.role === "toolResult") toolResults.set(msg.toolCallId, msg);
  }

  // Split into turns anchored at each user message so each turn's
  // thinking/tool-call noise can be folded into one collapsed group, leaving
  // only the user prompt and the final answer visible (mirrors pi-web).
  // A leading prefix with no user row (Pi sessions open with a system entry
  // the renderer never draws) belongs to no turn: counting it as one gates an
  // empty section on every session.
  const turns = [];
  let turnStart = messages.findIndex((m) => m?.role === "user");
  if (turnStart < 0) turnStart = 0;
  for (let i = turnStart; i < messages.length; i++) {
    if (messages[i].role === "user" && i !== turnStart) {
      turns.push([turnStart, i]);
      turnStart = i;
    }
  }
  turns.push([turnStart, messages.length]);
  // Record (or clear) this session's unanswered ask_user_question so an
  // arriving blocking request can rebuild its card from the log alone. Keyed by
  // the identity dialogs use, and only the newest turn counts: an unanswered
  // call in an older turn is history, not someone waiting on an answer.
  if (!incrementalOlder && (!incrementalNewer || incrementalTail)) {
    const pendingQuestion = findPendingQuestionnaire(
      messages,
      toolResults,
      turns[turns.length - 1][0],
    );
    const historySessionKey = sessionKeyForDialogs();
    if (historySessionKey) {
      if (pendingQuestion) pendingQuestionsBySession.set(historySessionKey, pendingQuestion);
      else pendingQuestionsBySession.delete(historySessionKey);
    }
  }

  const renderUserFromMsg = (msg, entryId = null, host = null) => {
    const content =
      typeof msg.content === "string"
        ? msg.content
        : (msg.content || [])
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n");
    const images = Array.isArray(msg.content)
      ? msg.content
          .filter((b) => b.type === "image")
          .map((b) => ({
            data: b.source?.data || b.data || "",
            mimeType: b.source?.media_type || b.media_type || "image/png",
          }))
      : [];
    if (content || images.length > 0) {
      userCount++;
      const el = messageRenderer.renderUserMessage(
        {
          content: content || "",
          images: images.length > 0 ? images : undefined,
          timestamp: msg.timestamp,
        },
        true,
        host,
      );
      // Pi entry anchor: the Info tree scrolls the chat to these.
      if (el && entryId) el.dataset.entryId = entryId;
      return el ?? null;
    }
    return null;
  };

  // One turn's history render, hostable: the initial pass appends to the
  // messages element; gate reveals render into a fragment inserted before the
  // batch control. Folding only affects mounting — entry ids, the Info tree
  // and file chips render exactly as before (spec P2).
  // P1: each turn renders through the same turn section the live stream uses
  // (spec: "one turn model that both the live stream and history rendering
  // use"), minus the status header — the session log carries no run duration
  // and a live status is not reconstructable. The section is the registry's
  // mounted anchor, so ensureTurnMounted returns a real [data-turn-id]
  // element whose top is the user bubble's top.
  const renderHistoryTurnInto = ([start, end], host) => {
    const anchor = messages[start];
    // The LAST turn is never folded: its thinking, tool calls and pending
    // question are the newest thing the reader came back for, and a run waiting
    // on an answer must be visible the moment the session is on screen. This is
    // unconditional on purpose — a streaming flag, a snapshot or any other cached
    // signal can be momentarily wrong exactly when the model is blocked, and a
    // folded question reads as "still working" when it is actually waiting.
    const newestTurn =
      (!(incrementalOlder || incrementalNewer) || incrementalTail) &&
      start === turns[turns.length - 1]?.[0];
    let bodyStart = start;
    let turnUserEl = null;
    const turnId = messageEntryIds[start] ?? `hist-${start}`;
    const turnSection = createTurnSection({ turnId, withStatus: false });
    host.appendChild(turnSection.element);
    if (anchor?.role === "user") {
      turnUserEl = renderUserFromMsg(anchor, messageEntryIds[start], turnSection.element);
      bodyStart = start + 1;
    }
    // The section is already built as rail → answer, so a bubble rendered into
    // it lands BELOW its own answer. Claim it into the user slot (the same seam
    // the live path uses) so history reads: user → rail → answer.
    if (turnUserEl) turnSection.claimUserElement(turnUserEl);

    // The last assistant message that still has visible text is the final
    // answer; everything before it in this turn is process noise.
    let finalAssistantIdx = -1;
    for (let i = end - 1; i >= bodyStart; i--) {
      if (messages[i].role === "assistant" && assistantHasText(messages[i].content)) {
        finalAssistantIdx = i;
        break;
      }
    }

    let group = null;
    let stepCount = 0;
    let toolCallCount = 0;
    const ensureGroup = () => {
      if (!group) {
        group = turnSection.rail;
        group.setDisclosure(newestTurn);
      }
      return group;
    };

    for (let i = bodyStart; i < end; i++) {
      const msg = messages[i];
      if (msg?.role !== "assistant") continue;

      if (i === finalAssistantIdx) {
        const { processBlocks, answerBlocks } = splitFinalAssistantBlocks(msg.content);
        // Thinking is its own rail row now: only the text blocks go through the
        // demoted .message wrapper. The rail is still created lazily — a turn
        // with no process steps keeps its (empty, hidden) rail wrapper.
        const processText = processBlocks.filter((b) => b?.type === "text");
        if (processText.length > 0 || processBlocks.some((b) => b?.type === "thinking")) {
          const railHost = ensureGroup().host;
          stepCount += renderHistoryThinkingBlocks(processBlocks, railHost, `hist-${i}`);
          if (processText.length > 0) {
            const el = messageRenderer.renderAssistantMessage(
              { content: processText, usage: msg.usage },
              false,
              true,
              railHost,
              /* suppressToolbar */ true,
            );
            if (el) stepCount += 1;
          }
        }
        if (processBlocks.some((b) => b.type === "toolCall")) {
          toolCallCount += renderHistoryToolCallBlocks(
            processBlocks,
            toolResults,
            ensureGroup().host,
            turnSection.media?.host ?? null,
          );
        }
        if (answerBlocks.length > 0) {
          const finalEl = messageRenderer.renderAssistantMessage(
            { content: answerBlocks, usage: msg.usage, timestamp: msg.timestamp },
            false,
            true,
            turnSection.answer.host,
          );
          assistantCount++;
          if (finalEl) {
            registerTurn({ id: turnId, answerPreview: finalEl.textContent ?? "" });
            // Pi entry anchor for the turn's final answer (Info tree target).
            const answerEntryId = messageEntryIds[i];
            if (answerEntryId) finalEl.dataset.entryId = answerEntryId;
            // Rebuild the turn's written-file chips from history so returning to
            // a session shows the same affordance the live turn had.
            const writes = historyTurnWrites(
              messages,
              bodyStart,
              end,
              toolResults,
              getCurrentWorkspacePath(),
            );
            // History cards list files only — frozen stats are never
            // persisted (spec Q3-A).
            const row = renderTurnFilesCard({
              writes,
              statsByPath: null,
              history: true,
            });
            if (row) mountTurnFilesCard(finalEl, row);
          }
        }
        if (msg.usage?.input) {
          lastInputTokens = msg.usage.input + (msg.usage.cacheRead || 0);
          lastUsage = msg.usage;
        }
      } else {
        const railHost = ensureGroup().host;
        const blocks = Array.isArray(msg.content) ? msg.content : null;
        if (blocks) stepCount += renderHistoryThinkingBlocks(blocks, railHost, `hist-${i}`);
        const textBlocks = blocks ? blocks.filter((b) => b?.type !== "thinking") : null;
        // A message without text (thinking-only or tool-call-only) adds no row
        // of its own now: its thinking is already a rail row above.
        if (!textBlocks || textBlocks.some((b) => b?.type === "text")) {
          const el = messageRenderer.renderAssistantMessage(
            blocks ? { ...msg, content: textBlocks } : msg,
            false,
            true,
            railHost,
            /* suppressToolbar */ true,
          );
          if (el) stepCount += 1;
        }
        toolCallCount += renderHistoryToolCallBlocks(
          blocks ?? [],
          toolResults,
          railHost,
          turnSection.media?.host ?? null,
        );
      }
    }

    if (group) {
      if (group.host.children.length > 0) {
        group.setLabel(summarizeProcessGroup(stepCount, toolCallCount));
      } else {
        group.wrapper.remove();
      }
    }

    // P5.1: every rendered turn enters the registry with the turn section as
    // its mounted anchor — the section top is the user bubble's top, so rail
    // jumps and the reading-line spy behave exactly as before.
    registerTurn({
      id: turnId,
      promptPreview: turnUserEl?.textContent ?? "",
      entryId: messageEntryIds[start] ?? null,
      mountedElement: turnSection.element,
    });
  };

  // P5.1: the registry is COMPLETE — folded turns register too (mountedElement
  // null until revealed), extracted from the raw messages so the rail never
  // loses turns to the fold gate. Mounted renders merge their DOM anchors in.
  const textOf = (msg) => {
    if (typeof msg?.content === "string") return msg.content;
    if (!Array.isArray(msg?.content)) return "";
    return msg.content
      .filter((b) => b?.type === "text")
      .map((b) => b.text)
      .join("\n");
  };
  for (const [start, end] of turns) {
    const turnKey = messageEntryIds[start] ?? `hist-${start}`;
    if (existingTurnIds?.has(turnKey)) continue;
    let answerPreview = "";
    for (let i = end - 1; i > start; i -= 1) {
      if (messages[i]?.role === "assistant" && assistantHasText(messages[i].content)) {
        const { answerBlocks } = splitFinalAssistantBlocks(messages[i].content);
        answerPreview = answerBlocks
          .filter((b) => b?.type === "text")
          .map((b) => b.text)
          .join(" ");
        break;
      }
    }
    registerTurn({
      id: turnKey,
      promptPreview: textOf(messages[start]),
      answerPreview,
      entryId: messageEntryIds[start] ?? null,
      mountedElement: null,
    });
  }
  if (incrementalOlder || incrementalTail || incrementalNewer) {
    const root = targetRoot || document.createDocumentFragment();
    const pageTurnIds = [];
    for (const [start, end] of turns) {
      const turnKey = messageEntryIds[start] ?? `hist-${start}`;
      if (existingTurnIds?.has(turnKey)) continue;
      renderHistoryTurnInto([start, end], root);
      pageTurnIds.push(turnKey);
    }
    const pageIdSet = new Set(pageTurnIds);
    const pageEntries = [...turnRegistry.entries()].filter(([id]) => pageIdSet.has(id));
    const existingEntries = [...turnRegistry.entries()].filter(([id]) => !pageIdSet.has(id));
    turnRegistry.clear();
    if (incrementalOlder) {
      for (const [id, entry] of pageEntries) turnRegistry.set(id, entry);
      for (const [id, entry] of existingEntries) turnRegistry.set(id, entry);
    } else {
      for (const [id, entry] of existingEntries) turnRegistry.set(id, entry);
      for (const [id, entry] of pageEntries) turnRegistry.set(id, entry);
    }
    convNav?.refresh();
    return root;
  }

  // ── P2 fold gate: which turns mount ──
  const searchRender = Boolean(searchQuery);
  const gateSessionKey = historyGateKey();
  if (!historyGate || historyGate.sessionKey !== gateSessionKey || historyGate.forceReset) {
    const restoredReveal =
      pendingRevealRestore?.sessionKey === gateSessionKey &&
      Number.isFinite(pendingRevealRestore.count)
        ? Math.max(HISTORY_FULL_MOUNT_TURNS, pendingRevealRestore.count)
        : HISTORY_FULL_MOUNT_TURNS;
    historyGate = {
      sessionKey: gateSessionKey,
      revealedCount: restoredReveal,
      forceReset: false,
      turnCount: turns.length,
      control: null,
      renderTurn: renderHistoryTurnInto,
      turns,
      messageEntryIds,
      loadToken: 0,
    };
  } else {
    historyGate.turnCount = turns.length;
    historyGate.renderTurn = renderHistoryTurnInto;
    historyGate.turns = turns;
    historyGate.messageEntryIds = messageEntryIds;
  }
  // A plain render never shrinks the reveal below the mount default: Pi's
  // compacted snapshot renders first with fewer turns (compaction drops
  // pre-compaction messages the disk read keeps), and that smaller render
  // must not re-gate the disk render that follows it.
  const pagedMode = Boolean(paged);
  const revealedCount =
    searchRender || pagedMode
      ? turns.length
      : Math.min(Math.max(historyGate.revealedCount, HISTORY_FULL_MOUNT_TURNS), turns.length);
  const gateApplies = !pagedMode && turns.length > revealedCount && !searchRender;

  if (pagedMode) {
    teardownHistoryGate();
    historyGate.control = null;
    const gateState = describeHistoryGate({
      status: paged.state.status,
      hasMore: paged.state.hasMore === true,
      loading: paged.state.loading,
    });
    if (gateState.visible) {
      const control = document.createElement("div");
      control.className = "history-gate";
      const olderBtn = document.createElement("button");
      olderBtn.type = "button";
      olderBtn.className = "history-gate-btn";
      olderBtn.textContent = t(gateState.labelKey);
      olderBtn.disabled = gateState.disabled;
      olderBtn.addEventListener("click", () => paged.onOlder());
      const allBtn = document.createElement("button");
      allBtn.type = "button";
      allBtn.className = "history-gate-all";
      allBtn.textContent = t("messages.loadAllHistory");
      allBtn.disabled = gateState.disabled;
      allBtn.addEventListener("click", () => paged.onAll());
      control.append(olderBtn, allBtn);
      messagesElement.appendChild(control);
      historyGate.control = control;
      observeGateAutoReveal(
        messagesElement,
        () => {
          if (paged.state.loading || paged.state.hasMore !== true) return 0;
          paged.onOlder();
          return 1;
        },
        { isProgrammaticScroll: () => messagesScrollOwner.lastScrollWasProgrammatic() },
      );
    }
    updatePagedOmittedNotice();
  }

  // Batch control first, then the newest revealed turns.
  if (gateApplies) {
    // F7: every callback binds the gate record AND control created here.
    // A click/rAF/scroll landing after teardown, a switch, or a re-render
    // (new control) validates identity before counting or inserting —
    // callbacks never re-grab the global gate.
    const gate = historyGate;
    const controlRef = { control: null };
    const isLiveGate = () =>
      historyGate === gate &&
      gate.control === controlRef.control &&
      Boolean(gate.control?.isConnected);
    const mountOlder = (count) => {
      if (!isLiveGate()) return;
      const previous = gate.revealedCount;
      gate.revealedCount = Math.min(gate.turnCount, Math.max(gate.revealedCount + count, count));
      const from = Math.max(0, gate.turnCount - gate.revealedCount);
      const to = gate.turnCount - previous;
      const fragment = document.createDocumentFragment();
      for (let i = from; i < to; i++) gate.renderTurn(gate.turns[i], fragment);
      revealTurnFragment(fragment, gate);
    };
    const mountAll = () => {
      if (!isLiveGate()) return;
      const token = ++gate.loadToken;
      const mountChunk = () => {
        if (!isLiveGate() || token !== gate.loadToken) return;
        const previous = gate.revealedCount;
        gate.revealedCount = Math.min(
          gate.turnCount,
          gate.revealedCount + HISTORY_GATE_BATCH_TURNS,
        );
        const from = Math.max(0, gate.turnCount - gate.revealedCount);
        const to = gate.turnCount - previous;
        // Cancellable rAF batches at the control's position, anchored (spec P2).
        const fragment = document.createDocumentFragment();
        for (let i = from; i < to; i++) gate.renderTurn(gate.turns[i], fragment);
        revealTurnFragment(fragment, gate);
        if (gate.revealedCount < gate.turnCount) requestAnimationFrame(mountChunk);
      };
      requestAnimationFrame(mountChunk);
    };
    gate.control = buildHistoryGateControl({
      remaining: turns.length - revealedCount,
      onOlder: () => mountOlder(HISTORY_REVEAL_BATCH_TURNS),
      onAll: mountAll,
    });
    controlRef.control = gate.control;
    messagesElement.appendChild(gate.control);
    observeGateAutoReveal(
      messagesElement,
      () => {
        if (!isLiveGate()) return 0;
        mountOlder(HISTORY_REVEAL_BATCH_TURNS);
        return gate.turnCount - gate.revealedCount;
      },
      { isProgrammaticScroll: () => messagesScrollOwner.lastScrollWasProgrammatic() },
    );
  } else if (!pagedMode) {
    teardownHistoryGate();
    historyGate.control = null;
  }
  historyGate.revealedCount = searchRender
    ? historyGate.revealedCount // a search render never shrinks the reveal
    : revealedCount;

  for (let i = turns.length - revealedCount; i < turns.length; i++) {
    renderHistoryTurnInto(turns[i], messagesElement);
  }
  if (searchRender) {
    // The gate re-applies on the next plain render (spec P2).
    historyGate.forceReset = true;
  }
  toolCardCount = toolCardRenderer.toolCards.size;
  toolResultCount = toolResults.size;
  console.log(
    `[History] Done: ${userCount} users, ${assistantCount} assistants, ${toolCardCount} tools, ${toolResultCount} results`,
  );
  console.log(`[History] DOM tool-card count:`, document.querySelectorAll(".tool-card").length);
  console.log(
    `[History] DOM thinking-block count:`,
    document.querySelectorAll(".thinking-block").length,
  );

  if (searchQuery) {
    messageRenderer.highlightSearchQuery(searchQuery);
  }

  // Replay the most recent `todo` tool-result snapshot onto the floating
  // rpiv-todo panel so the user sees prior state when navigating back.
  const todoEntries = [];
  for (const entry of entries) {
    if (entry?.type === "message" && entry.message?.role === "toolResult") {
      todoEntries.push(entry.message);
    }
  }
  widgetMirrorRegistry.handleSessionSwitch(todoEntries);

  updateTokenUsage();
  fetchContextWindow();

  anchorHistoryToBottom(document.getElementById("messages"), {
    preserveScrollTarget: Boolean(searchQuery) || preserveScrollTarget,
  });
  // The transcript wipe above can leave a still-pending questionnaire
  // detached: re-anchor it at the tail of the fresh stream.
  questionnaireCard.remountIfNeeded();
}

// ═══════════════════════════════════════
// UI helpers
// ═══════════════════════════════════════

function showTypingIndicator(show) {
  typingIndicator.classList.toggle("hidden", !show);
}

/**
 * Clear pi's queued steering/followUp and restore the returned text to the
 * composer (Q2-A/Q3-A). Empty-result merge keeps newer drafts untouched.
 * Returns the cleared text (empty string when nothing was queued or the call
 * failed — the caller proceeds with abort regardless, per spec).
 */
async function clearPiQueueAndRestore() {
  // The queue only visibly empties when pi CONFIRMS the clear — a failed or
  // unknown command must leave the pills alone (they are still queued at pi;
  // hiding them would be the silent degradation the review flagged).
  const result = await rpcCommand({ type: "clear_queue" }, null, true);
  if (!result?.success) return "";
  const texts = [
    ...(Array.isArray(result.data?.steering) ? result.data.steering : []),
    ...(Array.isArray(result.data?.followUp) ? result.data.followUp : []),
  ];
  // The cleared texts are back in the composer now; drop their in-flight C3
  // records so a late acceptance cannot wipe what this restore just put back.
  promptDelivery.pullBackTexts(texts);
  renderQueuedMessages();
  const cleared = texts.filter((text) => typeof text === "string" && text.trim()).join("\n");
  if (cleared) {
    if (!messageInput.value.trim()) messageInput.value = cleared;
    else if (!messageInput.value.includes(cleared))
      messageInput.value = `${messageInput.value}\n${cleared}`;
    messageInput.dispatchEvent(new Event("input", { bubbles: true }));
  }
  // pi re-emits queue_update on clear; drop the pills now too so they do not
  // linger, and park the confirmed-empty queue so a session switch in that
  // window cannot repaint what pi just cleared. A late queue_update with
  // content would restore the truth on its own.
  piQueuePark.set(activeUiSessionFile, { steering: [], followUp: [] });
  renderPiQueue(null);
  return cleared;
}

async function abortCurrentRun() {
  // Pi-native (2026-09-25, supersedes the composer spec's Q3-A): abort ONLY.
  // Queued steer/followUp stay at pi — it continues with them once the run
  // terminates ("abort continues queued messages") — so no clear_queue and no
  // composer restore on the stop path.
  //
  // The stop must be CONFIRMED before the UI unlocks (2026-09-26 fix): an
  // optimistic unlock over a dropped abort leaves a blue composer on a run
  // that never stopped — exactly the state that stranded queued messages. A
  // pi abort replies only once the session is idle, so agent_end/
  // agent_settled usually unlock first; this path is the fallback.
  const command = { type: "abort" };
  let response = null;
  let failure = null;
  try {
    // raw: pi's abort reply carries `success` at the top level with no
    // `data` payload — the default unwrap would erase the verdict.
    response = await wsClient.sendRuntime(command, { timeoutMs: 30000, raw: true });
  } catch (error) {
    failure = error;
    response = null;
  }
  // stale_turn (a turn that is no longer active) carries no `success`: pi
  // aborted nothing, so it is a failure for this stop, not a silent pass.
  if (response?.success !== true) {
    const detail = failure?.message || response?.error || "";
    messageRenderer.renderError(t("errors.abortFailed", { detail }));
    updateUI();
    return;
  }
  messageRenderer.renderError(t("errors.abortedByUser"));
  showTypingIndicator(false);

  if (state.isStreaming) {
    state.setStreaming(false);
    currentStreamingElement = null;
    currentStreamingText = "";
    currentStreamingThinking = "";
    updateUI();
  }
  // A delayed/missing agent_end must not leave a live turn behind: close it
  // (settled with no duration — an aborted run never completed) so the rail
  // folds and the status timer stops.
  if (activeTurn) closeLiveTurn();
  agentRunActive = false;
  consumePendingPagedResync();
}

function updateTokenUsage() {
  // app.js and index.html have shipped desynced before (donut refs landed in
  // adc78df, the markup only in b37e1dc): a missing element must degrade to a
  // no-op instead of throwing inside the RPC event path.
  if (!tokenUsageEl || !contextDonutArc || !contextDonutLabel) return;
  const wasVisible = tokenUsageEl.classList.contains("visible");
  const finite = (value) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const insightUsage = sessionInsights?.getState?.().context?.usage ?? null;
  const insightTokens = finite(insightUsage?.tokens);
  const insightWindow =
    typeof insightUsage?.contextWindow === "number" &&
    Number.isFinite(insightUsage.contextWindow) &&
    insightUsage.contextWindow > 0
      ? insightUsage.contextWindow
      : null;
  const insightPercent = finite(insightUsage?.percent);
  const hasInsightsContext = insightUsage !== null && insightWindow !== null;

  let pct = null;
  let used = null;
  let limit = null;
  if (hasInsightsContext) {
    limit = insightWindow;
    if (insightTokens !== null && insightPercent !== null) {
      pct = Math.min(100, Math.round(insightPercent));
      used = insightTokens;
    }
  } else if (lastInputTokens > 0) {
    used = lastInputTokens;
    if (contextWindowSize > 0) {
      limit = contextWindowSize;
      pct = Math.min(100, Math.round((lastInputTokens / contextWindowSize) * 100));
    }
  }
  if (limit === null && used === null) {
    if (!wasVisible) {
      tokenUsageEl.classList.remove("visible", "warning", "critical");
      contextVizController?.invalidateUsage();
      return;
    }
    // Keep the entry and an open popover (e.g. after compact): show unknown
    // instead of closing or presenting a stale/zero value while resampling.
    contextDonutArc.style.strokeDasharray = String(CONTEXT_DONUT_CIRCUMFERENCE);
    contextDonutArc.style.strokeDashoffset = String(CONTEXT_DONUT_CIRCUMFERENCE);
    contextDonutLabel.textContent = "–";
    tokenUsageEl.classList.add("visible");
    tokenUsageEl.classList.remove("warning", "critical");
    tokenUsageEl.title = t("context.currentUnknown");
    const popover = document.getElementById("context-viz");
    if (popover && !popover.classList.contains("hidden")) contextVizController?.sync();
    headerStatusBar?.sync({ currentUsage: null });
    return;
  }

  contextDonutArc.style.strokeDasharray = String(CONTEXT_DONUT_CIRCUMFERENCE);
  contextDonutArc.style.strokeDashoffset =
    pct === null
      ? String(CONTEXT_DONUT_CIRCUMFERENCE)
      : String(CONTEXT_DONUT_CIRCUMFERENCE * (1 - pct / 100));
  contextDonutLabel.textContent = pct === null ? "–" : String(pct);
  tokenUsageEl.classList.add("visible");
  tokenUsageEl.classList.remove("warning", "critical");
  if (pct !== null) {
    if (pct >= 80) {
      tokenUsageEl.classList.add("critical");
    } else if (pct >= 60) {
      tokenUsageEl.classList.add("warning");
    }
  }
  if (used !== null && limit !== null) {
    tokenUsageEl.title = t("usage.contextTokens", {
      used: (used / 1000).toFixed(1),
      limit: (limit / 1000).toFixed(0),
    });
  } else {
    tokenUsageEl.title = hasInsightsContext ? t("context.currentUnknown") : "";
  }

  // Keep an open context popover in sync with fresh usage so the breakdown
  // does not freeze on the snapshot taken when the popover was opened.
  const popover = document.getElementById("context-viz");
  if (popover && !popover.classList.contains("hidden")) contextVizController?.sync();
  // Mirror the current-context signal into the aggregate status bar so its
  // threshold classes (warning/critical) track the same usage value.
  headerStatusBar?.sync({
    currentUsage: hasInsightsContext && used !== null ? { input: used, cacheRead: 0 } : lastUsage,
  });
}

function requestCompact() {
  void compactCoordinator.request().then((accepted) => {
    writeTransientStatus(accepted ? t("status.compacting") : t("status.failed"));
  });
}

function syncCompactControls() {
  // Compact lives only in the context popover; keep its busy state in sync.
  contextVizController?.sync();
}

async function fetchContextWindow() {
  // Delegate to fetchModelInfo which also updates the model button
  await fetchModelInfo();
}

let tailscaleUrl = "";
let lanUrl = "";
let lanUrls = [];

async function refreshLanUrl() {
  try {
    const data = await transport.hostHealth();
    tailscaleUrl = typeof data?.tailscaleUrl === "string" ? data.tailscaleUrl : tailscaleUrl;
    lanUrls = Array.isArray(data?.lanUrls)
      ? data.lanUrls.filter((value) => typeof value === "string" && value.trim())
      : [];
    lanUrl = typeof data?.lanUrl === "string" ? data.lanUrl : "";
    if (!lanUrl && lanUrls.length > 0) lanUrl = lanUrls[0];
    if (tailscaleUrl) {
      statusText.textContent = t("status.connectedTS");
      statusText.title = tailscaleUrl;
    } else if (lanUrl) {
      statusText.textContent = t("status.connectedLAN");
      statusText.title = lanUrl;
    }
  } catch {
    /* LAN/Tailscale fields are optional: the plain connected label stays. */
  }
}

// The connection slot is TEXT OWNED BY THE CONNECTION (spec A37): a task or a
// transient operation may never overwrite it, so a dropped link keeps saying so.
let connectionState = "connecting";

/**
 * Write a transient/status word, EXCEPT while the link is disconnected: a
 * dropped connection keeps saying so (spec A37). Everything else behaves as
 * before.
 */
function writeTransientStatus(text) {
  if (connectionState === "disconnected") return;
  statusText.textContent = text;
}

function updateConnectionStatus(status) {
  connectionState = status;
  statusIndicator?.classList?.add?.(status);
  // Connection and task state are separate displays: a dropped link labels the
  // task state "unconfirmed" instead of erasing it (spec §2.2.4).
  taskStatus.setConnected(status === "connected");
  sessionTabsUi?.render();

  if (status === "connected") {
    if (tailscaleUrl) {
      statusText.textContent = t("status.connectedTS");
      statusText.title = tailscaleUrl;
    } else if (lanUrl) {
      statusText.textContent = t("status.connectedLAN");
      statusText.title = lanUrl;
    } else {
      statusText.textContent = t("status.connected");
      statusText.title = "";
    }
    // Fetch network link metadata on first connect
    if (!tailscaleUrl && !lanUrl) {
      void refreshLanUrl();
    }
  } else if (status === "disconnected") {
    statusText.textContent = t("status.disconnected");
  }
}

function updateUI() {
  const isStreaming = state.isStreaming;
  const onboarding = updateOnboardingUI();
  // A stopped session's composer is dead: sending cannot respawn the runtime
  // (the host rejects dead targets), so no send may even be offered.
  const sessionStopped = sessionStoppedBanner.isStopped(activeUiSessionFile);
  // §7/§8: a mirrored project (tabs) or session (classic) cannot act — the other
  // window owns the runtime — so no send is offered here either.
  const mirroredSessionId = wsClient.getRuntimeTarget()?.sessionId ?? null;
  const mirrored = tabsProjectMirror() || classicControlMirror.isMirrored(mirroredSessionId);
  // The classic mirror's chrome follows whatever session this window shows.
  classicControlMirror.sync(mirroredSessionId);

  composerCard.classList.toggle("streaming", isStreaming);

  // The indicator classes stay for layout/legacy styles; the WORDS belong to
  // the connection state and are never replaced by a task state here.
  if (isStreaming) {
    statusIndicator?.classList?.add("streaming");
    statusIndicator?.classList?.remove("connected");
  } else {
    statusIndicator?.classList?.remove("streaming");
    statusIndicator?.classList?.add("connected");
  }

  messageInput.disabled =
    sessionLaunchBusy || !onboarding.canType || sessionStopped || tabsEmptyState || mirrored;
  sendBtn.disabled =
    sessionLaunchBusy ||
    !onboarding.canQuery ||
    sessionStopped ||
    tabsEmptyState ||
    mirrored ||
    promptDelivery.hasAwaiting(composerIdentity());
  inputAreaEl.classList.toggle("session-stopped", sessionStopped);

  if (isStreaming) {
    abortBtn.classList.remove("hidden");
    sendBtn.classList.add("hidden");
    // The caret (delayed send) only exists while a run is active — the
    // follow-up it sends is meaningless when idle (2026-09-19 spec).
    sendCaretBtn.classList.remove("hidden");
  } else {
    abortBtn.classList.add("hidden");
    sendBtn.classList.remove("hidden");
    sendCaretBtn.classList.add("hidden");
  }

  if (sessionLaunchBusy) {
    messageInput.placeholder = t("status.startingNewSession");
  } else if (sessionStopped) {
    messageInput.placeholder = t("input.stoppedSession");
  } else if (onboarding.canQuery) {
    messageInput.placeholder = `${t("input.typeMessage")}${t("input.typeMessageFollowUpHint")}`;
  }
}

// ═══════════════════════════════════════
// WebSocket session switch handler
// ═══════════════════════════════════════

// ═══════════════════════════════════════
// Theme / Settings
// ═══════════════════════════════════════

const settingsBtn = document.getElementById("settings-btn");
replaceButtonGlyph(settingsBtn, "settings", { size: 18 });
const settingsPanel = document.getElementById("settings-panel");
const settingsOverlay = document.getElementById("settings-overlay");
const settingsClose = document.getElementById("settings-close");
const settingsBackIcon = settingsClose?.querySelector(".settings-nav-back-icon");
if (settingsBackIcon) {
  const icon = createIcon("chevron-left", { size: 14 });
  if (icon) settingsBackIcon.replaceChildren(icon);
}
const settingsNavItems = Array.from(document.querySelectorAll(".settings-nav-item"));
const settingsTabs = Array.from(document.querySelectorAll(".settings-tab"));
const themeGrid = document.getElementById("theme-grid");
const languageSelect = document.getElementById("settings-language-select");
const previewThemeSelect = document.getElementById("settings-preview-theme-select");
const markdownThemeSelect = document.getElementById("settings-markdown-theme-select");
const terminalThemeSelect = document.getElementById("settings-terminal-theme-select");
// Four font-size sliders (chat / source preview / Markdown preview / terminal)
// share the thinking-effort segmented-control markup; each is a radiogroup with
// a sliding thumb.
const fontSizeControls = [
  { prefix: "settings-chat-font-size", get: () => chatFontSizeLevel, set: setChatFontSizeLevel },
  {
    prefix: "settings-preview-font-size",
    get: () => previewFontSizeLevel,
    set: setPreviewFontSizeLevel,
  },
  {
    prefix: "settings-markdown-font-size",
    get: () => markdownFontSizeLevel,
    set: setMarkdownFontSizeLevel,
  },
  {
    prefix: "settings-terminal-font-size",
    get: () => terminalFontSizeLevel,
    set: setTerminalFontSizeLevel,
  },
].map((control) => ({
  ...control,
  steps: document.getElementById(`${control.prefix}-steps`),
  marker: document.getElementById(`${control.prefix}-marker`),
  name: document.getElementById(`${control.prefix}-name`),
}));
const terminalScrollbackInput = document.getElementById("settings-terminal-scrollback-input");
const terminalSmoothScrollInput = document.getElementById("settings-terminal-smooth-scroll-input");
const toggleTerminalWebgl = document.getElementById("toggle-terminal-webgl");

const toggleAutoCompact = document.getElementById("toggle-auto-compact");
const toggleCodemode = document.getElementById("toggle-codemode");
const thinkingEffortSteps = document.getElementById("thinking-effort-steps");
const thinkingEffortMarker = document.getElementById("thinking-effort-marker");
const thinkingEffortName = document.getElementById("thinking-effort-name");
const toggleShowThinking = document.getElementById("toggle-show-thinking");
const piVersionValue = document.getElementById("setting-pi-version-value");
let piVersionCache = null;
let piVersionInflight = null;
let loadInlineConfigEditor = async () => {};
let loadAgentsMdEditor = async () => {};
let loadAppendSystemMdEditor = async () => {};
let modelsPage = { activate: async () => {} };
let extensionsTabs = null;
let packageManager = null;
const subagentsPage = setupSubagentsTab({
  container: document.getElementById("settings-subagents"),
  transport,
  configGateway: settingsConfigGateway,
  confirmDiscard: (message) => showDomConfirm(message, { danger: true }),
  getWorkspaceIdentity: () => {
    const workspaceId = wsClient.getRuntimeTarget()?.workspaceId;
    return workspaceId && gitClient.generation != null
      ? { workspaceId, workspaceGeneration: gitClient.generation }
      : null;
  },
});

// Nothing here probes on open: the host is only asked when the user clicks
// Check, and a running maintenance job is resumed from the host's snapshot.
const environmentPage = setupEnvironmentPage({
  transport,
  openExternal: (url) => transport.openExternal(url),
});

const sessionManagementPage = setupSessionManagementPage({
  container: document.getElementById("settings-sessions"),
  transport,
});

function selectSettingsTab(tabKey = "general") {
  const targetTabKey = tabKey === "auth" ? "configuration" : tabKey;
  if (targetTabKey !== "subagents" && !subagentsPage.leave()) {
    // A project-scope Subagents draft is in the way: ask asynchronously and
    // re-enter on confirm. Callers see `false` as "not switched (yet)", so the
    // hash only updates once the switch really happened.
    void subagentsPage.confirmLeave().then((ok) => {
      if (ok) selectSettingsTab(tabKey);
    });
    return false;
  }
  if (targetTabKey !== "environment") environmentPage.leave();
  if (targetTabKey !== "sessions") sessionManagementPage.leave();
  // The daemon section polls only while it is the visible page (T10): the
  // status can change under us (a crash, a restart from another window), so the
  // row refreshes on open and every 5s afterwards, and stops on leave.
  if (targetTabKey === "daemon") void daemonSection.activate();
  else daemonSection.leave();
  // The MCP nav item stays hidden until the pi-mcp-adapter package is
  // detected; refreshAvailability caches after the first check.
  void mcpPage.refreshAvailability();
  settingsNavItems.forEach((item) => {
    item.classList.toggle("active", item.dataset.settingsTab === targetTabKey);
  });
  settingsTabs.forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.settingsPanel === targetTabKey);
  });
  if (targetTabKey === "configuration") {
    loadInlineConfigEditor();
    loadAgentsMdEditor();
    loadAppendSystemMdEditor();
  }
  if (targetTabKey === "models") {
    void modelsPage.activate();
  }
  if (targetTabKey === "extensions") {
    extensionsTabs?.select(document.querySelector('[data-extensions-tab="installed"]'));
    // Tab activation is one-time; re-entering the Extensions page re-checks
    // updates only when the cached result is stale, so a fresh badge paints
    // instantly instead of re-running the expensive network check.
    void packageManager?.auto();
  }
  if (targetTabKey === "skills") {
    void skillsPage.activate();
  }
  if (targetTabKey === "mcp") {
    void mcpPage.activate();
  }
  if (targetTabKey === "subagents") void subagentsPage.activate();
  if (targetTabKey === "environment") void environmentPage.activate();
  if (targetTabKey === "sessions") void sessionManagementPage.activate();
  if (targetTabKey === "usage") {
    void document.getElementById("settings-cost-dashboard")?.ensureLoaded();
    // The quota panel loads once at boot; re-request on every entry so a
    // failed boot-time probe (runtime not yet ready) does not leave the
    // default quota view blank until the next sub-tab click. Non-force
    // serves the 5-minute cache instantly when warm.
    void settingsQuotaPanel?.loadReports();
  }
  return true;
}

function formatPiVersionError(err, fallback = "unknown error") {
  const raw = String(err?.message || err?.error || err || fallback).trim();
  if (!raw) return fallback;
  return raw.length > 56 ? `${raw.slice(0, 56)}...` : raw;
}

async function loadPiVersion() {
  if (!piVersionValue) return;
  if (piVersionCache) {
    piVersionValue.textContent = piVersionCache;
    return;
  }
  if (piVersionInflight) {
    return;
  }
  piVersionInflight = (async () => {
    try {
      if (nativeAvailable()) {
        const version = await transport.getPiVersion();
        if (version) {
          piVersionCache = version;
          piVersionValue.textContent = piVersionCache;
        } else {
          piVersionValue.textContent = t("status.unavailableVersion");
        }
      } else {
        const data = await rpcCommand({ type: "get_pi_version" });
        if (data?.success && data.data?.version) {
          piVersionCache = data.data.version;
          piVersionValue.textContent = piVersionCache;
        } else {
          const reason = formatPiVersionError(data?.error, "version missing in response");
          console.error("[settings] failed to load pi version:", data);
          piVersionValue.textContent = t("status.unavailableReason", { reason });
        }
      }
    } catch (err) {
      const reason = formatPiVersionError(err);
      console.error("[settings] failed to load pi version:", err);
      piVersionValue.textContent = t("status.unavailableReason", { reason });
    } finally {
      piVersionInflight = null;
    }
  })();
}

function setExtensionActionButton(button, label, loading = false) {
  if (!button) return;
  if (loading) {
    const spinner = document.createElement("span");
    spinner.className = "settings-btn-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.textContent = label;
    button.replaceChildren(spinner, text);
    return;
  }
  button.textContent = label;
}

// ═══════════════════════════════════════
// Auto-updater (Tauri-only)
// ═══════════════════════════════════════

const sidebarUpdateBtn = document.getElementById("sidebar-update-btn");
const updater = createAppUpdater({
  transport,
  appVersionValue: document.getElementById("setting-app-version-value"),
  updaterSection: document.getElementById("setting-updater-section"),
  checkUpdatesBtn: document.getElementById("btn-check-updates"),
  updateStatusRow: document.getElementById("setting-update-status-row"),
  updateStatusEl: document.getElementById("setting-update-status"),
  updateInstallRow: document.getElementById("setting-update-install-row"),
  updateInstallLabel: document.getElementById("setting-update-install-label"),
  installUpdateBtn: document.getElementById("btn-install-update"),
  sidebarUpdateBtn,
  onOpenSettings: async () => {
    await openSettings();
    selectSettingsTab("general");
  },
});
void updater.initUpdaterUI();

// Host capabilities arrive asynchronously after the v2 hello handshake.
// Re-evaluate native-gated UI once authenticated.
// App-global registry changed on the host (any window or prune). Refresh the
// sidebar everywhere so all native windows stay in sync.
wsClient.addEventListener("registryChanged", (event) => {
  const detail = event.detail || {};
  // A close NAMES the project that left the list: drop exactly that row. A full
  // reload re-read every project's tab count and published 0 for the ones this
  // window is not in (Dr. Lin field report 2026-11-30: closing A zeroed B's
  // count). Rows, counts and fold state of every other project stay untouched.
  const closedId = detail.reason === "removed" ? String(detail.workspaceId || "") : "";
  if (closedId) {
    // Before the row leaves: P7b's neighbour is decided by this order.
    const order = sidebar.projects.map((item) => canonicalWorkspaceId(item));
    const row = sidebar.projects.find((item) => workspaceIdsMatch(item, closedId));
    if (row) sidebar.removeProjectRow(row);
    const closedTarget = row ?? { registryId: closedId };
    if (sidebar.tabsMode) {
      // This window's own project is gone: leaving is still the host registry's
      // call (an unreadable registry is not proof), same as before.
      if (
        tabsProjectRegistryId &&
        canonicalWorkspaceId({ registryId: closedId }) === tabsProjectRegistryId
      ) {
        void leaveClosedTabsProject(closedTarget, order);
      }
    } else {
      // Classic: background closes leave the foreground alone; the foreground
      // project goes to landing inside leaveClosedTabsProject.
      void leaveClosedTabsProject(closedTarget, order);
    }
    return;
  }
  // No launch guard: workspace switches adopt in place (this page IS the
  // destination), and the session-bucket record's broadcast can land while
  // the launch is still in flight — swallowing it there hides a re-added
  // workspace's history rows until some later refresh. The extra refresh is
  // idempotent; the sidebar's own state preserves expansion and scroll.
  void sidebar
    .refresh()
    .then(() => {
      void sessionTabsCore?.refreshProjectMeta?.();
    })
    .then(() => leaveClosedTabsProject());
});

wsClient.addEventListener("hostCapabilities", () => {
  refreshHeaderOpenAppButton();
  // C4 drafts: the startup loadAll ran before hello_ack, when the native
  // capability was false. Retry now that the DB channel is real (idempotent;
  // in-memory drafts written during the gap win over stale DB rows).
  void composerDraftStore.loadAll();
  void loadHeaderOpenApps();
  void updater.initUpdaterUI();
  mountTerminalPanelIfNative();
  // Ephemeral chat entry points are native-only.
  const showEphemeral = nativeAvailable();
  document.getElementById("side-chat-btn")?.classList.toggle("hidden", !showEphemeral);
  document.getElementById("quick-chat-btn")?.classList.toggle("hidden", !showEphemeral);
  // Registry rows require authenticated host capability. Native startup
  // refreshes exactly once here, after the hello handshake.
  void refreshInitialSidebar();
  // A same-workspace navigation creates a fresh page. Restore subscriptions
  // for background runtimes so their green-dot lifecycle remains live.
  subscribeToLiveRuntimeTargets();
  void chatInterfaceMode.load();
  void initSessionTabs();
  void reconcilePreferencesOnce();
});

// DB is the durable preference truth; cookies are only the render cache that
// bootstrap reads synchronously before this async reconciliation runs.
let preferencesReconciled = false;
// One shared client serves startup reconciliation and user-initiated
// theme/locale persistence (SPEC §6.2/§6.3); constructed near `transport`.

// ── Session tabs (tabbed chat interface) ────────────────────────────────────
// The launch mode is sampled once per launch: saving the preference never
// switches this window. Tabs reuse prepare → commit → adopt for opening and
// the existing exact-runtime stop for closing; this layer owns no process
// lifecycle of its own.
// A paired device never reaches `preference.*` (management face), so the mode
// is sampled from its own storage there and from the DB preference on desktop.
const canPersistUiPreference = () => Boolean(transport?.capabilities?.management);
const chatInterfaceMode = createChatInterfaceMode({
  client: preferencesClient,
  canPersist: canPersistUiPreference,
});
let sessionTabs = null;
let sessionTabsCore = null;
let sessionTabsInitStarted = false;
let tabsInterfaceMounted = false;
// No open tab in tabs mode: the composer is inert until a session is opened.
let tabsEmptyState = false;

/**
 * Tabs mode with a navigation-capable transport must always use the unified
 * multi-runtime flow (prepare → commit → adopt). Gating on the finished tabs UI
 * instead would let a click during initialization fall into the legacy
 * single-process `new_session`, which replaces the current session.
 */
function tabbedRuntimeFlow() {
  if (nativeAvailable()) return true;
  if (!chatInterfaceMode.isTabs()) return false;
  return Boolean(transport?.capabilities?.navigation);
}
// Tab UI handles owned by initSessionTabs(); the adoption hooks below need
// them so a project switch restores that project's own set.
let sessionTabsUi = null;

/**
 * Tabs mode: the toolbar's half of the same projection — the CURRENT project's
 * rollup, in words, never the current tab's state and never another project's
 * (spec §2.2.2). Classic mode: the state of the session being viewed.
 */
function renderTaskToolbar(workspaceId, view = null) {
  const root = document.getElementById("header-task-summary");
  const tag = document.getElementById("header-task-tag");
  if (!root || !tag) return;
  // Tabs mode: the current PROJECT's rollup (spec §2.2.2). Classic mode has no
  // tab lights on screen, so the toolbar follows the session being viewed:
  // idle/unknown/no viewed session shows nothing.
  let summary;
  if (!tabsInterfaceMounted) {
    const activeTab = view?.tabs?.find((tab) => tab.sessionId === view.activeSessionId);
    const raw = activeTab
      ? taskStatus.sessionState({
          workspaceId: workspaceId || "",
          sessionId: activeTab.sessionId,
          sessionFile: activeTab.sessionFile || "",
        })
      : null;
    summary = {
      state: raw && raw !== "idle" && raw !== "unknown" ? raw : null,
      incomplete: false,
      hasProject: Boolean(workspaceId),
    };
  } else {
    summary = taskStatus.toolbarSummary(workspaceId);
  }
  // Same source and colour as the current project's sidebar row. The toolbar
  // shows a coloured TEXT TAG (no dot): the four task words whenever a state
  // is known — even while the rollup is unconfirmed (Dr. Lin 2026-12-07);
  // nothing at all when idle, unknown or without a project (spec §2.2.2/§2.2.4).
  const state = summary.state ?? null;
  const words = state ? t(`tabs.taskStatus.${state}`) : "";
  const visible = Boolean(state);
  tag.dataset.state = state ?? "none";
  tag.textContent = visible ? words : "";
  tag.hidden = !visible;
  const described = summary.incomplete
    ? state
      ? `${words} — ${t("tabs.taskStatus.incomplete")}`
      : t("tabs.taskStatus.incomplete")
    : words || (summary.hasProject ? t("tabs.taskStatus.idle") : t("tabs.taskStatus.noProject"));
  // The ROLLUP CONTAINER carries the meaning when nothing is visible.
  root.title = described;
  root.setAttribute("aria-label", described);
  // `.hidden { display: none !important }` — the class must go, not just the
  // property, or production CSS keeps the whole rollup invisible.
  root.classList.remove("hidden");
  root.hidden = false;
}
// In-flight project entry: the dialog waits on it instead of reading a project
// id that the controller has not adopted yet.
let tabsProjectEntry = Promise.resolve();

/**
 * After an in-place adoption, keep the tab bar honest: a switch to another
 * project restores THAT project's set (its active tab is only displayed, never
 * spawned), and the adopted session is shown as that project's active tab.
 */
/**
 * After a relaunch, say what the host last observed about this session's run —
 * and nothing more. Evidence lives in the daemon; a missing record or a lost
 * observation write is reported as unknown. No prompt, queue entry or tool
 * action is ever replayed here.
 */
async function surfaceRestoreNotice(target, sessionFile) {
  if (!sessionTabsUi || !target?.workspaceId || !target?.sessionId || !sessionFile) return;
  // The run-fact read is a desktop control op. A paired device has no approved
  // face for it, so it asks nothing rather than turning a refusal into "unknown".
  if (!transport?.capabilities?.management) return;
  try {
    const answer = await transport.sessionRunObservation(target.workspaceId, target.sessionId);
    const notice = restoreNotice({
      observation: answer?.observation
        ? { ...answer.observation, sessionId: target.sessionId }
        : null,
      degraded: answer?.degraded === true,
      liveInstances: Array.isArray(sidebar.liveInstancesSnapshot)
        ? sidebar.liveInstancesSnapshot
        : [],
    });
    if (!sessionFile) return;
    if (notice.kind === RESTORE_NOTICE.NONE) {
      sessionStoppedBanner.clear(sessionFile);
      return;
    }
    sessionStoppedBanner.markRestored(sessionFile, notice.kind);
    sessionStoppedBanner.sync(activeUiSessionFile);
  } catch (error) {
    // The fact read failed: the honest answer is "cannot confirm", not silence.
    sessionStoppedBanner.markRestored(sessionFile, RESTORE_NOTICE.UNKNOWN);
    sessionStoppedBanner.sync(activeUiSessionFile);
    console.warn("[tabs] run observation read failed:", error);
  }
}

/**
 * Bind this window to a registered workspace without starting a Pi runtime.
 * The empty-project entry needs a Registered owner context so New/Open target
 * that project; it must not fabricate a placeholder session or spawn a child.
 */
/**
 * The project this tabbed window has open. A project can be closed from any
 * window, so the id is kept here and re-checked against the host's registry
 * whenever the registry changes: a window whose project is gone returns to
 * landing instead of showing a project that cannot be reached again.
 */
let tabsProjectRegistryId = null;

// App-level foreground activation generation: every successful foreground
// activation, route switch or foreground project change bumps it. Draft
// retirement binds one captured value for its whole batch.
let foregroundActivationGeneration = 0;
function noteForegroundActivation() {
  foregroundActivationGeneration += 1;
}

// Most recently CONFIRMED adopted project (adoption proof commit point). A
// provisional entry into another project never updates this; restore-pointer
// compensation only ever targets this project.
let lastAdoptedProjectId = null;
function noteAdoptedProject(workspaceId) {
  const normalized = normalizedWorkspaceId(workspaceId);
  if (normalized) lastAdoptedProjectId = normalized;
}

/** The project this window shows is a mirror: another window holds its control. */
function tabsProjectMirror() {
  return Boolean(sessionTabs?.isProjectMirror(tabsProjectRegistryId));
}

/**
 * A frame (snapshot or live event) for the session a mirrored project is
 * showing (§7). The take-over rebound its runtime, so these frames arrive
 * classified as background; only that session is promoted, never another
 * session's stream.
 */
function mirrorFrameForActiveTab(target) {
  const workspaceId = target?.workspaceId;
  if (!workspaceId || !sessionTabs?.isProjectMirror(workspaceId)) return false;
  if (sessionTabs.currentWorkspaceId() !== workspaceId) return false;
  return Boolean(target.sessionId) && sessionTabs.view().activeSessionId === target.sessionId;
}

/**
 * Read the session a mirrored project's holder just switched to (§7). Subscribes
 * to its live runtime and asks for its state, so the transcript follows the tab
 * header. Read-only throughout: a subscription is the read path, never control.
 */
function followMirroredActiveSession(workspaceId, sessionId) {
  const tab = sessionTabs?.view().tabs.find((item) => item.sessionId === sessionId);
  const instance = tabsRuntimeInstance(sessionId, tab?.sessionFile);
  if (!instance?.instanceId || instance.workspaceId !== workspaceId) return;
  const target = { workspaceId, sessionId, instanceId: instance.instanceId };
  wsClient.subscribeRuntimeTarget(target);
  wsClient.requestRuntimeSnapshot(target);
}

/** Leave the current project for landing (same host origin: already allowed). */
function navigateToLanding() {
  try {
    const url = new URL("/", window.location.origin);
    const hostParam = new URLSearchParams(window.location.search).get(HOST_PARAM);
    if (hostParam) url.searchParams.set(HOST_PARAM, hostParam);
    if (mobileClientMode) url.searchParams.set("mobile", "1");
    window.location.assign(url.toString());
  } catch (error) {
    console.warn("[tabs] landing navigation failed:", error);
  }
}

/**
 * Enter a project's tab surface: restore its set and start its active session
 * (P8), or bind it empty when it has no open tab (P5). Serialized, because a
 * project entered while another is still loading must not lose to the earlier
 * one's late answer. Shared by the sidebar click and the P7b heir.
 *
 * Resolves whether the window really moved: a refused empty-project binding is
 * reported, never painted as an entered project.
 */
function enterTabsProject(workspace, { restoreSource = true } = {}) {
  if (!sessionTabsUi) return tabsProjectEntry;
  const previous = tabsProjectRegistryId;
  const targetId = canonicalWorkspaceId(workspace) || previous;
  // Open (and anything else reading the current project) waits on this, or a
  // click during the switch queries the project we are leaving.
  const entry = sessionTabsUi;
  const failEntry = async (error) => {
    // §6.1: a failed switch keeps the source. Nothing new is claimed as current,
    // and the window is not sent to the landing page — the source project still
    // exists, so landing would be a lie about it.
    reportSwitchFailure(workspace, error);
    tabsProjectRegistryId = previous ?? null;
    // With a source project, put its surface back. Without one (the project was
    // closed) the caller owns the end state: it either tries the next candidate
    // or drops the projection, so nothing is dropped here.
    if (restoreSource && previous) await restoreTabsProjection(previous);
    else if (!previous) dropTabsProjection({ navigate: false });
    return false;
  };
  const projectChanged = Boolean(targetId && targetId !== previous);
  let sourceRetirement = null;
  tabsProjectEntry = tabsProjectEntry
    .catch(() => {})
    .then(async () => {
      // Leaving the CURRENT project abandons its history-less sessions: only
      // unsent input is lost (Dr. Lin 2026-12-06). Re-clicking the project the
      // window is already on is not a switch and retires nothing.
      if (projectChanged) {
        const retireGeneration = foregroundActivationGeneration;
        sourceRetirement = await entry.retireProvisionalTabs?.({
          generation: retireGeneration,
        });
      }
      return entry.enter({
        workspaceId: targetId,
        cwd: workspace.path || workspace.canonicalPath,
        startActive: true,
        persistLastWorkspace: false,
      });
    })
    .then(async (view) => {
      const activeTab = view?.tabs?.find((tab) => tab.sessionId === view.activeSessionId);
      if (activeTab?.unavailable) return failEntry(new Error("Session activation failed"));
      // The tab document really is this project's now, so this is the current
      // project — but only a proven binding (or an adopted session) makes the
      // window actually be on it.
      tabsProjectRegistryId = targetId;
      if (projectChanged) {
        noteForegroundActivation();
        const projectCommitGeneration = foregroundActivationGeneration;
        noteAdoptedProject(targetId);
        if (sessionTabs?.view().activeSessionId !== null) {
          void sessionTabsCore?.persistLastWorkspacePointer?.({
            workspaceId: targetId,
            generation: projectCommitGeneration,
          });
        }
        // Cleanup only for a retirement that completed under its captured
        // generation; the keep-set is re-read at cleanup time.
        if (sourceRetirement?.completed) {
          const cleanupGeneration = foregroundActivationGeneration;
          const previousDoc = sessionTabsCore
            ? await sessionTabsCore.store.loadProjectStrict(previous).catch(() => null)
            : null;
          if (previousDoc && foregroundActivationGeneration === cleanupGeneration) {
            sessionTabsCore?.clearProjectDraftEvidence?.(previous, {
              keepTabs: previousDoc.tabs,
            });
          }
        }
      }
      sessionTabsUi?.render();
      // N5(c): an empty project has no active tab. Give the window a
      // legitimate Registered binding for THAT project (bindOnly: no runtime,
      // no placeholder session), then clear the foreground instead of leaving
      // the previous project's runtime as the send target.
      if (sessionTabs?.view().activeSessionId !== null) {
        void entry.recoverMissingTitles();
        return true;
      }
      const bound = await bindWorkspaceWithoutRuntime(workspace);
      if (bound.ok) {
        showEmptyTabsProject();
        void entry.recoverMissingTitles();
        return true;
      }
      if (bound.committed) {
        // The host already committed the transition: the window IS on this
        // project, so reporting the local follow-up failure must not pretend
        // the source is still current. Reconcile to what the host did.
        showEmptyTabsProject();
        reportSwitchFailure(workspace, null);
        return true;
      }
      return failEntry(null);
    })
    .catch((error) => {
      console.warn("[tabs] project entry failed:", error);
      return failEntry(error);
    });
  return tabsProjectEntry;
}

/** The sidebar row for a project id, if this window still shows it. */
function tabsProjectRow(workspaceId) {
  if (!workspaceId) return null;
  return sidebar.projects.find((item) => workspaceIdsMatch(item, workspaceId)) ?? null;
}

function reportSwitchFailure(workspace, error) {
  console.warn("[tabs] project switch failed:", error ?? workspace?.path);
  messageRenderer.renderError(
    t("errors.failedToSwitchSession", {
      error: workspace?.path || workspace?.canonicalPath || "",
    }),
  );
}

/** Put the tab surface back on a project the window was already showing. */
async function restoreTabsProjection(workspaceId) {
  const row = tabsProjectRow(workspaceId);
  if (!sessionTabsUi || !row) return;
  // Request-level ownership: a restore whose source document read resolves
  // after a newer foreground takeover must not re-enter the old project.
  const restoreOwnership = captureForegroundOwnership();
  let entered;
  try {
    // Display only: the source session was never stopped, so nothing spawns.
    entered = await sessionTabsUi.enter({
      workspaceId: canonicalWorkspaceId(row),
      cwd: row.path || row.canonicalPath,
      startActive: false,
      persistLastWorkspace: false,
      commitGuard: restoreOwnership.owns,
    });
  } catch (error) {
    console.warn("[tabs] restoring the previous project failed:", error);
    return;
  }
  if (entered === null || !restoreOwnership.owns()) return;
  tabsProjectRegistryId = canonicalWorkspaceId(row);
  noteForegroundActivation();
  noteAdoptedProject(tabsProjectRegistryId);
  void sessionTabsCore?.persistLastWorkspacePointer?.({
    workspaceId: tabsProjectRegistryId,
    generation: foregroundActivationGeneration,
  });
  tabsEmptyState = sessionTabs?.view().activeSessionId === null;
  sessionTabsUi.render();
  updateUI();
}

/** A bound project with no open tab: the static empty page. */
function showEmptyTabsProject() {
  tabsEmptyState = true;
  setSessionInfoTabAvailable(false);
  leavePagedHistory();
  clearNavigationIndex();
  clearConversationRenderers();
  widgetMirrorRegistry.handleSessionSwitch([]);
  renderWorkspaceWelcome();
  updateUI();
}

/**
 * A project left the list. When it was THIS window's project, P7b hands the
 * window to a project that still exists: the first survivor BELOW it in the
 * pre-close sidebar order, else the first survivor above it, else one only the
 * newest registry knows. The landing page is left for "no project remains".
 * Closing any other project changes nothing here. The host answer is the
 * authority: a failed list read leaves the window where it is (an unreadable
 * registry is not proof of where to go).
 */
/**
 * Whether a classic window is showing the project that just closed. The
 * foreground path is what `isCurrentWorkspace` compares; the controller id is
 * the fallback when a caller only names the project.
 */
function isForegroundClassicProject(workspace) {
  if (!workspace) return false;
  const closedPath = workspacePathKey(workspace.path || workspace.canonicalPath || "");
  if (closedPath) return closedPath === workspacePathKey(getCurrentWorkspacePath());
  const closedId = canonicalWorkspaceId(workspace);
  return Boolean(closedId && closedId === sessionTabs?.currentWorkspaceId?.());
}

async function leaveClosedTabsProject(closedWorkspace = null, sidebarOrder = null) {
  if (!sidebar.tabsMode) {
    // Classic windows have no tab set to hand over: a closed foreground
    // project has no surface left, so it goes to landing; a background close
    // leaves the foreground alone (the caller already dropped its row).
    if (isForegroundClassicProject(closedWorkspace)) navigateToLanding();
    return;
  }
  if (!tabsProjectRegistryId) return;
  const leaving = tabsProjectRegistryId;
  const closedId = canonicalWorkspaceId(closedWorkspace) || leaving;
  if (closedId !== leaving) return; // another project's close is not ours to follow
  // The order the user saw before the close: the neighbour is the project next
  // to the closed one, not whatever the refreshed registry happens to start
  // with. Callers that already dropped the row pass their pre-close order.
  const order = sidebarOrder ?? sidebar.projects.map((item) => canonicalWorkspaceId(item));
  let rows;
  try {
    rows = (await transport.listWorkspaces())?.workspaces;
  } catch (error) {
    console.warn("[tabs] registry read failed; staying in the project:", error);
    return;
  }
  if (!Array.isArray(rows)) return;
  // The user may have switched projects while the registry answer was in
  // flight; that project is not the one that closed.
  if (tabsProjectRegistryId !== leaving) return;
  if (rows.some((row) => workspaceIdsMatch({ registryId: row?.workspaceId }, leaving))) return;

  // Candidates in the order the window actually shows them: everything BELOW
  // the closed project first (a vanished neighbour is not a reason to land),
  // then everything above it, then whatever only the newest registry knows
  // about — a project this window never showed is still a project to show.
  const index = order.indexOf(closedId);
  const below = index === -1 ? order : order.slice(index + 1);
  const above = index > 0 ? order.slice(0, index).reverse() : [];
  const candidates = [
    ...new Set([
      ...below,
      ...above,
      ...rows.map((row) => canonicalWorkspaceId({ registryId: row?.workspaceId })),
    ]),
  ];
  const rowById = new Map(
    rows.map((row) => [canonicalWorkspaceId({ registryId: row?.workspaceId }), row]),
  );
  let lastRefused = "";
  for (const candidate of candidates) {
    const heirRow = candidate && candidate !== closedId ? rowById.get(candidate) : null;
    if (!heirRow) continue;
    // No source to restore here: the project we came from is gone, so a refused
    // candidate must fall through to the next one, never back to it.
    const entered = await enterTabsProject(
      { ...heirRow, path: heirRow.canonicalPath || heirRow.path || "" },
      { restoreSource: false },
    );
    if (entered) {
      if (expandProjectRow(candidate)) sidebar.render();
      return;
    }
    // The user switched while this entry was running: their choice wins.
    if (tabsProjectRegistryId !== leaving) return;
    lastRefused = heirRow.canonicalPath || heirRow.path || candidate;
  }
  if (rows.length === 0) {
    // Nothing registered: the landing page is the only surface left.
    showTabsLanding();
    return;
  }
  // Projects remain but none could be entered. The closed project's projection
  // cannot stay, and the landing page would claim "no project at all", so stay
  // here with the projection dropped and the failure reported.
  dropTabsProjection({ navigate: false });
  messageRenderer.renderError(
    t("errors.failedToSwitchSession", { error: lastRefused || closedId }),
  );
}

/**
 * Drop the tab projection: no project this window is on. `navigate` is false
 * when other projects still exist (landing would claim there is none).
 */
function dropTabsProjection({ navigate = true } = {}) {
  noteForegroundActivation();
  tabsProjectRegistryId = null;
  sessionTabs?.forget?.(null);
  tabsEmptyState = true;
  setSessionInfoTabAvailable(false);
  sessionTabsUi?.render();
  leavePagedHistory();
  clearNavigationIndex();
  clearConversationRenderers();
  updateUI();
  if (navigate) navigateToLanding();
}

/** No project registered at all: the landing page is the only surface. */
function showTabsLanding() {
  dropTabsProjection({ navigate: true });
}

/**
 * Point every workspace-scoped surface at `workspace`: the client route first
 * (data ops are authorized against the owner's CURRENT binding, so a request
 * that still names the previous project is refused as `unauthorized_target`),
 * then the path indicator, sidebar highlight, file tree and Git panel. Display
 * and routing only — it never binds the window or opens a session.
 */
async function applyWorkspaceForeground(workspace) {
  noteForegroundActivation();
  const workspaceId = canonicalWorkspaceId(workspace);
  noteAdoptedProject(workspaceId);
  gitPanel.resetPull();
  const pointerGeneration = foregroundActivationGeneration;
  try {
    wsClient.setRoutingContext({ workspaceId, sessionId: null });
  } catch (error) {
    console.warn("[tabs] clearing the foreground target failed:", error);
  }
  foregroundWorkspacePath = workspace.path;
  setSessionInfoTabAvailable(false);
  updateWorkspaceIndicator(workspace.path);
  mirrorActiveSessionFile = null;
  pendingMirrorSessionFile = null;
  sidebar.setActive(null);
  sidebar.render();
  infoPanel.updateSessionFile("");
  infoPanel.updateTree({ entries: [], leafId: null });
  if (!filePreviewPanel.hasPersistedTabs?.(workspace.path)) {
    filePreviewPanel.hidePanel();
  }
  await refreshFileBrowserForWorkspace(workspace.path, { force: true }).catch(() => null);
  void gitPanel.refresh();
  void sessionTabsCore?.persistLastWorkspacePointer?.({
    workspaceId,
    generation: pointerGeneration,
  });
}
/**
 * Bind a project without a runtime. Resolves `{ok, committed}`: `committed` says
 * whether the HOST already moved the window, so a later local failure is
 * reconciled against what the host did instead of pretending nothing happened.
 */
async function bindWorkspaceWithoutRuntime(workspace) {
  if (!workspace?.path || typeof transport?.prepareWorkspaceTarget !== "function") {
    return { ok: false, committed: false };
  }
  let committed = false;
  try {
    const prepared = await transport.prepareWorkspaceTarget(workspace.path, { bindOnly: true });
    if (typeof prepared?.transitionGeneration !== "number") return { ok: false, committed };
    const commitReply = await transport.commitWorkspaceTransition(prepared.transitionGeneration, {
      permitId: prepared.permitId,
    });
    // From here the host owns this binding; anything that throws below is a
    // local follow-up failure, not "the switch did not happen".
    committed = true;
    // Every workspace-scoped panel follows the new binding: Git/terminal
    // generation, the file tree root, and the session-scoped panels, which are
    // empty because this project has no open session yet.
    if (typeof commitReply?.workspaceGeneration === "number") {
      terminalClient.setWorkspaceGeneration(commitReply.workspaceGeneration);
      gitClient.setWorkspaceGeneration(commitReply.workspaceGeneration);
      gitPanel.resetPull();
    }
    await applyWorkspaceForeground(workspace);
    const workspaceId = canonicalWorkspaceId(workspace);
    // A workspace-only route (no session segment): the static shell serves it and
    // app.js boots with no runtime target, so a reload restores the empty
    // project without spawning. Never fabricate a placeholder session URL.
    try {
      const url = new URL(`/workspaces/${encodeURIComponent(workspaceId)}`, window.location.href);
      const hostParam = new URLSearchParams(window.location.search).get(HOST_PARAM);
      if (hostParam) url.searchParams.set(HOST_PARAM, hostParam);
      if (mobileClientMode) url.searchParams.set("mobile", "1");
      if (url.pathname + url.search !== window.location.pathname + window.location.search) {
        history.replaceState(history.state, "", url.toString());
      }
    } catch (error) {
      console.warn("[tabs] workspace-only route update failed:", error);
    }
    return { ok: true, committed };
  } catch (error) {
    console.warn("[tabs] workspace binding failed:", error);
    return { ok: false, committed };
  }
}

/**
 * Foreground ownership credential shared by every async path that may commit a
 * controller document or restore pointer after an await (adoption sync, failed
 * switch rollback). Ownership = foreground generation + route workspace/session
 * + adopted project. instanceId is intentionally NOT part of the credential:
 * every guarded commit is project-level (controller project document, restore
 * pointer), so replacing an instance inside the same project/session does not
 * change which project owns the foreground — instance identity is handled by
 * the runtime adoption path itself, not by this guard.
 */
function captureForegroundOwnership(expectedAdoptedProjectId = lastAdoptedProjectId) {
  const routeTarget = wsClient.getRuntimeTarget();
  const ownership = {
    generation: foregroundActivationGeneration,
    routePath: window.location.pathname,
    routeWorkspaceId: normalizedWorkspaceId(routeTarget?.workspaceId),
    routeSessionId: routeTarget?.sessionId || "",
    initialAdoptedProjectId: normalizedWorkspaceId(lastAdoptedProjectId),
    expectedAdoptedProjectId: normalizedWorkspaceId(expectedAdoptedProjectId),
    owns: () => {
      if (foregroundActivationGeneration !== ownership.generation) return false;
      if (window.location.pathname !== ownership.routePath) return false;
      const currentRoute = wsClient.getRuntimeTarget();
      if (normalizedWorkspaceId(currentRoute?.workspaceId) !== ownership.routeWorkspaceId) {
        return false;
      }
      if ((currentRoute?.sessionId || "") !== ownership.routeSessionId) return false;
      const adopted = normalizedWorkspaceId(lastAdoptedProjectId);
      return (
        adopted === ownership.initialAdoptedProjectId ||
        adopted === ownership.expectedAdoptedProjectId
      );
    },
    // Only call after this request's own synchronous commit: advances the
    // credential with the state the request itself just established, so
    // later awaits are still judged against "did another path take over",
    // never against a freshly observed third-party scene.
    noteOwnCommit: () => {
      const currentRoute = wsClient.getRuntimeTarget();
      ownership.generation = foregroundActivationGeneration;
      ownership.routePath = window.location.pathname;
      ownership.routeWorkspaceId = normalizedWorkspaceId(currentRoute?.workspaceId);
      ownership.routeSessionId = currentRoute?.sessionId || "";
      ownership.initialAdoptedProjectId = normalizedWorkspaceId(lastAdoptedProjectId);
      ownership.expectedAdoptedProjectId = normalizedWorkspaceId(lastAdoptedProjectId);
    },
  };
  return ownership;
}

async function syncSessionTabsAfterAdoption(target, sessionFile, requestOwnership = null) {
  const ui = sessionTabsUi;
  if (!ui || !target?.workspaceId) return;
  const ownership = requestOwnership ?? captureForegroundOwnership(target.workspaceId);
  const ownsForeground = ownership.owns;
  if (!ownsForeground()) return;
  // The tab shell adopted this session: it is now the window's read session
  // (spec §2.2.5).
  noteAdoptedProject(target.workspaceId);
  noteActivatedSession({
    workspaceId: target.workspaceId,
    sessionId: target.sessionId,
    sessionFile,
  });
  sessionTabsCore?.noteAdoptedSession?.({ ...target, sessionFile });
  try {
    if (ui.workspaceId() !== target.workspaceId) {
      const project = sidebar.projects.find((item) => item.workspaceId === target.workspaceId);
      const entered = await ui.enter({
        workspaceId: target.workspaceId,
        cwd: project?.path || sessionFile?.cwd || getCurrentWorkspacePath(),
        // The adoption already owns the foreground runtime: only display.
        startActive: false,
        persistLastWorkspace: false,
        commitGuard: ownsForeground,
      });
      // A newer foreground path took over while the document read was in
      // flight: leave the controller where that path placed it and abandon
      // this whole stale sync (no generation, adoption, or pointer effects).
      if (entered === null || !ownsForeground()) return;
      noteForegroundActivation();
      noteAdoptedProject(target.workspaceId);
      ownership.noteOwnCommit();
      void sessionTabsCore?.persistLastWorkspacePointer?.({
        workspaceId: target.workspaceId,
        generation: ownership.generation,
      });
      ui.render();
    }
    if (!ownsForeground()) return;
    if (target.sessionId) {
      ui.noteTitle(target.sessionId, sessionFile);
      // A fresh spawn is recorded under the provisional runtime id; the host
      // later binds the Pi header id for the same file. Adopt it so the tab and
      // the history list agree on one identity.
      await ui.rebindByFile({ sessionId: target.sessionId, sessionFile });
      if (!ownsForeground()) return;
      await ui.showSession({ sessionId: target.sessionId, sessionFile });
      if (!ownsForeground()) return;
      ui.render();
      void surfaceRestoreNotice(target, sessionFile);
    }
  } catch (error) {
    console.error("[tabs] post-adoption sync failed:", error);
  }
}

/**
 * The project the tab bar shows. The route's workspace wins; when the route is
 * still landing (cold start never derives a runtime), the project recorded at
 * the last exit is displayed without spawning anything, which keeps the
 * cold-start invariant intact.
 */
/**
 * A sidebar row carries TWO identities: `workspaceId` is the UI display id
 * (`ws:<uuid>`, `workspace:<path>`, …) and `registryId` is the raw DB uuid the
 * host uses on the wire. A runtime target always speaks the raw uuid, so a
 * plain `===` on `workspaceId` silently fails for every cached row — the tab
 * surface then never assembles after a cached boot.
 */
/**
 * The host-bound identity of a sidebar row. `workspaceId` is a DISPLAY id
 * (`ws:<uuid>`) while every host request, the tab store key and the landing
 * restore use the raw registry uuid — persisting the display id split one
 * project into two sets and made the cold-start restore miss.
 */
function canonicalWorkspaceId(project) {
  const raw = String(project?.registryId || project?.workspaceId || "");
  return raw.replace(/^(ws|workspace|history|path):/, "");
}

/** Strip a display prefix from a workspace id value (not a project row). */
function normalizedWorkspaceId(value) {
  return String(value || "").replace(/^(ws|workspace|history|path):/, "");
}

/** `/workspaces/<id>` (no session segment) names an empty-project binding. */
function workspaceIdFromWorkspaceOnlyRoute() {
  const match = String(window.location.pathname || "").match(/^\/workspaces\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function tabsProject(lastWorkspaceId = null) {
  const target = wsClient.getRuntimeTarget();
  const currentPath = getCurrentWorkspacePath();
  return (
    sidebar.projects.find(
      (item) =>
        item?.workspaceId &&
        currentPath &&
        workspacePathKey(item.path) === workspacePathKey(currentPath),
    ) ||
    sidebar.projects.find((item) => workspaceIdsMatch(item, target?.workspaceId)) ||
    sidebar.projects.find((item) => workspaceIdsMatch(item, workspaceIdFromWorkspaceOnlyRoute())) ||
    sidebar.projects.find((item) => workspaceIdsMatch(item, lastWorkspaceId)) ||
    null
  );
}

/**
 * Resolve the project to assemble tabs for. The registry arrives asynchronously
 * and a cached boot can hand us rows with display-only ids; give the
 * authoritative refresh a bounded number of chances instead of giving up
 * permanently the first time nothing matches.
 */
async function resolveTabsProject(lastWorkspaceId) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const found = tabsProject(lastWorkspaceId);
    if (found) return found;
    if (!Array.isArray(sidebar.projects) || sidebar.projects.length === 0) {
      await sidebar.refresh().catch(() => null);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await sidebar.refresh().catch(() => null);
    }
  }
  return tabsProject(lastWorkspaceId);
}

function tabsRuntimeInstance(sessionId, sessionFile = "") {
  const instances = Array.isArray(sidebar.liveInstancesSnapshot)
    ? sidebar.liveInstancesSnapshot
    : [];
  const byId = instances.find((item) => item?.sessionId === sessionId);
  if (byId) return byId;
  // A tab migrated to the persistent header id must still find the live runtime
  // that was spawned under the provisional id: the session FILE is the shared
  // identity across that migration.
  if (!sessionFile) return null;
  return instances.find((item) => sameLocalPath(item?.sessionFile, sessionFile)) || null;
}

/** Messages arrive as an i18n key, optionally with `:detail` after the key. */
function tabsNotify(message, { tone } = {}) {
  const [key, detail] = String(message).split(/:(.*)/s);
  const text = detail ? t(key, { reason: detail }) : t(key);
  if (tone === "error") messageRenderer.renderError(text);
  else messageRenderer.renderSystemMessage(text);
}

async function initSessionTabs() {
  if (sessionTabs || sessionTabsInitStarted) return;
  sessionTabsInitStarted = true;
  const mode = await chatInterfaceMode.load();
  if (mode === "tabs") return startTabbedSessionTabs();
  return startClassicSessionTabs();
}

function createSessionTabsStore({ canManage, hostScope }) {
  return createSessionTabStore({
    backend: canManage()
      ? preferenceTabBackend({
          client: preferencesClient,
          compareAndSet: async (key, { expectedRevision, value }) => {
            const workspaceId = String(key).slice("ui.sessionTabs.project.".length);
            return transport.sessionTabsPut({
              workspaceId,
              expectedRevision,
              tabs: value.tabs,
              activeSessionId: value.activeSessionId,
            });
          },
        })
      : localStorageTabBackend({ scope: hostScope }),
  });
}

function createSessionTabsCore({ project, store, canManage, onEmptyActive }) {
  let renderView = () => {};
  const setRender = (fn) => {
    renderView = typeof fn === "function" ? fn : () => {};
  };

  // `runtime_instances` rides the navigation face, which a paired device also
  // has: always refresh, or a remote tab could not tell "idle" from "working".
  // A failed read is recorded as such: "could not ask" is UNKNOWN, never
  // "nothing is running" — the difference decides whether a close may proceed.
  let runtimeSnapshotKnown = false;
  // A live-list read may only land while the connection, the fact invalidation
  // generation and its own ticket are still current (spec §2.2.4): a response
  // from before a disconnect/stale says nothing about now.
  let factsInvalidationGeneration = 0;
  let liveReadTicket = 0;
  const bumpFactsInvalidation = () => {
    factsInvalidationGeneration += 1;
  };
  // Live runtimes this document already subscribed to (the host keeps the set
  // per socket, so a reconnect re-subscribes).
  const subscribedRuntimeTargets = new Set();
  // The fact snapshot of the last successful live-list read: identity,
  // ordering tag and one row per session the host has facts for.
  let runtimeTaskFacts = { incarnation: "", sequence: 0, rows: [] };

  const refreshLiveInstances = async () => {
    const ticket = ++liveReadTicket;
    const generation = factsInvalidationGeneration;
    const connection = wsClient.connectionEpoch;
    try {
      const data = await transport.runtimeInstances();
      // Nothing may be written once any of the three moved: this answer
      // belongs to a connection/epoch that no longer is the current one.
      if (
        ticket !== liveReadTicket ||
        generation !== factsInvalidationGeneration ||
        connection !== wsClient.connectionEpoch
      ) {
        return;
      }
      const instances = Array.isArray(data?.instances) ? data.instances : null;
      runtimeSnapshotKnown = Array.isArray(instances);
      if (runtimeSnapshotKnown) {
        sidebar.liveInstancesSnapshot = instances;
        runtimeTaskFacts = {
          incarnation: String(data?.taskIncarnation || ""),
          sequence: Number(data?.taskSequence) || 0,
          rows: Array.isArray(data?.taskFacts) ? data.taskFacts : [],
        };
      }
    } catch (error) {
      // The same guard as the success path: a superseded read's failure says
      // nothing about the current connection/generation and must not write.
      if (
        ticket !== liveReadTicket ||
        generation !== factsInvalidationGeneration ||
        connection !== wsClient.connectionEpoch
      ) {
        return;
      }
      runtimeSnapshotKnown = false;
      console.warn("[tabs] runtime list read failed; tab state is unknown:", error);
    }
    // An unreadable list is UNKNOWN, never "nothing is running" (spec §2.2.4).
    taskStatus.setSnapshotKnown(runtimeSnapshotKnown);
    if (runtimeSnapshotKnown) {
      taskStatus.endLivePass();
      for (const instance of sidebar.liveInstancesSnapshot) {
        taskStatus.noteLive(
          {
            workspaceId: instance?.workspaceId || "",
            sessionId: instance?.sessionId || "",
            sessionFile: instance?.sessionFile || "",
          },
          { streaming: instance?.streaming === true, instanceId: instance?.instanceId || "" },
        );
      }
      subscribeOtherWindowRuntimes();
      // The live list is also the trusted fact snapshot (spec §2.2.3): one
      // identity, one ordering tag, whole values — a session the host has facts
      // for is restored here even when its runtime already stopped.
      taskStatus.applyFacts(runtimeTaskFacts);
    }
  };

  /**
   * Reconnect reconciliation (spec §2.2.4). A new socket carries no
   * subscriptions, and the daemon behind it may be a different process with a
   * fresh fact ledger: everything learned is dropped and re-read before any
   * light is trusted again. Until the read lands the surfaces say "unconfirmed"
   * instead of showing a stale green.
   */
  const reconcileAfterReconnect = () => {
    bumpFactsInvalidation();
    subscribedRuntimeTargets.clear();
    ackedTaskReads.clear();
    runtimeSnapshotKnown = false;
    taskStatus.setSnapshotKnown(false);
    runtimeTaskFacts = { incarnation: "", sequence: 0, rows: [] };
    renderView();
    void refreshLiveInstances().then(() => renderView());
  };
  wsClient.addEventListener("taskFactsStale", () => {
    // A dropped fact is not "nothing happened": mark the facts unconfirmed and
    // re-read the snapshot now instead of waiting for an unrelated refresh
    // (spec §2.2.4).
    bumpFactsInvalidation();
    runtimeSnapshotKnown = false;
    taskStatus.setSnapshotKnown(false);
    taskStatus.invalidateFacts();
    renderView();
    void refreshLiveInstances().then(() => renderView());
  });
  wsClient.addEventListener("connected", reconcileAfterReconnect);
  wsClient.addEventListener("disconnected", () => {
    // Subscriptions die with the socket; the facts stop being live.
    bumpFactsInvalidation();
    subscribedRuntimeTargets.clear();
    runtimeSnapshotKnown = false;
    taskStatus.setSnapshotKnown(false);
    renderView();
  });

  /**
   * Cross-window task facts. The host admits a `runtime_subscribe` for ANY live
   * target from a desktop owner and streams its ordinary activity (agent_start/
   * agent_end/agent_settled/message_end) to every subscriber, while blocking
   * dialogs stay with the owner (`extension_ui_requires_owner`). So another
   * window's session can show running/failed/unread here, but this window can
   * never prove it has nothing waiting — that stays "unconfirmed" instead of
   * claiming idle. Nothing here widens authority: the subscription is the
   * existing, already-admitted read path, and a device shell is not offered it.
   */
  const subscribeOtherWindowRuntimes = () => {
    if (!canManage()) return;
    // Before the project is entered there is no tab set to compare against:
    // nothing can be called "another window's" yet.
    if (!controller.currentWorkspaceId()) return;
    const own = new Set(controller.view().tabs.map((tab) => tab.sessionId));
    for (const instance of sidebar.liveInstancesSnapshot) {
      const identity = {
        workspaceId: instance?.workspaceId || "",
        sessionId: instance?.sessionId || "",
        sessionFile: instance?.sessionFile || "",
      };
      if (!identity.workspaceId || !identity.sessionId || !instance?.instanceId) continue;
      // A tab of this window is (or can be) adopted here, so its dialogs do
      // reach this window; anything else is another window's task.
      if (own.has(identity.sessionId)) continue;
      taskStatus.noteDialogUnreachable(identity);
      const key = `${identity.workspaceId}/${identity.sessionId}/${instance.instanceId}`;
      if (subscribedRuntimeTargets.has(key)) continue;
      subscribedRuntimeTargets.add(key);
      wsClient.subscribeRuntimeTarget({
        workspaceId: identity.workspaceId,
        sessionId: identity.sessionId,
        instanceId: instance.instanceId,
      });
    }
  };

  // Event-driven working state (`agent_start`/`agent_end`) reaches every
  // client through the data plane, so it stays correct when the instance
  // snapshot is unavailable or stale — including on a remote page, where a
  // working tab must never offer the close control.
  const tabSessionFile = (sessionId) =>
    controller?.view().tabs.find((tab) => tab.sessionId === sessionId)?.sessionFile || "";

  const runtimeStateForTab = (sessionId, sessionFileHint = "") => {
    const streamingFile = sessionFileHint || tabSessionFile(sessionId);
    const instance = tabsRuntimeInstance(sessionId, streamingFile);
    if (streamingFile && sidebar.isStreaming(streamingFile)) return "working";
    // No authoritative snapshot this launch/refresh: the tab's state is
    // unknown, so a close must refuse rather than assume "nothing runs".
    if (!runtimeSnapshotKnown) return instance?.streaming ? "working" : "unknown";
    if (!instance) return null;
    return instance.streaming ? "working" : "idle";
  };
  const runtimeStateFor = (sessionId) => runtimeStateForTab(sessionId);
  const runtimeTargetForTab = (sessionId, sessionFileHint = "") =>
    tabsRuntimeInstance(sessionId, sessionFileHint || tabSessionFile(sessionId));
  const runtimeTargetFor = (sessionId) => runtimeTargetForTab(sessionId);
  const stopRuntime = (args) => tauriDaemonTransport().stopAgent({ ...args, requireIdle: true });
  const projectForWorkspace = (workspaceId) =>
    sidebar.projects.find((item) => workspaceIdsMatch(item, workspaceId)) || project || null;

  const stripProjectId = (value) =>
    String(value || "").replace(/^(ws|workspace|history|path):/, "");
  const occupancyFor = createOccupancyFor({
    canManage,
    occupancy: () => tauriDaemonTransport().occupancy(),
  });

  // The controller reads/writes only through injected callbacks, so the same
  // factory builds the foreground controller and a background close's
  // one-shot controller.
  const controller = createSessionTabController({
    store,
    activateSession: async ({ workspaceId, sessionId, sessionFile, cwd, routeOptions }) => {
      // Already the foreground runtime and healthy: nothing to adopt. A tab
      // marked unavailable is retried instead, so a stopped runtime can be
      // revived by selecting its tab.
      const currentTarget = wsClient.getRuntimeTarget();
      const retrying = sessionTabs
        ?.view()
        .tabs.some((tab) => tab.sessionId === sessionId && tab.unavailable);
      // A mirrored project is not this window's to keep: selecting it is the
      // take-back (§6), so the "already the foreground runtime" shortcut must
      // not swallow it.
      const takingBack = sessionTabs?.isProjectMirror(workspaceId) ?? false;
      // Classic: a stopped session keeps its old routing target until adopted
      // again. Only a confirmed (snapshot-known, not stopped) live instance may
      // take the shortcut — a stale cached list or an explicit stop never can.
      const reviveFile = sessionFile || tabSessionFile(sessionId);
      const reviveLive = !tabsInterfaceMounted
        ? Boolean(
            runtimeSnapshotKnown &&
              !sessionStoppedBanner.isStopped(reviveFile || null) &&
              tabsRuntimeInstance(sessionId, reviveFile),
          )
        : true;
      // A shortcut needs the SAME project too: two projects can hold the same
      // session id and the other project's runtime is not this one's.
      const sameProjectTarget =
        !workspaceId ||
        !currentTarget?.workspaceId ||
        stripProjectId(currentTarget.workspaceId) === stripProjectId(workspaceId);
      if (
        !retrying &&
        !takingBack &&
        sameProjectTarget &&
        currentTarget?.sessionId === sessionId &&
        reviveLive
      ) {
        // A search hit on the session already in front still has to run its
        // locate; the healthy shortcut must not swallow the entry id.
        if (routeOptions?.entryId) {
          locateSearchHitOnCurrentSession({
            target: currentTarget,
            sessionFile: sessionFile || tabSessionFile(sessionId),
            entryId: routeOptions.entryId,
          });
        }
        return;
      }
      if (!sessionFile) throw new Error(t("tabs.notice.stateUnknown"));
      // A select can take control back from another window, and that take-over's
      // broadcast rides this same call: it must not read as a loss here.
      controlRequestWorkspaceId = workspaceId;
      let adopted;
      try {
        adopted = await handleSessionSelect(
          { filePath: sessionFile, cwd },
          projectForWorkspace(workspaceId),
          routeOptions || {},
        );
      } finally {
        controlRequestWorkspaceId = null;
      }
      // A classic request whose click-time ownership was superseded while the
      // adoption awaited is abandoned quietly: the newer path owns foreground.
      if (routeOptions?.requestOwnership && !routeOptions.requestOwnership.owns()) return;
      // The legacy entry points return quietly on focus-elsewhere, a cancelled
      // leave guard or a failed adopt; the tab must not be recorded as active
      // unless the routing target really moved.
      const current = wsClient.getRuntimeTarget();
      if (
        adopted &&
        adopted.workspaceId === workspaceId &&
        current?.workspaceId === adopted.workspaceId &&
        current?.sessionId === adopted.sessionId &&
        current?.instanceId === adopted.instanceId &&
        controller.currentWorkspaceId() === workspaceId &&
        adopted.sessionId !== sessionId
      ) {
        await controller.rebindSession(sessionId, { sessionId: adopted.sessionId, sessionFile });
        return;
      }
      // Adoption proof is the (workspace, session) pair: a failed cross-project
      // switch can leave the previous target alive with the SAME session id,
      // and that is not a successful adoption of this request.
      const reachedWorkspace =
        !workspaceId ||
        !current?.workspaceId ||
        stripProjectId(current.workspaceId) === stripProjectId(workspaceId);
      if (!adopted || !activationReached(current, sessionId) || !reachedWorkspace) {
        throw new Error(t("tabs.notice.activateFailedReason.notAdopted"));
      }
    },
    runtimeStateFor,
    runtimeTargetFor,
    stopRuntime,
    // A shell without the exact-stop capability gets no close path at all
    // (Dr. Lin 2026-11-29): the controller refuses, the bar renders no ×, so a
    // remote tab can never look closed while its runtime keeps running.
    canCloseRuntime: canManage,
    occupancyFor,
    notify: tabsNotify,
    onEmptyActive,
    getCwd: () => project?.path || getCurrentWorkspacePath(),
  });

  // Every project row counts that project's unclosed tabs, restored but never
  // started included (P2/A3). The shared publisher translates the stored
  // registry ids into this sidebar's row ids, keeps the newest read, and never
  // turns a failed read into "no project has tabs". A shell without the
  // preference listing (a paired device) reads the same store's local docs
  // for the projects this page knows.
  const publishProjectTabCounts = createProjectTabCountsPublisher({
    list:
      canManage() && typeof preferencesClient.list === "function"
        ? (prefix) => preferencesClient.list(prefix)
        : null,
    readProjects: () => readStoredProjectDocs({ store, projects: sidebar.projects }),
    sidebar,
    // This window owns one project's set: its stored document can lag the tabs
    // actually open here.
    liveTabCount: () => {
      const workspaceId = controller.currentWorkspaceId();
      if (!workspaceId) return null;
      const view = controller.view();
      return {
        workspaceId,
        count: view.tabs.length,
        tabs: view.tabs,
        activeSessionId: view.activeSessionId,
      };
    },
  });
  const refreshProjectMeta = async () => {
    // A sidebar refresh is cosmetic: losing it must not break the tab action
    // that triggered it.
    try {
      await publishProjectTabCounts();
    } catch (error) {
      console.warn("[tabs] project row refresh failed:", error);
    }
  };

  /**
   * Projects this window has tabs for are watched (it adopted or can adopt
   * them); a live runtime held elsewhere stays unproven and marks its project
   * rollup incomplete instead of claiming idle.
   */
  const markViewObserved = (view, workspaceId) => {
    for (const tab of view.tabs) {
      taskStatus.markObserved({
        workspaceId,
        sessionId: tab.sessionId,
        sessionFile: tab.sessionFile || "",
      });
    }
  };

  /**
   * The three surfaces of ONE task projection: tab lights, project-row rollup
   * and the toolbar. Returns the per-tab status map the bar renders.
   */
  const renderTaskSurfaces = (view) => {
    const workspaceId = controller.currentWorkspaceId();
    markViewObserved(view, workspaceId);
    // The adoption boundary as the shell can observe it: the active tab, the
    // mirror's adopted file and the current runtime target all name the same
    // session. An optimistic `activeSessionId` alone never satisfies this.
    const activeTab = view.tabs.find((tab) => tab.sessionId === view.activeSessionId);
    const target = wsClient.getRuntimeTarget();
    if (
      activeTab?.sessionId &&
      target?.sessionId === activeTab.sessionId &&
      mirrorActiveSessionFile &&
      sameLocalPath(activeTab.sessionFile, mirrorActiveSessionFile) &&
      (!workspaceId || !target.workspaceId || target.workspaceId === workspaceId)
    ) {
      if (!activatedSession || activatedSession.sessionId !== activeTab.sessionId) {
        noteActivatedSession({
          workspaceId: target.workspaceId || workspaceId,
          sessionId: activeTab.sessionId,
          sessionFile: activeTab.sessionFile,
        });
      }
    }
    // Switching to a session is reading it (spec §2.2.5): the successfully
    // activated session is read regardless of focus, scroll or rendering.
    if (activatedSessionIsCurrent()) {
      const identity = {
        workspaceId: activatedSession.workspaceId,
        sessionId: activatedSession.sessionId,
        sessionFile: activatedSession.sessionFile || "",
      };
      taskStatus.markViewed(identity);
      confirmReadNow();
    }
    const statusBySessionId = {};
    for (const tab of view.tabs) {
      const state = taskStatus.sessionState({
        workspaceId,
        sessionId: tab.sessionId,
        sessionFile: tab.sessionFile || "",
      });
      // The grey light means "this is the tab you are on and it is idle";
      // any other idle tab carries no light at all.
      statusBySessionId[tab.sessionId] =
        state === "idle" ? (tab.sessionId === view.activeSessionId ? "idle" : "none") : state;
    }
    const rows = new Map();
    for (const [id, summary] of taskStatus.projectSummaries()) {
      rows.set(findRowId(sidebar, id), summary);
    }
    sidebar.setTabsProjectTasks(rows);
    renderTaskToolbar(workspaceId, view);
    return statusBySessionId;
  };

  // Unified draft provenance: a draft is provably "never written to disk" only
  // when it was spawned in THIS window, or the host proves its announced file
  // absent AND nothing shows it ever landed (no title, no history row, no
  // prior present observation). Being adopted or having been live is NOT
  // evidence of never landing.
  const spawnDraftKeys = new Set();
  const spawnDraftIds = new Set();
  const spawnDraftFiles = new Set();
  const adoptedNotDraftKeys = new Set();
  const adoptedNotDraftFiles = new Set();
  // Persisted landing evidence is scoped by (workspaceId, session/file) and
  // bounded: entries are cleared when their tab closes or their project leaves.
  const persistedTraceKeys = new Set();
  const adoptedKey = (workspaceId, sessionId) =>
    `${String(workspaceId || "").replace(/^(ws|workspace|history|path):/, "")}\u0000${sessionId}`;
  const noteSpawnDraft = ({ workspaceId, sessionId, sessionFile } = {}) => {
    if (workspaceId && sessionId) spawnDraftKeys.add(adoptedKey(workspaceId, sessionId));
    if (sessionId) spawnDraftIds.add(sessionId);
    if (sessionFile) spawnDraftFiles.add(localPathKey(sessionFile));
  };
  const isSpawnDraft = (workspaceId, sessionId, sessionFile = "") =>
    (workspaceId && sessionId && spawnDraftKeys.has(adoptedKey(workspaceId, sessionId))) ||
    (sessionId && spawnDraftIds.has(sessionId)) ||
    Boolean(sessionFile && spawnDraftFiles.has(localPathKey(sessionFile)));
  const evidenceKey = (workspaceId, kind, value) =>
    `${String(workspaceId || "").replace(/^(ws|workspace|history|path):/, "")}\u0000${kind}:${kind === "file" ? localPathKey(value) : value}`;
  const recordPersistedTrace = (tab, workspaceId) => {
    if (tab.sessionId) {
      persistedTraceKeys.add(evidenceKey(workspaceId, "id", tab.sessionId));
    }
    if (tab.sessionFile) {
      persistedTraceKeys.add(evidenceKey(workspaceId, "file", tab.sessionFile));
    }
  };
  const hasPersistedTrace = (tab, workspaceId) => {
    if (tab.unavailable) return true;
    if (typeof tab.title === "string" && tab.title.trim()) return true;
    if (
      tab.sessionFile &&
      persistedTraceKeys.has(evidenceKey(workspaceId, "file", tab.sessionFile))
    ) {
      return true;
    }
    if (tab.sessionId && persistedTraceKeys.has(evidenceKey(workspaceId, "id", tab.sessionId))) {
      return true;
    }
    // Any history row this page loaded for THIS project is a landing trace.
    const wantedProject = String(workspaceId || "").replace(/^(ws|workspace|history|path):/, "");
    for (const row of sidebar.projects || []) {
      const rowProject = normalizedWorkspaceId(row?.registryId || row?.workspaceId);
      if (!rowProject || rowProject !== wantedProject) continue;
      for (const session of row?.sessions || []) {
        // Only real history rows count: provisional and synthetic open-row
        // injections are derived from the open set itself.
        if (!session || session.provisional || session.openSynthetic) continue;
        if (
          (tab.sessionFile && sameLocalPath(session.filePath, tab.sessionFile)) ||
          (tab.sessionId && (session.id === tab.sessionId || session.sessionId === tab.sessionId))
        ) {
          return true;
        }
      }
    }
    return false;
  };
  const clearProjectDraftEvidence = (workspaceId, { keepTabs = [] } = {}) => {
    const prefix = `${String(workspaceId || "").replace(/^(ws|workspace|history|path):/, "")}\u0000`;
    // Evidence lives as long as its open record: records still in this
    // project's open set keep their evidence; everything else is dropped.
    const keepIds = new Set();
    const keepFiles = new Set();
    for (const tab of keepTabs || []) {
      if (tab?.sessionId) keepIds.add(String(tab.sessionId));
      if (tab?.sessionFile) keepFiles.add(localPathKey(tab.sessionFile));
    }
    for (const key of [...persistedTraceKeys]) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest.startsWith("id:") && keepIds.has(rest.slice(3))) continue;
      if (rest.startsWith("file:") && keepFiles.has(rest.slice(5))) continue;
      persistedTraceKeys.delete(key);
    }
  };
  const clearTabDraftEvidence = (workspaceId, { sessionId, sessionFile } = {}) => {
    if (sessionId) persistedTraceKeys.delete(evidenceKey(workspaceId, "id", sessionId));
    if (sessionFile) persistedTraceKeys.delete(evidenceKey(workspaceId, "file", sessionFile));
  };

  /**
   * Tabs that are provably "empty provisional drafts" — never written to disk.
   * A restored record whose file was later deleted is NOT a draft. Only an
   * IDLE draft qualifies, and a running turn never does.
   */
  const draftLeavableTabs = (view, keepSessionId = null, sourceController = controller) => {
    const runtime = sourceController.runtimeBySessionId();
    const workspaceId = sourceController.currentWorkspaceId();
    const isDraft = (tab) => {
      if (
        adoptedNotDraftKeys.has(adoptedKey(workspaceId, tab.sessionId)) ||
        (tab.sessionFile && adoptedNotDraftFiles.has(localPathKey(tab.sessionFile)))
      ) {
        return false;
      }
      // Host landing evidence outranks spawn provenance: a spawned session
      // that ever landed (title, history row, prior present) leaves the draft
      // candidates permanently.
      if (hasPersistedTrace(tab, workspaceId)) {
        recordPersistedTrace(tab, workspaceId);
        return false;
      }
      // With zero landing trace only a trace-less absent/no-path record remains
      // eligible (absentHistoryTabs proves the absence).
      return true;
    };
    return view.tabs
      .filter((tab) => tab.sessionId !== keepSessionId)
      .filter((tab) => runtime[tab.sessionId] !== "working")
      .filter((tab) => !sidebar.isStreaming(tab.sessionFile || ""))
      .filter((tab) => isDraft(tab));
  };

  /**
   * Which of these tabs have NO history file on disk. Pi announces a fresh
   * session's `sessionFile` before the JSONL exists, so the path alone proves
   * nothing: only the host's verified `absent` counts, and an unreadable or
   * `unknown` answer keeps the tab. Tabs without any announced path are absent
   * by definition.
   */
  const absentHistoryTabs = async (tabs, workspaceId = null) => {
    const withFile = tabs.filter((tab) => tab.sessionFile);
    const absent = new Set();
    if (withFile.length > 0) {
      if (!canManage()) return new Set();
      try {
        const reply = await transport.sessionFilesStatus({
          filePaths: withFile.map((tab) => tab.sessionFile),
        });
        for (const entry of reply?.statuses ?? []) {
          if (entry?.state === "absent" && entry?.path) absent.add(localPathKey(entry.path));
          if (entry?.state === "present" && entry?.path) {
            if (workspaceId) {
              persistedTraceKeys.add(evidenceKey(workspaceId, "file", entry.path));
            }
          }
        }
      } catch (error) {
        // Unprovable is not "no history": keep every tab.
        console.warn("[tabs] session file status read failed:", error);
        return new Set();
      }
    }
    return new Set(
      tabs
        .filter((tab) => !tab.sessionFile || absent.has(localPathKey(tab.sessionFile)))
        .map((tab) => tab.sessionId),
    );
  };

  /**
   * Close the empty draft tabs this window is leaving. Reuses the existing tab
   * close (exact-runtime stop, occupancy re-check); a shell that cannot stop
   * runtimes keeps them, and a refused close leaves both the tab and the
   * sidebar placeholder in place. `targetController` lets a background project
   * retire ITS source drafts after a cross-project adoption.
   */
  const retireProvisionalTabs = async ({
    keepSessionId = null,
    targetController = controller,
    // Captured by the switching caller at the successful-adoption commit point;
    // never re-captured here or after any await.
    generation = foregroundActivationGeneration,
  } = {}) => {
    const cancelledResult = () => ({ completed: false });
    const completedResult = () => ({ completed: foregroundActivationGeneration === generation });
    if (!canManage()) return { completed: foregroundActivationGeneration === generation };
    const retirementWorkspaceId = targetController.currentWorkspaceId();
    const initialView = targetController.view();
    const initialActiveSessionId = initialView.activeSessionId;
    const initialRoute = wsClient.getRuntimeTarget();
    const initialRouteSessionId = initialRoute?.sessionId ?? null;
    const initialRouteWorkspaceId = initialRoute?.workspaceId ?? null;
    const initialSidebarFile = sidebar.activeSessionFile;
    /**
     * Async post-await guard: same project, still an idle draft member, the
     * app-level foreground generation unchanged (no reactivation/route/project
     * change since the batch began), and the draft was not newly activated or
     * viewed relative to the batch baseline.
     */
    const stillSafeToRetire = (tab) => {
      if (foregroundActivationGeneration !== generation) return false;
      if (targetController.currentWorkspaceId() !== retirementWorkspaceId) return false;
      const liveView = targetController.view();
      if (!liveView.tabs.some((entry) => entry.sessionId === tab.sessionId)) return false;
      if (
        initialActiveSessionId !== tab.sessionId &&
        targetController.view().activeSessionId === tab.sessionId
      ) {
        return false;
      }
      if (controller.currentWorkspaceId() === retirementWorkspaceId) {
        const foregroundView = controller.view();
        if (
          foregroundView.activeSessionId === tab.sessionId &&
          initialActiveSessionId !== tab.sessionId
        ) {
          return false;
        }
        const route = wsClient.getRuntimeTarget();
        if (
          route?.sessionId === tab.sessionId &&
          normalizedWorkspaceId(route.workspaceId) ===
            normalizedWorkspaceId(retirementWorkspaceId) &&
          !(
            initialRouteSessionId === tab.sessionId &&
            normalizedWorkspaceId(initialRouteWorkspaceId) ===
              normalizedWorkspaceId(retirementWorkspaceId)
          )
        ) {
          return false;
        }
        const shownFile = sidebar.activeSessionFile;
        if (
          shownFile &&
          sameLocalPath(shownFile, tab.sessionFile || tab.sessionId) &&
          !sameLocalPath(initialSidebarFile, shownFile)
        ) {
          return false;
        }
      }
      return draftLeavableTabs(liveView, keepSessionId, targetController).some(
        (entry) => entry.sessionId === tab.sessionId,
      );
    };
    const candidates = draftLeavableTabs(initialView, keepSessionId, targetController);
    if (candidates.length === 0) return completedResult();
    const first = await absentHistoryTabs(candidates, retirementWorkspaceId);
    if (first.size === 0) return completedResult();
    // Check-then-close: the file may have appeared (or the run started) between
    // the answer and the close, so only tabs that are STILL idle and STILL
    // absent are closed.
    const stillThere = draftLeavableTabs(
      targetController.view(),
      keepSessionId,
      targetController,
    ).filter((tab) => first.has(tab.sessionId));
    if (stillThere.length === 0) return completedResult();
    const confirmed = await absentHistoryTabs(stillThere, retirementWorkspaceId);
    // Any foreground activation during the absence probes aborts the batch.
    if (foregroundActivationGeneration !== generation) return cancelledResult();
    const closed = [];
    let cancelled = false;
    for (const tab of stillThere) {
      if (foregroundActivationGeneration !== generation) {
        cancelled = true;
        break;
      }
      if (!confirmed.has(tab.sessionId)) continue;
      if (targetController.runtimeBySessionId()[tab.sessionId] === "working") continue;
      // Guard failure aborts the whole batch: never close a later draft after
      // a re-activation or a refused close (previously reset the token).
      if (!stillSafeToRetire(tab)) {
        cancelled = true;
        break;
      }
      try {
        await targetController.close(tab.sessionId, {
          guard: () => stillSafeToRetire(tab),
        });
      } catch (error) {
        console.warn("[tabs] could not close an empty session:", error);
        cancelled = true;
        break;
      }
      // Only a close that actually removed the record retires the row or the
      // placeholder: a refused close keeps both AND stops this batch. Any
      // interruption marks the batch cancelled so callers skip project-level
      // evidence cleanup.
      const stillMember = targetController
        .view()
        .tabs.some((entry) => entry.sessionId === tab.sessionId);
      if (stillMember) {
        cancelled = true;
        break;
      }
      clearTabDraftEvidence(retirementWorkspaceId, tab);
      if (foregroundActivationGeneration !== generation) {
        // The close itself moved the foreground (e.g. active draft successor);
        // this item is legally closed, the rest of the batch is abandoned.
        closed.push(tab.sessionId);
        cancelled = true;
        break;
      }
      if (
        sidebar.provisionalSession &&
        (sidebar.provisionalSession.sessionId === tab.sessionId ||
          sameLocalPath(sidebar.provisionalSession.filePath, tab.sessionId) ||
          (tab.sessionFile && sameLocalPath(sidebar.provisionalSession.filePath, tab.sessionFile)))
      ) {
        sidebar.retireProvisionalSession();
      }
      closed.push(tab.sessionId);
    }
    if (closed.length > 0) renderView();
    return { completed: !cancelled && foregroundActivationGeneration === generation };
  };

  // Serialized lastWorkspace restore-pointer writes tagged with the switch
  // generation that requested them. A write whose foreground generation is
  // already stale at send time is skipped; one that races a newer switch while
  // in flight is discarded and the current foreground pointer is re-asserted so
  // an old switch can never leave a stale pointer as the final state.
  let lastWorkspacePersistChain = Promise.resolve();
  // Most recent pointer project this queue confirmed written to the host:
  // skipped-before-send repairs consult it so an already-correct pointer is
  // not rewritten again.
  let lastConfirmedPointerWorkspaceId = null;
  // Compensation targets the most recently ADOPTED project only: a temporary
  // entry into another project (provisional doc load) never owns the restore
  // pointer. A write that completed for the adopted project already left the
  // pointer correct; any other (or skipped-before-send) write re-asserts it.
  const repairAdoptedPointer = async (writtenWorkspaceId) => {
    const adoptedProjectId = lastAdoptedProjectId;
    if (!adoptedProjectId) return;
    const confirmed = writtenWorkspaceId ?? lastConfirmedPointerWorkspaceId;
    if (confirmed && normalizedWorkspaceId(confirmed) === normalizedWorkspaceId(adoptedProjectId)) {
      return;
    }
    const repaired = await store.saveLastWorkspaceId(adoptedProjectId).catch(() => null);
    if (!repaired?.ok) {
      console.warn("[tabs] keeping the previous lastWorkspace pointer after repair failed");
      return;
    }
    lastConfirmedPointerWorkspaceId = adoptedProjectId;
  };
  const persistLastWorkspacePointer = ({ workspaceId, generation }) => {
    const run = lastWorkspacePersistChain.then(async () => {
      if (foregroundActivationGeneration !== generation) {
        console.warn("[tabs] stale lastWorkspace pointer write discarded");
        // Skipped before send is the same race as discarded after a completed
        // write: a queued write made stale by an in-project reselect still
        // owes the adopted project's pointer its final re-assertion.
        await repairAdoptedPointer(null);
        return { ok: false, reason: "stale" };
      }
      const saved = await store.saveLastWorkspaceId(workspaceId).catch(() => null);
      if (!saved?.ok) {
        console.warn("[tabs] lastWorkspace pointer update failed; keeping the previous pointer");
        return saved ?? { ok: false };
      }
      lastConfirmedPointerWorkspaceId = workspaceId;
      if (foregroundActivationGeneration !== generation) {
        console.warn("[tabs] stale lastWorkspace pointer write discarded after a newer switch");
        await repairAdoptedPointer(workspaceId);
        return { ok: false, reason: "stale" };
      }
      return saved;
    });
    lastWorkspacePersistChain = run.then(
      () => {},
      () => {},
    );
    return run;
  };

  const buildUi = () => ({
    workspaceId: () => controller.currentWorkspaceId(),
    // Pointer writes are owned by app.js's generation-guarded entry: every
    // app-side project document switch is read-only for lastWorkspace.
    enter: (options) => controller.enterWorkspace({ ...options, persistLastWorkspace: false }),
    recoverMissingTitles: async () => {
      const workspaceId = controller.currentWorkspaceId();
      const missing = controller.view().tabs.filter((tab) => !tab.title && tab.sessionFile);
      for (const tab of missing) {
        try {
          const result = await transport.readSavedSessionTitle(
            workspaceId,
            tab.sessionId,
            tab.sessionFile,
          );
          const current = controller.view().tabs.find((item) => item.sessionId === tab.sessionId);
          if (controller.currentWorkspaceId() !== workspaceId) return;
          if (
            !current ||
            current.title ||
            !sameLocalPath(current.sessionFile, tab.sessionFile) ||
            !result?.title
          )
            continue;
          await controller.noteTitle(tab.sessionId, result.title);
          renderView();
        } catch (error) {
          console.warn("[tabs] saved title recovery failed:", error);
        }
      }
    },
    showSession: async ({ sessionId, sessionFile }) =>
      controller.openSessionIds().has(sessionId)
        ? controller.activate(sessionId, { start: false })
        : controller.addSession({ sessionId, sessionFile: sessionFile || "" }),
    attachSessionFile: async (sessionId, sessionFile) => {
      if (!sessionId || !sessionFile) return;
      const tab = controller
        .view()
        .tabs.find((entry) => entry.sessionId === sessionId && !entry.sessionFile);
      if (!tab) return;
      // A spawn draft's announced path is recorded so its provenance survives
      // until the first JSONL is actually written.
      if (isSpawnDraft(controller.currentWorkspaceId(), sessionId, "")) {
        spawnDraftFiles.add(localPathKey(sessionFile));
        spawnDraftIds.add(sessionId);
      }
      await controller.noteSessionFile(sessionId, sessionFile);
      renderView();
    },
    rebindByFile: async ({ sessionId, sessionFile }) => {
      const stale = controller
        .view()
        .tabs.find(
          (tab) =>
            tab.sessionFile &&
            sameLocalPath(tab.sessionFile, sessionFile) &&
            tab.sessionId !== sessionId,
        );
      if (stale) {
        if (isSpawnDraft(controller.currentWorkspaceId(), stale.sessionId, "")) {
          spawnDraftIds.add(sessionId);
          if (sessionFile) spawnDraftFiles.add(localPathKey(sessionFile));
        }
        await controller.rebindSession(stale.sessionId, { sessionId, sessionFile });
      }
    },
    setSessionTitle: async (workspaceId, sessionId, sessionFile, title, isCurrent = () => true) => {
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (!isCurrent()) return;
          if (controller.currentWorkspaceId() === workspaceId) {
            const tab = controller
              .view()
              .tabs.find(
                (item) =>
                  item.sessionId === sessionId ||
                  (sessionFile && sameLocalPath(item.sessionFile, sessionFile)),
              );
            if (tab) {
              await controller.noteTitle(tab.sessionId, title);
              renderView();
            }
            return;
          }
          const doc = await store.loadProject(workspaceId);
          if (!isCurrent()) return;
          if (controller.currentWorkspaceId() === workspaceId) continue;
          const tab = doc.tabs.find(
            (item) =>
              item.sessionId === sessionId ||
              (sessionFile && sameLocalPath(item.sessionFile, sessionFile)),
          );
          if (!tab || tab.title === title) return;
          const result = await store.saveProject(workspaceId, {
            ...doc,
            tabs: doc.tabs.map((item) => (item === tab ? { ...item, title } : item)),
          });
          if (result.ok) return;
          if (result.reason !== "revision_conflict") throw new Error(result.reason);
        }
        throw new Error("session title changed concurrently");
      } catch (error) {
        console.error("[tabs] session title persistence failed:", error);
      }
    },
    noteTitle: (sessionId, sessionFile) => {
      // Titles come from the sidebar's cached history when it already has the
      // session; otherwise the next reconcile fills it in.
      const cached = [];
      for (const project of sidebar.projects) {
        if (Array.isArray(project?.sessions)) cached.push(...project.sessions);
      }
      const match = cached.find((session) => sameLocalPath(session?.filePath, sessionFile));
      if (match) controller.noteTitle(sessionId, sessionTitle(match));
    },
    render: () => renderView(),
    // A project switch leaves the current project's empty tabs behind.
    retireProvisionalTabs: (options) => retireProvisionalTabs(options),
  });

  return {
    store,
    controller,
    refreshLiveInstances,
    renderTaskSurfaces,
    retireProvisionalTabs,
    refreshProjectMeta,
    setRender,
    buildUi,
    canManage,
    runtimeStateForTab,
    runtimeTargetForTab,
    occupancyFor,
    stopRuntime,
    noteSpawnDraft,
    clearProjectDraftEvidence,
    clearTabDraftEvidence,
    persistLastWorkspacePointer,
    // Persisted landing-evidence keys only (spawn/adopted provenance excluded).
    draftEvidenceCount: () => persistedTraceKeys.size,
    draftEvidenceKeys: () => [...persistedTraceKeys],
    noteAdoptedSession: ({ workspaceId, sessionId, sessionFile } = {}) => {
      // A successful adoption of a non-spawn record makes it NOT a draft forever
      // (a history item later deleted externally must never become a candidate).
      if (!workspaceId || !sessionId) return;
      if (isSpawnDraft(workspaceId, sessionId, sessionFile || "")) return;
      adoptedNotDraftKeys.add(adoptedKey(workspaceId, sessionId));
      if (sessionFile) adoptedNotDraftFiles.add(localPathKey(sessionFile));
    },
    isSnapshotKnown: () => runtimeSnapshotKnown,
  };
}

async function startTabbedSessionTabs() {
  const barRoot = document.getElementById("session-tab-bar");
  const dialogRoot = document.getElementById("tabs-open-dialog");
  const emptyRoot = document.getElementById("tabs-empty-state");
  if (!barRoot || !dialogRoot || !emptyRoot) return;
  const canManage = () => Boolean(transport?.capabilities?.management);
  // Desktop: the daemon DB is the persistence of record, written through the
  // atomic revision-checked op so two windows cannot clobber each other.
  // A paired device currently has NO database write face (Dr. Lin 2026-11-29
  // deferred it), so its set is shell-local UI state, scoped per host — it is
  // deliberately not described or treated as database persistence.
  const hostScope = new URLSearchParams(window.location.search).get(HOST_PARAM) || "local";
  const store = createSessionTabsStore({ canManage, hostScope });
  // The route's project wins; a landing boot falls back to the project recorded
  // at the last exit (P7). Both are resolved through the bounded registry wait:
  // a cached boot must not end with "no project, no tabs".
  const routeProject = await resolveTabsProject(null);
  const project = routeProject || (await resolveTabsProject(await store.loadLastWorkspaceId()));
  if (!project) return;
  tabsProjectRegistryId = canonicalWorkspaceId(project) || null;

  document.body.classList.add("chat-interface-tabs");
  sidebar.setTabsMode(true);

  tabsInterfaceMounted = true;
  const core = createSessionTabsCore({
    project,
    store,
    canManage,
    // Closing the last tab must leave a real empty surface, not a chat that
    // still belongs to the closed session.
    onEmptyActive: async () => {
      tabsEmptyState = true;
      setSessionInfoTabAvailable(false);
      leavePagedHistory();
      clearNavigationIndex();
      clearConversationRenderers();
      widgetMirrorRegistry.handleSessionSwitch([]);
      renderWorkspaceWelcome();
      updateUI();
    },
  });
  const {
    controller,
    refreshLiveInstances,
    retireProvisionalTabs,
    renderTaskSurfaces,
    refreshProjectMeta,
  } = core;
  sessionTabs = controller;
  if (!sessionTabsCore) sessionTabsCore = core;
  const render = () => {
    barRoot.hidden = false;
    const view = controller.view();
    tabBar.render({
      ...view,
      // One projection feeds the tab lights, the project rows and the toolbar:
      // a background session keeps ITS light while another tab is selected, and
      // no surface can disagree with another.
      statusBySessionId: renderTaskSurfaces(view),
      canClose: canManage(),
      // §7: a project another window took over stays on screen, read-only,
      // with the banner's take-back as the way out.
      mirrored: controller.isProjectMirror(controller.currentWorkspaceId()),
    });
    // P5/P7a: a project with no open tab shows its static empty state; the
    // chat surface and composer stay out of the way instead of offering a
    // dead input for a session nobody opened.
    const hasActiveTab = Boolean(view.activeSessionId);
    emptyState.setVisible(!hasActiveTab);
    // ownerDocument: an init continuation may still run after its document was
    // torn down (test teardown, navigation), and must not throw there.
    const body = barRoot.ownerDocument?.body;
    const wasEmptyProject = Boolean(body?.classList.contains("tabs-empty-project"));
    body?.classList.toggle("tabs-empty-project", !hasActiveTab);
    // First tab in an empty project: the composer was hidden while the session
    // adopted, so re-measure now that .input-area is back in layout.
    if (hasActiveTab && wasEmptyProject) resizeComposerInput();
    tabsEmptyState = !hasActiveTab;
    setSessionInfoTabAvailable(hasActiveTab);
    void refreshProjectMeta();
  };

  core.setRender(render);
  const activate = async (sessionId) => {
    tabsEmptyState = false;
    await controller.activate(sessionId);
    // Only a switch that really reached its target discards the empty tab it
    // left behind: a failed or cancelled switch keeps everything. The routing
    // target alone is not enough — it may already name the clicked session
    // from before this call — so a tab the controller marked unavailable also
    // counts as "not reached".
    const reachedTab = controller.view().tabs.find((tab) => tab.sessionId === sessionId);
    if (
      activationReached(wsClient.getRuntimeTarget(), sessionId) &&
      reachedTab &&
      !reachedTab.unavailable
    ) {
      // Capture the ownership generation at this activation's commit point.
      const retireGeneration = foregroundActivationGeneration;
      await retireProvisionalTabs({ keepSessionId: sessionId, generation: retireGeneration });
    }
    // After, not before: selecting a tab that was never started is what spawns
    // its runtime, so a read placed before it cannot see the instance the tab
    // is about to have.
    await refreshLiveInstances();
    render();
  };

  const close = async (sessionId) => {
    const workspaceId = controller.currentWorkspaceId();
    const tab = controller.view().tabs.find((entry) => entry.sessionId === sessionId);
    await refreshLiveInstances();
    await controller.close(sessionId);
    if (tab && !controller.view().tabs.some((entry) => entry.sessionId === sessionId)) {
      core.clearTabDraftEvidence(workspaceId, tab);
    }
    render();
  };

  // A paired device browses here: rename/delete are management ops, so the
  // dialog simply does not render them.
  // The dialog must always follow the project the tab bar currently shows: a
  // project switch after init must not manage the previous project's history.
  const currentTabsProject = () => {
    // The controller holds the CANONICAL id; sidebar rows carry the display id,
    // so a plain `===` misses and the dialog would query the previous project.
    const workspaceId = controller.currentWorkspaceId();
    return sidebar.projects.find((item) => workspaceIdsMatch(item, workspaceId)) || project;
  };
  const openDialogNow = () => {
    const active = currentTabsProject();
    void openSessionDialog.open({
      workspaceId: canonicalWorkspaceId(active ?? project),
      openSessionIds: controller.openSessionIds(),
      openSessionFiles: controller.openSessionFiles(),
    });
  };

  // §6: a mirrored project is not this window's to act on. Every entry that
  // would act on it (Open, New — tab bar, empty state, row menu) selects the
  // session the mirror shows first — the same take-back as a tab click — and
  // only a proven take-back continues. A refused one (host error, cancelled
  // leave) keeps the mirror: acting there would give the project a second
  // controller. An empty project has no session to select and no runtime to
  // take back, so it is not gated.
  const takeBackMirroredProject = async () => {
    const workspaceId = controller.currentWorkspaceId();
    const sessionId = controller.view().activeSessionId;
    // An empty project has no session to select: nothing of it is held here.
    if (!sessionId || !controller.isProjectMirror(workspaceId)) return true;
    await activate(sessionId);
    return !controller.isProjectMirror(workspaceId);
  };

  // Dr. Lin 2026-12-10: activation is the way back. This window's own focus is
  // the only trigger — a hidden-but-connected window is not the user's — and a
  // focus arriving mid-select must not queue a second one. A refused take-back
  // leaves the mirror painted; the next focus tries again.
  let focusTakeBackInFlight = false;
  window.addEventListener("focus", () => {
    if (focusTakeBackInFlight) return;
    if (!controller.isProjectMirror(controller.currentWorkspaceId())) return;
    focusTakeBackInFlight = true;
    void takeBackMirroredProject()
      .catch((error) => console.warn("[tabs] focus take-back failed:", error))
      .finally(() => {
        focusTakeBackInFlight = false;
      });
  });
  const openDialog = async () => {
    await tabsProjectEntry;
    if (!(await takeBackMirroredProject())) return;
    openDialogNow();
  };

  const newTab = async () => {
    if (!(await takeBackMirroredProject())) return;
    const before = wsClient.getRuntimeTarget()?.sessionId ?? null;
    await newSession();
    const target = wsClient.getRuntimeTarget();
    if (!target?.sessionId || target.sessionId === before) return;
    controller.addSession({
      sessionId: target.sessionId,
      sessionFile: mirrorActiveSessionFile || "",
    });
    await controller.activate(target.sessionId, { start: false });
    // The brand-new runtime is idle, and only the live list can say so.
    await refreshLiveInstances();
    render();
  };

  // The project row's menu entries (tabs mode): the tab bar's two actions,
  // scoped to the row's project. The click is not allowed to answer for any
  // other project, so it (1) lets a switch already in flight land first — the
  // row can stop being current while that happens —, (2) enters the row's
  // project through the same serialized switch a row click uses, and (3) runs
  // only on a proven target. A refused or overtaken switch runs nothing.
  const forProjectRow = async (workspace, action) => {
    const isCurrent = () => workspaceIdsMatch(workspace, controller.currentWorkspaceId());
    await tabsProjectEntry;
    if (!isCurrent()) {
      await enterTabsProject(workspace);
      await tabsProjectEntry;
      if (!isCurrent()) return;
    }
    // The row may be this window's own mirrored project: the take-back has to
    // land before the action spawns or lists on another window's tab set.
    if (!(await takeBackMirroredProject())) return;
    await action();
  };

  const tabBar = createSessionTabBar({
    root: barRoot,
    t,
    onActivate: (sessionId) => void activate(sessionId),
    onClose: (sessionId) => void close(sessionId),
    onOpen: openDialog,
    onNew: () => void newTab(),
  });
  const emptyState = createChatEmptyState({
    root: emptyRoot,
    t,
    onOpen: () => void openDialog(),
    onNew: () => void newTab(),
  });

  const openSessionDialog = createOpenSessionDialog({
    root: dialogRoot,
    t,
    canManage: canManage(),
    listSessions: (workspaceId) => transport.workspaceSessions(workspaceId),
    renameSession: (filePath, name) => transport.sessionRename(filePath, name),
    deleteSession: (filePaths) => transport.sessionDeletePermanent(filePaths),
    onOpen: (session) => {
      openSessionDialog.close();
      void (async () => {
        await controller.openSession({
          sessionId: session.id,
          sessionFile: session.filePath,
          title: sessionTitle(session),
        });
        // Reading the live runtime list is what turns the activated tab's state
        // from "unknown" into "idle" (Dr. Lin field report 2026-11-30) — and it
        // must happen AFTER the open: a session nobody has opened has no runtime
        // row yet, so a read placed before the open finds nothing and the tab
        // the user just opened keeps no ring.
        await refreshLiveInstances();
        render();
      })();
    },
  });

  sessionTabsUi = {
    ...core.buildUi(),
    newTab,
    openProjectSession: (workspace) => forProjectRow(workspace, openDialogNow),
    newProjectSession: (workspace) => forProjectRow(workspace, newTab),
  };
  // Facts first: the transcript this project paints must be described by the
  // same fact version the surfaces will confirm.
  await refreshLiveInstances();
  // Startup restore is the first foreground builder: there is no prior
  // foreground ownership to protect (UI is not ready yet), so this read
  // intentionally takes no commitGuard.
  await controller.enterWorkspace({
    workspaceId: canonicalWorkspaceId(project),
    cwd: project.path,
    // Restore semantics (spec P7): the active tab of the restored project is
    // started/reattached; every other restored tab stays lazy.
    startActive: true,
    persistLastWorkspace: false,
  });
  noteAdoptedProject(canonicalWorkspaceId(project));
  void core.persistLastWorkspacePointer({
    workspaceId: canonicalWorkspaceId(project),
    generation: foregroundActivationGeneration,
  });
  // Same reason as the history-open path: the restored active tab is idle only
  // once this launch has read the live runtime list.
  await refreshLiveInstances();
  render();
  void sessionTabsUi.recoverMissingTitles();
  // Cold start through landing lands in a NEW document: the adoption-time hook
  // never runs there, so the restored active session must ask for its run facts
  // here — otherwise the interruption notice never appears on a real relaunch.
  const restored = controller.view();
  const restoredTab = restored.tabs.find((tab) => tab.sessionId === restored.activeSessionId);
  if (restoredTab) {
    void surfaceRestoreNotice(
      {
        // Host-bound identity: the run facts are stored under the raw uuid, not
        // the sidebar's `ws:` display id.
        workspaceId: canonicalWorkspaceId(project),
        sessionId: restoredTab.sessionId,
      },
      restoredTab.sessionFile || "",
    );
    return;
  }
  // A workspace-only route (`/workspaces/<id>`, no session segment) is an
  // empty project page: this document boots with no runtime target, so the
  // path, sidebar highlight, toolbar and panels must come from the registry
  // row. Display only — reloading is not a transition, so nothing binds again
  // and no session is opened (Dr. Lin field re-test 2026-12-04).
  if (workspaceIdFromWorkspaceOnlyRoute()) {
    await applyWorkspaceForeground(project);
    showEmptyTabsProject();
  }
}

/** The session file for a runtime target, from what this page already knows. */
function sessionFileForRuntimeTarget(target) {
  if (!target?.sessionId) return "";
  const direct = mirrorActiveSessionFile || activeUiSessionFile;
  if (direct) return direct;
  const tab = sessionTabs?.view().tabs.find((item) => item.sessionId === target.sessionId);
  if (tab?.sessionFile) return tab.sessionFile;
  for (const project of sidebar.projects) {
    const row = (project?.sessions || []).find(
      (session) => session?.id === target.sessionId || session?.sessionId === target.sessionId,
    );
    if (row?.filePath) return row.filePath;
  }
  return "";
}

/** The same read-only row projection for every classic sidebar row. */
function classicSessionRowProjection(session, project) {
  const controller = sessionTabs;
  const core = sessionTabsCore;
  if (!controller || !core || tabsInterfaceMounted || !session) return null;
  const workspaceId =
    canonicalWorkspaceId(project) || canonicalWorkspaceId({ workspaceId: session.workspaceId });
  if (!workspaceId) return null;
  const isCurrentProject = controller.currentWorkspaceId() === workspaceId;
  const view = isCurrentProject ? controller.view() : null;
  const published = sidebar.tabsProjectMeta.openSets?.get(project?.workspaceId || "") ?? null;
  const tabs = view ? view.tabs : published?.tabs || [];
  const openTab = findOpenTab(tabs, session);
  const sessionId = openTab?.sessionId || session?.id || session?.sessionId || "";
  const sessionFile = openTab?.sessionFile || session?.filePath || "";
  const opened = Boolean(openTab);
  const taskIdentity = { workspaceId, sessionId, sessionFile };
  // Open rows use the task projection exactly like a tab light (the snapshot
  // default idle included); an unopened history row only when the projection
  // has a fact of its own, else the sidebar attention/unread sets remain the
  // source.
  const taskState =
    (sessionId || sessionFile) && (opened || taskStatus.hasSessionFacts(taskIdentity))
      ? taskStatus.sessionState(taskIdentity)
      : null;
  const attention = sidebar.attentionFor(session?.filePath);
  const legacyState =
    attention === "waiting"
      ? "waiting"
      : attention === "failed"
        ? "failed"
        : opened && sidebar.isStreaming(session?.filePath)
          ? "working"
          : sidebar.isUnread(session?.filePath)
            ? "unread"
            : null;
  const target = wsClient.getRuntimeTarget();
  // The grey idle light belongs to the truly adopted current session only:
  // the routing target, the tab record's active id and the successful
  // activation all have to name it.
  const currentAdopted = Boolean(
    openTab &&
      view &&
      view.activeSessionId === openTab.sessionId &&
      target?.sessionId === openTab.sessionId &&
      (!target?.workspaceId || target.workspaceId === workspaceId) &&
      activatedSession?.sessionId === openTab.sessionId &&
      activatedSession?.workspaceId === workspaceId,
  );
  const instance = openTab
    ? tabsRuntimeInstance(openTab.sessionId, openTab.sessionFile || sessionFile)
    : null;
  const idleConfirmed = Boolean(
    core.isSnapshotKnown() &&
      instance &&
      instance.streaming !== true &&
      !sidebar.isStreaming(openTab.sessionFile || sessionFile),
  );
  const projection = projectSessionRow({
    session: { ...session, id: session?.id ?? openTab?.sessionId },
    tabs,
    taskState,
    legacyState,
    current: currentAdopted,
    idleConfirmed,
  });
  // A confirmed stop turns the light off but keeps the open tint and leaves
  // the underlying attention/unread state untouched for the next run.
  if (sessionFile && sessionStoppedBanner.isStopped(sessionFile)) {
    return { ...projection, state: null };
  }
  return projection;
}

/** One-shot controller for closing a background project's session. */
function createBackgroundSessionTabController(core, project) {
  const canManage = () => Boolean(transport?.capabilities?.management);
  let controller = null;
  const fileOf = (sessionId) =>
    controller?.view().tabs.find((tab) => tab.sessionId === sessionId)?.sessionFile || "";
  controller = createSessionTabController({
    store: core.store,
    // Background activation records the successor id; it never starts or
    // adopts a runtime in this window.
    activateSession: async () => {},
    runtimeStateFor: (sessionId) => core.runtimeStateForTab(sessionId, fileOf(sessionId)),
    runtimeTargetFor: (sessionId) => core.runtimeTargetForTab(sessionId, fileOf(sessionId)),
    occupancyFor: core.occupancyFor,
    stopRuntime: core.stopRuntime,
    notify: tabsNotify,
    canCloseRuntime: canManage,
    onEmptyActive: null,
    getCwd: () => project?.path || "",
  });
  return controller;
}

function renderClassicSessionRows() {
  const core = sessionTabsCore;
  if (!core || tabsInterfaceMounted) return;
  core.renderTaskSurfaces(core.controller.view());
  sidebar.render();
  return core.refreshProjectMeta();
}

/** Cold start (classic): expand only the active session's project. Other
 * projects with stored open sets stay collapsed — their open-count badge is
 * the visible hint (Dr. Lin 2026-12-21: expanding them all was noisy). */
function expandProjectsWithOpenSessions() {
  const controller = sessionTabs;
  const liveWorkspaceId = controller?.currentWorkspaceId?.() ?? null;
  const activeSessionId = controller?.view?.()?.activeSessionId ?? null;
  if (!liveWorkspaceId || !activeSessionId) return;
  const row = tabsProjectRow(liveWorkspaceId);
  if (row) {
    sidebar.setWorkspaceExpanded(row, true);
    sidebar.render();
  }
}

/** Open/landing events expand one project row once; later folds are user-owned. */
function expandProjectRow(workspaceId) {
  const row = tabsProjectRow(workspaceId);
  if (!row) return false;
  sidebar.setWorkspaceExpanded(row, true);
  return true;
}

/** Classic row selection: open in the shared set, route through the controller. */
async function openClassicSession(session, project, options = {}) {
  const core = sessionTabsCore;
  const controller = sessionTabs;
  if (!core || !controller || tabsInterfaceMounted || chatInterfaceMode.isTabs()) {
    return handleSessionSelect(session, project, options);
  }
  if (!session?.filePath) return handleSessionSelect(session, project, options);
  const owner =
    project ||
    sidebar.projects.find((item) =>
      (item?.sessions || []).some((row) => sameLocalPath(row?.filePath, session.filePath)),
    ) ||
    null;
  const workspaceId =
    canonicalWorkspaceId(owner) || canonicalWorkspaceId({ workspaceId: session.workspaceId });
  if (!workspaceId) return handleSessionSelect(session, project, options);
  const sourceWorkspaceId = controller.currentWorkspaceId();
  const sourceProject =
    (sourceWorkspaceId &&
      sidebar.projects.find((item) => workspaceIdsMatch(item, sourceWorkspaceId))) ||
    null;
  const sourceCwd =
    sourceProject?.path || foregroundWorkspacePath || getCurrentWorkspacePath() || "";
  const enteredTarget = controller.currentWorkspaceId() !== workspaceId;
  const switchingProject = Boolean(
    enteredTarget && sourceWorkspaceId && sourceWorkspaceId !== workspaceId,
  );
  // Click-time ownership for the whole request: every await→commit point
  // (provisional entry, adoption, failed-switch rollback) is judged against
  // whether another path took the foreground after this click, never against
  // a freshly recaptured scene.
  const requestOwnership = captureForegroundOwnership();
  if (enteredTarget) {
    // Provisional entry only: the restore pointer (lastWorkspace) and the
    // source retirement are committed after the switch is proven adopted.
    const entered = await controller.enterWorkspace({
      workspaceId,
      cwd: owner?.path || session?.cwd || "",
      startActive: false,
      persistLastWorkspace: false,
      commitGuard: requestOwnership.owns,
    });
    if (entered === null || !requestOwnership.owns()) return controller.view();
    noteForegroundActivation();
    requestOwnership.noteOwnCommit();
  }
  let openedView = null;
  const sessionId =
    findOpenTab(controller.view().tabs, session)?.sessionId ??
    session.id ??
    session.sessionId ??
    session.filePath;
  try {
    await controller.openSession({
      sessionId,
      sessionFile: session.filePath,
      title: sessionTitle(session),
      routeOptions: {
        ...(options?.entryId ? { entryId: options.entryId } : null),
        requestOwnership,
      },
    });
    openedView = controller.view();
  } catch (error) {
    console.warn("[tabs] classic open failed:", error);
    openedView = controller.view();
  }
  const activeTab = openedView?.tabs.find((tab) => tab.sessionId === openedView.activeSessionId);
  const routeTarget = wsClient.getRuntimeTarget();
  // Unified adoption proof: the controller is on the requested project and the
  // live routing target names the ACTIVE tab's workspace and session — a
  // failed switch that leaves another project's same-id target is not adopted.
  const adopted = Boolean(
    activeTab &&
      !activeTab.unavailable &&
      controller.currentWorkspaceId() === workspaceId &&
      routeTarget?.workspaceId &&
      normalizedWorkspaceId(routeTarget.workspaceId) === normalizedWorkspaceId(workspaceId) &&
      routeTarget.sessionId === activeTab.sessionId &&
      (activeTab.sessionId === sessionId ||
        sameLocalPath(activeTab.sessionFile, session.filePath) ||
        findOpenTab([activeTab], session)),
  );
  if (!adopted) {
    // A newer foreground path took over after this click: abandon the failed
    // request quietly, without rollback, render or another failure notice.
    if (!requestOwnership.owns()) return controller.view();
    // One failed switch commits nothing: the controller returns to the source
    // project document and lastWorkspace was never written for the target.
    // The rollback read shares the click-time credential: a takeover while
    // the source document read is in flight makes its commitGuard refuse.
    if (switchingProject && sourceWorkspaceId) {
      const rolledBack = await controller.enterWorkspace({
        workspaceId: sourceWorkspaceId,
        cwd: sourceCwd,
        startActive: false,
        persistLastWorkspace: false,
        commitGuard: requestOwnership.owns,
      });
      if (rolledBack === null || !requestOwnership.owns()) return controller.view();
      noteForegroundActivation();
      requestOwnership.noteOwnCommit();
    }
    await core.refreshLiveInstances();
    renderClassicSessionRows();
    return controller.view();
  }
  if (!requestOwnership.owns()) return controller.view();
  // The single ownership generation for this switch: captured here at the
  // adoption commit point and threaded through pointer + retirement.
  const commitGeneration = foregroundActivationGeneration;
  // Commit point (adoption proven): 1) controller already holds the target
  // project document; 2) persist the restore pointer (best-effort, generation
  // tagged so an old write can never overwrite a newer foreground state);
  // 3) retire source drafts under the same captured generation.
  if (enteredTarget) {
    await core.persistLastWorkspacePointer({ workspaceId, generation: commitGeneration });
  }
  if (switchingProject && sourceWorkspaceId) {
    const background = createBackgroundSessionTabController(core, sourceProject);
    await background.enterWorkspace({
      workspaceId: sourceWorkspaceId,
      cwd: sourceCwd,
      startActive: false,
      persistLastWorkspace: false,
    });
    const retired = await core.retireProvisionalTabs({
      targetController: background,
      generation: commitGeneration,
    });
    // Evidence cleanup belongs to the same ownership generation: a cancelled
    // retirement skips cleanup entirely, and a completed one re-reads the
    // project's current open set at cleanup time instead of a stale snapshot.
    if (retired?.completed && foregroundActivationGeneration === commitGeneration) {
      const sourceDoc = await core.store.loadProjectStrict(sourceWorkspaceId).catch(() => null);
      if (sourceDoc && foregroundActivationGeneration === commitGeneration) {
        core.clearProjectDraftEvidence(sourceWorkspaceId, { keepTabs: sourceDoc.tabs });
      }
    }
  } else {
    await core.retireProvisionalTabs({
      keepSessionId: activeTab.sessionId,
      generation: commitGeneration,
    });
  }
  await core.refreshLiveInstances();
  expandProjectRow(workspaceId);
  renderClassicSessionRows();
  return controller.view();
}

/** Right-click Close: re-check membership/capability, stop exactly, drop the row. */
async function closeClassicSession(session, project) {
  const core = sessionTabsCore;
  const controller = sessionTabs;
  if (!core || !controller || tabsInterfaceMounted || !session?.filePath) return;
  if (!transport?.capabilities?.management) return;
  const owner =
    project ||
    sidebar.projects.find((item) =>
      (item?.sessions || []).some((row) => sameLocalPath(row?.filePath, session.filePath)),
    ) ||
    null;
  const workspaceId =
    canonicalWorkspaceId(owner) || canonicalWorkspaceId({ workspaceId: session.workspaceId });
  if (!workspaceId) return;
  if (controller.currentWorkspaceId() === workspaceId) {
    const view = controller.view();
    const tab =
      findOpenTab(view.tabs, session) ||
      view.tabs.find(
        (entry) =>
          entry.sessionId === session.sessionId ||
          sameLocalPath(entry.sessionFile, session.filePath),
      );
    if (!tab) return;
    await core.refreshLiveInstances();
    // The async refresh may have let a project switch or another close land:
    // re-check the project and membership before closing anything.
    if (controller.currentWorkspaceId() !== workspaceId) return;
    const freshTab =
      findOpenTab(controller.view().tabs, session) ||
      controller.view().tabs.find((entry) => entry.sessionId === tab.sessionId);
    if (!freshTab) return;
    await controller.close(freshTab.sessionId);
    if (!controller.view().tabs.some((entry) => entry.sessionId === freshTab.sessionId)) {
      core.clearTabDraftEvidence(workspaceId, freshTab);
    }
    await core.refreshLiveInstances();
    renderClassicSessionRows();
    return;
  }
  const background = createBackgroundSessionTabController(core, owner);
  await background.enterWorkspace({
    workspaceId,
    cwd: owner?.path || "",
    startActive: false,
    // A background project's close never moves this window's lastWorkspace.
    persistLastWorkspace: false,
  });
  if (background.currentWorkspaceId() !== workspaceId) return;
  const tab = findOpenTab(background.view().tabs, session);
  if (!tab) return;
  await core.refreshLiveInstances();
  const freshTab =
    findOpenTab(background.view().tabs, session) ||
    background.view().tabs.find((entry) => entry.sessionId === tab.sessionId);
  if (!freshTab) return;
  await background.close(freshTab.sessionId);
  if (!background.view().tabs.some((entry) => entry.sessionId === freshTab.sessionId)) {
    core.clearTabDraftEvidence(workspaceId, freshTab);
  }
  await core.refreshLiveInstances();
  renderClassicSessionRows();
}

async function startClassicSessionTabs() {
  const canManage = () => Boolean(transport?.capabilities?.management);
  const hostScope = new URLSearchParams(window.location.search).get(HOST_PARAM) || "local";
  const store = createSessionTabsStore({ canManage, hostScope });
  const routeProject = await resolveTabsProject(null);
  const project = routeProject || (await resolveTabsProject(await store.loadLastWorkspaceId()));
  if (!project) return;
  const core = createSessionTabsCore({
    project,
    store,
    canManage,
    // All tabs closed: clear the chat, paged history, navigation index and old
    // panels; cancel the current row and paint the project's static welcome.
    onEmptyActive: async () => {
      tabsEmptyState = true;
      setSessionInfoTabAvailable(false);
      leavePagedHistory();
      clearNavigationIndex();
      clearConversationRenderers();
      widgetMirrorRegistry.handleSessionSwitch([]);
      sidebar.setActive(null);
      renderWorkspaceWelcome();
      updateUI();
    },
  });
  sessionTabsCore = core;
  sessionTabs = core.controller;
  sessionTabsUi = { ...core.buildUi() };
  core.setRender(renderClassicSessionRows);
  sidebar.setSessionRowProjection(classicSessionRowProjection);
  sidebar.openedTabsFor = (row) => {
    const workspaceId = canonicalWorkspaceId(row);
    if (!workspaceId || core.controller.currentWorkspaceId() !== workspaceId) return null;
    return core.controller.view().tabs;
  };
  sidebar.canCloseSession = () => Boolean(transport?.capabilities?.management);
  sidebar.onCloseSession = (session, rowProject) => {
    void closeClassicSession(session, rowProject);
  };
  await core.refreshProjectMeta();
  // Startup restore is the first foreground builder: there is no prior
  // foreground ownership to protect (UI is not ready yet), so this read
  // intentionally takes no commitGuard.
  await core.controller.enterWorkspace({
    workspaceId: canonicalWorkspaceId(project),
    cwd: project.path,
    startActive: false,
    persistLastWorkspace: false,
  });
  await core.refreshLiveInstances();
  const routeTarget = wsClient.getRuntimeTarget();
  const explicitRoute = Boolean(
    routeTarget?.workspaceId &&
      routeTarget?.sessionId &&
      workspaceIdsMatch(project, routeTarget.workspaceId),
  );
  if (explicitRoute) {
    await syncSessionTabsAfterAdoption(routeTarget, sessionFileForRuntimeTarget(routeTarget));
  } else {
    const view = core.controller.view();
    const active = view.tabs.find((tab) => tab.sessionId === view.activeSessionId);
    if (active?.sessionFile) {
      await handleSessionSelect({ filePath: active.sessionFile, cwd: project.path || "" }, project);
    }
  }
  await core.refreshLiveInstances();
  renderClassicSessionRows().then(() => expandProjectsWithOpenSessions());
  void sessionTabsUi.recoverMissingTitles?.();
  if (core.controller.view().activeSessionId === null && workspaceIdFromWorkspaceOnlyRoute()) {
    // The workspace-only foreground bind updates the adopted project and
    // writes the pointer through the guarded entry; the empty project renders
    // its static welcome page (same path as closing the last tab).
    await applyWorkspaceForeground(project);
    showEmptyTabsProject();
  } else {
    const startupWorkspaceId = canonicalWorkspaceId(project);
    noteAdoptedProject(startupWorkspaceId);
    void core.persistLastWorkspacePointer({
      workspaceId: startupWorkspaceId,
      generation: foregroundActivationGeneration,
    });
  }
}

async function reconcilePreferencesOnce() {
  if (preferencesReconciled || !nativeAvailable()) return;
  preferencesReconciled = true;
  const outcome = await reconcileRenderPreferences({
    client: preferencesClient,
    entries: [
      {
        key: PREFERENCE_KEYS.theme,
        readCache: () => getCurrentTheme(),
        apply: (value) => applyTheme(String(value)),
      },
      {
        key: PREFERENCE_KEYS.locale,
        readCache: () => getLanguagePreference(),
        apply: (value) => void setLocale(String(value)),
      },
      {
        key: PREFERENCE_KEYS.chatFontSize,
        readCache: () => chatFontSizeLevel,
        apply: (value) => setChatFontSizeLevel(value),
      },
      {
        key: PREFERENCE_KEYS.previewFontSize,
        readCache: () => previewFontSizeLevel,
        apply: (value) => setPreviewFontSizeLevel(value),
      },
      {
        key: PREFERENCE_KEYS.previewTheme,
        readCache: () => previewThemeMode,
        apply: (value) => setPreviewThemeMode(value),
      },
      {
        key: PREFERENCE_KEYS.markdownFontSize,
        readCache: () => markdownFontSizeLevel,
        apply: (value) => setMarkdownFontSizeLevel(value),
      },
      {
        key: PREFERENCE_KEYS.markdownTheme,
        readCache: () => markdownThemeMode,
        apply: (value) => setMarkdownThemeMode(value),
      },
      {
        key: PREFERENCE_KEYS.terminalFontSize,
        readCache: () => terminalFontSizeLevel,
        apply: (value) => setTerminalFontSizeLevel(value),
      },
      {
        key: PREFERENCE_KEYS.terminalThemeMode,
        readCache: () => terminalThemeMode,
        apply: (value) => setTerminalThemeMode(value),
      },
      {
        key: PREFERENCE_KEYS.terminalScrollbackLimit,
        readCache: () => terminalScrollbackLimit,
        apply: (value) => setTerminalScrollbackLimit(value),
      },
      {
        key: PREFERENCE_KEYS.terminalSmoothScrollDuration,
        readCache: () => terminalSmoothScrollDuration,
        apply: (value) => setTerminalSmoothScrollDuration(value),
      },
      {
        key: PREFERENCE_KEYS.terminalWebglRenderer,
        readCache: () =>
          typeof webglRendererEnabled === "boolean" ? webglRendererEnabled : undefined,
        apply: (value) => setTerminalWebglRenderer(value),
      },
    ],
  });
  if (!outcome.ok) console.warn("[App] preference reconcile skipped:", outcome.reason);
  await reconcileAgentPreferences();
}

// Agent settings dual-track (same contract as SPEC §6.2): the DB is the
// durable truth for the show-thinking pref; the thinking level mirror is
// restored into Pi's own settings.json best-effort (fresh install / another
// machine adopts it). Auto-compaction has no DB track: Pi's settings.json is
// its global truth, written by the toggle via the config bridge.
async function reconcileAgentPreferences() {
  if (!preferencesClient.available()) return;
  try {
    const showThinking = await preferencesClient.get(PREFERENCE_KEYS.showThinking);
    if (typeof showThinking === "boolean") {
      applyShowThinking(showThinking);
    } else {
      // First run: lift the existing localStorage cache into the DB.
      const cached = localStorage.getItem("pi-studio-show-thinking") !== "false";
      await preferencesClient.set(PREFERENCE_KEYS.showThinking, cached);
    }
    const thinkingLevel = await preferencesClient.get(PREFERENCE_KEYS.agentThinkingLevel);
    if (THINKING_LEVELS.includes(thinkingLevel)) {
      currentDefaultThinkingLevel = thinkingLevel;
      renderThinkingEffort(thinkingLevel, {
        thinkingSteps: thinkingEffortSteps,
        thinkingMarker: thinkingEffortMarker,
        thinkingName: thinkingEffortName,
      });
      await rpcCommand({ type: "set_default_thinking_level", level: thinkingLevel }, null, true);
    }
  } catch (error) {
    console.warn("[App] agent preference reconcile failed:", error);
  }
}

function buildThemeGrid() {
  renderThemeGrid(themeGrid, {
    current: getCurrentTheme(),
    onSelect: (id, btn, event) => {
      // User-initiated theme change: render + cookie now, DB mirror for
      // durability across restarts and machines (SPEC §6.2 step 3).
      void saveUserRenderPreference({
        client: preferencesClient,
        key: PREFERENCE_KEYS.theme,
        value: id,
        apply: () => applyTheme(id, { origin: { x: event.clientX, y: event.clientY } }),
      });
      // Re-apply the terminal theme to every live xterm instance, honoring
      // the themeMode preference (forced light/dark ignore the Picot theme).
      const xtermTheme = resolveTerminalTheme(terminalThemeMode);
      for (const entry of terminalClient.tabs.values()) {
        entry.tab?.setTheme?.(xtermTheme);
      }
      themeGrid.querySelectorAll(".theme-swatch").forEach((s) => {
        s.classList.remove("active");
      });
      btn.classList.add("active");
    },
  });
}

function refreshUsageIframeLocale() {
  const iframe = document.querySelector(".settings-usage-iframe");
  if (!iframe?.contentWindow) return;
  iframe.contentWindow.location.reload();
}

function buildLanguageSelector() {
  if (!languageSelect) return;
  const current = getLanguagePreference();
  languageSelect.replaceChildren();

  for (const lang of LANGUAGES) {
    const option = document.createElement("option");
    option.value = lang.value;
    option.textContent = lang.nativeLabel ?? t(lang.labelKey);
    option.selected = current === lang.value;
    languageSelect.append(option);
  }
}

async function handleLanguageSelectChange() {
  languageSelect.disabled = true;
  try {
    // User-initiated locale change: render + cookie now, DB mirror for
    // durability across restarts and machines (SPEC §6.2 step 3).
    await saveUserRenderPreference({
      client: preferencesClient,
      key: PREFERENCE_KEYS.locale,
      value: languageSelect.value,
      apply: (preference) => setLocale(preference),
    });
    buildLanguageSelector();
    refreshUsageIframeLocale();
  } finally {
    languageSelect.disabled = false;
  }
}

languageSelect?.addEventListener("change", handleLanguageSelectChange);

// Launch-mode choice: writes the preference only. The running window keeps the
// mode it sampled at attach (§5.1) — no hot switch, no restart of any runtime.
// The setup-time read runs before the host handshake, when the DB is not
// reachable and only shell storage can answer, so openSettings re-reads.
const chatInterfaceModeSelect = setupChatInterfaceModeSelect({
  select: document.getElementById("settings-chat-interface-mode"),
  note: document.getElementById("settings-chat-interface-mode-note"),
  client: preferencesClient,
  t,
  canPersist: canPersistUiPreference,
});

// ── Terminal preferences (Settings → General) ───────────────────────────
function applyTerminalThemeToAllTabs() {
  const theme = resolveTerminalTheme(terminalThemeMode);
  for (const entry of terminalClient.tabs.values()) {
    entry.tab?.setTheme?.(theme);
  }
}

function applyTerminalPreferencesToAllTabs(prefs) {
  for (const entry of terminalClient.tabs.values()) {
    entry.tab?.applyPreferences?.(prefs);
  }
}

// ── Appearance: live application + selectors ──────────────────────────

function currentPicotThemeIsDark() {
  const themeId = document.documentElement.getAttribute("data-theme") || getCurrentTheme();
  return themes[themeId]?.dark ?? true;
}

/**
 * Mirror the appearance state onto the document (font variables, forced
 * preview theme attribute) and swap the CodeMirror highlight palette.
 */
function applyAppearanceDom() {
  const picotThemeIsDark = currentPicotThemeIsDark();
  applyAppearanceToDom({
    chatFontSize: chatFontSizeLevel,
    previewFontSize: previewFontSizeLevel,
    markdownFontSize: markdownFontSizeLevel,
    previewTheme: previewThemeMode,
    markdownTheme: markdownThemeMode,
    picotThemeIsDark,
  });
  // The editor takes the theme id itself: named themes pin their own chrome,
  // "follow" resolves against the active Picot theme.
  setEditorHighlightTheme(previewThemeMode, picotThemeIsDark);
}

// data-theme is written asynchronously inside View Transitions (and by the OS
// scheme fallback in themes.js), so the preview highlight must follow it no
// matter which path changed it — re-resolve on every attribute change.
new MutationObserver(() => applyAppearanceDom()).observe(document.documentElement, {
  attributeFilter: ["data-theme"],
});

// Render + cookie are applied by the caller; mirror into the DB truth so the
// value survives restarts and other machines (same contract as ui.theme).
function persistAppearancePreference(key, value) {
  void saveUserRenderPreference({ client: preferencesClient, key, value, apply: () => {} });
}

function setChatFontSizeLevel(level) {
  chatFontSizeLevel = normalizeFontLevel(level);
  saveAppearanceCookie({ chatFontSize: chatFontSizeLevel });
  persistAppearancePreference(PREFERENCE_KEYS.chatFontSize, chatFontSizeLevel);
  applyAppearanceDom();
}

function setPreviewFontSizeLevel(level) {
  previewFontSizeLevel = normalizeFontLevel(level);
  saveAppearanceCookie({ previewFontSize: previewFontSizeLevel });
  persistAppearancePreference(PREFERENCE_KEYS.previewFontSize, previewFontSizeLevel);
  applyAppearanceDom();
}

function setPreviewThemeMode(mode) {
  previewThemeMode = normalizePreviewThemeMode(mode);
  saveAppearanceCookie({ previewTheme: previewThemeMode });
  persistAppearancePreference(PREFERENCE_KEYS.previewTheme, previewThemeMode);
  applyAppearanceDom();
}

function setMarkdownFontSizeLevel(level) {
  markdownFontSizeLevel = normalizeFontLevel(level);
  saveAppearanceCookie({ markdownFontSize: markdownFontSizeLevel });
  persistAppearancePreference(PREFERENCE_KEYS.markdownFontSize, markdownFontSizeLevel);
  applyAppearanceDom();
}

function setMarkdownThemeMode(mode) {
  markdownThemeMode = normalizeMarkdownThemeId(mode);
  saveAppearanceCookie({ markdownTheme: markdownThemeMode });
  persistAppearancePreference(PREFERENCE_KEYS.markdownTheme, markdownThemeMode);
  applyAppearanceDom();
}

function setTerminalFontSizeLevel(level) {
  terminalFontSizeLevel = normalizeFontLevel(level);
  terminalFontSize = TERMINAL_FONT_SIZE_PX[terminalFontSizeLevel];
  saveAppearanceCookie({ terminalFontSize: terminalFontSizeLevel });
  persistAppearancePreference(PREFERENCE_KEYS.terminalFontSize, terminalFontSizeLevel);
  applyTerminalPreferencesToAllTabs({ fontSize: terminalFontSize });
}

const FONT_LEVEL_LABEL_KEYS = {
  small: "settings.fontLevel.small",
  normal: "settings.fontLevel.normal",
  medium: "settings.fontLevel.medium",
  large: "settings.fontLevel.large",
  xlarge: "settings.fontLevel.xlarge",
};

function renderFontSizeControl(control) {
  renderThinkingEffort(control.get(), {
    thinkingSteps: control.steps,
    thinkingMarker: control.marker,
    thinkingName: control.name,
    levels: FONT_SIZE_LEVELS,
    nameFor: (level) => t(FONT_LEVEL_LABEL_KEYS[level]),
  });
}

function buildAppearanceSelectors() {
  for (const control of fontSizeControls) renderFontSizeControl(control);
  renderPreviewThemeOptions({
    select: previewThemeSelect,
    selected: previewThemeMode,
    t,
  });
  renderMarkdownThemeOptions({ select: markdownThemeSelect, selected: markdownThemeMode, t });
}

function buildTerminalThemeSelector() {
  if (!terminalThemeSelect) return;
  terminalThemeSelect.replaceChildren();
  const labels = {
    system: t("settings.terminal.themeSystem"),
    light: t("settings.terminal.themeLight"),
    dark: t("settings.terminal.themeDark"),
  };
  for (const mode of TERMINAL_THEME_MODES) {
    const option = document.createElement("option");
    option.value = mode;
    option.textContent = labels[mode] || mode;
    option.selected = terminalThemeMode === mode;
    terminalThemeSelect.append(option);
  }
}

function setTerminalThemeMode(mode) {
  terminalThemeMode = normalizeThemeMode(mode);
  saveAppearanceCookie({ terminalThemeMode });
  persistAppearancePreference(PREFERENCE_KEYS.terminalThemeMode, terminalThemeMode);
  applyTerminalThemeToAllTabs();
}

function handleTerminalThemeChange() {
  setTerminalThemeMode(terminalThemeSelect.value);
}

function handlePreviewThemeChange() {
  setPreviewThemeMode(previewThemeSelect.value);
}

function setTerminalScrollbackLimit(value) {
  terminalScrollbackLimit = normalizeScrollbackLimit(value);
  if (terminalScrollbackInput) terminalScrollbackInput.value = String(terminalScrollbackLimit);
  saveAppearanceCookie({ terminalScrollbackLimit });
  persistAppearancePreference(PREFERENCE_KEYS.terminalScrollbackLimit, terminalScrollbackLimit);
  applyTerminalPreferencesToAllTabs({ scrollback: terminalScrollbackLimit });
}

function handleTerminalScrollbackChange() {
  setTerminalScrollbackLimit(terminalScrollbackInput.value);
}

function setTerminalSmoothScrollDuration(value) {
  terminalSmoothScrollDuration = normalizeSmoothScrollDuration(value);
  if (terminalSmoothScrollInput) {
    terminalSmoothScrollInput.value = String(terminalSmoothScrollDuration);
  }
  saveAppearanceCookie({ terminalSmoothScrollDuration });
  persistAppearancePreference(
    PREFERENCE_KEYS.terminalSmoothScrollDuration,
    terminalSmoothScrollDuration,
  );
  applyTerminalPreferencesToAllTabs({ smoothScrollDuration: terminalSmoothScrollDuration });
}

function handleTerminalSmoothScrollChange() {
  setTerminalSmoothScrollDuration(terminalSmoothScrollInput.value);
}

function syncTerminalDisplaySettings() {
  if (terminalScrollbackInput) terminalScrollbackInput.value = String(terminalScrollbackLimit);
  if (terminalSmoothScrollInput) {
    terminalSmoothScrollInput.value = String(terminalSmoothScrollDuration);
  }
}

function syncTerminalWebglToggle() {
  toggleTerminalWebgl?.classList.toggle("on", webglRendererEnabled);
}

function setTerminalWebglRenderer(enabled) {
  webglRendererEnabled = Boolean(enabled);
  saveAppearanceCookie({ terminalWebglRenderer: webglRendererEnabled });
  persistAppearancePreference(PREFERENCE_KEYS.terminalWebglRenderer, webglRendererEnabled);
  syncTerminalWebglToggle();
  for (const entry of terminalClient.tabs.values()) {
    if (webglRendererEnabled) {
      entry.tab?.enableWebgl?.(() => new globalThis.PicotXterm.WebglAddon());
    } else {
      entry.tab?.disableWebgl?.();
    }
  }
}

function handleTerminalWebglToggle() {
  setTerminalWebglRenderer(!webglRendererEnabled);
}

terminalThemeSelect?.addEventListener("change", handleTerminalThemeChange);
previewThemeSelect?.addEventListener("change", handlePreviewThemeChange);

markdownThemeSelect?.addEventListener("change", (event) => {
  setMarkdownThemeMode(event.currentTarget.value);
});
// Font-size sliders: click a dot to pick that level; the setter persists and
// applies, then the control re-renders thumb + label.
for (const control of fontSizeControls) {
  control.steps?.addEventListener("click", (event) => {
    const dot = event.target.closest(".thinking-effort-dot");
    if (!dot) return;
    control.set(dot.dataset.level);
    renderFontSizeControl(control);
  });
}
terminalScrollbackInput?.addEventListener("change", handleTerminalScrollbackChange);
terminalSmoothScrollInput?.addEventListener("change", handleTerminalSmoothScrollChange);
toggleTerminalWebgl?.addEventListener("click", handleTerminalWebglToggle);

onLocaleChange(buildLanguageSelector);
onLocaleChange(buildTerminalThemeSelector);
onLocaleChange(buildAppearanceSelectors);
onLocaleChange(() => taskAnalysis?.rerender());

onLocaleChange(() => {
  updateThinkingBtn();
  renderQueuedMessages();
  updateUI();
  updateTokenUsage();
  infoPanel?.setSessionTotals(sessionInsights?.getState()?.totals);
  refreshGitBranch();
  repaintContextViz();
  terminalSearch.applyLocale();
  chatFind.applyLocale();
});

function normalizeSettingsTabKey(tabKey) {
  const rawTabKey = typeof tabKey === "string" ? tabKey : "general";
  const decodedTabKey = decodeURIComponent(rawTabKey || "general");
  const normalizedTabKey = decodedTabKey === "auth" ? "configuration" : decodedTabKey;
  const navItem = settingsNavItems.find((item) => item.dataset.settingsTab === normalizedTabKey);
  // Disabled nav items (e.g. the temporarily disabled Agent Inbox) are not
  // routable: hash links and programmatic opens fall back to General.
  if (navItem && !navItem.disabled) return normalizedTabKey;
  return "general";
}

function settingsHashForTab(tabKey) {
  return `#/settings/${encodeURIComponent(normalizeSettingsTabKey(tabKey))}`;
}

function updateSettingsHash(tabKey) {
  const nextHash = settingsHashForTab(tabKey);
  if (window.location.hash === nextHash) return;
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}${window.location.search}${nextHash}`,
  );
}

function clearSettingsHash() {
  if (!window.location.hash.startsWith("#/settings")) return;
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
}

async function openSettings(tabKey = "general", options = {}) {
  const targetTabKey = normalizeSettingsTabKey(tabKey);
  if (!selectSettingsTab(targetTabKey)) return;
  if (options.updateHash !== false) updateSettingsHash(targetTabKey);
  // The panel owns the on-demand config runtime for as long as it is open.
  leaseSettingsRuntime();
  settingsPanel.classList.remove("hidden");
  // Settings owns the whole window: the Quick Chat surface (and its chip) would
  // otherwise float above it — both sit on z-index 9000 against the panel's 260.
  quickChatDialog.suspendForOverlay();
  messagesContainer.style.display = "none";
  document.querySelector(".input-area").style.display = "none";
  document.querySelector(".mode-link:first-child")?.classList.remove("active");
  buildThemeGrid();
  buildLanguageSelector();
  void chatInterfaceModeSelect.refresh();
  buildTerminalThemeSelector();
  buildAppearanceSelectors();
  syncTerminalDisplaySettings();
  syncTerminalWebglToggle();
  if (piVersionValue) {
    piVersionValue.textContent = piVersionCache || t("status.loading");
  }
  setTimeout(() => {
    if (!settingsPanel.classList.contains("hidden")) loadPiVersion();
  }, 300);
  void refreshLanUrl();
  void piPathToggle.refresh();
  // Fetch current state for toggles
  try {
    // The auto-compaction toggle owns Pi's global default (settings.json via
    // the config bridge), not the live session's runtime value — read the
    // global truth so the switch reflects what new sessions will inherit.
    const defaults = await rpcCommand({ type: "get_default_auto_compaction" }, null, true);
    const defaultEnabled = defaults?.data?.enabled;
    if (typeof defaultEnabled === "boolean") {
      toggleAutoCompact.className = `settings-toggle${defaultEnabled ? " on" : ""}`;
    }
    // Code mode owns the same kind of global default (defaultTools in
    // settings.json); it applies to new sessions only.
    const codemode = await rpcCommand({ type: "get_default_codemode" }, null, true);
    if (typeof codemode?.data?.enabled === "boolean") {
      toggleCodemode.className = `settings-toggle${codemode.data.enabled ? " on" : ""}`;
    }
    const data = await rpcCommand({ type: "get_state" }, null, true);
    if (data.success && data.data) {
      const s = data.data;
      // Thinking level. The get_state request was issued when Settings opened;
      // if the user picked a level in the meantime, that snapshot is stale and
      // must not revert their choice (check-and-reset marker from toggles.js).
      if (!settingsToggles?.takeUserChangedLevel()) {
        currentThinkingLevel = s.thinkingLevel || "off";
        currentDefaultThinkingLevel = s.defaultThinkingLevel || "medium";
        updateThinkingBtn();
        renderThinkingEffort(currentDefaultThinkingLevel, {
          thinkingSteps: thinkingEffortSteps,
          thinkingMarker: thinkingEffortMarker,
          thinkingName: thinkingEffortName,
        });
      }
      // Session name
      inputSessionName.value = s.sessionName || "";
    }
  } catch (_e) {
    // Silent
  }
}

function closeSettings(options = {}) {
  if (!subagentsPage.leave()) {
    void subagentsPage.confirmLeave().then((ok) => {
      if (ok) closeSettings(options);
    });
    return;
  }
  daemonSection.leave();
  if (options.clearHash !== false) clearSettingsHash();
  settingsPanel.classList.add("hidden");
  releaseSettingsRuntime();
  quickChatDialog.resumeAfterOverlay();
  messagesContainer.style.display = "";
  document.querySelector(".input-area").style.display = "";
  document.querySelector(".mode-link:first-child")?.classList.add("active");
}

function restorePageFromHash() {
  const route = window.location.hash.slice(1);
  if (route === "/settings" || route.startsWith("/settings/")) {
    const tabKey = route.split("/")[2] || "general";
    void openSettings(tabKey, { updateHash: false });
    return;
  }
  if (!settingsPanel.classList.contains("hidden")) {
    closeSettings({ clearHash: false });
  }
}

async function openUpdatesFromSidebar() {
  await updater.openUpdatesFromSidebar();
}

settingsBtn.addEventListener("click", () => {
  void openSettings();
});
sidebarUpdateBtn?.addEventListener("click", () => {
  openUpdatesFromSidebar().catch((err) => {
    console.warn("[updater] unable to open updates from sidebar:", err);
  });
});
settingsClose.addEventListener("click", closeSettings);
settingsOverlay?.addEventListener("click", closeSettings);
settingsNavItems.forEach((item) => {
  item.addEventListener("click", () => {
    const tabKey = item.dataset.settingsTab || "general";
    if (selectSettingsTab(tabKey)) updateSettingsHash(tabKey);
  });
});

const settingsToggles = setupSettingsToggles({
  toggleAutoCompact,
  toggleCodemode,
  thinkingSteps: thinkingEffortSteps,
  thinkingMarker: thinkingEffortMarker,
  thinkingName: thinkingEffortName,
  toggleShowThinking,
  rpcCommand,
  getDefaultThinkingLevel: () => currentDefaultThinkingLevel,
  setDefaultThinkingLevel: (level) => {
    currentDefaultThinkingLevel = level;
  },
  onRuntimeLevelChanged: (level) => {
    currentThinkingLevel = level;
    updateThinkingBtn();
  },
  // Dual-track: mirror the pick into the DB after the RPC succeeded, so the
  // value survives restarts and other machines (same contract as ui.theme).
  // Auto-compaction is NOT mirrored here: its global default lives in Pi's
  // settings.json (the toggle writes it via the config bridge).
  persistThinkingLevel: (level) =>
    void preferencesClient.set(PREFERENCE_KEYS.agentThinkingLevel, level),
  persistShowThinking: (show) => void preferencesClient.set(PREFERENCE_KEYS.showThinking, show),
});

// Task notifications toggle (Settings → General → Agent): DB-backed like
// show-thinking, but self-contained because no runtime RPC is involved —
// the flag gates the frame-fed notification trigger directly.
const taskNotificationsToggle = document.getElementById("toggle-task-notifications");
if (taskNotificationsToggle) {
  void preferencesClient
    .get(PREFERENCE_KEYS.taskNotifications)
    .then((value) => {
      taskNotificationsEnabled = value !== false;
      taskNotificationsToggle.classList.toggle("on", taskNotificationsEnabled);
    })
    .catch(() => {});
  taskNotificationsToggle.addEventListener("click", async () => {
    // Derive the next state from the element itself: the visual toggle is the
    // single source of truth, so a variable/visual desync can never make a
    // click flip state invisibly (looked like "the button does nothing").
    const next = !taskNotificationsToggle.classList.contains("on");
    taskNotificationsToggle.classList.toggle("on", next);
    taskNotificationsEnabled = next;
    try {
      await preferencesClient.set(PREFERENCE_KEYS.taskNotifications, next);
    } catch (error) {
      console.error("[settings] task notifications preference save failed:", error);
      taskNotificationsEnabled = !next;
      taskNotificationsToggle.classList.toggle("on", !next);
    }
  });
}

const piPathToggle = setupPiPathToggle({
  transport,
  toggle: document.getElementById("toggle-pi-path"),
  note: document.getElementById("pi-path-note"),
});

// Settings → Daemon. Its management commands go over Tauri IPC
// (`window.__TAURI__.core.invoke`), not the host WebSocket: they are app-level
// facts (the daemon's status, the app-private quit policy, the restart
// transaction). Polling starts when the General panel opens and stops when it
// closes — see the selectSettingsTab/closeSettings hooks.
const daemonSection = setupDaemonSection({
  loadWorkspaceSessions: (workspaceId) => transport.workspaceSessions(workspaceId),
});

// Sidebar host picker (relay Phase 2.5 §3.1). The window's host is its URL, so
// a pick is a whole-window reload: unsent input flushes first (the quit path's
// own flush), and the old page's socket dies with the page.
setupHostSwitcher({ flush: flushDraftNow });

({ loadInlineConfigEditor, loadAgentsMdEditor, loadAppendSystemMdEditor } = setupSettingsConfig({
  configGateway: settingsConfigGateway,
  clearSettingsSaveMessage,
  setSettingsSaveButtonSaving,
  showSettingsSaveError,
  showSettingsSaveSuccess,
}));

modelsPage = setupModelsPage({
  configGateway: settingsConfigGateway,
  oauthGateway: settingsOauthGateway,
  onModelConfigurationChanged: async () => {
    await fetchModelInfo();
    updateUI();
  },
  clearSettingsSaveMessage,
  setSettingsSaveButtonSaving,
  showSettingsSaveError,
  showSettingsSaveSuccess,
});

const skillsSaveMessageEl = document.getElementById("settings-skills-save-message");
const skillsPage = setupSkillsPage({
  container: document.getElementById("settings-skills"),
  rpcCommand,
  showSuccess: (msg) => showSettingsSaveSuccess(skillsSaveMessageEl, msg),
  showError: (msg) => showSettingsSaveError(skillsSaveMessageEl, msg),
  onInstallRequest: (scope, trigger) => {
    if (skillsInstallPage.open(scope, { trigger })) syncSkillsInstallArea();
  },
});
const packageSkillsPage = setupPackageSkillsTab({
  container: document.getElementById("settings-package-skills"),
  rpcCommand,
  showSuccess: (msg) => showSettingsSaveSuccess(skillsSaveMessageEl, msg),
  showError: (msg) => showSettingsSaveError(skillsSaveMessageEl, msg),
});
const skillsInstallPanelEl = document.getElementById("settings-install-skills");
const skillsInstallPage = setupSkillsInstallTab({
  container: skillsInstallPanelEl,
  transport,
  isProjectTrusted: () => skillsPage.isProjectTrusted(),
  hasWorkspace: () => true,
  showSuccess: (msg) => showSettingsSaveSuccess(skillsSaveMessageEl, msg),
  showError: (msg) => showSettingsSaveError(skillsSaveMessageEl, msg),
  onStateChange: () => syncSkillsInstallArea(),
  onClose: () => syncSkillsInstallArea(),
});

// The install area is not a tab: the custom tab's install entry opens it
// below the custom list for the scope being displayed. While it is open the
// custom tab locks its own controls; switching to the packages tab hides the
// panel but keeps the install session alive.
let skillsCustomTabActive = true;
function syncSkillsInstallArea() {
  skillsPage.setInstallLocked(skillsInstallPage.isOpen());
  if (skillsCustomTabActive) {
    skillsInstallPanelEl.classList.toggle("hidden", !skillsInstallPage.isOpen());
  }
}

const packageBrowse = setupPackageBrowse({
  root: document,
  transport,
  nativeAvailable,
  managementAvailable: () => transport.capabilities.management,
  t,
  createIcon,
  renderPackageInstallFailure,
  setExtensionActionButton,
  onInstalledChanged: () => packageManager?.load({ recheck: false }),
});

const mcpPage = setupMcpPage({
  masterEl: document.getElementById("mcp-master"),
  detailEl: document.getElementById("mcp-detail"),
  tabs: document.querySelectorAll("[data-mcp-tab]"),
  navItem: document.querySelector('[data-settings-tab="mcp"]'),
  // Global-layer MCP rides the on-demand runtime; the project layer is
  // read-only and only the session runtime may read it (marker-gated).
  configGateway: settingsConfigGateway,
  // Sign-in rides the host control plane (the Rust host spawns `pi mcp`), not
  // the session runtime the config gateway needs.
  mcpLogin: createMcpHostOps(transport),
  openExternal: (url) => transport.openExternal(url),
  captionEl: document.getElementById("mcp-tab-caption"),
  // Project MCP actions are bound to the workspace identity (workspace +
  // generation) and to the exact routing triple the user acted on: a switch
  // while readiness opens rejects instead of writing into the new workspace.
  getContextKey: () => {
    const target = getSettingsRuntimeTarget();
    return [target?.workspaceId ?? "no-workspace", gitClient.generation ?? 0].join("\u0000");
  },
  getRuntimeTarget: getSettingsRuntimeTarget,
});
packageManager = setupPackageManager({
  root: document,
  transport,
  nativeAvailable,
  t,
  configGateway: settingsConfigGateway,
});
extensionsTabs = setupExtensionsTabShell({
  tabs: document.querySelectorAll("[data-extensions-tab]"),
  panels: {
    installed: document.getElementById("extensions-installed"),
    community: document.getElementById("extensions-community"),
  },
  activate: (name) => {
    if (name === "installed") return packageManager.auto();
    if (name === "community") return packageBrowse.load();
  },
});

setupSkillsTabShell({
  tabs: document.querySelectorAll("[data-skills-page-tab]"),
  panels: {
    discovered: document.getElementById("settings-skills"),
    packages: document.getElementById("settings-package-skills"),
  },
  activate: (name) => {
    if (name === "discovered") {
      skillsCustomTabActive = true;
      syncSkillsInstallArea();
      return skillsPage.activate();
    }
    if (name === "packages") {
      skillsCustomTabActive = false;
      skillsInstallPanelEl.classList.add("hidden");
      return packageSkillsPage.activate();
    }
  },
});

const SESSION_INSIGHTS_TIMEOUT_MS = 15000;

sessionInsights = createSessionInsights({
  requestStats: async ({ target }) => {
    const response = await wsClient.sendData(
      "session_stats",
      {
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
        instanceId: target.instanceId,
      },
      { timeoutMs: SESSION_INSIGHTS_TIMEOUT_MS },
    );
    if (!response || response.stats == null) {
      throw new Error("session stats unavailable");
    }
    return response.stats;
  },
  requestProjection: async ({ target }) => {
    const response = await wsClient.sendData(
      "context_projection",
      {
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
        instanceId: target.instanceId,
      },
      { timeoutMs: SESSION_INSIGHTS_TIMEOUT_MS },
    );
    return response?.projection ?? null;
  },
  getIdentity: () => ({
    target: wsClient.getRuntimeTarget(),
    sessionFile: activeSessionFilePath() || null,
    model:
      currentModelProvider && currentModelId
        ? { provider: currentModelProvider, id: currentModelId }
        : null,
  }),
  isChatOpen: () => {
    const popover = document.getElementById("context-viz");
    return Boolean(popover && !popover.classList.contains("hidden"));
  },
  isInfoVisible: () => Boolean(infoPanelEl && !infoPanelEl.classList.contains("hidden")),
  onChange: () => renderSessionInsightsUI(),
});

contextVizController = setupContextViz({
  tokenUsageEl,
  contextViz: document.getElementById("context-viz"),
  getState: () => sessionInsights?.getState() ?? {},
  requestRefresh: () => void sessionInsights?.refreshChat(),
  requestCompact,
  getCompactState: () => compactCoordinator.state,
});

// Composer session-aggregate cluster (↑in ↓out ⚡cache) — separate from the
// current-context lastUsage lifecycle so Compact can invalidate stale context
// without fabricating usage. Session cost is not shown here: each turn's own
// footer already reports it.
const headerStatusBar = createHeaderStatusBar({
  sessionUsageEl,
  tokenUsageEl,
  getContextWindowSize: () => contextWindowSize,
});

function renderSessionInsightsUI() {
  if (typeof document === "undefined") return;
  const state = sessionInsights?.getState();
  if (!state) return;
  infoPanel?.setSessionTotals(state.totals);
  updateTokenUsage();
  const popover = document.getElementById("context-viz");
  if (popover && !popover.classList.contains("hidden")) contextVizController?.sync();
}

function noteInsightsCommittedChange() {
  if (!sessionInsights) return;
  sessionInsights.committedChange();
  sessionInsights.refreshForVisible();
}

let statsHydrationGeneration = 0;

function resetHeaderStatusBar() {
  statsHydrationGeneration += 1;
  headerStatusBar?.reset();
  sessionInsights?.handleSessionReset();
}

/** Current active session file, for aggregate-vs-session identity checks. */
function activeSessionFileForStatusBar() {
  return mirrorActiveSessionFile || sidebar.activeSessionFile || null;
}

/** Hydrate the authoritative session aggregate from get_session_stats. */
async function hydrateHeaderSessionStats() {
  const generation = ++statsHydrationGeneration;
  try {
    const data = await rpcCommand({ type: "get_session_stats" }, null, true);
    if (!data?.success || !data.data) return;
    // Drop a response whose session changed, or that lost a generation race
    // against a newer session switch / mirror sync.
    if (generation !== statsHydrationGeneration) return;
    if (!data.data.sessionFile) return;
    const activeSessionFile = activeSessionFileForStatusBar();
    if (!activeSessionFile || !sameLocalPath(data.data.sessionFile, activeSessionFile)) return;
    headerStatusBar?.hydrateSessionStats({
      sessionFile: data.data.sessionFile,
      tokens: data.data.tokens,
    });
  } catch (error) {
    // Aggregate hydration is best-effort; the current-context path still works.
    console.warn("[header-status] failed to hydrate session stats:", error);
  }
}

setupVoiceInput({
  micBtn: document.getElementById("mic-btn"),
  messageInput,
});
setButtonIcon(document.getElementById("mic-btn"), "mic", { size: 16 });

// Composer fit: hide the least important controls when the row genuinely stops
// fitting, so nothing is ever pushed outside the card. Driven by measured
// overflow, not a viewport breakpoint — the chat column also narrows when the
// sidebars are dragged wider.
setupComposerFit({
  card: document.getElementById("composer-card"),
  toolbar: document.querySelector(".composer-toolbar"),
});

// ═══════════════════════════════════════
// Initialize
// ═══════════════════════════════════════

// On mobile, collapse model bar above input
if (isMobile()) {
  sidebarEl.classList.add("collapsed");

  const mobileBar = document.getElementById("mobile-model-bar");

  // Start collapsed
  mobileBar.classList.add("collapsed");

  // Toggle via chevron
  const contextToggle = document.getElementById("mobile-context-toggle");
  const syncContextToggleIcon = () => {
    const iconName = mobileBar.classList.contains("collapsed") ? "chevron-down" : "chevron-up";
    setButtonIcon(contextToggle, iconName, { size: 12 });
  };
  syncContextToggleIcon();
  contextToggle.addEventListener("click", () => {
    mobileBar.classList.toggle("collapsed");
    contextToggle.classList.toggle("flipped", !mobileBar.classList.contains("collapsed"));
    syncContextToggleIcon();
  });
}

// Make the Picot icon in sidebar switch back to chat
document.querySelector(".mode-link:first-child")?.addEventListener("click", () => {
  closeSettings();
});

// ═══════════════════════════════════════
// Register workspace: bind it empty, never spawn its first session
// ═══════════════════════════════════════

function handleRegisteredWorkspace(targetCwd, workspace) {
  return withSessionLaunchBusy(async () => {
    const path = workspace?.canonicalPath || targetCwd || "";
    if (!path) return false;
    // Refresh first so the new registry row exists before the binding renders
    // the sidebar foreground highlight against it.
    await sidebar.refresh().catch(() => null);
    const row = sidebar.projects.find(
      (item) => workspacePathKey(item.path) === workspacePathKey(path),
    ) || { ...workspace, path };
    const bound = await bindWorkspaceWithoutRuntime(row);
    if (bound.ok || bound.committed) {
      showEmptyTabsProject();
      if (!bound.ok) reportSwitchFailure(row, null);
      return true;
    }
    reportSwitchFailure(row, null);
    return false;
  });
}

// ═══════════════════════════════════════
// Open Folder as workspace
// ═══════════════════════════════════════

async function handleOpenFolder() {
  if (workspaceLaunchInProgress) return;
  setWorkspaceLaunchInProgress(true);
  try {
    await withSessionLaunchBusy(() =>
      openFolderAsWorkspace({
        transport,
        navigate: navigateInWindow,
        renderError: (message) => messageRenderer.renderError(message),
      }),
    );
  } finally {
    setWorkspaceLaunchInProgress(false);
  }
}

window.addEventListener("hashchange", restorePageFromHash);
restorePageFromHash();

wsClient.connect();
dismissBootSwapOverlayWhenReady();

// --- Native navigation state restore (B) + sidebar cache (C) ---
// Restore expansion/search before the first registry load: expanded rows must
// fetch their lazy session lists during that load, not only after a manual refresh.
const pendingNavState = consumeNavState();
if (pendingNavState) {
  sidebar.expandedWorkspaces = pendingNavState.expandedWorkspaces;
  sidebar.searchQuery = pendingNavState.searchQuery;
}
// Separately, hydrate sidebar from cached project tree before real loadSessions.
const cachedProjects = readCachedSidebarProjects();
// readCachedSidebarProjects already filters to complete projects (valid
// workspaceId + path + sessions array), so hydration never renders broken
// rows or empty titles while the session list is still loading.
if (cachedProjects) {
  sidebar.projects = cachedProjects;
  // Hydrated registry rows already know their pinned flags; seed the pin
  // view so the PINNED section renders instantly, then the broker list
  // response replaces both.
  sidebar._registryPins = registryPinsFromProjects(cachedProjects);
  sidebar.render();
}

renderWorkspaceWelcome();
let initialSidebarRefreshStarted = false;
function refreshInitialSidebar() {
  if (initialSidebarRefreshStarted) return;
  initialSidebarRefreshStarted = true;
  const runtimeTarget = wsClient.getRuntimeTarget();
  if (shouldShowProvisionalSession({ runtimeTarget })) {
    sidebar.setProvisionalSession({
      workspaceId: runtimeTarget.workspaceId,
      sessionId: runtimeTarget.sessionId,
    });
  }
  sidebar.refresh().then((projects) => {
    // Native startup normally has the route target before the first refresh.
    // Keep the fallback for a late route bootstrap without delaying the normal
    // provisional row until after the registry request completes.
    if (!runtimeTarget) {
      const lateRuntimeTarget = wsClient.getRuntimeTarget();
      if (shouldShowProvisionalSession({ runtimeTarget: lateRuntimeTarget })) {
        sidebar.setProvisionalSession({
          workspaceId: lateRuntimeTarget.workspaceId,
          sessionId: lateRuntimeTarget.sessionId,
        });
      }
    }
    sessionsLoaded = true;
    // Cache fresh sidebar data for next native navigation (C).
    try {
      cacheSidebarProjects(projects || sidebar.projects);
    } catch {
      /* best-effort */
    }
    updateUI();
    // Registry data is now rendered with restored expansion/search. Apply the
    // remaining positional state only after the DOM exists.
    if (pendingNavState) {
      if (pendingNavState.sidebarScroll != null && sidebarEl) {
        requestAnimationFrame(() => {
          sidebarEl.scrollTop = pendingNavState.sidebarScroll;
        });
      }
      if (pendingNavState.messageScroll != null && messagesContainer) {
        requestAnimationFrame(() => {
          messagesContainer.scrollTop = pendingNavState.messageScroll;
        });
      }
      if (pendingNavState.inputDraft && messageInput && !messageInput.value) {
        messageInput.value = pendingNavState.inputDraft;
        resizeComposerInput();
      }
    }
    if (!hasAnySessionsLoaded()) {
      renderWorkspaceWelcome();
    }
    if (deferredMirrorSync) {
      const syncData = deferredMirrorSync;
      deferredMirrorSync = null;
      handleMirrorSync(syncData);
    }
    if (isMirrorMode) updateMirrorLiveIndicator();
    resolveAndApplyFocus();
  });
}
// Mobile mode has no native host-capability handshake.
if (mobileClientMode) refreshInitialSidebar();

// Dismiss mobile splash screen
const splash = document.getElementById("mobile-splash");
if (splash) {
  requestAnimationFrame(() => {
    splash.classList.add("hidden");
    setTimeout(() => splash.remove(), 300);
  });
}

console.log("🚀 Picot initialized");
