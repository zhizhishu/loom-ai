/** Loom mobile transport contract tests.
 *
 * Node only: `node --test apps/mobile/tests/loom-client-contract.test.mjs`.
 * No dependency is installed and no external host is contacted. Every network case
 * runs against an owned `127.0.0.1` server bound to an ephemeral port, which is the
 * only place this suite ever speaks plaintext.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';

import { normalizeApiBase, displaySavedServer, displayApiHost, apiBaseWarning, isLoopbackOrigin } from '../src/loom/endpoint.mjs';
import { createSavedServersStore, SAVED_SERVERS_KEY, MAX_SAVED_SERVERS } from '../src/loom/saved-servers.mjs';
import { createDeviceStore, DEVICE_STORE_KEY, validDeviceId, normalizeDeviceLabel } from '../src/loom/device-store.mjs';
import { parseLoginTicketUrl } from '../src/loom/login-ticket.mjs';
import { InvalidationDecoder, readCursor, SseLimitExceeded, MAX_FRAME_BYTES } from '../src/loom/sse.mjs';
import {
  LoomMobileClient, LoomProtocolError, LoomHttpError, LoomRequestError, LoomSessionRequired,
  LoomCommandUnconfirmed, newCommandId, sendMessageParams, approvalParams, HOST_WEB_PROTOCOL_VERSION,
} from '../src/loom/client.mjs';

const TOKEN = 'a'.repeat(64);
const EDITOR = { clientId: 'b'.repeat(64), proof: 'c'.repeat(64) };
const DEVICE = 'd'.repeat(64);
const ROTATED = 'f'.repeat(64);
const TICKET = 'e'.repeat(64);

function session(overrides = {}) {
  return {
    protocolVersion: HOST_WEB_PROTOCOL_VERSION,
    token: TOKEN,
    clientId: EDITOR.clientId,
    editorProof: EDITOR.proof,
    ownerId: 'owner-1',
    ...overrides,
  };
}

const quickThread = {
  id: 't1', title: 'Quick chat', activationState: 'active', projectBindingKind: 'quick_chat',
  projectPath: '', defaultLead: null, marker: 'none', lastActivityAt: '2026-01-02T00:00:00Z',
  lastActivityGlobalSequence: 7, latestCompletionGlobalSequence: 0, version: 1,
};
const projectThread = { ...quickThread, id: 't2', title: 'App', projectBindingKind: 'directory', projectPath: '/srv/app' };
const NAVIGATION_SNAPSHOT = {
  schemaVersion: 3, throughGlobalSequence: 7,
  quickChat: { totalCount: 1, recentThreads: [quickThread] },
  projects: [{ projectKey: 'directory:/srv/app', name: 'App', projectPath: '/srv/app',
    lastActivityAt: projectThread.lastActivityAt, lastActivityGlobalSequence: 7, totalCount: 1, recentThreads: [projectThread] }],
};
const NAVIGATION_ROWS = {
  throughGlobalSequence: 7, groupKeys: ['quick-chat', 'directory:/srv/app'], threads: [quickThread, projectThread],
};

/** An owned loopback server; `requests` keeps every body so a test can assert what was sent. */
async function loopback(handler) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const record = { method: request.method, url: request.url, headers: request.headers, raw, body: raw ? JSON.parse(raw) : null, socket: request.socket };
      requests.push(record);
      Promise.resolve(handler(record, response, requests)).catch(error => {
        if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'test_handler_failed', message: String(error) } }));
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: async () => { server.closeAllConnections?.(); server.close(); await once(server, 'close'); },
  };
}

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

// ---- endpoint ---------------------------------------------------------

test('normalizeApiBase canonicalizes an https origin and refuses a rewrite', () => {
  assert.deepEqual(normalizeApiBase('HTTPS://Host.Example:8443/'), { ok: true, url: 'https://host.example:8443' });
  assert.deepEqual(normalizeApiBase('  host.example '), { ok: true, url: 'https://host.example' });
});

test('normalizeApiBase admits plaintext for loopback only', () => {
  assert.deepEqual(normalizeApiBase('http://127.0.0.1:8080'), { ok: true, url: 'http://127.0.0.1:8080' });
  assert.deepEqual(normalizeApiBase('http://localhost:1'), { ok: true, url: 'http://localhost:1' });
  assert.deepEqual(normalizeApiBase('http://[::1]:2'), { ok: true, url: 'http://[::1]:2' });
  for (const rejected of ['http://example.com', 'http://192.168.1.10:8080', 'http://10.0.0.5']) {
    const result = normalizeApiBase(rejected);
    assert.equal(result.ok, false, rejected);
    assert.match(result.error, /https/);
  }
  assert.equal(isLoopbackOrigin('http://127.0.0.5:9'), true);
  assert.equal(isLoopbackOrigin('http://10.1.1.1'), false);
});

test('normalizeApiBase refuses credentials, paths, queries and junk', () => {
  for (const rejected of ['https://user:pass@host.example', 'https://host.example/api', 'https://host.example/?x=1', 'https://host.example/#f', 'ftp://host.example', 'not a url', '', '   ']) {
    assert.equal(normalizeApiBase(rejected).ok, false, rejected);
  }
  assert.equal(normalizeApiBase(null).ok, false);
  assert.equal(normalizeApiBase(`https://${'a'.repeat(3000)}`).ok, false);
});

