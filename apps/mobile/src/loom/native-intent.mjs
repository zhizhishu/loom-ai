/** Expo Router `+native-intent` path sanitizer.
 *
 * Expo Router routes incoming native URLs through React Navigation BEFORE `Gate()`'s
 * `Linking.addEventListener('url', ...)` runs. Without `+native-intent.tsx`, a
 * malformed `loom://` URL such as `loom://thread/not/valid` misses every declared
 * `<Stack.Screen>` and falls through to Expo Router's built-in root-level unmatched
 * route outside `app/_layout.tsx`, unmounting `<LoomSessionProvider>` and wiping
 * the in-memory session (observed on iOS 26.5 in Run 47662952506).
 *
 * This pure helper maps every incoming URL/path onto one of the app's declared
 * routes so `<RootLayout>` never unmounts, while keeping auth callback tickets out
 * of router params (handled out-of-band by `Gate()` via `Linking`).
 */

import { isAuthCallbackLink, parseLoomDeepLink } from './deep-link.mjs';

/**
 * Resolves a native intent path/URL to a declared in-layout route.
 *
 * @param {{ path?: unknown; initial?: boolean }} [input]
 * @returns {string}
 */
export function resolveSystemPath(input = {}) {
  const raw = typeof input?.path === 'string' ? input.path : '';
  if (raw === '') return '/';

  // Auth callback links carry one-time tickets in the fragment; never pass raw
  // fragments or tokens into router state. `Gate()` consumes the raw URL via Linking.
  if (isAuthCallbackLink(raw)) return '/sign-in';

  // Full `loom://...` URLs go through the closed literal grammar.
  if (/^loom:\/\//i.test(raw)) {
    const route = parseLoomDeepLink(raw);
    if (route.kind === 'thread') return `/thread/${route.threadId}`;
    if (route.kind === 'sign-in') return '/sign-in';
    return '/';
  }

  // Other schemes (e.g. stray http/https non-callback links) fall back safely inside layout.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) return '/';

  // Expo Router may also pass an already scheme-stripped relative/rooted path
  // (e.g. `/thread/ios-acceptance-02` or `/thread/not/valid`). Reuse the exact same
  // closed grammar by re-attaching `loom://` without normalizing or decoding.
  const stripped = raw.startsWith('/') ? raw.slice(1) : raw;
  const route = parseLoomDeepLink(`loom://${stripped}`);
  if (route.kind === 'thread') return `/thread/${route.threadId}`;
  if (route.kind === 'sign-in') return '/sign-in';
  return '/';
}
