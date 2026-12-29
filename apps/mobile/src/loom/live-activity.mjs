/** Loom mobile optional iOS Live Activity controller.
 *
 * Pure JS: no React Native import at module scope, no storage, no timers, no network.
 * The feature is off by default. The only way to create the lock-screen activity is
 * `enable()`, called from an explicit user toggle while the current account generation
 * still owns a fully verified `summarizeActivity` snapshot. The native side only ever
 * receives two verified integer counts and the local verification timestamp; never a
 * thread id, title, message, prompt, token or server-supplied text.
 *
 * The controller serializes every native call (start -> update -> stop) and retires
 * in-flight starts on generation change, disconnect, sign-out, unmount or user off.
 * `update` never creates an activity. Unknown counts disarm and end promptly; a
 * system refusal is never reported as enabled.
 */

/** A verified count is shown as stale 60 seconds after the local verification. */
export const LIVE_STALE_MS = 60_000;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Reduce a fully verified `summarizeActivity` result to lock-screen counts.
 * Returns null when any listed thread has unknown active work or pending approvals,
 * or when the summary shape is not verified. The result carries counts only.
 *
 * @param {unknown} summary
 * @returns {{ active: number, pending: number } | null}
 */
export function verifiedLiveCounts(summary) {
  if (!isRecord(summary)) return null;
  const { active, pending, unknownActive, unknownPending } = summary;
  if (!Array.isArray(active) || !Array.isArray(pending)) return null;
  if (!Array.isArray(unknownActive) || !Array.isArray(unknownPending)) return null;
  if (unknownActive.length > 0 || unknownPending.length > 0) return null;
  if (!active.every((entry) => isRecord(entry) && isCount(entry.activeCount) && entry.activeCount > 0)) {
    return null;
  }
  if (
    !pending.every(
      (entry) => isRecord(entry) && isCount(entry.pendingApprovals) && entry.pendingApprovals > 0,
    )
  ) {
    return null;
  }
  return { active: active.length, pending: pending.length };
}

/**
 * Picks `NativeModules.LoomLive` out of a React Native host's `NativeModules`, or null
 * when this build has no native bridge. The caller supplies `NativeModules` (imported
 * from `react-native` on the host), so Node tests and non-iOS bundles never load it.
 */
export function resolveLiveBridge(nativeModules) {
  const bridge = nativeModules?.LoomLive;
  if (
    bridge &&
    typeof bridge.start === 'function' &&
    typeof bridge.update === 'function' &&
    typeof bridge.stop === 'function'
  ) {
    return bridge;
  }
  return null;
}

/** User-facing explanation for a controller error code; null when there is no error. */
export function describeLiveActivityError(code) {
  switch (code) {
    case 'unverified':
      return 'Turned off: the counts could not be verified. Refresh and turn it on again.';
    case 'rejected':
      return 'iOS did not allow the Live Activity. It stays off.';
    case 'update-failed':
      return 'The Live Activity ended or could not be updated. It was turned off.';
    case 'stale':
      return 'The last verified counts expired. Refresh and turn it on again.';
    default:
      return '';
  }
}

/**
 * @param {{
 *   bridge?: { start: Function, update: Function, stop: Function } | null,
 *   now?: () => number,
 *   staleMs?: number,
 * }} [options]
 */
