/** Loom mobile: the computer wire — one paired node's screen and takeover.
 *
 * The Host is the only authority. Routes are `/api/v1/computer/nodes/{node_id}/…` on the
 * tenant-scoped router plus `GET /api/v1/nodes` for the registry; every body below is a
 * closed `deny_unknown_fields` DTO from `crates/loom-web/src/computer.rs`, so an extra field
 * is a refusal — that is why nothing is ever spread into a body. Frame metadata, keys, text
 * bounds and lease deadlines are refused when they cannot be verified, never guessed at.
 *
 * Deliberate limits for a phone: this is a light control surface, not a desktop. At most one
 * frame is held (one `data:` URL), no input is ever retried, and every lease is released
 * exactly once by `computer-seat.mjs`.
 */

/** The Host's frame bound and dimension cap, kept identical so a phone never asks for
 * more than the Host will refuse to send. */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_DIMENSION = 4096;
/** The bound `validate_text` enforces on the wire. */
export const MAX_TEXT_CODEPOINTS = 2048;
/** The Host's own capture floor. A phone never reads faster. */
export const MIN_FRAME_INTERVAL_MS = 200;
/** The TTL the Host applies when a request states none. */
export const DEFAULT_CONTROL_TTL_SECONDS = 30;

/** A node id is one path segment, never a URL, a traversal or a query. */
const NODE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A request this app refuses to build: the payload would not survive the Host's own
 * `deny_unknown_fields` contract, so it is refused here instead of on the wire. */
export class ComputerContractError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ComputerContractError';
    this.code = code;
  }
}

function fail(code, message) {
  return new ComputerContractError(code, message);
}

// ---- routes -----------------------------------------------------------

/** The per-node desktop calls this Host publishes. */
export const NODE_COMPUTER_KINDS = Object.freeze([
  'status', 'view', 'frame', 'control', 'control/heartbeat', 'control/release', 'input', 'view/stop',
]);

export function requireNodeId(nodeId) {
  if (typeof nodeId !== 'string' || !NODE_ID.test(nodeId)) {
    throw fail('invalid_node_id', 'A node id must be 1-128 letters, digits, hyphens or underscores.');
  }
  return nodeId;
}

/** `computer/nodes/{nodeId}` for status, else `computer/nodes/{nodeId}/<kind>`. */
export function nodeComputerPath(nodeId, kind) {
  requireNodeId(nodeId);
  if (!NODE_COMPUTER_KINDS.includes(kind)) throw fail('invalid_route', 'That is not a node computer call.');
  return kind === 'status' ? `computer/nodes/${nodeId}` : `computer/nodes/${nodeId}/${kind}`;
}

// ---- bodies -----------------------------------------------------------

function requireText(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw fail('invalid_payload', `This request needs ${name}.`);
  return value;
}

function requireInteger(value, name, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw fail('invalid_payload', `${name} must be a whole number in range.`);
  return value;
}

/** `ViewBody`: the consent and the one device that was reviewed. */
export function viewBody(deviceId) {
  return { consent: true, deviceId: requireText(deviceId, 'deviceId') };
}

/** `FrameBody`. */
export function frameBody(viewId) {
  return { viewId: requireText(viewId, 'viewId'), consent: true };
}

/** `ControlBody`; `ttlSeconds` is clamped by the Host to 1-60s. */
export function controlBody(viewId, deviceId, ttlSeconds = DEFAULT_CONTROL_TTL_SECONDS) {
  return {
    viewId: requireText(viewId, 'viewId'),
    deviceId: requireText(deviceId, 'deviceId'),
    consent: true,
    ttlSeconds: requireInteger(ttlSeconds, 'ttlSeconds', { min: 1, max: 60 }),
  };
}

function requireIdentity(identity) {
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity)) {
    throw fail('invalid_payload', 'A control lease needs its view, control and generation.');
  }
  return {
    viewId: requireText(identity.viewId, 'viewId'),
    controlId: requireText(identity.controlId, 'controlId'),
    generation: requireInteger(identity.generation, 'generation', { min: 0 }),
  };
}

