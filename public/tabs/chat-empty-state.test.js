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

  // The empty project is the same surface as a cold start: hero mark, landing
  // wordmark, the fixed sentence, then the two entries (Dr. Lin 2026-11-30).
  test("shows the landing marks, the fixed sentence and both entries", () => {
    const { root, state } = mount();
    state.setVisible(true);
    expect(root.hidden).toBe(false);
    const logo = root.querySelector("svg.pi-logo-mark");
    expect(logo).not.toBeNull();
    expect(logo.querySelectorAll("path")).toHaveLength(3);
    expect(logo.getAttribute("aria-hidden")).toBe("true");
    expect(root.querySelector(".landing-name").textContent).toBe("Picot");
    expect(root.querySelector(".landing-slogan").textContent).toBe(
      "be proud of yourself, you're doing great",
    );
    const buttons = [...root.querySelectorAll("button")];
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
  test("the stylesheet really hides the empty state while [hidden] is set", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    expect(css).toMatch(/\.chat-empty-state\[hidden\]\s*\{\s*display:\s*none;/);
  });
});
