// ABOUTME: Projected tab counts: registry ids reach the sidebar rows that show
// ABOUTME: them, and an older read never overwrites a newer answer.
import { beforeEach, expect, test, vi } from "vitest";
import { createProjectTabCountsPublisher } from "./project-tab-counts.js";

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
