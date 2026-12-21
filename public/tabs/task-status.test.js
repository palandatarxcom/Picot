// ABOUTME: Tests the one task-state projection: priority, per-project rollup, unknown.
import { describe, expect, it } from "vitest";
import { createTaskStatus } from "./task-status.js";

const W1 = "w1";
const W2 = "w2";
const S1 = { workspaceId: W1, sessionId: "s1", sessionFile: "/s/s1.jsonl" };
const S2 = { workspaceId: W1, sessionId: "s2", sessionFile: "/s/s2.jsonl" };
const B1 = { workspaceId: W2, sessionId: "b1", sessionFile: "/s/b1.jsonl" };

describe("session state", () => {
  it("orders waiting > failed > working > unread and keeps the hidden facts", () => {
    const status = createTaskStatus();
    status.noteWorking(S1);
    status.noteFinished(S1, { failed: true });
    status.noteWaiting(S1, "req-1");
    expect(status.sessionState(S1)).toBe("waiting");

    status.resolveWaiting("req-1");
    expect(status.sessionState(S1)).toBe("failed");

    // A new run starts: the unviewed failure is still the higher fact.
    status.noteWorking(S1);
    expect(status.sessionState(S1)).toBe("failed");
  });

  it("clears a waiting light only for the request that was actually answered", () => {
    const status = createTaskStatus();
    status.noteWaiting(S1, "req-1");
    status.noteWaiting(S1, "req-2");
    expect(status.sessionState(S1)).toBe("waiting");

    status.resolveWaiting("req-1");
    expect(status.sessionState(S1), "one unresolved request keeps the light").toBe("waiting");
    status.resolveWaiting("req-2");
    expect(status.sessionState(S1)).not.toBe("waiting");
  });

  it("does not clear waiting on view, only the results the user looked at", () => {
    const status = createTaskStatus();
    status.noteWaiting(S1, "req-1");
    status.noteFinished(S1, { failed: true });
    status.markViewed(S1);
    expect(status.sessionState(S1)).toBe("waiting");
    expect(status.sessionState(S2)).toBe("idle");
  });

  it("turns a viewed finish and a viewed failure back to idle", () => {
    const status = createTaskStatus();
    status.noteFinished(S1, { failed: true });
    expect(status.sessionState(S1)).toBe("failed");
    status.markViewed(S1);
    expect(status.sessionState(S1)).toBe("idle");

    status.noteFinished(S1, { failed: false });
    expect(status.sessionState(S1)).toBe("unread");
    status.markViewed(S1);
    expect(status.sessionState(S1)).toBe("idle");
  });

  it("creates neither light for a run the user aborted", () => {
    const status = createTaskStatus();
    status.noteWorking(S1);
    expect(status.sessionState(S1)).toBe("working");
    status.noteFinished(S1, { failed: true, aborted: true });
    expect(status.sessionState(S1)).toBe("idle");
  });

  it("ignores a finish from an instance a newer run replaced", () => {
    const status = createTaskStatus();
    status.noteWorking(S1, { instanceId: "inst-old" });
    status.noteWorking(S1, { instanceId: "inst-new" });
    status.noteFinished(S1, { failed: true, instanceId: "inst-old" });
    expect(status.sessionState(S1)).toBe("working");
    status.noteFinished(S1, { failed: false, instanceId: "inst-new" });
    expect(status.sessionState(S1)).toBe("unread");
  });

  it("never reports idle for a state it cannot confirm", () => {
    const status = createTaskStatus();
    expect(status.sessionState(S1)).toBe("idle");
    status.setSnapshotKnown(false);
    expect(status.sessionState(S1)).toBe("unknown");
    expect(status.sessionState(S2)).toBe("unknown");
    status.setSnapshotKnown(true);
    expect(status.sessionState(S1)).toBe("idle");
  });

  it("keeps a live session without watched facts out of the idle claim", () => {
    const status = createTaskStatus();
    status.noteLive(S1, { streaming: false });
    expect(status.sessionState(S1)).toBe("idle");
    expect(status.projectSummary(W1).incomplete).toBe(true);
    status.markObserved(S1);
    expect(status.projectSummary(W1).incomplete).toBe(false);
  });

  it("keeps a foreign session's idle claim unconfirmed even while its events arrive", () => {
    const status = createTaskStatus();
    status.noteDialogUnreachable(B1);
    status.noteWorking(B1);
    status.markObserved(B1);
    // The run fact is readable …
    expect(status.sessionState(B1)).toBe("working");
    // … its "nothing is waiting" claim is not: the project says unconfirmed.
    expect(status.projectSummary(W2).incomplete).toBe(true);
    status.noteFinished(B1, { aborted: true });
    expect(status.projectSummary(W2).incomplete).toBe(true);
  });

  it("lights a live runtime the snapshot reports as running", () => {
    const status = createTaskStatus();
    status.noteLive(S2, { streaming: true });
    expect(status.sessionState(S2)).toBe("working");
  });

  it("reports whether the projection has a fact of its own for a session", () => {
    const status = createTaskStatus();
    expect(status.hasSessionFacts(S1)).toBe(false);
    status.noteWorking(S1);
    expect(status.hasSessionFacts(S1)).toBe(true);
    status.noteFinished(S1, { failed: true });
    status.markViewed(S1);
    expect(status.sessionState(S1)).toBe("idle");
    expect(status.hasSessionFacts(S1)).toBe(false);
  });
});

