// ABOUTME: Verifies the landing bootstrap: seam routing into enterWorkspace,
// ABOUTME: the prepare→commit→navigate contract with no chat-lifecycle objects,
// ABOUTME: locale-following copy, and Quick Chat entry visibility.
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// The shipped host picker markup, not a re-typed fixture: landing wires the
// same picker the app shell does, so its markup must be present here too.
const INDEX = new JSDOM(readFileSync("public/index.html", "utf8")).window.document;
const HOST_PICKER_HTML = INDEX.getElementById("host-picker").outerHTML;
const HOST_BUTTON_HTML = INDEX.getElementById("host-switcher-btn").outerHTML;

test("every shipped settings tab is registered as functional at landing", () => {
  // index.html is shared by both shells: a nav item it ships must not silently
  // fall back to General in the landing shell (the sessions tab shipped that way).
  const block = landingCodeOnly.match(
    /const LANDING_FUNCTIONAL_SETTINGS_TABS = new Set\(\[([\s\S]*?)\]\);/,
  );
  expect(block).not.toBeNull();
  const registered = new Set([...block[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]));
  const shipped = [...INDEX.querySelectorAll(".settings-nav-item[data-settings-tab]")].map(
    (item) => item.dataset.settingsTab,
  );
  expect(shipped.length).toBeGreaterThan(0);
  expect(shipped.filter((tab) => !registered.has(tab))).toEqual([]);
});

test("landing exposes only Global subagents without workspace identity", () => {
  const source = readFileSync("public/landing.js", "utf8");
  expect(source).toContain('"subagents",');
  expect(source).toContain("landingOnly: true");
  expect(source).toContain('if (target === "subagents")');
});

const landingSource = readFileSync("public/landing.js", "utf8");
const landingCodeOnly = landingSource
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .map((line) => line.replace(/^\s*\/\/.*$/, ""))
  .join("\n");

const harness = vi.hoisted(() => ({
  transport: null,
  sidebarInstance: null,
  wsClient: null,
  daemon: null,
  daemonOptions: null,
  sessionManagement: null,
  sessionManagementOptions: null,
}));

vi.mock("./settings/session-management-page.js", () => ({
  setupSessionManagementPage: (options) => {
    harness.sessionManagementOptions = options;
    harness.sessionManagement = { activate: vi.fn(), leave: vi.fn() };
    return harness.sessionManagement;
  },
}));

vi.mock("./settings/daemon-section.js", () => ({
  setupDaemonSection: (options) => {
    harness.daemonOptions = options;
    harness.daemon = { activate: vi.fn(), leave: vi.fn() };
    return harness.daemon;
  },
}));

vi.mock("./app/websocket-client.js", () => ({
  resolveWebSocketUrl: () => "ws://127.0.0.1:0/v2/ws",
  /**
   * Minimal stand-in for the host's landing config runtime: it answers
   * `/picot-config` prompts over the ephemeral channel exactly like the real
   * hub (`__picotConfig` notify), so the bridge-backed tabs are exercised
   * end to end instead of dying on a missing transport method.
   */
  WebSocketClient: class extends EventTarget {
    constructor() {
      super();
      this.requests = 0;
    }
    connect() {}
    configAnswer(op) {
      if (op === "list_package_skill_inventory") {
        return {
          ok: true,
          data: {
            scope: "global",
            trusted: true,
            packages: [
              {
                id: "npm:pi-fff",
                source: "npm:pi-fff",
                identity: "npm:pi-fff",
                scope: "global",
                effectivePackageRoot: "/pkg/pi-fff",
                candidates: [
                  {
                    id: "npm:pi-fff::/pkg/pi-fff/skills/fff/SKILL.md",
                    canonicalPath: "/pkg/pi-fff/skills/fff/SKILL.md",
                    relativePath: "skills/fff",
                    name: "fff-skill",
                    enabled: true,
                    description: "fixture skill",
                    diagnostics: [],
                  },
                ],
                diagnostics: [],
              },
            ],
          },
        };
      }
      if (op === "list_model_catalog") return { ok: true, data: { providers: [] } };
      if (op === "list_scoped_models") return { ok: true, data: { modelIds: [] } };
      return { ok: true, data: {} };
    }
    sendEphemeral(instanceId, generation, payload) {
      const requestId = `ep-${++this.requests}`;
      const message = String(payload?.message ?? "");
      const configId = message.match(/"id":"([^"]+)"/)?.[1];
      const op = message.match(/"op":"([^"]+)"/)?.[1];
      if (configId && op) {
        queueMicrotask(() =>
          this.dispatchEvent(
            new CustomEvent("ephemeralEvent", {
              detail: {
                type: "ephemeral_event",
                instanceId,
                generation,
                requestId,
                payload: {
                  type: "extension_ui_request",
                  id: `ui-${requestId}`,
                  message: JSON.stringify({
                    __picotConfig: configId,
                    ...this.configAnswer(op),
                  }),
                },
              },
            }),
          ),
        );
      }
      return requestId;
    }
  },
}));

vi.mock("./app/transport.js", () => ({
  initTransport: ({ wsClient }) => {
    harness.wsClient = wsClient;
    return harness.transport;
  },
}));

