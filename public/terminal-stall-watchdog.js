// ABOUTME: Terminal stall watchdog: one visible hint when a Remote terminal
// ABOUTME: attachment makes no progress, cleared by the next state change.

/** How long a watched state may stand still before the hint is shown. */
export const TERMINAL_STALL_NOTICE_MS = 10_000;

// `attaching` and `disconnected` are the states an attachment can sit in
// forever after a failed commit re-attach is dropped by the attempt guard.
const STALLING_STATES = new Set(["attaching", "disconnected"]);

/**
 * Feed every Remote attachment state through `notify`. A stalling state that
 * lasts `ms` without another state raises `onStall` once; any state change
 * clears the timer and the hint. The hint is a notice, not an availability
 * state: it never gates terminal actions.
 */
export class TerminalStallWatchdog {
  constructor({ onStall, onClear, ms = TERMINAL_STALL_NOTICE_MS } = {}) {
    this.onStall = onStall;
    this.onClear = onClear;
    this.ms = ms;
    this.timer = null;
    this.shown = false;
  }

  notify(state) {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.shown) {
      this.shown = false;
      this.onClear?.();
    }
    if (!STALLING_STATES.has(state)) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.shown = true;
      this.onStall?.();
    }, this.ms);
  }
}