test('display helpers never decorate a plaintext server as https', () => {
  assert.equal(displaySavedServer('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(displaySavedServer('https://host.example:8443'), 'host.example:8443');
  assert.equal(displayApiHost('https://host.example:8443'), 'host.example:8443');
  assert.equal(displaySavedServer('nonsense'), 'nonsense');
  assert.equal(apiBaseWarning('https://host.example'), null);
  assert.match(apiBaseWarning('http://127.0.0.1:1'), /local testing/);
  assert.match(apiBaseWarning('http://example.com'), /https/);
  assert.equal(apiBaseWarning('nonsense'), null);
});

// ---- saved servers ----------------------------------------------------

/** The expo-secure-store async trio, backed by one in-memory value per key. */
function fakeSecureStore(seed) {
  const values = new Map();
  if (seed !== undefined) values.set(SAVED_SERVERS_KEY, seed);
  return {
    values,
    failReads: false,
    failWrites: false,
    async getItemAsync(key) { if (this.failReads) throw new Error('keychain locked'); return values.has(key) ? values.get(key) : null; },
    async setItemAsync(key, value) { if (this.failWrites) throw new Error('keychain locked'); values.set(key, value); },
    async deleteItemAsync(key) { if (this.failWrites) throw new Error('keychain locked'); values.delete(key); },
  };
}

test('saved servers: record keeps most recent first, de-duplicates and caps', async () => {
  const store = createSavedServersStore(fakeSecureStore());
  assert.deepEqual(await store.load(), []);
  for (let index = 0; index < MAX_SAVED_SERVERS + 2; index += 1) {
    assert.equal(await store.record(`https://host${index}.example`, { label: `Host ${index}` }), true);
  }
  const listed = store.list();
  assert.equal(listed.length, MAX_SAVED_SERVERS);
  assert.equal(listed[0].apiBase, `https://host${MAX_SAVED_SERVERS + 1}.example`);
  assert.ok(!listed.some(entry => entry.apiBase === 'https://host0.example'));
  // Re-recording an existing server moves it to the top without duplicating it.
  await store.record('https://host4.example');
  assert.equal(store.list().filter(entry => entry.apiBase === 'https://host4.example').length, 1);
  assert.equal(store.list()[0].apiBase, 'https://host4.example');
  assert.equal(await store.remove('https://host4.example'), true);
  assert.ok(!store.list().some(entry => entry.apiBase === 'https://host4.example'));
});

test('saved servers: only origins and labels are ever written', async () => {
  const secure = fakeSecureStore();
  const store = createSavedServersStore(secure);
  await store.record('https://host.example', { label: 'Home' });
  const raw = secure.values.get(SAVED_SERVERS_KEY);
  assert.equal(typeof raw, 'string');
  assert.deepEqual(JSON.parse(raw), { version: 1, servers: [{ apiBase: 'https://host.example', label: 'Home' }] });
  assert.doesNotMatch(raw, /token|bearer|authorization|proof|password/i);
  assert.doesNotMatch(raw, /[a-f0-9]{64}/);
});

test('saved servers: damaged storage is dropped, an unreadable one is not empty', async () => {
  const corrupt = createSavedServersStore(fakeSecureStore('{not json'));
  assert.deepEqual(await corrupt.load(), []);
  assert.equal(await corrupt.record('https://host.example'), true);

  // An entry that no longer normalizes is damaged, never silently repaired.
  const mixed = createSavedServersStore(fakeSecureStore(JSON.stringify({ version: 1, servers: [
    { apiBase: 'https://good.example', label: null },
    { apiBase: 'http://public.example', label: null },
    { apiBase: 'https://good.example:8443/', label: null },
    { apiBase: 42 },
  ] })));
  assert.deepEqual((await mixed.load()).map(entry => entry.apiBase), ['https://good.example']);

  // A read failure must not let a write erase what could not be read.
  const secure = fakeSecureStore(JSON.stringify({ version: 1, servers: [{ apiBase: 'https://kept.example', label: null }] }));
  secure.failReads = true;
  const unreadable = createSavedServersStore(secure);
  assert.equal(await unreadable.record('https://new.example'), false);
  assert.deepEqual(unreadable.list(), []);
  secure.failReads = false;
  assert.deepEqual((await unreadable.load()).map(entry => entry.apiBase), ['https://kept.example']);
});

test('saved servers: a failed write changes nothing, and nothing secret is accepted', async () => {
  const secure = fakeSecureStore();
  const store = createSavedServersStore(secure);
  await store.load();
  secure.failWrites = true;
  assert.equal(await store.record('https://host.example'), false);
  assert.deepEqual(store.list(), []);
  // Plaintext to a public host is not a storable origin.
  secure.failWrites = false;
  assert.equal(await store.record('http://public.example'), false);
  assert.equal(await store.remove('not a url'), false);
  assert.throws(() => createSavedServersStore({}), /SecureStore/);
});

// ---- device store -----------------------------------------------------

/** A SecureStore double whose single key can be seeded with any raw string. */
function deviceStoreFixture(seed) {
  const secure = fakeSecureStore();
  if (seed !== undefined) secure.values.set(DEVICE_STORE_KEY, typeof seed === 'string' ? seed : JSON.stringify(seed));
  return { secure, store: createDeviceStore(secure) };
}

function storedDevice(origin, deviceId, label = 'Phone') {
  return { version: 1, origin, deviceId, label };
}

test('device store: only an origin-bound 64-hex id and a bounded label are written', async () => {
  const { secure, store } = deviceStoreFixture();
  assert.equal(validDeviceId(DEVICE), true);
  assert.equal(validDeviceId(DEVICE.toUpperCase()), false);
  assert.equal(validDeviceId('short'), false);
  assert.equal(normalizeDeviceLabel('   '), null);
  assert.equal(normalizeDeviceLabel(null), null);
  assert.equal(normalizeDeviceLabel(`  ${'x'.repeat(200)}  `).length, 60);

  assert.equal(await store.write('https://host.example', DEVICE, '  Pixel 9  '), true);
  const raw = secure.values.get(DEVICE_STORE_KEY);
  assert.deepEqual(JSON.parse(raw), { version: 1, origin: 'https://host.example', deviceId: DEVICE, label: 'Pixel 9' });
  // Exactly one 64-hex run — the device id — and nothing that could authenticate.
  assert.deepEqual(raw.match(/[a-f0-9]{64}/g), [DEVICE]);
  assert.doesNotMatch(raw, /token|bearer|authorization|proof|owner|ticket|session/i);

  // An id that is not 64 lowercase hex, and an origin that is not canonical, never land.
  assert.equal(await store.write('https://host.example', DEVICE.toUpperCase(), 'x'), false);
  assert.equal(await store.write('https://host.example', 'short', 'x'), false);
  assert.equal(await store.write('https://host.example/', DEVICE, 'x'), false);
  assert.equal(await store.write('http://public.example', DEVICE, 'x'), false);
  assert.equal(JSON.parse(secure.values.get(DEVICE_STORE_KEY)).deviceId, DEVICE);

  // An over-long name is truncated to the Host's bound, never refused.
  assert.equal(await store.write('https://host.example', ROTATED, 'y'.repeat(200)), true);
  assert.equal(JSON.parse(secure.values.get(DEVICE_STORE_KEY)).label.length, 60);
});

test('device store: another server’s row and a damaged row are never presented', async () => {
  const good = deviceStoreFixture(storedDevice('https://host.example', DEVICE, 'Pixel 9'));
  assert.deepEqual(await good.store.read('https://host.example'), storedDevice('https://host.example', DEVICE, 'Pixel 9'));
  // A pairing belongs to exactly one origin.
  assert.equal(await good.store.read('https://other.example'), null);
  // A non-canonical address is not a storage identity at all.
  assert.equal(await good.store.read('https://host.example/'), null);

  for (const damaged of [
    '{not json',
    '',
    JSON.stringify({ version: 2, origin: 'https://host.example', deviceId: DEVICE, label: 'x' }),
    JSON.stringify({ version: 1, origin: 'https://host.example', deviceId: 'short' }),
    JSON.stringify({ version: 1, origin: 'https://host.example', deviceId: DEVICE.toUpperCase() }),
    JSON.stringify([storedDevice('https://host.example', DEVICE)]),
  ]) {
    const broken = deviceStoreFixture(damaged);
    assert.equal(await broken.store.read('https://host.example'), null, damaged);
  }

  // Nothing stored is a first sign-in, not a failure.
  assert.equal(await deviceStoreFixture().store.read('https://host.example'), null);
});

test('device store: a failed access is reported, and clear removes only the named row', async () => {
  const { secure, store } = deviceStoreFixture(storedDevice('https://host.example', DEVICE));
  // A revocation for another device id never clears this pairing.
  assert.equal(await store.clear('https://host.example', ROTATED), false);
  assert.ok(secure.values.has(DEVICE_STORE_KEY));
  // Nor does a revocation from another server.
  assert.equal(await store.clear('https://other.example', DEVICE), true);
  assert.ok(secure.values.has(DEVICE_STORE_KEY), 'another server cannot clear this row');
  // The matching id clears it; clearing again is already the end state.
  assert.equal(await store.clear('https://host.example', DEVICE), true);
  assert.equal(secure.values.has(DEVICE_STORE_KEY), false);
  assert.equal(await store.clear('https://host.example', DEVICE), true);

  const failing = deviceStoreFixture(storedDevice('https://host.example', DEVICE));
  // An unreadable keychain is reported, never silently treated as "no pairing".
  failing.secure.failReads = true;
  await assert.rejects(() => failing.store.read('https://host.example'), /keychain/);
  assert.equal(await failing.store.clear('https://host.example', DEVICE), false);
  failing.secure.failReads = false;
  failing.secure.failWrites = true;
  assert.equal(await failing.store.write('https://host.example', ROTATED, 'Phone'), false);
  assert.equal(await failing.store.clear('https://host.example', DEVICE), false);
  assert.ok(failing.secure.values.has(DEVICE_STORE_KEY), 'a failed access never erases what could not be written');

  assert.throws(() => createDeviceStore({}), /SecureStore/);
  assert.throws(() => createDeviceStore(null), /SecureStore/);
});

// ---- login ticket -----------------------------------------------------

test('login ticket: a bound fragment ticket is read, and nothing else is', () => {
  assert.deepEqual(parseLoginTicketUrl(`https://host.example/login#login-ticket=${TICKET}`, 'https://host.example'), { ok: true, ticket: TICKET });
  assert.deepEqual(parseLoginTicketUrl(`https://host.example/#login-ticket=${TICKET}`, 'https://host.example/'), { ok: true, ticket: TICKET });

  const cases = [
    [`https://other.example/#login-ticket=${TICKET}`, 'https://host.example', /different server/],
    [`https://host.example/?login-ticket=${TICKET}`, 'https://host.example', /malformed/],
    [`https://host.example/#login-ticket=${TICKET}&login-ticket=${TICKET}`, 'https://host.example', /invalid or has expired/],
    [`https://host.example/#login-ticket=${TICKET.toUpperCase()}`, 'https://host.example', /invalid or has expired/],
    [`https://host.example/#login-ticket=abc`, 'https://host.example', /invalid or has expired/],
    ['https://host.example/#nothing', 'https://host.example', /no login ticket/],
    ['not a url', 'https://host.example', /not a URL/],
    [`https://host.example/#login-ticket=${TICKET}`, 'http://public.example', /server this link belongs to/],
  ];
  for (const [url, origin, pattern] of cases) {
    const result = parseLoginTicketUrl(url, origin);
    assert.equal(result.ok, false, url);
    assert.match(result.error, pattern);
    // The one-time credential must never ride an error back to a log or a screen.
    assert.ok(!result.error.includes(TICKET));
    assert.equal(result.ticket, undefined);
  }
});

// ---- SSE --------------------------------------------------------------

test('sse cursor: current epoch:seq, legacy seq, and no bare zero', () => {
  assert.deepEqual(readCursor('7:12'), { raw: '7:12', epoch: '7', seq: 12 });
  assert.deepEqual(readCursor('12'), { raw: '12', epoch: null, seq: 12 });
  assert.equal(readCursor('0'), null);
  assert.equal(readCursor('abc'), null);
  assert.equal(readCursor('7:'), null);
  assert.equal(readCursor(undefined), null);
});

test('sse decoder: same epoch never rewinds, a new epoch replaces the cursor', () => {
  const decoder = new InvalidationDecoder();
  decoder.push('id: 7:10\nevent: invalidate\ndata: {}\n\n');
  assert.equal(decoder.cursor(), '7:10');
  decoder.push('id: 7:4\nevent: invalidate\ndata: {}\n\n');
  assert.equal(decoder.cursor(), '7:10');
  decoder.push('id: 7:11\nevent: invalidate\ndata: {}\n\n');
  assert.equal(decoder.cursor(), '7:11');
  assert.equal(decoder.takeRotation(), false);
  // A different epoch is a different numbering space, not a smaller sequence.
  decoder.push('id: 8:1\nevent: invalidate\ndata: {}\n\n');
  assert.equal(decoder.cursor(), '8:1');
  assert.equal(decoder.takeRotation(), true);
  assert.equal(decoder.takeRotation(), false);
});

test('sse decoder: a resync hands over a snapshot and moves no cursor', () => {
  const decoder = new InvalidationDecoder();
  decoder.push('id: 7:10\nevent: invalidate\ndata: {}\n\n');
  decoder.takeChanges();
  assert.equal(decoder.push('id: 7:99\nevent: resync\ndata: {}\n\n'), true);
  assert.equal(decoder.cursor(), '7:10');
  assert.deepEqual(decoder.takeChanges(), [{ resync: true }]);
});

test('sse decoder: payload flags survive, damaged message entries are dropped, CRLF works', () => {
  const decoder = new InvalidationDecoder();
  const payload = {
    referencesChanged: true,
    notificationsChanged: false,
    messages: [
      { threadId: 't1', indexChanged: true, throughGlobalSequence: 4 },
      { threadId: 't2', indexChanged: 'yes', throughGlobalSequence: 5 },
      { threadId: 3, indexChanged: true, throughGlobalSequence: 6 },
    ],
  };
  decoder.push(`event: invalidate\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`);
  assert.deepEqual(decoder.takeChanges(), [{ messages: [{ threadId: 't1', indexChanged: true, throughGlobalSequence: 4 }], referencesChanged: true }]);
});

test('sse decoder: one frame past 64 KiB is refused instead of buffered', () => {
  const decoder = new InvalidationDecoder();
  assert.equal(MAX_FRAME_BYTES, 64 * 1024);
  assert.throws(() => decoder.push('x'.repeat(MAX_FRAME_BYTES + 1)), SseLimitExceeded);
});

test('sse decoder: a multi-line data payload is joined, and the last id wins', () => {
  const decoder = new InvalidationDecoder();
  decoder.push('id: 7:2\nevent: invalidate\ndata: {"referencesChanged":\ndata: true}\n\n');
  assert.deepEqual(decoder.takeChanges(), [{ messages: [], referencesChanged: true }]);
  assert.equal(decoder.cursor(), '7:2');
  // The Host writes one id line, but the grammar lets a later one replace it.
  decoder.push('id: 7:9\nid: 7:10\nevent: invalidate\ndata: {}\n\n');
  assert.equal(decoder.cursor(), '7:10');
});

test('sse decoder: an unreadable invalidate is ignored, not fatal', () => {
  const decoder = new InvalidationDecoder();
  assert.doesNotThrow(() => decoder.push('id: 7:3\nevent: invalidate\ndata: {not json\n\n'));
  // The payload is dropped, but the client is told to refetch rather than shown stale data.
  assert.deepEqual(decoder.takeChanges(), [{ resync: true }]);
  // The frame still moved the cursor, so the stream keeps making progress.
  assert.equal(decoder.cursor(), '7:3');
  // And the next well-formed frame is read normally.
  decoder.push('id: 7:4\nevent: invalidate\ndata: {"tasksChanged":true}\n\n');
  assert.deepEqual(decoder.takeChanges(), [{ messages: [], tasksChanged: true }]);
  assert.equal(decoder.cursor(), '7:4');
});

// ---- client: payload contracts ---------------------------------------

test('send payload carries a ComposerDocument v2, never a bare string', () => {
  const commandId = newCommandId();
  const payload = sendMessageParams({ commandId, threadId: 't1', content: 'hello' });
  assert.deepEqual(payload, {
    commandId,
    threadId: 't1',
    // crates/loom-core SendThreadMessageParams.content is a ComposerDocument.
    content: { version: 2, segments: [{ kind: 'text', text: 'hello' }] },
    sourceAttachments: [],
    quotes: [],
    replyToThreadMessageId: null,
    execution: { taskId: null, purpose: 'hello', completionRole: 'required' },
    deliveryMode: 'start',
    steerTargets: [],
  });
  assert.equal(typeof payload.content, 'object');
  assert.equal(payload.content.version, 2);
  // The Host's SendThreadMessageParams denies unknown fields, so this key is not just
  // ignored: it must never be produced.
  assert.equal('recipientAgentId' in payload, false);

  // An attachment-only message keeps the desktop's purpose literal.
  const attachmentOnly = sendMessageParams({ commandId, threadId: 't1', content: '', sourceAttachments: [{ id: 's1' }] });
  assert.deepEqual(attachmentOnly.content, { version: 2, segments: [] });
  assert.equal(attachmentOnly.execution.purpose, 'Thread attachment-only message');

  // A supplied execution block is never rewritten.
  const supplied = { taskId: 'task-1', purpose: 'custom', completionRole: 'required' };
  assert.deepEqual(sendMessageParams({ commandId, threadId: 't1', content: 'x', execution: supplied }).execution, supplied);
});

test('an existing v2 document is validated and passed through with its atoms', () => {
  const commandId = newCommandId();
  const document = {
    version: 2,
    segments: [
      { kind: 'atom', atom: { type: 'member', agentId: 'agent-1' } },
      { kind: 'text', text: 'please review' },
    ],
  };
  const payload = sendMessageParams({ commandId, threadId: 't1', content: document });
  // Returned as given: the document is the caller's, not a rebuilt copy.
  assert.deepEqual(payload.content, document);
  assert.equal(payload.content.segments[0].atom.agentId, 'agent-1');
  // Purpose derives from the document's own text projection, atoms excluded.
  assert.equal(payload.execution.purpose, 'please review');
  // Multi-segment text joins with a newline for the purpose.
  const multi = sendMessageParams({ commandId, threadId: 't1', content: { version: 2, segments: [{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }] } });
  assert.equal(multi.execution.purpose, 'a\nb');
  assert.deepEqual(multi.content, { version: 2, segments: [{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }] });
});

test('send payload refuses what the Host would refuse, before the wire', () => {
  const commandId = newCommandId();
  assert.throws(() => sendMessageParams({ threadId: 't1', content: 'x' }), LoomProtocolError);
  assert.throws(() => sendMessageParams({ commandId: 'not-a-uuid', threadId: 't1', content: 'x' }), LoomProtocolError);
  assert.throws(() => sendMessageParams({ commandId, threadId: '', content: 'x' }), LoomProtocolError);
  assert.throws(() => sendMessageParams({ commandId, threadId: 't1', content: '   ' }), /Enter a message/);
  assert.throws(() => sendMessageParams({ commandId, threadId: 't1', content: 'x', sourceAttachments: 'no' }), LoomProtocolError);
  assert.throws(() => sendMessageParams({ commandId, threadId: 't1', content: 'x', execution: { taskId: null, purpose: '', completionRole: 'required' } }), LoomProtocolError);
  // A recipient is a document atom; the field itself is denied by the Host.
  assert.throws(() => sendMessageParams({ commandId, threadId: 't1', content: 'x', recipientAgentId: 'agent-1' }), /cannot name a recipient/);
  // Documents that could not deserialize as ComposerDocument are refused here instead.
  for (const content of [
    42,
    null,
    [],
    { version: 1, segments: [] },
    { version: 2 },
    { version: 2, segments: 'no' },
    { version: 2, segments: [{ kind: 'markdown', text: 'x' }] },
    { version: 2, segments: [{ kind: 'text' }] },
    { version: 2, segments: [{ kind: 'atom', atom: {} }] },
  ]) {
    assert.throws(() => sendMessageParams({ commandId, threadId: 't1', content }), LoomProtocolError, JSON.stringify(content));
  }
});

test('approval payload matches roomPermissionParams', () => {
  const commandId = newCommandId();
  assert.deepEqual(approvalParams({ commandId, threadId: 't1', approvalId: 'a1', expectedVersion: 3, optionId: 'allow' }), {
    commandId, threadId: 't1', approvalId: 'a1', expectedVersion: 3, optionId: 'allow', reason: 'The owner chose option allow.',
  });
  assert.equal(approvalParams({ commandId, threadId: 't1', approvalId: 'a1', expectedVersion: 3, optionId: 'allow', reason: 'ok' }).reason, 'ok');
  assert.throws(() => approvalParams({ commandId, threadId: 't1', approvalId: 'a1', optionId: 'allow' }), LoomProtocolError);
  assert.throws(() => approvalParams({ commandId, threadId: 't1', approvalId: 'a1', expectedVersion: 0, optionId: 'allow' }), LoomProtocolError);
});

test('a canonical loomcamp_ Thread ID is carried verbatim by sends and approvals', () => {
  // The rename hard-cut replaced the old camp prefix with `loomcamp_` and kept the
  // canonical 26-character suffix. The phone is a transport for that id: it neither
  // re-decodes the suffix nor rewrites the prefix, so the Host's own parser stays the
  // single authority for Thread ID validity.
  const threadId = 'loomcamp_01h47kvsy5fk1shh6w1g60eec0';
  const commandId = newCommandId();
  assert.equal(threadId.length, 35);
  assert.equal(sendMessageParams({ commandId, threadId, content: 'hi' }).threadId, threadId);
  assert.equal(approvalParams({ commandId, threadId, approvalId: 'a1', expectedVersion: 1, optionId: 'allow' }).threadId, threadId);
});

// ---- client: session and transport -----------------------------------
test('the constructor binds one exact origin and refuses a rewritten one', () => {
  assert.throws(() => new LoomMobileClient('http://public.example'), /https/);
  assert.throws(() => new LoomMobileClient('https://host.example/'), /no trailing slash/);
  assert.throws(() => new LoomMobileClient('https://host.example/api'), LoomProtocolError);
  assert.equal(new LoomMobileClient('https://host.example').connectionState, 'connecting');
});

test('login sends the v6 envelope once and every later call carries the Session', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    return json(response, 200, { result: NAVIGATION_SNAPSHOT });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    const summary = await client.login(TOKEN);
    assert.deepEqual(summary, { ownerId: 'owner-1', expiresAt: null });
    assert.equal(client.connectionState, 'live');
    assert.deepEqual(server.requests[0].body, { protocolVersion: HOST_WEB_PROTOCOL_VERSION, administratorToken: TOKEN });
    assert.equal(server.requests[0].headers.authorization, undefined, 'login must not pre-send a Bearer');

    const snapshot = await client.listThreads({ groupLimits: { 'quick-chat': 12 } });
    assert.deepEqual(snapshot, NAVIGATION_SNAPSHOT);
    const read = server.requests[1];
    assert.equal(read.url, '/api/v1/request');
    assert.equal(read.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(read.headers.accept, 'application/json');
    assert.deepEqual(read.body, { operation: 'navigation.snapshot', params: { groupLimits: { 'quick-chat': 12 } } });
  } finally { await server.close(); }
});

test('listThreads reads navigation.snapshot v3 raw, getThreadsByIds reads navigation.threads', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    if (request.body.operation === 'navigation.snapshot') return json(response, 200, { result: NAVIGATION_SNAPSHOT });
    if (request.body.operation === 'navigation.threads') return json(response, 200, { result: NAVIGATION_ROWS });
    return json(response, 200, { result: null });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);

    // No params is an empty snapshot request, not a bare thread list.
    const snapshot = await client.listThreads();
    assert.deepEqual(server.requests[1].body, { operation: 'navigation.snapshot', params: {} });
    // The grouped v3 document comes back unreshaped: grouping, counts and sequence.
    assert.deepEqual(snapshot, NAVIGATION_SNAPSHOT);
    assert.deepEqual(Object.keys(snapshot), ['schemaVersion', 'throughGlobalSequence', 'quickChat', 'projects']);
    assert.equal(snapshot.schemaVersion, 3);
    assert.deepEqual(snapshot.quickChat.recentThreads.map(thread => thread.id), ['t1']);
    assert.deepEqual(snapshot.projects.map(group => group.projectKey), ['directory:/srv/app']);

    const rows = await client.getThreadsByIds(['t1', 't2']);
    assert.deepEqual(rows, NAVIGATION_ROWS);
    assert.deepEqual(server.requests[2].body, { operation: 'navigation.threads', params: { threadIds: ['t1', 't2'] } });

    // Ids travel verbatim: nothing is de-duplicated, reordered or trimmed.
    await client.getThreadsByIds(['t2', 't1', 't2']);
    assert.deepEqual(server.requests[3].body, { operation: 'navigation.threads', params: { threadIds: ['t2', 't1', 't2'] } });

    const sent = server.requests.length;
    for (const invalid of ['t1', null, undefined, ['t1', 3], ['t1', '  '], ['t1', '']]) {
      await assert.rejects(() => client.getThreadsByIds(invalid), LoomProtocolError);
    }
    assert.equal(server.requests.length, sent, 'an invalid id list never reaches the wire');
  } finally { await server.close(); }
});

