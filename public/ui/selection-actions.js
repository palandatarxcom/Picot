// ABOUTME: Floating Copy / Add-to-chat bar for text selected inside chat answers and tool output.
// ABOUTME: Owns selection gating, placement, copy and the selection-insert event; never the composer.

import { t } from "../i18n.js";

// Answers and tool output only — the reader's own messages keep the native
// selection UX (copy via Cmd-C, edit-resend via the message toolbar).
const SELECTABLE_SELECTOR = ".message.assistant .message-content, .tool-output";
// Code context: anything inside a fenced block or a tool output reads as code.
const CODE_SELECTOR = "pre, .tool-output";
const EDGE_GAP_PX = 8;
const COPIED_MS = 2000;
const CLOSE_AFTER_INSERT_MS = 600;

function elementOf(node) {
  return node?.nodeType === 1 ? node : node?.parentElement;
}

/** Composer-ready draft text for a selection, or null when nothing usable is selected. */
export function formatSelection(selection, container) {
  const text = selection.toString().replace(/\s+$/, "");
  if (!text.trim()) return null;
  const range = selection.getRangeAt(0);
  const host = elementOf(range.startContainer);
  if (!host?.closest?.(SELECTABLE_SELECTOR) || !container.contains(host)) return null;
  if (host.closest(CODE_SELECTOR)) return `\`\`\`\n${text}\n\`\`\``;
  return text
    .split("\n")
    .map((line) => `> ${line.trim()}`)
    .join("\n");
}

/** Insert text at the composer caret, keeping the existing draft and caret semantics. */
export function insertSelectionAtCaret(input, text) {
  if (!input || !text) return false;
  input.focus();
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  try {
    // setRangeText also repaints natively in WKWebView, unlike .value writes.
    input.setRangeText(text, start, end, "end");
  } catch {
    input.value = input.value.slice(0, start) + text + input.value.slice(end);
    input.selectionStart = input.selectionEnd = start + text.length;
  }
  // Drives app.js's composer listeners: auto-resize, draft save, send state.
  input.dispatchEvent(new Event("input"));
  return true;
}

/**
 * Mount the selection bar for one chat container. Returns { destroy }.
 * The bar lives on document.body so message-container clipping/clipping
 * transforms cannot crop it; placement uses the selection's client rect.
 */
export function setupSelectionActions({ container, document: doc = document } = {}) {
  if (!container) return { destroy() {} };
  const view = doc.defaultView;

  const bar = doc.createElement("div");
  bar.className = "selection-actions hidden";
  bar.setAttribute("role", "toolbar");
  const makeButton = (action) => {
    const element = doc.createElement("button");
    element.type = "button";
    element.className = "ui-button ui-button--sm ui-button--ghost selection-action";
    element.dataset.action = action;
    return element;
  };
  const copyButton = makeButton("copy");
  const addButton = makeButton("add-to-chat");
  bar.append(copyButton, addButton);
  doc.body.appendChild(bar);

  let timer = null;
  // { selected: text as copied, draft: formatted text for the composer }
  let current = null;

  const hide = () => {
    clearTimeout(timer);
    timer = null;
    copyButton.classList.remove("copied");
    addButton.classList.remove("copied");
    bar.classList.add("hidden");
    current = null;
  };

  const place = (rect) => {
    const maxLeft = Math.max(EDGE_GAP_PX, view.innerWidth - bar.offsetWidth - EDGE_GAP_PX);
    bar.style.left = `${Math.min(Math.max(EDGE_GAP_PX, rect.left), maxLeft)}px`;
    const above = rect.top - bar.offsetHeight - EDGE_GAP_PX;
    bar.style.top = `${above >= EDGE_GAP_PX ? above : rect.bottom + EDGE_GAP_PX}px`;
  };

  const show = () => {
    clearTimeout(timer);
    timer = null;
    copyButton.classList.remove("copied");
    addButton.classList.remove("copied");
    const selection = view.getSelection();
    const text = selection && !selection.isCollapsed ? formatSelection(selection, container) : null;
    if (!text) {
      hide();
      return;
    }
    current = { selected: selection.toString().replace(/\s+$/, ""), draft: text };
    copyButton.textContent = t("messages.copy");
    copyButton.setAttribute("aria-label", t("messages.copy"));
    addButton.textContent = t("messages.addToChat");
    addButton.setAttribute("aria-label", t("messages.addToChat"));
    bar.classList.remove("hidden");
    const range = selection.getRangeAt(0);
    // jsdom (tests) has no Range.getBoundingClientRect; the bar stays unplaced there.
    if (typeof range.getBoundingClientRect === "function") place(range.getBoundingClientRect());
  };

  const writeClipboard = (text) => {
    if (navigator.clipboard) return navigator.clipboard.writeText(text);
    const scratch = doc.createElement("textarea");
    scratch.value = text;
    scratch.style.cssText = "position:fixed;left:-9999px";
    doc.body.appendChild(scratch);
    scratch.select();
    doc.execCommand?.("copy");
    scratch.remove();
    return Promise.resolve();
  };

  const onCopy = () => {
    if (!current) return;
    writeClipboard(current.selected).then(
      () => {
        copyButton.textContent = t("messages.copied");
        copyButton.classList.add("copied");
        clearTimeout(timer);
        timer = setTimeout(() => {
          copyButton.textContent = t("messages.copy");
          copyButton.classList.remove("copied");
        }, COPIED_MS);
      },
      // A refused clipboard write must not claim success; just drop the bar.
      () => hide(),
    );
  };

  const onAdd = () => {
    if (!current) return;
    doc.dispatchEvent(new CustomEvent("selection-insert", { detail: { text: current.draft } }));
    // The inserted draft is the real feedback; a short flash, then close.
    addButton.classList.add("copied");
    clearTimeout(timer);
    timer = setTimeout(hide, CLOSE_AFTER_INSERT_MS);
  };

  const onPointerDown = (event) => {
    if (!bar.contains(event.target)) hide();
  };
  const onKeyDown = (event) => {
    if (event.key === "Escape") hide();
  };

  // Keep the document selection (and thus the bar) alive when the bar is
  // pressed: without this, mousedown collapses the selection before click lands.
  bar.addEventListener("mousedown", (event) => event.preventDefault());
  bar.addEventListener("click", (event) => {
    const action = event.target.closest?.("[data-action]")?.dataset.action;
    if (action === "copy") onCopy();
    if (action === "add-to-chat") onAdd();
  });
  doc.addEventListener("selectionchange", show);
  container.addEventListener("mouseup", show);
  doc.addEventListener("mousedown", onPointerDown);
  doc.addEventListener("keydown", onKeyDown);
  view.addEventListener("scroll", hide, true);

  return {
    destroy() {
      clearTimeout(timer);
      doc.removeEventListener("selectionchange", show);
      container.removeEventListener("mouseup", show);
      doc.removeEventListener("mousedown", onPointerDown);
      doc.removeEventListener("keydown", onKeyDown);
      view.removeEventListener("scroll", hide, true);
      bar.remove();
    },
  };
}
