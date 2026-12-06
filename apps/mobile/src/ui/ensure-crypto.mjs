/** Fills the secure-random gap in a JavaScript runtime for the Loom mobile shell.
 *
 * React Native's Hermes runtime ships no `crypto` object, so `newCommandId()` in
 * `src/loom/client.mjs` refuses to mint a command id (`no_secure_random`). This module
 * copies the missing methods from a provider — `expo-crypto`, wired up in
 * `install-secure-crypto.ts` — onto `world.crypto`:
 *
 * - an existing `crypto` object and every existing method on it are left alone;
 * - a method is written only when the runtime lacks it and the provider has a real
 *   function for it;
 * - nothing is synthesized, so a runtime that stays incomplete keeps failing closed in
 *   `newCommandId()`, and a target that refuses the write is a silent no-op.
 *
 * Dependency-free on purpose: a Node test drives it with a fake global and an injected
 * provider, so the shipped logic is the tested logic.
 */

/** The two methods this module may fill, in the order it tries them. */
const FILLABLE = ['randomUUID', 'getRandomValues']

const isFunction = (value) => typeof value === 'function'
const isObject = (value) => (typeof value === 'object' && value !== null) || isFunction(value)

/** Writes one method. A target that refuses (frozen, non-configurable) returns false. */
function defineMethod(target, name, value) {
  try {
    Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false })
    return true
  } catch {
    return false
  }
}

/**
 * Writes the provider's missing methods onto `world.crypto` and returns that object:
 * the caller can inspect what the runtime now has. Returns the existing object
 * untouched when there is nothing to fill, and `undefined` when the world cannot hold a
 * `crypto` object at all.
 *
 * @param {Record<string, any>} [world] the object that carries `crypto` (`globalThis` in the app)
 * @param {{ randomUUID?: (() => string) | undefined; getRandomValues?: ((array: any) => any) | undefined } | null} [provider] — in the app, `expo-crypto`
 */
export function ensureSecureCrypto(world = globalThis, provider) {
  const existing = isObject(world.crypto) ? world.crypto : null
  const offered = FILLABLE.filter(name => isFunction(provider?.[name]))
  // Nothing usable to fill: touch nothing, not even an empty container.
  if (offered.length === 0) return existing ?? undefined
  const crypto = existing ?? {}
  if (existing === null && !defineMethod(world, 'crypto', crypto)) return undefined
  for (const name of offered) {
    // An existing function — this runtime's own, or one installed earlier — is never replaced.
    if (isFunction(crypto[name])) continue
    defineMethod(crypto, name, provider[name])
  }
  return crypto
}
