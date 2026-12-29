// ABOUTME: Verifies Git panel rendering, grouping, and safe text handling.
// ABOUTME: Covers the panel's explicit four-group projection without filesystem side effects.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitPanel } from "./git-panel.js";
import { setMessages } from "./i18n.js";
import zh from "./locales/zh.json";

// Seed a minimal en message tree so t() resolves git.* keys instead of
// returning the raw key, making assertions on rendered text meaningful.
setMessages({
  git: {
    panel: "Git",
    files: "Files",
    staged: "Staged",
    changes: "Changes",
    untracked: "Untracked",
    conflicted: "Conflicted",
    refresh: "Refresh",
    noStatus: "No Git status loaded",
    notGitRepo: "This workspace is not a Git repository",
    unavailable: "Git is not installed or available",
    stage: "Stage",
    unstage: "Unstage",
    discard: "Discard",
    aiCommitMessage: "Generate AI",
    commit: "Commit",
    cancel: "Cancel",
    committing: "Committing...",
    push: "Push",
    pushing: "Pushing...",
    pushFailed: "Push failed",
    pushDetachedHead: "Detached HEAD",
    pushNoRemote: "No remote",
    pushBusy: "Busy",
    pushSetUpstream: "Tracking {remote}/{branch}",
    pushWorkspaceTransition: "Switching workspace",
    pull: "Pull",
    pulling: "Pulling...",
    pullFailed: "Pull failed.",
    pullDetachedHead: "Cannot pull from a detached HEAD.",
    pullNoUpstream: "No upstream is configured for this branch.",
    pullUpstreamMissing: "The upstream branch was not found on the remote.",
    pullDirty: "Commit or discard local changes before pulling.",
    pullUntracked: "Move or remove untracked files before pulling.",
    pullInProgress: "Finish the in-progress Git operation before pulling.",
    pullNotFastForward: "Pull only fast-forwards; local files or diverged history blocked it.",
    pullRemoteFailed: "Check your connection and credentials in a terminal.",
    pullRepoChanged: "The repository changed during the pull. Nothing was merged.",
    pullUnconfirmed: "Pull result unconfirmed. Refresh to check the repository.",
    pullBusy: "Busy",
    pullWorkspaceTransition: "Switching workspace",
    pullUpdated: "Pulled changes.",
    pullUpToDate: "Already up to date.",
    commitMessageLabel: "Commit message",
    confirmationRequired: "Confirm whole-file commit?",
    discardConfirm: "Discard {count}?",
    truncated: "{count} more not shown",
    stats: "stats",
    summary: "summary",
    noUpstream: "none",
    aiFailed: "failed",
    hookChangedTree: "hook changed",
    commitInProgress: "in progress",
    outcomeUnknown: "unknown",
    copyHash: "Copy hash",
    fallback: { rename: "Renamed only", copy: "Copied only" },
    history: "History",
    historyEmpty: "No history yet",
    historySelectHint: "Select a commit to view details",
    justNow: "Just now",
    sidebar: { showMore: "Show more" },
    comparison: { changes: "Changes" },
  },
});

beforeEach(() => {
  document.body.replaceChildren();
  const panel = document.createElement("div");
  panel.id = "panel";
  document.body.append(panel);
});