export function createLiveActivityController(options = {}) {
  const bridge = options.bridge ?? null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const staleMs =
    typeof options.staleMs === 'number' && Number.isFinite(options.staleMs) && options.staleMs > 0
      ? options.staleMs
      : LIVE_STALE_MS;
  const usable = Boolean(
    bridge &&
      typeof bridge.start === 'function' &&
      typeof bridge.update === 'function' &&
      typeof bridge.stop === 'function',
  );

  const listeners = new Set();
  let state = Object.freeze({
    available: usable,
    phase: usable ? 'off' : 'unavailable',
    enabled: false,
    active: null,
    pending: null,
    verifiedAt: null,
    expiresAt: null,
    error: null,
  });
  let generation = null;
  let live = false;
  /** Last fully verified snapshot for the current generation: `{ counts, verifiedAt }`. */
  let latest = null;
  /** Bumped on every disarm/disable/reset; an older start/update result is discarded. */
  let token = 0;
  let disposed = false;
  let chain = Promise.resolve();

  function setState(patch) {
    state = Object.freeze({ ...state, ...patch });
    for (const listener of listeners) {
      try {
        listener(state);
      } catch {
        // A broken subscriber never keeps a native cleanup from running.
      }
    }
  }

  function enqueue(task) {
    const next = chain.then(task, task);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function stopNative() {
    if (!usable) return Promise.resolve(false);
    return enqueue(async () => {
      try {
        await bridge.stop();
        return true;
      } catch {
        return false;
      }
    });
  }

  function clearPublished(patch) {
    return {
      phase: 'off',
      enabled: false,
      active: null,
      pending: null,
      verifiedAt: null,
      expiresAt: null,
      ...patch,
    };
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getState() {
    return state;
  }

  /**
   * Bind to the current session generation and live connection. A new generation
   * (account switch, sign-out, session lost) or leaving `live` immediately retires
   * the verified snapshot and ends any activity, including a start in flight.
   */
  function setSession(nextGeneration, nextLive) {
    const connected = nextLive === true;
    if (nextGeneration === generation && connected === live) return Promise.resolve(true);
    if (nextGeneration !== generation || !connected) {
      generation = nextGeneration;
      live = connected;
      // Also runs on first bind, so any activity left by a previous launch ends.
      return reset();
    }
    live = true;
    return Promise.resolve(true);
  }

  /** Stop and clear everything, including any leftover native activity on launch. */
  function reset() {
    token += 1;
    latest = null;
    if (usable) setState(clearPublished({ error: null }));
    return stopNative();
  }

  /**
   * Apply the result of a completed, fully verified scan for one generation/connection.
   * While off it only remembers the snapshot that an explicit enable may start from.
   * While on it updates the existing activity; unknown counts disarm and stop it.
   */
  function applyVerified(input) {
    if (disposed || !isRecord(input)) return;
    const { generation: readGeneration, live: readLive, summary } = input;
    // A late snapshot from a retired generation or a non-live link is ignored here;
    // `setSession` already ended anything that belonged to it.
    if (readGeneration !== generation || readLive !== true) return;
    const counts = verifiedLiveCounts(summary);
    if (counts === null) {
      latest = null;
      if (state.enabled || state.phase === 'starting') {
        token += 1;
        setState(clearPublished({ error: 'unverified' }));
        void stopNative();
      }
      return;
    }
    const readAt = input.verifiedAt;
    const verifiedAt =
      typeof readAt === 'number' && Number.isFinite(readAt) && readAt > 0 ? readAt : now();
    const snapshot = { counts, verifiedAt };
    latest = snapshot;
    if (state.phase === 'on') void pushUpdate(snapshot);
    else if (state.error !== null) setState({ error: null });
  }

  function pushUpdate(snapshot) {
    const updateToken = token;
    return enqueue(async () => {
      if (!usable || disposed || state.phase !== 'on' || token !== updateToken || !live) return false;
      let ok = false;
      try {
        ok =
          (await bridge.update(
            snapshot.counts.active,
            snapshot.counts.pending,
            snapshot.verifiedAt,
          )) === true;
      } catch {
        ok = false;
      }
      if (token !== updateToken || state.phase !== 'on') return false;
      if (!ok) {
        token += 1;
        setState(clearPublished({ error: 'update-failed' }));
        void stopNative();
        return false;
      }
      setState({
        active: snapshot.counts.active,
        pending: snapshot.counts.pending,
        verifiedAt: snapshot.verifiedAt,
        expiresAt: snapshot.verifiedAt + staleMs,
        error: null,
      });
      return true;
    });
  }

  /**
   * Drop the snapshot a new explicit enable could start from, without touching an
   * activity that is already on. A list refresh uses this so old rows cannot start a
   * new card while the fresh list and scan are in flight; an enabled card keeps
   * running until the next verified scan updates it or an invalid scan ends it.
   */
  function invalidateSnapshot() {
    // A pending start still owns the old counts. Retire it exactly once.
    if (state.phase === 'starting') void reset();
    else latest = null;
  }

  /** Explicit user opt-in: create the activity only from a fresh verified snapshot. */
  function enable() {
    if (!usable || disposed) return Promise.resolve(false);
    if (state.phase === 'on') return Promise.resolve(true);
    if (state.phase === 'starting') return Promise.resolve(false);
    if (!live || latest === null || generation === null) {
      setState(clearPublished({ error: 'unverified' }));
      return Promise.resolve(false);
    }
    const age = now() - latest.verifiedAt;
    if (age > staleMs || age < -staleMs) {
      setState(clearPublished({ error: 'stale' }));
      return Promise.resolve(false);
    }
    const startToken = ++token;
    const snapshot = latest;
    setState({ phase: 'starting', enabled: false, error: null });
    return enqueue(async () => {
      if (!usable || disposed || token !== startToken) return false;
      let ok = false;
      try {
        ok =
          (await bridge.start(
            snapshot.counts.active,
            snapshot.counts.pending,
            snapshot.verifiedAt,
          )) === true;
      } catch {
        ok = false;
      }
      if (token !== startToken || disposed) {
        // Retired while starting: every retire path (reset, disable, dispose,
        // unknown counts) already queued one stop after this start in the serial
        // chain. Queueing another here would land after a newer generation's
        // start and stop its activity.
        return false;
      }
      if (!ok) {
        setState(clearPublished({ error: 'rejected' }));
        void stopNative();
        return false;
      }
      setState({
        phase: 'on',
        enabled: true,
        active: snapshot.counts.active,
        pending: snapshot.counts.pending,
        verifiedAt: snapshot.verifiedAt,
        expiresAt: snapshot.verifiedAt + staleMs,
        error: null,
      });
      const newer = latest;
      if (
        newer !== null &&
        token === startToken &&
        (newer.counts.active !== snapshot.counts.active ||
          newer.counts.pending !== snapshot.counts.pending ||
          newer.verifiedAt !== snapshot.verifiedAt)
      ) {
        void pushUpdate(newer);
      }
      return true;
    });
  }

  /** Explicit user opt-out (or cleanup): retire in-flight work and end immediately. */
  function disable() {
    token += 1;
    // Turning off drops the snapshot too: turning on again needs a fresh verification.
    latest = null;
    if (usable) setState(clearPublished({ error: null }));
    return stopNative();
  }

  /** Permanently retire this controller (app teardown). */
  function dispose() {
    disposed = true;
    token += 1;
    latest = null;
    if (usable) setState(clearPublished({ error: null }));
    return stopNative();
  }

  return {
    subscribe,
    getState,
    setSession,
    reset,
    invalidateSnapshot,
    applyVerified,
    enable,
    disable,
    dispose,
  };
}