/** `HeartbeatBody`. */
export function heartbeatBody(identity) {
  const held = requireIdentity(identity);
  return { viewId: held.viewId, controlId: held.controlId, generation: held.generation, consent: true };
}

/** `ReleaseBody` — the one body with **no** consent field, because
 * giving control back needs no new permission. Adding one would be refused. */
export function releaseBody(identity) {
  const held = requireIdentity(identity);
  return { viewId: held.viewId, controlId: held.controlId, generation: held.generation };
}

/** `StopBody`. */
export function stopBody(viewId) {
  return { viewId: requireText(viewId, 'viewId') };
}

/** `EventBody` is a closed set per kind: the kind's own fields only,
 * in a fixed order, so no extra key can ever ride along. */
export function eventBody(event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    throw fail('invalid_payload', 'An input event needs a kind.');
  }
  switch (event.kind) {
    case 'pointer': {
      const action = event.action === undefined ? 'click' : event.action;
      if (action !== 'click' && action !== 'move') throw fail('invalid_payload', 'A pointer event is a click or a move.');
      const button = event.button === undefined ? 'left' : event.button;
      if (button !== 'left' && button !== 'right' && button !== 'middle') throw fail('invalid_payload', 'That pointer button is not one the Host accepts.');
      return exact(['kind', 'action', 'x', 'y', 'button'], event, {
        kind: 'pointer',
        action,
        x: requireInteger(event.x, 'x', { min: -2_147_483_648, max: 2_147_483_647 }),
        y: requireInteger(event.y, 'y', { min: -2_147_483_648, max: 2_147_483_647 }),
        button,
      });
    }
    case 'wheel':
      return exact(['kind', 'x', 'y', 'delta'], event, {
        kind: 'wheel',
        x: requireInteger(event.x, 'x', { min: -2_147_483_648, max: 2_147_483_647 }),
        y: requireInteger(event.y, 'y', { min: -2_147_483_648, max: 2_147_483_647 }),
        delta: requireInteger(event.delta, 'delta', { min: -2_147_483_648, max: 2_147_483_647 }),
      });
    case 'key':
      return exact(['kind', 'key'], event, { kind: 'key', key: boundedKey(event.key) });
    case 'text':
      return exact(['kind', 'text'], event, { kind: 'text', text: boundedText(event.text) });
    default:
      throw fail('invalid_payload', 'An input event must be a pointer, wheel, key or text event.');
  }
}

/** Refuses any key the kind does not own: the Host denies unknown fields, so a stray one
 * would fail the whole input after the user already tapped. */
function exact(allowed, event, value) {
  for (const key of Object.keys(event)) {
    if (!allowed.includes(key)) throw fail('invalid_payload', `An input event cannot carry ${key}.`);
  }
  return value;
}

/** `InputBody`. `seq` is the caller's own monotonic counter. */
export function inputBody(identity, seq, event) {
  const held = requireIdentity(identity);
  return {
    viewId: held.viewId,
    controlId: held.controlId,
    generation: held.generation,
    seq: requireInteger(seq, 'seq', { min: 1 }),
    consent: true,
    event: eventBody(event),
  };
}

// ---- input bounds -----------------------------------------------------

/** The closed `WireKey` set, in the Host's own order. */
export const BOUNDED_KEYS = Object.freeze([
  'enter', 'tab', 'escape', 'backspace', 'delete', 'space',
  'left', 'right', 'up', 'down', 'home', 'end', 'pageup', 'pagedown',
  'shift', 'ctrl', 'alt', 'meta',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
]);

export function boundedKey(key) {
  if (typeof key !== 'string' || !BOUNDED_KEYS.includes(key)) {
    throw fail('invalid_key', 'That key is not one of the keys the Host accepts.');
  }
  return key;
}

/**
 * `validate_text`: non-empty, at most `limit` codepoints, no
 * control character, no U+FFFD and no character above the basic plane. A lone surrogate is
 * refused too — Rust cannot see one, JavaScript can, and the Host's Windows key path would
 * otherwise have to synthesise it.
 */
