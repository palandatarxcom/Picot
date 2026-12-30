// ABOUTME: Keeps the full-height left workspace rail handle vertically aligned with the panel area.
// ABOUTME: Measures live geometry so toolbar, window, terminal, and panel changes never misalign it.

/**
 * Keep the full-height left workspace rail handle centered on the panel area
 * below the toolbar, matching the preview and right-sidebar rails.
 *
 * The left rail spans the whole window (hit area and header bridge), while the
 * other rails live inside .workspace-content. Measure live geometry so toolbar,
 * window, terminal, and panel changes stay aligned instead of hard-coding a
 * header height.
 */

export function syncWorkspaceRailOffset({ appLayout, target } = {}) {
  if (!appLayout || !target) return 0;
  const layoutRect = appLayout.getBoundingClientRect?.();
  const panelRect = target.getBoundingClientRect?.();
  const offset =
    layoutRect?.height > 0 && panelRect?.height > 0
      ? panelRect.top + panelRect.height / 2 - (layoutRect.top + layoutRect.height / 2)
      : 0;
  const rounded = Math.round(offset * 100) / 100;
  appLayout.style?.setProperty("--workspace-rail-handle-offset", `${rounded}px`);
  return rounded;
}

export function setupWorkspaceRailAlignment({ appLayout, header, target } = {}) {
  if (!appLayout || !target) return () => {};
  const sync = () => syncWorkspaceRailOffset({ appLayout, target });
  sync();

  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
  if (header) observer?.observe(header);
  observer?.observe(target);

  window.addEventListener("resize", sync);
  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", sync);
  };
}
