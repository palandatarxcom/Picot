// ABOUTME: Pure per-session paged-history state for the main chat.
// ABOUTME: Owns cursor/branch/UI-generation validation, load-all cancel and
// ABOUTME: a bounded live projection that never treats raw events as history.

export const INITIAL_PAGE_TURNS = 5;
export const SCROLL_PAGE_TURNS = 2;
export const LIVE_EVENT_BUFFER_LIMIT = 64;

function normalizeFile(value) {
  return typeof value === "string" && value ? value : null;
}

function normalizeId(value) {
  return typeof value === "string" && value ? value : null;
}

function stableEntryId(entry) {
  return typeof entry?.id === "string" && entry.id ? entry.id : null;
}

export function dedupeEntriesByStableId(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = stableEntryId(entry);
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(entry);
  }
  return out;
}

function turnsFromEntries(entries) {
  const turns = [];
  let currentStart = null;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry?.type !== "message" || !entry.message) continue;
    const isUser = entry.message.role === "user";
    if (isUser && currentStart !== null) {
      turns.push({ start: currentStart, end: index });
      currentStart = index;
    } else if (currentStart === null) {
      currentStart = index;
    }
  }
  if (currentStart !== null) turns.push({ start: currentStart, end: entries.length });
  return turns;
}

/** Honest gate copy: only state, never an invented remaining-turn count. */
export function describeHistoryGate({ status = "idle", hasMore = false, loading = false } = {}) {
  if (loading) {
    return { visible: true, disabled: true, labelKey: "messages.loadingOlderHistory" };
  }
  if (status === "in_progress") {
    return { visible: true, disabled: false, labelKey: "messages.loadOlderHistory" };
  }
  if (hasMore) {
    return { visible: true, disabled: false, labelKey: "messages.loadOlderHistory" };
  }
  return { visible: false, disabled: false, labelKey: null };
}

export class HistoryPageState {
  constructor() {
    this.identity = {
      workspaceId: null,
      sessionId: null,
      sessionFile: null,
      runtimeInstanceId: null,
      branchGeneration: null,
      uiGeneration: 0,
    };
    this.uiGeneration = 0;
    this.entries = [];
    this.turns = [];
    this.before = null;
    this.hasMore = false;
    this.status = "idle";
    this.loading = false;
    this.pending = null;
    this.requestSeq = 0;
    this.retryMode = null;
    this.loadAllToken = 0;
    this.loadAllActive = false;
    this.stalled = false;
    this.lastError = null;
    this.anchor = null;
    this.checkpoint = null;
    this.liveEvents = [];
    this.liveTruncated = false;
    this.needsDiskResync = false;
    // Accepted older page awaiting local DOM reveal (prefetch cache).
    this.prefetched = null;
    // One cursor-invalidation recovery per failure until a cursor page works.
    this.cursorRecoveryUsed = false;
  }

  startSession({
    workspaceId,
    sessionId,
    sessionFile = null,
    runtimeInstanceId = null,
    branchGeneration = null,
  }) {
    this.uiGeneration += 1;
    this.identity = {
      workspaceId: normalizeId(workspaceId),
      sessionId: normalizeId(sessionId),
      sessionFile: normalizeFile(sessionFile),
      runtimeInstanceId: normalizeId(runtimeInstanceId),
      branchGeneration: Number.isFinite(branchGeneration) ? branchGeneration : null,
      uiGeneration: this.uiGeneration,
    };
    this.resetPageHistory();
    this.anchor = null;
    this.checkpoint = null;
    this.liveEvents = [];
    this.liveTruncated = false;
    this.needsDiskResync = false;
    this.loadAllActive = false;
    this.loadAllToken += 1;
    return { ...this.identity };
  }

  resetPageHistory() {
    this.entries = [];
    this.turns = [];
    this.before = null;
    this.hasMore = false;
    this.status = "idle";
    this.loading = false;
    this.pending = null;
    this.stalled = false;
    this.lastError = null;
    this.continuationPending = false;
    this.retryMode = null;
    this.prefetched = null;
    this.cursorRecoveryUsed = false;
  }

  identityMatches(identity) {
    return (
      identity &&
      identity.workspaceId === this.identity.workspaceId &&
      identity.sessionId === this.identity.sessionId &&
      identity.sessionFile === this.identity.sessionFile &&
      identity.runtimeInstanceId === this.identity.runtimeInstanceId &&
      identity.branchGeneration === this.identity.branchGeneration &&
      identity.uiGeneration === this.identity.uiGeneration
    );
  }

