/** Loom mobile transport for Host Web v6.
 *
 * Protocol authority: apps/web/src/client.ts in this worktree (HOST_WEB_PROTOCOL_VERSION,
 * #login, #authorized, #rpc, subscribe, #acceptSession). This module is a transport,
 * not a second implementation of the Host: reads return the Host's own RPC results,
 * and a write that cannot be confirmed is handed back to the caller with the exact
 * operation and params it was sent with.
 *
 * Rules kept from the web authority:
 * - every request is `redirect: 'error'`, `credentials: 'omit'`, `cache: 'no-store'`;
 * - login carries `protocolVersion` and is the only place a long-token credential is
 *   ever sent; a 401 `device_revoked` clears the pairing and retries the same explicit
 *   login exactly once, because the Host refuses a revoked claim without consuming a
 *   scan ticket;
 * - `#acceptSession` shape checks (token/clientId/editorProof are 64 lowercase hex,
 *   owner and editor identity cannot silently change under a live client);
 * - a 401 drops authentication only, and never invents a retry;
 * - `commands.reconcile` is the only way an unconfirmed write is ever settled.
 *
 * Deliberate limits for a phone:
 * - no automatic replay of any write, ever: an unknown command is returned to the
 *   caller as LoomCommandUnconfirmed carrying its original operation and params;
 * - renewal is explicit (`renew()`), never a background timer: the mobile shell is
 *   not a long-lived browser tab, so the caller decides when to ask the Host, and
 *   only inside the Host's own seven-day window;
 * - JSON replies are bounded so one Host cannot exhaust the app's memory.
 *
 * The durable device pairing is the only thing this module ever hands to storage,
 * and only through an injected origin-bound store (`options.deviceStore`): the
 * Session Bearer, the `ownerId`, the editor `clientId`/`proof` and a scan ticket
 * stay in memory for the life of one client.
 */

import { normalizeApiBase } from './endpoint.mjs';
import { normalizeDeviceLabel } from './device-store.mjs';
import { createComputerPort } from './computer.mjs';
import { InvalidationDecoder, SseLimitExceeded } from './sse.mjs';

export const HOST_WEB_PROTOCOL_VERSION = 6;

/** The Host mints 64 lowercase hex credentials; nothing else is ever presented. */
const HEX64 = /^[a-f0-9]{64}$/;
/** UUID v4, as minted by apps/desktop/src/shared/command-id.ts. */
const COMMAND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const RECONNECT_INITIAL_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
/** The Host's renewable lease, exactly as apps/web/src/client.ts accepts it. */
const RENEWAL_WINDOW_SECONDS = 7 * 24 * 60 * 60;
/** A failed renewal leaves a still-valid Session usable; the caller may ask again later. */
const RENEWAL_RETRY_MS = 60_000;

/**
 * @typedef {{ deployment: 'server' | 'personal', publicRegistration: boolean,
 * lockdownActive: boolean, ownerClaimRequired: boolean, ownerGithubBound: boolean,
 * allowMemberLogin: boolean, providers: { github: boolean, google: boolean },
 * ownerLogin: { github: boolean },
 * memberLogin: { password: boolean, github: boolean, google: boolean, inviteRequired: true } }} AuthStatus
 * @typedef {{ kind: 'server' | 'personal', status: AuthStatus } | { kind: 'legacy_host' } |
 * { kind: 'probe_error', message: string }} AuthProbeResult
 */

/**
 * An unauthenticated, origin-bound capability probe. Only 404 means old Host.
 * @param {string} apiBase
 * @param {{ fetch?: typeof globalThis.fetch, timeoutMs?: number }} [options]
 * @returns {Promise<AuthProbeResult>}
 */
export async function probeAuthStatus(apiBase, options = {}) {
  const invalid = () => /** @type {AuthProbeResult} */ ({ kind: 'probe_error', message: 'Cannot read server authentication status. Check the address, network and server version.' });
  const normalized = normalizeApiBase(apiBase);
  if (!normalized.ok) return invalid();
  const controller = new AbortController();
  let timer;
  try {
    const timeout = /** @type {Promise<never>} */ (new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, options.timeoutMs ?? 8000);
    }));
    return await Promise.race([(async () => {
      const response = await (options.fetch ?? globalThis.fetch)(`${normalized.url}/api/v1/auth/status`, {
        headers: { Origin: normalized.url }, redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: controller.signal,
      });
      if (response.redirected || (response.status >= 300 && response.status < 400)) return invalid();
      if (response.status === 404) return /** @type {AuthProbeResult} */ ({ kind: 'legacy_host' });
      if (response.status !== 200) return invalid();
      const text = await response.text();
      if (text.length > MAX_ERROR_BYTES) return invalid();
      const value = JSON.parse(text);
      const record = item => item !== null && typeof item === 'object' && !Array.isArray(item);
      const booleans = (item, keys) => record(item) && keys.every(key => typeof item[key] === 'boolean');
      if (!record(value) || !['server', 'personal'].includes(value.deployment) ||
          !booleans(value, ['publicRegistration', 'lockdownActive', 'ownerClaimRequired', 'ownerGithubBound', 'allowMemberLogin']) ||
          !booleans(value.providers, ['github', 'google']) || !booleans(value.ownerLogin, ['github']) ||
          !booleans(value.memberLogin, ['password', 'github', 'google']) || value.memberLogin.inviteRequired !== true) return invalid();
      return /** @type {AuthProbeResult} */ ({ kind: value.deployment, status: value });
    })(), timeout]);
  } catch {
    return invalid();
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export class LoomProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LoomProtocolError';
    this.code = code;
  }
}

export class LoomHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'LoomHttpError';
    this.status = status;
    this.code = code;
  }
}

/** A Core refusal: the Host answered and the answer was no. */
export class LoomRequestError extends Error {
  constructor(code, message, kind) {
    super(message);
    this.name = 'LoomRequestError';
    this.code = code;
    if (kind !== undefined) this.kind = kind;
  }
}

/** Sign-in is gone or was never established. The caller must show a login screen. */
export class LoomSessionRequired extends Error {
  constructor(message = 'The session has ended. Sign in again.') {
    super(message);
    this.name = 'LoomSessionRequired';
    this.code = 'session_required';
  }
}

/**
 * The Host may or may not have recorded this write. It is NOT a failure and it is
 * NOT retried: pass the carried operation and params to `reconcile()`.
 */
