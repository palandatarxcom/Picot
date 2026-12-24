// @vitest-environment node

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-coding-agent", () => ({
  createAgentSession: vi.fn(),
  ModelRuntime: { create: vi.fn() },
  SessionManager: { inMemory: vi.fn(), listAll: vi.fn(), open: vi.fn() },
}));
vi.mock("./session-title", () => ({
  generateTitleForSession: vi.fn().mockResolvedValue("Generated title"),
}));
// Counts reads of the preferences file so the catalog build's read count is
// observable: the build used to read it twice per model.
const prefsReadCount = vi.hoisted(() => ({ reads: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((file: unknown, ...rest: unknown[]) => {
    if (typeof file === "string" && file.endsWith("picot-models.json")) prefsReadCount.reads += 1;
    return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

const tempHomes: string[] = [];

async function loadConfigWithTempHome() {
  const home = mkdtempSync(join(tmpdir(), "picot-config-auth-"));
  tempHomes.push(home);
  vi.resetModules();
  // Hermetic: the agent root honors PI_CODING_AGENT_DIR (like Pi and the Rust
  // launcher), so the temp HOME must not lose to an inherited value.
  vi.stubEnv("PI_CODING_AGENT_DIR", "");
  process.env.HOME = home;
  const module = await import("./picot-config.ts");
  return {
    home,
    handlePicotConfig: module.handlePicotConfig,
  };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  for (const home of tempHomes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

describe("picot config default settings operations", () => {
  it("renames a managed historical session through Pi SessionManager", async () => {
    const home = mkdtempSync(join(tmpdir(), "picot-config-session-"));
    tempHomes.push(home);
    const sessionPath = join(home, "session.jsonl");
    writeFileSync(sessionPath, '{"type":"session","id":"s1"}\n', "utf8");
    const appendSessionInfo = vi.fn();
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    vi.mocked(SessionManager.listAll).mockResolvedValue([{ path: sessionPath }] as never);
    vi.mocked(SessionManager.open).mockReturnValue({ appendSessionInfo } as never);
    const { handlePicotConfig } = await loadConfigWithTempHome();

    await expect(
      handlePicotConfig(
        "rename_historical_session",
        { filePath: sessionPath, name: "  Renamed session  " },
        {},
      ),
    ).resolves.toEqual({
      ok: true,
      data: { filePath: realpathSync(sessionPath), name: "Renamed session" },
    });
    expect(SessionManager.open).toHaveBeenCalledWith(realpathSync(sessionPath));
    expect(appendSessionInfo).toHaveBeenCalledWith("Renamed session");
  });

  it("rejects unmanaged historical session paths", async () => {
    const home = mkdtempSync(join(tmpdir(), "picot-config-session-"));
    tempHomes.push(home);
    const sessionPath = join(home, "session.jsonl");
    writeFileSync(sessionPath, '{"type":"session","id":"s1"}\n', "utf8");
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    vi.mocked(SessionManager.listAll).mockResolvedValue([] as never);
    const { handlePicotConfig } = await loadConfigWithTempHome();

    await expect(
      handlePicotConfig(
        "rename_historical_session",
        { filePath: sessionPath, name: "Renamed session" },
        {},
      ),
    ).resolves.toEqual({ ok: false, error: "Session is not available." });
    expect(SessionManager.open).not.toHaveBeenCalled();
  });

  it("writes large pasted text into the active workspace scratch directory", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const workspace = join(home, "workspace");
    mkdirSync(workspace, { recursive: true });

    const result = await handlePicotConfig(
      "write_paste_offload",
      { content: "large pasted text" },
      { cwd: workspace },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Paste offload failed");
    const relativePath = (result.data as { path: string }).path;
    expect(relativePath.startsWith(".pi/tmp/paste-")).toBe(true);
    expect(relativePath.endsWith(".txt")).toBe(true);
    expect(readFileSync(join(workspace, relativePath), "utf8")).toBe("large pasted text");
  });

  it("navigates the active session tree through Pi context", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const navigateTree = vi.fn().mockResolvedValue({ cancelled: false });

    await expect(
      handlePicotConfig(
        "navigate_tree",
        { targetId: "entry-2", summarize: false, label: "Resume branch" },
        { navigateTree } as never,
      ),
    ).resolves.toEqual({ ok: true, data: { cancelled: false } });
    expect(navigateTree).toHaveBeenCalledWith("entry-2", {
      summarize: false,
      label: "Resume branch",
    });
  });

  it("rejects navigation without a target entry", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    await expect(
      handlePicotConfig("navigate_tree", {}, { navigateTree: vi.fn() } as never),
    ).resolves.toEqual({ ok: false, error: "targetId is required" });
  });

  it("returns the post-navigation leaf with a successful navigate_tree reply", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const navigateTree = vi.fn().mockResolvedValue({ cancelled: false, editorText: "hello" });
    const result = await handlePicotConfig(
      "navigate_tree",
      { targetId: "entry-2", summarize: false },
      {
        navigateTree,
        sessionManager: { getLeafId: () => "parent-entry" },
      } as never,
    );
    expect(result).toEqual({
      ok: true,
      data: { cancelled: false, editorText: "hello", leafId: "parent-entry", leafState: "known" },
    });
  });

  it("returns an explicit null leaf for navigation to the session root", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const navigateTree = vi.fn().mockResolvedValue({ cancelled: false });
    const result = await handlePicotConfig(
      "navigate_tree",
      { targetId: "entry-2", summarize: false },
      {
        navigateTree,
        sessionManager: { getLeafId: () => null },
      } as never,
    );
    expect(result).toEqual({
      ok: true,
      data: { cancelled: false, leafId: null, leafState: "null" },
    });
  });

  it("generates a title from the active persisted session", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    await expect(
      handlePicotConfig(
        "generate_session_title",
        {},
        {
          model: { provider: "test", id: "model" },
          sessionManager: { getSessionFile: () => "/sessions/current.jsonl" },
        },
      ),
    ).resolves.toEqual({ ok: true, data: { title: "Generated title" } });
  });

  it("writes global default thinking level while preserving unknown settings", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ thinkingLevel: "low", unknown: 7 }), "utf8");

    await expect(
      handlePicotConfig("set_default_thinking_level", { level: "medium" }, {}),
    ).resolves.toEqual({
      ok: true,
      data: { level: "medium", scope: "global", path: settingsPath },
    });

    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      thinkingLevel: "low",
      unknown: 7,
      defaultThinkingLevel: "medium",
    });
  });

  it("persists scoped models atomically while preserving unrelated settings", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({ enabledModels: ["anthropic/old:high", "openai/keep"], unknown: true }),
      "utf8",
    );

    await expect(
      handlePicotConfig(
        "set_scoped_model",
        { provider: "anthropic", modelId: "new", enabled: true },
        {},
      ),
    ).resolves.toEqual({
      ok: true,
      data: {
        provider: "anthropic",
        modelId: "new",
        enabled: true,
        modelIds: ["anthropic/old", "openai/keep", "anthropic/new"],
      },
    });
    await expect(handlePicotConfig("list_scoped_models", {}, {})).resolves.toEqual({
      ok: true,
      data: { modelIds: ["anthropic/old", "openai/keep", "anthropic/new"] },
    });

    await expect(
      handlePicotConfig(
        "set_scoped_model",
        { provider: "anthropic", modelId: "old", enabled: false },
        {},
      ),
    ).resolves.toEqual({
      ok: true,
      data: {
        provider: "anthropic",
        modelId: "old",
        enabled: false,
        modelIds: ["openai/keep", "anthropic/new"],
      },
    });
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      enabledModels: ["openai/keep", "anthropic/new"],
      unknown: true,
    });
  });

  it("rejects unsupported default thinking levels", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();

    await expect(
      handlePicotConfig("set_default_thinking_level", { level: "turbo" }, {}),
    ).resolves.toEqual({ ok: false, error: "Unsupported thinking level: turbo" });
  });

  it("writes global default auto-compaction while preserving compaction settings", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({ compaction: { reserveTokens: 8192 }, unknown: true }),
      "utf8",
    );

    await expect(
      handlePicotConfig("set_default_auto_compaction", { enabled: false }, {}),
    ).resolves.toEqual({ ok: true, data: { enabled: false, scope: "global", path: settingsPath } });

    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      compaction: { reserveTokens: 8192, enabled: false },
      unknown: true,
    });
  });

  it("reads the global codemode default from defaultTools tokens", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });

    writeFileSync(settingsPath, JSON.stringify({}), "utf8");
    await expect(handlePicotConfig("get_default_codemode", {}, {})).resolves.toEqual({
      ok: true,
      data: { enabled: false, source: "pi_default", path: settingsPath },
    });

    writeFileSync(settingsPath, JSON.stringify({ defaultTools: ["+codemode"] }), "utf8");
    await expect(handlePicotConfig("get_default_codemode", {}, {})).resolves.toEqual({
      ok: true,
      data: { enabled: true, source: "global", path: settingsPath },
    });

    // A bare "codemode" entry (an explicit full tool list) also enables it.
    writeFileSync(settingsPath, JSON.stringify({ defaultTools: ["read", "codemode"] }), "utf8");
    await expect(handlePicotConfig("get_default_codemode", {}, {})).resolves.toEqual({
      ok: true,
      data: { enabled: true, source: "global", path: settingsPath },
    });

    // An explicit "-codemode" opt-out disables it.
    writeFileSync(settingsPath, JSON.stringify({ defaultTools: ["-codemode"] }), "utf8");
    await expect(handlePicotConfig("get_default_codemode", {}, {})).resolves.toEqual({
      ok: true,
      data: { enabled: false, source: "global", path: settingsPath },
    });
  });

  it("enables codemode by appending the +codemode token without replacing defaultTools", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ defaultTools: ["+tool_search"] }), "utf8");

    await expect(handlePicotConfig("set_default_codemode", { enabled: true }, {})).resolves.toEqual(
      { ok: true, data: { enabled: true, path: settingsPath } },
    );

    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      defaultTools: ["+tool_search", "+codemode"],
    });
  });

  it("disables codemode by removing every codemode token and drops an emptied defaultTools", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });

    writeFileSync(
      settingsPath,
      JSON.stringify({ defaultTools: ["codemode", "+codemode", "+tool_search"] }),
      "utf8",
    );
    await handlePicotConfig("set_default_codemode", { enabled: false }, {});
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      defaultTools: ["+tool_search"],
    });

    writeFileSync(settingsPath, JSON.stringify({ defaultTools: ["+codemode"] }), "utf8");
    await handlePicotConfig("set_default_codemode", { enabled: false }, {});
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({});
  });

  it("rejects set_default_codemode with a non-boolean enabled", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    await expect(
      handlePicotConfig("set_default_codemode", { enabled: "yes" }, {}),
    ).resolves.toEqual({ ok: false, error: "enabled must be a boolean" });
  });
});
describe("picot config subagents default operations", () => {
  it("reports an absent key as not set with effective false", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });

    writeFileSync(settingsPath, JSON.stringify({}), "utf8");
    await expect(handlePicotConfig("subagents.config.get", {}, {})).resolves.toEqual({
      ok: true,
      data: { value: null, effective: false, path: settingsPath },
    });
  });

  it("reads an existing true value", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({
        subagents: {
          defaultInheritGlobalContext: true,
          agentOverrides: { scout: { model: "p/m" } },
        },
      }),
      "utf8",
    );
    await expect(handlePicotConfig("subagents.config.get", {}, {})).resolves.toEqual({
      ok: true,
      data: { value: true, effective: true, path: settingsPath },
    });
  });

  it("enables by creating the subagents object and keeps unrelated settings", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ defaultModel: "m" }), "utf8");

    await expect(handlePicotConfig("subagents.config.set", { enabled: true }, {})).resolves.toEqual(
      {
        ok: true,
        data: { value: true, effective: true, path: settingsPath },
      },
    );
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      defaultModel: "m",
      subagents: { defaultInheritGlobalContext: true },
    });
  });

  it("disables by removing the key and drops an emptied subagents object", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({ subagents: { defaultInheritGlobalContext: true } }),
      "utf8",
    );

    await expect(
      handlePicotConfig("subagents.config.set", { enabled: false }, {}),
    ).resolves.toEqual({
      ok: true,
      data: { value: null, effective: false, path: settingsPath },
    });
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({});
  });

  it("keeps sibling agentOverrides when disabling", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({
        subagents: {
          defaultInheritGlobalContext: true,
          agentOverrides: { scout: { model: "p/m" } },
        },
      }),
      "utf8",
    );

    await handlePicotConfig("subagents.config.set", { enabled: false }, {});
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      subagents: { agentOverrides: { scout: { model: "p/m" } } },
    });
  });

  it("rejects set with a non-boolean enabled", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    await expect(
      handlePicotConfig("subagents.config.set", { enabled: "yes" }, {}),
    ).resolves.toEqual({ ok: false, error: "enabled must be a boolean" });
  });

  it("refuses a non-object settings.subagents instead of overwriting it", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ subagents: "oops" }), "utf8");

    const error = expect.stringContaining("must be an object");
    await expect(handlePicotConfig("subagents.config.get", {}, {})).resolves.toEqual({
      ok: false,
      error,
    });
    await expect(handlePicotConfig("subagents.config.set", { enabled: true }, {})).resolves.toEqual(
      {
        ok: false,
        error,
      },
    );
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ subagents: "oops" });
  });
});