test('login refuses a mismatched protocol version and a redirect', async () => {
  const incompatible = await loopback((request, response) => json(response, 200, session({ protocolVersion: 4 })));
  try {
    await assert.rejects(new LoomMobileClient(incompatible.origin).login(TOKEN), error => error instanceof LoomProtocolError && error.code === 'protocol_mismatch');
  } finally { await incompatible.close(); }

  const redirected = await loopback((request, response) => {
    response.writeHead(302, { Location: 'https://elsewhere.example/login', 'Content-Type': 'application/json' });
    response.end('{}');
  });
  try {
    const client = new LoomMobileClient(redirected.origin);
    await assert.rejects(client.login(TOKEN));
    assert.equal(client.authenticated, false);
    assert.equal(redirected.requests.filter(entry => entry.url.startsWith('/api/v1')).length, 1);
  } finally { await redirected.close(); }
});

test('login refuses a redirect on an authenticated call too', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    response.writeHead(307, { Location: 'https://elsewhere.example/api/v1/request' });
    response.end();
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    await assert.rejects(client.listThreads({}), TypeError);
  } finally { await server.close(); }
});

test('a ticket login validates the ticket locally before the wire', async () => {
  const server = await loopback((request, response) => json(response, 200, session()));
  try {
    const client = new LoomMobileClient(server.origin);
    await assert.rejects(client.loginTicket('short'), LoomProtocolError);
    assert.equal(server.requests.length, 0, 'an invalid ticket must not be sent');
    await client.loginTicket(TICKET);
    assert.deepEqual(server.requests[0].body, { protocolVersion: HOST_WEB_PROTOCOL_VERSION, ticket: TICKET });
  } finally { await server.close(); }
});

