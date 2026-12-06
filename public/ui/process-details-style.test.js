// ABOUTME: Guards the rail timeline's dot semantics — one green dot for the
// ABOUTME: live step only, no static dot on finished or history steps.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";

const stylesheet = readFileSync(resolve("public/ui/process-details.css"), "utf8");

function ruleBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = stylesheet.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? "";
}

describe("rail timeline dots", () => {
  test("only the live turn's newest step draws a dot", () => {
    // No base dot: a finished turn and a history rail carry none.
    expect(ruleBody(".process-details-body > *")).toBe("");
    expect(ruleBody(".process-details-body > *::before")).toBe("");

    const live = ruleBody(".process-details-body.rail-live > :last-child::before");
    expect(live).toContain("background: var(--success)");
    expect(live).not.toContain("--accent-text");
    expect(live).toContain("animation: rail-dot-pulse");
  });

  test("the spine stays, and the pulse respects reduced motion", () => {
    expect(ruleBody(".process-details-body")).toContain("border-left: 1px solid var(--border)");
    expect(stylesheet).toContain(
      ".process-details-body.rail-live > :last-child::before {\n    animation: none;",
    );
  });
});