vi.mock("./sidebar/index.js", () => ({
  SessionSidebar: class {
    constructor(_container, onSessionSelect, onNewChat, options) {
      // The seams live on the instance itself: landing.js holds `new
      // SessionSidebar(...)` and calls methods on it, so a bare class with
      // only a recorded literal would make every sidebar.* call throw.
      Object.assign(this, {
        onSessionSelect,
        onNewChat,
        onRegisterWorkspace: options.onRegisterWorkspace,
        onOpenProject: options.onOpenProject,
        onWorkspaceFocus: options.onWorkspaceFocus,
        canFocusWorkspace: options.canFocusWorkspace,
        isCurrentWorkspace: options.isCurrentWorkspace,
        onOpenWorkspaceNewWindow: options.onOpenWorkspaceNewWindow,
        expandedWorkspaces: new Set(),
        searchQuery: "",
        projects: [],
        _registryPins: null,
        render: () => {},
        refresh: () => harness.refreshCalls.push(1),
        addProjectViaPicker: async () => {
          harness.pickerCalls.push(1);
          return this.onRegisterWorkspace?.("/tmp/picked");
        },
      });
      harness.sidebarInstance = this;
    }
  },
}));

// The temporary Pi's model list for the landing Quick Chat fixture. The
// catalog below vets only the first entry, so a rendered list proves the
// catalog was fetched AND applied (an empty list means "no catalog", the
// fail-closed default in models/selection.js).
const QUICK_CHAT_MODELS = [
  { id: "claude-sonnet-4-20250514", provider: "anthropic", contextWindow: 200000 },
  { id: "claude-haiku-4", provider: "anthropic", contextWindow: 100000 },
];
const QUICK_CHAT_VISIBLE_MODEL = "claude-sonnet-4-20250514";

function makeTransportStub() {
  let ephemeralRequests = 0;
  return {
    capabilities: { native: true },
    listSkillInventory: async () => ({ skills: [] }),
    setSkillEnabled: async () => ({}),
    // The install entry opens straight into the native picker; a forever-
    // pending pick keeps the area deterministically in the scanning state.
    pickSkillSource: () => new Promise(() => {}),
    getPreference: async () => ({ value: true }),
    listPiPackages: async () => ({ packages: [] }),
    hasAnyCredentials: async () => true,
    spawnConfigRuntime: async () => ({ instanceId: "inst-1", generation: 1, kind: "config" }),
    runtimeInstances: async () => ({ instances: [] }),
    // Landing Quick Chat: the host broker answers ephemeral commands with an
    // `ephemeral_event` frame carrying the request id the runtime is waiting
    // on. Landing has no chat renderer, so this is the only reply path.
    createEphemeral: vi.fn(async () => ({
      instanceId: "qc-1",
      generation: 1,
      kind: "quick-chat",
      state: "ready",
      title: null,
      unread: false,
    })),
    closeEphemeral: vi.fn(async () => undefined),
    approveWindowClose: vi.fn(async () => undefined),
    cancelWindowClose: vi.fn(async () => undefined),
    sendEphemeral: (instanceId, generation, payload) => {
      const requestId = `eph-${++ephemeralRequests}`;
      if (payload?.type === "get_available_models") {
        queueMicrotask(() =>
          harness.wsClient?.dispatchEvent(
            new CustomEvent("ephemeralEvent", {
              detail: {
                type: "ephemeral_event",
                instanceId,
                generation,
                requestId,
                payload: {
                  type: "response",
                  id: requestId,
                  success: true,
                  data: { models: QUICK_CHAT_MODELS },
                },
              },
            }),
          ),
        );
      }
      return requestId;
    },
    prepareWorkspaceTarget: async (targetCwd, options) => {
      harness.prepares.push({ targetCwd, options });
      const generation = 100 + harness.prepares.length;
      harness.generations.push(generation);
      return {
        classification: "cross",
        transitionGeneration: generation,
        // Same document origin: landing's navigate guard rejects cross-origin
        // targets, exactly like production where every workspace route shares
        // the host origin.
        targetOrigin: `${harness.origin}/workspaces/wid/sessions/sid-${harness.prepares.length}`,
        targetWorkspaceId: "wid",
        targetSessionId: `sid-${harness.prepares.length}`,
      };
    },
    commitWorkspaceTransition: async (generation) => {
      harness.commits.push(generation);
      return { targetOrigin: "http://127.0.0.1:9", workspaceGeneration: generation };
    },
    cancelWorkspaceTransition: async () => {},
    openWorkspace: vi.fn(async () => ({ workspaceId: "wid-2", sessionId: "sid-2" })),
  };
}

const booted = { value: null };
const navigation = { calls: [] };

/** jsdom's location.assign is an own non-configurable value property, but
 * `window.location` itself is configurable: swap the whole object once and
 * record every assign target. */
function trackNavigation() {
  if (!navigation.patched) {
    const real = { ...window.location };
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...real, assign: (url) => navigation.calls.push(String(url)) },
    });
    navigation.patched = true;
  }
  navigation.calls.length = 0;
  return navigation.calls;
}

