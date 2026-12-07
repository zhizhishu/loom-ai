/** Loom mobile: the takeover seat — who holds the control lease, and how it ends.
 *
 * A control lease is the Host's own takeover (a per-call TTL refreshed by heartbeats, an
 * absolute ceiling, and an input deadman). This module owns the one question a screen must
 * never get wrong: **when the seat ends, exactly one release is attempted, and no lease is
 * left behind** — however the exit happened, and even when `acquire()` answers after the
 * screen already left (`hold()` refuses and releases it) or `startView()` does (`attachView()`
 * refuses and stops that view).
 *
 * Deliberate limits: nothing is retried (an unconfirmed release is reported as such and the
 * Host's own TTL ends it), the seat never sends input, and `leave()` is terminal for that
 * seat — reconnecting means a new seat, which is what a new `startView` is.
 */

import { ComputerContractError } from './computer.mjs';

/** The exits a screen reports; a closed set, so a test or a log never parses prose. */
export const SEAT_EXITS = Object.freeze([
  'hand_back', 'stop_view', 'blur', 'background', 'unmount', 'offline', 'session_changed', 'deadline', 'input_failed',
]);

export class SeatContractError extends ComputerContractError {}

function checkSeat(options) {
  for (const name of ['release', 'stopView']) {
    if (options === null || typeof options !== 'object' || typeof options[name] !== 'function') {
      throw new SeatContractError('invalid_payload', `A control seat needs ${name} from the computer port.`);
    }
  }
  return options;
}

function identityOf(value) {
  return { viewId: value.viewId, controlId: value.controlId, generation: value.generation };
}

/**
 * One takeover seat for one view session.
 *
 * @param {object} options
 * @param {(identity: {viewId: string, controlId: string, generation: number}) => Promise<unknown>} options.release
 * @param {(viewId: string) => Promise<unknown>} options.stopView
 * @param {() => number} [options.now] this phone's clock, injected so a test can move it
 */
export function createControlSeat(options) {
  const { release, stopView } = checkSeat(options);
  const now = typeof options.now === 'function' ? options.now : Date.now;

  let viewId = null;
  let lease = null;
  let skewMs = 0;
  let ended = false;
  let releasing = null;
  let leaving = null;
  let lastFailure = null;

  /** `'ok'` or `'unconfirmed'`: a throw is an answer here, never a retry. The cause is kept
   * so the screen can tell a dead Session from a Host that merely did not confirm. */
  async function attempt(run) {
    try {
      await run();
      return 'ok';
    } catch (cause) {
      lastFailure = cause ?? new Error('unconfirmed');
      return 'unconfirmed';
    }
  }

  /** The call is made synchronously, so a lease handed back here is never lost; only the
   * promise is detached, because the caller that asked is already gone. */
  function orphan(run) {
    void attempt(run);
  }

  function startRelease() {
    if (lease === null) return Promise.resolve('none');
    const held = lease;
    // Cleared before the wire call: from this instant the seat holds nothing, so no tap can
    // be sent against a lease that is on its way back.
    lease = null;
    releasing = attempt(() => release(identityOf(held)));
    return releasing;
  }

  /** One wire call per lease, however many callers ask (button, leave, failure). */
  function releaseNow() {
    if (releasing !== null && lease === null) return releasing;
    return startRelease();
  }

  function deadlineLocal() {
    if (lease === null) return null;
    const stamps = [lease.expiresAt, lease.totalDeadline].filter(value => Number.isFinite(value));
    if (stamps.length === 0) return null;
    // The earlier of the lease's own expiry and the Host's absolute ceiling, on this clock.
    return Math.min(...stamps) - skewMs;
  }

  return {
    /** Adopt a view. False when this seat already ended — that view is stopped here. */
    attachView(nextViewId, serverTime) {
      if (typeof nextViewId !== 'string' || nextViewId.trim() === '') {
        throw new SeatContractError('invalid_payload', 'A view session needs its id.');
      }
      if (ended) {
        orphan(() => stopView(nextViewId));
        return false;
      }
      viewId = nextViewId;
      if (Number.isFinite(serverTime)) skewMs = serverTime - now();
      return true;
    },

    /**
     * Adopt the lease that `acquire()` returned. False when this seat already ended (that
     * lease is released here) or when another lease is still held (the newer one is released
     * and the Host's fenced one stays).
     */
    hold(nextLease, serverTime) {
      if (nextLease === null || typeof nextLease !== 'object') {
        throw new SeatContractError('invalid_payload', 'A control seat holds a control lease.');
      }
      const identity = identityOf(nextLease);
      if (typeof identity.viewId !== 'string' || identity.viewId.trim() === ''
        || typeof identity.controlId !== 'string' || identity.controlId.trim() === ''
        || !Number.isSafeInteger(identity.generation)) {
        throw new SeatContractError('invalid_payload', 'A control lease needs its view, control and generation.');
      }
      if (ended || lease !== null) {
        orphan(() => release(identity));
        return false;
      }
      lease = { ...identity, expiresAt: nextLease.expiresAt, totalDeadline: nextLease.totalDeadline };
      if (Number.isFinite(serverTime)) skewMs = serverTime - now();
      return true;
    },

    /**
     * Refresh the held lease's deadlines from a heartbeat, for the **same** identity only.
     * Never adopts, never releases: a heartbeat that lands after the seat ended, or after
     * control moved on, changes nothing — `hold()` would have released the lease instead.
     */
    extend(nextLease, serverTime) {
      if (lease === null || nextLease === null || typeof nextLease !== 'object') return false;
      if (nextLease.controlId !== lease.controlId || nextLease.generation !== lease.generation) return false;
      const expiresAt = Number.isFinite(nextLease.expiresAt) ? nextLease.expiresAt : lease.expiresAt;
      // The ceiling the user consented to never moves later, even if a reply says otherwise.
      const totalDeadline = Number.isFinite(nextLease.totalDeadline)
        ? Math.min(lease.totalDeadline, nextLease.totalDeadline)
        : lease.totalDeadline;
      lease = { ...lease, expiresAt, totalDeadline };
      if (Number.isFinite(serverTime)) skewMs = serverTime - now();
      return true;
    },

    held: () => (lease === null ? null : { ...lease }),
    view: () => viewId,
    closed: () => ended,
    skewMs: () => skewMs,
    /** Why the last release or stop was unconfirmed, or null. */
    lastFailure: () => lastFailure,
    deadlineLocal,
    expired(at = now()) {
      const deadline = deadlineLocal();
      return deadline !== null && at >= deadline;
    },

    /**
     * Hand the control lease back and nothing else — the "give control back" button, a
     * failed input and a failed heartbeat all end here.
     */
    releaseHeld: releaseNow,

    /**
     * End the seat: hand control back, then close the view. Every exit path in a screen
     * calls this and nothing else, so the same tick can never produce two releases.
     */
    leave(reason = 'stop_view') {
      if (leaving !== null) return leaving;
      ended = true;
      const heldView = viewId;
      viewId = null;
      leaving = (async () => {
        const released = await releaseNow();
        let stopped = 'none';
        if (heldView !== null) stopped = await attempt(() => stopView(heldView));
        return { reason: SEAT_EXITS.includes(reason) ? reason : 'stop_view', released, stopped };
      })();
      return leaving;
    }
  };
}
