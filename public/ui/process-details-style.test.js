// ABOUTME: Guards the rail timeline's geometry — one spine line, one dot per
// ABOUTME: step, and the live step's dot as the only "still running" signal.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";

const stylesheet = readFileSync(resolve("public/ui/process-details.css"), "utf8");

function ruleBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = stylesheet.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return (match?.[1] ?? "").replaceAll(/\/\*[\s\S]*?\*\//g, "");
}

describe("rail timeline spine", () => {
  test("the spine is its own line in a 20px gutter, not a border", () => {
    const body = ruleBody(".process-details-body");
    // 20px gutter; --space-5 is the 20px token.
    expect(body).toContain("padding-left: var(--space-5)");
    expect(body).toContain("position: relative");
    expect(body).not.toContain("border-left");

    const spine = ruleBody(".process-details-body::before");
    expect(spine).toContain("position: absolute");
    expect(spine).toContain("left: 6px");
    expect(spine).toContain("width: 2px");
    expect(spine).toContain("background: var(--border)");
  });

  test("rows leave the spine visible and do not clip their dot", () => {
    const row = ruleBody(".process-details-body > *");
    expect(row).toContain("overflow: visible");
    expect(row).toContain("position: relative");
    // The gutter is padding on the body, never a margin that would re-cover
    // the spine's line.
    expect(row).not.toContain("margin-left");
  });
});

describe("rail timeline dots", () => {
  test("every step draws a dot hanging on the spine", () => {
    const dot = ruleBody(".process-details-body > *::before");
    expect(dot).toContain("position: absolute");
    expect(dot).toContain("left: -20px");
    expect(dot).toContain("width: 14px");
    expect(dot).toContain("height: 14px");
    // A finished step and a history step read as done.
    expect(dot).toContain('content: "✓"');
    expect(dot).toContain("background: var(--success)");
  });

  test("only the live turn's newest step is hollow and pulsing", () => {
    const live = ruleBody(".process-details-body.rail-live > :last-child::before");
    expect(live).toContain("background: transparent");
    expect(live).toContain("border: 2px solid var(--accent-text)");
    expect(live).toContain("box-shadow: 0 0 8px 1px var(--accent-glow)");
    expect(live).toContain("animation: rail-dot-pulse");
  });

  test("the pulse respects reduced motion", () => {
    expect(stylesheet).toContain(
      ".process-details-body.rail-live > :last-child::before {\n    animation: none;",
    );
  });
});
