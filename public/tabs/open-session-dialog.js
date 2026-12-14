// ABOUTME: Open-session dialog for the tabbed interface: current project's history
// ABOUTME: minus open tabs, title search, load more, and modal rename / permanent delete.
// ABOUTME: Open, Rename and Delete are real modal dialogs: the shell behind them is inert.

import { createIcon } from "../icons.js";
import { manageModalDialog } from "../settings/skills-modal.js";
import { formatSessionTime } from "../sidebar/build-session-item.js";
import { guardComposerArrowInsertion } from "../ui/composer-caret-guard.js";

export const OPEN_PAGE_SIZE = 20;
const MAX_NAME_CODE_POINTS = 200;
const MODAL_OWNER = "tabs-open-session";

/** Displayed title: the recorded name, else the first line of the first message. */
export function sessionTitle(session) {
  const name = typeof session?.name === "string" ? session.name.trim() : "";
  if (name) return name;
  const first = typeof session?.firstMessage === "string" ? session.firstMessage : "";
  return first.split("\n")[0].trim();
}

/** Pi's rename rule: 1-200 Unicode scalar values after trimming. */
export function isValidSessionName(name) {
  const trimmed = typeof name === "string" ? name.trim() : "";
  const length = [...trimmed].length;
  return length >= 1 && length <= MAX_NAME_CODE_POINTS;
}

/**
 * The host's per-path delete result, read the strict way: a path counts as
 * deleted only when the host reported a deletion AND did not list it as
 * running, rejected or indeterminate. Anything else is a failure the user must
 * see, never a silent row removal.
 */
export function deleteOutcome(result, filePath) {
  if (!result || typeof result !== "object") return { ok: false, reason: "failed" };
  if (result.indeterminate === true) return { ok: false, reason: "indeterminate" };
  const running = Array.isArray(result.running) ? result.running : [];
  if (running.includes(filePath)) return { ok: false, reason: "running" };
  const errors = Array.isArray(result.errors) ? result.errors : [];
  if (errors.includes(filePath)) return { ok: false, reason: "failed" };
  const deleted = Number(result.deleted ?? 0);
  return deleted > 0 ? { ok: true } : { ok: false, reason: "failed" };
}

function byLatest(left, right) {
  const leftTime = Number(left?.mtime ?? 0);
  const rightTime = Number(right?.mtime ?? 0);
  if (leftTime !== rightTime) return rightTime - leftTime;
  return String(left?.filePath ?? "").localeCompare(String(right?.filePath ?? ""));
}

/**
 * @param {{
 *   root: HTMLElement,
 *   t: (key: string, params?: object) => string,
 *   listSessions: (workspaceId: string) => Promise<{sessions?: object[], dirName?: string|null, historyIncomplete?: boolean}>,
 *   discoverHistory?: (workspaceId: string) => Promise<{complete?: boolean}>, // native only
 *   renameSession: (filePath: string, name: string) => Promise<unknown>,
 *   deleteSession: (filePaths: string[]) => Promise<object>,
 *   onOpen: (session: object) => void,
 *   canManage?: boolean,
 *   formatTime?: (value: unknown) => string,
 * }} options
 */
