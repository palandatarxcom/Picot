// ABOUTME: Owner-scoped terminal broker client: request correlation, snapshot
// ABOUTME: replay (checkpoint before strictly sequential journal), and reconnect.
// ABOUTME: Owns no DOM; visual rendering belongs to terminal-tab.js.
import { encodeBase64 } from "./terminal-tab.js";

/**
 * Command types whose failures the app classifies via consumeCommandType.
 * Success responses never echo requestId, so only these start-class commands
 * are tracked; a track-all map would grow for the workspace lifetime.
 */
const TRACKED_COMMAND_TYPES = new Set(["terminal_create", "terminal_restart"]);

/** Periodic checkpoint cadence while parsed output keeps arriving. */
const CHECKPOINT_INTERVAL_MS = 1000;
// Host-side checkpoint budget (terminal_manager CHECKPOINT_MAX_BYTES). A larger
// snapshot is rejected, and the rejection used to trigger a re-list whose full
// replay flashed the screen every second — so the client shrinks the snapshot
// itself instead of letting the host refuse it.
const CHECKPOINT_MAX_BYTES = 2 * 1024 * 1024;

/** A wire epoch is a number; `null`/`undefined` mean "not reported yet". */
export function toExitCode(value) {
  // Number(null) === 0: an absent code must stay null, not become 0.
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toEpoch(value) {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * TerminalClient owns the broker protocol surface for one owner/workspace:
 * request correlation, the workspace-generation compare token, and the
 * snapshot-before-journal replay state machine. It never touches the DOM and
 * never accepts owner/root/port hints — those are derived by the host.
 */
export class TerminalClient {
  /**
   * @param {object} opts
   * @param {(envelope: object) => (string|null)} opts.send -底层发送；接收完整 terminal_command envelope。
   * @param {(terminalId: string, generation: number) => object} opts.createTab - 为一个 terminal 创建渲染适配器。
   */
  constructor({ send, createTab, onRecoveryState = null }) {
    this.send = send;
    this.createTab = createTab;
    /** Per-tab recovery presentation callback: (terminalId, state, message). */
    this.onRecoveryState = onRecoveryState;
    /** Periodic checkpoint timer for dirty tabs (parsed live output). */
    this._checkpointTimer = null;
    this._checkpointInFlight = false;
    this._flushPromise = null;
    /** One list request per burst of transport-lag resync notices. */
    this._resyncQueued = false;
    /**
     * terminalId -> { tab, generation, lastDeliveredSequence, lastParsedSequence,
     * renderTail, restoreRevision, paused, failed, historyGap }
     */
    this.tabs = new Map();
    this.workspaceGeneration = null;
    this.requestCounter = 0;
    /** Remote binding from the canonical bootstrap target; null on Desktop. */
    this.binding = null;
    /** Bumped on every invalidation so old replies cannot satisfy new waiters. */
    this.epoch = 0;
    this.frozen = false;
    /**
     * Highest command id issued before the last invalidation. Ids are monotonic
     * (`tm-<n>`), so this one boundary answers "does this reply belong to the
     * current epoch?" for every response — including the high-frequency
     * input/ack families — without an unbounded requestId map (plan §4).
     */
    this.staleThrough = 0;
    /**
     * Remote attachment command phase: `null` (open), `"attaching"` (only the
     * controlled initial list may pass), or `"closed"` (no binding).
     */
    this.attachPhase = "closed";
    this.initialListSent = false;
    /** Pending sendAndAwait matchers awaiting a synchronous response. */
    this._awaiters = [];
    /**
     * requestId -> payload type for tracked start-class commands only,
     * used to classify command failures.
     */
    this._pendingCommands = new Map();
  }

  /** Update the host-owned workspace generation compare token. */
  setWorkspaceGeneration(generation) {
    const value = Number(generation);
    if (!Number.isSafeInteger(value) || value < 0) return false;
    this.workspaceGeneration = value;
    return true;
  }

  /**
   * Install the Remote binding captured from the canonical bootstrap target:
   * `{ workspaceId, sessionId, instanceId }`. Every command then carries it, and
   * the host admits the command only against that page and that exact runtime.
   * Desktop never calls this, so its envelope stays unchanged.
   */
  setBinding({ workspaceId, sessionId, instanceId } = {}) {
    const valid = [workspaceId, sessionId, instanceId].every(
      (value) => typeof value === "string" && value.trim(),
    );
    if (!valid) return false;
    this.binding = { workspaceId, sessionId, instanceId };
    return true;
  }

  /**
   * Invalidate the Remote binding and every in-flight waiter (plan §4). After
   * this the command gate is closed — no frame can be sent until a fresh
   * binding and generation are installed — existing awaiters settle with null
   * immediately, their timers are cleared, and the local tab projection is
   * disposed *without* closing daemon PTYs.
   *
   * Not `setWorkspaceGeneration(null)`: `Number(null)` is `0`, which would leave
   * the gate open on a stale page.
   */
  invalidateBinding() {
    this.binding = null;
    this.workspaceGeneration = null;
    this.epoch += 1;
    this.staleThrough = this.requestCounter;
    this.attachPhase = "closed";
    this.initialListSent = false;
    this.unfreeze();
    for (const awaiter of this._awaiters.splice(0)) {
      clearTimeout(awaiter.timer);
      awaiter.resolve(null);
    }
    this._pendingCommands.clear();
    this.reset();
  }

  /**
   * Start a Remote attachment attempt (plan §4). The previous binding,
   * generation and local tab projection are gone immediately, so no command —
   * least of all a keystroke through a still-mounted xterm — can be sent while
   * context is resolving. Until the authoritative list is applied only the one
   * controlled initial list is allowed through.
   */
  beginAttach() {
    this.invalidateBinding();
    this.attachPhase = "attaching";
  }

  /** The authoritative list for the current attempt is applied: input opens. */
  markReady() {
    this.attachPhase = null;
  }

  /**
   * True when a response carrying this requestId belongs to the current
   * invalidation epoch. Anything at or below the boundary was issued before the
   * last invalidation and must not touch current state (plan §4, R1).
   */
  isCurrentRequest(requestId) {
    const id = typeof requestId === "string" ? requestId : "";
    const serial = Number(id.slice(id.lastIndexOf("-") + 1));
    // Above the boundary it belongs to this epoch; above the counter it is not
    // an id this client ever issued.
    return (
      Number.isSafeInteger(serial) && serial > this.staleThrough && serial <= this.requestCounter
    );
  }

  /**
   * Freeze user command entry points for a locally initiated transition, while
   * still allowing the controlled pre-transition checkpoint (plan §4). xterm
   * keyboard input and panel controls both go through `command`, so this closes
   * them together instead of relying on the panel's interaction lock.
   */
  freeze() {
    this.frozen = true;
  }

  unfreeze() {
    this.frozen = false;
  }

  /** Drop every tab and destroy its adapter (e.g. before a full rebuild). */
  reset() {
    this._clearCheckpointTimer();
    for (const entry of this.tabs.values()) {
      // Supersede any in-flight restore/write so a late parser callback cannot
      // advance counters or send an ACK for a projection that no longer exists.
      entry.restoreRevision += 1;
      entry.tab.destroy?.();
    }
    this.tabs.clear();
    this._pendingCommands.clear();
  }

  /** Build a terminal_command envelope around an inner payload and send it. */
  command(payload) {
    if (this.workspaceGeneration === null) return null;
    // Freeze allows only the controlled checkpoint: everything else is a user
    // entry point whose binding is about to change.
    if (this.frozen && payload?.type !== "terminal_checkpoint") return null;
    // Attaching is not Ready: only the single controlled initial list may be
    // sent, never a user command (plan §4, R2).
    if (this.attachPhase === "attaching") {
      if (payload?.type !== "terminal_list" || this.initialListSent) return null;
      this.initialListSent = true;
    }
    // Programmatic input obeys the same per-tab gate as keystrokes.
    if (payload?.type === "terminal_input") {
      const entry = this.tabs.get(payload.terminalId);
      if (entry && !entry.inputReady) return null;
    }
    return this.sendEnvelope(payload);
  }

  /**
   * Self-initiated recovery traffic (ACK and list resync). Unlike `command`,
   * this stays available while the page is frozen or attaching: credit must keep
   * flowing so the host journal can be released, but it can never carry user
   * input. Restricted to the two read/credit frames.
   */
  sendRecoveryCommand(payload) {
    const type = payload?.type;
    if (type !== "terminal_ack" && type !== "terminal_list") return null;
    if (this.workspaceGeneration === null) return null;
    if (type === "terminal_ack") {
      const entry = this.tabs.get(payload.terminalId);
      if (!entry || entry.generation !== Number(payload.generation)) return null;
    }
    return this.sendEnvelope(payload);
  }

  /** Build and send one envelope; the caller has already applied its gates. */
  sendEnvelope(payload) {
    const requestId = `tm-${++this.requestCounter}`;
    const envelope = {
      type: "terminal_command",
      requestId,
      workspaceGeneration: this.workspaceGeneration,
      payload,
    };
    if (this.binding) Object.assign(envelope, this.binding);
    if (TRACKED_COMMAND_TYPES.has(payload?.type)) {
      this._pendingCommands.set(requestId, payload.type);
    }
    this.send(envelope);
    return requestId;
  }

  /**
   * Send a command and resolve when a matching synchronous response arrives
   * (resolved via resolveResponse from the app's event listener). Resolves
   * `null` on timeout so a stuck host cannot block the caller indefinitely.
   */
  sendAndAwait(payload, match, timeoutMs = 5000) {
    return new Promise((resolve) => {
      // Correlate by the requestId this client generated plus the epoch it was
      // generated in: a late reply from an invalidated attempt can neither
      // satisfy this waiter nor be satisfied by it.
      const requestId = this.command(payload);
      if (requestId === null) {
        resolve(null);
        return;
      }
      const awaiter = { resolve, match, requestId, epoch: this.epoch, timer: null };
      awaiter.timer = setTimeout(() => {
        const idx = this._awaiters.indexOf(awaiter);
        if (idx >= 0) {
          this._awaiters.splice(idx, 1);
          resolve(null);
        }
      }, timeoutMs);
      this._awaiters.push(awaiter);
    });
  }

  /** Return and forget the payload type associated with a failed command. */
  consumeCommandType(requestId) {
    const type = this._pendingCommands.get(requestId) || null;
    this._pendingCommands.delete(requestId);
    return type;
  }

  /** Resolve any sendAndAwait awaiter whose matcher accepts this response. */
  resolveResponse(msg) {
    if (msg?.requestId) this._pendingCommands.delete(msg.requestId);
    for (let i = this._awaiters.length - 1; i >= 0; i -= 1) {
      const awaiter = this._awaiters[i];
      if (awaiter.epoch !== this.epoch) continue;
      if (!msg?.requestId || msg.requestId !== awaiter.requestId) continue;
      if (awaiter.match(msg)) {
        const { resolve, timer } = awaiter;
        clearTimeout(timer);
        this._awaiters.splice(i, 1);
        resolve(msg);
      }
    }
  }

  /** Request a fresh terminal_list (used on attach, reconnect, and gap recovery). */
  requestList() {
    return this.command({ type: "terminal_list" });
  }

  /**
   * Serialize renderer mutations and checkpoint capture for one tab through a
   * single FIFO tail. A job from a superseded restore is refused before and
   * after it runs, so a late parser callback can never mutate live state.
   */
  enqueueRender(entry, operation) {
    const revision = entry.restoreRevision;
    const superseded = () => revision !== entry.restoreRevision || entry.tab.destroyed === true;
    const result = entry.renderTail
      .then(() => {
        if (superseded()) throw new Error("terminal restore superseded");
        return operation();
      })
      .then((value) => {
        if (superseded()) throw new Error("terminal restore superseded");
        return value;
      });
    entry.renderTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Apply a terminal_listed response: rebuild tabs from descriptors. Resolves
   * only after every listed tab has parsed its fixed replay target.
   */
  applyListed({ tabs } = {}) {
    const liveTabs = (tabs || []).filter((tab) => tab.status !== "restoredMetadata");
    const live = new Set(liveTabs.map((t) => t.terminalId));
    // Drop tabs the host no longer reports (closed/exited elsewhere).
    for (const id of [...this.tabs.keys()]) {
      if (!live.has(id)) this.removeTab(id);
    }
    return Promise.all(
      liveTabs.map((desc) =>
        this.applySnapshot({
          terminalId: desc.terminalId,
          generation: desc.generation,
          checkpoint: desc.checkpoint ?? null,
          checkpointWatermark: desc.checkpointWatermark,
          checkpointCols: desc.checkpointCols ?? null,
          checkpointRows: desc.checkpointRows ?? null,
          deliveryEpoch: desc.deliveryEpoch ?? null,
          historyGap: desc.historyGap,
          journal: desc.journal ? [desc.journal] : [],
          status: desc.status,
          exitCode: desc.exitCode ?? null,
        }),
      ),
    ).then(() => undefined);
  }

  /**
   * Restore one tab: write the serialized checkpoint, then the retained journal.
   * A fresh authoritative snapshot always replaces the projection — even when
   * the checkpoint bytes are empty — because only the host knows the current
   * state. Resolves after the replay target is parsed.
   */
  applySnapshot({
    terminalId,
    generation,
    checkpoint = null,
    checkpointWatermark = 0,
    checkpointCols = null,
    checkpointRows = null,
    deliveryEpoch = null,
    historyGap = false,
    journal = [],
    status = null,
    exitCode = null,
  }) {
    const generationNumber = Number(generation);
    let entry = this.tabs.get(terminalId);
    if (!entry || entry.generation !== generationNumber) {
      // A replacement generation owns the id: the old projection is gone.
      entry?.tab.destroy?.();
      entry = {
        terminalId,
        tab: this.createTab(terminalId, generationNumber),
        generation: generationNumber,
        lastDeliveredSequence: 0,
        lastParsedSequence: 0,
        renderTail: Promise.resolve(),
        restoreRevision: 0,
        paused: false,
        failed: false,
        historyGap: false,
        replayTarget: 0,
        deliveryEpoch: toEpoch(deliveryEpoch),
        dirty: false,
        checkpointInFlight: false,
        inputReady: false,
        recoveryState: undefined,
        recoveryMessage: "",
      };
      this.tabs.set(terminalId, entry);
      // The first fit (after the font loads) is what makes geometry measurable.
      // Re-check readiness when it lands instead of awaiting it inside the
      // replay: a hidden tab stays unready until it is activated and refitted.
      void entry.tab.ready?.then(
        () => {
          if (this.tabs.get(terminalId) === entry) this._refreshRecoveryState(entry);
        },
        () => undefined,
      );
    }
    const hasCheckpoint = checkpoint !== null && checkpoint !== undefined;
    // A snapshot with screen state cannot be replayed faithfully without the
    // geometry it was captured at: reject it loudly instead of fitting it at an
    // arbitrary size, and leave the host journal untouched.
    const geometry =
      Number.isInteger(checkpointCols) &&
      Number.isInteger(checkpointRows) &&
      checkpointCols > 0 &&
      checkpointRows > 0
        ? { cols: checkpointCols, rows: checkpointRows }
        : null;
    const emptyCheckpoint = !hasCheckpoint || String(checkpoint).length === 0;
    // Without a checkpoint nothing may be claimed as parsed: the retained tail
    // starts wherever the host says it starts.
    const base = hasCheckpoint ? Number(checkpointWatermark) || 0 : 0;
    const batches = (journal || []).filter(Boolean);
    // A fresh list starts a new delivery epoch: output from the previous one
    // belongs to a page state that no longer exists.
    const listedEpoch = toEpoch(deliveryEpoch);
    if (listedEpoch !== null) entry.deliveryEpoch = listedEpoch;
    entry.restoreRevision += 1;
    const revision = entry.restoreRevision;
    entry.paused = false;
    entry.failed = false;
    entry.error = null;
    // An exited terminal stays exited across lists: no output will ever follow,
    // so its input gate stays closed even after the replay target parses.
    entry.exited = status === "exited";
    entry.exitCode = entry.exited ? toExitCode(exitCode) : null;
    entry.historyGap = Boolean(historyGap);
    // Readiness is per tab and per restore: a fresh snapshot re-closes the gate
    // until this replay target has parsed.
    entry.inputReady = false;
    entry.recoveryState = undefined;
    entry.tab.setInputEnabled?.(false);
    // Delivery acceptance is synchronous so live output that arrives while the
    // snapshot is still parsing is queued behind it instead of being dropped.
    entry.lastDeliveredSequence = base;
    for (const batch of batches) {
      const last = Number(batch.lastSequence);
      if (Number.isFinite(last) && last > entry.lastDeliveredSequence) {
        entry.lastDeliveredSequence = last;
      }
    }
    // Loading ends when this fixed replay target has parsed, not when a
    // continuously growing terminal falls idle.
    entry.replayTarget = entry.lastDeliveredSequence;
    this._setRecoveryState(entry, "loading");
    if (!emptyCheckpoint && !geometry) {
      const failure = new Error("checkpoint geometry is missing");
      this._failEntry(entry, failure);
      return Promise.reject(failure);
    }
    return this.enqueueRender(entry, async () => {
      if (hasCheckpoint) {
        await entry.tab.writeSnapshot(String(checkpoint), geometry);
      }
      entry.lastParsedSequence = base;
      for (const batch of batches) {
        const first = Number(batch.firstSequence);
        const last = Number(batch.lastSequence);
        if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) continue;
        // A retention gap is explicit host state: replay the retained tail
        // instead of requesting the same unrecoverable list forever.
        if (!entry.historyGap && first !== entry.lastParsedSequence + 1) {
          entry.paused = true;
          this.requestList();
          return;
        }
        await entry.tab.writeOutput(batch.dataBase64);
        if (revision !== entry.restoreRevision) return;
        entry.lastParsedSequence = last;
        this._sendAck(entry, last);
      }
      if (revision !== entry.restoreRevision) return;
      this._refreshRecoveryState(entry);
    });
  }

  /**
   * Accept a live terminal_output event. Sequence acceptance is synchronous;
   * the write itself only advances the parsed counter and the ACK after the
   * parser confirms it. Asynchronous failures are observed here.
   */
  applyOutput({
    terminalId,
    generation,
    firstSequence,
    lastSequence,
    dataBase64,
    deliveryEpoch,
  } = {}) {
    const entry = this.tabs.get(terminalId);
    if (!entry || entry.generation !== Number(generation)) return;
    if (entry.paused || entry.failed || entry.exited) return;
    const eventEpoch = toEpoch(deliveryEpoch);
    if (eventEpoch !== null) {
      if (entry.deliveryEpoch !== null && eventEpoch !== entry.deliveryEpoch) {
        // A superseded delivery epoch (an older list or page): ignore it rather
        // than interleaving bytes from two projections.
        return;
      }
      entry.deliveryEpoch = eventEpoch;
    }
    const first = Number(firstSequence);
    const last = Number(lastSequence);
    if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return;
    // Duplicate or already-accepted sequences are ignored without pausing.
    if (last <= entry.lastDeliveredSequence) return;
    if (!entry.historyGap && first !== entry.lastDeliveredSequence + 1) {
      // Forward gap: continuity cannot be proven. Pause and re-snapshot once.
      entry.paused = true;
      this.requestList();
      return;
    }
    entry.lastDeliveredSequence = last;
    const revision = entry.restoreRevision;
    this.enqueueRender(entry, async () => {
      await entry.tab.writeOutput(dataBase64);
      // A write that only completes after invalidation must not certify bytes.
      if (revision !== entry.restoreRevision) return;
      entry.lastParsedSequence = last;
      this._sendAck(entry, last);
      this._refreshRecoveryState(entry);
      // Parsed live output is what a checkpoint would reclaim from the journal.
      // Never on an exited tab: a post-exit parse must not resurrect the dirty
      // flag, or the periodic checkpoint retries a command the host will always
      // reject.
      if (!entry.exited) {
        entry.dirty = true;
        this._schedulePeriodicCheckpoint();
      }
    }).catch((error) => {
      if (this.tabs.get(terminalId) !== entry || revision !== entry.restoreRevision) return;
      this._failEntry(entry, error);
    });
  }

  /**
   * Capture a checkpoint as one FIFO job: the snapshot, the watermark and the
   * geometry are read in the same synchronous turn, so no write, reset or fit
   * can interleave with the capture.
   */
  captureCheckpoint(terminalId, scrollback = 2000) {
    const entry = this.tabs.get(terminalId);
    if (!entry) return Promise.reject(new Error(`unknown terminal: ${terminalId}`));
    return this.enqueueRender(entry, () => {
      const { cols, rows } = entry.tab.getGeometry?.() ?? { cols: 0, rows: 0 };
      // Shrink the scrollback window until the snapshot fits the host budget
      // (spec: retry with less scrollback, then the visible screen). Resolves
      // null when even the visible screen exceeds it; sending it would only be
      // rejected, and the rejection path re-lists, which flashes the screen.
      let attempt = Number.isFinite(scrollback) ? scrollback : 2000;
      let snapshot = entry.tab.serializeForCheckpoint?.(attempt) ?? "";
      let bytes = new TextEncoder().encode(snapshot).byteLength;
      while (bytes > CHECKPOINT_MAX_BYTES && attempt > 0) {
        attempt = attempt > 1 ? Math.floor(attempt / 2) : 0;
        snapshot = entry.tab.serializeForCheckpoint?.(attempt) ?? "";
        bytes = new TextEncoder().encode(snapshot).byteLength;
      }
      if (bytes > CHECKPOINT_MAX_BYTES) return null;
      return {
        watermark: entry.lastParsedSequence,
        snapshotBase64: encodeBase64(new TextEncoder().encode(snapshot)),
        cols,
        rows,
      };
    });
  }

  /**
   * Capture and submit a checkpoint for every tab. Any null/rejection fails the
   * transition: the PTYs and the recovery journal stay intact.
   */
  async checkpointAll(scrollback = 2000) {
    // An explicit transition owns the final capture: no overlapping request and
    // no regressing watermark from a periodic pass still in flight.
    this._clearCheckpointTimer();
    while (this._flushPromise) await this._flushPromise;
    const results = await Promise.all(
      [...this.tabs.entries()]
        .filter(([, entry]) => !entry.exited)
        .map(async ([terminalId, entry]) => {
          const tuple = await this.captureCheckpoint(terminalId, scrollback);
          return this.sendAndAwait(
            {
              type: "terminal_checkpoint",
              terminalId,
              generation: entry.generation,
              watermark: tuple.watermark,
              snapshotBase64: tuple.snapshotBase64,
              cols: tuple.cols,
              rows: tuple.rows,
            },
            (msg) => msg.type === "terminal_checkpoint_acked" && msg.terminalId === terminalId,
          );
        }),
    );
    if (results.some((result) => result === null)) {
      throw new Error("terminal checkpoint timed out");
    }
    for (const entry of this.tabs.values()) entry.dirty = false;
  }

  /**
   * The host reports this terminal's PTY exited. Keep the projection (the user
   * still needs the output and the exit code): close the input gate, clear the
   * dirty flag so the periodic checkpoint stops, and leave the host journal
   * alone. Restart replaces the generation and reopens everything.
   */
  markExited(terminalId, generation, exitCode = null) {
    const entry = this.tabs.get(terminalId);
    if (!entry || entry.generation !== Number(generation)) return false;
    entry.exited = true;
    entry.exitCode = toExitCode(exitCode);
    entry.inputReady = false;
    entry.tab.setInputEnabled?.(false);
    entry.dirty = false;
    // Writes accepted before the exit but parsed after it must not advance
    // counters, ACK, or re-dirty: their completion observes the new revision
    // and bails.
    entry.restoreRevision += 1;
    this._refreshRecoveryState(entry);
    return true;
  }

  /** Remove a tab from local state (closed/exited). */
  removeTab(terminalId, generation = null) {
    const entry = this.tabs.get(terminalId);
    if (!entry || (generation !== null && entry.generation !== generation)) {
      return false;
    }
    entry.restoreRevision += 1;
    entry.dirty = false;
    entry.tab.destroy?.();
    this.tabs.delete(terminalId);
    return true;
  }

  _sendAck(entry, sequence) {
    // The host validates the delivery epoch with the sequence: without one the
    // acknowledgement could release credit for the wrong projection.
    if (entry.deliveryEpoch === null) return;
    this.sendRecoveryCommand({
      type: "terminal_ack",
      terminalId: entry.terminalId,
      generation: entry.generation,
      sequence,
      deliveryEpoch: entry.deliveryEpoch,
    });
  }

  /**
   * A transport-lag resync notice from the host: re-list once per burst. The
   * notice carries no terminal identity, so the list is this owner's own.
   */
  handleResync() {
    if (this._resyncQueued) return;
    this._resyncQueued = true;
    void Promise.resolve().then(() => {
      this._resyncQueued = false;
      this.sendRecoveryCommand({ type: "terminal_list" });
    });
  }

  _schedulePeriodicCheckpoint() {
    if (this._checkpointTimer || this._checkpointInFlight || this.frozen) return;
    this._checkpointTimer = setTimeout(() => {
      this._checkpointTimer = null;
      void this.flushCheckpoints();
    }, CHECKPOINT_INTERVAL_MS);
  }

  _clearCheckpointTimer() {
    if (this._checkpointTimer) {
      clearTimeout(this._checkpointTimer);
      this._checkpointTimer = null;
    }
  }

  /**
   * Reclaim journal bytes for tabs with parsed live output. A fixed interval, so
   * continuous output cannot postpone the capture forever; one in-flight
   * checkpoint per tab, and a failed acceptance leaves the tab dirty for the next
   * pass instead of a tight failure loop.
   */
  flushCheckpoints(scrollback = 2000) {
    const run = (async () => {
      // An exited terminal is rejected by the host (require_running), and a
      // rejected checkpoint used to re-list — flashing the screen every second.
      const dirty = [...this.tabs.entries()].filter(
        ([, entry]) => entry.dirty && !entry.failed && !entry.exited && !entry.checkpointInFlight,
      );
      if (!dirty.length) return;
      this._checkpointInFlight = true;
      try {
        for (const [terminalId, entry] of dirty) {
          entry.checkpointInFlight = true;
          try {
            const tuple = await this.captureCheckpoint(terminalId, scrollback);
            if (tuple === null) {
              // Even the visible screen exceeds the host budget: stop retrying
              // and surface the failure; the journal retains the history.
              entry.dirty = false;
              this._setRecoveryState(
                entry,
                "error",
                "terminal checkpoint exceeds the 2 MiB budget",
              );
              continue;
            }
            const response = await this.sendAndAwait(
              {
                type: "terminal_checkpoint",
                terminalId,
                generation: entry.generation,
                watermark: tuple.watermark,
                snapshotBase64: tuple.snapshotBase64,
                cols: tuple.cols,
                rows: tuple.rows,
              },
              (msg) => msg.type === "terminal_checkpoint_acked" && msg.terminalId === terminalId,
            );
            if (response !== null) entry.dirty = false;
          } catch {
            // Keep the tab dirty: the journal still covers these bytes.
          } finally {
            entry.checkpointInFlight = false;
          }
        }
      } finally {
        this._checkpointInFlight = false;
      }
      if ([...this.tabs.values()].some((entry) => entry.dirty)) {
        this._schedulePeriodicCheckpoint();
      }
    })();
    this._flushPromise = run
      .catch(() => undefined)
      .then(() => {
        this._flushPromise = null;
      });
    return run;
  }

  /** Stop a tab after a renderer failure instead of certifying partial bytes. */
  _failEntry(entry, error) {
    entry.failed = true;
    entry.paused = true;
    entry.error = error instanceof Error ? error : new Error(String(error));
    entry.inputReady = false;
    entry.tab.setInputEnabled?.(false);
    this._setRecoveryState(entry, "error", entry.error.message);
  }

  /**
   * Refit a tab's renderer (activation, panel resize) behind its render FIFO and
   * reopen input once the container really measured.
   */
  refitTab(terminalId) {
    const entry = this.tabs.get(terminalId);
    if (!entry) return Promise.resolve(false);
    return this.enqueueRender(entry, () => entry.tab.refit?.()).then((measured) => {
      this._refreshRecoveryState(entry);
      return measured === true;
    });
  }

  /**
   * A tab is ready only when its replay target parsed and its renderer measured;
   * errors are a separate visible state, never hidden behind loading.
   */
  _refreshRecoveryState(entry) {
    if (entry.exited) {
      // A dead shell never becomes ready: keep the gate closed and any loading
      // overlay off. The panel renders the exited state itself.
      entry.inputReady = false;
      entry.tab.setInputEnabled?.(false);
      this._setRecoveryState(entry, "ready");
      return;
    }
    if (entry.failed) {
      this._setRecoveryState(entry, "error", entry.error?.message || "");
      return;
    }
    const caughtUp = entry.lastParsedSequence >= entry.replayTarget;
    if (!caughtUp || entry.paused || entry.tab.geometryReady !== true) {
      entry.inputReady = false;
      entry.tab.setInputEnabled?.(false);
      this._setRecoveryState(entry, "loading");
      return;
    }
    entry.inputReady = true;
    entry.tab.setInputEnabled?.(true);
    this._setRecoveryState(entry, "ready");
  }

  _setRecoveryState(entry, state, message = "") {
    if (entry.recoveryState === state && entry.recoveryMessage === message) return;
    entry.recoveryState = state;
    entry.recoveryMessage = message;
    this.onRecoveryState?.(entry.terminalId, state, message);
  }
}
