// ABOUTME: Native landing bootstrap for `/`: the minimal object graph that
// ABOUTME· boots before app.js — transport, sidebar seams, the landing
// ABOUTME: transition controller, a landing notice, and landing Quick Chat.
// Deliberately NOT constructed here (chat-lifecycle objects that would throw
// or misbehave without a workspace session): MessageRenderer, ToolCardRenderer,
// composer, ConfigGateway, Side Chat, file preview/browser, Git panel,
// terminal, model picker, and their owner-bootstrap handlers. No Git refresh
// or model-catalog request may run at landing generation 0.

import { createChatInterfaceMode } from "./app/chat-interface-mode.js";
import {
  connectHost,
  HOST_PARAM,
  showBridgeUnsupportedNotice,
  watchCredentialInvalid,
} from "./app/host-connection.js";
import { installHostOriginFetch } from "./app/host-origin.js";
import { initTransport } from "./app/transport.js";
import { createAppUpdater } from "./app/updater.js";
import { WebSocketClient } from "./app/websocket-client.js";
import {
  applyAppearanceToDom,
  FONT_SIZE_LEVELS,
  loadAppearanceCookie,
  normalizeFontLevel,
  normalizePreviewThemeMode,
  normalizeScrollbackLimit,
  normalizeSmoothScrollDuration,
  normalizeThemeMode,
  saveAppearanceCookie,
  TERMINAL_THEME_MODES,
} from "./appearance-preferences.js";
import { EphemeralChatView } from "./ephemeral-chat-view.js";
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
import { setupLandingAddHost } from "./landing/add-host.js";
import { setupNotificationWindowEvents } from "./notification-window-events.js";
import { renderPackageInstallFailure } from "./packages/install-status.js";
import {
  createPreferencesClient,
  PREFERENCE_KEYS,
  saveUserRenderPreference,
} from "./preferences-client.js";
import {
  normalizeMarkdownThemeId,
  renderMarkdownThemeOptions,
  renderPreviewThemeOptions,
} from "./preview-themes.js";
import { QuickChatDialog } from "./quick-chat-dialog.js";
import { setupChatInterfaceModeSelect } from "./settings/chat-interface-mode-select.js";
import { setupConfigRuntime } from "./settings/config-runtime.js";
import { setupDaemonSection, tauriDaemonTransport } from "./settings/daemon-section.js";
import { setupEnvironmentPage } from "./settings/environment-page.js";
import { setupExtensionsTabShell } from "./settings/extensions-tab-shell.js";
import { createMcpHostOps, setupMcpPage } from "./settings/mcp-page.js";
import { setupModelsPage } from "./settings/models-page.js";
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
import { renderThinkingEffort } from "./settings/toggles.js";
import { setupUsageTabs } from "./settings/usage-tabs.js";
import { FOCUS_WORKSPACE_PARAM } from "./sidebar/focus-state.js";
import { SessionSidebar } from "./sidebar/index.js";
import { createMainSidebarResizer } from "./sidebar-resizer.js";
import { createOpenSessionDialog } from "./tabs/open-session-dialog.js";
import {
  createProjectTabCountsPublisher,
  readStoredProjectDocs,
} from "./tabs/project-tab-counts.js";
import { createOccupancyFor } from "./tabs/runtime-occupancy.js";
import { findOpenTab } from "./tabs/session-row-projection.js";
import { createSessionTabBar } from "./tabs/session-tab-bar.js";
import { createSessionTabController } from "./tabs/session-tab-controller.js";
import {
  createSessionTabStore,
  localStorageTabBackend,
  preferenceTabBackend,
} from "./tabs/session-tab-store.js";
import { applyTheme, getCurrentTheme, themes } from "./themes.js";
import { showDomConfirm } from "./ui/dom-confirm.js";
import { WindowCloseCoordinator } from "./window-close-coordinator.js";
import {
  consumeNavState,
  readCachedSidebarProjects,
  snapshotNavState,
} from "./workspace/nav-state-cache.js";
import { sameLocalPath } from "./workspace/path-utils.js";
import {
  registryPinsFromProjects,
  workspaceIdsMatch,
  workspacePathKey,
} from "./workspace-projects.js";

// Theme + locale must exist before any component renders its chrome.
applyTheme(getCurrentTheme());
await initI18n();

installHostOriginFetch(window);
const hostConnection = await connectHost({ env: window });
if (hostConnection.blocked) {
  // Same fail-closed rule as the main entry: no grant revision, no socket, no
  // local fallback. Landing keeps its fixed notice and stops initializing.
  showBridgeUnsupportedNotice(window);
  await new Promise(() => {
    /* never resolves: the rest of this entry module must not initialize */
  });
}
const wsClient = new WebSocketClient(hostConnection.wsUrl, hostConnection.clientOptions);
// Remote host: landing keeps working, but the surfaces with no remote face
// (paste offload, community catalog) say so instead of falling back locally.
const remoteHost = hostConnection.identity === "bridge";
if (remoteHost) {
  watchCredentialInvalid(wsClient, () => wsClient.disconnect());
}
const transport = initTransport({ wsClient, env: window });
const preferencesClient = createPreferencesClient({ transport });
// Landing bridge-service config runtime (spec v2): lazy spawn on first
// bridge-face use; the proxies below make it transparent to every page.
const landingConfig = setupConfigRuntime({ transport, wsClient });

// Landing-local serializations: picking a folder and transitioning into the
// selected workspace are separate async phases and must not share a lock.
let launchInProgress = false;
let transitionInProgress = false;

// One store for both shells: desktop writes the daemon DB; a paired device
// keeps the same document in this shell's host-scoped storage.
const landingHostScope = new URLSearchParams(window.location.search).get(HOST_PARAM) || "local";
function createLandingTabStore() {
  return createSessionTabStore({
    backend: preferencesClient.available()
      ? preferenceTabBackend({ client: preferencesClient })
      : localStorageTabBackend({ scope: landingHostScope }),
  });
}
const landingInterfaceMode = createChatInterfaceMode({ client: preferencesClient });

// Quick Chat overlays the landing view. Its mount roots live inside the
// workspace chrome in index.html; reparent them to <body> so the dialog is
// not hidden with the workspace and its absolute geometry measures against
// the body (this document's bounds element). Workspace pages never reparent.
for (const rootId of ["quick-chat-dialog-root", "quick-chat-chip-root"]) {
  const root = document.getElementById(rootId);
  if (root && root.parentElement !== document.body) document.body.appendChild(root);
}

// Landing Quick Chat: its model list comes from the landing config runtime
// (the bridge-backed gateway below), it has no workspace root, and no Side Chat.
const createLandingEphemeralView = (runtime) =>
  new EphemeralChatView({
    runtime,
    kind: runtime.kind,
    toolsEnabled: runtime.kind === "side-chat",
    remoteHost,
    getWorkspaceRoot: () => null,
    // The visibility filter fails closed on a missing catalog (selection.js),
    // so a null here silently empties the model picker. Ask the landing config
    // runtime — it spawns the Pi that answers `list_model_catalog` on demand.
    loadModelCatalog: () => landingConfig.configGateway.call("list_model_catalog"),
  });

function confirmEphemeralDiscard() {
  // window.confirm is silently false in the Tauri WebView: with a native confirm
  // here a landing Quick Chat could never be closed or replaced once it had
  // messages.
  return showDomConfirm(t("ephemeral.confirmDiscard")).then((ok) => (ok ? "discard" : "cancel"));
}

const quickChatDialog = new QuickChatDialog({
  transport,
  dialogRoot: document.getElementById("quick-chat-dialog-root"),
  chipRoot: document.getElementById("quick-chat-chip-root"),
  boundsElement: document.body,
  confirmDiscard: confirmEphemeralDiscard,
  createView: createLandingEphemeralView,
});

// The host waits for window_close_approve before closing; the landing has no
// dirty files, terminals, or Side Chat, so only Quick Chat participates.
const windowCloseCoordinator = new WindowCloseCoordinator({
  transport,
  showSummaryDialog: () =>
    showDomConfirm(t("ephemeral.confirmCloseSummary")).then((ok) => (ok ? "discard" : "cancel")),
});
windowCloseCoordinator.registerParticipant("quick", quickChatDialog);
// The landing copy of app.js's ephemeral routing: without it no reply ever
// reaches the runtime, so `get_available_models` and every other command
// promise would stay pending forever.
wsClient.addEventListener("ephemeralEvent", (event) => {
  const instanceId = event.detail?.instanceId;
  // No id means nothing to route; without this the two `undefined`s compare
  // equal and the null runtime is dereferenced.
  if (!instanceId) return;
  if (quickChatDialog.runtime?.instanceId === instanceId) {
    quickChatDialog.runtime.applySequencedEvent(event.detail);
  }
});
wsClient.addEventListener("ephemeralCommandFailed", (event) => {
  quickChatDialog.runtime?.handleCommandFailure(event.detail?.requestId);
});
wsClient.addEventListener("windowCloseRequest", (event) => {
  windowCloseCoordinator.handleHostCloseRequest(event.detail?.requestId);
});