export function boundedText(value, limit = MAX_TEXT_CODEPOINTS) {
  if (typeof value !== 'string' || value === '') throw fail('invalid_text', 'Type something to send.');
  const max = Number.isSafeInteger(limit) && limit > 0 ? limit : MAX_TEXT_CODEPOINTS;
  let count = 0;
  for (const character of value) {
    count += 1;
    const code = character.codePointAt(0);
    if (count > max) throw fail('invalid_text', `Text is limited to ${max} characters.`);
    if (code === 0xfffd || code > 0xffff || (code >= 0xd800 && code <= 0xdfff) || /\p{Cc}/u.test(character)) {
      throw fail('invalid_text', 'Text can only contain ordinary printable characters.');
    }
  }
  return value;
}

// ---- coordinates ------------------------------------------------------

function finiteBox(box) {
  return box !== null && typeof box === 'object'
    && Number.isFinite(box.left) && Number.isFinite(box.top)
    && Number.isFinite(box.width) && Number.isFinite(box.height);
}

function finiteBounds(bounds) {
  return bounds !== null && typeof bounds === 'object'
    && Number.isFinite(bounds.x) && Number.isFinite(bounds.y)
    && Number.isFinite(bounds.width) && Number.isFinite(bounds.height);
}

/**
 * The rectangle an `Image resizeMode="contain"` actually paints inside its box: the image
 * keeps its aspect ratio and is centred, so a phone screen is letterboxed on one axis. The
 * desktop never needs this step because its `<img>` element sizes itself to the picture.
 */
export function containFit(container, imageWidth, imageHeight) {
  const width = container === null || typeof container !== 'object' ? NaN : container.width;
  const height = container === null || typeof container !== 'object' ? NaN : container.height;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  if (!Number.isFinite(imageWidth) || !Number.isFinite(imageHeight) || imageWidth <= 0 || imageHeight <= 0) return null;
  const scale = Math.min(width / imageWidth, height / imageHeight);
  const paintedWidth = imageWidth * scale;
  const paintedHeight = imageHeight * scale;
  return { left: (width - paintedWidth) / 2, top: (height - paintedHeight) / 2, width: paintedWidth, height: paintedHeight };
}

/**
 * A tap inside the painted image as a desktop-screen point — the same arithmetic as
 * `host-services.ts` `screenPoint`, given a painted rectangle instead of a DOM rect.
 * A tap outside the picture is `null`: it is not a click at the picture's edge.
 */
export function screenPoint(painted, bounds, x, y) {
  if (!finiteBox(painted) || !finiteBounds(bounds)) return null;
  if (painted.width <= 0 || painted.height <= 0 || bounds.width <= 0 || bounds.height <= 0) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const ratioX = (x - painted.left) / painted.width;
  const ratioY = (y - painted.top) / painted.height;
  if (ratioX < 0 || ratioY < 0 || ratioX >= 1 || ratioY >= 1) return null;
  return {
    x: bounds.x + Math.min(bounds.width - 1, Math.floor(ratioX * bounds.width)),
    y: bounds.y + Math.min(bounds.height - 1, Math.floor(ratioY * bounds.height)),
  };
}

// ---- scrolling --------------------------------------------------------

/**
 * The detents one phone scroll button carries, using the desktop's own convention
 * (`host-services.ts` `wheelDetent`, mirrored by `ComputerPanel.tsx`): a wheel event's
 * `deltaY > 0` is one notch toward the user, so scrolling *down* is `-1` and *up* is `1`.
 * A direction this screen does not offer carries no scroll at all.
 */
export function scrollDetent(direction) {
  return direction === 'down' ? -1 : direction === 'up' ? 1 : 0;
}

/**
 * One scroll notch for a phone button, as the Host's closed `wheel` event: a bounded
 * detent, never a pixel distance. The desktop aims the notch at the pointer; a button has
 * none, so it is aimed at the middle of the painted picture — a point that is never on the
 * letterbox, and the same point `screenPoint` already maps for a click.
 */
