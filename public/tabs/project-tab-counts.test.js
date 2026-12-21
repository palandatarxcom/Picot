// ABOUTME: Projected tab counts: registry ids reach the sidebar rows that show
// ABOUTME: them, and an older read never overwrites a newer answer.
import { beforeEach, expect, test, vi } from "vitest";
import { createProjectTabCountsPublisher, readStoredProjectDocs } from "./project-tab-counts.js";
import { createSessionTabStore } from "./session-tab-store.js";

function fakeSidebar(projects = [{ workspaceId: "ws:w1", registryId: "w1" }]) {
  return {
    projects,
    published: [],
    setTabsProjectMeta({ counts }) {
      this.published.push(Object.fromEntries(counts));
    },
  };
}

const doc = (count) => ({
  tabs: Array.from({ length: count }, (_, index) => ({ sessionId: `${index}` })),
});

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

test("the stored registry ids become the row ids the sidebar draws", async () => {
  const sidebar = fakeSidebar();
  const publish = createProjectTabCountsPublisher({
    list: async (prefix) => {
      expect(prefix).toBe("ui.sessionTabs.project.");
      return { "ui.sessionTabs.project.w1": doc(3) };
    },
    sidebar,
  });

  await expect(publish()).resolves.toBe(true);
  expect(sidebar.published.at(-1)).toEqual({ "ws:w1": 3 });
});

test("a failed read publishes nothing at all", async () => {
  const sidebar = fakeSidebar();
  const publish = createProjectTabCountsPublisher({
    list: async () => {
      throw new Error("preference list unavailable");
    },
    sidebar,
  });

  await expect(publish()).resolves.toBe(false);
  // Zero would claim every project has no tab.
  expect(sidebar.published).toHaveLength(0);
});

// Dr. Lin field report 2026-11-30: another project's count fell to a stale
// number. Two reads can be in flight; the one that was issued FIRST must not
// land on top of the newer answer.
test("an older read that answers late never overwrites the newer count", async () => {
  const sidebar = fakeSidebar();
  const answers = [];
  const publish = createProjectTabCountsPublisher({
    list: (prefix) => {
      const count = answers.length + 1;
      return new Promise((resolve) => answers.push(() => resolve({ [`${prefix}w1`]: doc(count) })));
    },
    sidebar,
  });

  const first = publish();
  const second = publish();
  // The newer read answers first, then the older one.
  answers[1]();
  await second;
  answers[0]();
  await first;

  expect(sidebar.published.map((counts) => counts["ws:w1"])).toEqual([2]);
});

test("the shell's own project reports its live tab set, not the stored one", async () => {
  const sidebar = fakeSidebar();
  const publish = createProjectTabCountsPublisher({
    list: async () => ({ "ui.sessionTabs.project.w1": doc(1) }),
    sidebar,
    liveTabCount: () => ({ workspaceId: "w1", count: 4 }),
  });

  await publish();
  expect(sidebar.published.at(-1)).toEqual({ "ws:w1": 4 });
});
test("a shell without a preference listing still reports its own project", async () => {
  // The sidebar might not have loaded rows yet: the display id is derived from
  // the registry id, so the count still matches the row that renders later.
  const sidebar = fakeSidebar([]);
  const publish = createProjectTabCountsPublisher({
    sidebar,
    liveTabCount: () => ({ workspaceId: "w1", count: 2 }),
  });

  await expect(publish()).resolves.toBe(true);
  expect(sidebar.published.at(-1)).toEqual({ "ws:w1": 2 });
});

test("the accepted read also publishes each project's open set for classic rows", async () => {
  const sidebar = fakeSidebar();
  const publish = createProjectTabCountsPublisher({
    list: async () => ({
      "ui.sessionTabs.project.w1": {
        revision: 3,
        tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl", title: "A" }],
        activeSessionId: "a",
      },
    }),
    sidebar,
  });
  let meta = null;
  sidebar.setTabsProjectMeta = ({ counts, openSets }) => {
    meta = { counts: Object.fromEntries(counts), openSets: Object.fromEntries(openSets) };
  };
  await publish();
  expect(meta.counts).toEqual({ "ws:w1": 1 });
  expect(meta.openSets["ws:w1"]).toEqual({
    tabs: [{ sessionId: "a", sessionFile: "/s/a.jsonl", title: "A" }],
    activeSessionId: "a",
  });
});

