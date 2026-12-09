// ABOUTME: Pins the Open-session dialog: current project minus open tabs, title search,
// ABOUTME: load more past the old 30-result cap, and its modal rename / permanent delete.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { manageModalDialog } from "../settings/skills-modal.js";
import { formatSessionTime } from "../sidebar/build-session-item.js";
import {
  createOpenSessionDialog,
  deleteOutcome,
  isValidSessionName,
  OPEN_PAGE_SIZE,
  sessionTitle,
} from "./open-session-dialog.js";

// The row's relative time comes from the shared sidebar formatter, whose only
// other dependency is i18n. Uninitialized i18n returns the key and warns per
// key, so stub it the way sidebar/build-session-item.test.js does.
vi.mock("../i18n.js", () => ({
  t: (key) => key,
  onLocaleChange: () => () => {},
}));

const t = (key, params) => (params ? `${key}(${params.name ?? ""})` : key);

function session(index, { name = null, firstMessage = null, filePath = null } = {}) {
  const id = `s${String(index).padStart(2, "0")}`;
  return {
    id,
    filePath: filePath ?? `/sessions/${id}.jsonl`,
    name,
    firstMessage: firstMessage ?? `first message ${index}`,
    mtime: 1_700_000_000_000 - index,
  };
}

function mountShell() {
  // A minimal shell: the sidebar is the part P4 says must become unusable.
  document.body.innerHTML = `
    <div id="app-shell">
      <aside id="sidebar"><button id="sidebar-project">project</button></aside>
      <button id="open-trigger">Open session</button>
    </div>
    <div id="tabs-open-dialog"></div>`;
  return document.getElementById("tabs-open-dialog");
}

function setup({ sessions = [], failLoad = false, dirName = "--bucket--", canManage = true } = {}) {
  const root = mountShell();
  const listSessions = vi.fn(async () => {
    if (failLoad) throw new Error("bucket unreadable");
    return { sessions, dirName };
  });
  const renameSession = vi.fn(async () => ({ ok: true }));
  const deleteSession = vi.fn(async () => ({ deleted: 1, errors: [] }));
  const onOpen = vi.fn();
  const dialog = createOpenSessionDialog({
    root,
    t,
    canManage,
    listSessions,
    renameSession,
    deleteSession,
    onOpen,
  });
  return { root, dialog, listSessions, renameSession, deleteSession, onOpen };
}

const rows = () => [...document.querySelectorAll(".tabs-open-row")];
const rowTitles = () => rows().map((row) => row.querySelector(".tabs-open-title").textContent);
const search = () => document.querySelector(".tabs-open-search");
const openModal = () => document.querySelector("dialog.tabs-modal[open]");
const shell = () => document.getElementById("app-shell");

async function openDialog(overrides = {}) {
  const context = setup(overrides);
  document.getElementById("open-trigger").focus();
  await context.dialog.open({ workspaceId: "ws-1", openSessionIds: new Set() });
  return context;
}

beforeEach(() => {
  mountShell();
});

afterEach(() => {
  // The modal manager is a module singleton: drain it so tests do not inherit
  // a previous dialog's inert background.
  for (let index = 0; index < 5; index += 1) manageModalDialog(null);
  document.body.innerHTML = "";
});

describe("sessionTitle / isValidSessionName", () => {
  test("a session title prefers the recorded name, else the first message line", () => {
    expect(sessionTitle({ name: "Renamed", firstMessage: "hello" })).toBe("Renamed");
    expect(sessionTitle({ name: "  ", firstMessage: "hello\nthere" })).toBe("hello");
    expect(sessionTitle({})).toBe("");
  });

  test("names are 1-200 code points after trimming", () => {
    expect(isValidSessionName("  ok  ")).toBe(true);
    expect(isValidSessionName("")).toBe(false);
    expect(isValidSessionName("   ")).toBe(false);
    expect(isValidSessionName("a".repeat(200))).toBe(true);
    expect(isValidSessionName("a".repeat(201))).toBe(false);
    // Astral characters count once, so JS UTF-16 length is not the yardstick.
    expect(isValidSessionName("😀".repeat(200))).toBe(true);
  });
});