  applyLeafAnchor(anchor) {
    if (!anchor || typeof anchor !== "object") return { reset: false };
    const next = { ...this.identity };
    let changed = false;
    if (anchor.sessionFile !== undefined) {
      const file = normalizeFile(anchor.sessionFile);
      if (file !== next.sessionFile) {
        next.sessionFile = file;
        changed = true;
      }
    }
    if (anchor.sessionId !== undefined && anchor.sessionId !== null) {
      const id = normalizeId(anchor.sessionId);
      if (id && id !== next.sessionId) {
        next.sessionId = id;
        changed = true;
      }
    }
    if (anchor.runtimeInstanceId !== undefined) {
      const instance = normalizeId(anchor.runtimeInstanceId);
      if (instance !== next.runtimeInstanceId) {
        next.runtimeInstanceId = instance;
        changed = true;
      }
    }
    if (Number.isFinite(anchor.branchGeneration)) {
      if (anchor.branchGeneration !== next.branchGeneration) {
        next.branchGeneration = anchor.branchGeneration;
        changed = true;
      }
    }
    this.anchor = { ...(this.anchor || {}), ...anchor };
    if (anchor.checkpoint && typeof anchor.checkpoint === "object") {
      this.checkpoint = anchor.checkpoint;
    }
    if (changed) {
      this.resetPageHistory();
      this.identity = next;
      this.needsDiskResync = true;
      this.loadAllActive = false;
      this.loadAllToken += 1;
    }
    return { reset: changed, identity: { ...this.identity } };
  }

