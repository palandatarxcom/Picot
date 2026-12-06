// ABOUTME: Collapsible wrapper that folds a turn's thinking/tool-call noise into one row.
// ABOUTME: Mirrors pi-web's "Process details" group — collapsed by default, expands on click.

import { t } from "../i18n.js";
// turn-model re-exports its rail summary through this module; the cycle is safe
// because both sides only reference the other's functions at call time.
import { formatTurnDuration } from "./turn-model.js";

/**
 * Build a collapsed-by-default "Process details" group. Callers append
 * process content (thinking blocks, tool cards) into `body`, then call
 * `setLabel` once the final counts are known.
 */
export function createProcessDetailsGroup() {
  const wrapper = document.createElement("div");
  wrapper.className = "process-details-group";

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "process-details-toggle";
  toggle.setAttribute("aria-expanded", "false");

  const chevron = document.createElement("span");
  chevron.className = "chevron";
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("width", "8");
  icon.setAttribute("height", "8");
  icon.setAttribute("viewBox", "0 0 8 8");
  icon.setAttribute("fill", "currentColor");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M2 1l4 3-4 3z");
  icon.append(path);
  chevron.append(icon);

  const label = document.createElement("span");
  label.className = "process-details-label";

  toggle.append(chevron, label);

  const body = document.createElement("div");
  body.className = "process-details-body";

  wrapper.append(toggle, body);

  // A reader who opened or closed this rail keeps that choice: an automatic
  // disclosure change (the live turn settling) must not override it.
  let userToggled = false;
  const applyExpanded = (expanded) => {
    wrapper.classList.toggle("expanded", expanded);
    toggle.setAttribute("aria-expanded", String(expanded));
  };

  toggle.addEventListener("click", () => {
    userToggled = true;
    applyExpanded(!wrapper.classList.contains("expanded"));
  });

  return {
    wrapper,
    body,
    setLabel(text) {
      label.textContent = text;
    },
    /** Programmatic disclosure; the user's own choice wins once made. */
    setDisclosure(expanded) {
      if (userToggled) return;
      applyExpanded(Boolean(expanded));
    },
    /** Marks the rail's newest row as in-progress (dot styling is CSS-only). */
    setLive(live) {
      body.classList.toggle("rail-live", Boolean(live));
    },
  };
}

/**
 * Build the localized "Process details · N steps · M tool calls · 12s" summary
 * line. `durationMs` is omitted when unresolvable (aborted or adopted turn).
 */
export function summarizeProcessGroup(stepCount, toolCallCount, durationMs = null) {
  const parts = [
    t("messages.processDetails"),
    stepCount === 1
      ? t("messages.processStep", { count: stepCount })
      : t("messages.processSteps", { count: stepCount }),
  ];
  if (toolCallCount > 0) {
    parts.push(
      toolCallCount === 1
        ? t("messages.processToolCall", { count: toolCallCount })
        : t("messages.processToolCalls", { count: toolCallCount }),
    );
  }
  const duration = formatTurnDuration(durationMs);
  if (duration) parts.push(duration);
  return parts.join(" · ");
}
