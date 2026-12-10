// ABOUTME: Persists a display-only projection of the last live model catalog.
// ABOUTME: Lets the composer and Settings paint model rows before the runtime answers.

import { resolveHostFromUrl } from "../app/host-connection.js";

const STORAGE_KEY = "picot.models.catalog";
// Bump when the projection below changes shape: an older entry is then
// discarded instead of being misread.
const SCHEMA = 1;

function safeStorage(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * One cache per host: the host owns the agent config (`~/.pi/agent`) the
 * catalog was read from, so a window pointed at another host must not paint
 * this one's providers. The schema rides in the key so a stale entry survives
 * as an unmatched key rather than a parse error.
 */
export function catalogCacheKey(host = resolveHostFromUrl()) {
  return `${STORAGE_KEY}.${SCHEMA}.${host}`;
}

/**
 * Health as a boolean only: no timestamps, no latency, no error text. Accepts
 * the live shape (`health.status`) and the stored one (`healthy`), so a cached
 * entry can be validated by the same projection that wrote it.
 */
function healthVerdict(model) {
  if (typeof model.healthy === "boolean") return model.healthy;
  if (model.health?.status === "healthy") return true;
  if (model.health?.status === "unhealthy") return false;
  return null;
}

// Whitelist projection: the catalog also carries provider auth source labels
// and health error text, which are neither needed to paint rows nor safe to
// keep in plain localStorage.
function projectProvider(provider) {
  if (!provider || typeof provider !== "object") return null;
  const name = typeof provider.provider === "string" ? provider.provider.trim() : "";
  if (!name) return null;
  const models = Array.isArray(provider.models)
    ? provider.models
        .filter((model) => model && typeof model.id === "string" && model.id.trim())
        .map((model) => ({
          id: model.id,
          name: typeof model.name === "string" ? model.name : "",
          contextWindow:
            Number.isFinite(model.contextWindow) && model.contextWindow > 0
              ? model.contextWindow
              : null,
          visible: model.visible === true,
          healthy: healthVerdict(model),
        }))
    : [];
  return {
    provider: name,
    displayName: typeof provider.displayName === "string" ? provider.displayName : "",
    label: typeof provider.label === "string" ? provider.label : "",
    configured: provider.configured === true,
    source: typeof provider.source === "string" ? provider.source : "",
    models,
  };
}

function projectCatalog(providers) {
  if (!Array.isArray(providers)) return null;
  return providers.map(projectProvider).filter(Boolean);
}

function timestamp(value) {
  return Number.isFinite(value) ? value : 0;
}

function readEntry(store, key) {
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.schema !== SCHEMA || !Array.isArray(parsed.providers)) return null;
    const providers = projectCatalog(parsed.providers);
    if (!providers) return null;
    return {
      savedAt: timestamp(parsed.savedAt),
      // When the read that produced this entry started: the only fair way to
      // rank two overlapping reads.
      requestedAt: timestamp(parsed.requestedAt),
      // When a local mutation last republished the entry: reads that started
      // before it carry pre-mutation data and must not be stored.
      invalidatedAt: timestamp(parsed.invalidatedAt),
      providers,
    };
  } catch {
    return null;
  }
}

/**
 * The cached projection, or null when there is nothing trustworthy to paint:
 * absent, unparseable, another schema, or a storage that refuses reads. The
 * caller then shows its normal loading state; the live read is never blocked.
 */
export function readCatalogCache({ storage = null, host } = {}) {
  const store = safeStorage(storage);
  if (!store) return null;
  const key = catalogCacheKey(host);
  const entry = readEntry(store, key);
  if (!entry) {
    try {
      store.removeItem(key);
    } catch {
      // A storage that cannot drop a bad entry still must not fail the caller.
    }
    return null;
  }
  return entry;
}

/**
 * Store the live catalog. `requestedAt` is when the live read started: reads
 * are ranked by when they started, never by when they finished, so a slow
 * older response cannot overwrite a fast newer one and a fast newer response
 * is not rejected because an older one happened to finish later.
 */
export function writeCatalogCache(
  providers,
  { storage = null, host, requestedAt = 0, savedAt = Date.now() } = {},
) {
  const store = safeStorage(storage);
  if (!store) return false;
  const projected = projectCatalog(providers);
  if (!projected) return false;
  const key = catalogCacheKey(host);
  const existing = readEntry(store, key);
  if (existing) {
    // Request ordering: a read that started later already stored its answer.
    if (existing.requestedAt > requestedAt) return false;
    // Mutation fence: a local write (visibility mirror) republished the entry
    // after this read started, so this read predates the user's change.
    if (existing.invalidatedAt > requestedAt) return false;
  }
  try {
    store.setItem(
      key,
      JSON.stringify({
        schema: SCHEMA,
        savedAt,
        requestedAt,
        invalidatedAt: existing?.invalidatedAt ?? 0,
        providers: projected,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Mirror a visibility write so the next first paint does not revert it. The
 * mirror also fences the entry: any live read that started before this write
 * carries pre-mutation visibility and is rejected when it lands.
 */
export function setCachedModelVisibility(
  provider,
  modelId,
  visible,
  { savedAt = Date.now() } = {},
) {
  const entry = readCatalogCache();
  if (!entry) return false;
  const target = entry.providers.find((item) => item.provider === provider);
  const model = target?.models.find((item) => item.id === modelId);
  if (!model) return false;
  model.visible = visible === true;
  try {
    globalThis.localStorage?.setItem(
      catalogCacheKey(),
      JSON.stringify({
        schema: SCHEMA,
        savedAt,
        requestedAt: entry.requestedAt,
        invalidatedAt: savedAt,
        providers: entry.providers,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function clearCatalogCache({ storage = null, host } = {}) {
  const store = safeStorage(storage);
  if (!store) return;
  try {
    store.removeItem(catalogCacheKey(host));
  } catch {
    // Nothing to do: an entry that cannot be dropped is discarded on read.
  }
}

/**
 * Composer rows for a cached entry: the enabled models only, since that is
 * what the picker offers. They carry no availability or health and must never
 * be handed to the code that decides which model a session actually uses.
 */
export function previewModels(entry) {
  if (!entry || !Array.isArray(entry.providers)) return [];
  return entry.providers.flatMap((provider) =>
    provider.models
      .filter((model) => model.visible === true)
      .map((model) => ({
        provider: provider.provider,
        id: model.id,
        name: model.name || model.id,
        contextWindow: model.contextWindow ?? undefined,
      })),
  );
}