// Landing-local error surface — the chat error renderer does not exist here.
function renderLandingNotice(message) {
  console.warn("[landing]", message);
  const notice = document.getElementById("landing-notice");
  if (!notice) return;
  notice.textContent = message;
  notice.classList.remove("hidden");
}

// A window the restart migration could not move is re-opened here with this
// flag (design §9): the landing page is the one place its failure is visible.
if (new URLSearchParams(window.location.search).get("migration") === "landed") {
  renderLandingNotice(t("landing.migrationFailed"));
}

// A landing window never navigates in-window, but it can be the carrier of
// the notification click's open request (multi-window §7 rule 3).
setupNotificationWindowEvents({
  transport,
  onNotice: (message) => renderLandingNotice(message),
});

// Null-safe navigation snapshot: chat fields are absent at landing; only the
// sidebar state (expansion/search/scroll) carries across the transition.
function snapshotUiStateForNavigation() {
  try {
    snapshotNavState({
      messageScroll: null,
      sidebarScroll: document.getElementById("sidebar")?.scrollTop ?? null,
      inputDraft: "",
      expandedWorkspaces: sidebar ? sidebar.expandedWorkspaces : [],
      searchQuery: sidebar ? sidebar.searchQuery : "",
    });
  } catch {
    /* snapshot is best-effort */
  }
}

function navigateInWindow(url) {
  let targetUrl;
  try {
    const parsed = new URL(url, window.location.href);
    const currentUrl = new URL(window.location.href);
    if (
      parsed.protocol !== currentUrl.protocol ||
      parsed.hostname !== currentUrl.hostname ||
      parsed.username ||
      parsed.password
    ) {
      console.error("[landing] rejected cross-origin target");
      return;
    }
    // A remote-host window never changes origin: the daemon's targetOrigin
    // names a route on its OWN loopback origin — a different machine's port
    // that shares this 127.0.0.1 hostname, so the guard above cannot see it.
    // Keep only the route and rebase it onto this page's origin.
    const hostParam = currentUrl.searchParams.get(HOST_PARAM);
    const route =
      hostParam && parsed.origin !== currentUrl.origin
        ? new URL(parsed.pathname + parsed.search + parsed.hash, currentUrl.href)
        : parsed;
    parsed.searchParams.delete(FOCUS_WORKSPACE_PARAM);
    // Keep the window's host: a target origin from the daemon does not carry it,
    // and dropping it sent the page back to the local host.
    if (hostParam) route.searchParams.set(HOST_PARAM, hostParam);
    targetUrl = route;
  } catch {
    console.error("[landing] rejected invalid target");
    return;
  }
  window.location.assign(targetUrl.toString());
}

// The only way landing enters a workspace: prepare → commit → navigate.
// Never touches messageRenderer, resetUiForNewSession, quickChatDialog state,
// filePreviewPanel, terminalPanel, or the model picker.
async function enterWorkspace(path, { sessionPath, forceNewSession } = {}) {
  if (transitionInProgress || !path) return false;
  transitionInProgress = true;
  let prepared = null;
  try {
    // Live-instance check for session selection: reuse the exact running
    // runtime only when one exists for this session and workspace.
    const live = await transport.runtimeInstances().catch(() => null);
    const reuseExisting = Boolean(
      sessionPath &&
        Array.isArray(live?.instances) &&
        live.instances.some(
          (instance) =>
            sameLocalPath(instance.sessionFile, sessionPath) &&
            workspacePathKey(instance.cwd) === workspacePathKey(path),
        ),
    );
    prepared = await transport.prepareWorkspaceTarget(path, {
      sessionPath: sessionPath ?? null,
      forceNewSession: Boolean(forceNewSession),
      reuseExisting,
    });
    if (typeof prepared?.transitionGeneration !== "number") {
      throw new Error("Workspace transition was not prepared");
    }
    // Lock Quick Chat across the cross transition; the host's commit sweep
    // cleans landing-scoped ephemeral state at the new generation.
    quickChatDialog.setInteractionLocked(true);
    try {
      await transport.commitWorkspaceTransition(prepared.transitionGeneration);
    } catch (error) {
      quickChatDialog.setInteractionLocked(false);
      throw error;
    }
    snapshotUiStateForNavigation();
    navigateInWindow(prepared.targetOrigin);
    return true;
  } catch (error) {
    if (prepared?.transitionGeneration != null) {
      await transport.cancelWorkspaceTransition(prepared.transitionGeneration).catch(() => {});
    }
    renderLandingNotice(t("errors.failedToSwitchSession", { error }));
    return false;
  } finally {
    transitionInProgress = false;
  }
}

// ── Tabbed-interface cold start ────────────────────────────────────────────
// A native relaunch lands here, not in app.js. In tabs mode the recorded
// project's ACTIVE session is restored through the same prepare → commit →
// navigate path every other entry uses; the rest of the set stays lazy and an
// empty set spawns nothing. A failed read or an unprovable record restores
// nothing rather than guessing.
let tabbedRestoreStarted = false;
let landingTabBar = null;
let landingSelectedProject = null;
let landingOpenDialog = null;

/**
 * Cold start in tabs mode is the TABBED interface, whatever the registry holds:
 * the mode comes from the chat-interface setting alone (default tabs), never
 * from "there is a saved tab" or "there is a project". A missing set is the
 * empty state, not a reason to fall back to the classic landing.
 */
async function hasAnySavedTabs() {
  // Desktop: enumerate the recorded project sets. A shell without preference
  // listing (mobile) falls back to the last-workspace record.
  if (typeof preferencesClient.list === "function") {
    try {
      const stored = await preferencesClient.list("ui.sessionTabs.project.");
      const projects = Object.values(stored || {});
      // A listing that carries no project row proves nothing (a shell may not
      // expose the keys): fall through to the last-workspace record instead of
      // concluding "no tabs".
      if (projects.length > 0) {
        return projects.some((value) => Array.isArray(value?.tabs) && value.tabs.length > 0);
      }
    } catch (error) {
      console.warn("[tabs] saved tab enumeration failed:", error);
    }
  }
  const store = createLandingTabStore();
  const workspaceId = await store.loadLastWorkspaceId();
  if (!workspaceId) return false;
  const doc = await store.loadProject(workspaceId).catch(() => null);
  return Array.isArray(doc?.tabs) && doc.tabs.length > 0;
}

async function startTabbedLanding() {
  if (tabbedRestoreStarted) return false;
  tabbedRestoreStarted = true;
  const mode = await landingInterfaceMode.load();
  // Both modes read the same stored sets: publish the project badges and the
  // read-only open-set snapshot before anything else on this page renders.
  await publishProjectTabCounts();
  if (mode !== "tabs") return restoreClassicLanding();

  document.body.classList.add("chat-interface-tabs");
  sidebar.setTabsMode?.(true);

  const rows = (await transport.listWorkspaces().catch(() => null))?.workspaces;
  // P7a: only an EMPTY registry cold-starts on the landing page. Zero open tabs
  // is not "no project": the recorded project is restored to its static page.
  if (Array.isArray(rows) && rows.length === 0) return false;
  // An unreadable registry proves nothing either way: keep the landing unless a
  // saved tab already justifies the shell.
  if (!Array.isArray(rows) && !(await hasAnySavedTabs())) return false;

  const root = document.getElementById("session-tab-bar");
  if (!root) {
    await restoreTabbedLaunch(rows);
    return true;
  }
  root.hidden = false;
  landingTabBar = createSessionTabBar({
    root,
    t,
    onActivate: () => {},
    onClose: () => {},
    onOpen: () => void openLandingHistory(),
    onNew: () => void startLandingSession(),
  });
  landingOpenDialog = createOpenSessionDialog({
    root: document.getElementById("tabs-open-dialog"),
    t,
    // A landing owner is not bound to a workspace yet, so the per-path
    // rename/delete ops are not admitted here; the workspace document offers
    // them once the project is entered.
    canManage: false,
    listSessions: (workspaceId) => transport.workspaceSessions(workspaceId),
    renameSession: () => Promise.reject(new Error("unavailable at landing")),
    deleteSession: () => Promise.reject(new Error("unavailable at landing")),
    onOpen: (session) => {
      landingOpenDialog.close();
      const project = landingSelectedProject;
      if (!project?.path) return;
      void enterWorkspace(project.path, { sessionPath: session.filePath });
    },
  });
  renderLandingTabs();

  // Restore the recorded project/active tab when one exists; otherwise the
  // shell simply shows its empty state.
  await restoreTabbedLaunch(rows);
  return true;
}

