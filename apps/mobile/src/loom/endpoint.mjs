/** Loom mobile endpoint normalization.
 *
 * Adapted from rakazo@c9baf18b apps/mobile/lib/api/endpoint.ts (normalizeApiBase,
 * displayApiHost, displaySavedServer, apiBaseWarning). Provenance and the list of
 * deliberate changes are recorded in apps/mobile/THIRD_PARTY_NOTICES.md.
 *
 * Divergences from the reference, all deliberate:
 * - Plaintext http is admitted for loopback only (127.0.0.0/8, localhost, ::1),
 *   where the reference admitted any private network host. A phone that roams onto
 *   a captive network must never carry a bearer token over plaintext just because
 *   the address looked private in the browser.
 * - A non-origin URL (path, query, fragment, credentials in the authority) is
 *   rejected instead of silently truncated: the returned string is a trust anchor
 *   that a stored server list is compared against, so it must not be a rewrite.
 * - Messages are English literals rather than Lingui macros; the UI layer owns
 *   translation.
 */

const MAX_INPUT_LENGTH = 2048;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** True when `hostname` is a loopback literal. IPv6 arrives bracketed from URL. */
function loopbackHostname(hostname) {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '[::1]' || host === '::1') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  // Only 127.0.0.0/8 is loopback; 0.0.0.0 and "any" spellings are not a reachable server.
  return v4 !== null && v4[1] === '127';
}

/** `{ ok: true, url }` with `url` the canonical origin, or `{ ok: false, error }`. */
export function normalizeApiBase(input) {
  if (typeof input !== 'string') return { ok: false, error: 'Enter a server URL.' };
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, error: 'Enter a server URL.' };
  if (trimmed.length > MAX_INPUT_LENGTH) return { ok: false, error: 'That URL is too long.' };
  const withScheme = SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, error: 'That does not look like a URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Use an http or https URL.' };
  }
  if (parsed.username || parsed.password) return { ok: false, error: 'Do not put credentials in the server URL.' };
  if (!parsed.hostname) return { ok: false, error: 'That URL is missing a host.' };
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return { ok: false, error: 'Use the server address only, without a path, query or fragment.' };
  }
  if (parsed.protocol === 'http:' && !loopbackHostname(parsed.hostname)) {
    return { ok: false, error: publicHttpMessage() };
  }
  return { ok: true, url: `${parsed.protocol}//${parsed.host}` };
}

/** True when this origin is a loopback fixture that may speak plaintext. */
export function isLoopbackOrigin(url) {
  try {
    return loopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** The host (and port) of a normalized origin, for display. */
export function displayApiHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The host, with `http://` kept so a plain-http server never reads like its https twin. */
export function displaySavedServer(url) {
  if (typeof url !== 'string') return '';
  return url.startsWith('http://') ? url : displayApiHost(url);
}

/** A warning to show beside a saved server, or null when there is nothing to say. */
export function apiBaseWarning(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  return loopbackHostname(parsed.hostname)
    ? 'Plain http to this machine is for local testing only. Real credentials need https.'
    : publicHttpMessage();
}

function publicHttpMessage() {
  return 'Public servers need https://. Real credentials are never sent over plain http.';
}
