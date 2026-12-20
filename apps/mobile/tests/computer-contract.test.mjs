/** Loom mobile computer wire contract.
 *
 * Node only: `node --test apps/mobile/tests/computer-contract.test.mjs`.
 * No dependency is installed and nothing is contacted: every case drives the real builders
 * and readers with plain objects, so what is asserted is the behaviour the app will have on
 * a phone, not the text of the source.
 *
 * The shapes asserted here are the Host's own, read from
 * `crates/loom-web/src/computer.rs` (`#[serde(deny_unknown_fields)]` DTOs, the closed
 * `WireKey` set, `validate_text`, the `x-loom-computer-*` frame headers) and
 * `host-services.ts` (`ComputerPort`, `screenPoint`).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BOUNDED_KEYS,
  ComputerContractError,
  MAX_TEXT_CODEPOINTS,
  boundedKey,
  boundedText,
  containFit,
  controlBody,
  createComputerPort,
  describeComputerError,
  eventBody,
  frameAgeSeconds,
  frameAgeText,
  frameBody,
  heartbeatBody,
  inputBody,
  nodeComputerPath,
  readComputerLease,
  readComputerStatus,
  readComputerView,
  readFrameMeta,
  readNodeRows,
  readPngBytes,
  releaseBody,
  screenPoint,
  stopBody,
  toBase64,
  toPngDataUrl,
  viewBody
} from '../src/loom/computer.mjs';

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NODE = 'node_a-1';
const IDENTITY = { viewId: 'view-1', controlId: 'control-1', generation: 3 };

function keys(value) {
  return Object.keys(value).sort();
}

function throwsCode(code) {
  return error => error instanceof ComputerContractError && error.code === code;
}

/** A reply the way `fetch` hands one back for a frame: headers plus bytes. */
function frameResponse(bytes = PNG_MAGIC, overrides = {}) {
  const headers = new Map(Object.entries({
    'content-type': 'image/png',
    'content-length': String(bytes.byteLength),
    'x-loom-computer-bounds': '0,0,1920,1080',
    'x-loom-computer-width': '960',
    'x-loom-computer-height': '540',
    'x-loom-computer-frame-seq': '7',
    'x-loom-computer-captured-at': '1700000000000',
    ...overrides
  }));
  return {
    headers: { get: name => (headers.has(name) ? headers.get(name) : null) },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  };
}

/** The port's own transport, recording exactly what would have gone on the wire. */
function transport(routes = {}) {
  const calls = [];
  return {
    calls,
    request: {
      async json(path, body, signal) {
        calls.push({ kind: 'json', path, body, signal });
        const route = routes[path];
        return typeof route === 'function' ? route(body) : route;
      },
      async raw(path, body, signal) {
        calls.push({ kind: 'raw', path, body, signal });
        const route = routes[path];
        return typeof route === 'function' ? route(body) : route;
      }
    }
  };
}

// ---------------------------------------------------------------- routes

test('node computer paths are the routes the Host publishes, and refuse anything else', () => {
  assert.equal(nodeComputerPath(NODE, 'status'), `computer/nodes/${NODE}`);
  assert.equal(nodeComputerPath(NODE, 'view'), `computer/nodes/${NODE}/view`);
  assert.equal(nodeComputerPath(NODE, 'frame'), `computer/nodes/${NODE}/frame`);
  assert.equal(nodeComputerPath(NODE, 'control'), `computer/nodes/${NODE}/control`);
  assert.equal(nodeComputerPath(NODE, 'control/heartbeat'), `computer/nodes/${NODE}/control/heartbeat`);
  assert.equal(nodeComputerPath(NODE, 'control/release'), `computer/nodes/${NODE}/control/release`);
  assert.equal(nodeComputerPath(NODE, 'input'), `computer/nodes/${NODE}/input`);
  assert.equal(nodeComputerPath(NODE, 'view/stop'), `computer/nodes/${NODE}/view/stop`);
  assert.throws(() => nodeComputerPath(NODE, 'preview'), throwsCode('invalid_route'));

  // A node id is a path segment, never a URL, a traversal or a query.
  for (const bad of ['', '../etc', 'a/b', 'node?x=1', 'x'.repeat(129), 'node a', null, 7]) {
    assert.throws(() => nodeComputerPath(bad, 'status'), throwsCode('invalid_node_id'), String(bad));
  }
});

