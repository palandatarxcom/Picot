// ABOUTME: Covers the Models page: provider catalog, API keys, and models.json editing.
// ABOUTME: Verifies model mutations refresh the active model catalog through the callback.

import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setMessages } from "../i18n.js";
import { readCatalogCache, writeCatalogCache } from "../models/catalog-cache.js";
import { setupModelsPage } from "./models-page.js";

const zhMessages = JSON.parse(readFileSync("public/locales/zh.json", "utf8"));

describe("models provider editor", () => {
  let dom;
  let call;
  let oauthCommand;
  let oauthGateway;

  beforeEach(() => {
    dom = new JSDOM(`
      <div id="settings-api-keys"></div>
      <span id="inline-models-path"></span>
      <textarea id="inline-models-textarea"></textarea>
      <div id="inline-models-error" class="hidden"></div>
      <button id="inline-models-save">Save</button>
      <button id="inline-models-insert-example">Example</button>
      <a id="models-config-docs-link"></a>
    `);
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    call = vi.fn(async (operation) => {
      if (operation === "read_models_config") {
        return {
          ok: true,
          data: {
            path: "/home/.pi/agent/models.json",
            content: JSON.stringify({
              providers: {
                gateway: {
                  baseUrl: "https://gateway.example/v1",
                  api: "openai-completions",
                  models: [{ id: "gpt-5.5" }],
                },
                local: {
                  baseUrl: "http://localhost:11434/v1",
                  api: "openai-completions",
                  models: [{ id: "qwen" }],
                },
              },
            }),
          },
        };
      }
      if (operation === "write_models_config") return { ok: true };
      if (operation === "list_model_catalog") {
        return {
          ok: true,
          data: {
            providers: [
              {
                provider: "anthropic",
                displayName: "Anthropic",
                configured: true,
                source: "stored",
                models: [
                  {
                    provider: "anthropic",
                    id: "claude-sonnet",
                    available: true,
                    visible: true,
                    health: { status: "healthy" },
                  },
                ],
              },
              {
                provider: "openai",
                displayName: "OpenAI",
                configured: true,
                source: "stored",
                models: [
                  {
                    provider: "openai",
                    id: "gpt-4.1",
                    available: true,
                    visible: true,
                    health: { status: "healthy" },
                  },
                ],
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });
    // OAuth capability/login/logout now ride the oauth gateway's v3 command
    // shape ({ success, data }) over /picot-config, not the { ok, data } call.
    oauthCommand = vi.fn(async (frame) => {
      if (frame?.type === "get_oauth_login_capabilities") {
        return {
          success: true,
          data: {
            providers: [{ providerId: "openai-codex", deviceCode: true, configured: false }],
          },
        };
      }
      throw new Error(`Unexpected OAuth command: ${frame?.type}`);
    });
    oauthGateway = { command: oauthCommand, subscribe: () => () => {} };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
  });

  test("activation loads both the provider catalog and models.json", async () => {
    const page = setupModelsPage({ configGateway: { call }, oauthGateway });
    await page.activate();

    expect(call.mock.calls.map(([operation]) => operation)).toContain("list_model_catalog");
    expect(call.mock.calls.map(([operation]) => operation)).toContain("read_models_config");
  });

  test("marks a partially enabled provider with an indeterminate master toggle", async () => {
    const partialCall = vi.fn(async (operation) => {
      if (operation === "list_model_catalog") {
        return {
          ok: true,
          data: {
            providers: [
              {
                provider: "partial",
                displayName: "Partial",
                configured: true,
                source: "stored",
                models: [
                  { provider: "partial", id: "one", visible: true, available: true },
                  { provider: "partial", id: "two", visible: false, available: true },
                  { provider: "partial", id: "three", available: true },
                ],
              },
            ],
          },
        };
      }
      return call(operation);
    });
    const page = setupModelsPage({ configGateway: { call: partialCall }, oauthGateway });
    await page.loadApiKeysPanel();

    const toggle = document.querySelector(".api-model-select-all-toggle");
    expect(toggle.checked).toBe(false);
    expect(toggle.indeterminate).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("mixed");
  });

  test("switches providers without removing siblings from models.json", async () => {
    const page = setupModelsPage({ configGateway: { call }, oauthGateway });
    await page.loadInlineModelsEditor();

    const providerButtons = document.querySelectorAll(".models-provider-item");
    expect(providerButtons).toHaveLength(2);
    providerButtons[1].click();

    const baseUrl = document.querySelector(
      '.models-config-field input[placeholder="https://api.example.com/v1"]',
    );
    expect(baseUrl.value).toBe("http://localhost:11434/v1");
    baseUrl.value = "http://127.0.0.1:11434/v1";
    baseUrl.dispatchEvent(new window.Event("input", { bubbles: true }));

    const config = JSON.parse(document.getElementById("inline-models-textarea").value);
    expect(Object.keys(config.providers)).toEqual(["gateway", "local"]);
    expect(config.providers.local.baseUrl).toBe("http://127.0.0.1:11434/v1");
  });

  test("renders the Codex OAuth entry only when capability reports it", async () => {
    const page = setupModelsPage({ configGateway: { call }, oauthGateway });
    await page.activate();

    expect(oauthCommand.mock.calls.map(([frame]) => frame?.type)).toContain(
      "get_oauth_login_capabilities",
    );
    const oauthItem = document.querySelector(".models-oauth-provider-item");
    expect(oauthItem).not.toBeNull();
    // The sidebar keeps the provider name (same as the logged-in state), not
    // the sign-in action label.
    expect(oauthItem.textContent.trim()).toBe("OpenAI Codex");
    oauthItem.click();
    expect(
      document.querySelector("#settings-api-keys .models-config-main .provider-manager-card"),
    ).not.toBeNull();
  });

  test("hides the Codex OAuth entry when capability is absent", async () => {
    const noCapabilityOauth = vi.fn(async () => ({
      success: true,
      data: { providers: [] },
    }));
    const noCapabilityCall = vi.fn(async (operation) => call(operation));
    const page = setupModelsPage({
      configGateway: { call: noCapabilityCall },
      oauthGateway: { command: noCapabilityOauth },
    });
    await page.activate();
    expect(document.querySelector(".models-oauth-provider-item")).toBeNull();
  });

  test("keeps configured Codex models visible alongside connected OAuth state", async () => {
    const configuredOauth = vi.fn(async () => ({
      success: true,
      data: { providers: [{ providerId: "openai-codex", deviceCode: true, configured: true }] },
    }));
    const configuredCall = vi.fn(async (operation) => {
      if (operation === "list_model_catalog") {
        return {
          ok: true,
          data: {
            providers: [
              {
                provider: "openai-codex",
                displayName: "OpenAI Codex",
                configured: true,
                source: "stored",
                models: [
                  {
                    provider: "openai-codex",
                    id: "gpt-5.5",
                    name: "GPT-5.5",
                    available: true,
                    visible: true,
                    health: { status: "healthy" },
                  },
                ],
              },
            ],
          },
        };
      }
      return call(operation);
    });
    const page = setupModelsPage({
      configGateway: { call: configuredCall },
      oauthGateway: { command: configuredOauth },
    });
    await page.activate();

    // Configured Codex keeps its model list and Logout action; the OAuth
    // sidebar entry, connected badge and API-key remove button are not shown.
    expect(document.querySelector(".models-oauth-provider-item")).toBeNull();
    expect(document.querySelector(".api-model-name")?.textContent).toBe("GPT-5.5");
    expect(document.querySelector(".models-oauth-connected-status")).toBeNull();
    const actions = document.querySelector(".api-key-row-actions");
    expect(actions).not.toBeNull();
    expect(actions.querySelector(".api-model-check-visible")).not.toBeNull();
    expect(actions.querySelector(".api-key-row-oauth-action")).not.toBeNull();
    expect(actions.querySelector(".danger")).toBeNull();
  });

  test("logout of configured Codex calls Pi logout and flips back to sign-in", async () => {
    let capabilityCalls = 0;
    const logoutOauth = vi.fn(async (frame) => {
      if (frame?.type === "get_oauth_login_capabilities") {
        capabilityCalls += 1;
        return {
          success: true,
          data: {
            providers: [
              { providerId: "openai-codex", deviceCode: true, configured: capabilityCalls === 1 },
            ],
          },
        };
      }
      if (frame?.type === "oauth_logout") return { success: true };
      throw new Error(`Unexpected OAuth command: ${frame?.type}`);
    });
    const logoutCall = vi.fn(async (operation) => {
      if (operation === "list_model_catalog") {
        return {
          ok: true,
          data: {
            providers: [
              {
                provider: "openai-codex",
                displayName: "OpenAI Codex",
                configured: true,
                source: "stored",
                models: [
                  {
                    provider: "openai-codex",
                    id: "gpt-5.5",
                    name: "GPT-5.5",
                    available: true,
                    visible: true,
                    health: { status: "healthy" },
                  },
                ],
              },
            ],
          },
        };
      }
      return call(operation);
    });
    const page = setupModelsPage({
      configGateway: { call: logoutCall },
      oauthGateway: { command: logoutOauth },
    });
    await page.activate();

    const logoutBtn = document.querySelector(".api-key-row-oauth-action");
    expect(logoutBtn).not.toBeNull();
    logoutBtn.click();
    // The confirm is now a DOM modal (the Tauri WebView has no native
    // confirm bridge); answer it to release the logout call.
    document.querySelector(".sidebar-confirm-yes")?.click();
    // Logout rides the oauth gateway's v3 command surface (`oauth_logout`).
    await vi.waitFor(() =>
      expect(logoutOauth.mock.calls.some(([frame]) => frame?.type === "oauth_logout")).toBe(true),
    );
    // Capability re-query reports unconfigured; the OAuth sign-in entry returns.
    await vi.waitFor(() =>
      expect(document.querySelector(".models-oauth-provider-item")).not.toBeNull(),
    );
  });

  test("after a successful login the card flips to the configured Codex row", async () => {
    let loggedIn = false;
    const loginOauth = vi.fn(async () => ({
      success: true,
      data: { providers: [{ providerId: "openai-codex", deviceCode: true, configured: loggedIn }] },
    }));
    const loginCall = vi.fn(async (operation) => {
      if (operation === "list_model_catalog") {
        return {
          ok: true,
          data: {
            providers: [
              {
                provider: "openai-codex",
                displayName: "OpenAI Codex",
                configured: loggedIn,
                source: "stored",
                models: [
                  {
                    provider: "openai-codex",
                    id: "gpt-5.5",
                    name: "GPT-5.5",
                    available: true,
                    visible: true,
                    health: { status: "healthy" },
                  },
                ],
              },
            ],
          },
        };
      }
      return call(operation);
    });
    const page = setupModelsPage({
      configGateway: { call: loginCall },
      oauthGateway: { command: loginOauth },
    });
    await page.activate();

    // Initially unconfigured: select the sidebar entry, then the sign-in card
    // is shown.
    const oauthItem = document.querySelector(".models-oauth-provider-item");
    expect(oauthItem).not.toBeNull();
    oauthItem.click();
    const loginCta = document.querySelector(".oauth-login-cta");
    expect(loginCta).not.toBeNull();
    expect(document.querySelector(".api-key-row-oauth-action")).toBeNull();

    // The user completes authorization in the browser; Pi now reports the
    // credential. The onSuccess refresh sequence re-queries both surfaces.
    loggedIn = true;
    await page.loadApiKeysPanel();
    await page.loadOAuthCapability();

    // The card now renders the configured row (model list + logout), and the
    // sign-in CTA is gone.
    expect(document.querySelector(".oauth-login-cta")).toBeNull();
    expect(document.querySelector(".api-key-row-oauth-action")).not.toBeNull();
    expect(document.querySelector(".api-model-name")?.textContent).toBe("GPT-5.5");
    expect(document.querySelector(".models-oauth-connected-status")).toBeNull();
  });

  test("splits API-key providers and custom providers into separate panels", async () => {
    const page = setupModelsPage({ configGateway: { call }, oauthGateway });
    await page.loadInlineModelsEditor();
    await page.loadApiKeysPanel();

    // API-key (auth) providers keep the master-detail layout: a sidebar list
    // plus the selected provider's model card on the right.
    expect(document.querySelector("#settings-api-keys .models-auth-provider-item")).not.toBeNull();
    expect(
      document.querySelector("#settings-api-keys .models-config-main .api-key-row-name")
        .textContent,
    ).toBe("Anthropic");
    expect(
      document.querySelector("#settings-api-keys .models-config-main .api-model-name").textContent,
    ).toBe("claude-sonnet");

    // Custom providers render only in the models.json sidebar, never in auth.
    const labels = [
      ...document.querySelectorAll("#models-config-layout .models-provider-item"),
    ].map((item) => item.textContent.trim());
    expect(labels).toEqual(["gateway", "local"]);
  });

  test("switches the selected auth provider in the master-detail panel", async () => {
    const page = setupModelsPage({ configGateway: { call }, oauthGateway });
    await page.loadApiKeysPanel();

    const sidebarItems = [
      ...document.querySelectorAll("#settings-api-keys .models-auth-provider-item"),
    ];
    expect(sidebarItems.map((item) => item.textContent.trim())).toEqual(["Anthropic", "OpenAI"]);
    expect(
      document.querySelector("#settings-api-keys .models-config-main .api-key-row-name")
        .textContent,
    ).toBe("Anthropic");

    sidebarItems[1].click();
    expect(
      document.querySelector("#settings-api-keys .models-config-main .api-key-row-name")
        .textContent,
    ).toBe("OpenAI");
    expect(
      document.querySelector("#settings-api-keys .models-config-main .api-model-name").textContent,
    ).toBe("gpt-4.1");
    const selectedAfter = document.querySelector(
      "#settings-api-keys .models-auth-provider-item.selected",
    );
    expect(selectedAfter?.textContent.trim()).toBe("OpenAI");
  });

  test("renders authenticated providers while models.json is still loading", async () => {
    let resolveModelsConfig;
    const pendingModelsConfig = new Promise((resolve) => {
      resolveModelsConfig = resolve;
    });
    const delayedCall = vi.fn(async (operation) => {
      if (operation === "read_models_config") return pendingModelsConfig;
      return call(operation);
    });
    const page = setupModelsPage({ configGateway: { call: delayedCall }, oauthGateway });
    const modelsLoad = page.loadInlineModelsEditor();

    await page.loadApiKeysPanel();
    expect(
      document.querySelector("#settings-api-keys .models-config-main .api-key-row-name")
        ?.textContent,
    ).toBe("Anthropic");
    // The custom-provider sidebar is not blocked by the pending models.json read.
    expect(document.querySelector("#models-config-layout")).not.toBeNull();

    resolveModelsConfig({
      ok: true,
      data: { path: "/home/.pi/agent/models.json", content: '{"providers":{}}' },
    });
    await modelsLoad;
  });

  test("adds a model and saves the complete provider configuration", async () => {
    const onModelConfigurationChanged = vi.fn();
    const page = setupModelsPage({
      configGateway: { call },
      oauthGateway,
      onModelConfigurationChanged,
    });
    await page.loadInlineModelsEditor();

    document.querySelector(".models-model-add").click();
    const modelId = document.querySelector('.models-config-field input[placeholder="model-name"]');
    modelId.value = "claude-sonnet";
    modelId.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.getElementById("inline-models-save").click();
    await vi.waitFor(() => expect(onModelConfigurationChanged).toHaveBeenCalledOnce());

    const write = call.mock.calls.find(([operation]) => operation === "write_models_config");
    const saved = JSON.parse(write[1].content);
    expect(saved.providers.gateway.models.map((model) => model.id)).toEqual([
      "gpt-5.5",
      "claude-sonnet",
    ]);
    expect(saved.providers.local.models[0].id).toBe("qwen");
  });

  test("visual models form exposes a save button for edited fields", async () => {
    const onModelConfigurationChanged = vi.fn();
    const page = setupModelsPage({
      configGateway: { call },
      oauthGateway,
      onModelConfigurationChanged,
    });
    await page.loadInlineModelsEditor();

    const toolbarSave = document.querySelector(".models-config-toolbar-save");
    expect(toolbarSave).not.toBeNull();

    document.querySelectorAll(".models-provider-item")[1].click();
    const baseUrl = document.querySelector(
      '.models-config-field input[placeholder="https://api.example.com/v1"]',
    );
    baseUrl.value = "http://127.0.0.1:11434/v1";
    baseUrl.dispatchEvent(new window.Event("input", { bubbles: true }));
    toolbarSave.click();

    await vi.waitFor(() => expect(onModelConfigurationChanged).toHaveBeenCalledOnce());
    const write = call.mock.calls.find(([operation]) => operation === "write_models_config");
    expect(JSON.parse(write[1].content).providers.local.baseUrl).toBe("http://127.0.0.1:11434/v1");
  });

  test("does not overwrite an existing provider when adding a custom provider", async () => {
    const page = setupModelsPage({ configGateway: { call }, oauthGateway });
    await page.loadInlineModelsEditor();

    document.querySelector(".models-provider-add").click();
    document.querySelector(".provider-picker-card").click();
    const inputs = [...document.querySelectorAll(".provider-setup-form input")];
    inputs[0].value = "gateway";
    inputs[1].value = "https://replacement.example/v1";
    inputs[3].value = "replacement-model";
    document.querySelector(".provider-setup-actions .dialog-pill--primary").click();

    await vi.waitFor(() => expect(document.querySelector(".provider-setup-dialog")).not.toBeNull());
    expect(
      call.mock.calls.filter(([operation]) => operation === "write_models_config"),
    ).toHaveLength(0);
    expect(document.querySelector(".api-key-editor-error, .provider-setup-dialog")).not.toBeNull();
  });

  test("inserts the example at the caret without clearing existing content", async () => {
    const page = setupModelsPage({ configGateway: { call }, oauthGateway });
    await page.loadInlineModelsEditor();

    const textarea = document.getElementById("inline-models-textarea");
    textarea.value = '{\n  "providers": { "gateway": {} }\n}';
    textarea.setSelectionRange(0, 0);
    document.getElementById("inline-models-insert-example").click();

    // 原内容保留，示例插入到光标处。
    expect(textarea.value).toContain('"gateway": {}');
    expect(textarea.value.startsWith("{"));
    expect(textarea.value).toContain('"ollama"');
  });

  test("refreshes the model catalog after saving a custom provider", async () => {
    const onModelConfigurationChanged = vi.fn();
    const page = setupModelsPage({
      configGateway: { call },
      oauthGateway,
      onModelConfigurationChanged,
    });
    await page.loadInlineModelsEditor();

    document.querySelector(".models-provider-add").click();
    document.querySelector(".provider-picker-card").click();
    const inputs = [...document.querySelectorAll(".provider-setup-form input")];
    inputs[0].value = "newprovider";
    inputs[1].value = "https://newprovider.example/v1";
    inputs[3].value = "new-model";
    document.querySelector(".provider-setup-actions .dialog-pill--primary").click();

    await vi.waitFor(() => expect(onModelConfigurationChanged).toHaveBeenCalledOnce());
    expect(
      call.mock.calls.filter(([operation]) => operation === "write_models_config"),
    ).toHaveLength(1);
  });
});

test("keeps provider keyboard focus inside the clipped sidebar", () => {
  const css = readFileSync("public/settings/settings-config.css", "utf8");
  const focusRule = css.match(
    /\.models-provider-item:focus-visible[^{]*\{(?<declarations>[^}]*)\}/,
  );

  expect(focusRule?.groups?.declarations).toMatch(/outline:\s*none/);
  expect(focusRule?.groups?.declarations).toMatch(/background:\s*var\(--bg-glass-hover\)/);
});

test("does not draw a curved inset border on the selected provider or model", () => {
  const css = readFileSync("public/settings/settings-config.css", "utf8");
  const selectedRules = [...css.matchAll(/[^{}]*\.selected[^{}]*\{(?<declarations>[^}]*)\}/g)];
  const providerSelectionRules = selectedRules.filter((rule) =>
    /\.models-(?:provider|model)-item\.selected/.test(rule[0]),
  );

  expect(providerSelectionRules).not.toHaveLength(0);
  for (const rule of providerSelectionRules) {
    expect(rule.groups.declarations).not.toMatch(/box-shadow/);
  }
});

test("bounds the master-detail grid so its panels scroll internally", () => {
  const css = readFileSync("public/settings/settings-config.css", "utf8");
  const listRule = css.match(/\.models-provider-list\s*\{(?<declarations>[^}]*)\}/)?.groups
    ?.declarations;

  // Models master/detail reuses the pkg-manager cards; the Models override
  // caps the shared fixed height a third shorter (daemon precedent), and the
  // 760px single-column breakpoint must win that height back.
  expect(css).toMatch(/\.models-config-layout\s*\{[^}]*height:\s*min\(32rem,\s*48vh\)/s);
  expect(css).toMatch(
    /@media \(max-width: 760px\) \{\s*\.models-config-layout \{[^}]*height:\s*auto/s,
  );
  expect(listRule).toMatch(/overflow-y:\s*auto/);
});

test("renders both Models master/detail shells with pkg-manager cards", () => {
  const modelsPageJs = readFileSync("public/settings/models-page.js", "utf8");

  // Auth panel and providers panel share the family layout: same card classes
  // as Extensions/MCP/Subagents, with the Models-specific classes kept as
  // modifiers so DOM queries and row styles stay put.
  expect(modelsPageJs).toContain('layout.className = "models-config-layout pkg-manager-layout"');
  expect(modelsPageJs).toContain('sidebar.className = "models-config-sidebar pkg-manager-groups"');
  expect(modelsPageJs).toContain('main.className = "models-config-main pkg-manager-detail"');
});

describe("models catalog first paint from cache", () => {
  // The catalog is answered by the Pi runtime, whose cold start is the whole
  // wait. These cover the display-only first paint: it may shorten the empty
  // state, never authorize a write, and never outlive a live answer.
  const LIVE_PROVIDERS = [
    {
      provider: "anthropic",
      displayName: "Anthropic",
      configured: true,
      source: "stored",
      models: [
        {
          provider: "anthropic",
          id: "claude-sonnet",
          name: "Claude Sonnet",
          contextWindow: 200000,
          available: true,
          visible: true,
          health: { status: "healthy", latencyMs: 42 },
        },
      ],
    },
  ];

  let dom;
  let container;
  let listModelCatalog;
  let setModelVisibility;
  let page;

  beforeEach(() => {
    globalThis.localStorage?.clear?.();
    dom = new JSDOM(`
      <div id="settings-api-keys"></div>
      <span id="inline-models-path"></span>
      <textarea id="inline-models-textarea"></textarea>
      <div id="inline-models-error" class="hidden"></div>
      <button id="inline-models-save">Save</button>
      <button id="inline-models-insert-example">Example</button>
      <a id="models-config-docs-link"></a>
    `);
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    container = document.getElementById("settings-api-keys");
    listModelCatalog = vi.fn();
    setModelVisibility = vi.fn(async () => ({ ok: true, data: {} }));
    const call = vi.fn(async (operation) => {
      if (operation === "list_model_catalog") return listModelCatalog();
      if (operation === "read_models_config") {
        return { ok: true, data: { path: "/a/models.json", content: '{"providers":{}}' } };
      }
      if (operation === "set_model_visibility") return setModelVisibility();
      throw new Error(`Unexpected operation: ${operation}`);
    });
    page = setupModelsPage({
      configGateway: { call },
      oauthGateway: { command: async () => ({ success: false }), subscribe: () => () => {} },
      onModelConfigurationChanged: async () => {},
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
    globalThis.localStorage?.clear?.();
  });

  function seedCache(providers = LIVE_PROVIDERS) {
    expect(writeCatalogCache(providers, { requestedAt: 0 })).toBe(true);
  }

  function pendingLiveRead() {
    let resolve;
    let reject;
    listModelCatalog.mockImplementation(
      () =>
        new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        }),
    );
    return { resolve: (value) => resolve(value), reject: (error) => reject(error) };
  }

  test("paints the cached catalog before the live read answers, with no control that could write", async () => {
    seedCache();
    const live = pendingLiveRead();
    const activation = page.activate();

    await vi.waitFor(() => {
      expect(container.querySelector(".settings-api-keys-notice")).not.toBeNull();
    });
    expect(container.querySelector('.api-key-row[data-provider="anthropic"]')).not.toBeNull();
    // A cached row must not offer anything that writes to the live config.
    const cachedList = container.querySelector(".models-provider-list");
    expect(cachedList.querySelectorAll("input, button")).toHaveLength(0);
    expect(container.querySelector(".api-model-visibility-toggle")).toBeNull();
    expect(setModelVisibility).not.toHaveBeenCalled();

    live.resolve({ ok: true, data: { providers: LIVE_PROVIDERS } });
    await activation;
    // Live wins: the historical notice and the read-only rows are gone.
    expect(container.querySelector(".settings-api-keys-notice")).toBeNull();
    expect(container.querySelector(".api-model-visibility-toggle")).not.toBeNull();
  });

  test("stores the live catalog through the projection after a successful read", async () => {
    listModelCatalog.mockResolvedValue({ ok: true, data: { providers: LIVE_PROVIDERS } });
    await page.loadApiKeysPanel();

    const cached = readCatalogCache();
    expect(cached.providers).toHaveLength(1);
    expect(cached.providers[0].models[0]).toEqual({
      id: "claude-sonnet",
      name: "Claude Sonnet",
      contextWindow: 200000,
      visible: true,
      healthy: true,
    });
  });

  test("keeps the cached paint, marked historical, when the live read fails", async () => {
    seedCache();
    const live = pendingLiveRead();
    const load = page.loadApiKeysPanel();
    await vi.waitFor(() => {
      expect(container.querySelector(".settings-api-keys-notice")).not.toBeNull();
    });
    live.reject(new Error("bridge unavailable"));
    await load;

    expect(container.querySelector(".settings-api-keys-notice")).not.toBeNull();
    expect(container.textContent).toContain("bridge unavailable");
    // Still no way to act on historical data; only the retry leaves it.
    expect(container.querySelector(".api-model-visibility-toggle")).toBeNull();
    const retry = container.querySelector(".settings-api-keys-empty button");
    expect(retry).not.toBeNull();

    listModelCatalog.mockResolvedValue({ ok: true, data: { providers: LIVE_PROVIDERS } });
    retry.click();
    await vi.waitFor(() => {
      expect(container.querySelector(".settings-api-keys-notice")).toBeNull();
    });
  });

  test("mirrors a visibility write into the cache so the next paint keeps it", async () => {
    // The follow-up live read fails, so only the mirror can keep the cache
    // honest; otherwise the reload would mask a missing mirror.
    listModelCatalog.mockResolvedValueOnce({ ok: true, data: { providers: LIVE_PROVIDERS } });
    listModelCatalog.mockRejectedValue(new Error("bridge unavailable"));
    await page.loadApiKeysPanel();

    const toggle = container.querySelector(".api-model-visibility-toggle");
    toggle.checked = false;
    toggle.dispatchEvent(new dom.window.Event("change"));
    await vi.waitFor(() => {
      expect(setModelVisibility).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      expect(readCatalogCache().providers[0].models[0].visible).toBe(false);
    });
    // Let the failed reload finish before teardown drops the document.
    await vi.waitFor(() => {
      expect(container.querySelector(".settings-api-keys-empty")).not.toBeNull();
    });
  });

  test("starts from the normal loading state when nothing is cached", async () => {
    const live = pendingLiveRead();
    const load = page.loadApiKeysPanel();
    expect(container.querySelector(".settings-api-keys-loading")).not.toBeNull();
    expect(container.querySelector(".settings-api-keys-notice")).toBeNull();
    live.resolve({ ok: true, data: { providers: LIVE_PROVIDERS } });
    await load;
    expect(container.querySelector(".settings-api-keys-loading")).toBeNull();
  });
});

describe("decision model groups", () => {
  function baseProviders() {
    return [
      {
        provider: "shared",
        displayName: "Shared",
        configured: true,
        source: "stored",
        models: [
          {
            provider: "shared",
            id: "shared-model",
            available: true,
            visible: true,
            health: { status: "healthy", latencyMs: 10 },
          },
          {
            provider: "shared",
            id: "chat-two",
            available: true,
            visible: false,
            health: { status: "unknown" },
          },
        ],
        decisionModels: [
          { id: "decision-only", health: { status: "healthy", latencyMs: 7 } },
          { id: "shared-model", health: { status: "unknown" } },
        ],
      },
      {
        provider: "classifier-only",
        displayName: "Classifier Only",
        configured: true,
        source: "stored",
        models: [],
        decisionModels: [{ id: "cls-1", health: { status: "unhealthy", error: "unreachable" } }],
      },
      {
        provider: "chat-only",
        displayName: "Chat Only",
        configured: true,
        source: "stored",
        models: [
          {
            provider: "chat-only",
            id: "chat-1",
            available: true,
            visible: true,
            health: { status: "healthy" },
          },
        ],
        decisionModels: [],
      },
    ];
  }

  let dom;
  let providers;
  let call;
  let listCatalog;
  let setModelVisibility;
  let page;

  beforeEach(() => {
    setMessages(zhMessages);
    providers = baseProviders();
    dom = new JSDOM(`
      <div class="settings-content">
        <div id="settings-api-keys"></div>
      </div>
      <span id="inline-models-path"></span>
      <textarea id="inline-models-textarea"></textarea>
      <div id="inline-models-error" class="hidden"></div>
      <button id="inline-models-save">Save</button>
      <button id="inline-models-insert-example">Example</button>
      <a id="models-config-docs-link"></a>
    `);
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    listCatalog = vi.fn(async () => ({ ok: true, data: { providers } }));
    setModelVisibility = vi.fn(async ({ provider, modelId, visible }) => {
      const target = providers.find((item) => item.provider === provider);
      const model = target?.models.find((item) => item.id === modelId);
      if (model) model.visible = visible;
      return { ok: true, data: {} };
    });
    call = vi.fn(async (operation, params) => {
      if (operation === "list_model_catalog") return listCatalog();
      if (operation === "read_models_config") {
        return { ok: true, data: { path: "/a/models.json", content: '{"providers":{}}' } };
      }
      if (operation === "set_model_visibility") return setModelVisibility(params);
      if (operation === "check_model_health") {
        const results =
          params.provider === "classifier-only"
            ? [
                {
                  provider: "classifier-only",
                  modelId: "cls-1",
                  type: "classifier",
                  status: "healthy",
                  latencyMs: 4,
                },
              ]
            : [
                {
                  provider: "shared",
                  modelId: "shared-model",
                  type: "chat",
                  status: "healthy",
                  latencyMs: 9,
                },
                {
                  provider: "shared",
                  modelId: "decision-only",
                  type: "classifier",
                  status: "healthy",
                  latencyMs: 7,
                },
                {
                  provider: "shared",
                  modelId: "shared-model",
                  type: "classifier",
                  status: "unhealthy",
                  error: "classifier failed",
                },
              ];
        return { ok: true, data: { results } };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });
    page = setupModelsPage({
      configGateway: { call },
      oauthGateway: {
        command: async () => ({ success: true, data: { providers: [] } }),
        subscribe: () => () => {},
      },
      onModelConfigurationChanged: async () => {},
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
  });

  function selectProvider(name) {
    const item = [...document.querySelectorAll(".models-provider-item")].find((el) =>
      el.textContent.includes(name),
    );
    expect(item).toBeTruthy();
    item.click();
  }

  test("labels both groups, defaults session open and decision closed, and toggles them independently", async () => {
    await page.loadApiKeysPanel();
    selectProvider("Shared");

    const sessionGroup = document.querySelector('.api-model-group[data-model-group="session"]');
    const decisionGroup = document.querySelector('.api-model-group[data-model-group="decision"]');
    expect(sessionGroup).not.toBeNull();
    expect(decisionGroup).not.toBeNull();
    expect(sessionGroup.querySelector(".api-model-group-heading").textContent).toContain(
      "会话模型",
    );
    expect(
      sessionGroup.querySelector(".api-model-list-heading .api-model-group-toggle"),
    ).toBeNull();
    expect(decisionGroup.querySelector(".api-model-group-heading").textContent).toContain(
      "决策模型",
    );

    const sessionToggle = sessionGroup.querySelector(".api-model-group-toggle");
    const sessionBody = sessionGroup.querySelector(".api-model-group-body");
    const decisionToggle = decisionGroup.querySelector(".api-model-group-toggle");
    const decisionBody = decisionGroup.querySelector(".api-model-group-body");
    expect(sessionToggle.getAttribute("aria-expanded")).toBe("true");
    expect(sessionBody.classList.contains("collapsed")).toBe(false);
    expect(sessionBody.hidden).toBe(false);
    expect(decisionToggle.getAttribute("aria-expanded")).toBe("false");
    expect(decisionBody.classList.contains("collapsed")).toBe(true);
    expect(decisionBody.hidden).toBe(true);

    expect(
      [...decisionBody.querySelectorAll(".decision-model-row .api-model-name")].map((row) =>
        row.textContent.trim(),
      ),
    ).toEqual(["decision-only", "shared-model"]);
    expect(decisionBody.querySelectorAll("input, button, select, textarea")).toHaveLength(0);
    expect(
      decisionGroup.querySelectorAll(
        ".api-model-select-all, .api-model-check-visible, .api-model-actions",
      ),
    ).toHaveLength(0);
    expect(
      sessionBody.querySelector('.api-model-row[data-model-id="shared-model"]'),
    ).not.toBeNull();
    expect(sessionBody.querySelectorAll(".api-model-visibility-toggle")).toHaveLength(2);

    decisionToggle.click();
    expect(decisionToggle.getAttribute("aria-expanded")).toBe("true");
    expect(decisionBody.classList.contains("collapsed")).toBe(false);
    expect(decisionBody.hidden).toBe(false);
    expect(sessionBody.classList.contains("collapsed")).toBe(false);

    sessionToggle.click();
    expect(sessionToggle.getAttribute("aria-expanded")).toBe("false");
    expect(sessionBody.classList.contains("collapsed")).toBe(true);
    expect(sessionBody.hidden).toBe(true);
    expect(decisionBody.classList.contains("collapsed")).toBe(false);
  });

  test("shows classifier-only providers with a read-only decision group and no chat controls", async () => {
    await page.loadApiKeysPanel();
    selectProvider("Classifier Only");

    expect(document.querySelector('.api-model-group[data-model-group="session"]')).toBeNull();
    const decisionGroup = document.querySelector('.api-model-group[data-model-group="decision"]');
    expect(decisionGroup).not.toBeNull();
    expect(decisionGroup.querySelector(".api-model-group-heading").textContent).toContain(
      "决策模型",
    );
    const checkButton = document.querySelector(".api-model-check-visible");
    expect(checkButton).not.toBeNull();
    expect(checkButton.disabled).toBe(false);
    expect(document.querySelector(".api-model-select-all-toggle")).toBeNull();
    expect(document.querySelector(".api-key-row-header .api-provider-toggle")).toBeNull();

    const decisionToggle = decisionGroup.querySelector(".api-model-group-toggle");
    expect(decisionToggle.getAttribute("aria-expanded")).toBe("false");
    decisionToggle.click();
    expect(
      [...decisionGroup.querySelectorAll(".decision-model-row .api-model-name")].map((row) =>
        row.textContent.trim(),
      ),
    ).toEqual(["cls-1"]);
    expect(
      decisionGroup.querySelector(".decision-model-row .api-model-health-dot")?.className,
    ).toBe("api-model-health-dot unhealthy");
    expect(
      decisionGroup.querySelector(".decision-model-row .api-model-health-status")?.textContent,
    ).toBe("失败：unreachable");
  });

  test("keeps chat visibility controls scoped while checking both model types on click", async () => {
    await page.loadApiKeysPanel();
    selectProvider("Shared");
    const decisionToggle = document.querySelector(
      '.api-model-group[data-model-group="decision"] .api-model-group-toggle',
    );
    decisionToggle.click();

    const selectAll = document.querySelector(".api-model-select-all-toggle");
    expect(selectAll.checked).toBe(false);
    expect(selectAll.indeterminate).toBe(true);
    expect(document.querySelectorAll(".api-model-visibility-toggle")).toHaveLength(2);

    const toggle = document.querySelector(
      '.api-model-row[data-model-id="shared-model"] .api-model-visibility-toggle',
    );
    const oldMain = document.querySelector(".models-config-main");
    toggle.checked = false;
    toggle.dispatchEvent(new dom.window.Event("change"));
    await vi.waitFor(() => {
      expect(setModelVisibility).toHaveBeenCalledWith({
        provider: "shared",
        modelId: "shared-model",
        visible: false,
      });
    });
    await vi.waitFor(() => {
      expect(document.querySelector(".models-config-main")).not.toBe(oldMain);
    });
    await vi.waitFor(() => {
      const current = document.querySelector(
        '.api-model-row[data-model-id="shared-model"] .api-model-visibility-toggle',
      );
      expect(current.checked).toBe(false);
    });
    const decisionGroup = document.querySelector('.api-model-group[data-model-group="decision"]');
    expect(
      decisionGroup.querySelector(".api-model-group-body").classList.contains("collapsed"),
    ).toBe(false);
    expect(
      [...decisionGroup.querySelectorAll(".decision-model-row .api-model-name")].map((row) =>
        row.textContent.trim(),
      ),
    ).toEqual(["decision-only", "shared-model"]);
    const decisionDots = [
      ...decisionGroup.querySelectorAll(".decision-model-row .api-model-health-dot"),
    ];
    expect(decisionDots.map((dot) => dot.className)).toEqual([
      "api-model-health-dot healthy",
      "api-model-health-dot unknown",
    ]);
    expect(
      [...decisionGroup.querySelectorAll(".decision-model-row .api-model-health-status")].map(
        (status) => status.textContent,
      ),
    ).toEqual(["健康（7ms）", "健康状态未知"]);
    expect(
      decisionGroup.querySelector(".api-model-group-body input, .api-model-group-body button"),
    ).toBeNull();
    expect(call.mock.calls.some(([operation]) => operation === "check_model_health")).toBe(false);

    document.querySelector(".api-model-check-visible").click();
    await vi.waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        "check_model_health",
        { provider: "shared" },
        {
          timeoutMs: 120000,
        },
      );
    });
    await vi.waitFor(() => {
      const className = (modelId) =>
        document.querySelector(
          `.decision-model-row[data-model-id="${modelId}"] .api-model-health-dot`,
        )?.className;
      expect(className("decision-only")).toBe("api-model-health-dot healthy");
      expect(className("shared-model")).toBe("api-model-health-dot unhealthy");
      expect(
        document.querySelector(
          '.decision-model-row[data-model-id="shared-model"] .api-model-health-status',
        )?.textContent,
      ).toBe("失败：classifier failed");
      expect(
        document.querySelector('.api-model-row[data-model-id="shared-model"] .api-model-health-dot')
          ?.className,
      ).toBe("api-model-health-dot healthy");
    });
  });

  test("keeps the scrolled session model list at the same offset across an async visibility refresh", async () => {
    let resolveReload;
    const reload = new Promise((resolve) => {
      resolveReload = resolve;
    });
    listCatalog.mockResolvedValueOnce({ ok: true, data: { providers } });
    await page.loadApiKeysPanel();
    selectProvider("Shared");
    const oldMain = document.querySelector(".models-config-main");
    const providerList = document.querySelector(".models-provider-list");
    oldMain.scrollTop = 640;
    providerList.scrollTop = 40;
    document.querySelector(".settings-content").scrollTop = 120;

    listCatalog.mockImplementationOnce(async () => {
      await reload;
      return { ok: true, data: { providers } };
    });
    const toggle = document.querySelector(
      '.api-model-row[data-model-id="shared-model"] .api-model-visibility-toggle',
    );
    toggle.checked = false;
    toggle.dispatchEvent(new dom.window.Event("change"));
    await vi.waitFor(() => {
      expect(listCatalog).toHaveBeenCalledTimes(2);
    });
    resolveReload();
    await vi.waitFor(() => {
      expect(document.querySelector(".models-config-main") !== oldMain).toBe(true);
    });
    await vi.waitFor(() => {
      const current = document.querySelector(
        '.api-model-row[data-model-id="shared-model"] .api-model-visibility-toggle',
      );
      expect(current).not.toBeNull();
      expect(current.checked).toBe(false);
    });
    const newMain = document.querySelector(".models-config-main");
    expect(newMain).not.toBe(oldMain);
    expect(newMain.scrollTop).toBe(640);
    expect(document.querySelector(".models-provider-list").scrollTop).toBe(40);
    expect(document.querySelector(".settings-content").scrollTop).toBe(120);
  });
});
