// @vitest-environment jsdom

// ABOUTME: Covers the Settings session manager page: grouping, filters, protection,
// ABOUTME: rename and the archive preview/execute round trip against a mocked host.

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const messages = JSON.parse(readFileSync("public/locales/en.json", "utf8"));

const lookup = (key) =>
  key.split(".").reduce((node, part) => (node == null ? undefined : node[part]), messages);

vi.mock("../i18n.js", () => ({
  t: (key, params = {}) => {
    const value = lookup(key);
    if (typeof value !== "string") return key;
    return value.replace(/\{(\w+)\}/g, (_, name) =>
      params[name] === undefined ? `{${name}}` : String(params[name]),
    );
  },
}));

const { setupSessionManagementPage } = await import("./session-management-page.js");

const DAY = 86_400_000;
const now = Date.now();

const session = (overrides) => ({
  path: `/store/--proj--/${overrides.name}.jsonl`,
  name: overrides.name,
  kind: "main",
  parentPath: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastActivityMs: now - 3 * DAY,
  firstMessagePreview: "first message",
  ...overrides,
});

const mainSession = session({ name: "main" });
const childSession = session({
  name: "child",
  kind: "child",
  path: "/store/--proj--/main/run-1/run-0/session.jsonl",
  parentPath: "/store/--proj--/main.jsonl",
});
const oldSession = session({ name: "old", lastActivityMs: now - 400 * DAY });
const unknownTime = session({ name: "unknown", lastActivityMs: null });
const orphan = session({
  name: "unrelated",
  kind: "orphan",
  path: "/store/--proj--/other/run-1/run-0/session.jsonl",
  parentPath: "/store/--proj--/missing.jsonl",
});

const catalog = () =>
  structuredClone({
    projects: [
      {
        path: "/Users/demo/project",
        dirStatus: "available",
        sessions: [mainSession, childSession, oldSession, unknownTime],
      },
      {
        path: "/Volumes/gone",
        dirStatus: "missing",
        sessions: [{ ...orphan, path: "/store/--gone--/other.jsonl", parentPath: null }],
      },
    ],
    protectedPaths: [childSession.path],
  });

function makeTransport(overrides = {}) {
  return {
    sessionManagementCatalog: vi.fn(async () => catalog()),
    sessionManagementRename: vi.fn(async () => ({ ok: true })),
    sessionManagementArchivePreview: vi.fn(async (filePaths) => ({
      items: filePaths.map((path) => ({
        path,
        name: "main",
        kind: "main",
        cascadedFrom: null,
      })),
      skipped: [],
    })),
    sessionManagementArchive: vi.fn(async (filePaths) => ({
      outcomes: filePaths.map((path) => ({ path, ok: true, error: null })),
      skipped: [],
    })),
    sessionManagementTranscript: vi.fn(async () => ({
      messages: [
        {
          role: "user",
          text: "first message",
          timestamp: "2026-01-01T00:00:00.000Z",
          truncated: true,
        },
        { role: "assistant", text: "reply", timestamp: "2026-01-01T00:00:01.000Z" },
      ],
      truncated: true,
      truncatedMessages: 1,
    })),
    sessionHandoffGenerate: vi.fn(async () => ({ context: "## 目标\nfinish it" })),
    sessionHandoffSave: vi.fn(async () => "/Users/demo/project/handoff.md"),
    sessionHandoffNewSession: vi.fn(async () => ({
      sessionFile: "/store/--proj--/new.jsonl",
      error: null,
    })),
    ...overrides,
  };
}

async function mount(transport = makeTransport()) {
  const container = document.createElement("div");
  document.body.replaceChildren(container);
  const page = setupSessionManagementPage({ container, transport });
  await page.activate();
  return { container, transport, page };
}

const rows = (container) => [...container.querySelectorAll("[data-path]")];
const rowFor = (container, name) =>
  rows(container).find((row) => row.querySelector(".sm-title")?.textContent === name);

beforeEach(() => {
  // jsdom has no dialog implementation.
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
  };
});

