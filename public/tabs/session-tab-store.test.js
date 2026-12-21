// ABOUTME: Pins the per-project tab-set persistence contract (revision, sanitizing, failures).
import { describe, expect, test, vi } from "vitest";
import {
  createSessionTabStore,
  LAST_WORKSPACE_KEY,
  localStorageTabBackend,
  normalizeTabDoc,
  preferenceTabBackend,
  projectKey,
  TAB_STORE_PREFIX,
} from "./session-tab-store.js";

function memoryBackend(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: vi.fn(async (key) => (data.has(key) ? data.get(key) : null)),
    set: vi.fn(async (key, value) => {
      data.set(key, value);
    }),
    remove: vi.fn(async (key) => {
      data.delete(key);
    }),
  };
}

describe("normalizeTabDoc", () => {
  test("an empty or malformed document is an empty tab set", () => {
    const empty = { revision: 0, tabs: [], activeSessionId: null };
    expect(normalizeTabDoc(null)).toEqual(empty);
    expect(normalizeTabDoc("nope")).toEqual(empty);
    expect(normalizeTabDoc({ tabs: "nope" })).toEqual(empty);
  });

  test("drops entries without a session id and de-duplicates by id", () => {
    const doc = normalizeTabDoc({
      revision: 4,
      tabs: [{ sessionId: "a" }, { sessionId: "" }, null, { sessionId: "a" }, { sessionId: "b" }],
      activeSessionId: "b",
    });
    expect(doc.tabs.map((tab) => tab.sessionId)).toEqual(["a", "b"]);
    expect(doc.revision).toBe(4);
    expect(doc.activeSessionId).toBe("b");
  });

  test("an active id outside the set is not kept", () => {
    const doc = normalizeTabDoc({
      tabs: [{ sessionId: "a" }],
      activeSessionId: "gone",
    });
    expect(doc.activeSessionId).toBeNull();
  });

  test("keeps the display title and one tab per session file", () => {
    // Dr. Lin 2026-12-02: the document is also the restore source for labels,
    // so a stale provisional id beside the persistent one for the same file
    // must collapse once here instead of showing two tabs for one session.
    const doc = normalizeTabDoc({
      revision: 2,
      tabs: [
        { sessionId: "provisional", sessionFile: "/s/a.jsonl", title: "Alpha" },
        { sessionId: "header-a", sessionFile: "/s/a.jsonl" },
      ],
      activeSessionId: "header-a",
    });
    expect(doc.tabs).toEqual([
      { sessionId: "provisional", sessionFile: "/s/a.jsonl", title: "Alpha" },
    ]);
    expect(doc.activeSessionId).toBe("provisional");
    expect(doc.revision).toBe(2);
  });
});

