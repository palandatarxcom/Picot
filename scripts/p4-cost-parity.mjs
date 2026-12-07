// ABOUTME: P4 cost parity harness — session-breakdown口径 payload vs native Rust payload on identical JSONL fixtures.
// Usage: bun scripts/p4-cost-parity.mjs <sessionsRoot> <currentRoot> <paramsJson> <nowIso>
// Prints the payload JSON for the fixture tree; the Rust test compares it
// field-by-field against cost_compat::scan_compat_cost_dashboard.
// Parse/enumeration口径 mirrors datarx-essential extensions/session-breakdown.ts
// (itself ported from mitsuhiko/agent-stuff): provider/model keys, faux-model
// filtering, local calendar-day windows bucketed by session start day, and a
// recursive walk that excludes subagent-artifacts transcript copies.

import { createReadStream, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { buildCostDashboardPayload } from "../extensions/cost-dashboard-data.ts";

const [sessionsRoot, currentRootRaw, paramsJson, nowIso] = process.argv.slice(2);
if (!sessionsRoot || !currentRootRaw || !paramsJson || !nowIso) {
  console.error("usage: p4-cost-parity.mjs <sessionsRoot> <currentRoot> <paramsJson> <nowIso>");
  process.exit(2);
}
const currentRoot = realpathSync(currentRootRaw);
let params;
try {
  params = JSON.parse(paramsJson);
} catch (error) {
  console.error(`invalid paramsJson: ${error.message}`);
  process.exit(2);
}
params.from = new Date(params.from);
params.to = new Date(params.to);
// Legacy serveCostDashboard consumes models as a Set.
params.models = new Set(Array.isArray(params.models) ? params.models : []);

function localDayKey(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

const fromDayKey = localDayKey(params.from);
const toDayKey = localDayKey(params.to);

// Mirrors session-breakdown.ts parseSessionStartFromFilename:
// "2026-02-02T21-52-28-774Z_<uuid>.jsonl" carries the session start date.
function parseSessionStartFromFilename(name) {
  const m = name.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/);
  if (!m) return null;
  const iso = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date : null;
}

// Mirrors session-breakdown.ts walkSessionFiles: recursive *.jsonl walk with a
// filename start-date pre-filter (mtime fallback) against the window start.
// subagent-artifacts transcript copies duplicate their run session and are
// excluded to avoid double counting.
function walkSessionFiles(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "subagent-artifacts") continue;
        stack.push(p);
        continue;
      }
      if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
      const startedAt = parseSessionStartFromFilename(ent.name);
      const candidateDay = startedAt ? localDayKey(startedAt) : localDayKey(statSync(p).mtime);
      if (candidateDay >= fromDayKey) out.push(p);
    }
  }
  return out;
}

// pi-ai's test/mock provider registers api "faux:<random>", provider "faux",
// model ids "faux-1"; its token estimates are synthetic.
function isFauxModelReference(parts) {
  const api = typeof parts.api === "string" ? parts.api.trim().toLowerCase() : "";
  if (api === "faux" || api.startsWith("faux:")) return true;
  const provider = typeof parts.provider === "string" ? parts.provider.trim().toLowerCase() : "";
  if (provider === "faux") return true;
  const model = (parts.model ?? parts.modelId ?? "").toString().trim().toLowerCase();
  return model === "faux" || model.startsWith("faux-");
}

// Mirrors session-breakdown.ts modelKeyFromParts: "provider/model", falling
// back to the single non-empty part.
function modelKeyFromParts(provider, model) {
  const p = typeof provider === "string" ? provider.trim() : "";
  const m = typeof model === "string" ? model.trim() : "";
  if (!p && !m) return null;
  if (!p) return m;
  if (!m) return p;
  return `${p}/${m}`;
}

function extractProviderModelAndUsage(obj) {
  const msg = obj?.message;
  return {
    api: obj?.api ?? msg?.api,
    provider: obj?.provider ?? msg?.provider,
    model: obj?.model ?? msg?.model,
    modelId: obj?.modelId ?? msg?.modelId,
    usage: obj?.usage ?? msg?.usage,
  };
}

function extractTokensTotal(usage) {
  if (!usage) return 0;
  const total = usage.totalTokens;
  if (typeof total === "number" && Number.isFinite(total)) return total;
  const input = Number(usage.input || 0);
  const output = Number(usage.output || 0);
  const cacheRead = Number(usage.cacheRead || 0);
  return input + output + cacheRead;
}

