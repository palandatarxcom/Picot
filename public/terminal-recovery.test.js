// ABOUTME: End-to-end recovery regressions across the renderer adapter and client:
// ABOUTME: parse order, checkpoint watermarks, geometry, and real xterm fidelity.
// ABOUTME: Uses the installed xterm packages, never the bundled vendor artifact.
import { beforeAll, describe, expect, test, vi } from "vitest";
import { TerminalClient } from "./terminal-client.js";
import { encodeBase64, TerminalTab } from "./terminal-tab.js";

let Terminal;
let SerializeAddon;

beforeAll(async () => {
  // xterm probes a canvas 2D context while its modules load; jsdom has none.
  HTMLCanvasElement.prototype.getContext = () => null;
  ({ Terminal } = await import("@xterm/xterm"));
  ({ SerializeAddon } = await import("@xterm/addon-serialize"));
});

/** One "page": a client plus the real xterm terminals and resize messages it produced. */
function makePage({ cols = 8, rows = 3 } = {}) {
  const send = vi.fn();
  const terminals = [];
  const resizes = [];
  const client = new TerminalClient({
    send,
    createTab: (terminalId, generation) => {
      const tab = new TerminalTab({
        terminalId,
        generation,
        container: null,
        terminalFactory: () => {
          const term = new Terminal({ cols, rows, allowProposedApi: true });
          terminals.push(term);
          return term;
        },
        fitAddonFactory: () => ({ activate: () => {}, dispose: () => {}, fit: () => {} }),
        serializeAddonFactory: () => new SerializeAddon(),
        sendInput: () => {},
        sendResize: (...args) => resizes.push(args),
      });
      // A visible tab has a measured container; the restore must reapply it.
      tab.geometryReady = true;
      return tab;
    },
  });
  return { client, send, terminals, resizes };
}