/**
 * Classic cold start: the same recorded-project selection as the tabbed
 * restore, but the page only enters the project (bindOnly, workspace-only
 * route) — app.js alone tries to restore that project's active session.
 */
async function restoreClassicLanding() {
  const rows = (await transport.listWorkspaces().catch(() => null))?.workspaces;
  if (!Array.isArray(rows) || rows.length === 0) return false;
  return restoreTabbedLaunch(rows, { classic: true });
}

function renderLandingTabs() {
  landingTabBar?.render({
    tabs: [],
    activeSessionId: null,
    statusBySessionId: {},
    canClose: false,
  });
}

/** The project the landing Open/New actions operate on (explicit selection). */
function selectLandingProject(workspace) {
  if (!workspace?.workspaceId) return;
  // Registry rows carry `canonicalPath`; the landing actions read `.path`.
  landingSelectedProject = {
    ...workspace,
    path: workspace.path || workspace.canonicalPath || "",
  };
  renderLandingTabs();
}

/**
 * Entering a project from the tabbed landing.
 *
 * A project with a recorded active tab restores it (prepare → commit →
 * navigate, the existing seam). A project with no open tab is entered through
 * the bind-only path: a Registered binding and the workspace-only route, with
 * NO session created — history stays reachable through Open.
 */
async function enterLandingProject(workspace) {
  const path = workspace?.path || "";
  if (!path) return false;
  selectLandingProject(workspace);
  // Classic: the target page restores its own active session; the landing
  // only binds the project (workspace-only route).
  if (landingInterfaceMode.current() === "classic") return bindLandingProject(workspace);
  const canonical = (value) => String(value || "").replace(/^(ws|workspace|history|path):/, "");
  const store = createLandingTabStore();
  const workspaceId = canonical(workspace.workspaceId);
  const doc = await store.loadProject(workspaceId).catch(() => null);
  const active = doc?.tabs?.find((tab) => tab.sessionId === doc.activeSessionId);
  if (active?.sessionFile) {
    return enterWorkspace(path, { sessionPath: active.sessionFile });
  }
  return bindLandingProject(workspace);
}

/**
 * Enter a project with an empty tab set: a Registered binding and the
 * workspace-only route, no session created (P5). The shell renders the
 * project's static page.
 */
async function bindLandingProject(workspace) {
  // Registry rows carry `canonicalPath`; the seams hand a row with `.path`.
  const path = workspace?.path || workspace?.canonicalPath || "";
  if (!path) return false;
  try {
    const prepared = await transport.prepareWorkspaceTarget(path, { bindOnly: true });
    if (typeof prepared?.transitionGeneration !== "number") {
      throw new Error("Workspace binding was not prepared");
    }
    await transport.commitWorkspaceTransition(prepared.transitionGeneration, {
      permitId: prepared.permitId,
    });
    navigateInWindow(prepared.targetOrigin);
    return true;
  } catch (error) {
    renderLandingNotice(t("errors.failedToSwitchSession", { error }));
    return false;
  }
}

async function openLandingHistory() {
  if (!landingSelectedProject?.workspaceId) {
    renderLandingNotice(t("tabs.selectProjectFirst"));
    return;
  }
  await landingOpenDialog?.open({
    workspaceId: String(landingSelectedProject.workspaceId).replace(
      /^(ws|workspace|history|path):/,
      "",
    ),
    openSessionIds: new Set(),
    openSessionFiles: new Set(),
  });
}
/**
 * The project row's menu "Open session" at the tabbed landing: the clicked row
 * IS the explicit selection, then this page's own history dialog opens for it.
 * It reads history only — no binding, no session, exactly like the tab bar's
 * Open at landing.
 */
function openLandingRowHistory(workspace) {
  if (!workspace?.workspaceId) return;
  selectLandingProject(workspace);
  void openLandingHistory();
}

async function startLandingSession() {
  if (!landingSelectedProject?.path) {
    renderLandingNotice(t("tabs.selectProjectFirst"));
    return;
  }
  await enterWorkspace(landingSelectedProject.path, { forceNewSession: true });
}

/**
 * Restore the recorded project on a cold start (P7/P7a). The recorded project
 * is entered with its saved set: active started, empty set shown as the static
 * page. Only an EMPTY registry stays on the landing page; a recorded project
 * that no longer exists degrades to a remaining one instead of landing, because
 * "this project is gone" is not "no project".
 */
async function restoreTabbedLaunch(rows = null, { classic = false } = {}) {
  const store = createLandingTabStore();
  const workspaceId = await store.loadLastWorkspaceId();
  const registry = rows ?? (await transport.listWorkspaces().catch(() => null))?.workspaces;
  if (!Array.isArray(registry) || registry.length === 0) return false;

  const canonical = (value) => String(value || "").replace(/^(ws|workspace|history|path):/, "");
  const recorded = registry.find(
    (entry) =>
      workspaceId &&
      (canonical(entry?.workspaceId) === canonical(workspaceId) ||
        canonical(entry?.id) === canonical(workspaceId)),
  );
  const workspace = recorded ?? registry[0];
  const path = workspace?.canonicalPath || workspace?.path || "";
  if (!path) return false;
  if (!recorded && workspaceId) {
    // Fact, not a guess: the project that was open at exit is gone.
    renderLandingNotice(t("tabs.restoreUnavailable"));
  }
  selectLandingProject(workspace);
  const doc = await store.loadProject(canonical(workspace.workspaceId)).catch(() => null);
  const active = doc?.tabs?.find((tab) => tab.sessionId === doc.activeSessionId);
  // Classic enters through the workspace-only route: the target page restores
  // its own active session from the same document.
  if (classic) return bindLandingProject(workspace);
  if (active?.sessionFile) return enterWorkspace(path, { sessionPath: active.sessionFile });
  if (doc?.tabs?.length > 0) renderLandingNotice(t("tabs.restoreUnavailable"));
  return bindLandingProject(workspace);
}

// ── Sidebar seams ──────────────────────────────────────────────────────────

// 1. Session-row selection.
function handleSessionSelect(session, project) {
  const path = project?.path || session?.cwd || "";
  return enterWorkspace(path, { sessionPath: session?.filePath });
}

// 2. Workspace `+ New Chat` — the zero-session entry path.
function handleWorkspaceNewChat(workspace) {
  return enterWorkspace(workspace?.path || "", { forceNewSession: true });
}

// 3. Post-add-project navigation: bind the project empty (no auto session).
function handleRegisterWorkspace(targetCwd) {
  return bindLandingProject({ path: targetCwd || "" });
}

/** Landing notices take the same i18n-key-plus-detail form as app.js. */
function landingTabsNotify(message) {
  const [key, detail] = String(message).split(/:(.*)/s);
  renderLandingNotice(detail ? t(key, { reason: detail }) : t(key));
}

/**
 * Landing's "Close" (spec line 19): the same eligibility and the same safe
 * chain as the main window — an open member of the project's set on a shell
 * with the exact-stop capability, then occupancy → requireIdle stopAgent →
 * out of the stored set. The short-lived controller re-reads the project
 * document on click and never spawns or moves this page.
 */