describe("picot config subagents timeout operations", () => {
  const DEFAULT_TIMEOUT_MS = 1_800_000;
  const MAX_TIMEOUT_MS = 2_147_483_647;

  const configPath = (home: string) =>
    join(home, ".pi", "agent", "extensions", "subagent", "config.json");

  it("reports an absent config file as unset with the built-in 30-minute default", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const path = configPath(home);

    await expect(handlePicotConfig("subagents.timeout.get", {}, {})).resolves.toEqual({
      ok: true,
      data: {
        timeoutMs: null,
        effectiveTimeoutMs: DEFAULT_TIMEOUT_MS,
        defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        invalid: false,
        path,
      },
    });
    expect(existsSync(path)).toBe(false);
  });

  it("reads timeoutMs while preserving sibling config such as waitTool", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const path = configPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const original = JSON.stringify({
      timeoutMs: 3_600_000,
      waitTool: { defaultTimeoutMs: 120_000 },
    });
    writeFileSync(path, original, "utf8");

    await expect(handlePicotConfig("subagents.timeout.get", {}, {})).resolves.toEqual({
      ok: true,
      data: {
        timeoutMs: 3_600_000,
        effectiveTimeoutMs: 3_600_000,
        defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        invalid: false,
        path,
      },
    });
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("creates the file and parent directories when setting timeoutMs", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const path = configPath(home);

    await expect(
      handlePicotConfig("subagents.timeout.set", { timeoutMs: 600_000 }, {}),
    ).resolves.toEqual({
      ok: true,
      data: {
        timeoutMs: 600_000,
        effectiveTimeoutMs: 600_000,
        defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        invalid: false,
        path,
      },
    });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ timeoutMs: 600_000 });
  });

  it("preserves waitTool and unrelated keys when replacing or clearing timeoutMs", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const path = configPath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        timeoutMs: 3_600_000,
        waitTool: { defaultTimeoutMs: 120_000, something: "keep" },
        other: true,
      }),
      "utf8",
    );

    await expect(
      handlePicotConfig("subagents.timeout.set", { timeoutMs: 900_000 }, {}),
    ).resolves.toMatchObject({ ok: true, data: { timeoutMs: 900_000 } });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      timeoutMs: 900_000,
      waitTool: { defaultTimeoutMs: 120_000, something: "keep" },
      other: true,
    });

    await expect(
      handlePicotConfig("subagents.timeout.set", { timeoutMs: null }, {}),
    ).resolves.toEqual({
      ok: true,
      data: {
        timeoutMs: null,
        effectiveTimeoutMs: DEFAULT_TIMEOUT_MS,
        defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        invalid: false,
        path,
      },
    });
    const cleared = JSON.parse(readFileSync(path, "utf8"));
    expect(cleared).toEqual({
      waitTool: { defaultTimeoutMs: 120_000, something: "keep" },
      other: true,
    });
    expect("timeoutMs" in cleared).toBe(false);
  });

  it("reports an invalid stored timeoutMs as ignored without overwriting it", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const path = configPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const original = JSON.stringify({ timeoutMs: "soon", waitTool: { keep: 1 } });
    writeFileSync(path, original, "utf8");

    await expect(handlePicotConfig("subagents.timeout.get", {}, {})).resolves.toEqual({
      ok: true,
      data: {
        timeoutMs: null,
        effectiveTimeoutMs: DEFAULT_TIMEOUT_MS,
        defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        invalid: true,
        path,
      },
    });
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("rejects invalid timeoutMs values without modifying the file", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const path = configPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const original = JSON.stringify({ timeoutMs: 600_000, waitTool: { keep: 1 } });
    writeFileSync(path, original, "utf8");

    for (const bad of [
      0,
      -1,
      1.5,
      "600000",
      MAX_TIMEOUT_MS + 1,
      Number.MAX_SAFE_INTEGER,
      undefined,
    ]) {
      await expect(
        handlePicotConfig("subagents.timeout.set", { timeoutMs: bad }, {}),
      ).resolves.toEqual({
        ok: false,
        error: `timeoutMs must be a positive integer no larger than ${MAX_TIMEOUT_MS} or null`,
      });
      expect(readFileSync(path, "utf8")).toBe(original);
    }
    // The host accepts the timer-ceiling boundary as an integer millisecond value.
    await expect(
      handlePicotConfig("subagents.timeout.set", { timeoutMs: MAX_TIMEOUT_MS }, {}),
    ).resolves.toMatchObject({ ok: true, data: { timeoutMs: MAX_TIMEOUT_MS } });
    expect(JSON.parse(readFileSync(path, "utf8")).timeoutMs).toBe(MAX_TIMEOUT_MS);
  });

  it("fails visibly on malformed or non-object config and never overwrites it", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const path = configPath(home);
    mkdirSync(dirname(path), { recursive: true });

    for (const [contents, message] of [
      ["{ not json", "valid JSON"],
      ["[]", "JSON object"],
      ["null", "JSON object"],
    ] as const) {
      writeFileSync(path, contents, "utf8");
      await expect(handlePicotConfig("subagents.timeout.get", {}, {})).resolves.toEqual({
        ok: false,
        error: expect.stringContaining(message),
      });
      await expect(
        handlePicotConfig("subagents.timeout.set", { timeoutMs: 600_000 }, {}),
      ).resolves.toEqual({
        ok: false,
        error: expect.stringContaining(message),
      });
      expect(readFileSync(path, "utf8")).toBe(contents);
    }
  });

  it("waits for the shared settings lock before writing timeout config", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const path = configPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const initial = JSON.stringify({ timeoutMs: 3_600_000, waitTool: { keep: 1 } });
    writeFileSync(path, initial, "utf8");
    const lockDir = `${path}.lock`;
    mkdirSync(lockDir);

    const pending = handlePicotConfig("subagents.timeout.set", { timeoutMs: 600_000 }, {});
    try {
      await new Promise((resolve) => setTimeout(resolve, 250));
      // A lockless writer would have replaced the file while the lock is held.
      expect(readFileSync(path, "utf8")).toBe(initial);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
    await expect(pending).resolves.toMatchObject({ ok: true, data: { timeoutMs: 600_000 } });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      timeoutMs: 600_000,
      waitTool: { keep: 1 },
    });
    expect(existsSync(lockDir)).toBe(false);
  });
});

