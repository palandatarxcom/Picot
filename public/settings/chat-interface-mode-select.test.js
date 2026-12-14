// ABOUTME: Pins the Settings chat-interface select: DB write, no hot switch, revert on failure.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { setupChatInterfaceModeSelect } from "./chat-interface-mode-select.js";

const t = (key) => key;
const flush = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
};

function setup({ stored = null, failSave = false } = {}) {
  document.body.innerHTML = `<select id="mode"><option value="classic">c</option><option value="tabs">t</option></select><span id="note"></span>`;
  const select = document.getElementById("mode");
  const note = document.getElementById("note");
  const values = new Map([["ui.chatInterface", stored]]);
  const client = {
    available: () => true,
    get: vi.fn(async (key) => values.get(key) ?? null),
    set: vi.fn(async (key, value) => {
      if (failSave) throw new Error("db busy");
      values.set(key, value);
    }),
  };
  const controller = setupChatInterfaceModeSelect({ select, note, client, t });
  return { select, note, client, values, controller };
}

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("setupChatInterfaceModeSelect", () => {
  test("shows the stored mode, defaulting to tabs", async () => {
    const { select } = setup({ stored: null });
    await flush();
    expect(select.value).toBe("tabs");

    document.body.innerHTML = "";
    const second = setup({ stored: "tabs" });
    await flush();
    expect(second.select.value).toBe("tabs");
  });

  test("a change writes the preference without a restart notice", async () => {
    const { select, note, client } = setup({ stored: "classic" });
    await flush();
    select.value = "tabs";
    select.dispatchEvent(new Event("change"));
    await Promise.resolve();
    await Promise.resolve();
    expect(client.set).toHaveBeenCalledWith("ui.chatInterface", "tabs");
    expect(note.textContent).toBe("");
    expect(select.disabled).toBe(false);
  });

  test("the current window's mode is untouched (no reload, no apply callback)", async () => {
    const { select, client } = setup({ stored: "classic" });
    await flush();
    select.value = "tabs";
    select.dispatchEvent(new Event("change"));
    await Promise.resolve();
    await Promise.resolve();
    expect(client.set).toHaveBeenCalledTimes(1);
    expect(document.body.classList.contains("chat-interface-tabs")).toBe(false);
  });

  test("a failed write reverts to the stored value and reports it", async () => {
    const { select, note } = setup({ stored: "classic", failSave: true });
    await flush();
    select.value = "tabs";
    select.dispatchEvent(new Event("change"));
    await flush();
    expect(select.value).toBe("classic");
    expect(note.textContent).toBe("settings.chat.interfaceModeSaveFailed");
  });

  test("a paired device saves the choice in its own storage", async () => {
    document.body.innerHTML = `<select id="mode"><option value="classic">c</option><option value="tabs">t</option></select><span id="note"></span>`;
    const select = document.getElementById("mode");
    const note = document.getElementById("note");
    const data = new Map();
    const storage = {
      getItem: (key) => (data.has(key) ? data.get(key) : null),
      setItem: (key, value) => data.set(key, String(value)),
    };
    const client = { available: () => true, get: vi.fn(), set: vi.fn() };
    setupChatInterfaceModeSelect({
      select,
      note,
      client,
      t,
      storage,
      canPersist: () => false,
    });
    await flush();
    select.value = "tabs";
    select.dispatchEvent(new Event("change"));
    await flush();
    expect(client.set).not.toHaveBeenCalled();
    expect(data.get("ui.chatInterface")).toBe("tabs");
    expect(note.textContent).toBe("");
  });

  test("an unreadable preference is shown as unknown, never as the tabs default", async () => {
    document.body.innerHTML = `<select id="mode"><option value="classic">c</option><option value="tabs">t</option></select><span id="note"></span>`;
    const select = document.getElementById("mode");
    const note = document.getElementById("note");
    const client = {
      available: () => true,
      get: vi.fn(async () => {
        throw new Error("db busy");
      }),
      set: vi.fn(),
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    setupChatInterfaceModeSelect({ select, note, client, t });
    await flush();
    // No saved value is known, so no value is displayed: "tabs" would claim the
    // database answered with it.
    expect(select.value).not.toBe("tabs");
    expect(select.value).not.toBe("classic");
    expect(select.selectedOptions[0]?.textContent).toBe("settings.chat.interfaceModeUnknown");
    // Writing a value would overwrite a preference nobody could read.
    expect(select.disabled).toBe(true);
    expect(note.textContent).toBe("settings.chat.interfaceModeReadFailed");
  });

  test("a change on the unreadable control writes nothing", async () => {
    document.body.innerHTML = `<select id="mode"><option value="classic">c</option><option value="tabs">t</option></select><span id="note"></span>`;
    const select = document.getElementById("mode");
    const client = {
      available: () => true,
      get: vi.fn(async () => {
        throw new Error("db busy");
      }),
      set: vi.fn(),
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    setupChatInterfaceModeSelect({ select, note: document.getElementById("note"), client, t });
    await flush();
    select.value = "tabs";
    select.dispatchEvent(new Event("change"));
    await flush();
    expect(client.set).not.toHaveBeenCalled();
  });

  test("a successful re-read clears the error and re-enables the control", async () => {
    document.body.innerHTML = `<select id="mode"><option value="classic">c</option><option value="tabs">t</option></select><span id="note"></span>`;
    const select = document.getElementById("mode");
    const note = document.getElementById("note");
    const client = {
      available: () => true,
      get: vi.fn().mockRejectedValueOnce(new Error("db busy")).mockResolvedValueOnce("classic"),
      set: vi.fn(),
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const controller = setupChatInterfaceModeSelect({ select, note, client, t });
    await flush();
    expect(select.disabled).toBe(true);

    await controller.refresh();
    // Next open retries: the saved value replaces the unknown state.
    expect(select.value).toBe("classic");
    expect(select.disabled).toBe(false);
    expect(note.textContent).toBe("");
    expect(select.querySelector("[data-chat-interface-unknown]")).toBeNull();
  });

  test("no stored preference is a real tabs default, not an error", async () => {
    document.body.innerHTML = `<select id="mode"><option value="classic">c</option><option value="tabs">t</option></select><span id="note"></span>`;
    const select = document.getElementById("mode");
    const note = document.getElementById("note");
    const client = { available: () => true, get: vi.fn(async () => null), set: vi.fn() };
    setupChatInterfaceModeSelect({ select, note, client, t });
    await flush();
    expect(select.value).toBe("tabs");
    expect(select.disabled).toBe(false);
    expect(note.textContent).toBe("");
  });

  test("a shell without preference controls keeps the stored default", async () => {
    document.body.innerHTML = `<select id="mode"><option value="classic">c</option><option value="tabs">t</option></select><span id="note"></span>`;
    const select = document.getElementById("mode");
    const client = { available: () => false, get: vi.fn(), set: vi.fn() };
    setupChatInterfaceModeSelect({ select, note: document.getElementById("note"), client, t });
    await flush();
    expect(client.get).not.toHaveBeenCalled();
    expect(select.value).toBe("tabs");
  });
});