export function scrollWheelEvent(painted, bounds, direction) {
  const delta = scrollDetent(direction);
  if (delta === 0 || !finiteBox(painted) || !finiteBounds(bounds)) return null;
  const point = screenPoint(painted, bounds, painted.left + painted.width / 2, painted.top + painted.height / 2);
  return point === null ? null : { kind: 'wheel', x: point.x, y: point.y, delta };
}

/** How far a finger may travel and still be a tap on the picture, in phone pixels — the
 * same 10px the mobile WebUI already treats as the end of a press and the start of a
 * scroll (docs/ui/host-web-mobile.md, the project's long-press rule). */
export const TAP_SLOP_PX = 10;

/**
 * Whether a press that started and ended at these page points was a tap. A phone scrolls
 * with the same finger that clicks, so a press that travelled past the slop must send no
 * click at all; two points that cannot be measured are never called a tap.
 */
export function tapWithinSlop(start, end, slop = TAP_SLOP_PX) {
  if (start === null || typeof start !== 'object' || end === null || typeof end !== 'object') return false;
  const limit = Number.isFinite(slop) && slop >= 0 ? slop : TAP_SLOP_PX;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
  return Math.hypot(dx, dy) <= limit;
}

// Each additional finger fires another touch start; it is not a new single-finger tap.
export function startScreenTouch({ pageX, pageY, touches }) {
  return { x: pageX, y: pageY, swiped: touches.length > 1 };
}

/**
 * Latches one gesture as a swipe the moment any touch move leaves the slop, and never
 * clears it for that gesture: a finger that goes out and comes back is still a scroll, not
 * a click. `touch` is `{ x, y, swiped }` (the start point plus this latch), reset only by
 * the next gesture's own start; returns whether this gesture is a swipe now.
 */
export function latchSwipe(touch, point, slop = TAP_SLOP_PX) {
  if (touch === null || typeof touch !== 'object') return false;
  if (touch.swiped === true) return true;
  if (!tapWithinSlop(touch, point, slop)) touch.swiped = true;
  return touch.swiped === true;
}

// ---- frames -----------------------------------------------------------

/**
 * The frame's own metadata. A reply that is not a bounded PNG with four integer bounds and
 * a capture time is refused, never displayed.
 */
export function readFrameMeta(headers) {
  const get = name => (headers && typeof headers.get === 'function' ? headers.get(name) : null);
  const type = get('content-type');
  if (typeof type !== 'string' || !type.startsWith('image/png')) {
    throw fail('computer_frame_invalid', 'The Host did not answer with a picture.');
  }
  const declared = Number(get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_FRAME_BYTES) {
    throw fail('computer_frame_too_large', 'That picture is larger than this app accepts.');
  }
  const parts = String(get('x-loom-computer-bounds') ?? '').split(',').map(Number);
  const width = Number(get('x-loom-computer-width'));
  const height = Number(get('x-loom-computer-height'));
  const seq = Number(get('x-loom-computer-frame-seq'));
  const capturedAt = Number(get('x-loom-computer-captured-at'));
  const integers = parts.length === 4 && parts.every(Number.isSafeInteger);
  if (!integers || parts[2] <= 0 || parts[3] <= 0
    || ![width, height, seq, capturedAt].every(Number.isSafeInteger)
    || width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION || seq < 0) {
    throw fail('computer_frame_invalid', 'The picture came without usable screen metadata.');
  }
  return {
    bounds: { x: parts[0], y: parts[1], width: parts[2], height: parts[3] },
    width,
    height,
    seq,
    capturedAt,
  };
}

/**
 * The PNG bytes, bounded before they are turned into a string. Both shapes a fetch
 * implementation may hand back are read (`arrayBuffer()`, or a byte reader), because this
 * app already reads JSON the same two ways.
 */
