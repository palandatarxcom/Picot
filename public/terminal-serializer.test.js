// ABOUTME: Real-renderer round-trip regressions for the checkpoint serializer adapter.
// ABOUTME: The adapter must preserve cursor, pending wrap and terminal modes, or throw.
import { beforeAll, describe, expect, test, vi } from "vitest";
import { serializeTerminalCheckpoint } from "./terminal-serializer.js";

let Terminal;
let SerializeAddon;

beforeAll(async () => {
  HTMLCanvasElement.prototype.getContext = () => null;
  ({ Terminal } = await import("@xterm/xterm"));
  ({ SerializeAddon } = await import("@xterm/addon-serialize"));
});

function makeTerm(cols, rows) {
  return new Terminal({ cols, rows, allowProposedApi: true });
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
      buffer.getLine(buffer.baseY + i)?.translateToString(false),
    ),
  };
}

/**
 * The private fields read here are an explicit compatibility contract: they are
 * the parser state a checkpoint must carry, so a layout change must fail loudly
 * instead of silently dropping modes.
 */
function modes(term) {
  const core = term._core;
  return {
    encoding: core.coreMouseService.activeEncoding,
    hidden: core.coreService.isCursorHidden,
    cursorStyle: core.coreService.decPrivateModes.cursorStyle,
    cursorBlink: core.coreService.decPrivateModes.cursorBlink,
  };
}

async function roundTrip(input, { cols = 8, rows = 3 } = {}) {
  const source = makeTerm(cols, rows);
  const addon = new SerializeAddon();
  source.loadAddon(addon);
  await write(source, input);
  const saved = serializeTerminalCheckpoint(source, addon, 2000);
  const restored = makeTerm(cols, rows);
  await write(restored, saved);
  return { source, restored, saved };
}

describe("checkpoint round trips", () => {
  test("keeps the cursor position of a full-row write", async () => {
    const { source, restored } = await roundTrip("12345678\r\nabcdefgh\x1b[1;8H");
    try {
      expect(screen(restored)).toEqual(screen(source));
      // Appending after a full row must land where the source would put it.
      await write(source, "Z");
      await write(restored, "Z");
      expect(screen(restored)).toEqual(screen(source));
    } finally {
      source.dispose();
      restored.dispose();
    }
  });

  test("keeps pending wrap on an exactly full line", async () => {
    const { source, restored } = await roundTrip("12345678");
    try {
      await write(source, "Z");
      await write(restored, "Z");
      expect(screen(restored)).toEqual(screen(source));
    } finally {
      source.dispose();
      restored.dispose();
    }
  });

  test("keeps a short line without wrap", async () => {
    const { source, restored } = await roundTrip("1234567");
    try {
      await write(source, "Z");
      await write(restored, "Z");
      expect(screen(restored)).toEqual(screen(source));
    } finally {
      source.dispose();
      restored.dispose();
    }
  });

  test("keeps CR/LF and vertical cursor motion", async () => {
    const { source, restored } = await roundTrip("abc\r\ndef\r\nghi\x1b[2A\x1b[3C");
    try {
      expect(screen(restored)).toEqual(screen(source));
    } finally {
      source.dispose();
      restored.dispose();
    }
  });

  test("keeps the alternate buffer contents", async () => {
    const { source, restored } = await roundTrip("\x1b[?1049halt-main\x1b[2;2H");
    try {
      expect(restored.buffer.active.type).toBe(source.buffer.active.type);
      expect(screen(restored)).toEqual(screen(source));
    } finally {
      source.dispose();
      restored.dispose();
    }
  });

  test("keeps scrollback lines", async () => {
    const input = Array.from({ length: 12 }, (_, i) => `line-${i}`).join("\r\n");
    const { source, restored } = await roundTrip(input, { cols: 20, rows: 4 });
    try {
      expect(screen(restored)).toEqual(screen(source));
      const sourceBuffer = source.buffer.active;
      const restoredBuffer = restored.buffer.active;
      expect(restoredBuffer.baseY).toBe(sourceBuffer.baseY);
    } finally {
      source.dispose();
      restored.dispose();
    }
  });

  test("keeps wide, emoji and combining text at the right edge", async () => {
    const { source, restored } = await roundTrip("终端abc\u{1f600}e\u0301", { cols: 10, rows: 4 });
    try {
      expect(screen(restored)).toEqual(screen(source));
      await write(source, "Z");
      await write(restored, "Z");
      expect(screen(restored)).toEqual(screen(source));
    } finally {
      source.dispose();
      restored.dispose();
    }
  });

  test("keeps mouse encoding, hidden cursor and cursor style", async () => {
    for (const input of [
      "\x1b[?1006h",
      "\x1b[?1016h",
      "\x1b[?25l",
      "\x1b[1 q",
      "\x1b[2 q",
      "\x1b[3 q",
      "\x1b[4 q",
      "\x1b[5 q",
      "\x1b[6 q",
    ]) {
      const { source, restored } = await roundTrip(`hello${input}`);
      try {
        expect({ input, modes: modes(restored) }).toEqual({ input, modes: modes(source) });
      } finally {
        source.dispose();
        restored.dispose();
      }
    }
  });

  test("keeps explicit mode resets", async () => {
    for (const input of ["\x1b[5 q\x1b[2 q", "\x1b[?1006h\x1b[?1006l", "\x1b[?25l\x1b[?25h"]) {
      const { source, restored } = await roundTrip(`hello${input}`);
      try {
        expect({ input, modes: modes(restored) }).toEqual({ input, modes: modes(source) });
      } finally {
        source.dispose();
        restored.dispose();
      }
    }
  });

  test("an unknown private layout throws instead of dropping modes", async () => {
    const addon = { serialize: vi.fn(() => "screen") };
    const unsupported = { _core: {}, buffer: { active: {} }, cols: 8 };
    expect(() => serializeTerminalCheckpoint(unsupported, addon, 10)).toThrow(
      "unsupported terminal serializer internals",
    );
    expect(addon.serialize).not.toHaveBeenCalled();
  });

  test("the adapter still serializes the addon output for a supported terminal", async () => {
    const { source } = await roundTrip("hello");
    try {
      const addon = new SerializeAddon();
      source.loadAddon(addon);
      const serialized = serializeTerminalCheckpoint(source, addon, 10);
      expect(serialized).toContain("hello");
    } finally {
      source.dispose();
    }
  });
});
