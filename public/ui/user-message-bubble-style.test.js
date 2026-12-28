// ABOUTME: Guards the user message card against asymmetric corner radii in
// ABOUTME: live, history, collapsible and themed renders.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";

const stylesheet = readFileSync(resolve("public/style.css"), "utf8");
const rules = [
  ...stylesheet.replaceAll(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g),
].map(([, prelude, declarations]) => ({
  selectors: prelude.split(",").map((selector) => selector.trim()),
  declarations,
}));

/** Rules targeting the user bubble element itself, including state classes. */
function userBubbleElementRules() {
  return rules.filter((rule) =>
    rule.selectors.some((selector) =>
      /\.message\.user\s+\.message-content(?:\.[\w-]+)*$/.test(selector),
    ),
  );
}

describe("user message bubble corners", () => {
  test("all four corners share the same radius", () => {
    const elementRules = userBubbleElementRules();
    const radiusRules = elementRules.filter((rule) => /border-radius\s*:/.test(rule.declarations));
    expect(radiusRules).toHaveLength(1);
    expect(radiusRules[0].selectors).toEqual([".message.user .message-content"]);
    expect(radiusRules[0].declarations).toMatch(/border-radius:\s*12px;/);

    for (const rule of elementRules) {
      expect(rule.declarations).not.toMatch(/border-(?:top|bottom)-(?:left|right)-radius/);
      for (const match of rule.declarations.matchAll(/border-radius\s*:\s*([^;]+);/g)) {
        expect(match[1].trim()).toBe("12px");
      }
    }
  });
});