export async function readPngBytes(response, limit = MAX_FRAME_BYTES) {
  const bounded = bytes => {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw fail('computer_frame_invalid', 'The Host answered an empty picture.');
    if (bytes.byteLength > limit) throw fail('computer_frame_too_large', 'That picture is larger than this app accepts.');
    return bytes;
  };
  if (response && typeof response.arrayBuffer === 'function') return bounded(new Uint8Array(await response.arrayBuffer()));
  const body = response && response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let received = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > limit) {
          await reader.cancel().catch(() => undefined);
          throw fail('computer_frame_too_large', 'That picture is larger than this app accepts.');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bounded(bytes);
  }
  throw fail('computer_frame_invalid', 'The Host answered in a shape this app cannot read.');
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard base64 without `btoa`, so the same encoder works in Node and on a phone. */
export function toBase64(bytes) {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const third = index + 2 < bytes.length ? bytes[index + 2] : 0;
    out += BASE64[first >> 2];
    out += BASE64[((first & 3) << 4) | (second >> 4)];
    out += index + 1 < bytes.length ? BASE64[((second & 15) << 2) | (third >> 6)] : '=';
    out += index + 2 < bytes.length ? BASE64[third & 63] : '=';
  }
  return out;
}

export function toPngDataUrl(bytes) {
  return `data:image/png;base64,${toBase64(bytes)}`;
}

/** How old the picture is, from the Host's own capture time and the server clock offset. */
export function frameAgeSeconds(capturedAt, now, skewMs = 0) {
  if (!Number.isFinite(capturedAt) || capturedAt <= 0) return null;
  const seconds = (now + skewMs - capturedAt) / 1000;
  return Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : null;
}

export function frameAgeText(seconds) {
  if (seconds === null) return 'age unknown';
  const whole = Math.max(0, Math.floor(seconds));
  return whole <= 0 ? 'Just now' : `${whole}s ago`;
}

// ---- replies ----------------------------------------------------------

/** `{ ok: true, value } | { ok: false, error }`, the shape every mobile reader returns. */
function unsupported(what) {
  return { ok: false, error: `This app cannot read the ${what} this server sent. Update the app or the Host.` };
}

/**
 * The shapes these readers publish, so a TypeScript screen narrows `ok` exactly as it does
 * for `ReadResult` in `session-context.tsx`.
 *
 * @typedef {{ nodeId: string, displayName: string, status: string, os: string | null, revoked: boolean, computer: boolean, online: boolean }} NodeRowView
 * @typedef {{ minFrameIntervalMs: number, maxTextCodepoints: number, controlTotalSeconds: number }} ComputerLimitsView
 * @typedef {{ ready: boolean, configured: boolean, reason: string | null, deviceId: string | null, platform: string | null, bounds: { x: number, y: number, width: number, height: number } | null, limits: ComputerLimitsView }} ComputerStatusView
 * @typedef {{ viewId: string, deviceId: string, platform: string | null, bounds: { x: number, y: number, width: number, height: number }, serverTime: number | null }} ComputerSessionView
 * @typedef {{ viewId: string, controlId: string, generation: number, expiresAt: number, totalDeadline: number, seq: number, serverTime: number | null }} ComputerLeaseView
 */

function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * `GET /api/v1/nodes` → `ExecutionNodeList`. Rows keep the Host's own facts: `status` is its
 * string and `computer.advertised` is its boolean (absent means "not advertised", never
 * "maybe"), so a node this phone cannot open is shown as unavailable instead of being
 * offered and then refusing the consent.
 *
 * @param {unknown} raw
 * @returns {{ ok: true, value: NodeRowView[] } | { ok: false, error: string }}
 */
export function readNodeRows(raw) {
  if (!record(raw) || !Array.isArray(raw.nodes)) return unsupported('node list');
  const rows = [];
  for (const item of raw.nodes) {
    if (!record(item)) return unsupported('node row');
    const nodeId = text(item.nodeId);
    if (nodeId === null || !NODE_ID.test(nodeId)) return unsupported('node row');
    const computer = record(item.computer) ? item.computer.advertised === true : false;
    rows.push({
      nodeId,
      displayName: text(item.displayName) ?? nodeId,
      status: text(item.status) ?? 'unknown',
      os: text(item.os),
      revoked: item.revokedAt !== null && item.revokedAt !== undefined,
      computer,
      online: item.status === 'online',
    });
  }
  return { ok: true, value: rows };
}

