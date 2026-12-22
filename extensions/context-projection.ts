// ABOUTME: Computes the bounded, text-only context breakdown in Pi.
// ABOUTME: Returns counts/status/identity only — never prompt, schema, body, or attachment bytes.

import { createHash } from "node:crypto";

export const CONTEXT_PROJECTION_VERSION = 1;
export const CHARS_PER_TOKEN = 4;
// Measured locally: a synthetic 20k-entry / 2M-char projection takes ~70-120ms
// in Pi. These bounds cap the host-triggered read well below the 15s UI wait.
export const CONTEXT_PROJECTION_MAX_ENTRIES = 5_000;
export const CONTEXT_PROJECTION_MAX_CHARS = 2_000_000;
export const CONTEXT_PROJECTION_MAX_BLOCKS = 20_000;

type UnknownRecord = Record<string, unknown>;

export type ProjectionCategory = {
  status: "ok" | "partial" | "unknown";
  chars: number | null;
  tokens: number | null;
};

export type ContextProjectionData = {
  version: number;
  capturedAt: number;
  charsPerToken: number;
  sessionId: string | null;
  sessionFile: string | null;
  leafId: string | null;
  model: { provider: string; id: string } | null;
  revision: string;
  system: ProjectionCategory;
  tools: ProjectionCategory & { activeCount: number; missingCount: number };
  history: ProjectionCategory & {
    partial: boolean;
    uncovered: { reasoning: boolean; unknownBlocks: boolean; unknownRoles: boolean };
  };
  images: { status: "ok" | "unknown"; count: number | null };
  textAttachments: { status: "unknown" };
  lastRequest: Record<string, unknown>;
};

type ProjectionInput = {
  systemPrompt?: unknown;
  activeToolNames?: unknown;
  allTools?: unknown;
  projection?: unknown;
  sessionId?: unknown;
  sessionFile?: unknown;
  leafId?: unknown;
  currentModel?: unknown;
  now?: unknown;
  observedReceipts?: unknown;
  preflightOverBudget?: unknown;
};

export type ContextRequestReceipt = {
  fingerprint: string;
  sessionId: string | null;
  sessionFile: string | null;
};

const MAX_OBSERVED_RECEIPTS = 16;

/** Fingerprint the fields that survive Pi's message_end → session entry copy. */
export function assistantReceiptFingerprint(message: unknown): string | null {
  const record = asRecord(message);
  if (record?.role !== "assistant") return null;
  if (record.stopReason === "error" || record.stopReason === "aborted") return null;
  const timestamp = finiteNumber(record.timestamp);
  const provider = typeof record.provider === "string" ? record.provider : null;
  const model = typeof record.model === "string" ? record.model : null;
  const usage = asRecord(record.usage);
  if (timestamp === null || provider === null || model === null || !usage) return null;
  const fields = ["input", "output", "cacheRead", "cacheWrite"].map((key) =>
    finiteNumber(usage[key]),
  );
  if (fields.some((value) => value === null || value < 0)) return null;
  return JSON.stringify([timestamp, provider, model, ...fields]);
}

/** Bounded in-memory record of assistant completions observed by this Pi instance. */
export function createContextReceiptTracker() {
  const receipts: ContextRequestReceipt[] = [];
  const readSession = (manager: unknown, name: string): string | null => {
    const record = asRecord(manager);
    const fn = record?.[name];
    if (typeof fn !== "function") return null;
    try {
      const value = fn.call(manager);
      return typeof value === "string" && value ? value : null;
    } catch {
      return null;
    }
  };
  return {
    observe(message: unknown, sessionManager: unknown): boolean {
      const fingerprint = assistantReceiptFingerprint(message);
      if (fingerprint === null) return false;
      receipts.push({
        fingerprint,
        sessionId: readSession(sessionManager, "getSessionId"),
        sessionFile: readSession(sessionManager, "getSessionFile"),
      });
      if (receipts.length > MAX_OBSERVED_RECEIPTS) receipts.shift();
      return true;
    },
    snapshot(): ContextRequestReceipt[] {
      return receipts.map((receipt) => ({ ...receipt }));
    },
  };
}

const asRecord = (value: unknown): UnknownRecord | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRecord) : null;

const asStringOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const estimate = (chars: number): number => Math.round(chars / CHARS_PER_TOKEN);

