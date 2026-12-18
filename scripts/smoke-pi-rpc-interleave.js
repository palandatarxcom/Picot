// ABOUTME: Real embedded Pi 1.10.0 isolated RPC interleave smoke: verifies
// ABOUTME: message_end-before-persist, turn_end anchors, navigation, fork/switch.

//! Runs the shipped embedded Pi binary in `--mode rpc` with the built Picot
//! bridge extension inside a throwaway root (HOME, agent dir, workspace,
//! session dir, TMPDIR, loopback model server). No user session, credential,
//! or external network is touched; the fake OpenAI-compatible model listens on
//! 127.0.0.1 only.
//!
//! Run: `bun run scripts/smoke-pi-rpc-interleave.js`

import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const binary = join(
  root,
  "src-tauri",
  "resources",
  "pi",
  process.platform === "win32" ? "pi.exe" : "pi",
);
const bridge = join(root, "extensions", "dist", "picot-bridge.mjs");
const { version: piVersion } = JSON.parse(
  await readFile(join(root, "scripts", "pi-version.json"), "utf8"),
);
if (!existsSync(binary)) throw new Error(`missing embedded Pi binary: ${binary}`);
if (!existsSync(bridge))
  throw new Error(`missing built bridge extension: ${bridge} (run bun run build:extensions)`);

const temp = await mkdtemp(join(tmpdir(), "picot-pi-interleave-"));
const tempHome = join(temp, "home");
const agentDir = join(tempHome, ".pi", "agent");
const tempTmp = join(temp, "tmp");
const workspace = join(temp, "workspace");
const sessionDir = join(temp, "sessions", "--picot-smoke-bucket--");
const sessionFile = join(sessionDir, "2026-12-16T00-00-00-000Z_smoke-session.jsonl");
const probeLog = join(temp, "probe.jsonl");
const providerExt = join(temp, "smoke-provider.ts");
const probeExt = join(temp, "smoke-probe.ts");

for (const dir of [tempHome, agentDir, tempTmp, workspace, sessionDir]) {
  await mkdir(dir, { recursive: true });
}
await writeFile(join(workspace, "note.txt"), "note for the fake tool call\n");
const seedTimestamp = new Date().toISOString();
const seedLines = [
  {
    type: "session",
    version: 3,
    id: "smoke-session",
    timestamp: seedTimestamp,
    cwd: workspace,
  },
  // Legacy-style session: the first user entry has parentId null and there is
  // no thinking_level_change yet, so Pi 1.10 appends its startup thinking
  // entry at the tail and navigating to this user resolves the leaf to null.
  {
    type: "message",
    id: "seed-user",
    parentId: null,
    timestamp: seedTimestamp,
    message: {
      role: "user",
      content: [{ type: "text", text: "seeded question" }],
      timestamp: Date.parse(seedTimestamp),
    },
  },
  {
    type: "message",
    id: "seed-assistant",
    parentId: "seed-user",
    timestamp: seedTimestamp,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "seeded answer" }],
      api: "openai-completions",
      provider: "picot-smoke",
      model: "smoke-model",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.parse(seedTimestamp),
    },
  },
];
await writeFile(sessionFile, `${seedLines.map((line) => JSON.stringify(line)).join("\n")}\n`);

// --- Loopback OpenAI-compatible fake model -------------------------------
let modelRequests = 0;
const modelLog = [];
function sse(events) {
  const body = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}
function chunk(delta, finish = null) {
  return {
    id: "chatcmpl-smoke",
    object: "chat.completion.chunk",
    created: 1,
    model: "smoke-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}
function usageChunk() {
  return {
    id: "chatcmpl-smoke",
    object: "chat.completion.chunk",
    created: 1,
    model: "smoke-model",
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}
function contentText(message) {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}
const modelServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      return new Response("not found", { status: 404 });
    }
    const body = await request.json();
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const flat = messages.map((message) => contentText(message)).join("\n");
    // Automatic session title generation runs an independent in-memory agent.
    // Refuse it so no asynchronous session_info entry enters the timing check.
    if (flat.includes("Create a concise title for this session")) {
      modelLog.push({ kind: "title_refused" });
      return new Response(
        JSON.stringify({ error: { message: "title generation disabled in smoke" } }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );
    }
    modelRequests += 1;
    const label = `req-${modelRequests}`;
    const hasToolResult = messages.at(-1)?.role === "tool";
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const prompt = contentText(lastUser);
    if (hasToolResult) {
      modelLog.push({ kind: "final-after-tool", label, prompt });
      return sse([
        chunk({ role: "assistant", content: "" }),
        chunk({ content: "final: smoke-nonce-1" }),
        chunk({}, "stop"),
        usageChunk(),
      ]);
    }
    if (prompt.includes("use-tool")) {
      modelLog.push({ kind: "tool-call", label, prompt });
      const args = JSON.stringify({ path: "note.txt" });
      return sse([
        chunk({ role: "assistant", content: "" }),
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "call_smoke_1",
              type: "function",
              function: { name: "read", arguments: "" },
            },
          ],
        }),
        chunk({
          tool_calls: [
            {
              index: 0,
              function: { arguments: args },
            },
          ],
        }),
        chunk({}, "tool_calls"),
        usageChunk(),
      ]);
    }
    const match = /smoke-nonce-\d+/.exec(prompt);
    const nonce = match ? match[0] : "unknown";
    modelLog.push({ kind: "text", label, prompt });
    return sse([
      chunk({ role: "assistant", content: "" }),
      chunk({ content: `reply: ${nonce}` }),
      chunk({}, "stop"),
      usageChunk(),
    ]);
  },
});
const modelBase = `http://127.0.0.1:${modelServer.port}/v1`;

