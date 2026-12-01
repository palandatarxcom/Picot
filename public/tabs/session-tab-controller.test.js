// ABOUTME: Coordinates one workspace's session tabs: persistence, activation, close.
// ABOUTME: Close reuses the existing exact-runtime stop; no second lifecycle system.
import { describe, expect, test, vi } from "vitest";
import { createSessionTabController } from "./session-tab-controller.js";

function setup({ doc = null, runtime = {}, listResult = [], sessions } = {}) {
  const stored = doc ? { ...doc } : { revision: 0, tabs: [], activeSessionId: null };
  const store = {
    loadProject: vi.fn(async () => ({ ...stored, tabs: [...stored.tabs] })),
    saveProject: vi.fn(async (_workspaceId, next) => {
      stored.revision = next.revision + 1;
      stored.tabs = [...next.tabs];
      stored.activeSessionId = next.activeSessionId;
      return { ok: true, revision: stored.revision };
    }),
    loadLastWorkspaceId: vi.fn(async () => "ws-1"),
    saveLastWorkspaceId: vi.fn(async () => ({ ok: true })),
  };
  const deps = {
    store,
    activateSession: vi.fn(async () => {}),
    runtimeStateFor: vi.fn((sessionId) => runtime[sessionId] ?? null),
    runtimeTargetFor: vi.fn((sessionId) =>
      runtime[sessionId] ? { instanceId: `i-${sessionId}` } : null,
    ),
    stopRuntime: vi.fn(async () => {}),
    confirmStopWorking: vi.fn(async () => true),
    notify: vi.fn(),
    listSessions: vi.fn(async () => listResult),
    sessions: sessions ?? null,
    onChange: vi.fn(),
  };
  return { store, deps, controller: createSessionTabController(deps) };
}

const activeIds = (controller) => controller.view().tabs.map((tab) => tab.sessionId);