function normalizeModel(value: unknown): { provider: string; id: string } | null {
  const record = asRecord(value);
  if (!record) return null;
  if (typeof record.provider !== "string" || typeof record.id !== "string") return null;
  return { provider: record.provider, id: record.id };
}

function bashExecutionText(message: UnknownRecord): string {
  const command = typeof message.command === "string" ? message.command : "";
  const output = typeof message.output === "string" ? message.output : "";
  let text = `Ran \`${command}\`\n`;
  if (output) text += `\`\`\`\n${output}\n\`\`\``;
  else text += "(no output)";
  if (message.cancelled) text += "\n\n(command cancelled)";
  else if (typeof message.exitCode === "number" && message.exitCode !== 0) {
    text += `\n\nCommand exited with code ${message.exitCode}`;
  }
  if (message.truncated) {
    text += "\n\nOutput truncated";
    if (typeof message.fullOutputPath === "string") {
      text += `. Full output: ${message.fullOutputPath}`;
    } else if (typeof message.fullOutputError === "string") {
      text += `. Could not save the full output: ${message.fullOutputError}`;
    }
  }
  return text;
}

/** Lower bound of JSON.stringify(value) length; stops once over `limit`. */
function jsonLowerBoundChars(value: unknown, limit: number): number {
  let total = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === "string") {
      total += item.length;
    } else if (typeof item === "number" || typeof item === "boolean") {
      total += 1;
    } else if (item === null) {
      total += 4;
    } else if (item && typeof item === "object") {
      total += 2;
      if (Array.isArray(item)) {
        total += Math.max(0, item.length - 1);
        for (const child of item) stack.push(child);
      } else {
        const entries = Object.entries(item);
        total += Math.max(0, entries.length - 1);
        for (const [key, child] of entries) {
          total += key.length + 3;
          stack.push(child);
        }
      }
    }
    if (total > limit) return total;
  }
  return total;
}