function readBounds(raw) {
  if (!record(raw)) return null;
  const values = [raw.x, raw.y, raw.width, raw.height];
  if (!values.every(Number.isSafeInteger)) return null;
  if (raw.width <= 0 || raw.height <= 0) return null;
  return { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
}

/** `POST /computer/nodes/{id}` → `ComputerStatus`.
 * @param {unknown} raw
 * @returns {{ ok: true, value: ComputerStatusView } | { ok: false, error: string }}
 */
export function readComputerStatus(raw) {
  if (!record(raw)) return unsupported('computer status');
  const device = record(raw.device) ? raw.device : null;
  const deviceId = device === null ? null : text(device.deviceId);
  const bounds = device === null ? null : readBounds(device.bounds);
  const limits = record(raw.limits) ? raw.limits : {};
  return {
    ok: true,
    value: {
      ready: raw.ready === true,
      configured: raw.configured === true,
      reason: text(raw.reason),
      deviceId: device !== null && bounds !== null ? deviceId : null,
      platform: device === null ? null : text(device.platform),
      bounds,
      limits: {
        minFrameIntervalMs: Number.isSafeInteger(limits.minFrameIntervalMs) ? limits.minFrameIntervalMs : MIN_FRAME_INTERVAL_MS,
        maxTextCodepoints: Number.isSafeInteger(limits.maxTextCodepoints) && limits.maxTextCodepoints > 0 ? limits.maxTextCodepoints : MAX_TEXT_CODEPOINTS,
        controlTotalSeconds: Number.isSafeInteger(limits.controlTotalSeconds) ? limits.controlTotalSeconds : 300,
      },
    },
  };
}

/** `POST /computer/nodes/{id}/view` → `ComputerView`.
 * @param {unknown} raw
 * @returns {{ ok: true, value: ComputerSessionView } | { ok: false, error: string }}
 */
export function readComputerView(raw) {
  if (!record(raw)) return unsupported('screen session');
  const viewId = text(raw.viewId);
  const deviceId = text(raw.deviceId);
  const bounds = readBounds(raw.bounds);
  if (viewId === null || deviceId === null || bounds === null) return unsupported('screen session');
  return {
    ok: true,
    value: {
      viewId,
      deviceId,
      platform: text(raw.platform),
      bounds,
      serverTime: Number.isSafeInteger(raw.serverTime) ? raw.serverTime : null,
    },
  };
}

/** `POST /computer/nodes/{id}/control` → `ComputerControl`.
 * @param {unknown} raw
 * @returns {{ ok: true, value: ComputerLeaseView } | { ok: false, error: string }}
 */
export function readComputerLease(raw) {
  if (!record(raw)) return unsupported('control lease');
  const identity = {
    viewId: text(raw.viewId),
    controlId: text(raw.controlId),
    generation: Number.isSafeInteger(raw.generation) ? raw.generation : null,
  };
  if (identity.viewId === null || identity.controlId === null || identity.generation === null) return unsupported('control lease');
  if (!Number.isSafeInteger(raw.expiresAt) || !Number.isSafeInteger(raw.totalDeadline)) return unsupported('control lease');
  return {
    ok: true,
    value: {
      ...identity,
      expiresAt: raw.expiresAt,
      totalDeadline: raw.totalDeadline,
      seq: Number.isSafeInteger(raw.seq) ? raw.seq : 0,
      serverTime: Number.isSafeInteger(raw.serverTime) ? raw.serverTime : null,
    },
  };
}

// ---- what a refusal means ---------------------------------------------

/**
 * The Host's error body carries a code and no message, so a code this app does not translate
 * would otherwise surface as `Request failed (503)`. The sentences mirror the desktop's
 * `hostFeatureError` where a code is shared.
 */
const COMPUTER_ERROR_TEXT = {
  session_required: 'The session has ended. Sign in again.',
  node_store_unavailable: 'The Host could not read its node list just now.',
  node_not_found: 'That computer is no longer paired with this account.',
  node_unknown: 'That computer is no longer paired with this account.',
  node_revoked: 'That computer was revoked on the Host.',
  computer_agent_tenant_local_denied: 'This computer belongs to the Host itself, not to your account.',
  computer_agent_device_unavailable: 'That computer is offline or not paired with your account.',
  computer_unsupported: 'This Host has not enabled computer use.',
  computer_helper_not_configured: 'This Host has not configured its computer service.',
  computer_backend_unavailable: 'That computer has no reachable desktop.',
  computer_session_locked: 'That computer is locked. Unlock it there first.',
  computer_encoder_unavailable: 'That computer cannot encode a picture right now.',
  computer_control_held: 'Someone else is controlling that computer. Try again when they hand it back.',
  computer_lease_expired: 'The control lease expired, so input has stopped.',
  computer_view_unknown: 'That screen session has ended. Connect again.',
  computer_view_expired: 'The view permission expired. Connect again.',
  computer_input_stale: 'Control changed, so that input was dropped.',
  computer_input_out_of_order: 'A repeated or late input was refused.',
  computer_input_invalid: 'That input is not supported. Use plain text or the keys below.',
  computer_input_unknown: 'The Host did not confirm that input. Control has stopped and nothing was replayed.',
  computer_input_failed: 'The Host did not confirm that input. Control has stopped.',
  computer_busy: 'The computer service is busy. Try again in a moment.',
  computer_throttled: 'The screen is being read as fast as this Host allows.',
  computer_timeout: 'The computer did not answer in time, so control has stopped.',
  computer_frame_too_large: 'That picture is larger than this app accepts.',
  computer_frame_invalid: 'The Host answered a picture this app cannot read.',
  computer_unavailable: 'The computer service is unavailable; input has stopped.',
};

const CONTRACT_ERROR_TEXT = {
  invalid_node_id: 'That computer id is not one this app can address.',
  invalid_route: 'This app asked for a computer call the Host does not publish.',
  invalid_payload: 'This app refused to send an invalid computer request.',
  invalid_key: 'That key is not one of the keys the Host accepts.',
  invalid_text: 'That text cannot be sent to a remote desktop.',
};

/** One sentence a person can read, from the Host's code or this app's own refusal. */
export function describeComputerError(error) {
  const code = record(error) ? error.code : undefined;
  if (typeof code === 'string') {
    if (Object.hasOwn(COMPUTER_ERROR_TEXT, code)) return COMPUTER_ERROR_TEXT[code];
    if (Object.hasOwn(CONTRACT_ERROR_TEXT, code)) return CONTRACT_ERROR_TEXT[code];
    return `The Host refused this computer request (${code}).`;
  }
  return error instanceof Error && error.message.trim() !== '' ? error.message : 'The computer request did not complete.';
}

// ---- the frame pump ---------------------------------------------------

/** The real clock, injected so a Node test can drive every timer by hand. */
const REAL_CLOCK = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: id => clearTimeout(id),
};

