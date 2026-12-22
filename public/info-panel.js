// ABOUTME: Info right-side panel — session file path with a copy action plus a
// ABOUTME: scrollable Pi session tree that synchronizes with chat anchors.

/**
 * Info panel — the right-side panel from the 2026-08-21 design.
 *
 * Two independent sections:
 * 1. **Session file** (fixed, never scrolls away): the active session's jsonl
 *    path with a copy action.
 * 2. **Session history** (own vertical scroll): the session tree projected by
 *    `session-tree.js` from Pi's authoritative entries + leafId.
 *
 * Interaction contract (design):
 * - Clicking an ACTIVE node scrolls the main chat to the rendered message
 *   (`[data-entry-id]` anchor); it never changes leaf or composer.
 * - Inactive nodes are non-navigable divs (no fake buttons, not focusable).
 * - Inactive branches collapse at their fork point; the summary row is a real
 *   expand/collapse button; only full-tree leaves expose "Resume branch"
 *   (real button, keyboard-reachable, hover-revealed).
 */

import { createIcon } from "./icons.js";
import { buildSessionTree } from "./session-tree.js";
import { scrollElementToVisibleTop } from "./ui/scroll-to-visible-top.js";
import { formatCostEstimate, formatTokenCount } from "./ui/session-insights.js";
import { displayLocalPath, displayNativePath } from "./workspace/path-utils.js";

// Live appends keep the panel's cache current turn to turn, but entries can
// be persisted without a message_end enrichment (compaction summaries,
// enrichment failures). Calibrate by age: once the cache has gone this long
export class InfoPanel {
  /**
   * @param {{
   *   panel: HTMLElement,
   *   t: (key: string, params?: object) => string,
   *   onNavigateLeaf: (entryId: string) => void,
   *   onSelectEntry: (entryId: string) => void,
   *   isStreaming: () => boolean,
   * }} options
   */
  constructor({
    panel,
    t,
    onNavigateLeaf,
    onSelectEntry,
    isStreaming,
    ensureEntryMounted = null,
    taskAnalysis = null,
    scrollContainer = null,
    scrollHeaderEl = null,
    scrollOwner = null,
  }) {
    this.panel = panel;
    this.t = t;
    this.onNavigateLeaf = onNavigateLeaf || (() => {});
    this.onSelectEntry = onSelectEntry || (() => {});
    this.isStreaming = isStreaming || (() => false);
    this.taskAnalysis = taskAnalysis;
    // P2 seam: reveals a gate-folded turn before anchor lookup (app.js).
    this.ensureEntryMounted = ensureEntryMounted;
    // Shared transcript scroll seam: Info locate aligns the turn to the
    // visible top exactly like the conversation rail.
    this.scrollContainer = scrollContainer;
    this.scrollHeaderEl = scrollHeaderEl;
    this.scrollOwner = scrollOwner;
    this.sessionFile = "";
    this.sessionTotals = null;
    this.expandedBranches = new Set();
    this.tree = null;
    // Authoritative Pi entries + leafId cache. Full snapshots (pi's live
    // get_entries / the disk data plane) replace it wholesale; every refresh
    // re-fetches — there is no incremental append.
    this.entries = null;
    this.leafId = null;
    // Set only by a truncated disk-fallback snapshot; a full refresh
    // (no flag) clears it.
    this.treeTruncated = false;
    // True while the app-level tree refresh (live get_entries, then the
    // session-file fallback) is in flight. Owned by app.js's refreshInfoTree
    // sequencing: setTreeLoading only renders the current value.
    this.treeLoading = false;
    // True after a refresh failed on both sources. Distinct from a
    // confirmed empty history: the empty state must never claim "no
    // messages" for a load that simply failed. Same-identity retries
    // keep the last trusted rows under this notice; a successful paint
    // (updateTree) or a session reset clears it.
    this.treeLoadFailed = false;
    this.selectedEntryId = null;
    this._pendingSelectedScroll = false;
    this._copiedTimer = null;
    this._buildDom();
  }

