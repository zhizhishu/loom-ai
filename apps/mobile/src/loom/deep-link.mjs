/** Loom mobile deep-link reader.
 *
 * No reference-repo ancestor: `loom://` is this app's own published scheme
 * (`plugins/with-app-intents.js`, `ios-widgets/LoomWidgets.swift`), so the grammar
 * below is the whole authority. Locally authored, MIT, like the rest of `src/loom/`.
 *
 * The grammar is closed and literal, so a link the app does not recognize is simply
 * not a route:
 * - `loom://` and `loom:///` -> home
 * - `loom://sign-in` -> sign-in
 * - `loom://thread/<id>` -> thread, `<id>` being one ASCII alphanumeric followed by
 *   up to 127 more ASCII alphanumerics, dots, underscores or hyphens.
 *
 * Deliberate choices:
 * - The raw string is never handed to `URL`. That parser deletes tabs and newlines
 *   and lowercases the authority, so `loom://sig\nn-in` would become the sign-in
 *   route; a literal grammar can only admit what it reads verbatim.
 * - Nothing is decoded, trimmed or normalized. `%2e%2e`, `a%20b` and a trailing
 *   space are refused rather than repaired, so a link can only address a thread the
 *   Host could have named itself.
 * - The scheme is matched case-insensitively: a scheme is a case-insensitive URL
 *   token and a system-level open may deliver `LOOM://`. Everything after it is
 *   literal, so `loom://Thread/t1` and `loom://SIGN-IN` are not routes.
 * - Every refusal returns one fixed reason. The reason never quotes the link, so an
 *   arbitrary incoming URL cannot be reflected into a log or a screen, and a caller
 *   cannot branch on which rule happened to fail.
 * - The kind set is closed. There is no "other route" state for a screen to render,
 *   so a rejection always has the same place to fall back to.
 */

const MAX_INPUT_LENGTH = 2048;
const SCHEME = /^loom:\/\//i;
const THREAD_PREFIX = 'thread/';
const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Credentials are handled out-of-band, never by parseLoomDeepLink or router params. */
export function isAuthCallbackLink(rawUrl) {
  return typeof rawUrl === 'string' && rawUrl.length <= MAX_INPUT_LENGTH &&
    (/^loom:\/\/auth-ticket#/i.test(rawUrl) || /^https?:\/\/[^\s]+\/#login-(?:ticket|error)=/.test(rawUrl));
}

/** The longest thread id a link may carry. */
export const MAX_THREAD_ID_LENGTH = 128;

/** The one reason every refusal reports. */
export const INVALID_DEEP_LINK_REASON = 'Not a Loom app link.';

/**
 * `{ kind: 'home' }`, `{ kind: 'sign-in' }`, `{ kind: 'thread', threadId }`, or
 * `{ kind: 'invalid', reason }` with `reason` always `INVALID_DEEP_LINK_REASON`.
 * Never throws, and never returns anything else.
 *
 * @param {unknown} rawUrl
 * @returns {{ kind: 'home' } | { kind: 'sign-in' } | { kind: 'thread', threadId: string } | { kind: 'invalid', reason: string }}
 */
export function parseLoomDeepLink(rawUrl) {
  const refused = { kind: 'invalid', reason: INVALID_DEEP_LINK_REASON };
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_INPUT_LENGTH) return refused;
  const scheme = SCHEME.exec(rawUrl);
  if (!scheme) return refused;
  const rest = rawUrl.slice(scheme[0].length);
  if (rest === '' || rest === '/') return { kind: 'home' };
  if (rest === 'sign-in') return { kind: 'sign-in' };
  if (rest.startsWith(THREAD_PREFIX)) {
    const threadId = rest.slice(THREAD_PREFIX.length);
    // An id is the id: a separator, a dot, an escape or a `..` in the remainder
    // fails this test rather than being split off or trimmed away.
    if (THREAD_ID.test(threadId)) return { kind: 'thread', threadId };
  }
  return refused;
}