describe("picot config skills operations", () => {
  it("lists and mutates global skills through the config command bridge", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const skillDir = join(home, ".pi", "agent", "skills", "demo-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill\n---\n",
      "utf8",
    );

    const listed = await handlePicotConfig("list_skill_inventory", { scope: "global" }, {});

    expect(listed.ok).toBe(true);
    if (!listed.ok) throw new Error("Skill inventory lookup failed");
    const skill = (
      listed.data as { roots: Array<{ children: Array<{ id: string; name: string }> }> }
    ).roots[0].children[0];
    expect(skill.name).toBe("demo-skill");

    await expect(
      handlePicotConfig(
        "set_skill_enabled",
        { scope: "global", target: { kind: "skill", id: skill.id }, enabled: false },
        {},
      ),
    ).resolves.toMatchObject({ ok: true });

    expect(JSON.parse(readFileSync(join(home, ".pi", "agent", "settings.json"), "utf8"))).toEqual({
      skills: ["-skills/demo-skill"],
    });
  });
});

describe("picot config package skill operations", () => {
  it("mutates a package skill through the config command bridge", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const packageRoot = join(home, ".pi", "agent", "npm", "node_modules", "demo-pkg");
    const skillDir = join(packageRoot, "skills", "demo-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(packageRoot, "package.json"),
      JSON.stringify({ name: "demo-pkg", version: "1.0.0" }),
    );
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill\n---\n",
    );
    writeFileSync(
      join(home, ".pi", "agent", "settings.json"),
      JSON.stringify({ packages: ["npm:demo-pkg"] }),
    );

    const result = await handlePicotConfig(
      "set_package_skill_enabled",
      {
        scope: "global",
        target: { packageIdentity: "npm:demo-pkg", relativePath: "skills/demo-skill" },
        enabled: false,
      },
      {},
    );

    expect(result).toMatchObject({ ok: true, data: { runtimeRestartRequired: true } });
    expect(JSON.parse(readFileSync(join(home, ".pi", "agent", "settings.json"), "utf8"))).toEqual({
      packages: [{ source: "npm:demo-pkg", skills: ["-skills/demo-skill"] }],
    });
  });
});

describe("picot config models operations", () => {
  it("saves models.json even when registry refresh does not finish", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const modelsPath = join(home, ".pi", "agent", "models.json");
    const registry = {
      refresh: vi.fn(() => new Promise(() => undefined)),
    };
    const content = JSON.stringify({ providers: { local: { models: [{ id: "qwen" }] } } });

    vi.useFakeTimers();
    try {
      const result = handlePicotConfig(
        "write_models_config",
        { content },
        { modelRegistry: registry as never },
      );
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(result).resolves.toEqual({
        ok: true,
        data: { path: modelsPath, refreshed: false },
      });
    } finally {
      vi.useRealTimers();
    }

    expect(registry.refresh).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(modelsPath, "utf8"))).toEqual({
      providers: { local: { models: [{ id: "qwen" }] } },
    });
  });

  it("backs up the previous models.json before overwriting it", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const modelsPath = join(home, ".pi", "agent", "models.json");
    mkdirSync(dirname(modelsPath), { recursive: true });
    writeFileSync(modelsPath, JSON.stringify({ providers: { old: {} } }), "utf8");
    const content = JSON.stringify({ providers: { local: { models: [{ id: "qwen" }] } } });

    await handlePicotConfig("write_models_config", { content }, {});

    // The pre-save content is preserved as a rollback copy.
    expect(JSON.parse(readFileSync(`${modelsPath}.bak`, "utf8"))).toEqual({
      providers: { old: {} },
    });
    // The live file carries the new content.
    expect(JSON.parse(readFileSync(modelsPath, "utf8"))).toEqual({
      providers: { local: { models: [{ id: "qwen" }] } },
    });
  });
  it("reads models.json for the settings editor", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const modelsPath = join(home, ".pi", "agent", "models.json");
    mkdirSync(dirname(modelsPath), { recursive: true });
    writeFileSync(
      modelsPath,
      JSON.stringify({ providers: { OpenCodex: { baseUrl: "http://localhost:10100/v1" } } }),
      "utf8",
    );

    const result = await handlePicotConfig("read_models_config", {}, {});
    expect(result).toEqual({
      ok: true,
      data: {
        path: modelsPath,
        content: JSON.stringify({
          providers: { OpenCodex: { baseUrl: "http://localhost:10100/v1" } },
        }),
      },
    });
  });
});

describe("picot config agent text file operations", () => {
  it("reads a missing AGENTS.md as empty content and reports exists=false", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const agentsMdPath = join(home, ".pi", "agent", "AGENTS.md");

    await expect(handlePicotConfig("read_agents_md", {}, {})).resolves.toEqual({
      ok: true,
      data: { content: "", path: agentsMdPath, exists: false },
    });
  });

  it("round-trips AGENTS.md content without JSON validation", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const agentsMdPath = join(home, ".pi", "agent", "AGENTS.md");

    await expect(
      handlePicotConfig("write_agents_md", { content: "Not JSON: just markdown {" }, {}),
    ).resolves.toEqual({ ok: true, data: { path: agentsMdPath } });

    expect(readFileSync(agentsMdPath, "utf8")).toBe("Not JSON: just markdown {");
    await expect(handlePicotConfig("read_agents_md", {}, {})).resolves.toEqual({
      ok: true,
      data: { content: "Not JSON: just markdown {", path: agentsMdPath, exists: true },
    });
  });

  it("round-trips APPEND_SYSTEM.md content", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const appendPath = join(home, ".pi", "agent", "APPEND_SYSTEM.md");

    await expect(
      handlePicotConfig("write_append_system_md", { content: "Always answer briefly." }, {}),
    ).resolves.toEqual({ ok: true, data: { path: appendPath } });

    expect(readFileSync(appendPath, "utf8")).toBe("Always answer briefly.");
    await expect(handlePicotConfig("read_append_system_md", {}, {})).resolves.toEqual({
      ok: true,
      data: { content: "Always answer briefly.", path: appendPath, exists: true },
    });
  });

  it("rejects non-string content for agent text files", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();

    // The gateway contract resolves with { ok: false, error } for handler
    // failures — it rejects only on transport/timeout errors.
    await expect(handlePicotConfig("write_agents_md", { content: 42 }, {})).resolves.toEqual({
      ok: false,
      error: "content must be a string",
    });
    await expect(
      handlePicotConfig("write_append_system_md", { content: null }, {}),
    ).resolves.toEqual({
      ok: false,
      error: "content must be a string",
    });
  });
});

