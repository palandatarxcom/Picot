// @vitest-environment jsdom
// ABOUTME: Verifies the Appearance theme swatches render as separate dark/light rows
// ABOUTME: with accessible names while keeping the responsive grid layout contract.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderThemeGrid } from "./theme-grid.js";

beforeEach(() => {
  document.body.innerHTML = '<div id="theme-grid"></div>';
});

describe("renderThemeGrid", () => {
  it("renders five dark themes and five light themes in separate groups", () => {
    const grid = document.getElementById("theme-grid");
    renderThemeGrid(grid, { current: "night", onSelect: () => {} });
    const groups = [...grid.querySelectorAll(".theme-group")];
    expect(groups.map((group) => group.dataset.themeGroup)).toEqual(["dark", "light"]);
    expect(
      groups.map((group) =>
        [...group.querySelectorAll(".theme-swatch")].map((btn) => btn.getAttribute("aria-label")),
      ),
    ).toEqual([
      ["Dusk", "Dawn", "Midnight", "Gruvbox Dark", "Ink Dark"],
      ["Clean", "Terracotta", "Gruvbox Light", "Sage", "Paper Light"],
    ]);
  });

  it("shows each theme's English name under its swatch colors without i18n", () => {
    const grid = document.getElementById("theme-grid");
    renderThemeGrid(grid, { current: "ink-dark", onSelect: () => {} });
    const swatches = [...grid.querySelectorAll(".theme-swatch")];
    expect(swatches).toHaveLength(10);
    expect(swatches.map((btn) => btn.querySelector(".theme-name")?.textContent)).toEqual([
      "Dusk",
      "Dawn",
      "Midnight",
      "Gruvbox Dark",
      "Ink Dark",
      "Clean",
      "Terracotta",
      "Gruvbox Light",
      "Sage",
      "Paper Light",
    ]);
    for (const btn of swatches) {
      const name = btn.querySelector(".theme-name");
      expect(name).not.toBeNull();
      expect(name.getAttribute("aria-hidden")).not.toBe("true");
      expect(name.textContent).toBe(btn.getAttribute("aria-label"));
      expect(btn.querySelector(".swatch-colors")?.nextElementSibling).toBe(name);
    }
    expect(grid.querySelector(".theme-swatch.active").getAttribute("aria-label")).toBe("Ink Dark");
  });

  it("forwards the selected theme id, button and click event", () => {
    const grid = document.getElementById("theme-grid");
    const onSelect = vi.fn();
    renderThemeGrid(grid, { current: "night", onSelect });
    const btn = grid.querySelector('[aria-label="Paper Light"]');
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onSelect).toHaveBeenCalledWith("paper-light", btn, expect.any(MouseEvent));
  });
});

describe("theme grid layout CSS", () => {
  const css = readFileSync("public/style.css", "utf8");

  it("stacks dark and light groups with a responsive five-column group grid", () => {
    expect(css).toMatch(/\.theme-grid\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/);
    expect(css).toMatch(
      /\.theme-group\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(86px,\s*1fr\)\);/,
    );
  });

  it("does not collapse the theme grid to a single column at narrow widths", () => {
    expect(css).not.toMatch(
      /\.theme-grid\s*\{[^}]*grid-template-columns:\s*(?:minmax\(0,\s*1fr\)|1fr);/,
    );
  });

  it("stacks each swatch's colors above its name with a smaller text token", () => {
    expect(css).toMatch(/\.theme-swatch\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/);
    expect(css).toMatch(/\.theme-name\s*\{[^}]*font-size:\s*var\(--font-size-sm\);/);
  });
});