describe("modal surface", () => {
  test("opening makes the shell (sidebar included) inert and focuses the search", async () => {
    await openDialog({ sessions: [session(1)] });
    expect(openModal()).not.toBeNull();
    expect(shell().hasAttribute("inert")).toBe(true);
    // Inert applies to the whole shell subtree, which contains the sidebar.
    expect(document.getElementById("sidebar").closest("[inert]")).toBe(shell());
    expect(document.activeElement).toBe(search());
    // The background button cannot be reached by the focus trap.
    expect(document.activeElement).not.toBe(document.getElementById("open-trigger"));
  });

  test("Escape closes it, writes nothing and returns focus to the trigger", async () => {
    const { renameSession, deleteSession } = await openDialog({ sessions: [session(1)] });
    search().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(openModal()).toBeNull();
    expect(shell().hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(document.getElementById("open-trigger"));
    expect(renameSession).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
  });

  test("Tab stays inside the dialog, cycling back to the first control", async () => {
    await openDialog({ sessions: [session(1)] });
    const focusables = [...openModal().querySelectorAll("button, input")];
    const last = focusables[focusables.length - 1];
    last.focus();
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement).toBe(focusables[0]);
  });

  test("a backdrop click closes without touching data", async () => {
    const { deleteSession } = await openDialog({ sessions: [session(1)] });
    openModal().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(openModal()).toBeNull();
    expect(deleteSession).not.toHaveBeenCalled();
  });
});

