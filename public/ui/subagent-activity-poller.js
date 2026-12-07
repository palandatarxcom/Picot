// ABOUTME: Polls pi-subagents child activity lines for the async-task mirror panel.
// ABOUTME: Throttled and visibility-gated; mapping lives here, rendering stays in the panel.

import { randomId } from "../utils/random-id.js";

const COMMAND = "picot-subagent-activity";
const DEFAULT_INTERVAL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_LINES = 2;

/**
 * Drives `/picot-subagent-activity` while the background panel is on screen.
 * Extension commands execute without a model turn or session history write, so
 * this poll never touches the conversation (see extensions/picot-bridge.ts).
 */
export class SubagentActivityPoller {
  #runtime;
  #getTarget;
  #intervalMs;
  #timeoutMs;
  #panel = null;
  #timer = null;
  #pending = null;
  #lines = new Map();
  #targetKey = null;

  constructor({
    runtime,
    getTarget,
    intervalMs = DEFAULT_INTERVAL_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}) {
    this.#runtime = runtime;
    this.#getTarget = getTarget;
    this.#intervalMs = intervalMs;
    this.#timeoutMs = timeoutMs;
  }

  /** Binds a mirror panel (or none): the poller owns the mapping, the panel the DOM. */
  attach(panel) {
    this.stop();
    this.#panel = panel ?? null;
    this.#lines = new Map();
    this.#targetKey = null;
    if (typeof this.#panel?.setActivityProvider !== "function") {
      this.#panel = null;
      return;
    }
    // Keyed by (label, state, ordinal), not row identity: a new snapshot frame
    // rebuilds the row objects every second, and identity keys would blank the
    // activity until the next poll.
    this.#panel.setActivityProvider(
      (run) => this.#lines.get(activityKey(run, this.#panel.runs())) ?? null,
    );
    this.start();
  }

  start() {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => void this.#tick(), this.#intervalMs);
  }

  stop() {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    this.#settle(null, new Error("subagent activity polling stopped"));
  }

  /** Returns true for our own notify frames: they must never render as chat. */
  consumeFrame(frame) {
    const event = frame?.event;
    if (event?.type !== "extension_ui_request" || typeof event.message !== "string") return false;
    if (!event.message.includes("__picotSubagentActivity")) return false;
    let payload;
    try {
      payload = JSON.parse(event.message);
    } catch {
      return false;
    }
    const requestId = payload?.__picotSubagentActivity;
    if (typeof requestId !== "string") return false;
    if (this.#pending?.id === requestId) this.#settle(payload);
    return true;
  }

  async #tick() {
    const panel = this.#panel;
    if (!panel || this.#pending) return;
    const element = panel.element;
    // Hidden, detached, or another runtime's panel: nothing worth polling for.
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (!element?.isConnected || element.classList.contains("hidden")) return;
    if (element.classList.contains("widget-mirror-runtime-hidden")) return;
    if (!panel.hasRunningRows()) return;
    const target = this.#getTarget?.();
    if (!target) return;
    const key = targetKey(target);
    if (key !== this.#targetKey) {
      // Session switch: the previous runtime's rows are gone, so is its activity.
      this.#targetKey = key;
      this.#lines = new Map();
      panel.refreshActivity();
    }
    let payload;
    try {
      payload = await this.#send(target);
    } catch {
      // Silent: a missed poll keeps the last activity instead of flickering.
      return;
    }
    if (key !== this.#targetKey || payload?.error) return;
    this.#apply(Array.isArray(payload?.runs) ? payload.runs : []);
  }

  /**
   * Rows and records both come from the bridge's active-run projection, so the
   * label is the join key; `state` breaks ties when one agent runs twice, and
   * records without a matching row are dropped.
   */
  #apply(records) {
    const panel = this.#panel;
    if (!panel) return;
    const runs = typeof panel.runs === "function" ? panel.runs() : [];
    const keys = new Map(runs.map((run) => [run, activityKey(run, runs)]));
    const lines = new Map();
    const matched = new Set();
    const claimed = new Set();
    for (const requireState of [true, false]) {
      for (const run of runs) {
        if (matched.has(run)) continue;
        const index = records.findIndex(
          (record, position) =>
            !claimed.has(position) &&
            record?.label === run.label &&
            (!requireState || record.state === run.state) &&
            Array.isArray(record.lines),
        );
        if (index < 0) continue;
        claimed.add(index);
        matched.add(run);
        const kept = records[index].lines.filter(isLine).slice(0, MAX_LINES);
        if (kept.length > 0) lines.set(keys.get(run), kept);
      }
    }
    this.#lines = lines;
    panel.refreshActivity();
  }

  #send(target) {
    const id = `sa-${randomId()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.#settle(null, new Error("subagent activity request timed out")),
        this.#timeoutMs,
      );
      this.#pending = { id, resolve, reject, timer };
      this.#runtime
        .request({ type: "prompt", message: `/${COMMAND} ${JSON.stringify({ id })}` }, target, {
          idempotencyKey: id,
        })
        .catch((error) => {
          if (this.#pending?.id === id) this.#settle(null, error);
        });
    });
  }

  #settle(payload, error = null) {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(payload);
  }
}

function targetKey(target) {
  return [target.workspaceId, target.sessionId, target.instanceId ?? ""].join("\u0000");
}

/** Stable row identity across snapshot repaints: duplicates get their own ordinal. */
function activityKey(run, runs) {
  const index = runs.indexOf(run);
  let ordinal = 0;
  for (let position = 0; position < index; position += 1) {
    if (runs[position].label === run.label && runs[position].state === run.state) ordinal += 1;
  }
  return `${run.label}\u0000${run.state}\u0000${ordinal}`;
}

function isLine(value) {
  return typeof value === "string" && value.trim().length > 0;
}