await writeFile(
  providerExt,
  `export default function (pi) {
  pi.registerProvider("picot-smoke", {
    name: "Picot Smoke",
    baseUrl: ${JSON.stringify(modelBase)},
    apiKey: "smoke-dummy-key",
    api: "openai-completions",
    models: [
      {
        type: "chat",
        id: "smoke-model",
        name: "Smoke Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      },
    ],
  });
}\n`,
);

await writeFile(
  probeExt,
  `import { appendFileSync, existsSync, readFileSync } from "node:fs";

const LOG = process.env.PICOT_SMOKE_PROBE_LOG;
let seq = 0;
let cancelNextTree = false;

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      if (block.type === "text" && typeof block.text === "string") return block.text;
      if (block.type === "toolCall") return "[toolCall " + block.id + ":" + block.name + "]";
      if (block.type === "toolResult") return "[toolResult " + block.toolCallId + "]";
      return "[" + (block.type || "block") + "]";
    })
    .join(" ");
}

function fingerprint(message) {
  if (!message || typeof message !== "object") return "";
  const text = textOf(message.content).slice(0, 160);
  if (message.role === "toolResult" || message.role === "tool") {
    return message.role + ":" + (message.toolCallId || "") + ":" + text;
  }
  const calls = Array.isArray(message.content)
    ? message.content
        .filter((block) => block && block.type === "toolCall")
        .map((block) => block.id + ":" + block.name + ":" + JSON.stringify(block.arguments))
        .join(",")
    : "";
  return message.role + ":" + text + (calls ? ":" + calls : "");
}

function diskSnapshot(file) {
  const snapshot = { exists: false, size: 0, entryCount: 0, lastId: null, entries: [], error: null };
  if (!file || !existsSync(file)) return snapshot;
  try {
    const raw = readFileSync(file, "utf8");
    snapshot.exists = true;
    snapshot.size = Buffer.byteLength(raw);
    for (const line of raw.split("\\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (entry.type === "session") continue;
      snapshot.entryCount += 1;
      snapshot.lastId = entry.id ?? snapshot.lastId;
      snapshot.entries.push({
        type: entry.type,
        id: entry.id,
        parentId: entry.parentId ?? null,
        role: entry.message?.role ?? null,
        toolCallId: entry.message?.toolCallId ?? null,
        fingerprint: entry.message ? fingerprint(entry.message) : null,
        sessionName: entry.name ?? null,
      });
    }
  } catch (error) {
    snapshot.error = String(error);
  }
  return snapshot;
}

function record(event, ctx, extra = {}) {
  const manager = ctx?.sessionManager;
  const file = manager?.getSessionFile?.() ?? null;
  const line = {
    seq: ++seq,
    event,
    at: Date.now(),
    leaf: manager?.getLeafId?.() ?? null,
    sessionFile: file,
    sessionId: manager?.getSessionId?.() ?? null,
    disk: diskSnapshot(file),
    ...extra,
  };
  appendFileSync(LOG, JSON.stringify(line) + "\\n");
}

export default function (pi) {
  pi.registerCommand("picot-smoke-arm-cancel-tree", {
    description: "Cancel the next session_before_tree navigation",
    handler: async () => {
      cancelNextTree = true;
    },
  });
  pi.registerCommand("picot-smoke-disarm-cancel-tree", {
    description: "Disarm session_before_tree cancellation",
    handler: async () => {
      cancelNextTree = false;
    },
  });
  pi.on("session_start", (event, ctx) => {
    record("session_start", ctx, { reason: event?.reason ?? null });
  });
  pi.on("session_before_tree", (event, ctx) => {
    record("session_before_tree", ctx, {
      targetId: event?.preparation?.targetId ?? null,
      oldLeafId: event?.preparation?.oldLeafId ?? null,
      armed: cancelNextTree,
    });
    if (cancelNextTree) {
      cancelNextTree = false;
      return { cancel: true };
    }
    return undefined;
  });
  pi.on("session_tree", (event, ctx) => {
    record("session_tree", ctx, {
      newLeafId: event?.newLeafId ?? null,
      oldLeafId: event?.oldLeafId ?? null,
    });
  });
  pi.on("message_end", (event, ctx) => {
    record("message_end", ctx, {
      role: event?.message?.role ?? null,
      messageFingerprint: fingerprint(event?.message),
      toolCallId: event?.message?.toolCallId ?? null,
    });
  });
  pi.on("turn_end", (event, ctx) => {
    record("turn_end", ctx, {
      messageEntryId: event?.messageEntryId ?? null,
      toolResultEntryIds: Array.isArray(event?.toolResultEntryIds)
        ? event.toolResultEntryIds
        : [],
      role: event?.message?.role ?? null,
      messageFingerprint: fingerprint(event?.message),
    });
  });
  pi.on("agent_end", (_event, ctx) => record("agent_end", ctx));
  pi.on("agent_settled", (_event, ctx) => record("agent_settled", ctx));
  pi.on("session_compact", (_event, ctx) => record("session_compact", ctx));
}\n`,
);

