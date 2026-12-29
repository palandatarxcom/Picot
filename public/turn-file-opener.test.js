// ABOUTME: Tests turn-file diff opening, status correlation and preview fallback.
// ABOUTME: Covers path matching, request timeouts, stale statuses and missing entries.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTurnFileOpener, findWorkingTreeDiffEntry } from "./turn-file-opener.js";

const root = "/work/project";

function entry(path, overrides = {}) {
  return {
    displayPath: path,
    pathBytesBase64: "cGF0aA==",
    entryKind: "ordinary",
    xy: ".M",
    ...overrides,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("findWorkingTreeDiffEntry", () => {
  it("matches workspace-relative and absolute written paths", () => {
    const snapshot = { entries: [entry("src/app.js")] };
    expect(findWorkingTreeDiffEntry(snapshot, "src/app.js", root)).toBe(snapshot.entries[0]);
    expect(findWorkingTreeDiffEntry(snapshot, "/work/project/src/app.js", root)).toBe(
      snapshot.entries[0],
    );
    expect(findWorkingTreeDiffEntry(snapshot, "/other/src/app.js", root)).toBeNull();
  });

  it("does not diff conflicts", () => {
    expect(
      findWorkingTreeDiffEntry(
        { entries: [entry("a.js", { entryKind: "unmerged" })] },
        "a.js",
        root,
      ),
    ).toBeNull();
  });
});

describe("createTurnFileOpener", () => {
  function setup() {
    const gitPanel = {
      refresh: vi.fn(() => "git-1"),
      requestDiff: vi.fn((_entry, mode) => (mode ? "diff-1" : "diff-untracked")),
    };
    const openFile = vi.fn(async () => {});
    const opener = createTurnFileOpener({
      getWorkspacePath: () => root,
      gitPanel,
      openFile,
    });
    return { opener, gitPanel, openFile };
  }

  it("requests a working-tree diff for the matching file", async () => {
    const { opener, gitPanel, openFile } = setup();
    const opening = opener.open("src/app.js");
    expect(gitPanel.refresh).toHaveBeenCalledTimes(1);
    expect(
      opener.handleStatus({ requestId: "git-1", snapshot: { entries: [entry("src/app.js")] } }),
    ).toBe(true);
    opener.handleDiff({ requestId: "diff-1" });
    await expect(opening).resolves.toBe("diff");
    expect(gitPanel.requestDiff).toHaveBeenCalledWith(
      expect.objectContaining({ displayPath: "src/app.js" }),
      "head",
    );
    expect(openFile).not.toHaveBeenCalled();
  });

  it("keeps untracked files on their existing added-file diff", async () => {
    const { opener, gitPanel } = setup();
    const opening = opener.open("new.js");
    opener.handleStatus({
      requestId: "git-1",
      snapshot: { entries: [entry("new.js", { entryKind: "untracked", xy: "??" })] },
    });
    opener.handleDiff({ requestId: "diff-untracked" });
    await expect(opening).resolves.toBe("diff");
    expect(gitPanel.requestDiff).toHaveBeenCalledWith(expect.anything(), null);
  });

  it("falls back to preview for missing files, failures, and timeouts", async () => {
    for (const scenario of ["missing", "failure", "timeout"]) {
      const { opener, openFile } = setup();
      const opening = opener.open("gone.js");
      if (scenario === "missing") {
        opener.handleStatus({ requestId: "git-1", snapshot: { entries: [] } });
      } else if (scenario === "failure") {
        opener.handleFailure({ requestId: "git-1" });
      } else {
        await vi.advanceTimersByTimeAsync(4001);
      }
      await expect(opening).resolves.toBe("preview");
      expect(openFile).toHaveBeenCalledWith("gone.js");
    }
  });

  it("falls back to preview when a diff request fails", async () => {
    const { opener, openFile, gitPanel } = setup();
    const opening = opener.open("src/app.js");
    opener.handleStatus({ requestId: "git-1", snapshot: { entries: [entry("src/app.js")] } });
    expect(gitPanel.requestDiff).toHaveBeenCalledTimes(1);
    opener.handleFailure({ requestId: "diff-1" });
    await expect(opening).resolves.toBe("preview");
    expect(openFile).toHaveBeenCalledWith("src/app.js");
  });

  it("ignores statuses for other requests", async () => {
    const { opener, gitPanel } = setup();
    const opening = opener.open("a.js");
    expect(
      opener.handleStatus({ requestId: "other", snapshot: { entries: [entry("a.js")] } }),
    ).toBe(false);
    opener.handleStatus({ requestId: "git-1", snapshot: { entries: [entry("a.js")] } });
    opener.handleDiff({ requestId: "diff-1" });
    await opening;
    expect(gitPanel.requestDiff).toHaveBeenCalledTimes(1);
  });
});
