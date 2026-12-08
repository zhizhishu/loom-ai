/** LOOM iOS screenshot Mock Host — an in-memory, simulated Host Web v6 Server.
 *
 * SIMULATED on purpose: no real provider is contacted anywhere in this fixture. It
 * exists so the Maestro iOS screenshot flows (I01–I07) and the runner's node checks
 * exercise the REAL `LoomMobileClient` against an owned loopback server, offline.
 *
 * The isolated-offline backend pattern is adapted from the local rakazo reference
 * snapshot (`packages/testkit/src/screenshots/ios-screenshot-backend.ts` and
 * `apps/mobile/e2e/ios-screenshots/README.md`): one in-process HTTP server bound to
 * 127.0.0.1 only, started and stopped by the screenshot runner, nothing hosted.
 * Rakazo's own backend libraries cannot be reused (Better-Auth/Postgres/hono and a
 * different protocol), so the wire shapes here are read from THIS repository instead:
 * - session and transport contract: apps/mobile/src/loom/client.mjs
 *   (HOST_WEB_PROTOCOL_VERSION is imported from there, never restated);
 * - auth/status and password→ticket exchange: apps/mobile/tests/server-auth.test.mjs;
 * - snapshot / thread / message-page shapes: the verifiers in
 *   apps/mobile/src/ui/session-context.tsx (readNavigationSnapshot, readThreadView,
 *   readMessagePage) — this Host answers exactly what those verifiers accept;
 * - SSE frames: apps/mobile/src/loom/sse.mjs (InvalidationDecoder grammar).
 *
 * Endpoints:
 * - GET  /api/v1/auth/status    server deployment status; a foreign Origin → 403
 * - POST /api/v1/auth/login     `{identifier,password}` → one-time ticket
 *                               (401 wrong credentials, 403 foreign Origin)
 * - POST /api/v1/login-ticket   one-time ticket → v6 session; protocolVersion ≠ 6 →
 *                               409 with the ticket NOT consumed; used/unknown → 401
 * - POST /api/v1/request        Bearer; operations: navigation.snapshot,
 *                               navigation.threads, threads.open, thread.messages.page,
 *                               thread.messages.send, commands.reconcile
 * - GET  /api/v1/events         Bearer; SSE invalidate frames after each write
 * - POST /api/v1/session/renew  Bearer; a fresh Host-stated lifetime
 * - POST /api/v1/logout         Bearer; invalidates exactly this session token
 *
 * Origin binding: auth/status and auth/login refuse a present-but-foreign Origin
 * header; a missing Origin is admitted because same-origin GETs (and curl) send
 * none. Tickets are capabilities: possession plus single-use is the whole check,
 * exactly as the client's `loginTicket` assumes. The OAuth callback the runner
 * feeds back through the app's own reader is
 * `${host.url}/#login-ticket=${FIXTURE.oauthTicket}` — same origin by construction,
 * and `parseBoundLoginTicket` refuses it for any other server.
 *
 * Secrecy: nothing secret is ever logged. The request journal keeps `{method, path}`
 * only; `receipts()` keeps counters only; error messages never echo a password,
 * ticket or token; the CLI prints the identifier but never the password or ticket.
 *
 * I05 contract: sending `Hello from iOS` on any thread yields the exact agent reply
 * `Mock Host reply: Hello from iOS`.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { HOST_WEB_PROTOCOL_VERSION } from '../src/loom/client.mjs';

/** The fixed fixture credentials. The password is only ever compared, never logged. */
export const FIXTURE = Object.freeze({
  identifier: 'ios@example.test',
  password: 'ios-screenshot-password',
  /** Simulated OAuth ticket, pre-seeded by every host instance. ONE-TIME: the first
   * successful /api/v1/login-ticket redemption consumes it; a replay is refused. */
  oauthTicket: 'a'.repeat(64),
});

const HEX64 = /^[a-f0-9]{64}$/;
/** UUID v4, the shape apps/mobile/src/loom/client.mjs mints for command ids. */
const COMMAND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** The renewable lease apps/web/src/client.ts and the mobile client accept. */
const RENEWAL_WINDOW_SECONDS = 7 * 24 * 60 * 60;
const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const SSE_EPOCH = 'mock';
const OWNER_ID = 'member-ios-screenshot';
const REPLY_PREFIX = 'Mock Host reply: ';
const SEED_BODY = 'Seeded timeline for screenshots — simulated Host, no real provider.';
/** Twelve seeded threads. The app sorts newest activity first, so 01 stays first on
 * screen and 12 last, exactly as the screenshot plan expects. */
