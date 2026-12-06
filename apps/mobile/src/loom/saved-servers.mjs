/** Loom mobile saved server list.
 *
 * Adapted from rakazo@c9baf18b apps/mobile/lib/api/saved-servers.ts. The
 * serialization discipline is kept: a list that could not be read is never
 * treated as an empty one, writes are serialized so a read cannot publish a list
 * older than a write that landed, and only a write that lands changes the list.
 * Divergences are recorded in apps/mobile/THIRD_PARTY_NOTICES.md.
 *
 * Deliberate changes:
 * - No credentials of any kind are stored. The reference kept per-server custom
 *   HTTP headers; the Host Web v6 protocol authenticates with a Bearer Session
 *   only, so this store holds nothing but an origin and a display label. A copy of
 *   this document can be synced to iCloud without carrying access material.
 * - Entries are `{ apiBase, label }` under a versioned envelope, so a future
 *   migration is decidable instead of guessed.
 * - No "default server" is excluded; a phone bound to one Host has no default.
 */

import { normalizeApiBase } from './endpoint.mjs';

export const SAVED_SERVERS_KEY = 'loom.saved_servers';
export const MAX_SAVED_SERVERS = 5;
const STORAGE_VERSION = 1;
const MAX_LABEL_LENGTH = 64;

/** Keeps only entries that can be switched to as they are: an exact normalized origin. */
function parseSavedServers(stored) {
  if (typeof stored !== 'string' || !stored) return [];
  let value;
  try {
    value = JSON.parse(stored);
  } catch {
    return [];
  }
  // A bare array is the pre-version shape; it is read, not written back.
  const list = Array.isArray(value) ? value : value && value.version === STORAGE_VERSION && Array.isArray(value.servers) ? value.servers : null;
  if (!list) return [];
  const entries = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const { apiBase, label } = item;
    if (typeof apiBase !== 'string') continue;
    const normalized = normalizeApiBase(apiBase);
    // A stored entry must already be canonical; anything else is damaged, not fixable.
    if (!normalized.ok || normalized.url !== apiBase) continue;
    if (entries.some(entry => entry.apiBase === apiBase)) continue;
    entries.push({ apiBase, label: cleanLabel(label) });
    if (entries.length === MAX_SAVED_SERVERS) break;
  }
  return entries;
}

function cleanLabel(label) {
  if (typeof label !== 'string') return null;
  const trimmed = label.trim().slice(0, MAX_LABEL_LENGTH);
  return trimmed || null;
}

function serialize(entries) {
  return JSON.stringify({ version: STORAGE_VERSION, servers: entries });
}

/**
 * @param expoSecureStore the `expo-secure-store` module shape: async
 *   getItemAsync / setItemAsync / deleteItemAsync.
 */
export function createSavedServersStore(expoSecureStore) {
  if (!expoSecureStore || typeof expoSecureStore.getItemAsync !== 'function'
    || typeof expoSecureStore.setItemAsync !== 'function' || typeof expoSecureStore.deleteItemAsync !== 'function') {
    throw new Error('A SecureStore with async get/set/delete is required.');
  }
  let saved = [];
  /** False until the stored list has been read, and while it could not be: an unread list is not an empty one. */
  let readable = false;
  let writes = Promise.resolve();

  async function read() {
    let stored = null;
    try {
      stored = await expoSecureStore.getItemAsync(SAVED_SERVERS_KEY);
      readable = true;
    } catch {
      // Storage is unavailable (locked keychain, simulator reset). Nothing is
      // listed, and nothing is written over what could not be read.
      readable = false;
    }
    saved = parseSavedServers(stored);
  }

  async function persist(next) {
    try {
      if (next.length === 0) await expoSecureStore.deleteItemAsync(SAVED_SERVERS_KEY);
      else await expoSecureStore.setItemAsync(SAVED_SERVERS_KEY, serialize(next));
      return true;
    } catch {
      return false;
    }
  }

  /** Runs one task at a time, so a read never publishes a list older than a write that landed. */
  function enqueue(task) {
    const result = writes.then(task);
    writes = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Runs one change at a time against the latest list; the list only changes when the write lands. */
  function change(update) {
    return enqueue(async () => {
      if (!readable) await read();
      if (!readable) return false;
      const next = update(saved);
      if (!(await persist(next))) return false;
      saved = next;
      return true;
    });
  }

  return {
    /** Reads the device once; safe to call repeatedly. */
    load() {
      return enqueue(async () => {
        await read();
        return saved.slice();
      });
    },
    /** Servers used before, most recent first. Carries no credential. */
    list() {
      return saved.slice();
    },
    /** True when the stored list has been read successfully. */
    get readable() {
      return readable;
    },
    /** Remembers a server at the top of the list and returns whether the write landed. */
    record(apiBase, options = {}) {
      const normalized = normalizeApiBase(apiBase);
      if (!normalized.ok) return Promise.resolve(false);
      const url = normalized.url;
      const label = cleanLabel(options?.label);
      return change(current => [{ apiBase: url, label }, ...current.filter(entry => entry.apiBase !== url)].slice(0, MAX_SAVED_SERVERS));
    },
    /** Forgets one server and returns whether the write landed. */
    remove(apiBase) {
      const normalized = normalizeApiBase(apiBase);
      // An address that cannot be normalized cannot be in the list.
      if (!normalized.ok) return Promise.resolve(false);
      const url = normalized.url;
      return change(current => current.filter(entry => entry.apiBase !== url));
    },
  };
}
