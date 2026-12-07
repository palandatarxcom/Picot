// ABOUTME: Tests the floating selection bar for chat answers and tool output.
// ABOUTME: Covers range gating, dismissal, copy, insert-event formatting, and caret insertion.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setMessages } from "../i18n.js";
import {
  formatSelection,
  insertSelectionAtCaret,
  setupSelectionActions,
} from "./selection-actions.js";

const MESSAGES = {
  messages: { copy: "Copy", copied: "Copied!", addToChat: "Add to chat" },
};

let container;
let handle;

function mountChat() {
  document.body.innerHTML = `
    <div id="messages">
      <div class="message assistant"><div class="message-content">Hello world</div></div>
      <div class="tool-card"><div class="tool-output"><pre><code>const a = 1;</code></pre></div></div>
      <div class="message user"><div class="message-content">my own prompt</div></div>
    </div>
    <div class="composer-draft">draft text</div>
    <textarea id="message-input"></textarea>
  `;
  return document.getElementById("messages");
}

function selectText(node, start = 0, end = node.textContent.length) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  return range;
}

// The clipboard write resolves in microtasks; no timers involved.
async function flushMicrotasks() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

const barEl = () => document.querySelector(".selection-actions");
const button = (action) => barEl().querySelector(`[data-action="${action}"]`);
const visible = () => Boolean(barEl()) && !barEl().classList.contains("hidden");

beforeEach(() => {
  setMessages(MESSAGES);
  container = mountChat();
  handle = setupSelectionActions({ container, document });
});

afterEach(() => {
  handle?.destroy();
  document.body.innerHTML = "";
  window.getSelection()?.removeAllRanges();
  vi.useRealTimers();
});

describe("visibility", () => {
  it("shows the bar for a selection inside an answer", () => {
    selectText(container.querySelector(".message-content").firstChild);
    expect(visible()).toBe(true);
    expect(button("copy").textContent).toBe("Copy");
    expect(button("add-to-chat").textContent).toBe("Add to chat");
  });

  it("shows the bar for a selection inside tool output", () => {
    selectText(container.querySelector(".tool-output code").firstChild);
    expect(visible()).toBe(true);
  });

  it("stays hidden for a selection outside the chat", () => {
    selectText(document.querySelector(".composer-draft").firstChild);
    expect(visible()).toBe(false);
  });
  it("stays hidden for a selection outside the chat", () => {
    selectText(document.querySelector(".composer-draft").firstChild);
    expect(visible()).toBe(false);
  });

  it("stays hidden for a selection in the reader's own message", () => {
    selectText(document.querySelector(".message.user .message-content").firstChild);
    expect(visible()).toBe(false);
  });

  it("hides when the selection collapses", () => {
    selectText(container.querySelector(".message-content").firstChild);
    expect(visible()).toBe(true);
    window.getSelection().removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    expect(visible()).toBe(false);
  });

  it("hides on Escape", () => {
    selectText(container.querySelector(".message-content").firstChild);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(visible()).toBe(false);
  });

  it("hides when clicking outside the bar", () => {
    selectText(container.querySelector(".message-content").firstChild);
    container
      .querySelector(".message-content")
      .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(visible()).toBe(false);
  });

  it("keeps the bar open when it is pressed", () => {
    selectText(container.querySelector(".message-content").firstChild);
    const pressed = button("copy").dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
    );
    expect(pressed).toBe(false); // default prevented: the selection survives
    expect(visible()).toBe(true);
  });

  it("places the bar above the selection, flipping below near the top edge", () => {
    const message = container.querySelector(".message-content").firstChild;
    let range = selectText(message);
    range.getBoundingClientRect = () => ({ top: 200, bottom: 220, left: 40, right: 90 });
    document.dispatchEvent(new Event("selectionchange"));
    expect(barEl().style.top).toBe("192px");

    range = selectText(message);
    range.getBoundingClientRect = () => ({ top: 2, bottom: 18, left: 40, right: 90 });
    document.dispatchEvent(new Event("selectionchange"));
    expect(barEl().style.top).toBe("26px");
  });

  it("removes the bar and its listeners on destroy", () => {
    handle.destroy();
    expect(barEl()).toBeNull();
    selectText(container.querySelector(".message-content").firstChild);
    expect(barEl()).toBeNull();
  });
});

