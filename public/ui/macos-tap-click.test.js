// ABOUTME: Tests the macOS WebKit reordered trackpad tap compatibility layer.
// ABOUTME: Ensures unrelated, cancelled, normal and repeated events remain safe.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installMacosTapClick } from "./macos-tap-click.js";

let input;
let button;
let handler;
let cleanup;

function pointer(target, type, timeStamp, options = {}) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: 20,
    clientY: 30,
    ...options,
  });
  Object.defineProperties(event, {
    pointerType: { value: options.pointerType ?? "mouse" },
    isPrimary: { value: true },
    timeStamp: { value: timeStamp },
  });
  target.dispatchEvent(event);
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "<textarea></textarea><button><span>Action</span></button>";
  input = document.querySelector("textarea");
  button = document.querySelector("button");
  handler = vi.fn();
  button.addEventListener("click", handler);
  input.focus();
  cleanup = installMacosTapClick({ doc: document, isMac: true, isTrusted: () => true });
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("macOS reordered tap compatibility", () => {
  it("activates the button once for the observed reordered timestamps", () => {
    pointer(button.querySelector("span"), "pointerup", 16842);
    pointer(button.querySelector("span"), "pointerdown", 16841);
    vi.runAllTimers();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("leaves normal pointer and keyboard clicks untouched", () => {
    pointer(button, "pointerdown", 100);
    pointer(button, "pointerup", 110);
    button.click();
    button.click();
    vi.runAllTimers();
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("does not duplicate a native click arriving within the wait window", () => {
    pointer(button, "pointerup", 110);
    pointer(button, "pointerdown", 100);
    vi.advanceTimersByTime(30);
    button.click();
    vi.runAllTimers();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does not infer a reordered tap from equal timestamps or different buttons", () => {
    pointer(button, "pointerup", 100);
    pointer(button, "pointerdown", 100);
    const other = document.createElement("button");
    document.body.appendChild(other);
    pointer(button, "pointerup", 210);
    pointer(other, "pointerdown", 200);
    vi.runAllTimers();
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not activate after a drag, timeout, or a subsequent press", () => {
    pointer(button, "pointerup", 110);
    pointer(button, "pointerdown", 100, { clientX: 40 });
    pointer(button, "pointerup", 210);
    vi.advanceTimersByTime(501);
    pointer(button, "pointerdown", 200);
    pointer(button, "pointerup", 310);
    pointer(button, "pointerdown", 300);
    pointer(button, "pointerdown", 320);
    vi.runAllTimers();
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not override prevented or cancelled pointer events", () => {
    button.addEventListener("pointerdown", (event) => event.preventDefault(), { once: true });
    pointer(button, "pointerup", 110);
    pointer(button, "pointerdown", 100);
    vi.runAllTimers();
    pointer(button, "pointerup", 210);
    pointer(button, "pointerdown", 200);
    pointer(button, "pointercancel", 211);
    vi.runAllTimers();
    expect(handler).not.toHaveBeenCalled();
  });

  it("ignores touch, modified and disconnected targets", () => {
    pointer(button, "pointerup", 110, { pointerType: "touch" });
    pointer(button, "pointerdown", 100, { pointerType: "touch" });
    pointer(button, "pointerup", 210, { metaKey: true });
    pointer(button, "pointerdown", 200, { metaKey: true });
    pointer(button, "pointerup", 310);
    pointer(button, "pointerdown", 300);
    button.remove();
    vi.runAllTimers();
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not act for untrusted events, other platforms, or without editable focus", () => {
    cleanup();
    cleanup = installMacosTapClick({ doc: document, isMac: true });
    pointer(button, "pointerup", 110);
    pointer(button, "pointerdown", 100);
    cleanup();
    cleanup = installMacosTapClick({ doc: document, isMac: false, isTrusted: () => true });
    pointer(button, "pointerup", 210);
    pointer(button, "pointerdown", 200);
    cleanup();
    cleanup = installMacosTapClick({ doc: document, isMac: true, isTrusted: () => true });
    input.blur();
    pointer(button, "pointerup", 310);
    pointer(button, "pointerdown", 300);
    vi.runAllTimers();
    expect(handler).not.toHaveBeenCalled();
  });
});