describe("picot config auth operations", () => {
  it("stores and removes API keys without requiring registry authStorage", async () => {
    vi.stubEnv("HOME", "");
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const authPath = join(home, ".pi", "agent", "auth.json");

    await expect(
      handlePicotConfig("set_api_key", { provider: "openai", apiKey: "sk-test" }, {}),
    ).resolves.toEqual({ ok: true, data: { provider: "openai" } });

    expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({
      openai: { type: "api_key", key: "sk-test" },
    });

    await expect(handlePicotConfig("remove_api_key", { provider: "openai" }, {})).resolves.toEqual({
      ok: true,
      data: { provider: "openai" },
    });

    expect(existsSync(authPath)).toBe(true);
    expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({});
  });

  it("updates the active registry credential store before refreshing", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const credentials = {
      modify: vi.fn(
        async (_provider: string, _mutate: (store: unknown) => Promise<unknown>) => undefined,
      ),
      delete: vi.fn(async (_provider: string) => undefined),
    };
    const registry = {
      runtime: { credentials },
      refresh: vi.fn(async () => undefined),
    };

    await expect(
      handlePicotConfig(
        "set_api_key",
        { provider: "anthropic", apiKey: "sk-ant-test" },
        {
          modelRegistry: registry as never,
        },
      ),
    ).resolves.toEqual({ ok: true, data: { provider: "anthropic" } });

    expect(credentials.modify).toHaveBeenCalledWith("anthropic", expect.any(Function));
    const [, applyMutation] = credentials.modify.mock.calls[0] ?? [];
    expect(applyMutation).toBeTypeOf("function");
    await expect(applyMutation?.(undefined)).resolves.toEqual({
      type: "api_key",
      key: "sk-ant-test",
    });
    expect(registry.refresh).toHaveBeenCalledTimes(1);

    await expect(
      handlePicotConfig(
        "remove_api_key",
        { provider: "anthropic" },
        {
          modelRegistry: registry as never,
        },
      ),
    ).resolves.toEqual({ ok: true, data: { provider: "anthropic" } });

    expect(credentials.delete).toHaveBeenCalledWith("anthropic");
    expect(registry.refresh).toHaveBeenCalledTimes(2);
  });
});

describe("picot config custom provider operations", () => {
  it("saves a relay provider into models.json and stores the API key", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const credentials = {
      modify: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    };
    const registry = {
      runtime: { credentials },
      refresh: vi.fn(async () => undefined),
    };

    const result = await handlePicotConfig(
      "save_custom_provider",
      {
        providerId: "My Relay",
        baseUrl: "https://relay.example.com/v1",
        apiKey: "sk-test",
        protocol: "openai-completions",
        models: [{ id: "gpt-4o-mini", contextWindow: 32768, maxTokens: 4096 }],
      },
      { modelRegistry: registry as never },
    );

    expect(result).toMatchObject({
      ok: true,
      data: {
        providerId: "my-relay",
        protocol: "openai-completions",
        modelCount: 1,
        keyStored: true,
      },
    });
    const saved = JSON.parse(readFileSync(join(home, ".pi", "agent", "models.json"), "utf8"));
    expect(saved.providers["my-relay"]).toMatchObject({
      baseUrl: "https://relay.example.com/v1",
      api: "openai-completions",
      models: [
        expect.objectContaining({ id: "gpt-4o-mini", contextWindow: 32768, maxTokens: 4096 }),
      ],
    });
    expect(saved.providers["my-relay"].apiKey).toBeUndefined();
    expect(credentials.modify).toHaveBeenCalledWith("my-relay", expect.any(Function));
  });

  it("detects an OpenAI-compatible relay", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes("/v1/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [{ id: "gpt-4o-mini", context_window: 32768 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl as unknown as typeof fetch;
    try {
      const result = await handlePicotConfig(
        "detect_custom_provider",
        { baseUrl: "https://relay.example.com/v1", apiKey: "sk-test" },
        {},
      );
      expect(result.ok).toBe(true);
      expect(result).toMatchObject({
        data: {
          protocol: "openai-completions",
          models: [expect.objectContaining({ id: "gpt-4o-mini" })],
        },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("health-checks custom providers over HTTP instead of creating an agent session", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const { createAgentSession } = await import("@earendil-works/pi-coding-agent");
    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl as unknown as typeof fetch;
    const registry = {
      getAll: () => [
        {
          provider: "my-relay",
          id: "gpt-4o-mini",
          api: "openai-completions",
          baseUrl: "https://relay.example.com/v1",
        },
      ],
      getAvailable: async () => [{ provider: "my-relay", id: "gpt-4o-mini" }],
      getProviderAuthStatus: () => ({ configured: true }),
      getProviderDisplayName: () => "my-relay",
      refresh: vi.fn(),
      getApiKeyForProvider: async () => "sk-test",
    };
    try {
      const result = await handlePicotConfig(
        "check_model_health",
        { provider: "my-relay", modelId: "gpt-4o-mini" },
        { modelRegistry: registry },
      );
      expect(result.ok).toBe(true);
      expect(result).toMatchObject({
        data: { results: [expect.objectContaining({ provider: "my-relay", status: "healthy" })] },
      });
      expect(createAgentSession).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("picot config model catalog caching", () => {
  // The catalog re-probes every provider, and the composer re-reads it on each
  // session switch; the cache exists so a burst of reads costs one probe. Its
  // failure mode is a missed invalidation (stale catalog), so that is what
  // these cover.
  function fakeRegistry() {
    return {
      getAll: () => [
        {
          provider: "my-relay",
          id: "gpt-4o-mini",
          api: "openai-completions",
          baseUrl: "https://x/v1",
        },
      ],
      getAvailable: vi.fn(async () => [{ provider: "my-relay", id: "gpt-4o-mini" }]),
      getProviderAuthStatus: () => ({ configured: true }),
      getProviderDisplayName: () => "my-relay",
      refresh: vi.fn(async () => undefined),
      getApiKeyForProvider: async () => "sk-test",
    };
  }

  it("builds the catalog once for repeated reads inside the TTL", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const registry = fakeRegistry();
    const ctx = { modelRegistry: registry as never };
    const first = await handlePicotConfig("list_model_catalog", {}, ctx);
    const second = await handlePicotConfig("list_model_catalog", {}, ctx);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    // One probe for two reads: the second came from the cache.
    expect(registry.getAvailable).toHaveBeenCalledTimes(1);
  });

  it("hides models nobody enabled, and only an explicit true enables one", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const registry = fakeRegistry();
    const ctx = { modelRegistry: registry as never };

    const before = await handlePicotConfig("list_model_catalog", {}, ctx);
    const beforeModels = (before as { data: { providers: { models: { visible: boolean }[] }[] } })
      .data.providers[0].models;
    // Opt-in: a model with no stored preference reads as hidden.
    expect(beforeModels[0].visible).toBe(false);

    // A caller that omits `visible` must not accidentally enable the model.
    await handlePicotConfig(
      "set_model_visibility",
      { provider: "my-relay", modelId: "gpt-4o-mini" },
      ctx,
    );
    const afterOmitted = await handlePicotConfig("list_model_catalog", {}, ctx);
    expect(
      (afterOmitted as { data: { providers: { models: { visible: boolean }[] }[] } }).data
        .providers[0].models[0].visible,
    ).toBe(false);

    await handlePicotConfig(
      "set_model_visibility",
      { provider: "my-relay", modelId: "gpt-4o-mini", visible: true },
      ctx,
    );
    const afterEnable = await handlePicotConfig("list_model_catalog", {}, ctx);
    expect(
      (afterEnable as { data: { providers: { models: { visible: boolean }[] }[] } }).data
        .providers[0].models[0].visible,
    ).toBe(true);
  });

  it("invalidates the cache when visibility changes", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const registry = fakeRegistry();
    const ctx = { modelRegistry: registry as never };
    await handlePicotConfig("list_model_catalog", {}, ctx);
    await handlePicotConfig(
      "set_model_visibility",
      { provider: "my-relay", modelId: "gpt-4o-mini", visible: true },
      ctx,
    );
    await handlePicotConfig("list_model_catalog", {}, ctx);
    expect(registry.getAvailable).toHaveBeenCalledTimes(2);
  });

  it("invalidates the cache when an API key write refreshes the registry", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const registry = fakeRegistry();
    const ctx = { modelRegistry: registry as never };
    await handlePicotConfig("list_model_catalog", {}, ctx);
    await handlePicotConfig("set_api_key", { provider: "my-relay", apiKey: "sk-new" }, ctx);
    expect(registry.refresh).toHaveBeenCalled();
    await handlePicotConfig("list_model_catalog", {}, ctx);
    expect(registry.getAvailable).toHaveBeenCalledTimes(2);
  });
});

describe("picot config model catalog preferences snapshot", () => {
  // buildModelCatalog used to call isVisible()/getHealth() per model, each of
  // which re-read and re-parsed picot-models.json. It now takes one snapshot
  // after the opt-in migration. The read count is the contract, so count it
  // instead of timing it.
  function fakeRegistry(modelCount: number) {
    const models = Array.from({ length: modelCount }, (_, index) => ({
      provider: "my-relay",
      id: `model-${index}`,
      api: "openai-completions",
      baseUrl: "https://relay.example.com/v1",
    }));
    return {
      getAll: () => models,
      getAvailable: vi.fn(async () =>
        models.map((model) => ({ provider: model.provider, id: model.id })),
      ),
      getProviderAuthStatus: () => ({ configured: true }),
      getProviderDisplayName: () => "my-relay",
      refresh: vi.fn(async () => undefined),
      getApiKeyForProvider: async () => "sk-test",
    };
  }

  function prefsPath(home: string) {
    return join(home, ".pi", "agent", "picot-models.json");
  }

  function writePrefs(home: string, content: unknown) {
    mkdirSync(dirname(prefsPath(home)), { recursive: true });
    writeFileSync(prefsPath(home), JSON.stringify(content), "utf8");
  }

  function modelsOf(result: unknown) {
    return (
      result as {
        data: {
          providers: {
            provider: string;
            models: {
              id: string;
              visible: boolean;
              health: unknown;
              available: boolean;
              name?: string;
              contextWindow?: number;
            }[];
          }[];
        };
      }
    ).data.providers.flatMap((provider) => provider.models);
  }

  async function buildAndCount(homeKind: "new" | "marked", modelCount: number) {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    if (homeKind === "marked")
      writePrefs(home, { visibility: {}, health: {}, migratedOptIn: true });
    const before = prefsReadCount.reads;
    const result = await handlePicotConfig(
      "list_model_catalog",
      {},
      {
        modelRegistry: fakeRegistry(modelCount) as never,
      },
    );
    return { reads: prefsReadCount.reads - before, result, home };
  }

  it("reads the preferences file once for a brand-new agent dir, whatever the model count", async () => {
    const { reads, result, home } = await buildAndCount("new", 40);
    expect(result.ok).toBe(true);
    // Nothing to migrate, so the only read is the snapshot the builder indexes.
    expect(reads).toBe(1);
    // New users stay opt-in: the migration only stamps the marker.
    expect(modelsOf(result).every((model) => model.visible === false)).toBe(true);
    expect(JSON.parse(readFileSync(prefsPath(home), "utf8")).migratedOptIn).toBe(true);
  });

  it("does not scale preference reads with the number of models", async () => {
    const small = await buildAndCount("marked", 3);
    const large = await buildAndCount("marked", 60);
    expect(small.result.ok).toBe(true);
    expect(large.result.ok).toBe(true);
    // One read for the migration check plus the snapshot; the old code paid
    // two reads per model on top of that.
    expect(small.reads).toBeLessThanOrEqual(2);
    expect(large.reads).toBe(small.reads);
  });

  it("takes the snapshot after the legacy visibility migration", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    // Legacy file: health only, no visibility entries, no marker. Pre-flip
    // users saw every available model, so the migration enables them.
    writePrefs(home, { health: { "my-relay/model-0": { status: "healthy" } } });
    const before = prefsReadCount.reads;
    const result = await handlePicotConfig(
      "list_model_catalog",
      {},
      {
        modelRegistry: fakeRegistry(2) as never,
      },
    );

    // A snapshot read before the migration would report every model hidden.
    expect(modelsOf(result).map((model) => model.visible)).toEqual([true, true]);
    expect(prefsReadCount.reads - before).toBe(2);
  });

  it("falls back to an empty snapshot for unparseable preferences", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    mkdirSync(dirname(prefsPath(home)), { recursive: true });
    writeFileSync(prefsPath(home), "{ not json", "utf8");

    const result = await handlePicotConfig(
      "list_model_catalog",
      {},
      {
        modelRegistry: fakeRegistry(2) as never,
      },
    );

    expect(result.ok).toBe(true);
    // Unreadable legacy file: the migration still bulk-enables the available set.
    expect(modelsOf(result).map((model) => model.visible)).toEqual([true, true]);
    expect(modelsOf(result).map((model) => model.health)).toEqual([
      { status: "unknown" },
      { status: "unknown" },
    ]);
  });

  it("normalizes stored health and drops an invalid status", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    writePrefs(home, {
      visibility: { "my-relay/model-0": true },
      health: {
        "my-relay/model-0": {
          status: "unhealthy",
          checkedAt: "2026-01-02T03:04:05.000Z",
          latencyMs: 12,
          error: "boom",
        },
        "my-relay/model-1": { status: "bogus", latencyMs: 7 },
      },
      migratedOptIn: true,
    });

    const result = await handlePicotConfig(
      "list_model_catalog",
      {},
      {
        modelRegistry: fakeRegistry(2) as never,
      },
    );

    const models = modelsOf(result);
    expect(models[0]).toEqual({
      provider: "my-relay",
      id: "model-0",
      name: undefined,
      contextWindow: undefined,
      available: true,
      visible: true,
      health: {
        status: "unhealthy",
        checkedAt: "2026-01-02T03:04:05.000Z",
        latencyMs: 12,
        error: "boom",
      },
    });
    // An unknown status degrades to unknown, exactly like the accessor did.
    expect(models[1].health).toEqual({ status: "unknown" });
  });

  it("keeps one snapshot per build instead of caching preferences across builds", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    writePrefs(home, { visibility: {}, health: {}, migratedOptIn: true });
    const registry = fakeRegistry(2);
    const ctx = { modelRegistry: registry as never };

    expect(modelsOf(await handlePicotConfig("list_model_catalog", {}, ctx))[0].visible).toBe(false);
    // An out-of-process edit must show up on the next build (cache miss).
    writePrefs(home, { visibility: { "my-relay/model-0": true }, health: {}, migratedOptIn: true });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    expect(modelsOf(await handlePicotConfig("list_model_catalog", {}, ctx))[0].visible).toBe(true);
    vi.mocked(Date.now).mockRestore();
  });
});

