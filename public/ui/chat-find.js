// ABOUTME: In-conversation find bar (Cmd/Ctrl+F): scans the already-rendered
// ABOUTME: transcript and paints matches with the CSS Custom Highlight API.
// ABOUTME: Never wraps text nodes in DOM elements — the transcript is streaming.

import { t } from "../i18n.js";
import { setButtonIcon } from "../icons.js";

/** Highlight registries: every match, plus the current one painted louder. */
export const MATCH_HIGHLIGHT = "chat-find";
export const CURRENT_HIGHLIGHT = "chat-find-current";

// Cap: a one-letter query over a long transcript would otherwise build
// unbounded Ranges. Raise it (or scan lazily) if that ceiling is hit.
const MAX_MATCHES = 1000;

/** CSS Custom Highlight API (Chromium 105+, Safari 17.2+). */
export function highlightsSupported() {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

function isTypingTarget(element) {
  const tag = element?.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || Boolean(element?.isContentEditable);
}

/**
 * ChatFind owns the find bar DOM and the match Ranges. `host` is where the bar
 * lives (the chat column), `scope` is what gets scanned (#messages). Both are
 * plain elements — the module never touches message rendering.
 */
export class ChatFind {
  constructor({ host, scope } = {}) {
    this.host = host || null;
    this.scope = scope || null;
    this.root = null;
    this.input = null;
    this.count = null;
    this.matches = [];
    this.index = 0;
    this.previousFocus = null;
    this._onKeydown = (event) => this._handleShortcut(event);
  }

  mount() {
    if (!this.host || this.root) return;

    this.root = document.createElement("div");
    this.root.className = "chat-find hidden";
    this.root.dataset.chatFind = "";
    this.root.setAttribute("role", "search");

    this.input = document.createElement("input");
    this.input.type = "text";
    this.input.className = "chat-find-input";
    this.input.addEventListener("input", () => this._scan());
    this.input.addEventListener("keydown", (event) => this._inputKeydown(event));

    this.count = document.createElement("span");
    this.count.className = "chat-find-count";
    this.count.setAttribute("aria-live", "polite");
    this.count.setAttribute("aria-atomic", "true");

    this.prevButton = document.createElement("button");
    this.prevButton.type = "button";
    this.prevButton.className = "chat-find-btn";
    setButtonIcon(this.prevButton, "arrow-up", { size: 14 });
    this.prevButton.addEventListener("click", () => this._step(-1));

    this.nextButton = document.createElement("button");
    this.nextButton.type = "button";
    this.nextButton.className = "chat-find-btn";
    setButtonIcon(this.nextButton, "arrow-down", { size: 14 });
    this.nextButton.addEventListener("click", () => this._step(1));

    this.closeButton = document.createElement("button");
    this.closeButton.type = "button";
    this.closeButton.className = "chat-find-btn";
    setButtonIcon(this.closeButton, "x", { size: 14 });
    this.closeButton.addEventListener("click", () => this.close());

    this.root.append(this.input, this.count, this.prevButton, this.nextButton, this.closeButton);
    this.host.appendChild(this.root);
    this.applyLocale();
    document.addEventListener("keydown", this._onKeydown);
  }

  isOpen() {
    return Boolean(this.root) && !this.root.classList.contains("hidden");
  }

  open() {
    if (!this.root) return;
    if (!this.isOpen()) {
      this.previousFocus = document.activeElement;
      this.root.classList.remove("hidden");
    }
    this.input.focus();
    this.input.select();
    this._scan();
  }

  close() {
    if (!this.root) return;
    const wasOpen = this.isOpen();
    this.root.classList.add("hidden");
    this._clearHighlights();
    this.matches = [];
    this.index = 0;
    this.count.textContent = "";
    if (wasOpen && this.previousFocus?.isConnected) this.previousFocus.focus();
    this.previousFocus = null;
  }

  /** Refresh translatable strings after a locale switch. */
  applyLocale() {
    if (!this.root) return;
    this.input.placeholder = t("chatFind.placeholder");
    this.input.setAttribute("aria-label", t("chatFind.placeholder"));
    this.prevButton.title = t("terminal.searchPrevious");
    this.prevButton.setAttribute("aria-label", t("terminal.searchPrevious"));
    this.nextButton.title = t("terminal.searchNext");
    this.nextButton.setAttribute("aria-label", t("terminal.searchNext"));
    this.closeButton.title = t("terminal.searchClose");
    this.closeButton.setAttribute("aria-label", t("terminal.searchClose"));
    this._renderCount();
  }

  destroy() {
    document.removeEventListener("keydown", this._onKeydown);
    this._clearHighlights();
    this.root?.remove();
    this.root = null;
    this.input = null;
    this.count = null;
  }

  _handleShortcut(event) {
    if (!highlightsSupported()) return;
    if (event.key !== "f" && event.key !== "F") return;
    if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;

    // Re-pressing the shortcut while the bar owns focus keeps it there and
    // hands the whole query back as a selection, like a native find bar.
    if (this.isOpen() && document.activeElement === this.input) {
      event.preventDefault();
      this.input.select();
      return;
    }

    const active = document.activeElement;
    // Composer/inputs keep the browser's own find; the terminal panel owns its
    // own Cmd+F bar, so both must never open at once.
    if (isTypingTarget(active) || active?.closest?.(".terminal-panel")) return;

    event.preventDefault();
    this.open();
  }

  _inputKeydown(event) {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      this._step(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.close();
    }
  }

  /** Rescan the transcript and repaint. Called on every query/navigation step. */
  _scan() {
    this.matches = [];
    this.index = 0;
    const term = this.input?.value ?? "";
    if (term && this.scope) {
      const needle = term.toLowerCase();
      const walker = document.createTreeWalker(this.scope, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) =>
          node.parentElement?.closest(".chat-find, script, style")
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT,
      });
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        // Matches stay inside one text node: a phrase split across elements
        // (bold mid-word) is not found. Wrapping nodes to fix that would break
        // streaming updates.
        const text = node.nodeValue.toLowerCase();
        let from = text.indexOf(needle);
        while (from !== -1 && this.matches.length < MAX_MATCHES) {
          const range = document.createRange();
          range.setStart(node, from);
          range.setEnd(node, from + needle.length);
          this.matches.push(range);
          from = text.indexOf(needle, from + needle.length);
        }
        if (this.matches.length >= MAX_MATCHES) break;
      }
    }
    this._paint();
  }

  _step(delta) {
    if (!this.matches.length) return;
    this.index = (this.index + delta + this.matches.length) % this.matches.length;
    this._paint();
  }

  _paint() {
    if (highlightsSupported()) {
      CSS.highlights.set(MATCH_HIGHLIGHT, new Highlight(...this.matches));
      const current = this.matches[this.index];
      if (current) {
        CSS.highlights.set(CURRENT_HIGHLIGHT, new Highlight(current));
        const node = current.startContainer;
        const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        element?.scrollIntoView?.({ block: "center" });
      } else {
        CSS.highlights.delete(CURRENT_HIGHLIGHT);
      }
    }
    this._renderCount();
  }

  _renderCount() {
    if (!this.count) return;
    if (!this.input?.value) {
      this.count.textContent = "";
      return;
    }
    this.count.textContent = this.matches.length
      ? `${this.index + 1}/${this.matches.length}`
      : t("chatFind.noResults");
  }

  _clearHighlights() {
    if (!highlightsSupported()) return;
    CSS.highlights.delete(MATCH_HIGHLIGHT);
    CSS.highlights.delete(CURRENT_HIGHLIGHT);
  }
}
