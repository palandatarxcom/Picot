// ABOUTME: Covers the display-only model catalog cache: projection, keying, and failure handling.
// ABOUTME: The cache may only ever shorten a first paint; it must never carry secrets or block the live read.

import { describe, expect, it, vi } from "vitest";
import {
  catalogCacheKey,
  clearCatalogCache,
  previewModels,
  readCatalogCache,
  setCachedModelVisibility,
  writeCatalogCache,
} from "./catalog-cache.js";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    keys: () => [...map.keys()],
    dump: () => [...map.entries()],
  };
}

const LIVE_CATALOG = [
  {
    provider: "anthropic",
    displayName: "Anthropic",
    label: "OAuth",
    configured: true,
    source: "oauth",
    // Not whitelisted: never persisted.
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-live-secret",
    models: [
      {
        provider: "anthropic",
        id: "claude-sonnet",
        name: "Claude Sonnet",
        contextWindow: 200000,
        available: true,
        visible: true,
        health: { status: "unhealthy", latencyMs: 1200, error: "401 invalid sk-live-secret" },
      },
      {
        provider: "anthropic",
        id: "claude-haiku",
        name: "Claude Haiku",
        contextWindow: 100000,
        available: true,
        visible: false,
        health: { status: "healthy", latencyMs: 40 },
      },
    ],
  },
];

