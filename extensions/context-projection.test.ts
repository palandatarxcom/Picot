import { describe, expect, it } from "vitest";
import {
  buildContextProjection,
  CONTEXT_PROJECTION_MAX_BLOCKS,
  CONTEXT_PROJECTION_MAX_CHARS,
  CONTEXT_PROJECTION_MAX_ENTRIES,
  collectContextBudget,
  collectContextProjection,
  createContextReceiptTracker,
} from "./context-projection";

const model = { provider: "acme", id: "m1" };

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    systemPrompt: "SYSTEM PROMPT",
    activeToolNames: [] as string[],
    allTools: [] as unknown[],
    projection: { entries: [], messages: [] },
    sessionId: "sess-1",
    sessionFile: "/tmp/sess-1.jsonl",
    leafId: "leaf-1",
    currentModel: model,
    now: 1_700_000_000_000,
    ...overrides,
  };
}

function toolResult(text: string) {
  return {
    role: "toolResult",
    toolCallId: "c1",
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 1,
  };
}

describe("context projection breakdown", () => {
  it("counts the current system prompt once and skips history system checkpoints", () => {
    const result = buildContextProjection(
      baseInput({
        systemPrompt: "SYS-0123456789",
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [{ role: "system", content: "SYS-0123456789" }],
            },
            {
              sourceEntry: { id: "e2", type: "message" },
              messages: [{ role: "user", content: "hi" }],
            },
            {
              sourceEntry: { id: "e3", type: "compaction" },
              messages: [
                { role: "system", content: "SYS-0123456789" },
                { role: "compactionSummary", summary: "sum", tokensBefore: 100, timestamp: 1 },
              ],
            },
          ],
          messages: [],
        },
      }),
    );

    expect(result.system).toMatchObject({ status: "ok", chars: 14, tokens: 4 });
    expect(result.history).toMatchObject({ status: "ok", chars: 5, tokens: 1 });
    expect(result.history.chars).toBe("hi".length + "sum".length);
  });

  it("keeps tool definitions separate from tool results and formats compact schema JSON", () => {
    const tools = [
      {
        name: "read",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
      {
        name: "mcp__docs__search",
        description: "Search docs",
        parameters: { type: "object", properties: { q: { type: "string" } } },
      },
    ];
    const expectedJson = tools
      .map((tool) =>
        JSON.stringify({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        }),
      )
      .join("");
    const result = buildContextProjection(
      baseInput({
        activeToolNames: ["read", "mcp__docs__search"],
        allTools: tools,
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [toolResult("result text")],
            },
          ],
          messages: [],
        },
      }),
    );

    expect(result.tools).toMatchObject({
      status: "ok",
      chars: expectedJson.length,
      tokens: Math.round(expectedJson.length / 4),
      activeCount: 2,
    });
    expect(result.history.chars).toBe("result text".length);
  });

  it("marks tool definitions unknown when an active tool schema is missing", () => {
    const result = buildContextProjection(
      baseInput({
        activeToolNames: ["read", "mcp__missing"],
        allTools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
      }),
    );

    expect(result.tools).toMatchObject({
      status: "unknown",
      tokens: null,
      missingCount: 1,
    });
  });

  it("counts tool call name + compact arguments and marks skipped reasoning as partial", () => {
    const args = { path: "a.ts", lines: [1, 2] };
    const callText = `read${JSON.stringify(args)}`;
    const result = buildContextProjection(
      baseInput({
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [
                { role: "user", content: "question" },
                {
                  role: "assistant",
                  content: [
                    { type: "thinking", thinking: "chain of thought" },
                    { type: "text", text: "answer" },
                    {
                      type: "toolCall",
                      id: "c1",
                      name: "read",
                      arguments: args,
                    },
                  ],
                  stopReason: "toolUse",
                  timestamp: 10,
                },
                toolResult("tool output"),
                {
                  role: "custom",
                  customType: "x",
                  content: [{ type: "text", text: "extension text" }],
                  display: false,
                },
                { role: "branchSummary", summary: "branch sum" },
              ],
            },
          ],
          messages: [],
        },
      }),
    );

    const expectedChars =
      "question".length +
      "answer".length +
      callText.length +
      "tool output".length +
      "extension text".length +
      "branch sum".length;
    expect(result.history).toMatchObject({
      status: "partial",
      chars: expectedChars,
      tokens: Math.round(expectedChars / 4),
    });
    expect(result.history.uncovered).toMatchObject({ reasoning: true });
    expect(JSON.stringify(result)).not.toContain("chain of thought");
  });

  it("counts image blocks without reading base64 and never claims zero text attachments", () => {
    let dataRead = false;
    const imageBlock = {
      type: "image",
      mimeType: "image/png",
      get data() {
        dataRead = true;
        throw new Error("image base64 must not be read");
      },
    };
    const result = buildContextProjection(
      baseInput({
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [{ role: "user", content: [{ type: "text", text: "look" }, imageBlock] }],
            },
          ],
          messages: [],
        },
      }),
    );

    expect(dataRead).toBe(false);
    expect(result.images).toMatchObject({ status: "ok", count: 1 });
    expect(result.history.chars).toBe("look".length);
    expect(result.textAttachments).toEqual({ status: "unknown" });
    expect(JSON.stringify(result)).not.toContain("base64");
  });

  it("uses a fixed 4 characters per token and rounds after summing within a category", () => {
    const result = buildContextProjection(
      baseInput({
        systemPrompt: "x",
        activeToolNames: [],
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [
                { role: "user", content: "ab" },
                { role: "user", content: "cde" },
              ],
            },
          ],
          messages: [],
        },
      }),
    );

    expect(result.charsPerToken).toBe(4);
    expect(result.system).toMatchObject({ chars: 1, tokens: 0 });
    expect(result.history).toMatchObject({ chars: 5, tokens: 1 });
  });

  it("reports the latest successful request with cache-inclusive input and completion time", () => {
    const assistant = {
      role: "assistant",
      provider: "acme",
      model: "m1",
      stopReason: "stop",
      content: [{ type: "text", text: "ok" }],
      timestamp: 1000,
      durationMs: 250,
      usage: { input: 100, output: 5, cacheRead: 20, cacheWrite: 10, totalTokens: 135 },
    };
    const errorAttempt = {
      role: "assistant",
      provider: "acme",
      model: "m1",
      stopReason: "error",
      content: [],
      timestamp: 2000,
      usage: { input: 999, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 999 },
    };
    const tracker = createContextReceiptTracker();
    tracker.observe(assistant, {
      getSessionId: () => "sess-1",
      getSessionFile: () => "/tmp/sess-1.jsonl",
    });
    const result = buildContextProjection(
      baseInput({
        observedReceipts: tracker.snapshot(),
        projection: {
          entries: [
            { sourceEntry: { id: "e1", type: "message" }, messages: [assistant] },
            { sourceEntry: { id: "e2", type: "message" }, messages: [errorAttempt] },
          ],
          messages: [],
        },
      }),
    );

    expect(result.lastRequest).toMatchObject({
      status: "ok",
      provider: "acme",
      model: "m1",
      input: 130,
      output: 5,
      cacheRead: 20,
      cacheWrite: 10,
      startedAt: 1000,
      completedAt: 1250,
    });
  });

  it("reports last request unknown on model mismatch or missing usage", () => {
    const mismatchAssistant = {
      role: "assistant",
      provider: "acme",
      model: "m1",
      stopReason: "stop",
      content: [{ type: "text", text: "ok" }],
      timestamp: 1,
      usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11 },
    };
    const tracker = createContextReceiptTracker();
    tracker.observe(mismatchAssistant, {
      getSessionId: () => "sess-1",
      getSessionFile: () => "/tmp/sess-1.jsonl",
    });
    const mismatch = buildContextProjection(
      baseInput({
        currentModel: { provider: "other", id: "m2" },
        observedReceipts: tracker.snapshot(),
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [mismatchAssistant],
            },
          ],
          messages: [],
        },
      }),
    );
    expect(mismatch.lastRequest).toEqual({ status: "model_mismatch" });

    const missingUsage = buildContextProjection(
      baseInput({
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [
                {
                  role: "assistant",
                  provider: "acme",
                  model: "m1",
                  stopReason: "stop",
                  content: [{ type: "text", text: "ok" }],
                  timestamp: 1,
                },
              ],
            },
          ],
          messages: [],
        },
      }),
    );
    expect(missingUsage.lastRequest).toEqual({ status: "unknown" });
  });

  it("reports last request unknown when this instance did not observe its completion", () => {
    const priorInstanceAssistant = {
      role: "assistant",
      provider: "acme",
      model: "m1",
      stopReason: "stop",
      content: [{ type: "text", text: "resumed history" }],
      timestamp: 500,
      durationMs: 100,
      usage: { input: 100, output: 5, cacheRead: 20, cacheWrite: 10, totalTokens: 135 },
    };
    const projectionData = {
      entries: [
        {
          sourceEntry: { id: "e1", type: "message" },
          messages: [priorInstanceAssistant],
        },
      ],
      messages: [],
    };
    const withoutReceipt = buildContextProjection(baseInput({ projection: projectionData }));
    expect(withoutReceipt.lastRequest).toEqual({ status: "unknown" });

    const otherTracker = createContextReceiptTracker();
    otherTracker.observe(priorInstanceAssistant, {
      getSessionId: () => "sess-1",
      getSessionFile: () => "/tmp/other.jsonl",
    });
    expect(
      buildContextProjection(
        baseInput({ projection: projectionData, observedReceipts: otherTracker.snapshot() }),
      ).lastRequest,
    ).toEqual({ status: "unknown" });

    const currentTracker = createContextReceiptTracker();
    currentTracker.observe(priorInstanceAssistant, {
      getSessionId: () => "sess-1",
      getSessionFile: () => "/tmp/sess-1.jsonl",
    });
    expect(
      buildContextProjection(
        baseInput({ projection: projectionData, observedReceipts: currentTracker.snapshot() }),
      ).lastRequest,
    ).toMatchObject({ status: "ok", input: 130, output: 5, startedAt: 500, completedAt: 600 });
  });

  it("returns unknown history when text or block work exceeds the budget", () => {
    const hugeText = "x".repeat(CONTEXT_PROJECTION_MAX_CHARS + 1);
    const overChars = buildContextProjection(
      baseInput({
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [{ role: "user", content: hugeText }],
            },
          ],
          messages: [],
        },
      }),
    );
    expect(overChars.history).toMatchObject({ status: "unknown", chars: null, tokens: null });
    expect(overChars.images).toMatchObject({ status: "unknown", count: null });
    expect(overChars.lastRequest).toEqual({ status: "unknown" });
    expect(overChars.system.status).toBe("ok");
    expect(JSON.stringify(overChars)).not.toContain(hugeText.slice(0, 64));

    const manyBlocks = buildContextProjection(
      baseInput({
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [
                {
                  role: "user",
                  content: Array.from({ length: CONTEXT_PROJECTION_MAX_BLOCKS + 1 }, () => ({
                    type: "image",
                    mimeType: "image/png",
                  })),
                },
              ],
            },
          ],
          messages: [],
        },
      }),
    );
    expect(manyBlocks.history.status).toBe("unknown");
  });

  it("returns unknown for oversized system prompt and tool schemas before hashing them", () => {
    const hugePrompt = "s".repeat(CONTEXT_PROJECTION_MAX_CHARS + 1);
    const overSystem = buildContextProjection(
      baseInput({
        systemPrompt: hugePrompt,
        activeToolNames: [],
        projection: { entries: [], messages: [] },
      }),
    );
    expect(overSystem.system).toMatchObject({ status: "unknown", chars: null, tokens: null });
    expect(JSON.stringify(overSystem)).not.toContain(hugePrompt.slice(0, 64));

    const hugeSchema = "p".repeat(CONTEXT_PROJECTION_MAX_CHARS + 1);
    const overTools = buildContextProjection(
      baseInput({
        activeToolNames: ["huge"],
        allTools: [
          {
            name: "huge",
            description: "Huge schema",
            parameters: { type: "object", description: hugeSchema },
          },
        ],
        projection: { entries: [], messages: [] },
      }),
    );
    expect(overTools.tools).toMatchObject({
      status: "unknown",
      chars: null,
      tokens: null,
      activeCount: 1,
    });
    expect(JSON.stringify(overTools)).not.toContain(hugeSchema.slice(0, 64));
  });

  it("exposes a cheap session budget preflight for stats callers", () => {
    let entriesRead = false;
    expect(
      collectContextBudget({
        sessionManager: {
          getEntryCount: () => CONTEXT_PROJECTION_MAX_ENTRIES + 1,
          getEntries: () => {
            entriesRead = true;
            return [];
          },
        },
      }),
    ).toEqual({ withinBudget: false });
    expect(entriesRead).toBe(false);
    expect(
      collectContextBudget({
        sessionManager: { getEntryCount: () => 10, getEntries: () => [] },
      }),
    ).toEqual({ withinBudget: true });
    expect(
      collectContextBudget({
        sessionManager: {
          getEntryCount: () => 1,
          getEntries: () => [
            {
              type: "message",
              message: {
                role: "user",
                content: "x".repeat(CONTEXT_PROJECTION_MAX_CHARS + 1),
              },
            },
          ],
        },
      }),
    ).toEqual({ withinBudget: false });
    expect(
      collectContextBudget({
        sessionManager: {
          getEntries: () =>
            Array.from({ length: CONTEXT_PROJECTION_MAX_ENTRIES + 1 }, () => ({ type: "usage" })),
        },
      }),
    ).toEqual({ withinBudget: false });
  });

  it("counts bash execution output and context edit replacements in the budget preflight", () => {
    const huge = "x".repeat(CONTEXT_PROJECTION_MAX_CHARS + 1);
    expect(
      collectContextBudget({
        sessionManager: {
          getEntries: () => [
            {
              type: "message",
              message: { role: "bashExecution", command: "echo hi", output: huge },
            },
          ],
        },
      }),
    ).toEqual({ withinBudget: false });
    expect(
      collectContextBudget({
        sessionManager: {
          getEntries: () => [{ type: "context_edit", replacement: { content: huge } }],
        },
      }),
    ).toEqual({ withinBudget: false });
    expect(
      collectContextBudget({
        sessionManager: {
          getEntries: () => [
            { type: "context_edit", replacement: { content: [{ type: "text", text: huge }] } },
          ],
        },
      }),
    ).toEqual({ withinBudget: false });
  });

  it("ignores excluded Bash text in the shared preflight while keeping the entry cap", () => {
    const huge = "x".repeat(CONTEXT_PROJECTION_MAX_CHARS + 1);
    const userMessage = { role: "user", content: [{ type: "text", text: "fixture" }] };
    const excludedBash = {
      role: "bashExecution",
      command: `!! ${huge}`,
      output: huge,
      excludeFromContext: true,
    };
    const entries = [
      { type: "message", message: userMessage },
      { type: "message", message: excludedBash },
    ];
    expect(collectContextBudget({ sessionManager: { getEntries: () => entries } })).toEqual({
      withinBudget: true,
    });

    const result = collectContextProjection({
      getSystemPrompt: () => "sys",
      getActiveTools: () => [],
      getAllTools: () => [],
      sessionManager: {
        getEntries: () => entries,
        buildSessionProjection: () => ({
          entries: [
            { sourceEntry: { id: "e1", type: "message" }, messages: [userMessage] },
            { sourceEntry: { id: "e2", type: "message" }, messages: [excludedBash] },
          ],
          messages: [userMessage, excludedBash],
        }),
        getSessionId: () => "sess-1",
        getSessionFile: () => "/tmp/sess-1.jsonl",
        getLeafId: () => "leaf-1",
      },
      model,
      now: 42,
    });
    expect(result.history).toMatchObject({ status: "ok", chars: 7, tokens: 2 });

    const manyExcluded = Array.from({ length: CONTEXT_PROJECTION_MAX_ENTRIES + 1 }, () => ({
      type: "message",
      message: {
        role: "bashExecution",
        command: "!! x",
        output: "x",
        excludeFromContext: true,
      },
    }));
    expect(collectContextBudget({ sessionManager: { getEntries: () => manyExcluded } })).toEqual({
      withinBudget: false,
    });
  });

  it("uses the entry count to skip entry materialization when over budget", () => {
    let readEntries = false;
    let built = false;
    const result = collectContextProjection({
      getSystemPrompt: () => "sys",
      getActiveTools: () => [],
      getAllTools: () => [],
      sessionManager: {
        getEntryCount: () => CONTEXT_PROJECTION_MAX_ENTRIES + 1,
        getEntries: () => {
          readEntries = true;
          return [];
        },
        buildSessionProjection: () => {
          built = true;
          return { entries: [], messages: [] };
        },
        getSessionId: () => "sess-1",
        getSessionFile: () => "/tmp/sess-1.jsonl",
        getLeafId: () => "leaf-1",
      },
      model,
      now: 42,
    });
    expect(readEntries).toBe(false);
    expect(built).toBe(false);
    expect(result.history.status).toBe("unknown");
  });

  it("refuses the expensive projection build before traversing an oversized entry list", () => {
    let built = false;
    const entries = Array.from({ length: CONTEXT_PROJECTION_MAX_ENTRIES + 1 }, (_, index) => ({
      type: "message",
      message: { role: "user", content: [{ type: "text", text: `m${index}` }] },
    }));
    const result = collectContextProjection({
      getSystemPrompt: () => "sys",
      getActiveTools: () => [],
      getAllTools: () => [],
      sessionManager: {
        getEntries: () => entries,
        buildSessionProjection: () => {
          built = true;
          return { entries: [], messages: [] };
        },
        getSessionId: () => "sess-1",
        getSessionFile: () => "/tmp/sess-1.jsonl",
        getLeafId: () => "leaf-1",
      },
      model,
      now: 42,
    });
    expect(built).toBe(false);
    expect(result.history.status).toBe("unknown");
    expect(result.images.status).toBe("unknown");
    expect(result.lastRequest).toEqual({ status: "unknown" });
  });

  it("binds identity fields and digests a revision without emitting raw text", () => {
    const secret = "PROMPT-SECRET-TOKEN";
    const result = buildContextProjection(
      baseInput({
        systemPrompt: secret,
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [{ role: "user", content: "user-secret-body" }],
            },
          ],
          messages: [],
        },
      }),
    );

    expect(result).toMatchObject({
      version: 1,
      capturedAt: 1_700_000_000_000,
      sessionId: "sess-1",
      sessionFile: "/tmp/sess-1.jsonl",
      leafId: "leaf-1",
      model: { provider: "acme", id: "m1" },
    });
    expect(result.revision).toMatch(/^[0-9a-f]{64}$/);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("user-secret-body");

    const edited = buildContextProjection(
      baseInput({
        systemPrompt: secret,
        projection: {
          entries: [
            {
              sourceEntry: { id: "e1", type: "message" },
              messages: [{ role: "user", content: "user-secret-body!" }],
            },
          ],
          messages: [],
        },
      }),
    );
    expect(edited.revision).not.toBe(result.revision);
  });

  it("collects from a live-like context, turning throwing getters into unknown statuses", () => {
    const collected = collectContextProjection({
      getSystemPrompt: () => {
        throw new Error("no prompt");
      },
      getActiveTools: () => ["read"],
      getAllTools: () => [],
      sessionManager: {
        getSessionId: () => "sess-1",
        getSessionFile: () => "/tmp/sess-1.jsonl",
        getLeafId: () => "leaf-1",
        buildSessionProjection: () => {
          throw new Error("unreadable");
        },
      },
      model: model,
      now: 42,
    });

    expect(collected.system.status).toBe("unknown");
    expect(collected.tools.status).toBe("unknown");
    expect(collected.history.status).toBe("unknown");
    expect(collected.capturedAt).toBe(42);
  });
});
