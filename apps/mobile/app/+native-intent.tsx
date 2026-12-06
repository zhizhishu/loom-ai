import { resolveSystemPath } from '../src/loom/native-intent.mjs'

/**
 * Sanitizes incoming native deep links before Expo Router matches them so an
 * invalid `loom://` URL lands on `/` inside `RootLayout` instead of unmounting
 * `LoomSessionProvider` into an unmatched root route.
 */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string {
  return resolveSystemPath({ path, initial })
}
