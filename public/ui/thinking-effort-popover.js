// ABOUTME: Floating Faster↔Smarter segmented slider for the composer thinking
// ABOUTME: level button, shared by main chat and ephemeral (Quick/Side) views.

import { renderThinkingEffort } from "../settings/toggles.js";

/**
 * Wrap `trigger` with a popover that reuses the Settings thinking-effort
 * visual. The caller supplies the current level, loads supported levels on
 * open, and handles the selected level.
 */
export function setupThinkingEffortPopover({ doc, trigger, getState, loadLevels, onSelect, t }) {
  const anchor = doc.createElement("div");
  anchor.className = "thinking-dropdown";

  const panel = doc.createElement("div");
  panel.className = "thinking-popover hidden";

  const effort = doc.createElement("div");
  effort.className = "thinking-effort";
  effort.setAttribute("role", "radiogroup");
  effort.setAttribute("aria-label", t("settings.thinkingEffort"));

  const ends = doc.createElement("div");
  ends.className = "thinking-effort-ends";
  const faster = doc.createElement("span");
  faster.textContent = "Faster";
  const name = doc.createElement("span");
  name.className = "thinking-effort-name";
  const smarter = doc.createElement("span");
  smarter.textContent = "Smarter";
  ends.append(faster, name, smarter);

  const track = doc.createElement("div");
  track.className = "thinking-effort-track";
  const thumb = doc.createElement("span");
  thumb.className = "thinking-effort-thumb";
  thumb.setAttribute("aria-hidden", "true");
  track.appendChild(thumb);

  effort.append(ends, track);
  const status = doc.createElement("div");
  status.className = "thinking-popover-status hidden";
  panel.append(effort, status);
  if (trigger.parentNode) trigger.replaceWith(anchor);
  anchor.append(trigger, panel);

  let opened = false;
  let loadedLevels = null;
  let loadToken = 0;
  let renderedKey = "";
  let hoverLevel = null;
  let focusLevel = null;

  const readLevel = () => {
    const state = getState?.() || {};
    return state.level || "off";
  };

  const showLevelName = (level) => {
    const levels = Array.isArray(loadedLevels) ? loadedLevels : [];
    name.textContent = levels.includes(level) ? level : levels[0] || readLevel();
  };

  const updatePreview = () => {
    showLevelName(hoverLevel || focusLevel || readLevel());
  };

  const isTrackDot = (node) => {
    const dot = node?.closest?.(".thinking-effort-dot");
    return Boolean(dot && track.contains(dot));
  };

  const clearDots = () => {
    for (const dot of track.querySelectorAll(".thinking-effort-dot")) dot.remove();
    renderedKey = "";
    hoverLevel = null;
    focusLevel = null;
  };

  const showStatus = (message, { error = false } = {}) => {
    effort.classList.add("hidden");
    status.classList.remove("hidden");
    status.classList.toggle("error", error);
    status.setAttribute("role", error ? "alert" : "status");
    status.textContent = message;
  };

  const hideStatus = () => {
    status.classList.add("hidden");
    status.classList.remove("error");
    status.removeAttribute("role");
    status.textContent = "";
    effort.classList.remove("hidden");
  };

  const render = () => {
    if (!opened || !Array.isArray(loadedLevels) || loadedLevels.length === 0) return;
    const level = readLevel();
    const levels = loadedLevels;
    const key = `${level}|${levels.join(",")}`;
    if (key === renderedKey) return;
    renderedKey = key;
    const dots = Array.from(track.querySelectorAll(".thinking-effort-dot"));
    const renderedLevels = dots.map((dot) => dot.dataset.level);
    if (renderedLevels.join(",") !== levels.join(",")) {
      for (const dot of dots) dot.remove();
      hoverLevel = null;
      focusLevel = null;
      for (const entry of levels) {
        const dot = doc.createElement("button");
        dot.type = "button";
        dot.className = "thinking-effort-dot";
        dot.dataset.level = entry;
        dot.setAttribute("role", "radio");
        dot.setAttribute("aria-checked", "false");
        dot.setAttribute("aria-label", entry);
        dot.title = entry;
        dot.addEventListener("click", (event) => {
          event.stopPropagation();
          select(entry);
        });
        dot.addEventListener("mouseenter", () => {
          hoverLevel = dot.dataset.level;
          updatePreview();
        });
        dot.addEventListener("mouseleave", (event) => {
          if (isTrackDot(event.relatedTarget)) return;
          hoverLevel = null;
          updatePreview();
        });
        dot.addEventListener("mouseover", () => {
          hoverLevel = dot.dataset.level;
          updatePreview();
        });
        dot.addEventListener("mouseout", (event) => {
          if (isTrackDot(event.relatedTarget)) return;
          hoverLevel = null;
          updatePreview();
        });
        dot.addEventListener("focusin", () => {
          focusLevel = dot.dataset.level;
          updatePreview();
        });
        dot.addEventListener("focusout", (event) => {
          if (isTrackDot(event.relatedTarget)) return;
          focusLevel = null;
          updatePreview();
        });
        track.appendChild(dot);
      }
    }
    renderThinkingEffort(level, {
      thinkingSteps: track,
      thinkingMarker: thumb,
      thinkingName: name,
      levels,
    });
    updatePreview();
    if (opened && !track.contains(doc.activeElement)) {
      const active =
        track.querySelector(".thinking-effort-dot.active") ||
        track.querySelector(".thinking-effort-dot");
      active?.focus();
    }
  };

  const onDocumentClick = (event) => {
    if (!anchor.contains(event.target)) close();
  };

  const onDocumentKeyDown = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close({ restoreFocus: true });
  };

  const onPanelKeyDown = (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const dots = Array.from(track.querySelectorAll(".thinking-effort-dot"));
    if (dots.length === 0) return;
    const current = dots.indexOf(doc.activeElement);
    if (current < 0) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    dots[(current + delta + dots.length) % dots.length].focus();
  };

  const open = () => {
    if (trigger.disabled || opened) return;
    opened = true;
    loadedLevels = null;
    clearDots();
    effort.setAttribute("aria-label", t("settings.thinkingEffort"));
    showStatus(t("status.loading"));
    panel.classList.remove("hidden");
    doc.addEventListener("click", onDocumentClick, true);
    doc.addEventListener("keydown", onDocumentKeyDown, true);
    const token = ++loadToken;
    Promise.resolve()
      .then(() => loadLevels?.())
      .then((levels) => {
        if (!opened || token !== loadToken) return;
        if (!Array.isArray(levels) || levels.length === 0) throw new Error("no levels");
        loadedLevels = levels;
        hideStatus();
        render();
        const active =
          track.querySelector(".thinking-effort-dot.active") ||
          track.querySelector(".thinking-effort-dot");
        active?.focus();
      })
      .catch(() => {
        if (!opened || token !== loadToken) return;
        loadedLevels = null;
        clearDots();
        showStatus(t("errors.requestFailed"), { error: true });
      });
  };

  const close = ({ restoreFocus = false } = {}) => {
    if (!opened) return;
    opened = false;
    loadToken += 1;
    loadedLevels = null;
    panel.classList.add("hidden");
    hideStatus();
    doc.removeEventListener("click", onDocumentClick, true);
    doc.removeEventListener("keydown", onDocumentKeyDown, true);
    if (restoreFocus) trigger.focus();
  };

  const select = (level) => {
    if (!Array.isArray(loadedLevels) || !loadedLevels.includes(level)) return;
    close({ restoreFocus: true });
    onSelect?.(level);
  };

  const toggle = () => {
    if (opened) close();
    else open();
  };

  const onTriggerClick = () => toggle();
  trigger.addEventListener("click", onTriggerClick);
  effort.addEventListener("keydown", onPanelKeyDown);

  return {
    close,
    refresh: () => {
      if (opened && loadedLevels) render();
    },
    destroy() {
      close();
      trigger.removeEventListener("click", onTriggerClick);
      effort.removeEventListener("keydown", onPanelKeyDown);
      if (anchor.parentNode) anchor.replaceWith(trigger);
    },
  };
}
