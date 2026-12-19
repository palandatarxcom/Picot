// ABOUTME: Anchors chat history to the bottom during hydration settle passes.
// ABOUTME: A newer anchor request or a preserved target cancels older passes.
const DEFAULT_SETTLE_DELAY_MS = 80;
const DEFAULT_SETTLE_PASSES = 2;
const activeAnchor = new WeakMap();

export function anchorHistoryToBottom(
  messagesEl,
  {
    requestAnimationFrame = typeof window !== "undefined" &&
    typeof window.requestAnimationFrame === "function"
      ? window.requestAnimationFrame.bind(window)
      : (callback) => setTimeout(callback, 0),
    setTimeout = window.setTimeout.bind(window),
    settleDelayMs = DEFAULT_SETTLE_DELAY_MS,
    settlePasses = DEFAULT_SETTLE_PASSES,
    preserveScrollTarget = false,
  } = {},
) {
  if (!messagesEl) return;
  const previous = activeAnchor.get(messagesEl);
  const token = (previous?.token ?? 0) + 1;
  if (preserveScrollTarget) {
    activeAnchor.set(messagesEl, { token, ownsStyle: false });
    if (previous?.ownsStyle) messagesEl.style.scrollBehavior = "";
    return;
  }
  const state = { token, ownsStyle: true };
  activeAnchor.set(messagesEl, state);
  const isCurrent = () => activeAnchor.get(messagesEl)?.token === token;

  // During history hydration, we want deterministic bottom anchoring.
  messagesEl.style.scrollBehavior = "auto";

  const applyBottomAnchor = () => {
    if (!isCurrent()) return;
    messagesEl.scrollTop = messagesEl.scrollHeight;
  };

  // Immediate anchor for already-laid-out content.
  applyBottomAnchor();

  // Keep anchoring for a short settling window so delayed ResizeObserver /
  // markdown layout work cannot leave the viewport mid-history.
  for (let pass = 0; pass < settlePasses; pass++) {
    setTimeout(
      () => {
        requestAnimationFrame(applyBottomAnchor);
      },
      settleDelayMs * (pass + 1),
    );
  }

  // Restore the default smooth behavior once settling anchors have been applied.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (!isCurrent()) return;
      messagesEl.style.scrollBehavior = "";
      state.ownsStyle = false;
    });
  });
}
