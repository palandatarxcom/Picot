// ABOUTME: Tests for the terminal tab xterm adapter and its vendor bundle contract.
// ABOUTME: The vendor contract test guards that xterm is bundled same-origin only.
import { beforeAll, expect, test, vi } from "vitest";
import {
  encodeBase64,
  picotThemeToXterm,
  resolveTerminalTheme,
  TerminalTab,
} from "./terminal-tab.js";
import { themes } from "./themes.js";

// xterm probes a canvas 2D context during module load to detect renderer
// capabilities. jsdom does not implement getContext, which only emits a noisy
// not-implemented warning (the import still succeeds). Stub it before loading
// the bundle so the contract test output stays clean.
beforeAll(() => {
  HTMLCanvasElement.prototype.getContext = () => null;
});

test("terminal vendor bundle exposes only same-origin xterm constructors", async () => {
  await import("./vendor/xterm.js");
  expect(globalThis.PicotXterm).toEqual(
    expect.objectContaining({
      Terminal: expect.any(Function),
      FitAddon: expect.any(Function),
      SerializeAddon: expect.any(Function),
      SearchAddon: expect.any(Function),
      Unicode11Addon: expect.any(Function),
      WebglAddon: expect.any(Function),
    }),
  );
});

function fakeTerm() {
  const state = {
    written: [],
    disposed: false,
    dataCbs: [],
    resizeCbs: [],
    addons: [],
    writeCallbacks: [],
  };
  const term = {
    state,
    cols: 80,
    rows: 24,
    resize: (cols, rows) => {
      state.resized = [...(state.resized || []), [cols, rows]];
      term.cols = cols;
      term.rows = rows;
      for (const cb of state.resizeCbs) cb({ cols, rows });
    },
    unicode: { activeVersion: "6" },
    onData: (cb) => {
      state.dataCbs.push(cb);
      return { dispose: () => {} };
    },
    onResize: (cb) => {
      state.resizeCbs.push(cb);
      return { dispose: () => {} };
    },
    loadAddon: (addon) => {
      state.addons.push(addon);
    },
    open: () => {},
    reset: () => {
      state.written.length = 0;
    },
    write: (b, cb) => {
      state.written.push(b);
      if (cb) state.writeCallbacks.push(cb);
    },
    dispose: () => {
      state.disposed = true;
    },
    focus: () => {},
  };
  return term;
}

function makeTab(overrides = {}, termOverrides = {}) {
  const term = fakeTerm();
  Object.assign(term, termOverrides);
  const tab = new TerminalTab({
    terminalId: "t1",
    generation: 1,
    container: null,
    terminalFactory: () => term,
    fitAddonFactory: () => ({ fit: () => {} }),
    serializeAddonFactory: () => ({ serialize: () => "" }),
    sendInput: () => {},
    sendResize: () => {},
    ...overrides,
  });
  return { tab, term };
}

test("waits for the terminal font before the first fit", async () => {
  let resolveFont;
  const fontReady = new Promise((resolve) => {
    resolveFont = resolve;
  });
  const fit = vi.fn();
  const { tab } = makeTab({
    fitAddonFactory: () => ({ fit }),
    loadFont: () => fontReady,
  });
  expect(fit).not.toHaveBeenCalled();
  resolveFont();
  await tab.ready;
  expect(fit).toHaveBeenCalledTimes(1);
  tab.destroy();
});

test("keystrokes stay closed until the input gate opens", () => {
  const sent = [];
  const { tab, term } = makeTab({
    sendInput: (id, gen, b64) => sent.push([id, gen, b64]),
  });
  term.state.dataCbs[0]("ls\n");
  expect(sent).toEqual([]);
  tab.setInputEnabled(true);
  term.state.dataCbs[0]("ls\n");
  expect(sent).toHaveLength(1);
  tab.setInputEnabled(false);
  term.state.dataCbs[0]("ls\n");
  expect(sent).toHaveLength(1);
  tab.destroy();
});

test("onData encodes input and sends with terminal id + generation", () => {
  const sent = [];
  const { tab, term } = makeTab({
    sendInput: (id, gen, b64) => sent.push([id, gen, b64]),
  });
  tab.setInputEnabled(true);
  term.state.dataCbs[0]("ls\n");
  expect(sent).toEqual([["t1", 1, encodeBase64(new TextEncoder().encode("ls\n"))]]);
  tab.destroy();
});

