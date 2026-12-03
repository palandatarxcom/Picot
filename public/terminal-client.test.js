// ABOUTME: Tests for the terminal client replay state machine: checkpoint before
// ABOUTME: strictly sequential journal, forward-gap pause, and envelope shape.
import { describe, expect, test, vi } from "vitest";
import { TerminalClient } from "./terminal-client.js";

/**
 * Fake renderer adapter. `writeSnapshot`/`writeOutput` resolve only when the
 * test releases them, so a test can hold a parse open and prove that delivery
 * credit (ACK) and checkpoint watermarks follow the parser, not the enqueue.
 */
function fakeTab({ deferOutput = false, geometry = { cols: 21, rows: 7 } } = {}) {
  const calls = [];
  const pending = [];
  const parsedText = [];
  const snapshots = [];
  const tab = {
    calls,
    pending,
    parsedText,
    snapshots,
    getGeometry: () => geometry,
    writeSnapshot: (data, restoreGeometry = null) => {
      calls.push("write:snapshot");
      snapshots.push({ data, geometry: restoreGeometry });
      return Promise.resolve().then(() => {
        parsedText.length = 0;
        parsedText.push(data);
      });
    },
    writeOutput: (data) => {
      calls.push(`write:${data}`);
      if (!deferOutput) {
        parsedText.push(data);
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        pending.push({
          resolve: () => {
            parsedText.push(data);
            resolve();
          },
        });
      });
    },
    serializeForCheckpoint: () => parsedText.join(""),
    destroy: () => calls.push("destroy"),
  };
  return tab;
}

function snapshot({
  terminalId = "t1",
  generation = 1,
  watermark = 0,
  journal = [],
  checkpoint = "snap",
} = {}) {
  return {
    terminalId,
    generation,
    checkpoint,
    checkpointWatermark: watermark,
    checkpointCols: 21,
    checkpointRows: 7,
    deliveryEpoch: 1,
    journal,
  };
}

function batch(seq, data) {
  return { firstSequence: seq, lastSequence: seq, dataBase64: data };
}