describe("enterWorkspace", () => {
  test("restores the recorded set and starts only the active tab", async () => {
    const { controller, deps } = setup({
      doc: { revision: 3, tabs: [{ sessionId: "a" }, { sessionId: "b" }], activeSessionId: "b" },
      runtime: {},
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", startActive: true });
    expect(activeIds(controller)).toEqual(["a", "b"]);
    expect(controller.view().activeSessionId).toBe("b");
    expect(deps.activateSession).toHaveBeenCalledTimes(1);
    expect(deps.activateSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "b", workspaceId: "ws-1" }),
    );
  });

  test("entering without startActive shows the tabs without spawning", async () => {
    const { controller, deps } = setup({
      doc: { revision: 1, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    expect(deps.activateSession).not.toHaveBeenCalled();
  });

  test("a definitively missing session file drops only that tab and persists", async () => {
    const { controller, store } = setup({
      doc: {
        revision: 2,
        tabs: [{ sessionId: "a", sessionFile: "/gone/a.jsonl" }, { sessionId: "b" }],
        activeSessionId: "a",
      },
      listResult: [{ id: "b", filePath: "/live/b.jsonl" }],
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    expect(activeIds(controller)).toEqual(["b"]);
    expect(controller.view().activeSessionId).toBe("b");
    expect(store.saveProject).toHaveBeenCalled();
  });

  test("an unreadable session list keeps every tab: unknown is not absent", async () => {
    const { controller, store } = setup({
      doc: {
        revision: 2,
        tabs: [{ sessionId: "a", sessionFile: "/gone/a.jsonl" }],
        activeSessionId: "a",
      },
      listResult: null,
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    expect(activeIds(controller)).toEqual(["a"]);
    expect(store.saveProject).not.toHaveBeenCalled();
  });

  test("a session whose file exists at another path is kept and re-pointed", async () => {
    const { controller } = setup({
      doc: {
        revision: 2,
        tabs: [{ sessionId: "a", sessionFile: "/old/a.jsonl" }],
        activeSessionId: "a",
      },
      listResult: [{ id: "a", filePath: "/new/a.jsonl" }],
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    expect(controller.view().tabs).toEqual([
      { sessionId: "a", sessionFile: "/new/a.jsonl", title: "", unavailable: false },
    ]);
  });
});

describe("openSession", () => {
  test("opens and activates a session the user picked, starting it once", async () => {
    const { controller, deps } = setup();
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.openSession({ sessionId: "a", sessionFile: "/s/a.jsonl" });
    expect(activeIds(controller)).toEqual(["a"]);
    expect(controller.view().activeSessionId).toBe("a");
    expect(deps.activateSession).toHaveBeenCalledTimes(1);
  });

  test("re-opening an existing tab activates it without duplicating", async () => {
    const { controller, deps } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }, { sessionId: "b" }], activeSessionId: "b" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.openSession({ sessionId: "a", sessionFile: "/s/a.jsonl" });
    expect(activeIds(controller)).toEqual(["a", "b"]);
    expect(controller.view().activeSessionId).toBe("a");
    expect(deps.activateSession).toHaveBeenCalledTimes(1);
  });

  test("a freshly spawned session is recorded without a second adoption", async () => {
    const { controller, deps } = setup();
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.addSession({ sessionId: "new-1", sessionFile: "/s/new-1.jsonl" });
    expect(activeIds(controller)).toEqual(["new-1"]);
    expect(controller.view().activeSessionId).toBe("new-1");
    expect(deps.activateSession).not.toHaveBeenCalled();
  });

  test("a failed activation keeps the tab and reports it", async () => {
    const { controller, deps } = setup();
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    deps.activateSession.mockRejectedValueOnce(new Error("spawn failed"));
    await controller.openSession({ sessionId: "a", sessionFile: "/s/a.jsonl" });
    expect(activeIds(controller)).toEqual(["a"]);
    expect(deps.notify).toHaveBeenCalled();
    const tab = controller.view().tabs[0];
    expect(tab.unavailable).toBe(true);
  });
});

describe("close", () => {
  test("closing a tab with no live runtime only removes the record", async () => {
    const { controller, deps } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(activeIds(controller)).toEqual([]);
    expect(controller.view().activeSessionId).toBeNull();
  });

  test("an idle live runtime is stopped exactly, without a confirm", async () => {
    const { controller, deps } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "a" }, { sessionId: "b" }],
        activeSessionId: "a",
      },
      runtime: { a: "idle" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      sessionId: "a",
      instanceId: "i-a",
    });
    expect(activeIds(controller)).toEqual(["b"]);
    expect(controller.view().activeSessionId).toBe("b");
  });

  test("a confirmed working tab stops its runtime and closes", async () => {
    const { controller, deps } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
      runtime: { a: "working" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.confirmStopWorking).toHaveBeenCalled();
    expect(deps.stopRuntime).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      sessionId: "a",
      instanceId: "i-a",
    });
    expect(activeIds(controller)).toEqual([]);
  });

  test("cancelling a working stop keeps the tab and runtime", async () => {
    const { controller, deps } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
      runtime: { a: "working" },
    });
    deps.confirmStopWorking.mockResolvedValueOnce(false);
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(activeIds(controller)).toEqual(["a"]);
  });

  test("an unreadable runtime list is unknown, so closing refuses instead of guessing", async () => {
    const { controller, deps } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
      runtime: { a: "unknown" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(activeIds(controller)).toEqual(["a"]);
    expect(deps.notify).toHaveBeenCalledWith("tabs.notice.stateUnknown", { tone: "error" });
  });

  test("a shell without exact-stop has no close path at all (API-level refusal)", async () => {
    const stored = { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" };
    const store = {
      loadProject: async () => ({ ...stored }),
      saveProject: async (_workspaceId, next) => ({ ok: true, revision: next.revision + 1 }),
      saveLastWorkspaceId: async () => ({ ok: true }),
    };
    const deps = {
      store,
      activateSession: vi.fn(async () => {}),
      runtimeStateFor: () => "idle",
      runtimeTargetFor: () => ({ instanceId: "i-a" }),
      stopRuntime: vi.fn(async () => {}),
      listSessions: vi.fn(async () => []),
      notify: vi.fn(),
      canCloseRuntime: () => false,
    };
    const controller = createSessionTabController(deps);
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(activeIds(controller)).toEqual(["a"]);
    expect(deps.notify).toHaveBeenCalledWith("tabs.notice.closeUnavailable", { tone: "warning" });
  });

  test("closing the active tab adopts the right neighbour (real switch, not a label)", async () => {
    const { controller, deps } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "a" }, { sessionId: "b" }, { sessionId: "c" }],
        activeSessionId: "b",
      },
      listResult: [
        { id: "a", filePath: "/s/a.jsonl" },
        { id: "b", filePath: "/s/b.jsonl" },
        { id: "c", filePath: "/s/c.jsonl" },
      ],
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    deps.activateSession.mockClear();
    await controller.close("b");
    expect(activeIds(controller)).toEqual(["a", "c"]);
    expect(controller.view().activeSessionId).toBe("c");
    // The foreground must actually follow the new active tab.
    expect(deps.activateSession).toHaveBeenCalledTimes(1);
    expect(deps.activateSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "c", sessionFile: "/s/c.jsonl" }),
    );
  });

  test("closing the last tab enters the empty state instead of keeping the chat", async () => {
    const onEmptyActive = vi.fn(async () => {});
    const stored = { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" };
    const store = {
      loadProject: async () => ({ ...stored }),
      saveProject: async (_workspaceId, next) => ({ ok: true, revision: next.revision + 1 }),
      saveLastWorkspaceId: async () => ({ ok: true }),
    };
    const deps = {
      store,
      activateSession: vi.fn(async () => {}),
      runtimeStateFor: () => null,
      runtimeTargetFor: () => null,
      stopRuntime: vi.fn(async () => {}),
      listSessions: vi.fn(async () => []),
      notify: vi.fn(),
      onEmptyActive,
    };
    const controller = createSessionTabController(deps);
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(controller.view().tabs).toHaveLength(0);
    expect(controller.view().activeSessionId).toBeNull();
    expect(onEmptyActive).toHaveBeenCalledTimes(1);
  });

  test("closing a background tab does not switch the foreground", async () => {
    const { controller, deps } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "a" }, { sessionId: "b" }],
        activeSessionId: "a",
      },
      listResult: [
        { id: "a", filePath: "/s/a.jsonl" },
        { id: "b", filePath: "/s/b.jsonl" },
      ],
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    deps.activateSession.mockClear();
    await controller.close("b");
    expect(controller.view().activeSessionId).toBe("a");
    expect(deps.activateSession).not.toHaveBeenCalled();
  });

  test("a failed stop keeps the tab and reports instead of claiming success", async () => {
    const { controller, deps } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
      runtime: { a: "idle" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    deps.stopRuntime.mockRejectedValueOnce(new Error("unknown instance"));
    await controller.close("a");
    expect(activeIds(controller)).toEqual(["a"]);
    expect(deps.notify).toHaveBeenCalled();
  });

  test("every close stops only its own session's runtime", async () => {
    const { controller, deps } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }, { sessionId: "b" }], activeSessionId: "a" },
      runtime: { a: "idle", b: "idle" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("b");
    expect(deps.stopRuntime).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      sessionId: "b",
      instanceId: "i-b",
    });
    expect(deps.stopRuntime).toHaveBeenCalledTimes(1);
  });
});