function extractCostTotal(usage) {
  if (!usage) return 0;
  const cost = usage.cost;
  if (typeof cost === "number") return Number.isFinite(cost) ? cost : 0;
  const total = cost?.total;
  if (typeof total === "number") return Number.isFinite(total) ? total : 0;
  if (typeof total === "string") {
    const n = Number(total);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

async function parseSessionMetrics(filePath) {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const data = {
    id: "",
    title: "",
    cwd: "",
    timestamp: null,
    model: "unknown",
    messages: 0,
    totalCost: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolCostByName: {},
    modelsUsed: new Set(),
    costByModel: new Map(),
    messagesByModel: new Map(),
    tokensByModel: new Map(),
  };
  let currentModel = null;
  let currentModelIsFaux = false;
  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "session") {
      data.id = entry.id || data.id;
      data.cwd = entry.cwd || data.cwd;
      if (entry.timestamp) {
        const ts = new Date(entry.timestamp);
        if (!Number.isNaN(ts.getTime())) data.timestamp = ts;
      }
      continue;
    }
    if (entry.type === "session_info" && entry.name) {
      data.title = entry.name;
      continue;
    }
    if (entry.type === "model_change") {
      if (
        isFauxModelReference({ api: entry.api, provider: entry.provider, modelId: entry.modelId })
      ) {
        currentModel = null;
        currentModelIsFaux = true;
        continue;
      }
      const mk = modelKeyFromParts(entry.provider, entry.modelId);
      currentModel = mk;
      currentModelIsFaux = false;
      if (mk) data.modelsUsed.add(mk);
      continue;
    }
    if (entry.type !== "message") continue;

    const { api, provider, model, modelId, usage } = extractProviderModelAndUsage(entry);
    const explicitMk = modelKeyFromParts(provider, model) ?? modelKeyFromParts(provider, modelId);
    if (isFauxModelReference({ api, provider, model, modelId })) {
      currentModel = null;
      currentModelIsFaux = true;
      continue;
    }
    if (!explicitMk && currentModelIsFaux) continue;
    const mk = explicitMk ?? currentModel ?? "unknown";
    if (explicitMk) currentModel = mk;
    data.model = mk;
    data.modelsUsed.add(mk);

    data.messages += 1;
    data.messagesByModel.set(mk, (data.messagesByModel.get(mk) ?? 0) + 1);
    if (entry.message?.role === "user") data.userMessages += 1;
    if (entry.message?.role === "assistant") data.assistantMessages += 1;

    data.inputTokens += Number(usage?.input || 0);
    data.outputTokens += Number(usage?.output || 0);
    data.cacheRead += Number(usage?.cacheRead || 0);
    data.cacheWrite += Number(usage?.cacheWrite || 0);
    const tok = extractTokensTotal(usage);
    if (tok > 0) {
      data.tokensByModel.set(mk, (data.tokensByModel.get(mk) ?? 0) + tok);
    }
    const cost = extractCostTotal(usage);
    if (cost > 0) {
      data.totalCost += cost;
      data.costByModel.set(mk, (data.costByModel.get(mk) ?? 0) + cost);
    }

    if (entry.message?.role !== "assistant") continue;
    const msg = entry.message;
    const toolCalls = Array.isArray(msg.content)
      ? msg.content.filter((b) => b?.type === "toolCall" && typeof b?.name === "string")
      : [];
    data.toolCalls += toolCalls.length;
    if (toolCalls.length > 0 && cost > 0) {
      const perToolCost = cost / toolCalls.length;
      for (const toolCall of toolCalls) {
        data.toolCostByName[toolCall.name] =
          (data.toolCostByName[toolCall.name] || 0) + perToolCost;
      }
    }
  }
  return data;
}

function mapToObject(map) {
  return Object.fromEntries(map instanceof Map ? map : Object.entries(map || {}));
}

const sessions = [];
for (const filePath of walkSessionFiles(sessionsRoot)) {
  const parsed = await parseSessionMetrics(filePath);
  // Admission mirrors session-breakdown.ts: needs a start time and at least
  // one signal; the id check keeps the native contract (real sessions always
  // carry a session header line).
  const hasSignal =
    parsed.messages > 0 || parsed.modelsUsed.size > 0 || parsed.tokens > 0 || parsed.totalCost > 0;
  if (!parsed.id || !parsed.timestamp || !hasSignal) continue;

  const sessionDay = localDayKey(parsed.timestamp);
  if (sessionDay < fromDayKey || sessionDay > toDayKey) continue;

  const sessionCwdResolved = (() => {
    try {
      return parsed.cwd ? realpathSync(parsed.cwd) : "";
    } catch {
      return parsed.cwd ? path.resolve(parsed.cwd) : "";
    }
  })();
  if (params.scope === "current" && sessionCwdResolved && sessionCwdResolved !== currentRoot) {
    continue;
  }
  if (
    params.models.size > 0 &&
    ![...parsed.modelsUsed].some((mk) => params.models.has(mk)) &&
    !params.models.has(parsed.model)
  ) {
    continue;
  }
  sessions.push({
    id: parsed.id,
    title: parsed.title || "Untitled",
    workspace: parsed.cwd || "",
    model: parsed.model || "unknown",
    time: parsed.timestamp.toISOString(),
    totalCost: parsed.totalCost,
    messages: parsed.messages,
    inputTokens: parsed.inputTokens,
    outputTokens: parsed.outputTokens,
    cacheRead: parsed.cacheRead,
    cacheWrite: parsed.cacheWrite,
    totalTokens: parsed.inputTokens + parsed.outputTokens + parsed.cacheRead,
    modelsUsed: [...parsed.modelsUsed],
    costByModel: mapToObject(parsed.costByModel),
    messagesByModel: mapToObject(parsed.messagesByModel),
    tokensByModel: mapToObject(parsed.tokensByModel),
    toolCalls: parsed.toolCalls,
    userMessages: parsed.userMessages,
    assistantMessages: parsed.assistantMessages,
    costPerUserMessage:
      parsed.userMessages > 0 ? parsed.totalCost / parsed.userMessages : parsed.totalCost,
    toolCostByName: parsed.toolCostByName || {},
  });
}

const payload = buildCostDashboardPayload(sessions, params, new Date(nowIso));
process.stdout.write(JSON.stringify(payload));
