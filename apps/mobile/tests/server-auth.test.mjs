import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { LoomMobileClient, probeAuthStatus } from '../src/loom/client.mjs';
import { parseBoundLoginTicket, parseLoginErrorFragment, parseLoginTicketUrl } from '../src/loom/login-ticket.mjs';
import { isAuthCallbackLink, parseLoomDeepLink } from '../src/loom/deep-link.mjs';

const TICKET = 'e'.repeat(64);
const SESSION = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'b'.repeat(64), editorProof: 'c'.repeat(64), ownerId: 'member-1' };
const STATUS = { deployment: 'server', publicRegistration: false, lockdownActive: false, ownerClaimRequired: false,
  ownerGithubBound: true, allowMemberLogin: true, providers: { github: true, google: true },
  ownerLogin: { github: true }, memberLogin: { password: true, github: true, google: true, inviteRequired: true } };
const ORIGIN = 'https://server.example';

async function loopback(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const record = { url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
    requests.push(record);
    handler(record, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { requests, origin: `http://127.0.0.1:${server.address().port}`,
    async close() { server.closeAllConnections(); server.close(); await once(server, 'close'); } };
}
function json(res, status, body) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); }

for (const deployment of ['server', 'personal']) {
  test(`auth status validates ${deployment} and Origin/manual redirect policy`, async () => {
    const result = await probeAuthStatus(ORIGIN, { fetch: async (url, options) => {
      assert.equal(url, `${ORIGIN}/api/v1/auth/status`);
      assert.equal(options.headers.Origin, ORIGIN);
      assert.equal(options.redirect, 'manual');
      return Response.json({ ...STATUS, deployment });
    } });
    assert.equal(result.kind, deployment);
    assert.equal(result.status.memberLogin.password, true);
  });
}
for (const status of [404, 401, 500, 302]) {
  test(`auth status ${status} never silently falls back except 404`, async () => {
    const result = await probeAuthStatus(ORIGIN, { fetch: async () => new Response('', { status }) });
    assert.equal(result.kind, status === 404 ? 'legacy_host' : 'probe_error');
  });
}
test('auth status timeout is probe_error even if fetch ignores AbortSignal', async () => {
  const result = await probeAuthStatus(ORIGIN, { timeoutMs: 10, fetch: () => new Promise(() => {}) });
  assert.equal(result.kind, 'probe_error');
});
for (const body of ['{', '{}', JSON.stringify({ ...STATUS, deployment: 'unknown' }), JSON.stringify({ ...STATUS, ownerLogin: null }),
  JSON.stringify({ ...STATUS, allowMemberLogin: 'true' }), JSON.stringify({ ...STATUS, memberLogin: { ...STATUS.memberLogin, inviteRequired: false } })]) {
  test(`auth status rejects malformed JSON/schema ${body.slice(0, 45)}`, async () => {
    assert.equal((await probeAuthStatus(ORIGIN, { fetch: async () => new Response(body) })).kind, 'probe_error');
  });
}
test('auth status rejects a followed redirect or transport exception', async () => {
  assert.equal((await probeAuthStatus(ORIGIN, { fetch: async () => ({ status: 200, redirected: true }) })).kind, 'probe_error');
  assert.equal((await probeAuthStatus(ORIGIN, { fetch: async () => { throw new Error('secret'); } })).kind, 'probe_error');
});

test('password full HTTP round trip preserves password and exchanges ticket for strict v6 session', async () => {
  const host = await loopback((req, res) => json(res, 200, req.url === '/api/v1/auth/login' ? { ticket: TICKET, user: { id: 'member-1' } } : SESSION));
  try {
    const client = new LoomMobileClient(host.origin);
    await client.loginWithPassword('member@example.com', '  secret \n');
    assert.equal(client.authenticated, true);
    assert.equal(client.ownerId, 'member-1');
    assert.equal(host.requests.length, 2);
    assert.deepEqual(host.requests[0].body, { identifier: 'member@example.com', password: '  secret \n' });
    assert.equal(host.requests[0].headers.origin, host.origin);
    assert.equal(host.requests[1].url, '/api/v1/login-ticket');
    assert.deepEqual(host.requests[1].body, { protocolVersion: 6, ticket: TICKET });
  } finally { await host.close(); }
});
for (const status of [401, 403, 500]) {
  test(`password ${status} is safe and never retried`, async () => {
    const host = await loopback((req, res) => json(res, status, { error: { code: 'secret', message: 'internal-password-secret' } }));
    try {
      await assert.rejects(new LoomMobileClient(host.origin).loginWithPassword('member', 'secret'), error => {
        assert.doesNotMatch(error.message, /internal|secret/);
        assert.equal(error.status, status);
        return true;
      });
      assert.equal(host.requests.length, 1);
    } finally { await host.close(); }
  });
}
for (const ticket of ['bad', 'A'.repeat(64), 'a'.repeat(63), null]) {
  test(`password rejects malformed ticket ${String(ticket).slice(0, 8)}`, async () => {
    const host = await loopback((req, res) => json(res, 200, { ticket }));
    try {
      await assert.rejects(new LoomMobileClient(host.origin).loginWithPassword('member', 'secret'), { code: 'invalid_ticket' });
      assert.equal(host.requests.length, 1);
    } finally { await host.close(); }
  });
}
test('password redirects cannot leak credentials to another origin', async () => {
  const receiver = await loopback((req, res) => json(res, 200, {}));
  const host = await loopback((req, res) => { res.writeHead(307, { Location: `${receiver.origin}/stolen` }); res.end(); });
  try {
    await assert.rejects(new LoomMobileClient(host.origin).loginWithPassword('member', 'secret'), { code: 'auth_redirect' });
    assert.equal(host.requests.length, 1);
    assert.equal(receiver.requests.length, 0);
  } finally { await host.close(); await receiver.close(); }
});
test('password options explicitly request manual redirect; followed responses refused', async () => {
  const client = new LoomMobileClient(ORIGIN, { fetch: async (url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Origin, ORIGIN);
    return { status: 200, redirected: true };
  } });
  await assert.rejects(client.loginWithPassword('member', 'secret'), { code: 'auth_redirect' });
});
test('password ticket exchange retains strict v6 validation', async () => {
  const host = await loopback((req, res) => json(res, 200, req.url === '/api/v1/auth/login' ? { ticket: TICKET } : { ...SESSION, protocolVersion: 4 }));
  try {
    const client = new LoomMobileClient(host.origin);
    await assert.rejects(client.loginWithPassword('member', 'secret'));
    assert.equal(client.authenticated, false);
    assert.equal(host.requests.length, 2);
  } finally { await host.close(); }
});
test('original Host token and ticket flows retain exact v6 request shapes', async () => {
  const host = await loopback((req, res) => json(res, 200, SESSION));
  try {
    await new LoomMobileClient(host.origin).login('owner-token');
    await new LoomMobileClient(host.origin).loginTicket(TICKET);
    assert.deepEqual(host.requests.map(r => [r.url, r.body]), [
      ['/api/v1/login', { protocolVersion: 6, administratorToken: 'owner-token' }],
      ['/api/v1/login-ticket', { protocolVersion: 6, ticket: TICKET }],
    ]);
  } finally { await host.close(); }
});

