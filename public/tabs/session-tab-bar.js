// ABOUTME: Renders the session tab bar: name + runtime status per tab, x only when closable.
// ABOUTME: The controller confirms before stopping a working runtime.

const STATUS_STATE = {
  working: "working",
  idle: "idle",
  unread: "unread",
  // Dr. Lin 2026-11-30: a final failure and a request that waits for the user
  // are their own lights, not another shade of "finished".
  failed: "failed",
  waiting: "waiting",
  // `unknown`: the state could not be confirmed. It is a light of its own so a
  // tab never reads as idle just because nothing could be proven (spec §2.2.4).
  unknown: "unknown",
};

/**
 * @param {{
 *   root: HTMLElement,
 *   t: (key: string, params?: object) => string,
 *   onActivate: (sessionId: string) => void,
 *   onClose: (sessionId: string) => void,
 *   onOpen: () => void,
 *   onNew: () => void,
 * }} options
 */
export function createSessionTabBar({ root, t, onActivate, onClose, onOpen, onNew }) {
  function actionButton(action, labelKey) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chat-tab-action";
    button.dataset.action = action;
    button.textContent = t(labelKey);
    return button;
  }

  function renderEmpty() {
    const empty = document.createElement("div");
    empty.className = "chat-tabs-empty";
    const text = document.createElement("p");
    text.className = "chat-tabs-empty-text";
    text.textContent = t("tabs.empty");
    empty.appendChild(text);
    const actions = document.createElement("div");
    actions.className = "chat-tabs-empty-actions";
    const open = actionButton("open", "tabs.openAction");
    open.addEventListener("click", () => onOpen());
    const create = actionButton("new", "tabs.newAction");
    create.addEventListener("click", () => onNew());
    actions.append(open, create);
    empty.appendChild(actions);
    root.appendChild(empty);
  }

  function renderTab({ tab, active, status, canClose, mirrored }) {
    const item = document.createElement("div");
    item.className = "chat-tab-item";
    item.classList.toggle("active", active);
    item.dataset.sessionId = tab.sessionId;

    const main = document.createElement("div");
    main.className = "chat-tab";
    main.setAttribute("role", "tab");
    main.tabIndex = active ? 0 : -1;
    main.setAttribute("aria-selected", String(active));
    main.dataset.sessionId = tab.sessionId;
    if (tab.unavailable) main.dataset.unavailable = "true";

    const dot = document.createElement("span");
    dot.className = "chat-tab-status";
    dot.dataset.state = STATUS_STATE[status] ?? "none";
    dot.setAttribute("aria-label", t(`tabs.status.${dot.dataset.state}`));
    dot.title = t(`tabs.status.${dot.dataset.state}`);
    main.appendChild(dot);

    const label = document.createElement("span");
    label.className = "chat-tab-label";
    label.textContent = tab.title || t("tabs.untitled");
    main.appendChild(label);

    const activate = () => {
      // An unavailable tab stays clickable: selecting it is the documented
      // retry after a failed restore, including when it is already active.
      // A mirrored tab is a take-back (§6): the active one included, since
      // clicking it is the user's way back to control.
      if (active && !tab.unavailable && !mirrored) return;
      onActivate(tab.sessionId);
    };
    main.addEventListener("click", activate);
    main.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      activate();
    });
    item.appendChild(main);

    // A shell without exact-stop capability cannot offer a real close path.
    if (canClose) {
      const close = document.createElement("button");
      close.type = "button";
      close.className = "chat-tab-close";
      close.setAttribute("aria-label", t("tabs.closeAction", { name: label.textContent }));
      close.title = t("tabs.closeAction", { name: label.textContent });
      close.addEventListener("click", (event) => {
        event.stopPropagation();
        onClose(tab.sessionId);
      });
      item.appendChild(close);
    }

    root.appendChild(item);
  }

  return {
    /**
     * @param {{
     *   tabs: Array<{sessionId: string, title?: string, unavailable?: boolean}>,
     *   activeSessionId: string|null,
     *   statusBySessionId: Record<string, "working"|"unread"|"failed"|"waiting"|"idle">,
     *   canClose?: boolean,
     *   mirrored?: boolean,
     * }} view
     */
    render({
      tabs = [],
      activeSessionId = null,
      statusBySessionId = {},
      canClose = true,
      mirrored = false,
    } = {}) {
      root.textContent = "";
      // The banner needs its own row above the tabs (style.css).
      root.classList.toggle("mirrored", mirrored);
      if (tabs.length === 0) {
        renderEmpty();
        return;
      }
      // Design §7: a mirror says whose control it lost, and offers the way back.
      if (mirrored) {
        const banner = document.createElement("div");
        banner.className = "tabs-mirror-banner";
        banner.setAttribute("role", "status");
        const text = document.createElement("span");
        text.textContent = t("workspace.controlTakenOver");
        // Dr. Lin 2026-12-10: activation itself takes the project back, so the
        // banner only says what happened and how it comes back — no button.
        const hint = document.createElement("span");
        hint.className = "tabs-mirror-hint";
        hint.textContent = t("workspace.focusToTakeBack");
        banner.append(text, hint);
        root.appendChild(banner);
      }
      const list = document.createElement("div");
      list.className = "chat-tab-list";
      list.setAttribute("role", "tablist");
      for (const tab of tabs) {
        const status = statusBySessionId[tab.sessionId] ?? null;
        renderTab({
          tab,
          active: tab.sessionId === activeSessionId,
          status,
          // P6: a running turn is not closable, so no close control is drawn.
          canClose: canClose && status !== STATUS_STATE.working,
          mirrored: Boolean(mirrored),
        });
      }
      root.appendChild(list);

      const actions = document.createElement("div");
      actions.className = "chat-tab-actions";
      const open = actionButton("open", "tabs.openAction");
      open.addEventListener("click", () => onOpen());
      const create = actionButton("new", "tabs.newAction");
      create.addEventListener("click", () => onNew());
      actions.append(open, create);
      root.appendChild(actions);
    },
  };
}
