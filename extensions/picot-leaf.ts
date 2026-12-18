// ABOUTME: Reports Pi's authoritative session leaf and persisted checkpoints
// ABOUTME: to the host over the existing extension notify channel.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const PICOT_LEAF_MARKER = "__picotLeaf";

export type PicotLeafReason =
  | "session_start"
  | "session_tree"
  | "turn_end"
  | "agent_end"
  | "agent_settled"
  | "session_compact";

export type PicotLeafMarker = {
  reason: PicotLeafReason;
  /** Omitted when Pi cannot report a leaf (unknown); null is an explicit empty branch. */
  leafId?: string | null;
  sessionFile?: string | null;
  sessionId?: string | null;
  messageEntryId?: string;
  toolResultEntryIds?: string[];
  checkpointLeafId?: string | null;
};

type LeafContext = Pick<ExtensionContext, "sessionManager" | "mode"> & {
  ui?: Pick<ExtensionContext["ui"], "notify">;
};

export function readLeafMarker(
  ctx: LeafContext,
  reason: PicotLeafReason,
  extras: Partial<PicotLeafMarker> = {},
): PicotLeafMarker {
  const manager = ctx.sessionManager as
    | {
        getLeafId?: () => string | null | undefined;
        getSessionFile?: () => string | null | undefined;
        getSessionId?: () => string | null | undefined;
      }
    | undefined;
  const marker: PicotLeafMarker = { reason };
  if (typeof manager?.getLeafId === "function") {
    const leaf = manager.getLeafId();
    if (leaf === null) marker.leafId = null;
    else if (typeof leaf === "string" && leaf.length > 0) marker.leafId = leaf;
  }
  if (typeof manager?.getSessionFile === "function") {
    const file = manager.getSessionFile();
    marker.sessionFile = typeof file === "string" && file.length > 0 ? file : null;
  }
  if (typeof manager?.getSessionId === "function") {
    const id = manager.getSessionId();
    marker.sessionId = typeof id === "string" && id.length > 0 ? id : null;
  }
  return { ...marker, ...extras };
}

function publishLeaf(
  ctx: LeafContext,
  reason: PicotLeafReason,
  extras: Partial<PicotLeafMarker> = {},
): void {
  if (ctx.mode !== undefined && ctx.mode !== "rpc") return;
  if (typeof ctx.ui?.notify !== "function") return;
  ctx.ui.notify(
    JSON.stringify({ [PICOT_LEAF_MARKER]: readLeafMarker(ctx, reason, extras) }),
    "info",
  );
}

export function registerPicotLeaf(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    publishLeaf(ctx, "session_start");
  });
  pi.on("session_tree", (_event, ctx) => {
    publishLeaf(ctx, "session_tree");
  });
  pi.on("turn_end", (event, ctx) => {
    const extras: Partial<PicotLeafMarker> = {};
    if (typeof event.messageEntryId === "string" && event.messageEntryId.length > 0) {
      extras.messageEntryId = event.messageEntryId;
    }
    if (Array.isArray(event.toolResultEntryIds)) {
      extras.toolResultEntryIds = event.toolResultEntryIds.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      );
    }
    const manager = ctx.sessionManager as { getLeafId?: () => string | null | undefined };
    if (typeof manager?.getLeafId === "function") {
      const checkpoint = manager.getLeafId();
      if (checkpoint === null || typeof checkpoint === "string") {
        extras.checkpointLeafId = checkpoint;
      }
    }
    publishLeaf(ctx, "turn_end", extras);
  });
  pi.on("agent_end", (_event, ctx) => {
    publishLeaf(ctx, "agent_end");
  });
  pi.on("agent_settled", (_event, ctx) => {
    publishLeaf(ctx, "agent_settled");
  });
  pi.on("session_compact", (_event, ctx) => {
    publishLeaf(ctx, "session_compact");
  });
}