function outputBatch(seq, data, { terminalId = "t1", generation = 1 } = {}) {
  return {
    terminalId,
    generation,
    firstSequence: seq,
    lastSequence: seq,
    dataBase64: data,
    deliveryEpoch: 1,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function acks(send) {
  return send.mock.calls
    .map((call) => call[0]?.payload)
    .filter((payload) => payload?.type === "terminal_ack")
    .map((payload) => payload.sequence);
}

function listRequests(send) {
  return send.mock.calls.filter((call) => call[0]?.payload?.type === "terminal_list");
}

describe("TerminalClient replay", () => {
  test("replays checkpoint before strictly sequential journal output", async () => {
    const tab = fakeTab();
    const client = new TerminalClient({ send: vi.fn(), createTab: () => tab });
    await client.applySnapshot(snapshot({ watermark: 2, journal: [batch(3, "three")] }));
    expect(tab.calls).toEqual(["write:snapshot", "write:three"]);
    expect(client.tabs.get("t1").lastParsedSequence).toBe(3);
  });

  test("forward sequence gap pauses output and requests a fresh list", async () => {
    const send = vi.fn();
    const tab = fakeTab();
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 2, journal: [] }));
    tab.calls.length = 0;
    send.mockClear();

    client.applyOutput(outputBatch(4, "late"));
    await flush();
    expect(listRequests(send)).toHaveLength(1);

    // Further output stays paused until a fresh snapshot arrives.
    client.applyOutput(outputBatch(5, "more"));
    await flush();
    expect(listRequests(send)).toHaveLength(1);
    expect(tab.calls).toEqual([]);
  });

  test("duplicate sequence is ignored without advancing", async () => {
    const tab = fakeTab();
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 2, journal: [] }));
    tab.calls.length = 0;
    client.applyOutput(outputBatch(3, "three"));
    await flush();
    expect(tab.calls).toEqual(["write:three"]);
    expect(acks(send)).toEqual([3]);
    // Replay of the same sequence must not duplicate or advance.
    client.applyOutput(outputBatch(3, "three"));
    await flush();
    expect(tab.calls).toEqual(["write:three"]);
    expect(acks(send)).toEqual([3]);
  });

  test("delivery credit follows the parser, not the enqueue", async () => {
    const send = vi.fn();
    const tab = fakeTab({ deferOutput: true });
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 0, journal: [] }));
    send.mockClear();

    client.applyOutput(outputBatch(1, "one"));
    client.applyOutput(outputBatch(2, "two"));
    const entry = client.tabs.get("t1");
    // Both batches were accepted in order, but neither has been parsed.
    expect(entry.lastDeliveredSequence).toBe(2);
    expect(entry.lastParsedSequence).toBe(0);
    expect(acks(send)).toEqual([]);
    expect(listRequests(send)).toEqual([]);

    await flush();
    tab.pending.shift().resolve();
    await flush();
    expect(entry.lastParsedSequence).toBe(1);
    expect(acks(send)).toEqual([1]);

    tab.pending.shift().resolve();
    await flush();
    expect(entry.lastParsedSequence).toBe(2);
    expect(acks(send)).toEqual([1, 2]);
  });

  test("checkpoint captures the parsed watermark, not the delivered one", async () => {
    const send = vi.fn();
    const tab = fakeTab({ deferOutput: true });
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 0, journal: [], checkpoint: "" }));
    send.mockClear();

    client.applyOutput(outputBatch(1, "one"));
    // Capture is inserted between the two outputs and must observe only the
    // parsed prefix even though output 2 is delivered before it settles.
    const capture = client.captureCheckpoint("t1");
    client.applyOutput(outputBatch(2, "two"));
    await flush();
    tab.pending.shift().resolve();

    expect(await capture).toEqual({
      watermark: 1,
      snapshotBase64: btoa("one"),
      cols: 21,
      rows: 7,
    });
    expect(client.tabs.get("t1").lastDeliveredSequence).toBe(2);
    await flush();
    tab.pending.shift().resolve();
    await flush();
  });

  test("history gaps replay the retained tail and still wait for the parser", async () => {
    const send = vi.fn();
    const tab = fakeTab({ deferOutput: true });
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    const restore = client.applySnapshot({
      terminalId: "t1",
      generation: 1,
      checkpoint: null,
      checkpointWatermark: 0,
      deliveryEpoch: 1,
      historyGap: true,
      journal: [batch(4, "tail")],
    });
    await flush();
    expect(acks(send)).toEqual([]);
    tab.pending.shift().resolve();
    await restore;
    expect(acks(send)).toEqual([4]);
    expect(listRequests(send)).toEqual([]);

    client.applyOutput(outputBatch(5, "next"));
    await flush();
    tab.pending.shift().resolve();
    await flush();
    expect(tab.calls).toContain("write:next");
    expect(acks(send)).toEqual([4, 5]);
  });

  test("a rejected write stops input and never advances the parsed counter", async () => {
    const send = vi.fn();
    const tab = fakeTab({ deferOutput: true });
    tab.writeOutput = () => Promise.reject(new Error("parser exploded"));
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 0, journal: [] }));
    send.mockClear();

    client.applyOutput(outputBatch(1, "one"));
    await flush();
    const entry = client.tabs.get("t1");
    expect(entry.lastParsedSequence).toBe(0);
    expect(entry.failed).toBe(true);
    expect(acks(send)).toEqual([]);
    // Later output is refused while the tab is failed instead of being parsed
    // out of order.
    client.applyOutput(outputBatch(2, "two"));
    await flush();
    expect(entry.lastDeliveredSequence).toBe(1);
  });

  test("captureCheckpoint carries the source geometry with the watermark", async () => {
    const tab = fakeTab({ geometry: { cols: 44, rows: 12 } });
    const client = new TerminalClient({ send: vi.fn(), createTab: () => tab });
    await client.applySnapshot(snapshot({ watermark: 0, journal: [], checkpoint: "" }));
    expect(await client.captureCheckpoint("t1")).toEqual({
      watermark: 0,
      snapshotBase64: btoa(""),
      cols: 44,
      rows: 12,
    });
  });

  test("applyListed restores at the descriptor's checkpoint geometry", async () => {
    const tab = fakeTab();
    const client = new TerminalClient({ send: vi.fn(), createTab: () => tab });
    await client.applyListed({
      tabs: [
        {
          terminalId: "t1",
          generation: 1,
          checkpoint: "snap",
          checkpointWatermark: 1,
          checkpointCols: 80,
          checkpointRows: 24,
          deliveryEpoch: 1,
          historyGap: false,
        },
      ],
    });
    expect(tab.snapshots).toEqual([{ data: "snap", geometry: { cols: 80, rows: 24 } }]);
  });

  test("a nonempty checkpoint without usable geometry is a visible failure", async () => {
    const tab = fakeTab();
    const client = new TerminalClient({ send: vi.fn(), createTab: () => tab });
    await expect(
      client.applyListed({
        tabs: [
          {
            terminalId: "t1",
            generation: 1,
            checkpoint: "snap",
            checkpointWatermark: 1,
            checkpointCols: null,
            checkpointRows: null,
            historyGap: false,
          },
        ],
      }),
    ).rejects.toThrow("checkpoint geometry");
    expect(tab.calls).toEqual([]);
    expect(client.tabs.get("t1").lastParsedSequence).toBe(0);
  });

  test("an empty checkpoint needs no geometry", async () => {
    const tab = fakeTab();
    const client = new TerminalClient({ send: vi.fn(), createTab: () => tab });
    await client.applyListed({
      tabs: [
        {
          terminalId: "t1",
          generation: 1,
          checkpoint: "",
          checkpointWatermark: 4,
          checkpointCols: null,
          checkpointRows: null,
          historyGap: false,
        },
      ],
    });
    expect(tab.snapshots).toEqual([{ data: "", geometry: null }]);
    expect(client.tabs.get("t1").lastParsedSequence).toBe(4);
  });

  test("an empty checkpoint still replaces the projection", async () => {
    const tab = fakeTab();
    const client = new TerminalClient({ send: vi.fn(), createTab: () => tab });
    await client.applySnapshot(snapshot({ watermark: 0, journal: [], checkpoint: "" }));
    expect(tab.calls).toEqual(["write:snapshot"]);
  });

  test("a same-generation re-list replaces the projection and ignores stale parses", async () => {
    const send = vi.fn();
    const tab = fakeTab({ deferOutput: true });
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 0, journal: [], checkpoint: "" }));

    client.applyOutput(outputBatch(1, "old"));
    await flush();
    const stalePending = tab.pending.shift();
    // A fresh authoritative list arrives before the old parse completes.
    const relist = client.applyListed({
      tabs: [
        {
          terminalId: "t1",
          generation: 1,
          checkpoint: "snap2",
          checkpointWatermark: 7,
          checkpointCols: 80,
          checkpointRows: 24,
          deliveryEpoch: 1,
          historyGap: false,
          journal: null,
        },
      ],
    });
    stalePending.resolve();
    await relist;
    const entry = client.tabs.get("t1");
    expect(entry.lastParsedSequence).toBe(7);
    expect(entry.lastDeliveredSequence).toBe(7);
    expect(tab.calls).toEqual(["write:snapshot", "write:old", "write:snapshot"]);
    expect(acks(send)).toEqual([]);
  });

  test("a generation replacement destroys the old tab", async () => {
    const tabs = [];
    const client = new TerminalClient({
      send: vi.fn(),
      createTab: (terminalId, generation) => {
        const tab = fakeTab();
        tabs.push({ tab, terminalId, generation });
        return tab;
      },
    });
    await client.applySnapshot(snapshot({ generation: 1 }));
    await client.applyListed({
      tabs: [
        {
          terminalId: "t1",
          generation: 2,
          checkpoint: "snap",
          checkpointWatermark: 0,
          checkpointCols: 80,
          checkpointRows: 24,
          deliveryEpoch: 1,
          historyGap: false,
        },
      ],
    });
    expect(tabs).toHaveLength(2);
    expect(tabs[0].tab.calls).toContain("destroy");
    expect(client.tabs.get("t1").generation).toBe(2);
  });

  test("invalidation cancels a pending parse without advancing it", async () => {
    const send = vi.fn();
    const tab = fakeTab({ deferOutput: true });
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 0, journal: [] }));
    send.mockClear();
    client.applyOutput(outputBatch(1, "late"));
    await flush();
    const pending = tab.pending.shift();
    const entry = client.tabs.get("t1");

    client.reset();
    pending.resolve();
    await flush();
    expect(entry.lastParsedSequence).toBe(0);
    expect(acks(send)).toEqual([]);
    expect(client.tabs.size).toBe(0);
  });

  test("captureCheckpoint rejects an unknown terminal", async () => {
    const client = new TerminalClient({ send: vi.fn(), createTab: fakeTab });
    await expect(client.captureCheckpoint("nope")).rejects.toThrow("unknown terminal");
  });

  test("checkpointAll submits an empty snapshot and fails when the host never answers", async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: () => fakeTab() });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 3, journal: [], checkpoint: "" }));
    const failure = client.checkpointAll();
    const assertion = expect(failure).rejects.toThrow("terminal checkpoint timed out");
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
    vi.useRealTimers();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          type: "terminal_checkpoint",
          terminalId: "t1",
          watermark: 3,
          snapshotBase64: "",
          cols: 21,
          rows: 7,
        }),
      }),
    );
  });

  test("checkpointAll resolves once every correlated checkpoint is acknowledged", async () => {
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: () => fakeTab() });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 1, journal: [], checkpoint: "" }));
    const done = client.checkpointAll();
    await flush();
    const requestId = send.mock.calls.at(-1)[0].requestId;
    client.resolveResponse({ type: "terminal_checkpoint_acked", terminalId: "t1", requestId });
    await expect(done).resolves.toBeUndefined();
  });

  test("a serializer failure sends no checkpoint and keeps the journal", async () => {
    const send = vi.fn();
    const tab = fakeTab();
    tab.serializeForCheckpoint = () => {
      throw new Error("unsupported terminal serializer internals");
    };
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 1, journal: [], checkpoint: "" }));
    send.mockClear();
    await expect(client.checkpointAll()).rejects.toThrow(
      "unsupported terminal serializer internals",
    );
    expect(send).not.toHaveBeenCalled();
    expect(client.tabs.get("t1").lastParsedSequence).toBe(1);
  });

  test("tracks start-class command types so failures can be classified", () => {
    const client = new TerminalClient({ send: vi.fn(), createTab: fakeTab });
    client.setWorkspaceGeneration(0);
    client.command({ type: "terminal_create", profileId: "default" });
    client.command({ type: "terminal_restart", terminalId: "t1", generation: 1 });

    expect(client.consumeCommandType("tm-1")).toBe("terminal_create");
    expect(client.consumeCommandType("tm-1")).toBeNull();
    expect(client.consumeCommandType("tm-2")).toBe("terminal_restart");
    expect(client.consumeCommandType("unknown")).toBeNull();
  });

  test("high-frequency command types never grow the pending map", () => {
    const client = new TerminalClient({ send: vi.fn(), createTab: fakeTab });
    client.setWorkspaceGeneration(0);
    client.command({ type: "terminal_input", terminalId: "t1", generation: 1, dataBase64: "" });
    client.command({ type: "terminal_ack", terminalId: "t1", generation: 1, sequence: 3 });
    client.command({
      type: "terminal_resize",
      terminalId: "t1",
      generation: 1,
      cols: 80,
      rows: 24,
    });

    expect(client._pendingCommands.size).toBe(0);
    expect(client.consumeCommandType("tm-1")).toBeNull();
  });

  test("commands wait until the workspace generation is known", () => {
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: fakeTab });
    expect(client.command({ type: "terminal_list" })).toBeNull();
    expect(send).not.toHaveBeenCalled();
    client.setWorkspaceGeneration(0);
    client.command({ type: "terminal_list" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("rejects an invalid workspace generation without replacing the current token", () => {
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: fakeTab });
    expect(client.setWorkspaceGeneration(7)).toBe(true);
    expect(client.setWorkspaceGeneration(-1)).toBe(false);
    client.command({ type: "terminal_list" });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ workspaceGeneration: 7 }));
  });

  test("command wraps payload in a terminal_command envelope with generation", () => {
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: fakeTab });
    client.setWorkspaceGeneration(42);
    client.command({ type: "terminal_input", terminalId: "t1", generation: 1, dataBase64: "" });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "terminal_command",
        workspaceGeneration: 42,
        payload: { type: "terminal_input", terminalId: "t1", generation: 1, dataBase64: "" },
      }),
    );
  });

  test("applyListed rebuilds tabs from descriptors", async () => {
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: () => fakeTab() });
    await client.applyListed({
      tabs: [
        {
          terminalId: "a",
          generation: 1,
          checkpoint: "cA",
          checkpointWatermark: 5,
          checkpointCols: 80,
          checkpointRows: 24,
          deliveryEpoch: 1,
          historyGap: false,
        },
      ],
    });
    expect(client.tabs.size).toBe(1);
    expect(client.tabs.get("a").lastParsedSequence).toBe(5);
  });

  test("reset destroys all tabs", async () => {
    const tab = fakeTab();
    const client = new TerminalClient({ send: vi.fn(), createTab: () => tab });
    await client.applySnapshot(snapshot());
    client.reset();
    expect(client.tabs.size).toBe(0);
    expect(tab.calls).toContain("destroy");
  });

  test("history gaps keep the retained tail without retrying forever", async () => {
    const send = vi.fn();
    const tab = fakeTab();
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot({
      terminalId: "t1",
      generation: 1,
      checkpoint: null,
      checkpointWatermark: 0,
      deliveryEpoch: 1,
      historyGap: true,
      journal: [batch(4, "tail")],
    });
    expect(tab.calls).toEqual(["write:tail"]);
    expect(acks(send)).toEqual([4]);
    expect(listRequests(send)).toEqual([]);
    client.applyOutput(outputBatch(5, "next"));
    await flush();
    expect(tab.calls).toContain("write:next");
  });

  test("stale exit generation does not remove a replacement tab", async () => {
    const tab = fakeTab();
    const client = new TerminalClient({ send: vi.fn(), createTab: () => tab });
    await client.applySnapshot(snapshot({ watermark: 0 }));
    expect(client.removeTab("t1", 2)).toBe(false);
    expect(client.tabs.has("t1")).toBe(true);
    expect(client.removeTab("t1", 1)).toBe(true);
    expect(client.tabs.has("t1")).toBe(false);
  });

  test("applyListed replays journal after checkpoint and drops absent tabs", async () => {
    const created = {};
    const client = new TerminalClient({
      send: vi.fn(),
      createTab: (id) => (created[id] = fakeTab()),
    });
    // Seed a tab that the next list no longer reports → it must be dropped.
    await client.applySnapshot(snapshot({ watermark: 0 }));
    await client.applyListed({
      tabs: [
        {
          terminalId: "new",
          generation: 1,
          checkpoint: "snap",
          checkpointWatermark: 2,
          checkpointCols: 80,
          checkpointRows: 24,
          deliveryEpoch: 1,
          historyGap: false,
          journal: { firstSequence: 3, lastSequence: 3, dataBase64: "three" },
        },
      ],
    });
    expect(client.tabs.has("t1")).toBe(false);
    expect(client.tabs.has("new")).toBe(true);
    expect(created.new.calls).toEqual(["write:snapshot", "write:three"]);
    expect(created.new.parsedText).toEqual(["snap", "three"]);
  });

  test("restored metadata does not create a fake xterm tab", async () => {
    const client = new TerminalClient({ send: vi.fn(), createTab: vi.fn() });
    await client.applyListed({
      tabs: [
        {
          terminalId: "restored-0",
          generation: 0,
          status: "restoredMetadata",
          profileId: "default",
        },
      ],
    });
    expect(client.tabs.size).toBe(0);
    expect(client.createTab).not.toHaveBeenCalled();
  });

  test("sendAndAwait resolves when the correlated response arrives", async () => {
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: fakeTab });
    client.setWorkspaceGeneration(0);
    const promise = client.sendAndAwait(
      { type: "terminal_close", terminalId: "t1", generation: 1 },
      (msg) => msg.type === "terminal_closed" && msg.terminalId === "t1",
    );
    const requestId = send.mock.calls[0][0].requestId;
    client.resolveResponse({ type: "terminal_closed", terminalId: "t1", requestId });
    expect(await promise).toEqual({ type: "terminal_closed", terminalId: "t1", requestId });
  });

  test("sendAndAwait resolves null on timeout", async () => {
    const client = new TerminalClient({ send: vi.fn(), createTab: fakeTab });
    client.setWorkspaceGeneration(0);
    const promise = client.sendAndAwait(
      { type: "terminal_close", terminalId: "t1", generation: 1 },
      () => false,
      10,
    );
    expect(await promise).toBeNull();
  });

  test("a reply without the generated requestId never satisfies an awaiter", async () => {
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: fakeTab });
    client.setWorkspaceGeneration(0);
    const promise = client.sendAndAwait(
      { type: "terminal_close", terminalId: "t1", generation: 1 },
      (msg) => msg.type === "terminal_closed" && msg.terminalId === "t1",
      10,
    );
    // Right shape, wrong correlation: a stale reply from an earlier attempt.
    client.resolveResponse({
      type: "terminal_closed",
      terminalId: "t1",
      requestId: "tm-999",
    });
    expect(await promise).toBeNull();
  });
});

