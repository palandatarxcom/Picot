// ABOUTME: Reads pi-subagents child activity over its RPC event bridge.
// ABOUTME: One shot per call, no state; the WebView polls it for the task panel.

/** The slice of Pi's event bus this module needs (see `pi.events`). */
export type SubagentEventsBus = {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
};

const REQUEST_EVENT = "subagents:rpc:v1:request";
const REPLY_EVENT_PREFIX = "subagents:rpc:v1:reply:";
const PROTOCOL_VERSION = 1;
const DEFAULT_TIMEOUT_MS = 5000;
/** Transcript tail requested per run; the panel shows the last two usable lines. */
const TRANSCRIPT_LINES = 12;
const MAX_RUNS = 4;
const MAX_LINE_CHARS = 200;
const ACTIVE_STATES = new Set(["running", "queued"]);

export type SubagentActivityRun = {
  id: string;
  label: string | null;
  state: string | null;
  /** Activity lines, newest first. */
  lines: string[];
};

export type SubagentActivityResult = { runs: SubagentActivityRun[] };

export type SubagentActivityRequest = { id?: unknown; lines?: unknown };

/**
 * Returns the activity tail of every active background run in this Pi session.
 * `id` keeps the request id contract only; the run set always comes from the
 * bridge's own active-run list so the panel rows and these entries share one
 * source.
 */
export async function handleSubagentActivity(
  request: SubagentActivityRequest,
  deps: { events: SubagentEventsBus; timeoutMs?: number },
): Promise<SubagentActivityResult> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const requestedLines = Number.isInteger(request?.lines) ? Number(request.lines) : 2;
  const keepLines = Math.max(1, Math.min(MAX_RUNS, requestedLines));
  const listed = await rpcCall(deps.events, "status", undefined, timeoutMs);
  const runs = activeRunsFromStatus(listed).slice(0, MAX_RUNS);
  const activity: SubagentActivityRun[] = [];
  for (const run of runs) {
    try {
      const inspected = await rpcCall(
        deps.events,
        "status",
        { id: run.id, view: "transcript", lines: TRANSCRIPT_LINES },
        timeoutMs,
      );
      activity.push({ ...run, lines: transcriptTail(replyText(inspected), keepLines) });
    } catch {
      // One unreadable run must not blank the whole panel; it just gets no lines.
      activity.push({ ...run, lines: [] });
    }
  }
  return { runs: activity };
}

/** The bridge replies with the tool result (`content`/`text`) plus a structured snapshot. */
function activeRunsFromStatus(data: unknown): Omit<SubagentActivityRun, "lines">[] {
  const record = asRecord(data);
  const fromSnapshot = activeRunsFromSnapshot(record.asyncSnapshot);
  return fromSnapshot.length > 0 ? fromSnapshot : parseRunList(replyText(data));
}

function activeRunsFromSnapshot(snapshot: unknown): Omit<SubagentActivityRun, "lines">[] {
  const runs = asRecord(snapshot).runs;
  if (!Array.isArray(runs)) return [];
  const active: Omit<SubagentActivityRun, "lines">[] = [];
  for (const value of runs) {
    const run = asRecord(value);
    const id = typeof run.id === "string" ? run.id.trim() : "";
    const state = typeof run.state === "string" ? run.state : null;
    if (!id || !state || !ACTIVE_STATES.has(state)) continue;
    active.push({ id, label: typeof run.label === "string" ? run.label : null, state });
  }
  return active;
}

/** Fallback for replies without `asyncSnapshot`: `- <id> | <state> | ...` list rows. */
function parseRunList(text: string): Omit<SubagentActivityRun, "lines">[] {
  const runs: Omit<SubagentActivityRun, "lines">[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^- (\S+) \| (\w+)/.exec(line);
    if (!match) continue;
    if (!ACTIVE_STATES.has(match[2])) continue;
    runs.push({ id: match[1], label: null, state: match[2] });
  }
  return runs;
}

function replyText(data: unknown): string {
  const record = asRecord(data);
  if (typeof record.text === "string") return record.text;
  const content = record.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => asRecord(item).text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

/**
 * Activity tail of one transcript view, newest first. Only the body after the
 * `transcript tail` marker counts — the header carries paths, not activity.
 */
export function transcriptTail(text: string, limit = 2): string[] {
  const all = String(text ?? "").split(/\r?\n/);
  let start = -1;
  for (let index = all.length - 1; index >= 0; index -= 1) {
    // Real markers: "Live transcript tail...:" for a running child, "Result
    // transcript tail:" for a finished one (run-status.js) — case-insensitive,
    // since the prefix word and the marker casing differ between the two.
    if (/\btranscript tail\b/i.test(all[index])) {
      start = index + 1;
      break;
    }
  }
  if (start < 0) return [];
  return all
    .slice(start)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(-limit)
    .reverse()
    .map((line) => line.slice(0, MAX_LINE_CHARS));
}

let requestCounter = 0;

/** One request/reply round trip on the pi-subagents bridge (protocol v1). */
function rpcCall(
  events: SubagentEventsBus,
  method: string,
  params: Record<string, unknown> | undefined,
  timeoutMs: number,
): Promise<unknown> {
  requestCounter += 1;
  const requestId = `picot-activity-${Date.now().toString(36)}-${requestCounter.toString(36)}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (outcome: (value: unknown) => void, value: unknown) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe?.();
      outcome(value);
    };
    timer = setTimeout(
      () => settle(reject, new Error(`pi-subagents ${method} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    unsubscribe = events.on(`${REPLY_EVENT_PREFIX}${requestId}`, (raw) => {
      const reply = asRecord(raw);
      if (reply.success === false) {
        settle(
          reject,
          new Error(String(asRecord(reply.error).message ?? "pi-subagents RPC failed")),
        );
        return;
      }
      settle(resolve, reply.data);
    });
    try {
      events.emit(REQUEST_EVENT, {
        version: PROTOCOL_VERSION,
        requestId,
        method,
        ...(params === undefined ? {} : { params }),
      });
    } catch (error) {
      settle(reject, error);
    }
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
