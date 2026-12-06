// ABOUTME: Tests for the in-conversation find bar: shortcut gating, match
// ABOUTME: counting on a fixture transcript, wrap-around navigation, and
// ABOUTME: highlight cleanup on close (CSS Custom Highlight API stubbed).
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ChatFind, CURRENT_HIGHLIGHT, MATCH_HIGHLIGHT } from "./chat-find.js";

// The bar asserts labels through i18n keys, so stub t() to return the key.
vi.mock("../i18n.js", () => ({ t: (key) => key }));

const registry = new Map();

class FakeHighlight {
  constructor(...ranges) {
    this.ranges = ranges;
  }
  get size() {
    return this.ranges.length;
  }
}

const FIXTURE = `
  <div class="main">
    <div class="messages" id="messages" tabindex="0">
      <p>Hello world</p>
      <p>say hello again</p>
      <p>nothing here</p>
    </div>
  </div>`;

function stubHighlightApi({ supported = true } = {}) {
  vi.stubGlobal("Highlight", supported ? FakeHighlight : undefined);
  vi.stubGlobal("CSS", supported ? { highlights: registry } : {});
}

function mount({ supported = true } = {}) {
  document.body.innerHTML = FIXTURE;
  stubHighlightApi({ supported });
  const chatFind = new ChatFind({
    host: document.querySelector(".main"),
    scope: document.getElementById("messages"),
  });
  chatFind.mount();
  return chatFind;
}

function pressCmdF(target = document.body) {
  const event = new KeyboardEvent("keydown", {
    key: "f",
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

function pressInputKey(chatFind, keyName, init = {}) {
  const event = new KeyboardEvent("keydown", {
    key: keyName,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  chatFind.input.dispatchEvent(event);
  return event;
}

function type(chatFind, value) {
  chatFind.input.value = value;
  chatFind.input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  registry.clear();
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

test("Cmd+F stays inert when the engine has no CSS Custom Highlight API", () => {
  const chatFind = mount({ supported: false });
  const event = pressCmdF();
  expect(event.defaultPrevented).toBe(false);
  expect(chatFind.isOpen()).toBe(false);
});

test("Cmd+F opens the bar and focuses the query input", () => {
  const chatFind = mount();
  const event = pressCmdF();
  expect(event.defaultPrevented).toBe(true);
  expect(chatFind.isOpen()).toBe(true);
  expect(document.activeElement).toBe(chatFind.input);
});

test("Cmd+F is not intercepted while typing in an input", () => {
  const chatFind = mount();
  const composer = document.createElement("textarea");
  document.body.appendChild(composer);
  composer.focus();
  const event = pressCmdF(composer);
  expect(event.defaultPrevented).toBe(false);
  expect(chatFind.isOpen()).toBe(false);
});

test("Cmd+F is not intercepted while focus is inside the terminal panel", () => {
  const chatFind = mount();
  const terminal = document.createElement("div");
  terminal.className = "terminal-panel";
  terminal.innerHTML = '<span id="terminal-focus" tabindex="-1"></span>';
  document.body.appendChild(terminal);
  document.getElementById("terminal-focus").focus();
  const event = pressCmdF();
  expect(event.defaultPrevented).toBe(false);
  expect(chatFind.isOpen()).toBe(false);
});

test("counts case-insensitive matches over the rendered transcript", () => {
  const chatFind = mount();
  chatFind.open();
  type(chatFind, "HELLO");
  expect(chatFind.count.textContent).toBe("1/2");
  expect(registry.get(MATCH_HIGHLIGHT).size).toBe(2);
  expect(registry.get(CURRENT_HIGHLIGHT).size).toBe(1);
});

test("reports no results for a query with no match", () => {
  const chatFind = mount();
  chatFind.open();
  type(chatFind, "zzz");
  expect(chatFind.count.textContent).toBe("chatFind.noResults");
  expect(registry.get(MATCH_HIGHLIGHT).size).toBe(0);
  expect(registry.has(CURRENT_HIGHLIGHT)).toBe(false);
});

test("Enter and Shift+Enter step through matches and wrap around", () => {
  const chatFind = mount();
  chatFind.open();
  type(chatFind, "hello");
  pressInputKey(chatFind, "Enter");
  expect(chatFind.count.textContent).toBe("2/2");
  pressInputKey(chatFind, "Enter");
  expect(chatFind.count.textContent).toBe("1/2");
  pressInputKey(chatFind, "Enter", { shiftKey: true });
  expect(chatFind.count.textContent).toBe("2/2");
  expect(registry.get(CURRENT_HIGHLIGHT).size).toBe(1);
});

test("Escape closes, clears every highlight, and restores the previous focus", () => {
  const chatFind = mount();
  const transcript = document.getElementById("messages");
  transcript.focus();
  pressCmdF(transcript);
  type(chatFind, "hello");
  pressInputKey(chatFind, "Escape");
  expect(chatFind.isOpen()).toBe(false);
  expect(registry.has(MATCH_HIGHLIGHT)).toBe(false);
  expect(registry.has(CURRENT_HIGHLIGHT)).toBe(false);
  expect(document.activeElement).toBe(transcript);
});

test("searching never mutates the transcript DOM", () => {
  const chatFind = mount();
  const transcript = document.getElementById("messages");
  const before = transcript.innerHTML;
  chatFind.open();
  type(chatFind, "hello");
  expect(transcript.innerHTML).toBe(before);
});

test("a second Cmd+F keeps focus in the bar instead of reopening it", () => {
  const chatFind = mount();
  pressCmdF();
  type(chatFind, "hello");
  const event = pressCmdF(chatFind.input);
  expect(event.defaultPrevented).toBe(true);
  expect(chatFind.isOpen()).toBe(true);
  expect(document.activeElement).toBe(chatFind.input);
  expect(chatFind.count.textContent).toBe("1/2");
});