test('a v6 client refuses a retired v5 session and never downgrades the wire', async () => {
  // The rename hard-cut raised the Host Web protocol to v6. A Host that answers a
  // v6 login with a v5 session is a different protocol, not a compatible peer: the
  // reply is refused and no credential is installed. Strict equality, never a range.
  const host = await loopback((req, res) => json(res, 200, { ...SESSION, protocolVersion: 5 }));
  try {
    const client = new LoomMobileClient(host.origin);
    await assert.rejects(client.login('owner-token'), { code: 'protocol_mismatch' });
    assert.equal(client.authenticated, false);
    assert.deepEqual(host.requests[0].body, { protocolVersion: 6, administratorToken: 'owner-token' });
    await assert.rejects(client.loginTicket(TICKET), { code: 'protocol_mismatch' });
    assert.equal(client.authenticated, false);
    assert.deepEqual(host.requests[1].body, { protocolVersion: 6, ticket: TICKET });
  } finally { await host.close(); }
});

test('login-error callback accepts safe same-origin codes with fixed text', () => {
  const result = parseLoginErrorFragment(`${ORIGIN}/#login-error=invite_required`, ORIGIN);
  assert.equal(result.ok, true);
  assert.equal(result.code, 'invite_required');
  assert.doesNotMatch(result.message, /invite_required/);
});
test('login-error callback refuses cross origin, duplicate keys and injection', () => {
  for (const link of ['https://evil.example/#login-error=denied', `${ORIGIN}/#login-error=<script>`, `${ORIGIN}/#login-error=bad%0aerror`,
    `${ORIGIN}/#login-error=bad&login-error=other`, `${ORIGIN}/?login-error=bad`, `${ORIGIN}/#login-error=bad\n`,
    `${ORIGIN}/#login-error=bad&login-ticket=${TICKET}`, `${ORIGIN}/other#login-error=bad`]) {
    assert.equal(parseLoginErrorFragment(link, ORIGIN).ok, false);
  }
});
test('native tickets require a selected origin, Web tickets keep cross-origin/64-hex checks', () => {
  assert.deepEqual(parseBoundLoginTicket(`loom://auth-ticket#${TICKET}`, ORIGIN), { ok: true, ticket: TICKET });
  assert.equal(parseBoundLoginTicket(`loom://auth-ticket#${TICKET}`, '').ok, false);
  assert.equal(parseBoundLoginTicket('loom://auth-ticket#invalid', ORIGIN).ok, false);
  assert.equal(parseBoundLoginTicket(`https://evil.example/#login-ticket=${TICKET}`, ORIGIN).ok, false);
  assert.equal(parseBoundLoginTicket(`${ORIGIN}/#login-ticket=${TICKET}`, ORIGIN).ok, true);
  assert.equal(parseLoginTicketUrl(`loom://auth-ticket#${TICKET}`, ORIGIN).ok, false);
  assert.equal(parseLoginTicketUrl(`${ORIGIN}/?login-ticket=${TICKET}`, ORIGIN).ok, false);
});
test('auth callbacks remain outside the existing four-kind routing grammar', () => {
  for (const link of [`loom://auth-ticket#${TICKET}`, `${ORIGIN}/#login-ticket=${TICKET}`, `${ORIGIN}/#login-error=denied`]) {
    assert.equal(isAuthCallbackLink(link), true);
    assert.equal(parseLoomDeepLink(link).kind, 'invalid');
  }
  assert.deepEqual(parseLoomDeepLink('loom://thread/t1'), { kind: 'thread', threadId: 't1' });
});
