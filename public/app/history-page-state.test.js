// ABOUTME: Contract tests for the pure paged-history state used by main chat.
// ABOUTME: Covers 5/2 requests, stale/branch/UI-generation guards, cursor
// ABOUTME: continuation, load-all cancel, gate copy and bounded live tail.

import { describe, expect, test } from "vitest";
import {
  dedupeEntriesByStableId,
  describeHistoryGate,
  HistoryPageState,
  INITIAL_PAGE_TURNS,
  LIVE_EVENT_BUFFER_LIMIT,
  SCROLL_PAGE_TURNS,
} from "./history-page-state.js";

const entry = (id, content = id) => ({
  id,
  type: "message",
  message: { role: content.startsWith("u") ? "user" : "assistant", content },
});

const pagePayload = ({
  ids,
  before = null,
  hasMore = false,
  after,
  hasNewer,
  status = "complete",
  branchGeneration = 0,
  omitted = false,
} = {}) => ({
  status,
  entries: ids.map((id) => entry(id)),
  turns: ids.map((_, index) => ({ start: index, end: index + 1, userEntryId: ids[index] })),
  before,
  hasMore,
  ...(after !== undefined ? { after } : {}),
  ...(hasNewer !== undefined ? { hasNewer } : {}),
  omitted,
  branch: {
    leafState: "known",
    leafId: ids.at(-1) ?? null,
    branchGeneration,
    runtimeInstanceId: "inst-1",
    fileId: "1:2",
  },
});

function startState(overrides = {}) {
  const state = new HistoryPageState();
  state.startSession({
    workspaceId: "ws-1",
    sessionId: "sess-1",
    sessionFile: "/sessions/a.jsonl",
    runtimeInstanceId: "inst-1",
    branchGeneration: 0,
    ...overrides,
  });
  return state;
}