describe("Recovery readiness", () => {
  function recoveryClient({ geometryReady = true } = {}) {
    const states = [];
    const send = vi.fn();
    const tab = fakeTab({ deferOutput: true });
    tab.geometryReady = geometryReady;
    tab.inputEnabled = false;
    tab.setInputEnabled = vi.fn((enabled) => {
      tab.inputEnabled = enabled;
    });
    tab.refit = vi.fn(() => Promise.resolve(tab.geometryReady));
    const client = new TerminalClient({
      send,
      createTab: () => tab,
      onRecoveryState: (terminalId, state, message) => states.push({ terminalId, state, message }),
    });
    client.setWorkspaceGeneration(0);
    return { client, tab, send, states };
  }

  const userInput = (client) =>
    client.command({ type: "terminal_input", terminalId: "t1", generation: 1, dataBase64: "" });

  test("input stays closed until the replay target has parsed", async () => {
    const { client, tab, states } = recoveryClient();
    const restore = client.applySnapshot(snapshot({ watermark: 0, journal: [batch(1, "one")] }));
    expect(states.at(-1)).toEqual({ terminalId: "t1", state: "loading", message: "" });
    expect(userInput(client)).toBeNull();
    expect(tab.setInputEnabled).not.toHaveBeenCalledWith(true);

    await flush();
    tab.pending.shift().resolve();
    await restore;
    expect(states.at(-1).state).toBe("ready");
    expect(tab.setInputEnabled).toHaveBeenLastCalledWith(true);
    expect(userInput(client)).not.toBeNull();
  });

  test("a hidden tab stays loading and closed until it is measurable", async () => {
    const { client, tab, states } = recoveryClient({ geometryReady: false });
    await client.applySnapshot(snapshot({ watermark: 0, journal: [] }));
    expect(states.at(-1).state).toBe("loading");
    expect(userInput(client)).toBeNull();

    tab.geometryReady = true;
    await client.refitTab("t1");
    expect(tab.refit).toHaveBeenCalledTimes(1);
    expect(states.at(-1).state).toBe("ready");
    expect(userInput(client)).not.toBeNull();
  });

  test("a parser failure replaces loading with a visible error", async () => {
    const { client, tab, states } = recoveryClient();
    await client.applySnapshot(snapshot({ watermark: 0, journal: [], checkpoint: "" }));
    tab.writeOutput = () => Promise.reject(new Error("parser exploded"));
    client.applyOutput({
      terminalId: "t1",
      generation: 1,
      firstSequence: 1,
      lastSequence: 1,
      dataBase64: "one",
    });
    await flush();
    expect(states.at(-1)).toEqual({
      terminalId: "t1",
      state: "error",
      message: "parser exploded",
    });
    expect(userInput(client)).toBeNull();
  });

  test("a superseded restore never reports ready", async () => {
    const { client, tab, states } = recoveryClient();
    const restore = client.applySnapshot(snapshot({ watermark: 0, journal: [batch(1, "one")] }));
    await flush();
    client.reset();
    states.length = 0;
    tab.pending.shift()?.resolve();
    await restore.catch(() => undefined);
    await flush();
    expect(states).toEqual([]);
  });

  test("recovery state is reported for the tab that changed", async () => {
    const states = [];
    const tabs = { a: fakeTab(), b: fakeTab({ deferOutput: true }) };
    for (const tab of Object.values(tabs)) {
      tab.geometryReady = true;
      tab.setInputEnabled = () => {};
    }
    const client = new TerminalClient({
      send: vi.fn(),
      createTab: (id) => tabs[id],
      onRecoveryState: (terminalId, state) => states.push({ terminalId, state }),
    });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot({ ...snapshot(), terminalId: "a" });
    client.applySnapshot({ ...snapshot({ journal: [batch(1, "x")] }), terminalId: "b" });
    expect(states).toEqual([
      { terminalId: "a", state: "loading" },
      { terminalId: "a", state: "ready" },
      { terminalId: "b", state: "loading" },
    ]);
  });
});

