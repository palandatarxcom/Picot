// @vitest-environment node

// ABOUTME: Covers the pi-subagents RPC round trip behind the background panel.
// ABOUTME: Fake event bus: single reply, timeout, error passthrough, tail parsing.

import { describe, expect, it, vi } from "vitest";
import { handleSubagentActivity, transcriptTail } from "./picot-subagent-activity.ts";

type Handler = (data: unknown) => void;

/** Minimal stand-in for Pi's EventBus with a scripted pi-subagents bridge. */
function createBus(respond: (request: Record<string, unknown>) => unknown | Promise<unknown>) {
  const handlers = new Map<string, Set<Handler>>();
  const emit = vi.fn((channel: string, data: unknown) => {
    if (channel !== "subagents:rpc:v1:request") return;
    const request = data as Record<string, unknown>;
    void Promise.resolve(respond(request)).then((reply) => {
      for (const handler of handlers.get(`${"subagents:rpc:v1:reply:"}${request.requestId}`) ??
        []) {
        handler(reply);
      }
    });
  });
  return {
    emit,
    on(channel: string, handler: Handler) {
      const set = handlers.get(channel) ?? new Set<Handler>();
      set.add(handler);
      handlers.set(channel, set);
      return () => set.delete(handler);
    },
    listenerCount: () => [...handlers.values()].reduce((total, set) => total + set.size, 0),
  };
}

const TRANSCRIPT = [
  "Run: run-1",
  "State: running",
  "Mode: single",
  "Output: /tmp/run-1/output.log",
  "Live transcript tail (tail truncated):",
  "Tool: Bash (running)",
  "ls -la",
  "Assistant: 正在查看目录结构",
].join("\n");

function statusReply(snapshotRuns: unknown[]) {
  return (request: Record<string, unknown>) => {
    const params = (request.params ?? {}) as Record<string, unknown>;
    if (params.view === "transcript") {
      return {
        success: true,
        requestId: request.requestId,
        data: { content: [{ type: "text", text: TRANSCRIPT }] },
      };
    }
    return {
      success: true,
      requestId: request.requestId,
      data: {
        text: "In-memory subagent status: 2 active children.",
        asyncSnapshot: { runs: snapshotRuns },
      },
    };
  };
}

describe("subagent activity handler", () => {
  it("lists active runs from the structured snapshot and tails each transcript", async () => {
    const bus = createBus(
      statusReply([
        { id: "run-1", label: "worker", state: "running" },
        { id: "run-2", label: "worker", state: "queued" },
        { id: "run-3", label: "worker", state: "complete" },
      ]),
    );

    const result = await handleSubagentActivity({}, { events: bus });

    expect(result.runs.map((run) => [run.id, run.state])).toEqual([
      ["run-1", "running"],
      ["run-2", "queued"],
    ]);
    expect(result.runs[0].lines).toEqual(["Assistant: 正在查看目录结构", "ls -la"]);
    expect(bus.emit).toHaveBeenCalledTimes(3);
    expect(bus.emit.mock.calls[1][1]).toMatchObject({
      version: 1,
      method: "status",
      params: { id: "run-1", view: "transcript", lines: 12 },
    });
    expect(bus.listenerCount()).toBe(0);
  });

  it("resolves on the first reply only and ignores later duplicates", async () => {
    const bus = createBus(() => ({ success: true, requestId: "x", data: { text: "" } }));
    const result = await handleSubagentActivity({}, { events: bus });
    expect(result.runs).toEqual([]);
  });

  it("times out when the bridge never replies", async () => {
    const bus = createBus(() => new Promise(() => {}));
    await expect(handleSubagentActivity({}, { events: bus, timeoutMs: 10 })).rejects.toThrow(
      /timed out/,
    );
    expect(bus.listenerCount()).toBe(0);
  });

  it("propagates bridge errors", async () => {
    const bus = createBus((request) => ({
      success: false,
      requestId: request.requestId,
      error: { code: "invalid_params", message: "RPC status params must be an object." },
    }));
    await expect(handleSubagentActivity({}, { events: bus })).rejects.toThrow(/must be an object/);
  });

  it("keeps the run with no lines when one transcript read fails", async () => {
    const bus = createBus((request) => {
      const params = (request.params ?? {}) as Record<string, unknown>;
      if (params.view === "transcript") {
        return { success: false, requestId: request.requestId, error: { message: "boom" } };
      }
      return {
        success: true,
        requestId: request.requestId,
        data: { asyncSnapshot: { runs: [{ id: "run-1", label: "worker", state: "running" }] } },
      };
    });

    const result = await handleSubagentActivity({}, { events: bus });

    expect(result.runs).toEqual([{ id: "run-1", label: "worker", state: "running", lines: [] }]);
  });

  it("falls back to the run list text when the reply has no snapshot", async () => {
    const bus = createBus((request) => {
      const params = (request.params ?? {}) as Record<string, unknown>;
      if (params.view === "transcript") {
        return { success: true, requestId: request.requestId, data: { text: TRANSCRIPT } };
      }
      return {
        success: true,
        requestId: request.requestId,
        data: {
          content: [
            {
              type: "text",
              text: [
                "Active async runs: 1",
                "",
                "- run-9 | running | tool Bash | single | 1 turns | /tmp",
              ].join("\n"),
            },
          ],
        },
      };
    });

    const result = await handleSubagentActivity({}, { events: bus });

    expect(result.runs).toEqual([
      {
        id: "run-9",
        label: null,
        state: "running",
        lines: ["Assistant: 正在查看目录结构", "ls -la"],
      },
    ]);
  });

  it("honours the requested line count, capped at one line minimum", async () => {
    const bus = createBus(statusReply([{ id: "run-1", label: "worker", state: "running" }]));
    const result = await handleSubagentActivity({ lines: 0 }, { events: bus });
    expect(result.runs[0].lines).toEqual(["Assistant: 正在查看目录结构"]);
  });
});

describe("transcriptTail", () => {
  it("returns nothing without a transcript marker", () => {
    expect(transcriptTail("Run: run-1\nState: running")).toEqual([]);
  });

  it("keeps the newest lines, collapsed and capped", () => {
    const text = [
      "Run: run-1",
      "Result transcript tail:",
      "  Tool: Bash   (running) ",
      "",
      `${"x".repeat(400)}`,
      "Assistant: done",
    ].join("\n");
    const lines = transcriptTail(text, 2);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("Assistant: done");
    expect(lines[1]).toHaveLength(200);
  });
});