test("the shell's own controller view overrides the stored open set for the foreground project", async () => {
  const sidebar = fakeSidebar();
  const publish = createProjectTabCountsPublisher({
    list: async () => ({
      "ui.sessionTabs.project.w1": {
        revision: 1,
        tabs: [{ sessionId: "stale" }],
        activeSessionId: "stale",
      },
    }),
    sidebar,
    liveTabCount: () => ({
      workspaceId: "w1",
      count: 2,
      tabs: [{ sessionId: "a" }, { sessionId: "b" }],
      activeSessionId: "b",
    }),
  });
  let meta = null;
  sidebar.setTabsProjectMeta = ({ counts, openSets }) => {
    meta = { counts: Object.fromEntries(counts), openSets: Object.fromEntries(openSets) };
  };
  await publish();
  expect(meta.counts).toEqual({ "ws:w1": 2 });
  expect(meta.openSets["ws:w1"]).toEqual({
    tabs: [{ sessionId: "a" }, { sessionId: "b" }],
    activeSessionId: "b",
  });
});

test("without a preference listing a shell reads its local store documents instead", async () => {
  const sidebar = fakeSidebar([{ workspaceId: "ws:w1", registryId: "w1" }]);
  const readProjects = vi.fn(async () => ({
    "ui.sessionTabs.project.w1": { tabs: [{ sessionId: "a" }] },
  }));
  const publish = createProjectTabCountsPublisher({ sidebar, readProjects });
  await expect(publish()).resolves.toBe(true);
  expect(readProjects).toHaveBeenCalledTimes(1);
  expect(sidebar.published.at(-1)).toEqual({ "ws:w1": 1 });
});

test("a failed local-store read publishes nothing and keeps good counts", async () => {
  const sidebar = fakeSidebar();
  let fail = false;
  const publish = createProjectTabCountsPublisher({
    sidebar,
    readProjects: async () => {
      if (fail) throw new Error("storage broken");
      return { "ui.sessionTabs.project.w1": doc(2) };
    },
  });
  await publish();
  expect(sidebar.published).toHaveLength(1);
  fail = true;
  await expect(publish()).resolves.toBe(false);
  expect(sidebar.published).toHaveLength(1);
});

test("a real store read failure propagates instead of publishing zeros over good counts", async () => {
  const sidebar = fakeSidebar([{ workspaceId: "ws:w1", registryId: "w1" }]);
  const store = createSessionTabStore({
    backend: {
      get: async () => {
        throw new Error("storage read failed");
      },
    },
  });
  await expect(readStoredProjectDocs({ store, projects: sidebar.projects })).rejects.toThrow(
    "storage read failed",
  );
  let fail = false;
  const publish = createProjectTabCountsPublisher({
    sidebar,
    readProjects: async () => {
      if (fail) return readStoredProjectDocs({ store, projects: sidebar.projects });
      return { "ui.sessionTabs.project.w1": doc(3) };
    },
  });
  await publish();
  expect(sidebar.published.at(-1)).toEqual({ "ws:w1": 3 });
  fail = true;
  await expect(publish()).resolves.toBe(false);
  expect(sidebar.published).toHaveLength(1);
});

test("readStoredProjectDocs reads each known project through the store's strict read", async () => {
  const docs = new Map([
    [
      "ui.sessionTabs.project.w1",
      { revision: 2, tabs: [{ sessionId: "a" }], activeSessionId: "a" },
    ],
  ]);
  const store = createSessionTabStore({
    backend: { get: async (key) => docs.get(key) ?? null },
  });
  const result = await readStoredProjectDocs({
    store,
    projects: [
      { workspaceId: "ws:w1", registryId: "w1" },
      { workspaceId: "ws:w2", registryId: "w2" },
    ],
  });
  expect(result["ui.sessionTabs.project.w1"]).toEqual({
    revision: 2,
    tabs: [{ sessionId: "a" }],
    activeSessionId: "a",
  });
  expect(result["ui.sessionTabs.project.w2"]).toEqual({
    revision: 0,
    tabs: [],
    activeSessionId: null,
  });
});