test('editor_resume_denied retries the same explicit login without the editor', async () => {
  let denied = false;
  const server = await loopback((request, response) => {
    if (request.url !== '/api/v1/login') return json(response, 200, { result: {} });
    if (request.body.editor && !denied) {
      denied = true;
      return json(response, 401, { error: { code: 'editor_resume_denied' } });
    }
    return json(response, 200, session());
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    // Keep the editor identity alive across an auth drop, exactly like the web tab.
    await client.logout();
    server.requests.length = 0;
    await client.login(TOKEN);
    assert.equal(server.requests.length, 2);
    assert.ok(server.requests[0].body.editor, 'the resumable editor identity is offered first');
    assert.deepEqual(server.requests[0].body.editor, EDITOR);
    assert.equal(server.requests[1].body.editor, undefined, 'the retry is a plain login');
  } finally { await server.close(); }
});

test('device_revoked is retried exactly once, without the revoked device id', async () => {
  let revoked = 0;
  const server = await loopback((request, response) => {
    if (request.url !== '/api/v1/login') return json(response, 200, { result: {} });
    revoked += 1;
    if (revoked === 1) return json(response, 401, { error: { code: 'device_revoked' } });
    return json(response, 200, session({ deviceId: DEVICE }));
  });
  try {
    const client = new LoomMobileClient(server.origin);
    const summary = await client.login(TOKEN);
    assert.equal(client.deviceId, DEVICE);
    assert.equal(summary.deviceId, DEVICE);
    assert.equal(server.requests.length, 2);
    assert.equal(server.requests[0].body.deviceId, undefined);
    assert.equal(server.requests[1].body.deviceId, undefined);
  } finally { await server.close(); }

  const stubborn = await loopback((request, response) => json(response, 401, { error: { code: 'device_revoked' } }));
  try {
    await assert.rejects(new LoomMobileClient(stubborn.origin).login(TOKEN), LoomSessionRequired);
    assert.equal(stubborn.requests.length, 2, 'never more than one retry');
  } finally { await stubborn.close(); }
});

// ---- client: device identity -----------------------------------------

test('cold start presents the stored pairing, and the Host’s id replaces it', async () => {
  const secure = fakeSecureStore();
  const store = createDeviceStore(secure);
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session({ deviceId: ROTATED }));
    return json(response, 200, { result: {} });
  });
  try {
    secure.values.set(DEVICE_STORE_KEY, JSON.stringify(storedDevice(server.origin, DEVICE, 'Pixel 9')));
    const client = new LoomMobileClient(server.origin, { deviceStore: store });
    const summary = await client.login(TOKEN);
    // The very first wire call already presents this phone's earlier pairing and label.
    assert.deepEqual(server.requests[0].body, {
      protocolVersion: HOST_WEB_PROTOCOL_VERSION, administratorToken: TOKEN, deviceId: DEVICE, deviceLabel: 'Pixel 9',
    });
    assert.equal(summary.deviceId, ROTATED);
    assert.equal(client.deviceId, ROTATED);
    // What is remembered is the Host's own id, still bound to this origin.
    assert.deepEqual(await store.read(server.origin), storedDevice(server.origin, ROTATED, 'Pixel 9'));
    assert.equal(await store.read('https://other.example'), null);
    assert.doesNotMatch(secure.values.get(DEVICE_STORE_KEY), /token|bearer|proof|owner|ticket|session/i);

    // A second launch — new client, same store — presents the rotated id, never the token.
    const relaunched = new LoomMobileClient(server.origin, { deviceStore: store });
    await relaunched.login(TOKEN);
    assert.deepEqual(server.requests[1].body, {
      protocolVersion: HOST_WEB_PROTOCOL_VERSION, administratorToken: TOKEN, deviceId: ROTATED, deviceLabel: 'Pixel 9',
    });

    // A client with no store names nothing and keeps the plain v6 request shape.
    await new LoomMobileClient(server.origin, { deviceLabel: 'ignored' }).login(TOKEN);
    assert.deepEqual(server.requests[2].body, { protocolVersion: HOST_WEB_PROTOCOL_VERSION, administratorToken: TOKEN });
  } finally { await server.close(); }
});

