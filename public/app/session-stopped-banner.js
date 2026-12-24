// ABOUTME: B′ in-place stopped-session state — per-session stop banner keyed
// ABOUTME: by session file, cleared when a fresh runtime spawns for it.
import { t } from "../i18n.js";
import { localPathKey } from "../workspace/path-utils.js";

const BANNER_ID = "session-stopped-banner";

/**
 * Tracks which sessions lost their runtime (stopped or crashed) and paints
 * the "session stopped" banner at the top of the chat area for whichever
 * session the UI is currently viewing. `mark` only records; callers decide
 * when to `sync` (stop event, transcript re-render on navigation back).
 *
 * A null sessionFile keys the "foreground runtime whose file is not yet
 * known" case (stop racing the first snapshot); it pairs with a null
 * activeSessionFile in `isStopped`/`sync` — no real session can collide.
 */
export function createSessionStoppedBanner({ chatEl } = {}) {
  const stopped = new Map(); // sessionFile | null -> "stopped" | "crashed"
  const keyOf = (sessionFile) => (sessionFile == null ? null : localPathKey(sessionFile));
  const restored = new Map(); // sessionFile | null -> restore notice kind

  const RESTORED_KINDS = new Set(["interrupted", "unknown", "reconnected"]);

  function label(kind) {
    if (RESTORED_KINDS.has(kind)) return t(`workspace.restoredNotice.${kind}`);
    return kind === "crashed" ? t("workspace.sessionEnded") : t("workspace.sessionStopped");
  }

  return {
    mark(sessionFile, kind) {
      // A restored-run notice is INFORMATION, not a runtime state: it must never
      // join the stopped map, or the composer would be disabled for a session
      // whose runtime is alive (a reconnected task could not be typed into).
      if (kind !== "stopped" && kind !== "crashed") return;
      stopped.set(keyOf(sessionFile), kind);
    },
    /** Post-relaunch notice: shown, but never a send gate. */
    markRestored(sessionFile, kind) {
      if (!RESTORED_KINDS.has(kind)) return;
      restored.set(keyOf(sessionFile), kind);
    },
    clear(sessionFile) {
      stopped.delete(keyOf(sessionFile));
      restored.delete(keyOf(sessionFile));
    },
    isStopped(sessionFile) {
      return stopped.has(keyOf(sessionFile));
    },
    sync(activeSessionFile) {
      // A real stop wins over a restore notice: only it can disable sending.
      const activeKey = keyOf(activeSessionFile);
      const kind = stopped.get(activeKey) ?? restored.get(activeKey);
      const existing = chatEl?.querySelector(`#${BANNER_ID}`);
      if (!kind) {
        existing?.remove();
        return;
      }
      const banner = existing || document.createElement("div");
      banner.id = BANNER_ID;
      banner.className = "session-stopped-banner";
      banner.dataset.kind = kind;
      banner.textContent = label(kind);
      if (banner.parentElement !== chatEl) chatEl?.prepend(banner);
    },
  };
}