describe("persistence", () => {
  test("an adoption that re-activates the tab is not mistaken for another window", async () => {
    // Real CAS store: a save built on a revision the store already moved past
    // is rejected. The adoption hook (app.js) re-shows the session without
    // awaiting it, so the two saves of one switch used to overlap.
    let stored = {
      revision: 4,
      tabs: [{ sessionId: "a" }, { sessionId: "b" }],
      activeSessionId: "a",
    };
    // Same queueing shape as `createSessionTabStore`: the revision check runs
    // when the queued write executes, not when the caller handed it over.
    let chain = Promise.resolve();
    const saveProject = (_workspaceId, next) => {
      const run = chain.then(() => {
        if (next.revision !== stored.revision) {
          return { ok: false, reason: "revision_conflict", current: { ...stored } };
        }
        stored = {
          revision: stored.revision + 1,
          tabs: [...next.tabs],
          activeSessionId: next.activeSessionId,
        };
        return { ok: true, revision: stored.revision };
      });
      chain = run.then(
        () => {},
        () => {},
      );
      return run;
    };
    const store = {
      loadProject: vi.fn(async () => ({ ...stored, tabs: [...stored.tabs] })),
      saveProject: vi.fn(saveProject),
      loadLastWorkspaceId: vi.fn(async () => "ws-1"),
      saveLastWorkspaceId: vi.fn(async () => ({ ok: true })),
    };
    const notify = vi.fn();
    let controller = null;
    controller = createSessionTabController({
      store,
      // The real adoption chain: prepare → commit → adopt → the tab is shown
      // again. It is fire-and-forget (app.js `void syncSessionTabsAfterAdoption`).
      activateSession: vi.fn(async ({ sessionId }) => {
        void controller.activate(sessionId, { start: false });
      }),
      runtimeStateFor: () => null,
      runtimeTargetFor: () => null,
      stopRuntime: vi.fn(async () => {}),
      listSessions: vi.fn(async () => []),
      notify,
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.activate("b");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(notify).not.toHaveBeenCalled();
    expect(controller.view().activeSessionId).toBe("b");
    expect(stored.activeSessionId).toBe("b");
  });

  test("a revision conflict re-reads the stored set instead of overwriting it", async () => {
    const { controller, store, deps } = setup();
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    store.saveProject.mockResolvedValueOnce({
      ok: false,
      reason: "revision_conflict",
      current: { revision: 7, tabs: [{ sessionId: "z" }], activeSessionId: "z" },
    });
    await controller.openSession({ sessionId: "a", sessionFile: "/s/a.jsonl" });
    expect(activeIds(controller)).toEqual(["z"]);
    expect(deps.notify).toHaveBeenCalled();
  });

  test("reports which project's set is loaded", async () => {
    const { controller } = setup();
    expect(controller.currentWorkspaceId()).toBeNull();
    await controller.enterWorkspace({ workspaceId: "ws-3", cwd: "/w" });
    expect(controller.currentWorkspaceId()).toBe("ws-3");
  });

  test("the last workspace is remembered on entry", async () => {
    const { controller, store } = setup();
    await controller.enterWorkspace({ workspaceId: "ws-7", cwd: "/w" });
    expect(store.saveLastWorkspaceId).toHaveBeenCalledWith("ws-7");
  });

  test("a save failure is surfaced, not swallowed", async () => {
    const { controller, store, deps } = setup();
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    store.saveProject.mockResolvedValueOnce({ ok: false, reason: "write_failed" });
    await controller.openSession({ sessionId: "a", sessionFile: "/s/a.jsonl" });
    expect(deps.notify).toHaveBeenCalled();
    expect(activeIds(controller)).toEqual(["a"]);
  });
});
describe("a tab keeps its session name (Dr. Lin field report)", () => {
  const named = (controller) =>
    Object.fromEntries(controller.view().tabs.map((tab) => [tab.sessionId, tab.title]));

  test("an unknown title never overwrites a name already shown", async () => {
    const { controller } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "a" }, { sessionId: "b" }],
        activeSessionId: "a",
      },
      listResult: [
        { id: "a", filePath: "/s/a.jsonl", name: "First session" },
        { id: "b", filePath: "/s/b.jsonl", name: "Second session" },
      ],
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    expect(named(controller)).toEqual({ a: "First session", b: "Second session" });

    // The sidebar cache can hand back a row without a title for a live session;
    // "no title known" is not a rename to blank.
    controller.noteTitle("b", "");
    expect(named(controller).b).toBe("Second session");
    await controller.activate("b");
    expect(named(controller).b).toBe("Second session");
  });

  test("re-entering the same project keeps names the listing cannot confirm", async () => {
    const listed = [{ id: "a", filePath: "/s/a.jsonl", name: "First session" }];
    const { controller } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl" }],
        activeSessionId: "a",
      },
      listResult: listed,
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    expect(named(controller).a).toBe("First session");

    // A later read may know the file but not the name; the tab keeps its name.
    listed.length = 0;
    listed.push({ id: "a", filePath: "/s/a.jsonl" });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    expect(named(controller).a).toBe("First session");
  });
});

