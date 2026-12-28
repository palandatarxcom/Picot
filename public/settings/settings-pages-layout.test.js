// ABOUTME: Asserts the Settings page split between Configuration and Models.

// ABOUTME: Locks navigation, panel placement, activation routing, and locale titles.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, test } from "vitest";

describe("settings page split", () => {
  const html = readFileSync(join(process.cwd(), "public/index.html"), "utf8");
  const appJs = readFileSync(join(process.cwd(), "public/app.js"), "utf8");

  test("adds a Models navigation entry", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;

    expect(document.querySelector('[data-settings-tab="models"]')).not.toBeNull();
    expect(document.querySelector('[data-settings-tab="models"]').dataset.i18n).toBe(
      "settings.models.title",
    );
    expect(document.querySelector('[data-settings-panel="models"]')).not.toBeNull();
  });

  test("wires the usage sub-tabs for both shells", () => {
    const appJs = readFileSync(join(process.cwd(), "public/app.js"), "utf8");
    const landingJs = readFileSync(join(process.cwd(), "public/landing.js"), "utf8");
    // A cold start renders the landing shell, so wiring only app.js leaves the
    // Usage sub-tabs dead on the page a user actually opens first.
    expect(appJs).toContain("setupUsageTabs(");
    expect(landingJs).toContain("setupUsageTabs(");
  });

  test("routes Usage quota and Subagents through the Settings config plane", () => {
    // Both pages must keep working with no active session runtime.
    expect(appJs).toMatch(
      /createProviderQuotaPanel\(\s*\{[\s\S]*?gateway:\s*settingsConfigGateway/,
    );
    expect(appJs).toMatch(/setupSubagentsTab\(\{[\s\S]*?configGateway:\s*settingsConfigGateway/);
  });

  test("keeps Usage cost and provider quota as two tabs of one page", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;

    // One Settings entry, two views inside it.
    expect(document.querySelector('[data-settings-tab="quota"]')).toBeNull();

    const page = document.querySelector('[data-settings-panel="usage"]');
    expect(page).not.toBeNull();
    const tabs = [...page.querySelectorAll("[data-usage-tab]")].map((tab) => tab.dataset.usageTab);
    expect(tabs).toEqual(["quota", "cost"]);
    const panels = [...page.querySelectorAll("[data-usage-panel]")].map(
      (panel) => panel.dataset.usagePanel,
    );
    expect(panels).toEqual(["quota", "cost"]);
    expect(page.querySelector('[data-usage-tab="quota"]').getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(page.querySelector('[data-usage-panel="quota"]').classList.contains("hidden")).toBe(
      false,
    );
    expect(page.querySelector('[data-usage-tab="cost"]').getAttribute("aria-selected")).toBe(
      "false",
    );
    expect(page.querySelector('[data-usage-panel="cost"]').classList.contains("hidden")).toBe(true);
    expect(page.querySelector('[data-usage-panel="cost"] #settings-cost-dashboard')).not.toBeNull();
    expect(
      page.querySelector('[data-usage-panel="quota"] #settings-provider-quota'),
    ).not.toBeNull();

    // Quota is not a cell in the cost infobar next to the models histogram.
    const dashboardJs = readFileSync(join(process.cwd(), "public/cost/dashboard.js"), "utf8");
    expect(dashboardJs).not.toContain("usage-provider-quota");
  });

  test("keeps a dedicated drag region above the Settings overlay controls", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;
    const dragRegion = document.querySelector("#settings-drag-region");
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");

    expect(dragRegion).not.toBeNull();
    expect(dragRegion.getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector("#settings-drag-region + .settings-nav")).not.toBeNull();
    expect(css).toMatch(/\.settings-drag-region\s*\{[^}]*-webkit-app-region:\s*drag/s);
    expect(appJs).toContain(
      'const settingsDragRegion = document.getElementById("settings-drag-region")',
    );
    expect(appJs).toContain('settingsDragRegion?.addEventListener("mousedown"');
  });

  test("caps Settings tab width and centers it in wide windows", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");

    // Every Settings tab fills its container by default; a max-width plus auto
    // margins keeps wide/maximized windows readable and degrades to 100% below
    // the cap (main window minWidth is 800px, content column ≈ 480px there).
    expect(css).toMatch(/\.settings-tab\.active\s*\{[^}]*max-width:/s);
    expect(css).toMatch(/\.settings-tab\.active\s*\{[^}]*margin:\s*0 auto/s);
  });

  test("splits Configuration and Models panels by ownership", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;

    const configurationPanel = document.querySelector('[data-settings-panel="configuration"]');
    const modelsPanel = document.querySelector('[data-settings-panel="models"]');

    expect(configurationPanel).not.toBeNull();
    expect(modelsPanel).not.toBeNull();
    expect(configurationPanel.querySelector("#inline-config-textarea")).not.toBeNull();
    expect(configurationPanel.querySelector("#agents-md-textarea")).not.toBeNull();
    expect(configurationPanel.querySelector("#append-system-md-textarea")).not.toBeNull();
    expect(configurationPanel.querySelector("#settings-api-keys")).toBeNull();
    expect(configurationPanel.querySelector("#inline-models-textarea")).toBeNull();
    expect(modelsPanel.querySelector("#settings-api-keys")).not.toBeNull();
    expect(modelsPanel.querySelector("#inline-models-textarea")).not.toBeNull();
  });

  test("removes the non-functional Protection markup", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;

    expect(document.querySelector("#settings-auth-section")).toBeNull();
    expect(document.querySelector("#toggle-auth")).toBeNull();
  });

  test("activates the Models page through app.js routing", () => {
    expect(appJs).toContain('if (targetTabKey === "models")');
    expect(appJs).toContain("modelsPage.activate()");
    expect(appJs).not.toContain('rpcCommand({ type: "get_auth" })');
  });

  test("moves daemon and remote into the second tab and wires both shells", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;

    const panel = document.querySelector('[data-settings-panel="general"]');
    const section = document.querySelector("#setting-daemon-section");
    expect(panel).not.toBeNull();
    expect(section).not.toBeNull();
    expect(panel.contains(section)).toBe(false);
    const sections = [...panel.querySelectorAll(".settings-section")];
    expect(sections.map((node) => node.id)).toEqual([
      "",
      "setting-updater-section",
      "setting-pi-path-section",
    ]);
    const daemonPanel = document.querySelector('[data-settings-panel="daemon"]');
    expect(daemonPanel?.contains(section)).toBe(true);
    expect([...daemonPanel.querySelectorAll(".settings-section")].map((node) => node.id)).toEqual([
      "setting-daemon-section",
      "setting-remote-section",
    ]);
    expect(document.querySelector('[data-settings-tab="daemon"]').dataset.i18n).toBe(
      "settings.daemon.title",
    );

    // Both shells render this one Settings panel (the workspace window and the
    // cold-start landing window), so both must wire the section's lifecycle:
    // wiring only app.js leaves it dead on the page a user opens first.
    const landingJs = readFileSync(join(process.cwd(), "public/landing.js"), "utf8");
    expect(appJs).toContain("setupDaemonSection(");
    expect(landingJs).toContain("setupDaemonSection(");
    expect(appJs).toContain("daemonSection.activate()");
    expect(landingJs).toContain("daemonSection.activate()");
    expect(appJs).toContain("daemonSection.leave()");
    expect(landingJs).toContain("daemonSection.leave()");
    expect(appJs).toContain('if (targetTabKey === "daemon") void daemonSection.activate()');
    expect(landingJs).toContain('if (target === "daemon") void daemonSection.activate()');
    for (const shell of [appJs, landingJs]) {
      expect(shell).toMatch(
        /setupDaemonSection\(\{\s*loadWorkspaceSessions: \(workspaceId\) => transport.workspaceSessions\(workspaceId\),?\s*\}\)/,
      );
    }
  });

  test("orders navigation without the retired Agent Inbox entry", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;

    const tabs = [...document.querySelectorAll(".settings-nav-item")].map(
      (item) => item.dataset.settingsTab,
    );
    expect(tabs).toEqual([
      "general",
      "appearance",
      "models",
      "extensions",
      "skills",
      "mcp",
      "subagents",
      "configuration",
      // The daemon is infrastructure for advanced work, so it sits with the
      // advanced entries rather than ahead of the everyday feature tabs.
      "daemon",
      // Session management follows the daemon.
      "sessions",
      // Environment sits just before the usage dashboard.
      "environment",
      "usage",
    ]);

    // Two hairlines split the nav into: general+appearance / advanced / usage.
    const navChildren = [...document.querySelector(".settings-nav").children];
    const dividerIndexes = navChildren
      .map((node, index) => (node.classList.contains("settings-nav-divider") ? index : -1))
      .filter((index) => index >= 0);
    expect(dividerIndexes).toHaveLength(2);
    const tabBefore = (index) =>
      navChildren
        .slice(0, index)
        .reverse()
        .find((node) => node.classList.contains("settings-nav-item"))?.dataset.settingsTab;
    const tabAfter = (index) =>
      navChildren.slice(index + 1).find((node) => node.classList.contains("settings-nav-item"))
        ?.dataset.settingsTab;
    expect([tabBefore(dividerIndexes[0]), tabAfter(dividerIndexes[0])]).toEqual([
      "appearance",
      "models",
    ]);
    expect([tabBefore(dividerIndexes[1]), tabAfter(dividerIndexes[1])]).toEqual([
      "sessions",
      "environment",
    ]);

    expect(document.querySelector('[data-settings-panel="subagents"]')).not.toBeNull();
    expect(document.querySelector('[data-settings-panel="sessions"]')).not.toBeNull();
    expect(appJs).toContain('if (targetTabKey === "sessions")');
    expect(appJs).toContain('if (targetTabKey === "subagents")');
    // Native MCP (Pi 0.99+) ships with the runtime: the nav entry is
    // statically visible, no adapter-detection gate.
    const mcpItem = document.querySelector('[data-settings-tab="mcp"]');
    expect(mcpItem?.classList.contains("hidden")).toBe(false);

    // The Super Agent / Agent Inbox surface was removed with its runtime scope:
    // a disabled placeholder tab is still a dead control, so it must be gone.
    expect(document.querySelector('[data-settings-tab="chat"]')).toBeNull();
    expect(document.querySelector("#super-agent-chat-header")).toBeNull();
    expect(document.querySelector("super-agent-runtime")).toBeNull();
  });

  test("hides navigation dividers in the narrow horizontal nav, keeps wide hairlines", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");

    // At <=920px the nav becomes a horizontal scroll row; the divider hr is
    // width:100%, so left visible it would stretch the row by a full nav
    // width. Hiding it there keeps the overflow-x scrolling for the tabs.
    const narrowBlocks = [...css.matchAll(/@media \(max-width: 920px\) \{([\s\S]*?)\n\}/g)].map(
      (match) => match[1],
    );
    const navBlock = narrowBlocks.find((block) => block.includes(".settings-nav"));
    expect(navBlock).toBeTruthy();
    expect(navBlock).toMatch(/\.settings-nav-divider\s*\{[^}]*display:\s*none/s);
    expect(navBlock).toMatch(/\.settings-nav\s*\{[^}]*overflow-x:\s*auto/s);
    expect(navBlock).toMatch(/\.settings-nav\s*\{[^}]*flex-direction:\s*row/s);

    // Wide layout keeps the hairline separator between nav groups.
    const baseDivider = css.match(/\.settings-nav-divider\s*\{[^}]*\}/s)?.[0] ?? "";
    expect(baseDivider).toMatch(/border-top:\s*1px solid/s);
    expect(baseDivider).not.toMatch(/display:\s*none/);
  });

  test("applies the settings section card frame at every width", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");

    // The narrow layout originally carried the card frame; wide windows must
    // match it instead of rendering bare sections.
    const withoutMedia = css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
    const baseSection = withoutMedia.match(/(?:^|\n)\.settings-section\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(baseSection).toMatch(/padding:\s*var\(--space-2\)/);
    expect(baseSection).toMatch(/border:\s*1px solid var\(--border\)/);
    expect(baseSection).toMatch(/border-radius:\s*var\(--radius-md\)/);
    expect(baseSection).toMatch(/background:\s*var\(--bg-glass\)/);

    // The narrow breakpoint still wraps rows and scrolls the nav; moving the
    // card frame out must not disturb those rules.
    const narrowBlocks = [...css.matchAll(/@media \(max-width: 920px\) \{([\s\S]*?)\n\}/g)].map(
      (match) => match[1],
    );
    const settingsBlock = narrowBlocks.find((block) => block.includes(".settings-row"));
    expect(settingsBlock).toBeTruthy();
    expect(settingsBlock).not.toMatch(/\.settings-section\s*\{/);
    expect(settingsBlock).toMatch(/\.settings-row\s*\{[^}]*flex-wrap:\s*wrap/s);
  });

  test("never nests one settings card section inside another", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const nested = dom.window.document.querySelectorAll(".settings-section .settings-section");
    expect([...nested].map((node) => node.id || node.className)).toEqual([]);
  });

  test("styles the Chat interface select with the shared ui-select control", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;
    const chatSelect = document.getElementById("settings-chat-interface-mode");
    expect(chatSelect).not.toBeNull();
    expect(chatSelect.classList.contains("ui-select")).toBe(true);
    expect(chatSelect.classList.contains("settings-chat-interface-select")).toBe(true);

    // Every settings-row dropdown shares the same base control and width class
    // so the Chat interface select cannot drift back to native styling.
    const rowSelects = [
      "#setting-language select",
      "#setting-chat-interface-mode select",
      "#setting-preview-theme select",
      "#setting-markdown-theme select",
      "#setting-terminal-theme select",
    ].map((selector) => document.querySelector(selector));
    expect(rowSelects.every(Boolean)).toBe(true);
    for (const rowSelect of rowSelects) {
      expect(rowSelect.classList.contains("ui-select")).toBe(true);
    }

    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    const widthRule = css.match(/\.settings-language-select,[^{]*\{[^}]*\}/s)?.[0] ?? "";
    for (const className of [
      "settings-language-select",
      "settings-terminal-theme-select",
      "settings-preview-theme-select",
      "settings-markdown-theme-select",
      "settings-control-stack",
    ]) {
      expect(widthRule).toContain(`.${className}`);
    }
    expect(widthRule).toMatch(/width:\s*min\(220px,\s*48%\)/);

    const chatStack = chatSelect.closest(".settings-control-stack");
    expect(chatStack).not.toBeNull();
    expect(chatStack.querySelector("#settings-chat-interface-mode-note")).not.toBeNull();
    expect(css).toMatch(
      /\.settings-control-stack\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*gap:\s*var\(--space-1\);/,
    );
  });

  test("renames Configuration to Advanced Configuration in every locale", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;
    expect(document.querySelector('[data-settings-tab="configuration"]').dataset.i18n).toBe(
      "settings.configuration",
    );

    for (const locale of ["en", "es", "ja", "zh"]) {
      const messages = JSON.parse(
        readFileSync(join(process.cwd(), `public/locales/${locale}.json`), "utf8"),
      );
      expect(messages.settings.configuration).toEqual(expect.any(String));
      expect(messages.settings.configuration.trim()).not.toBe("");
    }
  });

  test("uses the requested English labels for the Settings nav entries", () => {
    const messages = JSON.parse(
      readFileSync(join(process.cwd(), "public/locales/en.json"), "utf8"),
    );
    // Left nav and its page title share these keys, so both surfaces move
    // together: sentence-case "configuration", short "Packages"/"Environment".
    expect(messages.settings.configuration).toBe("Advanced configuration");
    expect(messages.settings.extensions).toBe("Packages");
    expect(messages.settings.environment.title).toBe("Environment");
    // Same-valued keys elsewhere (Skills package lists) keep their copy.
    expect(messages.settings.skills.packages).toBe("Extension packages");
    expect(messages.settings.packageSkills.title).toBe("Extension packages");
  });

  test("removes the Mobile Access settings surface (loopback-only)", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;

    // Phase 1 keeps every listener on loopback, so the LAN opt-in has no
    // behaviour behind it: a card that cannot change anything is a dead
    // control and must be gone (Task 6, plan B5).
    expect(document.querySelector("#setting-mobile-section")).toBeNull();
    expect(document.querySelector("#toggle-mobile-access")).toBeNull();
    expect(document.querySelector("#mobile-access-details")).toBeNull();
    expect(document.querySelector("#mobile-access-pairing")).toBeNull();
    expect(document.querySelector("#mobile-pair-btn")).toBeNull();
    expect(appJs).not.toContain("setupMobileAccess(");
    expect(appJs).not.toContain("mobile-access.js");
    const landingJs = readFileSync(join(process.cwd(), "public/landing.js"), "utf8");
    expect(landingJs).not.toContain("setupMobileAccess(");
    expect(landingJs).not.toContain("mobile-access.js");

    // No locale keeps the card's copy: an orphaned key is how a removed
    // surface comes back half-alive.
    for (const locale of ["en", "es", "ja", "zh"]) {
      const messages = JSON.parse(
        readFileSync(join(process.cwd(), `public/locales/${locale}.json`), "utf8"),
      );
      expect(messages.settings.mobile).toBeUndefined();
    }
  });

  test("resolves the Models navigation title in every locale", () => {
    for (const locale of ["en", "es", "ja", "zh"]) {
      const messages = JSON.parse(
        readFileSync(join(process.cwd(), `public/locales/${locale}.json`), "utf8"),
      );
      expect(messages.settings.models.title).toEqual(expect.any(String));
      expect(messages.settings.models.title.trim()).not.toBe("");
    }
  });

  test("puts the host picker in the sidebar footer beside Settings", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;
    const row = document.querySelector(".sidebar-settings-row");
    const hostBtn = document.getElementById("host-switcher-btn");
    const picker = document.getElementById("host-picker");

    expect(hostBtn).not.toBeNull();
    // Host button left of the Settings button (spec §3.1: 设置按钮旁).
    expect(row.children[0]).toBe(hostBtn);
    expect(hostBtn.getAttribute("aria-haspopup")).toBe("dialog");
    expect(picker).not.toBeNull();
    expect(picker.classList.contains("hidden")).toBe(true);
    // Local row is not markup: it is the picker's fixed first row.
    expect(picker.querySelector("#host-picker-list")).not.toBeNull();
    expect(appJs).toContain("setupHostSwitcher({ flush: flushDraftNow })");
  });

  test("keeps the paired-device list in the Daemon tab next to pairing", () => {
    const dom = new JSDOM(html, { url: "http://localhost" });
    const { document } = dom.window;
    const panel = document.querySelector('[data-settings-panel="daemon"]');

    expect(panel.querySelector("#setting-paired-devices")).not.toBeNull();
    expect(panel.querySelector("#device-manage-list")).not.toBeNull();
    expect(panel.querySelector("#device-revoke-confirm")).not.toBeNull();
    // Same tab as the pair block: two sides of one relationship.
    expect(panel.querySelector("#setting-pair-device")).not.toBeNull();
  });
});