describe("host-published facts", () => {
  const fact = (overrides = {}) => ({
    workspaceId: W1,
    sessionId: "s1",
    instanceId: "inst-1",
    pendingRequests: 0,
    running: false,
    outcome: null,
    resultEpoch: 0,
    viewedEpoch: 0,
    sequence: 1,
    ...overrides,
  });

  it("counts a host fact as the projection's own answer even when idle", () => {
    const status = createTaskStatus();
    expect(status.hasSessionFacts(S1)).toBe(false);
    status.noteTaskFact(fact({ sequence: 3 }));
    expect(status.sessionState(S1)).toBe("idle");
    expect(status.hasSessionFacts(S1)).toBe(true);
  });

  it("takes the waiting count from the host and drops the local guess", () => {
    const status = createTaskStatus();
    status.noteWorking(S1, { instanceId: "inst-1" });
    status.noteWaiting(S1, "local-req");
    expect(status.sessionState(S1)).toBe("waiting");
    status.noteTaskFact(fact({ pendingRequests: 0, running: true, sequence: 5 }));
    expect(status.sessionState(S1)).toBe("working");
    // A late dialog event cannot resurrect a wait the host counted away.
    status.noteWaiting(S1, "late-req");
    expect(status.sessionState(S1)).toBe("working");
  });

  it("ignores a fact older than the newest sequence it already applied", () => {
    const status = createTaskStatus();
    status.noteTaskFact(fact({ pendingRequests: 1, sequence: 9 }));
    expect(status.sessionState(S1)).toBe("waiting");
    status.noteTaskFact(fact({ pendingRequests: 0, sequence: 4 }));
    expect(status.sessionState(S1)).toBe("waiting");
    status.noteTaskFact(fact({ sessionId: "s2", pendingRequests: 1, sequence: 4 }));
    expect(status.sessionState(S2), "another session has its own order").toBe("waiting");
  });

  it("restores an unviewed result the window never saw (runtime already stopped)", () => {
    const status = createTaskStatus();
    status.applyFacts({
      incarnation: "daemon-a",
      sequence: 12,
      rows: [
        fact({ workspaceId: W2, sessionId: "b1", outcome: "failed", resultEpoch: 3, sequence: 12 }),
      ],
    });
    expect(status.sessionState({ workspaceId: W2, sessionId: "b1" })).toBe("failed");
    expect(status.projectSummary(W2)).toEqual({ state: "failed", incomplete: false });

    status.applyFacts({
      incarnation: "daemon-a",
      sequence: 13,
      rows: [fact({ workspaceId: W2, sessionId: "b2", outcome: "finished", resultEpoch: 1 })],
    });
    // The row that disappeared no longer has facts: nothing claims it now.
    expect(status.sessionState({ workspaceId: W2, sessionId: "b1" })).toBe("idle");
    expect(status.projectSummary(W2).state).toBe("unread");
  });

  it("never clears a newer result with an older viewed version", () => {
    const status = createTaskStatus();
    status.noteTaskFact(fact({ outcome: "finished", resultEpoch: 3, viewedEpoch: 0, sequence: 2 }));
    expect(status.sessionState(S1)).toBe("unread");
    // A late confirmation for result 2 (already replaced) changes nothing.
    status.noteTaskFact(fact({ outcome: "finished", resultEpoch: 3, viewedEpoch: 2, sequence: 3 }));
    expect(status.sessionState(S1)).toBe("unread");
    status.noteTaskFact(fact({ outcome: "finished", resultEpoch: 3, viewedEpoch: 3, sequence: 4 }));
    expect(status.sessionState(S1)).toBe("idle");
  });

  it("does not let a stale local settle event revive a viewed result", () => {
    const status = createTaskStatus();
    status.noteTaskFact(fact({ outcome: "finished", resultEpoch: 4, viewedEpoch: 4, sequence: 3 }));
    expect(status.sessionState(S1)).toBe("idle");
    // The window's own settle handler runs late: no local marker may appear.
    status.noteFinished(S1, { failed: false });
    expect(status.sessionState(S1)).toBe("idle");
  });

  it("binds the marker to the run's outcome at its own version", () => {
    const status = createTaskStatus();
    status.noteTaskFact(fact({ outcome: "failed", resultEpoch: 2, viewedEpoch: 1, sequence: 4 }));
    expect(status.sessionState(S1)).toBe("failed");
    // A new run starts (host says running): the unviewed failure stays on top.
    status.noteTaskFact(fact({ outcome: "failed", resultEpoch: 2, running: true, sequence: 5 }));
    expect(status.sessionState(S1)).toBe("failed");
  });

  it("reads the failure with the session's watermark (spec §2.2.5)", () => {
    const status = createTaskStatus();
    status.noteTaskFact(fact({ outcome: "failed", resultEpoch: 1, failedEpoch: 1, sequence: 2 }));
    expect(status.sessionState(S1)).toBe("failed");
    // Read up to the failure's version: it is reviewed.
    status.noteTaskFact(
      fact({ outcome: "finished", resultEpoch: 2, failedEpoch: 1, viewedEpoch: 2, sequence: 6 }),
    );
    expect(status.sessionState(S1), "the watermark covers the older failure").toBe("idle");
    // A NEW failure after the watermark is unread again.
    status.noteTaskFact(
      fact({ outcome: "failed", resultEpoch: 3, failedEpoch: 3, viewedEpoch: 2, sequence: 8 }),
    );
    expect(status.sessionState(S1)).toBe("failed");
  });

  it("offers the newest unread version to confirm", () => {
    const status = createTaskStatus();
    expect(status.pendingViewEpoch(S1)).toBe(0);
    status.noteTaskFact(fact({ outcome: "finished", resultEpoch: 3, viewedEpoch: 1, sequence: 3 }));
    expect(status.pendingViewEpoch(S1)).toBe(3);
    status.noteTaskFact(fact({ outcome: "finished", resultEpoch: 3, viewedEpoch: 3, sequence: 5 }));
    expect(status.pendingViewEpoch(S1)).toBe(0);
  });

  it("a new daemon incarnation replaces the sequence baseline", () => {
    const status = createTaskStatus();
    status.applyFacts({
      incarnation: "daemon-a",
      sequence: 100,
      rows: [fact({ pendingRequests: 1, sequence: 100 })],
    });
    expect(status.sessionState(S1)).toBe("waiting");
    // A restarted daemon's numbers start over: they must be adopted, not
    // rejected as stale.
    status.applyFacts({
      incarnation: "daemon-b",
      sequence: 2,
      rows: [fact({ pendingRequests: 0, outcome: "finished", resultEpoch: 1 })],
    });
    expect(status.sessionState(S1)).toBe("unread");
    status.noteTaskFact(fact({ outcome: "finished", resultEpoch: 1, viewedEpoch: 1, sequence: 3 }));
    expect(status.sessionState(S1)).toBe("idle");
  });

  it("clears a result another window viewed, up to that exact epoch", () => {
    const status = createTaskStatus();
    status.noteTaskFact(fact({ outcome: "finished", resultEpoch: 3, sequence: 3 }));
    expect(status.sessionState(S1)).toBe("unread");
    status.noteTaskFact(fact({ outcome: "finished", resultEpoch: 3, viewedEpoch: 3, sequence: 4 }));
    expect(status.sessionState(S1)).toBe("idle");
  });

  it("does not let an older snapshot erase a newer fact that is missing from it", () => {
    const status = createTaskStatus();
    // An increment for s2 landed while the snapshot read was in flight.
    status.noteTaskFact(
      fact({ sessionId: "s2", running: true, sequence: 9, incarnation: "daemon-a" }),
    );
    expect(status.sessionState(S2)).toBe("working");
    // The snapshot is older (sequence 4) and does not know s2 yet.
    status.applyFacts({
      incarnation: "daemon-a",
      sequence: 4,
      rows: [fact({ sessionId: "s1", sequence: 4 })],
    });
    expect(status.sessionState(S2), "the newer fact survives the older read").toBe("working");
  });

  it("does not let the first snapshot wipe a fact from that same daemon", () => {
    const status = createTaskStatus();
    status.noteTaskFact(
      fact({ sessionId: "s2", pendingRequests: 1, sequence: 9, incarnation: "daemon-a" }),
    );
    expect(status.sessionState(S2)).toBe("waiting");
    status.applyFacts({ incarnation: "daemon-a", sequence: 3, rows: [] });
    expect(status.sessionState(S2)).toBe("waiting");
  });

  it("a new daemon invalidates local facts instead of reviving them", () => {
    const status = createTaskStatus();
    status.noteWorking(S1);
    status.noteWaiting(S1, "req-old");
    status.noteFinished(S2, { failed: true });
    expect(status.sessionState(S1)).toBe("waiting");
    expect(status.sessionState(S2)).toBe("failed");

    // The daemon restarted: its ledger knows nothing about these sessions yet.
    status.applyFacts({ incarnation: "daemon-b", sequence: 0, rows: [] });
    expect(status.sessionState(S1), "an unprovable wait is unknown, not idle").toBe("unknown");
    expect(status.sessionState(S2)).toBe("unknown");

    // A fact for the new daemon makes the session provable again.
    status.applyFacts({
      incarnation: "daemon-b",
      sequence: 1,
      rows: [fact({ sessionId: "s1", running: true, incarnation: "daemon-b" })],
    });
    expect(status.sessionState(S1)).toBe("working");
  });

  it("an old daemon's fact cannot answer for the new one", () => {
    const status = createTaskStatus();
    status.applyFacts({ incarnation: "daemon-b", sequence: 1, rows: [] });
    status.noteTaskFact(fact({ running: true, sequence: 9, incarnation: "daemon-a" }));
    // The frame is dropped entirely: the new daemon said nothing about this
    // session, so nothing may claim it is running.
    expect(status.sessionState(S1)).toBe("idle");
    expect(status.factVersion(S1).incarnation).toBe("daemon-b");
  });

  it("keeps an unviewed failure when a newer result succeeds", () => {
    const status = createTaskStatus();
    status.noteTaskFact(fact({ outcome: "failed", resultEpoch: 1, failedEpoch: 1, sequence: 4 }));
    expect(status.sessionState(S1)).toBe("failed");
    // A later success does not hide the failure the user has not seen.
    status.noteTaskFact(fact({ outcome: "finished", resultEpoch: 2, failedEpoch: 1, sequence: 6 }));
    expect(status.sessionState(S1)).toBe("failed");
    // Viewing the newest version reviews the older failure too.
    status.noteTaskFact(
      fact({
        outcome: "finished",
        resultEpoch: 2,
        viewedEpoch: 2,
        failedEpoch: 0,
        sequence: 8,
      }),
    );
    expect(status.sessionState(S1)).toBe("idle");
  });

  it("a session that only ever had host facts is unknown after a restart", () => {
    const status = createTaskStatus();
    status.applyFacts({
      incarnation: "daemon-a",
      sequence: 5,
      rows: [fact({ outcome: "failed", resultEpoch: 1, failedEpoch: 1 })],
    });
    expect(status.sessionState(S1)).toBe("failed");
    // The new daemon says nothing about it: not "idle", but unproven.
    status.applyFacts({ incarnation: "daemon-b", sequence: 0, rows: [] });
    expect(status.sessionState(S1)).toBe("unknown");
    expect(status.projectSummary(W1).incomplete).toBe(true);
  });

  it("a stale fact set keeps the session light unknown, but the rollup keeps the last known colour", () => {
    const status = createTaskStatus();
    status.noteTaskFact(fact({ running: true, pendingRequests: 0, sequence: 6 }));
    expect(status.sessionState(S1)).toBe("working");
    status.invalidateFacts();
    // The tab light does not claim to be live while the facts are unprovable.
    expect(status.sessionState(S1)).toBe("unknown");
    // The project rollup keeps the last known colour and marks itself incomplete.
    expect(status.projectSummary(W1)).toEqual({ state: "working", incomplete: true });
    // A known wait survives on both surfaces.
    status.noteTaskFact(fact({ pendingRequests: 1, running: true, sequence: 8 }));
    status.invalidateFacts();
    expect(status.sessionState(S1)).toBe("waiting");
    expect(status.projectSummary(W1)).toEqual({ state: "waiting", incomplete: true });
  });

  it("keeps a known wait while the facts are stale, and marks it incomplete", () => {
    const status = createTaskStatus();
    status.noteTaskFact(fact({ pendingRequests: 1, running: true, sequence: 6 }));
    expect(status.sessionState(S1)).toBe("waiting");
    status.invalidateFacts();
    // A dropped fact does not answer the request for the user.
    expect(status.sessionState(S1)).toBe("waiting");
    expect(status.projectSummary(W1).incomplete).toBe(true);
    // A fresh snapshot is what makes the set provable again.
    status.applyFacts({
      incarnation: "daemon-a",
      sequence: 7,
      rows: [fact({ pendingRequests: 0, outcome: "finished", resultEpoch: 1, sequence: 7 })],
    });
    expect(status.projectSummary(W1).state).toBe("unread");
    expect(status.projectSummary(W1).incomplete).toBe(false);
  });

  it("keeps a foreign session's wait provable while the daemon publishes facts", () => {
    const status = createTaskStatus();
    status.noteDialogUnreachable(B1);
    expect(status.projectSummary(W2).incomplete).toBe(true);
    status.noteTaskFact(
      fact({ workspaceId: W2, sessionId: "b1", pendingRequests: 1, sequence: 7 }),
    );
    expect(status.projectSummary(W2)).toEqual({ state: "waiting", incomplete: false });
  });
});

