// ABOUTME: Coordinates one workspace's session tabs: persistence, activation, close.
// ABOUTME: Close reuses the existing exact-runtime stop; no second lifecycle system.
import { describe, expect, test, vi } from "vitest";
import { createSessionTabController } from "./session-tab-controller.js";

function setup({ doc = null, runtime = {}, occupancyFor = null } = {}) {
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
    occupancyFor,
    notify: vi.fn(),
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

  // Dr. Lin 2026-12-02: entering a project reads the recorded set and nothing
  // else. No history listing, no file-existence proof, no rewrite: switching
  // must not wait on the project's history.
  test("restores every recorded tab without reading the project's history", async () => {
    const { controller, store, deps } = setup({
      doc: {
        revision: 2,
        tabs: [{ sessionId: "a", sessionFile: "/gone/a.jsonl" }, { sessionId: "b" }],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", startActive: true });
    expect(activeIds(controller)).toEqual(["a", "b"]);
    expect(controller.view().activeSessionId).toBe("a");
    // A still-missing file is not "verified absent" here; the tab is kept and
    // nothing is written back.
    expect(controller.view().tabs[0].unavailable).toBe(false);
    expect(store.saveProject).not.toHaveBeenCalled();
    expect(deps.activateSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "a", sessionFile: "/gone/a.jsonl" }),
    );
  });

  test("uses the recorded session file verbatim, never a re-pointed path", async () => {
    const { controller } = setup({
      doc: {
        revision: 2,
        tabs: [{ sessionId: "a", sessionFile: "/old/a.jsonl" }],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", startActive: true });
    expect(controller.view().tabs).toEqual([
      { sessionId: "a", sessionFile: "/old/a.jsonl", title: "", unavailable: false },
    ]);
  });

  test("a file that is gone keeps the tab and reports the failure on activation", async () => {
    const { controller, store, deps } = setup({
      doc: {
        revision: 2,
        tabs: [{ sessionId: "a", sessionFile: "/gone/a.jsonl" }],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    deps.activateSession.mockRejectedValueOnce(new Error("session file not found"));
    await controller.activate("a");
    expect(activeIds(controller)).toEqual(["a"]);
    expect(controller.view().tabs[0].unavailable).toBe(true);
    expect(deps.notify).toHaveBeenCalledWith("tabs.notice.activateFailed:session file not found", {
      tone: "error",
    });
    // The record is still the user's, untouched: a failed restore writes
    // nothing, and only the user's close removes it.
    expect(store.saveProject).not.toHaveBeenCalled();
    await controller.close("a");
    expect(activeIds(controller)).toEqual([]);
    expect(store.saveProject.mock.calls.at(-1)[1].tabs).toEqual([]);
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

  test("a failed activation keeps the previously active session selected", async () => {
    const { controller, deps } = setup({
      doc: {
        revision: 1,
        tabs: [
          { sessionId: "a", sessionFile: "/s/a.jsonl" },
          { sessionId: "b", sessionFile: "/s/b.jsonl" },
        ],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    deps.activateSession.mockRejectedValueOnce(new Error("spawn failed"));
    await controller.activate("b");
    expect(controller.view().activeSessionId).toBe("a");
    expect(controller.view().tabs.find((tab) => tab.sessionId === "b")?.unavailable).toBe(true);
  });

  test("a failed activation restores the previous tab even if a title arrives meanwhile", async () => {
    const { controller, deps } = setup({
      doc: {
        revision: 1,
        tabs: [
          { sessionId: "a", sessionFile: "/s/a.jsonl" },
          { sessionId: "b", sessionFile: "/s/b.jsonl" },
        ],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    let rejectActivation;
    deps.activateSession.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectActivation = reject;
        }),
    );
    const activating = controller.activate("b");
    await controller.noteTitle("a", "Generated name");
    rejectActivation(new Error("spawn failed"));
    await activating;
    expect(controller.view().activeSessionId).toBe("a");
    expect(controller.view().tabs.find((tab) => tab.sessionId === "a")?.title).toBe(
      "Generated name",
    );
    expect(controller.view().tabs.find((tab) => tab.sessionId === "b")?.unavailable).toBe(true);
  });

  test("opening a session that fails keeps the previously adopted tab selected", async () => {
    const { controller, deps } = setup({
      doc: {
        revision: 1,
        tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl" }],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    deps.activateSession.mockRejectedValueOnce(new Error("spawn failed"));
    await controller.openSession({ sessionId: "b", sessionFile: "/s/b.jsonl" });
    expect(controller.view().activeSessionId).toBe("a");
    expect(controller.view().tabs.find((tab) => tab.sessionId === "b")?.unavailable).toBe(true);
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

  // P6/§6.4: a running turn is not closable — the bar draws no close control,
  // and a close that reaches the boundary while the session is busy (the state
  // can change after the render) is refused instead of interrupting the turn.
  test("a busy tab refuses to close at the operation boundary", async () => {
    const { controller, deps } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
      runtime: { a: "working" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(activeIds(controller)).toEqual(["a"]);
    expect(deps.notify).toHaveBeenCalledWith("tabs.notice.busyNotClosable", { tone: "warning" });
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
        tabs: [
          { sessionId: "a", sessionFile: "/s/a.jsonl" },
          { sessionId: "b", sessionFile: "/s/b.jsonl" },
          { sessionId: "c", sessionFile: "/s/c.jsonl" },
        ],
        activeSessionId: "b",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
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
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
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
  // Field bug: two edits of one document were queued before the first save ran,
  // so the queue wrote the same tabs + active id twice and moved the revision
  // for nothing. The queued write must re-check whether anything is pending.
  test("an add followed by the same tab's activation writes once", async () => {
    const { controller, store } = setup({
      doc: { revision: 0, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    store.saveProject.mockClear();

    const added = controller.addSession({ sessionId: "b", sessionFile: "/s/b.jsonl" });
    const activated = controller.activate("b");
    await Promise.all([added, activated]);

    expect(store.saveProject).toHaveBeenCalledTimes(1);
    expect(store.saveProject.mock.calls[0][1]).toMatchObject({
      tabs: [{ sessionId: "a" }, { sessionId: "b", sessionFile: "/s/b.jsonl" }],
      activeSessionId: "b",
    });
  });

  const named = (controller) =>
    Object.fromEntries(controller.view().tabs.map((tab) => [tab.sessionId, tab.title]));

  // Dr. Lin 2026-12-02: entering a project reads the recorded set and nothing
  // else, so the record carries the last known title as a display cache. It is
  // never the rename authority.
  test("a restored tab shows the title stored with its record", async () => {
    const { controller, store } = setup({
      doc: {
        revision: 3,
        tabs: [
          { sessionId: "a", sessionFile: "/s/a.jsonl", title: "First session" },
          { sessionId: "b" },
        ],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    expect(named(controller)).toEqual({ a: "First session", b: "" });
    expect(store.saveProject).not.toHaveBeenCalled();
  });

  test("an unknown title never overwrites a name already shown", async () => {
    const { controller, store } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl", title: "First session" }],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    // The sidebar cache can hand back a row without a title for a live session;
    // "no title known" is not a rename to blank.
    controller.noteTitle("a", "");
    await controller.activate("a");
    expect(named(controller).a).toBe("First session");
    expect(store.saveProject).not.toHaveBeenCalled();
  });

  test("a session opened from history keeps the title it was picked with", async () => {
    const { controller, store } = setup();
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.openSession({
      sessionId: "a",
      sessionFile: "/s/a.jsonl",
      title: "Picked name",
    });
    expect(controller.view().tabs[0].title).toBe("Picked name");
    // The pick is the one source entry still has: it must reach the record, or
    // the next restore would show "Untitled session".
    expect(store.saveProject.mock.calls.at(-1)[1].tabs).toEqual([
      { sessionId: "a", sessionFile: "/s/a.jsonl", title: "Picked name" },
    ]);
  });

  test("a newly learned title is written to the record once", async () => {
    const { controller, store } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl" }],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    controller.noteTitle("a", "Learned name");
    await controller.noteTitle("a", "Learned name");
    expect(named(controller).a).toBe("Learned name");
    expect(store.saveProject).toHaveBeenCalledTimes(1);
    expect(store.saveProject.mock.calls[0][1].tabs).toEqual([
      { sessionId: "a", sessionFile: "/s/a.jsonl", title: "Learned name" },
    ]);
  });

  test("re-entering the same project keeps the name its record carries", async () => {
    const { controller } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl", title: "First session" }],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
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

// Dr. Lin 2026-12-02: the old entry reconcile asked the host to list the whole
// project history and to prove each file. Both are gone: entering costs one
// database read, and a broken record is discovered when the user opens it.
describe("entry verifies nothing (Dr. Lin 2026-12-02)", () => {
  test("no history listing and no existence proof are requested on entry", async () => {
    const seen = [];
    const stored = {
      revision: 0,
      tabs: [{ sessionId: "gone", sessionFile: "/gone/a.jsonl" }],
      activeSessionId: "gone",
    };
    const controller = createSessionTabController({
      store: {
        loadProject: async () => {
          seen.push("load");
          return { ...stored, tabs: [...stored.tabs] };
        },
        saveProject: async (_workspaceId, next) => ({ ok: true, revision: next.revision + 1 }),
        saveLastWorkspaceId: async () => ({ ok: true }),
      },
      activateSession: vi.fn(async () => {}),
      runtimeStateFor: () => null,
      runtimeTargetFor: () => null,
      stopRuntime: vi.fn(async () => {}),
      notify: vi.fn(),
      // Any reconcile-era dependency handed in must stay untouched.
      listSessions: vi.fn(async () => {
        seen.push("listSessions");
        return [];
      }),
      filesStatus: vi.fn(async () => {
        seen.push("filesStatus");
        return [];
      }),
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w", startActive: true });
    expect(seen).toEqual(["load"]);
    expect(controller.view().tabs.map((tab) => tab.sessionId)).toEqual(["gone"]);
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

  test("dropping the provisional duplicate keeps the label it carried", async () => {
    const { controller } = setup({
      doc: {
        revision: 0,
        tabs: [
          { sessionId: "provisional", sessionFile: "/s/a.jsonl", title: "Alpha" },
          { sessionId: "header-a" },
        ],
        activeSessionId: "provisional",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.rebindSession("provisional", {
      sessionId: "header-a",
      sessionFile: "/s/a.jsonl",
    });
    expect(controller.view().tabs).toEqual([
      { sessionId: "header-a", sessionFile: "/s/a.jsonl", title: "Alpha", unavailable: false },
    ]);
  });

  test("entry leaves a provisional id alone: only the adoption rebind rewrites it", async () => {
    const { controller, store } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "provisional", sessionFile: "/s/a.jsonl" }],
        activeSessionId: "provisional",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    expect(controller.view().tabs.map((tab) => tab.sessionId)).toEqual(["provisional"]);
    expect(store.saveProject).not.toHaveBeenCalled();
  });

  test("rebinding preserves the newer title already learned for the persistent id", async () => {
    const { controller, store } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "provisional", sessionFile: "/s/a.jsonl", title: "Earlier name" }],
        activeSessionId: "provisional",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.noteTitle("provisional", "Earlier name");
    controller.noteTitle("header-a", "Generated name");
    await controller.rebindSession("provisional", {
      sessionId: "header-a",
      sessionFile: "/s/a.jsonl",
    });
    expect(controller.view().tabs[0].title).toBe("Generated name");
    expect(store.saveProject.mock.calls.at(-1)[1].tabs[0].title).toBe("Generated name");
  });

  test("rebinding preserves a later title learned for the provisional id", async () => {
    const { controller } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "provisional", sessionFile: "/s/a.jsonl" }],
        activeSessionId: "provisional",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    controller.noteTitle("header-a", "Earlier name");
    await controller.noteTitle("provisional", "Later name");
    await controller.rebindSession("provisional", {
      sessionId: "header-a",
      sessionFile: "/s/a.jsonl",
    });
    expect(controller.view().tabs[0].title).toBe("Later name");
  });

  test("rebinding carries the cached title to the persistent id", async () => {
    const { controller } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "provisional", sessionFile: "/s/a.jsonl", title: "Alpha" }],
        activeSessionId: "provisional",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.rebindSession("provisional", {
      sessionId: "header-a",
      sessionFile: "/s/a.jsonl",
    });
    expect(controller.view().tabs).toEqual([
      { sessionId: "header-a", sessionFile: "/s/a.jsonl", title: "Alpha", unavailable: false },
    ]);
  });
});

describe("close reads authoritative occupancy (B7)", () => {
  function withOccupancy(
    occupancy,
    runtime = {},
    doc = { tabs: [{ sessionId: "a" }], activeSessionId: "a" },
  ) {
    const stored = { revision: 0, ...doc, tabs: [...doc.tabs] };
    const saved = [];
    const store = {
      loadProject: async () => ({ ...stored, tabs: [...stored.tabs] }),
      saveProject: async (_workspaceId, next) => {
        saved.push(next);
        return { ok: true, revision: next.revision + 1 };
      },
      saveLastWorkspaceId: async () => ({ ok: true }),
    };
    const deps = {
      store,
      activateSession: vi.fn(async () => {}),
      runtimeStateFor: (sessionId) => runtime[sessionId] ?? null,
      runtimeTargetFor: () => null,
      stopRuntime: vi.fn(async () => {}),
      listSessions: vi.fn(async () => []),
      notify: vi.fn(),
      occupancyFor: vi.fn(async () => occupancy),
    };
    return { controller: createSessionTabController(deps), deps, saved };
  }

  test("a proven-dormant session is removed without any stop", async () => {
    const { controller, deps } = withOccupancy({ present: false });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(controller.view().tabs).toHaveLength(0);
  });

  // Field bug: a tab whose restore failed has no runtime and is the active tab.
  // Closing it used to only re-point the active id, so the foreground stayed on
  // the failed session while the tab strip showed its neighbour.
  test("closing the active dormant tab activates its neighbour, not just the id", async () => {
    const { controller, deps, saved } = withOccupancy(
      { present: false },
      {},
      {
        tabs: [
          { sessionId: "a", sessionFile: "/s/a.jsonl" },
          { sessionId: "b", sessionFile: "/s/b.jsonl" },
        ],
        activeSessionId: "a",
      },
    );
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    // Make the active tab the unavailable one: its restore failed.
    deps.activateSession.mockRejectedValueOnce(new Error("session file not found"));
    await controller.activate("a");
    expect(controller.view().tabs[0].unavailable).toBe(true);
    deps.activateSession.mockClear();

    await controller.close("a");

    expect(controller.view().tabs.map((tab) => tab.sessionId)).toEqual(["b"]);
    expect(controller.view().activeSessionId).toBe("b");
    // The foreground must actually follow the neighbour the rules picked.
    expect(deps.activateSession).toHaveBeenCalledTimes(1);
    expect(deps.activateSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "b", sessionFile: "/s/b.jsonl" }),
    );
    // The record holds the deletion and the new active id.
    expect(saved.at(-1).tabs).toEqual([{ sessionId: "b", sessionFile: "/s/b.jsonl" }]);
    // One document, one write: the neighbour activation the close triggered must
    // not queue a second save of the same set.
    expect(saved).toHaveLength(1);
    expect(saved.at(-1).activeSessionId).toBe("b");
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

  test("a runtime that turns busy behind the occupancy probe is refused", async () => {
    const { controller, deps } = withOccupancy(
      { present: true, workspaceId: "w1", sessionId: "a", instanceId: "i-1" },
      { a: "working" },
    );
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    await controller.close("a");
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(controller.view().tabs).toHaveLength(1);
    expect(deps.notify).toHaveBeenCalledWith("tabs.notice.busyNotClosable", { tone: "warning" });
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

  test("a title learned after forget() never writes to the closed project", async () => {
    const { controller, store } = setup({
      doc: {
        revision: 0,
        tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl" }],
        activeSessionId: "a",
      },
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    controller.forget("ws-1");
    controller.noteTitle("a", "Late name");
    expect(store.saveProject).not.toHaveBeenCalled();
    expect(controller.view().tabs).toEqual([]);
  });
});

describe("an in-flight close cannot land on a document re-entered later", () => {
  function deferred() {
    let resolve;
    const promise = new Promise((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  }

  const twoTabs = {
    revision: 0,
    tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl" }, { sessionId: "b" }],
    activeSessionId: "a",
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  // Architect reproduction: close(a) waits on the occupancy probe, the project
  // row goes away (`forget`) and the user enters the same project again. The
  // stale answer used to remove `a` from the *new* document, save it and
  // activate the old neighbour.
  test("a dormant answer after forget()+re-entry leaves the new set untouched", async () => {
    const pending = deferred();
    const { controller, store, deps } = setup({
      doc: twoTabs,
      occupancyFor: vi.fn(() => pending.promise),
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    const closing = controller.close("a");
    await tick();
    expect(deps.occupancyFor).toHaveBeenCalledTimes(1);

    controller.forget("ws-1");
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    const fresh = controller.view();
    store.saveProject.mockClear();
    deps.activateSession.mockClear();

    pending.resolve({ present: false });

    await expect(closing).resolves.toEqual(fresh);
    expect(controller.view()).toEqual(fresh);
    expect(store.saveProject).not.toHaveBeenCalled();
    expect(deps.activateSession).not.toHaveBeenCalled();
  });

  test("a stop that lands after forget()+re-entry neither removes nor saves in the new set", async () => {
    const pending = deferred();
    const { controller, store, deps } = setup({
      doc: twoTabs,
      runtime: { a: "idle" },
      occupancyFor: async () => ({
        present: true,
        workspaceId: "ws-1",
        sessionId: "a",
        instanceId: "i-a",
      }),
    });
    deps.stopRuntime.mockImplementation(() => pending.promise);
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    const closing = controller.close("a");
    await tick();
    expect(deps.stopRuntime).toHaveBeenCalledTimes(1);

    controller.forget("ws-1");
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    const fresh = controller.view();
    store.saveProject.mockClear();
    deps.activateSession.mockClear();

    pending.resolve();

    await expect(closing).resolves.toEqual(fresh);
    expect(controller.view()).toEqual(fresh);
    expect(store.saveProject).not.toHaveBeenCalled();
    expect(deps.activateSession).not.toHaveBeenCalled();
  });

  test("an occupancy answer that lands after re-entry does not edit the new set", async () => {
    const pending = deferred();
    const { controller, store, deps } = setup({
      doc: twoTabs,
      runtime: { a: "working" },
      occupancyFor: () => pending.promise,
    });
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    const closing = controller.close("a");
    await tick();
    expect(deps.stopRuntime).not.toHaveBeenCalled();

    controller.forget("ws-1");
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    const fresh = controller.view();

    pending.resolve({
      present: true,
      workspaceId: "ws-1",
      sessionId: "a",
      instanceId: "i-a",
    });

    await expect(closing).resolves.toEqual(fresh);
    expect(deps.stopRuntime).not.toHaveBeenCalled();
    expect(controller.view()).toEqual(fresh);
    expect(store.saveProject).not.toHaveBeenCalled();
  });

  test("a legacy-path stop that lands after re-entry does not activate the old neighbour", async () => {
    const pending = deferred();
    const { controller, store, deps } = setup({ doc: twoTabs, runtime: { a: "idle" } });
    deps.stopRuntime.mockImplementation(() => pending.promise);
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    const closing = controller.close("a");
    await tick();
    expect(deps.stopRuntime).toHaveBeenCalledTimes(1);

    controller.forget("ws-1");
    await controller.enterWorkspace({ workspaceId: "ws-1", cwd: "/w" });
    const fresh = controller.view();
    deps.activateSession.mockClear();

    pending.resolve();

    await expect(closing).resolves.toEqual(fresh);
    expect(controller.view()).toEqual(fresh);
    expect(deps.activateSession).not.toHaveBeenCalled();
    expect(store.saveProject).not.toHaveBeenCalled();
  });
});