/** Release the parser callbacks queued by the fake terminal, then await `promise`. */
async function parsed(term, promise) {
  while (term.state.writeCallbacks.length) {
    term.state.writeCallbacks.shift()();
    await Promise.resolve();
  }
  return promise;
}

test("writeSnapshot resets then writes; writeOutput appends", async () => {
  const { tab, term } = makeTab();
  const snapshot = tab.writeSnapshot(btoa("snapshot-ansi"));
  const output = tab.writeOutput(btoa("output-bytes"));
  expect(term.state.written.length).toBe(2);
  await Promise.all([parsed(term, snapshot), parsed(term, output)]);
  tab.destroy();
});

test("getGeometry reports the renderer's measured size", () => {
  const { tab, term } = makeTab({}, { cols: 132, rows: 43 });
  expect(tab.getGeometry()).toEqual({ cols: 132, rows: 43 });
  expect(term.cols).toBe(132);
  tab.destroy();
});

test("geometryReady needs a positive measured size, not just a resolved fit", async () => {
  const { tab, term } = makeTab({
    fitAddonFactory: () => ({
      fit: () => {
        term.cols = 0;
        term.rows = 0;
      },
    }),
  });
  expect(tab.geometryReady).toBe(false);
  await tab.ready;
  expect(tab.geometryReady).toBe(false);
  tab.destroy();
});

test("a successful fit with positive dimensions marks geometry ready", async () => {
  const { tab, term } = makeTab({
    fitAddonFactory: () => ({
      fit: () => {
        term.cols = 90;
        term.rows = 30;
      },
    }),
  });
  await tab.ready;
  expect(tab.geometryReady).toBe(true);
  expect(tab.getGeometry()).toEqual({ cols: 90, rows: 30 });
  tab.destroy();
});

test("writeSnapshot restores at the saved geometry, then at the measured target", async () => {
  vi.useFakeTimers();
  const resizes = [];
  const { tab, term } = makeTab({
    sendResize: (...args) => resizes.push(args),
    fitAddonFactory: () => ({
      fit: () => {
        term.cols = 100;
        term.rows = 30;
      },
    }),
  });
  await tab.ready;
  expect(tab.geometryReady).toBe(true);

  const pending = tab.writeSnapshot(btoa("snap"), { cols: 8, rows: 3 });
  expect(term.state.resized).toEqual([[8, 3]]);
  await parsed(term, pending);
  // The temporary restore size never reaches the PTY: only the final measured
  // target is scheduled once replay finishes.
  expect(term.state.resized).toEqual([
    [8, 3],
    [100, 30],
  ]);
  expect(resizes).toEqual([]);
  vi.advanceTimersByTime(100);
  expect(resizes).toEqual([["t1", 1, 100, 30]]);
  vi.useRealTimers();
  tab.destroy();
});

test("writeSnapshot without geometry does not resize the renderer", async () => {
  const { tab, term } = makeTab();
  await parsed(term, tab.writeSnapshot(btoa("snap")));
  expect(term.state.resized).toBeUndefined();
  tab.destroy();
});

test("a hidden tab keeps the saved geometry until it is measurable", async () => {
  vi.useFakeTimers();
  const resizes = [];
  const { tab, term } = makeTab({
    sendResize: (...args) => resizes.push(args),
    fitAddonFactory: () => ({
      fit: () => {
        term.cols = 0;
        term.rows = 0;
      },
    }),
  });
  await tab.ready;
  expect(tab.geometryReady).toBe(false);
  await parsed(term, tab.writeSnapshot(btoa("snap"), { cols: 8, rows: 3 }));
  expect(term.state.resized).toEqual([[8, 3]]);
  vi.advanceTimersByTime(100);
  expect(resizes).toEqual([]);
  vi.useRealTimers();
  tab.destroy();
});