describe("HistoryPageState pagination", () => {
  test("builds initial maxTurns=5, older maxTurns=2 and carries cursor only on older", () => {
    const state = startState();
    const initial = state.buildRequest("initial");
    expect(initial.maxTurns).toBe(INITIAL_PAGE_TURNS);
    expect(initial.maxTurns).toBe(5);
    expect(initial.sessionFile).toBe("/sessions/a.jsonl");
    expect(initial.before).toBeNull();
    expect(initial.entryId).toBeNull();

    const accepted = state.acceptPage(
      initial,
      pagePayload({
        ids: ["u1", "a1", "u2", "a2"],
        before: "cursor-1",
        hasMore: true,
      }),
    );
    expect(accepted.accepted).toBe(true);
    expect(state.entries.map((item) => item.id)).toEqual(["u1", "a1", "u2", "a2"]);
    expect(state.hasMore).toBe(true);

    const older = state.buildRequest("older");
    expect(older.maxTurns).toBe(SCROLL_PAGE_TURNS);
    expect(older.maxTurns).toBe(2);
    expect(older.before).toBe("cursor-1");
    expect(older.sessionFile).toBeNull();
    expect(state.buildRequest("older")).toBeNull(); // single request in flight
  });

  test("prepends older pages and dedupes only by stable entry id", () => {
    const state = startState();
    const initial = state.buildRequest("initial");
    state.acceptPage(
      initial,
      pagePayload({
        ids: ["u2", "a2", "u3", "a3"],
        before: "cursor-2",
        hasMore: true,
      }),
    );
    const older = state.buildRequest("older");
    const result = state.acceptPage(
      older,
      pagePayload({
        ids: ["u1", "a1", "u2", "a2"],
        before: "cursor-1",
        hasMore: true,
      }),
    );
    expect(result.accepted).toBe(true);
    expect(result.addedEntries.map((item) => item.id)).toEqual(["u1", "a1"]);
    expect(state.entries.map((item) => item.id)).toEqual(["u1", "a1", "u2", "a2", "u3", "a3"]);
    expect(state.turns[0]).toMatchObject({ start: 0, end: 1 });
  });

  test("empty older progress stops auto loading instead of looping", () => {
    const state = startState();
    const initial = state.buildRequest("initial");
    state.acceptPage(initial, pagePayload({ ids: ["u1", "a1"], before: "c1", hasMore: true }));
    const older = state.buildRequest("older");
    const result = state.acceptPage(
      older,
      pagePayload({
        ids: ["u1", "a1"],
        before: "c1",
        hasMore: true,
      }),
    );
    expect(result.accepted).toBe(true);
    expect(result.emptyProgress).toBe(true);
    expect(state.stalled).toBe(true);
    const token = state.beginLoadAll();
    expect(state.nextLoadAllRequest(token).done).toBe(true);
  });

  test("rejects stale, out-of-order and wrong-branch responses", () => {
    const state = startState();
    const first = state.buildRequest("initial");
    state.cancelLoadAll();
    // A newer request after reset makes the old token stale.
    state.startSession({
      workspaceId: "ws-1",
      sessionId: "sess-1",
      sessionFile: "/sessions/a.jsonl",
      runtimeInstanceId: "inst-1",
      branchGeneration: 0,
    });
    const firstStale = state.acceptPage(first, pagePayload({ ids: ["u1", "a1"] }));
    expect(firstStale).toEqual({ accepted: false, reason: "stale" });

    const current = state.buildRequest("initial");
    const branchMismatch = state.acceptPage(
      current,
      pagePayload({
        ids: ["u1", "a1"],
        branchGeneration: 9,
      }),
    );
    expect(branchMismatch).toEqual({ accepted: false, reason: "branch_changed" });
  });

  test("A->B->A UI generation rejects old session packets", () => {
    const state = startState();
    const oldRequest = state.buildRequest("initial");
    const a1 = state.identity.uiGeneration;
    state.startSession({ workspaceId: "ws-1", sessionId: "sess-b" });
    state.startSession({
      workspaceId: "ws-1",
      sessionId: "sess-1",
      sessionFile: "/sessions/a.jsonl",
      runtimeInstanceId: "inst-1",
      branchGeneration: 0,
    });
    expect(state.identity.uiGeneration).toBeGreaterThan(a1);
    expect(state.acceptPage(oldRequest, pagePayload({ ids: ["u1", "a1"] }))).toEqual({
      accepted: false,
      reason: "stale",
    });
  });

  test("unknown branch generation adopts the host page generation and heals a later mismatch once", () => {
    const state = startState();
    state.startSession({
      workspaceId: "ws-1",
      sessionId: "sess-1",
      sessionFile: "/sessions/a.jsonl",
      runtimeInstanceId: "inst-1",
      branchGeneration: null,
    });
    expect(state.identity.branchGeneration).toBeNull();
    const initial = state.buildRequest("initial");
    const accepted = state.acceptPage(
      initial,
      pagePayload({ ids: ["u1", "a1"], branchGeneration: 3 }),
    );
    expect(accepted.accepted).toBe(true);
    expect(state.identity.branchGeneration).toBe(3);

    const next = state.buildRequest("initial");
    const mismatch = state.acceptPage(
      next,
      pagePayload({ ids: ["u1", "a1"], branchGeneration: 4 }),
    );
    expect(mismatch).toEqual({ accepted: false, reason: "branch_changed" });
    // The stale generation is forgotten; the retried initial page adopts the host's.
    expect(state.identity.branchGeneration).toBeNull();
    const retried = state.buildRequest("initial");
    const recovered = state.acceptPage(
      retried,
      pagePayload({ ids: ["u1", "a1"], branchGeneration: 4 }),
    );
    expect(recovered.accepted).toBe(true);
    expect(state.identity.branchGeneration).toBe(4);
  });

  test("in-progress page is an explicit continuation, never EOF", () => {
    const state = startState();
    const initial = state.buildRequest("initial");
    const result = state.acceptPage(
      initial,
      pagePayload({
        ids: [],
        before: "scan-cursor",
        hasMore: null,
        status: "in_progress",
      }),
    );
    expect(result.accepted).toBe(true);
    expect(result.status).toBe("in_progress");
    expect(result.retryMode).toBe("initial");
    expect(state.status).toBe("in_progress");
    expect(state.hasMore).toBeNull();
    expect(state.gate().labelKey).toBe("messages.loadOlderHistory");
    const retry = state.buildRetryRequest();
    expect(retry.before).toBe("scan-cursor");
    expect(retry.sessionFile).toBeNull();
    expect(retry.maxTurns).toBe(INITIAL_PAGE_TURNS);
    const done = state.acceptPage(retry, pagePayload({ ids: ["u1", "a1"] }));
    expect(done.accepted).toBe(true);
    expect(state.gate().labelKey).toBeNull();

    // An older scan continues with the scroll budget.
    const olderState = startState();
    const initial2 = olderState.buildRequest("initial");
    olderState.acceptPage(
      initial2,
      pagePayload({ ids: ["u2", "a2"], before: "c2", hasMore: true }),
    );
    const olderReq = olderState.buildRequest("older");
    olderState.acceptPage(olderReq, {
      ...pagePayload({ ids: [], before: "scan-2", hasMore: null, status: "in_progress" }),
    });
    expect(olderState.buildRetryRequest().maxTurns).toBe(SCROLL_PAGE_TURNS);
  });

  test("locate requests use entryId and initial budget", () => {
    const state = startState();
    const locate = state.buildRequest("locate", { entryId: "a5" });
    expect(locate.entryId).toBe("a5");
    expect(locate.before).toBeNull();
    expect(locate.maxTurns).toBe(INITIAL_PAGE_TURNS);
  });

  test("load-all runs serial pages and can be cancelled", () => {
    const state = startState();
    const initial = state.buildRequest("initial");
    state.acceptPage(initial, pagePayload({ ids: ["u2", "a2"], before: "c2", hasMore: true }));
    const token = state.beginLoadAll();
    const step1 = state.nextLoadAllRequest(token);
    expect(step1.done).toBe(false);
    expect(step1.request.before).toBe("c2");
    // A second step is not issued while the first page is in flight.
    expect(state.nextLoadAllRequest(token).request).toBeNull();
    state.acceptPage(
      step1.request,
      pagePayload({ ids: ["u1", "a1"], before: null, hasMore: false }),
    );
    expect(state.nextLoadAllRequest(token)).toEqual({
      done: true,
      cancelled: false,
      request: null,
    });

    // Cancel invalidates a newly started load-all token.
    const state2 = startState();
    const initial2 = state2.buildRequest("initial");
    state2.acceptPage(initial2, pagePayload({ ids: ["u2", "a2"], before: "c2", hasMore: true }));
    const token2 = state2.beginLoadAll();
    const request = state2.nextLoadAllRequest(token2).request;
    expect(state2.loadAllTokenValid(token2)).toBe(true);
    state2.cancelLoadAll();
    expect(state2.loadAllTokenValid(token2)).toBe(false);
    expect(state2.nextLoadAllRequest(token2)).toMatchObject({ done: true, cancelled: true });
    // A cancelled in-flight response still validates as current? cancel only stops
    // the loop; the single in-flight page may still land.
    expect(state2.acceptPage(request, pagePayload({ ids: ["u1", "a1"] })).accepted).toBe(true);
  });

  test("gate copy is honest and never includes a remaining count", () => {
    const loading = describeHistoryGate({ loading: true });
    expect(loading).toEqual({
      visible: true,
      disabled: true,
      labelKey: "messages.loadingOlderHistory",
    });
    const more = describeHistoryGate({ hasMore: true });
    expect(more.labelKey).toBe("messages.loadOlderHistory");
    expect(JSON.stringify(more)).not.toMatch(/\d+\s*(more|remaining|剩余)/);
    expect(describeHistoryGate({ hasMore: false })).toEqual({
      visible: false,
      disabled: false,
      labelKey: null,
    });
  });
});