  _buildDom() {
    const p = this.panel;
    p.classList.add("info-panel");
    p.setAttribute("aria-label", this.t("infoPanel.title"));
    p.replaceChildren();

    this.sessionSection = document.createElement("section");
    this.sessionSection.className = "info-panel-session";

    this.overviewSection = document.createElement("section");
    this.overviewSection.className = "info-panel-overview";
    this.overviewSection.setAttribute("aria-labelledby", "info-panel-overview-heading");

    this.historySection = document.createElement("section");
    this.historySection.className = "info-panel-history";
    this.historySection.setAttribute("aria-labelledby", "info-panel-history-heading");

    p.append(
      this.sessionSection,
      this.overviewSection,
      ...[this.taskAnalysis?.element].filter(Boolean),
      this.historySection,
    );
    this._renderSessionFile();
    this._renderSessionOverview();
    this._renderHistory();
  }

  // ── Session file ────────────────────────────────────────────────────────

  _renderSessionFile() {
    const t = this.t;
    const section = this.sessionSection;
    section.replaceChildren();

    section.setAttribute("aria-label", t("infoPanel.title"));
    this.pathEl = document.createElement("div");
    // Same surface as the file sidebar's path (font, colour, head ellipsis):
    // one path style across panels.
    this.pathEl.className = "file-sidebar-path info-panel-path";
    this.pathEl.id = "info-panel-session-file";
    this.pathEl.textContent = displayLocalPath(this.sessionFile) || "—";
    this.pathEl.title = displayNativePath(this.sessionFile);

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "icon-btn info-panel-copy";
    copy.setAttribute("aria-label", t("infoPanel.copyPath"));
    copy.title = t("infoPanel.copyPath");
    copy.append(createIcon("copy", { size: 14 }));
    copy.addEventListener("click", () => void this._copySessionFile(copy));

    section.append(this.pathEl, copy);
  }

  async _copySessionFile(button) {
    const text = this.sessionFile;
    if (!text) return;
    const defaultLabel = this.t("infoPanel.copyPath");
    let label = defaultLabel;
    try {
      await navigator.clipboard.writeText(text);
      label = this.t("infoPanel.copied");
    } catch {
      // No clipboard (jsdom, denied permission): say so instead of pretending
      // the path was copied.
      label = this.t("infoPanel.copyFailed");
    }
    button.title = label;
    button.setAttribute("aria-label", label);
    clearTimeout(this._copiedTimer);
    this._copiedTimer = setTimeout(() => {
      button.title = defaultLabel;
      button.setAttribute("aria-label", defaultLabel);
    }, 1200);
  }

  /** Update the active session's jsonl path. */
  updateSessionFile(path) {
    const next = path || "";
    const changed = next !== this.sessionFile;
    this.sessionFile = next;
    if (changed) this.sessionTotals = null;
    if (!this.pathEl) return;
    this.pathEl.textContent = displayLocalPath(this.sessionFile) || "—";
    this.pathEl.title = displayNativePath(this.sessionFile);
    if (changed) this._renderSessionOverview();
  }

  // ── Session totals ──────────────────────────────────────────────────────

  /** Render the cumulative session usage block above the history tree. */
  setSessionTotals(totals = null) {
    const source = totals && typeof totals === "object" ? totals : null;
    this.sessionTotals =
      source === null
        ? null
        : {
            totalTokens:
              typeof source.totalTokens === "number" &&
              Number.isFinite(source.totalTokens) &&
              source.totalTokens >= 0
                ? source.totalTokens
                : null,
            cost:
              typeof source.cost === "number" && Number.isFinite(source.cost) && source.cost >= 0
                ? source.cost
                : null,
          };
    this._renderSessionOverview();
  }