// ---------------------------------------------------------------- bodies

test('every computer body carries exactly the fields the Host accepts', () => {
  assert.deepEqual(keys(viewBody('sha256:dev')), ['consent', 'deviceId']);
  assert.deepEqual(keys(frameBody('view-1')), ['consent', 'viewId']);
  assert.deepEqual(keys(controlBody('view-1', 'sha256:dev')), ['consent', 'deviceId', 'ttlSeconds', 'viewId']);
  assert.deepEqual(keys(heartbeatBody(IDENTITY)), ['consent', 'controlId', 'generation', 'viewId']);
  assert.deepEqual(keys(stopBody('view-1')), ['viewId']);
  assert.deepEqual(keys(inputBody(IDENTITY, 9, { kind: 'key', key: 'enter' })), ['consent', 'controlId', 'event', 'generation', 'seq', 'viewId']);

  // `ReleaseBody` is the one body with no consent: handing control back needs no permission,
  // and an extra field would be refused by the Host's `deny_unknown_fields`.
  assert.deepEqual(keys(releaseBody(IDENTITY)), ['controlId', 'generation', 'viewId']);
  assert.equal(releaseBody(IDENTITY).consent, undefined);

  assert.equal(controlBody('view-1', 'sha256:dev').ttlSeconds, 30);
  assert.throws(() => controlBody('view-1', 'sha256:dev', 0), throwsCode('invalid_payload'));
  assert.throws(() => controlBody('view-1', 'sha256:dev', 61), throwsCode('invalid_payload'));
  assert.throws(() => inputBody(IDENTITY, 0, { kind: 'key', key: 'enter' }), throwsCode('invalid_payload'));
  assert.throws(() => releaseBody({ viewId: 'v', controlId: 'c', generation: 1.5 }), throwsCode('invalid_payload'));
  assert.throws(() => viewBody('   '), throwsCode('invalid_payload'));
});

test('an input event is a closed shape, so nothing rides along with a tap or a key', () => {
  assert.deepEqual(eventBody({ kind: 'pointer', x: 5, y: 6 }), { kind: 'pointer', action: 'click', x: 5, y: 6, button: 'left' });
  assert.deepEqual(eventBody({ kind: 'pointer', action: 'move', x: 1, y: 2, button: 'right' }), { kind: 'pointer', action: 'move', x: 1, y: 2, button: 'right' });
  assert.deepEqual(eventBody({ kind: 'wheel', x: 1, y: 2, delta: -120 }), { kind: 'wheel', x: 1, y: 2, delta: -120 });
  assert.deepEqual(eventBody({ kind: 'key', key: 'pageup' }), { kind: 'key', key: 'pageup' });
  assert.deepEqual(eventBody({ kind: 'text', text: 'hi' }), { kind: 'text', text: 'hi' });

  // The Host denies unknown fields, so a stray one must fail here, before a tap is spent.
  assert.throws(() => eventBody({ kind: 'key', key: 'enter', ctrl: true }), throwsCode('invalid_payload'));
  assert.throws(() => eventBody({ kind: 'pointer', x: 1, y: 2, scope: 'control' }), throwsCode('invalid_payload'));
  assert.throws(() => eventBody({ kind: 'text', text: 'hi', nodeId: NODE }), throwsCode('invalid_payload'));
  assert.throws(() => eventBody({ kind: 'doubleclick', x: 1, y: 2 }), throwsCode('invalid_payload'));
  assert.throws(() => eventBody({ kind: 'pointer', action: 'down', x: 1, y: 2 }), throwsCode('invalid_payload'));
  assert.throws(() => eventBody({ kind: 'pointer', x: 1.5, y: 2 }), throwsCode('invalid_payload'));
  assert.throws(() => eventBody(null), throwsCode('invalid_payload'));
});

