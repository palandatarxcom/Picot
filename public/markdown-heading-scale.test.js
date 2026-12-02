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
});
