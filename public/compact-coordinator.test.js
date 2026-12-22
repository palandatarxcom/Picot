// ABOUTME: Verifies that manual context compaction has one lifecycle across every UI entry.
// ABOUTME: Prevents an RPC acknowledgement from being mistaken for compaction completion.
import { describe, expect, it, vi } from "vitest";
import { compactionEndOutcome, createCompactCoordinator } from "./compact-coordinator.js";

describe("createCompactCoordinator", () => {
  it("keeps the request busy after acknowledgement until lifecycle completion", async () => {
    const send = vi.fn(async () => ({ success: true }));
    const states = [];
    const coordinator = createCompactCoordinator({ send, onState: (state) => states.push(state) });

    await coordinator.request();

    expect(send).toHaveBeenCalledTimes(1);
    expect(coordinator.state).toBe("requested");
    expect(states).toEqual(["requested"]);
    coordinator.started();
    expect(coordinator.state).toBe("running");
    expect(coordinator.ended({ success: true })).toBe(true);
    expect(coordinator.state).toBe("idle");
  });

  it("deduplicates requests and restores idle when the request fails", async () => {
    let reject;
    const send = vi.fn(
      () =>
        new Promise((_, rejectRequest) => {
          reject = rejectRequest;
        }),
    );
    const coordinator = createCompactCoordinator({ send });

    const pending = coordinator.request();
    await expect(coordinator.request()).resolves.toBe(false);
    reject(new Error("offline"));

    await expect(pending).resolves.toBe(false);
    expect(coordinator.state).toBe("idle");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("reports failed completion without treating it as successful", async () => {
    const coordinator = createCompactCoordinator({ send: async () => ({ success: true }) });
    await coordinator.request();

    expect(coordinator.ended({ success: false, error: "Pi refused" })).toBe(false);
    expect(coordinator.state).toBe("idle");
  });

  it("locks manual actions when Pi starts an automatic compaction", () => {
    const coordinator = createCompactCoordinator({ send: async () => ({ success: true }) });

    coordinator.started();

    expect(coordinator.state).toBe("running");
    expect(coordinator.busy).toBe(true);
  });
});

describe("compactionEndOutcome", () => {
  it("treats a Pi compaction_end with a result as success", () => {
    expect(
      compactionEndOutcome({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "compacted summary" },
        aborted: false,
        willRetry: false,
      }),
    ).toMatchObject({ succeeded: true, summary: "compacted summary", error: "" });
  });

  it("treats missing result, aborted, and errorMessage as failures", () => {
    expect(
      compactionEndOutcome({
        type: "compaction_end",
        result: undefined,
        aborted: false,
        errorMessage: "Compaction failed: boom",
        // A stale/foreign success flag must not override Pi's contract.
        success: true,
      }),
    ).toMatchObject({ succeeded: false, error: "Compaction failed: boom" });
    expect(
      compactionEndOutcome({
        type: "compaction_end",
        result: undefined,
        aborted: true,
      }),
    ).toMatchObject({ succeeded: false, error: "Compaction aborted" });
    expect(compactionEndOutcome({ type: "compaction_end", aborted: false })).toMatchObject({
      succeeded: false,
      error: "Compaction failed",
    });
  });
});
