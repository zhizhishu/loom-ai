/** Loom mobile one-time login ticket reader.
 *
 * No reference-repo ancestor: the Host Web v5 reader is the authority here,
 * apps/web/src/login-ticket.ts (takeLoginTicket, read at head).
 * That reader proves three rules this module keeps:
 * - the ticket lives in the fragment, so it never reaches a request line, a
 *   proxy log or a Referer;
 * - exactly one `login-ticket` value is allowed, so a signature cannot smuggle a
 *   second one past a validator that reads the first;
 * - the value is 64 lowercase hex characters, the same shape the Host mints.
 *
 * Deliberate additions for a native client:
 * - the link's origin must equal the server the user selected, because a phone
 *   cannot rely on a browser's address bar to show where a scan link pointed;
 * - a ticket that arrives in the query string is refused rather than used;
 * - no history entry is edited (a native app has no address bar to scrub), and
 *   the ticket is never echoed in an error message.
 */

import { normalizeApiBase } from './endpoint.mjs';

const TICKET = /^[a-f0-9]{64}$/;

/**
 * A native ticket has no server authority: it is usable only after explicitly
 * selecting a server. Web links still pass the original origin-bound reader.
 * @param {string} url
 * @param {string} expectedOrigin
 * @returns {{ ok: true, ticket: string } | { ok: false, error: string }}
 */
export function parseBoundLoginTicket(url, expectedOrigin) {
  const origin = normalizeApiBase(expectedOrigin);
  if (!origin.ok) return { ok: false, error: 'Choose the server this link belongs to first.' };
  const native = /^loom:\/\/auth-ticket#([a-f0-9]{64})$/i.exec(url);
  // The scheme is case-insensitive, but the ticket must remain lowercase hex.
  if (native && native[0] === url && TICKET.test(native[1])) return { ok: true, ticket: native[1] };
  const result = parseLoginTicketUrl(url, origin.url);
  if (result.ok && typeof result.ticket === 'string') return { ok: true, ticket: result.ticket };
  return { ok: false, error: result.error ?? 'That login link is invalid.' };
}

/**
 * Read only a same-origin root Web callback, never reflect untrusted error text.
 * @param {string} url
 * @param {string} expectedOrigin
 * @returns {{ ok: true, code: string, message: string } | { ok: false, error: string }}
 */
export function parseLoginErrorFragment(url, expectedOrigin) {
  const refused = { ok: false, error: 'That server login callback is invalid.' };
  try {
    const origin = normalizeApiBase(expectedOrigin);
    if (!origin.ok || typeof url !== 'string' || /[\u0000-\u0020\u007f]/.test(url)) return /** @type {const} */ ({ ok: false, error: refused.error });
    const parsed = new URL(url);
    if (parsed.origin !== origin.url || parsed.pathname !== '/' || parsed.search || parsed.username || parsed.password) return /** @type {const} */ ({ ok: false, error: refused.error });
    const match = /^#login-error=([a-z][a-z0-9_]{0,63})$/.exec(parsed.hash);
    if (!match) return /** @type {const} */ ({ ok: false, error: refused.error });
    return { ok: true, code: match[1], message: 'Browser sign-in was not accepted. Check server access or invitation, then try again.' };
  } catch {
    return { ok: false, error: refused.error };
  }
}

/** `{ ok: true, ticket }` or `{ ok: false, error }`; the error never carries the ticket. */
export function parseLoginTicketUrl(url, confirmedOrigin) {
  if (typeof url !== 'string' || !url) return { ok: false, error: 'That login link is empty.' };
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: 'That login link is not a URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'That login link does not point at a server address.' };
  }
  const origin = normalizeApiBase(confirmedOrigin);
  if (!origin.ok) return { ok: false, error: 'Choose the server this link belongs to first.' };
  // Origin binding: a link minted for another Host is not a ticket for this one.
  if (parsed.origin !== origin.url) return { ok: false, error: 'That login link belongs to a different server.' };
  // A ticket in the query string has already been logged by something; never use it.
  if (new URLSearchParams(parsed.search).has('login-ticket')) {
    return { ok: false, error: 'That login link is malformed. Generate a new QR code.' };
  }
  const fragment = new URLSearchParams(parsed.hash.slice(1));
  if (!fragment.has('login-ticket')) return { ok: false, error: 'That login link carries no login ticket.' };
  const values = fragment.getAll('login-ticket');
  const ticket = values[0];
  if (values.length !== 1 || !ticket || !TICKET.test(ticket)) {
    return { ok: false, error: 'That login link is invalid or has expired. Generate a new QR code.' };
  }
  return { ok: true, ticket };
}