// --- Embedded Pi child process -------------------------------------------
const child = Bun.spawn(
  [
    binary,
    "--mode",
    "rpc",
    "--no-extensions",
    "--no-context-files",
    "--no-mcp",
    "--offline",
    "--agent-dir",
    agentDir,
    "--session-dir",
    sessionDir,
    "--session",
    sessionFile,
    "--extension",
    bridge,
    "--extension",
    providerExt,
    "--extension",
    probeExt,
    "--model",
    "picot-smoke/smoke-model",
  ],
  {
    cwd: workspace,
    env: {
      HOME: tempHome,
      TMPDIR: tempTmp,
      LANG: "C.UTF-8",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      PICOT_SMOKE_PROBE_LOG: probeLog,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  },
);

const pending = new Map();
const allFrames = [];
const rpcEvents = [];
const leafMarkers = [];
const configResponses = new Map();
const frameWaiters = new Set();
let nextRequest = 1;
let stdoutBuffer = "";

function notifyWaiters() {
  for (const waiter of [...frameWaiters]) {
    const found = waiter.check();
    if (found) {
      clearTimeout(waiter.timer);
      frameWaiters.delete(waiter);
      waiter.resolve(found);
    }
  }
}
function waitFor(label, check, timeoutMs = 20_000, startIndex = 0) {
  const existing = check(startIndex);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolveWait, rejectWait) => {
    const waiter = {
      check: () => check(startIndex),
      resolve: resolveWait,
    };
    waiter.timer = setTimeout(() => {
      frameWaiters.delete(waiter);
      rejectWait(new Error(`Timed out waiting for ${label}; frames=${allFrames.length}`));
    }, timeoutMs);
    frameWaiters.add(waiter);
  });
}
function handleFrame(frame) {
  const index = allFrames.length;
  allFrames.push(frame);
  if (frame.type === "response" && typeof frame.id === "string") {
    const waiter = pending.get(frame.id);
    if (waiter) {
      pending.delete(frame.id);
      waiter.resolve(frame);
    }
  } else if (frame.type === "extension_ui_request" && frame.method === "notify") {
    try {
      const payload = JSON.parse(frame.message);
      if (payload && typeof payload === "object" && payload.__picotLeaf) {
        leafMarkers.push({ index, marker: payload.__picotLeaf, frame });
      } else if (
        payload &&
        typeof payload === "object" &&
        typeof payload.__picotConfig === "string"
      ) {
        configResponses.set(payload.__picotConfig, { index, payload });
      }
    } catch {
      // Non-JSON notify payloads (extension diagnostics) are ignored.
    }
  } else if (frame.type !== "extension_ui_request" && frame.type !== "response") {
    rpcEvents.push({ index, event: frame });
  }
  notifyWaiters();
}
const reader = (async () => {
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    stdoutBuffer += decoder.decode(chunk, { stream: true });
    for (;;) {
      const newline = stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch (error) {
        throw new Error(`Non-JSON Pi RPC frame: ${line.slice(0, 200)} (${error})`);
      }
      handleFrame(frame);
    }
  }
})();
const stderrChunks = [];
const stderrReader = (async () => {
  const decoder = new TextDecoder();
  for await (const chunk of child.stderr) {
    stderrChunks.push(decoder.decode(chunk, { stream: true }));
  }
})();