  _renderSessionOverview() {
    const t = this.t;
    const section = this.overviewSection;
    if (!section) return;
    section.replaceChildren();

    const heading = document.createElement("h3");
    heading.className = "info-panel-title";
    heading.id = "info-panel-overview-heading";
    heading.textContent = t("infoPanel.sessionOverview");

    const unknown = t("infoPanel.unknown");
    const tokensText =
      this.sessionTotals?.totalTokens != null
        ? formatTokenCount(this.sessionTotals.totalTokens)
        : unknown;
    const costText =
      this.sessionTotals?.cost != null ? formatCostEstimate(this.sessionTotals.cost) : unknown;

    const grid = document.createElement("div");
    grid.className = "info-panel-session-totals";
    const items = [
      ["tokens", t("infoPanel.sessionTokens"), tokensText ?? unknown],
      ["cost", t("infoPanel.sessionCost"), costText ?? unknown],
    ];
    for (const [key, label, value] of items) {
      const item = document.createElement("div");
      item.className = `info-panel-session-total info-panel-session-total-${key}`;
      const labelEl = document.createElement("span");
      labelEl.textContent = label;
      const valueEl = document.createElement("strong");
      valueEl.textContent = value;
      item.append(labelEl, valueEl);
      grid.append(item);
    }

    const note = document.createElement("p");
    note.className = "info-panel-session-note";
    note.textContent = this.sessionTotals
      ? t("infoPanel.sessionTotalsNote")
      : t("infoPanel.sessionTotalsUnavailable");
    section.append(heading, grid, note);
  }

  // ── Session history ─────────────────────────────────────────────────────

  _renderHistory() {
    const t = this.t;
    const section = this.historySection;
    section.replaceChildren();

    const heading = document.createElement("div");
    heading.className = "info-panel-history-heading";
    const h3 = document.createElement("h3");
    h3.className = "info-panel-title";
    h3.id = "info-panel-history-heading";
    h3.setAttribute("tabindex", "-1");
    h3.dataset.i18n = "infoPanel.sessionHistory";
    h3.textContent = t("infoPanel.sessionHistory");
    const status = document.createElement("span");
    status.className = "info-panel-status";
    status.textContent = `● ${t("infoPanel.activePath")}`;
    heading.append(h3, status);

    this.treeScroll = document.createElement("div");
    this.treeScroll.className = "info-panel-tree-scroll";
    this.treeScroll.setAttribute("role", "tree");
    this.treeScroll.setAttribute("aria-labelledby", "info-panel-history-heading");

    this.truncatedNotice = document.createElement("p");
    this.truncatedNotice.className = "info-panel-truncated-notice";
    this.truncatedNotice.hidden = true;

    this.loadingNotice = document.createElement("p");
    this.loadingNotice.className = "info-panel-loading-notice";
    this.loadingNotice.setAttribute("role", "status");
    this.loadingNotice.hidden = true;

    this.failedNotice = document.createElement("p");
    this.failedNotice.className = "info-panel-tree-failed";
    this.failedNotice.setAttribute("role", "alert");
    this.failedNotice.hidden = true;

    section.append(
      heading,
      this.truncatedNotice,
      this.failedNotice,
      this.loadingNotice,
      this.treeScroll,
    );
    this._renderTree();
  }

  /**
   * Show or hide the history loading notice. While loading, an existing
   * tree stays visible (same-session refresh); with no tree yet, the
   * notice replaces the empty state so a not-yet-loaded history never
   * reads as "no messages".
   */
  setTreeLoading(loading) {
    this.treeLoading = Boolean(loading);
    // F3: toggling loading must never rebuild rows under the reader —
    // a rebuild destroys the focused control. The notices live outside
    // treeScroll, so with rows on screen only they (and aria-busy)
    // change; the empty surface still re-renders when there are no rows.
    if (this.tree?.rows?.length) {
      this._syncTreeNotices();
    } else {
      this._renderTree();
    }
  }

  /**
   * Mark the last refresh as failed on both sources. Existing rows stay
   * (they are the last trusted tree for this identity); with no rows the
   * failure notice replaces the empty state.
   */
  setTreeLoadFailed(failed) {
    this.treeLoadFailed = Boolean(failed);
    this._renderTree();
  }

  /**
   * Adoption reset (F2): the displayed tree belonged to the previous
   * session. Drop rows, selection, expansion and pending locate, and
   * repoint the file bar — synchronously, before any new data arrives.
   */
  resetTreeForNewSession(sessionFile) {
    this._scrollLocateSeq = (this._scrollLocateSeq ?? 0) + 1;
    this.entries = [];
    this.leafId = null;
    this.treeTruncated = false;
    this.treeLoadFailed = false;
    this.selectedEntryId = null;
    this._pendingSelectedScroll = false;
    this.expandedBranches.clear();
    this.sessionTotals = null;
    this.updateSessionFile(sessionFile || "");
    this._renderSessionOverview();
    this._rebuildTree();
  }