describe("picot config model visibility opt-in migration", () => {
  function fakeRegistry() {
    return {
      getAll: () => [{ provider: "my-relay", id: "gpt-4o-mini", api: "openai-completions" }],
      getAvailable: vi.fn(async () => [{ provider: "my-relay", id: "gpt-4o-mini" }]),
      getProviderAuthStatus: () => ({ configured: true }),
      getProviderDisplayName: () => "my-relay",
      refresh: vi.fn(async () => undefined),
      getApiKeyForProvider: async () => "sk-test",
    };
  }

  function prefsPath(home: string) {
    return join(home, ".pi", "agent", "picot-models.json");
  }

  function firstModelVisible(result: unknown): boolean {
    return (result as { data: { providers: { models: { visible: boolean }[] }[] } }).data
      .providers[0].models[0].visible;
  }

  it("bulk-enables a legacy file's available models exactly once", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    // A pre-flip preferences file: health data, no visibility entries, no
    // marker. Under the old default every available model was visible.
    mkdirSync(dirname(prefsPath(home)), { recursive: true });
    writeFileSync(
      prefsPath(home),
      JSON.stringify({ health: { "my-relay/gpt-4o-mini": { status: "healthy" } } }),
      "utf8",
    );
    const registry = fakeRegistry();
    const ctx = { modelRegistry: registry as never };

    const first = await handlePicotConfig("list_model_catalog", {}, ctx);
    expect(firstModelVisible(first)).toBe(true);

    const stored = JSON.parse(readFileSync(prefsPath(home), "utf8"));
    expect(stored.migratedOptIn).toBe(true);
    expect(stored.visibility["my-relay/gpt-4o-mini"]).toBe(true);
    // The legacy health data survives the migration write.
    expect(stored.health["my-relay/gpt-4o-mini"]).toEqual({ status: "healthy" });
  });

  it("never re-enables a model the user disabled before the migration ran", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    mkdirSync(dirname(prefsPath(home)), { recursive: true });
    writeFileSync(
      prefsPath(home),
      JSON.stringify({ visibility: { "my-relay/gpt-4o-mini": false } }),
      "utf8",
    );
    const registry = fakeRegistry();
    const ctx = { modelRegistry: registry as never };

    const first = await handlePicotConfig("list_model_catalog", {}, ctx);
    expect(firstModelVisible(first)).toBe(false);
  });

  it("marks a brand-new file without enabling anything, and later models stay opt-in", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const registry = fakeRegistry();
    const ctx = { modelRegistry: registry as never };

    const first = await handlePicotConfig("list_model_catalog", {}, ctx);
    expect(firstModelVisible(first)).toBe(false);
    expect(JSON.parse(readFileSync(prefsPath(home), "utf8")).migratedOptIn).toBe(true);

    // A model appearing after the flip (new key, new release) must not be
    // bulk-enabled by anything.
    registry.getAll = () => [
      { provider: "my-relay", id: "gpt-4o-mini", api: "openai-completions" },
      { provider: "my-relay", id: "gpt-4.1", api: "openai-completions" },
    ];
    registry.getAvailable = vi.fn(async () => [
      { provider: "my-relay", id: "gpt-4o-mini" },
      { provider: "my-relay", id: "gpt-4.1" },
    ]);
    await handlePicotConfig("set_api_key", { provider: "my-relay", apiKey: "sk-new" }, ctx);
    const second = await handlePicotConfig("list_model_catalog", {}, ctx);
    const models = (
      second as { data: { providers: { models: { id: string; visible: boolean }[] }[] } }
    ).data.providers[0].models;
    expect(models.find((model) => model.id === "gpt-4.1")?.visible).toBe(false);
  });
});

