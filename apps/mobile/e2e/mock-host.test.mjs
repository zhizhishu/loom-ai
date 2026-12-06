/** Mock Host fixture tests.
 *
 * Node only: `node --test mock-host.test.mjs` (run inside apps/mobile/e2e).
 * No dependency is installed and nothing outside 127.0.0.1 is contacted. Every case
 * drives the REAL `LoomMobileClient` (and the real ticket reader) against a fresh
 * `startMockHost()` instance — no fake client, no fake UI success.
 *
 * The UI verifiers live in apps/mobile/src/ui/session-context.tsx, a .tsx module with
 * react-native imports that node --test cannot load. The `fixture*` readers below
 * mirror those verifiers field by field (readThreadRow, readNavigationSnapshot,
 * readThreadView, readMessagePage), so a Host reply the real parser would refuse
 * fails here too.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { startMockHost, FIXTURE } from './mock-host.mjs';
import {
  LoomHttpError, LoomRequestError, LoomSessionRequired, LoomMobileClient,
  newCommandId, sendMessageParams, probeAuthStatus,
} from '../src/loom/client.mjs';
import { parseBoundLoginTicket } from '../src/loom/login-ticket.mjs';

const OAUTH_TICKET_PATH = '/api/v1/login-ticket';

// ---- UI-verifier mirrors (session-context.tsx contracts) --------------

function fixtureTextField(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** Mirrors readThreadRow: id/title/lastActivityAt/marker strings, optional lead. */
function fixtureThreadRow(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = fixtureTextField(raw.id);
  const title = fixtureTextField(raw.title);
  const lastActivityAt = fixtureTextField(raw.lastActivityAt);
  const marker = fixtureTextField(raw.marker);
  if (id === null || title === null || lastActivityAt === null || marker === null) return null;
  if (raw.defaultLead !== null && raw.defaultLead !== undefined) {
    const lead = raw.defaultLead;
    if (lead === null || typeof lead !== 'object' || Array.isArray(lead)
      || fixtureTextField(lead.agentId) === null || fixtureTextField(lead.displayName) === null) return null;
  }
  return { id, title, lastActivityAt, marker };
}

/** Mirrors readNavigationSnapshot: v3, quickChat + projects flattened, deduped,
 * sorted newest activity first. */
function fixtureSnapshot(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schemaVersion !== 3) return null;
  if (!Number.isSafeInteger(raw.throughGlobalSequence)) return null;
  if (raw.quickChat === null || typeof raw.quickChat !== 'object' || !Array.isArray(raw.quickChat.recentThreads)) return null;
  if (!Array.isArray(raw.projects)) return null;
  const groups = [raw.quickChat.recentThreads];
  for (const group of raw.projects) {
    if (group === null || typeof group !== 'object' || !Array.isArray(group.recentThreads)) return null;
    groups.push(group.recentThreads);
  }
  const seen = new Set();
  const threads = [];
  for (const group of groups) {
    for (const candidate of group) {
      const row = fixtureThreadRow(candidate);
      if (row === null) return null;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      threads.push(row);
    }
  }
  threads.sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt));
  return { throughGlobalSequence: raw.throughGlobalSequence, threads };
}

/** Mirrors readThreadView: v9, thread id/title, verified message rows, approvals. */
function fixtureThreadView(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schemaVersion !== 9) return null;
  if (!Number.isSafeInteger(raw.throughGlobalSequence)) return null;
  if (raw.thread === null || typeof raw.thread !== 'object' || fixtureTextField(raw.thread.id) === null
    || fixtureTextField(raw.thread.title) === null) return null;
  if (!Array.isArray(raw.messages)) return null;
  const messages = [];
  for (const item of raw.messages) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    if (fixtureTextField(item.id) === null || !Number.isSafeInteger(item.sequence)
      || fixtureTextField(item.authorType) === null || typeof item.body !== 'string'
      || fixtureTextField(item.createdAt) === null || typeof item.withdrawn !== 'boolean') return null;
    messages.push({ id: item.id, sequence: item.sequence, authorType: item.authorType, body: item.body });
  }
  if (!Array.isArray(raw.approvals)) return null;
  return { id: raw.thread.id, title: raw.thread.title, messages, approvals: raw.approvals };
}

