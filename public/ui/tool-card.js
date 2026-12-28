// ABOUTME: Renders collapsible tool execution cards, result summaries, previews and media.
// ABOUTME: Uses container-level event delegation and lazy details/highlighting per card.

import { createFileTypeIcon } from "../file-type-icons.js";
import { onLocaleChange, t } from "../i18n.js";
import { setButtonIcon } from "../icons.js";
import { createScrollOwner } from "../session/scroll-ownership.js";
import { showContextMenu } from "../workspace/file-context-menu.js";
import {
  classifyDiffLines,
  clipDisplayText,
  extractFullText,
  formatArgsJson,
  isProjectionTruncated,
  PREVIEW_LIMITS,
  projectToolView,
} from "./tool-preview.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const INTERACTIVE_SELECTOR = "button, a, input, textarea, select";

function filePathFromArgs(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of ["path", "file_path", "filePath"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  return new Promise((resolve) => {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.cssText = "position:fixed;left:-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
    resolve();
  });
}

function flashCopied(button) {
  button.classList.add("copied");
  setTimeout(() => button.classList.remove("copied"), 1500);
}

function hintText(hint) {
  switch (hint?.type) {
    case "more":
      return t("tools.moreResults");
    case "limit":
      return t("tools.limitReached");
    case "truncated":
      return t("tools.outputTruncated");
    case "partial":
      return t("tools.partialOutput");
    case "page":
      return t("tools.pageNumber", { page: hint.page });
    default:
      return typeof hint?.text === "string" ? hint.text : "";
  }
}

function placeholderText(placeholder) {
  switch (placeholder?.reason) {
    case "tooLarge":
      return t("tools.imageTooLarge");
    case "totalLimit":
      return t("tools.imageTotalLimit");
    case "countLimit":
      return t("tools.imagesOmitted", {
        count: placeholder.count ?? 0,
        max: PREVIEW_LIMITS.maxMediaImages,
      });
    case "loadFailed":
      return t("tools.imageLoadFailed");
    default:
      return t("tools.imageInvalid");
  }
}

export class ToolCardRenderer {
  constructor(container, options = {}) {
    this.container = container;
    this.toolCards = new Map(); // toolCallId -> element
    this._states = new Map(); // toolCallId -> card state
    this._destroyed = false;
    this.scrollOwner = options.scrollOwner ?? createScrollOwner({ container });
    this._ownsScrollOwner = !options.scrollOwner;
    this.enableFileRefs = Boolean(options.enableFileRefs);
    this._highlightQueue = new Map(); // state -> token
    this._highlightFrameScheduled = false;
    this._themeEpoch = 0;

    this._onContainerClickToggle = (e) => {
      if (e.target.closest(INTERACTIVE_SELECTOR)) return;
      const trigger = e.target.closest(".tool-card-header, .tool-summary");
      if (!trigger) return;
      const card = trigger.closest(".tool-card");
      if (!card) return;
      this._toggleCard(card, { manual: true });
    };

    this._onContainerKeydown = (e) => {
      if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
      const header = e.target.closest(".tool-card-header");
      if (!header) return;
      if (e.target.closest(INTERACTIVE_SELECTOR)) return;
      e.preventDefault();
      const card = header.closest(".tool-card");
      if (card) this._toggleCard(card, { manual: true });
    };

    this._onContainerClickCopy = (e) => {
      const btn = e.target.closest(".copy-output-btn");
      if (!btn) return;
      e.stopPropagation();
      const card = btn.closest(".tool-card");
      const state = card ? this._states.get(card.dataset.toolCallId) : null;
      const text = (
        state ? this._copyTextFor(state) : card?.querySelector(".tool-output")?.textContent
      )?.trim();
      if (!text) return;
      copyText(text).then(() => flashCopied(btn));
    };

    this.container.addEventListener("click", this._onContainerClickToggle);
    this.container.addEventListener("click", this._onContainerClickCopy);
    this.container.addEventListener("keydown", this._onContainerKeydown);

    this._previewFile = (path) => {
      this.container?.dispatchEvent(
        new CustomEvent("previewfile", { bubbles: true, detail: { path } }),
      );
    };
    this._onContainerClickFileRef = (e) => {
      const btn = e.target.closest(".tool-file-ref");
      if (!btn) return;
      e.stopPropagation();
      e.preventDefault();
      const path = btn.dataset.path;
      if (!path || !this.container) return;
      this._previewFile(path);
    };
    this._onContainerClickFileMenu = (e) => {
      const btn = e.target.closest(".tool-file-ref-menu");
      if (!btn) return;
      e.stopPropagation();
      e.preventDefault();
      const path = btn.dataset.path;
      if (!path) return;
      const rect = btn.getBoundingClientRect();
      showContextMenu({
        clientX: rect.left,
        clientY: rect.bottom,
        label: t("tools.fileActions"),
        items: [
          {
            label: t("tools.copyPath"),
            onSelect: () => copyText(path).then(() => flashCopied(btn)),
          },
          { label: t("tools.openInPreview"), onSelect: () => this._previewFile(path) },
        ],
      });
      document.querySelector(".file-context-menu .context-menu-item")?.focus();
    };
    if (this.enableFileRefs) {
      this.container.addEventListener("click", this._onContainerClickFileRef);
      this.container.addEventListener("click", this._onContainerClickFileMenu);
    }

    this._onThemeChange = () => {
      if (this._destroyed || !this._states) return;
      this._themeEpoch += 1;
      for (const state of this._states.values()) {
        if (!state.alive || !state.model?.codePreview) continue;
        state.highlightToken += 1;
        this._scheduleHighlight(state);
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("picot-preview-editor-theme-change", this._onThemeChange);
    }

    this.unsubscribeLocaleChange = onLocaleChange(() => {
      if (!this.container || this._destroyed) return;
      for (const el of this.container.querySelectorAll(".tool-status[data-status]")) {
        el.textContent = t(`tools.${el.dataset.status}`);
      }
      for (const el of this.container.querySelectorAll(".copy-output-btn")) {
        const label = t("tools.copyOutput");
        el.title = label;
        el.setAttribute("aria-label", label);
      }
      for (const el of this.container.querySelectorAll(".tool-file-ref")) {
        const label = t("tools.openInPreview");
        el.title = label;
        const path = el.dataset.path || el.textContent;
        el.setAttribute("aria-label", `${label}: ${path}`);
      }
      for (const el of this.container.querySelectorAll(".tool-file-ref-menu")) {
        const label = t("tools.fileActions");
        el.title = label;
        el.setAttribute("aria-label", `${label}: ${el.dataset.path}`);
      }
      for (const state of this._states.values()) {
        if (!state.alive || !state.model) continue;
        this._renderSummary(state, state.model);
        this._renderMedia(state, state.model);
        if (state.model?.codePreview?.available) this._scheduleHighlight(state);
      }
    });
  }

  _createState(toolExecution, card, options = {}) {
    const toolCallId = toolExecution.toolCallId;
    const status = options.history ? "complete" : (toolExecution.status ?? "pending");
    const state = {
      toolCallId,
      toolName: toolExecution.toolName || "",
      args: toolExecution.args ?? {},
      card,
      status,
      phase: status,
      finalized: Boolean(options.history),
      finalSuccess: false,
      isError: !options.history && status === "error",
      rawResult: options.history ? undefined : toolExecution.result,
      partialResult: options.history ? undefined : toolExecution.partialResult,
      legacyOutput:
        typeof toolExecution.output === "string" &&
        toolExecution.partialResult === undefined &&
        toolExecution.result === undefined
          ? toolExecution.output
          : undefined,
      manualDisclosure: false,
      expanded: false,
      detailBuilt: false,
      model: null,
      modelVersion: 0,
      highlightToken: 0,
      refreshQueued: false,
      alive: true,
      history: Boolean(options.history),
      mediaHost: options.mediaHost || null,
      mediaGroup: null,
      previewCodeEls: [],
    };
    const mediaGroup = document.createElement("div");
    mediaGroup.className = "tool-media-group";
    mediaGroup.dataset.toolCallId = toolCallId || "";
    state.mediaGroup = mediaGroup;
    if (state.mediaHost) {
      state.mediaHost.appendChild(mediaGroup);
    } else {
      const ownHost = document.createElement("div");
      ownHost.className = "tool-media";
      ownHost.appendChild(mediaGroup);
      state.ownMediaHost = ownHost;
      card.appendChild(ownHost);
    }
    this._states.set(toolCallId, state);
    return state;
  }

  _buildCard(toolExecution, { history = false, targetContainer = null, options = {} } = {}) {
    const { toolCallId, toolName, args } = toolExecution;
    const status = history ? "complete" : (toolExecution.status ?? "pending");
    const expanded = !history && (status === "streaming" || status === "pending");

    const card = document.createElement("div");
    card.className = "tool-card";
    card.dataset.toolCallId = toolCallId || "";

    const header = document.createElement("div");
    header.className = "tool-card-header";
    header.setAttribute("role", "button");
    header.setAttribute("tabindex", "0");
    header.setAttribute("aria-expanded", String(expanded));

    const headerLeft = document.createElement("div");
    headerLeft.className = "tool-header-left";
    const chevron = this._createChevron(expanded);
    headerLeft.appendChild(chevron);

    const name = document.createElement("span");
    name.className = "tool-name";
    name.textContent = toolName;
    headerLeft.appendChild(name);
    const preview = this.getArgsPreview(toolName, args);
    if (preview) headerLeft.appendChild(this._createArgsPreview(preview, args));
    header.appendChild(headerLeft);

    const headerRight = document.createElement("div");
    headerRight.className = "tool-header-right";
    headerRight.appendChild(this._createCopyButton());
    const statusElement = document.createElement("div");
    statusElement.className = `tool-status ${status}`;
    statusElement.dataset.status = status;
    statusElement.textContent = t(`tools.${status}`);
    headerRight.appendChild(statusElement);
    header.appendChild(headerRight);

    const summary = document.createElement("div");
    summary.className = "tool-summary";
    summary.hidden = expanded;

    const body = document.createElement("div");
    body.className = `tool-card-body${expanded ? " expanded" : ""}`;

    card.append(header, summary, body);
    const host = targetContainer ?? this.container;
    if (host) host.appendChild(card);

    const state = this._createState({ ...toolExecution, status }, card, {
      history,
      mediaHost: options.mediaHost ?? null,
    });
    state.expanded = expanded;
    this.toolCards.set(toolCallId, card);
    if (history) {
      state.finalized = false;
    }
    this._refreshState(state, { initial: true });
    return { card, state };
  }

  createToolCard(toolExecution, targetContainer = null, options = {}) {
    const existing = this.toolCards.get(toolExecution.toolCallId);
    if (existing) {
      this.updateToolCard(toolExecution);
      return existing;
    }
    return this._buildCard(toolExecution, {
      history: false,
      targetContainer,
      options,
    }).card;
  }

  createHistoryCard(toolExecution, targetContainer = null, options = {}) {
    return this._buildCard(
      { ...toolExecution, status: "complete" },
      { history: true, targetContainer, options },
    ).card;
  }

  _createChevron(expanded = false) {
    const chevron = document.createElement("span");
    chevron.className = `tool-card-chevron${expanded ? " expanded" : ""}`;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("width", "8");
    svg.setAttribute("height", "8");
    svg.setAttribute("viewBox", "0 0 8 8");
    svg.setAttribute("fill", "currentColor");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", "M2 1l4 3-4 3z");
    svg.appendChild(path);
    chevron.appendChild(svg);
    return chevron;
  }

  _createCopyButton() {
    const copyButton = document.createElement("button");
    copyButton.className = "tool-action-btn copy-output-btn";
    const label = t("tools.copyOutput");
    copyButton.title = label;
    copyButton.setAttribute("aria-label", label);
    setButtonIcon(copyButton, "copy", { size: 13 });
    return copyButton;
  }

  _setStatus(state, status) {
    state.status = status;
    state.phase = status;
    const statusElement = state.card.querySelector(".tool-status");
    if (!statusElement) return;
    statusElement.className = `tool-status ${status}`;
    statusElement.dataset.status = status;
    statusElement.textContent = t(`tools.${status}`);
  }

  _toggleCard(card, { manual = true } = {}) {
    const state = this._states.get(card.dataset.toolCallId);
    if (!state?.alive) return;
    this._applyDisclosure(state, !state.expanded, { manual });
  }

  _applyDisclosure(state, expanded, { manual = false } = {}) {
    state.expanded = Boolean(expanded);
    if (manual) state.manualDisclosure = true;
    const card = state.card;
    const header = card.querySelector(".tool-card-header");
    const chevron = card.querySelector(".tool-card-chevron");
    const body = card.querySelector(".tool-card-body");
    const summary = card.querySelector(".tool-summary");
    body?.classList.toggle("expanded", state.expanded);
    chevron?.classList.toggle("expanded", state.expanded);
    if (header) header.setAttribute("aria-expanded", String(state.expanded));
    if (summary) summary.hidden = state.expanded;
    if (state.expanded) {
      this._maybeBuildDetails(state);
      if (state.detailBuilt) {
        this._syncRawDiff(state);
        this._updateDetailsText(state);
      }
    }
  }

  _maybeBuildDetails(state) {
    if (!state.expanded || state.detailBuilt) return;
    this._buildDetails(state);
  }

  _buildDetails(state) {
    if (state.detailBuilt) return;
    state.detailBuilt = true;
    const body = state.card.querySelector(".tool-card-body");
    if (!body) return;
    body.replaceChildren();
    const argsJson = formatArgsJson(state.args);
    if (argsJson) {
      const argsEl = document.createElement("div");
      argsEl.className = "tool-args";
      argsEl.textContent = argsJson;
      body.appendChild(argsEl);
    }
    const outputWrapper = document.createElement("div");
    outputWrapper.className = "tool-output-wrapper";
    const outputEl = document.createElement("div");
    outputEl.className = "tool-output";
    outputWrapper.appendChild(outputEl);
    body.appendChild(outputWrapper);
    this._syncRawDiff(state);
    this._updateDetailsText(state);
  }

  _rawDiffFor(state) {
    if (state.toolName !== "edit" || state.isError || !state.finalSuccess) return null;
    const result = state.rawResult;
    if (!result || typeof result !== "object") return null;
    // A projection-truncated page may hold only part of the diff; tinting a
    // partial diff would invent a change set, so keep it plain.
    if (isProjectionTruncated(state.args, result, result.details)) return null;
    const diff = result.details?.diff;
    return typeof diff === "string" ? diff : null;
  }

  _syncRawDiff(state) {
    if (!state.detailBuilt) return;
    const body = state.card.querySelector(".tool-card-body");
    if (!body) return;
    let rawEl = body.querySelector(".tool-diff-raw");
    const diff = this._rawDiffFor(state);
    if (diff === null) {
      rawEl?.remove();
      return;
    }
    if (!rawEl) {
      rawEl = document.createElement("pre");
      rawEl.className = "tool-diff-raw";
      body.appendChild(rawEl);
    }
    if (rawEl.dataset.diffRendered === diff) return;
    rawEl.replaceChildren(...this._renderDiffLines(diff));
    rawEl.dataset.diffRendered = diff;
  }

  /**
   * Render the raw diff as tinted inline lines. Each line keeps its text and
   * a real newline, so the element's textContent stays the diff verbatim;
   * only the sign decides the colour, and a diff Pi did not produce stays
   * plain.
   */
  _renderDiffLines(diff) {
    const classified = classifyDiffLines(diff);
    if (!classified) {
      const plain = document.createElement("span");
      plain.textContent = diff;
      return [plain];
    }
    const endsWithNewline = diff.endsWith("\n");
    return classified.map((line, index) => {
      const el = document.createElement("span");
      el.className = `tool-diff-line tool-diff-${line.kind}`;
      if (line.kind === "added" || line.kind === "removed") {
        const sign = document.createElement("span");
        sign.className = "tool-diff-sign";
        sign.textContent = line.text.charAt(0);
        el.append(sign, line.text.slice(1));
      } else {
        el.textContent = line.text;
      }
      // The newline between lines is real text, so the element's textContent
      // stays the diff verbatim; a diff without a trailing newline must not
      // grow one.
      if (index < classified.length - 1 || endsWithNewline) el.append("\n");
      return el;
    });
  }

  _activePayload(state) {
    if (state.finalized) {
      if (state.rawResult !== undefined && state.rawResult !== null) {
        return { payload: state.rawResult, legacy: undefined };
      }
      if (state.partialResult !== undefined && state.partialResult !== null) {
        return { payload: state.partialResult, legacy: undefined };
      }
      return { payload: undefined, legacy: state.legacyOutput };
    }
    if (state.partialResult !== undefined && state.partialResult !== null) {
      return { payload: state.partialResult, legacy: undefined };
    }
    if (state.rawResult !== undefined && state.rawResult !== null) {
      return { payload: state.rawResult, legacy: undefined };
    }
    return { payload: undefined, legacy: state.legacyOutput };
  }

  _fullTextFor(state) {
    const { payload, legacy } = this._activePayload(state);
    return extractFullText(payload, legacy);
  }

  _copyTextFor(state) {
    return this._fullTextFor(state);
  }

  _updateDetailsText(state) {
    if (!state.detailBuilt) return;
    const output = state.card.querySelector(".tool-output");
    if (!output) return;
    const text = this._fullTextFor(state);
    if (output.textContent !== text) output.textContent = text;
  }

  _refreshModel(state) {
    const { legacy } = this._activePayload(state);
    const result =
      state.rawResult !== undefined && state.rawResult !== null ? state.rawResult : undefined;
    const partialResult = result === undefined ? state.partialResult : undefined;
    return projectToolView({
      toolName: state.toolName,
      args: state.args,
      result,
      partialResult,
      legacyOutput: legacy,
      isError: state.isError,
      phase: state.phase,
      final: state.finalized && result !== undefined,
      success: state.finalSuccess,
    });
  }

  _updatePayloadFromToolExecution(state, toolExecution) {
    if (!toolExecution || typeof toolExecution !== "object") return;
    if (toolExecution.args !== undefined) state.args = toolExecution.args ?? {};
    if (typeof toolExecution.toolName === "string") state.toolName = toolExecution.toolName;
    const hasStructured =
      toolExecution.partialResult !== undefined || toolExecution.result !== undefined;
    if (typeof toolExecution.output === "string" && !hasStructured) {
      state.legacyOutput = toolExecution.output;
    }
    if (toolExecution.partialResult !== undefined) {
      state.partialResult = toolExecution.partialResult;
      state.legacyOutput = undefined;
    }
    if (toolExecution.result !== undefined) {
      state.rawResult = toolExecution.result;
    }
  }

  updateToolCard(toolExecution) {
    let card = this.toolCards.get(toolExecution.toolCallId);
    if (!card) {
      card = this.createToolCard(toolExecution);
      return;
    }
    const state = this._states.get(toolExecution.toolCallId);
    if (!state?.alive) return;
    if (state.finalized) return;
    this._updatePayloadFromToolExecution(state, toolExecution);
    const status = toolExecution.status ?? state.status;
    if (status === "error") state.isError = true;
    if (status) this._setStatus(state, status);
    if (state.toolName === "bash" && (status === "streaming" || status === "pending")) {
      this._scheduleRefresh(state);
    } else {
      this._refreshState(state);
    }
  }

  finalizeToolCard(toolCallId, result, isError) {
    const card = this.toolCards.get(toolCallId);
    const state = this._states.get(toolCallId);
    if (!card || !state?.alive) return;
    if (state.finalized) return;
    if (result !== undefined && result !== null) {
      state.rawResult = result;
      state.partialResult = undefined;
      state.legacyOutput = undefined;
    }
    state.finalized = true;
    state.isError = isError === true;
    state.finalSuccess = result !== undefined && result !== null && isError === false;
    this._setStatus(state, isError ? "error" : "complete");
    if (!isError && !state.manualDisclosure) {
      this._applyDisclosure(state, false);
    }
    this._refreshState(state);
  }

  addHistoryResult(toolCallId, result, isError) {
    const card = this.toolCards.get(toolCallId);
    const state = this._states.get(toolCallId);
    if (!card || !state?.alive) return;
    state.rawResult = result;
    state.finalized = true;
    state.isError = isError === true;
    state.finalSuccess = isError === false;
    if (isError) this._setStatus(state, "error");
    this._refreshState(state);
  }

  _scheduleRefresh(state) {
    if (!state.alive || this._destroyed) return;
    if (state.refreshQueued) return;
    state.refreshQueued = true;
    const run = () => {
      state.refreshQueued = false;
      if (!state.alive || this._destroyed) return;
      this._refreshState(state);
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  _refreshState(state, { initial = false } = {}) {
    if (!state.alive) return;
    const model = this._refreshModel(state);
    state.model = model;
    state.modelVersion += 1;
    state.highlightToken += 1;
    this._renderSummary(state, model);
    this._renderMedia(state, model);
    if (state.expanded && !initial) {
      this._maybeBuildDetails(state);
      if (state.detailBuilt) {
        this._syncRawDiff(state);
        this._updateDetailsText(state);
      }
    }
    if (model?.codePreview?.available) this._scheduleHighlight(state);
    // Only a live card follows the stream tail; history rebuilds must not
    // move the reader's viewport.
    this._followLiveCard(state);
  }

  _followLiveCard(state) {
    if (state.history || !state.alive || this._destroyed) return;
    this.scrollToBottom();
  }

  _renderSummary(state, model) {
    const summary = state.card.querySelector(".tool-summary");
    if (!summary) return;
    summary.replaceChildren();
    summary.hidden = state.expanded;
    state.previewCodeEls = [];
    if (!model) return;
    if (model.codePreview?.available) {
      this._renderCodePreviewSummary(state, summary, model.codePreview);
      return;
    }
    if (model.kind === "bash") {
      if (model.errorReason) {
        this._appendLine(summary, model.errorReason, "tool-error-reason");
      }
      for (const line of model.lines ?? []) this._appendLine(summary, line);
      this._appendHints(summary, model.hints, { labeled: false });
      return;
    }
    if (model.kind === "search") {
      for (const line of model.lines ?? []) this._appendLine(summary, line);
      if (model.zero === "grep") {
        this._appendLine(summary, t("tools.noMatches"), "tool-summary-zero");
      } else if (model.zero === "find") {
        this._appendLine(summary, t("tools.noFiles"), "tool-summary-zero");
      }
      if (model.count) {
        const countEl = document.createElement("div");
        countEl.className = "tool-summary-count";
        countEl.textContent = t("tools.searchLinesReturned", { count: model.count });
        summary.appendChild(countEl);
      }
      this._appendSearchHints(summary, model);
      return;
    }
    for (const line of model.lines ?? []) this._appendLine(summary, line);
    this._appendHints(summary, model.hints, { labeled: false });
  }

  _appendLine(summary, text, extraClass = "") {
    const line = document.createElement("div");
    line.className = `tool-summary-line${extraClass ? ` ${extraClass}` : ""}`;
    line.textContent = text;
    summary.appendChild(line);
  }

  _appendHints(summary, hints, { labeled = true } = {}) {
    if (!Array.isArray(hints) || hints.length === 0) return;
    const container = document.createElement("div");
    container.className = "tool-hints";
    if (labeled) {
      const label = document.createElement("span");
      label.className = "tool-hints-label";
      label.textContent = t("tools.hintsLabel");
      container.appendChild(label);
    }
    for (const hint of hints) {
      const text = typeof hint === "string" ? hint : hintText(hint);
      if (!text) continue;
      const item = document.createElement("span");
      item.className = "tool-hint";
      item.dataset.hintType = typeof hint === "string" ? "raw" : (hint.type ?? "raw");
      item.textContent = text;
      container.appendChild(item);
    }
    if (container.childElementCount > (labeled ? 1 : 0)) summary.appendChild(container);
  }

  _appendSearchHints(summary, model) {
    const hints = [];
    for (const raw of model.rawHints ?? []) hints.push({ type: "raw", text: raw });
    for (const hint of model.neutralHints ?? []) hints.push(hint);
    this._appendHints(summary, hints, { labeled: true });
  }

  _renderCodePreviewSummary(state, summary, codePreview) {
    const preview = document.createElement("div");
    preview.className = codePreview.wrap ? "tool-preview tool-preview-wrap" : "tool-preview";
    const rows = Array.isArray(codePreview.rows) ? codePreview.rows : [];
    state.previewCodeEls = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const rowEl = document.createElement("div");
      const kindClass =
        row.kind === "-"
          ? "diff-removed"
          : row.kind === "+"
            ? "diff-added"
            : row.kind === "gap"
              ? "diff-gap"
              : "diff-context";
      rowEl.className = `tool-preview-row ${kindClass}`;
      rowEl.dataset.kind = row.kind;
      rowEl.dataset.rowIndex = String(index);

      const marker = document.createElement("span");
      marker.className = "tool-preview-marker";
      marker.setAttribute("aria-hidden", "true");
      marker.textContent = row.kind === "gap" ? "" : row.kind;

      const number = document.createElement("span");
      number.className = "tool-preview-number";
      number.textContent = row.number ?? "";

      const code = document.createElement("span");
      code.className = "tool-preview-code";
      if (row.kind === "gap") code.textContent = "…";
      rowEl.append(marker, number, code);
      preview.appendChild(rowEl);
      state.previewCodeEls.push(code);
    }
    if (codePreview.empty && rows.length === 0) {
      const empty = document.createElement("div");
      empty.className = "tool-summary-line tool-preview-empty";
      empty.textContent = t("tools.zeroLines");
      preview.appendChild(empty);
    }
    if (codePreview.unknownRemainder) {
      const more = document.createElement("div");
      more.className = "tool-preview-more";
      more.textContent = t("tools.moreContent");
      preview.appendChild(more);
    } else if (codePreview.hiddenCount > 0) {
      const more = document.createElement("div");
      more.className = "tool-preview-more";
      more.textContent = t("tools.moreLines", { count: codePreview.hiddenCount });
      preview.appendChild(more);
    }
    summary.appendChild(preview);
    state.previewRows = rows;
    if (rows.length > 0) this._applyCodeSpans(state, null);
  }

  _plainCodeText(row) {
    if (row.kind === "gap") return "…";
    return clipDisplayText(row.text ?? "", PREVIEW_LIMITS.maxRenderLineUnits).text;
  }

  _applyCodeSpans(state, spansByRow) {
    const rows = state.previewRows ?? [];
    const codeEls = state.previewCodeEls ?? [];
    if (rows.length !== codeEls.length) return;
    let totalSpans = 0;
    const built = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (row.kind === "gap") {
        built.push({ mode: "plain", text: "…" });
        continue;
      }
      const clipped = clipDisplayText(row.text ?? "", PREVIEW_LIMITS.maxRenderLineUnits);
      const syntax = spansByRow?.[index] ?? [];
      const word = Array.isArray(row.wordSpans) ? row.wordSpans : [];
      const fragments = this._buildCodeFragments(row.text ?? "", clipped, syntax, word);
      totalSpans += fragments.spanCount;
      built.push({ mode: "fragments", fragments: fragments.nodes });
    }
    if (totalSpans > PREVIEW_LIMITS.maxHighlightFragments) {
      for (let index = 0; index < rows.length; index += 1) {
        codeEls[index].replaceChildren(document.createTextNode(this._plainCodeText(rows[index])));
      }
      return;
    }
    for (let index = 0; index < built.length; index += 1) {
      const entry = built[index];
      if (entry.mode === "plain") {
        codeEls[index].replaceChildren(document.createTextNode(entry.text));
      } else {
        codeEls[index].replaceChildren(...entry.fragments);
      }
    }
  }

  _buildCodeFragments(rawText, clipped, syntaxSpans, wordSpans) {
    const visibleText = clipped.visibleLength;
    const source = rawText;
    const clampSpans = (spans) =>
      (spans ?? [])
        .map((span) => ({
          start: Math.max(0, Math.min(span.start, visibleText)),
          end: Math.max(0, Math.min(span.end, visibleText)),
          className: span.className,
        }))
        .filter((span) => span.end > span.start);
    const syntax = clampSpans(syntaxSpans);
    const words = clampSpans(wordSpans);
    const boundaries = new Set([0, visibleText]);
    for (const span of syntax) {
      boundaries.add(span.start);
      boundaries.add(span.end);
    }
    for (const span of words) {
      boundaries.add(span.start);
      boundaries.add(span.end);
    }
    const points = [...boundaries].sort((a, b) => a - b);
    const nodes = [];
    let spanCount = 0;
    for (let i = 0; i < points.length - 1; i += 1) {
      const start = points[i];
      const end = points[i + 1];
      if (end <= start) continue;
      const value = source.slice(start, end);
      if (!value) continue;
      const syntaxSpan = syntax.find((span) => span.start <= start && span.end >= end);
      const wordActive = words.some((span) => span.start <= start && span.end >= end);
      const classes = [];
      if (syntaxSpan?.className) classes.push(syntaxSpan.className);
      if (wordActive) classes.push("tool-preview-word");
      if (classes.length > 0) {
        const span = document.createElement("span");
        span.className = classes.join(" ");
        span.textContent = value;
        nodes.push(span);
        spanCount += 1;
      } else {
        nodes.push(document.createTextNode(value));
      }
    }
    if (clipped.clipped) {
      nodes.push(document.createTextNode("…"));
    }
    return { nodes, spanCount };
  }

  _renderMedia(state, model) {
    const group = state.mediaGroup;
    if (!group) return;
    group.replaceChildren();
    const media = model?.media;
    if (!media) return;
    const entries = Array.isArray(media.items)
      ? media.items
      : [
          ...(media.images ?? []).map((image) => ({ kind: "image", image })),
          ...(media.placeholders ?? []).map((placeholder) => ({
            kind: "placeholder",
            placeholder,
          })),
        ];
    for (const entry of entries) {
      if (entry.kind !== "image") {
        const placeholder = entry.placeholder;
        const el = document.createElement("div");
        el.className = "tool-media-placeholder";
        el.dataset.reason = placeholder.reason;
        el.textContent = placeholderText(placeholder);
        group.appendChild(el);
        continue;
      }
      const image = entry.image;
      const img = document.createElement("img");
      img.className = "tool-media-image";
      img.setAttribute("loading", "lazy");
      img.setAttribute("decoding", "async");
      img.dataset.imageIndex = String(image.index);
      img.alt = t("tools.imageAlt", { tool: state.toolName, index: image.index });
      img.src = `data:${image.mimeType};base64,${image.data}`;
      img.addEventListener("load", () => this._followLiveCard(state), { once: true });
      img.addEventListener(
        "error",
        () => {
          const placeholder = document.createElement("div");
          placeholder.className = "tool-media-placeholder";
          placeholder.dataset.reason = "loadFailed";
          placeholder.textContent = placeholderText({ reason: "loadFailed" });
          img.replaceWith(placeholder);
          this._followLiveCard(state);
        },
        { once: true },
      );
      group.appendChild(img);
    }
  }

  _scheduleHighlight(state) {
    if (this._destroyed || !state.alive || !state.model?.codePreview?.available) return;
    this._highlightQueue.set(state, state.highlightToken);
    this._scheduleHighlightFrame();
  }

  _scheduleHighlightFrame() {
    if (this._highlightFrameScheduled || this._destroyed || this._highlightQueue.size === 0) return;
    this._highlightFrameScheduled = true;
    const run = () => {
      this._highlightFrameScheduled = false;
      void this._runHighlightTask();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  _highlightCurrent(state, token) {
    return (
      !this._destroyed &&
      state.alive &&
      state.highlightToken === token &&
      state.model?.codePreview?.available === true &&
      Boolean(state.card)
    );
  }

  async _runHighlightTask() {
    if (this._destroyed) return;
    const first = this._highlightQueue.entries().next().value;
    if (!first) return;
    const [state, token] = first;
    this._highlightQueue.delete(state);
    if (this._highlightCurrent(state, token)) {
      try {
        const module = await import("./tool-preview-highlight.js");
        if (this._highlightCurrent(state, token)) {
          const result = module.highlightCodePreview(state.model.codePreview);
          if (this._highlightCurrent(state, token)) {
            this._applyCodeSpans(state, result?.spansByRow ?? null);
          }
        }
      } catch {
        // Highlighting is optional; the plain preview remains.
      }
    }
    if (this._highlightQueue.size > 0) this._scheduleHighlightFrame();
  }

  clear() {
    if (this._highlightQueue) this._highlightQueue.clear();
    for (const state of this._states.values()) {
      state.alive = false;
      state.highlightToken += 1;
      state.mediaGroup?.remove();
      state.card?.remove();
    }
    this._states.clear();
    this.toolCards.clear();
  }

  forgetCardsIn(root) {
    if (!root?.querySelectorAll) return;
    for (const card of root.querySelectorAll(".tool-card")) {
      const id = card.dataset.toolCallId;
      const state = this._states.get(id);
      if (!state) continue;
      state.alive = false;
      state.highlightToken += 1;
      state.mediaGroup?.remove();
      this._states.delete(id);
      this.toolCards.delete(id);
      this._highlightQueue?.delete(state);
    }
  }

  expandAll() {
    for (const state of this._states.values()) {
      this._applyDisclosure(state, true, { manual: true });
    }
  }

  collapseAll() {
    for (const state of this._states.values()) {
      this._applyDisclosure(state, false, { manual: true });
    }
  }

  getArgsPreview(_toolName, args) {
    if (!args || Object.keys(args).length === 0) return "";
    const filePath = filePathFromArgs(args);
    if (filePath) return filePath;
    if (args.command) return args.command.substring(0, 80);
    if (args.query) return args.query.substring(0, 60);
    if (args.url) return args.url;
    for (const val of Object.values(args)) {
      if (typeof val === "string" && val.length > 0) {
        return val.substring(0, 60);
      }
    }
    return "";
  }

  _createArgsPreview(previewText, args) {
    const filePath = filePathFromArgs(args);
    if (filePath && this.enableFileRefs) {
      const group = document.createElement("span");
      group.className = "tool-file-ref-group";

      const button = document.createElement("button");
      button.type = "button";
      button.className = "tool-args-preview tool-file-ref";
      button.dataset.path = filePath;
      button.append(createFileTypeIcon({ name: filePath }, { size: 16 }), previewText);
      const label = t("tools.openInPreview");
      button.title = label;
      button.setAttribute("aria-label", `${label}: ${filePath}`);

      const menuButton = document.createElement("button");
      menuButton.type = "button";
      menuButton.className = "tool-action-btn tool-file-ref-menu";
      menuButton.dataset.path = filePath;
      menuButton.setAttribute("aria-haspopup", "menu");
      const menuLabel = t("tools.fileActions");
      menuButton.title = menuLabel;
      menuButton.setAttribute("aria-label", `${menuLabel}: ${filePath}`);
      setButtonIcon(menuButton, "ellipsis", { size: 13 });

      group.append(button, menuButton);
      return group;
    }
    const preview = document.createElement("span");
    preview.className = "tool-args-preview";
    preview.textContent = previewText;
    return preview;
  }

  formatJson(obj) {
    return formatArgsJson(obj);
  }

  formatResult(result) {
    return extractFullText(result);
  }

  scrollToBottom() {
    this.scrollOwner?.scrollToBottom();
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this._ownsScrollOwner && this.scrollOwner) {
      this.scrollOwner.destroy();
    }
    this.scrollOwner = null;
    if (typeof this.unsubscribeLocaleChange === "function") {
      this.unsubscribeLocaleChange();
      this.unsubscribeLocaleChange = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("picot-preview-editor-theme-change", this._onThemeChange);
    }
    this._onThemeChange = null;
    if (this.container) {
      this.container.removeEventListener("click", this._onContainerClickToggle);
      this.container.removeEventListener("click", this._onContainerClickCopy);
      this.container.removeEventListener("keydown", this._onContainerKeydown);
      this.container.removeEventListener("click", this._onContainerClickFileRef);
      this.container.removeEventListener("click", this._onContainerClickFileMenu);
    }
    this._onContainerClickToggle = null;
    this._onContainerClickCopy = null;
    this._onContainerKeydown = null;
    this._onContainerClickFileRef = null;
    this._onContainerClickFileMenu = null;
    this._previewFile = null;
    const states = this._states;
    this.clear();
    for (const state of states.values()) {
      state.card = null;
      state.mediaGroup = null;
    }
    this.container = null;
  }
}