describe("HistoryPageState live tail and anchors", () => {
  test("buffers raw live events bounded without turning them into persisted entries", () => {
    const state = startState();
    for (let index = 0; index < LIVE_EVENT_BUFFER_LIMIT + 5; index += 1) {
      state.applyLiveEvent({
        type: "message_end",
        message: { role: "assistant", content: `x${index}` },
      });
    }
    expect(state.entries).toEqual([]);
    expect(state.liveEvents).toHaveLength(LIVE_EVENT_BUFFER_LIMIT);
    expect(state.liveTruncated).toBe(true);
  });

  test("turn_end checkpoint clears persisted live events and requests disk resync", () => {
    const state = startState();
    state.applyLiveEvent({ type: "message_end", entryId: "a1", message: { role: "assistant" } });
    state.applyLiveEvent({ type: "message_end", entryId: "a2", message: { role: "assistant" } });
    const result = state.applyLiveEvent({
      type: "session_leaf",
      reason: "turn_end",
      leafState: "known",
      leafId: "a2",
      branchGeneration: 0,
      sessionFile: "/sessions/a.jsonl",
      sessionId: "sess-1",
      runtimeInstanceId: "inst-1",
      checkpoint: { leafId: "a2", entryIds: ["a1", "a2"] },
    });
    expect(result.resync).toBe(true);
    expect(state.needsDiskResync).toBe(true);
    expect(state.liveEvents).toEqual([]);
    expect(state.entries).toEqual([]); // raw events never became history
    expect(state.checkpoint).toEqual({ leafId: "a2", entryIds: ["a1", "a2"] });
  });

  test("sequence gap triggers explicit resync and clears live buffer", () => {
    const state = startState();
    state.applyLiveEvent({ type: "message_end" });
    const result = state.applyLiveEvent({ type: "event_sequence_gap" });
    expect(result).toEqual({ buffered: false, resync: true });
    expect(state.needsDiskResync).toBe(true);
    expect(state.liveEvents).toEqual([]);
    state.clearResyncNeed();
    expect(state.needsDiskResync).toBe(false);
  });

  test("a leaf anchor arriving from unknown requests one resync (leaf_unknown recovery)", () => {
    const state = startState({ branchGeneration: null });
    const arrived = state.applyLiveEvent({
      type: "session_leaf",
      reason: "session_start",
      leafState: "known",
      leafId: "a1",
      branchGeneration: 0,
      sessionFile: "/sessions/a.jsonl",
      sessionId: "sess-1",
      runtimeInstanceId: "inst-1",
    });
    expect(arrived.anchorArrived).toBe(true);
    expect(arrived.resync).toBe(true);
    state.clearResyncNeed();
    const repeat = state.applyLiveEvent({
      type: "session_leaf",
      reason: "session_start",
      leafState: "known",
      leafId: "a1",
      branchGeneration: 0,
      sessionFile: "/sessions/a.jsonl",
      sessionId: "sess-1",
      runtimeInstanceId: "inst-1",
    });
    expect(repeat.anchorArrived).toBe(false);
    expect(repeat.resync).toBe(false);
  });

  test("branch and file identity changes reset loaded pages; takeover-only anchor keeps pages", () => {
    const state = startState();
    const initial = state.buildRequest("initial");
    state.acceptPage(initial, pagePayload({ ids: ["u1", "a1"], before: "c1", hasMore: true }));

    // Same file/session/branch: mirror/owner takeover does not reset.
    const same = state.applyLeafAnchor({
      leafState: "known",
      leafId: "a1",
      branchGeneration: 0,
      sessionFile: "/sessions/a.jsonl",
      sessionId: "sess-1",
      runtimeInstanceId: "inst-1",
    });
    expect(same.reset).toBe(false);
    expect(state.entries).toHaveLength(2);

    // session_tree advances the branch generation -> old pages/cursor invalid.
    const branch = state.applyLeafAnchor({
      leafState: "known",
      leafId: "a0",
      branchGeneration: 1,
      sessionFile: "/sessions/a.jsonl",
      sessionId: "sess-1",
      runtimeInstanceId: "inst-1",
    });
    expect(branch.reset).toBe(true);
    expect(state.entries).toEqual([]);
    expect(state.before).toBeNull();
    expect(state.needsDiskResync).toBe(true);

    const initial2 = state.buildRequest("initial");
    state.acceptPage(initial2, pagePayload({ ids: ["u1", "a1"], branchGeneration: 1 }));

    // Same-process Fork/New file resets identity too.
    const fork = state.applyLeafAnchor({
      leafState: "known",
      leafId: "entry-fork",
      branchGeneration: 0,
      sessionFile: "/sessions/fork.jsonl",
      sessionId: "sess-fork",
      runtimeInstanceId: "inst-1",
    });
    expect(fork.reset).toBe(true);
    expect(state.identity.sessionFile).toBe("/sessions/fork.jsonl");
    expect(state.identity.sessionId).toBe("sess-fork");
    expect(state.entries).toEqual([]);
  });
});