test('a device store is validated at construction, never at the first sign-in', () => {
  for (const broken of [{}, { read() {}, write() {} }, { read: 'no', write() {}, clear() {} }]) {
    assert.throws(() => new LoomMobileClient('https://host.example', { deviceStore: broken }), error => error instanceof LoomProtocolError && error.code === 'invalid_device_store');
  }
});

test('a revoked device is replaced once, and its stored row is cleared before the retry', async () => {
  const secure = fakeSecureStore();
  const store = createDeviceStore(secure);
  let logins = 0;
  let rowAtReplacement = 'unread';
  const server = await loopback(async (request, response) => {
    if (request.url !== '/api/v1/login') return json(response, 200, { result: {} });
    logins += 1;
    if (logins === 1) return json(response, 401, { error: { code: 'device_revoked' } });
    // What the store holds at the moment the replacement device is registered.
    rowAtReplacement = await store.read(server.origin);
    return json(response, 200, session({ deviceId: ROTATED }));
  });
  try {
    secure.values.set(DEVICE_STORE_KEY, JSON.stringify(storedDevice(server.origin, DEVICE, 'Pixel 9')));
    const client = new LoomMobileClient(server.origin, { deviceStore: store });
    const summary = await client.login(TOKEN);
    assert.equal(logins, 2, 'the revoked device is replaced by exactly one new registration');
    assert.equal(server.requests[0].body.deviceId, DEVICE);
    assert.equal(server.requests[1].body.deviceId, undefined, 'the revoked id is never presented again');
    assert.equal(rowAtReplacement, null, 'the revoked row is cleared before the replacement, not merely overwritten');
    assert.equal(summary.deviceId, ROTATED);
    assert.deepEqual(await store.read(server.origin), storedDevice(server.origin, ROTATED, 'Pixel 9'));
  } finally { await server.close(); }
});

