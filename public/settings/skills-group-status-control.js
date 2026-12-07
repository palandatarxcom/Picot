// ABOUTME: Shared group-level status control for the package Skills tab:
// ABOUTME: a read-only status pill (same span as the Discovered tab's badge)
// ABOUTME: plus the same tri-state switch the Discovered tab uses, flipping
// ABOUTME: the whole group.

import { t } from "../i18n.js";

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "disabled") node[key] = Boolean(value);
    else if (key === "dataset") {
      for (const [dk, dv] of Object.entries(value)) node.dataset[dk] = dv;
    } else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === "aria") {
      for (const [ak, av] of Object.entries(value)) node.setAttribute(`aria-${ak}`, av);
    } else if (value !== undefined && value !== null) {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of [].concat(children)) {
    if (child == null || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

/** {enabled}/{total} → the label every group-level status pill shows. */
function describeGroupState(state, enabled, total) {
  if (state === "all-on") return t("settings.skills.allEnabled");
  if (state === "all-off") return t("settings.skills.allDisabled");
  return t("settings.skills.enabledCount", { enabled, total });
}

/**
 * The group-level affordance of the package Skills tab, structurally identical
 * to the Discovered tab's header:
 *
 * - an info pill (`span.skills-group-status`) reporting the current state —
 *   the same read-only badge the Discovered tab renders;
 * - the same tri-state switch (`input.skills-switch`): checked for an all-on
 *   group, indeterminate while mixed, unchecked when everything is off.
 *   Clicking an all-on switch disables the group, any other state enables it
 *   (the checkbox semantics the old tag carried).
 *
 * @param {{
 *   state: "all-on"|"all-off"|"mixed",
 *   enabled: number,
 *   total: number,
 *   disabled?: boolean,
 *   dataset?: Record<string, string>,
 *   groupLabel: string,
 *   onToggle: (next: boolean) => void,
 * }} options
 */
export function renderGroupStatusControl({
  state,
  enabled,
  total,
  disabled = false,
  dataset = {},
  groupLabel,
  onToggle,
}) {
  const toggle = el("input", {
    type: "checkbox",
    class: "skills-switch",
    disabled,
    dataset,
    aria: {
      label: `${describeGroupState(state, enabled, total)}: ${groupLabel}`,
      checked: state === "mixed" ? "mixed" : String(state === "all-on"),
    },
  });
  toggle.checked = state === "all-on";
  toggle.indeterminate = state === "mixed";
  toggle.addEventListener("change", () => onToggle(toggle.checked));
  return el("div", { class: "skills-group-enable-all" }, [
    el("span", {
      class: `skills-group-status ${state}`,
      text: describeGroupState(state, enabled, total),
      dataset: { groupState: state },
    }),
    toggle,
  ]);
}