export function createOpenSessionDialog({
  root,
  t,
  listSessions,
  discoverHistory = null,
  renameSession,
  deleteSession,
  onOpen,
  canManage = true,
  // The sidebar's own relative-time rule, so a row reads the same here as in
  // the session list (same `mtime`/`timestamp` fields, same localized wording).
  formatTime = formatSessionTime,
}) {
  let state = null;
  let generation = 0;
  let renameState = null;
  let deleteState = null;

  const visible = () => {
    if (!state) return [];
    const query = state.query.trim().toLowerCase();
    return (
      state.sessions
        // A tab may still be keyed by the provisional runtime id while the file is
        // already open, so the file path is an equal filter — otherwise the same
        // session is offered for "opening" twice.
        .filter((item) => !state.openIds.has(item.id))
        .filter((item) => !item?.filePath || !state.openFiles.has(item.filePath))
        .filter((item) => (query ? sessionTitle(item).toLowerCase().includes(query) : true))
        .sort(byLatest)
    );
  };

  const emptyReason = () => {
    // An unreadable or interrupted scan is NEVER "no history".
    if (state.incomplete) return "incomplete";
    if (state.sessions.length === 0) {
      return state.dirName === null ? "bucket-unknown" : "no-history";
    }
    if (state.query.trim()) return "no-match";
    return "all-open";
  };

  // ── modal surfaces ──────────────────────────────────────────────────────
  // Each dialog is a <dialog> in the shared root. The shell behind it is made
  // inert by the shared modal manager, so the project sidebar cannot be
  // clicked or tabbed to while one of these is open.
  function createModal(className) {
    const dialogEl = document.createElement("dialog");
    dialogEl.className = `tabs-modal ${className}`;
    const content = document.createElement("div");
    content.className = "tabs-modal-content";
    dialogEl.appendChild(content);
    root.appendChild(dialogEl);
    return { dialogEl, content };
  }

  function arm(
    entry,
    { initialFocus = null, restoreFocusTo = null, onCancel = null, nest = false },
  ) {
    // Native modality in the app WebView; the shared manager supplies the
    // focus trap, inert background and Escape path in both cases.
    entry.dialogEl.showModal?.();
    if (!entry.dialogEl.open) entry.dialogEl.setAttribute("open", "");
    entry.dialogEl.addEventListener("click", (event) => {
      if (event.target === entry.dialogEl) onCancel?.();
    });
    entry.dialogEl.addEventListener("cancel", (event) => {
      event.preventDefault();
      onCancel?.();
    });
    manageModalDialog(entry.dialogEl, {
      owner: MODAL_OWNER,
      nest,
      initialFocus,
      restoreFocusTo,
      onCancel,
    });
  }

  function drop(entry) {
    manageModalDialog(null, { owner: MODAL_OWNER });
    if (typeof entry.dialogEl.close === "function") entry.dialogEl.close();
    entry.dialogEl.remove();
  }

  // ── chrome: created once per open() so the search field keeps focus ──────
  function buildChrome() {
    const entry = createModal("tabs-modal-open");
    const panel = document.createElement("div");
    panel.className = "tabs-open-panel";

    const header = document.createElement("div");
    header.className = "tabs-open-header";
    const title = document.createElement("h3");
    title.className = "tabs-open-heading";
    title.id = "tabs-open-title";
    title.textContent = t("tabs.openTitle");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tabs-open-close";
    close.dataset.action = "close";
    close.setAttribute("aria-label", t("tabs.openClose"));
    close.textContent = "×";
    close.addEventListener("click", () => dialog.close());
    header.append(title, close);

    const input = document.createElement("input");
    input.type = "search";
    input.className = "tabs-open-search";
    input.placeholder = t("tabs.openSearchPlaceholder");
    input.setAttribute("aria-label", t("tabs.openSearchPlaceholder"));
    // The dialog is rebuilt per open() and removed on drop(), so the guard
    // listeners die with this node; no explicit teardown is needed.
    guardComposerArrowInsertion(input);
    input.addEventListener("input", () => {
      state.query = input.value;
      state.page = 1;
      renderBody();
    });

    const body = document.createElement("div");
    body.className = "tabs-open-body";

    // One persistent error slot: delete failures must stay visible while the
    // list keeps its nodes and scroll position.
    const errorSlot = document.createElement("p");
    errorSlot.className = "tabs-open-error";
    errorSlot.hidden = true;

    // A partial read is a persistent notice: it must stay visible while the
    // user scrolls/pages the rows that DID load, not just in the empty state.

    panel.append(header, input, body, errorSlot);
    entry.content.appendChild(panel);
    entry.dialogEl.setAttribute("aria-labelledby", title.id);
    return { ...entry, panel, input, body, errorSlot };
  }

  const setBodyBlock = (kind) => {
    if (state.block === kind) return;
    state.block = kind;
    state.chrome.body.textContent = "";
  };

  function renderBody() {
    if (!state) return;
    const { body, input, errorSlot } = state.chrome;
    errorSlot.hidden = !state.error;
    errorSlot.textContent = state.error ? String(state.error) : "";
    // Never rewrite the search field while the user is typing in it.
    if (input.value !== state.query && document.activeElement !== input) {
      input.value = state.query;
    }

    if (state.load === "loading") {
      setBodyBlock("loading");
      body.appendChild(note("tabs-open-loading", t("tabs.openLoading"), "tabs-open-loading"));
      return;
    }
    if (state.load === "error") {
      setBodyBlock("error");
      body.appendChild(errorLine(state.error));
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "tabs-open-retry";
      retry.dataset.action = "retry";
      retry.textContent = t("tabs.openRetry");
      retry.addEventListener("click", () => {
        void dialog.reload();
      });
      body.appendChild(retry);
      return;
    }

    const matches = visible();
    if (matches.length === 0) {
      setBodyBlock(`empty:${emptyReason()}`);
      const empty = document.createElement("p");
      empty.className = "tabs-open-empty";
      empty.dataset.reason = emptyReason();
      empty.textContent =
        emptyReason() === "incomplete" ? "" : t(`tabs.openEmpty.${emptyReason()}`);
      body.appendChild(empty);
      return;
    }

    if (!state.block?.startsWith("list")) {
      state.block = "list";
      body.textContent = "";
      state.list = document.createElement("div");
      state.list.className = "tabs-open-list";
      body.appendChild(state.list);
      const more = document.createElement("button");
      more.type = "button";
      more.className = "tabs-open-more";
      more.textContent = t("tabs.openMore");
      more.addEventListener("click", () => {
        state.page += 1;
        renderBody();
      });
      state.more = more;
      body.appendChild(more);
      state.rows = new Map();
    }

    const shown = matches.slice(0, state.page * OPEN_PAGE_SIZE);
    const seen = new Set();
    // Reconcile in place: existing rows keep their nodes (and the scroll
    // position), new pages are appended, vanished sessions are removed.
    shown.forEach((item, index) => {
      seen.add(item.id);
      let entry = state.rows.get(item.id);
      if (!entry) {
        entry = createRow(item);
        state.rows.set(item.id, entry);
      }
      updateRow(entry, item);
      const atIndex = state.list.children[index];
      if (atIndex !== entry.element) state.list.insertBefore(entry.element, atIndex ?? null);
    });
    for (const [id, entry] of state.rows) {
      if (seen.has(id)) continue;
      entry.element.remove();
      state.rows.delete(id);
    }
    const hasMore = matches.length > shown.length;
    if (!hasMore) {
      state.more?.remove();
      state.more = null;
    } else if (!state.more) {
      // The control is recreated when a page change brings more results back
      // (removing it on the last page keeps "no more results" unambiguous).
      const more = document.createElement("button");
      more.type = "button";
      more.className = "tabs-open-more";
      more.textContent = t("tabs.openMore");
      more.addEventListener("click", () => {
        state.page += 1;
        renderBody();
      });
      state.more = more;
      body.appendChild(more);
    } else {
      state.more.textContent = t("tabs.openMore");
    }
    state.chrome.body.dataset.loaded = String(shown.length);
  }

  function note(className, text, datasetKey) {
    const element = document.createElement("p");
    element.className = className;
    element.textContent = text;
    if (datasetKey) element.dataset.block = datasetKey;
    return element;
  }

  function errorLine(message) {
    const error = document.createElement("p");
    error.className = "tabs-open-error";
    error.textContent = message ?? t("tabs.deleteFailed");
    return error;
  }

  /** Prototype row action: an icon button that names its own session. */
  function rowAction(action, icon) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tabs-open-row-action";
    button.dataset.action = action;
    const glyph = createIcon(icon, { size: 15 });
    if (glyph) button.appendChild(glyph);
    return button;
  }

  function createRow(item) {
    const element = document.createElement("div");
    element.className = "tabs-open-row";
    element.dataset.sessionId = item.id;

    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "tabs-open-title";
    // Resolve the live record at click time: after a rename the closure's item
    // would still carry the old title.
    openButton.addEventListener("click", () => {
      const fresh = state.sessions.find((entry) => entry.id === item.id) ?? item;
      onOpen(fresh);
    });
    element.appendChild(openButton);

    // Last-updated label: the row's own recorded time, nothing inferred.
    const time = document.createElement("span");
    time.className = "tabs-open-time";
    element.appendChild(time);

    const actions = document.createElement("div");
    actions.className = "tabs-open-row-actions";
    // Rename and permanent delete are host control ops; a shell that cannot
    // run them renders neither entry (it still opens and switches).
    if (canManage) {
      // Two separate buttons, as in the prototype: a pencil and a trash, each
      // naming its own session. Text-only labels read as one control and had no
      // per-row accessible name.
      const rename = rowAction("rename", "pencil");
      const remove = rowAction("delete", "trash-2");
      rename.addEventListener("click", () => openRename(item, rename));
      remove.addEventListener("click", () => openDelete(item, remove));
      actions.append(rename, remove);
    }
    element.appendChild(actions);

    return {
      element,
      openButton,
      time,
      actions,
      renameButton: actions.querySelector('[data-action="rename"]'),
      deleteButton: actions.querySelector('[data-action="delete"]'),
    };
  }

  function updateRow(entry, item) {
    const title = sessionTitle(item) || t("tabs.untitled");
    entry.openButton.textContent = title;
    // An absent or unparsable time renders nothing: an empty slot must not read
    // as "just now".
    const time = formatTime(item.mtime ?? item.timestamp);
    entry.time.textContent = time;
    entry.time.hidden = !time;
    // Each row action names its own session, and follows a rename.
    for (const [button, key] of [
      [entry.renameButton, "tabs.renameActionFor"],
      [entry.deleteButton, "tabs.deleteActionFor"],
    ]) {
      if (!button) continue;
      button.setAttribute("aria-label", t(key, { name: title }));
      button.title = t(key, { name: title });
    }
  }

  // ── rename: its own modal dialog ─────────────────────────────────────────
  function openRename(item, trigger) {
    if (!state || renameState) return;
    const entry = createModal("tabs-modal-rename");
    const title = document.createElement("h3");
    title.className = "tabs-modal-heading";
    title.textContent = t("tabs.renameTitle");

    const label = document.createElement("label");
    label.className = "tabs-modal-label";
    label.textContent = t("tabs.renameLabel");
    const input = document.createElement("input");
    input.type = "text";
    input.className = "tabs-modal-input";
    input.value = sessionTitle(item);
    label.htmlFor = "tabs-rename-input";
    input.id = "tabs-rename-input";

    const error = document.createElement("p");
    error.className = "tabs-modal-error";
    error.hidden = true;

    const actions = document.createElement("div");
    actions.className = "tabs-modal-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "tabs-modal-quiet";
    cancel.dataset.action = "rename-cancel";
    cancel.textContent = t("tabs.dialogCancel");
    const save = document.createElement("button");
    save.type = "button";
    save.className = "tabs-modal-primary";
    save.dataset.action = "rename-save";
    save.textContent = t("tabs.renameSave");
    actions.append(cancel, save);

    entry.content.append(title, label, input, error, actions);
    entry.dialogEl.setAttribute("aria-label", t("tabs.renameTitle"));

    renameState = { item, entry, input, save, error };
    cancel.addEventListener("click", () => closeRename());
    save.addEventListener("click", () => void submitRename());
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      void submitRename();
    });
    input.addEventListener("input", () => {
      error.hidden = true;
    });

    arm(entry, {
      nest: true,
      initialFocus: input,
      restoreFocusTo: trigger,
      onCancel: () => closeRename(),
    });
    input.select?.();
  }

  function closeRename() {
    const current = renameState;
    if (!current) return;
    renameState = null;
    drop(current.entry);
  }

  function showRenameError(message) {
    if (!renameState) return;
    renameState.error.hidden = false;
    renameState.error.textContent = message;
    renameState.input.focus();
  }

  async function submitRename() {
    const current = renameState;
    if (!current || !state) return;
    const next = current.input.value.trim();
    // The host enforces Pi's 1-200 Unicode scalar rule; refuse here so the
    // user sees it in the dialog instead of as a host error.
    if (!isValidSessionName(next)) {
      showRenameError(t("tabs.renameInvalid"));
      return;
    }
    current.save.disabled = true;
    const run = generation;
    const workspaceId = state.workspaceId;
    let failure = null;
    try {
      await renameSession(current.item.filePath, next);
    } catch (error) {
      failure = String(error?.message || error);
    }
    if (run !== generation || !state || state.workspaceId !== workspaceId) return;
    if (renameState !== current) return;
    if (failure) {
      current.save.disabled = false;
      showRenameError(failure);
      return;
    }
    state.sessions = state.sessions.map((entry) =>
      entry.id === current.item.id ? { ...entry, name: next } : entry,
    );
    closeRename();
    renderBody();
  }

  // ── permanent delete: its own confirm modal ──────────────────────────────
  function openDelete(item, trigger) {
    if (!state || deleteState) return;
    const entry = createModal("tabs-modal-delete");
    const title = document.createElement("h3");
    title.className = "tabs-modal-heading";
    title.textContent = t("tabs.deleteTitle");

    const copy = document.createElement("p");
    copy.className = "tabs-modal-copy";
    copy.textContent = t("tabs.deleteConfirm", {
      name: sessionTitle(item) || t("tabs.untitled"),
    });

    const warning = document.createElement("p");
    warning.className = "tabs-modal-warning";
    warning.textContent = t("tabs.deleteWarning");

    const actions = document.createElement("div");
    actions.className = "tabs-modal-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ui-button ui-button--secondary";
    cancel.dataset.action = "delete-cancel";
    cancel.textContent = t("tabs.dialogCancel");
    const confirm = document.createElement("button");
    confirm.type = "button";
    // Permanent delete is an irreversible confirm: the unified button
    // system reserves Danger-solid for exactly this final action
    // (docs/button-spec.md §4.1).
    confirm.className = "ui-button ui-button--danger-solid";
    confirm.dataset.action = "delete-confirm";
    confirm.textContent = t("tabs.deleteConfirmAction");
    actions.append(cancel, confirm);

    entry.content.append(title, copy, warning, actions);
    entry.dialogEl.setAttribute("aria-label", t("tabs.deleteTitle"));

    deleteState = { item, entry, confirm };
    cancel.addEventListener("click", () => closeDelete());
    confirm.addEventListener("click", () => void submitDelete());

    arm(entry, {
      nest: true,
      initialFocus: confirm,
      restoreFocusTo: trigger,
      onCancel: () => closeDelete(),
    });
  }

  function closeDelete() {
    const current = deleteState;
    if (!current) return;
    deleteState = null;
    drop(current.entry);
  }

  async function submitDelete() {
    const current = deleteState;
    if (!current || !state) return;
    current.confirm.disabled = true;
    const run = generation;
    const workspaceId = state.workspaceId;
    let failure = null;
    try {
      const result = await deleteSession([current.item.filePath]);
      const outcome = deleteOutcome(result, current.item.filePath);
      if (!outcome.ok) failure = outcome.reason;
    } catch (error) {
      failure = String(error?.message || error);
    }
    if (run !== generation || !state || state.workspaceId !== workspaceId) return;
    if (failure) {
      // The host refused (live runtime, indeterminate liveness, IO): close the
      // confirm, keep the row visible and say why in the list's error slot.
      closeDelete();
      state.error = t(`tabs.deleteFailedReason.${failure}`, { reason: failure });
      renderBody();
      return;
    }
    state.sessions = state.sessions.filter((entry) => entry.id !== current.item.id);
    closeDelete();
    state.error = null;
    renderBody();
  }

  const dialog = {
    /** @param {string[]|Set<string>} openSessionIds */
    async open({ workspaceId, openSessionIds = new Set(), openSessionFiles = new Set() } = {}) {
      // A second open (another project, or a reopen) replaces the surface; the
      // previous trigger must not capture the new dialog's focus.
      closeRename();
      closeDelete();
      if (state) {
        const previous = state.chrome;
        state = null;
        drop(previous);
      }
      const trigger = document.activeElement;
      generation += 1;
      state = {
        open: true,
        workspaceId,
        openIds: new Set(openSessionIds),
        openFiles: new Set(openSessionFiles),
        sessions: [],
        dirName: undefined,
        incomplete: false,
        query: "",
        page: 1,
        load: "loading",
        error: null,
        block: null,
        rows: new Map(),
      };
      state.chrome = buildChrome();
      renderBody();
      arm(state.chrome, {
        initialFocus: state.chrome.input,
        restoreFocusTo: () => (trigger?.isConnected ? trigger : null),
        onCancel: () => dialog.close(),
      });
      // Native shell: one complete, user-initiated scan before listing, so a
      // directory whose name cannot be derived from the path is still found.
      // The remote shell has no management face: it reads what is registered
      // and reports "possibly incomplete" instead.
      if (typeof discoverHistory === "function") {
        try {
          const discovery = await discoverHistory(workspaceId);
          if (state && state.workspaceId === workspaceId) {
            state.incomplete = discovery?.complete === false;
          }
        } catch {
          // A failed scan must not be presented as "no history".
          if (state && state.workspaceId === workspaceId) state.incomplete = true;
        }
      } else if (state && state.workspaceId === workspaceId && !canManage) {
        // A paired device has no scan face, so it cannot verify completeness:
        // say so instead of presenting the registered set as the whole truth.
        state.incomplete = true;
      }
      await dialog.reload();
    },
    async reload() {
      if (!state) return;
      const run = generation;
      const workspaceId = state.workspaceId;
      state.load = "loading";
      state.error = null;
      state.block = null;
      renderBody();
      let data = null;
      let failure = null;
      try {
        data = await listSessions(workspaceId);
      } catch (error) {
        failure = String(error?.message || error);
      }
      // A late answer for another project (or a reopened dialog) must never
      // overwrite the current one.
      if (run !== generation || !state || state.workspaceId !== workspaceId) return;
      if (failure) {
        state.load = "error";
        state.error = failure;
      } else {
        state.sessions = Array.isArray(data?.sessions) ? data.sessions : [];
        state.dirName = data?.dirName === undefined ? null : data.dirName;
        // The host also reports partial reads (unreadable directory or file).
        if (data?.historyIncomplete) state.incomplete = true;
        state.load = "ready";
      }
      state.block = null;
      renderBody();
    },
    close() {
      closeRename();
      closeDelete();
      if (!state) return;
      generation += 1;
      const chrome = state.chrome;
      state = null;
      drop(chrome);
    },
    isOpen() {
      return Boolean(state?.open);
    },
  };
  return dialog;
}