test('a device revoked while signed in clears the pairing and the Session, keeping the editor', async () => {
  const secure = fakeSecureStore();
  const store = createDeviceStore(secure);
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session({ deviceId: DEVICE }));
    return json(response, 401, { error: { code: 'device_revoked' } });
  });
  try {
    const client = new LoomMobileClient(server.origin, { deviceStore: store, deviceLabel: 'Pixel 9' });
    await client.login(TOKEN);
    assert.deepEqual(await store.read(server.origin), storedDevice(server.origin, DEVICE, 'Pixel 9'));

    await assert.rejects(() => client.listThreads({}), LoomSessionRequired);
    assert.equal(client.authenticated, false);
    assert.equal(client.deviceId, null);
    assert.equal(await store.read(server.origin), null, 'the revoked pairing is cleared, not left for the next sign-in');

    // Signing in again starts a new device row and resumes the same editing identity.
    await client.login(TOKEN);
    const logins = server.requests.filter(entry => entry.url === '/api/v1/login');
    assert.equal(logins[1].body.deviceId, undefined);
    assert.equal(logins[1].body.deviceLabel, 'Pixel 9');
    assert.deepEqual(logins[1].body.editor, EDITOR);
    assert.deepEqual(await store.read(server.origin), storedDevice(server.origin, DEVICE, 'Pixel 9'));
  } finally { await server.close(); }
});

// ---- client: writes --------------------------------------------------

test('sendMessage returns the Host result verbatim and sends the exact payload', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    return json(response, 200, { result: { commandResult: { status: 'accepted' } } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const commandId = newCommandId();
    const result = await client.sendMessage({ commandId, threadId: 't1', content: 'hi' });
    assert.deepEqual(result, { commandResult: { status: 'accepted' } });
    assert.equal(server.requests[1].body.operation, 'thread.messages.send');
    // The wire shape is asserted literally, not by re-calling the builder.
    assert.deepEqual(server.requests[1].body.params, {
      commandId,
      threadId: 't1',
      content: { version: 2, segments: [{ kind: 'text', text: 'hi' }] },
      sourceAttachments: [],
      quotes: [],
      replyToThreadMessageId: null,
      execution: { taskId: null, purpose: 'hi', completionRole: 'required' },
      deliveryMode: 'start',
      steerTargets: [],
    });
    // Exactly the Host's nine fields: a denied extra field would be rejected by serde.
    assert.deepEqual(Object.keys(server.requests[1].body.params).sort(), [
      'commandId', 'content', 'deliveryMode', 'execution', 'quotes', 'replyToThreadMessageId', 'sourceAttachments', 'steerTargets', 'threadId',
    ]);
    assert.equal(JSON.stringify(server.requests[1].body).includes('recipientAgentId'), false);
    assert.equal(typeof server.requests[1].body.params.content, 'object');

    const approvalId = newCommandId();
    await client.resolveApproval({ commandId: approvalId, threadId: 't1', approvalId: 'a1', expectedVersion: 2, optionId: 'deny' });
    assert.equal(server.requests[2].body.operation, 'action.approvals.resolve');
    assert.deepEqual(server.requests[2].body.params, {
      commandId: approvalId, threadId: 't1', approvalId: 'a1', expectedVersion: 2, optionId: 'deny', reason: 'The owner chose option deny.',
    });
  } finally { await server.close(); }
});

