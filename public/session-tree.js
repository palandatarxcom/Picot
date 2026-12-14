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
 * - Assistant nodes render when they have displayable text, or when
 *   `stopReason` is `error`/`aborted` (compact status node — failed history
 *   stays visible).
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

/**
 * Build the render model.
 *
 * @param {{ entries?: Array<object>, leafId?: string | null }} input — Pi's
 *   authoritative entry list and active leaf id.
 * @returns {{ activePathIds: Set<string>, rows: Array<object> }} ordered
 *   top-level rows: `node` rows (active path, in order) interleaved with
 *   `branch` summary rows for inactive subtrees. Each branch row carries its
 *   full subtree rows so the view expands/collapses without rebuilding.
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

  // Visible children, bridging through hidden entries. Iterative DFS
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

  // Hidden process entries do not make a visible message non-terminal. A
  // final answer followed only by tool bookkeeping is still a resumable leaf;
  // a later visible user/assistant node keeps it on the branch spine.
  const hasVisibleChildren = (entryId) => visibleChildren(entryId).length > 0;

  const nodeRow = (entry, cls, depth, isActive) => ({
    kind: "node",
    entryId: entry.id,
    role: cls.role,
    previewText: cls.previewText,
    statusOnly: Boolean(cls.statusOnly),
    stopReason: cls.stopReason,
    hasImages: Boolean(cls.hasImages),
    // Linear paths are flat in the UI. Branch containers provide the only
    // visual nesting; parentId remains authoritative data, not indentation.
    depth: isActive ? 0 : depth,
    isActive,
    isCurrentLeaf: entry.id === leafId,
    isFullLeaf: !hasVisibleChildren(entry.id),
  });

  // Branch rows are created as placeholders and filled by an explicit
  // worklist: deep fork nesting stays off the call stack while row order
  // (position in the parent's rows) is fixed at creation time.
  const branchWorklist = [];
  const makeBranchRow = (head, headCls, depth) => ({
    kind: "branch",
    entryId: head.id, // fork head — the summary row anchors here
    previewText: headCls.previewText,
    depth,
    turnCount: subtreeUserCount.get(head.id) ?? 0,
    rows: [nodeRow(head, headCls, depth + 1, false)],
  });
  const fillBranchRow = (row, head, depth) => {
    // The branch group container is the ONLY visual nesting level: the head
    // and its linear spine render flat at depth + 1 (mirroring the active
    // path's flat depth 0); each nested fork adds exactly one more level.
    const seen = new Set([head.id]);
    let current = head;
    const d = depth + 1;
    for (;;) {
      const kids = visibleChildren(current.id).filter(({ entry }) => !seen.has(entry.id));
      if (kids.length === 0) break;
      for (const { entry } of kids) seen.add(entry.id);
      if (kids.length === 1) {
        const { entry: kid, cls } = kids[0];
        row.rows.push(nodeRow(kid, cls, d, false));
        current = kid;
        continue;
      }
      for (const { entry: kid, cls } of kids) {
        if (hasVisibleChildren(kid.id)) {
          const childRow = makeBranchRow(kid, cls, d);
          row.rows.push(childRow);
          branchWorklist.push({ row: childRow, head: kid, depth: d });
        } else {
          row.rows.push(nodeRow(kid, cls, d, false));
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
  const walkStack = [{ entryId: null, kids: null, index: 0 }];
  while (walkStack.length > 0) {
    const frame = walkStack[walkStack.length - 1];
    if (!frame.kids) frame.kids = visibleChildren(frame.entryId);
    if (frame.index >= frame.kids.length) {
      walkStack.pop();
      continue;
    }
    const { entry, cls } = frame.kids[frame.index++];
    if (activePathIds.has(entry.id)) {
      rows.push(nodeRow(entry, cls, 0, true));
      walkStack.push({ entryId: entry.id, kids: null, index: 0 });
    } else {
      const branch = makeBranchRow(entry, cls, 0);
      rows.push(branch);
      branchWorklist.push({ row: branch, head: entry, depth: 0 });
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
      if (row.isFullLeaf) out.push(row.entryId);
    } else if (row.kind === "branch") {
      const kids = row.rows ?? [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }
  return out;
}