describe("picot config decision model catalog", () => {
  type CatalogProvider = {
    provider: string;
    configured: boolean;
    models: { id: string; visible: boolean }[];
    decisionModels: { id: string; health: { status: string } }[];
  };

  function providersOf(result: unknown): CatalogProvider[] {
    return (result as { data: { providers: CatalogProvider[] } }).data.providers;
  }

  function registryWithDecisionModels() {
    const chat = [
      {
        provider: "shared",
        id: "shared-model",
        api: "openai-completions",
        baseUrl: "https://shared.example/v1",
      },
      {
        provider: "chat-only",
        id: "chat-1",
        api: "openai-completions",
        baseUrl: "https://chat.example/v1",
      },
    ];
    const classifiers = [
      { provider: "shared", id: "shared-model", type: "classifier", api: "pi-decision" },
      { provider: "shared", id: "decision-only", type: "classifier", api: "pi-decision" },
      { provider: "classifier-only", id: "cls-1", type: "classifier", api: "pi-decision" },
      { provider: "unauthed", id: "cls-hidden", type: "classifier", api: "pi-decision" },
    ];
    const availableClassifiers = classifiers.filter((model) => model.provider !== "unauthed");
    return {
      getAll: () => chat,
      getAvailable: vi.fn(async () => chat),
      getAvailableOfType: vi.fn(async () => availableClassifiers),
      getProviderAuthStatus: (provider: string) => ({ configured: provider !== "unauthed" }),
      getProviderDisplayName: (provider: string) => provider,
      refresh: vi.fn(async () => undefined),
      getApiKeyForProvider: async () => "test-key",
      classify: vi.fn(async () => ({ stopReason: "stop" })),
    };
  }

  it("enumerates classifiers separately, honors authentication, and adds classifier-only providers", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const registry = registryWithDecisionModels();

    const result = await handlePicotConfig(
      "list_model_catalog",
      {},
      { modelRegistry: registry as never },
    );

    expect(result.ok).toBe(true);
    const providers = providersOf(result);
    expect(providers.map((provider) => provider.provider)).toEqual([
      "chat-only",
      "classifier-only",
      "shared",
    ]);
    const shared = providers.find((provider) => provider.provider === "shared");
    expect(shared?.models.map((model) => model.id)).toEqual(["shared-model"]);
    expect(shared?.decisionModels.map((model) => model.id)).toEqual([
      "decision-only",
      "shared-model",
    ]);
    const classifierOnly = providers.find((provider) => provider.provider === "classifier-only");
    expect(classifierOnly).toMatchObject({
      configured: true,
      models: [],
      decisionModels: [expect.objectContaining({ id: "cls-1", health: { status: "unknown" } })],
    });
    const chatOnly = providers.find((provider) => provider.provider === "chat-only");
    expect(chatOnly?.decisionModels).toEqual([]);
    expect(registry.getAvailableOfType).toHaveBeenCalledWith("classifier");
  });

  it("keeps visibility and health checks on chat models when IDs collide", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const registry = registryWithDecisionModels();
    const ctx = { modelRegistry: registry as never };

    await handlePicotConfig(
      "set_model_visibility",
      { provider: "shared", modelId: "shared-model", visible: true },
      ctx,
    );
    const afterEnable = await handlePicotConfig("list_model_catalog", {}, ctx);
    const sharedAfterEnable = providersOf(afterEnable).find(
      (provider) => provider.provider === "shared",
    );
    expect(sharedAfterEnable?.models).toEqual([
      expect.objectContaining({ id: "shared-model", visible: true }),
    ]);
    expect(sharedAfterEnable?.decisionModels.map((model) => model.id)).toEqual([
      "decision-only",
      "shared-model",
    ]);

    await handlePicotConfig(
      "set_model_visibility",
      { provider: "shared", modelId: "shared-model", visible: false },
      ctx,
    );
    const afterDisable = await handlePicotConfig("list_model_catalog", {}, ctx);
    const sharedAfterDisable = providersOf(afterDisable).find(
      (provider) => provider.provider === "shared",
    );
    expect(sharedAfterDisable?.models).toEqual([
      expect.objectContaining({ id: "shared-model", visible: false }),
    ]);
    expect(sharedAfterDisable?.decisionModels.map((model) => model.id)).toEqual([
      "decision-only",
      "shared-model",
    ]);
  });

  it("checks classifier models only on request and stores their health separately", async () => {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const registry = registryWithDecisionModels();
    const ctx = { modelRegistry: registry as never };
    const prefsDir = join(home, ".pi", "agent");
    mkdirSync(prefsDir, { recursive: true });
    const prefsPath = join(prefsDir, "picot-models.json");
    writeFileSync(
      prefsPath,
      JSON.stringify({
        visibility: {},
        health: { "classifier-only/cls-1": { status: "unhealthy", error: "chat failure" } },
        migratedOptIn: true,
      }),
      "utf8",
    );

    const before = await handlePicotConfig("list_model_catalog", {}, ctx);
    expect(registry.classify).not.toHaveBeenCalled();
    const beforeClassifier = providersOf(before)
      .find((provider) => provider.provider === "classifier-only")
      ?.decisionModels.find((model) => model.id === "cls-1");
    expect(beforeClassifier?.health.status).toBe("unknown");

    const health = await handlePicotConfig(
      "check_model_health",
      { provider: "classifier-only" },
      ctx,
    );
    expect(health).toMatchObject({
      ok: true,
      data: {
        results: [
          expect.objectContaining({
            provider: "classifier-only",
            modelId: "cls-1",
            type: "classifier",
            status: "healthy",
          }),
        ],
      },
    });
    expect(registry.classify).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(readFileSync(prefsPath, "utf8"));
    expect(saved.health["classifier-only/cls-1"].status).toBe("unhealthy");
    expect(saved.decisionHealth["classifier-only/cls-1"].status).toBe("healthy");

    const after = await handlePicotConfig("list_model_catalog", {}, ctx);
    const afterClassifier = providersOf(after)
      .find((provider) => provider.provider === "classifier-only")
      ?.decisionModels.find((model) => model.id === "cls-1");
    expect(afterClassifier?.health.status).toBe("healthy");
  });

  it("sanitizes classifier health errors and marks failed checks unhealthy", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const registry = registryWithDecisionModels();
    registry.classify.mockResolvedValue({
      stopReason: "error",
      errorMessage: "Authorization: Bearer secret-token failed?api_key=leaked",
    } as never);
    const health = await handlePicotConfig(
      "check_model_health",
      { provider: "classifier-only" },
      { modelRegistry: registry as never },
    );
    expect(health).toMatchObject({
      ok: true,
      data: {
        results: [expect.objectContaining({ type: "classifier", status: "unhealthy" })],
      },
    });
    const error = (health as { data: { results: { error: string }[] } }).data.results[0].error;
    expect(error).not.toContain("secret-token");
    expect(error).not.toContain("leaked");
  });

  it("checks a provider's available chat and classifier models together", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const registry = registryWithDecisionModels();
    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl as unknown as typeof fetch;
    try {
      const health = await handlePicotConfig(
        "check_model_health",
        { provider: "shared" },
        { modelRegistry: registry as never },
      );
      expect(health.ok).toBe(true);
      const results = (health as { data: { results: { modelId: string; type: string }[] } }).data
        .results;
      expect(results).toContainEqual(
        expect.objectContaining({ provider: "shared", modelId: "shared-model", type: "chat" }),
      );
      expect(
        results
          .filter((result) => result.type === "classifier")
          .map((result) => result.modelId)
          .sort(),
      ).toEqual(["decision-only", "shared-model"]);
      expect(registry.classify).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("picot config oauth operations", () => {
  it("rejects oauth_logout for providers outside the codex whitelist (design §3)", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");

    await expect(handlePicotConfig("oauth_logout", { provider: "anthropic" }, {})).resolves.toEqual(
      { ok: false, error: "Unsupported OAuth provider" },
    );
    await expect(handlePicotConfig("oauth_logout", {}, {})).resolves.toEqual({
      ok: false,
      error: "Unsupported OAuth provider",
    });
    // Rejected before any runtime is constructed — the op surface never
    // forwards a non-codex provider to runtime.logout().
    expect(ModelRuntime.create).not.toHaveBeenCalled();
  });
});

// Settings mutations must ride the same proper-lockfile protocol Pi itself
// uses (skill-inventory.ts withSettingsLock). A bare read-modify-write loses
// concurrent updates from another window or Pi process — the 07-24 lesson.
describe("picot config settings writes share the settings lock", () => {
  const LOCK_HOLD_MS = 250;

  async function writeUnderExternalLock(
    op: string,
    params: Record<string, unknown>,
    initialSettings: Record<string, unknown>,
    expectedData: Record<string, unknown>,
    finalAssert: (settings: Record<string, unknown>) => void,
  ) {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const settingsPath = join(home, ".pi", "agent", "settings.json");
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify(initialSettings), "utf8");

    // Hold the lock exactly the way another writer would: the shared
    // `${settings.json}.lock` directory from the proper-lockfile protocol.
    const lockDir = `${settingsPath}.lock`;
    mkdirSync(lockDir);
    const pending = handlePicotConfig(op, params, {});
    try {
      await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS));
      // A bare writer would have replaced the file while the lock was held.
      const midWrite = JSON.parse(readFileSync(settingsPath, "utf8"));
      expect(midWrite).toEqual(initialSettings);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
    // Released: the writer completes through the lock protocol.
    const result = await pending;
    expect(result).toEqual({ ok: true, data: expectedData });
    const finalSettings = JSON.parse(readFileSync(settingsPath, "utf8"));
    finalAssert(finalSettings);
    // The lock directory must not survive the write.
    expect(existsSync(lockDir)).toBe(false);
  }

  it("set_default_thinking_level waits for the settings lock and preserves unrelated keys", async () => {
    await writeUnderExternalLock(
      "set_default_thinking_level",
      { level: "high", scope: "global" },
      { defaultThinkingLevel: "low", otherKey: "keep" },
      expect.objectContaining({ level: "high", scope: "global" }),
      (settings) => {
        expect(settings.defaultThinkingLevel).toBe("high");
        expect(settings.otherKey).toBe("keep");
      },
    );
  });

  it("set_default_auto_compaction waits for the settings lock and preserves unrelated compaction keys", async () => {
    await writeUnderExternalLock(
      "set_default_auto_compaction",
      { enabled: false, scope: "global" },
      { compaction: { enabled: true, threshold: 42 }, otherKey: "keep" },
      expect.objectContaining({ enabled: false, scope: "global" }),
      (settings) => {
        expect(settings.compaction).toEqual({ enabled: false, threshold: 42 });
        expect(settings.otherKey).toBe("keep");
      },
    );
  });
  it("set_default_codemode waits for the settings lock and preserves unrelated defaultTools tokens", async () => {
    await writeUnderExternalLock(
      "set_default_codemode",
      { enabled: true },
      { defaultTools: ["+tool_search"], otherKey: "keep" },
      expect.objectContaining({ enabled: true }),
      (settings) => {
        expect(settings.defaultTools).toEqual(["+tool_search", "+codemode"]);
        expect(settings.otherKey).toBe("keep");
      },
    );
  });
});

