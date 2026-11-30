// ABOUTME: Settings → Chat interface select: writes the launch mode only.
// ABOUTME: Desktop writes the DB preference, a paired device its own storage.

import {
  CHAT_INTERFACE_CLASSIC,
  CHAT_INTERFACE_TABS,
  normalizeChatInterface,
  readChatInterfacePreference,
  writeChatInterfacePreference,
} from "../app/chat-interface-mode.js";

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

  async function refresh() {
    const stored = await readChatInterfacePreference(persistOptions);
    select.value = normalizeChatInterface(stored);
    if (note) note.textContent = "";
  }

  select.addEventListener("change", async () => {
    const next = normalizeChatInterface(select.value);
    select.disabled = true;
    const result = await writeChatInterfacePreference({ ...persistOptions, value: next });
    if (result.ok) {
      select.value = next;
      if (note) note.textContent = "";
    } else {
      // A failed save keeps the stored value on screen instead of pretending
      // the mode changed.
      await refresh();
      setNote("settings.chat.interfaceModeSaveFailed", { reason: result.reason });
    }
    select.disabled = false;
  });

  void refresh();
  return { refresh, values: { classic: CHAT_INTERFACE_CLASSIC, tabs: CHAT_INTERFACE_TABS } };
}
