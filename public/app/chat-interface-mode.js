// ABOUTME: Samples the saved chat-interface mode once per app launch.
// ABOUTME: Settings only writes the preference; the value changes on the next launch.

export const CHAT_INTERFACE_PREF_KEY = "ui.chatInterface";
export const CHAT_INTERFACE_CLASSIC = "classic";
export const CHAT_INTERFACE_TABS = "tabs";

/** A missing or unknown saved value selects the tabbed interface. */
export function normalizeChatInterface(value) {
  return value === CHAT_INTERFACE_CLASSIC ? CHAT_INTERFACE_CLASSIC : CHAT_INTERFACE_TABS;
}

// A paired device never reaches `preference.*` (management face, desktop only),
// so a remote shell keeps the same choice in its own storage. Same key, same
// value shape: the UI layer never branches on which side stored it.
const defaultCanPersist = (client) => Boolean(client?.available?.());

// The mode is fixed for one app launch: the applied value rides a session
// cookie shared by windows. Native windows also include the application launch
// identity so a WebView retaining session cookies cannot reuse a prior launch.
export const CHAT_INTERFACE_APPLIED_COOKIE = "picot-chat-interface-applied";

function readCookie(documentRef, name) {
  const raw = documentRef?.cookie;
  if (typeof raw !== "string") return null;
  for (const part of raw.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function writeCookie(documentRef, name, value) {
  if (!documentRef || typeof documentRef.cookie !== "string") return;
  documentRef.cookie = `${name}=${encodeURIComponent(value)}; Path=/; SameSite=Lax`;
}

function readLocal(storage, key) {
  try {
    return storage?.getItem?.(key) ?? null;
  } catch {
    return null;
  }
}

function writeLocal(storage, key, value) {
  try {
    storage?.setItem?.(key, value);
    return true;
  } catch {
    return false;
  }
}

/**
 * The stored preference together with the read outcome: Settings must tell
 * "nothing stored" (a real tabs default) from "the database refused to answer"
 * (unknown — never render the default as the saved value).
 *
 * A native DB read failure never falls back to shell storage: a stale local
 * copy must never turn into an automatic "tabs" restore decision on a host
 * whose database refused to answer.
 *
 * @returns {Promise<{status: "ok"|"missing"|"error", value: unknown, reason?: string}>}
 */
export async function readChatInterfacePreferenceState({
  client = null,
  storage = globalThis.localStorage,
  canPersist = defaultCanPersist,
} = {}) {
  if (canPersist(client)) {
    try {
      const stored = await client.get(CHAT_INTERFACE_PREF_KEY);
      return stored == null ? { status: "missing", value: null } : { status: "ok", value: stored };
    } catch (error) {
      console.error("[tabs] chat interface preference read failed:", error);
      return { status: "error", value: null, reason: String(error?.message || error) };
    }
  }
  const local = readLocal(storage, CHAT_INTERFACE_PREF_KEY);
  return local == null ? { status: "missing", value: null } : { status: "ok", value: local };
}

/**
 * @returns {Promise<unknown>} the stored value, or null when nothing is stored
 * or the read failed. The launch mode keeps its "unreadable starts tabbed"
 * default; only Settings needs the distinction above.
 */
export async function readChatInterfacePreference(options = {}) {
  const state = await readChatInterfacePreferenceState(options);
  return state.status === "ok" ? state.value : null;
}

/** @returns {Promise<{ok: boolean, reason?: string}>} */
export async function writeChatInterfacePreference({
  client = null,
  storage = globalThis.localStorage,
  canPersist = defaultCanPersist,
  value,
} = {}) {
  if (canPersist(client)) {
    try {
      await client.set(CHAT_INTERFACE_PREF_KEY, value);
      return { ok: true };
    } catch (error) {
      // A desktop DB failure must stay a failure: falling back to local storage
      // here would let the two copies drift apart silently.
      return { ok: false, reason: String(error?.message || error) };
    }
  }
  return writeLocal(storage, CHAT_INTERFACE_PREF_KEY, value)
    ? { ok: true }
    : { ok: false, reason: "storage-unavailable" };
}

/**
 * Launch mode for one document. `load()` reads the preference once and caches
 * it, so a Settings save in this window cannot switch the running UI.
 */
export function createChatInterfaceMode({
  client = null,
  storage = globalThis.localStorage,
  canPersist = defaultCanPersist,
  documentRef = globalThis.document,
  launchId = globalThis.__PICOT_APP_LAUNCH_ID__,
} = {}) {
  let launch = null;
  let pending = null;
  function appliedMode() {
    const applied = readCookie(documentRef, CHAT_INTERFACE_APPLIED_COOKIE);
    const prefix = launchId ? `${launchId}:` : "";
    return applied && (!launchId || applied.startsWith(prefix))
      ? normalizeChatInterface(applied.slice(prefix.length))
      : null;
  }
  return {
    async load() {
      if (launch) return launch;
      if (!pending) {
        pending = (async () => {
          const applied = appliedMode();
          if (applied) {
            launch = applied;
            return launch;
          }
          const stored = await readChatInterfacePreference({ client, storage, canPersist });
          launch = normalizeChatInterface(stored);
          writeCookie(
            documentRef,
            CHAT_INTERFACE_APPLIED_COOKIE,
            `${launchId ? `${launchId}:` : ""}${launch}`,
          );
          return launch;
        })();
      }
      return pending;
    },
    current() {
      return launch ?? appliedMode() ?? CHAT_INTERFACE_TABS;
    },
    isTabs() {
      return this.current() === CHAT_INTERFACE_TABS;
    },
  };
}