describe("Exited tabs", () => {
  function exitedHarness() {
    const send = vi.fn();
    const tab = fakeTab({ deferOutput: true });
    tab.geometryReady = true;
    tab.inputEnabled = false;
    tab.setInputEnabled = vi.fn((enabled) => {
      tab.inputEnabled = enabled;
    });
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    return { client, tab, send };
  }

  test("markExited keeps the projection and never reopens input", async () => {
    const { client, tab } = exitedHarness();
    const restore = client.applySnapshot(snapshot({ watermark: 0, journal: [batch(1, "one")] }));
    await flush();
    tab.pending.shift().resolve();
    await restore;
    expect(tab.inputEnabled).toBe(true);

    expect(client.markExited("t1", 1, 0)).toBe(true);
    expect(tab.inputEnabled).toBe(false);
    const entry = client.tabs.get("t1");
    expect(entry.exited).toBe(true);
    expect(entry.exitCode).toBe(0);
    expect(client.tabs.has("t1")).toBe(true);

    // A renderer refit re-evaluates readiness, but a dead shell stays closed.
    await client.refitTab("t1");
    expect(tab.inputEnabled).toBe(false);
    expect(
      client.command({
        type: "terminal_input",
        terminalId: "t1",
        generation: 1,
        dataBase64: "",
      }),
    ).toBeNull();
  });

  test("a parse completing after markExited cannot re-dirty or ACK", async () => {
    const send = vi.fn();
    const tab = fakeTab({ deferOutput: true });
    tab.geometryReady = true;
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    const restore = client.applySnapshot(snapshot({ watermark: 0, journal: [] }));
    await restore;
    // Accepted before the exit; the parse is still in flight.
    client.applyOutput(outputBatch(1, "one"));
    await flush();
    expect(client.tabs.get("t1").lastDeliveredSequence).toBe(1);
    expect(client.tabs.get("t1").dirty).toBe(false);

    client.markExited("t1", 1, 0);
    tab.pending.shift().resolve();
    await flush();

    const entry = client.tabs.get("t1");
    // The completion bailed on the bumped revision: no counters, no ACK, no dirty.
    expect(entry.lastParsedSequence).toBe(0);
    expect(entry.dirty).toBe(false);
    expect(acks(send)).toEqual([]);
  });

  test("a stale generation exit event is ignored", () => {
    const { client } = exitedHarness();
    client.tabs.set("t1", client.tabs.get("t1"));
    expect(client.markExited("t1", 99, 1)).toBe(false);
  });

  test("a listed exited tab replays its tail but keeps input closed", async () => {
    const { client, tab } = exitedHarness();
    const listed = client.applyListed({
      tabs: [
        {
          terminalId: "t1",
          generation: 1,
          status: "exited",
          exitCode: 127,
          checkpoint: null,
          checkpointWatermark: 0,
          deliveryEpoch: 1,
          historyGap: false,
          journal: { firstSequence: 1, lastSequence: 1, dataBase64: "b3V0cHV0" },
        },
      ],
    });
    await flush();
    tab.pending.shift().resolve();
    await listed;
    expect(client.tabs.get("t1").exited).toBe(true);
    expect(client.tabs.get("t1").exitCode).toBe(127);
    // The retained tail still replays for the record; input stays closed.
    expect(tab.inputEnabled).toBe(false);
  });
});

