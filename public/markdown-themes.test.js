// ABOUTME: Guards the Markdown preview typography themes in style.css: one
// ABOUTME: `--md-*` variable block per catalog id, Picot as the fallback look,
// ABOUTME: and no copied Typora theme text or bundled font files.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { MARKDOWN_THEME_IDS } from "./preview-themes.js";

const css = await readFile(join(process.cwd(), "public/style.css"), "utf8");
const codeOnly = css.replace(/\/\*[\s\S]*?\*\//g, "");

/** The theme section only: the code-block section right after it declares none. */
const themeSection = css
  .slice(css.indexOf("Markdown preview themes"), css.indexOf("Code Blocks — glass panel"))
  .replace(/\/\*[\s\S]*?\*\//g, "");

function themeBlock(id) {
  const match = themeSection.match(
    new RegExp(`html\\[data-markdown-theme="${id}"\\] \\.file-markdown-preview \\{([^}]*)\\}`),
  );
  return match?.[1] ?? null;
}

describe("Markdown preview theme stylesheet", () => {
  test("declares one variable block per non-default catalog id", () => {
    for (const id of MARKDOWN_THEME_IDS.filter((id) => id !== "picot")) {
      expect(themeBlock(id), `missing CSS block for ${id}`).not.toBeNull();
    }
    // Picot is the fallback look, not a block: Pin the absence so a later
    // "picot" block cannot silently drift from the fallbacks.
    expect(themeBlock("picot")).toBeNull();
    // Nothing beyond the catalog: a stray block would be unreachable UI.
    for (const [, id] of themeSection.matchAll(/html\[data-markdown-theme="([a-z]+)"\] \.file/g)) {
      expect(MARKDOWN_THEME_IDS).toContain(id);
    }
  });

  test("picot is the attribute-free default: every consumed variable has a fallback", () => {
    // The default theme clears data-markdown-theme, so each `--md-*` use in the
    // preview rules must fall back to today's value. `--md-font-family` is the
    // exception: only attribute-scoped rules read it and every theme sets it.
    const consumers = [...codeOnly.matchAll(/var\((--md-[a-z0-9-]+)([,)])/g)];
    expect(consumers.length).toBeGreaterThan(15);
    for (const [, name, next] of consumers) {
      if (name === "--md-font-family") continue;
      expect(next, `${name} needs a fallback value`).toBe(",");
    }
  });

  test("heading scales are em multiples so the Markdown font size keeps scaling", () => {
    for (const id of ["github", "obsidian", "serif", "notion"]) {
      const block = themeBlock(id);
      for (const level of ["h1", "h2", "h3"]) {
        const value = block?.match(new RegExp(`--md-${level}:\\s*([^;]+);`))?.[1] ?? "";
        expect(value, `${id} ${level}`).toMatch(/^[\d.]+em$/);
      }
    }
  });

  test("contains no known Typora theme fingerprints", () => {
    expect(themeSection.length).toBeGreaterThan(500);
    // Absence of these needles is all this proves: it cannot show that no
    // upstream text was copied, only that the usual theme fingerprints are
    // missing (no bundled font, no `#write`/`.typora-source` selectors).
    const fingerprints = [
      "#write",
      "typora",
      "typora-source",
      "cm-s-inner",
      "Vollkorn",
      "text-decoration-skip",
      "@font-face",
      "url(",
      "font-size: 16px",
    ];
    const lowered = themeSection.toLowerCase();
    for (const fingerprint of fingerprints) {
      expect(lowered).not.toContain(fingerprint.toLowerCase());
    }
    // The Apache-2.0 notice for the notion-derived values is the only allowed
    // third-party attribution, and it must stay in place.
    expect(css).toContain("Copyright (C) 2024-2025 cayxc");
    expect(css).toContain("Apache License, Version 2.0");
  });

  test("Markdown previews carry their own font size variable", () => {
    expect(codeOnly).toMatch(
      /\.file-markdown-preview \{[^}]*font-size: var\(--markdown-font-size, var\(--font-size-md\)\);/,
    );
    // The source-file preview scale no longer drives the Markdown body.
    const block = codeOnly.match(
      /\/\* Markdown preview \*\/[\s\S]*?\.file-markdown-preview \{([^}]*)\}/,
    );
    expect(block?.[1] ?? "").not.toContain("--preview-font-size");
  });
});