const THREAD_TITLES = [
  'Mock Host - Planning', // ios-acceptance-01 — the I05 send/reply thread
  'Mock Host - Notes', // ios-acceptance-02
  'Mock Host - Research',
  'Mock Host - Design',
  'Mock Host - Interviews',
  'Mock Host - Drafts',
  'Mock Host - Reviews',
  'Mock Host - Billing',
  'Mock Host - Ops',
  'Mock Host - Support',
  'Mock Host - Retros',
  'Mock Host - Archive', // ios-acceptance-12
];
/** A fixed base instant: the seeded list order is deterministic in every run. */
const BASE_MS = Date.parse('2026-12-01T00:00:00.000Z');

/** The auth/status shape, read from apps/mobile/tests/server-auth.test.mjs: a
 * `server` deployment so the app shows its member password form and its simulated
 * browser-OAuth surfaces. Nothing here talks to a real provider. */
const AUTH_STATUS = Object.freeze({
  deployment: 'server',
  publicRegistration: false,
  lockdownActive: false,
  ownerClaimRequired: false,
  ownerGithubBound: true,
  allowMemberLogin: true,
  providers: Object.freeze({ github: true, google: true }),
  ownerLogin: Object.freeze({ github: true }),
  memberLogin: Object.freeze({ password: true, github: true, google: true, inviteRequired: true }),
});

function randomHex64() {
  return crypto.randomBytes(32).toString('hex');
}

/** Constant-time credential compare: digest first so lengths cannot leak. */
function constantTimeEqual(left, right) {
  const leftDigest = crypto.createHash('sha256').update(left).digest();
  const rightDigest = crypto.createHash('sha256').update(right).digest();
  return crypto.timingSafeEqual(leftDigest, rightDigest);
}

/** The message's text projection, the same join the client's composerText uses. */
function composerText(content) {
  return content.segments
    .filter(segment => segment !== null && typeof segment === 'object' && segment.kind === 'text' && typeof segment.text === 'string')
    .map(segment => segment.text)
    .join('\n');
}