describe("createSessionTabStore", () => {
  test("each project keeps its own ordered set and active id", async () => {
    const backend = memoryBackend();
    const store = createSessionTabStore({ backend });

    await store.saveProject("ws-1", {
      revision: 0,
      tabs: [{ sessionId: "a" }, { sessionId: "b" }],
      activeSessionId: "b",
    });
    await store.saveProject("ws-2", {
      revision: 0,
      tabs: [{ sessionId: "c" }],
      activeSessionId: "c",
    });

    expect(await store.loadProject("ws-1")).toEqual({
      revision: 1,
      tabs: [{ sessionId: "a" }, { sessionId: "b" }],
      activeSessionId: "b",
    });
    expect(await store.loadProject("ws-2")).toEqual({
      revision: 1,
      tabs: [{ sessionId: "c" }],
      activeSessionId: "c",
    });
    expect(backend.data.has(projectKey("ws-1"))).toBe(true);
    expect(projectKey("ws-1").startsWith(`${TAB_STORE_PREFIX}.`)).toBe(true);
  });

  test("an unknown project reads as an empty set at revision 0", async () => {
    const store = createSessionTabStore({ backend: memoryBackend() });
    expect(await store.loadProject("ws-none")).toEqual({
      revision: 0,
      tabs: [],
      activeSessionId: null,
    });
  });

  test("a stale revision is rejected and the fresh document returned", async () => {
    const store = createSessionTabStore({ backend: memoryBackend() });
    await store.saveProject("ws-1", {
      revision: 0,
      tabs: [{ sessionId: "a" }],
      activeSessionId: "a",
    });
    const result = await store.saveProject("ws-1", {
      revision: 0,
      tabs: [{ sessionId: "b" }],
      activeSessionId: "b",
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("revision_conflict");
    expect(result.current.tabs.map((tab) => tab.sessionId)).toEqual(["a"]);
    expect((await store.loadProject("ws-1")).revision).toBe(1);
  });

  test("a backend write failure is reported, not thrown", async () => {
    const backend = memoryBackend();
    backend.set.mockRejectedValueOnce(new Error("disk full"));
    const store = createSessionTabStore({ backend });
    const result = await store.saveProject("ws-1", {
      revision: 0,
      tabs: [{ sessionId: "a" }],
      activeSessionId: "a",
    });
    expect(result).toEqual({ ok: false, reason: "write_failed", error: "disk full" });
  });

  test("a backend read failure is an empty set, not a crash", async () => {
    const backend = memoryBackend();
    backend.get.mockRejectedValueOnce(new Error("db busy"));
    const store = createSessionTabStore({ backend });
    expect(await store.loadProject("ws-1")).toEqual({
      revision: 0,
      tabs: [],
      activeSessionId: null,
    });
  });

  test("serialized writes keep the last revision authoritative", async () => {
    const backend = memoryBackend();
    const store = createSessionTabStore({ backend });
    const [first, second] = await Promise.all([
      store.saveProject("ws-1", { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" }),
      store.saveProject("ws-1", { revision: 0, tabs: [{ sessionId: "b" }], activeSessionId: "b" }),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect((await store.loadProject("ws-1")).tabs.map((tab) => tab.sessionId)).toEqual(["a"]);
  });

  test("last workspace round-trips and survives a malformed value", async () => {
    const backend = memoryBackend();
    const store = createSessionTabStore({ backend });
    expect(await store.loadLastWorkspaceId()).toBeNull();
    await store.saveLastWorkspaceId("ws-9");
    expect(await store.loadLastWorkspaceId()).toBe("ws-9");
    expect(backend.data.get(LAST_WORKSPACE_KEY)).toBeDefined();
    backend.data.set(LAST_WORKSPACE_KEY, { workspaceId: 42 });
    expect(await store.loadLastWorkspaceId()).toBeNull();
  });
});

describe("backends", () => {
  test("the preference backend rides the existing preference client", async () => {
    const client = { get: vi.fn(async () => ({ tabs: [] })), set: vi.fn(async () => {}) };
    const backend = preferenceTabBackend({ client });
    expect(await backend.get("k")).toEqual({ tabs: [] });
    await backend.set("k", { a: 1 });
    expect(client.set).toHaveBeenCalledWith("k", { a: 1 });
  });

  test("the localStorage backend is independent of the daemon (remote shells)", async () => {
    const storage = new Map();
    const backend = localStorageTabBackend({
      storage: {
        getItem: (key) => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: (key) => storage.delete(key),
      },
    });
    await backend.set("k", { tabs: [{ sessionId: "a" }] });
    expect(await backend.get("k")).toEqual({ tabs: [{ sessionId: "a" }] });
    storage.set("k", "not json");
    expect(await backend.get("k")).toBeNull();
  });
});

describe("cross-window integrity (F10)", () => {
  test("two windows that read revision N cannot both win: the daemon op decides", async () => {
    // A compare-and-set backend stands in for the daemon's atomic op: the
    // second writer's expectation no longer matches.
    let stored = null;
    const compareAndSet = vi.fn(async (_key, { expectedRevision, value }) => {
      const revision = stored?.revision ?? 0;
      if (revision !== expectedRevision) {
        return { ok: false, reason: "revision_conflict", current: stored };
      }
      stored = { revision: revision + 1, ...value };
      return { ok: true, revision: stored.revision };
    });
    const backend = { get: async () => stored, set: vi.fn(), compareAndSet };
    const first = createSessionTabStore({ backend });
    const second = createSessionTabStore({ backend });

    const a = await first.saveProject("ws-1", {
      revision: 0,
      tabs: [{ sessionId: "a" }],
      activeSessionId: "a",
    });
    const b = await second.saveProject("ws-1", {
      revision: 0,
      tabs: [{ sessionId: "b" }],
      activeSessionId: "b",
    });

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false);
    expect(b.reason).toBe("revision_conflict");
    expect(stored.tabs.map((tab) => tab.sessionId)).toEqual(["a"]);
    expect(stored.revision).toBe(1);
  });

  test("a strict read propagates the failure so callers never mistake it for an empty set", async () => {
    const backend = memoryBackend();
    const store = createSessionTabStore({ backend });
    backend.get.mockRejectedValue(new Error("db busy"));
    await expect(store.loadProjectStrict("ws-1")).rejects.toThrow("db busy");
    // The lenient read keeps its documented default for the write guard.
    expect(await store.loadProject("ws-1")).toEqual({
      revision: 0,
      tabs: [],
      activeSessionId: null,
    });
  });

  test("an unreadable store is never written blindly", async () => {
    const backend = memoryBackend();
    const store = createSessionTabStore({ backend });
    backend.get.mockRejectedValue(new Error("db busy"));
    await store.loadProject("ws-1");
    const result = await store.saveProject("ws-1", {
      revision: 0,
      tabs: [{ sessionId: "a" }],
      activeSessionId: "a",
    });
    expect(result).toEqual({ ok: false, reason: "read_failed" });
    expect(backend.set).not.toHaveBeenCalled();
  });

  test("a stale snapshot loses to the stored revision instead of overwriting it", async () => {
    const backend = memoryBackend({
      [projectKey("ws-1")]: {
        revision: 3,
        tabs: [{ sessionId: "kept" }],
        activeSessionId: "kept",
      },
    });
    const store = createSessionTabStore({ backend });
    backend.get.mockRejectedValueOnce(new Error("db busy"));
    await store.loadProject("ws-1");
    const result = await store.saveProject("ws-1", {
      revision: 0,
      tabs: [{ sessionId: "a" }],
      activeSessionId: "a",
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("revision_conflict");
    expect(backend.data.get(projectKey("ws-1")).tabs).toEqual([{ sessionId: "kept" }]);
  });

  test("shell-local storage is scoped per host so two hosts never share a set", async () => {
    const storage = new Map();
    const api = {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    };
    const hostA = localStorageTabBackend({ storage: api, scope: "host-a" });
    const hostB = localStorageTabBackend({ storage: api, scope: "host-b" });
    await hostA.set(projectKey("ws-1"), { revision: 1, tabs: [{ sessionId: "a" }] });
    expect(await hostB.get(projectKey("ws-1"))).toBeNull();
    expect(await hostA.get(projectKey("ws-1"))).toEqual({
      revision: 1,
      tabs: [{ sessionId: "a" }],
    });
    expect([...storage.keys()][0]).toContain("host-a:");
  });
});