async function closeLandingSession(session, project) {
  const canManage = () => Boolean(transport?.capabilities?.management);
  if (!canManage() || !session?.filePath) return;
  const owner =
    project ||
    sidebar.projects.find((item) =>
      (item?.sessions || []).some((row) => sameLocalPath(row?.filePath, session.filePath)),
    ) ||
    null;
  const workspaceId = String(
    owner?.registryId || owner?.workspaceId || session.workspaceId || "",
  ).replace(/^(ws|workspace|history|path):/, "");
  if (!workspaceId) return;
  // The live list only tells busy from idle; an unreadable list is unknown,
  // never "nothing runs".
  const live = await transport.runtimeInstances().catch(() => null);
  const instances = Array.isArray(live?.instances) ? live.instances : null;
  let controller = null;
  const fileOf = (sessionId) =>
    controller?.view().tabs.find((tab) => tab.sessionId === sessionId)?.sessionFile || "";
  const instanceFor = (sessionId, sessionFileHint = "") => {
    const file = sessionFileHint || fileOf(sessionId);
    const byId = (instances || []).find((item) => item?.sessionId === sessionId);
    if (byId) return byId;
    if (!file) return null;
    return (instances || []).find((item) => sameLocalPath(item?.sessionFile, file)) || null;
  };
  const runtimeStateFor = (sessionId) => {
    const file = fileOf(sessionId);
    if (file && sidebar.isStreaming?.(file)) return "working";
    const instance = instanceFor(sessionId, file);
    if (!instances) return instance?.streaming ? "working" : "unknown";
    if (!instance) return null;
    return instance.streaming ? "working" : "idle";
  };
  controller = createSessionTabController({
    store: createLandingTabStore(),
    // A landing close never adopts or spawns a runtime.
    activateSession: async () => {},
    runtimeStateFor,
    runtimeTargetFor: (sessionId) => instanceFor(sessionId),
    occupancyFor: createOccupancyFor({
      canManage,
      occupancy: () => tauriDaemonTransport().occupancy(),
    }),
    stopRuntime: (args) => tauriDaemonTransport().stopAgent({ ...args, requireIdle: true }),
    notify: landingTabsNotify,
    canCloseRuntime: canManage,
    onEmptyActive: null,
    getCwd: () => owner?.path || "",
  });
  await controller.enterWorkspace({
    workspaceId,
    cwd: owner?.path || "",
    startActive: false,
    persistLastWorkspace: false,
  });
  if (controller.currentWorkspaceId() !== workspaceId) return;
  const tab = findOpenTab(controller.view().tabs, session);
  if (!tab) return;
  await controller.close(tab.sessionId);
  await publishProjectTabCounts();
  sidebar.render();
}

// Multi-window §5 entry 2: workspace-level "open in new window" rides the
// openWorkspace spawn+window chain; row clicks keep switching in place.
function openWorkspaceInNewWindow(workspace) {
  const path = workspace?.path || "";
  if (!path) return;
  transport
    .openWorkspace(path, { openWindow: true })
    .catch(() => renderLandingNotice(t("sidebar.openInNewWindowFailed")));
}

const sidebar = new SessionSidebar(
  document.getElementById("session-list"),
  handleSessionSelect,
  handleWorkspaceNewChat,
  {
    transport,
    onRegisterWorkspace: handleRegisterWorkspace,
    onOpenWorkspaceNewWindow: openWorkspaceInNewWindow,
    // The empty-registry "+ 添加项目" button opens the same picker flow as
    // the sidebar + buttons; without this seam the button renders dead.
    onOpenProject: () => addProjectViaPicker(),
    // No focus seam at landing: Focus-mode gating is "a workspace session is
    // selected", and landing selects none — the classic predicate (active
    // session or current workspace) can never pass here, so no `>` button.
    isCurrentWorkspace: () => false,
    onSessionNotice: (message) => renderLandingNotice(message),
    // Tabbed landing: a project row is the project entry (bind-only when the
    // project has no recorded active tab).
    onTabProjectEnter: (workspace) => void enterLandingProject(workspace),
    // The row menu carries the same two entries the tab bar offers. New is the
    // path-addressed spawn this page's row "+" already uses; Open selects the
    // row's project for the landing history dialog and creates nothing.
    onOpenProjectSession: (workspace) => openLandingRowHistory(workspace),
    onNewProjectSession: (workspace) => void handleWorkspaceNewChat(workspace),
    // Classic landing rows: the same Close entry and exact-stop capability the
    // main window offers; a shell that cannot stop a runtime renders none.
    canCloseSession: () => Boolean(transport?.capabilities?.management),
    onCloseSession: (session, rowProject) => void closeLandingSession(session, rowProject),
  },
);

// Tabbed rows count a project's unclosed tabs, which live in the stored sets —
// this page draws those rows before any workspace shell exists, so it has to
// publish the counts itself. Without it every row read 0 (Dr. Lin field report
// 2026-11-30: closing the current project sent the window here and the other
// projects' counts were gone).
const publishProjectTabCounts = createProjectTabCountsPublisher({
  sidebar,
  // Desktop reads the stored sets through the preference listing; a paired
  // device reads the same store's host-local documents for the rows it shows.
  readProjects: async () => {
    if (preferencesClient.available()) {
      return preferencesClient.list("ui.sessionTabs.project.");
    }
    return readStoredProjectDocs({
      store: createLandingTabStore(),
      projects: sidebar.projects,
    });
  },
});

// Same resize contract as the main app: the landing sidebar shares the
// persisted width key, so a sidebar widened to read full session names stays
// that width after entering a workspace.
createMainSidebarResizer(document.getElementById("sidebar"));

// ── Chrome wiring ────────────────────────────────────────────────────────────

setButtonIcon(document.getElementById("add-project-btn"), "folder-plus", { size: 16 });
setButtonIcon(document.getElementById("quick-chat-btn"), "message-circle", { size: 16 });
setButtonIcon(document.getElementById("refresh-sessions-btn"), "refresh-cw", { size: 16 });
replaceButtonGlyph(document.getElementById("settings-btn"), "settings", { size: 18 });
const landingIcon = document.getElementById("landing-add-project-icon");
if (landingIcon) landingIcon.replaceChildren(createIcon("plus", { size: 16 }));

function addProjectViaPicker() {
  if (launchInProgress) return;
  launchInProgress = true;
  void sidebar.addProjectViaPicker().finally(() => {
    launchInProgress = false;
  });
}
document.getElementById("add-project-btn")?.addEventListener("click", addProjectViaPicker);
document.getElementById("landing-add-project-btn")?.addEventListener("click", addProjectViaPicker);
// Remote host entry (T8): paste a connection offer, answer TOFU, done. T9
// replaces this with the sidebar host picker; landing needs a working path now.
setupLandingAddHost({ document, t });
// Host picker (spec §7): landing owns "pick a host" as well as "pick that
// host's workspace", because a host switch lands on `/` — this very page.
// Nothing to flush: landing has no composer draft (Quick Chat is
// landing-scoped and dies with the page), so a switch saves nothing.
setupHostSwitcher({ flush: () => {} });
document.getElementById("refresh-sessions-btn")?.addEventListener("click", () => {
  void sidebar.refresh().then(() => publishProjectTabCounts());
});
document.getElementById("quick-chat-btn")?.addEventListener("click", () => {
  if (transport.capabilities.native) void quickChatDialog.open();
});

wsClient.addEventListener("hostCapabilities", () => {
  // Ephemeral chat entry is native-only; the registry load needs an
  // authenticated hello first.
  document.getElementById("quick-chat-btn")?.classList.remove("hidden");
  void Promise.resolve(sidebar.refresh?.()).then(() => publishProjectTabCounts());
  // The module-top updater init ran before hello_ack and hid the whole
  // Updates section (hasUpdater gates on capabilities.native); re-run it now
  // that capabilities are real — same fix class as loadLandingPiVersion,
  // and the same shape app.js already uses for its own updater init.
  void updater.initUpdaterUI();
  // Cold start in tabs mode: the tabbed shell, then any recorded restore.
  void startTabbedLanding();
});
// App-global registry changed in another window — stay in sync. The
// initiating window is already navigating when it launched the change.
wsClient.addEventListener("registryChanged", (event) => {
  if (launchInProgress) return;
  const detail = event.detail || {};
  // A named close removes exactly that row: the reload that used to run here
  // re-read every project's count and published 0 for the projects whose sets
  // it could not see (Dr. Lin field report 2026-11-30).
  const closedId =
    sidebar.tabsMode && detail.reason === "removed" ? String(detail.workspaceId || "") : "";
  if (closedId) {
    const row = sidebar.projects.find((item) => workspaceIdsMatch(item, closedId));
    if (row) sidebar.removeProjectRow(row);
    return;
  }
  void sidebar.refresh();
});

// ── Settings (General + Appearance tabs at landing) ────────────────
// Theme, language, appearance, and updates are owner-less preferences
// served by control ops. Runtime- and workspace-bound tabs stay hidden: there
// is no live Pi and no workspace scope on this page.