describe("Checkpoint size budget and exited-tab skips", () => {
  const TWO_MIB = 2 * 1024 * 1024;

  /** Fake tab whose serialized size depends on the requested scrollback. */
  function sizedTab({ oversizedBelow } = {}) {
    const serializeCalls = [];
    const tab = fakeTab();
    tab.geometryReady = true;
    tab.serializeForCheckpoint = (scrollback = 2000) => {
      serializeCalls.push(scrollback);
      // Bytes over the budget until the scrollback drops under the threshold.
      return scrollback < oversizedBelow ? "x" : "y".repeat(TWO_MIB + 1);
    };
    return { tab, serializeCalls };
  }

  test("an oversized snapshot halves the scrollback before sending", async () => {
    const send = vi.fn();
    const { tab, serializeCalls } = sizedTab({ oversizedBelow: 500 });
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 0, journal: [batch(1, "one")] }));
    await flush();

    const tuple = await client.captureCheckpoint("t1");
    expect(tuple).not.toBeNull();
    // 2000 -> 1000 -> 500 -> 250: halves until the snapshot fits.
    expect(serializeCalls).toEqual([2000, 1000, 500, 250]);
    expect(send.mock.calls.some((c) => c[0]?.payload?.type === "terminal_checkpoint")).toBe(false);
  });

  test("a hopeless snapshot surfaces an error once and stops the retry loop", async () => {
    const send = vi.fn();
    const states = [];
    const { tab } = sizedTab({ oversizedBelow: 0 });
    const client = new TerminalClient({
      send,
      createTab: () => tab,
      onRecoveryState: (terminalId, state, message) => states.push({ terminalId, state, message }),
    });
    client.setWorkspaceGeneration(0);
    await client.applySnapshot(snapshot({ watermark: 0, journal: [batch(1, "one")] }));
    await flush();
    const entry = client.tabs.get("t1");
    entry.dirty = true;

    await client.flushCheckpoints();
    // No command was sent and the tab stopped being retried.
    expect(send.mock.calls.some((c) => c[0]?.payload?.type === "terminal_checkpoint")).toBe(false);
    expect(entry.dirty).toBe(false);
    expect(states.at(-1).state).toBe("error");
    await client.flushCheckpoints();
    expect(send.mock.calls.some((c) => c[0]?.payload?.type === "terminal_checkpoint")).toBe(false);
  });

  test("checkpointAll skips exited tabs", async () => {
    const tab = fakeTab();
    const client = new TerminalClient({ send: vi.fn(), createTab: () => tab });
    // A host that accepts every checkpoint immediately.
    const sent = [];
    client.send = (envelope) => {
      sent.push(envelope);
      if (envelope?.payload?.type === "terminal_checkpoint") {
        queueMicrotask(() =>
          client.resolveResponse({
            type: "terminal_checkpoint_acked",
            requestId: envelope.requestId,
            terminalId: envelope.payload.terminalId,
          }),
        );
      }
    };
    client.setWorkspaceGeneration(0);
    await client.applyListed({
      tabs: [
        {
          terminalId: "t-run",
          generation: 1,
          status: "running",
          checkpoint: null,
          checkpointWatermark: 0,
          deliveryEpoch: 1,
          historyGap: false,
          journal: [],
        },
        {
          terminalId: "t-exit",
          generation: 1,
          status: "exited",
          exitCode: 0,
          checkpoint: null,
          checkpointWatermark: 0,
          deliveryEpoch: 1,
          historyGap: false,
          journal: [],
        },
      ],
    });
    client.tabs.get("t-run").dirty = true;
    client.tabs.get("t-exit").dirty = true;
    await client.checkpointAll();
    const checkpointed = sent
      .map((envelope) => envelope?.payload)
      .filter((p) => p?.type === "terminal_checkpoint")
      .map((p) => p.terminalId);
    expect(checkpointed).toEqual(["t-run"]);
  });

  test("output for an exited tab is ignored without ACK or dirty resurrection", () => {
    const send = vi.fn();
    const tab = fakeTab();
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    client.tabs.set("t1", {
      terminalId: "t1",
      tab,
      generation: 1,
      lastDeliveredSequence: 1,
      lastParsedSequence: 1,
      renderTail: Promise.resolve(),
      restoreRevision: 1,
      paused: false,
      failed: false,
      exited: true,
      exitCode: 0,
      historyGap: false,
      replayTarget: 1,
      deliveryEpoch: 1,
      dirty: false,
      checkpointInFlight: false,
      inputReady: false,
    });
    client.applyOutput(outputBatch(2, "late"));
    const entry = client.tabs.get("t1");
    expect(entry.lastDeliveredSequence).toBe(1);
    expect(entry.dirty).toBe(false);
    expect(acks(send)).toEqual([]);
  });
});