describe("catalog cache projection", () => {
  it("persists only display fields, never credentials or health error text", () => {
    const storage = memoryStorage();
    expect(writeCatalogCache(LIVE_CATALOG, { storage, host: "local" })).toBe(true);

    const raw = storage.getItem(catalogCacheKey("local"));
    expect(raw).not.toContain("sk-live-secret");
    expect(raw).not.toContain("baseUrl");
    expect(raw).not.toContain("401 invalid");
    expect(raw).not.toContain("latencyMs");
    expect(JSON.parse(raw)).toEqual({
      schema: 1,
      savedAt: expect.any(Number),
      requestedAt: expect.any(Number),
      invalidatedAt: expect.any(Number),
      providers: [
        {
          provider: "anthropic",
          displayName: "Anthropic",
          label: "OAuth",
          configured: true,
          source: "oauth",
          models: [
            {
              id: "claude-sonnet",
              name: "Claude Sonnet",
              contextWindow: 200000,
              visible: true,
              healthy: false,
            },
            {
              id: "claude-haiku",
              name: "Claude Haiku",
              contextWindow: 100000,
              visible: false,
              healthy: true,
            },
          ],
        },
      ],
    });
  });

  it("keys the cache by schema and host, not by model names", () => {
    const storage = memoryStorage();
    writeCatalogCache(LIVE_CATALOG, { storage, host: "local" });
    expect(readCatalogCache({ storage, host: "local" })).not.toBeNull();
    // Another host owns another agent config: its first paint must stay empty.
    expect(readCatalogCache({ storage, host: "studio-2" })).toBeNull();
  });

  it("drops unparseable, other-schema, and shapeless entries", () => {
    const storage = memoryStorage();
    const key = catalogCacheKey("local");
    storage.setItem(key, "{ not json");
    expect(readCatalogCache({ storage, host: "local" })).toBeNull();
    expect(storage.getItem(key)).toBeNull();

    storage.setItem(key, JSON.stringify({ schema: 0, providers: [] }));
    expect(readCatalogCache({ storage, host: "local" })).toBeNull();
    expect(storage.getItem(key)).toBeNull();

    storage.setItem(key, JSON.stringify({ schema: 1, savedAt: 1, providers: "nope" }));
    expect(readCatalogCache({ storage, host: "local" })).toBeNull();
  });

  it("degrades silently when storage is missing or refuses", () => {
    const thrower = {
      getItem: vi.fn(() => {
        throw new Error("denied");
      }),
      setItem: vi.fn(() => {
        throw new Error("denied");
      }),
      removeItem: vi.fn(() => {
        throw new Error("denied");
      }),
    };
    expect(readCatalogCache({ storage: thrower, host: "local" })).toBeNull();
    expect(writeCatalogCache(LIVE_CATALOG, { storage: thrower, host: "local" })).toBe(false);
    expect(() => clearCatalogCache({ storage: thrower, host: "local" })).not.toThrow();
    expect(readCatalogCache({ storage: { getItem: () => null }, host: "local" })).toBeNull();
  });

  it("refuses a response whose read started before the entry already stored", () => {
    const storage = memoryStorage();
    // The stored entry came from a read that started at 900.
    writeCatalogCache(LIVE_CATALOG, { storage, host: "local", requestedAt: 900, savedAt: 950 });
    const stale = [
      {
        provider: "anthropic",
        displayName: "Anthropic",
        configured: true,
        models: [{ provider: "anthropic", id: "claude-haiku", visible: true }],
      },
    ];
    expect(writeCatalogCache(stale, { storage, host: "local", requestedAt: 500 })).toBe(false);
    expect(readCatalogCache({ storage, host: "local" }).providers[0].models).toHaveLength(2);
    // A read started after it still wins, however late it answers.
    expect(writeCatalogCache(stale, { storage, host: "local", requestedAt: 1000 })).toBe(true);
    expect(readCatalogCache({ storage, host: "local" }).providers[0].models).toHaveLength(1);
  });

  it("ranks reads by when they started, not by when the earlier one finished", () => {
    const storage = memoryStorage();
    // A started at 100 and finished at 200: its write is already stored.
    writeCatalogCache(LIVE_CATALOG, { storage, host: "local", requestedAt: 100, savedAt: 200 });
    const newer = [
      {
        provider: "anthropic",
        displayName: "Anthropic",
        configured: true,
        models: [{ provider: "anthropic", id: "claude-haiku", visible: true }],
      },
    ];
    // B started at 190 (newer read) and finished at 250. A's completion time
    // must not outrank B's start, or the fresher read is silently dropped.
    expect(
      writeCatalogCache(newer, { storage, host: "local", requestedAt: 190, savedAt: 250 }),
    ).toBe(true);
    expect(readCatalogCache({ storage, host: "local" }).providers[0].models).toHaveLength(1);
  });

  it("covers both response orders of two overlapping reads", () => {
    const older = [
      {
        provider: "anthropic",
        displayName: "Anthropic",
        configured: true,
        models: [{ provider: "anthropic", id: "claude-sonnet", visible: true }],
      },
    ];
    const newer = [
      {
        provider: "anthropic",
        displayName: "Anthropic",
        configured: true,
        models: [{ provider: "anthropic", id: "claude-haiku", visible: true }],
      },
    ];

    // The newer read answers first and the older read answers last.
    const first = memoryStorage();
    expect(
      writeCatalogCache(newer, { storage: first, host: "local", requestedAt: 200, savedAt: 210 }),
    ).toBe(true);
    expect(
      writeCatalogCache(older, { storage: first, host: "local", requestedAt: 100, savedAt: 900 }),
    ).toBe(false);
    expect(readCatalogCache({ storage: first, host: "local" }).providers[0].models[0].id).toBe(
      "claude-haiku",
    );

    // The older read answers first and the newer read answers last.
    const second = memoryStorage();
    expect(
      writeCatalogCache(older, { storage: second, host: "local", requestedAt: 100, savedAt: 110 }),
    ).toBe(true);
    expect(
      writeCatalogCache(newer, { storage: second, host: "local", requestedAt: 200, savedAt: 900 }),
    ).toBe(true);
    expect(readCatalogCache({ storage: second, host: "local" }).providers[0].models[0].id).toBe(
      "claude-haiku",
    );
  });

  it("fences off reads that started before a visibility mutation", () => {
    const storage = memoryStorage();
    writeCatalogCache(LIVE_CATALOG, { storage, host: "local", requestedAt: 0 });
    vi.stubGlobal("localStorage", storage);
    try {
      expect(setCachedModelVisibility("anthropic", "claude-haiku", true)).toBe(true);
      const mutated = readCatalogCache({ storage, host: "local" });
      expect(mutated.providers[0].models.map((model) => model.visible)).toEqual([true, true]);
      // A read that started before the mutation carries pre-mutation
      // visibility and must not revert the user's write.
      expect(writeCatalogCache(LIVE_CATALOG, { storage, host: "local", requestedAt: 0 })).toBe(
        false,
      );
      expect(readCatalogCache({ storage, host: "local" }).providers[0].models[1].visible).toBe(
        true,
      );
      // A read that starts after the mutation is still authoritative.
      const later = LIVE_CATALOG.map((provider) => ({
        ...provider,
        models: provider.models.map((model) => ({
          ...model,
          visible: model.id === "claude-sonnet",
        })),
      }));
      expect(
        writeCatalogCache(later, {
          storage,
          host: "local",
          requestedAt: Date.now() + 1000,
        }),
      ).toBe(true);
      expect(readCatalogCache({ storage, host: "local" }).providers[0].models[1].visible).toBe(
        false,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("mirrors a visibility write into the cached entry", () => {
    const storage = memoryStorage();
    writeCatalogCache(LIVE_CATALOG, { storage, host: "local" });
    vi.stubGlobal("localStorage", storage);
    try {
      expect(setCachedModelVisibility("anthropic", "claude-haiku", true)).toBe(true);
      const models = readCatalogCache({ storage, host: "local" }).providers[0].models;
      expect(models.map((model) => [model.id, model.visible])).toEqual([
        ["claude-sonnet", true],
        ["claude-haiku", true],
      ]);
      // A model the entry does not know cannot be updated, and nothing else is
      // rewritten.
      expect(setCachedModelVisibility("anthropic", "gpt-9", true)).toBe(false);
      expect(readCatalogCache({ storage, host: "local" }).providers[0].models).toHaveLength(2);
      clearCatalogCache({ storage, host: "local" });
      expect(readCatalogCache({ storage, host: "local" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("previews only the enabled models, stripped of availability and health", () => {
    const entry = readCatalogCache({
      storage: memoryStorage({
        [catalogCacheKey("local")]: JSON.stringify({
          schema: 1,
          savedAt: 1,
          providers: [
            {
              provider: "anthropic",
              displayName: "Anthropic",
              configured: true,
              models: [
                {
                  id: "claude-sonnet",
                  name: "Claude Sonnet",
                  contextWindow: 200000,
                  visible: true,
                },
                { id: "claude-haiku", name: "", contextWindow: null, visible: false },
              ],
            },
          ],
        }),
      }),
      host: "local",
    });
    expect(previewModels(entry)).toEqual([
      { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet", contextWindow: 200000 },
    ]);
    expect(previewModels(null)).toEqual([]);
  });
});