// Tabs at landing: General, Appearance, Usage, skills, and extensions run on
// host ops; models, mcp, and configuration run on the lazily spawned
// bridge-service config runtime above (spec v2) — global-only, exactly the
// advisor/models machinery over an ephemeral sessionless Pi.
const LANDING_FUNCTIONAL_SETTINGS_TABS = new Set([
  "general",
  "daemon",
  "appearance",
  "environment",
  "usage",
  "skills",
  "subagents",
  "extensions",
  "models",
  "mcp",
  "configuration",
  // index.html is shared with the workspace shell, so a tab shipped there must
  // be listed here or the landing shell silently falls back to General.
  "sessions",
]);

function buildLandingThemeGrid() {
  const grid = document.getElementById("theme-grid");
  if (!grid) return;
  grid.replaceChildren();
  const current = getCurrentTheme();
  for (const [id, theme] of Object.entries(themes)) {
    const btn = document.createElement("button");
    btn.className = `theme-swatch${current === id ? " active" : ""}`;
    const colors = document.createElement("span");
    colors.className = "swatch-colors";
    for (const color of theme.colors || []) {
      const dot = document.createElement("span");
      dot.className = "swatch-dot";
      dot.style.background = color;
      colors.appendChild(dot);
    }
    btn.appendChild(colors);
    btn.addEventListener("click", (event) => {
      // Render + cookie now, DB mirror for durability (SPEC §6.2 step 3).
      void saveUserRenderPreference({
        client: preferencesClient,
        key: PREFERENCE_KEYS.theme,
        value: id,
        apply: () => applyTheme(id, { origin: { x: event.clientX, y: event.clientY } }),
      });
      grid.querySelectorAll(".theme-swatch").forEach((s) => {
        s.classList.remove("active");
      });
      btn.classList.add("active");
    });
    grid.appendChild(btn);
  }
}

function buildLandingLanguageSelector() {
  const select = document.getElementById("settings-language-select");
  if (!select) return;
  const current = getLanguagePreference();
  select.replaceChildren();
  for (const lang of LANGUAGES) {
    const option = document.createElement("option");
    option.value = lang.value;
    option.textContent = lang.nativeLabel ?? t(lang.labelKey);
    option.selected = current === lang.value;
    select.append(option);
  }
}

function openLandingSettings(tabKey = "general") {
  document.getElementById("settings-panel")?.classList.remove("hidden");
  // Same contract as the workspace page: Settings takes the whole surface.
  quickChatDialog.suspendForOverlay();
  selectLandingSettingsTab(tabKey);
  buildLandingThemeGrid();
  buildLandingLanguageSelector();
  buildLandingAppearanceSelectors();
  void chatInterfaceModeSelect.refresh();
  void loadLandingPiVersion();
  void piPathToggle.refresh();
}
// Launch-mode choice, same controller as the workspace shell: the select only
// writes the preference, and this page keeps the mode it sampled at launch. The
// read at setup time runs before the host handshake (no DB yet), so
// openLandingSettings re-reads the saved value.
const chatInterfaceModeSelect = setupChatInterfaceModeSelect({
  select: document.getElementById("settings-chat-interface-mode"),
  note: document.getElementById("settings-chat-interface-mode-note"),
  client: preferencesClient,
  t,
});

// Pi version rides a host control op (no runtime needed); the value is the
// embedded binary's locked version.
async function loadLandingPiVersion() {
  const value = document.getElementById("setting-pi-version-value");
  if (!value) return;
  if (value.dataset.loaded === "1") return;
  if (!transport.capabilities.native) {
    // Cold-start race: Settings can open before the authenticated hello
    // lands (capabilities flip to native on hello_ack). Retry once on the
    // event instead of leaving the row on "Loading..." forever — same fix
    // class as the 2026-09-21 MCP nav reveal.
    wsClient.addEventListener("hostCapabilities", () => void loadLandingPiVersion(), {
      once: true,
    });
    return;
  }
  try {
    value.textContent = String(await transport.getPiVersion());
    value.dataset.loaded = "1";
  } catch (error) {
    value.textContent = String(error?.message || error).slice(0, 56);
  }
}

const piPathToggle = setupPiPathToggle({
  transport,
  toggle: document.getElementById("toggle-pi-path"),
  note: document.getElementById("pi-path-note"),
});

// Settings → Daemon: the cold start renders this same
// Settings panel (index.html is shared by both shells), so the landing window
// wires the section too — the daemon commands validate the calling window's
// label against the app's window ledger, which records the landing window just
// like a workspace one.
const daemonSection = setupDaemonSection({
  loadWorkspaceSessions: (workspaceId) => transport.workspaceSessions(workspaceId),
});

const landingSubagents = setupSubagentsTab({
  container: document.getElementById("settings-subagents"),
  transport,
  confirmDiscard: (message) => showDomConfirm(message, { danger: true }),
  getWorkspaceIdentity: () => null,
  landingOnly: true,
  configGateway: landingConfig.configGateway,
});

// Environment works at landing too: check and install are host control-plane
// ops, so no config runtime or Pi session is involved. It probes on click only.
const environmentPage = setupEnvironmentPage({
  transport,
  openExternal: (url) => transport.openExternal(url),
});

// Session management is host control-plane work as well (scan, rename, archive
// and handoff are owner-scoped ops), so it runs unchanged in the landing shell.
const sessionManagementPage = setupSessionManagementPage({
  container: document.getElementById("settings-sessions"),
  transport,
});

function selectLandingSettingsTab(tabKey) {
  const target = LANDING_FUNCTIONAL_SETTINGS_TABS.has(tabKey) ? tabKey : "general";
  // Same lifecycle as the workspace shell: the daemon section polls while the
  // Daemon page is open and stops when it is left.
  if (target === "daemon") void daemonSection.activate();
  else daemonSection.leave();
  document.querySelectorAll(".settings-nav-item[data-settings-tab]").forEach((item) => {
    const tab = item.dataset.settingsTab;
    item.classList.toggle("active", tab === target);
  });
  document.querySelectorAll(".settings-tab[data-settings-panel]").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.settingsPanel === target);
  });
  if (target === "subagents") {
    void landingSubagents.activate();
  } else {
    landingSubagents.leave();
  }
  if (target === "environment") {
    void environmentPage.activate();
  } else {
    environmentPage.leave();
  }
  if (target === "sessions") {
    void sessionManagementPage.activate();
  } else {
    sessionManagementPage.leave();
  }
  if (target === "usage") {
    // Same lazy-load contract as the workspace shell: the dashboard fetches
    // only when its tab is first opened.
    void document.getElementById("settings-cost-dashboard")?.ensureLoaded?.();
    // Re-request quota on every entry (boot-time probe may have failed while
    // the runtime was still coming up; loadReports joins an in-flight call).
    void landingQuotaPanel?.loadReports();
  }
  if (target === "skills") {
    void skillsPage.activate();
  }
  if (target === "extensions") {
    void packageManager.auto();
  }
  if (target === "models") {
    void modelsPage.activate();
  }
  if (target === "mcp") {
    void mcpPage.activate();
  }
  if (target === "configuration") {
    void loadLandingConfigurationTab();
  }
}

landingSubagents.leave();
function closeLandingSettings() {
  document.getElementById("settings-panel")?.classList.add("hidden");
  quickChatDialog.resumeAfterOverlay();
  daemonSection.leave();
  void refreshLandingCredentialCard();
}

document.querySelectorAll(".settings-nav-item[data-settings-tab]").forEach((item) => {
  item.addEventListener("click", () => selectLandingSettingsTab(item.dataset.settingsTab));
});

document.getElementById("settings-language-select")?.addEventListener("change", async (event) => {
  const select = event.currentTarget;
  select.disabled = true;
  try {
    await saveUserRenderPreference({
      client: preferencesClient,
      key: PREFERENCE_KEYS.locale,
      value: select.value,
      apply: (preference) => setLocale(preference),
    });
    buildLandingLanguageSelector();
  } finally {
    select.disabled = false;
  }
});

document.getElementById("settings-btn")?.addEventListener("click", () => {
  openLandingSettings("general");
});
document.querySelector(".mode-link")?.addEventListener("click", closeLandingSettings);
// Same back-chevron the workspace shell renders into the settings panel's
// back button — without this the landing copy shows no `<`.
const settingsBackIcon = document
  .getElementById("settings-close")
  ?.querySelector(".settings-nav-back-icon");