test("dedupeEntriesByStableId keeps first occurrence and ignores identical content", () => {
  const first = { id: "e1", message: { role: "user", content: "same" } };
  const duplicate = { id: "e1", message: { role: "user", content: "same" } };
  const sameContentOtherId = { id: "e2", message: { role: "user", content: "same" } };
  const noId = { id: null, message: { role: "user", content: "x" } };
  expect(dedupeEntriesByStableId([first, duplicate, sameContentOtherId, noId])).toEqual([
    first,
    sameContentOtherId,
    noId,
  ]);
});

test("tail resync preserves older loaded pages and dedupes overlapping stable ids", () => {
  const state = startState();
  const initial = state.buildRequest("initial");
  state.acceptPage(initial, pagePayload({ ids: ["u4", "a4"], before: "c2", hasMore: true }));
  const older = state.buildRequest("older");
  state.acceptPage(
    older,
    pagePayload({ ids: ["u2", "a2", "u3", "a3"], before: "c1", hasMore: true }),
  );
  const resync = state.buildTailResyncRequest();
  expect(resync.mode).toBe("resync");
  expect(resync.before).toBeNull();
  expect(resync.maxTurns).toBe(INITIAL_PAGE_TURNS);
  const result = state.acceptPage(
    resync,
    pagePayload({ ids: ["u3", "a3", "u4", "a4", "u5", "a5"], before: null, hasMore: false }),
  );
  expect(result.accepted).toBe(true);
  expect(result.resync).toBe(true);
  expect(state.entries.map((item) => item.id)).toEqual([
    "u2",
    "a2",
    "u3",
    "a3",
    "u4",
    "a4",
    "u5",
    "a5",
  ]);
});

