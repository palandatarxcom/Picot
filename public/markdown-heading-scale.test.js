// ABOUTME: Verifies Markdown file-preview headings scale relative to the preview body font size.
// ABOUTME: The preview body follows the Appearance preview font size, so fixed px headings would invert the hierarchy at larger sizes.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const stylePath = join(process.cwd(), "public/style.css");

describe("Markdown preview heading scale", () => {
  test("sizes h1-h3 in em inside the file-preview scope only", async () => {
    const css = await readFile(stylePath, "utf8");

    expect(css).toMatch(/\.file-markdown-preview h1\s*\{[^}]*font-size:\s*1\.6em;/);
    expect(css).toMatch(/\.file-markdown-preview h2\s*\{[^}]*font-size:\s*1\.3em;/);
    expect(css).toMatch(/\.file-markdown-preview h3\s*\{[^}]*font-size:\s*1\.1em;/);
    expect(css).not.toMatch(
      /\.message\.assistant \.message-content h[123][^{]*\{[^}]*font-size:\s*[\d.]+em/,
    );
  });
  test("table and code text scale with the preview body instead of pinning px", async () => {
    const css = await readFile(stylePath, "utf8");

    // 14px table body, 12px head, 12px code at the normal 14px preview size:
    // the em forms render identically there but follow the font size setting.
    expect(css).toMatch(/\.file-markdown-preview \{[^}]*--md-pre-size: 0\.857em;/);
    expect(css).toMatch(/\.file-markdown-preview table \{[^}]*font-size: 1em;/);
    expect(css).toMatch(/\.file-markdown-preview th \{[^}]*font-size: 0\.857em;/);
    expect(css).toMatch(
      /\.file-markdown-preview pre \{[^}]*font-size: var\(--md-pre-size, 0\.857em\);/,
    );

    // Chat keeps the absolute sizes it had; only the preview scales.
    const chatTable = css.match(/\.message\.assistant \.message-content table \{([^}]*)\}/)?.[1];
    const chatHead = css.match(/\.message\.assistant \.message-content th \{([^}]*)\}/)?.[1];
    expect(chatTable).toContain("font-size: var(--font-size-md);");
    expect(chatHead).toContain("font-size: var(--font-size-sm);");
  });
});