test('keys and text stay inside the Host’s own closed bounds', () => {
  assert.equal(BOUNDED_KEYS.length, 30);
  for (const key of BOUNDED_KEYS) assert.equal(boundedKey(key), key);
  for (const bad of ['', 'a', 'ENTER', 'F13', 'meta+enter', 'page_up', null, 1]) {
    assert.throws(() => boundedKey(bad), throwsCode('invalid_key'), String(bad));
  }

  assert.equal(boundedText('a'.repeat(MAX_TEXT_CODEPOINTS)), 'a'.repeat(MAX_TEXT_CODEPOINTS));
  assert.throws(() => boundedText('a'.repeat(MAX_TEXT_CODEPOINTS + 1)), throwsCode('invalid_text'));
  assert.throws(() => boundedText(''), throwsCode('invalid_text'));
  assert.throws(() => boundedText('line\nbreak'), throwsCode('invalid_text')); // control character
  assert.throws(() => boundedText('tab\there'), throwsCode('invalid_text'));
  assert.throws(() => boundedText('\ufffd'), throwsCode('invalid_text'));
  assert.throws(() => boundedText('😀'), throwsCode('invalid_text')); // above the basic plane
  assert.throws(() => boundedText('\ud800'), throwsCode('invalid_text')); // lone surrogate
  // A broken limit never opens the door: it falls back to the Host's own bound.
  assert.throws(() => boundedText('a'.repeat(MAX_TEXT_CODEPOINTS + 1), 0), throwsCode('invalid_text'));
  assert.equal(boundedText('x'.repeat(3), 3), 'xxx');
  assert.equal(boundedText('éàü — ok', 2048), 'éàü — ok');
});

// ----------------------------------------------------------- coordinates

test('a phone letterboxes the picture, so a tap is mapped through the painted rectangle', () => {
  // A 16:10 picture inside a taller box: bars above and below.
  assert.deepEqual(containFit({ width: 400, height: 400 }, 1920, 1080), { left: 0, top: 87.5, width: 400, height: 225 });
  // A 16:10 picture inside a wider box: bars left and right.
  assert.deepEqual(containFit({ width: 800, height: 225 }, 1920, 1080), { left: 200, top: 0, width: 400, height: 225 });
  // An exact fit has no bars.
  assert.deepEqual(containFit({ width: 1920, height: 1080 }, 1920, 1080), { left: 0, top: 0, width: 1920, height: 1080 });
  // Nothing to paint inside, or nothing to paint: no rectangle at all.
  assert.equal(containFit({ width: 0, height: 400 }, 1920, 1080), null);
  assert.equal(containFit({ width: 400, height: 400 }, 0, 1080), null);
  assert.equal(containFit(null, 1920, 1080), null);
  assert.equal(containFit({ width: Number.NaN, height: 400 }, 1920, 1080), null);

  const painted = { left: 0, top: 87.5, width: 400, height: 225 };
  const bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  // The centre of the picture is the centre of the desktop.
  assert.deepEqual(screenPoint(painted, bounds, 200, 87.5 + 112.5), { x: 960, y: 540 });
  // The top-left pixel of the picture is the desktop origin.
  assert.deepEqual(screenPoint(painted, bounds, 0, 87.5), { x: 0, y: 0 });
  // Just inside the far corner clamps to the last pixel, never one past the screen.
  assert.deepEqual(screenPoint(painted, bounds, 399.9, 87.5 + 224.9), { x: 1919, y: 1079 });
  // A tap on the bars is not a click: it is outside the picture.
  assert.equal(screenPoint(painted, bounds, 10, 10), null);
  assert.equal(screenPoint(painted, bounds, 10, 399), null);
  // Exactly on the right edge is outside, exactly on the left edge is inside.
  assert.equal(screenPoint(painted, bounds, 400, 100), null);
  assert.deepEqual(screenPoint(painted, bounds, 0, 100), { x: 0, y: 60 });
  // Bounds that do not start at the origin keep their own offset.
  assert.deepEqual(screenPoint(painted, { x: -1920, y: 120, width: 1920, height: 1080 }, 200, 87.5 + 112.5), { x: -960, y: 660 });
  // Degenerate inputs never produce a coordinate.
  assert.equal(screenPoint(painted, { x: 0, y: 0, width: 0, height: 1080 }, 10, 100), null);
  assert.equal(screenPoint(painted, bounds, Number.NaN, 100), null);
});