test('an unconfirmed write is handed back with its original payload and is never resent', async () => {
  let drop = true;
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    if (drop) {
      // A transport-level loss: the connection dies before any status is written.
      request.socket.destroy();
      return;
    }
    return json(response, 200, { result: { sealed: true } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const commandId = newCommandId();
    const params = { commandId, threadId: 't1', content: 'once' };
    const error = await client.sendMessage(params).then(() => null, error => error);
    assert.ok(error instanceof LoomCommandUnconfirmed, String(error));
    assert.equal(error.operation, 'thread.messages.send');
    assert.equal(error.params.commandId, commandId);
    // The Host saw the command exactly once; nothing was replayed by the app.
    assert.equal(server.requests.filter(entry => entry.body?.operation === 'thread.messages.send').length, 1);
    drop = false;
    // Reconcile is the only way forward: the same command is settled by receipt.
    const receipt = await client.reconcile({ operation: error.operation, params: error.params });
    assert.deepEqual(receipt, { state: 'unknown' });
  } finally { await server.close(); }
});

test('reconcile reports unknown as unknown and a recorded receipt as its result', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    const { operation } = request.body.params;
    if (operation === 'thread.messages.send') return json(response, 200, { result: { state: 'unknown' } });
    return json(response, 200, { result: { state: 'recorded', result: { commandResult: { status: 'applied' } } } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const commandId = newCommandId();
    assert.deepEqual(await client.reconcile({ operation: 'thread.messages.send', params: { commandId } }), { state: 'unknown' });
    assert.deepEqual(await client.reconcile({ operation: 'action.approvals.resolve', params: { commandId } }), { state: 'recorded', result: { commandResult: { status: 'applied' } } });
    assert.equal(server.requests[1].body.operation, 'commands.reconcile');
    assert.deepEqual(server.requests[1].body.params, { operation: 'thread.messages.send', params: { commandId } });
  } finally { await server.close(); }
});

test('forgetUnconfirmed releases an abandoned id without resending anything', async () => {
  let drop = true;
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    if (drop) { request.socket.destroy(); return; }
    return json(response, 200, { result: { sealed: true } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const commandId = newCommandId();
    const params = { commandId, threadId: 't1', content: 'once' };
    await assert.rejects(client.sendMessage(params), LoomCommandUnconfirmed);
    // While the write is unconfirmed its id stays guarded.
    await assert.rejects(client.sendMessage(params), error => error instanceof LoomProtocolError && error.code === 'command_in_flight');
    assert.equal(server.requests.filter(entry => entry.body?.operation === 'thread.messages.send').length, 1);

    assert.equal(client.forgetUnconfirmed(commandId), true);
    assert.equal(client.forgetUnconfirmed(commandId), false);
    assert.equal(client.forgetUnconfirmed(''), false);
    assert.equal(client.forgetUnconfirmed(undefined), false);

    // Only now may the id be reused, and only by an explicit new call.
    drop = false;
    assert.deepEqual(await client.sendMessage(params), { sealed: true });
    assert.equal(server.requests.filter(entry => entry.body?.operation === 'thread.messages.send').length, 2);
  } finally { await server.close(); }
});

test('an injected fetch is used, and a reply with no stream reader is byte-checked before parsing', async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      body: null,
      headers: { get: () => null },
      text: async () => (url.endsWith('/login') ? JSON.stringify(session()) : JSON.stringify({ result: { threads: [] } })),
    };
  };
  const client = new LoomMobileClient('https://host.example', { fetch: fetcher });
  await client.login(TOKEN);
  assert.deepEqual(await client.listThreads(), { threads: [] });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://host.example/api/v1/login');
  assert.equal(calls[1].url, 'https://host.example/api/v1/request');
  assert.equal(calls[1].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[1].init.redirect, 'error');

  // Text is bounded by byte size before any parse: the oversized reply is never parsed.
  const oversized = new LoomMobileClient('https://host.example', {
    fetch: async url => ({
      ok: true,
      status: 200,
      body: null,
      text: async () => (url.endsWith('/login') ? JSON.stringify(session()) : 'x'.repeat(8 * 1024 * 1024 + 1)),
    }),
  });
  await oversized.login(TOKEN);
  await assert.rejects(oversized.listThreads(), error => error instanceof LoomProtocolError && error.code === 'response_too_large');

  // A non-function transport is refused at construction, never at the first request.
  assert.throws(() => new LoomMobileClient('https://host.example', { fetch: 'nope' }), LoomProtocolError);
  assert.throws(() => new LoomMobileClient('https://host.example', { fetch: null }), LoomProtocolError);
});

test('a Core refusal is confirmed by receipt before it is called a failure', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    if (request.body.operation === 'thread.messages.send') return json(response, 200, { error: { code: 'message_rejected', message: 'no' } });
    if (request.body.operation === 'commands.reconcile') return json(response, 200, { result: { state: 'recorded', error: { code: 'message_rejected', message: 'no' } } });
    return json(response, 200, { result: {} });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const failure = await client.sendMessage({ commandId: newCommandId(), threadId: 't1', content: 'x' }).then(() => null, error => error);
    assert.ok(failure instanceof LoomRequestError, String(failure));
    assert.equal(failure.code, 'message_rejected');
  } finally { await server.close(); }
});

test('a 401 drops authentication only and never retries the write', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    return json(response, 401, { error: { code: 'session_expired' } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const states = [];
    client.onConnectionChanged(() => states.push(client.connectionState));
    await assert.rejects(client.sendMessage({ commandId: newCommandId(), threadId: 't1', content: 'x' }), LoomSessionRequired);
    assert.equal(client.authenticated, false);
    assert.equal(client.connectionState, 'unauthenticated');
    assert.deepEqual(states, ['unauthenticated']);
    const sent = server.requests.length;
    await assert.rejects(client.listThreads({}), LoomSessionRequired);
    assert.equal(server.requests.length, sent, 'a signed-out client sends nothing');
  } finally { await server.close(); }
});

test('logout clears the session even when the Host refuses the token', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    return json(response, 401, { error: { code: 'session_expired' } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    await client.logout();
    assert.equal(client.authenticated, false);
    assert.equal(client.connectionState, 'unauthenticated');
  } finally { await server.close(); }
});

// ---- client: renewal -------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
// Exactly the window apps/web/src/client.ts accepts from the Host.
const RENEWAL_WINDOW = 7 * 24 * 60 * 60;
// A fixed Host clock: the window is decided by the relation between the three
// numbers the Host sends, never by this machine's date.
const HOST_NOW = 1_800_000_000_000;

function timedSession(overrides = {}) {
  return session({ serverTime: HOST_NOW, expiresAt: HOST_NOW + 3 * DAY, renewalWindowSeconds: RENEWAL_WINDOW, ...overrides });
}

test('renew asks the Host once inside the seven-day window, and a 200 moves the expiry', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, timedSession());
    if (request.url === '/api/v1/session/renew') return json(response, 200, { serverTime: HOST_NOW, expiresAt: HOST_NOW + 30 * DAY, renewalWindowSeconds: RENEWAL_WINDOW });
    return json(response, 200, { result: NAVIGATION_SNAPSHOT });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    const summary = await client.login(TOKEN);
    assert.equal(summary.expiresAt, HOST_NOW + 3 * DAY);
    assert.equal(client.expiresAt, HOST_NOW + 3 * DAY);

    // Nothing renews on its own: an ordinary read leaves session/renew untouched.
    await client.listThreads({});
    assert.equal(server.requests.filter(entry => entry.url === '/api/v1/session/renew').length, 0);

    // Two callers, one renewal.
    assert.deepEqual(await Promise.all([client.renew(), client.renew()]), [true, true]);
    const renewals = server.requests.filter(entry => entry.url === '/api/v1/session/renew');
    assert.equal(renewals.length, 1);
    assert.equal(renewals[0].method, 'POST');
    assert.equal(renewals[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(renewals[0].raw, '', 'renewal carries no body and presents no other credential');
    assert.equal(client.expiresAt, HOST_NOW + 30 * DAY);
    assert.equal(client.authenticated, true);

    // Now outside the window, an explicit renew does not touch the wire.
    assert.equal(await client.renew(), false);
    assert.equal(server.requests.filter(entry => entry.url === '/api/v1/session/renew').length, 1);
  } finally { await server.close(); }
});

