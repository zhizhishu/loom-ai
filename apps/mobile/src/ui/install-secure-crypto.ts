/**
 * Installs `expo-crypto`'s secure random functions into this runtime, once, while this
 * module is imported. `app/_layout.tsx` imports it first, so the functions exist before
 * any screen can mint a command id.
 *
 * Only missing methods are filled: a runtime that already has Web Crypto (the web
 * build, and this repository's Node tests) is left exactly as it is. `expo-crypto` is
 * the official Expo source of both functions, and nothing is synthesized here, so a
 * runtime that stays incomplete keeps failing closed with `no_secure_random` in
 * `src/loom/client.mjs`.
 *
 * The namespace import is deliberate: it cannot throw on a missing named export, and
 * `ensureSecureCrypto` installs only the members that are real functions.
 */
import * as ExpoCrypto from 'expo-crypto'
import { ensureSecureCrypto } from './ensure-crypto.mjs'

ensureSecureCrypto(globalThis, {
  randomUUID: ExpoCrypto.randomUUID,
  getRandomValues: ExpoCrypto.getRandomValues
})
