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
    // preview rules must fall back to today's value. Two exceptions read only
    // attribute-scoped rules where every theme defines the variable:
    // `--md-font-family` (outer face) and `--md-list-style-type` (whitey ul).
    const consumers = [...codeOnly.matchAll(/var\((--md-[a-z0-9-]+)([,)])/g)];
    expect(consumers.length).toBeGreaterThan(15);
    for (const [, name, next] of consumers) {
      if (name === "--md-font-family" || name === "--md-list-style-type") continue;
      expect(next, `${name} needs a fallback value`).toBe(",");
    }
  });

  test("heading scales are em multiples so the Markdown font size keeps scaling", () => {
    for (const id of ["github", "obsidian", "serif", "notion", "han", "whitey", "turing"]) {
      const block = themeBlock(id);
      for (const level of ["h1", "h2", "h3"]) {
        const value = block?.match(new RegExp(`--md-${level}:\\s*([^;]+);`))?.[1] ?? "";
        expect(value, `${id} ${level}`).toMatch(/^[\d.]+em$/);
      }
    }
  });

  test("the han / whitey / turing blocks keep their signature decorations", () => {
    // han: a double rule under the h1 is the whole point of the block.
    expect(themeBlock("han")).toContain("--md-h1-rule: 3px double var(--border);");
    // whitey: the centred stub exists only when the content hook is set; the
    // consumer must keep `none` so no other theme grows a phantom box.
    expect(themeBlock("whitey")).toContain('--md-h2-after-content: "";');
    expect(themeBlock("whitey")).toContain("--md-h2-after-rule: 1px solid var(--border);");
    expect(codeOnly).toContain("content: var(--md-h2-after-content, none);");
    expect(codeOnly).toContain("content: var(--md-h2-counter, none);");
    // turing: the printed numbers and the counters that feed them live apart.
    expect(themeBlock("turing")).toContain('--md-h2-counter: counter(h2) ". ";');
    expect(themeBlock("turing")).toContain('--md-h3-counter: counter(h2) "." counter(h3) ". ";');
    expect(themeSection).toContain("counter-increment: h2;");
    expect(themeSection).toContain("counter-increment: h3;");
  });

  test("nested ul markers keep the UA progression outside whitey", async () => {
    const css = await readFile(join(process.cwd(), "public/style.css"), "utf8");
    // A forced list-style-type on every ul flattens the UA's
    // disc/circle/square nesting: the only rule allowed to set it is the
    // whitey-scoped one. The default must keep the UA disc/circle/square
    // progression and ol's decimal.
    const listRules = [
      ...css.matchAll(/([^{}]+)\{[^}]*list-style-type:\s*var\(--md-list-style-type\)/g),
    ].map((m) => m[1]);
    expect(listRules).toHaveLength(1);
    expect(listRules[0]).toContain('data-markdown-theme="whitey"');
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
