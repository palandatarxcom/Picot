// ABOUTME: Verifies Git History gating, pagination, stale-response rejection, and diff descriptors.
// ABOUTME: Covers clipboard fallback and empty/detail rendering without framework dependencies.
import { describe, expect, it, vi } from "vitest";
import { layoutHistoryGraph } from "./git-history-graph.js";
import { GitHistoryPanel } from "./git-history-panel.js";
import { setMessages } from "./i18n.js";
import en from "./locales/en.json";
import es from "./locales/es.json";
import ja from "./locales/ja.json";
import zh from "./locales/zh.json";

setMessages({
  git: {
    history: "History",
    historyEmpty: "No history yet",
    historySelectHint: "Select a commit to view details",
    copyHash: "Copy hash",
    justNow: "Just now",
    messageTruncated: "Commit message truncated",
    filesTruncated: "Some changed files are omitted",
  },
  sidebar: { showMore: "Show more" },
});

function makePanel(onDiffRequest = vi.fn()) {
  const container = document.createElement("div");
  let logCount = 0;
  const client = {
    log: vi.fn(() => `log-${++logCount}`),
    logDetail: vi.fn(() => "detail-1"),
    commitDiff: vi.fn(() => "diff-1"),
  };
  const panel = new GitHistoryPanel({ container, client, onDiffRequest });
  document.body.append(container);
  return { container, client, panel, onDiffRequest };
}

