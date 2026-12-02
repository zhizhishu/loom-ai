/** Loom mobile thread timeline state.
 *
 * Two pure functions and nothing else: the thread screen and its live connection both
 * need one answer to "what is the timeline now", and the same message can arrive twice
 * (a page read still in flight while a frame lands), so the merge is defined once, here.
 *
 * The shapes are read from this repository, not invented:
 * - a message is `ThreadMessageView` (`packages/contracts/src/index.ts`): `id: string`,
 *   `sequence: number`, `createdAt: string`. Its other fields are carried through
 *   untouched, because this module never interprets them.
 * - a frame is what `apps/mobile/src/loom/sse.mjs` decodes: `id:`, `event:` and `data:`,
 *   where `data` is the frame's JSON text and a `ThreadReadInvalidation` carries
 *   `messages` as an array. That decoder owns the SSE grammar (`data:` lines join with
 *   `\n`, `id:`/`event:` take the last value, comments are ignored, 64 KiB is the
 *   bound), so this module takes the decoded frame and there stays exactly one place
 *   that reads frame text.
 *
 * Deliberate limits:
 * - Nothing is deleted here. The Web v5 rules kept in `sse.mjs` make a `resync` a
 *   snapshot handover, so replacing the list is the caller's decision: such a frame is
 *   ignored rather than merged, because merging would keep rows the snapshot no longer
 *   has.
 * - A Host `invalidate` frame carries `ThreadMessageChange`s (`threadId`,
 *   `indexChanged`, `throughGlobalSequence`) and no message rows at all: an
 *   invalidation asks the caller to re-read, it is not data.
 * - A row without a position — no finite `sequence` and no `Date.parse`-able
 *   `createdAt` — is not a timeline entry and is dropped, never guessed at.
 * - Arguments are never mutated and every call returns a new array; a repeated id
 *   replaces the stored row with the incoming one instead of editing it in place.
 */

/**
 * The timeline: one row per id, incoming rows winning, ordered by
 * `(sequence, id)` for rows that have a sequence and by `(createdAt, id)` for the rest,
 * with the sequenced rows first.
 *
 * Both keys are total — an id appears once, and ids are compared by code unit, never
 * by locale — so the same rows in any arrival order produce the same array.
 *
 * @param {unknown} existing rows already held; anything but an array is empty
 * @param {unknown} incoming rows just received; anything but an array is empty
 * @returns {object[]} a new array; the rows in it are the winning input objects
 */
export function mergeThreadMessages(existing, incoming) {
  const byId = new Map();
  // The later list is the newer statement about an id, so it is laid down last.
  for (const rows of [existing, incoming]) {
    if (!Array.isArray(rows)) continue;
    for (const candidate of rows) {
      const row = timelineEntry(candidate);
      if (row !== null) byId.set(row.id, row);
    }
  }
  return sortByTimeline([...byId.values()]);
}

/**
 * The timeline after one SSE frame.
 *
 * A frame that names no readable message row — a `resync` handover, an `invalidate`
 * naming threads, unreadable or absent JSON, no `messages` array, an empty list, a raw
 * text frame (text belongs to `sse.mjs`), or anything that is not an object — changes
 * nothing, and the very array that came in is returned so a caller's state update can
 * be skipped outright.
 *
 * @param {unknown} existing rows already held; anything but an array is empty
 * @param {unknown} frame a decoded frame (`{ id, event, data }`) or a payload object
 * @returns {object[]} the timeline, or `existing` untouched
 */
export function applySseMessageFrame(existing, frame) {
  const carried = frameMessages(frame);
  if (carried === null) return Array.isArray(existing) ? existing : [];
  const rows = carried.filter(candidate => timelineEntry(candidate) !== null);
  if (rows.length === 0) return Array.isArray(existing) ? existing : [];
  return mergeThreadMessages(existing, rows);
}

// ---- shapes ----------------------------------------------------------

/** The row itself when it can sit on the timeline, else null. */
function timelineEntry(candidate) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  if (typeof candidate.id !== 'string' || candidate.id.trim() === '') return null;
  return positionOf(candidate) === null ? null : candidate;
}

/**
 * Where a row sits: `{ sequenced: true, key: sequence }` for a finite sequence,
 * `{ sequenced: false, key: epochMs }` for a `createdAt` that `Date.parse` reads, else
 * null. A finite sequence always wins, so a row that states both is ordered by the
 * sequence the Host numbered it with.
 */
function positionOf(row) {
  if (Number.isFinite(row.sequence)) return { sequenced: true, key: row.sequence };
  if (typeof row.createdAt === 'string') {
    const at = Date.parse(row.createdAt);
    if (Number.isFinite(at)) return { sequenced: false, key: at };
  }
  return null;
}

/** Sequenced rows first by `(sequence, id)`, then the rest by `(createdAt, id)`. */
function sortByTimeline(rows) {
  const placed = rows.map(row => ({ row, position: positionOf(row) }));
  placed.sort((left, right) => {
    if (left.position.sequenced !== right.position.sequenced) return left.position.sequenced ? -1 : 1;
    if (left.position.key !== right.position.key) return left.position.key < right.position.key ? -1 : 1;
    // No two rows share an id, so this tie-break makes the comparator total: the order
    // never depends on the engine's sort being stable.
    if (left.row.id === right.row.id) return 0;
    return left.row.id < right.row.id ? -1 : 1;
  });
  return placed.map(entry => entry.row);
}

/** The message rows a frame carries, or null when it is not a message frame. */
function frameMessages(frame) {
  if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return null;
  // A snapshot handover is a replacement, not a merge (see the module notes).
  if (frame.event !== undefined && frame.event !== 'message') return null;
  // `sse.mjs` hands `data` over as the frame's JSON text; an already-parsed payload is
  // accepted too, which is also what a bare invalidate object amounts to.
  const payload = frame.data === undefined ? frame : frameData(frame.data);
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const messages = payload.messages;
  if (!Array.isArray(messages) || messages.length === 0) return null;
  return messages;
}

/** A frame's `data:` as an object, or null when it is absent, unreadable or not one. */
function frameData(data) {
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) return data;
  if (typeof data !== 'string' || data.trim() === '') return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}
