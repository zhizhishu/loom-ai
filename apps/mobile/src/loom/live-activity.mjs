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
  const { active, pending, unknownActive, unknownPending, total } = summary;
  if (!Array.isArray(active) || !Array.isArray(pending)) return null;
  if (!isCount(total) || active.length > total || pending.length > total) return null;
  if (!Array.isArray(unknownActive) || !Array.isArray(unknownPending)) return null;
  if (unknownActive.length > 0 || unknownPending.length > 0) return null;
  for (const entry of active) {
    if (!isRecord(entry) || !isCount(entry.activeCount) || entry.activeCount === 0) return null;
  }
  for (const entry of pending) {
    if (!isRecord(entry) || !isCount(entry.pendingApprovals) || entry.pendingApprovals === 0) return null;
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
      ? Math.min(options.staleMs, LIVE_STALE_MS)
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
  /**
   * Newest legitimate verification time seen for the current generation. It survives
   * invalidation, disable and expiry so a late older scan cannot re-arm the snapshot.
   */
  let newestVerifiedAt = null;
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
    expireIfDue();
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
      if (nextGeneration !== generation) newestVerifiedAt = null;
      generation = nextGeneration;
      live = connected;
      // Also runs on first bind, so any activity left by a previous launch ends.
      return reset();
    }
    live = true;
    return Promise.resolve(true);
  }

  function retire(error) {
    token += 1;
    latest = null;
    // Queue cleanup before notifying subscribers that a new start is possible.
    const stopped = stopNative();
    if (usable) setState(clearPublished({ error }));
    return stopped;
  }

  /** Stop and clear everything, including any leftover native activity on launch. */
  function reset() {
    return retire(null);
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
    if (!live || generation === null || readGeneration !== generation || readLive !== true) return;
    const verifiedAt = input.verifiedAt === undefined ? now() : input.verifiedAt;
    const counts = verifiedLiveCounts(summary);
    const fresh = isFresh(verifiedAt);
    // Only a legitimate, fresh, strictly older snapshot may be ignored. Invalid or
    // expired inputs still clear/retire below and never lower the timestamp floor;
    // equal timestamps stay allowed so a fresh same-millisecond update still runs.
    const timestamp =
      isCount(verifiedAt) && verifiedAt > 0 && verifiedAt <= now() ? verifiedAt : null;
    if (
      counts !== null &&
      fresh &&
      timestamp !== null &&
      newestVerifiedAt !== null &&
      timestamp < newestVerifiedAt
    ) {
      return;
    }
    if (timestamp !== null && (newestVerifiedAt === null || timestamp > newestVerifiedAt)) {
      newestVerifiedAt = timestamp;
    }
    if (counts === null || !fresh) {
      latest = null;
      if (state.enabled || state.phase === 'starting') {
        void retire(counts === null ? 'unverified' : 'stale');
      } else if (counts !== null && state.error === null) {
        setState({ error: 'stale' });
      }
      return;
    }
    expireIfDue();
    latest = { counts, verifiedAt };
    if (state.phase === 'on') void publish(latest, false);
    else if (state.error !== null) setState({ error: null });
  }

  function isFresh(verifiedAt) {
    if (!isCount(verifiedAt) || verifiedAt === 0) return false;
    const age = now() - verifiedAt;
    return age >= 0 && age < staleMs;
  }

  // ActivityKit owns the deadline during suspension. Reconcile it before reusing
  // the published state in JS, even when no new scan has finished yet.
  function expireIfDue() {
    if (state.phase !== 'on' || isFresh(state.verifiedAt)) return false;
    void retire('stale');
    return true;
  }

  function publish(snapshot, starting) {
    const writeToken = token;
    return enqueue(async () => {
      if (disposed || token !== writeToken || !live || latest === null) return false;
      // Updates already have a successor queued. During start we own the only write.
      if (!starting && latest !== snapshot) return false;
      let create = starting;
      for (;;) {
        const target = latest;
        if (!isFresh(target.verifiedAt)) {
          void retire('stale');
          return false;
        }
        let ok = false;
        try {
          const { active, pending } = target.counts;
          ok = (create
            ? await bridge.start(active, pending, target.verifiedAt)
            : await bridge.update(active, pending, target.verifiedAt)) === true;
        } catch {
          ok = false;
        }
        // Retiring already queued a stop. Never queue another behind a newer start.
        if (token !== writeToken || latest === null) return false;
        if (!starting && latest !== target) return false;
        if (!ok) {
          const failure = create ? 'rejected' : 'update-failed';
          void retire(isFresh(target.verifiedAt) ? failure : 'stale');
          return false;
        }
        if (latest !== target) {
          // A scan superseded an in-flight start. Do not claim its counts until
          // the existing card has actually acknowledged that fresh update.
          create = false;
          continue;
        }
        if (!isFresh(target.verifiedAt)) {
          void retire('stale');
          return false;
        }
        setState({
          phase: 'on',
          enabled: true,
          active: target.counts.active,
          pending: target.counts.pending,
          verifiedAt: target.verifiedAt,
          expiresAt: target.verifiedAt + staleMs,
          error: null,
        });
        return true;
      }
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
    else if (!expireIfDue()) latest = null;
  }

  /** Explicit user opt-in: create the activity only from a fresh verified snapshot. */
  function enable() {
    if (!usable || disposed || expireIfDue()) return Promise.resolve(false);
    if (state.phase === 'on') return Promise.resolve(true);
    if (state.phase === 'starting') return Promise.resolve(false);
    if (!live || latest === null || generation === null) {
      setState(clearPublished({ error: 'unverified' }));
      return Promise.resolve(false);
    }
    if (!isFresh(latest.verifiedAt)) {
      latest = null;
      setState(clearPublished({ error: 'stale' }));
      return Promise.resolve(false);
    }
    token += 1;
    const started = publish(latest, true);
    setState({ phase: 'starting', enabled: false, error: null });
    return started;
  }

  /** Explicit user opt-out (or cleanup): retire in-flight work and end immediately. */
  function disable() {
    // Turning off drops the snapshot too: turning on again needs a fresh verification.
    return reset();
  }

  /** Permanently retire this controller (app teardown). */
  function dispose() {
    disposed = true;
    return reset();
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
