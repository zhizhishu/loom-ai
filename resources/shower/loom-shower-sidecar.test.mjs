// resources/shower/loom-shower-sidecar.test.mjs
// Unit tests for the LOOM Wave3B Shower sidecar: the JSONL contract, trusted-owner identity,
// ready-only success (info polls status without replaying ensure), upstream frame pass-through,
// immediate cancellation (including before any session id is known and during ready polling),
// fail-closed error/release mapping, cleanup on close/EOF, line-cap regression and a source
// inventory proving the deliverable carries no Harness/Center dependency and no Android source.
// The backend is injected here as a plain mock; the sidecar never loads backend code from a
// request or a path.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createShowerSidecar, runShowerSidecar } from './loom-shower-sidecar.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.join(HERE, 'test-data-root-not-created');
const IDENTITY = { dataRoot: DATA_ROOT, tenantId: 'tenant-a', deviceId: 'device-1', botId: 'bot-1' };
const OWNER_CONVERSATION = JSON.stringify(['tenant-a', 'device-1', 'bot-1']);
const FRAME = Object.freeze({
  frameId: 'frame-1',
  capturedAt: '2026-01-01T00:00:00.000Z',
  width: 1280,
  height: 800,
  imageWidth: 640,
  imageHeight: 400,
  mimeType: 'image/png',
  data: 'AAAA',
});

function errorWithCode(code) {
  return Object.assign(new Error(code), { code });
}

function createMockBackend(options = {}) {
  const calls = [];
  const gates = Object.create(null);
  const statusPhases = [...(options.statusPhases ?? [])];
  const state = { sessionId: null, phase: options.ensurePhase ?? 'ready', width: 1280, height: 800, closed: false, gates };
  const snapshot = () => ({
    sessionId: state.sessionId,
    platform: options.platform ?? 'linux',
    phase: state.phase,
    width: state.width,
    height: state.height,
    capabilities: { launchKinds: ['process'], inputKinds: ['click'], keys: [], nativePreview: false },
    updatedAt: new Date().toISOString(),
    ...(state.phase === 'error' ? { error: { code: 'SHOWER_BACKEND_FAILED', message: 'mock backend failed' } } : {}),
  });
  const hang = (name, signal) => {
    let started;
    gates[name] = { started: new Promise((resolve) => { started = resolve; }) };
    return new Promise((resolve, reject) => {
      started(resolve);
      signal?.addEventListener('abort', () => reject(errorWithCode('CANCELLED')), { once: true });
    });
  };
  return {
    platform: options.platform ?? 'linux',
    maxSessions: 1,
    calls,
    state,
    async status(record) {
      calls.push({ op: 'status', sessionId: record.sessionId ?? null });
      if (statusPhases.length > 0) state.phase = statusPhases.shift();
      return snapshot();
    },
    async ensure(record, create, callOptions = {}) {
      calls.push({ op: 'ensure', sessionId: record.sessionId, actor: record.actor, create });
      if (options.ensureError) throw options.ensureError;
      if (options.hangEnsure) await hang('ensure', callOptions.signal);
      state.sessionId = record.sessionId;
      return snapshot();
    },
    async frame(record, limits, callOptions = {}) {
      calls.push({ op: 'frame', sessionId: record.sessionId, limits });
      if (options.hangFrame) await hang('frame', callOptions.signal);
      return { sessionId: record.sessionId, ...FRAME };
    },
    async input(record, value) {
      calls.push({ op: 'input', sessionId: record.sessionId, value });
      return { sessionId: record.sessionId, type: value.type };
    },
    async secretInput() {
      throw new Error('secretInput is outside the sidecar contract');
    },
    async launch() {
      throw new Error('launch is outside the sidecar contract');
    },
    async release(record) {
      calls.push({ op: 'release', sessionId: record.sessionId });
      return { sessionId: record.sessionId, released: true, phase: 'closed', ...options.releaseReceipt };
    },
    async close() {
      calls.push({ op: 'close' });
      if (options.closeDelayMs) await new Promise((resolve) => setTimeout(resolve, options.closeDelayMs));
      state.closed = true;
    },
  };
}

