// ABOUTME: Checkpoint serializer adapter for the installed xterm/SerializeAddon.
// ABOUTME: Isolates the addon's private-state defects behind one guarded seam.

/**
 * Serialize a terminal for a recovery checkpoint.
 *
 * `@xterm/addon-serialize` 0.14.0 restores screen text and SGR state but loses
 * the cursor column on a full row and never carries cursor visibility, cursor
 * style or the mouse encoding mode, so a restored tab drifts and interactive
 * TUIs come back with the wrong input modes. The missing state lives only in
 * xterm's private core services, so it is read here — in one guarded place — and
 * appended as the escapes a fresh parser would have received.
 *
 * Throws `unsupported terminal serializer internals` when that private layout
 * changes, so a future dependency upgrade fails loudly instead of silently
 * accepting a corrupt checkpoint.
 */
export function serializeTerminalCheckpoint(terminal, addon, scrollback) {
  const core = terminal._core;
  const service = core?.coreService;
  const mouse = core?.coreMouseService;
  const modes = service?.decPrivateModes;
  const encodings = { DEFAULT: "", SGR: "\x1b[?1006h", SGR_PIXELS: "\x1b[?1016h" };
  if (
    !modes ||
    typeof service.isCursorHidden !== "boolean" ||
    !mouse ||
    !Object.hasOwn(encodings, mouse.activeEncoding)
  ) {
    throw new Error("unsupported terminal serializer internals");
  }
  const styles = { block: 2, underline: 4, bar: 6 };
  if (modes.cursorStyle !== undefined && !Object.hasOwn(styles, modes.cursorStyle)) {
    throw new Error("unsupported terminal serializer internals");
  }
  const buffer = terminal.buffer.active;
  // shortcut: xterm 6.0.0 private core-service layout; revalidate this adapter
  // against the fixture matrix before upgrading @xterm packages.
  //
  // No absolute position when the cursor is past the last column: the parser is
  // in pending-wrap there, and a CUP would destroy that state.
  const position =
    buffer.cursorX < terminal.cols ? `\x1b[${buffer.cursorY + 1};${buffer.cursorX + 1}H` : "";
  const visibility = `\x1b[?25${service.isCursorHidden ? "l" : "h"}`;
  const style =
    modes.cursorStyle === undefined
      ? ""
      : `\x1b[${styles[modes.cursorStyle] - (modes.cursorBlink ? 1 : 0)} q`;
  return (
    addon.serialize({ scrollback }) +
    position +
    encodings[mouse.activeEncoding] +
    visibility +
    style
  );
}