describe("picot config MCP project admission", () => {
  const MARKER = "PI_STUDIO_MCP_PROJECT_ROOT";

  async function fixture() {
    const { home, handlePicotConfig } = await loadConfigWithTempHome();
    const agentDir = join(home, ".pi", "agent");
    const project = join(home, "workspace");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(agentDir, "mcp.json"),
      JSON.stringify({ mcpServers: { docs: { url: "https://example.test/mcp" } } }),
      "utf8",
    );
    const projectFile = join(project, ".pi", "mcp.json");
    return { home, agentDir, project, projectFile, handlePicotConfig };
  }

  function trustFile(home: string): string {
    return join(home, ".pi", "agent", "trust.json");
  }

  it("keeps the global inventory usable and rejects project ops without a host marker", async () => {
    const { project, projectFile, handlePicotConfig } = await fixture();
    const listed = await handlePicotConfig(
      "mcp_list_servers",
      {},
      { cwd: project, isProjectTrusted: () => true },
    );
    expect(listed).toMatchObject({
      ok: true,
      data: {
        projectAvailable: false,
        projectTrusted: false,
        groups: { piGlobal: [{ name: "docs" }] },
      },
    });

    await expect(
      handlePicotConfig(
        "mcp_import_global_overrides",
        {},
        { cwd: project, isProjectTrusted: () => true },
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(existsSync(projectFile)).toBe(false);
  });

  it("rejects a marker that does not name the request cwd", async () => {
    const { home, project, projectFile, handlePicotConfig } = await fixture();
    vi.stubEnv(MARKER, home);
    await expect(
      handlePicotConfig(
        "mcp_import_global_overrides",
        {},
        { cwd: project, isProjectTrusted: () => true },
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(existsSync(projectFile)).toBe(false);
  });

  it("imports for a trusted project whose marker matches the canonical cwd", async () => {
    const { home, project, projectFile, handlePicotConfig } = await fixture();
    vi.stubEnv(MARKER, project);
    writeFileSync(trustFile(home), JSON.stringify({ [realpathSync(project)]: true }), "utf8");

    const result = await handlePicotConfig(
      "mcp_import_global_overrides",
      {},
      { cwd: project, isProjectTrusted: () => true },
    );
    expect(result).toMatchObject({ ok: true, data: { imported: ["docs"], changed: true } });
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({
      mcpServers: { docs: { enabled: true, exposure: "codemode", toolExposure: {} } },
    });
  });

  it("accepts a symlinked cwd alias when the marker resolves to the same directory", async () => {
    const { home, project, projectFile, handlePicotConfig } = await fixture();
    const alias = join(home, "workspace-alias");
    symlinkSync(project, alias);
    vi.stubEnv(MARKER, project);
    writeFileSync(trustFile(home), JSON.stringify({ [realpathSync(project)]: true }), "utf8");

    const result = await handlePicotConfig(
      "mcp_import_global_overrides",
      {},
      { cwd: alias, isProjectTrusted: () => true },
    );
    expect(result).toMatchObject({ ok: true, data: { imported: ["docs"] } });
    expect(existsSync(projectFile)).toBe(true);
  });

  it("rejects project ops when the runtime reports the project untrusted", async () => {
    const { project, projectFile, handlePicotConfig } = await fixture();
    vi.stubEnv(MARKER, project);
    await expect(
      handlePicotConfig(
        "mcp_import_global_overrides",
        {},
        { cwd: project, isProjectTrusted: () => false },
      ),
    ).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/trust/i) });
    await expect(
      handlePicotConfig("mcp_import_global_overrides", {}, { cwd: project }),
    ).resolves.toMatchObject({ ok: false });
    expect(existsSync(projectFile)).toBe(false);
  });

  it("fails closed when the trust store records a nearer false", async () => {
    const { home, project, projectFile, handlePicotConfig } = await fixture();
    vi.stubEnv(MARKER, project);
    writeFileSync(
      trustFile(home),
      JSON.stringify({ [realpathSync(project)]: false, [home]: true }),
      "utf8",
    );
    await expect(
      handlePicotConfig(
        "mcp_import_global_overrides",
        {},
        { cwd: project, isProjectTrusted: () => true },
      ),
    ).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/trust/i) });
    expect(existsSync(projectFile)).toBe(false);
  });

  it("inherits a saved trust decision from a parent directory", async () => {
    const { home, project, projectFile, handlePicotConfig } = await fixture();
    vi.stubEnv(MARKER, project);
    writeFileSync(trustFile(home), JSON.stringify({ [home]: true }), "utf8");
    await expect(
      handlePicotConfig(
        "mcp_import_global_overrides",
        {},
        { cwd: project, isProjectTrusted: () => true },
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(existsSync(projectFile)).toBe(true);
  });

  /**
   * Trust is re-read inside the settings lock. The wait is made controllable by
   * pre-creating the lock directory, so the revocation lands exactly between
   * admission and the critical section.
   */
  function holdProjectLock(projectFile: string): () => void {
    const lockDir = `${projectFile}.lock`;
    mkdirSync(lockDir, { recursive: true });
    return () => rmSync(lockDir, { recursive: true, force: true });
  }

  const UNTRUSTED_MESSAGE =
    "This project is not trusted; project MCP settings are unavailable until you trust it";

  it("rejects an import with the untrusted error when trust is withdrawn while waiting", async () => {
    const { home, project, projectFile, handlePicotConfig } = await fixture();
    const projectReal = realpathSync(project);
    vi.stubEnv(MARKER, project);
    writeFileSync(trustFile(home), JSON.stringify({ [projectReal]: true }), "utf8");
    mkdirSync(join(project, ".pi"), { recursive: true });
    const release = holdProjectLock(projectFile);

    const pending = handlePicotConfig(
      "mcp_import_global_overrides",
      {},
      { cwd: project, isProjectTrusted: () => true },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    writeFileSync(trustFile(home), JSON.stringify({ [projectReal]: false }), "utf8");
    release();

    await expect(pending).resolves.toEqual({ ok: false, error: UNTRUSTED_MESSAGE });
    expect(existsSync(projectFile)).toBe(false);
  });

  it("rejects a project save with the untrusted error when trust is withdrawn while waiting", async () => {
    const { home, project, projectFile, handlePicotConfig } = await fixture();
    const projectReal = realpathSync(project);
    vi.stubEnv(MARKER, project);
    writeFileSync(trustFile(home), JSON.stringify({ [projectReal]: true }), "utf8");
    mkdirSync(join(project, ".pi"), { recursive: true });
    const release = holdProjectLock(projectFile);

    const pending = handlePicotConfig(
      "mcp_save_server",
      {
        scope: "project",
        name: "docs",
        kind: "definition",
        intent: "create",
        entry: { command: "run" },
        expectedRevision: "missing",
      },
      { cwd: project, isProjectTrusted: () => true },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    writeFileSync(trustFile(home), JSON.stringify({ [projectReal]: false }), "utf8");
    release();

    await expect(pending).resolves.toEqual({ ok: false, error: UNTRUSTED_MESSAGE });
    expect(existsSync(projectFile)).toBe(false);
  });

  it("fails closed on a malformed trust store without breaking the global inventory", async () => {
    const { home, project, projectFile, handlePicotConfig } = await fixture();
    vi.stubEnv(MARKER, project);
    writeFileSync(trustFile(home), "{ not json", "utf8");
    const listed = await handlePicotConfig(
      "mcp_list_servers",
      {},
      { cwd: project, isProjectTrusted: () => true },
    );
    expect(listed).toMatchObject({
      ok: true,
      data: { projectAvailable: true, projectTrusted: false, groups: { project: [] } },
    });
    await expect(
      handlePicotConfig(
        "mcp_import_global_overrides",
        {},
        { cwd: project, isProjectTrusted: () => true },
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(existsSync(projectFile)).toBe(false);
  });

  it("rejects a project op when the admitted root path is replaced by a symlink", async () => {
    const { home, project, handlePicotConfig } = await fixture();
    vi.stubEnv(MARKER, project);
    writeFileSync(trustFile(home), JSON.stringify({ [realpathSync(project)]: true }), "utf8");
    // The host issued this canonical root at spawn. The directory is renamed
    // away and its path now points at another tree that carries its own MCP
    // files: the new target must not become an authorized root.
    const outside = join(home, "outside");
    mkdirSync(join(outside, ".pi"), { recursive: true });
    const outsideFile = join(outside, ".pi", "mcp.json");
    writeFileSync(
      outsideFile,
      JSON.stringify({ mcpServers: { leaked: { command: "x" } } }, null, 2),
      "utf8",
    );
    const outsideBefore = readFileSync(outsideFile, "utf8");
    const original = `${project}-original`;
    renameSync(project, original);
    symlinkSync(outside, project);

    await expect(
      handlePicotConfig(
        "mcp_import_global_overrides",
        {},
        { cwd: project, isProjectTrusted: () => true },
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(readFileSync(outsideFile, "utf8")).toBe(outsideBefore);
    expect(existsSync(join(original, ".pi", "mcp.json"))).toBe(false);
  });

  it("rejects a project op when an ancestor of the admitted root is replaced", async () => {
    const { home, handlePicotConfig } = await fixture();
    const nested = join(home, "nest", "deep");
    mkdirSync(join(nested, ".pi"), { recursive: true });
    vi.stubEnv(MARKER, nested);
    writeFileSync(trustFile(home), JSON.stringify({ [realpathSync(nested)]: true }), "utf8");
    const outside = join(home, "outside-ancestor", "deep");
    mkdirSync(join(outside, ".pi"), { recursive: true });
    const outsideFile = join(outside, ".pi", "mcp.json");
    writeFileSync(outsideFile, JSON.stringify({ mcpServers: {} }, null, 2), "utf8");
    const outsideBefore = readFileSync(outsideFile, "utf8");
    renameSync(join(home, "nest"), join(home, "nest-original"));
    symlinkSync(join(home, "outside-ancestor"), join(home, "nest"));

    // Both the marker and the request cwd still resolve to the same (new)
    // directory, so a realpath-equality-only check would admit it.
    await expect(
      handlePicotConfig(
        "mcp_import_global_overrides",
        {},
        { cwd: nested, isProjectTrusted: () => true },
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(readFileSync(outsideFile, "utf8")).toBe(outsideBefore);
    expect(existsSync(join(home, "nest-original", "deep", ".pi", "mcp.json"))).toBe(false);
  });
});

describe("picot config MCP agent root", () => {
  it("reads the MCP globals and trust store from PI_CODING_AGENT_DIR", async () => {
    const home = mkdtempSync(join(tmpdir(), "picot-config-home-"));
    tempHomes.push(home);
    const customAgent = mkdtempSync(join(tmpdir(), "picot-config-agent-"));
    tempHomes.push(customAgent);
    // The home agent dir holds a decoy: only the custom root may be read.
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "mcp.json"),
      JSON.stringify({ mcpServers: { home_only: { command: "home" } } }),
      "utf8",
    );
    writeFileSync(
      join(customAgent, "mcp.json"),
      JSON.stringify({ mcpServers: { custom_only: { command: "custom" } } }),
      "utf8",
    );
    const projectRoot = join(home, "workspace");
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(
      join(customAgent, "trust.json"),
      JSON.stringify({ [realpathSync(projectRoot)]: false }),
      "utf8",
    );

    vi.resetModules();
    vi.stubEnv("PI_CODING_AGENT_DIR", customAgent);
    process.env.HOME = home;
    const { handlePicotConfig } = await import("./picot-config.ts");

    const listed = await handlePicotConfig("mcp_list_servers", {}, { cwd: projectRoot });
    expect(listed).toMatchObject({
      ok: true,
      data: { groups: { piGlobal: [{ name: "custom_only" }] } },
    });

    // The trust store of the custom root is the one that gates project writes.
    vi.stubEnv("PI_STUDIO_MCP_PROJECT_ROOT", projectRoot);
    await expect(
      handlePicotConfig(
        "mcp_import_global_overrides",
        {},
        {
          cwd: projectRoot,
          isProjectTrusted: () => true,
        },
      ),
    ).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/trust/i) });
    expect(existsSync(join(projectRoot, ".pi", "mcp.json"))).toBe(false);
  });
});

describe("context projection operation", () => {
  it("returns counts, status, identity, and revision without prompt or message text", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const promptSecret = "SYSTEM-PROMPT-SECRET";
    const bodySecret = "USER-BODY-SECRET";
    const result = await handlePicotConfig(
      "context_projection",
      {},
      {
        getSystemPrompt: () => promptSecret,
        getActiveTools: () => [],
        getAllTools: () => [],
        sessionManager: {
          getSessionFile: () => "/tmp/projection-session.jsonl",
          getLeafId: () => "leaf-1",
          getSessionId: () => "session-1",
          buildSessionProjection: () => ({
            entries: [
              {
                sourceEntry: { id: "e1", type: "message" },
                messages: [{ role: "user", content: bodySecret }],
              },
            ],
            messages: [],
          }),
        },
        model: { provider: "acme", id: "m1" },
      },
    );
    expect(result.ok).toBe(true);
    const data = (result as { ok: true; data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      version: 1,
      charsPerToken: 4,
      sessionFile: "/tmp/projection-session.jsonl",
      leafId: "leaf-1",
      model: { provider: "acme", id: "m1" },
      system: {
        status: "ok",
        chars: promptSecret.length,
        tokens: Math.round(promptSecret.length / 4),
      },
      tools: { status: "ok", chars: 0, tokens: 0, activeCount: 0, missingCount: 0 },
    });
    expect((data.history as { chars: number }).chars).toBe(bodySecret.length);
    expect(typeof data.revision).toBe("string");
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain(promptSecret);
    expect(encoded).not.toContain(bodySecret);
  });

  it("reports context_budget from the session entry count", async () => {
    const { handlePicotConfig } = await loadConfigWithTempHome();
    const result = await handlePicotConfig("context_budget", {}, {
      sessionManager: {
        getEntryCount: () => 2,
        getEntries: () => [],
      },
    } as never);
    expect(result).toEqual({ ok: true, data: { withinBudget: true } });
  });
});
