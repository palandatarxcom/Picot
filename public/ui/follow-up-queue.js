// ABOUTME: Picot-owned follow-up queue, persisted per session file in localStorage.
// ABOUTME: Pi's queue protocol is all-or-nothing (clear_queue), so per-item edit/delete
// needs a client-side truth; see docs/superpowers/specs/2026-09-26-local-follow-up-queue-design.md.
import { localPathKey } from "../workspace/path-utils.js";

const KEY_PREFIX = "pi-studio:followup-queue:";
// localStorage is shared by every session of one origin; one huge paste must not
// evict the rest of the app's storage. Oversized items stay in memory only.
const DEFAULT_MAX_PERSISTED_TEXT_CHARS = 256 * 1024;

/**
 * Per-session follow-up queue. The wire contract this replaces: Pi's `follow_up`
 * queue has no per-item operations (rpc.md offers only `clear_queue`), so the
 * queue Picot renders and edits lives here, keyed by session file. One instance
 * serves every session; pass the key per call (same shape as `pi-queue-park`).
 */
export function createFollowUpQueue({
  storage = globalThis.localStorage,
  maxPersistedTextChars = DEFAULT_MAX_PERSISTED_TEXT_CHARS,
} = {}) {
  const sessions = new Map();
  const legacyKeys = new Map();
  let warnedPersistence = false;

  // One bucket for null/undefined/"": callers mix `sessionKeyForDialogs()`'s
  // null (pre-snapshot) with its `?? ""` fallback, and two cache entries for
  // the same storage key would drift.
  const normalized = (sessionFile) => localPathKey(sessionFile ?? "");
  const keyOf = (sessionFile) => `${KEY_PREFIX}${normalized(sessionFile)}`;

  const validItem = (item) =>
    item &&
    typeof item.id === "string" &&
    typeof item.text === "string" &&
    typeof item.createdAt === "number";

  function load(rawSessionFile) {
    const sessionFile = normalized(rawSessionFile);
    const cached = sessions.get(sessionFile);
    if (cached) return cached;
    let items = [];
    try {
      const key = keyOf(sessionFile);
      const raw = storage?.getItem(key) ?? null;
      const stored = raw == null ? [] : JSON.parse(raw);
      if (Array.isArray(stored)) items = stored.filter(validItem);
      if (
        /^(?:[a-z]:\/|\/\/)/.test(sessionFile) &&
        Array.isArray(stored) &&
        stored.every(validItem)
      ) {
        const aliases = new Map();
        const byId = new Map(items.map((item) => [item.id, item]));
        for (let i = 0; i < (storage?.length ?? 0); i++) {
          const oldKey = storage.key(i);
          if (
            !oldKey?.startsWith(KEY_PREFIX) ||
            oldKey === key ||
            normalized(oldKey.slice(KEY_PREFIX.length)) !== sessionFile
          )
            continue;
          try {
            const oldRaw = storage.getItem(oldKey);
            if (oldRaw == null) continue;
            const old = JSON.parse(oldRaw);
            if (!Array.isArray(old) || !old.every(validItem)) continue;
            for (const item of old) {
              if (!byId.has(item.id)) byId.set(item.id, item);
            }
            aliases.set(oldKey, oldRaw);
          } catch {
            // Leave an unreadable legacy key untouched.
          }
        }
        if (aliases.size) {
          items = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
          legacyKeys.set(sessionFile, { aliases, canonicalRaw: raw });
          finishKeyMigration(sessionFile, items);
        }
      }
    } catch {
      // Corrupt storage is an empty queue, not a crash: the queue is advisory
      // state, and a parse error must not take the composer down with it.
    }
    sessions.set(sessionFile, items);
    return items;
  }

  function warnPersistence() {
    if (!warnedPersistence) {
      warnedPersistence = true;
      console.error("[FollowUpQueue] Could not persist queue changes");
    }
  }

  function finishKeyMigration(sessionFile, items) {
    const migration = legacyKeys.get(sessionFile);
    if (!migration) return true;
    const { aliases } = migration;
    const canonicalKey = keyOf(sessionFile);
    try {
      // Do not overwrite a queue another window changed while migration was pending.
      if (
        storage.getItem(canonicalKey) !== migration.canonicalRaw ||
        [...aliases].some(([key, raw]) => storage.getItem(key) !== raw)
      ) {
        warnPersistence();
        return false;
      }
      // Never delete the old copies before the full merged queue is durable.
      const serialized = JSON.stringify(items);
      storage.setItem(canonicalKey, serialized);
      migration.canonicalRaw = serialized;
      for (const [key, raw] of aliases) {
        if (storage.getItem(key) !== raw) {
          warnPersistence();
          return false;
        }
        storage.removeItem(key);
        aliases.delete(key);
      }
      legacyKeys.delete(sessionFile);
      return true;
    } catch {
      warnPersistence();
      return false;
    }
  }

  function persist(sessionFile, items) {
    if (!finishKeyMigration(normalized(sessionFile), items)) return false;
    try {
      const persistable = items.filter((item) => item.text.length <= maxPersistedTextChars);
      storage?.setItem(keyOf(sessionFile), JSON.stringify(persistable));
      return true;
    } catch {
      warnPersistence();
      return false;
    }
  }

  return {
    /** A copy of the session's queued items, oldest first. */
    items(sessionFile) {
      return [...load(sessionFile)];
    },
    /** Add one item and persist; returns the stored item (with id/createdAt). */
    append(sessionFile, { text, images = [] }) {
      const items = load(sessionFile);
      const item = {
        id: crypto.randomUUID(),
        text,
        images,
        createdAt: Date.now(),
      };
      items.push(item);
      persist(sessionFile, items);
      return item;
    },
    /** Remove one item by id; returns it or null. Used by edit and delete. */
    remove(sessionFile, id) {
      const items = load(sessionFile);
      const index = items.findIndex((item) => item.id === id);
      // Do not dispatch an item while a surviving legacy copy could replay it.
      if (index < 0 || !finishKeyMigration(normalized(sessionFile), items)) return null;
      const [removed] = items.splice(index, 1);
      persist(sessionFile, items);
      return removed;
    },
    /** Remove and return the oldest item (drain sends one at a time). */
    shift(sessionFile) {
      const items = load(sessionFile);
      if (!finishKeyMigration(normalized(sessionFile), items)) return null;
      const [head] = items.splice(0, 1);
      if (!head) return null;
      persist(sessionFile, items);
      return head;
    },
    /**
     * Put a dispatched item back at the head: a rejected drain/send-now must
     * retry in order, not jump behind items that never left.
     */
    unshift(sessionFile, item) {
      const items = load(sessionFile);
      items.unshift({ ...item });
      persist(sessionFile, items);
    },
    /**
     * Move every item of one bucket in front of another's. Used when the
     * session file materializes: items queued before any snapshot land in
     * the anonymous bucket and would otherwise never render or drain.
     */
    migrate(fromSessionFile, toSessionFile) {
      if (normalized(fromSessionFile) === normalized(toSessionFile)) return;
      const moving = load(fromSessionFile);
      if (moving.length === 0) return;
      const target = load(toSessionFile);
      sessions.set(normalized(toSessionFile), [...moving, ...target]);
      sessions.set(normalized(fromSessionFile), []);
      if (persist(toSessionFile, [...moving, ...target])) persist(fromSessionFile, []);
    },
  };
}