test("atLatest survives older prepends and clears on locate until a fresh initial page", () => {
  const state = startState();
  const initial = state.buildRequest("initial");
  state.acceptPage(initial, pagePayload({ ids: ["u2", "a2"], before: "c2", hasMore: true }));
  expect(state.atLatest).toBe(true);
  const older = state.buildRequest("older");
  state.acceptPage(older, pagePayload({ ids: ["u1", "a1"], before: "c1", hasMore: true }));
  expect(state.atLatest).toBe(true);
  // Locate replaces the window with an older page: not the latest tail.
  const locate = state.buildRequest("locate", { entryId: "u0" });
  const located = state.acceptPage(locate, pagePayload({ ids: ["u0", "a0"] }));
  expect(located.replaced).toBe(true);
  expect(state.atLatest).toBe(false);
  // Session/branch reset restores latest.
  state.startSession({
    workspaceId: "ws-1",
    sessionId: "sess-2",
    sessionFile: "/sessions/b.jsonl",
    runtimeInstanceId: "inst-1",
    branchGeneration: 0,
  });
  expect(state.atLatest).toBe(true);
  // A fresh initial page restores latest from a located window.
  const locate2 = state.buildRequest("locate", { entryId: "u0" });
  state.acceptPage(locate2, pagePayload({ ids: ["u0", "a0"] }));
  expect(state.atLatest).toBe(false);
  const fresh = state.buildRequest("initial");
  state.acceptPage(fresh, pagePayload({ ids: ["u4", "a4"] }));
  expect(state.atLatest).toBe(true);
});