  /** Replace the tree data (Pi-authoritative snapshot) and re-render. */
  updateTree({ entries, leafId, truncated } = {}) {
    this.entries = Array.isArray(entries) ? entries : [];
    this.leafId = leafId ?? null;
    this.treeTruncated = Boolean(truncated);
    // A successful paint is a confirmed history (possibly empty): any
    // earlier failure notice is retired.
    this.treeLoadFailed = false;
    this._rebuildTree();
  }

  _rebuildTree() {
    this.tree = buildSessionTree({ entries: this.entries, leafId: this.leafId });
    // Prune expand-state for branches that no longer exist. Iterative:
    // deep fork nesting must not exhaust the call stack.
    const alive = new Set();
    const stack = [...this.tree.rows];
    while (stack.length > 0) {
      const row = stack.pop();
      if (row.kind === "branch") {
        alive.add(row.entryId);
        stack.push(...row.rows);
      }
    }
    for (const id of [...this.expandedBranches]) {
      if (!alive.has(id)) this.expandedBranches.delete(id);
    }
    this._renderTree();
    if (this._pendingSelectedScroll && this.selectedEntryId) {
      this._pendingSelectedScroll = false;
      this.scrollToSelectedEntry();
    }
  }

  /** Sync the sibling notices + aria-busy without touching row DOM. */
  _syncTreeNotices() {
    if (this.truncatedNotice) {
      this.truncatedNotice.hidden = !this.treeTruncated;
      this.truncatedNotice.textContent = this.treeTruncated
        ? this.t("infoPanel.historyTruncated")
        : "";
    }
    if (this.failedNotice) {
      const showFailed = this.treeLoadFailed && !this.treeLoading;
      this.failedNotice.hidden = !showFailed;
      this.failedNotice.textContent = showFailed ? this.t("infoPanel.historyLoadFailed") : "";
    }
    if (this.loadingNotice) {
      this.loadingNotice.hidden = !this.treeLoading;
      this.loadingNotice.textContent = this.treeLoading ? this.t("infoPanel.loadingHistory") : "";
    }
    if (this.treeLoading) {
      this.treeScroll.setAttribute("aria-busy", "true");
    } else {
      this.treeScroll.removeAttribute("aria-busy");
    }
  }

  // F3: remember which panel control holds focus so a redraw can restore
  // it (same entry/branch, same control kind) without stealing focus
  // from outside the panel or scrolling the viewport.
  _captureTreeFocus() {
    const active = document.activeElement;
    if (!active || active === document.body || !this.treeScroll?.contains(active)) return null;
    if (active.classList?.contains("info-panel-branch-summary")) {
      return {
        kind: "branch-summary",
        branchId: active.closest(".info-panel-branch")?.dataset.branchId ?? null,
      };
    }
    if (active.classList?.contains("info-panel-resume")) {
      return {
        kind: "resume",
        entryId: active.closest("[data-entry-id]")?.dataset.entryId ?? null,
      };
    }
    const row = active.closest?.("[data-entry-id]");
    return row ? { kind: "row", entryId: row.dataset.entryId } : { kind: "panel", entryId: null };
  }

  _restoreTreeFocus(desc) {
    if (!desc) return;
    let el = null;
    if (desc.kind === "branch-summary" && desc.branchId) {
      el = this.treeScroll.querySelector(
        `.info-panel-branch[data-branch-id="${escapeAttribute(desc.branchId)}"] .info-panel-branch-summary`,
      );
    } else if (desc.kind === "resume" && desc.entryId) {
      el = this.treeScroll.querySelector(
        `[data-entry-id="${escapeAttribute(desc.entryId)}"] .info-panel-resume`,
      );
    } else if (desc.entryId) {
      el = this.treeScroll.querySelector(`[data-entry-id="${escapeAttribute(desc.entryId)}"]`);
    }
    if (el) {
      el.focus({ preventScroll: true });
      return;
    }
    // The focused control vanished: park focus on the stable heading
    // rather than dropping it to <body>.
    this.panel.querySelector("#info-panel-history-heading")?.focus({ preventScroll: true });
  }

