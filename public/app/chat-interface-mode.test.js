// ABOUTME: Pins the launch-time chat-interface mode sample: read once, then fixed.
import { describe, expect, test, vi } from "vitest";
import {
  CHAT_INTERFACE_APPLIED_COOKIE,
  CHAT_INTERFACE_CLASSIC,
  CHAT_INTERFACE_PREF_KEY,
  CHAT_INTERFACE_TABS,
  createChatInterfaceMode,
  normalizeChatInterface,
  readChatInterfacePreference,
  writeChatInterfacePreference,
} from "./chat-interface-mode.js";

function memoryStorage(initial) {
  const data = new Map(initial ? Object.entries(initial) : []);
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    data,
  };
}

function cookieDocument(initial = {}) {
  const jar = new Map(Object.entries(initial));
  return {
    jar,
    get cookie() {
      return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join("; ");
    },
    set cookie(raw) {
      const [pair] = String(raw).split(";");
      const [key, ...rest] = pair.split("=");
      jar.set(key, rest.join("="));
    },
  };
}

function fakeClient(value, { fail = false } = {}) {
  const get = vi.fn(async () => {
    if (fail) throw new Error("db offline");
    return value;
  });
  return { available: () => true, get, set: vi.fn(), remove: vi.fn(), list: vi.fn() };
}

describe("normalizeChatInterface", () => {
  test("only the tabs value selects the tabbed interface", () => {
    expect(normalizeChatInterface("tabs")).toBe(CHAT_INTERFACE_TABS);
    expect(normalizeChatInterface("classic")).toBe(CHAT_INTERFACE_CLASSIC);
  });

  test("a missing or unknown value defaults to tabs", () => {
    expect(normalizeChatInterface(null)).toBe(CHAT_INTERFACE_TABS);
    expect(normalizeChatInterface(undefined)).toBe(CHAT_INTERFACE_TABS);
    expect(normalizeChatInterface("Tabbed")).toBe(CHAT_INTERFACE_TABS);
    expect(normalizeChatInterface(3)).toBe(CHAT_INTERFACE_TABS);
  });
});

describe("createChatInterfaceMode", () => {
  test("samples the preference once per launch and keeps it", async () => {
    const client = fakeClient("tabs");
    const mode = createChatInterfaceMode({ client, documentRef: cookieDocument() });

    expect(mode.current()).toBe(CHAT_INTERFACE_TABS);
    expect(await mode.load()).toBe(CHAT_INTERFACE_TABS);
    expect(await mode.load()).toBe(CHAT_INTERFACE_TABS);
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.get).toHaveBeenCalledWith(CHAT_INTERFACE_PREF_KEY);
    expect(mode.isTabs()).toBe(true);
  });

  test("concurrent loads share one read", async () => {
    const client = fakeClient("tabs");
    const mode = createChatInterfaceMode({ client, documentRef: cookieDocument() });
    const [first, second] = await Promise.all([mode.load(), mode.load()]);
    expect(first).toBe(CHAT_INTERFACE_TABS);
    expect(second).toBe(CHAT_INTERFACE_TABS);
    expect(client.get).toHaveBeenCalledTimes(1);
  });

  test("a read failure defaults to tabs", async () => {
    const mode = createChatInterfaceMode({
      client: fakeClient(null, { fail: true }),
      documentRef: cookieDocument(),
    });
    expect(await mode.load()).toBe(CHAT_INTERFACE_TABS);
    expect(mode.isTabs()).toBe(true);
  });

  test("a shell without preference controls defaults to tabs", async () => {
    const mode = createChatInterfaceMode({ client: null, documentRef: cookieDocument() });
    expect(await mode.load()).toBe(CHAT_INTERFACE_TABS);
  });
});