test("dropInvalidatedCursor clears the consumed cursor and recovers once until a cursor page succeeds", () => {
  const state = startState();
  const initial = state.buildRequest("initial");
  state.acceptPage(initial, pagePayload({ ids: ["u2", "a2"], before: "c2", hasMore: true }));
  state.buildRequest("older");
  // The app clears pending/loading when the request settles as an error.
  state.pending = null;
  state.loading = false;
  expect(state.dropInvalidatedCursor()).toBe(true);
  expect(state.before).toBeNull();
  expect(state.hasMore).toBe(false);
  expect(state.status).toBe("idle");
  expect(state.entries.map((item) => item.id)).toEqual(["u2", "a2"]);
  expect(state.dropInvalidatedCursor()).toBe(false);
  // A recovery resync does not re-arm recovery (prevents retry loops).
  const resync = state.buildTailResyncRequest();
  state.acceptPage(resync, pagePayload({ ids: ["u2", "a2"], before: "c9", hasMore: true }));
  expect(state.cursorRecoveryUsed).toBe(true);
  // A successful cursor-based page re-arms it for a later file change.
  const older = state.buildRequest("older");
  expect(older).not.toBeNull();
  state.acceptPage(older, pagePayload({ ids: ["u0", "a0"], before: null, hasMore: false }));
  expect(state.cursorRecoveryUsed).toBe(false);
});

describe("HistoryPageState newer-direction pagination", () => {
  test("locates an older window then appends newer pages through the after cursor", () => {
    const state = startState();
    const initial = state.buildRequest("initial");
    state.acceptPage(
      initial,
      pagePayload({ ids: ["u8", "a8"], before: "b0", hasMore: true, after: null, hasNewer: false }),
    );
    expect(state.atLatest).toBe(true);
    expect(state.hasNewer).toBe(false);

    const locate = state.buildRequest("locate", { entryId: "u2" });
    state.acceptPage(
      locate,
      pagePayload({
        ids: ["u2", "a2", "u3", "a3"],
        before: "b1",
        hasMore: true,
        after: "n1",
        hasNewer: true,
      }),
    );
    expect(state.atLatest).toBe(false);
    expect(state.hasNewer).toBe(true);
    expect(state.after).toBe("n1");

    const newer = state.buildRequest("newer");
    expect(newer.mode).toBe("newer");
    expect(newer.after).toBe("n1");
    expect(newer.before).toBeNull();
    expect(newer.maxTurns).toBe(SCROLL_PAGE_TURNS);
    expect(newer.sessionFile).toBeNull();
    const appended = state.acceptPage(
      newer,
      pagePayload({
        ids: ["u2", "a2", "u4", "a4"],
        before: "b1",
        hasMore: true,
        after: "n2",
        hasNewer: true,
      }),
    );
    expect(appended.accepted).toBe(true);
    expect(appended.addedEntries.map((item) => item.id)).toEqual(["u4", "a4"]);
    expect(state.entries.map((item) => item.id)).toEqual(["u2", "a2", "u3", "a3", "u4", "a4"]);
    expect(state.after).toBe("n2");
    expect(state.hasNewer).toBe(true);
    expect(state.atLatest).toBe(false);

    const last = state.buildRequest("newer");
    const reached = state.acceptPage(
      last,
      pagePayload({
        ids: ["u6", "a6", "u8", "a8"],
        before: "b1",
        hasMore: true,
        after: null,
        hasNewer: false,
      }),
    );
    expect(reached.reachedLatest).toBe(true);
    expect(state.atLatest).toBe(true);
    expect(state.after).toBeNull();
    expect(state.hasNewer).toBe(false);
    expect(state.entries.map((item) => item.id).at(-1)).toBe("a8");
    expect(state.buildRequest("newer")).toBeNull();
  });

  test("newer in-progress continuation keeps the after intent until complete", () => {
    const state = startState();
    const initial = state.buildRequest("initial");
    state.acceptPage(
      initial,
      pagePayload({ ids: ["u8", "a8"], before: "b0", hasMore: true, after: "n1", hasNewer: true }),
    );
    const newer = state.buildRequest("newer");
    const progress = state.acceptPage(newer, { status: "in_progress", before: "scan-newer" });
    expect(progress.status).toBe("in_progress");
    expect(state.hasNewer).toBeNull();
    const retry = state.buildRetryRequest();
    expect(retry.mode).toBe("newer");
    expect(retry.before).toBe("scan-newer");
    state.acceptPage(
      retry,
      pagePayload({ ids: ["u9", "a9"], before: "b0", hasMore: true, after: null, hasNewer: false }),
    );
    expect(state.hasNewer).toBe(false);
    expect(state.atLatest).toBe(true);
    expect(state.entries.map((item) => item.id)).toEqual(["u8", "a8", "u9", "a9"]);
  });
});