function request(command, timeoutMs = 20_000) {
  const id = `smoke-${nextRequest++}`;
  const frame = { id, ...command };
  child.stdin.write(`${JSON.stringify(frame)}\n`);
  return new Promise((resolveRequest, rejectRequest) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      rejectRequest(new Error(`Timed out waiting for response to ${command.type}`));
    }, timeoutMs);
    pending.set(id, {
      resolve(value) {
        clearTimeout(timer);
        resolveRequest(value);
      },
    });
  });
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function promptAndSettle(text) {
  const start = allFrames.length;
  const response = await request({ type: "prompt", message: text });
  assert(response.success === true, `prompt failed: ${JSON.stringify(response)}`);
  await waitFor(
    "agent_settled",
    () => rpcEvents.find((item) => item.index >= start && item.event.type === "agent_settled"),
    30_000,
    start,
  );
  return response;
}
async function navigateTree(targetId, configId) {
  const start = allFrames.length;
  const response = await request({
    type: "prompt",
    message: `/picot-config ${JSON.stringify({
      id: configId,
      op: "navigate_tree",
      params: { targetId, summarize: false },
    })}`,
  });
  assert(response.success === true, `navigate_tree prompt failed: ${JSON.stringify(response)}`);
  const config = await waitFor(
    `navigate_tree config response ${configId}`,
    () => configResponses.get(configId),
    20_000,
    start,
  );
  return config.payload;
}
function diskEntries(file) {
  const raw = readFileSync(file, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.type !== "session");
}
function markersOf(reason, startIndex = 0) {
  return leafMarkers.filter((item) => item.index >= startIndex && item.marker.reason === reason);
}
function assertSamePath(actual, expected, label) {
  assert(
    actual && resolve(actual) === resolve(expected),
    `${label}: expected ${expected}, got ${actual}`,
  );
}
function fileState(file) {
  const stat = statSync(file);
  return { size: stat.size, content: readFileSync(file, "utf8") };
}

