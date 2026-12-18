// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import { PICOT_LEAF_MARKER, registerPicotLeaf } from "./picot-leaf";

function fakePi() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const api = {
    on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    }),
  };
  return {
    api,
    async emit(event: string, payload: unknown, ctx: unknown) {
      const handler = handlers.get(event);
      if (!handler) throw new Error(`no handler for ${event}`);
      return handler(payload, ctx);
    },
  };
}

function fakeCtx(leaf: string | null | undefined) {
  const notify = vi.fn();
  return {
    notify,
    ctx: {
      mode: "rpc",
      ui: { notify },
      sessionManager: {
        getLeafId: () => leaf,
        getSessionFile: () => "/sessions/s1.jsonl",
        getSessionId: () => "s1",
      },
    },
  };
}

describe("picot leaf anchor reporting", () => {
  it("publishes known and explicit-null leaves on session events", async () => {
    const { api, emit } = fakePi();
    registerPicotLeaf(api as never);
    const known = fakeCtx("entry-a");
    await emit("session_start", { type: "session_start", reason: "resume" }, known.ctx);
    expect(known.notify).toHaveBeenCalledTimes(1);
    const message = JSON.parse(known.notify.mock.calls[0][0] as string);
    expect(message[PICOT_LEAF_MARKER]).toMatchObject({
      reason: "session_start",
      leafId: "entry-a",
      sessionFile: "/sessions/s1.jsonl",
      sessionId: "s1",
    });

    const empty = fakeCtx(null);
    await emit(
      "session_tree",
      { type: "session_tree", newLeafId: null, oldLeafId: "entry-a" },
      empty.ctx,
    );
    const emptyMessage = JSON.parse(empty.notify.mock.calls[0][0] as string);
    expect(emptyMessage[PICOT_LEAF_MARKER]).toMatchObject({
      reason: "session_tree",
      leafId: null,
    });
  });

  it("omits leafId when Pi cannot report it (unknown)", async () => {
    const { api, emit } = fakePi();
    registerPicotLeaf(api as never);
    const ctx = {
      mode: "rpc",
      ui: { notify: vi.fn() },
      sessionManager: { getSessionFile: () => null, getSessionId: () => "temporary-1" },
    };
    await emit("session_start", { type: "session_start", reason: "startup" }, ctx);
    const message = JSON.parse(
      (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls[0][0] as string,
    );
    expect(message[PICOT_LEAF_MARKER]).not.toHaveProperty("leafId");
  });

  it("carries the proven turn-end persistence checkpoint", async () => {
    const { api, emit } = fakePi();
    registerPicotLeaf(api as never);
    const { ctx, notify } = fakeCtx("assistant-entry");
    await emit(
      "turn_end",
      {
        type: "turn_end",
        messageEntryId: "assistant-entry",
        toolResultEntryIds: ["tool-result-1"],
      },
      ctx,
    );
    const message = JSON.parse(notify.mock.calls[0][0] as string);
    expect(message[PICOT_LEAF_MARKER]).toMatchObject({
      reason: "turn_end",
      leafId: "assistant-entry",
      messageEntryId: "assistant-entry",
      toolResultEntryIds: ["tool-result-1"],
      checkpointLeafId: "assistant-entry",
    });
  });

  it("stays silent outside RPC mode", async () => {
    const { api, emit } = fakePi();
    registerPicotLeaf(api as never);
    const { notify, ctx } = fakeCtx("entry-a");
    await emit("agent_settled", { type: "agent_settled", aborted: false }, { ...ctx, mode: "tui" });
    expect(notify).not.toHaveBeenCalled();
  });
});
