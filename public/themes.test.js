// @vitest-environment jsdom
// ABOUTME: Verifies the theme transition wrapper degrades safely without View Transitions
// ABOUTME: and forwards the click origin into the CSS custom properties when available.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyTheme, getCurrentTheme, themes, withViewTransition } from "./themes.js";

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.style.removeProperty("--theme-transition-x");
  document.documentElement.style.removeProperty("--theme-transition-y");
});

describe("applyTheme", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-theme");
  });

  it("mutates data-theme for a known theme id", () => {
    applyTheme("terracotta");
    expect(document.documentElement.getAttribute("data-theme")).toBe("terracotta");
  });

  it("falls back to the default when the id is unknown, with no origin", () => {
    applyTheme("does-not-exist");
    expect(document.documentElement.getAttribute("data-theme")).toBe("night");
  });

  it("accepts an optional click origin without throwing when no transition API exists", () => {
    expect(() => applyTheme("terracotta", { origin: { x: 10, y: 20 } })).not.toThrow();
    expect(document.documentElement.getAttribute("data-theme")).toBe("terracotta");
  });
});

it.each([
  ["gruvbox-dark", true],
  ["gruvbox-light", false],
  ["ink-dark", true],
  ["paper-light", false],
])("applies and restores %s with the correct color scheme", (id, dark) => {
  expect(themes[id]?.dark).toBe(dark);
  applyTheme(id);
  expect(document.documentElement.dataset.theme).toBe(id);
  expect(getCurrentTheme()).toBe(id);
});

it("registers ink-dark and paper-light in dark-then-light order", () => {
  expect(Object.keys(themes)).toEqual([
    "night",
    "dawn",
    "midnight",
    "gruvbox-dark",
    "ink-dark",
    "clean",
    "terracotta",
    "gruvbox-light",
    "sage",
    "paper-light",
  ]);
  expect(themes["ink-dark"]).toMatchObject({ name: "Ink Dark", dark: true });
  expect(themes["paper-light"]).toMatchObject({ name: "Paper Light", dark: false });
});

function themeCssBlock(id) {
  const css = readFileSync("public/style-theme.css", "utf8");
  const match = css.match(new RegExp(`:root\\[data-theme="${id}"\\] \\{([\\s\\S]*?)\\n\\}`));
  expect(match).not.toBeNull();
  return match[1];
}

it.each([
  [
    "ink-dark",
    "dark",
    [
      "--bg-solid: #111720;",
      "--text-primary: #eeeeef;",
      "--text-secondary: #96989c;",
      "--accent: #91b6ee;",
      "--border: #ffffff18;",
    ],
  ],
  [
    "paper-light",
    "light",
    [
      "--bg-solid: #ffffff;",
      "--text-primary: #1b1b1e;",
      "--text-secondary: #69696b;",
      "--accent: #1f62d0;",
      "--border: #00000017;",
    ],
  ],
])("defines the Herdr v0.1.21 %s palette tokens", (id, scheme, tokens) => {
  const block = themeCssBlock(id);
  expect(block).toContain(`color-scheme: ${scheme};`);
  for (const token of tokens) expect(block).toContain(token);
});

it("uses the Gruvbox green for light-theme success indicators", () => {
  expect(themeCssBlock("gruvbox-light")).toContain("--success: #427b58;");
});

it("includes paper-light in every light-theme component selector group", () => {
  for (const file of [
    "public/style.css",
    "public/ui/rpiv-todo-mirror-v3.css",
    "public/ui/subagent-async-mirror.css",
  ]) {
    const css = readFileSync(file, "utf8");
    let checked = 0;
    for (const segment of css.split("}")) {
      const brace = segment.indexOf("{");
      if (brace === -1) continue;
      const prelude = segment.slice(0, brace);
      if (!prelude.includes(':root[data-theme="gruvbox-light"]')) continue;
      expect(prelude, file).toContain(':root[data-theme="paper-light"]');
      checked += 1;
    }
    expect(checked, file).toBeGreaterThan(0);
  }
});

describe("withViewTransition", () => {
  it("calls apply synchronously when document.startViewTransition is unavailable", () => {
    const apply = vi.fn();
    withViewTransition(apply, { x: 1, y: 2 });
    expect(apply).toHaveBeenCalledTimes(1);
    // No CSS origin properties are written in the fallback path.
    expect(document.documentElement.style.getPropertyValue("--theme-transition-x")).toBe("");
  });

  it("calls apply synchronously when reduced motion is requested", () => {
    const startViewTransition = vi.fn();
    vi.stubGlobal("document", {
      ...document,
      documentElement: document.documentElement,
      startViewTransition,
    });
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    const apply = vi.fn();
    withViewTransition(apply, { x: 5, y: 7 });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(startViewTransition).not.toHaveBeenCalled();
  });

  it("sets CSS origin custom properties and routes through startViewTransition when available", () => {
    let captured;
    const startViewTransition = vi.fn((cb) => {
      captured = cb;
      return { finished: Promise.resolve() };
    });
    vi.stubGlobal("document", {
      ...document,
      documentElement: document.documentElement,
      startViewTransition,
    });
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: false, media: "", addEventListener: vi.fn() })),
    );
    const apply = vi.fn();
    withViewTransition(apply, { x: 42, y: 24 });
    expect(document.documentElement.style.getPropertyValue("--theme-transition-x")).toBe("42px");
    expect(document.documentElement.style.getPropertyValue("--theme-transition-y")).toBe("24px");
    expect(startViewTransition).toHaveBeenCalledTimes(1);
    // The wrapped callback is invoked by the browser; call it to prove the
    // caller's apply runs inside the transition.
    expect(apply).not.toHaveBeenCalled();
    captured();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("uses a documented center fallback when no origin is supplied", () => {
    let captured;
    const startViewTransition = vi.fn((cb) => {
      captured = cb;
      return { finished: Promise.resolve() };
    });
    vi.stubGlobal("document", {
      ...document,
      documentElement: document.documentElement,
      startViewTransition,
    });
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: false, media: "", addEventListener: vi.fn() })),
    );
    withViewTransition(() => {});
    expect(document.documentElement.style.getPropertyValue("--theme-transition-x")).toBe("50%");
    expect(document.documentElement.style.getPropertyValue("--theme-transition-y")).toBe("50%");
    captured?.();
  });
});
