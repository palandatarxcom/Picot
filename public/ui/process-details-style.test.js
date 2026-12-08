// ABOUTME: Guards two independent rails: the process rail's grey timeline dots
// ABOUTME: and the thinking summary's own green/accent paragraph spine.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";

const stylesheet = readFileSync(resolve("public/ui/process-details.css"), "utf8");
const globalStylesheet = readFileSync(resolve("public/style.css"), "utf8");

function ruleBody(selector, source = stylesheet) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The formatter wraps long selectors across lines, so match any whitespace.
  const pattern = escaped.replaceAll(/\s+/g, "\\s+");
  const match = source.match(new RegExp(`${pattern}\\s*\\{([^}]*)\\}`));
  return (match?.[1] ?? "").replaceAll(/\/\*[\s\S]*?\*\//g, "");
}

/** Every rule body whose selector targets the process rail. */
function processRailRules() {
  return [...stylesheet.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter(([, selector]) => selector.includes(".process-details-body"))
    .map(([, , declarations]) => declarations.replaceAll(/\/\*[\s\S]*?\*\//g, ""));
}

/** Every rule selector targeting the process rail. */
function processRailSelectors() {
  return [...stylesheet.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .map(([, selector]) => selector.trim())
    .filter((selector) => selector.includes(".process-details-body"));
}

describe("process rail timeline", () => {
  test("the body is a 20px gutter with its own spine", () => {
    const body = ruleBody(".process-details-body");
    expect(body).toContain("display: none");
    expect(body).toContain("position: relative");
    expect(body).toContain("margin-top: var(--space-1)");
    // --space-5 is the 20px gutter the row dot hangs back into.
    expect(body).toContain("padding-left: var(--space-5)");

    const spine = ruleBody(".process-details-body::before");
    expect(spine).toContain("position: absolute");
    expect(spine).toContain("left: 6px");
    expect(spine).toContain("top: var(--space-2)");
    expect(spine).toContain("bottom: var(--space-2)");
    expect(spine).toContain("width: 2px");
    expect(spine).toContain("background: var(--border)");

    const expanded = ruleBody(".process-details-group.expanded .process-details-body");
    expect(expanded).toContain("display: flex");
    expect(expanded).toContain("gap: var(--space-1)");
  });

  test("rows lift their clip so the dot reaches the gutter", () => {
    const rows = ruleBody(".process-details-body > *");
    expect(rows).toContain("position: relative");
    expect(rows).toContain("overflow: visible");
  });

  test("rail rows keep the hover fill but round it like the card", () => {
    // Un-clipped rows no longer get their fill cut by the card's rounded
    // corners, so the fill carries the card's radius itself: full radius where
    // the row is the whole card, top corners only where it is the card's top
    // band. The fill colour comes from the global hover rules.
    expect(ruleBody(".process-details-body .thinking-toggle:hover")).toContain(
      "border-radius: var(--radius);",
    );
    expect(ruleBody(".process-details-body .thinking-toggle.expanded:hover")).toContain(
      "border-radius: var(--radius) var(--radius) 0 0",
    );
    // A tool card's header has no state class of its own, so the collapsed case
    // is the default: the header is the whole card and takes the full radius.
    expect(ruleBody(".process-details-body .tool-card-header:hover")).toContain(
      "border-radius: var(--radius);",
    );
    // Expanded, the body pushes the header back to the card's top band; :has()
    // reads that from the body's own class.
    expect(
      ruleBody(
        ".process-details-body .tool-card:has(.tool-card-body.expanded) .tool-card-header:hover",
      ),
    ).toContain("border-radius: var(--radius) var(--radius) 0 0");

    // Flat (non-rail) rendering still clips, so the global fills stay.
    expect(ruleBody(".thinking-toggle:hover", globalStylesheet)).toContain(
      "background: var(--bg-glass-hover)",
    );
    expect(ruleBody(".tool-card-header:hover", globalStylesheet)).toContain(
      "background: var(--bg-glass-hover)",
    );
  });

  test("every tool and thinking step's dot is one plain grey marker on the spine", () => {
    const dot = ruleBody(
      ".process-details-body > .thinking-block::before, .process-details-body > .tool-card::before",
    );
    expect(dot).toContain('content: ""');
    expect(dot).not.toContain("✓");
    // 20px gutter, 8px dot, spine centre 7px in → the dot's left edge is -17px.
    expect(dot).toContain("left: -17px");
    expect(dot).toContain("top: var(--space-1)");
    expect(dot).toContain("width: 8px");
    expect(dot).toContain("height: 8px");
    expect(dot).toContain("border-radius: var(--radius-pill)");
    expect(dot).toContain("background: var(--border)");
    // Status lives in the row's own text, never in the dot.
    expect(dot).not.toContain("var(--success)");
  });

  test("model text demoted onto the rail keeps the spine but gets no dot", () => {
    const dotSelectors = processRailSelectors().filter(
      (selector) =>
        selector.includes("::before") && !selector.endsWith(".process-details-body::before"),
    );
    for (const selector of dotSelectors) {
      expect(selector).not.toContain("> *");
      expect(selector).not.toContain(".message");
    }
  });

  test("the rail carries no state styling", () => {
    for (const declarations of processRailRules()) {
      expect(declarations).not.toContain("accent");
      expect(declarations).not.toContain("box-shadow");
      expect(declarations).not.toContain("animation");
    }
  });
});

describe("thinking summary paragraph rail", () => {
  test("the rail body is a 24px gutter with its spine pushed clear of the dot", () => {
    const rail = ruleBody(".thinking-content.thinking-rail");
    expect(rail).toContain("position: relative");
    // --space-6 is the 24px gutter the dot hangs back into.
    expect(rail).toContain("padding-left: var(--space-6)");

    const spine = ruleBody(".thinking-content.thinking-rail::before");
    expect(spine).toContain("position: absolute");
    // Spine centre 10px in, matching the 12px dot's centre.
    expect(spine).toContain("left: 9px");
    expect(spine).toContain("top: var(--space-2)");
    expect(spine).toContain("bottom: var(--space-2)");
    expect(spine).toContain("width: 2px");
    expect(spine).toContain("background: var(--border)");
  });

  test("each paragraph is a step with breathing room", () => {
    const step = ruleBody(".thinking-rail-step");
    expect(step).toContain("position: relative");
    expect(step).toContain("margin-bottom: var(--space-2)");
    expect(ruleBody(".thinking-rail-step:last-child")).toContain("margin-bottom: 0");
  });

  test("each step leads with a secondary-weight title", () => {
    const title = ruleBody(".thinking-rail-step-title");
    expect(title).toContain("font-size: var(--font-size-sm)");
    expect(title).toContain("font-weight: 600");
    expect(title).toContain("color: var(--text-secondary)");
    expect(title).toContain("margin-bottom: var(--space-0-5)");
  });

  test("a finished step's dot is a green ✓ centred on the title's first line", () => {
    const dot = ruleBody(".thinking-rail-step::before");
    expect(dot).toContain("position: absolute");
    // 24px gutter, 12px dot, spine centre 10px in → the dot's left edge is
    // -20px, so the pullback is --space-5, not the --space-6 gutter.
    expect(dot).toContain("left: calc(var(--space-5) * -1)");
    expect(dot).toContain("top: 4px");
    expect(dot).toContain("width: 12px");
    expect(dot).toContain("height: 12px");
    // The running dot's 2px ring must not grow the dot off the spine.
    expect(dot).toContain("box-sizing: border-box");
    expect(dot).toContain("border-radius: var(--radius-pill)");
    expect(dot).toContain('content: "✓"');
    expect(dot).toContain("background: var(--success)");
    // design-token-ignore: ✓ glyph inside a 12px dot cannot fit --font-size-sm
    expect(dot).toContain("font-size: 8px");
  });

  test("only a still-arriving trace's newest paragraph reads as running", () => {
    const active = ruleBody(
      ".thinking-block.streaming-thinking:not([data-thinking-done]) .thinking-rail-step:last-child::before",
    );
    expect(active).toContain("background: transparent");
    expect(active).toContain("border: 2px solid var(--accent-text)");
    expect(active).toContain("box-shadow: 0 0 8px 1px var(--accent-glow)");
    expect(active).toContain("animation: rail-dot-pulse");
  });

  test("the pulse respects reduced motion", () => {
    expect(stylesheet).toContain("@media (prefers-reduced-motion: reduce)");
    expect(stylesheet).toContain("animation: none;");
  });
});