describe("project rollup", () => {
  it("counts every session of the project, not just the open one", () => {
    const status = createTaskStatus();
    status.noteWorking(S1);
    status.noteWaiting(S2, "req-1");
    // A session with no tab at all still counts for its project.
    status.noteFinished(B1, { failed: true });
    status.noteFinished(
      { workspaceId: W1, sessionId: "s3", sessionFile: "/s/s3.jsonl" },
      { failed: false },
    );

    expect(status.projectSummary(W1).state).toBe("waiting");
    expect(status.projectSummary(W2).state).toBe("failed");
  });

  it("shares one result between the project row and the toolbar", () => {
    const status = createTaskStatus();
    status.noteWorking(S1);
    status.noteWaiting(B1, "req-1");

    const w1 = status.toolbarSummary(W1);
    const w2 = status.toolbarSummary(W2);
    expect(w1.state).toBe("working");
    expect(w1.hasProject).toBe(true);
    expect(w2.state).toBe("waiting");
    expect(status.projectSummary(W2)).toEqual({ state: w2.state, incomplete: w2.incomplete });
  });

  it("reports no task light for a project with nothing to show", () => {
    const status = createTaskStatus();
    expect(status.projectSummary(W1)).toEqual({ state: null, incomplete: false });
    expect(status.toolbarSummary(W1)).toEqual({
      state: null,
      incomplete: false,
      hasProject: true,
    });
    expect(status.toolbarSummary(null)).toEqual({
      state: null,
      incomplete: false,
      hasProject: false,
    });
  });

  it("marks an unreadable, disconnected or unauthorised rollup as incomplete", () => {
    const status = createTaskStatus();
    status.setSnapshotKnown(false);
    expect(status.projectSummary(W1)).toEqual({ state: null, incomplete: true });
    status.setSnapshotKnown(true);

    status.setConnected(false);
    expect(status.projectSummary(W1).incomplete).toBe(true);
    expect(status.toolbarSummary(W1).incomplete).toBe(true);
    status.setConnected(true);
    expect(status.projectSummary(W1).incomplete).toBe(false);

    status.setProjectIncomplete(W1, true);
    expect(status.projectSummary(W1).incomplete).toBe(true);
    expect(status.projectSummary(W2).incomplete).toBe(false);
    status.setProjectIncomplete(W1, false);
    expect(status.projectSummary(W1).incomplete).toBe(false);
  });

  it("keeps a known wait visible while disconnected", () => {
    const status = createTaskStatus();
    status.noteWaiting(S1, "req-1");
    status.setConnected(false);
    expect(status.projectSummary(W1)).toEqual({ state: "waiting", incomplete: true });
  });

  it("publishes one summary per project it has facts for", () => {
    const status = createTaskStatus();
    status.noteWaiting(S1, "req-1");
    status.noteWorking(B1);
    status.setProjectIncomplete("w3", true);
    const summaries = status.projectSummaries();
    expect(summaries.get(W1).state).toBe("waiting");
    expect(summaries.get(W2).state).toBe("working");
    expect(summaries.get("w3")).toEqual({ state: null, incomplete: true });
  });
});
