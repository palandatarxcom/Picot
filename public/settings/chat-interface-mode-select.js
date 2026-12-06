// ABOUTME: Settings → Chat interface select: writes the launch mode only.
// ABOUTME: An unreadable preference shows unknown and refuses to write.

import {
  CHAT_INTERFACE_CLASSIC,
  CHAT_INTERFACE_TABS,
  normalizeChatInterface,
  readChatInterfacePreferenceState,
  writeChatInterfacePreference,
} from "../app/chat-interface-mode.js";

// No option value: the saved mode is unknown, so no mode is presented as saved.
const UNKNOWN_VALUE = "";

/**
 * @param {{
 *   select: HTMLSelectElement|null,
 *   note: HTMLElement|null,
 *   client: { available: () => boolean, get: Function, set: Function },
 *   t: (key: string, params?: object) => string,
 *   storage?: Storage|null,
 *   canPersist?: (client: object|null) => boolean,
 * }} options
 */
export function setupChatInterfaceModeSelect({
  select,
  note,
  client,
  t,
  storage = globalThis.localStorage,
  canPersist,
}) {
  if (!select) return { refresh: async () => {} };
  const persistOptions = { client, storage, ...(canPersist ? { canPersist } : {}) };

  function setNote(key, params) {
    if (note) note.textContent = t(key, params);
  }

  // The unknown state owns an extra option so the closed control cannot keep
  // showing the markup's `tabs selected` default as if the DB had said "tabs".
  function showUnreadable() {
    let unknown = select.querySelector("[data-chat-interface-unknown]");
    if (!unknown) {
      unknown = (select.ownerDocument || document).createElement("option");
      unknown.value = UNKNOWN_VALUE;
      unknown.dataset.chatInterfaceUnknown = "";
      select.prepend(unknown);
    }
    // Relabelled on every refresh so a changed locale is picked up on the next
    // open (the option carries no data-i18n attribute of its own).
    unknown.textContent = t("settings.chat.interfaceModeUnknown");
    select.value = UNKNOWN_VALUE;
    // Writing now would overwrite a preference nobody could read.
    select.disabled = true;
    setNote("settings.chat.interfaceModeReadFailed");
  }

  function clearUnreadable() {
    select.querySelector("[data-chat-interface-unknown]")?.remove();
    select.disabled = false;
  }

  /** @returns {Promise<boolean>} whether the saved mode is known. */
  async function refresh() {
    const state = await readChatInterfacePreferenceState(persistOptions);
    if (state.status === "error") {
      showUnreadable();
      return false;
    }
    clearUnreadable();
    select.value = normalizeChatInterface(state.value);
    if (note) note.textContent = "";
    return true;
  }

  select.addEventListener("change", async () => {
    // The unknown state never writes: the stored choice is unread.
    if (select.disabled || !select.value) return;
    const next = normalizeChatInterface(select.value);
    select.disabled = true;
    const result = await writeChatInterfacePreference({ ...persistOptions, value: next });
    if (result.ok) {
      select.value = next;
      select.disabled = false;
      if (note) note.textContent = "";
      return;
    }
    // A failed save keeps the stored value on screen instead of pretending the
    // mode changed; if that re-read also fails, refresh leaves the control in
    // the unknown (disabled) state.
    await refresh();
    setNote("settings.chat.interfaceModeSaveFailed", { reason: result.reason });
  });

  void refresh();
  return { refresh, values: { classic: CHAT_INTERFACE_CLASSIC, tabs: CHAT_INTERFACE_TABS } };
}