test("writeOutput resolves only after xterm parses", async () => {
  const callbacks = [];
  const { tab } = makeTab({}, { write: (_data, cb) => callbacks.push(cb) });
  let done = false;
  const pending = tab.writeOutput(btoa("X")).then(() => {
    done = true;
  });
  await Promise.resolve();
  expect(done).toBe(false);
  callbacks.shift()();
  await pending;
  expect(done).toBe(true);
  tab.destroy();
});

test("writeOutput rejects a write that xterm throws synchronously", async () => {
  const { tab } = makeTab(
    {},
    {
      write: () => {
        throw new Error("parser exploded");
      },
    },
  );
  await expect(tab.writeOutput(btoa("X"))).rejects.toThrow("parser exploded");
  tab.destroy();
});

test("writeOutput rejects after the 5s parse bound", async () => {
  vi.useFakeTimers();
  const { tab } = makeTab({}, { write: () => {} });
  const assertion = expect(tab.writeOutput(btoa("X"))).rejects.toThrow("terminal parse timed out");
  vi.advanceTimersByTime(5000);
  await assertion;
  vi.useRealTimers();
  tab.destroy();
});

test("destroy cancels a pending parse instead of resolving it", async () => {
  const callbacks = [];
  const { tab } = makeTab({}, { write: (_data, cb) => callbacks.push(cb) });
  const assertion = expect(tab.writeOutput(btoa("X"))).rejects.toThrow("terminal destroyed");
  tab.destroy();
  callbacks.shift()();
  await assertion;
});

test("resize is debounced by 100ms and sends only the latest size", () => {
  vi.useFakeTimers();
  const resizes = [];
  const { tab, term } = makeTab({
    sendResize: (...args) => resizes.push(args),
  });
  term.state.resizeCbs[0]({ cols: 80, rows: 24 });
  term.state.resizeCbs[0]({ cols: 90, rows: 30 });
  expect(resizes.length).toBe(0);
  vi.advanceTimersByTime(100);
  expect(resizes).toEqual([["t1", 1, 90, 30]]);
  vi.useRealTimers();
  tab.destroy();
});

test("destroy is idempotent and disposes the terminal once", () => {
  const { tab, term } = makeTab();
  tab.destroy();
  tab.destroy();
  expect(term.state.disposed).toBe(true);
});

test("applies display preferences to the live terminal and refits font changes", () => {
  const fit = vi.fn();
  const { tab, term } = makeTab({ fitAddonFactory: () => ({ fit }) });
  term.options = { fontSize: 15, scrollback: 1000, smoothScrollDuration: 0 };
  tab.applyPreferences({
    fontSize: 18,
    scrollback: 5000,
    smoothScrollDuration: 120,
  });

  expect(term.options).toMatchObject({
    fontSize: 18,
    scrollback: 5000,
    smoothScrollDuration: 120,
  });
  expect(fit).toHaveBeenCalledTimes(1);
  tab.destroy();
});

test("does not refit when only non-font preferences change", () => {
  const fit = vi.fn();
  const { tab, term } = makeTab({ fitAddonFactory: () => ({ fit }) });
  term.options = { fontSize: 15, scrollback: 1000, smoothScrollDuration: 0 };
  tab.applyPreferences({ scrollback: 5000, smoothScrollDuration: 120 });

  expect(term.options.scrollback).toBe(5000);
  expect(term.options.smoothScrollDuration).toBe(120);
  expect(fit).not.toHaveBeenCalled();
  tab.destroy();
});

test("ignores unknown preferences and destroyed tabs", () => {
  const { tab, term } = makeTab();
  term.options = { fontSize: 15 };
  tab.applyPreferences({ unknown: "ignored" });
  expect(term.options).toEqual({ fontSize: 15 });
  tab.destroy();
  expect(() => tab.applyPreferences({ fontSize: 20 })).not.toThrow();
  expect(term.options.fontSize).toBe(15);
});