test('a6_f41_1 a phone letterboxes the picture, so a tap is mapped through the painted rectangle', () => {
  // A 16:10 picture inside a taller box: bars above and below.
  assert.deepEqual(containFit({ width: 400, height: 400 }, 1920, 1080), { left: 0, top: 87.5, width: 400, height: 225 });
  // A 16:10 picture inside a wider box: bars left and right.
  assert.deepEqual(containFit({ width: 800, height: 225 }, 1920, 1080), { left: 200, top: 0, width: 400, height: 225 });
  // An exact fit has no bars.
  assert.deepEqual(containFit({ width: 1920, height: 1080 }, 1920, 1080), { left: 0, top: 0, width: 1920, height: 1080 });
  // Nothing to paint inside, or nothing to paint: no rectangle at all.
  assert.equal(containFit({ width: 0, height: 400 }, 1920, 1080), null);
  assert.equal(containFit({ width: 400, height: 400 }, 0, 1080), null);
  assert.equal(containFit(null, 1920, 1080), null);
  assert.equal(containFit({ width: Number.NaN, height: 400 }, 1920, 1080), null);

  const painted = { left: 0, top: 87.5, width: 400, height: 225 };
  const bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  // The centre of the picture is the centre of the desktop.
  assert.deepEqual(screenPoint(painted, bounds, 200, 87.5 + 112.5), { x: 960, y: 540 });
  // The top-left pixel of the picture is the desktop origin.
  assert.deepEqual(screenPoint(painted, bounds, 0, 87.5), { x: 0, y: 0 });
  // Just inside the far corner clamps to the last pixel, never one past the screen.
  assert.deepEqual(screenPoint(painted, bounds, 399.9, 87.5 + 224.9), { x: 1919, y: 1079 });
  // A tap on the bars is not a click: it is outside the picture.
  assert.equal(screenPoint(painted, bounds, 10, 85), null);
  assert.equal(screenPoint(painted, bounds, 10, 399), null);
  // Exactly on the right edge is outside, exactly on the left edge is inside.
  assert.equal(screenPoint(painted, bounds, 400, 100), null);
  assert.deepEqual(screenPoint(painted, bounds, 0, 100), { x: 0, y: 60 });
  // Bounds that do not start at the origin keep their own offset.
  assert.deepEqual(screenPoint(painted, { x: -1920, y: 120, width: 1920, height: 1080 }, 200, 87.5 + 112.5), { x: -960, y: 660 });
  // Degenerate inputs never produce a coordinate.
  assert.equal(screenPoint(painted, { x: 0, y: 0, width: 0, height: 1080 }, 10, 100), null);
  assert.equal(screenPoint(painted, bounds, Number.NaN, 100), null);
});

test('a6_f41_2 a phone letterboxes the picture, so a tap is mapped through the painted rectangle', () => {
  // A 16:10 picture inside a taller box: bars above and below.
  assert.deepEqual(containFit({ width: 400, height: 400 }, 1920, 1080), { left: 0, top: 87.5, width: 400, height: 225 });
  // A 16:10 picture inside a wider box: bars left and right.
  assert.deepEqual(containFit({ width: 800, height: 225 }, 1920, 1080), { left: 200, top: 0, width: 400, height: 225 });
  // An exact fit has no bars.
  assert.deepEqual(containFit({ width: 1920, height: 1080 }, 1920, 1080), { left: 0, top: 0, width: 1920, height: 1080 });
  // Nothing to paint inside, or nothing to paint: no rectangle at all.
  assert.equal(containFit({ width: 0, height: 400 }, 1920, 1080), null);
  assert.equal(containFit({ width: 400, height: 400 }, 0, 1080), null);
  assert.equal(containFit(null, 1920, 1080), null);
  assert.equal(containFit({ width: Number.NaN, height: 400 }, 1920, 1080), null);

  const painted = { left: 0, top: 87.5, width: 400, height: 225 };
  const bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  // The centre of the picture is the centre of the desktop.
  assert.deepEqual(screenPoint(painted, bounds, 200, 87.5 + 112.5), { x: 960, y: 540 });
  // The top-left pixel of the picture is the desktop origin.
  assert.deepEqual(screenPoint(painted, bounds, 0, 87.5), { x: 0, y: 0 });
  // Just inside the far corner clamps to the last pixel, never one past the screen.
  assert.deepEqual(screenPoint(painted, bounds, 399.9, 87.5 + 224.9), { x: 1919, y: 1079 });
  // A tap on the bars is not a click: it is outside the picture.
  assert.equal(screenPoint(painted, bounds, 10, 87.49), null);
  assert.equal(screenPoint(painted, bounds, 10, 399), null);
  // Exactly on the right edge is outside, exactly on the left edge is inside.
  assert.equal(screenPoint(painted, bounds, 400, 100), null);
  assert.deepEqual(screenPoint(painted, bounds, 0, 100), { x: 0, y: 60 });
  // Bounds that do not start at the origin keep their own offset.
  assert.deepEqual(screenPoint(painted, { x: -1920, y: 120, width: 1920, height: 1080 }, 200, 87.5 + 112.5), { x: -960, y: 660 });
  // Degenerate inputs never produce a coordinate.
  assert.equal(screenPoint(painted, { x: 0, y: 0, width: 0, height: 1080 }, 10, 100), null);
  assert.equal(screenPoint(painted, bounds, Number.NaN, 100), null);
});