export function buildContextProjection(input: ProjectionInput): ContextProjectionData {
  const hash = createHash("sha256");
  const addHash = (label: string, value: string) => {
    hash.update(label);
    hash.update(":");
    hash.update(String(value.length));
    hash.update(":");
    hash.update(value);
    hash.update("\n");
  };

  const capturedAt = finiteNumber(input.now) ?? Date.now();
  const currentModel = normalizeModel(input.currentModel);
  const sessionId = asStringOrNull(input.sessionId);
  const sessionFile = asStringOrNull(input.sessionFile);
  const leafId = asStringOrNull(input.leafId);
  const observedReceipts: ContextRequestReceipt[] = Array.isArray(input.observedReceipts)
    ? input.observedReceipts.flatMap((value) => {
        const record = asRecord(value);
        if (!record || typeof record.fingerprint !== "string" || !record.fingerprint) return [];
        return [
          {
            fingerprint: record.fingerprint,
            sessionId: asStringOrNull(record.sessionId),
            sessionFile: asStringOrNull(record.sessionFile),
          },
        ];
      })
    : [];

  // System: the current effective prompt counted once. History system entries
  // and compaction system checkpoints are skipped below.
  const systemPrompt = typeof input.systemPrompt === "string" ? input.systemPrompt : null;
  const systemOverBudget =
    systemPrompt !== null && systemPrompt.length > CONTEXT_PROJECTION_MAX_CHARS;
  const system: ProjectionCategory =
    systemPrompt === null || systemOverBudget
      ? { status: "unknown", chars: null, tokens: null }
      : { status: "ok", chars: systemPrompt.length, tokens: estimate(systemPrompt.length) };
  addHash(
    "system",
    systemPrompt === null
      ? "\u0000unknown"
      : systemOverBudget
        ? `\u0000over-budget:${systemPrompt.length}`
        : systemPrompt,
  );

  // Tools: active tools mapped to their complete definitions, each once.
  const activeList =
    Array.isArray(input.activeToolNames) &&
    input.activeToolNames.every((name) => typeof name === "string")
      ? (input.activeToolNames as string[])
      : null;
  const allTools = Array.isArray(input.allTools) ? input.allTools : null;
  const toolsByName = new Map<string, UnknownRecord>();
  if (allTools) {
    for (const tool of allTools) {
      const record = asRecord(tool);
      if (record && typeof record.name === "string") toolsByName.set(record.name, record);
    }
  }
  let toolsStatus: "ok" | "unknown" = "ok";
  let toolChars = 0;
  let missingCount = 0;
  if (!activeList || !allTools) {
    toolsStatus = "unknown";
  } else {
    const seen = new Set<string>();
    const defs: UnknownRecord[] = [];
    for (const name of activeList) {
      if (seen.has(name)) continue;
      seen.add(name);
      const def = toolsByName.get(name);
      if (
        !def ||
        typeof def.name !== "string" ||
        typeof def.description !== "string" ||
        def.parameters === undefined ||
        def.parameters === null
      ) {
        missingCount += 1;
        continue;
      }
      defs.push(def);
    }
    if (missingCount > 0) toolsStatus = "unknown";
    if (toolsStatus === "ok") {
      // Cheap lower-bound preflight before any JSON.stringify allocation.
      let lowerBound = 0;
      for (const def of defs) {
        lowerBound += jsonLowerBoundChars(
          { name: def.name, description: def.description, parameters: def.parameters },
          CONTEXT_PROJECTION_MAX_CHARS - lowerBound,
        );
        if (lowerBound > CONTEXT_PROJECTION_MAX_CHARS) {
          toolsStatus = "unknown";
          break;
        }
      }
      if (toolsStatus === "ok") {
        const compacts: string[] = [];
        for (const def of defs) {
          try {
            const compact = JSON.stringify({
              name: def.name,
              description: def.description,
              parameters: def.parameters,
            });
            if (typeof compact !== "string") throw new Error("unserializable tool definition");
            if (toolChars + compact.length > CONTEXT_PROJECTION_MAX_CHARS) {
              toolsStatus = "unknown";
              break;
            }
            toolChars += compact.length;
            compacts.push(compact);
          } catch {
            toolsStatus = "unknown";
            break;
          }
        }
        if (toolsStatus === "ok") {
          for (const compact of compacts) addHash("tool", compact);
        }
      }
    }
  }
  const tools: ContextProjectionData["tools"] =
    toolsStatus === "ok" && activeList
      ? {
          status: "ok",
          chars: toolChars,
          tokens: estimate(toolChars),
          activeCount: activeList.length,
          missingCount: 0,
        }
      : {
          status: "unknown",
          chars: null,
          tokens: null,
          activeCount: activeList ? activeList.length : 0,
          missingCount,
        };
  addHash(
    "tools",
    tools.status === "ok"
      ? String(toolChars)
      : `unknown:${activeList?.length ?? -1}:${missingCount}`,
  );
  addHash("activeTools", activeList ? activeList.join("\u0000") : "unknown");

  // History: the committed active-leaf projection's model-visible messages.
  const projection = asRecord(input.projection);
  const rawEntries = projection && Array.isArray(projection.entries) ? projection.entries : null;
  const rawMessages = projection && Array.isArray(projection.messages) ? projection.messages : null;
  const historyReadable = Boolean(projection && (rawEntries || rawMessages));

  let historyChars = 0;
  let historyPartial = false;
  let imageCount = 0;
  const imagesReadable = historyReadable;
  const uncovered = { reasoning: false, unknownBlocks: false, unknownRoles: false };
  const flatMessages: UnknownRecord[] = [];
  let budgetExceeded = input.preflightOverBudget === true;
  let blockCount = 0;
  if (
    (rawEntries && rawEntries.length > CONTEXT_PROJECTION_MAX_ENTRIES) ||
    (rawMessages && rawMessages.length > CONTEXT_PROJECTION_MAX_ENTRIES)
  ) {
    budgetExceeded = true;
  }

  const countBlock = (block: unknown, role: string) => {
    if (budgetExceeded) return;
    blockCount += 1;
    if (blockCount > CONTEXT_PROJECTION_MAX_BLOCKS) {
      budgetExceeded = true;
      return;
    }
    const record = asRecord(block);
    if (!record || typeof record.type !== "string") {
      historyPartial = true;
      uncovered.unknownBlocks = true;
      return;
    }
    switch (record.type) {
      case "text": {
        if (typeof record.text === "string") {
          if (historyChars + record.text.length > CONTEXT_PROJECTION_MAX_CHARS) {
            budgetExceeded = true;
            return;
          }
          historyChars += record.text.length;
          addHash("text", record.text);
        } else {
          historyPartial = true;
          uncovered.unknownBlocks = true;
        }
        break;
      }
      case "image": {
        // Deliberately do not read `data` (base64); only the block count is known.
        imageCount += 1;
        addHash("image", typeof record.mimeType === "string" ? record.mimeType : "");
        break;
      }
      case "thinking": {
        // Reasoning passthrough cannot be confirmed as model context.
        uncovered.reasoning = true;
        historyPartial = true;
        break;
      }
      case "toolCall": {
        if (role !== "assistant") {
          uncovered.unknownBlocks = true;
          historyPartial = true;
          break;
        }
        const name = typeof record.name === "string" ? record.name : null;
        let args: string | null = null;
        try {
          const serialized = JSON.stringify(record.arguments);
          args = typeof serialized === "string" ? serialized : null;
        } catch {
          args = null;
        }
        if (name === null || args === null) {
          historyPartial = true;
          uncovered.unknownBlocks = true;
          if (name !== null) {
            historyChars += name.length;
            addHash("toolCallName", name);
          }
          break;
        }
        const callText = `${name}${args}`;
        if (historyChars + callText.length > CONTEXT_PROJECTION_MAX_CHARS) {
          budgetExceeded = true;
          return;
        }
        historyChars += callText.length;
        addHash("toolCall", callText);
        break;
      }
      default: {
        uncovered.unknownBlocks = true;
        historyPartial = true;
        addHash("otherBlock", record.type);
        break;
      }
    }
  };

  const countContent = (content: unknown, role: string) => {
    if (budgetExceeded) return;
    if (typeof content === "string") {
      if (historyChars + content.length > CONTEXT_PROJECTION_MAX_CHARS) {
        budgetExceeded = true;
        return;
      }
      historyChars += content.length;
      addHash("content", content);
      return;
    }
    if (!Array.isArray(content)) {
      historyPartial = true;
      uncovered.unknownBlocks = true;
      return;
    }
    for (const block of content) countBlock(block, role);
  };

  const handleMessage = (value: unknown) => {
    if (budgetExceeded) return;
    const message = asRecord(value);
    if (!message || typeof message.role !== "string") {
      historyPartial = true;
      uncovered.unknownRoles = true;
      return;
    }
    flatMessages.push(message);
    addHash("role", message.role);
    switch (message.role) {
      case "system":
        // Counted once via the current system prompt; never in history.
        return;
      case "user":
        countContent(message.content, "user");
        return;
      case "assistant":
        countContent(message.content, "assistant");
        return;
      case "toolResult":
        countContent(message.content, "toolResult");
        return;
      case "custom":
        countContent(message.content, "custom");
        return;
      case "branchSummary":
      case "compactionSummary": {
        if (typeof message.summary === "string") {
          if (historyChars + message.summary.length > CONTEXT_PROJECTION_MAX_CHARS) {
            budgetExceeded = true;
            return;
          }
          historyChars += message.summary.length;
          addHash(message.role, message.summary);
        } else {
          historyPartial = true;
          uncovered.unknownBlocks = true;
        }
        return;
      }
      case "bashExecution": {
        if (message.excludeFromContext === true) return;
        const text = bashExecutionText(message);
        if (historyChars + text.length > CONTEXT_PROJECTION_MAX_CHARS) {
          budgetExceeded = true;
          return;
        }
        historyChars += text.length;
        addHash("bashExecution", text);
        return;
      }
      default:
        uncovered.unknownRoles = true;
        historyPartial = true;
        addHash("unknownRole", message.role);
    }
  };

  if (historyReadable) {
    if (rawEntries) {
      for (const entry of rawEntries) {
        if (budgetExceeded) break;
        const record = asRecord(entry);
        if (!record) {
          historyPartial = true;
          uncovered.unknownBlocks = true;
          continue;
        }
        const source = asRecord(record.sourceEntry);
        addHash("entry", `${String(source?.id ?? "")}:${String(source?.type ?? "")}`);
        if (Array.isArray(record.messages)) {
          for (const message of record.messages) {
            if (budgetExceeded) break;
            handleMessage(message);
          }
        } else {
          historyPartial = true;
          uncovered.unknownBlocks = true;
        }
      }
    } else if (rawMessages) {
      for (const message of rawMessages) {
        if (budgetExceeded) break;
        handleMessage(message);
      }
    }
  }

  const history: ContextProjectionData["history"] =
    historyReadable && !budgetExceeded
      ? {
          status: historyPartial ? "partial" : "ok",
          chars: historyChars,
          tokens: estimate(historyChars),
          partial: historyPartial,
          uncovered,
        }
      : {
          status: "unknown",
          chars: null,
          tokens: null,
          partial: false,
          uncovered,
        };
  addHash("history", `${history.status}:${history.chars ?? "null"}`);
  const images =
    imagesReadable && !budgetExceeded
      ? { status: "ok" as const, count: imageCount }
      : { status: "unknown" as const, count: null };
  addHash("images", String(images.count));

  // Last successful provider request from the active-leaf projection.
  let lastRequest: Record<string, unknown> = { status: "unknown" };
  for (let i = budgetExceeded ? -1 : flatMessages.length - 1; i >= 0; i -= 1) {
    const message = flatMessages[i];
    if (message.role !== "assistant") continue;
    if (message.stopReason === "error" || message.stopReason === "aborted") continue;
    const usage = asRecord(message.usage);
    if (!usage) break;
    const input = finiteNumber(usage.input);
    const output = finiteNumber(usage.output);
    const cacheRead = finiteNumber(usage.cacheRead);
    const cacheWrite = finiteNumber(usage.cacheWrite);
    if (
      input === null ||
      output === null ||
      cacheRead === null ||
      cacheWrite === null ||
      input < 0 ||
      output < 0 ||
      cacheRead < 0 ||
      cacheWrite < 0
    ) {
      break;
    }
    const provider = typeof message.provider === "string" ? message.provider : null;
    const messageModel = typeof message.model === "string" ? message.model : null;
    if (!currentModel || provider === null || messageModel === null) break;
    const fingerprint = assistantReceiptFingerprint(message);
    const confirmed =
      fingerprint !== null &&
      observedReceipts.some(
        (receipt) =>
          receipt.fingerprint === fingerprint &&
          (receipt.sessionId === null || receipt.sessionId === sessionId) &&
          (receipt.sessionFile === null || receipt.sessionFile === sessionFile),
      );
    // Only a completion this runtime instance observed can be the current
    // instance's last provider report; resumed history from an older process
    // stays unknown.
    if (!confirmed) break;
    if (provider !== currentModel.provider || messageModel !== currentModel.id) {
      lastRequest = { status: "model_mismatch" };
      break;
    }
    const totalReported = input + output + cacheRead + cacheWrite;
    if (totalReported <= 0) break;
    const startedAt = finiteNumber(message.timestamp);
    const durationMs = finiteNumber(message.durationMs);
    const completedAt =
      startedAt !== null && durationMs !== null && durationMs >= 0 ? startedAt + durationMs : null;
    lastRequest = {
      status: "ok",
      provider,
      model: messageModel,
      input: input + cacheRead + cacheWrite,
      output,
      cacheRead,
      cacheWrite,
      startedAt,
      completedAt,
    };
    break;
  }

  addHash("model", currentModel ? `${currentModel.provider}/${currentModel.id}` : "null");
  addHash("leaf", leafId ?? "null");
  addHash("session", `${sessionId ?? "null"}:${sessionFile ?? "null"}`);

  return {
    version: CONTEXT_PROJECTION_VERSION,
    capturedAt,
    charsPerToken: CHARS_PER_TOKEN,
    sessionId,
    sessionFile,
    leafId,
    model: currentModel,
    revision: hash.digest("hex"),
    system,
    tools,
    history,
    images,
    textAttachments: { status: "unknown" },
    lastRequest,
  };
}