  _renderTree() {
    if (!this.treeScroll) return;
    const focusDesc = this._captureTreeFocus();
    const scrollTop = this.treeScroll.scrollTop;
    this.treeScroll.replaceChildren();
    this._syncTreeNotices();
    const rows = this.tree?.rows ?? [];
    if (rows.length === 0) {
      // The empty state is a CONFIRMED result (a successful read returned
      // no rows). While loading or after a failure the notices above own
      // the surface instead.
      if (!this.treeLoading && !this.treeLoadFailed) {
        const empty = document.createElement("p");
        empty.className = "info-panel-tree-empty";
        empty.textContent = this.t("infoPanel.empty");
        this.treeScroll.append(empty);
      }
      this._restoreTreeFocus(focusDesc);
      return;
    }
    for (const row of rows) {
      this.treeScroll.append(
        row.kind === "branch" ? this._renderBranch(row) : this._nodeRowEl(row, true),
      );
    }
    this.treeScroll.scrollTop = scrollTop;
    this._restoreTreeFocus(focusDesc);
  }

  /**
   * A node row. `topLevel` marks rows rendered directly in the active-path
   * list (vs rows inside a collapsed branch's expanded group).
   */
  _nodeRowEl(row, topLevel = false) {
    const t = this.t;
    const el = document.createElement(row.isActive ? "button" : "div");
    el.className = "info-panel-row";
    if (topLevel) el.classList.add("info-panel-row-top");
    el.dataset.entryId = row.entryId;
    el.style.setProperty("--row-depth", String(row.depth));
    if (row.isActive) {
      el.type = "button";
      el.classList.add("active");
      // Same tree semantics as inactive rows: every row under the role=tree
      // container identifies as a treeitem; the aria-label carries role +
      // preview text.
      el.setAttribute("role", "treeitem");
      el.setAttribute("aria-label", rowLabel(t, row));
      el.addEventListener("click", (event) => {
        if (event.target.closest(".info-panel-resume")) return;
        this._scrollToMessage(row.entryId);
      });
    } else {
      el.classList.add("inactive");
      el.setAttribute("role", "treeitem");
      el.setAttribute("aria-disabled", "true");
    }
    if (row.turn && row.status) el.classList.add(`status-${row.status}`);
    if (this.selectedEntryId === row.entryId) el.classList.add("selected");
    if (row.isCurrentLeaf) {
      el.classList.add("current-leaf");
      // The marker class is visual-only; expose the current leaf to assistive
      // technology as well.
      el.setAttribute("aria-current", "true");
    }

    const role = document.createElement("span");
    role.className = `info-panel-role ${row.role === "user" ? "user" : "assistant"}`;
    role.textContent = row.role === "user" ? "●" : "✦";
    role.setAttribute("aria-hidden", "true");

    const preview = document.createElement("span");
    preview.className = "info-panel-preview";
    preview.textContent = row.previewText || previewFallback(t, row);

    if (row.turn && row.answerPreview) {
      const text = document.createElement("span");
      text.className = "info-panel-row-text";
      const answer = document.createElement("span");
      answer.className = "info-panel-answer-preview";
      answer.textContent = row.answerPreview;
      text.append(preview, answer);
      el.append(role, text);
    } else {
      el.append(role, preview);
    }
    if (row.turn && row.status) {
      const badge = document.createElement("span");
      badge.className = "info-panel-status-badge";
      badge.textContent = statusLabel(t, row);
      el.append(badge);
    }

    // Resume affordance: only on full-tree leaves of an inactive branch,
    // and never on a truncated snapshot (its leaves may be cut, not real).
    if (!row.isActive && row.isFullLeaf && !this.treeTruncated) {
      const resume = document.createElement("button");
      resume.type = "button";
      resume.className = "info-panel-resume";
      resume.textContent = t("infoPanel.resumeBranch");
      resume.setAttribute(
        "aria-label",
        `${t("infoPanel.resumeBranch")}: ${row.previewText || previewFallback(t, row)}`,
      );
      if (this.isStreaming()) {
        resume.disabled = true;
        resume.title = t("infoPanel.resumeStreamingBlocked");
      }
      resume.addEventListener("click", (event) => {
        event.stopPropagation();
        if (!resume.disabled) this.onNavigateLeaf(row.leafEntryId ?? row.entryId);
      });
      el.append(resume);
    }
    return el;
  }