/** View-only can idle far slower than a person driving the screen; both stay well inside
 * the Host's floor and a phone's memory. */
export const VIEW_FRAME_INTERVAL_MS = 1200;
export const CONTROL_FRAME_INTERVAL_MS = 600;

export function frameIntervalMs(controlling) {
  return controlling ? CONTROL_FRAME_INTERVAL_MS : VIEW_FRAME_INTERVAL_MS;
}

/**
 * One capture at a time. A `wake()` while a capture is in flight coalesces into one
 * follow-up, every capture waits out the Host's floor from the previous completion, and
 * `stop()` is final: an in-flight reply is dropped and nothing is rescheduled. A failed
 * capture is reported once and never retried — the caller owns reconnecting.
 */
export function createFramePump(options) {
  if (options === null || typeof options !== 'object') throw fail('invalid_payload', 'A frame pump needs a capture.');
  const { capture, onFrame, onError, active = () => true } = options;
  if (typeof capture !== 'function' || typeof onFrame !== 'function' || typeof onError !== 'function') {
    throw fail('invalid_payload', 'A frame pump needs a capture, a frame sink and an error sink.');
  }
  const clock = options.clock ?? REAL_CLOCK;
  const intervalFor = typeof options.interval === 'function' ? options.interval : () => VIEW_FRAME_INTERVAL_MS;
  const minIntervalMs = Number.isFinite(options.minIntervalMs) ? Math.max(0, options.minIntervalMs) : MIN_FRAME_INTERVAL_MS;

  let stopped = false;
  let inFlight = false;
  let coalesced = false;
  let timer;
  let lastCompletedAt = 0;

  const clear = () => { if (timer !== undefined) { clock.clearTimeout(timer); timer = undefined; } };
  const floorWait = () => (lastCompletedAt === 0 ? 0 : Math.max(0, minIntervalMs - (clock.now() - lastCompletedAt)));
  const schedule = delay => { clear(); timer = clock.setTimeout(() => { timer = undefined; void run(); }, Math.max(0, delay)); };

  async function run() {
    if (stopped) return;
    if (inFlight) { coalesced = true; return; }
    if (!active()) return;
    const wait = floorWait();
    if (wait > 0) { schedule(wait); return; }
    inFlight = true;
    try {
      const value = await capture();
      if (!stopped) onFrame(value);
    } catch (cause) {
      // A failed read ends the loop; nothing here re-arms a timer for another attempt.
      if (!stopped) { stopped = true; onError(cause); }
    } finally {
      inFlight = false;
      lastCompletedAt = clock.now();
    }
    if (stopped) return;
    if (coalesced) { coalesced = false; schedule(floorWait()); } else schedule(intervalFor());
  }

  return {
    start: () => { void run(); },
    wake: () => {
      if (stopped || !active()) return;
      if (inFlight) { coalesced = true; return; }
      const wait = floorWait();
      if (wait > 0) { schedule(wait); return; }
      clear();
      void run();
    },
    stop: () => { stopped = true; clear(); },
    stopped: () => stopped,
  };
}