describe("GitHistoryPanel", () => {
  it("gates refresh until active and requests only when available", () => {
    const { client, panel } = makePanel();
    panel.refresh();
    expect(client.log).not.toHaveBeenCalled();
    panel.setActive(true);
    panel.setUnavailable(true);
    panel.refresh();
    expect(client.log).not.toHaveBeenCalled();
  });
  it("renders empty state, paginates, and drops stale responses", () => {
    const { client, panel, container } = makePanel();
    panel.setActive(true);
    panel.refresh();
    expect(container.querySelectorAll(".git-history-section")).toHaveLength(2);
    expect(container.querySelector(".git-history-divider")).not.toBeNull();
    expect(container.querySelector(".git-history-divider").getAttribute("role")).toBe("separator");
    expect(container.dataset.detailExpanded).toBe("false");
    expect(container.querySelector(".git-history-list-section").style.overflow).toBe("");
    expect(client.log).toHaveBeenCalledWith(50, null);
    panel.applyLog({
      requestId: "stale",
      commits: [{ oid: "bad", parents: [] }],
      nextCursor: { headOid: "h".repeat(40), offset: 1 },
    });
    expect(container.querySelectorAll(".git-history-row")).toHaveLength(0);
    expect(container.querySelector(".project-sessions-toggle")).toBeNull();
    panel.applyLog({
      requestId: "log-1",
      commits: [
        {
          oid: "first",
          parents: ["second"],
          subject: "First",
          authorName: "Lin",
          authorTime: 1,
        },
      ],
      nextCursor: { headOid: "h".repeat(40), offset: 1 },
    });
    expect(container.querySelectorAll(".git-history-row")).toHaveLength(1);
    container.querySelector(".project-sessions-toggle").click();
    expect(client.log).toHaveBeenLastCalledWith(50, { headOid: "h".repeat(40), offset: 1 });
    panel.applyLog({
      requestId: "log-2",
      commits: [
        {
          oid: "second",
          parents: [],
          subject: "Second",
          authorName: "Lin",
          authorTime: 1,
        },
      ],
      nextCursor: null,
    });
    expect(container.querySelectorAll(".git-history-row")).toHaveLength(2);
    expect(container.querySelector(".project-sessions-toggle")).toBeNull();
  });
  it("lays out merge lanes and converging parents from real parent oids", () => {
    const layout = layoutHistoryGraph([
      { oid: "m", parents: ["a", "b"] },
      { oid: "a", parents: ["base"] },
      { oid: "b", parents: ["base"] },
      { oid: "base", parents: [] },
    ]);
    expect(layout.rows.map((row) => row.lane)).toEqual([0, 0, 1, 0]);
    expect(layout.rows[0].outgoing).toEqual([0, 1]);
    expect(layout.rows[1].outgoing).toEqual([0]);
    expect(layout.rows[2].outgoing).toEqual([0]);
    expect(layout.rows[3].incoming).toEqual([0]);
    expect(layout.lanes).toEqual([]);
  });
  it("never connects a missing parent to an unrelated commit", () => {
    const layout = layoutHistoryGraph([
      { oid: "a", parents: ["missing"] },
      { oid: "b", parents: [] },
    ]);
    expect(layout.rows[1].lane).toBe(1);
    expect(layout.rows[1].incoming).toEqual([]);
  });
  it("draws non-interactive graph lanes inside each commit button", () => {
    const { panel, container } = makePanel();
    panel.setActive(true);
    panel.refresh();
    panel.applyLog({
      requestId: "log-1",
      commits: [
        { oid: "m", parents: ["a", "b"], subject: "Merge", authorName: "Lin", authorTime: 1 },
        { oid: "a", parents: ["base"], subject: "A", authorName: "Lin", authorTime: 1 },
        { oid: "b", parents: ["base"], subject: "B", authorName: "Lin", authorTime: 1 },
        { oid: "base", parents: [], subject: "Base", authorName: "Lin", authorTime: 1 },
      ],
      nextCursor: null,
    });
    const rows = container.querySelectorAll(".git-history-row");
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      const viewport = row.querySelector(".git-history-graph-viewport");
      expect(viewport).not.toBeNull();
      expect(row.firstElementChild).toBe(viewport);
      const svg = row.querySelector("svg.git-history-graph");
      expect(svg).not.toBeNull();
      expect(svg.getAttribute("aria-hidden")).toBe("true");
      expect(svg.querySelector("[tabindex]")).toBeNull();
    }
    expect(container.querySelector(".git-history-graph-tail")).toBeNull();
    rows[1].click();
    expect(container.querySelectorAll(".git-history-row.selected")).toHaveLength(1);
    expect(container.querySelector(".git-history-oid-short")).toBeNull();
  });
  it("extends open lanes across pages and drops the tail after the final page", () => {
    const { client, panel, container } = makePanel();
    panel.setActive(true);
    panel.refresh();
    const cursor = { headOid: "h".repeat(40), offset: 2 };
    panel.applyLog({
      requestId: "log-1",
      commits: [
        { oid: "m", parents: ["a", "b"], subject: "Merge", authorName: "Lin", authorTime: 1 },
        { oid: "a", parents: ["base"], subject: "A", authorName: "Lin", authorTime: 1 },
      ],
      nextCursor: cursor,
    });
    const tail = container.querySelector(".git-history-graph-tail");
    expect(tail).not.toBeNull();
    expect(tail.querySelectorAll("line")).toHaveLength(2);
    expect(tail.parentElement?.className).toBe("git-history-graph-tail-viewport");
    panel.listSection.scrollTop = 40;
    container.querySelector(".project-sessions-toggle").click();
    expect(client.log).toHaveBeenLastCalledWith(50, cursor);
    panel.applyLog({
      requestId: "log-2",
      commits: [
        { oid: "b", parents: ["base"], subject: "B", authorName: "Lin", authorTime: 1 },
        { oid: "base", parents: [], subject: "Base", authorName: "Lin", authorTime: 1 },
      ],
      nextCursor: null,
    });
    expect(container.querySelectorAll(".git-history-row")).toHaveLength(4);
    expect(panel.listSection.scrollTop).toBe(40);
    expect(container.querySelector(".git-history-graph-tail")).toBeNull();
  });
  it("syncs graph horizontal scroll across rows and tail and keeps it across re-render", () => {
    const { panel, container } = makePanel();
    panel.setActive(true);
    panel.refresh();
    panel.applyLog({
      requestId: "log-1",
      commits: [
        { oid: "m", parents: ["a", "b"], subject: "Merge", authorName: "Lin", authorTime: 1 },
        { oid: "a", parents: ["base"], subject: "A", authorName: "Lin", authorTime: 1 },
      ],
      nextCursor: { headOid: "h".repeat(40), offset: 2 },
    });
    const viewports = () => [...container.querySelectorAll(".git-history-graph-viewport")];
    const tailViewport = container.querySelector(".git-history-graph-tail-viewport");
    expect(viewports()).toHaveLength(2);
    expect(tailViewport.querySelector(".git-history-graph-tail")).not.toBeNull();
    viewports()[0].scrollLeft = 80;
    viewports()[0].dispatchEvent(new Event("scroll"));
    expect(viewports().map((viewport) => viewport.scrollLeft)).toEqual([80, 80]);
    expect(tailViewport.scrollLeft).toBe(80);
    panel.selectCommit("m");
    expect(viewports().map((viewport) => viewport.scrollLeft)).toEqual([80, 80]);
    expect(container.querySelector("svg.git-history-graph").getAttribute("width")).toBe("24");
  });
  it("adds one visible horizontal scrollbar only when graph lanes overflow", () => {
    const { panel, container } = makePanel();
    panel.setActive(true);
    panel.refresh();
    panel.applyLog({
      requestId: "log-1",
      commits: [
        {
          oid: "m",
          parents: ["a", "b", "c", "d", "e", "f"],
          subject: "Wide",
          authorName: "Lin",
          authorTime: 1,
        },
      ],
      nextCursor: null,
    });
    const bar = container.querySelector(".git-history-graph-scrollbar");
    expect(bar).not.toBeNull();
    expect(container.querySelectorAll(".git-history-graph-scrollbar")).toHaveLength(1);
    expect(panel.list.firstElementChild).toBe(bar);
    expect(bar.querySelector(".git-history-graph-scrollbar-content").style.width).toBe("72px");
    const second = panel.refresh();
    panel.applyLog({
      requestId: second,
      commits: [
        {
          oid: "m",
          parents: ["a", "b", "c", "d", "e"],
          subject: "Narrow",
          authorName: "Lin",
          authorTime: 1,
        },
      ],
      nextCursor: null,
    });
    expect(container.querySelector(".git-history-graph-scrollbar")).toBeNull();
  });
  it("syncs the horizontal scrollbar with every row and tail and keeps it across re-render", () => {
    const { panel, container } = makePanel();
    panel.setActive(true);
    panel.refresh();
    panel.applyLog({
      requestId: "log-1",
      commits: [
        {
          oid: "m",
          parents: ["a", "b", "c", "d", "e", "f"],
          subject: "Wide",
          authorName: "Lin",
          authorTime: 1,
        },
      ],
      nextCursor: { headOid: "h".repeat(40), offset: 1 },
    });
    const bar = container.querySelector(".git-history-graph-scrollbar");
    const graphViewport = container.querySelector(".git-history-graph-viewport");
    const tailViewport = container.querySelector(".git-history-graph-tail-viewport");
    Object.defineProperty(bar, "scrollWidth", { configurable: true, value: 216 });
    Object.defineProperty(bar, "clientWidth", { configurable: true, value: 60 });
    bar.scrollLeft = 40;
    bar.dispatchEvent(new Event("scroll"));
    expect(graphViewport.scrollLeft).toBe(40);
    expect(tailViewport.scrollLeft).toBe(40);
    graphViewport.scrollLeft = 90;
    graphViewport.dispatchEvent(new Event("scroll"));
    expect(bar.scrollLeft).toBe(90);
    bar.scrollLeft = 72;
    bar.dispatchEvent(new Event("scroll"));
    panel.selectCommit("m");
    expect(container.querySelector(".git-history-graph-scrollbar").scrollLeft).toBe(72);
  });
  it("keeps log and detail channels independent and opens commit diff", () => {
    const onDiffRequest = vi.fn();
    const { client, panel, container } = makePanel(onDiffRequest);
    panel.setActive(true);
    panel.refresh();
    panel.selectCommit("abc");
    expect(container.dataset.detailExpanded).toBe("true");
    expect(panel.listSection.style.getPropertyValue("--history-flex")).toBe("0.5");
    expect(panel.detailSection.style.getPropertyValue("--history-flex")).toBe("0.5");
    panel.applyLogDetail({ requestId: "wrong", commit: { oid: "wrong" } });
    expect(panel._oid).toBeNull();
    panel.applyLogDetail({
      requestId: "detail-1",
      commit: {
        oid: "abc",
        fullMessage: "message",
        files: [{ status: "M", path: "a.txt", pathBytesBase64: "YS50eHQ=" }],
      },
    });
    expect(container.textContent).toContain("message");
    expect(container.querySelector(".git-history-oid-short").getAttribute("role")).toBe("button");
    container.querySelector(".git-history-file").click();
    expect(client.commitDiff).toHaveBeenCalledWith("abc", "YS50eHQ=");
    expect(onDiffRequest).toHaveBeenCalledWith(
      "diff-1",
      expect.objectContaining({
        type: "commit_diff",
        comparison: "commit",
        commitOid: "abc",
        displayPath: "a.txt",
      }),
    );
  });
  it("shows up to two tags as plain text before the subject and keeps all names available", () => {
    const { panel, container, client } = makePanel();
    panel.setActive(true);
    panel.refresh();
    panel.applyLog({
      requestId: "log-1",
      commits: [
        {
          oid: "tagged",
          parents: [],
          subject: "Tagged",
          authorName: "Lin",
          authorTime: 1,
          tags: ["v1.0", "<img src=x onerror=alert(1)>", "release/v1,2"],
        },
        {
          oid: "plain",
          parents: [],
          subject: "Plain",
          authorName: "Lin",
          authorTime: 1,
        },
      ],
      nextCursor: null,
    });
    const rows = container.querySelectorAll(".git-history-row");
    const tagged = rows[0];
    const tags = tagged.querySelector(".git-history-tags");
    expect(tagged.children[1]).toBe(tags);
    expect(tagged.querySelector(".git-history-subject").previousElementSibling).toBe(tags);
    const badges = tagged.querySelectorAll(".git-history-tag");
    expect([...badges].slice(0, 2).map((badge) => badge.textContent)).toEqual([
      "v1.0",
      "<img src=x onerror=alert(1)>",
    ]);
    expect(badges[0].title).toBe("v1.0");
    expect(badges[1].title).toBe("<img src=x onerror=alert(1)>");
    expect(badges[2].title).toBe("v1.0, <img src=x onerror=alert(1)>, release/v1,2");
    expect(badges[2].querySelector(".git-history-tag-more-extra").textContent).toBe("+1");
    expect(badges[2].querySelector(".git-history-tag-more-total").textContent).toBe("+3");
    expect(tagged.querySelector("img")).toBeNull();
    expect(rows[1].querySelector(".git-history-tags")).toBeNull();
    badges[0].click();
    expect(client.logDetail).toHaveBeenCalledWith("tagged");
    expect(container.querySelectorAll(".git-history-row.selected")).toHaveLength(1);
    expect(container.querySelectorAll(".git-history-row")[0].classList.contains("selected")).toBe(
      true,
    );
  });
  it("labels the overflow badge with extra count and total hidden count in narrow mode", () => {
    const { panel, container } = makePanel();
    panel.setActive(true);
    panel.refresh();
    panel.applyLog({
      requestId: "log-1",
      commits: [
        {
          oid: "five",
          parents: [],
          subject: "Five",
          authorName: "Lin",
          authorTime: 1,
          tags: ["v1", "v2", "v3", "v4", "v5"],
        },
        {
          oid: "two",
          parents: [],
          subject: "Two",
          authorName: "Lin",
          authorTime: 1,
          tags: ["v1", "v2"],
        },
      ],
      nextCursor: null,
    });
    const rows = container.querySelectorAll(".git-history-row");
    const more = rows[0].querySelector(".git-history-tag-more");
    expect(more.querySelector(".git-history-tag-more-extra").textContent).toBe("+3");
    expect(more.querySelector(".git-history-tag-more-total").textContent).toBe("+5");
    expect(more.title).toBe("v1, v2, v3, v4, v5");
    expect(rows[1].querySelector(".git-history-tag-more")).toBeNull();
    expect([...rows[1].querySelectorAll(".git-history-tag")].map((tag) => tag.textContent)).toEqual(
      ["v1", "v2"],
    );
  });
  it("updates tags when the current history page is refreshed", () => {
    const { panel, container } = makePanel();
    panel.setActive(true);
    panel.refresh();
    panel.applyLog({
      requestId: "log-1",
      commits: [
        { oid: "a", parents: [], subject: "A", authorName: "Lin", authorTime: 1, tags: ["old"] },
      ],
      nextCursor: null,
    });
    expect(container.querySelector(".git-history-tag")?.textContent).toBe("old");
    panel.refresh();
    panel.applyLog({
      requestId: "log-2",
      commits: [
        {
          oid: "a",
          parents: [],
          subject: "A",
          authorName: "Lin",
          authorTime: 1,
          tags: ["new", "v2"],
        },
      ],
      nextCursor: null,
    });
    expect(
      [...container.querySelectorAll(".git-history-tag")].map((tag) => tag.textContent),
    ).toEqual(["new", "v2"]);
  });
  it("marks backend-truncated messages visibly", () => {
    const { panel, container } = makePanel();
    panel._renderDetail({
      oid: "a".repeat(40),
      fullMessage: "partial…",
      messageTruncated: true,
      files: [],
    });
    expect(container.querySelector(".git-history-message-truncated")?.textContent).toBe(
      "Commit message truncated",
    );
  });
  it("marks truncated file lists visibly", () => {
    const { panel, container } = makePanel();
    panel._renderDetail({
      oid: "a".repeat(40),
      fullMessage: "message",
      filesTruncated: true,
      files: [],
    });
    expect(container.querySelector(".git-history-files-truncated")?.textContent).toBe(
      "Some changed files are omitted",
    );
  });
  it("formats older commits with week, month, and year tiers", () => {
    const { panel } = makePanel();
    const relativeTime = vi
      .spyOn(Intl, "RelativeTimeFormat")
      .mockImplementation(() => ({ format: (value, unit) => `${value} ${unit}` }));
    const now = Date.now();
    expect(panel._relativeTime((now - 8 * 24 * 60 * 60 * 1000) / 1000)).toBe("-1 week");
    expect(panel._relativeTime((now - 60 * 24 * 60 * 60 * 1000) / 1000)).toBe("-2 month");
    expect(panel._relativeTime((now - 400 * 24 * 60 * 60 * 1000) / 1000)).toBe("-1 year");
    relativeTime.mockRestore();
  });
  it("keeps fallback labels present in all supported locales", () => {
    for (const messages of [en, zh, ja, es]) {
      expect(messages.git.messageTruncated).toEqual(expect.any(String));
      expect(messages.git.filesTruncated).toEqual(expect.any(String));
      expect(messages.git.fallback.binary).toEqual(expect.any(String));
    }
  });
  it("copies full hash when clicking hash value", async () => {
    const { panel, container } = makePanel();
    panel._oid = "a".repeat(40);
    panel._renderDetail({ oid: panel._oid, fullMessage: "message", files: [] });
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    container.querySelector(".git-history-oid-short").click();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith("a".repeat(40));
  });
  it("copies full hash through legacy fallback", async () => {
    const { panel } = makePanel();
    panel._oid = "a".repeat(40);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    await panel.copyHash();
    expect(execCommand).toHaveBeenCalledWith("copy");
  });
});