  /** Branch wrap + summary button (no children; _renderBranch fills them). */
  _makeBranchWrap(branch) {
    const t = this.t;
    const wrap = document.createElement("div");
    wrap.className = "info-panel-branch";
    wrap.dataset.branchId = branch.entryId;

    const expanded = this.expandedBranches.has(branch.entryId);
    const summary = document.createElement("button");
    summary.type = "button";
    summary.className = "info-panel-branch-summary";
    summary.style.setProperty("--row-depth", String(branch.depth));
    summary.setAttribute("aria-expanded", String(expanded));
    // F5: a truncated snapshot's subtree is partial — its turn count would
    // be a fabricated number, so the label keeps only the branch tag.
    const label = this.treeTruncated
      ? t("infoPanel.branch")
      : `${t("infoPanel.branch")} · ${t("infoPanel.turns", { count: branch.turnCount })}`;
    summary.setAttribute("aria-label", label);
    const caret = document.createElement("span");
    caret.className = "info-panel-caret";
    caret.textContent = expanded ? "▾" : "▸";
    caret.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.className = "info-panel-preview";
    text.textContent = label;
    summary.append(caret, text);
    summary.addEventListener("click", () => {
      if (this.expandedBranches.has(branch.entryId)) {
        this.expandedBranches.delete(branch.entryId);
      } else {
        this.expandedBranches.add(branch.entryId);
      }
      this._renderTree();
    });
    wrap.append(summary);
    return { wrap, expanded };
  }

  /** Collapsed inactive branch: summary toggle + (expanded) subtree rows.
   * Built with an explicit worklist so deep expanded fork nesting stays
   * off the call stack; child wraps are positioned in order at creation. */
  _renderBranch(branch) {
    const root = this._makeBranchWrap(branch);
    const stack = [{ branch, wrap: root.wrap, expanded: root.expanded }];
    while (stack.length > 0) {
      const frame = stack.pop();
      if (!frame.expanded) continue;
      const group = document.createElement("div");
      group.className = "info-panel-branch-group";
      group.setAttribute("role", "group");
      const childFrames = [];
      for (const row of frame.branch.rows) {
        if (row.kind === "branch") {
          const child = this._makeBranchWrap(row);
          group.append(child.wrap);
          childFrames.push({ branch: row, wrap: child.wrap, expanded: child.expanded });
        } else {
          group.append(this._nodeRowEl(row));
        }
      }
      frame.wrap.append(group);
      for (let i = childFrames.length - 1; i >= 0; i--) stack.push(childFrames[i]);
    }
    return root.wrap;
  }
  selectEntry(entryId) {
    this.selectedEntryId = entryId == null ? null : String(entryId);
    const rows = this.treeScroll?.querySelectorAll(".info-panel-row") || [];
    for (const row of rows) {
      row.classList.toggle("selected", row.dataset.entryId === this.selectedEntryId);
    }
    // A live selection suppresses the current-leaf marker's background: two
    // simultaneous accent tints read as two selections. The selected
    // current-leaf row keeps its (stronger) selected highlight via :not().
    this.treeScroll?.classList.toggle("has-selection", this.selectedEntryId != null);
  }