function installDom() {
  document.body.innerHTML = `
    <div class="app-layout">
      <div class="sidebar" id="sidebar">
        <button id="add-project-btn"></button>
        <button id="quick-chat-btn" class="hidden"></button>
        <button id="refresh-sessions-btn"></button>
        <div class="session-list" id="session-list"></div>
        <button id="settings-btn"></button>
        <div class="sidebar-footer">${HOST_PICKER_HTML}${HOST_BUTTON_HTML}</div>
        <button id="toggle-pi-path"></button>
        <span id="pi-path-note"></span>
      </div>
      <div class="workspace"><div class="main">
        <div id="quick-chat-dialog-root"></div>
        <div id="quick-chat-chip-root"></div>
      </div></div>
      <div class="landing hidden" id="landing" aria-hidden="true">
        <div class="landing-drag-strip" aria-hidden="true"></div>
        <svg class="pi-logo-mark" viewBox="0 0 800 800" aria-hidden="true"></svg>
        <div class="landing-name">Picot</div>
        <p class="landing-hint" data-i18n="landing.hint"></p>
        <button type="button" class="landing-btn" id="landing-add-project-btn">
          <span class="landing-btn-icon" id="landing-add-project-icon"></span>
          <span data-i18n="sidebar.addProject"></span>
        </button>
        <div class="landing-notice hidden" id="landing-notice" role="status"></div>
      </div>
      <div id="settings-skills-save-message"></div>
      <button data-skills-page-tab="discovered">Custom</button>
      <button data-skills-page-tab="packages">Packages</button>
      <div id="settings-skills"></div>
      <div id="settings-subagents"></div>
      <div id="settings-install-skills"></div>
      <div id="settings-package-skills"></div>
      <div class="settings-section" id="setting-updater-section">
        <div class="settings-row" id="setting-pi-version">
          <span id="setting-pi-version-value">Loading...</span>
        </div>
        <div class="settings-row">
          <span id="setting-app-version-value">Loading...</span>
        </div>
        <div class="settings-row">
          <button id="btn-check-updates">Check now</button>
        </div>
        <div class="settings-row" id="setting-update-status-row" hidden>
          <span id="setting-update-status"></span>
        </div>
        <div class="settings-row" id="setting-update-install-row" hidden>
          <button id="btn-install-update"></button>
        </div>
      </div>
      <button id="sidebar-update-btn" class="hidden"></button>
      <button data-extensions-tab="installed">Installed</button>
      <button data-extensions-tab="community">Community</button>
      <div id="extensions-installed">
        <div id="pkg-manager-groups"></div>
        <div id="pkg-manager-detail"></div>
        <div id="pkg-manager-footer"></div>
      </div>
      <div id="extensions-community">
        <div id="pkg-browse-list"></div>
        <input id="pkg-browse-search" />
        <div id="pkg-browse-pills"></div>
        <div id="pkg-browse-count"></div>
        <div id="pkg-browse-sort"></div>
      </div>
    </div>`;
}

/** Some panels are wired at module init, so markup injected after boot has no
 * listeners; pass it here to have it present before landing.js runs. */
async function bootLanding(extraMarkup = "") {
  installDom();
  if (extraMarkup) document.body.insertAdjacentHTML("beforeend", extraMarkup);
  harness.origin = window.location.origin;
  harness.transport = makeTransportStub();
  harness.prepares = [];
  harness.generations = [];
  harness.commits = [];
  harness.refreshCalls = [];
  harness.pickerCalls = [];
  document.cookie = "picot-language=en; Max-Age=600; path=/";
  // vitest does not serve /locales/*.json as JSON; feed i18n the real locale
  // files from disk so t() and applyTranslations behave like production.
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.stubGlobal("fetch", async (input) => {
    const match = String(input).match(/locales\/([a-z]{2})\.json/);
    if (match) {
      const body = readFileSync(`public/locales/${match[1]}.json`, "utf8");
      return { ok: true, json: async () => JSON.parse(body) };
    }
    return realFetch(input);
  });
  booted.value = await import("./landing.js");
  return booted.value;
}