test('a6_f41_0 a phone letterboxes the picture, so a tap is mapped through the painted rectangle', () => {
  // A 16:10 picture inside a taller box: bars above and below.
  assert.deepEqual(containFit({ width: 400, height: 400 }, 1920, 1080), { left: 0, top: 87.5, width: 400, height: 225 });
  // A 16:10 picture inside a wider box: bars left and right.
  assert.deepEqual(containFit({ width: 800, height: 225 }, 1920, 1080), { left: 200, top: 0, width: 400, height: 225 });
  // An exact fit has no bars.
  assert.deepEqual(containFit({ width: 1920, height: 1080 }, 1920, 1080), { left: 0, top: 0, width: 1920, height: 1080 });
  // Nothing to paint inside, or nothing to paint: no rectangle at all.
  assert.equal(containFit({ width: 0, height: 400 }, 1920, 1080), null);
  assert.equal(containFit({ width: 400, height: 400 }, 0, 1080), null);
  assert.equal(containFit(null, 1920, 1080), null);
  assert.equal(containFit({ width: Number.NaN, height: 400 }, 1920, 1080), null);

  const painted = { left: 0, top: 87.5, width: 400, height: 225 };
  const bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  // The centre of the picture is the centre of the desktop.
  assert.deepEqual(screenPoint(painted, bounds, 200, 87.5 + 112.5), { x: 960, y: 540 });
  // The top-left pixel of the picture is the desktop origin.
  assert.deepEqual(screenPoint(painted, bounds, 0, 87.5), { x: 0, y: 0 });
  // Just inside the far corner clamps to the last pixel, never one past the screen.
  assert.deepEqual(screenPoint(painted, bounds, 399.9, 87.5 + 224.9), { x: 1919, y: 1079 });
  // A tap on the bars is not a click: it is outside the picture.
  assert.equal(screenPoint(painted, bounds, 10, 0), null);
  assert.equal(screenPoint(painted, bounds, 10, 399), null);
  // Exactly on the right edge is outside, exactly on the left edge is inside.
  assert.equal(screenPoint(painted, bounds, 400, 100), null);
  assert.deepEqual(screenPoint(painted, bounds, 0, 100), { x: 0, y: 60 });
  // Bounds that do not start at the origin keep their own offset.
  assert.deepEqual(screenPoint(painted, { x: -1920, y: 120, width: 1920, height: 1080 }, 200, 87.5 + 112.5), { x: -960, y: 660 });
  // Degenerate inputs never produce a coordinate.
  assert.equal(screenPoint(painted, { x: 0, y: 0, width: 0, height: 1080 }, 10, 100), null);
  assert.equal(screenPoint(painted, bounds, Number.NaN, 100), null);
});

// ---------------------------------------------------------------- frames

