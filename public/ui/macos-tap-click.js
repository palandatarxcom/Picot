// ABOUTME: Restores macOS WebKit trackpad taps delivered out of order.
// ABOUTME: Limits handling to identifiable reordered button interactions.

/** WebKit bug 219670: remove when supported macOS WebKit contains the upstream fix. */
export function installMacosTapClick({
  doc = document,
  isMac,
  isTrusted = (event) => event.isTrusted,
}) {
  if (!isMac) return () => {};
  let release = null;
  let pending = null;
  let timer = null;

  const buttonFor = (event) => event.target?.closest?.("button") ?? null;
  const primaryMouse = (event) =>
    isTrusted(event) &&
    event.pointerType === "mouse" &&
    event.isPrimary &&
    event.button === 0 &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey;

  function onPointerUp(event) {
    release = null;
    if (!primaryMouse(event)) return;
    const active = doc.activeElement;
    if (!active?.matches?.('textarea, input, [contenteditable="true"], [role="textbox"]')) return;
    const button = buttonFor(event);
    if (!button || button.disabled) return;
    release = { event, button, received: performance.now() };
  }

  function onPointerDown(event) {
    const prior = release;
    release = null;
    if (pending) {
      clearTimeout(timer);
      pending = null;
      timer = null;
    }
    if (!prior || !primaryMouse(event)) return;
    // Equal timestamps can occur for ordinary rapid clicks; fail closed.
    if (event.timeStamp >= prior.event.timeStamp || performance.now() - prior.received > 500)
      return;
    if (buttonFor(event) !== prior.button) return;
    if (
      Math.abs(event.clientX - prior.event.clientX) > 4 ||
      Math.abs(event.clientY - prior.event.clientY) > 4
    )
      return;
    pending = { button: prior.button, down: event, up: prior.event, clicked: false };
    const current = pending;
    timer = setTimeout(() => {
      if (pending !== current) return;
      pending = null;
      timer = null;
      if (
        !current.clicked &&
        !current.down.defaultPrevented &&
        !current.up.defaultPrevented &&
        current.button.isConnected &&
        !current.button.disabled
      ) {
        current.button.click();
      }
    }, 40);
  }

  function onClick(event) {
    const button = buttonFor(event);
    if (release?.button === button) release = null;
    if (pending?.button === button) pending.clicked = true;
  }

  function onCancel() {
    release = null;
    pending = null;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  doc.addEventListener("pointerup", onPointerUp, true);
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("pointercancel", onCancel, true);
  doc.addEventListener("click", onClick, true);
  return () => {
    onCancel();
    doc.removeEventListener("pointerup", onPointerUp, true);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("pointercancel", onCancel, true);
    doc.removeEventListener("click", onClick, true);
  };
}