function write(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

function screen(term) {
  const buffer = term.buffer.active;
  return {
    x: buffer.cursorX,
    y: buffer.cursorY,
    lines: Array.from({ length: term.rows }, (_, i) =>
      buffer.getLine(buffer.baseY + i)?.translateToString(true),
    ),
  };
}

function ackedSequences(send) {
  return send.mock.calls
    .map((call) => call[0]?.payload)
    .filter((payload) => payload?.type === "terminal_ack")
    .map((payload) => payload.sequence);
}

const checkpointBase64 = (text) => encodeBase64(new TextEncoder().encode(text));

describe("recovery keeps parsed output exactly once", () => {
  test("a destroyed page before the parse settles restores one snapshot plus one journal replay", async () => {
    const first = makePage();
    first.client.setWorkspaceGeneration(0);
    await first.client.applySnapshot({
      terminalId: "t1",
      generation: 1,
      checkpoint: null,
      checkpointWatermark: 0,
      deliveryEpoch: 1,
      historyGap: false,
      journal: [{ firstSequence: 1, lastSequence: 1, dataBase64: btoa("one") }],
    });
    const entry = first.client.tabs.get("t1");
    expect(entry.lastParsedSequence).toBe(1);

    const checkpoint = await first.client.captureCheckpoint("t1");
    expect(checkpoint.watermark).toBe(1);

    // Sequence 2 is delivered but the page is torn down before its parse is
    // released: nothing from page one may leak into the restored page.
    first.client.applyOutput({
      terminalId: "t1",
      generation: 1,
      firstSequence: 2,
      lastSequence: 2,
      dataBase64: btoa("two"),
      deliveryEpoch: 1,
    });
    first.client.reset();
    expect(ackedSequences(first.send)).toEqual([1]);

    const second = makePage();
    second.client.setWorkspaceGeneration(0);
    await second.client.applyListed({
      tabs: [
        {
          terminalId: "t1",
          generation: 1,
          checkpoint: checkpoint.snapshotBase64,
          checkpointWatermark: checkpoint.watermark,
          checkpointCols: checkpoint.cols,
          checkpointRows: checkpoint.rows,
          deliveryEpoch: 1,
          historyGap: false,
          journal: { firstSequence: 2, lastSequence: 2, dataBase64: btoa("two") },
        },
      ],
    });

    expect(screen(second.terminals[0]).lines).toEqual(["onetwo", "", ""]);
    expect(ackedSequences(second.send)).toEqual([2]);
    expect(second.client.tabs.get("t1").lastParsedSequence).toBe(2);
  });

  test("journal output delivered while a checkpoint is in flight is not lost", async () => {
    const page = makePage();
    page.client.setWorkspaceGeneration(0);
    await page.client.applySnapshot({
      terminalId: "t1",
      generation: 1,
      checkpoint: null,
      checkpointWatermark: 0,
      deliveryEpoch: 1,
      historyGap: false,
      journal: [{ firstSequence: 1, lastSequence: 1, dataBase64: btoa("one") }],
    });
    const capture = page.client.captureCheckpoint("t1");
    page.client.applyOutput({
      terminalId: "t1",
      generation: 1,
      firstSequence: 2,
      lastSequence: 2,
      dataBase64: btoa("two"),
      deliveryEpoch: 1,
    });
    const checkpoint = await capture;
    expect(checkpoint.watermark).toBe(1);
    // The checkpoint covers exactly the parsed prefix; sequence 2 stays in the
    // journal and is replayed from it on the next mount.
    await page.client.tabs.get("t1").renderTail;
    expect(screen(page.terminals[0]).lines).toEqual(["onetwo", "", ""]);
    const replay = new Terminal({ cols: 8, rows: 3, allowProposedApi: true });
    await write(replay, atob(checkpoint.snapshotBase64));
    expect(screen(replay).lines[0]).toBe("one");
  });
});

describe("checkpoint geometry", () => {
  async function restoreInto({ cols, rows, saved, geometry }) {
    const page = makePage({ cols, rows });
    page.client.setWorkspaceGeneration(0);
    await page.client.applyListed({
      tabs: [
        {
          terminalId: "t1",
          generation: 1,
          checkpoint: checkpointBase64(saved),
          checkpointWatermark: 0,
          checkpointCols: geometry.cols,
          checkpointRows: geometry.rows,
          deliveryEpoch: 1,
          historyGap: false,
          journal: null,
        },
      ],
    });
    return page;
  }

  test("restores at the saved geometry, then at the measured target", async () => {
    const source = new Terminal({ cols: 8, rows: 3, allowProposedApi: true });
    const addon = new SerializeAddon();
    source.loadAddon(addon);
    await write(source, "12345678\r\nabcdefgh");
    const saved = addon.serialize({ scrollback: 2000 });

    // Independent oracle: the same saved bytes parsed at the source size, then
    // resized to the measured target. Both paths share the serializer, so this
    // isolates restore ordering from serializer drift.
    const oracle = new Terminal({ cols: 8, rows: 3, allowProposedApi: true });
    await write(oracle, saved);
    oracle.resize(5, 4);

    const page = await restoreInto({ cols: 5, rows: 4, saved, geometry: { cols: 8, rows: 3 } });
    const restored = page.terminals[0];
    expect(screen(restored)).toEqual(screen(oracle));

    // Appending after the restore keeps pending-wrap behavior identical.
    page.client.applyOutput({
      terminalId: "t1",
      generation: 1,
      firstSequence: 1,
      lastSequence: 1,
      dataBase64: btoa("Z"),
      deliveryEpoch: 1,
    });
    await page.client.tabs.get("t1").renderTail;
    await write(oracle, "Z");
    expect(screen(restored)).toEqual(screen(oracle));

    // The temporary restore size never becomes a PTY resize; only the measured
    // target is sent, after replay.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(page.resizes).toEqual([["t1", 1, 5, 4]]);
    source.dispose();
    oracle.dispose();
  });

  test("restores into a target wider than the source", async () => {
    const source = new Terminal({ cols: 8, rows: 3, allowProposedApi: true });
    const addon = new SerializeAddon();
    source.loadAddon(addon);
    await write(source, "12345678\r\nabcdefgh");
    const saved = addon.serialize({ scrollback: 2000 });

    const oracle = new Terminal({ cols: 8, rows: 3, allowProposedApi: true });
    await write(oracle, saved);
    oracle.resize(14, 5);

    const page = await restoreInto({ cols: 14, rows: 5, saved, geometry: { cols: 8, rows: 3 } });
    expect(screen(page.terminals[0])).toEqual(screen(oracle));

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(page.resizes).toEqual([["t1", 1, 14, 5]]);
    source.dispose();
    oracle.dispose();
  });
});