test('frame replies are verified before anything is painted', () => {
  assert.deepEqual(readFrameMeta(frameResponse().headers), {
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    width: 960,
    height: 540,
    seq: 7,
    capturedAt: 1700000000000
  });
  // Non-origin bounds survive intact.
  assert.deepEqual(readFrameMeta(frameResponse(PNG_MAGIC, { 'x-loom-computer-bounds': '-100,20,800,600' }).headers).bounds, { x: -100, y: 20, width: 800, height: 600 });

  const rejects = [
    { 'content-type': 'text/html' },
    { 'content-type': 'image/jpeg' },
    { 'content-length': String(5 * 1024 * 1024) },
    { 'x-loom-computer-bounds': '0,0,1920' },
    { 'x-loom-computer-bounds': '0,0,0,1080' },
    { 'x-loom-computer-width': '0' },
    { 'x-loom-computer-height': '5000' },
    { 'x-loom-computer-frame-seq': '-1' },
    { 'x-loom-computer-captured-at': 'later' }
  ];
  for (const override of rejects) {
    assert.throws(() => readFrameMeta(frameResponse(PNG_MAGIC, override).headers), (error) => error instanceof ComputerContractError, JSON.stringify(override));
  }
  assert.throws(() => readFrameMeta(null), throwsCode('computer_frame_invalid'));
});

test('frame bytes are read both ways a fetch may hand them back, and never over the bound', async () => {
  const viaArrayBuffer = await readPngBytes(frameResponse());
  assert.deepEqual([...viaArrayBuffer], [...PNG_MAGIC]);

  // The second shape: a byte reader, the same one `#readJson` already reads.
  const chunks = [PNG_MAGIC.slice(0, 4), PNG_MAGIC.slice(4)];
  let index = 0;
  const viaReader = await readPngBytes({
    body: {
      getReader: () => ({
        read: async () => (index < chunks.length ? { value: chunks[index++], done: false } : { value: undefined, done: true }),
        cancel: async () => undefined,
        releaseLock: () => undefined
      })
    }
  });
  assert.deepEqual([...viaReader], [...PNG_MAGIC]);

  await assert.rejects(readPngBytes(frameResponse(PNG_MAGIC), 4), throwsCode('computer_frame_too_large'));
  await assert.rejects(readPngBytes(frameResponse(new Uint8Array(0))), throwsCode('computer_frame_invalid'));
  await assert.rejects(readPngBytes({}), throwsCode('computer_frame_invalid'));
});

test('base64 and frame age are computed, not guessed', () => {
  assert.equal(toBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'iVBORw0KGgo=');
  assert.equal(toBase64(new Uint8Array([0, 0, 0])), 'AAAA');
  assert.equal(toBase64(new Uint8Array([0xff])), '/w==');
  assert.equal(toBase64(new Uint8Array([])), '');
  assert.ok(toPngDataUrl(PNG_MAGIC).startsWith('data:image/png;base64,iVBORw0KGgo='));

  // The Host's capture time on this phone's clock, clamped at zero.
  assert.equal(frameAgeSeconds(1700000000000, 1700000000000, 0), 0);
  assert.equal(frameAgeSeconds(1700000000000, 1700000000000 + 4200, 0), 4);
  assert.equal(frameAgeSeconds(1700000000000, 1699999999000, 0), 0);
  assert.equal(frameAgeSeconds(1700000000000, 1700000000000, 1000), 1);
  assert.equal(frameAgeSeconds(0, 1700000000000, 0), null);
  assert.equal(frameAgeSeconds(Number.NaN, 1, 0), null);
  assert.equal(frameAgeText(null), 'age unknown');
  assert.equal(frameAgeText(0), 'Just now');
  assert.equal(frameAgeText(4.9), '4s ago');
});

// --------------------------------------------------------------- replies

test('node rows keep the Host’s own facts and never infer a usable screen', () => {
  const read = readNodeRows({
    nodes: [
      { nodeId: 'n-online', displayName: 'Studio', status: 'online', os: 'macos', computer: { advertised: true, version: 1 } },
      { nodeId: 'n-offline', displayName: 'Office', status: 'offline', os: null, computer: { advertised: true, version: 1 } },
      { nodeId: 'n-plain', displayName: 'Build box', status: 'online', os: 'linux' },
      { nodeId: 'n-gone', displayName: 'Old', status: 'offline', computer: { advertised: false, version: 1 }, revokedAt: '2026-01-01T00:00:00Z' }
    ]
  });
  assert.equal(read.ok, true);
  assert.deepEqual(read.value.map(row => [row.nodeId, row.online, row.computer, row.revoked]), [
    ['n-online', true, true, false],
    ['n-offline', false, true, false],
    ['n-plain', true, false, false], // no `computer` field is "not advertised", never "maybe"
    ['n-gone', false, false, true]
  ]);
  assert.equal(read.value[1].os, null);

  assert.equal(readNodeRows({}).ok, false);
  assert.equal(readNodeRows({ nodes: [{ displayName: 'no id' }] }).ok, false);
  assert.equal(readNodeRows({ nodes: [{ nodeId: 'bad/id' }] }).ok, false);
  assert.equal(readNodeRows(null).ok, false);
});

