// resources/shower/loom-shower-sidecar.mjs
// LOOM Wave3B Shower sidecar: one trusted owner per process; [tenantId, deviceId, botId] is
// trusted launch config (argv/env), never wire data. Upstream PiBot manager and Windows/Linux
// backends run underneath; contract/deadlines: UPSTREAM.md §5.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createShowerManager } from './upstream/shower-manager.js';
const OPS = ['prepare', 'info', 'frame', 'input', 'release', 'cancel', 'close'];
const FIELDS = new Map([['frame', ['maxWidth', 'maxHeight']], ['input', ['input']]]);
const CODES = new Map([
  ['SHOWER_UNAVAILABLE', 'virtual_screen_unavailable'], ['SHOWER_SESSION_NOT_FOUND', 'virtual_screen_unavailable'], ['SHOWER_BACKEND_FAILED', 'virtual_screen_unavailable'],
  ['SHOWER_BUSY', 'virtual_screen_busy'], ['RUNTIME_BUSY', 'virtual_screen_busy'], ['SHOWER_NOT_READY', 'virtual_screen_not_ready'],
  ['SHOWER_AUTH_REQUIRED', 'virtual_screen_not_ready'], ['SHOWER_PERMISSION_REQUIRED', 'virtual_screen_not_ready'], ['SHOWER_FRAME_TOO_LARGE', 'virtual_screen_frame_too_large'],
  ['SHOWER_UNSUPPORTED', 'virtual_screen_unsupported'], ['CANCELLED', 'cancelled'], ['INVALID_ARGUMENT', 'invalid_request'], ['SHOWER_SESSION_MISMATCH', 'invalid_request'],
]);
const MAX_LINE_CHARS = 1024 * 1024; const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const clip = (m, c) => (typeof m === 'string' && m !== '' ? m.slice(0, 500) : c);
const READY_MS = { linux: 15_000, windows: 20_000 }; const POLL_MS = 50;
function launchId(name, value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/u.test(value)) throw new TypeError(`${name} must match [A-Za-z0-9._-]{1,128}: trusted launch configuration`);
  return value;
}
export function createShowerSidecar(options = {}) {
  const { emit } = options;
  if (typeof emit !== 'function' || typeof options.dataRoot !== 'string' || options.dataRoot.trim() === '') throw new TypeError('createShowerSidecar requires emit(response) and a trusted dataRoot');
  const tenantId = launchId('tenantId', options.tenantId); const deviceId = launchId('deviceId', options.deviceId); const botId = launchId('botId', options.botId);
  // Owner namespace is the JSON tuple (never a concatenation); its full SHA-256 names the state dir.
  const ownerKey = JSON.stringify([tenantId, deviceId, botId]);
  const ownerRoot = path.join(path.resolve(options.dataRoot), `owner-${createHash('sha256').update(ownerKey).digest('hex')}`);
  const manager = createShowerManager({ dataRoot: ownerRoot, backend: options.backend });
  const actor = Object.freeze({ deviceId, botId, conversationId: ownerKey, scopeId: null, kind: 'primary' });
  let control = new AbortController();
  let sessionId = null; let phase = 'idle'; let closed = false; let closing = null;
  const reply = (id, body) => emit({ id: id ?? null, ...body });
  const failure = (id, code, message) => reply(id, { ok: false, code, message: clip(message, code), ...(sessionId === null ? {} : { phase }) });
  const track = (s) => { phase = s.phase; if (typeof s.sessionId === 'string' && s.sessionId) sessionId = s.sessionId; return s; };
  const dead = (s) => s.phase === 'unavailable' || s.phase === 'error' || s.phase === 'closed';
  // dispose closes synchronously so no request is accepted while closing, and aborts prepare.
  const dispose = () => (closing ??= (closed = true, control.abort(), manager.close().then(() => true, () => false)
    .finally(() => { sessionId = null; phase = 'closed'; })));
  // info never replays ensure: it polls manager.status under the operation's own signal.
  async function untilReady(id, first, signal) {
    let s = track(first); const deadline = Date.now() + (options.readyDeadlineMs ?? READY_MS[s.platform] ?? READY_MS.linux);
    while (s.phase !== 'ready') {
      if (dead(s)) return failure(id, 'virtual_screen_unavailable', s.error?.message);
      if (Date.now() > deadline) return failure(id, 'virtual_screen_busy', `virtual screen stayed ${s.phase} past its ready deadline`);
      await delay(POLL_MS, undefined, { signal }); s = track(await manager.status(actor, { source: 'agent', signal }));
    }
    return reply(id, { ok: true, phase, device: { deviceId, platform: s.platform, bounds: { x: 0, y: 0, width: s.width, height: s.height } } });
  }
  const ops = {
    async prepare(id) {
      const signal = control.signal; await manager.prepare({ signal });
      const s = track(await manager.status(actor, { source: 'agent', signal }));
      return dead(s) ? failure(id, 'virtual_screen_unavailable', s.error?.message) : reply(id, { ok: true, phase: s.phase });
    },
    async info(id) {
      const signal = control.signal; return untilReady(id, await manager.ensure(actor, {}, { source: 'agent', signal }), signal);
    },
    async frame(id, request) {
      if (sessionId === null) return failure(id, 'virtual_screen_unavailable', 'no session yet; send info after prepare');
      if (phase !== 'ready') return failure(id, 'virtual_screen_busy', `virtual screen is ${phase}`);
      return reply(id, { ok: true, phase, frame: await manager.frame(actor, sessionId, { maxWidth: request.maxWidth, maxHeight: request.maxHeight }, { source: 'agent', signal: control.signal }) });
    },
    async input(id, request) {
      if (sessionId === null) return failure(id, 'virtual_screen_unavailable', 'no session yet; send info after prepare');
      if (phase !== 'ready') return failure(id, 'virtual_screen_busy', `virtual screen is ${phase}`);
      await manager.input(actor, sessionId, request.input, { source: 'agent', signal: control.signal });
      return reply(id, { ok: true, phase });
    },
    async release(id) {
      if (sessionId === null) return failure(id, 'virtual_screen_unavailable', 'no session yet; send info after prepare');
      const r = await manager.release(actor, sessionId, { source: 'agent' });
      sessionId = null; phase = 'closed';
      if (r?.forced === true || r?.nativeRelease === 'unconfirmed' || (r?.released === false && r?.phase !== 'closed')) return failure(id, 'virtual_screen_unavailable', `release not confirmed (phase ${r?.phase ?? 'unknown'})`);
      return reply(id, { ok: true, phase });
    },
    // Immediate: aborting the shared signal stops prepare/ensure/polling; manager.cancel()
    // also drops queued and in-flight session work. Nothing is replayed.
    cancel(id) {
      control.abort();
      control = new AbortController();
      if (sessionId !== null) manager.cancel(actor, sessionId);
      return reply(id, { ok: true, phase });
    },
    async close(id) {
      if (!await dispose()) return failure(id, 'virtual_screen_error', 'cleanup did not complete');
      return reply(id, { ok: true, phase: 'closed' });
    },
  };
  async function handle(request) {
    if (!isPlainObject(request)) return failure(null, 'invalid_request', 'request must be a JSON object');
    const { op } = request; const id = typeof request.id === 'string' || Number.isSafeInteger(request.id) ? request.id : null;
    if (!OPS.includes(op)) return failure(id, 'invalid_request', `op must be one of ${OPS.join(', ')}`);
    const extra = Object.keys(request).find((key) => key !== 'id' && key !== 'op' && !(FIELDS.get(op) ?? []).includes(key));
    if (extra !== undefined) return failure(id, 'invalid_request', `${op} does not accept field: ${extra}`);
    if (closed && op !== 'close') return failure(id, 'virtual_screen_unavailable', 'sidecar is closed');
    try {
      return await ops[op](id, request);
    } catch (error) {
      return failure(id, CODES.get(error?.code) ?? (error?.name === 'AbortError' ? 'cancelled' : 'virtual_screen_error'), error?.message);
    }
  }
  return { handle, dispose, ownerKey, get closed() { return closed; }, get phase() { return phase; } };
}
export async function runShowerSidecar(options = {}) {
  const input = options.stdin ?? process.stdin; const output = options.stdout ?? process.stdout;
  const emit = (line) => { try { output.write(`${JSON.stringify(line)}\n`); } catch { /* parent gone */ } };
  const sidecar = createShowerSidecar({ ...options, emit });
  let settle; const finished = new Promise((resolve) => { settle = resolve; }); let stopped = false;
  function onSignal() { stop('signal'); }
  const stop = (reason) => {
    if (stopped) return finished;
    stopped = true;
    process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal);
    void sidecar.dispose().then(() => { input.destroy?.(); settle(reason); });
    return finished;
  };
  const tooLong = () => { emit({ id: null, ok: false, code: 'invalid_request', message: `request line exceeds ${MAX_LINE_CHARS} characters` }); stop('error'); };
  const onLine = (line) => {
    let request;
    try { request = JSON.parse(line); } catch { return emit({ id: null, ok: false, code: 'invalid_request', message: 'request line is not valid JSON' }); }
    void sidecar.handle(request).then(() => { if (sidecar.closed) stop('close'); }, () => {});
  };
  let buffered = ''; input.setEncoding?.('utf8');
  input.on('data', (chunk) => {
    buffered += chunk;
    for (let end = buffered.indexOf('\n'); end !== -1; end = buffered.indexOf('\n')) {
      const line = buffered.slice(0, end).replace(/\r$/u, '');
      buffered = buffered.slice(end + 1);
      if (line.length > MAX_LINE_CHARS) return tooLong();
      if (line.trim() !== '') onLine(line);
    }
    if (buffered.length > MAX_LINE_CHARS) return tooLong();
  });
  input.on('end', () => { if (buffered.trim() !== '') onLine(buffered); stop('eof'); }); input.on('error', () => stop('error'));
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  return finished;
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [dataRoot, tenantId, deviceId, botId] = process.argv.slice(2);
  runShowerSidecar({ dataRoot, tenantId, deviceId, botId }).then((reason) => { if (reason === 'error') process.exitCode = 1; }, (error) => {
    process.stderr.write(`loom-shower-sidecar: ${error?.message ?? String(error)}\n`); process.exitCode = 1; });
}