describe("remote shells (no management face)", () => {
  test("a paired device reads the launch mode from its own storage", async () => {
    const client = fakeClient("classic");
    const storage = memoryStorage({ [CHAT_INTERFACE_PREF_KEY]: "tabs" });
    const mode = createChatInterfaceMode({
      client,
      storage,
      canPersist: () => false,
      documentRef: cookieDocument(),
    });
    expect(await mode.load()).toBe(CHAT_INTERFACE_TABS);
    expect(client.get).not.toHaveBeenCalled();
  });

  test("the preference wins over local storage when both exist", async () => {
    const storage = memoryStorage({ [CHAT_INTERFACE_PREF_KEY]: "classic" });
    expect(await readChatInterfacePreference({ client: fakeClient("tabs"), storage })).toBe("tabs");
  });

  test("a failed native DB read never falls back to shell storage", async () => {
    // A stale local copy must not decide what a host that refused to answer
    // starts with; the caller sees "no preference" rather than stale storage.
    const storage = memoryStorage({ [CHAT_INTERFACE_PREF_KEY]: "tabs" });
    expect(
      await readChatInterfacePreference({ client: fakeClient(null, { fail: true }), storage }),
    ).toBeNull();
    expect(
      await readChatInterfacePreference({
        client: fakeClient(null, { fail: true }),
        storage: null,
      }),
    ).toBeNull();
  });

  test("a paired device writes locally instead of calling preference.set", async () => {
    const client = fakeClient(null);
    const storage = memoryStorage();
    const result = await writeChatInterfacePreference({
      client,
      storage,
      canPersist: () => false,
      value: "tabs",
    });
    expect(result).toEqual({ ok: true });
    expect(client.set).not.toHaveBeenCalled();
    expect(storage.getItem(CHAT_INTERFACE_PREF_KEY)).toBe("tabs");
  });

  test("a desktop write failure is reported, never silently stored locally", async () => {
    const client = {
      available: () => true,
      get: vi.fn(),
      set: vi.fn(async () => {
        throw new Error("db busy");
      }),
    };
    const storage = memoryStorage();
    const result = await writeChatInterfacePreference({
      client,
      storage,
      value: "tabs",
    });
    expect(result.ok).toBe(false);
    expect(storage.getItem(CHAT_INTERFACE_PREF_KEY)).toBeNull();
  });
});

describe("one launch, one mode (A1/F19)", () => {
  test("a reload or new window keeps the launch mode even after the preference changes", async () => {
    const documentRef = cookieDocument();
    const client = fakeClient("classic");
    const first = createChatInterfaceMode({ client, documentRef });
    expect(await first.load()).toBe("classic");

    // The user flips the setting: this launch must not follow it.
    client.get.mockResolvedValue("tabs");
    const secondWindow = createChatInterfaceMode({ client, documentRef });
    expect(await secondWindow.load()).toBe("classic");
    expect(client.get).toHaveBeenCalledTimes(1);
  });

  test("a real relaunch (no applied cookie) samples the saved preference", async () => {
    const documentRef = cookieDocument();
    const before = createChatInterfaceMode({ client: fakeClient("classic"), documentRef });
    await before.load();
    // Simulate app quit: the session cookie is gone.
    documentRef.jar.clear();
    const relaunched = createChatInterfaceMode({ client: fakeClient("tabs"), documentRef });
    expect(await relaunched.load()).toBe("tabs");
  });

  test("an unknown applied value falls back to tabs", async () => {
    const documentRef = cookieDocument({ [CHAT_INTERFACE_APPLIED_COOKIE]: "garbage" });
    const mode = createChatInterfaceMode({ client: fakeClient("tabs"), documentRef });
    expect(await mode.load()).toBe("tabs");
  });

  test("native windows in one application launch retain the original mode", async () => {
    const documentRef = cookieDocument();
    const client = fakeClient("classic");
    const first = createChatInterfaceMode({ client, documentRef, launchId: "same" });
    expect(await first.load()).toBe("classic");
    client.get.mockResolvedValue("tabs");
    const nextWindow = createChatInterfaceMode({ client, documentRef, launchId: "same" });
    expect(await nextWindow.load()).toBe("classic");
  });

  test("a new application launch ignores an applied cookie from the previous process", async () => {
    const documentRef = cookieDocument();
    const first = createChatInterfaceMode({
      client: fakeClient("classic"),
      documentRef,
      launchId: "first",
    });
    expect(await first.load()).toBe("classic");
    const relaunched = createChatInterfaceMode({
      client: fakeClient("tabs"),
      documentRef,
      launchId: "second",
    });
    expect(await relaunched.load()).toBe("tabs");
  });
});
