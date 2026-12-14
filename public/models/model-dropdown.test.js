import { beforeEach, describe, expect, it, vi } from "vitest";
import { openModelDropdownMenu } from "./model-dropdown.js";

function t(key) {
  const dict = {
    "models.searchPlaceholder": "Search models…",
    "models.emptyTitle": "No models available",
    "models.unavailableTitle": "Model list unavailable",
    "models.emptyHelp": "Configure an API key in Settings.",
    "models.unavailableHelp": "Bridge unavailable.",
    "settings.openSettings": "Open settings",
    "models.scoped": "Pinned",
    "models.allEnabled": "All enabled",
    "models.addScoped": "Pin",
    "models.removeScoped": "Unpin",
    "models.historicalNotice": "Last known list — waiting for the live runtime.",
  };
  return dict[key] ?? key;
}

function setup({
  models = [],
  gateway = null,
  unavailable = false,
  stale = false,
  liveModels = null,
} = {}) {
  const doc = globalThis.document;
  const dropdown = doc.createElement("div");
  const menu = doc.createElement("div");
  menu.className = "hidden";
  doc.body.append(dropdown, menu);
  const onPick = vi.fn();
  const close = vi.fn();
  const onOpenSettingsClick = vi.fn();
  const ctrl = openModelDropdownMenu({
    doc,
    dropdown,
    menu,
    loadModels: liveModels ?? (() => models),
    isSelected: (m) => m.id === "claude-3",
    onPick,
    configGateway: gateway,
    onOpenSettingsClick,
    modelsUnavailable: unavailable,
    modelsStale: stale,
    close,
    t,
  });
  return { doc, dropdown, menu, onPick, close, onOpenSettingsClick, ctrl };
}