if (settingsBackIcon) {
  const backIcon = createIcon("chevron-left", { size: 14 });
  if (backIcon) settingsBackIcon.replaceChildren(backIcon);
}
document.getElementById("settings-close")?.addEventListener("click", closeLandingSettings);
document.getElementById("settings-overlay")?.addEventListener("click", closeLandingSettings);
window.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const panel = document.getElementById("settings-panel");
  if (!panel?.classList.contains("hidden")) closeLandingSettings();
});

// ── Appearance (mirrors the workspace shell's cookie + DB dual-track) ──
const appearance = loadAppearanceCookie();

function currentPicotThemeIsDark() {
  const themeId = document.documentElement.getAttribute("data-theme") || getCurrentTheme();
  return themes[themeId]?.dark ?? true;
}

function applyLandingAppearance() {
  applyAppearanceToDom({
    chatFontSize: appearance.chatFontSize,
    previewFontSize: appearance.previewFontSize,
    markdownFontSize: appearance.markdownFontSize,
    previewTheme: appearance.previewTheme,
    markdownTheme: appearance.markdownTheme,
    picotThemeIsDark: currentPicotThemeIsDark(),
  });
}

const FONT_LEVEL_LABEL_KEYS = {
  small: "settings.fontLevel.small",
  normal: "settings.fontLevel.normal",
  medium: "settings.fontLevel.medium",
  large: "settings.fontLevel.large",
  xlarge: "settings.fontLevel.xlarge",
};

const landingFontControls = [
  {
    prefix: "settings-chat-font-size",
    pref: PREFERENCE_KEYS.chatFontSize,
    read: () => appearance.chatFontSize,
    write: (level) => {
      appearance.chatFontSize = normalizeFontLevel(level);
      saveAppearanceCookie({ chatFontSize: appearance.chatFontSize });
    },
  },
  {
    prefix: "settings-preview-font-size",
    pref: PREFERENCE_KEYS.previewFontSize,
    read: () => appearance.previewFontSize,
    write: (level) => {
      appearance.previewFontSize = normalizeFontLevel(level);
      saveAppearanceCookie({ previewFontSize: appearance.previewFontSize });
    },
  },
  {
    prefix: "settings-markdown-font-size",
    pref: PREFERENCE_KEYS.markdownFontSize,
    read: () => appearance.markdownFontSize,
    write: (level) => {
      appearance.markdownFontSize = normalizeFontLevel(level);
      saveAppearanceCookie({ markdownFontSize: appearance.markdownFontSize });
    },
  },
  {
    prefix: "settings-terminal-font-size",
    pref: PREFERENCE_KEYS.terminalFontSize,
    read: () => appearance.terminalFontSize,
    write: (level) => {
      appearance.terminalFontSize = normalizeFontLevel(level);
      saveAppearanceCookie({ terminalFontSize: appearance.terminalFontSize });
    },
  },
].map((control) => ({
  ...control,
  steps: document.getElementById(`${control.prefix}-steps`),
  marker: document.getElementById(`${control.prefix}-marker`),
  name: document.getElementById(`${control.prefix}-name`),
}));

function renderLandingFontControl(control) {
  renderThinkingEffort(control.read(), {
    thinkingSteps: control.steps,
    thinkingMarker: control.marker,
    thinkingName: control.name,
    levels: FONT_SIZE_LEVELS,
    nameFor: (level) => t(FONT_LEVEL_LABEL_KEYS[level]),
  });
}

function syncLandingTerminalDisplaySettings() {
  const scrollback = document.getElementById("settings-terminal-scrollback-input");
  if (scrollback) scrollback.value = String(appearance.terminalScrollbackLimit);
  const smooth = document.getElementById("settings-terminal-smooth-scroll-input");
  if (smooth) smooth.value = String(appearance.terminalSmoothScrollDuration);
  document
    .getElementById("toggle-terminal-webgl")
    ?.classList.toggle("on", Boolean(appearance.terminalWebglRenderer));
}

function buildLandingAppearanceSelectors() {
  for (const control of landingFontControls) renderLandingFontControl(control);
  const previewSelect = document.getElementById("settings-preview-theme-select");
  if (previewSelect) {
    renderPreviewThemeOptions({
      select: previewSelect,
      selected: appearance.previewTheme,
      t,
    });
  }
  const markdownSelect = document.getElementById("settings-markdown-theme-select");
  if (markdownSelect) {
    renderMarkdownThemeOptions({
      select: markdownSelect,
      selected: appearance.markdownTheme,
      t,
    });
  }
  const terminalSelect = document.getElementById("settings-terminal-theme-select");
  if (terminalSelect) {
    terminalSelect.replaceChildren();
    const labels = {
      system: t("settings.terminal.themeSystem"),
      light: t("settings.terminal.themeLight"),
      dark: t("settings.terminal.themeDark"),
    };
    for (const mode of TERMINAL_THEME_MODES) {
      const option = document.createElement("option");
      option.value = mode;
      option.textContent = labels[mode] || mode;
      option.selected = mode === appearance.terminalThemeMode;
      terminalSelect.append(option);
    }
  }
  syncLandingTerminalDisplaySettings();
}

// Font-size sliders: click a dot to pick that level; the setter persists and
// applies, then the control re-renders thumb + label.
for (const control of landingFontControls) {
  control.steps?.addEventListener("click", (event) => {
    const dot = event.target.closest(".thinking-effort-dot");
    if (!dot) return;
    control.write(dot.dataset.level);
    void saveUserRenderPreference({
      client: preferencesClient,
      key: control.pref,
      value: control.read(),
      apply: () => applyLandingAppearance(),
    });
    renderLandingFontControl(control);
  });
}

document.getElementById("settings-preview-theme-select")?.addEventListener("change", (event) => {
  appearance.previewTheme = normalizePreviewThemeMode(event.currentTarget.value);
  saveAppearanceCookie({ previewTheme: appearance.previewTheme });
  void saveUserRenderPreference({
    client: preferencesClient,
    key: PREFERENCE_KEYS.previewTheme,
    value: appearance.previewTheme,
    apply: () => applyLandingAppearance(),
  });
});

document.getElementById("settings-markdown-theme-select")?.addEventListener("change", (event) => {
  appearance.markdownTheme = normalizeMarkdownThemeId(event.currentTarget.value);
  saveAppearanceCookie({ markdownTheme: appearance.markdownTheme });
  void saveUserRenderPreference({
    client: preferencesClient,
    key: PREFERENCE_KEYS.markdownTheme,
    value: appearance.markdownTheme,
    apply: () => applyLandingAppearance(),
  });
});

document.getElementById("settings-terminal-theme-select")?.addEventListener("change", (event) => {
  appearance.terminalThemeMode = normalizeThemeMode(event.currentTarget.value);
  saveAppearanceCookie({ terminalThemeMode: appearance.terminalThemeMode });
  void saveUserRenderPreference({
    client: preferencesClient,
    key: PREFERENCE_KEYS.terminalThemeMode,
    value: appearance.terminalThemeMode,
    apply: () => {},
  });
});

document
  .getElementById("settings-terminal-scrollback-input")
  ?.addEventListener("change", (event) => {
    appearance.terminalScrollbackLimit = normalizeScrollbackLimit(event.currentTarget.value);
    event.currentTarget.value = String(appearance.terminalScrollbackLimit);
    saveAppearanceCookie({ terminalScrollbackLimit: appearance.terminalScrollbackLimit });
    void saveUserRenderPreference({
      client: preferencesClient,
      key: PREFERENCE_KEYS.terminalScrollbackLimit,
      value: appearance.terminalScrollbackLimit,
      apply: () => {},
    });
  });

document
  .getElementById("settings-terminal-smooth-scroll-input")
  ?.addEventListener("change", (event) => {
    appearance.terminalSmoothScrollDuration = normalizeSmoothScrollDuration(
      event.currentTarget.value,
    );
    event.currentTarget.value = String(appearance.terminalSmoothScrollDuration);
    saveAppearanceCookie({ terminalSmoothScrollDuration: appearance.terminalSmoothScrollDuration });
    void saveUserRenderPreference({
      client: preferencesClient,
      key: PREFERENCE_KEYS.terminalSmoothScrollDuration,
      value: appearance.terminalSmoothScrollDuration,
      apply: () => {},
    });
  });

document.getElementById("toggle-terminal-webgl")?.addEventListener("click", (event) => {
  appearance.terminalWebglRenderer = !appearance.terminalWebglRenderer;
  saveAppearanceCookie({ terminalWebglRenderer: appearance.terminalWebglRenderer });
  event.currentTarget.classList.toggle("on", appearance.terminalWebglRenderer);
  void saveUserRenderPreference({
    client: preferencesClient,
    key: PREFERENCE_KEYS.terminalWebglRenderer,
    value: appearance.terminalWebglRenderer,
    apply: () => {},
  });
});