export type ContextProjectionSource = {
  getSystemPrompt?: () => unknown;
  getActiveTools?: () => unknown;
  getAllTools?: () => unknown;
  sessionManager?: {
    getSessionId?: () => unknown;
    getSessionFile?: () => unknown;
    getLeafId?: () => unknown;
    getEntryCount?: () => unknown;
    getEntries?: () => unknown;
    buildSessionProjection?: () => unknown;
  };
  model?: unknown;
  now?: unknown;
  observedContextReceipts?: unknown;
};

const safely = (read: (() => unknown) | undefined): unknown => {
  if (typeof read !== "function") return null;
  try {
    return read();
  } catch {
    return null;
  }
};

function rawEntriesOverBudget(entries: unknown): boolean {
  if (!Array.isArray(entries)) return false;
  if (entries.length > CONTEXT_PROJECTION_MAX_ENTRIES) return true;
  let chars = 0;
  let blocks = 0;
  for (const entry of entries) {
    const record = asRecord(entry);
    if (!record) continue;
    let content: unknown = null;
    if (record.type === "message") {
      const message = asRecord(record.message);
      if (message) {
        // Pi omits `!!` Bash text from context and its stats estimate returns
        // zero before reading command/output; the entry-count cap still applies.
        if (message.role === "bashExecution" && message.excludeFromContext === true) continue;
        if (typeof message.content === "string") chars += message.content.length;
        else if (Array.isArray(message.content)) content = message.content;
        if (typeof message.summary === "string") chars += message.summary.length;
        if (typeof message.command === "string") chars += message.command.length;
        if (typeof message.output === "string") chars += message.output.length;
      }
    } else if (record.type === "context_edit") {
      const replacement = asRecord(record.replacement);
      if (replacement) {
        if (typeof replacement.content === "string") chars += replacement.content.length;
        else if (Array.isArray(replacement.content)) content = replacement.content;
      }
    } else if (record.type === "custom_message") {
      if (typeof record.content === "string") chars += record.content.length;
      else if (Array.isArray(record.content)) content = record.content;
    } else if (record.type === "branch_summary" || record.type === "compaction") {
      if (typeof record.summary === "string") chars += record.summary.length;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        blocks += 1;
        if (blocks > CONTEXT_PROJECTION_MAX_BLOCKS || chars > CONTEXT_PROJECTION_MAX_CHARS) {
          return true;
        }
        const parsed = asRecord(block);
        if (!parsed) continue;
        if (parsed.type === "text" && typeof parsed.text === "string") {
          chars += parsed.text.length;
        } else if (parsed.type === "toolCall") {
          if (typeof parsed.name === "string") chars += parsed.name.length;
          try {
            const serialized = JSON.stringify(parsed.arguments);
            if (typeof serialized === "string") chars += serialized.length;
          } catch {
            // The build traversal will treat unreadable arguments as partial.
          }
        }
      }
    }
    if (chars > CONTEXT_PROJECTION_MAX_CHARS) return true;
  }
  return false;
}

