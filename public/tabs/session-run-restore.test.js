// ABOUTME: Pins the relaunch notice: evidence-based, unknown when evidence is missing.
import { describe, expect, test } from "vitest";
import { RESTORE_NOTICE, restoreNotice } from "./session-run-restore.js";

const working = { sessionId: "s1", instanceId: "i1", state: "working" };

describe("restoreNotice", () => {
  test("the SAME instance still running means reconnected, never interrupted", () => {
    expect(
      restoreNotice({
        observation: working,
        liveInstances: [{ sessionId: "s1", instanceId: "i1" }],
      }),
    ).toEqual({ kind: RESTORE_NOTICE.RECONNECTED, reason: "working" });
  });

  test("a replacement instance does not launder an interrupted run", () => {
    // A different instance for the same session is a new runtime: it cannot
    // prove the previous run finished, so the recorded evidence still decides.
    expect(
      restoreNotice({
        observation: working,
        liveInstances: [{ sessionId: "s1", instanceId: "i2" }],
      }),
    ).toEqual({ kind: RESTORE_NOTICE.INTERRUPTED, reason: "working" });
  });

  test("working with the old instance gone may be interrupted", () => {
    expect(restoreNotice({ observation: working, liveInstances: [] })).toEqual({
      kind: RESTORE_NOTICE.INTERRUPTED,
      reason: "working",
    });
  });

  test("an idle stop is a normal end, a stop while working is not", () => {
    // The user closed an idle session: nothing was cut short.
    expect(
      restoreNotice({ observation: { ...working, state: "stopped", reason: "explicit-stop" } }),
    ).toEqual({ kind: RESTORE_NOTICE.NONE, reason: "stopped-idle" });
    expect(
      restoreNotice({
        observation: { ...working, state: "stopped", reason: "explicit-stop-working" },
      }),
    ).toEqual({ kind: RESTORE_NOTICE.INTERRUPTED, reason: "explicit-stop-working" });
    expect(
      restoreNotice({ observation: { ...working, state: "crashed", reason: "runtime_crashed" } }),
    ).toEqual({
      kind: RESTORE_NOTICE.INTERRUPTED,
      reason: "runtime_crashed",
    });
  });

  test("a settled run shows no interruption notice", () => {
    expect(restoreNotice({ observation: { ...working, state: "settled" } })).toEqual({
      kind: RESTORE_NOTICE.NONE,
      reason: "settled",
    });
  });

  test("a missing record is unknown, not interrupted", () => {
    expect(restoreNotice({ observation: null })).toEqual({
      kind: RESTORE_NOTICE.UNKNOWN,
      reason: "no-record",
    });
  });

  test("a lost observation write downgrades a stale working record to unknown", () => {
    expect(restoreNotice({ observation: working, degraded: true })).toEqual({
      kind: RESTORE_NOTICE.UNKNOWN,
      reason: "observation-lost",
    });
  });

  test("an unreadable record is unknown", () => {
    expect(restoreNotice({ observation: { sessionId: "s1", state: "bogus" } })).toEqual({
      kind: RESTORE_NOTICE.UNKNOWN,
      reason: "unreadable-record",
    });
  });

  test("the decision carries no resume intent: it is a pure read of evidence", () => {
    // Any resumed prompt/steering would need another input; the module exposes
    // only a notice kind, so a caller cannot mistake it for an action.
    const result = restoreNotice({ observation: working, liveInstances: [] });
    expect(Object.keys(result).sort()).toEqual(["kind", "reason"]);
  });
});