describe("view", () => {
  test("reports runtime status per tab from the injected authority", async () => {
    const { controller } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }, { sessionId: "b" }], activeSessionId: "a" },
      runtime: { a: "working", b: "idle" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    expect(controller.runtimeBySessionId()).toEqual({ a: "working", b: "idle" });
  });
});

describe("existence is proven, never inferred (F9)", () => {
  function withFiles(statuses) {
    const stored = {
      revision: 0,
      tabs: [
        { sessionId: "present", sessionFile: "/s/present.jsonl" },
        { sessionId: "gone", sessionFile: "/s/gone.jsonl" },
        { sessionId: "unreadable", sessionFile: "/s/unreadable.jsonl" },
      ],
      activeSessionId: "present",
    };
    const store = {
      loadProject: async () => ({ ...stored, tabs: [...stored.tabs] }),
      saveProject: vi.fn(async (_workspaceId, next) => ({ ok: true, revision: next.revision + 1 })),
      saveLastWorkspaceId: async () => ({ ok: true }),
    };
    const deps = {
      store,
      activateSession: vi.fn(async () => {}),
      runtimeStateFor: () => null,
      runtimeTargetFor: () => null,
      stopRuntime: vi.fn(async () => {}),
      listSessions: vi.fn(async () => {
        // A file that exists but cannot be classified is simply absent from the
        // visible list; that must not delete the tab.
        throw new Error("listing must not decide existence when proof exists");
      }),
      filesStatus: vi.fn(async () => statuses),
      notify: vi.fn(),
    };
    return { controller: createSessionTabController(deps), store, deps };
  }

  test("only a proven absence drops a tab; unknown keeps it and marks it unavailable", async () => {
    const { controller } = withFiles([
      { path: "/s/present.jsonl", state: "present" },
      { path: "/s/gone.jsonl", state: "absent" },
      { path: "/s/unreadable.jsonl", state: "unknown" },
    ]);
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    const tabs = controller.view().tabs;
    expect(tabs.map((tab) => tab.sessionId)).toEqual(["present", "unreadable"]);
    expect(tabs.find((tab) => tab.sessionId === "unreadable").unavailable).toBe(true);
    expect(tabs.find((tab) => tab.sessionId === "present").unavailable).toBe(false);
  });

  test("an unreadable existence answer keeps every tab", async () => {
    const { controller, deps } = withFiles(null);
    deps.filesStatus.mockRejectedValueOnce(new Error("ipc down"));
    deps.listSessions.mockResolvedValueOnce([]);
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    expect(controller.view().tabs.map((tab) => tab.sessionId)).toEqual([
      "present",
      "gone",
      "unreadable",
    ]);
  });
});