describe("open session dialog", () => {
  test("lists the current project's history without the sessions already open", async () => {
    const { dialog } = setup({ sessions: [session(1), session(2), session(3)] });
    await dialog.open({ workspaceId: "ws-1", openSessionIds: new Set(["s01", "s03"]) });
    expect(rowTitles()).toHaveLength(1);
    expect(rowTitles()[0]).toContain("first message 2");
  });

  test("a session already open under a provisional id is not offered again", async () => {
    // The tab was created from a fresh spawn and still carries the runtime id,
    // while history lists the persistent header id for the same file.
    const { dialog } = setup({ sessions: [session(1), session(2)] });
    await dialog.open({
      workspaceId: "ws-1",
      openSessionIds: new Set(["session-provisional"]),
      openSessionFiles: new Set(["/sessions/s01.jsonl"]),
    });
    expect(rowTitles()).toHaveLength(1);
    expect(rowTitles()[0]).toContain("first message 2");
  });

  test("search only matches the title, never the message body", async () => {
    await openDialog({
      sessions: [
        session(1, { name: "Alpha", firstMessage: "zebra" }),
        session(2, { name: "Beta", firstMessage: "alpha" }),
      ],
    });
    search().value = "zebra";
    search().dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
    expect(rows()).toHaveLength(0);
    search().value = "Alpha";
    search().dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
    expect(rows()).toHaveLength(1);
  });

  // WKWebView turns an unconsumed arrow keyDown into insertText carrying the
  // legacy C0 code (U+001C–U+001F); the search field must not accumulate them.
  test("blocks arrow-key C0 characters before they land in the search field", async () => {
    await openDialog({ sessions: [session(1, { name: "Alpha" })] });
    for (const data of ["\u001c", "\u001f"]) {
      const event = new InputEvent("beforeinput", {
        inputType: "insertText",
        data,
        bubbles: true,
        cancelable: true,
      });
      search().dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  test("strips an arrow-key C0 character that bypasses beforeinput", async () => {
    await openDialog({ sessions: [session(1, { name: "Alpha" })] });
    search().value = "Al\u001c";
    search().dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
    expect(search().value).toBe("Al");
  });

  test("load more pages past 30 matches", async () => {
    const sessions = Array.from({ length: 45 }, (_, index) =>
      session(index, { name: `S${index}` }),
    );
    await openDialog({ sessions });
    expect(rows()).toHaveLength(OPEN_PAGE_SIZE);
    document.querySelector(".tabs-open-more").click();
    await Promise.resolve();
    expect(rows()).toHaveLength(OPEN_PAGE_SIZE * 2);
    document.querySelector(".tabs-open-more").click();
    await Promise.resolve();
    expect(rows()).toHaveLength(45);
    expect(document.querySelector(".tabs-open-more")).toBeNull();
  });

  test("load more stays a real button, styled as a centred text link", async () => {
    const sessions = Array.from({ length: 25 }, (_, index) =>
      session(index, { name: `S${index}` }),
    );
    await openDialog({ sessions });
    const more = document.querySelector(".tabs-open-more");
    // A button keeps Enter/Space and the focus ring; a link-styled span would
    // lose the keyboard path Dr. Lin asked to preserve.
    expect(more.tagName).toBe("BUTTON");
    expect(more.type).toBe("button");
    // Keyboard activation is the native click, so it pages exactly like a click.
    expect(rows()).toHaveLength(OPEN_PAGE_SIZE);
    more.click();
    await Promise.resolve();
    expect(rows()).toHaveLength(25);
    expect(document.querySelector(".tabs-open-more")).toBeNull();
    const css = readFileSync(join(process.cwd(), "public/style.css"), "utf8");
    const rule = css.match(/\.tabs-open-more\s*\{[^}]*\}/)?.[0] ?? "";
    // Centred for real: the button's parent is a plain block, so `align-self`
    // did nothing and the link sat stuck to the left edge (Dr. Lin field
    // report). A block-level, shrink-to-fit box with automatic inline margins
    // is centred by the block layout itself.
    expect(rule).toContain("display: block");
    expect(rule).toContain("margin-inline: auto");
    expect(rule).not.toContain("align-self");
    expect(rule).toContain("text-decoration: none");
    expect(rule).toContain("border: none");
  });

  test("choosing a row opens it", async () => {
    const { onOpen } = await openDialog({ sessions: [session(1)] });
    document.querySelector(".tabs-open-title").click();
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "s01" }));
  });

  test("a remote shell browses only: no rename or delete controls", async () => {
    const { root } = await openDialog({ sessions: [session(1)], canManage: false });
    expect(rows()).toHaveLength(1);
    expect(root.querySelector('[data-action="rename"]')).toBeNull();
    expect(root.querySelector('[data-action="delete"]')).toBeNull();
  });

  test("a read failure is retryable and never claims an empty history", async () => {
    const { root, listSessions } = await openDialog({ failLoad: true });
    expect(root.querySelector(".tabs-open-error")).not.toBeNull();
    expect(root.querySelector(".tabs-open-empty")).toBeNull();
    listSessions.mockImplementation(async () => ({ sessions: [session(1)], dirName: "b" }));
    document.querySelector('[data-action="retry"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(rows()).toHaveLength(1);
  });

  test("separates empty history, all-open, no-match and unregistered buckets", async () => {
    const empty = setup({ sessions: [] });
    await empty.dialog.open({ workspaceId: "ws-1", openSessionIds: new Set() });
    expect(empty.root.querySelector(".tabs-open-empty").dataset.reason).toBe("no-history");
    empty.dialog.close();
    manageModalDialog(null);

    const allOpen = setup({ sessions: [session(1)] });
    await allOpen.dialog.open({ workspaceId: "ws-1", openSessionIds: new Set(["s01"]) });
    expect(allOpen.root.querySelector(".tabs-open-empty").dataset.reason).toBe("all-open");
    allOpen.dialog.close();
    manageModalDialog(null);

    const noMatch = setup({ sessions: [session(1, { name: "Alpha" })] });
    await noMatch.dialog.open({ workspaceId: "ws-1", openSessionIds: new Set() });
    search().value = "zzz";
    search().dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
    expect(noMatch.root.querySelector(".tabs-open-empty").dataset.reason).toBe("no-match");
    noMatch.dialog.close();
    manageModalDialog(null);

    const unregistered = setup({ sessions: [], dirName: null });
    await unregistered.dialog.open({ workspaceId: "ws-1", openSessionIds: new Set() });
    expect(unregistered.root.querySelector(".tabs-open-empty").dataset.reason).toBe(
      "bucket-unknown",
    );
  });
});

