// ABOUTME: Verifies Git broker request correlation and generation safety.
// ABOUTME: Covers refusal before bootstrap, timeout cleanup, and workspace reset.

import { describe, expect, it, vi } from "vitest";
import { GitClient } from "./git-client.js";

describe("GitClient", () => {
  it("refuses commands before a workspace generation exists", () => {
    const send = vi.fn();
    const client = new GitClient({ send });
    expect(client.command({ type: "status" })).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
  it("adds unique request ids and correlates responses", async () => {
    const send = vi.fn();
    const client = new GitClient({ send, timeoutMs: 100 });
    client.setWorkspaceGeneration(4);
    const requestId = client.command({ type: "status" });
    const promise = client._await(requestId, (m) => m.type === "git_status", 100);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "host_request",
        protocolVersion: 2,
        requestId,
        operation: "git_status",
        args: {},
      }),
    );
    expect(client.resolveResponse({ requestId, type: "git_status" })).toBe(true);
    await expect(promise).resolves.toMatchObject({ type: "git_status" });
  });
  it("resolves pending requests on reset", async () => {
    const client = new GitClient({ send: vi.fn() });
    client.setWorkspaceGeneration(1);
    const id = client.command({ type: "status" });
    const promise = client._await(id, () => true, 1000);
    client.reset();
    await expect(promise).resolves.toBeNull();
    expect(client.generation).toBeNull();
  });
  it("consumes only acknowledgements for pending writes in its generation", () => {
    const client = new GitClient({ send: vi.fn() });
    client.setWorkspaceGeneration(4);
    const writeId = client.write("stage", "snapshot", []);

    expect(client.consumeWriteAck({ requestId: "git-old", workspaceGeneration: 4 })).toBe(false);
    expect(client.consumeWriteAck({ requestId: writeId, workspaceGeneration: 3 })).toBe(false);
    expect(client.consumeWriteAck({ requestId: writeId, workspaceGeneration: 4 })).toBe(true);
    expect(client.consumeWriteAck({ requestId: writeId, workspaceGeneration: 4 })).toBe(false);
  });
  it("builds independent history command frames", () => {
    const send = vi.fn();
    const client = new GitClient({ send });
    client.setWorkspaceGeneration(7);
    const cursor = { headOid: "b".repeat(40), offset: 50 };
    const logId = client.log(50, null);
    const moreLogId = client.log(50, cursor);
    const detailId = client.logDetail("aabb");
    const diffId = client.commitDiff("aabb", "YS50eHQ=");
    expect(new Set([logId, moreLogId, detailId, diffId]).size).toBe(4);
    expect(send.mock.calls.map(([frame]) => [frame.operation, frame.args])).toEqual([
      ["git_log", { limit: 50, cursor: null }],
      ["git_log", { limit: 50, cursor }],
      ["git_log_detail", { oid: "aabb" }],
      ["git_commit_diff", { commitOid: "aabb", pathBytesBase64: "YS50eHQ=" }],
    ]);
  });
  it("releases a pending write when the broker reports failure", () => {
    const client = new GitClient({ send: vi.fn() });
    client.setWorkspaceGeneration(4);
    const writeId = client.write("stage", "snapshot", []);

    expect(client.consumeWriteFailure({ requestId: writeId, workspaceGeneration: 4 })).toBe(true);
    expect(client.consumeWriteAck({ requestId: writeId, workspaceGeneration: 4 })).toBe(false);
  });
  it("sends pull through the point-to-point control channel with the click generation", async () => {
    const sendControl = vi
      .fn()
      .mockResolvedValue({ ok: true, outcome: { remote: "origin", updated: true } });
    const client = new GitClient({ send: vi.fn(), sendControl });
    expect(client.pull()).toBeNull();
    client.setWorkspaceGeneration(6);
    await expect(client.pull()).resolves.toEqual({
      ok: true,
      outcome: { remote: "origin", updated: true },
    });
    expect(sendControl).toHaveBeenCalledWith(
      "git_pull",
      { workspaceGeneration: 6 },
      { timeoutMs: expect.any(Number) },
    );
  });

  it("refuses pull when the control channel is unavailable", () => {
    const client = new GitClient({ send: vi.fn() });
    client.setWorkspaceGeneration(2);
    expect(client.pull()).toBeNull();
  });
});
