// ABOUTME: Design §8 classic-mode control mirror — per-session state keyed by
// ABOUTME: the host broadcast's sessionId, plus the banner and take-back chrome.
import { t } from "../i18n.js";

const BANNER_ID = "classic-mirror-banner";
const TAKE_BACK_CLASS = "classic-take-back";

/**
 * A classic window shows exactly one session and has no tab controller, so the
 * mirror of a session another window took over is its own state — keyed by
 * session id, never by project (the tabbed mirror lives in the tab controller).
 *
 * `sync` owns the chrome for the session the window is showing right now: the
 * banner above the transcript with the take-back button beside its hint. The
 * send gate is the caller's (`isMirrored`); the disabled composer is only a paint.
 */
export function createClassicControlMirror({ chatEl, formEl, onTakeBack } = {}) {
  const mirrored = new Set(); // session ids another window now owns
  let shown = false;

  function removeChrome() {
    chatEl?.parentElement?.querySelector(`#${BANNER_ID}`)?.remove();
    formEl?.classList.remove("hidden");
  }

  function addChrome() {
    // The banner is a sibling of the transcript, never inside it: every render
    // replaces the transcript's own content.
    const host = chatEl?.parentElement;
    if (host && !host.querySelector(`#${BANNER_ID}`)) {
      const banner = document.createElement("div");
      banner.id = BANNER_ID;
      banner.className = "classic-mirror-banner";
      // The live status node carries only the hint; the button is its sibling
      // so the status announcement never absorbs interactive content.
      const text = document.createElement("span");
      text.setAttribute("role", "status");
      text.textContent = t("workspace.controlTakenOver");
      const takeBack = document.createElement("button");
      takeBack.type = "button";
      takeBack.className = `chat-tab-action ${TAKE_BACK_CLASS}`;
      takeBack.textContent = t("workspace.takeBackControl");
      takeBack.addEventListener("click", () => onTakeBack?.());
      banner.append(text, takeBack);
      host.insertBefore(banner, chatEl);
    }
    formEl?.classList.add("hidden");
  }

  return {
    mark(sessionId) {
      if (sessionId) mirrored.add(sessionId);
    },
    clear(sessionId) {
      mirrored.delete(sessionId);
    },
    isMirrored(sessionId) {
      return Boolean(sessionId) && mirrored.has(sessionId);
    },
    /** Paint the chrome for the session this window is showing. */
    sync(sessionId) {
      const on = this.isMirrored(sessionId);
      if (on === shown) return;
      shown = on;
      if (on) addChrome();
      else removeChrome();
    },
  };
}