  scrollToSelectedEntry() {
    if (!this.selectedEntryId || this.panel.classList.contains("hidden")) {
      this._pendingSelectedScroll = Boolean(this.selectedEntryId);
      return;
    }
    const row = this.treeScroll?.querySelector(
      `[data-entry-id="${escapeAttribute(this.selectedEntryId)}"]`,
    );
    if (!row) {
      this._pendingSelectedScroll = true;
      return;
    }
    this._pendingSelectedScroll = false;
    row.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  _resolveScrollContainer(target = null) {
    if (this.scrollContainer) return this.scrollContainer;
    const doc = target?.ownerDocument ?? this.panel?.ownerDocument ?? globalThis.document;
    return doc?.getElementById("messages") ?? null;
  }

  async _scrollToMessage(entryId) {
    this.selectEntry(entryId);
    // One locate attempt per click: a newer click supersedes an older one.
    this._scrollLocateSeq = (this._scrollLocateSeq ?? 0) + 1;
    const locateSeq = this._scrollLocateSeq;
    // Attribute-safe escape (Pi entry ids are generated hex, but stay robust
    // for any id without depending on CSS.escape availability).
    const findAnchor = (id) => {
      const safeId = escapeAttribute(id);
      return this._resolveScrollContainer()?.querySelector(`[data-entry-id="${safeId}"]`);
    };
    const locateAnchor = () => {
      let target = findAnchor(entryId);
      if (target) return target;
      // Folded rows — error-retry assistants on the active path — have no
      // anchor of their own (the transcript anchors one row per turn).
      // Spec (2026-08-21-info-panel-design.md 交互表): a row without an exact
      // message anchor still “滚动主聊天” via its nearest rendered ancestor
      // — the turn that contains it. Inactive-branch rows never reach here:
      // per the same spec they carry no click-to-scroll at all.
      const byId = new Map((this.entries ?? []).filter((e) => e?.id).map((e) => [e.id, e]));
      let parentId = byId.get(entryId)?.parentId ?? null;
      const visitedParents = new Set();
      while (parentId && !target && !visitedParents.has(parentId)) {
        visitedParents.add(parentId);
        target = findAnchor(parentId);
        if (!target) {
          parentId = byId.get(parentId)?.parentId ?? null;
        }
      }
      return target;
    };
    const reveal = (target, scrolled) => {
      if (!scrolled) {
        const container = this._resolveScrollContainer(target);
        if (container) {
          scrollElementToVisibleTop({
            container,
            headerEl: this.scrollHeaderEl,
            scrollOwner: this.scrollOwner,
            element: target,
            smooth: true,
          });
        } else {
          target.scrollIntoView?.({ behavior: "smooth", block: "start" });
        }
      }
      target.classList.add("info-panel-flash");
      target.addEventListener("animationend", () => target.classList.remove("info-panel-flash"), {
        once: true,
      });
    };
    if (typeof this.ensureEntryMounted !== "function") {
      const target = locateAnchor();
      if (target) reveal(target, false);
      return;
    }
    // The app owns both lookup and mounting, including synchronous hits.
    // Never reinterpret its result against the full tree of Info rows.
    try {
      const mounted = await this.ensureEntryMounted(entryId);
      if (locateSeq !== this._scrollLocateSeq) return;
      const target = mounted?.element ?? mounted;
      if (target?.isConnected) reveal(target, mounted?.scrolled);
    } catch (error) {
      if (locateSeq === this._scrollLocateSeq) console.warn("[InfoPanel] locate failed:", error);
    }
  }
}

// Local helpers — kept module-private.

function roleName(t, row) {
  return row.role === "user" ? t("infoPanel.roleUser") : t("infoPanel.roleAssistant");
}

function statusLabel(t, row) {
  if (row.status === "aborted") return t("infoPanel.statusAborted");
  if (row.status === "error") return t("infoPanel.statusError");
  return "";
}

function rowLabel(t, row) {
  const parts = [`${roleName(t, row)}: ${row.previewText || previewFallback(t, row)}`];
  if (row.turn) {
    if (row.answerPreview) parts.push(row.answerPreview);
    if (row.status) parts.push(statusLabel(t, row));
  }
  return parts.join(" — ");
}

function escapeAttribute(value) {
  return String(value).replace(/["\\]/g, "\\$&");
}

function previewFallback(t, row) {
  if (row.statusOnly) {
    return row.stopReason === "aborted" ? t("infoPanel.statusAborted") : t("infoPanel.statusError");
  }
  if (row.hasImages) return t("infoPanel.imageMessage");
  return "";
}