const evidence = {
  piVersion,
  workspace,
  sessionFile,
  turnEnd: [],
  navigation: [],
  identity: [],
  probes: null,
};
try {
  // 1. Session startup on the legacy file: Pi 1.10 records the startup
  // thinking entry before binding extensions, so the anchor is known and the
  // on-disk tail equals the reported leaf.
  const startupMarker = await waitFor(
    "startup session_start leaf marker",
    () => leafMarkers.find((item) => item.marker.reason === "session_start"),
    20_000,
  );
  const startup = startupMarker.marker;
  assertSamePath(startup.sessionFile, sessionFile, "startup sessionFile");
  assert(startup.sessionId === "smoke-session", `startup sessionId: ${JSON.stringify(startup)}`);
  const startupEntries = diskEntries(sessionFile);
  const startupThinking = startupEntries.at(-1);
  assert(
    startupThinking?.type === "thinking_level_change",
    `Pi 1.10 startup must append a thinking entry: ${JSON.stringify(startupEntries)}`,
  );
  assert(
    startup.leafId === startupThinking.id,
    `startup leaf must equal disk tail: ${JSON.stringify(startup)} disk=${startupThinking.id}`,
  );
  evidence.startup = {
    marker: startup,
    diskEntryTypes: startupEntries.map((entry) => entry.type),
  };
  const state0 = await request({ type: "get_state" });
  assert(state0.success === true, `get_state: ${JSON.stringify(state0)}`);
  assertSamePath(state0.data.sessionFile, sessionFile, "get_state sessionFile");
  assert(
    state0.data.sessionId === "smoke-session",
    `get_state sessionId: ${JSON.stringify(state0.data)}`,
  );

  // 2. Ordinary turn: tool call + tool result + final assistant.
  const prompt1Start = allFrames.length;
  await promptAndSettle("use-tool smoke-nonce-1");
  const turnEndMarkers1 = markersOf("turn_end", prompt1Start).map((item) => item.marker);
  assert(
    turnEndMarkers1.length === 2,
    `expected two turn_end markers, got ${JSON.stringify(turnEndMarkers1)}`,
  );
  const entries1 = diskEntries(sessionFile);
  const user1 = entries1.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "user" &&
      JSON.stringify(entry.message.content).includes("smoke-nonce-1"),
  );
  const entryById = new Map(entries1.map((entry) => [entry.id, entry]));
  const ancestorIds = (entry) => {
    const ids = [];
    let current = entry;
    const seen = new Set();
    while (current?.parentId && !seen.has(current.parentId)) {
      seen.add(current.parentId);
      current = entryById.get(current.parentId);
      if (current) ids.push(current.id);
    }
    return ids;
  };
  const systemEntry = entries1.find(
    (entry) => entry.type === "message" && entry.message?.role === "system",
  );
  assert(
    user1 &&
      systemEntry &&
      systemEntry.parentId === startupThinking.id &&
      user1.parentId === systemEntry.id,
    `first prompt user chain: ${JSON.stringify(entries1.map((entry) => [entry.id, entry.parentId, entry.message?.role]))}`,
  );
  const assistantTool = entries1.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      entry.message?.stopReason === "toolUse",
  );
  assert(
    assistantTool && assistantTool.parentId === user1.id,
    `assistant tool call parent: ${JSON.stringify(entries1.map((entry) => [entry.id, entry.parentId]))}`,
  );
  const toolResult = entries1.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "toolResult" &&
      entry.message?.toolCallId === "call_smoke_1",
  );
  assert(
    toolResult && toolResult.parentId === assistantTool.id,
    `tool result parent: ${JSON.stringify(entries1.map((entry) => [entry.id, entry.parentId]))}`,
  );
  const finalAssistant1 = entries1.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      entry.message?.stopReason === "stop" &&
      JSON.stringify(entry.message.content).includes("final: smoke-nonce-1"),
  );
  assert(
    finalAssistant1 && finalAssistant1.parentId === toolResult.id,
    `final assistant parent: ${JSON.stringify(entries1.map((entry) => [entry.id, entry.parentId]))}`,
  );
  assert(
    ancestorIds(finalAssistant1).includes("seed-user"),
    "first turn stays on the seeded branch",
  );
  const [toolTurnMarker, finalTurnMarker] = turnEndMarkers1;
  assert(
    toolTurnMarker.messageEntryId === assistantTool.id,
    `turn_end tool messageEntryId: ${JSON.stringify(toolTurnMarker)}`,
  );
  assert(
    JSON.stringify(toolTurnMarker.toolResultEntryIds) === JSON.stringify([toolResult.id]),
    `turn_end toolResultEntryIds: ${JSON.stringify(toolTurnMarker)}`,
  );
  assert(
    toolTurnMarker.checkpointLeafId === toolResult.id,
    `checkpoint leaf after tool result: ${JSON.stringify(toolTurnMarker)}`,
  );
  assert(
    toolTurnMarker.leafId === toolResult.id,
    `turn_end leafId after tool result: ${JSON.stringify(toolTurnMarker)}`,
  );
  assert(
    finalTurnMarker.messageEntryId === finalAssistant1.id,
    `final turn_end messageEntryId: ${JSON.stringify(finalTurnMarker)}`,
  );
  assert(
    Array.isArray(finalTurnMarker.toolResultEntryIds) &&
      finalTurnMarker.toolResultEntryIds.length === 0,
    `final turn_end toolResultEntryIds must be empty: ${JSON.stringify(finalTurnMarker)}`,
  );
  assert(
    finalTurnMarker.checkpointLeafId === finalAssistant1.id,
    `final checkpoint leaf: ${JSON.stringify(finalTurnMarker)}`,
  );
  assertSamePath(toolTurnMarker.sessionFile, sessionFile, "turn_end sessionFile");
  assert(
    toolTurnMarker.sessionId === "smoke-session",
    `turn_end sessionId: ${JSON.stringify(toolTurnMarker)}`,
  );
  evidence.turnEnd.push({ toolTurn: toolTurnMarker, finalTurn: finalTurnMarker });

  // 3. Resume/Edit navigate_tree cancel: no leaf move, no write, no session_tree marker.
  const arm = await request({ type: "prompt", message: "/picot-smoke-arm-cancel-tree" });
  assert(arm.success === true, `arm cancel failed: ${JSON.stringify(arm)}`);
  const beforeCancel = fileState(sessionFile);
  const cancelStart = allFrames.length;
  const cancelled = await navigateTree("seed-user", "nav-cancel");
  assert(cancelled.ok === true, `cancel navigate config: ${JSON.stringify(cancelled)}`);
  assert(
    cancelled.data?.cancelled === true,
    `navigate_tree cancel must report cancelled: ${JSON.stringify(cancelled)}`,
  );
  assert(
    cancelled.data?.leafId === finalAssistant1.id,
    `cancel must keep leaf: ${JSON.stringify(cancelled)}`,
  );
  assert(
    markersOf("session_tree", cancelStart).length === 0,
    "cancelled navigation must not emit session_tree",
  );
  assert(
    fileState(sessionFile).content === beforeCancel.content,
    "cancelled navigation must not write the session",
  );
  evidence.navigation.push({ step: "cancel", response: cancelled.data });

  // 4. Successful Resume/Edit of the seeded root user: explicit null leaf, no write.
  const successStart = allFrames.length;
  const moved = await navigateTree("seed-user", "nav-root");
  assert(moved.ok === true, `navigate root config: ${JSON.stringify(moved)}`);
  assert(moved.data?.cancelled === false, `navigate root must succeed: ${JSON.stringify(moved)}`);
  assert(
    moved.data?.leafId === null && moved.data?.leafState === "null",
    `navigate root leaf: ${JSON.stringify(moved)}`,
  );
  const treeMarkers = markersOf("session_tree", successStart);
  assert(
    treeMarkers.length === 1,
    `one session_tree marker expected: ${JSON.stringify(treeMarkers)}`,
  );
  assert(
    treeMarkers[0].marker.leafId === null,
    `session_tree marker leaf null: ${JSON.stringify(treeMarkers[0].marker)}`,
  );
  assert(
    fileState(sessionFile).content === beforeCancel.content,
    "successful navigation must not write the session",
  );
  evidence.navigation.push({ step: "root", response: moved.data, marker: treeMarkers[0].marker });

  // 5. Second prompt on the null leaf creates a second root branch.
  const prompt2Start = allFrames.length;
  await promptAndSettle("branch-two smoke-nonce-2");
  const turnEnd2 = markersOf("turn_end", prompt2Start).map((item) => item.marker);
  assert(turnEnd2.length === 1, `branch-two turn_end count: ${JSON.stringify(turnEnd2)}`);
  const entries2 = diskEntries(sessionFile);
  const user2 = entries2.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "user" &&
      JSON.stringify(entry.message.content).includes("smoke-nonce-2"),
  );
  const map2 = new Map(entries2.map((entry) => [entry.id, entry]));
  let user2Root = user2;
  const seen2 = new Set();
  while (user2Root?.parentId && !seen2.has(user2Root.parentId)) {
    seen2.add(user2Root.parentId);
    user2Root = map2.get(user2Root.parentId);
  }
  assert(
    user2 && user2Root && user2Root.parentId === null && user2Root.id !== "seed-user",
    `second prompt must start a new root branch from the null leaf: user=${JSON.stringify(user2)} root=${JSON.stringify(user2Root)}`,
  );
  assert(
    user2Root.id !== user1.id && user2Root.message?.role === "system",
    `new branch root must be the new run's system entry: ${JSON.stringify(user2Root)}`,
  );
  const assistant2 = entries2.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      JSON.stringify(entry.message.content).includes("smoke-nonce-2"),
  );
  assert(
    assistant2 && assistant2.parentId === user2.id,
    `assistant2 parent: ${JSON.stringify(assistant2)}`,
  );
  assert(
    turnEnd2[0].messageEntryId === assistant2.id,
    `branch-two messageEntryId: ${JSON.stringify(turnEnd2[0])}`,
  );
  assert(
    turnEnd2[0].checkpointLeafId === assistant2.id,
    `branch-two checkpoint: ${JSON.stringify(turnEnd2[0])}`,
  );

  // 6. Cross-branch navigation to the first turn's final assistant entry.
  const crossStart = allFrames.length;
  const cross = await navigateTree(finalAssistant1.id, "nav-old-branch");
  assert(
    cross.ok === true && cross.data?.cancelled === false,
    `cross-branch navigate: ${JSON.stringify(cross)}`,
  );
  assert(cross.data?.leafId === finalAssistant1.id, `cross-branch leaf: ${JSON.stringify(cross)}`);
  const crossMarkers = markersOf("session_tree", crossStart);
  assert(
    crossMarkers.length === 1 && crossMarkers[0].marker.leafId === finalAssistant1.id,
    `cross-branch marker: ${JSON.stringify(crossMarkers)}`,
  );
  evidence.navigation.push({
    step: "cross-branch",
    response: cross.data,
    marker: crossMarkers[0].marker,
  });

  // 7. Third prompt appends to the old branch (fork entry with non-null parent).
  const prompt3Start = allFrames.length;
  await promptAndSettle("branch-three smoke-nonce-3");
  const entries3 = diskEntries(sessionFile);
  const user3 = entries3.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "user" &&
      JSON.stringify(entry.message.content).includes("smoke-nonce-3"),
  );
  const assistant3 = entries3.find(
    (entry) =>
      entry.type === "message" &&
      entry.message?.role === "assistant" &&
      JSON.stringify(entry.message.content).includes("smoke-nonce-3"),
  );
  assert(
    user3 && user3.parentId === finalAssistant1.id,
    `user3 parent must be first branch assistant: ${JSON.stringify(user3)}`,
  );
  assert(
    assistant3 && assistant3.parentId === user3.id,
    `assistant3 parent: ${JSON.stringify(assistant3)} entries=${JSON.stringify(entries3.map((entry) => [entry.id, entry.parentId, entry.message?.role, JSON.stringify(entry.message?.content ?? "").slice(0, 120)]))}`,
  );
  const turnEnd3 = markersOf("turn_end", prompt3Start).map((item) => item.marker);
  assert(
    turnEnd3.length === 1 && turnEnd3[0].messageEntryId === assistant3.id,
    `branch-three turn_end: ${JSON.stringify(turnEnd3)}`,
  );

  // 8. Fork: same process, new session file/session id, leaf at the fork point.
  const originalBeforeFork = fileState(sessionFile);
  const forkStart = allFrames.length;
  const forkResponse = await request({ type: "fork", entryId: user3.id });
  assert(
    forkResponse.success === true && forkResponse.data?.cancelled === false,
    `fork: ${JSON.stringify(forkResponse)}`,
  );
  const forkMarker = await waitFor(
    "fork session_start marker",
    () =>
      markersOf("session_start", forkStart).find((item) => item.marker.reason === "session_start"),
    20_000,
    forkStart,
  );
  const forkLeaf = forkMarker.marker;
  assert(
    forkLeaf.leafId === finalAssistant1.id,
    `fork leaf at user3 parent: ${JSON.stringify(forkLeaf)}`,
  );
  assert(
    forkLeaf.sessionFile && resolve(forkLeaf.sessionFile) !== resolve(sessionFile),
    `fork must change file: ${JSON.stringify(forkLeaf)}`,
  );
  assert(
    forkLeaf.sessionId && forkLeaf.sessionId !== "smoke-session",
    `fork must change session id: ${JSON.stringify(forkLeaf)}`,
  );
  assert(existsSync(forkLeaf.sessionFile), `fork file must exist on disk: ${forkLeaf.sessionFile}`);
  const forkEntries = diskEntries(forkLeaf.sessionFile);
  assert(
    forkEntries.at(-1).id === finalAssistant1.id,
    `fork file leaf must be fork point: ${JSON.stringify(forkEntries.map((entry) => entry.id))}`,
  );
  assert(
    forkEntries.length ===
      entries3.filter(
        (entry) =>
          ancestorIds(finalAssistant1).includes(entry.id) || entry.id === finalAssistant1.id,
      ).length,
    `fork file must contain exactly the active path through the fork point: ${JSON.stringify(forkEntries.map((entry) => entry.id))}`,
  );
  assert(
    fileState(sessionFile).content === originalBeforeFork.content,
    "fork must not mutate the original session file",
  );
  evidence.identity.push({
    step: "fork",
    marker: forkLeaf,
    diskIds: forkEntries.map((entry) => entry.id),
  });

  // 9. Clone: same process, another new file/session id, leaf stays at current leaf.
  const cloneStart = allFrames.length;
  const cloneResponse = await request({ type: "clone" });
  assert(
    cloneResponse.success === true && cloneResponse.data?.cancelled === false,
    `clone: ${JSON.stringify(cloneResponse)}`,
  );
  const cloneMarker = await waitFor(
    "clone session_start marker",
    () =>
      markersOf("session_start", cloneStart).find((item) => item.marker.reason === "session_start"),
    20_000,
    cloneStart,
  );
  const cloneLeaf = cloneMarker.marker;
  assert(cloneLeaf.leafId === finalAssistant1.id, `clone leaf: ${JSON.stringify(cloneLeaf)}`);
  assert(
    cloneLeaf.sessionFile && resolve(cloneLeaf.sessionFile) !== resolve(forkLeaf.sessionFile),
    `clone must change file again: ${JSON.stringify(cloneLeaf)}`,
  );
  assert(
    cloneLeaf.sessionId && cloneLeaf.sessionId !== forkLeaf.sessionId,
    `clone must change session id again: ${JSON.stringify(cloneLeaf)}`,
  );
  assert(existsSync(cloneLeaf.sessionFile), `clone file must exist: ${cloneLeaf.sessionFile}`);
  evidence.identity.push({ step: "clone", marker: cloneLeaf });

  // 10. Switch back to the original session file: leaf recalculates from that file.
  const switchStart = allFrames.length;
  const switchResponse = await request({ type: "switch_session", sessionPath: sessionFile });
  assert(
    switchResponse.success === true && switchResponse.data?.cancelled === false,
    `switch_session: ${JSON.stringify(switchResponse)}`,
  );
  const switchMarker = await waitFor(
    "switch_session session_start marker",
    () =>
      markersOf("session_start", switchStart).find(
        (item) => item.marker.reason === "session_start",
      ),
    20_000,
    switchStart,
  );
  const switchLeaf = switchMarker.marker;
  assertSamePath(switchLeaf.sessionFile, sessionFile, "switch sessionFile");
  assert(
    switchLeaf.sessionId === "smoke-session",
    `switch sessionId: ${JSON.stringify(switchLeaf)}`,
  );
  assert(
    switchLeaf.leafId === assistant3.id,
    `switch leaf must be original file tail: ${JSON.stringify(switchLeaf)}`,
  );
  evidence.identity.push({ step: "switch", marker: switchLeaf });

  // 11. New session: new file identity, explicit null leaf, file not written yet.
  const newStart = allFrames.length;
  const newResponse = await request({ type: "new_session" });
  assert(newResponse.success === true, `new_session: ${JSON.stringify(newResponse)}`);
  const newMarker = await waitFor(
    "new_session session_start marker",
    () =>
      markersOf("session_start", newStart).find((item) => item.marker.reason === "session_start"),
    20_000,
    newStart,
  );
  const newLeaf = newMarker.marker;
  assert(
    newLeaf.sessionId && newLeaf.sessionId !== "smoke-session",
    `new session id: ${JSON.stringify(newLeaf)}`,
  );
  assert(
    newLeaf.sessionFile && resolve(newLeaf.sessionFile) !== resolve(sessionFile),
    `new session file: ${JSON.stringify(newLeaf)}`,
  );
  assert(
    !existsSync(newLeaf.sessionFile),
    `new empty session file must stay lazy: ${newLeaf.sessionFile}`,
  );
  evidence.identity.push({ step: "new", marker: newLeaf });

  // 12. Fork on the first user entry: new empty branch/file identity.
  const switchBackStart = allFrames.length;
  const switchBack = await request({ type: "switch_session", sessionPath: sessionFile });
  assert(
    switchBack.success === true && switchBack.data?.cancelled === false,
    `switch back: ${JSON.stringify(switchBack)}`,
  );
  await waitFor(
    "switch back marker",
    () =>
      markersOf("session_start", switchBackStart).find(
        (item) => item.marker.reason === "session_start",
      ),
    20_000,
    switchBackStart,
  );
  const emptyForkStart = allFrames.length;
  const emptyFork = await request({ type: "fork", entryId: "seed-user" });
  assert(
    emptyFork.success === true && emptyFork.data?.cancelled === false,
    `empty fork: ${JSON.stringify(emptyFork)}`,
  );
  const emptyForkMarker = await waitFor(
    "empty fork marker",
    () =>
      markersOf("session_start", emptyForkStart).find(
        (item) => item.marker.reason === "session_start",
      ),
    20_000,
    emptyForkStart,
  );
  const emptyForkLeaf = emptyForkMarker.marker;
  assert(
    emptyForkLeaf.sessionFile && resolve(emptyForkLeaf.sessionFile) !== resolve(sessionFile),
    `empty fork file: ${JSON.stringify(emptyForkLeaf)}`,
  );
  assert(
    !existsSync(emptyForkLeaf.sessionFile),
    `empty fork file must stay lazy until first message: ${emptyForkLeaf.sessionFile}`,
  );
  evidence.identity.push({ step: "empty-fork", marker: emptyForkLeaf });

  // Probe assertions: message_end handlers always run before persistence.
  const probes = readFileSync(probeLog, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  const messageEnds = probes.filter((probe) => probe.event === "message_end");
  assert(messageEnds.length >= 6, `expected message_end probes, got ${messageEnds.length}`);
  const finalEntries = diskEntries(sessionFile);
  for (const probe of messageEnds) {
    assert(probe.disk?.exists, `message_end disk snapshot missing: ${JSON.stringify(probe)}`);
    const currentEntries = finalEntries.filter(
      (entry) =>
        entry.type === "message" &&
        entry.message?.role === probe.role &&
        (entry.parentId ?? null) === (probe.leaf ?? null),
    );
    assert(
      currentEntries.length >= 1,
      `message_end probe did not map to a persisted entry (${probe.role}): ${JSON.stringify(probe)}`,
    );
    const persistedIds = new Set(probe.disk.entries.map((entry) => entry.id));
    for (const entry of currentEntries) {
      assert(
        !persistedIds.has(entry.id),
        `message_end must precede persistence (${probe.role} ${entry.id} already on disk): ${JSON.stringify(probe)}`,
      );
    }
  }
  const turnEndProbes = probes.filter((probe) => probe.event === "turn_end");
  assert(turnEndProbes.length >= 4, `expected turn_end probes, got ${turnEndProbes.length}`);
  for (const probe of turnEndProbes) {
    assert(probe.messageEntryId, `turn_end event missing messageEntryId: ${JSON.stringify(probe)}`);
    const ids = new Set(probe.disk.entries.map((entry) => entry.id));
    assert(
      ids.has(probe.messageEntryId),
      `turn_end messageEntryId not persisted: ${JSON.stringify(probe)}`,
    );
    for (const id of probe.toolResultEntryIds) {
      assert(ids.has(id), `turn_end toolResultEntryId not persisted: ${JSON.stringify(probe)}`);
    }
    assert(
      probe.disk.lastId === probe.leaf,
      `turn_end disk last entry must equal current leaf: ${JSON.stringify(probe)}`,
    );
    assert(
      probe.leaf === probe.disk.lastId,
      `turn_end leaf must follow persisted tail: ${JSON.stringify(probe)}`,
    );
  }
  assert(
    !probes.some((probe) => probe.disk?.entries?.some((entry) => entry.type === "session_info")),
    "unexpected session_info entry (auto title should have been refused)",
  );
  evidence.probes = {
    messageEndCount: messageEnds.length,
    turnEndCount: turnEndProbes.length,
    sequence: probes.map((probe) => probe.event),
    modelLog,
  };

  console.log(
    JSON.stringify(
      {
        ok: true,
        piVersion,
        modelRequests,
        turnEndProbes: turnEndProbes.length,
        messageEndProbes: messageEnds.length,
        identitySteps: evidence.identity.map((step) => step.step),
        navigationSteps: evidence.navigation.map((step) => step.step),
      },
      null,
      2,
    ),
  );
  if (process.argv.includes("--dump")) {
    console.log(JSON.stringify(evidence, null, 2));
  }
} catch (error) {
  console.error(`smoke-pi-rpc-interleave failed: ${error instanceof Error ? error.stack : error}`);
  if (stdoutBuffer) console.error(`stdout tail: ${stdoutBuffer.slice(-500)}`);
  const stderr = stderrChunks.join("");
  if (stderr) console.error(`stderr tail: ${stderr.slice(-1500)}`);
  process.exitCode = 1;
} finally {
  try {
    child.stdin.end();
  } catch {
    // already closed
  }
  const killTimer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      // already gone
    }
  }, 5000);
  await Promise.race([child.exited, new Promise((resolveWait) => setTimeout(resolveWait, 8000))]);
  clearTimeout(killTimer);
  await Promise.race([
    reader.catch(() => {}),
    new Promise((resolveWait) => setTimeout(resolveWait, 2000)),
  ]);
  await Promise.race([
    stderrReader.catch(() => {}),
    new Promise((resolveWait) => setTimeout(resolveWait, 2000)),
  ]);
  modelServer.stop(true);
  await rm(temp, { recursive: true, force: true });
}