describe("rename is its own modal", () => {
  async function openRename() {
    const context = await openDialog({ sessions: [session(1, { name: "Old" })] });
    document.querySelector('[data-action="rename"]').click();
    return context;
  }

  test("the rename dialog layers over the list and focuses its input", async () => {
    await openRename();
    const renameDialog = document.querySelector("dialog.tabs-modal-rename");
    expect(renameDialog.open || renameDialog.hasAttribute("open")).toBe(true);
    expect(document.querySelector(".tabs-modal-input").value).toBe("Old");
    expect(document.activeElement).toBe(document.querySelector(".tabs-modal-input"));
    // The list dialog is background now, so no row can be clicked by mistake.
    expect(document.querySelector("dialog.tabs-modal-open").hasAttribute("inert")).toBe(true);
  });

  test("cancel writes nothing and hands focus back to the row action", async () => {
    const { renameSession } = await openRename();
    document.querySelector('[data-action="rename-cancel"]').click();
    expect(document.querySelector("dialog.tabs-modal-rename")).toBeNull();
    expect(renameSession).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.querySelector('[data-action="rename"]'));
    expect(document.querySelector("dialog.tabs-modal-open").hasAttribute("inert")).toBe(false);
  });

  test("names over 200 code points are refused without a host write", async () => {
    const { renameSession } = await openRename();
    const input = document.querySelector(".tabs-modal-input");
    input.value = "a".repeat(201);
    document.querySelector('[data-action="rename-save"]').click();
    await Promise.resolve();
    expect(renameSession).not.toHaveBeenCalled();
    expect(document.querySelector(".tabs-modal-error").hidden).toBe(false);
  });

  test("saving sends the trimmed name and closes back to the list", async () => {
    const { renameSession } = await openRename();
    const input = document.querySelector(".tabs-modal-input");
    input.value = "  New name  ";
    document.querySelector('[data-action="rename-save"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(renameSession).toHaveBeenCalledWith("/sessions/s01.jsonl", "New name");
    expect(document.querySelector("dialog.tabs-modal-rename")).toBeNull();
    expect(rowTitles()[0]).toBe("New name");
  });

  test("a failed rename keeps the dialog and the typed name", async () => {
    const { renameSession } = await openRename();
    renameSession.mockRejectedValueOnce(new Error("name conflict"));
    const input = document.querySelector(".tabs-modal-input");
    input.value = "New";
    document.querySelector('[data-action="rename-save"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.querySelector(".tabs-modal-error").textContent).toContain("name conflict");
    expect(document.querySelector(".tabs-modal-input").value).toBe("New");
    expect(document.activeElement).toBe(document.querySelector(".tabs-modal-input"));
  });
});
describe("a row carries two separate action buttons (prototype parity)", () => {
  // The prototype's history rows show one pencil and one trash button, each
  // labelled with its own session. The field report was that the row read as a
  // single control, so pin the two-button shape and its affordance.
  test("rename and delete are two distinct buttons with per-row names", async () => {
    await openDialog({ sessions: [session(1, { name: "Alpha" })] });
    const row = rows()[0];
    const actions = [...row.querySelectorAll("button")].filter(
      (button) => button !== row.querySelector(".tabs-open-title"),
    );
    expect(actions).toHaveLength(2);
    const rename = actions.find((button) => button.dataset.action === "rename");
    const remove = actions.find((button) => button.dataset.action === "delete");
    expect(rename).not.toBeUndefined();
    expect(remove).not.toBeUndefined();
    expect(rename.getAttribute("aria-label")).toContain("Alpha");
    expect(remove.getAttribute("aria-label")).toContain("Alpha");
    expect(rename.title).toContain("Alpha");
    // A visible glyph makes each one a button, not plain text.
    expect(rename.querySelector("svg")).not.toBeNull();
    expect(remove.querySelector("svg")).not.toBeNull();
  });

  test("a rename refreshes both per-row labels", async () => {
    const { renameSession } = await openDialog({ sessions: [session(1, { name: "Old" })] });
    document.querySelector('[data-action="rename"]').click();
    document.querySelector(".tabs-modal-input").value = "New name";
    document.querySelector('[data-action="rename-save"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(renameSession).toHaveBeenCalled();
    expect(document.querySelector('[data-action="rename"]').getAttribute("aria-label")).toContain(
      "New name",
    );
    expect(document.querySelector('[data-action="delete"]').getAttribute("aria-label")).toContain(
      "New name",
    );
  });
});

describe("each row shows when its session last changed", () => {
  const times = () => rows().map((row) => row.querySelector(".tabs-open-time").textContent);

  // Dr. Lin 2026-11-30: the dialog lists history, so a row must say how old it
  // is — with the sidebar's own rule, so the same session reads the same in
  // both places (and follows the user's locale for free).
  test("the label is the sidebar's relative wording for the row's own mtime", async () => {
    const now = Date.now();
    await openDialog({
      sessions: [session(1, { name: "Fresh" }), { ...session(2), mtime: now - 2 * 3600_000 }],
    });
    expect(times()).toEqual([
      formatSessionTime(now - 2 * 3600_000),
      formatSessionTime(session(1).mtime),
    ]);
    expect(times()[0]).not.toBe("");
  });

  test("a missing or unparsable time renders no label at all", async () => {
    await openDialog({
      sessions: [
        { ...session(1), mtime: null },
        { ...session(2), mtime: "not-a-date" },
      ],
    });
    for (const row of rows()) {
      const time = row.querySelector(".tabs-open-time");
      expect(time.textContent).toBe("");
      expect(time.hidden).toBe(true);
    }
  });

  // `timestamp` is the header's own value: a sidecar without a file mtime still
  // dates its row instead of showing nothing.
  test("a row without a file mtime falls back to the session timestamp", async () => {
    const stamp = "2026-11-01T10:00:00.000Z";
    await openDialog({ sessions: [{ ...session(1), mtime: null, timestamp: stamp }] });
    expect(times()).toEqual([formatSessionTime(stamp)]);
    expect(rows()[0].querySelector(".tabs-open-time").hidden).toBe(false);
  });
});

describe("permanent delete is its own confirm modal", () => {
  async function openDelete(sessions = [session(1, { name: "Doomed" })]) {
    const context = await openDialog({ sessions });
    document.querySelector('[data-action="delete"]').click();
    return context;
  }

  test("the confirm names the session and cancel writes nothing", async () => {
    const { deleteSession } = await openDelete();
    const confirmDialog = document.querySelector("dialog.tabs-modal-delete");
    expect(confirmDialog.open || confirmDialog.hasAttribute("open")).toBe(true);
    expect(confirmDialog.textContent).toContain("Doomed");
    document.querySelector('[data-action="delete-cancel"]').click();
    expect(deleteSession).not.toHaveBeenCalled();
    expect(document.querySelector("dialog.tabs-modal-delete")).toBeNull();
    expect(rows()).toHaveLength(1);
    expect(document.activeElement).toBe(document.querySelector('[data-action="delete"]'));
  });

  test("the delete confirmation buttons use the unified button system", async () => {
    await openDelete();
    const confirm = document.querySelector('[data-action="delete-confirm"]');
    const cancel = document.querySelector('[data-action="delete-cancel"]');
    // The delete dialog's final action is an irreversible confirm: the
    // unified system gives it Danger-solid (button-spec §4.1), and the
    // cancel rides the Secondary variant — not the legacy tabs-modal pair.
    expect(confirm.classList.contains("ui-button")).toBe(true);
    expect(confirm.classList.contains("ui-button--danger-solid")).toBe(true);
    expect(cancel.classList.contains("ui-button--secondary")).toBe(true);
    document.querySelector('[data-action="delete-cancel"]').click();
  });

  test("confirming deletes that one session file and drops the row", async () => {
    const { deleteSession } = await openDelete([session(1), session(2)]);
    document.querySelector('[data-action="delete-confirm"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(deleteSession).toHaveBeenCalledWith(["/sessions/s01.jsonl"]);
    expect(rows()).toHaveLength(1);
    expect(document.querySelector("dialog.tabs-modal-delete")).toBeNull();
  });

  test("a rejected delete closes the confirm, keeps the row and reports the reason", async () => {
    const { root, deleteSession } = await openDelete();
    deleteSession.mockResolvedValueOnce({ deleted: 0, errors: ["/sessions/s01.jsonl"] });
    document.querySelector('[data-action="delete-confirm"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(rows()).toHaveLength(1);
    expect(root.querySelector(".tabs-open-error").hidden).toBe(false);
  });
});

describe("deleteOutcome (host result read strictly)", () => {
  test("only a reported deletion of this path counts as success", () => {
    expect(deleteOutcome({ deleted: 1, errors: [], running: [] }, "/a")).toEqual({ ok: true });
    expect(deleteOutcome({ deleted: 0, errors: [], running: ["/a"] }, "/a")).toEqual({
      ok: false,
      reason: "running",
    });
    expect(deleteOutcome({ deleted: 0, errors: ["/a"], running: [] }, "/a")).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(
      deleteOutcome({ deleted: 0, errors: ["/a"], running: [], indeterminate: true }, "/a"),
    ).toEqual({ ok: false, reason: "indeterminate" });
    expect(deleteOutcome({ deleted: 0, errors: [], running: [] }, "/a")).toEqual({
      ok: false,
      reason: "failed",
    });
    expect(deleteOutcome(null, "/a")).toEqual({ ok: false, reason: "failed" });
  });
});

describe("host refusals are never rendered as success", () => {
  test("a path the host lists as running keeps its row and explains why", async () => {
    const context = await openDialog({ sessions: [session(1)] });
    context.deleteSession.mockResolvedValueOnce({
      deleted: 0,
      errors: [],
      running: ["/sessions/s01.jsonl"],
    });
    document.querySelector('[data-action="delete"]').click();
    document.querySelector('[data-action="delete-confirm"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(rows()).toHaveLength(1);
    expect(context.root.querySelector(".tabs-open-error").hidden).toBe(false);
  });

  test("an indeterminate liveness snapshot keeps the row too", async () => {
    const context = await openDialog({ sessions: [session(1)] });
    context.deleteSession.mockResolvedValueOnce({
      deleted: 0,
      errors: ["/sessions/s01.jsonl"],
      running: [],
      indeterminate: true,
    });
    document.querySelector('[data-action="delete"]').click();
    document.querySelector('[data-action="delete-confirm"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(rows()).toHaveLength(1);
    expect(context.root.querySelector(".tabs-open-error").hidden).toBe(false);
  });
});

describe("typing and paging keep the user's place", () => {
  test("the search field keeps focus across input events", async () => {
    await openDialog({
      sessions: [session(1, { name: "Alpha" }), session(2, { name: "Beta" })],
    });
    const input = search();
    input.focus();
    expect(document.activeElement).toBe(input);
    input.value = "alp";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
    expect(document.activeElement).toBe(search());
    expect(search()).toBe(input);
    expect(rows()).toHaveLength(1);
  });

  test("load more appends and preserves row nodes plus scroll position", async () => {
    const sessions = Array.from({ length: 45 }, (_, index) =>
      session(index, { name: `S${index}` }),
    );
    await openDialog({ sessions });
    const list = document.querySelector(".tabs-open-list");
    list.scrollTop = 120;
    const firstRow = rows()[0];
    const firstTitle = firstRow.querySelector(".tabs-open-title");
    document.querySelector(".tabs-open-more").click();
    await Promise.resolve();
    expect(rows()).toHaveLength(OPEN_PAGE_SIZE * 2);
    expect(rows()[0]).toBe(firstRow);
    expect(rows()[0].querySelector(".tabs-open-title")).toBe(firstTitle);
    expect(list.scrollTop).toBe(120);
  });

  test("the rename input keeps focus while typing", async () => {
    await openDialog({ sessions: [session(1, { name: "Old" })] });
    document.querySelector('[data-action="rename"]').click();
    const input = document.querySelector(".tabs-modal-input");
    expect(document.activeElement).toBe(input);
    input.value = "Ne";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
    expect(document.querySelector(".tabs-modal-input")).toBe(input);
    expect(document.activeElement).toBe(input);
  });
});

describe("late responses never cross projects or dialogs", () => {
  test("a slow list for project A cannot overwrite project B's list", async () => {
    const root = mountShell();
    const pending = [];
    const listSessions = vi.fn(
      (workspaceId) =>
        new Promise((resolve) => {
          pending.push({ workspaceId, resolve });
        }),
    );
    const dialog = createOpenSessionDialog({
      root,
      t,
      listSessions,
      renameSession: vi.fn(),
      deleteSession: vi.fn(),
      onOpen: vi.fn(),
    });

    const first = dialog.open({ workspaceId: "ws-a", openSessionIds: new Set() });
    const second = dialog.open({ workspaceId: "ws-b", openSessionIds: new Set() });
    pending[1].resolve({ sessions: [session(2, { name: "From B" })], dirName: "b" });
    await second;
    pending[0].resolve({ sessions: [session(1, { name: "From A" })], dirName: "a" });
    await first;
    expect(pending[0].workspaceId).toBe("ws-a");
    expect(rowTitles()).toHaveLength(1);
    expect(rowTitles()[0]).toBe("From B");
  });

  test("a late delete result for a closed dialog changes nothing", async () => {
    const root = mountShell();
    let resolveDelete = () => {};
    const deleteSession = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const dialog = createOpenSessionDialog({
      root,
      t,
      listSessions: async () => ({ sessions: [session(1)], dirName: "b" }),
      renameSession: vi.fn(),
      deleteSession,
      onOpen: vi.fn(),
    });
    await dialog.open({ workspaceId: "ws-a", openSessionIds: new Set() });
    document.querySelector('[data-action="delete"]').click();
    document.querySelector('[data-action="delete-confirm"]').click();
    dialog.close();
    resolveDelete({ deleted: 1, errors: [], running: [] });
    await Promise.resolve();
    await Promise.resolve();
    expect(root.textContent).toBe("");
    expect(dialog.isOpen()).toBe(false);
  });
});

describe("history discovery and partial reads", () => {
  function setupWithDiscovery({
    sessions = [],
    dirName = "--bucket--",
    discovery = { complete: true },
    historyIncomplete = false,
    discover = true,
    canManage = true,
  } = {}) {
    const root = mountShell();
    const order = [];
    const listSessions = vi.fn(async () => {
      order.push("list");
      return { sessions, dirName, historyIncomplete };
    });
    const discoverHistory = discover
      ? vi.fn(async () => {
          order.push("discover");
          return discovery;
        })
      : null;
    const dialog = createOpenSessionDialog({
      root,
      t,
      canManage,
      listSessions,
      discoverHistory,
      renameSession: vi.fn(async () => ({ ok: true })),
      deleteSession: vi.fn(async () => ({ deleted: 1, errors: [] })),
      onOpen: vi.fn(),
    });
    return { dialog, listSessions, discoverHistory, order, root };
  }

  test("the native shell scans history before listing", async () => {
    const { dialog, order, root } = setupWithDiscovery();
    await dialog.open({ workspaceId: "ws-a" });
    expect(order).toEqual(["discover", "list"]);
    expect(root.querySelector("[data-warning='incomplete']")).toBeNull();
  });

  test("an incomplete scan does not display the removed warning above rows", async () => {
    const { dialog, root } = setupWithDiscovery({
      sessions: [session(1, { name: "kept" })],
      discovery: { complete: false },
    });
    await dialog.open({ workspaceId: "ws-a" });
    expect(rows()).toHaveLength(1);
    expect(root.querySelector("[data-warning='incomplete']")).toBeNull();
  });

  test("a partial empty read retains its incomplete state", async () => {
    const { dialog, root } = setupWithDiscovery({ historyIncomplete: true });
    await dialog.open({ workspaceId: "ws-a" });
    expect(root.querySelector(".tabs-open-empty").dataset.reason).toBe("incomplete");
    expect(root.querySelector(".tabs-open-empty").textContent).toBe("");
  });

  test("the remote shell never scans and never claims an empty history", async () => {
    const { dialog, discoverHistory, root } = setupWithDiscovery({
      discover: false,
      canManage: false,
    });
    await dialog.open({ workspaceId: "ws-a" });
    expect(discoverHistory).toBeNull();
    const empty = root.querySelector(".tabs-open-empty");
    expect(empty.dataset.reason).toBe("incomplete");
    expect(root.querySelector("[data-warning='incomplete']")).toBeNull();
  });
});