onLocaleChange(() => {
  buildLandingLanguageSelector();
  buildLandingAppearanceSelectors();
});

// ── Window dragging ──────────────────────────────────────────────
// `-webkit-app-region` is inert on WKWebView; the functional mechanism is the
// Tauri startDragging call, wired here for the landing strip, the settings
// panel's drag strip, and the sidebar header (guarded against its controls).
function startWindowDrag(event) {
  if (event.button !== 0) return;
  if (event.target.closest("button, a, input, select, textarea, [role=button], .mode-link")) {
    return;
  }
  window.__TAURI__?.window?.getCurrentWindow().startDragging();
}

for (const region of [
  document.querySelector(".landing-drag-strip"),
  document.getElementById("settings-drag-region"),
  document.querySelector(".sidebar-header"),
]) {
  region?.addEventListener("mousedown", startWindowDrag);
}

// Updates are a legitimate landing-time check: check/install ride control ops
// and need no runtime or workspace binding.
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
  sidebarUpdateBtn: document.getElementById("sidebar-update-btn"),
  onOpenSettings: openLandingSettings,
});
void updater.initUpdaterUI();

// The Usage tab's cost dashboard element lazy-loads on first activation and
// shares this page's transport (same contract as the workspace shell).
let landingQuotaPanel = null;
{
  const { setCostDashboardTransport } = await import("./cost/dashboard.js");
  setCostDashboardTransport(transport);
  // Provider quota rides the landing ConfigGateway (same temporary pi instance
  // the model/MCP pages use) and mounts in its own Settings tab.
  const { createProviderQuotaPanel } = await import("./cost/provider-quota-panel.js");
  const { quotaLocaleBundle } = await import("./cost/quota-locale.js");
  landingQuotaPanel = createProviderQuotaPanel(
    {
      container: () => globalThis.document?.getElementById("settings-provider-quota") ?? null,
      gateway: landingConfig.configGateway,
      dataTransport: transport,
    },
    { locale: quotaLocaleBundle() },
  );
  void landingQuotaPanel.loadReports();
}

// The Usage page's in-page sub-tabs must work on the landing shell too: app.js
// wires them for the workspace shell, but a cold start renders this document.
setupUsageTabs({
  onSelect: (view) => {
    if (view === "quota") void landingQuotaPanel?.loadReports();
    else void document.getElementById("settings-cost-dashboard")?.ensureLoaded?.();
  },
});

// ── Skills page (custom + inline install; packages sub-tab is bridge-bound) ──
// Discovered-skills inventory rides host control ops, so the tab works at
// landing. The "packages" sub-tab (扩展中的技能) stays bridge-bound — its
// inventory/mutation carries project-delta semantics only the bridge
// implements — but it is a regular shell tab here (clickable, keyboard nav),
// fed through landingBridgeRpcCommand below.

function landingSkillRpc(cmd) {
  const handlers = {
    list_skill_inventory: () => transport.listSkillInventory(cmd.scope),
    set_skill_enabled: () => transport.setSkillEnabled(cmd.scope, cmd.target, cmd.enabled),
  };
  const handler = handlers[cmd?.type];
  if (!handler) {
    return Promise.resolve({ success: false, error: `${cmd?.type} is unavailable at landing` });
  }
  return handler().then(
    (data) => ({ success: true, data: data ?? {} }),
    (error) => ({ success: false, error: error?.message || String(error) }),
  );
}

const skillsSaveMessageEl = document.getElementById("settings-skills-save-message");
const skillsSaveFeedback = {
  showSuccess: (message) => showSettingsSaveSuccess(skillsSaveMessageEl, message),
  showError: (message) => showSettingsSaveError(skillsSaveMessageEl, message),
};

const skillsPage = setupSkillsPage({
  container: document.getElementById("settings-skills"),
  rpcCommand: landingSkillRpc,
  // Project-scoped skills need a registered workspace: hide the tab at
  // landing instead of rendering an entry that errors on click.
  scopes: ["global"],
  ...skillsSaveFeedback,
  onInstallRequest: (scope, trigger) => {
    if (skillsInstallPage.open(scope, { trigger })) syncSkillsInstallArea();
  },
});

const skillsInstallPanelEl = document.getElementById("settings-install-skills");
const skillsInstallPage = setupSkillsInstallTab({
  container: skillsInstallPanelEl,
  transport,
  isProjectTrusted: () => skillsPage.isProjectTrusted(),
  // Landing has no workspace: global installs work, the project target is
  // disabled with an explicit note (Dr. Lin 2026-09-22).
  hasWorkspace: () => false,
  ...skillsSaveFeedback,
  onStateChange: () => syncSkillsInstallArea(),
  onClose: () => syncSkillsInstallArea(),
});

// Same arrangement as the workspace shell: the custom tab's install entry
// opens the install area below the custom list, locked to the scope being
// displayed. Landing only ever offers the global entry.
let skillsCustomTabActive = true;
function syncSkillsInstallArea() {
  skillsPage.setInstallLocked(skillsInstallPage.isOpen());
  if (skillsCustomTabActive) {
    skillsInstallPanelEl.classList.toggle("hidden", !skillsInstallPage.isOpen());
  }
}

// The packages sub-tab rides the landing config runtime (bridge-bound,
// global-only inventory — same op semantics as the workspace page).
const packageSkillsPage = setupPackageSkillsTab({
  container: document.getElementById("settings-package-skills"),
  rpcCommand: landingBridgeRpcCommand,
  ...skillsSaveFeedback,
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
    return Promise.resolve();
  },
});

// ── Bridge-bound settings pages (config runtime; global-only) ────────────────
// Models / MCP / Configuration ride the lazily spawned bridge service. The
// gateway proxies ensure the runtime on first call, so activation order is
// just "open the tab".

/** Params for the package-skills bridge ops (the only bridge consumers here). */
const LANDING_BRIDGE_OPS = {
  list_package_skill_inventory: (cmd) => ({ scope: cmd?.scope }),
  set_package_skill_enabled: (cmd) => ({
    scope: cmd?.scope,
    target: cmd?.target,
    enabled: cmd?.enabled,
  }),
};

/**
 * Bridge op adapter for package-skills. The tab consumes the workspace
 * `nativeRpcCommand` envelope (`{ success, data }` / `{ success: false,
 * error }`), so this must translate the ConfigGateway's `{ ok, data }` rather
 * than hand the tab a bare payload — that mismatch silently rendered "no
 * extension skills" (2026-09-21).
 */
async function landingBridgeRpcCommand(cmd) {
  const buildParams = LANDING_BRIDGE_OPS[cmd?.type];
  if (!buildParams) {
    return { success: false, error: `unsupported landing bridge op: ${cmd?.type}` };
  }
  try {
    const result = await landingConfig.configGateway.call(cmd.type, buildParams(cmd));
    if (!result?.ok) return { success: false, error: result?.error || `${cmd.type} failed` };
    return { success: true, data: result.data ?? {} };
  } catch (error) {
    return { success: false, error: error?.message ?? String(error) };
  }
}

const modelsPage = setupModelsPage({
  configGateway: landingConfig.configGateway,
  oauthGateway: landingConfig.oauthGateway,
  onModelConfigurationChanged: () => {},
});

const mcpPage = setupMcpPage({
  masterEl: document.getElementById("mcp-master"),
  detailEl: document.getElementById("mcp-detail"),
  tabs: document.querySelectorAll("[data-mcp-tab]"),
  navItem: document.querySelector('[data-settings-tab="mcp"]'),
  configGateway: landingConfig.configGateway,
  // Sign-in rides the host control plane (the Rust host spawns `pi mcp`), not
  // the session runtime the config gateway needs.
  mcpLogin: createMcpHostOps(transport),
  openExternal: (url) => transport.openExternal(url),
  captionEl: document.getElementById("mcp-tab-caption"),
  // Landing has no workspace: constant context and no routing target, so every
  // project-scoped MCP action rejects instead of guessing a workspace.
  getContextKey: () => "landing",
});

// Configuration page: three global file editors + the agent controls. The
// save-status helpers bind to one message element inside the panel.
const configSaveMessageEl = document.createElement("div");
document
  .querySelector('[data-settings-panel="configuration"] .settings-body')
  ?.prepend(configSaveMessageEl);