/** Mirrors readMessagePage: v1, verified rows, hasMore/nextBeforeSequence. */
function fixtureMessagePage(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schemaVersion !== 1) return null;
  if (!Number.isSafeInteger(raw.throughGlobalSequence) || typeof raw.hasMore !== 'boolean') return null;
  if (raw.nextBeforeSequence !== null && !Number.isSafeInteger(raw.nextBeforeSequence)) return null;
  if (!Array.isArray(raw.messages)) return null;
  for (const item of raw.messages) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    if (fixtureTextField(item.id) === null || !Number.isSafeInteger(item.sequence)
      || fixtureTextField(item.authorType) === null || typeof item.body !== 'string'
      || fixtureTextField(item.createdAt) === null || typeof item.withdrawn !== 'boolean') return null;
  }
  return { hasMore: raw.hasMore, nextBeforeSequence: raw.nextBeforeSequence, messages: raw.messages };
}

// ---- helpers ----------------------------------------------------------

/** Bounded polling for async deliveries (SSE frames), loopback only. */
async function until(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return true;
}

/** Redeems one ticket over the raw wire (no client), for token-level tests. */
async function rawRedeem(host, ticket) {
  const response = await fetch(`${host.url}${OAUTH_TICKET_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 6, ticket }),
  });
  assert.equal(response.status, 200, 'raw ticket redemption failed');
  return response.json();
}

function rawSnapshot(host, token) {
  return fetch(`${host.url}/api/v1/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ operation: 'navigation.snapshot', params: {} }),
  });
}

/** Mints a fresh password ticket over the raw wire, same origin as the host. */
async function rawPasswordTicket(host) {
  const response = await fetch(`${host.url}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: host.url },
    body: JSON.stringify({ identifier: FIXTURE.identifier, password: FIXTURE.password }),
  });
  assert.equal(response.status, 200, 'raw password login failed');
  return response.json();
}

// ---- auth/status ------------------------------------------------------

test('auth/status probes as a Server with member password login; a foreign Origin is refused', async () => {
  const host = await startMockHost();
  try {
    const probe = await probeAuthStatus(host.url);
    assert.equal(probe.kind, 'server');
    assert.equal(probe.status.memberLogin.password, true);
    assert.equal(probe.status.allowMemberLogin, true);

    const foreignStatus = await fetch(`${host.url}/api/v1/auth/status`, { headers: { origin: 'http://evil.example' } });
    assert.equal(foreignStatus.status, 403);
    assert.equal((await foreignStatus.json()).error.code, 'origin_not_allowed');

    const foreignLogin = await fetch(`${host.url}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ identifier: FIXTURE.identifier, password: FIXTURE.password }),
    });
    assert.equal(foreignLogin.status, 403);
    assert.equal(host.receipts().passwordTicketsIssued, 0, 'a foreign-origin login mints nothing');
  } finally {
    await host.close();
  }
});

// ---- password transport ----------------------------------------------

test('password transport: the real client signs in, then reads the seeded list and thread', async () => {
  const host = await startMockHost();
  try {
    const client = new LoomMobileClient(host.url);
    const summary = await client.loginWithPassword(FIXTURE.identifier, FIXTURE.password);
    assert.equal(client.authenticated, true);
    assert.equal(summary.ownerId, 'member-ios-screenshot');
    assert.equal(host.requests.filter(entry => entry.path === '/api/v1/auth/login').length, 1);
    assert.equal(host.requests.filter(entry => entry.path === OAUTH_TICKET_PATH).length, 1);

    const snapshot = fixtureSnapshot(await client.listThreads({}));
    assert.notEqual(snapshot, null, 'the snapshot must satisfy the UI verifier contract');
    assert.ok(snapshot.threads.length >= 12, `expected at least 12 threads, got ${snapshot.threads.length}`);
    assert.equal(snapshot.threads[0].id, 'ios-acceptance-01');
    assert.equal(snapshot.threads[0].title, 'Mock Host - Planning');
    assert.equal(snapshot.threads[1].id, 'ios-acceptance-02');
    assert.equal(snapshot.threads[1].title, 'Mock Host - Notes');
    assert.equal(snapshot.threads.at(-1).id, 'ios-acceptance-12');
    assert.equal(snapshot.threads.at(-1).title, 'Mock Host - Archive');

    const view = fixtureThreadView(await client.openThread({ threadId: 'ios-acceptance-01', traceId: newCommandId() }));
    assert.notEqual(view, null, 'the thread projection must satisfy the UI verifier contract');
    assert.equal(view.id, 'ios-acceptance-01');
    assert.equal(view.title, 'Mock Host - Planning');
    assert.ok(view.messages.length >= 1);
    assert.equal(view.messages.at(-1).authorType, 'agent');
    assert.deepEqual(view.approvals, []);

    const receipts = host.receipts();
    assert.equal(receipts.passwordRedemptions, 1);
    assert.equal(receipts.oauthRedemptions, 0);
    assert.equal(receipts.rejectedTicketAttempts, 0);
  } finally {
    await host.close();
  }
});

