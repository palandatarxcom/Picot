// ABOUTME: Pure model that turns a Pi session's native entry tree into render rows.
// ABOUTME: Pi owns the tree (id/parentId/leafId); this module only projects it for the Info panel.

/**
 * Session tree model — projection of Pi's authoritative session JSONL tree.
 *
 * Pi's session is a tree of entries linked by `id`/`parentId`, plus an
 * `active leaf` that Pi alone owns. This module NEVER derives, mutates, or
 * stores session state: it takes the entries + leafId exactly as Pi reported
 * them (`mirror_sync` snapshot or `get_session_tree`) and produces the ordered
 * rows the Info panel renders.
 *
 * Visibility rules (design: 2026-08-21 Info panel):
 * - Only `message` entries with role `user` or `assistant` render.
 * - Info shows one row per TURN (the same granularity as the conversation
 *   navigation rail): a user entry absorbs its visible assistant chain, so
 *   the row carries the user prompt preview, the answer preview, and a status
 *   derived from the last assistant in the turn (error/aborted renders as a
 *   badge on the turn row, never as a separate row).
 * - Assistant entries with no user ancestor keep their original fallback node
 *   rows (failed status nodes stay visible via their own label).
 * - Hidden entries (tool results, thinking, model changes, compaction,
 *   branch summaries, labels, …) are skipped visually only: parent/child
 *   links are computed over the FULL tree so visible nodes stay connected
 *   through hidden intermediates.
 *
 * Active/inactive rules:
 * - The active path is the ancestor chain of `leafId` over the full tree.
 * - Nodes on the active path render active (expanded, clickable).
 * - Every full-tree child of an active-path node that is NOT on the active
 *   path heads an inactive branch: rendered as a collapsed summary row with
 *   a turn count; expanded rows stay inactive and non-navigable; only
 *   full-tree leaves (no children at all) are resumable ("Resume branch").
 */

const PREVIEW_MAX_CHARS = 200;

/** Extract displayable text from a message content (string or block array). */
export function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b?.type === "text")
    .map((b) => b.text || "")
    .join("");
}

/** Count image blocks (for image-only user messages). */
function imageCount(content) {
  if (!Array.isArray(content)) return 0;
  return content.filter((b) => b?.type === "image").length;
}

/** First non-empty line, capped — the row preview. No summaries, no LLM. */
function firstLine(text) {
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return trimmed.slice(0, PREVIEW_MAX_CHARS);
  }
  return "";
}

/** Visible-node classification per the design's role filter. */
function classifyEntry(entry) {
  if (entry?.type !== "message") return null;
  const message = entry.message;
  const role = message?.role;
  if (role !== "user" && role !== "assistant") return null;
  const text = messageText(message.content);
  if (role === "assistant") {
    const failed = message.stopReason === "error" || message.stopReason === "aborted";
    if (!text && !failed) return null; // pure tool activity — hidden
    return {
      role,
      previewText: firstLine(text),
      statusOnly: !text && failed,
      stopReason: message.stopReason ?? null,
    };
  }
  const images = imageCount(message.content);
  if (!text && images === 0) return null;
  return { role, previewText: firstLine(text), hasImages: !text && images > 0 };
}

function normalizeStatus(stopReason) {
  return stopReason === "error" || stopReason === "aborted" ? stopReason : null;
}

/**
 * Build the render model.
 *
 * @param {{ entries?: Array<object>, leafId?: string | null }} input — Pi's
 *   authoritative entry list and active leaf id.
 * @returns {{ activePathIds: Set<string>, rows: Array<object> }} ordered
 *   top-level rows: `node` rows (turn rows on the active path, or leading
 *   assistant fallback rows) interleaved with `branch` summary rows for
 *   inactive subtrees. Each branch row carries its full subtree rows so the
 *   view expands/collapses without rebuilding.
 */