describe("Delivery epoch, resync and periodic checkpoints", () => {
  function hosted({ geometryReady = true, checkpoint = "" } = {}) {
    const sent = [];
    const states = [];
    const tab = fakeTab();
    tab.geometryReady = geometryReady;
    tab.setInputEnabled = () => {};
    const client = new TerminalClient({
      send: (envelope) => sent.push(envelope),
      createTab: () => tab,
      onRecoveryState: (terminalId, state) => states.push({ terminalId, state }),
    });
    client.setWorkspaceGeneration(0);
    const listed = (overrides = {}) =>
      client.applyListed({
        tabs: [
          {
            terminalId: "t1",
            generation: 1,
            checkpoint,
            checkpointWatermark: 0,
            checkpointCols: 21,
            checkpointRows: 7,
            historyGap: false,
            journal: null,
            deliveryEpoch: 3,
            replayThroughSequence: 0,
            ...overrides,
          },
        ],
      });
    const payloads = (type) =>
      sent.map((envelope) => envelope.payload).filter((payload) => payload?.type === type);
    return { client, tab, sent, states, listed, payloads };
  }

  test("output from a superseded delivery epoch is ignored", async () => {
    const h = hosted();
    await h.listed();
    h.client.applyOutput({
      terminalId: "t1",
      generation: 1,
      firstSequence: 1,
      lastSequence: 1,
      dataBase64: "one",
      deliveryEpoch: 2,
    });
    await flush();
    expect(h.tab.calls).toEqual(["write:snapshot"]);
    expect(h.client.tabs.get("t1").lastDeliveredSequence).toBe(0);

    // The current epoch is accepted and acknowledged with that epoch.
    h.client.applyOutput({
      terminalId: "t1",
      generation: 1,
      firstSequence: 1,
      lastSequence: 1,
      dataBase64: "one",
      deliveryEpoch: 3,
    });
    await flush();
    expect(h.tab.calls).toEqual(["write:snapshot", "write:one"]);
    expect(h.payloads("terminal_ack")).toEqual([
      { type: "terminal_ack", terminalId: "t1", generation: 1, sequence: 1, deliveryEpoch: 3 },
    ]);
  });

  test("repeated resync notices coalesce into one list", async () => {
    const h = hosted();
    await h.listed();
    h.sent.length = 0;
    h.client.handleResync({});
    h.client.handleResync({});
    h.client.handleResync({ terminalId: "t1", deliveryEpoch: 3 });
    await flush();
    expect(h.payloads("terminal_list")).toHaveLength(1);
    // A later burst is a new resync, not swallowed by the previous one.
    h.client.handleResync({});
    await flush();
    expect(h.payloads("terminal_list")).toHaveLength(2);
  });

  test("an empty journal whose replay target equals the checkpoint watermark is ready", async () => {
    const h = hosted({ checkpoint: "snap" });
    await h.listed({ checkpointWatermark: 5, replayThroughSequence: 5 });
    expect(h.client.tabs.get("t1").lastParsedSequence).toBe(5);
    expect(h.states.at(-1).state).toBe("ready");
    expect(h.payloads("terminal_list")).toEqual([]);
  });

  test("ACK keeps flowing while attaching, but user input never does", async () => {
    const h = hosted();
    // Attaching drops the previous projection; the attempt's own list rebuilds it.
    h.client.beginAttach();
    h.client.setWorkspaceGeneration(0);
    await h.listed();
    h.client.applyOutput({
      terminalId: "t1",
      generation: 1,
      firstSequence: 1,
      lastSequence: 1,
      dataBase64: "one",
      deliveryEpoch: 3,
    });
    await flush();
    expect(h.payloads("terminal_ack")).toHaveLength(1);
    expect(
      h.client.command({ type: "terminal_input", terminalId: "t1", generation: 1, dataBase64: "" }),
    ).toBeNull();
    expect(h.payloads("terminal_input")).toEqual([]);
  });

  test("continuous output still yields periodic captures instead of starving the timer", async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const tab = fakeTab();
    tab.geometryReady = true;
    tab.setInputEnabled = () => {};
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applyListed({
      tabs: [
        {
          terminalId: "t1",
          generation: 1,
          checkpoint: "",
          checkpointWatermark: 0,
          checkpointCols: 21,
          checkpointRows: 7,
          historyGap: false,
          journal: null,
          deliveryEpoch: 1,
          replayThroughSequence: 0,
        },
      ],
    });
    send.mockClear();
    // 60 s of output at 100 ms intervals, answered immediately by the host.
    for (let sequence = 1; sequence <= 600; sequence += 1) {
      client.applyOutput({
        terminalId: "t1",
        generation: 1,
        firstSequence: sequence,
        lastSequence: sequence,
        dataBase64: btoa("x"),
        deliveryEpoch: 1,
      });
      await vi.advanceTimersByTimeAsync(100);
      for (const envelope of [...send.mock.calls]) {
        if (envelope[0]?.payload?.type === "terminal_checkpoint") {
          client.resolveResponse({
            type: "terminal_checkpoint_acked",
            terminalId: "t1",
            requestId: envelope[0].requestId,
          });
        }
      }
    }
    const checkpoints = send.mock.calls.filter(
      (call) => call[0]?.payload?.type === "terminal_checkpoint",
    );
    // One capture per second of dirty output, far more than one per 60 s.
    expect(checkpoints.length).toBeGreaterThanOrEqual(20);
    expect(checkpoints[0][0].payload.watermark).toBeGreaterThanOrEqual(0);
    vi.useRealTimers();
  });

  test("a failed checkpoint keeps the tab dirty while an accepted one clears it", async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const tab = fakeTab();
    tab.geometryReady = true;
    tab.setInputEnabled = () => {};
    const client = new TerminalClient({ send, createTab: () => tab });
    client.setWorkspaceGeneration(0);
    await client.applyListed({
      tabs: [
        {
          terminalId: "t1",
          generation: 1,
          checkpoint: "",
          checkpointWatermark: 0,
          checkpointCols: 21,
          checkpointRows: 7,
          historyGap: false,
          journal: null,
          deliveryEpoch: 1,
          replayThroughSequence: 0,
        },
      ],
    });
    client.applyOutput({
      terminalId: "t1",
      generation: 1,
      firstSequence: 1,
      lastSequence: 1,
      dataBase64: btoa("x"),
      deliveryEpoch: 1,
    });
    await vi.advanceTimersByTimeAsync(1000);
    const entry = client.tabs.get("t1");
    expect(entry.dirty).toBe(true);
    // The timed-out checkpoint leaves the journal recoverable: still dirty.
    const firstRequest = send.mock.calls.find(
      (call) => call[0]?.payload?.type === "terminal_checkpoint",
    );
    expect(firstRequest).toBeDefined();

    // The unanswered request occupies its tab until the host bound expires...
    await vi.advanceTimersByTimeAsync(6000);
    // ...and the still-dirty tab is captured again on the next interval.
    await vi.advanceTimersByTimeAsync(1000);
    const retry = send.mock.calls.filter(
      (call) => call[0]?.payload?.type === "terminal_checkpoint",
    );
    expect(retry.length).toBeGreaterThanOrEqual(2);
    client.resolveResponse({
      type: "terminal_checkpoint_acked",
      terminalId: "t1",
      requestId: retry.at(-1)[0].requestId,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(entry.dirty).toBe(false);
    vi.useRealTimers();
  });

  test("an acknowledgement never asks the host to discard recovery history", async () => {
    const h = hosted();
    await h.listed();
    h.client.applyOutput({
      terminalId: "t1",
      generation: 1,
      firstSequence: 1,
      lastSequence: 1,
      dataBase64: "one",
      deliveryEpoch: 3,
    });
    await flush();
    // The only frames a parsed ACK produces are the ACK itself (which releases
    // transport credit); trimming retained bytes needs an accepted checkpoint.
    expect(h.payloads("terminal_ack")).toHaveLength(1);
    expect(h.payloads("terminal_checkpoint")).toEqual([]);
  });
});