describe("copy", () => {
  it("writes the selected text to the clipboard with feedback", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    selectText(container.querySelector(".message-content").firstChild);
    button("copy").click();
    await flushMicrotasks();
    expect(writeText).toHaveBeenCalledWith("Hello world");
    expect(button("copy").textContent).toBe("Copied!");
  });
});

describe("add to chat", () => {
  it("dispatches a quoted selection-insert then closes", () => {
    vi.useFakeTimers();
    const onInsert = vi.fn();
    document.addEventListener("selection-insert", onInsert);
    selectText(container.querySelector(".message-content").firstChild);
    // jsdom defers its own selectionchange to a timer; flush it before the click
    // so the 600ms close timer below is the only pending one.
    vi.advanceTimersByTime(0);
    button("add-to-chat").click();

    expect(onInsert).toHaveBeenCalledTimes(1);
    expect(onInsert.mock.calls[0][0].detail.text).toBe("> Hello world");
    expect(button("add-to-chat").classList.contains("copied")).toBe(true);

    vi.advanceTimersByTime(600);
    expect(visible()).toBe(false);
    document.removeEventListener("selection-insert", onInsert);
  });

  it("fences a selection taken from code", () => {
    const onInsert = vi.fn();
    document.addEventListener("selection-insert", onInsert);
    selectText(container.querySelector(".tool-output code").firstChild);
    button("add-to-chat").click();
    expect(onInsert.mock.calls[0][0].detail.text).toBe("```\nconst a = 1;\n```");
    document.removeEventListener("selection-insert", onInsert);
  });
});

describe("formatSelection", () => {
  it("quotes every line of plain text", () => {
    const node = document.createElement("div");
    node.className = "message assistant";
    node.innerHTML = '<div class="message-content">first\nsecond</div>';
    container.appendChild(node);
    selectText(node.querySelector(".message-content").firstChild);
    expect(formatSelection(window.getSelection(), container)).toBe("> first\n> second");
  });

  it("returns null for a whitespace-only selection", () => {
    const node = document.createElement("div");
    node.className = "message assistant";
    node.innerHTML = '<div class="message-content">   </div>';
    container.appendChild(node);
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(formatSelection(selection, container)).toBeNull();
  });
});

describe("insertSelectionAtCaret", () => {
  it("inserts at the caret and keeps the rest of the draft", () => {
    const input = document.getElementById("message-input");
    const onInput = vi.fn();
    input.addEventListener("input", onInput);
    input.value = "abcd";
    input.selectionStart = 2;
    input.selectionEnd = 2;

    expect(insertSelectionAtCaret(input, "X")).toBe(true);
    expect(input.value).toBe("abXcd");
    expect(input.selectionStart).toBe(3);
    expect(onInput).toHaveBeenCalledTimes(1);
  });

  it("replaces an active caret selection", () => {
    const input = document.getElementById("message-input");
    input.value = "abcd";
    input.selectionStart = 1;
    input.selectionEnd = 3;

    insertSelectionAtCaret(input, "> x");
    expect(input.value).toBe("a> xd");
    expect(input.selectionStart).toBe(4);
  });

  it("appends at the end when no caret is reported", () => {
    const input = document.getElementById("message-input");
    input.value = "draft";
    // jsdom clamps an assigned null to 0; browsers report null for some inputs.
    Object.defineProperty(input, "selectionStart", { value: null, configurable: true });
    Object.defineProperty(input, "selectionEnd", { value: null, configurable: true });

    insertSelectionAtCaret(input, " tail");
    expect(input.value).toBe("draft tail");
  });

  it("ignores empty insertions", () => {
    const input = document.getElementById("message-input");
    input.value = "draft";
    expect(insertSelectionAtCaret(input, "")).toBe(false);
    expect(input.value).toBe("draft");
  });
});