describe("session management page", () => {
  it("groups sessions by project and marks unavailable project directories", async () => {
    const { container } = await mount();
    const projects = [...container.querySelectorAll(".sm-project")];
    expect(projects).toHaveLength(2);
    expect(container.querySelector(".sm-alert").hidden).toBe(false);
    expect(container.querySelector(".sm-alert").textContent).toContain("/Volumes/gone");
    expect(rowFor(container, "child")?.className).toContain("is-child");
    expect(container.querySelector(".sm-orphan-head")).not.toBeNull();
    expect(container.querySelector('[data-role="summary"]').textContent).toBe(
      "2 projects · 5 sessions · 1 protected",
    );
  });

  it("warns when Picot cannot identify every open or running session", async () => {
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({ ...catalog(), protectionUnknown: 2 })),
    });
    const { container } = await mount(transport);
    const warning = container.querySelector('[data-role="protection-unknown"]');
    expect(warning.hidden).toBe(false);
    expect(warning.textContent).toContain("cannot identify 2 open or running");
  });

  it("only offers archiving for records that are not protected", async () => {
    const { container } = await mount();
    expect(rowFor(container, "child").querySelector("[data-select]").disabled).toBe(true);
    expect(rowFor(container, "main").querySelector("[data-select]").disabled).toBe(true);
    expect(rowFor(container, "old").querySelector("[data-select]").disabled).toBe(false);
    expect(rowFor(container, "main").querySelector(".sm-state").textContent).toContain(
      "A child session is protected",
    );
  });

  it("filters by kind, project directory and last activity", async () => {
    const { container } = await mount();
    const kind = container.querySelector('[data-role="kind"]');
    kind.value = "orphan";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);
    expect(container.querySelector(".sm-title").textContent).toBe("unrelated");

    kind.value = "all";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
    const directory = container.querySelector('[data-role="directory"]');
    directory.value = "unavailable";
    directory.dispatchEvent(new Event("change", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);

    directory.value = "all";
    const activity = container.querySelector('[data-role="activity"]');
    activity.value = "90";
    activity.dispatchEvent(new Event("change", { bubbles: true }));
    // The recent sessions and the unknown-time record are excluded.
    expect(rows(container)).toHaveLength(1);
    expect(container.querySelector(".sm-title").textContent).toBe("old");
  });

  it("applies custom date boundaries and ignores an empty boundary", async () => {
    const { container } = await mount();
    const activity = container.querySelector('[data-role="activity"]');
    activity.value = "custom";
    activity.dispatchEvent(new Event("change", { bubbles: true }));
    const range = container.querySelector('[data-role="range"]');
    expect(range.hidden).toBe(false);
    const from = container.querySelector('[data-role="from"]');
    const to = container.querySelector('[data-role="to"]');
    const day = (offset) => new Date(now - offset * DAY).toISOString().slice(0, 10);
    // An empty end boundary leaves only the start bound: every dated record is
    // in range, and the record with no message time stays excluded.
    from.value = day(500);
    from.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(4);
    // An end boundary 300 days back keeps only the 400-day-old session.
    from.value = "";
    to.value = day(300);
    to.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);
    expect(container.querySelector(".sm-title").textContent).toBe("old");
  });

  it("includes a session whose activity is exactly on a local day boundary", async () => {
    // The range bounds are local midnights, so a record at local midnight of the
    // start day must be inside the range (no UTC/local off-by-one).
    const boundary = new Date(2026, 0, 15, 0, 0, 0, 0).getTime();
    const onDay = session({
      name: "on-day",
      path: "/store/--proj--/on-day.jsonl",
      lastActivityMs: boundary,
    });
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({
        projects: [{ path: "/p", dirStatus: "available", sessions: [onDay] }],
        protectedPaths: [],
      })),
    });
    const { container } = await mount(transport);
    const activity = container.querySelector('[data-role="activity"]');
    activity.value = "custom";
    activity.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="from"]').value = "2026-01-15";
    container
      .querySelector('[data-role="from"]')
      .dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);
    container.querySelector('[data-role="from"]').value = "2026-01-16";
    container
      .querySelector('[data-role="from"]')
      .dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(0);
  });

  it("searches by session name", async () => {
    const { container } = await mount();
    const search = container.querySelector('[data-role="search"]');
    search.value = "unk";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(1);
    expect(container.querySelector(".sm-title").textContent).toBe("unknown");
  });

  it("archives the selection after the host preview", async () => {
    const transport = makeTransport();
    const { container } = await mount(transport);
    const row = rowFor(container, "old");
    const checkbox = row.querySelector("[data-select]");
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    container.querySelector('[data-role="archive"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchivePreview).toHaveBeenCalled());
    expect(transport.sessionManagementArchivePreview).toHaveBeenCalledWith([oldSession.path]);
    expect(container.querySelector('[data-role="archive-content"]').textContent).toContain(
      "1 main, 0 child or orphaned, 0 cascaded from a main session",
    );

    container.querySelector('[data-role="archive-confirm"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchive).toHaveBeenCalled());
    expect(transport.sessionManagementArchive).toHaveBeenCalledWith([oldSession.path]);
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain(
        "1 sessions archived.",
      ),
    );
  });

  it("reports partial archive failures and keeps the failed item selected", async () => {
    const transport = makeTransport({
      sessionManagementArchive: vi.fn(async (filePaths) => ({
        outcomes: [
          { path: filePaths[0], ok: true, error: null },
          { path: filePaths[1], ok: false, error: "Archive target already exists" },
        ],
        skipped: [],
      })),
    });
    const second = session({ name: "second", path: "/store/--proj--/second.jsonl" });
    transport.sessionManagementCatalog = vi.fn(async () => ({
      projects: [{ path: "/p", dirStatus: "available", sessions: [oldSession, second] }],
      protectedPaths: [],
    }));
    const { container } = await mount(transport);
    // Each change re-renders the tree, so the rows are re-queried every pass.
    for (const name of ["old", "second"]) {
      const checkbox = rowFor(container, name).querySelector("[data-select]");
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    }
    container.querySelector('[data-role="archive"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchivePreview).toHaveBeenCalled());
    container.querySelector('[data-role="archive-confirm"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain(
        "Archive target already exists",
      ),
    );
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="selection-status"]').textContent).toBe(
        "1 selected",
      ),
    );
  });

  it("counts kinds and marks cascade items that the filters hide", async () => {
    const transport = makeTransport({
      sessionManagementArchivePreview: vi.fn(async (filePaths) => ({
        items: [
          { path: filePaths[0], name: "main", kind: "main", cascadedFrom: null },
          {
            path: childSession.path,
            name: "child",
            kind: "child",
            cascadedFrom: filePaths[0],
          },
        ],
        skipped: [{ path: "/store/x.jsonl", reason: "group_protected" }],
      })),
    });
    const { container } = await mount(transport);
    // Hide the child with the kind filter, then select the main session.
    const kind = container.querySelector('[data-role="kind"]');
    kind.value = "main";
    kind.dispatchEvent(new Event("change", { bubbles: true }));
    const checkbox = rowFor(container, "old").querySelector("[data-select]");
    // "old" is a main session in the fixtures.
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="archive"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchivePreview).toHaveBeenCalled());
    const content = container.querySelector('[data-role="archive-content"]').textContent;
    expect(content).toContain("1 main, 1 child or orphaned, 1 cascaded from a main session");
    expect(content).toContain("outside the current filters");
    // The skip reason is named, not just counted.
    expect(content).toContain("A child session of this main session is protected");
  });

  it("lists each archive result and each execution-time skip", async () => {
    const transport = makeTransport({
      sessionManagementArchive: vi.fn(async (filePaths) => ({
        outcomes: [
          { path: filePaths[0], ok: true, error: null },
          { path: "/store/second.jsonl", ok: false, error: "Archive target already exists" },
        ],
        skipped: [{ path: "/store/third.jsonl", reason: "protected" }],
      })),
    });
    const { container } = await mount(transport);
    const checkbox = rowFor(container, "old").querySelector("[data-select]");
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="archive"]').click();
    await vi.waitFor(() => expect(transport.sessionManagementArchivePreview).toHaveBeenCalled());
    container.querySelector('[data-role="archive-confirm"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain("✗"),
    );
    const text = container.querySelector('[data-role="feedback"]').textContent;
    expect(text).toContain("✓");
    expect(text).toContain("Archive target already exists");
    expect(text).toContain("Protected: running or open in Picot");
  });

  it("selects every archivable session of one project", async () => {
    const { container } = await mount();
    const project = [...container.querySelectorAll(".sm-project")][0];
    const toggle = project.querySelector("[data-select-project]");
    expect(toggle).not.toBeNull();
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    // old and unknown-time are archivable; main is blocked by its protected
    // child and the protected child is disabled.
    expect(container.querySelector('[data-role="selection-status"]').textContent).toBe(
      "2 selected",
    );
    const second = [...container.querySelectorAll(".sm-project")][1];
    expect(second.querySelector("[data-select-project]")).not.toBeNull();
  });

  it("rejects a reversed custom range instead of ignoring it", async () => {
    const { container } = await mount();
    const activity = container.querySelector('[data-role="activity"]');
    activity.value = "custom";
    activity.dispatchEvent(new Event("change", { bubbles: true }));
    const day = (offset) => new Date(now - offset * DAY).toISOString().slice(0, 10);
    container.querySelector('[data-role="from"]').value = day(1);
    container.querySelector('[data-role="to"]').value = day(30);
    container
      .querySelector('[data-role="to"]')
      .dispatchEvent(new Event("input", { bubbles: true }));
    expect(rows(container)).toHaveLength(0);
    expect(container.querySelector('[data-role="range-hint"]').hidden).toBe(false);
  });

  it("renames a session through the host", async () => {
    const transport = makeTransport();
    const { container } = await mount(transport);
    rowFor(container, "old").querySelector("[data-rename]").click();
    const input = container.querySelector('[data-role="rename-input"]');
    input.value = "Renamed";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await vi.waitFor(() => expect(transport.sessionManagementRename).toHaveBeenCalled());
    expect(transport.sessionManagementRename).toHaveBeenCalledWith(oldSession.path, "Renamed");
    await vi.waitFor(() => expect(rowFor(container, "Renamed")).toBeTruthy());
  });

  it("shows a session's metadata and transcript in the detail dialog", async () => {
    const transport = makeTransport();
    const { container } = await mount(transport);
    rowFor(container, "old").querySelector("[data-view]").click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="detail-content"]').textContent).toContain(
        "reply",
      ),
    );
    expect(transport.sessionManagementTranscript).toHaveBeenCalledWith(oldSession.path);
    const content = container.querySelector('[data-role="detail-content"]').textContent;
    expect(content).toContain("/Users/demo/project");
    expect(content).toContain(oldSession.path);
    // The bounded view says that older turns are missing and how many long
    // messages were shortened: neither may be silent.
    expect(content).toContain("Older messages are not shown in this view.");
    expect(container.querySelector('[data-role="detail-truncated-messages"]')).not.toBeNull();
    expect(content).toContain("1 long messages are shortened in this view.");
  });

  it("generates a handoff for a main session and saves the edited context", async () => {
    const transport = makeTransport();
    const { container } = await mount(transport);
    // Only main sessions offer handoff.
    expect(rowFor(container, "child")?.querySelector("[data-handoff]")).toBeNull();
    rowFor(container, "old").querySelector("[data-handoff]").click();
    const generate = container.querySelector('[data-role="handoff-generate"]');
    generate.click();
    await vi.waitFor(() => expect(transport.sessionHandoffGenerate).toHaveBeenCalled());
    expect(transport.sessionHandoffGenerate).toHaveBeenCalledWith(oldSession.path);
    const context = container.querySelector('[data-role="handoff-context"]');
    await vi.waitFor(() => expect(context.value).toContain("finish it"));

    context.value = "## 目标\nedited";
    container.querySelector('[data-role="handoff-save"]').click();
    await vi.waitFor(() => expect(transport.sessionHandoffSave).toHaveBeenCalled());
    expect(transport.sessionHandoffSave).toHaveBeenCalledWith(
      "## 目标\nedited",
      expect.stringMatching(/^handoff-\d+\.md$/),
      "/Users/demo/project",
    );
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain(
        "/Users/demo/project/handoff.md",
      ),
    );
  });

  it("refuses every close path while the handoff is generating", async () => {
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const transport = makeTransport({
      sessionHandoffGenerate: vi.fn(async () => {
        await pending;
        return { context: "## 目标\ndone" };
      }),
    });
    const { container, page } = await mount(transport);
    rowFor(container, "old").querySelector("[data-handoff]").click();
    const dialog = container.querySelector('[data-role="handoff-dialog"]');
    expect(dialog.open).toBe(true);
    container.querySelector('[data-role="handoff-generate"]').click();
    await vi.waitFor(() => expect(transport.sessionHandoffGenerate).toHaveBeenCalled());

    // Esc is refused.
    const escapeEvent = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(escapeEvent);
    expect(escapeEvent.defaultPrevented).toBe(true);
    // The close button is disabled and its handler is a no-op.
    const closeButton = container.querySelector('[data-role="handoff-close"]');
    expect(closeButton.disabled).toBe(true);
    closeButton.click();
    expect(dialog.open).toBe(true);
    // Leaving the page must not close it either.
    page.leave();
    expect(dialog.open).toBe(true);

    release();
    await vi.waitFor(() => expect(closeButton.disabled).toBe(false));
    const lateEscape = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(lateEscape);
    expect(lateEscape.defaultPrevented).toBe(false);
    closeButton.click();
    expect(dialog.open).toBe(false);
  });

  it("creates a new project session with the edited context", async () => {
    const transport = makeTransport();
    const { container } = await mount(transport);
    rowFor(container, "old").querySelector("[data-handoff]").click();
    container.querySelector('[data-role="handoff-generate"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="handoff-context"]').value).toContain("finish it"),
    );
    const newSessionTarget = container.querySelector('[data-role="handoff-target-new"]');
    expect(newSessionTarget.disabled).toBe(false);
    newSessionTarget.checked = true;
    newSessionTarget.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="handoff-context"]').value = "## 目标\nedited";
    const button = container.querySelector('[data-role="handoff-new-session"]');
    expect(button.hidden).toBe(false);
    button.click();
    await vi.waitFor(() => expect(transport.sessionHandoffNewSession).toHaveBeenCalled());
    expect(transport.sessionHandoffNewSession).toHaveBeenCalledWith(
      oldSession.path,
      "## 目标\nedited",
    );
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain(
        "/store/--proj--/new.jsonl",
      ),
    );
  });

  it("reports a created session whose first message failed", async () => {
    const transport = makeTransport({
      sessionHandoffNewSession: vi.fn(async () => ({
        sessionFile: "/store/--proj--/new.jsonl",
        error: "connection reset",
      })),
    });
    const { container } = await mount(transport);
    rowFor(container, "old").querySelector("[data-handoff]").click();
    container.querySelector('[data-role="handoff-generate"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="handoff-context"]').value).toContain("finish it"),
    );
    const newSessionTarget = container.querySelector('[data-role="handoff-target-new"]');
    newSessionTarget.checked = true;
    newSessionTarget.dispatchEvent(new Event("change", { bubbles: true }));
    container.querySelector('[data-role="handoff-new-session"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain(
        "The new session was created",
      ),
    );
  });

  it("disables the new-session output when the project directory is missing", async () => {
    const goneMain = session({
      name: "gone-main",
      path: "/store/--gone--/gone-main.jsonl",
    });
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => ({
        projects: [{ path: "/Volumes/gone", dirStatus: "missing", sessions: [goneMain] }],
        protectedPaths: [],
      })),
    });
    const { container } = await mount(transport);
    rowFor(container, "gone-main").querySelector("[data-handoff]").click();
    expect(container.querySelector('[data-role="handoff-unavailable"]').hidden).toBe(false);
    expect(container.querySelector('[data-role="handoff-target-new"]').disabled).toBe(true);
  });

  it("reports a failed handoff generation and keeps the dialog usable", async () => {
    const transport = makeTransport({
      sessionHandoffGenerate: vi.fn(async () => {
        throw new Error("no default model configured");
      }),
    });
    const { container } = await mount(transport);
    rowFor(container, "old").querySelector("[data-handoff]").click();
    container.querySelector('[data-role="handoff-generate"]').click();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-role="feedback"]').textContent).toContain(
        "no default model configured",
      ),
    );
    expect(container.querySelector('[data-role="handoff-result"]').hidden).toBe(true);
    expect(container.querySelector('[data-role="handoff-generate"]').disabled).toBe(false);
  });

  it("reports a failed scan instead of showing a stale list", async () => {
    const transport = makeTransport({
      sessionManagementCatalog: vi.fn(async () => {
        throw new Error("host offline");
      }),
    });
    const { container } = await mount(transport);
    expect(container.querySelector('[data-role="feedback"]').textContent).toContain("host offline");
    expect(rows(container)).toHaveLength(0);
  });
});
