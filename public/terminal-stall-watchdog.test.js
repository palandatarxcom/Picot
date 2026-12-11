// ABOUTME: Terminal stall watchdog: one notice per stall, cleared by the next
// ABOUTME: attachment state change, silent when the state keeps moving.
import { afterEach, describe, expect, test, vi } from "vitest";
import { TERMINAL_STALL_NOTICE_MS, TerminalStallWatchdog } from "./terminal-stall-watchdog.js";

function harness() {
  const onStall = vi.fn();
  const onClear = vi.fn();
  const watchdog = new TerminalStallWatchdog({ onStall, onClear });
  return { watchdog, onStall, onClear };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TerminalStallWatchdog", () => {
  test("attaching with no progress for the window raises the notice exactly once", () => {
    vi.useFakeTimers();
    const { watchdog, onStall } = harness();
    watchdog.notify("attaching");
    vi.advanceTimersByTime(TERMINAL_STALL_NOTICE_MS - 1);
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onStall).toHaveBeenCalledTimes(1);
    // Staying stranded must not stack notices.
    vi.advanceTimersByTime(TERMINAL_STALL_NOTICE_MS * 6);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  test("disconnected with no progress raises the same notice", () => {
    vi.useFakeTimers();
    const { watchdog, onStall } = harness();
    watchdog.notify("disconnected");
    vi.advanceTimersByTime(TERMINAL_STALL_NOTICE_MS);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  test("a state change inside the window never raises the notice", () => {
    vi.useFakeTimers();
    const { watchdog, onStall, onClear } = harness();
    watchdog.notify("attaching");
    vi.advanceTimersByTime(TERMINAL_STALL_NOTICE_MS - 2000);
    watchdog.notify("ready");
    vi.advanceTimersByTime(TERMINAL_STALL_NOTICE_MS * 6);
    expect(onStall).not.toHaveBeenCalled();
    expect(onClear).not.toHaveBeenCalled();
  });

  test("the notice clears on the next state change", () => {
    vi.useFakeTimers();
    const { watchdog, onStall, onClear } = harness();
    watchdog.notify("attaching");
    vi.advanceTimersByTime(TERMINAL_STALL_NOTICE_MS);
    expect(onStall).toHaveBeenCalledTimes(1);
    watchdog.notify("ready");
    expect(onClear).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(TERMINAL_STALL_NOTICE_MS * 6);
    expect(onStall).toHaveBeenCalledTimes(1);
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  test("a fresh attaching attempt clears the notice and restarts the window", () => {
    vi.useFakeTimers();
    const { watchdog, onStall, onClear } = harness();
    watchdog.notify("attaching");
    vi.advanceTimersByTime(TERMINAL_STALL_NOTICE_MS);
    expect(onStall).toHaveBeenCalledTimes(1);
    watchdog.notify("attaching");
    expect(onClear).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(TERMINAL_STALL_NOTICE_MS - 1);
    expect(onStall).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(onStall).toHaveBeenCalledTimes(2);
  });

  test("non-stalling states never start a timer", () => {
    vi.useFakeTimers();
    const { watchdog, onStall } = harness();
    for (const state of ["ready", "unavailable", "blocked"]) {
      watchdog.notify(state);
      vi.advanceTimersByTime(TERMINAL_STALL_NOTICE_MS * 3);
    }
    expect(onStall).not.toHaveBeenCalled();
  });
});