beforeEach(() => {
  vi.resetModules();
  document.cookie = "picot-language=; Max-Age=0; path=/";
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

test("landing source never references chat-lifecycle objects", () => {
  const forbidden = [
    "MessageRenderer",
    "ToolCardRenderer",
    "ConfigGateway",
    "createOauthGateway",
    "TerminalPanel",
    "terminalPanel",
    "GitPanel",
    "gitPanel",
    "filePreviewPanel",
    "SideChatManager",
    "sideChatManager",
    "resetUiForNewSession",
    "fetchDiskHistory",
    "model-dropdown",
  ];
  for (const symbol of forbidden) {
    expect(landingCodeOnly, `landing.js must not reference ${symbol}`).not.toContain(symbol);
  }
});

test("boot reveals the landing and hides the workspace chrome", async () => {
  await bootLanding();
  expect(document.body.classList.contains("landing-mode")).toBe(true);
  const landing = document.getElementById("landing");
  expect(landing.classList.contains("hidden")).toBe(false);
  expect(landing.getAttribute("aria-hidden")).toBe("false");
});

test("landing sidebar is resizable and restores the shared persisted width", async () => {
  localStorage.setItem("picot-sidebar-width", "420");
  await bootLanding();
  const handle = document.querySelector(".sidebar-resizer");
  expect(handle).not.toBeNull();
  expect(handle.getAttribute("role")).toBe("separator");
  expect(handle.previousElementSibling?.id).toBe("sidebar");
  expect(handle.getAttribute("aria-valuemin")).toBe("200");
  expect(handle.getAttribute("aria-valuemax")).toBe("500");
  expect(handle.getAttribute("aria-valuenow")).toBe("420");
  expect(document.getElementById("sidebar").style.getPropertyValue("--sidebar-width")).toBe(
    "420px",
  );
});

test("landing settings: all tabs functional; MCP reveal follows installed packages", async () => {
  installDom();
  document.body.insertAdjacentHTML(
    "beforeend",
    `
<div class="settings-panel hidden" id="settings-panel">
<div class="settings-nav">
<button class="settings-nav-back" id="settings-close" type="button"><span class="settings-nav-back-icon" aria-hidden="true"></span></button>
<div class="settings-nav-item active" data-settings-tab="general">General</div>
<div class="settings-nav-item" data-settings-tab="daemon">Daemon</div>
<div class="settings-nav-item" data-settings-tab="appearance">Appearance</div>
<div class="settings-nav-item" data-settings-tab="usage">Usage</div>
<div class="settings-nav-item" data-settings-tab="models">Models</div>
<div class="settings-nav-item" data-settings-tab="skills">Skills</div>
<div class="settings-nav-item" data-settings-tab="mcp">MCP</div>
<div class="settings-nav-item" data-settings-tab="extensions">Extensions</div>
<div class="settings-nav-item" data-settings-tab="configuration">Advanced</div>
<div class="settings-nav-item" data-settings-tab="sessions">Sessions</div>
</div>
<div class="settings-tab active" data-settings-panel="general">
<select id="settings-language-select"></select>
<div class="settings-row" id="setting-pi-version">
<span id="setting-pi-version-value"></span>
</div>
</div>
<div class="settings-tab" data-settings-panel="appearance">
<div class="theme-grid" id="theme-grid"></div>
</div>
<div class="settings-tab" data-settings-panel="usage">
<cost-dashboard id="settings-cost-dashboard" defer-load></cost-dashboard>
</div>
<div class="settings-tab" data-settings-panel="models"></div>
<div class="settings-tab" data-settings-panel="daemon"></div>
<div class="settings-tab" data-settings-panel="sessions">
<div id="settings-sessions"></div>
</div>
</div>`,
  );
  harness.transport = makeTransportStub();
  harness.prepares = [];
  harness.generations = [];
  harness.commits = [];
  harness.refreshCalls = [];
  harness.pickerCalls = [];
  document.cookie = "picot-language=en; Max-Age=600; path=/";
  // This test asserts localized copy: feed i18n the real locale files.
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.stubGlobal("fetch", async (input) => {
    const match = String(input).match(/locales\/([a-z]{2})\.json/);
    if (match) {
      const body = readFileSync(`public/locales/${match[1]}.json`, "utf8");
      return { ok: true, json: async () => JSON.parse(body) };
    }
    return realFetch(input);
  });
  await import("./landing.js");

  document.getElementById("settings-btn").click();
  const panel = document.getElementById("settings-panel");
  expect(panel.classList.contains("hidden")).toBe(false);
  const navItems = [...panel.querySelectorAll(".settings-nav-item[data-settings-tab]")];
  const hidden = (tab) =>
    navItems.find((item) => item.dataset.settingsTab === tab).classList.contains("hidden");
  // Everything visible at landing works; bridge tabs (models/configuration)
  // run on the lazily spawned config runtime. MCP is statically visible:
  // native MCP ships with every Pi 0.99+ runtime, no adapter gate.
  expect(hidden("general")).toBe(false);
  expect(hidden("daemon")).toBe(false);
  const load = vi.fn(async () => ({ sessions: [{ id: "s1", name: "JSONL name" }] }));
  harness.transport.workspaceSessions = load;
  await expect(harness.daemonOptions.loadWorkspaceSessions("other-workspace")).resolves.toEqual({
    sessions: [{ id: "s1", name: "JSONL name" }],
  });
  expect(load).toHaveBeenCalledWith("other-workspace");
  harness.daemon.activate.mockClear();
  navItems.find((item) => item.dataset.settingsTab === "daemon").click();
  expect(harness.daemon.activate).toHaveBeenCalledTimes(1);
  expect(panel.querySelector('[data-settings-panel="daemon"]').classList.contains("active")).toBe(
    true,
  );
  harness.daemon.leave.mockClear();
  navItems.find((item) => item.dataset.settingsTab === "general").click();
  expect(harness.daemon.leave).toHaveBeenCalledTimes(1);
  expect(hidden("appearance")).toBe(false);
  expect(hidden("usage")).toBe(false);
  expect(hidden("skills")).toBe(false);
  expect(hidden("extensions")).toBe(false);
  expect(hidden("models")).toBe(false);
  expect(hidden("mcp")).toBe(false);
  expect(hidden("configuration")).toBe(false);
  expect(hidden("sessions")).toBe(false);
  // Usage activates and lazy-loads the cost dashboard element.
  const ensureLoaded = vi.fn();
  document.getElementById("settings-cost-dashboard").ensureLoaded = ensureLoaded;
  navItems.find((item) => item.dataset.settingsTab === "usage").click();
  expect(
    panel.querySelector('.settings-tab[data-settings-panel="usage"]').classList.contains("active"),
  ).toBe(true);
  expect(ensureLoaded).toHaveBeenCalled();
  // The pi-version row stays visible: its value rides a host control op.
  expect(document.getElementById("setting-pi-version").classList.contains("hidden")).toBe(false);
  expect(document.querySelector("#settings-close .settings-nav-back-icon svg")).not.toBeNull();
  // The back button returns to the landing view.
  document.getElementById("settings-close").click();
  expect(panel.classList.contains("hidden")).toBe(true);
  // The bridge-bound packages sub-tab is present now: it rides the config
  // runtime and activates on click (spawn happens lazily inside the page).
  const discoveredTab = document.querySelector('[data-skills-page-tab="discovered"]');
  const packagesTab = document.querySelector('[data-skills-page-tab="packages"]');
  expect(packagesTab.classList.contains("hidden")).toBe(false);
  discoveredTab.click();
  expect(discoveredTab.classList.contains("active")).toBe(true);
  packagesTab.click();
  expect(packagesTab.classList.contains("active")).toBe(true);
  // The inventory must actually render (the adapter used to hand the tab a
  // bare payload, so it rendered its error state with nothing listed).
  await vi.waitFor(() => {
    if (!document.querySelector("#settings-package-skills").textContent.includes("npm:pi-fff")) {
      throw new Error("package skills inventory not rendered");
    }
  });
  // The custom tab's install entry opens the install area below the custom
  // list for the displayed scope and locks the custom controls while open.
  discoveredTab.click();
  await vi.waitFor(() => {
    if (!document.querySelector("#settings-skills .skills-install-entry")) {
      throw new Error("custom tab install entry not rendered");
    }
  });
  document.querySelector("#settings-skills .skills-install-entry").click();
  const installPanel = document.getElementById("settings-install-skills");
  expect(installPanel.classList.contains("hidden")).toBe(false);
  expect(document.querySelector("#settings-skills .skills-scope-tab").disabled).toBe(true);
  installPanel.querySelector(".skills-install-close").click();
  expect(installPanel.classList.contains("hidden")).toBe(true);
  expect(document.querySelector("#settings-skills .skills-scope-tab").disabled).toBe(false);
  // Session management is host control-plane work: it activates at landing with
  // the landing transport and its panel becomes the visible one.
  harness.sessionManagement.activate.mockClear();
  navItems.find((item) => item.dataset.settingsTab === "sessions").click();
  expect(harness.sessionManagement.activate).toHaveBeenCalledTimes(1);
  expect(
    panel
      .querySelector('.settings-tab[data-settings-panel="sessions"]')
      .classList.contains("active"),
  ).toBe(true);
  expect(harness.sessionManagementOptions.container).toBe(
    document.getElementById("settings-sessions"),
  );
  expect(harness.sessionManagementOptions.transport).not.toBeNull();
  harness.sessionManagement.leave.mockClear();
  navItems.find((item) => item.dataset.settingsTab === "general").click();
  expect(harness.sessionManagement.leave).toHaveBeenCalledTimes(1);
  // Appearance stays fully functional.
  navItems.find((item) => item.dataset.settingsTab === "appearance").click();
  expect(
    panel
      .querySelector('.settings-tab[data-settings-panel="appearance"]')
      .classList.contains("active"),
  ).toBe(true);
  expect(panel.querySelectorAll("#theme-grid .theme-swatch").length).toBeGreaterThan(0);
});

test("session-row seam routes prepare → commit → navigate", async () => {
  await bootLanding();
  const assigns = trackNavigation();
  const ok = await harness.sidebarInstance.onSessionSelect(
    { filePath: "/tmp/s.jsonl", cwd: "/tmp/ws" },
    { path: "/tmp/ws" },
  );
  expect(ok).toBe(true);
  expect(harness.prepares).toHaveLength(1);
  expect(harness.prepares[0]).toEqual({
    targetCwd: "/tmp/ws",
    options: { sessionPath: "/tmp/s.jsonl", forceNewSession: false, reuseExisting: false },
  });
  expect(harness.commits).toEqual(harness.generations);
  expect(assigns).toHaveLength(1);
  const navigated = new URL(assigns[0]);
  expect(navigated.pathname).toBe("/workspaces/wid/sessions/sid-1");
  expect(navigated.searchParams.has("focusWorkspaceId")).toBe(false);
});

test("new-chat and post-add seams force a new session", async () => {
  await bootLanding();
  trackNavigation();
  await harness.sidebarInstance.onNewChat({ path: "/tmp/zero" });
  expect(harness.prepares[0].options).toEqual({
    sessionPath: null,
    forceNewSession: true,
    reuseExisting: false,
  });
  const launched = await harness.sidebarInstance.onRegisterWorkspace("/tmp/added");
  expect(launched).toBe(true);
  expect(harness.prepares[1].options.forceNewSession).toBe(true);
});

test("empty-registry picker can enter a workspace while picker lock is held", async () => {
  await bootLanding();
  harness.sidebarInstance.onOpenProject();
  await vi.waitFor(() => expect(harness.pickerCalls).toEqual([1]));
  await vi.waitFor(() => expect(harness.prepares).toHaveLength(1));
  expect(harness.prepares[0].targetCwd).toBe("/tmp/picked");
  expect(harness.prepares[0].options.forceNewSession).toBe(true);
  expect(harness.commits).toEqual(harness.generations);
});

test("focus seam is absent at landing: no session selected means no focus entry", async () => {
  await bootLanding();
  // Focus-mode gating is "a workspace session is selected"; landing selects
  // none, so the sidebar receives neither seam and the classic predicate
  // (active session or current workspace) can never pass.
  expect(harness.sidebarInstance.canFocusWorkspace ?? null).toBeNull();
  expect(harness.sidebarInstance.onWorkspaceFocus ?? null).toBeNull();
  // The empty-registry "+ 添加项目" button must work at landing: the seam
  // routes into the same add-project picker flow as the sidebar + buttons.
  expect(typeof harness.sidebarInstance.onOpenProject).toBe("function");
});

test("hint and button labels follow the active locale", async () => {
  await bootLanding();
  const en = JSON.parse(readFileSync("public/locales/en.json", "utf8"));
  expect(document.querySelector(".landing-hint").textContent).toBe(en.landing.hint);
  const { setLocale } = await import("./i18n.js");
  await setLocale("zh");
  const zh = JSON.parse(readFileSync("public/locales/zh.json", "utf8"));
  expect(document.querySelector(".landing-hint").textContent).toBe(zh.landing.hint);
  expect(
    document.querySelector("#landing-add-project-btn [data-i18n='sidebar.addProject']").textContent,
  ).toBe(zh.sidebar.addProject);
  await setLocale("en");
});

test("quick chat button unhides after host capabilities arrive", async () => {
  await bootLanding();
  const button = document.getElementById("quick-chat-btn");
  expect(button.classList.contains("hidden")).toBe(true);
  expect(harness.refreshCalls).toHaveLength(0);
  harness.wsClient.dispatchEvent(new Event("hostCapabilities"));
  expect(button.classList.contains("hidden")).toBe(false);
  // The same hello-handshake listener runs the initial sidebar registry load
  // (the workspace shell's refreshInitialSidebar contract): without it the
  // cookie-cached rows stay authoritative forever and their lazy session
  // refetches carry no registryId.
  expect(harness.refreshCalls.length).toBeGreaterThanOrEqual(1);
});

// Vet only one of the two models the temporary Pi advertises, and record every
// config op the page asks for. The landing config gateway answers asynchronously
// over the ephemeral channel, so this rides the same reply path the host uses.
function vetOnlySonnet() {
  const ops = [];
  const answer = harness.wsClient.configAnswer.bind(harness.wsClient);
  harness.wsClient.configAnswer = (op) => {
    ops.push(op);
    if (op !== "list_model_catalog") return answer(op);
    return {
      ok: true,
      data: {
        providers: [
          {
            provider: "anthropic",
            models: [
              {
                id: QUICK_CHAT_VISIBLE_MODEL,
                provider: "anthropic",
                available: true,
                visible: true,
              },
            ],
          },
        ],
      },
    };
  };
  return ops;
}

test("landing quick chat reads its model list through the bridge catalog", async () => {
  await bootLanding();
  const configOps = vetOnlySonnet();

  document.getElementById("quick-chat-btn").click();
  const dialogRoot = document.getElementById("quick-chat-dialog-root");
  await vi.waitFor(() => {
    if (dialogRoot.classList.contains("hidden")) throw new Error("quick chat did not open");
  });
  dialogRoot.querySelector('[data-role="ephemeral-model"]').click();

  const labels = () =>
    [...dialogRoot.querySelectorAll(".model-dropdown-item")].map((item) => item.textContent);
  await vi.waitFor(() => {
    if (labels().length === 0) throw new Error("model menu stayed empty");
  });

  // Non-empty proves the catalog reached the visibility filter (which fails
  // closed on the `Promise.resolve(null)` stub landing used to pass); the
  // missing haiku proves the catalog is applied, not ignored.
  expect(labels().join(" ")).toContain("claude-sonnet-4");
  expect(labels().join(" ")).not.toContain("claude-haiku-4");
  expect(configOps).toContain("list_model_catalog");
});

test("landing quick chat settles commands from ephemeral frames", async () => {
  await bootLanding();
  vetOnlySonnet();
  // Before any chat exists the routes must be inert: no runtime to apply to and
  // no instance id to match (an unguarded `undefined === undefined` comparison
  // would dereference the null runtime).
  expect(() => {
    harness.wsClient.dispatchEvent(new CustomEvent("ephemeralEvent", { detail: {} }));
    harness.wsClient.dispatchEvent(
      new CustomEvent("ephemeralCommandFailed", { detail: { requestId: "ep-unknown" } }),
    );
  }).not.toThrow();

  document.getElementById("quick-chat-btn").click();
  const dialogRoot = document.getElementById("quick-chat-dialog-root");
  // `get_available_models` is answered only through the ephemeral_event route
  // landing wires (runtime has no timeout): a missing route hangs here.
  await vi.waitFor(() => {
    if (dialogRoot.classList.contains("hidden")) throw new Error("quick chat did not open");
  });
  dialogRoot.querySelector('[data-role="ephemeral-model"]').click();
  await vi.waitFor(() => {
    if (dialogRoot.querySelectorAll(".model-dropdown-item").length === 0) {
      throw new Error("models never arrived: ephemeral reply was not routed");
    }
  });
});

// The settings panel markup must exist before landing.js runs: the back button
// and overlay listeners are attached at module init.
const LANDING_SETTINGS_PANEL_HTML = `
<div class="settings-panel hidden" id="settings-panel">
<div class="settings-nav">
<button class="settings-nav-back" id="settings-close" type="button"></button>
</div>
<div class="settings-tab active" data-settings-panel="general"></div>
</div>`;

test("landing settings suspends Quick Chat instead of destroying it", async () => {
  await bootLanding(LANDING_SETTINGS_PANEL_HTML);
  const dialogRoot = document.getElementById("quick-chat-dialog-root");
  const chipRoot = document.getElementById("quick-chat-chip-root");

  document.getElementById("quick-chat-btn").click();
  // Mounted, not merely revealed: open() paints a loading shell before the host
  // answers ephemeral_create, and a chat with no descriptor has nothing to
  // suspend and resume.
  await vi.waitFor(() => {
    if (dialogRoot.getAttribute("aria-busy") !== "false") {
      throw new Error("quick chat did not finish creating");
    }
  });

  document.getElementById("settings-btn").click();

  expect(document.getElementById("settings-panel").classList.contains("hidden")).toBe(false);
  // Both surfaces leave the window: they render on z-index 9000, Settings on 260.
  expect(dialogRoot.classList.contains("hidden")).toBe(true);
  expect(chipRoot.classList.contains("hidden")).toBe(true);
  // Suspended, not torn down: no close round-trip and no second create.
  expect(harness.transport.closeEphemeral).not.toHaveBeenCalled();
  expect(harness.transport.createEphemeral).toHaveBeenCalledTimes(1);

  document.getElementById("settings-close").click();

  expect(document.getElementById("settings-panel").classList.contains("hidden")).toBe(true);
  expect(dialogRoot.classList.contains("hidden")).toBe(false);
  expect(chipRoot.classList.contains("hidden")).toBe(true);
  expect(harness.transport.closeEphemeral).not.toHaveBeenCalled();
  expect(harness.transport.createEphemeral).toHaveBeenCalledTimes(1);
});

test("a landing Quick Chat with messages can still be closed: the DOM confirm replaces window.confirm", async () => {
  await bootLanding(LANDING_SETTINGS_PANEL_HTML);
  document.getElementById("quick-chat-btn").click();
  await vi.waitFor(() => {
    if (document.getElementById("quick-chat-dialog-root").getAttribute("aria-busy") !== "false") {
      throw new Error("quick chat did not finish creating");
    }
  });
  // One message is enough to make the close risky, which is what used to call
  // window.confirm — silently false in the Tauri WebView, so the host's close
  // request was always answered "cancel" and the window could never close.
  // Deliver the message the way the host does: an ephemeral snapshot through
  // the landing frame router (which is what makes the runtime reachable here).
  harness.wsClient.dispatchEvent(
    new CustomEvent("ephemeralEvent", {
      detail: {
        type: "ephemeral_snapshot",
        instanceId: "qc-1",
        generation: 1,
        messages: [{ role: "user", content: "hello", timestamp: 1 }],
      },
    }),
  );
  harness.wsClient.dispatchEvent(
    new CustomEvent("windowCloseRequest", { detail: { requestId: "close-1" } }),
  );

  await vi.waitFor(() => expect(document.querySelector(".dom-confirm-overlay")).not.toBeNull());
  // Decline keeps the window; confirm lets the host close it.
  document.querySelector(".dom-confirm-overlay .sidebar-confirm-no").click();
  await vi.waitFor(() =>
    expect(harness.transport.cancelWindowClose).toHaveBeenCalledWith("close-1"),
  );
  expect(harness.transport.approveWindowClose).not.toHaveBeenCalled();

  harness.wsClient.dispatchEvent(
    new CustomEvent("windowCloseRequest", { detail: { requestId: "close-2" } }),
  );
  await vi.waitFor(() => expect(document.querySelector(".dom-confirm-overlay")).not.toBeNull());
  document.querySelector(".dom-confirm-overlay .sidebar-confirm-yes").click();
  await vi.waitFor(() =>
    expect(harness.transport.approveWindowClose).toHaveBeenCalledWith("close-2"),
  );
});

test("Pi version row recovers when settings opens before hello_ack", async () => {
  // Cold-start race: the user opens Settings -> General before the WS
  // handshake completes. The row must not stay on "Loading..." forever — the
  // version loads once host capabilities arrive, without reopening settings.
  await bootLanding();
  harness.transport.getPiVersion = async () => "0.87.1";
  harness.transport.capabilities = { native: false };
  document.body.insertAdjacentHTML(
    "beforeend",
    `
<div class="settings-panel hidden" id="settings-panel">
<div class="settings-tab active" data-settings-panel="general">
<div class="settings-row" id="setting-pi-version">
<span id="setting-pi-version-value">Loading...</span>
</div>
</div>
</div>`,
  );
  document.getElementById("settings-btn").click();
  const value = document.getElementById("setting-pi-version-value");
  expect(value.textContent).not.toBe("0.87.1");
  harness.transport.capabilities = { native: true, class: "native" };
  harness.wsClient.dispatchEvent(new Event("hostCapabilities"));
  await vi.waitFor(() => {
    expect(value.textContent).toBe("0.87.1");
  });
  expect(value.dataset.loaded).toBe("1");
});

test("Updates section re-inits when landing boots before hello_ack", async () => {
  // Cold-start race: landing.js runs updater.initUpdaterUI() at module top,
  // before the authenticated hello lands. hasUpdater gates on
  // capabilities.native, so the whole Updates section (Pi version, Picot
  // version, check button) gets hidden — and must come back once host
  // capabilities arrive, without reopening settings.
  installDom();
  harness.origin = window.location.origin;
  harness.transport = makeTransportStub();
  harness.transport.capabilities = { native: false };
  harness.transport.hasUpdater = false;
  harness.transport.getAppVersion = async () => "0.5.1";
  harness.transport.isDev = async () => false;
  harness.refreshCalls = [];
  harness.prepares = [];
  harness.generations = [];
  harness.commits = [];
  harness.pickerCalls = [];
  document.cookie = "picot-language=en; Max-Age=600; path=/";
  await import("./landing.js");

  const section = document.getElementById("setting-updater-section");
  expect(section.hidden).toBe(true);

  harness.transport.capabilities = { native: true };
  harness.transport.hasUpdater = true;
  harness.wsClient.dispatchEvent(new Event("hostCapabilities"));
  await vi.waitFor(() => {
    expect(section.hidden).toBe(false);
    expect(document.getElementById("setting-app-version-value").textContent).toBe("0.5.1");
  });
  expect(document.getElementById("btn-check-updates").disabled).toBe(false);
});

test("errors render into the landing notice, never a chat renderer", async () => {
  await bootLanding();
  harness.transport.prepareWorkspaceTarget = async () => {
    throw new Error("spawn failed");
  };
  trackNavigation();
  const ok = await harness.sidebarInstance.onNewChat({ path: "/tmp/broken" });
  expect(ok).toBe(false);
  const notice = document.getElementById("landing-notice");
  expect(notice.classList.contains("hidden")).toBe(false);
  expect(notice.textContent).toContain("spawn failed");
});

test("a focused-away prepare lands as a notice with no navigation or commit", async () => {
  await bootLanding();
  harness.transport.prepareWorkspaceTarget = async () => ({
    classification: "cross",
    focusedExisting: true,
    workspaceId: "wid",
    sessionId: "sid-1",
  });
  const assigns = trackNavigation();
  const ok = await harness.sidebarInstance.onSessionSelect(
    { filePath: "/tmp/s.jsonl", cwd: "/tmp/ws" },
    { path: "/tmp/ws" },
  );
  expect(ok).toBe(true);
  expect(harness.commits).toEqual([]);
  expect(assigns).toEqual([]);
  const notice = document.getElementById("landing-notice");
  expect(notice.classList.contains("hidden")).toBe(false);
  expect(notice.textContent).toContain("another window");
});

test("workspace open-in-new-window goes through transport.openWorkspace, never the in-place chain", async () => {
  await bootLanding();
  const assigns = trackNavigation();
  await harness.sidebarInstance.onOpenWorkspaceNewWindow({ path: "/tmp/ws" });
  expect(harness.transport.openWorkspace).toHaveBeenCalledWith("/tmp/ws", { openWindow: true });
  // In-place switching (prepare/commit/navigate) must not run.
  expect(harness.prepares).toEqual([]);
  expect(harness.commits).toEqual([]);
  expect(assigns).toEqual([]);
});

test("workspace open-in-new-window failure lands in the landing notice", async () => {
  await bootLanding();
  harness.transport.openWorkspace = vi.fn(async () => {
    throw new Error("workspace is not registered");
  });
  await harness.sidebarInstance.onOpenWorkspaceNewWindow({ path: "/tmp/gone" });
  const notice = document.getElementById("landing-notice");
  expect(notice.classList.contains("hidden")).toBe(false);
  expect(notice.textContent).toContain("new window");
});

test("landing wires the host picker so a pick leaves the landing on that host", async () => {
  const log = [];
  const calls = trackNavigation();
  const invoke = vi.fn(async (command) => {
    log.push(command);
    if (command === "host_list") return [{ serverId: "r1", label: "desk", status: "online" }];
    return { ok: true };
  });
  globalThis.__TAURI__ = { core: { invoke } };
  try {
    await bootLanding();
    const button = document.getElementById("host-switcher-btn");
    // B1: a host switch lands on `/` — the landing route — so without this
    // wiring the picker only exists on a route the switch can never reach.
    expect(button.classList.contains("hidden")).toBe(false);

    button.click();
    await vi.waitFor(() => expect(document.querySelectorAll(".host-row")).toHaveLength(2));
    const row = [...document.querySelectorAll(".host-row")].find((n) => n.dataset.hostId === "r1");
    row.querySelector(".host-row-main").click();

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toContain("host=r1");
    // One read at setup (the button names the current host without a click)
    // and one when the picker opens; then flush → navigate.
    expect(log).toEqual(["host_list", "host_list"]);
    expect(localStorage.getItem("picot-last-host")).toBe("r1");
  } finally {
    delete globalThis.__TAURI__;
    localStorage.removeItem("picot-last-host");
  }
});

function appearanceCookie() {
  const prefix = "picot-appearance=";
  const entry = document.cookie.split("; ").find((cookie) => cookie.startsWith(prefix));
  return entry ? JSON.parse(decodeURIComponent(entry.slice(prefix.length))) : {};
}

test("landing appearance: the Markdown preview group writes theme and font size", async () => {
  document.cookie = "picot-appearance=; Max-Age=0; path=/";
  installDom();
  document.body.insertAdjacentHTML(
    "beforeend",
    `
<div class="settings-panel" id="settings-panel">
<div class="settings-nav">
<button class="settings-nav-back" id="settings-close" type="button"><span class="settings-nav-back-icon" aria-hidden="true"></span></button>
<div class="settings-nav-item active" data-settings-tab="general">General</div>
<div class="settings-nav-item" data-settings-tab="appearance">Appearance</div>
</div>
<div class="settings-tab active" data-settings-panel="general"></div>
<div class="settings-tab" data-settings-panel="appearance">
<div class="theme-grid" id="theme-grid"></div>
<select class="ui-select settings-preview-theme-select" id="settings-markdown-theme-select"></select>
<span class="thinking-effort-name" id="settings-markdown-font-size-name"></span>
<div class="thinking-effort-track" id="settings-markdown-font-size-steps">
<span class="thinking-effort-thumb" id="settings-markdown-font-size-marker" aria-hidden="true"></span>
<button type="button" class="thinking-effort-dot" data-level="large" role="radio" aria-checked="false"></button>
</div>
</div>
</div>`,
  );
  harness.origin = window.location.origin;
  harness.transport = makeTransportStub();
  harness.prepares = [];
  harness.generations = [];
  harness.commits = [];
  harness.refreshCalls = [];
  harness.pickerCalls = [];
  document.cookie = "picot-language=en; Max-Age=600; path=/";
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.stubGlobal("fetch", async (input) => {
    const match = String(input).match(/locales\/([a-z]{2})\.json/);
    if (match) {
      const body = readFileSync(`public/locales/${match[1]}.json`, "utf8");
      return { ok: true, json: async () => JSON.parse(body) };
    }
    return realFetch(input);
  });
  await import("./landing.js");

  // The stub has no setPreference until now, so startup reconcile reports the
  // preference broker as unavailable and only the user actions below reach
  // the DB mirror.
  const preferenceWrites = [];
  // Enabling the broker only now keeps startup reconcile out of the picture;
  // from here on it records what the two controls actually persist.
  harness.transport.available = true;
  harness.transport.setPreference = async (key, value) => {
    preferenceWrites.push({ key, value });
  };

  document.getElementById("settings-btn").click();
  const select = document.getElementById("settings-markdown-theme-select");
  expect([...select.options].map((option) => option.value)).toEqual([
    "picot",
    "github",
    "obsidian",
    "serif",
    "notion",
    "han",
    "whitey",
    "turing",
  ]);
  expect(select.value).toBe("picot");

  select.value = "notion";
  select.dispatchEvent(new Event("change"));
  expect(appearanceCookie().markdownTheme).toBe("notion");
  // The render attribute rides the same write, without a reload.
  expect(document.documentElement.getAttribute("data-markdown-theme")).toBe("notion");
  // The cookie is the render cache; the DB key is the truth.
  await vi.waitFor(() => {
    expect(preferenceWrites).toContainEqual({ key: "ui.markdownTheme", value: "notion" });
  });

  document
    .querySelector('#settings-markdown-font-size-steps .thinking-effort-dot[data-level="large"]')
    .click();
  expect(appearanceCookie().markdownFontSize).toBe("large");
  expect(document.documentElement.style.getPropertyValue("--markdown-font-size")).toBe("18px");
  await vi.waitFor(() => {
    expect(preferenceWrites).toContainEqual({ key: "ui.markdownFontSize", value: "large" });
  });

  document.cookie = "picot-appearance=; Max-Age=0; path=/";
  document.documentElement.removeAttribute("data-markdown-theme");
  document.documentElement.style.removeProperty("--markdown-font-size");
});