export class LoomCommandUnconfirmed extends Error {
  constructor(code, operation, params, cause) {
    super('The server did not confirm this action. Check the original command before trying again.');
    this.name = 'LoomCommandUnconfirmed';
    this.code = 'command_unconfirmed';
    this.operation = operation;
    this.params = params;
    if (cause !== undefined) this.cause = cause;
  }
}

/** A UUID v4 command id, the only id `commands.reconcile` will recognise. */
export function newCommandId() {
  const source = globalThis.crypto;
  if (source?.randomUUID) return source.randomUUID();
  if (!source?.getRandomValues) throw new LoomProtocolError('no_secure_random', 'This device has no secure random source.');
  const bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `'connecting' | 'live' | 'offline' | 'unauthenticated'`. */
export const CONNECTION_STATES = Object.freeze(['connecting', 'live', 'offline', 'unauthenticated']);

const EMPTY_MESSAGE_EXECUTION = 'Thread attachment-only message';

export class LoomMobileClient {
  #origin;
  #fetch;
  #state = 'connecting';
  #stateListeners = new Set();
  #token = null;
  #ownerId = null;
  #editor = null;
  #deviceId = null;
  #deviceLabel = null;
  #deviceStore = null;
  #deviceRead = null;
  #expiresAt = null;
  #localExpiry = null;
  #renewalWindow = RENEWAL_WINDOW_SECONDS * 1000;
  #renewal = null;
  #retryRenewalAt = 0;
  #lastEventId = null;
  #inFlight = new Set();
  #lifetime = new AbortController();

  /**
   * @param origin a normalized origin, e.g. `https://host.example:8443`.
   * @param options `{ fetch, deviceStore, deviceLabel }`: an injected transport, an
   *   origin-bound pairing store, and this phone's display label. Only a client that
   *   can remember its pairing ever names itself; without a store the request shape
   *   is byte-identical to a plain v6 login.
   */
  constructor(origin, options = {}) {
    const normalized = normalizeApiBase(origin);
    if (!normalized.ok) throw new LoomProtocolError('invalid_origin', normalized.error);
    // The origin is a trust anchor: it must not be silently rewritten.
    if (normalized.url !== origin) throw new LoomProtocolError('invalid_origin', 'Use the server address exactly as normalized, with no trailing slash.');
    const fetcher = options && typeof options === 'object' && options.fetch !== undefined ? options.fetch : globalThis.fetch;
    if (typeof fetcher !== 'function') throw new LoomProtocolError('invalid_fetcher', 'A fetch implementation is required.');
    const deviceStore = options && typeof options === 'object' && options.deviceStore !== undefined && options.deviceStore !== null ? options.deviceStore : null;
    if (deviceStore !== null && (typeof deviceStore.read !== 'function' || typeof deviceStore.write !== 'function' || typeof deviceStore.clear !== 'function')) {
      throw new LoomProtocolError('invalid_device_store', 'A device store needs read, write and clear.');
    }
    this.#origin = origin;
    this.#fetch = fetcher;
    this.#deviceStore = deviceStore;
    // The label is a display aid for the Host's device list, and only a client that
    // can remember its pairing has anything to label.
    if (deviceStore !== null) this.#deviceLabel = normalizeDeviceLabel(options.deviceLabel);
  }

  get origin() {
    return this.#origin;
  }

  get connectionState() {
    return this.#state;
  }

  /** True while a Session is held. Never implies the connection is live. */
  get authenticated() {
    return this.#token !== null;
  }

  get ownerId() {
    return this.#ownerId;
  }

  /** Present once the Host has confirmed this device; only ever a display aid. */
  get deviceId() {
    return this.#deviceId;
  }

  /** The Session expiry as the Host last stated it. Null when the Host sent no
   * lifetime, which also means this Host cannot be renewed. */
  get expiresAt() {
    return this.#expiresAt;
  }

  onConnectionChanged(listener) {
    this.#stateListeners.add(listener);
    return () => { this.#stateListeners.delete(listener); };
  }

  /** Own-token login. The credential is sent once, to /api/v1/login, over this origin only. */
  async login(ownerToken) {
    if (typeof ownerToken !== 'string' || !ownerToken.trim()) throw new LoomProtocolError('invalid_token', 'Enter the login token shown by the Host.');
    if (ownerToken.length > 512) throw new LoomProtocolError('invalid_token', 'That login token is too long.');
    return this.#login('login', { administratorToken: ownerToken });
  }

  /** One-time scan ticket. The Host mints 64 lowercase hex characters. */
  async loginTicket(ticket) {
    if (typeof ticket !== 'string' || !HEX64.test(ticket)) throw new LoomProtocolError('invalid_ticket', 'That login ticket is invalid. Generate a new QR code.');
    return this.#login('login-ticket', { ticket });
  }

  /** Member credentials are sent exactly once, only to this client's bound origin. */
  async loginWithPassword(identifier, password) {
    if (typeof identifier !== 'string' || !identifier.trim() || typeof password !== 'string' || !password) {
      throw new LoomProtocolError('invalid_credentials', 'Enter your account or email and password.');
    }
    try {
      const response = await this.#fetch(`${this.#origin}/api/v1/auth/login`, {
        method: 'POST', headers: { Origin: this.#origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, password }), redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: this.#lifetime.signal,
      });
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        throw new LoomProtocolError('auth_redirect', 'Server sign-in refused a redirect. Check the server address.');
      }
      if (response.status !== 200) {
        const message = response.status === 401 ? 'Account or password was not accepted.'
          : response.status === 403 ? 'Member sign-in is not allowed. Check the invitation or server access policy.'
          : response.status === 429 ? 'Too many sign-in attempts. Try again later.'
          : 'Server sign-in did not complete. Try again later.';
        throw new LoomHttpError(response.status, 'password_login_failed', message);
      }
      const body = await this.#readJson(response, MAX_ERROR_BYTES);
      if (!body || typeof body.ticket !== 'string' || !HEX64.test(body.ticket)) {
        throw new LoomProtocolError('invalid_ticket', 'The server returned an invalid login ticket.');
      }
      return await this.loginTicket(body.ticket);
    } catch (error) {
      if (error instanceof LoomHttpError && error.code === 'password_login_failed') throw error;
      if (error instanceof LoomProtocolError && ['auth_redirect', 'invalid_ticket'].includes(error.code)) throw error;
      throw new LoomProtocolError('password_login_failed', 'Server sign-in did not complete. Check the network and server version.');
    }
  }

  async #login(path, credential) {
    this.#forgetAuthentication();
    // The pairing this phone already has with this origin, if any. Read once per
    // client, before the first wire call, so the Host recognises the device row.
    await this.#readStoredDevice();
    let resumeEditor = this.#editor;
    let retriedRevokedDevice = false;
    for (;;) {
      const body = {
        protocolVersion: HOST_WEB_PROTOCOL_VERSION,
        ...credential,
        ...(this.#deviceId ? { deviceId: this.#deviceId } : {}),
        ...(this.#deviceLabel ? { deviceLabel: this.#deviceLabel } : {}),
        ...(resumeEditor ? { editor: { clientId: resumeEditor.clientId, proof: resumeEditor.proof } } : {}),
      };
      const response = await this.#fetch(`${this.#origin}/api/v1/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: this.#lifetime.signal,
      });
      if (!response.ok) {
        const failure = await this.#errorBody(response);
        if (response.status === 401 && failure?.code === 'editor_resume_denied' && resumeEditor) {
          resumeEditor = null;
          this.#editor = null;
          continue;
        }
        if (response.status === 401 && failure?.code === 'device_revoked') {
          await this.#forgetDevice();
          // The Host refuses a revoked claim without consuming the scan ticket, so
          // this same explicit login can immediately continue as a new device.
          if (!retriedRevokedDevice) { retriedRevokedDevice = true; continue; }
          throw new LoomSessionRequired('This device was signed out by the Host. Sign in again; scanning the code registers a new device.');
        }
        throw this.#loginError(response.status, failure, path);
      }
      const session = await this.#readJson(response);
      await this.#acceptSession(session);
      return this.#sessionSummary();
    }
  }

  async logout() {
    if (!this.#token) {
      this.#clearSession();
      return;
    }
    try {
      await this.#request('logout', { method: 'POST' });
    } catch (error) {
      if (error instanceof LoomSessionRequired) return; // already cleared by the 401 path
      throw error;
    }
    this.#clearSession();
  }

  /**
   * Asks the Host for a new Session lifetime. Explicit on purpose: nothing here
   * renews in the background, and an ordinary request never renews on its own.
   *
   * Returns false — without touching the wire — when there is nothing to do: no
   * lifetime was ever stated (an older Host), the Session is still outside the
   * Host's seven-day window, or a failed attempt is still cooling down. A 200 moves
   * this client's expiry; a 401 is the same terminal answer as any other request
   * (authentication is dropped, editing identity is kept), and the same client may
   * not ask again for a minute.
   */
  async renew() {
    if (!this.#token) throw new LoomSessionRequired('Sign in first.');
    if (this.#localExpiry === null) return false;
    if (this.#localExpiry - Date.now() > this.#renewalWindow) return false;
    if (Date.now() < this.#retryRenewalAt) return false;
    // One renewal at a time: a second caller joins the attempt already in flight.
    if (this.#renewal !== null) return this.#renewal;
    const renewal = (async () => {
      try {
        const response = await this.#request('session/renew', { method: 'POST' });
        const timing = await this.#readJson(response);
        // The phone's clock never decides what the Host will say: whatever lifetime
        // comes back is the Host's answer, and a malformed one is refused outright.
        this.#acceptTiming(timing);
        // A 200 that states no lifetime changed nothing this client can use.
        return this.#expiresAt !== null;
      } catch (error) {
        this.#retryRenewalAt = Date.now() + RENEWAL_RETRY_MS;
        throw error;
      }
    })();
    this.#renewal = renewal;
    try { return await renewal; } finally { if (this.#renewal === renewal) this.#renewal = null; }
  }

  /**
   * The navigation snapshot, returned raw. The Host's reply is the grouped v3
   * document itself — `{ schemaVersion: 3, throughGlobalSequence, quickChat,
   * projects }` (packages/contracts NavigationSnapshot) — and is not reshaped here.
   * `params` is `NavigationSnapshotRequest` (`groupLimits`, `groupKeys`), passed
   * through unchanged.
   */
  async listThreads(params = {}) {
    return this.#rpc('navigation.snapshot', params);
  }

  /**
   * Rows for specific threads: `navigation.threads` with `{ threadIds }`, answering
   * the Host's own `{ throughGlobalSequence, groupKeys, threads }`.
   */
  async getThreadsByIds(threadIds) {
    return this.#rpc('navigation.threads', { threadIds: threadIdList(threadIds) });
  }

  /** Open one thread; the Host decides the projection. */
  async openThread(params) {
    return this.#rpc('threads.open', params);
  }

  /** One page of messages. */
  async getMessages(params) {
    return this.#rpc('thread.messages.page', params);
  }

  /**
   * Send one message. The payload is the Host's `thread.messages.send` params
   * (see apps/desktop/src/renderer/src/loom-native/service.ts threadMessageSendParams);
   * absent optional fields are filled with the same defaults the desktop uses, and
   * everything supplied is sent verbatim.
   */
  async sendMessage(params) {
    return this.#command('thread.messages.send', sendMessageParams(params));
  }

  /** Resolve one pending approval; payload matches room-service.ts roomPermissionParams. */
  async resolveApproval(params) {
    return this.#command('action.approvals.resolve', approvalParams(params));
  }

  /**
   * The Pi dialogs this Session is waiting for a person on (`pi.extensionUi.pending`),
   * returned raw. `threadId` is passed only when one is named, so the Host filters the list
   * itself; `readPiQuestions` verifies whatever comes back before a screen renders it.
   */
  async listPiQuestions(threadId) {
    return this.#rpc('pi.extensionUi.pending', typeof threadId === 'string' && threadId !== '' ? { threadId } : {});
  }

  /**
   * Answer one pending Pi dialog. The body is the closed `piAnswerParams` contract and an
   * answer is never retried: a dialog is single-use on the Host, so an unknown outcome is
   * reported to the caller instead of being sent twice.
   */
  async respondPiQuestion(question, answer) {
    return this.#rpc('pi.extensionUi.respond', piAnswerParams(question, answer));
  }

  /**
   * Ask the Host what happened to one command: `{ operation, params }`.
   * Returns `{ state: 'unknown' }` while the Host cannot say, which is not a failure.
   */
  async reconcile(params, legacyParams) {
    const request = reconcileRequest(params, legacyParams);
    let receipt;
    try {
      receipt = await this.#rpc('commands.reconcile', request);
    } catch (error) {
      // A lookup that cannot complete leaves the command unknown; it never marks it failed.
      if (error instanceof LoomSessionRequired) throw error;
      return { state: 'unknown', error };
    }
    if (!receipt || (receipt.state !== 'unknown' && receipt.state !== 'recorded')) return { state: 'unknown' };
    const commandId = request.params?.commandId;
    if (receipt.state === 'unknown') return { state: 'unknown' };
    if (typeof commandId === 'string') this.#inFlight.delete(commandId);
    if (receipt.error) return { state: 'recorded', error: { code: String(receipt.error.code ?? 'request_failed'), message: receipt.error.message, kind: receipt.error.kind } };
    return { state: 'recorded', result: receipt.result };
  }

  /**
   * Forgets an unconfirmed command so its id may be reused for an explicit new attempt.
   * This only drops the local "still being confirmed" guard: nothing is resent, and the
   * original write still has to be settled by `reconcile` if the caller wants to know.
   */
  forgetUnconfirmed(commandId) {
    if (typeof commandId !== 'string' || !commandId) return false;
    return this.#inFlight.delete(commandId);
  }

  /**
   * Live invalidations. `onInvalidate` receives the Host's own flags plus `resync`
   * after an epoch rotation or a Host snapshot; `onState` receives every connection
   * state. Returns the cleanup that closes the connection for good.
   */
  subscribe(onInvalidate, onState) {
    if (typeof onInvalidate !== 'function') throw new LoomProtocolError('invalid_listener', 'subscribe needs an invalidate listener.');
    const controller = new AbortController();
    const signal = AbortSignal.any ? AbortSignal.any([controller.signal, this.#lifetime.signal]) : controller.signal;
    const unsubscribe = typeof onState === 'function' ? this.onConnectionChanged(() => onState(this.#state)) : () => {};
    if (typeof onState === 'function') onState(this.#state);
    const run = async () => {
      let retry = RECONNECT_INITIAL_MS;
      while (!signal.aborted) {
        let reader;
        try {
          const lastEventId = this.#lastEventId;
          const response = await this.#request('events', {
            signal,
            // The Host compares the cursor's epoch before its sequence, so the
            // cursor travels unchanged; no cursor means a full snapshot.
            ...(lastEventId ? { headers: { 'Last-Event-ID': lastEventId } } : {}),
          }, { stream: true });
          if (signal.aborted) { await response.body?.cancel().catch(() => undefined); return; }
          if (!response.body) throw new LoomProtocolError('stream_unavailable', 'The live connection is unavailable.');
          reader = response.body.getReader();
          const decoder = new TextDecoder();
          const frames = new InvalidationDecoder();
          this.#setState('live');
          retry = RECONNECT_INITIAL_MS;
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            if (frames.push(decoder.decode(value, { stream: true }))) {
              // A frame that frames no cursor (resync, id-less invalidate) leaves
              // the resume point this connection already knows untouched.
              const cursor = frames.cursor();
              if (cursor) this.#lastEventId = cursor;
              // An epoch rotation renumbers every sequence: whatever this client
              // holds is stale even when no frame was lost, so ask for a refresh.
              const rotated = frames.takeRotation();
              const changes = frames.takeChanges();
              onInvalidate({
                resync: rotated || changes.some(change => change.resync),
                ...(changes.some(change => change.referencesChanged) ? { referencesChanged: true } : {}),
                ...(changes.some(change => change.notificationsChanged) ? { notificationsChanged: true } : {}),
                ...(changes.some(change => change.tasksChanged) ? { tasksChanged: true } : {}),
                ...(changes.some(change => change.teamsChanged) ? { teamsChanged: true } : {}),
                messages: changes.flatMap(change => change.messages ?? []),
              });
            }
          }
        } catch (error) {
          if (error instanceof LoomSessionRequired) { this.#setState('unauthenticated'); return; }
          if (signal.aborted) return;
          // A bounded-frame violation drops this connection; the cursor keeps the
          // next attempt honest and no frame is ever replayed from memory.
          if (!(error instanceof SseLimitExceeded)) this.#setState('offline');
        } finally {
          await reader?.cancel().catch(() => undefined);
          reader?.releaseLock();
        }
        if (signal.aborted) return;
        if (this.#state !== 'unauthenticated') this.#setState('offline');
        await new Promise(resolve => {
          const wake = () => { clearTimeout(timer); signal.removeEventListener('abort', wake); resolve(); };
          const timer = setTimeout(wake, retry);
          signal.addEventListener('abort', wake, { once: true });
        });
        retry = Math.min(retry * 2, RECONNECT_MAX_MS);
      }
    };
    void run();
    return () => { unsubscribe(); controller.abort(); };
  }

  // ---- nodes and their screens -----------------------------------------

  /**
   * Every execution node this Session's tenant holds, exactly as the Host lists it
   * (`GET /api/v1/nodes` → `ExecutionNodeList`). Rows are handed over untouched:
   * `status` and `computer.advertised` are the Host's own facts, and this module never
   * infers one from another.
   */
  async listNodes() {
    return this.#readJson(await this.#request('nodes'));
  }

  /**
   * A `ComputerPort` for one paired node (`/api/v1/computer/nodes/{nodeId}/…`), shaped like
   * `apps/desktop/src/renderer/src/loom-native/host-services.ts ComputerPort`.
   *
   * Every call rides this client's own transport, so the Session Bearer, the 401 rule,
   * `redirect: 'error'`, `credentials: 'omit'`, the bounded reply read and this client's
   * lifetime abort are the same ones every other mobile request uses. There is no second
   * session, no second credential and no retry.
   */
  remoteComputer(nodeId) {
    const send = (path, body, signal) => this.#request(path, {
      method: 'POST',
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    return createComputerPort({
      nodeId,
      request: {
        json: async (path, body, signal) => this.#readJson(await send(path, body, signal)),
        raw: (path, body, signal) => send(path, body, signal),
      },
    });
  }

  // ---- transport -------------------------------------------------------

  async #command(operation, params) {
    const commandId = params.commandId;
    if (this.#inFlight.has(commandId)) throw new LoomProtocolError('command_in_flight', 'That command is still being confirmed.');
    this.#inFlight.add(commandId);
    try {
      const result = await this.#rpc(operation, params);
      this.#inFlight.delete(commandId);
      return result;
    } catch (error) {
      if (error instanceof LoomSessionRequired) {
        // Not admitted: no receipt exists for a request the Host never accepted.
        this.#inFlight.delete(commandId);
        throw error;
      }
      if (error instanceof LoomRequestError) {
        // A Core refusal can still arrive after a commit, so ask for the receipt
        // before calling it failed.
        const receipt = await this.#receipt(operation, params);
        if (receipt.state === 'unknown') throw new LoomCommandUnconfirmed('unknown', operation, params, error);
        this.#inFlight.delete(commandId);
        if (receipt.error) throw new LoomRequestError(receipt.error.code, receipt.error.message, receipt.error.kind);
        return receipt.result;
      }
      // Transport, bound or unknown-protocol failure: never resend, hand it back.
      throw new LoomCommandUnconfirmed('unknown', operation, params, error);
    }
  }

  async #receipt(operation, params) {
    try {
      const receipt = await this.#rpc('commands.reconcile', { operation, params });
      if (!receipt || (receipt.state !== 'recorded' && receipt.state !== 'unknown')) return { state: 'unknown' };
      if (receipt.state === 'recorded' && receipt.error) {
        return { state: 'recorded', error: { code: String(receipt.error.code ?? 'request_failed'), message: receipt.error.message, kind: receipt.error.kind } };
      }
      return receipt.state === 'recorded' ? { state: 'recorded', result: receipt.result } : { state: 'unknown' };
    } catch (error) {
      if (error instanceof LoomSessionRequired) throw error;
      return { state: 'unknown' };
    }
  }

  async #rpc(operation, params) {
    const response = await this.#request('request', { method: 'POST', body: JSON.stringify({ operation, params }) });
    const body = await this.#readJson(response);
    if (body && body.error) throw new LoomRequestError(String(body.error.code ?? 'request_failed'), body.error.message, body.error.kind);
    return body ? body.result : undefined;
  }

  async #request(path, options = {}, { stream = false } = {}) {
    if (!this.#token) throw new LoomSessionRequired('Sign in first.');
    const headers = {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
      ...(stream ? { Accept: 'text/event-stream' } : { Accept: 'application/json' }),
      Authorization: `Bearer ${this.#token}`,
    };
    let response;
    try {
      response = await this.#fetch(`${this.#origin}/api/v1/${path}`, {
        method: options.method ?? 'GET',
        headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(options.signal ? { signal: options.signal } : { signal: this.#lifetime.signal }),
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
      });
    } catch (error) {
      if (!options.signal?.aborted && path !== 'events') this.#setState('offline');
      throw error;
    }
    if (response.status === 401) {
      const failure = await this.#errorBody(response);
      // `device_revoked` is terminal for this device identity: clear only the id,
      // then the authentication, so the next login registers a new device.
      if (failure?.code === 'device_revoked') await this.#forgetDevice();
      this.#clearSession();
      throw new LoomSessionRequired(failure?.code === 'device_revoked'
        ? 'This device was signed out by the Host. Sign in again.'
        : 'The session has ended. Sign in again.');
    }
    if (!response.ok) {
      const failure = await this.#errorBody(response);
      throw new LoomHttpError(response.status, failure?.code ?? 'connection_unavailable', failure?.message ?? `Request failed (${response.status}).`);
    }
    return response;
  }

  async #errorBody(response) {
    try {
      const body = await this.#readJson(response, MAX_ERROR_BYTES);
      if (!body || typeof body !== 'object') return null;
      const error = body.error;
      if (!error || typeof error !== 'object') return null;
      return { code: typeof error.code === 'string' ? error.code : null, message: typeof error.message === 'string' ? error.message : null };
    } catch {
      return null;
    }
  }

  async #readJson(response, limit = MAX_JSON_BYTES) {
    const body = response.body;
    // A streaming body is read with its size checked before it is parsed.
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      const chunks = [];
      let received = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > limit) {
          await reader.cancel().catch(() => undefined);
          throw new LoomProtocolError('response_too_large', 'The server reply was larger than this app accepts.');
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      if (received === 0) return null;
      return JSON.parse(new TextDecoder().decode(bytes));
    }
    // Some fetch implementations (or test doubles) hand back a body with no reader.
    // The text is still bounded by its byte size before any parse happens.
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (typeof text !== 'string') return null;
      const bytes = new TextEncoder().encode(text).byteLength;
      if (bytes > limit) throw new LoomProtocolError('response_too_large', 'The server reply was larger than this app accepts.');
      return text === '' ? null : JSON.parse(text);
    }
    return null;
  }

  // ---- session ---------------------------------------------------------

  async #acceptSession(session) {
    if (!session || typeof session !== 'object') throw new LoomProtocolError('invalid_session', 'The server reply was not a session.');
    if (session.protocolVersion !== HOST_WEB_PROTOCOL_VERSION) {
      throw new LoomProtocolError('protocol_mismatch', 'This Host speaks a different protocol version. Use a matching Host and app.');
    }
    if (typeof session.token !== 'string' || !HEX64.test(session.token)) throw new LoomProtocolError('invalid_session', 'The session reply was invalid.');
    if (typeof session.clientId !== 'string' || !HEX64.test(session.clientId)
      || typeof session.editorProof !== 'string' || !HEX64.test(session.editorProof)
      || typeof session.ownerId !== 'string' || !session.ownerId) {
      throw new LoomProtocolError('invalid_session', 'The editor identity in the session reply was invalid.');
    }
    if (this.#ownerId !== null && this.#ownerId !== session.ownerId) {
      throw new LoomProtocolError('owner_changed', 'This server belongs to a different owner now. Sign in again.');
    }
    if (this.#editor !== null && this.#editor.clientId !== session.clientId) {
      throw new LoomProtocolError('editor_changed', 'The Host handed this app a different editor identity.');
    }
    if (session.deviceId !== undefined && session.deviceId !== null && session.deviceId !== '' && !HEX64.test(session.deviceId)) {
      throw new LoomProtocolError('invalid_session', 'The device identity in the session reply was invalid.');
    }
    this.#acceptTiming(session);
    this.#editor = { clientId: session.clientId, proof: session.editorProof };
    this.#ownerId = session.ownerId;
    this.#token = session.token;
    if (typeof session.deviceId === 'string' && HEX64.test(session.deviceId)) this.#deviceId = session.deviceId;
    this.#setState('live');
    await this.#rememberDevice();
  }

  /** The Host is authoritative for the Session's lifetime, so only its own numbers
   * are accepted. A Host that sends none is usable but cannot be renewed. */
  #acceptTiming(session) {
    if (session.expiresAt === undefined && session.serverTime === undefined) {
      this.#expiresAt = null;
      this.#localExpiry = null;
      return;
    }
    if (!Number.isSafeInteger(session.expiresAt) || !Number.isSafeInteger(session.serverTime)
      || session.expiresAt <= session.serverTime || session.renewalWindowSeconds !== RENEWAL_WINDOW_SECONDS) {
      throw new LoomProtocolError('invalid_session', 'The Session lifetime in the reply was invalid.');
    }
    this.#expiresAt = session.expiresAt;
    // Measured against the Host's own clock, so a wrong phone clock cannot invent a
    // renewal window that the Host never granted.
    this.#localExpiry = Date.now() + session.expiresAt - session.serverTime;
    this.#renewalWindow = session.renewalWindowSeconds * 1000;
  }

  /** Reads this origin's durable pairing once per client. A failed read is a new
   * device, never a sign-in failure. */
  async #readStoredDevice() {
    if (this.#deviceStore === null) return;
    if (this.#deviceRead === null) {
      this.#deviceRead = (async () => {
        let stored = null;
        try { stored = await this.#deviceStore.read(this.#origin); } catch { return; }
        // Already confirmed in this client: the live pairing outranks storage.
        if (this.#deviceId !== null) return;
        if (!stored || stored.origin !== this.#origin || !HEX64.test(stored.deviceId)) return;
        this.#deviceId = stored.deviceId;
        // The phone's own current label wins over the one written last time.
        if (this.#deviceLabel === null) this.#deviceLabel = normalizeDeviceLabel(stored.label);
      })();
    }
    await this.#deviceRead;
  }

  /** Persists the Host-authoritative pairing id. A failed write cannot fail a
   * sign-in: the next one simply registers a new device row. */
  async #rememberDevice() {
    if (this.#deviceStore === null || this.#deviceId === null) return;
    try { await this.#deviceStore.write(this.#origin, this.#deviceId, this.#deviceLabel); } catch { /* recoverable */ }
  }

  #sessionSummary() {
    return {
      ownerId: this.#ownerId,
      ...(this.#deviceId ? { deviceId: this.#deviceId } : {}),
      expiresAt: this.#expiresAt,
    };
  }

  /** `device_revoked` is terminal for this device identity: drop the id in memory
   * and clear only that row, so the next sign-in registers a new device. The label
   * is this phone's own name, not part of the revoked identity, so it stays. */
  async #forgetDevice() {
    const deviceId = this.#deviceId;
    this.#deviceId = null;
    if (this.#deviceStore === null) return;
    try { await this.#deviceStore.clear(this.#origin, deviceId ?? undefined); } catch { /* already unusable */ }
  }

  /** Drops authentication only. The editor identity is editing data, not a
   * credential: it survives a 401 so the same draft can resume on the next login,
   * exactly as the web client keeps it. */
  #forgetAuthentication() {
    this.#token = null;
    this.#expiresAt = null;
    this.#localExpiry = null;
    this.#renewal = null;
    this.#retryRenewalAt = 0;
    this.#lastEventId = null;
    this.#inFlight.clear();
  }

  #clearSession() {
    this.#forgetAuthentication();
    this.#setState('unauthenticated');
  }

  #setState(state) {
    if (this.#state === state) return;
    this.#state = state;
    for (const listener of this.#stateListeners) listener();
  }

  #loginError(status, failure, path) {
    if (status === 409) return new LoomProtocolError('protocol_mismatch', 'This Host and app are on different protocol versions.');
    if (status === 429) return new LoomHttpError(status, failure?.code ?? 'login_limited', 'Sign-in is rate limited. Wait a moment and retry.');
    if (status >= 500) return new LoomHttpError(status, failure?.code ?? 'host_unavailable', 'The server is temporarily unavailable. Retry shortly.');
    if (path === 'login-ticket') {
      return new LoomHttpError(status, failure?.code ?? 'ticket_rejected', 'Scan sign-in did not complete. The QR code may have expired or been used; generate a new one on the Host.');
    }
    return new LoomHttpError(status, failure?.code ?? 'token_rejected', 'That login token was refused. Check it and retry.');
  }
}

// ---- payload contracts -------------------------------------------------

/**
 * `thread.messages.send` params, exactly the shape crates/loom-core SendThreadMessageParams
 * accepts: `#[serde(deny_unknown_fields)]` with `content: ComposerDocument`. So `content`
 * is always the v2 document `{ version: 2, segments }` here — never a bare string — and
 * `recipientAgentId` is never on the wire (the Host denies that field outright).
 *
 * A plain string is converted to one text segment; an existing v2 document is validated
 * and passed through untouched, so atoms (member / thread / mission / skill) survive.
 */
export function sendMessageParams(input) {
  if (!input || typeof input !== 'object') throw new LoomProtocolError('invalid_payload', 'A message needs a thread and content.');
  const commandId = requireCommandId(input.commandId);
  const threadId = requireId(input.threadId, 'threadId');
  if (input.recipientAgentId !== undefined) {
    // The Host's params deny unknown fields: addressing a member is a document atom, not a field.
    throw new LoomProtocolError('invalid_payload', 'A message cannot name a recipient here; address a member inside the content document.');
  }
  const content = composerDocument(input.content === undefined ? '' : input.content);
  const text = composerText(content);
  const sourceAttachments = input.sourceAttachments === undefined ? [] : input.sourceAttachments;
  if (!Array.isArray(sourceAttachments)) throw new LoomProtocolError('invalid_payload', 'Attachments must be a list.');
  const quotes = input.quotes === undefined ? [] : input.quotes;
  if (!Array.isArray(quotes)) throw new LoomProtocolError('invalid_payload', 'Quotes must be a list.');
  const replyToThreadMessageId = input.replyToThreadMessageId === undefined ? null : input.replyToThreadMessageId;
  if (replyToThreadMessageId !== null && (typeof replyToThreadMessageId !== 'string' || !replyToThreadMessageId)) {
    throw new LoomProtocolError('invalid_payload', 'The reply target was invalid.');
  }
  if (text.trim() === '' && sourceAttachments.length === 0) {
    throw new LoomProtocolError('invalid_payload', 'Enter a message or add an attachment.');
  }
  const execution = input.execution === undefined
    ? { taskId: null, purpose: text.trim() || EMPTY_MESSAGE_EXECUTION, completionRole: 'required' }
    : input.execution;
  if (!execution || typeof execution !== 'object' || execution.completionRole !== 'required'
    || typeof execution.purpose !== 'string' || !execution.purpose.trim()
    || (execution.taskId !== null && typeof execution.taskId !== 'string')) {
    throw new LoomProtocolError('invalid_payload', 'The message execution block was invalid.');
  }
  const deliveryMode = input.deliveryMode === undefined ? 'start' : input.deliveryMode;
  const steerTargets = input.steerTargets === undefined ? [] : input.steerTargets;
  if (!Array.isArray(steerTargets)) throw new LoomProtocolError('invalid_payload', 'Steer targets must be a list.');
  return {
    commandId,
    threadId,
    content,
    sourceAttachments,
    quotes,
    replyToThreadMessageId,
    execution,
    deliveryMode,
    steerTargets,
  };
}

/** ComposerDocument v2 (`camp_content.rs`): `{ version: 2, segments }`, kind-tagged snake_case. */
export const COMPOSER_DOCUMENT_VERSION = 2;

/** A string becomes one text segment; a v2 document is validated and returned as given. */
export function composerDocument(content) {
  if (typeof content === 'string') {
    return { version: COMPOSER_DOCUMENT_VERSION, segments: content === '' ? [] : [{ kind: 'text', text: content }] };
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new LoomProtocolError('invalid_payload', 'Message content must be text or a composer document.');
  }
  if (content.version !== COMPOSER_DOCUMENT_VERSION) {
    throw new LoomProtocolError('invalid_payload', 'Message content must be a version 2 composer document.');
  }
  if (!Array.isArray(content.segments)) throw new LoomProtocolError('invalid_payload', 'A composer document needs segments.');
  for (const segment of content.segments) {
    if (!segment || typeof segment !== 'object') throw new LoomProtocolError('invalid_payload', 'A composer segment was invalid.');
    if (segment.kind === 'text') {
      if (typeof segment.text !== 'string') throw new LoomProtocolError('invalid_payload', 'A text segment needs text.');
    } else if (segment.kind === 'atom') {
      if (!segment.atom || typeof segment.atom !== 'object' || typeof segment.atom.type !== 'string' || !segment.atom.type) {
        throw new LoomProtocolError('invalid_payload', 'An atom segment needs a typed atom.');
      }
    } else {
      // The Host's ComposerSegment is an internally tagged enum with deny_unknown_fields.
      throw new LoomProtocolError('invalid_payload', 'A composer segment must be text or an atom.');
    }
  }
  return content;
}

/** The document's text projection, which is what a purpose is derived from. */
export function composerText(document) {
  return document.segments
    .filter(segment => segment.kind === 'text')
    .map(segment => segment.text)
    .join('\n');
}

/** `action.approvals.resolve` params, exactly as roomPermissionParams composes them. */
export function approvalParams(input) {
  if (!input || typeof input !== 'object') throw new LoomProtocolError('invalid_payload', 'An approval decision needs a target.');
  const commandId = requireCommandId(input.commandId);
  const threadId = requireId(input.threadId, 'threadId');
  const approvalId = requireId(input.approvalId, 'approvalId');
  const optionId = requireId(input.optionId, 'optionId');
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new LoomProtocolError('invalid_payload', 'This approval needs the version it was read at.');
  }
  const reason = input.reason === undefined ? `The owner chose option ${optionId}.` : input.reason;
  if (typeof reason !== 'string' || !reason.trim()) throw new LoomProtocolError('invalid_payload', 'A decision reason is required.');
  return { commandId, threadId, approvalId, expectedVersion: input.expectedVersion, optionId, reason };
}

// ---- Pi dialogs --------------------------------------------------------

/**
 * The closed dialog methods the Host parses (`ExtensionUiRequest::parse`,
 * crates/loom-core/src/pi/extension_ui.rs).
 */
export const PI_QUESTION_METHODS = Object.freeze(['select', 'input', 'editor', 'confirm']);

/**
 * One question as this app may show it, so a TypeScript screen narrows `ok` exactly as it
 * does for `ReadResult` in `session-context.tsx` (the same reason `computer.mjs` states its
 * reader shapes).
 *
 * @typedef {{ threadId: string, agentRunId: string, executionEpoch: number,
 * hostInstanceId: string, agentId: string | null, status: string,
 * request: { id: string, method: string, title: string, options: string[],
 * message: string | null, placeholder: string | null, prefill: string | null } }} PiQuestionView
 */

/**
 * One question's identity: the Host instance, the run, its execution epoch and the dialog's
 * own id — the same four fields the desktop's `questionKey` dedupes by
 * (apps/desktop/src/renderer/src/loom-native/pi-questions.ts:16-18). Two listings that name
 * the same four are one question, so it can never be shown or answered twice.
 */
export function piQuestionKey(question) {
  const source = question !== null && typeof question === 'object' ? question : {};
  const request = source.request !== null && typeof source.request === 'object' ? source.request : {};
  return JSON.stringify([source.hostInstanceId, source.agentRunId, source.executionEpoch, request.id]);
}

/**
 * Why a listed question can no longer be answered, or `null` while it can. The rule is the
 * reference's `factoryQuestionUnavailable`
 * (reference/mikka-current/hooks/use-factory-questions.ts:48-53): `open`/`waiting_user` (and
 * the Pi Host's own `waiting_for_user`) are answerable, `expired` is its own answer, and
 * every other status is closed. An unknown status is never guessed to be answerable, so no
 * answer is ever composed for it.
 */
export function piQuestionUnavailable(status) {
  if (status === 'waiting_for_user' || status === 'open' || status === 'waiting_user') return null;
  if (typeof status !== 'string' || status === '') return 'This question cannot be answered, so nothing was sent.';
  return status === 'expired'
    ? 'This question expired before it was answered, so nothing was sent.'
    : 'This question was already closed on the Host, so nothing was sent.';
}

/**
 * The one gate every Pi answer goes through before it is composed: a question that expired or
 * closed, one this screen already answered, and one the Host's latest read no longer lists
 * are refused here. `view` is `{ listed: PiQuestion[], settled: string[] }` — the questions
 * as the Host last listed them and the keys this screen already answered. `settled` is this
 * app's small answer ledger, the counterpart of the reference's rule that a different answer
 * must first read what already happened
 * (reference/mikka-current/hooks/use-factory-questions.ts:123).
 */
export function piQuestionBlocked(question, view = {}) {
  const unavailable = piQuestionUnavailable(question !== null && typeof question === 'object' ? question.status : undefined);
  if (unavailable !== null) return unavailable;
  const key = piQuestionKey(question);
  const settled = view !== null && typeof view === 'object' && Array.isArray(view.settled) ? view.settled : [];
  if (settled.includes(key)) return 'This question was already answered here, so nothing was sent again.';
  const listed = view !== null && typeof view === 'object' && Array.isArray(view.listed) ? view.listed : [];
  if (!listed.some(item => piQuestionKey(item) === key)) {
    return 'The Host no longer lists this question, so nothing was sent.';
  }
  return null;
}

function piText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function piOptionalText(value) {
  return typeof value === 'string' ? value : null;
}

/** One pending-question item, verified field by field; `null` when it is not usable. */
function readPiQuestion(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const threadId = piText(raw.threadId);
  const agentRunId = piText(raw.agentRunId);
  const hostInstanceId = piText(raw.hostInstanceId);
  const status = piText(raw.status);
  if (threadId === null || agentRunId === null || hostInstanceId === null || status === null) return null;
  if (!Number.isSafeInteger(raw.executionEpoch) || raw.executionEpoch < 0) return null;
  const request = raw.request;
  if (request === null || typeof request !== 'object' || Array.isArray(request)) return null;
  const id = piText(request.id);
  const title = piText(request.title);
  if (id === null || title === null || !PI_QUESTION_METHODS.includes(request.method)) return null;
  const options = request.options === undefined ? [] : request.options;
  if (!Array.isArray(options) || options.some(option => piText(option) === null)) return null;
  // A `select` with nothing to select, or more than the Host's own bound, is not a question.
  if (request.method === 'select' && (options.length === 0 || options.length > 64)) return null;
  return {
    threadId,
    agentRunId,
    executionEpoch: raw.executionEpoch,
    hostInstanceId,
    // Core adds the run's member when it can find the execution; it is never invented here.
    agentId: piText(raw.agentId),
    status,
    request: {
      id,
      method: request.method,
      title,
      options: options.slice(),
      message: piOptionalText(request.message),
      placeholder: piOptionalText(request.placeholder),
      prefill: piOptionalText(request.prefill),
    },
  };
}

function unsupportedPi(what) {
  return { ok: false, error: `This app cannot read the ${what} this server sent. Update the app or the Host.` };
}

/**
 * `pi.extensionUi.pending` → the questions this app may show. A malformed item fails the
 * whole read (like every other reader here) instead of silently shrinking the list; an item
 * for another thread is dropped when one is named, and an identity listed twice keeps its
 * first occurrence only.
 *
 * @param {unknown} raw
 * @param {string} [threadId]
 * @returns {{ ok: true, value: PiQuestionView[] } | { ok: false, error: string }}
 */
export function readPiQuestions(raw, threadId) {
  if (!Array.isArray(raw)) return unsupportedPi('question list');
  const questions = [];
  const seen = new Set();
  for (const item of raw) {
    const question = readPiQuestion(item);
    if (question === null) return unsupportedPi('question');
    if (typeof threadId === 'string' && threadId !== '' && question.threadId !== threadId) continue;
    const key = piQuestionKey(question);
    if (seen.has(key)) continue;
    seen.add(key);
    questions.push(question);
  }
  return { ok: true, value: questions };
}

/**
 * `pi.extensionUi.respond` params: the closed `ExtensionUiAnswer` body
 * (crates/loom-core/src/pi/extension_ui.rs, `deny_unknown_fields`) exactly as
 * apps/desktop/src/renderer/src/loom-native/pi-questions.ts:20-25 composes it —
 * `{ threadId, agentRunId, executionEpoch, hostInstanceId, requestId }` plus exactly one of
 * `value` / `confirmed` / `cancelled`. A `select` answer must be one of the dialog's own
 * options, so an unoffered value can never be sent.
 */
export function piAnswerParams(question, answer) {
  if (question === null || typeof question !== 'object' || question.request === null
    || typeof question.request !== 'object' || !PI_QUESTION_METHODS.includes(question.request.method)) {
    throw new LoomProtocolError('invalid_payload', 'An answer needs the question it answers.');
  }
  if (!Number.isSafeInteger(question.executionEpoch) || question.executionEpoch < 0) {
    throw new LoomProtocolError('invalid_payload', 'This question came without a usable execution epoch.');
  }
  const base = {
    threadId: requireId(question.threadId, 'threadId'),
    agentRunId: requireId(question.agentRunId, 'agentRunId'),
    executionEpoch: question.executionEpoch,
    hostInstanceId: requireId(question.hostInstanceId, 'hostInstanceId'),
    requestId: requireId(question.request.id, 'requestId'),
  };
  if (answer === null || typeof answer !== 'object') {
    throw new LoomProtocolError('invalid_payload', 'An answer needs a value, a confirmation or a cancellation.');
  }
  if (answer.cancelled !== undefined) {
    if (answer.cancelled !== true || answer.value !== undefined || answer.confirmed !== undefined) {
      throw new LoomProtocolError('invalid_payload', 'A cancellation is a bare cancelled: true.');
    }
    return { ...base, cancelled: true };
  }
  if (question.request.method === 'confirm') {
    if (typeof answer.confirmed !== 'boolean' || answer.value !== undefined) {
      throw new LoomProtocolError('invalid_payload', 'This question is answered yes or no.');
    }
    return { ...base, confirmed: answer.confirmed };
  }
  if (typeof answer.value !== 'string' || answer.confirmed !== undefined) {
    throw new LoomProtocolError('invalid_payload', 'This question is answered with text.');
  }
  if (question.request.method === 'select') {
    const options = Array.isArray(question.request.options) ? question.request.options : [];
    if (!options.includes(answer.value)) {
      throw new LoomProtocolError('invalid_payload', 'That option is not one this question offered.');
    }
  }
  return { ...base, value: answer.value };
}

function reconcileRequest(params, legacyParams) {
  const request = legacyParams === undefined ? params : { operation: params, params: legacyParams };
  if (!request || typeof request !== 'object' || typeof request.operation !== 'string' || !request.operation) {
    throw new LoomProtocolError('invalid_payload', 'Reconcile needs the original operation and params.');
  }
  return { operation: request.operation, params: request.params ?? {} };
}

function requireCommandId(value) {
  if (typeof value !== 'string' || !COMMAND_ID.test(value)) {
    throw new LoomProtocolError('invalid_payload', 'A command needs a fresh UUID v4 commandId (see newCommandId).');
  }
  return value;
}

function requireId(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new LoomProtocolError('invalid_payload', `A command needs ${name}.`);
  return value;
}

/** `navigation.threads` takes `{ threadIds }` verbatim; nothing is deduped or reordered. */
function threadIdList(threadIds) {
  if (!Array.isArray(threadIds)) throw new LoomProtocolError('invalid_payload', 'Thread rows need a list of thread ids.');
  for (const id of threadIds) {
    if (typeof id !== 'string' || !id.trim()) throw new LoomProtocolError('invalid_payload', 'A thread id was invalid.');
  }
  return threadIds;
}

export { EMPTY_MESSAGE_EXECUTION };