test("serializes checkpoints and refreshes after a theme change", () => {
  const serialize = vi.fn(() => "checkpoint");
  const { tab, term } = makeTab({ serializeAddonFactory: () => ({ serialize }) });
  term.options = {};
  term.rows = 24;
  term.refresh = vi.fn();
  // The serializer adapter requires xterm's private cursor/mode services.
  term._core = {
    coreService: { isCursorHidden: false, decPrivateModes: {} },
    coreMouseService: { activeEncoding: "DEFAULT" },
  };
  term.buffer = { active: { cursorX: 0, cursorY: 0 } };

  expect(tab.serializeForCheckpoint(123)).toContain("checkpoint");
  expect(serialize).toHaveBeenCalledWith({ scrollback: 123 });

  const theme = { background: "#123456" };
  tab.setTheme(theme);
  expect(term.options.theme).toBe(theme);
  expect(term.refresh).toHaveBeenCalledWith(0, 23);
  tab.destroy();
});

test("serializeForCheckpoint refuses an unrecognized xterm layout", () => {
  const { tab } = makeTab({ serializeAddonFactory: () => ({ serialize: () => "screen" }) });
  expect(() => tab.serializeForCheckpoint()).toThrow("unsupported terminal serializer internals");
  tab.destroy();
});

test("maps Picot CSS variables and a light theme to xterm colors", () => {
  document.documentElement.setAttribute("data-theme", "light");
  document.documentElement.style.setProperty("--bg-solid", "#fefefe");
  document.documentElement.style.setProperty("--text-primary", "#101010");
  document.documentElement.style.setProperty("--bg-glass-active", "#dddddd");

  expect(picotThemeToXterm()).toMatchObject({
    background: "#fefefe",
    foreground: "#101010",
    cursor: "#101010",
    cursorAccent: "#fefefe",
    selection: "#dddddd",
    red: "#c72424",
  });
});
// Every registered theme must pick its ANSI palette from its own `dark` flag,
// not from a hardcoded id list. The first two entries used to be missing.
const THEME_ANSI_MATRIX = [
  ["night", true],
  ["dawn", true],
  ["midnight", true],
  ["gruvbox-dark", true],
  ["ink-dark", true],
  ["clean", false],
  ["terracotta", false],
  ["gruvbox-light", false],
  ["sage", false],
  ["paper-light", false],
];

test("the terminal ANSI palette matrix covers every registered theme", () => {
  expect(THEME_ANSI_MATRIX.map(([id]) => id)).toEqual(Object.keys(themes));
  for (const [id, dark] of THEME_ANSI_MATRIX) {
    expect(themes[id].dark, id).toBe(dark);
  }
});

test.each(
  THEME_ANSI_MATRIX,
)("picotThemeToXterm follows theme.dark for %s (dark=%s)", (themeId, dark) => {
  document.documentElement.setAttribute("data-theme", themeId);
  const xterm = picotThemeToXterm();
  expect(xterm.red).toBe(dark ? "#cd3131" : "#c72424");
  expect(xterm.green).toBe(dark ? "#0dbc79" : "#008000");
  expect(xterm.yellow).toBe(dark ? "#e5e510" : "#b58900");
  expect(xterm.blue).toBe(dark ? "#2472c8" : "#0000ff");
  expect(xterm.magenta).toBe(dark ? "#bc3fbc" : "#a020f0");
  expect(xterm.cyan).toBe(dark ? "#11a8cd" : "#008080");
  expect(xterm.white).toBe(dark ? "#e5e5e5" : "#ffffff");
  expect(xterm.brightBlack).toBe(dark ? "#666666" : "#808080");
  expect(xterm.brightGreen).toBe(dark ? "#23d18b" : "#00b300");
  expect(xterm.brightBlue).toBe(dark ? "#3b8eea" : "#4040ff");
  expect(xterm.brightCyan).toBe(dark ? "#29b8db" : "#00b3b3");
  expect(resolveTerminalTheme("system")).toEqual(xterm);
});

test("a missing or empty data-theme attribute keeps the default dark fallback", () => {
  document.documentElement.removeAttribute("data-theme");
  expect(picotThemeToXterm().red).toBe("#cd3131");
  document.documentElement.setAttribute("data-theme", "");
  expect(picotThemeToXterm().red).toBe("#cd3131");
});

test("an unknown theme id keeps the existing light ANSI fallback", () => {
  document.documentElement.setAttribute("data-theme", "not-a-registered-theme");
  const xterm = picotThemeToXterm();
  expect(xterm.red).toBe("#c72424");
  expect(xterm.brightBlack).toBe("#808080");
});