test('status, view and lease replies are refused unless every field is usable', () => {
  const status = readComputerStatus({
    configured: true,
    ready: true,
    reason: null,
    device: { deviceId: 'sha256:dev', platform: 'windows', bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    limits: { minFrameIntervalMs: 200, maxTextCodepoints: 2048, controlTotalSeconds: 300 }
  });
  assert.equal(status.ok, true);
  assert.equal(status.value.deviceId, 'sha256:dev');
  assert.deepEqual(status.value.limits, { minFrameIntervalMs: 200, maxTextCodepoints: 2048, controlTotalSeconds: 300 });

  // No device, or a device without bounds: nothing to open, and no invented numbers.
  const noDevice = readComputerStatus({ configured: true, ready: false, reason: 'desktop_missing', device: null, limits: {} });
  assert.equal(noDevice.ok, true);
  assert.equal(noDevice.value.deviceId, null);
  assert.equal(noDevice.value.bounds, null);
  assert.deepEqual(noDevice.value.limits, { minFrameIntervalMs: 200, maxTextCodepoints: 2048, controlTotalSeconds: 300 });
  assert.equal(readComputerStatus({ device: { deviceId: 'd', bounds: { x: 0, y: 0, width: 0, height: 10 } } }).value.deviceId, null);
  assert.equal(readComputerStatus('nope').ok, false);

  const view = readComputerView({ viewId: 'v1', deviceId: 'sha256:dev', platform: 'windows', bounds: { x: 0, y: 0, width: 800, height: 600 }, serverTime: 1700000000000 });
  assert.equal(view.ok, true);
  assert.equal(view.value.viewId, 'v1');
  assert.equal(view.value.serverTime, 1700000000000);
  assert.equal(readComputerView({ viewId: 'v1', deviceId: 'd' }).ok, false);
  assert.equal(readComputerView({ viewId: 'v1', deviceId: 'd', bounds: { x: 0, y: 0, width: 0, height: 0 } }).ok, false);

  const lease = readComputerLease({ viewId: 'v1', controlId: 'c1', generation: 2, expiresAt: 10, totalDeadline: 20, seq: 4, serverTime: 5 });
  assert.equal(lease.ok, true);
  assert.deepEqual(lease.value, { viewId: 'v1', controlId: 'c1', generation: 2, expiresAt: 10, totalDeadline: 20, seq: 4, serverTime: 5 });
  assert.equal(readComputerLease({ viewId: 'v1', controlId: 'c1', generation: 2 }).ok, false); // no deadlines
  assert.equal(readComputerLease({ viewId: 'v1', controlId: '', generation: 2, expiresAt: 1, totalDeadline: 2 }).ok, false);
});

test('a refusal reads as a sentence, not as a status code', () => {
  assert.match(describeComputerError({ code: 'computer_control_held' }), /someone else/i);
  assert.match(describeComputerError({ code: 'computer_view_expired' }), /expired/i);
  assert.match(describeComputerError({ code: 'computer_agent_tenant_local_denied' }), /host itself/i);
  assert.match(describeComputerError(new ComputerContractError('invalid_key', 'x')), /keys the Host accepts/i);
  assert.match(describeComputerError({ code: 'something_new' }), /something_new/);
  assert.match(describeComputerError(new Error('boom')), /boom/);
  assert.equal(typeof describeComputerError(null), 'string');
});

// ---------------------------------------------------------------- the port

test('the port sends exactly the calls the Host publishes for one node', async () => {
  const fake = transport({
    [`computer/nodes/${NODE}`]: { configured: true, ready: true, device: { deviceId: 'sha256:dev', platform: 'windows', bounds: { x: 0, y: 0, width: 1920, height: 1080 } }, limits: {} },
    [`computer/nodes/${NODE}/view`]: { viewId: 'v1', deviceId: 'sha256:dev', bounds: { x: 0, y: 0, width: 800, height: 600 }, serverTime: 1700000000000 },
    [`computer/nodes/${NODE}/frame`]: frameResponse(),
    [`computer/nodes/${NODE}/control`]: { viewId: 'v1', controlId: 'c1', generation: 1, expiresAt: 10, totalDeadline: 20, seq: 0 },
    [`computer/nodes/${NODE}/control/heartbeat`]: { viewId: 'v1', controlId: 'c1', generation: 1, expiresAt: 30, totalDeadline: 20 },
    [`computer/nodes/${NODE}/control/release`]: { released: true },
    [`computer/nodes/${NODE}/view/stop`]: { stopped: true },
    [`computer/nodes/${NODE}/input`]: { applied: true, seq: 5, generation: 1 }
  });
  const port = createComputerPort({ nodeId: NODE, request: fake.request });
  assert.equal(port.nodeId, NODE);

  await port.status();
  await port.startView('sha256:dev');
  const signal = new AbortController().signal;
  const frame = await port.frame('v1', signal);
  await port.acquire('v1', 'sha256:dev');
  await port.heartbeat(IDENTITY);
  await port.release(IDENTITY);
  await port.stop('v1');
  await port.input(IDENTITY, 5, { kind: 'pointer', action: 'click', button: 'left', x: 10, y: 20 });

  assert.deepEqual(fake.calls.map(call => call.path), [
    `computer/nodes/${NODE}`,
    `computer/nodes/${NODE}/view`,
    `computer/nodes/${NODE}/frame`,
    `computer/nodes/${NODE}/control`,
    `computer/nodes/${NODE}/control/heartbeat`,
    `computer/nodes/${NODE}/control/release`,
    `computer/nodes/${NODE}/view/stop`,
    `computer/nodes/${NODE}/input`
  ]);
  assert.deepEqual(fake.calls[0].body, {});
  assert.deepEqual(fake.calls[1].body, { consent: true, deviceId: 'sha256:dev' });
  assert.deepEqual(fake.calls[2].body, { viewId: 'v1', consent: true });
  assert.equal(fake.calls[2].kind, 'raw');
  assert.equal(fake.calls[2].signal, signal);
  assert.deepEqual(fake.calls[3].body, { viewId: 'v1', deviceId: 'sha256:dev', consent: true, ttlSeconds: 30 });
  assert.deepEqual(fake.calls[4].body, { viewId: 'view-1', controlId: 'control-1', generation: 3, consent: true });
  assert.deepEqual(fake.calls[5].body, { viewId: 'view-1', controlId: 'control-1', generation: 3 });
  assert.deepEqual(fake.calls[6].body, { viewId: 'v1' });
  assert.deepEqual(fake.calls[7].body, {
    viewId: 'view-1',
    controlId: 'control-1',
    generation: 3,
    seq: 5,
    consent: true,
    event: { kind: 'pointer', action: 'click', x: 10, y: 20, button: 'left' }
  });

  // The frame went through the same verification the screen relies on.
  assert.deepEqual(frame.bounds, { x: 0, y: 0, width: 1920, height: 1080 });
  assert.equal(frame.width, 960);
  assert.equal(frame.seq, 7);
  assert.deepEqual([...frame.bytes], [...PNG_MAGIC]);

  // Nothing but the reviewed device ever appears in a computer body.
  for (const call of fake.calls) {
    const body = call.body ?? {};
    for (const forbidden of ['nodeId', 'scope', 'tenantId', 'assistantId', 'ownerId', 'consentToken']) {
      assert.equal(Object.hasOwn(body, forbidden), false, `${call.path} must not carry ${forbidden}`);
    }
  }
});

test('the port refuses a bad node id before any request is made', async () => {
  const fake = transport();
  assert.throws(() => createComputerPort({ nodeId: 'a/b', request: fake.request }), throwsCode('invalid_node_id'));
  assert.throws(() => createComputerPort({ nodeId: NODE, request: {} }), throwsCode('invalid_payload'));
  assert.deepEqual(fake.calls, []);
  // A frame reply that fails verification reaches the caller as a refusal, not as a picture.
  const broken = createComputerPort({ nodeId: NODE, request: transport({ [`computer/nodes/${NODE}/frame`]: frameResponse(PNG_MAGIC, { 'content-type': 'text/plain' }) }).request });
  await assert.rejects(broken.frame('v1'), throwsCode('computer_frame_invalid'));
});