describe("persistent identity replaces a provisional one (F1)", () => {
  test("rebinding keeps order, active state and the recorded path", async () => {
    const { controller, store } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "provisional", sessionFile: "/s/a.jsonl" }, { sessionId: "b" }],
        activeSessionId: "provisional",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.rebindSession("provisional", {
      sessionId: "header-a",
      sessionFile: "/s/a.jsonl",
    });
    const view = controller.view();
    expect(view.tabs.map((tab) => tab.sessionId)).toEqual(["header-a", "b"]);
    expect(view.tabs[0].sessionFile).toBe("/s/a.jsonl");
    expect(view.activeSessionId).toBe("header-a");
    expect(store.saveProject).toHaveBeenCalled();
  });

  test("rebinding onto an already-open id drops the provisional duplicate", async () => {
    const { controller } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "provisional", sessionFile: "/s/a.jsonl" }, { sessionId: "header-a" }],
        activeSessionId: "provisional",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.rebindSession("provisional", {
      sessionId: "header-a",
      sessionFile: "/s/a.jsonl",
    });
    expect(controller.view().tabs.map((tab) => tab.sessionId)).toEqual(["header-a"]);
    expect(controller.view().activeSessionId).toBe("header-a");
  });

  test("a listing that proves the persistent id migrates the record on entry", async () => {
    const { controller } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "provisional", sessionFile: "/s/a.jsonl" }],
        activeSessionId: "provisional",
      },
      listResult: [{ id: "header-a", filePath: "/s/a.jsonl" }],
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", verifySessions: true });
    expect(controller.view().tabs.map((tab) => tab.sessionId)).toEqual(["header-a"]);
    expect(controller.view().activeSessionId).toBe("header-a");
  });
});

