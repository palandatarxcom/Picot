// ABOUTME: Pins the chat-area empty state of a project with no open tab (P5/A23).
// ABOUTME: The two buttons are the same Open/New entries the tab bar offers.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createChatEmptyState } from "./chat-empty-state.js";

const t = (key) => key;

function mount() {
  const root = document.createElement("section");
  document.body.appendChild(root);
  const handlers = { onOpen: vi.fn(), onNew: vi.fn() };
  const state = createChatEmptyState({ root, t, ...handlers });
  return { root, state, ...handlers };
}

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("chat-area empty state", () => {
  test("stays hidden until the shell says the project has no open tab", () => {
    const { root } = mount();
    expect(root.hidden).toBe(true);
    expect(root.querySelector("button")).not.toBeNull();
  });

  // The empty project is the same surface as a cold start: greeting, hero mark,
  // the fixed sentence, then the two entries (Dr. Lin 2026-11-30 / 2026-12-04).
  test("shows the landing marks, the fixed sentence and both entries", () => {
    const { root, state } = mount();
    state.setVisible(true);
    expect(root.hidden).toBe(false);
    const logo = root.querySelector("svg.pi-logo-mark");
    expect(logo).not.toBeNull();
    expect(logo.querySelectorAll("path")).toHaveLength(3);
    expect(logo.getAttribute("aria-hidden")).toBe("true");
    expect(root.querySelector(".landing-name")).toBeNull();
    expect(root.querySelector(".landing-slogan").nextElementSibling).toBe(logo);
    expect(root.querySelector("#tabs-empty-title")).toBe(root.querySelector(".landing-slogan"));
    expect(root.querySelector(".landing-slogan").textContent).toBe(
      "be proud of yourself, you're doing great",
    );
    // "Greetings" sits directly above the fixed sentence, which stays.
    const greeting = root.querySelector(".chat-empty-greeting");
    expect(greeting.textContent).toBe("Greetings");
    expect(greeting.nextElementSibling).toBe(root.querySelector(".landing-slogan"));
    const buttons = [...root.querySelectorAll("button")];
    expect(buttons.every((button) => button.classList.contains("landing-btn"))).toBe(true);
    expect(buttons.map((button) => button.textContent)).toEqual([
      "tabs.openAction",
      "tabs.newAction",
    ]);
  });

  // The sentence is fixed English like the landing slogan: a translated copy
  // would break the one line the user asked for verbatim.
  test("the sentence is literal, so a locale cannot rewrite it", () => {
    const { root, state } = mount();
    state.setVisible(true);
    expect(root.textContent).toContain("be proud of yourself, you're doing great");
    expect(root.textContent).not.toContain("tabs.empty");
  });

  // "Slightly larger than that sentence" is the point of the greeting: both
  // ends of its clamp must clear the slogan's, at every viewport width.
  test("the greeting is one step larger than the sentence below it", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    const bounds = (selector) => {
      const at = css.indexOf(`${selector} {`);
      expect(at).toBeGreaterThan(-1);
      const rule = css.slice(at, css.indexOf("}", at));
      const match = rule.match(/font-size:\s*clamp\(\s*([\d.]+)rem[^,]*,\s*[^,]*,\s*([\d.]+)rem/);
      expect(match).not.toBeNull();
      return [Number(match[1]), Number(match[2])];
    };
    expect(bounds(".chat-empty-greeting")[0]).toBeGreaterThan(bounds(".landing-slogan")[0]);
    expect(bounds(".chat-empty-greeting")[1]).toBeGreaterThan(bounds(".landing-slogan")[1]);
  });

  test("Open session opens the history dialog", () => {
    const { root, state, onOpen } = mount();
    state.setVisible(true);
    root.querySelector('[data-action="open"]').click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  test("New session starts a new session", () => {
    const { root, state, onNew } = mount();
    state.setVisible(true);
    root.querySelector('[data-action="new"]').click();
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  test("hides again once a tab becomes active, without rebuilding the buttons", () => {
    const { root, state } = mount();
    state.setVisible(true);
    const first = root.querySelector('[data-action="open"]');
    state.setVisible(false);
    state.setVisible(true);
    expect(root.hidden).toBe(false);
    expect(root.querySelector('[data-action="open"]')).toBe(first);
  });

  // jsdom cannot read style.css, and `display: flex` beats the UA `[hidden]`
  // rule: without an explicit rule the empty copy stayed on screen above an
  // open tab's history (Dr. Lin field report 2026-11-29).
  test("the slogan stays on one line and tab bar actions align right", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    expect(css).toMatch(/\.chat-empty-state\s+\.landing-slogan\s*\{[^}]*white-space:\s*nowrap/s);
    expect(css).toMatch(/\.chat-tabs-empty-actions\s*\{[^}]*margin-left:\s*auto/s);
  });

  test("the stylesheet really hides the empty state while [hidden] is set", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    expect(css).toMatch(/\.chat-empty-state\[hidden\]\s*\{\s*display:\s*none;/);
  });
});