test('a 401 from renewal drops authentication only, keeping the editor identity', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, timedSession());
    if (request.url === '/api/v1/session/renew') return json(response, 401, { error: { code: 'session_required' } });
    return json(response, 200, { result: {} });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const states = [];
    client.onConnectionChanged(() => states.push(client.connectionState));
    await assert.rejects(() => client.renew(), error => error instanceof LoomSessionRequired);
    assert.equal(client.authenticated, false);
    assert.equal(client.connectionState, 'unauthenticated');
    assert.equal(client.expiresAt, null);
    assert.deepEqual(states, ['unauthenticated']);

    // A signed-out client cannot renew, and asks nothing of the Host.
    const sent = server.requests.length;
    await assert.rejects(() => client.renew(), LoomSessionRequired);
    assert.equal(server.requests.length, sent);

    // The editor identity is editing data, not a credential: the same scope resumes.
    await client.login(TOKEN);
    const logins = server.requests.filter(entry => entry.url === '/api/v1/login');
    assert.deepEqual(logins[1].body.editor, EDITOR);
  } finally { await server.close(); }
});

test('a renewal that answers device_revoked clears the stored pairing too', async () => {
  const secure = fakeSecureStore();
  const store = createDeviceStore(secure);
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, timedSession({ deviceId: DEVICE }));
    return json(response, 401, { error: { code: 'device_revoked' } });
  });
  try {
    const client = new LoomMobileClient(server.origin, { deviceStore: store });
    await client.login(TOKEN);
    assert.equal(client.deviceId, DEVICE);
    await assert.rejects(() => client.renew(), LoomSessionRequired);
    assert.equal(client.deviceId, null);
    assert.equal(await store.read(server.origin), null);
  } finally { await server.close(); }
});

test('a lifetime the Host states badly is refused, and a Host with no lifetime is not renewable', async () => {
  for (const bad of [
    { expiresAt: HOST_NOW, serverTime: HOST_NOW, renewalWindowSeconds: RENEWAL_WINDOW },
    { expiresAt: HOST_NOW - 1, serverTime: HOST_NOW, renewalWindowSeconds: RENEWAL_WINDOW },
    { expiresAt: HOST_NOW + DAY, serverTime: HOST_NOW, renewalWindowSeconds: 60 },
    { expiresAt: HOST_NOW + DAY, serverTime: HOST_NOW },
    { expiresAt: `${HOST_NOW + DAY}`, serverTime: HOST_NOW, renewalWindowSeconds: RENEWAL_WINDOW },
  ]) {
    const server = await loopback((request, response) => json(response, 200, session(bad)));
    try {
      const client = new LoomMobileClient(server.origin);
      await assert.rejects(client.login(TOKEN), error => error instanceof LoomProtocolError && error.code === 'invalid_session', JSON.stringify(bad));
      assert.equal(client.authenticated, false);
      assert.notEqual(client.connectionState, 'live');
    } finally { await server.close(); }
  }

  // An older Host states no lifetime at all: usable, and honestly not renewable.
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    return json(response, 200, { result: {} });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    assert.equal((await client.login(TOKEN)).expiresAt, null);
    assert.equal(await client.renew(), false);
    assert.equal(server.requests.length, 1, 'nothing is renewed for a Host that stated no lifetime');
  } finally { await server.close(); }
});

// ---- client: live invalidations --------------------------------------

test('subscribe echoes the cursor, reports epoch rotation as a resync, and stops on cleanup', async () => {
  const cursors = [];
  let connections = 0;
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    if (request.url !== '/api/v1/events') return json(response, 200, { result: {} });
    connections += 1;
    cursors.push(request.headers['last-event-id'] ?? null);
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    response.write('id: 7:10\nevent: invalidate\ndata: {"referencesChanged":true}\n\n');
    // A second verbatim frame in its own chunk, so coalescing cannot hide it.
    setTimeout(() => response.write('id: 8:1\nevent: invalidate\ndata: {}\n\n'), 30);
    // Keep the stream open until the test cleans up.
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const seen = [];
    const states = [];
    const cleanup = client.subscribe(change => seen.push(change), state => states.push(state));
    const deadline = Date.now() + 2000;
    while (seen.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(server.requests.at(-1).headers.accept, 'text/event-stream');
    assert.deepEqual(seen, [
      { resync: false, referencesChanged: true, messages: [] },
      { resync: true, messages: [] },
    ]);
    assert.ok(states.includes('live'));
    cleanup();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(connections, 1);
  } finally { await server.close(); }
});

test('subscribe resumes from the epoch cursor after the stream drops', async () => {
  const cursors = [];
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    if (request.url !== '/api/v1/events') return json(response, 200, { result: {} });
    cursors.push(request.headers['last-event-id'] ?? null);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('id: 8:5\nevent: invalidate\ndata: {}\n\n');
    // Close cleanly: the client must reconnect and resume from the same cursor.
    response.end();
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const cleanup = client.subscribe(() => {}, () => {});
    const deadline = Date.now() + 4000;
    while (cursors.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    cleanup();
    assert.deepEqual(cursors, [null, '8:5']);
  } finally { await server.close(); }
});

test('subscribe survives an oversized frame without emitting it', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('event: invalidate\ndata: ' + 'x'.repeat(MAX_FRAME_BYTES + 16));
    // no frame terminator: the decoder must refuse the buffer, not wait forever
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const seen = [];
    const cleanup = client.subscribe(change => seen.push(change), () => {});
    await new Promise(resolve => setTimeout(resolve, 150));
    cleanup();
    assert.deepEqual(seen, []);
    assert.equal(client.connectionState, 'offline');
  } finally { await server.close(); }
});

test('subscribe stops at a 401 and reports unauthenticated', async () => {
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    return json(response, 401, { error: { code: 'session_expired' } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    const states = [];
    const cleanup = client.subscribe(() => {}, state => states.push(state));
    await new Promise(resolve => setTimeout(resolve, 100));
    cleanup();
    assert.ok(states.includes('unauthenticated'), JSON.stringify(states));
    assert.equal(client.authenticated, false);
  } finally { await server.close(); }
});

void LoomHttpError;


test('a 401 while reconciling a Core refusal ends the session without replay', async () => {
  const operations = [];
  const server = await loopback((request, response) => {
    if (request.url === '/api/v1/login') return json(response, 200, session());
    operations.push(request.body.operation);
    if (request.body.operation === 'commands.reconcile') return json(response, 401, { error: { code: 'session_expired' } });
    return json(response, 200, { error: { code: 'refused', message: 'Refused', kind: 'domain_rejection' } });
  });
  try {
    const client = new LoomMobileClient(server.origin);
    await client.login(TOKEN);
    await assert.rejects(() => client.sendMessage({ commandId: newCommandId(), threadId: 't1', content: 'once' }), LoomSessionRequired);
    assert.equal(client.authenticated, false);
    assert.equal(client.connectionState, 'unauthenticated');
    assert.deepEqual(operations, ['thread.messages.send', 'commands.reconcile']);
  } finally { await server.close(); }
});