test("picotThemeToXterm falls back to default colors when the CSS vars are unset", () => {
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("style");
  expect(picotThemeToXterm()).toMatchObject({
    background: "#000000",
    foreground: "#e5e5e5",
    cursor: "#e5e5e5",
    cursorAccent: "#000000",
    selection: "rgba(255,255,255,0.2)",
  });
});

test.each([
  "night",
  "paper-light",
  "not-a-registered-theme",
])("resolveTerminalTheme('dark') keeps the canonical dark palette with %s active", (activeTheme) => {
  document.documentElement.setAttribute("data-theme", activeTheme);
  expect(resolveTerminalTheme("dark")).toMatchObject({
    background: "#212121",
    foreground: "rgba(255, 255, 255, 0.88)",
    cursor: "rgba(255, 255, 255, 0.88)",
    cursorAccent: "#212121",
    selection: "rgba(255, 255, 255, 0.2)",
    red: "#cd3131",
    white: "#e5e5e5",
    brightBlack: "#666666",
    brightBlue: "#3b8eea",
    brightCyan: "#29b8db",
  });
});

test.each([
  "night",
  "paper-light",
  "not-a-registered-theme",
])("resolveTerminalTheme('light') keeps the canonical light palette with %s active", (activeTheme) => {
  document.documentElement.setAttribute("data-theme", activeTheme);
  expect(resolveTerminalTheme("light")).toMatchObject({
    background: "#ffffff",
    foreground: "rgba(0, 0, 0, 0.88)",
    cursor: "rgba(0, 0, 0, 0.88)",
    cursorAccent: "#ffffff",
    selection: "rgba(0, 0, 0, 0.2)",
    red: "#c72424",
    white: "#ffffff",
    brightBlack: "#808080",
    brightBlue: "#4040ff",
    brightCyan: "#00b3b3",
  });
});

test("unicode11 addon loads and switches the active version", () => {
  const { tab, term } = makeTab({ unicode11AddonFactory: () => ({ id: "unicode11" }) });
  expect(term.state.addons.some((addon) => addon.id === "unicode11")).toBe(true);
  expect(term.unicode.activeVersion).toBe("11");
  tab.destroy();
});

test("without a unicode11 factory the default width provider stays active", () => {
  const { tab, term } = makeTab();
  expect(term.unicode.activeVersion).toBe("6");
  tab.destroy();
});

test("search delegates to the addon and reports misses", () => {
  const nextQueries = [];
  const prevQueries = [];
  const { tab } = makeTab({
    searchAddonFactory: () => ({
      findNext: (term) => {
        nextQueries.push(term);
        return true;
      },
      findPrevious: (term) => {
        prevQueries.push(term);
        return false;
      },
      clearActiveDecoration: () => {},
    }),
  });
  expect(tab.findNext("ls")).toBe(true);
  expect(tab.findPrevious("ls")).toBe(false);
  expect(nextQueries).toEqual(["ls"]);
  expect(prevQueries).toEqual(["ls"]);
  expect(() => tab.clearSearch()).not.toThrow();
  tab.destroy();
  // After destruction the find API is a safe no-op.
  expect(tab.findNext("ls")).toBe(false);
});

test("without a search addon the find API is a safe no-op", () => {
  const { tab } = makeTab();
  expect(tab.findNext("x")).toBe(false);
  expect(tab.findPrevious("x")).toBe(false);
  expect(() => tab.clearSearch()).not.toThrow();
  tab.destroy();
});

test("webgl addon loads after open and disposes with the tab", () => {
  const order = [];
  const webgl = {
    dispose: () => order.push("dispose-webgl"),
    onContextLoss: () => {},
  };
  const { tab } = makeTab(
    {
      container: {},
      webglAddonFactory: () => {
        order.push("factory");
        return webgl;
      },
    },
    {
      open: () => order.push("open"),
      dispose: () => order.push("dispose-terminal"),
    },
  );
  expect(order).toEqual(["open", "factory"]);
  expect(tab.webglAddon).toBe(webgl);
  tab.destroy();
  expect(order).toEqual(["open", "factory", "dispose-webgl", "dispose-terminal"]);
  expect(tab.webglAddon).toBeNull();
});

