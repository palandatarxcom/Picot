import { localPathKey, sameLocalPath } from "../workspace/path-utils.js";

// ABOUTME: The one task-state projection behind tab lights, project rollups and the toolbar.
// ABOUTME: Four states (waiting > failed > working > unread), unknown never fakes idle.

/**
 * Highest first. A session shows only its highest state; the lower facts stay
 * recorded, so answering a wait reveals the failure below it (spec §2.2.1).
 */
export const TASK_STATES = ["waiting", "failed", "working", "unread"];

function idKey(workspaceId, sessionId) {
  return `${workspaceId || ""}\u0000${sessionId || ""}`;
}

function stateRank(state) {
  return TASK_STATES.indexOf(state);
}

/**
 * One record per session, keyed by its session file (the identity every event
 * and view act already speaks) with the workspace/session id pair as fallback
 * for a tab whose file is not known yet.
 */
export function createTaskStatus() {
  /** @type {Map<string, object>} */
  const records = new Map();
  /** requestId → record, so an answer lands on the session that asked. */
  const byRequest = new Map();
  /** "ws\0sessionId" → record key, so a rebound id still finds its facts. */
  const bySessionId = new Map();
  /** workspaceIds whose rollup cannot be trusted. */
  const incompleteProjects = new Set();
  let snapshotKnown = true;
  let connected = true;
  let token = 0;
  // Identity of the daemon process whose facts these are (spec §2.2.4).
  let factIncarnation = "";
  // A dropped fact (or a lost connection) makes the whole fact set unprovable
  // until a fresh snapshot lands: no light may claim completeness meanwhile.
  let factsStale = false;

  /**
   * One record per session, whichever identity a frame happens to carry: an
   * event speaks the file, a host fact speaks workspace+session. Aliasing both
   * keys onto the same record is what keeps a fact from updating a twin nobody
   * reads.
   */
  function resolveRecord(identity = {}) {
    const keys = [];
    if (identity.sessionFile) keys.push(`file:${localPathKey(identity.sessionFile)}`);
    if (identity.workspaceId && identity.sessionId) {
      keys.push(`id:${idKey(identity.workspaceId, identity.sessionId)}`);
    }
    for (const key of keys) {
      const found = records.get(key);
      if (found) return { record: found, keys };
    }
    if (identity.workspaceId && identity.sessionId) {
      const found = bySessionId.get(idKey(identity.workspaceId, identity.sessionId));
      if (found) return { record: found, keys };
    }
    return { record: null, keys };
  }

  function recordFor(identity = {}) {
    const resolved = resolveRecord(identity);
    if (resolved.record) {
      const record = resolved.record;
      for (const key of resolved.keys) records.set(key, record);
      applyIdentity(record, identity);
      return record;
    }
    const key = resolved.keys[0] ?? null;
    if (!key) return null;
    let record = null;
    if (!record) {
      record = {
        workspaceId: "",
        sessionId: "",
        sessionFile: "",
        instanceId: "",
        working: false,
        waiting: new Set(),
        failed: null,
        unread: null,
        observed: false,
        live: false,
        factsIncomplete: false,
        // A session whose blocking dialogs this window cannot receive (another
        // window owns it): its running/finished facts are readable, its
        // "nothing is waiting" claim is not — until the host publishes the
        // count, which is the proof.
        waitingUnproven: false,
        // Host facts: blocking dialogs still waiting (a COUNT, never a body),
        // the newest result epoch, and the ordering sequence they arrived with.
        pendingRequests: null,
        running: false,
        outcome: null,
        resultEpoch: 0,
        viewedEpoch: 0,
        failedEpoch: 0,
        factSequence: 0,
        factIncarnation: "",
        // Local event facts from a daemon this window can no longer vouch for.
        fallbackStale: false,
        // This session has had host facts at least once: after a daemon restart
        // it must be re-proven instead of silently reading as idle.
        hadHostFacts: false,
      };
      records.set(key, record);
    }
    for (const alias of resolved.keys) records.set(alias, record);
    applyIdentity(record, identity);
    return record;
  }

  function applyIdentity(record, identity) {
    if (identity.workspaceId) record.workspaceId = String(identity.workspaceId);
    if (identity.sessionId) record.sessionId = String(identity.sessionId);
    if (identity.sessionFile) record.sessionFile = String(identity.sessionFile);
    if (record.workspaceId && record.sessionId) {
      bySessionId.set(idKey(record.workspaceId, record.sessionId), record);
    }
  }

  function find(identity = {}) {
    return resolveRecord(identity).record;
  }

  /**
   * `forRollup` selects the PROJECT row / toolbar projection: on unprovable
   * facts it keeps the last known colour (never claiming idle). The SESSION
   * light keeps its original stale semantics — unknown, except a known wait
   * (spec §2.2.4, supervisor ruling on A39).
   */
  function stateOfRecord(record, { forRollup = false } = {}) {
    const state = rawStateOfRecord(record);
    if (!factsStale) return state;
    if (forRollup) return state === "idle" ? "unknown" : state;
    const knownWait = (record?.pendingRequests ?? 0) > 0 || (record?.waiting?.size ?? 0) > 0;
    return knownWait ? "waiting" : "unknown";
  }

  function rawStateOfRecord(record) {
    if (!record) return snapshotKnown ? "idle" : "unknown";
    // Host facts are the authority once they exist: they carry the running
    // flag, the dialog count and the result version the window confirmed. Local
    // event bookkeeping is a fallback for a host that publishes none (older
    // daemon, or the first frames before the first fact).
    if (record.factSequence > 0) {
      if (record.pendingRequests > 0) return "waiting";
      // The newest failure anyone has not viewed outranks a newer success: the
      // user still has an error to look at (spec §2.2.1).
      // A failure is reviewed when the read watermark reaches it — the same
      // watermark at which the session itself was read (spec §2.2.5).
      const failureEpoch =
        record.failedEpoch || (record.outcome === "failed" ? record.resultEpoch : 0);
      if (failureEpoch > record.viewedEpoch) return "failed";
      if (record.running) return "working";
      if (record.outcome === "finished" && record.resultEpoch > record.viewedEpoch) return "unread";
      return snapshotKnown ? "idle" : "unknown";
    }
    // Local facts from a previous daemon process are not evidence about this
    // one: stay unknown until the new daemon says something.
    if (record.fallbackStale) return "unknown";
    if (record.waiting.size > 0) return "waiting";
    if (record.failed !== null) return "failed";
    if (record.working) return "working";
    if (record.unread !== null) return "unread";
    return snapshotKnown ? "idle" : "unknown";
  }

  /** Newest run on this session: a fresh instance supersedes the old target. */
  function noteWorking(identity, { instanceId = "" } = {}) {
    const record = recordFor(identity);
    if (!record) return;
    record.observed = true;
    // A new run never erases an unviewed failure or an unseen finish: the
    // priority order keeps showing them until the user views that result.
    record.working = true;
    if (instanceId) record.instanceId = instanceId;
  }

  /**
   * The authoritative end of a run. `failed` is the host/Pi verdict, never a
   * mid-run tool error; an aborted run creates neither light. Events from a
   * superseded instance are ignored so an old run cannot overwrite a new one.
   */
  function noteFinished(
    identity,
    { failed = false, aborted = false, instanceId = "", epoch = 0 } = {},
  ) {
    const record = recordFor(identity);
    if (!record) return null;
    record.observed = true;
    if (instanceId && record.instanceId && instanceId !== record.instanceId) return null;
    record.working = false;
    if (aborted) {
      record.waiting.clear();
      record.pendingRequests = 0;
      return null;
    }
    // With host facts this marker is NOT created here: the host publishes the
    // authoritative result (outcome + epoch) for exactly this end, and a local
    // guess would either use a stale epoch or resurrect a result another window
    // already viewed (spec §2.2.3).
    if (record.factSequence > 0) return null;
    token += 1;
    if (epoch > 0) record.resultEpoch = epoch;
    const marker = epoch > 0 ? epoch : token;
    if (failed) {
      record.failed = marker;
      record.unread = null;
    } else {
      record.unread = marker;
    }
    return marker;
  }

  function noteWaiting(identity, requestId) {
    if (!requestId) return;
    const record = recordFor(identity);
    if (!record) return;
    record.observed = true;
    record.waiting.add(String(requestId));
    byRequest.set(String(requestId), record);
    return record;
  }

  /** Clearing needs the authoritative answer/cancel, not a look at the card. */
  function resolveWaiting(requestId) {
    const record = byRequest.get(String(requestId));
    if (!record) return;
    byRequest.delete(String(requestId));
    record.waiting.delete(String(requestId));
  }

  function resolveWaitingFor(identity) {
    const record = find(identity);
    if (!record) return;
    for (const requestId of record.waiting) {
      if (byRequest.get(requestId) === record) byRequest.delete(requestId);
    }
    record.waiting.clear();
  }

  /**
   * One host-published fact (spec §2.2.3). Whole values, never deltas, ordered
   * by the host's `sequence`: an older snapshot row can never overwrite a newer
   * broadcast. A fact proves what this window cannot observe itself — the
   * dialog count of another window's runtime, whether it is running, and which
   * result version is newest and whether anyone viewed it.
   */
  function noteTaskFact(fact = {}) {
    const incarnation = String(fact.incarnation || "");
    // A fact from a process this window is no longer talking to is not
    // evidence (a late frame from the previous daemon after a restart).
    if (incarnation && factIncarnation && incarnation !== factIncarnation) return null;
    const record = recordFor({ workspaceId: fact.workspaceId, sessionId: fact.sessionId });
    if (!record) return null;
    adoptIncarnation(incarnation);
    applyFact(record, fact, { incarnation, sequence: fact.sequence });
    return stateOfRecord(record);
  }

  /**
   * The whole fact set for this daemon process: identity, ordering tag and one
   * row per session it has facts for.
   *
   * A row is applied only if the snapshot is at least as new as what this
   * window already knows — first incarnation included: an increment that
   * landed before the first snapshot must survive it (spec §2.2.3).
   */
  function applyFacts({ incarnation = "", sequence = 0, rows = [] } = {}) {
    const identity = String(incarnation || "");
    const snapshotSequence = Number(sequence) || 0;
    adoptIncarnation(identity);
    // A successful snapshot is what makes the fact set provable again.
    factsStale = false;
    const seen = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      const record = recordFor({
        workspaceId: row?.workspaceId || "",
        sessionId: row?.sessionId || "",
      });
      if (!record) continue;
      seen.add(record);
      applyFact(record, row, { incarnation: identity, sequence: snapshotSequence });
    }
    for (const record of uniqueRecords()) {
      if (seen.has(record)) continue;
      // "Not in the snapshot" is only authoritative when the snapshot is not
      // older than this record's facts. A fact that arrived while the read was
      // in flight stays; a fact from a previous daemon does not.
      if (record.factIncarnation && record.factIncarnation !== identity) {
        resetFactState(record);
        continue;
      }
      if (snapshotSequence >= record.factSequence) resetFactState(record);
    }
    return stateOfRecord;
  }

  function uniqueRecords() {
    return new Set(records.values());
  }

  /**
   * A daemon incarnation change (restart) invalidates everything the PREVIOUS
   * daemon's events taught this window: its local fallback facts and its fact
   * baselines are not evidence about the new process. Records stay "unknown"
   * until the new daemon publishes a fact for them (spec §2.2.4).
   */
  function adoptIncarnation(incarnation) {
    const identity = String(incarnation || "");
    if (!identity || identity === factIncarnation) return false;
    factIncarnation = identity;
    for (const record of uniqueRecords()) {
      resetFactState(record);
      // Local event facts were produced by whatever process was talking before
      // this one: they are not evidence about the new daemon, so a session that
      // had them reads "unknown" until the new daemon publishes a fact
      // (spec §2.2.4). A session with no local facts has nothing to invalidate.
      const hadLocalFacts =
        record.working ||
        record.waiting.size > 0 ||
        record.failed !== null ||
        record.unread !== null;
      // Host facts from the previous process are equally stale: the new daemon
      // has to say something before this session may read as idle.
      const hadHostFacts = record.hadHostFacts === true;
      record.working = false;
      record.waiting.clear();
      record.failed = null;
      record.unread = null;
      if (hadLocalFacts || hadHostFacts) record.fallbackStale = true;
    }
    return true;
  }

  /**
   * Forget what the host said about this session. Local event bookkeeping is a
   * different fact source and is left alone here: with no host facts it is all
   * this window has (a daemon that publishes none is not "nothing is waiting").
   */
  function resetFactState(record) {
    record.factSequence = 0;
    record.factIncarnation = "";
    record.pendingRequests = null;
    record.running = false;
    record.outcome = null;
    record.resultEpoch = 0;
    record.viewedEpoch = 0;
    record.failedEpoch = 0;
  }

  function applyFact(record, fact, { incarnation = "", sequence = 0 } = {}) {
    const identity = String(incarnation || "");
    if (identity && record.factIncarnation && identity !== record.factIncarnation) {
      // A different daemon: its numbers are a new baseline.
      resetFactState(record);
    }
    const order = Number(sequence) || 0;
    if (order && order < record.factSequence) return;
    if (identity) record.factIncarnation = identity;
    if (order) record.factSequence = order;
    if (fact.instanceId) record.instanceId = String(fact.instanceId);
    // The host counts the dialogs itself: local ids are a subset of that count,
    // so the count replaces them instead of adding up.
    record.waiting.clear();
    record.pendingRequests = Number(fact.pendingRequests) || 0;
    record.running = fact.running === true;
    record.outcome = fact.outcome === "failed" || fact.outcome === "finished" ? fact.outcome : null;
    record.resultEpoch = Number(fact.resultEpoch) || 0;
    record.viewedEpoch = Number(fact.viewedEpoch) || 0;
    record.failedEpoch = Number(fact.failedEpoch) || 0;
    record.waitingUnproven = false;
    record.factsIncomplete = false;
    record.fallbackStale = false;
    record.hadHostFacts = true;
    record.observed = true;
  }

  /** The newest result version this window has not read yet (0 = none). */
  function pendingViewEpoch(identity) {
    const record = find(identity);
    if (!record) return 0;
    return record.resultEpoch > record.viewedEpoch ? record.resultEpoch : 0;
  }

  /** The facts version this window is working against (for identity checks). */
  function factVersion(identity = {}) {
    let record = find(identity);
    if (!record && identity.sessionFile) {
      // A record aliased by workspace+session only: the file still names the
      // same session for the painter.
      for (const candidate of uniqueRecords()) {
        if (candidate.sessionFile && sameLocalPath(candidate.sessionFile, identity.sessionFile)) {
          record = candidate;
          break;
        }
      }
    }
    if (!record) return { resultEpoch: 0, incarnation: factIncarnation, sequence: 0 };
    return {
      resultEpoch: record.resultEpoch,
      incarnation: record.factIncarnation,
      sequence: record.factSequence,
    };
  }

  /**
   * The result was presented in a visible, focused window: the local fallback
   * markers go. With host facts the light clears when the host confirms the
   * version — a view is never its own proof (spec §2.2.3).
   */
  function markViewed(identity) {
    const record = find(identity);
    if (!record) return;
    record.observed = true;
    record.failed = null;
    record.unread = null;
  }

  function markObserved(identity) {
    const record = recordFor(identity);
    if (!record) return;
    record.observed = true;
    // An unreadable live list is a one-off; an unfetchable dialog is not.
    if (!record.waitingUnproven) record.factsIncomplete = false;
  }

  /**
   * This window can read the session's activity but never its blocking
   * dialogs (another window holds the runtime; the host keeps dialogs
   * owner-scoped). Running/finished facts stay usable, "no request is waiting"
   * does not (spec §2.2.4).
   */
  function noteDialogUnreachable(identity) {
    const record = recordFor(identity);
    if (!record) return;
    // A host fact (count + epoch) already answers this: no guessing needed.
    if (record.factSequence > 0) return;
    record.waitingUnproven = true;
    record.factsIncomplete = true;
  }

  /**
   * Live runtimes this window has not watched cannot be proven to have no
   * pending request, failure or unseen result (spec §2.2.4): the project
   * rollup stays marked incomplete instead of claiming idle.
   */
  function noteLive(identity, { streaming = false, instanceId = "" } = {}) {
    const record = recordFor(identity);
    if (!record) return;
    record.live = true;
    if (instanceId && !record.instanceId) record.instanceId = String(instanceId);
    // A snapshot may light the run; only it (not the absence of a row) may
    // darken one whose owner already reported its run facts.
    if (streaming) record.working = true;
    else if (!record.observed) record.working = false;
    if (!record.observed) record.factsIncomplete = true;
  }

  /** The runtime list answered: sessions absent from it are not live. */
  function endLivePass() {
    for (const record of records.values()) record.live = false;
  }

  function setSnapshotKnown(known) {
    snapshotKnown = known !== false;
  }

  /** The host dropped a fact: nothing it published can be trusted as complete. */
  function invalidateFacts() {
    factsStale = true;
  }

  function setConnected(isConnected) {
    connected = isConnected !== false;
  }

  function setProjectIncomplete(workspaceId, flag) {
    const workspace = String(workspaceId || "");
    if (!workspace) return;
    if (flag === false) incompleteProjects.delete(workspace);
    else incompleteProjects.add(workspace);
  }

  function sessionState(identity) {
    return stateOfRecord(find(identity));
  }

  /**
   * Whether the projection has a fact of its own for this session — host
   * facts, local event fallback, or a stale record that must read unknown.
   * Without one `sessionState` is only the snapshot's idle default, and the
   * classic row keeps its own attention/unread sets as the light source.
   */
  function hasSessionFacts(identity) {
    const record = find(identity);
    if (!record) return false;
    return (
      record.factSequence > 0 ||
      record.fallbackStale === true ||
      record.working ||
      record.waiting.size > 0 ||
      record.failed !== null ||
      record.unread !== null
    );
  }

  /**
   * Highest state across every session this window can attribute to the
   * project — open tabs, background tabs, and sessions without a tab.
   */
  function projectSummary(workspaceId) {
    const workspace = String(workspaceId || "");
    let best = null;
    let incomplete =
      !snapshotKnown || !connected || factsStale || incompleteProjects.has(workspace);
    for (const record of records.values()) {
      if (String(record.workspaceId || "") !== workspace) continue;
      if (record.factsIncomplete) incomplete = true;
      const state = stateOfRecord(record, { forRollup: true });
      if (stateRank(state) === -1) {
        if (state === "unknown") incomplete = true;
        continue;
      }
      if (best === null || stateRank(state) < stateRank(best)) best = state;
    }
    return { state: best, incomplete };
  }

  function projectSummaries() {
    const summaries = new Map();
    const workspaces = new Set(incompleteProjects);
    for (const record of records.values()) {
      if (record.workspaceId) workspaces.add(String(record.workspaceId));
    }
    for (const workspace of workspaces) {
      summaries.set(workspace, projectSummary(workspace));
    }
    return summaries;
  }

  /** The toolbar shows the CURRENT project's rollup and the same words. */
  function toolbarSummary(workspaceId) {
    if (!workspaceId)
      return { state: null, incomplete: !snapshotKnown || !connected, hasProject: false };
    const summary = projectSummary(workspaceId);
    return { ...summary, hasProject: true };
  }

  return {
    noteWorking,
    noteFinished,
    noteWaiting,
    resolveWaiting,
    resolveWaitingFor,
    markViewed,
    markObserved,
    noteTaskFact,
    applyFacts,
    pendingViewEpoch,
    factVersion,
    noteDialogUnreachable,
    noteLive,
    endLivePass,
    setSnapshotKnown,
    invalidateFacts,
    setConnected,
    setProjectIncomplete,
    sessionState,
    hasSessionFacts,
    projectSummary,
    projectSummaries,
    toolbarSummary,
  };
}