/** Cheap history-work preflight for callers that would trigger Pi stats. */
export function collectContextBudget(source: {
  sessionManager?: ContextProjectionSource["sessionManager"];
}): { withinBudget: boolean } {
  const manager = source.sessionManager;
  const call = (name: "getEntryCount" | "getEntries") => {
    const fn = manager?.[name];
    if (typeof fn !== "function") return null;
    return safely(() => fn.call(manager));
  };
  const entryCount = call("getEntryCount");
  if (
    typeof entryCount === "number" &&
    Number.isFinite(entryCount) &&
    entryCount > CONTEXT_PROJECTION_MAX_ENTRIES
  ) {
    return { withinBudget: false };
  }
  const overBudget = rawEntriesOverBudget(call("getEntries"));
  return { withinBudget: !overBudget };
}

/** Pull the live snapshot from Pi's read-only extension APIs. */
export function collectContextProjection(source: ContextProjectionSource): ContextProjectionData {
  const manager = source.sessionManager;
  const managerCall = (
    name:
      | "buildSessionProjection"
      | "getEntryCount"
      | "getEntries"
      | "getSessionId"
      | "getSessionFile"
      | "getLeafId",
  ) => {
    const fn = manager?.[name];
    if (typeof fn !== "function") return null;
    return safely(() => fn.call(manager));
  };
  const preflightOverBudget = !collectContextBudget({ sessionManager: manager }).withinBudget;
  return buildContextProjection({
    systemPrompt: safely(() => source.getSystemPrompt?.()),
    activeToolNames: safely(() => source.getActiveTools?.()),
    allTools: safely(() => source.getAllTools?.()),
    projection: preflightOverBudget ? null : managerCall("buildSessionProjection"),
    preflightOverBudget,
    sessionId: managerCall("getSessionId"),
    sessionFile: managerCall("getSessionFile"),
    leafId: managerCall("getLeafId"),
    currentModel: source.model,
    now: source.now,
    observedReceipts: source.observedContextReceipts,
  });
}
