// ABOUTME: End-to-end recovery regressions across the renderer adapter and client:
// ABOUTME: parse order, checkpoint watermarks, geometry, and real xterm fidelity.
// ABOUTME: Uses the installed xterm packages, never the bundled vendor artifact.
import { beforeAll, describe, expect, test, vi } from "vitest";
import { TerminalClient } from "./terminal-client.js";
import { TerminalTab } from "./terminal-tab.js";

let Terminal;
let SerializeAddon;

beforeAll(async () => {
  // xterm probes a canvas 2D context while its modules load; jsdom has none.
  HTMLCanvasElement.prototype.getContext = () => null;
  ({ Terminal } = await import("@xterm/xterm"));
  ({ SerializeAddon } = await import("@xterm/addon-serialize"));
});

/** One "page": a client plus the real xterm terminals it creates. */
function makePage({ cols = 8, rows = 3 } = {}) {
  const send = vi.fn();
  const terminals = [];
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
        sendResize: () => {},
      });
      return tab;
    },
  });
  return { client, send, terminals };
}

function screenText(term) {
  const buffer = term.buffer.active;
  return Array.from({ length: term.rows }, (_, i) =>
    buffer.getLine(buffer.baseY + i)?.translateToString(true),
  );
}

function ackedSequences(send) {
  return send.mock.calls
    .map((call) => call[0]?.payload)
    .filter((payload) => payload?.type === "terminal_ack")
    .map((payload) => payload.sequence);
}

describe("recovery keeps parsed output exactly once", () => {
  test("a destroyed page before the parse settles restores one snapshot plus one journal replay", async () => {
    const first = makePage();
    first.client.setWorkspaceGeneration(0);
    await first.client.applySnapshot({
      terminalId: "t1",
      generation: 1,
      checkpoint: null,
      checkpointWatermark: 0,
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
          historyGap: false,
          journal: { firstSequence: 2, lastSequence: 2, dataBase64: btoa("two") },
        },
      ],
    });

    expect(screenText(second.terminals[0])).toEqual(["onetwo", "", ""]);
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
    });
    const checkpoint = await capture;
    expect(checkpoint.watermark).toBe(1);
    // The checkpoint covers exactly the parsed prefix; sequence 2 stays in the
    // journal and is replayed from it on the next mount.
    await page.client.tabs.get("t1").renderTail;
    expect(screenText(page.terminals[0])).toEqual(["onetwo", "", ""]);
    const replay = new Terminal({ cols: 8, rows: 3, allowProposedApi: true });
    const encoded = checkpoint.snapshotBase64;
    await new Promise((resolve) => replay.write(atob(encoded), resolve));
    expect(screenText(replay)[0]).toBe("one");
  });
});