function createHarness(options = {}) {
  const lines = [];
  const backend = createMockBackend(options);
  const sidecar = createShowerSidecar({ ...IDENTITY, backend, readyDeadlineMs: options.readyDeadlineMs, emit: (line) => lines.push(line) });
  return { lines, backend, sidecar, send: (request) => sidecar.handle(request) };
}

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

test('info ensures the trusted owner session and reports ready with device bounds', async () => {
  const h = createHarness();
  await h.send({ id: 'i1', op: 'info' });
  assert.deepEqual(h.lines.at(-1), {
    id: 'i1',
    ok: true,
    phase: 'ready',
    device: { deviceId: 'device-1', platform: 'linux', bounds: { x: 0, y: 0, width: 1280, height: 800 } },
  });
  assert.deepEqual(h.backend.calls.at(-1).actor, {
    deviceId: 'device-1',
    botId: 'bot-1',
    conversationId: OWNER_CONVERSATION,
    scopeId: null,
    kind: 'primary',
  });
  assert.equal(h.backend.calls.filter((entry) => entry.op === 'status').length, 0);
  await h.sidecar.dispose();
});

test('info polls status (never ensure again) until the session is ready', async () => {
  const h = createHarness({ ensurePhase: 'starting', statusPhases: ['starting', 'ready'] });
  await h.send({ id: 'i1', op: 'info' });
  assert.equal(h.lines.at(-1).ok, true);
  assert.equal(h.lines.at(-1).phase, 'ready');
  assert.equal(h.backend.calls.filter((entry) => entry.op === 'ensure').length, 1);
  assert.equal(h.backend.calls.filter((entry) => entry.op === 'status').length, 2);
  await h.sidecar.dispose();
});

test('a non-ready environment is never reported as ready', async () => {
  const slow = createHarness({ ensurePhase: 'starting', readyDeadlineMs: 60 });
  await slow.send({ id: 'i1', op: 'info' });
  assert.equal(slow.lines.at(-1).ok, false);
  assert.equal(slow.lines.at(-1).code, 'virtual_screen_busy');
  await slow.send({ id: 'f1', op: 'frame' });
  assert.equal(slow.lines.at(-1).code, 'virtual_screen_busy');
  assert.equal(slow.backend.calls.filter((entry) => entry.op === 'frame').length, 0);
  await slow.sidecar.dispose();

  const failing = createHarness({ ensurePhase: 'error' });
  await failing.send({ id: 'i1', op: 'info' });
  assert.equal(failing.lines.at(-1).code, 'virtual_screen_unavailable');
  await failing.sidecar.dispose();

  const busy = createHarness({ ensureError: errorWithCode('SHOWER_BUSY') });
  await busy.send({ id: 'i1', op: 'info' });
  assert.equal(busy.lines.at(-1).code, 'virtual_screen_busy');
  await busy.sidecar.dispose();
});

test('wire requests cannot supply or override the trusted owner namespace', async () => {
  const h = createHarness();
  await h.send({ id: 'i2', op: 'info', deviceId: 'device-9', tenantId: 'tenant-z' });
  assert.deepEqual(h.lines.at(-1), { id: 'i2', ok: false, code: 'invalid_request', message: 'info does not accept field: deviceId' });
  assert.deepEqual(h.backend.calls, []);
  await h.send({ id: 'o1', op: 'exec', command: 'calc' });
  assert.equal(h.lines.at(-1).code, 'invalid_request');
  await h.sidecar.dispose();
});

test('frame replies with the upstream frame object unchanged', async () => {
  const h = createHarness();
  await h.send({ id: 'i1', op: 'info' });
  await h.send({ id: 'f1', op: 'frame', maxWidth: 640, maxHeight: 400 });
  const call = h.backend.calls.find((entry) => entry.op === 'frame');
  assert.equal(call.limits.maxWidth, 640);
  assert.equal(call.limits.maxHeight, 400);
  assert.ok(Number.isSafeInteger(call.limits.maxBytes) && call.limits.maxBytes > 0);
  assert.deepEqual(h.lines.at(-1), { id: 'f1', ok: true, phase: 'ready', frame: { sessionId: call.sessionId, ...FRAME } });
  await h.sidecar.dispose();
});