/** A bounded JSON object body, or null. Arrays and scalars are refused. */
function parseJsonBody(raw) {
  if (raw === '') return null;
  try {
    const value = JSON.parse(raw);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

function sendError(response, status, code, message) {
  sendJson(response, status, { error: { code, message } });
}

const BODY_TOO_LARGE = Symbol('body_too_large');

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let received = 0;
    request.on('data', chunk => {
      received += chunk.length;
      if (received > MAX_BODY_BYTES) {
        reject(BODY_TOO_LARGE);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/**
 * Starts one simulated Host on 127.0.0.1. `port` defaults to 0 (an ephemeral port);
 * pass `{ port: 3110 }` for the runner's fixed port. All state is in memory and
 * dies with the returned handle.
 *
 * Returns `{ url, port, oauthCallbackUrl, receipts(), requests, close() }`:
 * - `receipts()` is a read-only snapshot
 *   `{ passwordTicketsIssued, passwordRedemptions, oauthRedemptions, rejectedTicketAttempts }`;
 *   the password counter and the OAuth counter are separate, so the runner can prove
 *   the UI redeemed the fixed OAuth ticket exactly once and that a replay was refused.
 * - `requests` is a `{method, path}` journal — no headers, no bodies, no secrets.
 */
export async function startMockHost({ port = 0 } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TypeError('port must be an integer between 0 and 65535.');
  }

  const tickets = new Map([[FIXTURE.oauthTicket, { kind: 'oauth', used: false }]]);
  const tokens = new Map();
  const commandReceipts = new Map();
  const sseClients = new Set();
  const journal = [];
  const receipts = { passwordTicketsIssued: 0, passwordRedemptions: 0, oauthRedemptions: 0, rejectedTicketAttempts: 0 };
  const state = { threads: new Map(), order: [], globalSequence: 0 };
  let selfUrl = null;

  function appendMessage(thread, authorType, authorDisplayName, body, createdAt = new Date().toISOString(), activityAt = createdAt) {
    const sequence = thread.nextSequence;
    thread.nextSequence += 1;
    state.globalSequence += 1;
    thread.messages.push({
      id: `${thread.id}-m${sequence}`,
      sequence,
      authorType,
      ...(authorDisplayName !== null && authorDisplayName !== undefined ? { authorDisplayName } : {}),
      body,
      createdAt,
      withdrawn: false,
    });
    thread.lastActivityAt = activityAt;
    thread.lastActivityGlobalSequence = state.globalSequence;
  }

  THREAD_TITLES.forEach((title, index) => {
    const id = `ios-acceptance-${String(index + 1).padStart(2, '0')}`;
    const activityMs = BASE_MS + (THREAD_TITLES.length - index) * 60_000;
    const thread = {
      id,
      title,
      lastActivityAt: new Date(activityMs).toISOString(),
      lastActivityGlobalSequence: 0,
      nextSequence: 1,
      messages: [],
    };
    appendMessage(thread, 'agent', 'Mock Host', SEED_BODY, new Date(activityMs - 30_000).toISOString(), new Date(activityMs).toISOString());
    state.threads.set(id, thread);
    state.order.push(thread);
  });

  function threadRow(thread) {
    return {
      id: thread.id,
      title: thread.title,
      activationState: 'active',
      projectBindingKind: 'quick_chat',
      projectPath: '',
      defaultLead: null,
      marker: 'none',
      lastActivityAt: thread.lastActivityAt,
      lastActivityGlobalSequence: thread.lastActivityGlobalSequence,
      latestCompletionGlobalSequence: 0,
      version: 1,
    };
  }

  function mintSession(editor) {
    const serverTime = Date.now();
    const token = randomHex64();
    const session = {
      protocolVersion: HOST_WEB_PROTOCOL_VERSION,
      token,
      // A resumed editor keeps its identity; a fresh redemption mints a new one.
      clientId: editor !== null ? editor.clientId : randomHex64(),
      editorProof: editor !== null ? editor.proof : randomHex64(),
      ownerId: OWNER_ID,
      serverTime,
      expiresAt: serverTime + SESSION_LIFETIME_MS,
      renewalWindowSeconds: RENEWAL_WINDOW_SECONDS,
    };
    tokens.set(token, { ownerId: OWNER_ID });
    return session;
  }

  function sameOrigin(request, response) {
    const origin = request.headers.origin;
    if (origin === undefined) return true;
    if (origin !== selfUrl) {
      sendError(response, 403, 'origin_not_allowed', 'This endpoint only accepts same-origin requests.');
      return false;
    }
    return true;
  }

  function bearerToken(request) {
    const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? '');
    return match !== null && tokens.has(match[1]) ? match[1] : null;
  }

  function handlePasswordLogin(response, raw) {
    const body = parseJsonBody(raw);
    if (body === null || typeof body.identifier !== 'string' || typeof body.password !== 'string') {
      return sendError(response, 400, 'invalid_request', 'Send {identifier, password} as JSON.');
    }
    if (!constantTimeEqual(body.identifier, FIXTURE.identifier) || !constantTimeEqual(body.password, FIXTURE.password)) {
      // The refusal never says which part was wrong, and never echoes the input.
      return sendError(response, 401, 'invalid_credentials', 'Account or password was not accepted.');
    }
    const ticket = randomHex64();
    tickets.set(ticket, { kind: 'password', used: false });
    receipts.passwordTicketsIssued += 1;
    return sendJson(response, 200, { ticket, user: { id: OWNER_ID, displayName: 'iOS Screenshots' } });
  }

  function handleLoginTicket(response, raw) {
    const body = parseJsonBody(raw);
    if (body === null) return sendError(response, 400, 'invalid_json', 'Send a JSON login request.');
    if (body.protocolVersion !== HOST_WEB_PROTOCOL_VERSION) {
      // A version mismatch never burns the ticket: the client may retry with v6.
      return sendError(response, 409, 'protocol_mismatch', 'This Host and app are on different protocol versions.');
    }
    if (typeof body.ticket !== 'string' || !HEX64.test(body.ticket)) {
      receipts.rejectedTicketAttempts += 1;
      return sendError(response, 401, 'invalid_ticket', 'That login ticket is invalid.');
    }
    const entry = tickets.get(body.ticket);
    if (entry === undefined) {
      receipts.rejectedTicketAttempts += 1;
      return sendError(response, 401, 'ticket_unknown', 'That login ticket is unknown to this Host.');
    }
    if (entry.used) {
      receipts.rejectedTicketAttempts += 1;
      return sendError(response, 401, 'ticket_used', 'That login ticket was already used.');
    }
    // Editor resume is validated BEFORE the ticket is consumed: the client answers a
    // denied resume by retrying without the editor, and that retry must succeed.
    let editor = null;
    if (body.editor !== undefined && body.editor !== null) {
      const candidate = body.editor;
      if (typeof candidate !== 'object' || Array.isArray(candidate)
        || typeof candidate.clientId !== 'string' || !HEX64.test(candidate.clientId)
        || typeof candidate.proof !== 'string' || !HEX64.test(candidate.proof)) {
        return sendError(response, 401, 'editor_resume_denied', 'This Host does not know that editing identity.');
      }
      editor = { clientId: candidate.clientId, proof: candidate.proof };
    }
    entry.used = true;
    if (entry.kind === 'oauth') receipts.oauthRedemptions += 1;
    else receipts.passwordRedemptions += 1;
    return sendJson(response, 200, mintSession(editor));
  }

  function validateSendParams(params) {
    if (typeof params.commandId !== 'string' || !COMMAND_ID.test(params.commandId)) {
      return { code: 'command_invalid', message: 'The command id was invalid.', kind: 'domain_rejection' };
    }
    if (typeof params.threadId !== 'string' || !state.threads.has(params.threadId)) {
      return { code: 'thread_unknown', message: 'The thread does not exist on this Host.', kind: 'domain_rejection' };
    }
    const content = params.content;
    if (content === null || typeof content !== 'object' || Array.isArray(content)
      || content.version !== 2 || !Array.isArray(content.segments)) {
      return { code: 'message_rejected', message: 'The message content was not a version 2 composer document.', kind: 'domain_rejection' };
    }
    if (composerText(content).trim() === '') {
      return { code: 'message_rejected', message: 'The message text was empty.', kind: 'domain_rejection' };
    }
    return null;
  }

  function broadcast(threadId) {
    const frame = `id: ${SSE_EPOCH}:${state.globalSequence}\nevent: invalidate\ndata: ${JSON.stringify({ messages: [{ threadId, indexChanged: true, throughGlobalSequence: state.globalSequence }] })}\n\n`;
    for (const client of sseClients) client.write(frame);
  }

  function handleRpc(response, raw) {
    const body = parseJsonBody(raw);
    if (body === null || typeof body.operation !== 'string') {
      return sendError(response, 400, 'invalid_request', 'Send {operation, params} as JSON.');
    }
    const params = body.params !== null && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {};
    switch (body.operation) {
      case 'navigation.snapshot':
        return sendJson(response, 200, {
          result: {
            schemaVersion: 3,
            throughGlobalSequence: state.globalSequence,
            quickChat: { totalCount: state.order.length, recentThreads: state.order.map(threadRow) },
            projects: [],
          },
        });
      case 'navigation.threads': {
        const ids = params.threadIds;
        if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || id === '')) {
          return sendError(response, 400, 'invalid_request', 'Send a list of thread ids.');
        }
        return sendJson(response, 200, {
          result: {
            throughGlobalSequence: state.globalSequence,
            groupKeys: ['quick-chat'],
            threads: ids.map(id => state.threads.get(id)).filter(thread => thread !== undefined).map(threadRow),
          },
        });
      }
      case 'threads.open': {
        const thread = typeof params.threadId === 'string' ? state.threads.get(params.threadId) : undefined;
        if (thread === undefined) return sendError(response, 400, 'thread_unknown', 'The thread does not exist on this Host.');
        return sendJson(response, 200, {
          result: {
            schemaVersion: 9,
            throughGlobalSequence: state.globalSequence,
            thread: { id: thread.id, title: thread.title },
            messages: [...thread.messages],
            approvals: [],
          },
        });
      }
      case 'thread.messages.page': {
        const thread = typeof params.threadId === 'string' ? state.threads.get(params.threadId) : undefined;
        if (thread === undefined) return sendError(response, 400, 'thread_unknown', 'The thread does not exist on this Host.');
        const before = Number.isSafeInteger(params.beforeSequence) ? params.beforeSequence : Number.POSITIVE_INFINITY;
        const limit = Number.isSafeInteger(params.limit) && params.limit > 0 ? params.limit : 50;
        const older = thread.messages.filter(message => message.sequence < before).sort((left, right) => right.sequence - left.sequence);
        const page = older.slice(0, limit);
        return sendJson(response, 200, {
          result: {
            schemaVersion: 1,
            throughGlobalSequence: state.globalSequence,
            hasMore: older.length > page.length,
            nextBeforeSequence: older.length > page.length && page.length > 0 ? page[page.length - 1].sequence : null,
            messages: page,
          },
        });
      }
      case 'thread.messages.send': {
        const failure = validateSendParams(params);
        if (failure !== null) {
          // The refusal is recorded first, so the client's honest receipt lookup
          // (`commands.reconcile`) reports it as recorded, never as unknown.
          if (typeof params.commandId === 'string') {
            commandReceipts.set(params.commandId, { state: 'recorded', error: failure });
          }
          return sendJson(response, 200, { error: { code: failure.code, message: failure.message, kind: failure.kind } });
        }
        const thread = state.threads.get(params.threadId);
        const text = composerText(params.content);
        appendMessage(thread, 'user', null, text);
        appendMessage(thread, 'agent', 'Mock Host', `${REPLY_PREFIX}${text}`);
        commandReceipts.set(params.commandId, { state: 'recorded', result: { commandResult: { status: 'accepted' } } });
        broadcast(thread.id);
        return sendJson(response, 200, { result: { commandResult: { status: 'accepted' } } });
      }
      case 'commands.reconcile': {
        const inner = params.params !== null && typeof params.params === 'object' && !Array.isArray(params.params) ? params.params : {};
        const commandId = typeof inner.commandId === 'string' ? inner.commandId : null;
        const receipt = commandId !== null ? commandReceipts.get(commandId) : undefined;
        return sendJson(response, 200, { result: receipt ?? { state: 'unknown' } });
      }
      case 'pi.extensionUi.pending':
        // This fixture runs no Pi runtimes, so nothing is ever waiting for an answer.
        return sendJson(response, 200, { result: [] });
      case 'pi.extensionUi.respond': {
        const requestId = typeof params.requestId === 'string' ? params.requestId : null;
        if (requestId === null) return sendError(response, 400, 'pi_dialog_invalid', 'A Pi answer needs its requestId.');
        // Single use: this fixture lists no dialogs, so no id is pending and no answer is consumed twice.
        return sendError(response, 404, 'pi_dialog_not_pending', 'Pi dialog is no longer pending');
      }
      default:
        return sendError(response, 400, 'unknown_operation', 'That operation is not part of this fixture.');
    }
  }

  function startEvents(response) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    sseClients.add(response);
    // An SSE comment flushes the headers so a subscribing client goes live at once.
    response.write(': mock host\n\n');
    response.on('close', () => sseClients.delete(response));
  }

  function route(request, response, raw) {
    const pathname = (request.url ?? '').split('?')[0];
    const method = request.method ?? '';
    if (pathname === '/api/v1/auth/status') {
      if (method !== 'GET') return sendError(response, 405, 'method_not_allowed', 'Use GET for auth status.');
      if (!sameOrigin(request, response)) return;
      return sendJson(response, 200, AUTH_STATUS);
    }
    if (pathname === '/api/v1/auth/login') {
      if (method !== 'POST') return sendError(response, 405, 'method_not_allowed', 'Use POST for password sign-in.');
      if (!sameOrigin(request, response)) return;
      return handlePasswordLogin(response, raw);
    }
    if (pathname === '/api/v1/login-ticket') {
      if (method !== 'POST') return sendError(response, 405, 'method_not_allowed', 'Use POST to redeem a login ticket.');
      return handleLoginTicket(response, raw);
    }
    if (pathname === '/api/v1/request') {
      if (method !== 'POST') return sendError(response, 405, 'method_not_allowed', 'Use POST for authenticated RPC.');
      if (bearerToken(request) === null) return sendError(response, 401, 'session_required', 'Sign in again.');
      return handleRpc(response, raw);
    }
    if (pathname === '/api/v1/events') {
      if (method !== 'GET') return sendError(response, 405, 'method_not_allowed', 'Use GET for the live event stream.');
      if (bearerToken(request) === null) return sendError(response, 401, 'session_required', 'Sign in again.');
      return startEvents(response);
    }
    if (pathname === '/api/v1/session/renew') {
      if (method !== 'POST') return sendError(response, 405, 'method_not_allowed', 'Use POST to renew the session.');
      if (bearerToken(request) === null) return sendError(response, 401, 'session_required', 'Sign in again.');
      const serverTime = Date.now();
      return sendJson(response, 200, { serverTime, expiresAt: serverTime + SESSION_LIFETIME_MS, renewalWindowSeconds: RENEWAL_WINDOW_SECONDS });
    }
    if (pathname === '/api/v1/logout') {
      if (method !== 'POST') return sendError(response, 405, 'method_not_allowed', 'Use POST to sign out.');
      const token = bearerToken(request);
      if (token === null) return sendError(response, 401, 'session_required', 'Sign in again.');
      tokens.delete(token);
      return sendJson(response, 200, {});
    }
    return sendError(response, 404, 'not_found', 'This fixture does not implement that path.');
  }

  const server = http.createServer((request, response) => {
    // The journal keeps the method and the path WITHOUT any query — never headers,
    // never bodies — so nothing a caller puts in a query reaches the journal either.
    journal.push({ method: request.method ?? '', path: (request.url ?? '').split('?')[0] });
    readBody(request)
      .then(raw => route(request, response, raw))
      .catch(error => {
        const tooLarge = error === BODY_TOO_LARGE;
        if (!response.headersSent) {
          sendJson(response, tooLarge ? 413 : 500, {
            error: {
              code: tooLarge ? 'body_too_large' : 'fixture_error',
              message: tooLarge ? 'The request body was too large for this fixture.' : 'The mock host failed to handle this request.',
            },
          });
        } else if (!response.writableEnded) {
          response.end();
        }
      });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => {
      server.removeListener('error', reject);
      resolve();
    });
    // Loopback only — the pattern the rakazo reference uses for its isolated backend.
    server.listen(port, '127.0.0.1');
  });

  const address = /** @type {{ address: string, port: number }} */ (server.address());
  selfUrl = `http://127.0.0.1:${address.port}`;

  async function close() {
    // Live SSE responses hold sockets open, so connections are destroyed explicitly.
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }

  return {
    url: selfUrl,
    port: address.port,
    /** Origin-bound by construction: `parseBoundLoginTicket(this, this.url)` reads it. */
    oauthCallbackUrl: `${selfUrl}/#login-ticket=${FIXTURE.oauthTicket}`,
    receipts: () => ({ ...receipts }),
    requests: journal,
    close,
  };
}

function parsePortArg(argv) {
  let port = 3110;
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--port') {
      port = Number(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    } else {
      throw new Error(`Unknown argument ${arg}. Use --port <0-65535>.`);
    }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port needs an integer between 0 and 65535.');
  return port;
}

/** CLI: `node mock-host.mjs [--port 3110]`. Prints no password, ticket or token. */
async function runCli() {
  const host = await startMockHost({ port: parsePortArg(process.argv) });
  console.log('LOOM Mock Host — SIMULATED fixture for iOS screenshots; no real provider is contacted.');
  console.log(`Listening at ${host.url} (127.0.0.1 only). Stop with Ctrl-C.`);
  console.log(`Password member: ${FIXTURE.identifier}; the password lives in FIXTURE and is never printed.`);
  console.log(`OAuth callback: ${host.url}/#login-ticket=<FIXTURE.oauthTicket — one-time, never printed>.`);
  const stop = () => {
    void host.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const invokedAs = process.argv[1] !== undefined ? pathToFileURL(process.argv[1]).href : null;
if (invokedAs === import.meta.url) {
  runCli().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