// ---- the port ---------------------------------------------------------

/**
 * A `ComputerPort` for one paired node, same method names as the desktop's. `request.json`
 * and `request.raw` are this app's own transport, so the Session Bearer, the 401 rule and
 * the client's lifetime abort are the ones every other mobile call already uses. No second
 * session, no second credential, no retry.
 */
export function createComputerPort({ nodeId, request }) {
  const id = requireNodeId(nodeId);
  if (request === null || typeof request !== 'object' || typeof request.json !== 'function' || typeof request.raw !== 'function') {
    throw fail('invalid_payload', 'A computer port needs this app’s own transport.');
  }
  const post = (kind, body, signal) => request.json(nodeComputerPath(id, kind), body, signal);

  return {
    nodeId: id,
    status: () => post('status', {}),
    startView: deviceId => post('view', viewBody(deviceId)),
    async frame(viewId, signal) {
      const response = await request.raw(nodeComputerPath(id, 'frame'), frameBody(viewId), signal);
      const meta = readFrameMeta(response.headers);
      const bytes = await readPngBytes(response);
      return { ...meta, bytes };
    },
    acquire: (viewId, deviceId, ttlSeconds = DEFAULT_CONTROL_TTL_SECONDS) => post('control', controlBody(viewId, deviceId, ttlSeconds)),
    heartbeat: identity => post('control/heartbeat', heartbeatBody(identity)),
    release: identity => post('control/release', releaseBody(identity)),
    stop: viewId => post('view/stop', stopBody(viewId)),
    input: (identity, seq, event) => post('input', inputBody(identity, seq, event)),
  };
}