describe("close reads authoritative occupancy (B7)", () => {
  function withOccupancy(occupancy, runtime = {}) {
    const stored = { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" };
    const store = {
      loadProject: async () => ({ ...stored }),
      saveProject: async (_workspaceId, next) => ({ ok: true, revision: next.revision + 1 }),
      saveLastWorkspaceId: async () => ({ ok: true }),
    };
    const deps = {
      store,
      activateSession: vi.fn(async () => {}),
      runtimeStateFor: (sessionId) => runtime[sessionId] ?? null,
      runtimeTargetFor: () => null,
      stopRuntime: vi.fn(async () => {}),
      confirmStopWorking: vi.fn(async () => true),
      listSessions: vi.fn(async () => []),
      notify: vi.fn(),
      occupancyFor: vi.fn(async () => occupancy),
    };
    return { controller: createSessionTabController(deps), deps };
  }

  test("a proven-dormant session is removed without any stop", async () => {
    const { controller, deps } = withOccupancy({ present: false });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(controller.view().tabs).toHaveLength(0);
  });

  test("a closing runtime is not re-stopped and the tab stays", async () => {
    const { controller, deps } = withOccupancy({ present: true, closing: true });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(controller.view().tabs).toHaveLength(1);
    expect(deps.notify).toHaveBeenCalledWith("tabs.notice.stopInProgress", { tone: "warning" });
  });

  test("the occupancy triple is the one submitted, even if the tab was migrated", async () => {
    const { controller, deps } = withOccupancy({
      present: true,
      workspaceId: "w1-uuid",
      sessionId: "session-provisional",
      instanceId: "instance-9",
    });
    await controller.enterWorkspace({ workspaceId: "ws:w1-uuid", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).toHaveBeenCalledWith({
      workspaceId: "w1-uuid",
      sessionId: "session-provisional",
      instanceId: "instance-9",
    });
    expect(controller.view().tabs).toHaveLength(0);
  });

  test("a failed occupancy probe refuses the close", async () => {
    const { controller, deps } = withOccupancy(null);
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(controller.view().tabs).toHaveLength(1);
    expect(deps.notify).toHaveBeenCalledWith("tabs.notice.stateUnknown", { tone: "error" });
  });

  test("a confirmed working runtime closes through the occupancy path", async () => {
    const { controller, deps } = withOccupancy(
      { present: true, workspaceId: "w1", sessionId: "a", instanceId: "i-1" },
      { a: "working" },
    );
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.confirmStopWorking).toHaveBeenCalled();
    expect(deps.stopRuntime).toHaveBeenCalled();
    expect(controller.view().tabs).toHaveLength(0);
  });
});

describe("a save in flight when another window closes the project", () => {
  function deferred() {
    let resolve;
    const promise = new Promise((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  }

  const replies = [
    ["applied", { ok: true, revision: 9 }],
    [
      "revision conflict",
      {
        ok: false,
        reason: "revision_conflict",
        current: { revision: 9, tabs: [{ sessionId: "z" }], activeSessionId: "z" },
      },
    ],
    ["written failure", { ok: false, reason: "write_failed" }],
  ];

  test.each(replies)("an %s reply after forget() is dropped, not applied", async (_name, reply) => {
    // Dr. Lin 2026-12-01: the project was closed in another window while the
    // save was pending. `forget` released the document; the reply used to read
    // it (`current.doc`) and threw, so the deferred save rejected.
    const pending = deferred();
    const { controller, store, deps } = setup();
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    store.saveProject.mockReturnValueOnce(pending.promise);
    const saving = controller.addSession({ sessionId: "a", sessionFile: "/s/a.jsonl" });
    // The save must be genuinely in flight (handed to the store) before the
    // other window's close lands.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.saveProject).toHaveBeenCalledTimes(1);

    controller.forget("ws-1");
    pending.resolve(reply);

    await expect(saving).resolves.toBeTruthy();
    expect(deps.notify).not.toHaveBeenCalled();
    expect(controller.currentWorkspaceId()).toBeNull();
    expect(controller.view().tabs).toEqual([]);
  });

  test("a queued save is dropped when the project was forgotten meanwhile", async () => {
    const pending = deferred();
    const { controller, store } = setup();
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    store.saveProject.mockReturnValueOnce(pending.promise);
    const first = controller.addSession({ sessionId: "a", sessionFile: "/s/a.jsonl" });
    // Let the first save reach the store so the second one is genuinely queued
    // behind an in-flight write.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.saveProject).toHaveBeenCalledTimes(1);
    const second = controller.addSession({ sessionId: "b", sessionFile: "/s/b.jsonl" });
    controller.forget("ws-1");
    pending.resolve({ ok: true, revision: 9 });
    await Promise.all([first, second]);
    expect(store.saveProject).toHaveBeenCalledTimes(1);
  });
});

describe("lifecycle actions that outlive their project (Dr. Lin 2026-12-01)", () => {
  function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((settle, fail) => {
      resolve = settle;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  const empty = { tabs: [], activeSessionId: null };

  test("an activation that lands after forget() does not throw", async () => {
    // Reproduced field crash: activate() awaited the activation, the other
    // window closed the project, and the success branch read the released
    // document -> "Cannot read properties of null (reading 'unavailable')".
    const pending = deferred();
    const { controller, deps } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    deps.activateSession.mockReturnValueOnce(pending.promise);
    const activating = controller.activate("a");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.activateSession).toHaveBeenCalledTimes(1);

    controller.forget("ws-1");
    pending.resolve();

    await expect(activating).resolves.toEqual(empty);
    expect(deps.notify).not.toHaveBeenCalled();
  });

  test("an activation failure after forget() is dropped, not reported to a closed project", async () => {
    const pending = deferred();
    const { controller, deps } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    deps.activateSession.mockReturnValueOnce(pending.promise);
    const activating = controller.activate("a");
    await new Promise((resolve) => setTimeout(resolve, 0));

    controller.forget("ws-1");
    pending.reject(new Error("ipc down"));

    await expect(activating).resolves.toEqual(empty);
    expect(deps.notify).not.toHaveBeenCalled();
  });

  test("an occupancy answer that lands after forget() does not throw on close", async () => {
    const pending = deferred();
    const stored = { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" };
    const controller = createSessionTabController({
      store: {
        loadProject: async () => ({ ...stored }),
        saveProject: async (_workspaceId, next) => ({ ok: true, revision: next.revision + 1 }),
        saveLastWorkspaceId: async () => ({ ok: true }),
      },
      activateSession: vi.fn(async () => {}),
      runtimeStateFor: () => null,
      runtimeTargetFor: () => null,
      stopRuntime: vi.fn(async () => {}),
      listSessions: vi.fn(async () => []),
      notify: vi.fn(),
      occupancyFor: vi.fn(() => pending.promise),
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    const closing = controller.close("a");
    await new Promise((resolve) => setTimeout(resolve, 0));

    controller.forget("ws-1");
    pending.resolve({ present: false });

    await expect(closing).resolves.toEqual(empty);
  });

  test("a file-existence answer that lands after forget() does not throw", async () => {
    const pending = deferred();
    const stored = {
      revision: 0,
      tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl" }],
      activeSessionId: "a",
    };
    const controller = createSessionTabController({
      store: {
        loadProject: async () => ({ ...stored }),
        saveProject: vi.fn(async (_workspaceId, next) => ({
          ok: true,
          revision: next.revision + 1,
        })),
        saveLastWorkspaceId: async () => ({ ok: true }),
      },
      activateSession: vi.fn(async () => {}),
      runtimeStateFor: () => null,
      runtimeTargetFor: () => null,
      stopRuntime: vi.fn(async () => {}),
      listSessions: vi.fn(async () => []),
      filesStatus: vi.fn(() => pending.promise),
      notify: vi.fn(),
    });
    const entering = controller.enterWorkspace({
      workspaceId: "ws-1",
      cwd: "/w",
      verifySessions: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    controller.forget("ws-1");
    pending.resolve([{ path: "/s/a.jsonl", state: "absent" }]);

    await expect(entering).resolves.toEqual(empty);
  });
});