test('cancel answers before the in-flight frame it aborts', async () => {
  const h = createHarness({ hangFrame: true });
  await h.send({ id: 'i1', op: 'info' });
  const framed = h.send({ id: 'f1', op: 'frame' });
  await waitFor(() => h.backend.state.gates.frame !== undefined, 'frame start');
  await h.send({ id: 'c1', op: 'cancel' });
  assert.deepEqual([h.lines.at(-1).id, h.lines.at(-1).ok], ['c1', true]);
  await framed;
  assert.deepEqual([h.lines.at(-1).id, h.lines.at(-1).ok, h.lines.at(-1).code], ['f1', false, 'cancelled']);
  await h.sidecar.dispose();
});

test('cancel aborts an in-flight info before any session id is known', async () => {
  const h = createHarness({ hangEnsure: true });
  const informed = h.send({ id: 'i1', op: 'info' });
  await waitFor(() => h.backend.state.gates.ensure !== undefined, 'ensure start');
  await h.send({ id: 'c1', op: 'cancel' });
  assert.deepEqual(h.lines.at(-1), { id: 'c1', ok: true, phase: 'idle' });
  await informed;
  assert.deepEqual([h.lines.at(-1).id, h.lines.at(-1).ok, h.lines.at(-1).code], ['i1', false, 'cancelled']);
  await h.sidecar.dispose();
});

test('cancel aborts ready polling instead of waiting out the deadline', async () => {
  const h = createHarness({ ensurePhase: 'starting', readyDeadlineMs: 30_000 });
  const informed = h.send({ id: 'i1', op: 'info' });
  await waitFor(() => h.backend.calls.some((entry) => entry.op === 'status'), 'first status poll');
  const startedAt = Date.now();
  await h.send({ id: 'c1', op: 'cancel' });
  await informed;
  assert.deepEqual([h.lines.at(-1).id, h.lines.at(-1).ok, h.lines.at(-1).code], ['i1', false, 'cancelled']);
  assert.ok(Date.now() - startedAt < 1_000, 'cancellation must not wait for the ready deadline');
  await h.sidecar.dispose();
});

test('invalid upstream input is refused without touching the backend', async () => {
  const h = createHarness();
  await h.send({ id: 'i1', op: 'info' });
  const before = h.backend.calls.length;
  await h.send({ id: 'n1', op: 'input', input: { type: 'click', x: -1, y: 0 } });
  assert.equal(h.lines.at(-1).code, 'invalid_request');
  assert.equal(h.backend.calls.length, before);
  await h.send({ id: 'n2', op: 'input', input: { type: 'click', x: 10, y: 20 } });
  assert.equal(h.lines.at(-1).ok, true);
  assert.deepEqual(h.backend.calls.at(-1).value, { type: 'click', x: 10, y: 20, button: 'left', count: 1 });
  await h.sidecar.dispose();
});

test('release never reports success for a forced or unconfirmed teardown', async () => {
  const confirmed = createHarness();
  await confirmed.send({ id: 'i1', op: 'info' });
  await confirmed.send({ id: 'r1', op: 'release' });
  assert.deepEqual(confirmed.lines.at(-1), { id: 'r1', ok: true, phase: 'closed' });
  await confirmed.send({ id: 'f1', op: 'frame' });
  assert.equal(confirmed.lines.at(-1).code, 'virtual_screen_unavailable');
  await confirmed.sidecar.dispose();

  const unconfirmed = createHarness({ releaseReceipt: { forced: true, nativeRelease: 'unconfirmed' } });
  await unconfirmed.send({ id: 'i1', op: 'info' });
  await unconfirmed.send({ id: 'r1', op: 'release' });
  assert.equal(unconfirmed.lines.at(-1).ok, false);
  assert.equal(unconfirmed.lines.at(-1).code, 'virtual_screen_unavailable');
  await unconfirmed.send({ id: 'f1', op: 'frame' });
  assert.equal(unconfirmed.lines.at(-1).code, 'virtual_screen_unavailable', 'the manager forgot the session, so no capture is claimed');
  await unconfirmed.send({ id: 'i2', op: 'info' });
  assert.equal(unconfirmed.lines.at(-1).ok, true, 'a fresh info re-establishes the environment');
  assert.equal(unconfirmed.backend.calls.filter((entry) => entry.op === 'ensure').length, 2);
  await unconfirmed.sidecar.dispose();
});