test('a wrong password or unknown member is refused and mints no ticket', async () => {
  const host = await startMockHost();
  try {
    const client = new LoomMobileClient(host.url);
    await assert.rejects(client.loginWithPassword(FIXTURE.identifier, 'not-the-password'),
      error => error instanceof LoomHttpError && error.status === 401);
    assert.equal(client.authenticated, false);
    await assert.rejects(new LoomMobileClient(host.url).loginWithPassword('nobody@example.test', FIXTURE.password),
      error => error instanceof LoomHttpError && error.status === 401);

    const receipts = host.receipts();
    assert.equal(receipts.passwordTicketsIssued, 0);
    assert.deepEqual(host.requests.filter(entry => entry.path === OAUTH_TICKET_PATH), [], 'no ticket may be redeemed');
  } finally {
    await host.close();
  }
});

// ---- one-time tickets -------------------------------------------------

test('a password ticket is single-use: redeem once, replay is refused', async () => {
  const host = await startMockHost();
  try {
    const first = new LoomMobileClient(host.url);
    await first.loginWithPassword(FIXTURE.identifier, FIXTURE.password);

    const { ticket } = await rawPasswordTicket(host);
    assert.match(ticket, /^[a-f0-9]{64}$/);

    const second = new LoomMobileClient(host.url);
    await second.loginTicket(ticket);
    assert.equal(second.authenticated, true);

    await assert.rejects(new LoomMobileClient(host.url).loginTicket(ticket),
      error => error instanceof LoomHttpError && error.status === 401 && error.code === 'ticket_used');
    const receipts = host.receipts();
    assert.equal(receipts.passwordTicketsIssued, 2);
    assert.equal(receipts.passwordRedemptions, 2);
    assert.equal(receipts.oauthRedemptions, 0);
    assert.equal(receipts.rejectedTicketAttempts, 1);
  } finally {
    await host.close();
  }
});

test('the known OAuth ticket redeems once from its origin-bound callback; a replay is refused', async () => {
  const host = await startMockHost();
  try {
    assert.equal(host.oauthCallbackUrl, `${host.url}/#login-ticket=${FIXTURE.oauthTicket}`);
    const parsed = parseBoundLoginTicket(host.oauthCallbackUrl, host.url);
    assert.deepEqual(parsed, { ok: true, ticket: FIXTURE.oauthTicket });

    const first = new LoomMobileClient(host.url);
    await first.loginTicket(parsed.ticket);
    assert.equal(first.authenticated, true);
    assert.equal(host.receipts().oauthRedemptions, 1);

    const replay = new LoomMobileClient(host.url);
    await assert.rejects(replay.loginTicket(FIXTURE.oauthTicket),
      error => error instanceof LoomHttpError && error.status === 401 && error.code === 'ticket_used');
    assert.equal(replay.authenticated, false);
    const receipts = host.receipts();
    assert.equal(receipts.oauthRedemptions, 1);
    assert.equal(receipts.rejectedTicketAttempts, 1);

    const rawReplay = await fetch(`${host.url}${OAUTH_TICKET_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protocolVersion: 6, ticket: FIXTURE.oauthTicket }),
    });
    assert.equal(rawReplay.status, 401);
    assert.equal(host.receipts().rejectedTicketAttempts, 2);

    // Origin binding: the client's own reader refuses the same ticket link for any
    // other server, before any wire call.
    const foreign = parseBoundLoginTicket(host.oauthCallbackUrl, 'http://127.0.0.1:9');
    assert.equal(foreign.ok, false);
  } finally {
    await host.close();
  }
});

test('a ticket minted by one host instance is unknown to another; each instance seeds its own OAuth ticket', async () => {
  const first = await startMockHost();
  const second = await startMockHost();
  try {
    const { ticket } = await rawPasswordTicket(first);
    const stranger = new LoomMobileClient(second.url);
    await assert.rejects(stranger.loginTicket(ticket),
      error => error instanceof LoomHttpError && error.status === 401 && error.code === 'ticket_unknown');
    assert.equal(stranger.authenticated, false);
    assert.equal(second.receipts().rejectedTicketAttempts, 1);

    const local = new LoomMobileClient(second.url);
    await local.loginTicket(FIXTURE.oauthTicket);
    assert.equal(local.authenticated, true);
    const receipts = second.receipts();
    assert.equal(receipts.oauthRedemptions, 1);
    assert.equal(receipts.passwordRedemptions, 0);
  } finally {
    await first.close();
    await second.close();
  }
});

test('a wrong protocol version is refused without burning the ticket', async () => {
  const host = await startMockHost();
  try {
    const mismatch = await fetch(`${host.url}${OAUTH_TICKET_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protocolVersion: 4, ticket: FIXTURE.oauthTicket }),
    });
    assert.equal(mismatch.status, 409);
    assert.equal((await mismatch.json()).error.code, 'protocol_mismatch');
    assert.equal(host.receipts().oauthRedemptions, 0);

    const client = new LoomMobileClient(host.url);
    await client.loginTicket(FIXTURE.oauthTicket);
    assert.equal(client.authenticated, true);
    assert.equal(host.receipts().oauthRedemptions, 1);
  } finally {
    await host.close();
  }
});