test("webgl context loss falls back to the DOM renderer", async () => {
  let onContextLoss;
  const webgl = {
    dispose: vi.fn(),
    onContextLoss: (cb) => {
      onContextLoss = cb;
    },
  };
  const { tab, term } = makeTab({
    container: {},
    webglAddonFactory: () => webgl,
  });
  onContextLoss();
  expect(webgl.dispose).toHaveBeenCalledTimes(1);
  expect(tab.webglAddon).toBeNull();
  // The tab keeps working on the DOM renderer after the fallback.
  await parsed(term, tab.writeOutput(btoa("still-alive")));
  expect(term.state.written.length).toBe(1);
  tab.destroy();
});

test("a failing webgl factory leaves the tab on the DOM renderer", async () => {
  const { tab, term } = makeTab({
    container: {},
    webglAddonFactory: () => {
      throw new Error("no gpu");
    },
  });
  expect(tab.webglAddon).toBeNull();
  await parsed(term, tab.writeOutput(btoa("ok")));
  expect(term.state.written.length).toBe(1);
  tab.destroy();
});

test("enableWebgl upgrades a DOM-rendered tab and disableWebgl drops it", () => {
  const webgl = { dispose: vi.fn(), onContextLoss: () => {} };
  const { tab } = makeTab({ container: {} });
  // No addon initially (no factory passed).
  expect(tab.webglAddon).toBeNull();
  expect(tab.enableWebgl(() => webgl)).toBe(true);
  expect(tab.webglAddon).toBe(webgl);
  // Already enabled: a second upgrade is a no-op.
  expect(tab.enableWebgl(() => webgl)).toBe(false);
  expect(tab.disableWebgl()).toBe(true);
  expect(webgl.dispose).toHaveBeenCalledTimes(1);
  expect(tab.webglAddon).toBeNull();
  // Nothing left to disable.
  expect(tab.disableWebgl()).toBe(false);
  tab.destroy();
});

test("enableWebgl keeps the DOM renderer when the factory fails", async () => {
  const { tab, term } = makeTab({ container: {} });
  expect(
    tab.enableWebgl(() => {
      throw new Error("context lost");
    }),
  ).toBe(false);
  expect(tab.webglAddon).toBeNull();
  await parsed(term, tab.writeOutput(btoa("dom")));
  expect(term.state.written.length).toBe(1);
  tab.destroy();
});

test("resolveTerminalTheme forces canonical palettes for light and dark", () => {
  const dark = resolveTerminalTheme("dark");
  expect(dark.background).toBe("#212121");
  expect(dark.red).toBe("#cd3131");
  const light = resolveTerminalTheme("light");
  expect(light.background).toBe("#ffffff");
  expect(light.red).toBe("#c72424");
});

test("resolveTerminalTheme falls back to the Picot theme for system/unknown", () => {
  document.documentElement.setAttribute("data-theme", "light");
  document.documentElement.style.setProperty("--bg-solid", "#fefefe");
  document.documentElement.style.setProperty("--text-primary", "#101010");
  document.documentElement.style.setProperty("--bg-glass-active", "#dddddd");
  expect(resolveTerminalTheme("system")).toEqual(picotThemeToXterm());
  expect(resolveTerminalTheme("sepia")).toEqual(picotThemeToXterm());
  expect(resolveTerminalTheme(undefined)).toEqual(picotThemeToXterm());
});

test("initialTheme overrides the Picot theme at construction", () => {
  const forced = { background: "#101010", foreground: "#eeeeee" };
  const { tab, term } = makeTab({ initialTheme: forced }, { options: {} });
  expect(term.options.theme).toBe(forced);
  tab.destroy();
});

test("setTheme mirrors the background onto the xterm element", () => {
  const element = { style: {} };
  const forced = { background: "#212121", foreground: "#eeeeee" };
  const { tab, term } = makeTab({ initialTheme: forced }, { options: {}, element });
  expect(element.style.backgroundColor).toBe("#212121");
  const next = { ...forced, background: "#ffffff" };
  term.rows = 24;
  term.refresh = vi.fn();
  tab.setTheme(next);
  expect(element.style.backgroundColor).toBe("#ffffff");
  tab.destroy();
});