describe("Remote binding", () => {
  function bound() {
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: fakeTab });
    client.setWorkspaceGeneration(0);
    client.setBinding({ workspaceId: "w-1", sessionId: "s-1", instanceId: "i-1" });
    return { client, send };
  }

  test("carries the approved comparison fields on every command", () => {
    const { client, send } = bound();
    client.command({ type: "terminal_list" });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "terminal_command",
        workspaceId: "w-1",
        workspaceGeneration: 0,
        sessionId: "s-1",
        instanceId: "i-1",
        payload: { type: "terminal_list" },
      }),
    );
  });

  test("Desktop envelopes keep their pre-approval shape", () => {
    const send = vi.fn();
    const client = new TerminalClient({ send, createTab: fakeTab });
    client.setWorkspaceGeneration(3);
    client.command({ type: "terminal_list" });
    const envelope = send.mock.calls[0][0];
    expect(envelope).not.toHaveProperty("workspaceId");
    expect(envelope).not.toHaveProperty("sessionId");
    expect(envelope).not.toHaveProperty("instanceId");
    expect(envelope.workspaceGeneration).toBe(3);
  });

  test("a malformed binding is refused instead of half-installed", () => {
    const client = new TerminalClient({ send: vi.fn(), createTab: fakeTab });
    expect(client.setBinding({ workspaceId: "w", sessionId: "", instanceId: "i" })).toBe(false);
    expect(client.binding).toBeNull();
  });

  test("invalidation closes the gate, drops local tabs, and never sends a close", async () => {
    const { client, send } = bound();
    const tab = fakeTab();
    client.createTab = () => tab;
    await client.applySnapshot(snapshot());
    send.mockClear();

    client.invalidateBinding();

    expect(client.tabs.size).toBe(0);
    expect(tab.calls).toContain("destroy");
    // No terminal frame: the daemon PTYs are untouched on invalidation.
    expect(send).not.toHaveBeenCalled();
    expect(client.command({ type: "terminal_list" })).toBeNull();
    expect(send).not.toHaveBeenCalled();
    // Explicitly not `setWorkspaceGeneration(null)` (Number(null) === 0).
    expect(client.workspaceGeneration).toBeNull();
  });

  test("invalidation settles pending awaiters immediately and clears their timers", async () => {
    const { client } = bound();
    const promise = client.sendAndAwait(
      { type: "terminal_close", terminalId: "t1", generation: 1 },
      () => true,
      5000,
    );
    client.invalidateBinding();
    expect(await promise).toBeNull();
    expect(client._awaiters).toHaveLength(0);
  });

  test("a late reply from an invalidated epoch cannot satisfy a new waiter", async () => {
    const { client, send } = bound();
    const old = client.sendAndAwait(
      { type: "terminal_close", terminalId: "t1", generation: 1 },
      () => true,
      5000,
    );
    const oldRequestId = send.mock.calls[0][0].requestId;
    client.invalidateBinding();
    client.setWorkspaceGeneration(0);
    const fresh = client.sendAndAwait(
      { type: "terminal_checkpoint", terminalId: "t1", generation: 1 },
      () => true,
      5000,
    );
    client.resolveResponse({ type: "terminal_closed", terminalId: "t1", requestId: oldRequestId });
    expect(await old).toBeNull();
    // The stale reply did not resolve the new waiter either.
    expect(client._awaiters).toHaveLength(1);
    const freshRequestId = send.mock.calls.at(-1)[0].requestId;
    client.resolveResponse({ type: "terminal_checkpoint_acked", requestId: freshRequestId });
    expect(await fresh).not.toBeNull();
  });

  test("freeze blocks user commands but allows the controlled checkpoint", () => {
    const { client, send } = bound();
    client.freeze();
    // xterm keyboard input reaches the host only through `command`.
    expect(
      client.command({ type: "terminal_input", terminalId: "t1", dataBase64: "YQ==" }),
    ).toBeNull();
    expect(client.command({ type: "terminal_create" })).toBeNull();
    expect(send).not.toHaveBeenCalled();

    const requestId = client.command({
      type: "terminal_checkpoint",
      terminalId: "t1",
      generation: 1,
      watermark: 0,
      snapshotBase64: "c25hcA==",
    });
    expect(requestId).toBe("tm-1");
    expect(send).toHaveBeenCalledTimes(1);

    client.unfreeze();
    expect(client.command({ type: "terminal_input", terminalId: "t1", dataBase64: "YQ==" })).toBe(
      "tm-2",
    );
  });

  test("requestList returns the requestId the attachment correlates on", () => {
    const { client, send } = bound();
    expect(client.requestList()).toBe("tm-1");
    expect(send.mock.calls[0][0].payload).toEqual({ type: "terminal_list" });
  });
});