test('the retired v5 protocol is refused before the ticket is consumed', async () => {
  // The rename hard-cut raised the Host Web protocol to v6. A v5 client is not a
  // compatible peer: it is refused with the same 409 and keeps its ticket, so a
  // later v6 attempt still succeeds. Strict equality, never a range.
  const host = await startMockHost();
  try {
    const retired = await fetch(`${host.url}${OAUTH_TICKET_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protocolVersion: 5, ticket: FIXTURE.oauthTicket }),
    });
    assert.equal(retired.status, 409);
    assert.equal((await retired.json()).error.code, 'protocol_mismatch');
    assert.equal(host.receipts().oauthRedemptions, 0);

    const client = new LoomMobileClient(host.url);
    await client.loginTicket(FIXTURE.oauthTicket);
    assert.equal(client.authenticated, true);
    assert.equal(host.receipts().oauthRedemptions, 1);
  } finally {
    await host.close();
  }
});

// ---- send / reply / SSE ----------------------------------------------

test('I05 send: "Hello from iOS" gets the exact reply "Mock Host reply: Hello from iOS"', async () => {
  const host = await startMockHost();
  try {
    const client = new LoomMobileClient(host.url);
    await client.loginTicket(FIXTURE.oauthTicket);

    const commandId = newCommandId();
    const result = await client.sendMessage({ commandId, threadId: 'ios-acceptance-01', content: 'Hello from iOS' });
    assert.deepEqual(result, { commandResult: { status: 'accepted' } });

    const view = fixtureThreadView(await client.openThread({ threadId: 'ios-acceptance-01', traceId: newCommandId() }));
    assert.notEqual(view, null);
    const bodies = view.messages.map(message => ({ authorType: message.authorType, body: message.body }));
    assert.deepEqual(bodies.at(-2), { authorType: 'user', body: 'Hello from iOS' });
    assert.deepEqual(bodies.at(-1), { authorType: 'agent', body: 'Mock Host reply: Hello from iOS' });

    // The write was recorded: reconciling the same command reports the receipt.
    const params = sendMessageParams({ commandId, threadId: 'ios-acceptance-01', content: 'Hello from iOS' });
    assert.deepEqual(await client.reconcile({ operation: 'thread.messages.send', params }),
      { state: 'recorded', result: { commandResult: { status: 'accepted' } } });
  } finally {
    await host.close();
  }
});

test('SSE: a subscribed real client is told about the send and can re-read', async () => {
  const host = await startMockHost();
  try {
    const client = new LoomMobileClient(host.url);
    await client.loginTicket(FIXTURE.oauthTicket);
    const changes = [];
    const cleanup = client.subscribe(change => changes.push(change), () => {});
    try {
      assert.ok(await until(() => client.connectionState === 'live'), 'the events stream never went live');
      await client.sendMessage({ commandId: newCommandId(), threadId: 'ios-acceptance-02', content: 'Hello from iOS' });
      const arrived = await until(() => changes.some(change => (change.messages ?? [])
        .some(item => item.threadId === 'ios-acceptance-02' && item.indexChanged === true)));
      assert.ok(arrived, 'no invalidation arrived for the sent thread');
      const change = changes.flatMap(item => item.messages ?? []).find(item => item.threadId === 'ios-acceptance-02');
      assert.equal(Number.isSafeInteger(change.throughGlobalSequence), true);
    } finally {
      cleanup();
    }
  } finally {
    await host.close();
  }
});

test('a send to an unknown thread is refused and reconciles as recorded', async () => {
  const host = await startMockHost();
  try {
    const client = new LoomMobileClient(host.url);
    await client.loginTicket(FIXTURE.oauthTicket);
    const commandId = newCommandId();
    const params = sendMessageParams({ commandId, threadId: 'does-not-exist', content: 'hello' });
    await assert.rejects(client.sendMessage(params),
      error => error instanceof LoomRequestError && error.code === 'thread_unknown');
    assert.deepEqual(await client.reconcile({ operation: 'thread.messages.send', params }),
      { state: 'recorded', error: { code: 'thread_unknown', message: 'The thread does not exist on this Host.', kind: 'domain_rejection' } });
  } finally {
    await host.close();
  }
});

// ---- session guard ----------------------------------------------------

test('unauthenticated rpc and events are refused; a signed-out client sends nothing', async () => {
  const host = await startMockHost();
  try {
    const idle = new LoomMobileClient(host.url);
    await assert.rejects(idle.listThreads({}), LoomSessionRequired);
    assert.equal(host.requests.some(entry => entry.path === '/api/v1/request'), false, 'a signed-out client must not touch the wire');

    const anonymous = await rawSnapshot(host, null);
    assert.equal(anonymous.status, 401);
    assert.equal((await anonymous.json()).error.code, 'session_required');

    const bogus = await rawSnapshot(host, 'f'.repeat(64));
    assert.equal(bogus.status, 401);

    const events = await fetch(`${host.url}/api/v1/events`);
    assert.equal(events.status, 401);
    await events.text();

    const eventsBogus = await fetch(`${host.url}/api/v1/events`, { headers: { authorization: `Bearer ${'f'.repeat(64)}` } });
    assert.equal(eventsBogus.status, 401);
    await eventsBogus.text();
  } finally {
    await host.close();
  }
});

test('logout invalidates exactly the session token it carried', async () => {
  const host = await startMockHost();
  try {
    const session = await rawRedeem(host, FIXTURE.oauthTicket);
    assert.match(session.token, /^[a-f0-9]{64}$/);
    assert.equal((await rawSnapshot(host, session.token)).status, 200);

    const out = await fetch(`${host.url}/api/v1/logout`, { method: 'POST', headers: { authorization: `Bearer ${session.token}` } });
    assert.equal(out.status, 200);

    const after = await rawSnapshot(host, session.token);
    assert.equal(after.status, 401);
    assert.equal((await after.json()).error.code, 'session_required');
  } finally {
    await host.close();
  }
});

// ---- reads ------------------------------------------------------------

test('navigation.threads and thread.messages.page answer the real client', async () => {
  const host = await startMockHost();
  try {
    const client = new LoomMobileClient(host.url);
    await client.loginTicket(FIXTURE.oauthTicket);

    const rows = await client.getThreadsByIds(['ios-acceptance-01', 'ios-acceptance-02', 'nope']);
    // Lexicographic key sort: 'threads' sorts before 'throughGlobalSequence'.
    assert.deepEqual(Object.keys(rows).sort(), ['groupKeys', 'threads', 'throughGlobalSequence']);
    assert.deepEqual(rows.threads.map(row => row.id), ['ios-acceptance-01', 'ios-acceptance-02'], 'unknown ids are skipped, known ids keep request order');

    const page = fixtureMessagePage(await client.getMessages({
      threadId: 'ios-acceptance-02', beforeSequence: 99, throughGlobalSequence: rows.throughGlobalSequence, limit: 50,
    }));
    assert.notEqual(page, null, 'the message page must satisfy the UI verifier contract');
    assert.equal(page.hasMore, false);
    assert.equal(page.nextBeforeSequence, null);
    assert.equal(page.messages.length, 1);
    assert.equal(page.messages[0].authorType, 'agent');
  } finally {
    await host.close();
  }
});

// ---- runner integration ----------------------------------------------

test('startMockHost honors an explicit port and binds 127.0.0.1', async () => {
  const host = await startMockHost({ port: 31107 });
  try {
    assert.equal(host.url, 'http://127.0.0.1:31107');
    const probe = await fetch(`${host.url}/api/v1/auth/status`);
    assert.equal(probe.status, 200);
    assert.equal((await probe.json()).deployment, 'server');
  } finally {
    await host.close();
  }
});

test('CLI: node mock-host.mjs --port 0 serves the fixture and never prints a secret', async () => {
  const script = fileURLToPath(new URL('./mock-host.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  try {
    let match = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (match = /Listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)) === null) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.notEqual(match, null, `the CLI never announced its address. stdout: ${stdout} stderr: ${stderr}`);
    const probe = await fetch(`${match[1]}/api/v1/auth/status`);
    assert.equal(probe.status, 200);
    assert.equal((await probe.json()).deployment, 'server');
    assert.ok(!stdout.includes(FIXTURE.password), 'the password must never be printed');
    assert.ok(!stdout.includes(FIXTURE.oauthTicket), 'the ticket must never be printed');
  } finally {
    child.kill();
    await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 3000))]);
  }
});