describe("openModelDropdownMenu", () => {
  beforeEach(() => {
    globalThis.document.body.replaceChildren();
  });

  it("renders search and matching items, marks the selected one active", () => {
    const { menu, onPick } = setup({
      models: [
        { id: "claude-3", provider: "anthropic" },
        { id: "gpt-4o", provider: "openai", contextWindow: 128000 },
      ],
    });
    expect(menu.querySelector(".model-dropdown-search")).not.toBeNull();
    const items = menu.querySelectorAll(".model-dropdown-item");
    expect(items).toHaveLength(2);
    expect(items[0].classList.contains("active")).toBe(true);
    expect(items[1].textContent).toContain("gpt-4o");
    expect(items[1].textContent).toContain("128k");
    items[1].click();
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "gpt-4o" }));
  });

  it("filters by search query and Enter picks the first match", () => {
    const { menu, onPick } = setup({
      models: [
        { id: "claude-3", provider: "anthropic" },
        { id: "gpt-4o", provider: "openai" },
      ],
    });
    const search = menu.querySelector(".model-dropdown-search");
    search.value = "gpt";
    search.dispatchEvent(new Event("input"));
    expect(menu.querySelectorAll(".model-dropdown-item")).toHaveLength(1);
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "gpt-4o" }));
  });

  // WKWebView turns an unconsumed arrow keyDown into insertText carrying the
  // legacy C0 code (U+001C–U+001F); the filter box must not accumulate them.
  it("blocks arrow-key C0 characters before they land in the filter box", () => {
    const { menu } = setup({ models: [{ id: "m", provider: "p" }] });
    const search = menu.querySelector(".model-dropdown-search");
    for (const data of ["\u001c", "\u001f"]) {
      const event = new InputEvent("beforeinput", {
        inputType: "insertText",
        data,
        bubbles: true,
        cancelable: true,
      });
      search.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  it("strips an arrow-key C0 character that bypasses beforeinput", () => {
    const { menu } = setup({ models: [{ id: "m", provider: "p" }] });
    const search = menu.querySelector(".model-dropdown-search");
    search.value = "cla\u001c";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(search.value).toBe("cla");
  });

  it("Escape in the search box closes via the caller's close hook", () => {
    const { menu, close } = setup({ models: [{ id: "m", provider: "p" }] });
    menu
      .querySelector(".model-dropdown-search")
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("renders the empty state with a settings button when no models exist", () => {
    const { menu, onOpenSettingsClick } = setup({ models: [] });
    expect(menu.querySelector(".model-dropdown-item")).toBeNull();
    const button = menu.querySelector(".model-dropdown-empty .btn-primary");
    expect(button).not.toBeNull();
    button.click();
    expect(onOpenSettingsClick).toHaveBeenCalledTimes(1);
  });

  it("splits scoped models into a pinned section and toggles via the gateway", async () => {
    const gateway = {
      call: vi.fn(async (op) =>
        op === "list_scoped_models"
          ? { ok: true, data: { modelIds: ["anthropic/claude-3"] } }
          : { ok: true, data: { modelIds: ["claude-3", "gpt-4o"] } },
      ),
    };
    const { menu } = setup({
      models: [
        { id: "claude-3", provider: "anthropic" },
        { id: "gpt-4o", provider: "openai" },
      ],
      gateway,
    });
    await vi.waitFor(() => {
      expect(menu.querySelectorAll(".model-dropdown-section")).toHaveLength(2);
    });
    const sections = menu.querySelectorAll(".model-dropdown-section");
    expect(sections[0].textContent).toBe("Pinned");
    const openaiItem = [...menu.querySelectorAll(".model-dropdown-item")].find((el) =>
      el.textContent.includes("gpt-4o"),
    );
    const star = openaiItem.querySelector(".model-dropdown-star");
    star.click();
    await vi.waitFor(() => {
      expect(gateway.call).toHaveBeenCalledWith("set_scoped_model", {
        provider: "openai",
        modelId: "gpt-4o",
        enabled: true,
      });
      expect(menu.querySelectorAll(".model-dropdown-section")[0].textContent).toBe("Pinned");
    });
    // After the toggle both models are pinned: two items live in the pinned section.
    const pinnedSectionItems = menu.querySelectorAll(".model-dropdown-section")[0].parentElement;
    expect(pinnedSectionItems.querySelectorAll(".model-dropdown-item")).toHaveLength(2);
  });
  it("renders cached rows as historical and refuses to pick one", () => {
    const { menu, onPick } = setup({
      models: [{ id: "claude-3", provider: "anthropic" }],
      stale: true,
    });
    expect(menu.querySelector(".model-dropdown-stale-notice").textContent).toBe(
      "Last known list — waiting for the live runtime.",
    );
    const item = menu.querySelector(".model-dropdown-item");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    item.click();
    // A cached row must not stand in for a live switch.
    expect(onPick).not.toHaveBeenCalled();
  });

  it("offers no pin control on historical rows", async () => {
    const gateway = {
      call: vi.fn(async () => ({ ok: true, data: { modelIds: [] } })),
    };
    const { menu } = setup({
      models: [{ id: "claude-3", provider: "anthropic" }],
      gateway,
      stale: true,
    });
    await vi.waitFor(() => {
      expect(gateway.call).toHaveBeenCalledWith("list_scoped_models");
    });
    expect(menu.querySelector(".model-dropdown-star")).toBeNull();
    expect(gateway.call).not.toHaveBeenCalledWith("set_scoped_model", expect.anything());
  });

  it("keeps live rows interactive without the historical notice", () => {
    const { menu, onPick } = setup({ models: [{ id: "claude-3", provider: "anthropic" }] });
    expect(menu.querySelector(".model-dropdown-stale-notice")).toBeNull();
    const item = menu.querySelector(".model-dropdown-item");
    expect(item.getAttribute("aria-disabled")).toBeNull();
    item.click();
    expect(onPick).toHaveBeenCalledTimes(1);
  });
});

describe("openModelDropdownMenu before the scoped reply", () => {
  beforeEach(() => {
    globalThis.document.body.replaceChildren();
  });

  it("paints the rows it already holds while list_scoped_models is still in flight", () => {
    // A gateway that never answers: every assertion below runs before any reply.
    const gateway = { call: vi.fn(() => new Promise(() => {})) };
    const { menu } = setup({
      models: [
        { id: "claude-3", provider: "anthropic" },
        { id: "gpt-4o", provider: "openai" },
      ],
      gateway,
      stale: true,
    });
    expect(gateway.call).toHaveBeenCalledWith("list_scoped_models");
    expect(menu.querySelectorAll(".model-dropdown-item")).toHaveLength(2);
    // Still historical until the live list replaces them.
    expect(menu.querySelector(".model-dropdown-item").getAttribute("aria-disabled")).toBe("true");
  });

  it("fills the pinned section once the scoped reply lands", async () => {
    let resolveScoped;
    const gateway = {
      call: vi.fn((op) =>
        op === "list_scoped_models"
          ? new Promise((resolve) => {
              resolveScoped = resolve;
            })
          : Promise.resolve({ ok: true, data: { modelIds: [] } }),
      ),
    };
    const { menu } = setup({
      models: [
        { id: "claude-3", provider: "anthropic" },
        { id: "gpt-4o", provider: "openai" },
      ],
      gateway,
    });
    // Before the reply the rows are already there, in the unscoped section.
    expect(menu.querySelectorAll(".model-dropdown-item")).toHaveLength(2);
    expect(menu.querySelectorAll(".model-dropdown-section")).toHaveLength(1);
    resolveScoped({ ok: true, data: { modelIds: ["anthropic/claude-3"] } });
    await vi.waitFor(() => {
      expect(menu.querySelectorAll(".model-dropdown-section")).toHaveLength(2);
    });
    expect(menu.querySelectorAll(".model-dropdown-section")[0].textContent).toBe("Pinned");
  });
});

describe("openModelDropdownMenu refresh", () => {
  beforeEach(() => {
    globalThis.document.body.replaceChildren();
  });

  it("drops the historical treatment when the live catalog lands", () => {
    const gateway = { call: vi.fn(() => new Promise(() => {})) };
    let models = [{ id: "claude-cached", provider: "anthropic" }];
    const { menu, ctrl, onPick } = setup({
      models,
      gateway,
      stale: true,
      liveModels: () => models,
    });
    // Before the refresh this is exactly the pre-fix menu: cached rows, frozen
    // as historical, no pick.
    expect(menu.querySelector(".model-dropdown-stale-notice")).not.toBeNull();
    expect(menu.querySelector(".model-dropdown-item").getAttribute("aria-disabled")).toBe("true");

    models = [{ id: "claude-live", provider: "anthropic" }];
    ctrl.refresh({ modelsStale: false });

    expect(menu.querySelector(".model-dropdown-stale-notice")).toBeNull();
    const item = menu.querySelector(".model-dropdown-item");
    expect(item.textContent).toContain("claude-live");
    expect(item.getAttribute("aria-disabled")).toBeNull();
    item.click();
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "claude-live" }));
  });
});
