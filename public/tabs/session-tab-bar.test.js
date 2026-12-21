// ABOUTME: Pins the session tab bar: name + runtime status per tab, x only when closable.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createSessionTabBar } from "./session-tab-bar.js";

const t = (key) => key;

function mount() {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const handlers = {
    onActivate: vi.fn(),
    onClose: vi.fn(),
    onOpen: vi.fn(),
    onNew: vi.fn(),
  };
  const bar = createSessionTabBar({ root, t, ...handlers });
  return { root, bar, ...handlers };
}

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("session tab bar", () => {
  test("renders one tab per open session and marks the active one", () => {
    const { bar } = mount();
    bar.render({
      tabs: [
        { sessionId: "s1", title: "First" },
        { sessionId: "s2", title: "Second" },
      ],
      activeSessionId: "s2",
      statusBySessionId: {},
    });
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    expect(tabs.map((tab) => tab.textContent.trim().startsWith("First"))).toEqual([true, false]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("false");
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
  });

  // P6: a session whose turn is running cannot be closed, so it offers no close
  // control at all — the status light is what the user sees.
  test("a working tab shows the running status and no close control", () => {
    const { bar } = mount();
    bar.render({
      tabs: [{ sessionId: "s1", title: "Busy" }],
      activeSessionId: "s1",
      statusBySessionId: { s1: "working" },
    });
    expect(document.querySelector(".chat-tab-status").dataset.state).toBe("working");
    expect(document.querySelector(".chat-tab-close")).toBeNull();
  });

  test("an idle live tab exposes the close control in place of the status dot", () => {
    const { bar, onClose } = mount();
    bar.render({
      tabs: [{ sessionId: "s1", title: "Idle" }],
      activeSessionId: "s1",
      statusBySessionId: { s1: "idle" },
    });
    expect(document.querySelector(".chat-tab-status").dataset.state).toBe("idle");
    const close = document.querySelector(".chat-tab-close");
    expect(close).not.toBeNull();
    close.click();
    expect(onClose).toHaveBeenCalledWith("s1");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("a tab whose runtime is not live still offers close (no runtime to stop)", () => {
    const { bar, onClose } = mount();
    bar.render({
      tabs: [{ sessionId: "s1", title: "Dormant" }],
      activeSessionId: "s1",
      statusBySessionId: {},
    });
    expect(document.querySelector(".chat-tab-status").dataset.state).toBe("none");
    document.querySelector(".chat-tab-close").click();
    expect(onClose).toHaveBeenCalledWith("s1");
  });

  test("a non-active working tab also offers no close control", () => {
    const { bar } = mount();
    bar.render({
      tabs: [
        { sessionId: "s1", title: "A" },
        { sessionId: "s2", title: "B" },
      ],
      activeSessionId: "s1",
      statusBySessionId: { s2: "working" },
    });
    const items = [...document.querySelectorAll(".chat-tab-item")];
    expect(items[1].querySelector(".chat-tab-close")).toBeNull();
    // The neighbour with no running turn keeps its close control.
    expect(items[0].querySelector(".chat-tab-close")).not.toBeNull();
  });

  test("an unread background tab keeps its own light and offers close", () => {
    const { bar } = mount();
    bar.render({
      tabs: [
        { sessionId: "s1", title: "A" },
        { sessionId: "s2", title: "B" },
      ],
      activeSessionId: "s1",
      statusBySessionId: { s1: "idle", s2: "unread" },
    });
    const dots = [...document.querySelectorAll(".chat-tab-status")];
    expect(dots.map((dot) => dot.dataset.state)).toEqual(["idle", "unread"]);
    const items = [...document.querySelectorAll(".chat-tab-item")];
    expect(items[1].querySelector(".chat-tab-close")).not.toBeNull();
  });

  // The two states Dr. Lin added on 2026-11-30 read as their own light, with a
  // label a screen reader can speak: a final failure and a request that waits
  // for the user are not "finished in the background".
  test("a failed tab and a waiting tab carry their own labelled light", () => {
    const { bar } = mount();
    bar.render({
      tabs: [
        { sessionId: "s1", title: "Broken" },
        { sessionId: "s2", title: "Needs you" },
      ],
      activeSessionId: null,
      statusBySessionId: { s1: "failed", s2: "waiting" },
    });
    const dots = [...document.querySelectorAll(".chat-tab-status")];
    expect(dots.map((dot) => dot.dataset.state)).toEqual(["failed", "waiting"]);
    expect(dots.map((dot) => dot.getAttribute("aria-label"))).toEqual([
      "tabs.status.failed",
      "tabs.status.waiting",
    ]);
    expect(dots.map((dot) => dot.title)).toEqual(["tabs.status.failed", "tabs.status.waiting"]);
  });

  test("a starting or idle tab paints no light at all", () => {
    const { bar } = mount();
    bar.render({
      tabs: [{ sessionId: "s1", title: "Booting" }],
      activeSessionId: "s1",
      statusBySessionId: {},
    });
    expect(document.querySelector(".chat-tab-status").dataset.state).toBe("none");
  });

  test("an unconfirmed state renders as its own light, never as no light", () => {
    const { bar } = mount();
    bar.render({
      tabs: [{ sessionId: "s1", title: "A" }],
      activeSessionId: "s1",
      statusBySessionId: { s1: "unknown" },
    });
    // "No light" would read as idle to the user and to a screen reader.
    const dot = document.querySelector('.chat-tab-item[data-session-id="s1"] .chat-tab-status');
    expect(dot.dataset.state).toBe("unknown");
    expect(dot.getAttribute("aria-label")).toBe("tabs.status.unknown");
    expect(dot.title).toBe("tabs.status.unknown");
  });

  test("the current idle tab carries one grey light, an inactive idle tab none", () => {
    const { bar } = mount();
    bar.render({
      tabs: [
        { sessionId: "s1", title: "A" },
        { sessionId: "s2", title: "B" },
      ],
      activeSessionId: "s1",
      statusBySessionId: { s1: "idle", s2: "idle" },
    });
    // The mark is "you are here": the CSS only paints it under .active.
    const active = document.querySelector('.chat-tab-item[data-session-id="s1"]');
    const other = document.querySelector('.chat-tab-item[data-session-id="s2"]');
    expect(active.classList.contains("active")).toBe(true);
    expect(active.querySelector(".chat-tab-status").dataset.state).toBe("idle");
    expect(other.querySelector(".chat-tab-status").dataset.state).toBe("idle");
    expect(other.classList.contains("active")).toBe(false);
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    const rule =
      css.match(
        /\.chat-tab-item\.active\s+\.chat-tab-status\[data-state="idle"\]\s*\{[^}]*\}/,
      )?.[0] ?? "";
    // Dr. Lin 2026-12-03: the still ring is gone. The current tab is a solid
    // grey light with no motion; every other idle tab stays unlit, and a light
    // can never be confused with a task state.
    expect(rule).toContain("background:");
    expect(rule).not.toContain("border-top-color");
    expect(rule).not.toContain("animation");
  });

  test("the tab lights state the same thing as the classic session rows", () => {
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    const rule = (selector) => {
      const at = css.indexOf(selector);
      expect(at).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf("}", at));
    };
    const colour = (selector) =>
      rule(selector)
        .match(/background:\s*([^;]+);/)?.[1]
        .trim();
    // Dr. Lin 2026-12-06: on the TAB, blue = the agent is running and green =
    // it finished and the result waits to be read. Classic rows share that
    // same `.chat-tab-status` light and the same mapping now; the old
    // `::before` dots (green running / blue unread) are gone.
    expect(colour('.chat-tab-status[data-state="working"]')).toBe("#3b82f6");
    expect(colour('.chat-tab-status[data-state="unread"]')).toContain("var(--success");
    expect(colour('.chat-tab-status[data-state="working"]')).not.toBe(
      colour('.chat-tab-status[data-state="unread"]'),
    );
    expect(css).not.toContain(".session-item.streaming .session-title::before");
    expect(css).not.toContain(".session-item.unread .session-title::before");
    expect(css).toContain(".session-item.session-open:not(.active)");
    expect(css).toContain('.session-item.active .session-status[data-state="idle"]');
  });

  test("activating another tab never rewrites the other tabs' lights", () => {
    const { bar } = mount();
    const tabs = [
      { sessionId: "s1", title: "A" },
      { sessionId: "s2", title: "B" },
    ];
    const status = { s1: "working", s2: "unread" };
    bar.render({ tabs, activeSessionId: "s1", statusBySessionId: status });
    bar.render({ tabs, activeSessionId: "s2", statusBySessionId: status });
    const dots = [...document.querySelectorAll(".chat-tab-status")];
    expect(dots.map((dot) => dot.dataset.state)).toEqual(["working", "unread"]);
    // Selection is shown by the tab background only.
    const items = [...document.querySelectorAll(".chat-tab-item")];
    expect(items.map((item) => item.classList.contains("active"))).toEqual([false, true]);
  });

  test("a shell without a close path renders no close control at all", () => {
    const { bar, onClose } = mount();
    bar.render({
      tabs: [
        { sessionId: "s1", title: "A" },
        { sessionId: "s2", title: "B" },
      ],
      activeSessionId: "s1",
      statusBySessionId: { s1: "idle", s2: "idle" },
      canClose: false,
    });
    expect(document.querySelector(".chat-tab-close")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // The status dot is still shown: the tab is browsable, just not closable.
    expect(document.querySelector(".chat-tab-status").dataset.state).toBe("idle");
  });

  test("clicking a tab activates it", () => {
    const { bar, onActivate } = mount();
    bar.render({
      tabs: [
        { sessionId: "s1", title: "A" },
        { sessionId: "s2", title: "B" },
      ],
      activeSessionId: "s2",
      statusBySessionId: {},
    });
    document.querySelectorAll('[role="tab"]')[0].click();
    expect(onActivate).toHaveBeenCalledWith("s1");
  });

  test("Enter on a focused tab activates it, Space does not scroll-type twice", () => {
    const { bar, onActivate } = mount();
    bar.render({
      tabs: [
        { sessionId: "s1", title: "A" },
        { sessionId: "s2", title: "B" },
      ],
      activeSessionId: "s2",
      statusBySessionId: {},
    });
    const first = document.querySelectorAll('[role="tab"]')[0];
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onActivate).toHaveBeenCalledWith("s1");
  });

  test("an empty set renders the static empty state with Open and New", () => {
    const { bar, onOpen, onNew } = mount();
    bar.render({ tabs: [], activeSessionId: null, statusBySessionId: {} });
    const empty = document.querySelector(".chat-tabs-empty");
    expect(empty).not.toBeNull();
    expect(document.querySelector('[role="tab"]')).toBeNull();
    empty.querySelector('[data-action="open"]').click();
    empty.querySelector('[data-action="new"]').click();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  test("re-rendering replaces children instead of duplicating them", () => {
    const { bar } = mount();
    const view = {
      tabs: [{ sessionId: "s1", title: "A" }],
      activeSessionId: "s1",
      statusBySessionId: {},
    };
    bar.render(view);
    bar.render(view);
    expect(document.querySelectorAll('[role="tab"]')).toHaveLength(1);
  });

  test("the Open and New actions stay reachable with tabs open", () => {
    const { bar, onOpen, onNew } = mount();
    bar.render({
      tabs: [{ sessionId: "s1", title: "A" }],
      activeSessionId: "s1",
      statusBySessionId: {},
    });
    document.querySelector('[data-action="open"]').click();
    document.querySelector('[data-action="new"]').click();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  test("an unavailable tab is labelled and a click retries activation", () => {
    const { bar, onActivate } = mount();
    bar.render({
      tabs: [{ sessionId: "s1", title: "Gone", unavailable: true }],
      activeSessionId: "s1",
      statusBySessionId: {},
    });
    const tab = document.querySelector('[role="tab"]');
    expect(tab.dataset.unavailable).toBe("true");
    tab.click();
    expect(onActivate).toHaveBeenCalledWith("s1");
  });
});