test('close disposes the manager exactly once and refuses later requests', async () => {
  const h = createHarness();
  await h.send({ id: 'i1', op: 'info' });
  await h.send({ id: 'x1', op: 'close' });
  assert.deepEqual(h.lines.at(-1), { id: 'x1', ok: true, phase: 'closed' });
  await h.send({ id: 'i2', op: 'info' });
  assert.deepEqual(h.lines.at(-1), { id: 'i2', ok: false, code: 'virtual_screen_unavailable', message: 'sidecar is closed' });
  assert.equal(h.backend.calls.filter((entry) => entry.op === 'close').length, 1);
});

test('stdin EOF awaits backend cleanup before the sidecar resolves', async () => {
  const backend = createMockBackend({ closeDelayMs: 20 });
  const input = new PassThrough();
  const chunks = [];
  const running = runShowerSidecar({ ...IDENTITY, backend, stdin: input, stdout: { write: (chunk) => chunks.push(chunk) } });
  input.write('{"id":"i1","op":"info"}\n');
  await waitFor(() => chunks.join('').includes('"id":"i1"'), 'info reply');
  input.end();
  assert.equal(await running, 'eof');
  assert.equal(backend.state.closed, true);
  assert.equal(backend.calls.filter((entry) => entry.op === 'close').length, 1);
  assert.match(chunks.join(''), /"id":"i1","ok":true/);
});

test('oversized lines are refused before JSON.parse, terminated or not', async () => {
  const huge = '{"id":"big","op":"info","input":"' + 'x'.repeat(Math.round(1.05 * 1024 * 1024));
  for (const payload of [`${huge}"}\n`, `${huge}"}`]) {
    const backend = createMockBackend();
    // One big chunk so the newline-terminated case exercises the per-line cap before the
    // remainder cap, which is what a single oversized line on stdin looks like.
    const input = new PassThrough({ highWaterMark: 4 * 1024 * 1024 });
    const chunks = [];
    const running = runShowerSidecar({ ...IDENTITY, backend, stdin: input, stdout: { write: (chunk) => chunks.push(chunk) } });
    input.write('{"id":"i0","op":"info"}\n');
    await waitFor(() => chunks.join('').includes('"id":"i0"'), 'info reply before oversized line');
    input.write(payload);
    assert.equal(await running, 'error');
    assert.match(chunks.join(''), /request line exceeds/);
    assert.equal(chunks.join('').includes('"id":"big"'), false);
    assert.equal(backend.state.closed, true);
  }
});

test('deliverable imports no Harness/Center or Android module', async () => {
  const upstream = path.join(HERE, 'upstream');
  const entries = await readdir(upstream);
  assert.equal(entries.some((name) => name.includes('android')), false);
  const files = [path.join(HERE, 'loom-shower-sidecar.mjs'), ...entries.filter((name) => name.endsWith('.js')).map((name) => path.join(upstream, name))];
  const specifiers = [];
  for (const file of files) {
    const flat = (await readFile(file, 'utf8')).replace(/\s+/gu, ' ');
    for (const match of flat.matchAll(/\b(?:import|export)\b[^;']*?\bfrom\s*'([^']+)'/gu)) specifiers.push(match[1]);
  }
  assert.ok(specifiers.length > 0);
  assert.deepEqual(specifiers.filter((specifier) => !specifier.startsWith('node:') && !specifier.startsWith('.')), []);
  assert.deepEqual(specifiers.filter((specifier) => /android|shower-tools|cua-tools|pi-durable|pi-mcp|typebox/iu.test(specifier)), []);
  const excluded = await readFile(path.join(upstream, 'cua-tools.js'), 'utf8');
  assert.equal(/^\s*import\s/mu.test(excluded), false);
  assert.match(excluded, /EXCLUSION MARKER/u);
});