  buildRequest(mode, options = {}) {
    if (this.loading) return null;
    if (!this.identity.sessionId) return null;
    let before = null;
    if (mode === "older") {
      if (!this.before) return null;
      if (!this.hasMore && this.status !== "in_progress" && !this.continuationPending) return null;
      before = this.before;
    } else if (mode !== "initial" && mode !== "locate") {
      return null;
    }
    if (mode === "locate" && !normalizeId(options.entryId)) return null;
    const token = ++this.requestSeq;
    const request = {
      token,
      mode,
      uiGeneration: this.identity.uiGeneration,
      identity: { ...this.identity },
      sessionFile: mode === "older" ? null : this.identity.sessionFile,
      before,
      entryId: mode === "locate" ? normalizeId(options.entryId) : null,
      maxTurns: options.maxTurns ?? (mode === "older" ? SCROLL_PAGE_TURNS : INITIAL_PAGE_TURNS),
      ...(Number.isFinite(options.maxBytes) ? { maxBytes: options.maxBytes } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    };
    this.loading = true;
    this.pending = request;
    return request;
  }

  /** Resume an explicit in-progress scan. The host cursor carries the
   * originating mode, so the client repeats that mode's budget (initial 5 /
   * older 2) and still sends only the opaque cursor. */
  buildRetryRequest() {
    if (this.loading || !this.before || this.status !== "in_progress") return null;
    const retryMode = this.retryMode ?? "older";
    const token = ++this.requestSeq;
    const request = {
      token,
      mode: retryMode,
      uiGeneration: this.identity.uiGeneration,
      identity: { ...this.identity },
      sessionFile: null,
      before: this.before,
      entryId: null,
      maxTurns: retryMode === "older" ? SCROLL_PAGE_TURNS : INITIAL_PAGE_TURNS,
    };
    this.loading = true;
    this.pending = request;
    return request;
  }

  /** Refetch the newest disk tail after a proven persistence checkpoint,
   * keeping already-loaded older pages; the accept path merges by stable ID. */
  buildTailResyncRequest() {
    if (this.loading || !this.identity.sessionId) return null;
    const token = ++this.requestSeq;
    const request = {
      token,
      mode: "resync",
      uiGeneration: this.identity.uiGeneration,
      identity: { ...this.identity },
      sessionFile: this.identity.sessionFile,
      before: null,
      entryId: null,
      maxTurns: INITIAL_PAGE_TURNS,
    };
    this.loading = true;
    this.pending = request;
    return request;
  }

  acceptPage(request, payload) {
    if (!request || !this.pending || request.token !== this.pending.token) {
      return { accepted: false, reason: "stale" };
    }
    if (
      !this.identityMatches(request.identity) ||
      request.uiGeneration !== this.identity.uiGeneration
    ) {
      this.pending = null;
      this.loading = false;
      return { accepted: false, reason: "stale" };
    }
    if (!payload || typeof payload !== "object") {
      this.pending = null;
      this.loading = false;
      this.lastError = "invalid_page";
      return { accepted: false, reason: "invalid" };
    }
    const payloadBranch = payload.branch;
    if (
      payloadBranch &&
      Number.isFinite(payloadBranch.branchGeneration) &&
      !Number.isFinite(this.identity.branchGeneration)
    ) {
      // The caller did not know this session's generation (fresh adoption):
      // the host's page is authoritative. A known generation still rejects.
      this.identity.branchGeneration = payloadBranch.branchGeneration;
    } else if (
      payloadBranch &&
      Number.isFinite(payloadBranch.branchGeneration) &&
      Number.isFinite(this.identity.branchGeneration) &&
      payloadBranch.branchGeneration !== this.identity.branchGeneration
    ) {
      this.pending = null;
      this.loading = false;
      // The host branch moved past the generation this client last knew
      // (missed anchor event): forget it so the next initial page adopts the
      // authoritative generation instead of rejecting forever.
      this.identity.branchGeneration = null;
      return { accepted: false, reason: "branch_changed" };
    }
    const status = payload.status === "in_progress" ? "in_progress" : "complete";
    if (status === "in_progress") {
      if (typeof payload.before !== "string" || !payload.before) {
        this.pending = null;
        this.loading = false;
        this.lastError = "invalid_cursor";
        return { accepted: false, reason: "invalid" };
      }
      this.pending = null;
      this.loading = false;
      this.lastError = null;
      this.status = "in_progress";
      this.before = payload.before;
      this.continuationPending = true;
      this.hasMore = null;
      this.retryMode = request.mode;
      return {
        accepted: true,
        status: "in_progress",
        before: payload.before,
        retryMode: request.mode,
        addedEntries: [],
        replaced: false,
      };
    }
    const pageEntries = Array.isArray(payload.entries) ? payload.entries : [];
    const pageTurns = Array.isArray(payload.turns) ? payload.turns : [];
    let addedEntries;
    let emptyProgress = false;
    let replaced = false;
    if (request.mode === "resync") {
      const deduped = dedupeEntriesByStableId(pageEntries);
      const pageIds = new Set(deduped.map(stableEntryId).filter(Boolean));
      const preserved = this.entries.filter((entry) => {
        const id = stableEntryId(entry);
        return !id || !pageIds.has(id);
      });
      this.pending = null;
      this.loading = false;
      this.lastError = null;
      this.status = "complete";
      this.entries = [...preserved, ...deduped];
      this.turns = turnsFromEntries(this.entries);
      this.before = typeof payload.before === "string" && payload.before ? payload.before : null;
      this.hasMore = payload.hasMore === true;
      this.retryMode = null;
      this.continuationPending = false;
      if (!this.hasMore) this.stalled = false;
      return {
        accepted: true,
        status: "complete",
        addedEntries: deduped,
        replaced: false,
        resync: true,
        tailEntries: deduped,
        hasMore: this.hasMore,
        emptyProgress: false,
        omitted: payload.omitted === true,
        before: this.before,
      };
    }
    // Any accepted cursor/initial/locate page re-arms cursor invalidation
    // recovery; a recovery resync deliberately does not (no retry loops).
    this.cursorRecoveryUsed = false;
    if (request.mode === "older") {
      const existingIds = new Set(
        this.entries.map(stableEntryId).filter((id) => typeof id === "string" && id),
      );
      addedEntries = [];
      for (const entry of pageEntries) {
        const id = stableEntryId(entry);
        if (id && existingIds.has(id)) continue;
        if (id) existingIds.add(id);
        addedEntries.push(entry);
      }
      emptyProgress =
        addedEntries.length === 0 && pageEntries.length >= 0 && payload.hasMore === true;
      const offset = addedEntries.length;
      this.entries = [...addedEntries, ...this.entries];
      this.turns = [
        ...pageTurns,
        ...this.turns.map((turn) => ({
          ...turn,
          start: Number.isFinite(turn.start) ? turn.start + offset : turn.start,
          end: Number.isFinite(turn.end) ? turn.end + offset : turn.end,
        })),
      ];
      if (emptyProgress) this.stalled = true;
    } else {
      const deduped = dedupeEntriesByStableId(pageEntries);
      addedEntries = deduped;
      replaced = true;
      this.prefetched = null;
      this.entries = deduped;
      this.turns = pageTurns;
      if (payload.hasMore === false) this.stalled = false;
    }
    this.pending = null;
    this.loading = false;
    this.lastError = null;
    this.status = "complete";
    this.before = typeof payload.before === "string" && payload.before ? payload.before : null;
    this.hasMore = payload.hasMore === true;
    this.retryMode = null;
    this.continuationPending = false;
    if (!this.hasMore) this.stalled = false;
    return {
      accepted: true,
      status: "complete",
      addedEntries,
      replaced,
      hasMore: this.hasMore,
      emptyProgress,
      omitted: payload.omitted === true,
      before: this.before,
    };
  }

  beginLoadAll() {
    if (this.loadAllActive) return null;
    this.loadAllActive = true;
    this.loadAllToken += 1;
    return this.loadAllToken;
  }

  cancelLoadAll() {
    this.loadAllActive = false;
    this.loadAllToken += 1;
    return this.loadAllToken;
  }

  loadAllTokenValid(token) {
    return this.loadAllActive && token === this.loadAllToken;
  }

  nextLoadAllRequest(token) {
    if (!this.loadAllTokenValid(token)) return { done: true, cancelled: true, request: null };
    if (!this.hasMore || !this.before || this.stalled) {
      this.loadAllActive = false;
      return { done: true, cancelled: false, request: null };
    }
    const request = this.buildRequest("older");
    return { done: false, cancelled: false, request };
  }

  applyLiveEvent(event) {
    if (!event || typeof event !== "object") return { buffered: false, resync: false };
    if (event.type === "event_sequence_gap" || event.type === "protocol_error") {
      this.liveEvents = [];
      this.needsDiskResync = true;
      return { buffered: false, resync: true };
    }
    if (event.type === "session_leaf") {
      const leaf = event;
      const hadUsableAnchor =
        this.anchor?.leafState === "known" || this.anchor?.leafState === "null";
      this.applyLeafAnchor({
        leafState: leaf.leafState,
        leafId: leaf.leafId ?? null,
        branchGeneration: leaf.branchGeneration,
        sessionFile: leaf.sessionFile,
        sessionId: leaf.sessionId,
        runtimeInstanceId: leaf.runtimeInstanceId,
        checkpoint: leaf.checkpoint || null,
      });
      const anchorArrived =
        !hadUsableAnchor &&
        (this.anchor?.leafState === "known" || this.anchor?.leafState === "null");
      if (anchorArrived) this.needsDiskResync = true;
      const entryIds = Array.isArray(leaf.checkpoint?.entryIds)
        ? leaf.checkpoint.entryIds.filter((id) => typeof id === "string" && id)
        : [];
      if (entryIds.length > 0) {
        const persisted = new Set(entryIds);
        this.liveEvents = this.liveEvents.filter((buffered) => !persisted.has(buffered.entryId));
      }
      if (
        anchorArrived ||
        ["turn_end", "agent_end", "agent_settled", "session_tree"].includes(leaf.reason) ||
        entryIds.length > 0
      ) {
        this.needsDiskResync = true;
      }
      return { buffered: false, resync: this.needsDiskResync, anchorArrived };
    }
    this.liveEvents.push(event);
    if (this.liveEvents.length > LIVE_EVENT_BUFFER_LIMIT) {
      this.liveEvents.splice(0, this.liveEvents.length - LIVE_EVENT_BUFFER_LIMIT);
      this.liveTruncated = true;
    }
    return { buffered: true, resync: this.needsDiskResync };
  }

  clearResyncNeed() {
    this.needsDiskResync = false;
  }

  /** A cursor was rejected because the session file changed: drop the
   * consumed cursor and any cached prefetch, keeping loaded entries. Only
   * the first invalidation recovers (returns true); later ones just clear
   * the stale cursor so no request uses it again. */
  dropInvalidatedCursor() {
    const canRecover = !this.cursorRecoveryUsed;
    this.cursorRecoveryUsed = true;
    this.before = null;
    this.prefetched = null;
    this.hasMore = false;
    this.status = "idle";
    this.stalled = false;
    this.retryMode = null;
    this.continuationPending = false;
    return canRecover;
  }

  gate() {
    return describeHistoryGate({
      status: this.status,
      hasMore: this.hasMore === true || Boolean(this.prefetched),
      loading: this.loading,
    });
  }
}