export function buildSessionTree({ entries, leafId } = {}) {
  const list = Array.isArray(entries) ? entries : [];

  // Index the full tree. Orphans (broken parent chain) become roots, matching
  // pi's own getTree behavior.
  const byId = new Map();
  for (const entry of list) {
    if (!entry || typeof entry.id !== "string") continue;
    byId.set(entry.id, entry);
  }
  const childrenOf = new Map();
  const roots = [];
  for (const entry of list) {
    if (!entry || typeof entry.id !== "string" || byId.get(entry.id) !== entry) continue;
    const parent = typeof entry.parentId === "string" ? byId.get(entry.parentId) : undefined;
    if (parent && parent !== entry) {
      const bucket = childrenOf.get(entry.parentId) ?? [];
      bucket.push(entry);
      childrenOf.set(entry.parentId, bucket);
    } else {
      roots.push(entry);
    }
  }

  // Active path: walk leaf → root over the FULL tree (hidden ancestors
  // included). Cycle-guarded; Pi-supplied leafId only, never derived.
  const activePathIds = new Set();
  if (typeof leafId === "string" && byId.has(leafId)) {
    let cursor = byId.get(leafId);
    while (cursor && !activePathIds.has(cursor.id)) {
      activePathIds.add(cursor.id);
      cursor = typeof cursor.parentId === "string" ? byId.get(cursor.parentId) : undefined;
    }
  }

  const isVisibleUser = (entry) => entry?.type === "message" && entry.message?.role === "user";
  const isTextAssistant = (entry) => {
    if (entry?.type !== "message" || entry.message?.role !== "assistant") return false;
    return Boolean(messageText(entry.message.content).trim());
  };
  const isUserMessage = (entry) => entry?.type === "message" && entry.message?.role === "user";

  // F4: one iterative post-order pass over the full tree computes both
  // subtree user counts (branch turnCount) and final-assistant marks, so
  // deep chains neither overflow the stack nor rescan subtrees per node.
  // Only final assistant answers belong in Session history: a text
  // assistant is final when no other text assistant sits in its subtree
  // before the next visible user message bounds the turn.
  const subtreeUserCount = new Map();
  const hasTextAssistantBelow = new Map();
  {
    const state = new Map(); // id -> 1 visiting | 2 done
    const order = [];
    for (const start of roots) {
      if (state.has(start.id)) continue;
      const stack = [[start, false]];
      while (stack.length > 0) {
        const [entry, expanded] = stack.pop();
        if (!entry || typeof entry.id !== "string") continue;
        if (expanded) {
          state.set(entry.id, 2);
          order.push(entry);
          continue;
        }
        if (state.get(entry.id) === 2) continue;
        if (state.get(entry.id) === 1) continue;
        state.set(entry.id, 1);
        stack.push([entry, true]);
        for (const child of childrenOf.get(entry.id) ?? []) stack.push([child, false]);
      }
    }
    // Entries unreachable from roots sit on parent cycles; fold them in
    // too so counts/marks stay total (their projection stays empty).
    for (const entry of list) {
      if (!entry || typeof entry.id !== "string" || byId.get(entry.id) !== entry) continue;
      if (state.has(entry.id)) continue;
      const stack = [[entry, false]];
      while (stack.length > 0) {
        const [node, expanded] = stack.pop();
        if (!node || typeof node.id !== "string") continue;
        if (expanded) {
          state.set(node.id, 2);
          order.push(node);
          continue;
        }
        if (state.get(node.id) === 2) continue;
        if (state.get(node.id) === 1) continue;
        state.set(node.id, 1);
        stack.push([node, true]);
        for (const child of childrenOf.get(node.id) ?? []) stack.push([child, false]);
      }
    }
    // `order` is post-order (children before parents) except cycle
    // back-edges, which contribute nothing — malformed data only.
    for (const entry of order) {
      let count = isUserMessage(entry) ? 1 : 0;
      let hasText = false;
      for (const child of childrenOf.get(entry.id) ?? []) {
        count += subtreeUserCount.get(child.id) ?? 0;
        if (isVisibleUser(child)) continue;
        if (isTextAssistant(child) || hasTextAssistantBelow.get(child.id)) hasText = true;
      }
      subtreeUserCount.set(entry.id, count);
      hasTextAssistantBelow.set(entry.id, hasText);
    }
  }
  const finalAssistantIds = new Set();
  for (const entry of list) {
    if (!entry || typeof entry.id !== "string" || byId.get(entry.id) !== entry) continue;
    if (isTextAssistant(entry) && !hasTextAssistantBelow.get(entry.id)) {
      finalAssistantIds.add(entry.id);
    }
  }

  // Visible entries, bridging through hidden entries. Iterative DFS
  // pre-order (an explicit stack keeps deep chains off the call stack);
  // memoized per buildSessionTree call.
  const visibleCache = new Map();
  const visibleChildren = (entryId) => {
    const cacheKey = entryId === null ? "" : entryId;
    const cached = visibleCache.get(cacheKey);
    if (cached) return cached;
    const out = [];
    const seen = new Set();
    const stack = [];
    const pushKids = (id) => {
      const kids = childrenOf.get(id) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    };
    if (entryId === null) {
      for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);
    } else {
      pushKids(entryId);
    }
    while (stack.length > 0) {
      const entry = stack.pop();
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      const cls = classifyEntry(entry);
      if (cls && (cls.role !== "assistant" || cls.statusOnly || finalAssistantIds.has(entry.id))) {
        out.push({ entry, cls });
      } else {
        pushKids(entry.id);
      }
    }
    visibleCache.set(cacheKey, out);
    return out;
  };

  // ── Turn units ────────────────────────────────────────────────────────
  // Collapse each visible user + its primary assistant chain into one turn
  // unit. The primary chain follows the active path when the turn is active
  // and the first visible assistant otherwise; fork siblings stay as branch
  // children. Leading or alternate assistants keep fallback rows. The unit
  // tree is built iteratively and later walked with the same branch rules as
  // the old node tree.
  const unitByEntry = new Map();
  const rootUnits = [];
  const pending = [];
  const rootVisible = visibleChildren(null);
  for (let i = rootVisible.length - 1; i >= 0; i--) {
    pending.push({
      entry: rootVisible[i].entry,
      cls: rootVisible[i].cls,
      fork: false,
      parent: null,
    });
  }

  const buildAssistantUnit = (entry, cls) => {
    const kids = visibleChildren(entry.id);
    const childSpecs = kids.map(({ entry: kid, cls: kidCls }) => ({
      entry: kid,
      cls: kidCls,
      fork: false,
    }));
    const isFullLeaf = kids.length === 0;
    const stopReason = cls.stopReason ?? null;
    const unit = {
      kind: "assistant",
      isTurn: false,
      entryId: entry.id,
      role: "assistant",
      previewText: cls.previewText,
      answerPreview: "",
      status: normalizeStatus(stopReason),
      stopReason,
      statusOnly: Boolean(cls.statusOnly),
      hasImages: false,
      isActive: activePathIds.has(entry.id),
      isCurrentLeaf: false,
      isFullLeaf,
      leafEntryId: isFullLeaf ? entry.id : null,
      body: [],
      children: [],
    };
    unitByEntry.set(entry.id, unit);
    return { unit, childSpecs };
  };

  const buildTurnUnit = (entry, cls) => {
    const body = [];
    const levels = [];
    let current = entry;
    for (;;) {
      const kids = visibleChildren(current.id);
      const assistantKids = kids.filter(({ entry: kid }) => kid?.message?.role === "assistant");
      let primary = null;
      if (assistantKids.length > 0) {
        if (activePathIds.has(current.id)) {
          primary = assistantKids.find(({ entry: kid }) => activePathIds.has(kid.id)) ?? null;
        } else {
          primary = assistantKids[0];
        }
      }
      if (!primary) {
        let childSpecs = kids.map(({ entry: kid, cls: kidCls }) => ({
          entry: kid,
          cls: kidCls,
          fork: false,
        }));
        if (levels.length > 0) {
          const ordered = [];
          for (const level of levels) {
            for (const spec of level.before) ordered.push(spec);
          }
          for (const spec of childSpecs) ordered.push(spec);
          for (let i = levels.length - 1; i >= 0; i -= 1) {
            for (const spec of levels[i].after) ordered.push(spec);
          }
          childSpecs = ordered;
        }
        const lastAssistant = body.length > 0 ? body[body.length - 1] : null;
        const terminalEntry = lastAssistant ? lastAssistant.entry : entry;
        let answerPreview = "";
        for (let i = body.length - 1; i >= 0; i -= 1) {
          if (body[i].cls.previewText) {
            answerPreview = body[i].cls.previewText;
            break;
          }
        }
        const stopReason = lastAssistant ? (lastAssistant.cls.stopReason ?? null) : null;
        const terminalKids = visibleChildren(terminalEntry.id);
        const isFullLeaf = terminalKids.length === 0;
        const unit = {
          kind: "turn",
          isTurn: true,
          entryId: entry.id,
          role: "user",
          previewText: cls.previewText,
          answerPreview,
          status: normalizeStatus(stopReason),
          stopReason,
          statusOnly: false,
          hasImages: Boolean(cls.hasImages),
          isActive: activePathIds.has(entry.id),
          isCurrentLeaf: false,
          isFullLeaf,
          leafEntryId: isFullLeaf ? terminalEntry.id : null,
          body,
          children: [],
        };
        unitByEntry.set(entry.id, unit);
        for (const { entry: bodyEntry } of body) unitByEntry.set(bodyEntry.id, unit);
        return { unit, childSpecs };
      }
      const idx = kids.findIndex(({ entry: kid }) => kid.id === primary.entry.id);
      levels.push({
        before: kids.slice(0, idx).map(({ entry: kid, cls: kidCls }) => ({
          entry: kid,
          cls: kidCls,
          fork: true,
        })),
        after: kids.slice(idx + 1).map(({ entry: kid, cls: kidCls }) => ({
          entry: kid,
          cls: kidCls,
          fork: true,
        })),
      });
      body.push(primary);
      current = primary.entry;
    }
  };

  while (pending.length > 0) {
    const spec = pending.pop();
    const built =
      spec.cls.role === "user"
        ? buildTurnUnit(spec.entry, spec.cls)
        : buildAssistantUnit(spec.entry, spec.cls);
    const { unit, childSpecs } = built;
    if (spec.parent) spec.parent.push({ unit, fork: spec.fork });
    else rootUnits.push(unit);
    for (let i = childSpecs.length - 1; i >= 0; i -= 1) {
      const child = childSpecs[i];
      pending.push({ ...child, parent: unit.children });
    }
  }

  // Resolve the leaf's row after all units exist: a hidden leaf walks up to
  // its nearest represented turn/fallback row so the marker never vanishes.
  let leafUnit = null;
  if (typeof leafId === "string" && byId.has(leafId)) {
    const seen = new Set();
    let cursor = leafId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const direct = unitByEntry.get(cursor);
      if (direct) {
        leafUnit = direct;
        break;
      }
      const entry = byId.get(cursor);
      cursor = typeof entry?.parentId === "string" ? entry.parentId : null;
    }
  }
  if (leafUnit) leafUnit.isCurrentLeaf = true;

  const unitNodeRow = (unit, depth, isActive) => ({
    kind: "node",
    entryId: unit.entryId,
    role: unit.role,
    previewText: unit.previewText,
    answerPreview: unit.answerPreview,
    status: unit.status,
    stopReason: unit.stopReason,
    statusOnly: unit.statusOnly,
    hasImages: unit.hasImages,
    turn: unit.isTurn,
    // Linear paths are flat in the UI. Branch containers provide the only
    // visual nesting; parentId remains authoritative data, not indentation.
    depth: isActive ? 0 : depth,
    isActive,
    isCurrentLeaf: unit.isCurrentLeaf,
    isFullLeaf: unit.isFullLeaf,
    leafEntryId: unit.leafEntryId,
  });

  const hasUnitDescendants = (unit) => unit.body.length > 0 || unit.children.length > 0;

  const makeBranchRow = (unit, depth) => ({
    kind: "branch",
    entryId: unit.entryId, // fork head — the summary row anchors here
    previewText: unit.previewText,
    depth,
    turnCount: subtreeUserCount.get(unit.entryId) ?? 0,
    rows: [unitNodeRow(unit, depth + 1, false)],
  });

  // Branch rows are created as placeholders and filled by an explicit
  // worklist: deep fork nesting stays off the call stack while row order
  // (position in the parent's rows) is fixed at creation time.
  const branchWorklist = [];
  const fillBranchRow = (row, head, depth) => {
    // The branch group container is the ONLY visual nesting level: the head
    // and its linear spine render flat at depth + 1 (mirroring the active
    // path's flat depth 0); each nested fork adds exactly one more level.
    const seen = new Set([head.entryId]);
    let current = head;
    const d = depth + 1;
    for (;;) {
      const edges = current.children.filter(({ unit }) => !seen.has(unit.entryId));
      if (edges.length === 0) break;
      if (edges.length === 1 && !edges[0].fork) {
        const child = edges[0].unit;
        seen.add(child.entryId);
        row.rows.push(unitNodeRow(child, d, false));
        current = child;
        continue;
      }
      if (edges.length === 1) {
        const child = edges[0].unit;
        if (hasUnitDescendants(child)) {
          const childRow = makeBranchRow(child, d);
          row.rows.push(childRow);
          branchWorklist.push({ row: childRow, head: child, depth: d });
        } else {
          row.rows.push(unitNodeRow(child, d, false));
        }
        break;
      }
      for (const { unit: child } of edges) {
        if (hasUnitDescendants(child)) {
          const childRow = makeBranchRow(child, d);
          row.rows.push(childRow);
          branchWorklist.push({ row: childRow, head: child, depth: d });
        } else {
          row.rows.push(unitNodeRow(child, d, false));
        }
      }
      break;
    }
  };

  // Top level: the active path renders flat (depth 0), so every branch
  // forking off it anchors at depth 0 too — nesting increases only inside
  // expanded branch groups, never from the fork point's position along the
  // active path. Explicit iterator stack keeps deep chains iterative.
  const rows = [];
  const walkStack = [{ list: rootUnits, index: 0 }];
  while (walkStack.length > 0) {
    const frame = walkStack[walkStack.length - 1];
    if (frame.index >= frame.list.length) {
      walkStack.pop();
      continue;
    }
    const unit = frame.list[frame.index++];
    if (unit.isActive) {
      rows.push(unitNodeRow(unit, 0, true));
      walkStack.push({ list: unit.children.map(({ unit: child }) => child), index: 0 });
    } else {
      const branch = makeBranchRow(unit, 0);
      rows.push(branch);
      branchWorklist.push({ row: branch, head: unit, depth: 0 });
    }
  }
  while (branchWorklist.length > 0) {
    const { row, head, depth } = branchWorklist.pop();
    fillBranchRow(row, head, depth);
  }

  return { activePathIds, rows };
}

/**
 * Inactive full-tree leaves inside a branch row (candidates for Resume),
 * in DFS as-rendered order. Iterative: deep fork nesting must not exhaust
 * the call stack.
 */
export function branchLeafIds(branchRowData) {
  if (branchRowData?.kind !== "branch") return [];
  const out = [];
  const stack = [...(branchRowData.rows ?? [])].reverse();
  while (stack.length > 0) {
    const row = stack.pop();
    if (row.kind === "node") {
      if (row.isFullLeaf) out.push(row.leafEntryId ?? row.entryId);
    } else if (row.kind === "branch") {
      const kids = row.rows ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }
  return out;
}