const settingsConfigPage = setupSettingsConfig({
  configGateway: landingConfig.configGateway,
  clearSettingsSaveMessage: () => clearSettingsSaveMessage(configSaveMessageEl),
  setSettingsSaveButtonSaving: setSettingsSaveButtonSaving,
  showSettingsSaveError: (message) => showSettingsSaveError(configSaveMessageEl, message),
  showSettingsSaveSuccess: (message) => showSettingsSaveSuccess(configSaveMessageEl, message),
});

async function loadLandingConfigurationTab() {
  await Promise.all([
    settingsConfigPage.loadInlineConfigEditor(),
    settingsConfigPage.loadAgentsMdEditor(),
    settingsConfigPage.loadAppendSystemMdEditor(),
    loadLandingAgentDefaults(),
  ]);
}

// ── Configuration agent controls (global defaults via the bridge) ───────────
// Session-bound affordances ("apply to current session") have no object at
// landing; only the global-default writes are wired.
const landingAutoCompactToggle = document.getElementById("toggle-auto-compact");
const landingCodemodeToggle = document.getElementById("toggle-codemode");
const landingThinkingSteps = document.getElementById("thinking-effort-steps");
const landingThinkingMarker = document.getElementById("thinking-effort-marker");
const landingThinkingName = document.getElementById("thinking-effort-name");
const landingShowThinkingToggle = document.getElementById("toggle-show-thinking");
const LANDING_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];
let landingThinkingLevel = "medium";

function renderLandingThinkingControl() {
  renderThinkingEffort(landingThinkingLevel, {
    thinkingSteps: landingThinkingSteps,
    thinkingMarker: landingThinkingMarker,
    thinkingName: landingThinkingName,
    levels: LANDING_THINKING_LEVELS,
    nameFor: (level) => level,
  });
}

async function loadLandingAgentDefaults() {
  try {
    const compaction = await landingConfig.configGateway.call("get_default_auto_compaction");
    if (compaction?.ok && typeof compaction.data?.enabled === "boolean") {
      landingAutoCompactToggle?.classList.toggle("on", compaction.data.enabled);
    }
  } catch {
    // Leave the control untouched; a failed read must not fake a default.
  }
  try {
    const codemode = await landingConfig.configGateway.call("get_default_codemode");
    if (codemode?.ok && typeof codemode.data?.enabled === "boolean") {
      landingCodemodeToggle?.classList.toggle("on", codemode.data.enabled);
    }
  } catch {
    // Same contract: keep the neutral default.
  }
  try {
    const thinking = await landingConfig.configGateway.call("get_default_thinking_level");
    const level = thinking?.data?.level;
    if (thinking?.ok && LANDING_THINKING_LEVELS.includes(level)) {
      landingThinkingLevel = level;
    }
  } catch {
    // Same contract: keep the neutral default.
  }
  renderLandingThinkingControl();
}

landingAutoCompactToggle?.addEventListener("click", () => {
  const next = !landingAutoCompactToggle.classList.contains("on");
  void landingConfig.configGateway
    .call("set_default_auto_compaction", { enabled: next })
    .then((result) => {
      if (result?.ok) landingAutoCompactToggle.classList.toggle("on", next);
      else showSettingsSaveError(configSaveMessageEl, result?.error || "save failed");
    })
    .catch((error) => showSettingsSaveError(configSaveMessageEl, String(error?.message || error)));
});

landingCodemodeToggle?.addEventListener("click", () => {
  const next = !landingCodemodeToggle.classList.contains("on");
  void landingConfig.configGateway
    .call("set_default_codemode", { enabled: next })
    .then((result) => {
      if (result?.ok) landingCodemodeToggle.classList.toggle("on", next);
      else showSettingsSaveError(configSaveMessageEl, result?.error || "save failed");
    })
    .catch((error) => showSettingsSaveError(configSaveMessageEl, String(error?.message || error)));
});

landingThinkingSteps?.querySelectorAll(".thinking-effort-dot").forEach((dot) => {
  dot.addEventListener("click", () => {
    const level = dot.dataset.level;
    if (!LANDING_THINKING_LEVELS.includes(level)) return;
    landingThinkingLevel = level;
    renderLandingThinkingControl();
    void landingConfig.configGateway
      .call("set_default_thinking_level", { level })
      .then((result) => {
        if (!result?.ok) showSettingsSaveError(configSaveMessageEl, result?.error || "save failed");
      })
      .catch((error) =>
        showSettingsSaveError(configSaveMessageEl, String(error?.message || error)),
      );
  });
});

landingShowThinkingToggle?.addEventListener("click", () => {
  const next = !landingShowThinkingToggle.classList.contains("on");
  landingShowThinkingToggle.classList.toggle("on", next);
  void saveUserRenderPreference({
    client: preferencesClient,
    key: PREFERENCE_KEYS.showThinking,
    value: next,
    apply: () => {},
  });
});
landingShowThinkingToggle?.addEventListener("click", () => {
  const next = !landingShowThinkingToggle.classList.contains("on");
  landingShowThinkingToggle.classList.toggle("on", next);
  void saveUserRenderPreference({
    client: preferencesClient,
    key: PREFERENCE_KEYS.showThinking,
    value: next,
    apply: () => {},
  });
});

// Task notifications: the same DB-backed preference the app entry gates its
// runtime-frame trigger on. Landing has no frames, so the toggle only edits
// the stored value; the markup's default-on matches the enabled-by-default
// flag, so no initial read is needed (same contract as show-thinking).
const landingTaskNotificationsToggle = document.getElementById("toggle-task-notifications");
landingTaskNotificationsToggle?.addEventListener("click", () => {
  const next = !landingTaskNotificationsToggle.classList.contains("on");
  landingTaskNotificationsToggle.classList.toggle("on", next);
  void saveUserRenderPreference({
    client: preferencesClient,
    key: PREFERENCE_KEYS.taskNotifications,
    value: next,
    apply: () => {},
  });
});

// The MCP nav is statically visible: native MCP ships with every Pi 0.99+
// runtime, so there is no adapter-detection gate anymore.

// ── Zero-credential first-run card ───────────────────────────────────────────
const landingCredentialCard = document.getElementById("landing-credential-card");

async function refreshLandingCredentialCard() {
  if (!landingCredentialCard || !transport.capabilities.native) return;
  try {
    const result = await transport.hasAnyCredentials();
    landingCredentialCard.classList.toggle("hidden", Boolean(result));
  } catch {
    landingCredentialCard.classList.add("hidden");
  }
}

landingCredentialCard?.addEventListener("click", () => {
  openLandingSettings("models");
});

void refreshLandingCredentialCard();

// ── Extensions page (host control ops; global-only at landing) ──
// Package list/updates/installs run the bundled pi CLI from the host. At
// landing the location set has no project root, so project-scoped actions
// error with a clear message; global package management works fully.

function landingSetExtensionActionButton(button, label, loading = false) {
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

const packageManager = setupPackageManager({
  root: document,
  transport,
  nativeAvailable: () => transport.capabilities.native,
  t,
  getWorkspaceId: () => "",
  getSessionId: () => "",
  onRestarted: () => {},
  // Advisor's section (and future bridge-family package settings) renders
  // through the landing config runtime; the proxy spawns on demand.
  configGateway: landingConfig.configGateway,
});

const packageBrowse = setupPackageBrowse({
  root: document,
  transport,
  nativeAvailable: () => transport.capabilities.native,
  managementAvailable: () => transport.capabilities.management,
  t,
  createIcon,
  renderPackageInstallFailure,
  setExtensionActionButton: landingSetExtensionActionButton,
  onInstalledChanged: () => packageManager?.load({ recheck: false }),
});

setupExtensionsTabShell({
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

// ── Reveal + boot ────────────────────────────────────────────────────────────

// Sidebar state restore before the first registry load (same contract as the
// workspace shell): expansion/search seed the first render.
const pendingNavState = consumeNavState();
if (pendingNavState) {
  sidebar.expandedWorkspaces = pendingNavState.expandedWorkspaces;
  sidebar.searchQuery = pendingNavState.searchQuery;
}
const cachedProjects = readCachedSidebarProjects();
if (cachedProjects) {
  sidebar.projects = cachedProjects;
  sidebar._registryPins = registryPinsFromProjects(cachedProjects);
  sidebar.render();
}

document.body.classList.add("landing-mode");
const landing = document.getElementById("landing");
landing?.classList.remove("hidden");
landing?.setAttribute("aria-hidden", "false");

wsClient.connect();
