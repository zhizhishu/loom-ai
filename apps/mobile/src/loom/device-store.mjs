/** Loom mobile device pairing store.
 *
 * One phone remembers one pairing id per Host origin, so a sign-in after the app
 * restarts presents the earlier device row (and its "paired devices" list entry)
 * instead of registering a new one. The Host stays the authority for whether that
 * id is still paired; this document only carries `{ version, origin, deviceId,
 * label }` and never decides anything on its own.
 *
 * Nothing that authenticates is ever stored: no Bearer Session, no `ownerId`, no
 * editor `clientId`/`proof`, no scan ticket. The store has no parameter that could
 * receive one, so a synced or copied document is worthless without a fresh sign-in.
 *
 * Mirrors apps/web/src/device-storage.ts (`BrowserDevice`, `validDeviceId`,
 * `validDeviceLabel`, and the id-scoped `clear(deviceId?)`) on top of
 * expo-secure-store, following apps/mobile/src/loom/saved-servers.mjs for the
 * storage contract. Pure ES module: no React, no platform import, so it also runs
 * under plain Node in the contract tests.
 */

import { normalizeApiBase } from './endpoint.mjs';

/** One key, one row: a phone is paired with one Host at a time. */
export const DEVICE_STORE_KEY = 'loom.device.v1';
/** The Host bounds a device label at 60 characters; a longer name is truncated, never rejected. */
export const MAX_DEVICE_LABEL = 60;
const STORAGE_VERSION = 1;

/** Mirrors the Host's 64 lowercase hex device id validation. */
export function validDeviceId(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

/** A bounded display label, or null. Never an identity and never a fingerprint:
 * the Host shows it so a person can recognise their own phone in a device list. */
export function normalizeDeviceLabel(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, MAX_DEVICE_LABEL);
  return trimmed || null;
}

/** A canonical origin only: a stored pairing is bound to exactly one server, so a
 * rewritten address can never inherit another Host's device row. */
function canonicalOrigin(origin) {
  const normalized = normalizeApiBase(origin);
  return normalized.ok && normalized.url === origin ? origin : null;
}

/** A damaged, foreign or pre-version row is not repaired and not guessed at. */
function parseDevice(stored, origin) {
  if (typeof stored !== 'string' || !stored) return null;
  let value;
  try {
    value = JSON.parse(stored);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.version !== STORAGE_VERSION || value.origin !== origin || !validDeviceId(value.deviceId)) return null;
  return { version: STORAGE_VERSION, origin, deviceId: value.deviceId, label: normalizeDeviceLabel(value.label) };
}

/** Exactly four fields, in a fixed order; nothing else can reach the keychain. */
function serialize(row) {
  return JSON.stringify({ version: STORAGE_VERSION, origin: row.origin, deviceId: row.deviceId, label: row.label });
}

/**
 * @param expoSecureStore the `expo-secure-store` module shape: async
 *   getItemAsync / setItemAsync / deleteItemAsync.
 */
export function createDeviceStore(expoSecureStore) {
  if (!expoSecureStore || typeof expoSecureStore.getItemAsync !== 'function'
    || typeof expoSecureStore.setItemAsync !== 'function' || typeof expoSecureStore.deleteItemAsync !== 'function') {
    throw new Error('A SecureStore with async get/set/delete is required.');
  }

  /** This origin's pairing. `null` means "no usable pairing here" — a first
   * sign-in, another server's row, or a damaged one. A storage failure is thrown,
   * so the caller can tell "unknown" from "unpaired". */
  async function read(origin) {
    const bound = canonicalOrigin(origin);
    if (bound === null) return null;
    return parseDevice(await expoSecureStore.getItemAsync(DEVICE_STORE_KEY), bound);
  }

  /** Remembers the Host-authoritative id and returns whether the write landed. */
  async function write(origin, deviceId, label) {
    const bound = canonicalOrigin(origin);
    if (bound === null || !validDeviceId(deviceId)) return false;
    try {
      await expoSecureStore.setItemAsync(DEVICE_STORE_KEY, serialize({ origin: bound, deviceId, label: normalizeDeviceLabel(label) }));
      return true;
    } catch {
      return false;
    }
  }

  /** Clears only the row that still holds `deviceId` — or this origin's row when no
   * id is known — so an older revocation can never clear a replacement pairing. */
  async function clear(origin, deviceId) {
    const bound = canonicalOrigin(origin);
    if (bound === null) return false;
    let row;
    try {
      row = parseDevice(await expoSecureStore.getItemAsync(DEVICE_STORE_KEY), bound);
    } catch {
      return false;
    }
    // Nothing stored for this origin is already the requested end state.
    if (row === null) return true;
    if (deviceId !== undefined && deviceId !== null && row.deviceId !== deviceId) return false;
    try {
      await expoSecureStore.deleteItemAsync(DEVICE_STORE_KEY);
      return true;
    } catch {
      return false;
    }
  }

  return { read, write, clear };
}