describe("GitPanel", () => {
  it("gates History loading until History sub-tab is active", () => {
    const client = {
      command: vi.fn(() => "status-1"),
      log: vi.fn(() => "log-1"),
    };
    const panel = new GitPanel({ container: document.querySelector("#panel"), client });
    expect(client.log).not.toHaveBeenCalled();
    panel.subTabBar.querySelector('[data-subtab="history"]').click();
    expect(panel.historyPanel._active).toBe(true);
    expect(client.log).toHaveBeenCalledWith(50, null);
    panel.subTabBar.querySelector('[data-subtab="history"]').click();
    expect(client.log).toHaveBeenCalledTimes(1);
    panel.subTabBar.querySelector('[data-subtab="changes"]').click();
    expect(panel.historyPanel._active).toBe(false);
  });

  it("renders four groups and repository paths as text", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.setSnapshot({
      entries: [
        { entryKind: "ordinary", xy: "M.", displayPath: "<unsafe>.js" },
        { entryKind: "ordinary", xy: ".M", displayPath: "changed.js" },
        { entryKind: "untracked", displayPath: "new.js" },
        { entryKind: "unmerged", displayPath: "conflict.js" },
      ],
    });
    expect(panel.container.textContent).toContain("<unsafe>.js");
    expect(panel.container.querySelectorAll(".git-group")).toHaveLength(4);
    expect(panel.container.querySelector("script")).toBeNull();
  });

  it("requests a working-tree diff independently of the row comparison", () => {
    const client = { command: vi.fn(), diff: vi.fn(() => "diff-1") };
    const onDiffRequest = vi.fn();
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client,
      onDiffRequest,
    });
    const entry = {
      entryKind: "ordinary",
      xy: "MM",
      displayPath: "src/app.js",
      pathBytesBase64: "cGF0aA==",
    };
    panel.setSnapshot({ snapshotId: "snap-1", entries: [entry] });
    expect(panel.requestDiff(entry, "head")).toBe("diff-1");
    expect(client.diff).toHaveBeenCalledWith("snap-1", "staged", "cGF0aA==", "head");
    expect(onDiffRequest).toHaveBeenCalledWith(
      "diff-1",
      expect.objectContaining({ displayPath: "src/app.js", comparison: "head" }),
    );
  });

  it("shows the not-a-repository message instead of no-status when setNotGitRepo is set", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.setNotGitRepo(true);
    expect(panel.container.textContent).toContain("This workspace is not a Git repository");
    expect(panel.container.textContent).not.toContain("No Git status loaded");

    // A successful snapshot clears the not-git state and renders groups again.
    panel.setSnapshot({ entries: [{ entryKind: "ordinary", xy: ".M", displayPath: "app.js" }] });
    expect(panel.container.textContent).toContain("app.js");
    expect(panel.container.textContent).not.toContain("This workspace is not a Git repository");
  });

  it("renders a distinct unavailable state when Git cannot be spawned", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });

    panel.setGitUnavailable(true);

    expect(panel.container.textContent).toContain("Git is not installed or available");
    expect(panel.container.textContent).not.toContain("not a Git repository");
    expect(panel.gitUnavailable).toBe(true);
    expect(panel.notGitRepo).toBe(false);

    panel.setSnapshot({ entries: [] });
    expect(panel.gitUnavailable).toBe(false);
    expect(panel.container.textContent).not.toContain("Git is not installed or available");
  });

  it("does not leak prior snapshot entries after setGitUnavailable", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });

    panel.setSnapshot({
      entries: [{ entryKind: "ordinary", xy: ".M", displayPath: "stale.js" }],
    });
    expect(panel.container.textContent).toContain("stale.js");

    panel.setGitUnavailable(true);

    expect(panel.container.textContent).toContain("Git is not installed or available");
    expect(panel.container.textContent).not.toContain("stale.js");
    expect(panel.container.querySelectorAll(".git-entry")).toHaveLength(0);
  });

  it("only treats the most recent status probe failure as not-a-repository", () => {
    const command = vi.fn().mockReturnValue("git-7");
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command },
    });
    void panel.refresh();
    expect(panel.isStatusFailure("git-7")).toBe(true);
    // Stale / concurrent non-status failures must not match.
    expect(panel.isStatusFailure("git-6")).toBe(false);
    expect(panel.isStatusFailure(null)).toBe(false);
    expect(panel.isStatusFailure(undefined)).toBe(false);

    // A successful snapshot retires the pending probe.
    panel.setSnapshot({ entries: [] });
    expect(panel.isStatusFailure("git-7")).toBe(false);

    // setNotGitRepo also retires the pending probe (idempotent re-entry).
    panel.setNotGitRepo(true);
    expect(panel.isStatusFailure("git-7")).toBe(false);
  });

  it("renders commit controls but leaves status refresh to the shared sidebar header", () => {
    const command = vi.fn();
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command },
    });
    panel.setSnapshot({
      branch: "feature/panel",
      upstream: "origin/feature/panel",
      ahead: 2,
      behind: 1,
      counts: { staged: 1, changes: 2, untracked: 3 },
      changeStats: { additions: 5, deletions: 4 },
      entries: [],
    });

    const toolbar = panel.container.querySelector(".git-panel-toolbar");
    expect(toolbar?.querySelector(".git-panel-summary")?.textContent).toContain("summary");
    expect(toolbar?.querySelector(".git-panel-stats")).not.toBeNull();
    expect(toolbar?.querySelector(".git-panel-commit")).not.toBeNull();
    expect(toolbar?.querySelector(".git-panel-refresh")).toBeNull();
    expect(panel.container.querySelector(".git-panel-commit")).not.toBeNull();
    expect(panel.container.querySelector(".git-panel-stats")).not.toBeNull();
  });

  it("renders group headers as session-list style section headers with a disclosure chevron", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.setSnapshot({
      entries: [
        { entryKind: "ordinary", xy: ".M", displayPath: "src/app.js", pathBytesBase64: "YQ==" },
      ],
    });

    const header = panel.container.querySelector(".git-group-heading");
    expect(header.classList.contains("sidebar-section-header")).toBe(true);
    expect(header.getAttribute("role")).toBe("button");
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(header.querySelector(".section-chevron")).not.toBeNull();
    expect(header.querySelector("svg")).not.toBeNull();
    expect(header.querySelector(".sidebar-section-title")?.textContent).toBe("Staged");
    expect(header.querySelector(".sidebar-section-count")?.textContent).toBe("0");
  });

  it("renders directories and files as distinct tree rows", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.setSnapshot({
      entries: [
        { entryKind: "ordinary", xy: ".M", displayPath: "src/app.js", pathBytesBase64: "YQ==" },
      ],
    });

    expect(
      panel.container.querySelector(".git-directory-heading")?.classList.contains("git-tree-row"),
    ).toBe(true);
    expect(panel.container.querySelector(".git-entry")?.classList.contains("git-tree-row")).toBe(
      true,
    );
    // Directory rows render an expanded folder SVG (Material object glyph),
    // matching File Browser's shared icon vocabulary.
    const folderIcon = panel.container.querySelector(
      ".git-directory-heading .git-tree-folder-icon svg",
    );
    expect(folderIcon).not.toBeNull();
    expect(folderIcon.getAttribute("aria-hidden")).toBe("true");
    expect(panel.container.querySelector(".git-directory-heading.collapsed")).toBeNull();
  });

  it("shows a mixed index/worktree entry in both actionable groups", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.setSnapshot({
      entries: [
        {
          entryKind: "ordinary",
          xy: "MM",
          displayPath: "mixed.js",
          pathBytesBase64: "bWl4ZWQuanM=",
        },
      ],
    });
    expect(panel.container.querySelectorAll(".git-entry")).toHaveLength(2);
  });

  it("requests only the allowed write operation for each group", () => {
    const write = vi.fn();
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), write },
    });
    const staged = {
      entryKind: "ordinary",
      xy: "M.",
      displayPath: "staged.js",
      pathBytesBase64: "c3RhZ2VkLmpz",
    };
    const changed = {
      entryKind: "ordinary",
      xy: ".M",
      displayPath: "changed.js",
      pathBytesBase64: "Y2hhbmdlZC5qcw==",
    };
    panel.setSnapshot({ snapshotId: "snapshot", entries: [staged, changed] });
    expect(panel.write("stage", [staged])).toBeNull();
    panel.write("unstage", [staged]);
    panel.write("discard", [changed]);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("re-enables the submit button after a confirmation-required token arrives", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), commit: vi.fn() },
    });
    panel.aiSnapshot = { snapshotId: "ai-snap" };
    panel.commitMessage = "feat: x";
    panel.openCommitDialog();
    // Simulate the first commit attempt putting the dialog in-progress.
    panel.setCommitInProgress(true);
    expect(document.body.querySelector(".git-commit-submit").disabled).toBe(true);
    // The confirmation-required response must end in-progress and re-enable submit.
    panel.applyConfirmationToken("token-123");
    expect(panel.commitInProgress).toBe(false);
    expect(document.body.querySelector(".git-commit-submit").disabled).toBe(false);
    expect(panel.pendingConfirmationToken).toBe("token-123");
    panel.closeCommitDialog();
  });

  it("keeps the dialog open with the error when commit result is failed", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), commit: vi.fn() },
    });
    panel.aiSnapshot = { snapshotId: "ai-snap" };
    panel.commitMessage = "my message";
    panel.openCommitDialog();
    panel.setCommitInProgress(true);
    // Simulate a hook-rejection failure.
    panel.applyCommitResult({ status: "failed", error: "hook says no" });
    expect(panel.commitInProgress).toBe(false);
    // The user's message must be preserved for retry.
    expect(panel.commitMessage).toBe("my message");
    // The dialog must still be open with the error shown.
    expect(document.body.querySelector(".git-commit-dialog")).not.toBeNull();
    expect(document.body.querySelector(".git-commit-error").textContent).toContain("hook says no");
    panel.closeCommitDialog();
  });

  it("stages a partial-stage file from the changes group with group=changes", () => {
    const write = vi.fn();
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), write },
    });
    const partial = {
      entryKind: "ordinary",
      xy: "MM",
      displayPath: "partial.js",
      pathBytesBase64: "cGFydGlhbC5qcw==",
    };
    panel.setSnapshot({ snapshotId: "snapshot", entries: [partial] });
    // Staging from the Changes group must send only group="changes", not also
    // "staged" (which would make the allowedGroups check reject it).
    panel.write("stage", [partial], "changes");
    expect(write).toHaveBeenCalledTimes(1);
    const sent = write.mock.calls[0][2];
    expect(sent).toHaveLength(1);
    expect(sent[0].group).toBe("changes");
  });

  it("passes the clicked entry alongside a correlated diff request", () => {
    const openDiff = vi.fn();
    const onDiffRequest = vi.fn();
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      openDiff,
      onDiffRequest,
      client: { diff: vi.fn(() => "git-diff-1") },
    });
    const entry = {
      entryKind: "untracked",
      displayPath: "new.js",
      pathBytesBase64: "bmV3Lmpz",
    };
    panel.setSnapshot({ snapshotId: "snapshot", entries: [entry] });
    [...panel.container.querySelectorAll(".git-entry")][0].click();
    expect(onDiffRequest).toHaveBeenCalledWith("git-diff-1", {
      ...entry,
      comparison: "untracked",
    });
    expect(openDiff).not.toHaveBeenCalled();
  });

  it("prefills the commit dialog when AI succeeds", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), commit: vi.fn() },
    });
    panel.applyAiResult({ snapshotId: "ai-snap" }, "feat: add thing");
    expect(document.body.querySelector(".git-commit-dialog")).not.toBeNull();
    expect(document.body.querySelector(".git-commit-textarea").value).toBe("feat: add thing");
    panel.closeCommitDialog();
  });

  it("opens the commit dialog with an error and empty message when AI fails", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), commit: vi.fn() },
    });
    panel.aiSnapshot = { snapshotId: "ai-snap" };
    panel.applyAiFailure("timeout");
    expect(document.body.querySelector(".git-commit-error").textContent).toBe("timeout");
    expect(document.body.querySelector(".git-commit-textarea").value).toBe("");
    panel.closeCommitDialog();
  });

  it("falls back to the status snapshot when AI fails before any AI snapshot exists", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), commit: vi.fn() },
    });
    panel.setSnapshot({ snapshotId: "status-snap", entries: [] });
    expect(panel.aiSnapshot).toBeNull();
    panel.applyAiFailure("timeout");
    expect(document.body.querySelector(".git-commit-dialog")).not.toBeNull();
    expect(panel.aiSnapshot.snapshotId).toBe("status-snap");
    panel.closeCommitDialog();
  });

  it("renders nested directory tree and truncation notice", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.setSnapshot({
      snapshotId: "snap",
      totalEntryCount: 1500,
      returnedEntryCount: 1200,
      entries: [
        {
          entryKind: "ordinary",
          xy: ".M",
          displayPath: "src/a.js",
          pathBytesBase64: "c3JjL2EuanM=",
        },
        {
          entryKind: "ordinary",
          xy: ".M",
          displayPath: "src/b.js",
          pathBytesBase64: "c3JjL2IuanM=",
        },
      ],
    });
    expect(panel.container.querySelectorAll(".git-directory-heading")).toHaveLength(1);
    expect(panel.container.querySelectorAll(".git-entry")).toHaveLength(2);
    const notice = panel.container.querySelector(".git-truncation-notice");
    expect(notice).not.toBeNull();
    // With locales seeded, the notice must show the hidden count.
    expect(notice.textContent).toContain("300");
  });

  it("accumulates shift-selection and batch-stages only selected", () => {
    const write = vi.fn();
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), write },
    });
    const e1 = {
      entryKind: "ordinary",
      xy: ".M",
      displayPath: "a.js",
      pathBytesBase64: "YWE=",
    };
    const e2 = {
      entryKind: "ordinary",
      xy: ".M",
      displayPath: "b.js",
      pathBytesBase64: "YmI=",
    };
    panel.setSnapshot({ snapshotId: "snap", entries: [e1, e2] });
    const rows = panel.container.querySelectorAll(".git-entry");
    const shiftClick = new MouseEvent("click", { bubbles: true, shiftKey: true });
    rows[0].dispatchEvent(shiftClick);
    rows[1].dispatchEvent(shiftClick);
    const stageBtn = [...panel.container.querySelectorAll(".git-group-actions button")].find((b) =>
      b.textContent.toLowerCase().includes("stage"),
    );
    stageBtn.click();
    expect(write).toHaveBeenCalledTimes(1);
    const batch = write.mock.calls[0][2];
    expect(batch).toHaveLength(2);
  });

  it("tracks pendingAiRequestId so requestAiCommitMessage records it", () => {
    const aiCommitMessage = vi.fn(() => "ai-req-1");
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), aiCommitMessage },
    });
    panel.setSnapshot({ snapshotId: "snap", entries: [], counts: { staged: 1, conflicted: 0 } });
    const returned = panel.requestAiCommitMessage();
    expect(returned).toBe("ai-req-1");
    expect(panel.pendingAiRequestId).toBe("ai-req-1");
  });

  it("clears pendingAiRequestId on applyAiResult so a stale later response cannot match", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.pendingAiRequestId = "ai-req-1";
    panel.applyAiResult({ snapshotId: "ai-snap" }, "msg");
    expect(panel.pendingAiRequestId).toBeNull();
    panel.closeCommitDialog();
  });

  it("clears pendingAiRequestId on applyAiFailure so a stale later failure cannot match", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.pendingAiRequestId = "ai-req-1";
    panel.applyAiFailure("err");
    expect(panel.pendingAiRequestId).toBeNull();
    panel.closeCommitDialog();
  });

  it("pushes with a pending requestId and renders the in-flight label", () => {
    const push = vi.fn(() => "push-req-1");
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), push },
    });
    panel.setSnapshot({
      snapshotId: "snap",
      branch: "main",
      entries: [],
      counts: { staged: 0, conflicted: 0 },
    });
    expect(panel.push()).toBe("push-req-1");
    expect(push).toHaveBeenCalledTimes(1);
    expect(panel.pendingPushRequestId).toBe("push-req-1");
    expect(panel.container.querySelector(".git-panel-push").disabled).toBe(true);
    expect(panel.container.querySelector(".git-panel-push").textContent).toBe("Pushing...");
  });

  it("maps a failed push back to localized copy and clears the in-flight state", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), push: vi.fn(() => "push-req-2") },
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    panel.push();
    panel.applyPushResult({ status: "failed", error: "push_no_remote" });
    expect(panel.pushInProgress).toBe(false);
    expect(panel.pendingPushRequestId).toBeNull();
    const error = panel.container.querySelector(".git-panel-push-error");
    expect(error.textContent).toBe("No remote");
    expect(error.getAttribute("role")).toBe("alert");
  });

  it("passes git's own stderr through when the failure has no stable code", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    panel.applyPushResult({ status: "failed", error: "! [rejected] main -> main" });
    expect(panel.container.querySelector(".git-panel-push-error").textContent).toBe(
      "! [rejected] main -> main",
    );
  });

  it("renders the success transcript and its upstream note without an error", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), push: vi.fn(() => "push-req-4") },
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    panel.push();
    // The host reports success as the outcome payload, not as a status field.
    panel.applyPushResult({
      status: "succeeded",
      remote: "origin",
      branch: "main",
      setUpstream: true,
      output: "To github.com:x/y.git\n   abc1234..def5678  main -> main",
    });
    expect(panel.pushInProgress).toBe(false);
    expect(panel.container.querySelector(".git-panel-push-error")).toBeNull();
    const result = panel.container.querySelector(".git-panel-push-result");
    expect(result.textContent).toContain("To github.com:x/y.git");
    expect(result.textContent).toContain("Tracking origin/main");
  });

  it("maps the workspace-transition code instead of showing it raw", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    panel.applyPushResult({ status: "failed", error: "workspace_transition" });
    expect(panel.container.querySelector(".git-panel-push-error").textContent).toBe(
      "Switching workspace",
    );
  });

  it("drops the previous push result when a new push starts", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), push: vi.fn(() => "push-req-5") },
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    panel.applyPushResult({ status: "succeeded", output: "To github.com:x/y.git" });
    expect(panel.pushResult).toContain("To github.com:x/y.git");
    panel.push();
    expect(panel.pushResult).toBeNull();
  });

  it("clears a previous push error when a new push starts", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), push: vi.fn(() => "push-req-3") },
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    panel.applyPushResult({ status: "failed", error: "busy" });
    expect(panel.pushError).toBe("Busy");
    panel.push();
    expect(panel.pushError).toBeNull();
  });

  it("disables the push control on a detached HEAD", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.setSnapshot({ snapshotId: "snap", branch: null, entries: [], counts: {} });
    expect(panel.container.querySelector(".git-panel-push").disabled).toBe(true);
  });

  it("clears pendingCommitRequestId when applyCommitResult succeeds", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.aiSnapshot = { snapshotId: "ai-snap" };
    panel.commitInProgress = true;
    panel.pendingCommitRequestId = "commit-B";
    panel.applyCommitResult({ status: "succeeded", requestId: "commit-B" });
    expect(panel.commitInProgress).toBe(false);
    expect(panel.aiSnapshot).toBeNull();
    expect(panel.pendingCommitRequestId).toBeNull();
  });

  it("clears pendingCommitRequestId when applyCommitResult fails", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
    });
    panel.aiSnapshot = { snapshotId: "ai-snap" };
    panel.commitMessage = "my msg";
    panel.pendingCommitRequestId = "commit-B";
    panel.applyCommitResult({ status: "failed", requestId: "commit-B", error: "hook" });
    expect(panel.pendingCommitRequestId).toBeNull();
    expect(panel.aiError).toContain("hook");
    panel.closeCommitDialog();
  });

  it("orders the toolbar actions and uses the short Chinese AI label", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
      showPull: () => true,
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    const buttons = panel.container.querySelectorAll(".git-panel-toolbar-actions button");
    expect(Array.from(buttons, (button) => button.className)).toEqual([
      "git-panel-commit",
      "git-panel-pull",
      "git-panel-push",
    ]);
    expect(zh.git.aiCommitMessage).toBe("AI提交");
  });

  it("renders Pull beside Push only when the host allows it", () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
      showPull: () => true,
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    expect(panel.container.querySelector(".git-panel-pull")).not.toBeNull();

    const hidden = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn() },
      showPull: () => false,
    });
    hidden.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    expect(hidden.container.querySelector(".git-panel-pull")).toBeNull();
  });

  it("starts one pull at a time and renders the in-flight label", async () => {
    let resolvePull;
    const pull = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePull = resolve;
        }),
    );
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: { command: vi.fn(), pull, generation: 4 },
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    const pending = panel.pull();
    expect(pull).toHaveBeenCalledTimes(1);
    expect(panel.pullInProgress).toBe(true);
    const button = panel.container.querySelector(".git-panel-pull");
    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe("Pulling...");
    void panel.pull();
    expect(pull).toHaveBeenCalledTimes(1);
    resolvePull({ ok: true, outcome: { updated: true } });
    await pending;
    expect(panel.pullInProgress).toBe(false);
    expect(panel.container.querySelector(".git-panel-pull-result").textContent).toBe(
      "Pulled changes.",
    );
  });

  it("maps pull rejection codes and timeout to localized copy", async () => {
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: {
        command: vi.fn(),
        pull: vi.fn().mockResolvedValue({ ok: false, error: "pull_dirty" }),
        generation: 4,
      },
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    await panel.pull();
    expect(panel.container.querySelector(".git-panel-pull-error").textContent).toBe(
      "Commit or discard local changes before pulling.",
    );

    const timedOut = new GitPanel({
      container: document.querySelector("#panel"),
      client: {
        command: vi.fn(),
        pull: vi.fn().mockRejectedValue(new Error("timeout")),
        generation: 4,
      },
    });
    timedOut.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    await timedOut.pull();
    expect(timedOut.container.querySelector(".git-panel-pull-error").textContent).toBe(
      "Pull result unconfirmed. Refresh to check the repository.",
    );
  });

  it("drops a late pull result after the workspace changed", async () => {
    let resolvePull;
    const pull = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePull = resolve;
        }),
    );
    const onPullSettled = vi.fn();
    const client = { command: vi.fn(), pull, generation: 4 };
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client,
      onPullSettled,
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    const pending = panel.pull();
    panel.resetPull();
    client.generation = 5;
    resolvePull({ ok: false, error: "pull_dirty" });
    await pending;
    expect(panel.pullInProgress).toBe(false);
    expect(onPullSettled).not.toHaveBeenCalled();
    expect(panel.container.querySelector(".git-panel-pull-error")).toBeNull();
  });

  it("refreshes through onPullSettled when the pull belongs to the current generation", async () => {
    const onPullSettled = vi.fn();
    const panel = new GitPanel({
      container: document.querySelector("#panel"),
      client: {
        command: vi.fn(),
        pull: vi.fn().mockResolvedValue({ ok: true, outcome: { updated: false } }),
        generation: 7,
      },
      onPullSettled,
    });
    panel.setSnapshot({ snapshotId: "snap", branch: "main", entries: [], counts: {} });
    await panel.pull();
    expect(onPullSettled).toHaveBeenCalledWith({ ok: true, generation: 7 });
    expect(panel.container.querySelector(".git-panel-pull-result").textContent).toBe(
      "Already up to date.",
    );
  });
});
