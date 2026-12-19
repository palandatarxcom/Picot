// ABOUTME: Shared transcript scroll alignment — places one history element at
// ABOUTME: the visible top of the chat viewport (below the floating header).

/**
 * Scroll the element to the container's visible top. `visibleTop` is the
 * greater of the container's top edge and the floating header's bottom edge,
 * matching the conversation rail's reading line. Top and bottom are clamped
 * to the container's scrollable range. Returns the target scrollTop, or null
 * when the container has no layout (hidden) or inputs are missing.
 */
export function scrollElementToVisibleTop({
  container,
  headerEl = null,
  scrollOwner = null,
  element,
  smooth = true,
} = {}) {
  if (!container || !element?.getBoundingClientRect) return null;
  const scrollHeight = container.scrollHeight ?? 0;
  const clientHeight = container.clientHeight ?? 0;
  // A display:none container reports zero for both; writing scrollTop (or
  // notifying the scroll owner) there would corrupt follow state for a view
  // the reader cannot see.
  if (scrollHeight === 0 && clientHeight === 0) return null;
  const containerRect = container.getBoundingClientRect();
  const headerBottom = headerEl?.getBoundingClientRect?.().bottom || 0;
  const visibleTop = Math.max(containerRect.top, headerBottom);
  const delta = element.getBoundingClientRect().top - visibleTop;
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  const target = Math.max(0, Math.min(container.scrollTop + delta, maxScrollTop));
  if (scrollOwner) {
    scrollOwner.scrollTo(target, { smooth });
  } else if (typeof container.scrollTo === "function") {
    container.scrollTo({ top: target, behavior: smooth ? "smooth" : "auto" });
  } else {
    container.scrollTop = target;
  }
  return target;
}
