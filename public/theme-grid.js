// ABOUTME: Renders Settings → Appearance theme swatches grouped into dark and light rows.
// ABOUTME: Shares accessible theme selection between the landing and workspace settings.

import { themes } from "./themes.js";

export function renderThemeGrid(grid, { current, onSelect }) {
  grid.replaceChildren();
  for (const dark of [true, false]) {
    const group = document.createElement("div");
    group.className = "theme-group";
    group.dataset.themeGroup = dark ? "dark" : "light";
    for (const [id, theme] of Object.entries(themes)) {
      if (theme.dark !== dark) continue;
      const btn = document.createElement("button");
      btn.className = `theme-swatch${current === id ? " active" : ""}`;
      btn.setAttribute("aria-label", theme.name || id);
      const colors = document.createElement("span");
      colors.className = "swatch-colors";
      colors.setAttribute("aria-hidden", "true");
      for (const color of theme.colors || []) {
        const dot = document.createElement("span");
        dot.className = "swatch-dot";
        dot.style.background = color;
        colors.appendChild(dot);
      }
      btn.appendChild(colors);
      const name = document.createElement("span");
      name.className = "theme-name";
      name.textContent = theme.name || id;
      btn.appendChild(name);
      btn.addEventListener("click", (event) => onSelect(id, btn, event));
      group.appendChild(btn);
    }
    grid.appendChild(group);
  }
}
