// ABOUTME: Pure session-tab set rules: open, activate, close and neighbour choice.
import { describe, expect, test } from "vitest";
import {
  activateTab,
  activationReached,
  closeTab,
  emptyTabState,
  findTab,
  normalizeTabState,
  openTab,
} from "./session-tabs.js";

const state = (ids, active = ids[0] ?? null) => ({
  tabs: ids.map((sessionId) => ({ sessionId })),
  activeSessionId: active,
});

describe("openTab", () => {
  test("appends and activates a new session", () => {
    const next = openTab(state(["a"], "a"), { sessionId: "b" });
    expect(next.tabs.map((tab) => tab.sessionId)).toEqual(["a", "b"]);
    expect(next.activeSessionId).toBe("b");
  });

  test("an already-open session is activated without duplicating or reordering", () => {
    const next = openTab(state(["a", "b", "c"], "c"), { sessionId: "a" });
    expect(next.tabs.map((tab) => tab.sessionId)).toEqual(["a", "b", "c"]);
    expect(next.activeSessionId).toBe("a");
  });

  test("an empty session id is ignored", () => {
    const current = state(["a"], "a");
    expect(openTab(current, { sessionId: "" })).toEqual(current);
  });

  test("opening into an empty set works", () => {
    expect(openTab(emptyTabState(), { sessionId: "a" })).toEqual(state(["a"], "a"));
  });
});

describe("activateTab", () => {
  test("activates an existing tab", () => {
    expect(activateTab(state(["a", "b"], "a"), "b").activeSessionId).toBe("b");
  });

  test("an unknown id is ignored instead of clearing the active tab", () => {
    expect(activateTab(state(["a", "b"], "a"), "zzz").activeSessionId).toBe("a");
  });
});

describe("closeTab", () => {
  test("closing the active middle tab selects the right neighbour", () => {
    expect(closeTab(state(["a", "b", "c"], "b"), "b")).toEqual(state(["a", "c"], "c"));
  });

  test("closing the active last tab selects the left neighbour", () => {
    expect(closeTab(state(["a", "b"], "b"), "b")).toEqual(state(["a"], "a"));
  });

  test("closing the only tab leaves an empty set with no active id", () => {
    expect(closeTab(state(["a"], "a"), "a")).toEqual(emptyTabState());
  });

  test("closing a background tab keeps the active tab", () => {
    expect(closeTab(state(["a", "b", "c"], "a"), "c")).toEqual(state(["a", "b"], "a"));
  });

  test("closing an unknown id changes nothing", () => {
    const current = state(["a"], "a");
    expect(closeTab(current, "zzz")).toEqual(current);
  });
});

describe("normalizeTabState", () => {
  test("de-duplicates entries and keeps a matching active id", () => {
    const next = normalizeTabState({
      tabs: [{ sessionId: "a" }, { sessionId: "a" }, { sessionId: "b" }],
      activeSessionId: "b",
    });
    expect(next.tabs.map((tab) => tab.sessionId)).toEqual(["a", "b"]);
    expect(next.activeSessionId).toBe("b");
  });

  test("drops an active id that names no tab", () => {
    expect(normalizeTabState({ tabs: [{ sessionId: "a" }], activeSessionId: "x" })).toEqual(
      state(["a"], null),
    );
  });
});

describe("findTab", () => {
  test("finds by session id", () => {
    expect(findTab(state(["a", "b"]), "b")).toEqual({ sessionId: "b" });
    expect(findTab(state(["a"]), "z")).toBeNull();
  });
});

// Dr. Lin 2026-12-02: the tab document carries the last known title as a
// DISPLAY CACHE. The session file stays the authority for names; nothing here
// may decide a rename.
describe("the stored title is a display cache", () => {
  test("a record keeps its title", () => {
    const next = normalizeTabState({
      tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl", title: "Alpha" }],
      activeSessionId: "a",
    });
    expect(next.tabs).toEqual([{ sessionId: "a", sessionFile: "/s/a.jsonl", title: "Alpha" }]);
  });

  test("one session file is one tab, and the active id follows the kept record", () => {
    // A record written before the adoption rebind can carry the provisional id
    // next to the persistent one for the same file.
    const next = normalizeTabState({
      tabs: [
        { sessionId: "provisional", sessionFile: "/s/a.jsonl" },
        { sessionId: "header-a", sessionFile: "/s/a.jsonl" },
        { sessionId: "b" },
      ],
      activeSessionId: "header-a",
    });
    expect(next.tabs.map((tab) => tab.sessionId)).toEqual(["provisional", "b"]);
    expect(next.activeSessionId).toBe("provisional");
  });

  test("opening a file that is already open does not duplicate it", () => {
    const current = {
      tabs: [{ sessionId: "provisional", sessionFile: "/s/a.jsonl" }],
      activeSessionId: "provisional",
    };
    const next = openTab(current, {
      sessionId: "header-a",
      sessionFile: "/s/a.jsonl",
      title: "Alpha",
    });
    expect(next.tabs).toEqual([
      { sessionId: "provisional", sessionFile: "/s/a.jsonl", title: "Alpha" },
    ]);
    expect(next.activeSessionId).toBe("provisional");
  });

  test("opening an already-open tab records the title it was picked with", () => {
    const next = openTab(state(["a"], "b"), { sessionId: "a", title: "Alpha" });
    expect(next.tabs).toEqual([{ sessionId: "a", title: "Alpha" }]);
    expect(next.activeSessionId).toBe("a");
  });
});

describe("activationReached", () => {
  test("only the routing target proves the switch happened", () => {
    expect(activationReached({ sessionId: "s1" }, "s1")).toBe(true);
    expect(activationReached({ sessionId: "s0" }, "s1")).toBe(false);
    expect(activationReached(null, "s1")).toBe(false);
    expect(activationReached({ sessionId: "s1" }, "")).toBe(false);
  });
});
