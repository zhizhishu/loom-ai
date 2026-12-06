/** Loom mobile SSE reader.
 *
 * Ported from the Host Web v6 authority, apps/web/src/client.ts
 * (readCursor + InvalidationDecoder, read at head of this worktree). Rakazo has no
 * equivalent; the reference repo's `network-cache.ts` is a nine-line stub.
 *
 * The three rules that are easy to get wrong and are kept exactly:
 * 1. `id:` is either the current `<epoch>:<seq>` cursor or a legacy bare `<seq>`.
 *    Anything else is not a resume point.
 * 2. A different epoch is a different numbering space: the whole cursor is
 *    replaced, never ordered against the retired one.
 * 3. Within one epoch a replayed frame must never rewind the cursor, and a
 *    `resync` frame hands over a full snapshot and moves no cursor.
 *
 * The bound is the web's own: a 64 KiB buffered frame is refused instead of
 * parsed, so a Host cannot grow a phone's heap with one endless frame.
 */

export const MAX_FRAME_BYTES = 64 * 1024;

/** Raised instead of parsing a frame past the bound. The connection must be dropped. */
export class SseLimitExceeded extends Error {
  constructor() {
    super('The live connection sent more data than allowed.');
    this.name = 'SseLimitExceeded';
  }
}

/** Reads `id:` as the current `<epoch>:<seq>` cursor or as a legacy bare `<seq>`. */
export function readCursor(value) {
  if (typeof value !== 'string') return null;
  const scoped = /^([0-9A-Za-z._-]{1,128}):(\d{1,16})$/.exec(value);
  const seq = Number(scoped ? scoped[2] : (/^\d{1,16}$/.test(value) ? value : NaN));
  if (!Number.isSafeInteger(seq)) return null;
  // A legacy bare zero is the SSE default, never a resume point.
  if (!scoped && seq <= 0) return null;
  return { raw: value, epoch: scoped ? scoped[1] : null, seq };
}

/** Decodes bounded SSE frames; payloads are invalidations, never private Core events. */
export class InvalidationDecoder {
  #buffer = '';
  #changes = [];
  #cursor = null;
  #rotated = false;

  /** Cursor this connection may echo verbatim: `<epoch>:<seq>`, or a legacy bare seq. */
  cursor() {
    return this.#cursor ? this.#cursor.raw : null;
  }

  /** True when an epoch rotation happened since the last call. */
  takeRotation() {
    const rotated = this.#rotated;
    this.#rotated = false;
    return rotated;
  }

  #advance(cursor) {
    const current = this.#cursor;
    // A different epoch is a different numbering space: the whole cursor is
    // replaced, never ordered against the retired one.
    if (!current || current.epoch !== cursor.epoch) {
      if (current && current.epoch !== cursor.epoch) this.#rotated = true;
      this.#cursor = cursor;
      return;
    }
    // Same epoch: a replayed frame must never rewind the cursor.
    if (cursor.seq > current.seq) this.#cursor = cursor;
  }

  takeChanges() {
    return this.#changes.splice(0);
  }

  push(text) {
    this.#buffer += text;
    if (this.#buffer.length > MAX_FRAME_BYTES) throw new SseLimitExceeded();
    let changed = false;
    for (;;) {
      const match = /\r?\n\r?\n/.exec(this.#buffer);
      if (!match) return changed;
      const frame = this.#buffer.slice(0, match.index);
      this.#buffer = this.#buffer.slice(match.index + match[0].length);
      const fields = readFrame(frame);
      const resync = fields.event === 'resync';
      // A resync frame hands over a full snapshot and moves no cursor.
      const cursor = fields.id === null || resync ? null : readCursor(fields.id);
      if (cursor) this.#advance(cursor);
      if (fields.event !== 'resync' && fields.event !== 'invalidate') continue;
      changed = true;
      if (resync) {
        this.#changes.push({ resync: true });
        continue;
      }
      const payload = parsePayload(fields.data);
      if (payload === null) {
        // A frame that cannot be read must not tear down the connection, and must
        // not leave stale data looking current either: drop the payload and ask
        // for a refetch. The cursor still advances so the stream keeps moving.
        this.#changes.push({ resync: true });
        continue;
      }
      const messages = Array.isArray(payload.messages)
        ? payload.messages.filter(change => change && typeof change.threadId === 'string'
          && typeof change.indexChanged === 'boolean'
          && Number.isSafeInteger(change.throughGlobalSequence))
        : [];
      this.#changes.push({
        messages,
        ...(payload.referencesChanged === true ? { referencesChanged: true } : {}),
        ...(payload.tasksChanged === true ? { tasksChanged: true } : {}),
        ...(payload.teamsChanged === true ? { teamsChanged: true } : {}),
        ...(payload.notificationsChanged === true ? { notificationsChanged: true } : {}),
      });
    }
  }
}

/**
 * One frame's fields, per the SSE grammar: `data:` accumulates across lines and is
 * joined with `\n`, `id:`/`event:` take the last value, comments are ignored.
 * The Host writes single-line JSON, but a multi-line payload is valid SSE and used
 * to be truncated to its first line here.
 */
function readFrame(frame) {
  let id = null;
  let event = null;
  const data = [];
  for (const line of frame.split('\n')) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (trimmed === '' || trimmed.startsWith(':')) continue;
    const colon = trimmed.indexOf(':');
    const field = colon === -1 ? trimmed : trimmed.slice(0, colon);
    let value = colon === -1 ? '' : trimmed.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return { id, event, data: data.length ? data.join('\n') : null };
}

/** The frame's JSON payload, `{}` when it carries none, or null when it is unreadable. */
function parsePayload(data) {
  if (data === null || data === '') return {};
  try {
    const value = JSON.parse(data);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return null;
  }
}
