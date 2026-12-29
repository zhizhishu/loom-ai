/** Loom mobile optional iOS Live Activity tests.
 *
 * Node only: `node --test apps/mobile/tests/live-activity.test.mjs`.
 * No dependency, device or Xcode is used. The controller is exercised against a fake
 * native bridge and fake clock; the native sources are asserted as text only.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { summarizeActivity } from '../src/loom/activity-summary.mjs';
import {
  LIVE_STALE_MS,
  createLiveActivityController,
  describeLiveActivityError,
  resolveLiveBridge,
  verifiedLiveCounts,
} from '../src/loom/live-activity.mjs';

const MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(MOBILE_ROOT, relative), 'utf8');
/** Native code without comments, so a comment that names a forbidden field is not a hit. */
const codeOf = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
/** Count interpolation in the card is allowed only inside the two guarded else branches. */
const guardedCountsOutside = (cardCode) => {
  const surfaces = cardCode.slice(cardCode.indexOf('compactTrailing: {'));
  const stripped = surfaces.replace(/if context\.isStale \|\| Date\(\) >= context\.state\.expiresAt \{[\s\S]*?\} else \{[\s\S]*?\}/g, '');
  return (stripped.match(/context\.state\.(active|pending)/g) ?? []).length;
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeBridge({ startResult = true, updateResult = true, startGate = null } = {}) {
  const calls = [];
  const bridge = {
    async start(active, pending, verifiedAt) {
      calls.push({ op: 'start', active, pending, verifiedAt });
      if (startGate) await startGate;
      return startResult;
    },
    async update(active, pending, verifiedAt) {
      calls.push({ op: 'update', active, pending, verifiedAt });
      return updateResult;
    },
    async stop() {
      calls.push({ op: 'stop' });
      return true;
    },
  };
  return { bridge, calls };
}

function verifiedSummary(activeCount, pendingCount) {
  const listed = [];
  const reads = [];
  for (let i = 0; i < Math.max(activeCount, pendingCount); i += 1) {
    const id = `t${i + 1}`;
    listed.push({ id, title: 'SECRET TITLE' });
    reads.push({
      threadId: id,
      pendingApprovals: i < pendingCount ? 1 : 0,
      activeRuns: i < activeCount ? [{ id: `r${i}`, status: 'running' }] : [],
    });
  }
  const summary = summarizeActivity(listed, reads);
  assert.equal(summary.unknownActive.length, 0);
  assert.equal(summary.unknownPending.length, 0);
  return summary;
}

function harness(options = {}) {
  let clock = 1_700_000_000_000;
  const { bridge, calls } = fakeBridge(options);
  const controller = createLiveActivityController({ bridge, now: () => clock, staleMs: 60_000 });
  const advance = (ms) => {
    clock += ms;
  };
  const apply = (summary, extra = {}) =>
    controller.applyVerified({ generation: 7, live: true, summary, ...extra });
  // Binding ends anything from a previous launch; tests clear that stop afterwards.
  const bind = async (generationId = 7, isLive = true) => {
    await controller.setSession(generationId, isLive);
    calls.length = 0;
  };
  return { controller, calls, advance, apply, bind, now: () => clock };
}

test('counts are verified integers only and never carry titles or content', () => {
  assert.equal(LIVE_STALE_MS, 60_000);
  assert.deepEqual(verifiedLiveCounts(verifiedSummary(2, 1)), { active: 2, pending: 1 });
  assert.deepEqual(verifiedLiveCounts(verifiedSummary(0, 0)), { active: 0, pending: 0 });
  const serialized = JSON.stringify(verifiedLiveCounts(verifiedSummary(2, 1)));
  assert.equal(serialized.includes('SECRET'), false);

  // Any unknown thread, wrong shape or non-integer count refuses the snapshot.
  const unknown = summarizeActivity([{ id: 't1', title: 'x' }], [
    { threadId: 't1', pendingApprovals: 0, activeRuns: null },
  ]);
  assert.equal(verifiedLiveCounts(unknown), null);
  assert.equal(verifiedLiveCounts(summarizeActivity([{ id: 't1', title: 'x' }], [])), null);
  for (const bad of [null, undefined, [], {}, { active: [], pending: [] }]) {
    assert.equal(verifiedLiveCounts(bad), null);
  }
  const badCount = verifiedSummary(1, 0);
  badCount.active[0].activeCount = 1.5;
  assert.equal(verifiedLiveCounts(badCount), null);
});

test('off by default, unavailable without a native bridge, and enable never starts unverified', async () => {
  assert.equal(resolveLiveBridge(undefined), null, 'no React Native host means no bridge');
  assert.equal(resolveLiveBridge({}), null);
  const hostBridge = { start() { return true; }, update() { return true; }, stop() { return true; } };
  assert.equal(resolveLiveBridge({ LoomLive: hostBridge }), hostBridge);
  assert.equal(resolveLiveBridge({ LoomLive: { start() {} } }), null);

  const bare = createLiveActivityController({ bridge: null });
  assert.equal(bare.getState().phase, 'unavailable');
  assert.equal(bare.getState().enabled, false);
  assert.equal(await bare.enable(), false);

  const h = harness();
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(h.controller.getState().phase, 'off');
  // First bind clears a leftover activity from an earlier launch.
  assert.equal(await h.controller.reset(), true);
  assert.deepEqual(h.calls, [{ op: 'stop' }]);
  h.calls.length = 0;
  await h.bind();
  // No verified snapshot yet: nothing reaches the native side.
  assert.equal(await h.controller.enable(), false);
  assert.deepEqual(h.calls, []);
  assert.equal(h.controller.getState().error, 'unverified');
  assert.match(describeLiveActivityError('unverified'), /could not be verified/);
  assert.equal(describeLiveActivityError(null), '');
});

test('explicit enable starts only from a fresh verified snapshot; explicit off ends it', async () => {
  const h = harness();
  await h.bind();
  h.apply(verifiedSummary(2, 1));
  // Applying a snapshot while off calls nothing.
  assert.deepEqual(h.calls, []);

  assert.equal(await h.controller.enable(), true);
  assert.deepEqual(h.calls, [{ op: 'start', active: 2, pending: 1, verifiedAt: h.now() }]);
  assert.equal(h.controller.getState().enabled, true);
  assert.equal(h.controller.getState().phase, 'on');
  assert.equal(h.controller.getState().active, 2);
  assert.equal(h.controller.getState().pending, 1);
  assert.equal(h.controller.getState().expiresAt, h.now() + LIVE_STALE_MS);

  // A newer verified scan updates the existing activity, never re-creates it.
  h.advance(5_000);
  h.apply(verifiedSummary(1, 0));
  await flush();
  assert.deepEqual(h.calls[1], { op: 'update', active: 1, pending: 0, verifiedAt: h.now() });
  assert.equal(h.calls.filter((call) => call.op === 'start').length, 1);
  assert.equal(h.controller.getState().active, 1);

  await h.controller.disable();
  assert.deepEqual(h.calls.at(-1), { op: 'stop' });
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(h.controller.getState().active, null);
  await h.controller.setSession(7, true);
  // Updates after off are not even delivered as snapshots: enable needs a fresh scan.
  h.apply(verifiedSummary(3, 3));
  await flush();
  assert.equal(h.calls.filter((call) => call.op === 'start').length, 1);
});

test('a system refusal is not enabled and a stale snapshot is refused', async () => {
  const refused = harness({ startResult: false });
  await refused.bind();
  refused.apply(verifiedSummary(1, 1));
  assert.equal(await refused.controller.enable(), false);
  assert.equal(refused.controller.getState().enabled, false);
  assert.equal(refused.controller.getState().error, 'rejected');
  assert.match(describeLiveActivityError('rejected'), /iOS did not allow/);

  const stale = harness();
  await stale.bind();
  stale.apply(verifiedSummary(1, 0));
  stale.advance(60_001);
  assert.equal(await stale.controller.enable(), false);
  assert.equal(stale.controller.getState().enabled, false);
  assert.equal(stale.controller.getState().error, 'stale');
  assert.deepEqual(stale.calls, []);
});

test('unknown counts while on disarm the controller and end the activity', async () => {
  const h = harness();
  await h.bind();
  h.apply(verifiedSummary(1, 0));
  await h.controller.enable();
  const unknown = summarizeActivity([{ id: 't1', title: 'x' }], [
    { threadId: 't1', pendingApprovals: 0, activeRuns: null },
  ]);
  h.apply(unknown);
  await flush();
  assert.equal(h.calls.at(-1).op, 'stop');
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(h.controller.getState().active, null);
  assert.equal(h.controller.getState().error, 'unverified');
  assert.equal(h.calls.filter((call) => call.op === 'update').length, 0);
});

test('generation switch, disconnect, sign-out or reset ends the activity promptly', async () => {
  for (const retire of [
    (h) => h.controller.setSession(8, true),
    (h) => h.controller.setSession(7, false),
    (h) => h.controller.setSession(null, false),
    (h) => h.controller.reset(),
  ]) {
    const h = harness();
    await h.bind();
    h.apply(verifiedSummary(1, 1));
    await h.controller.enable();
    assert.equal(h.controller.getState().enabled, true);
    await retire(h);
    await flush();
    assert.equal(h.calls.at(-1).op, 'stop');
    assert.equal(h.controller.getState().enabled, false);
    assert.equal(h.controller.getState().active, null);
    assert.equal(h.controller.getState().pending, null);
  }

  // A scan from a retired generation is ignored even if delivered late.
  const h = harness();
  await h.bind();
  h.apply(verifiedSummary(1, 0), { generation: 6 });
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(await h.controller.enable(), false);
  assert.deepEqual(h.calls, []);
});

test('a start retired while in flight never publishes as enabled and is stopped after it settles', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness({ startGate: gate });
  await h.bind();
  h.apply(verifiedSummary(2, 0));
  const pending = h.controller.enable();
  await flush();
  assert.equal(h.controller.getState().phase, 'starting');
  assert.equal(h.controller.getState().enabled, false);

  // Account switch arrives while the native start is still resolving.
  const retired = h.controller.setSession(8, true);
  release();
  assert.equal(await pending, false);
  await retired;
  await flush();
  const ops = h.calls.map((call) => call.op);
  assert.deepEqual(ops.slice(0, 2), ['start', 'stop']);
  assert.ok(ops.filter((op) => op === 'stop').length >= 1);
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(h.controller.getState().active, null);

  // The new generation can independently verify and turn on again.
  h.apply(verifiedSummary(1, 1), { generation: 8 });
  assert.equal(await h.controller.enable(), true);
  assert.equal(h.controller.getState().enabled, true);
  assert.equal(h.calls.filter((call) => call.op === 'start').length, 2);
});

test('a late start from A never stops B when B enabled before A returned', async () => {
  // Native bridge that holds only A's start until released, and records every call in order.
  const calls = []
  let releaseA
  const gateA = new Promise((resolve) => {
    releaseA = resolve
  })
  let startCount = 0
  const bridge = {
    async start(active, pending, verifiedAt) {
      startCount += 1
      calls.push({ op: 'start', active, pending, verifiedAt })
      if (startCount === 1) await gateA
      return true
    },
    async update(active, pending, verifiedAt) {
      calls.push({ op: 'update', active, pending, verifiedAt })
      return true
    },
    async stop() {
      calls.push({ op: 'stop' })
      return true
    },
  }
  let clock = 1_700_000_000_000
  const controller = createLiveActivityController({ bridge, now: () => clock, staleMs: 60_000 })
  const apply = (activeCount, pendingCount, generation) =>
    controller.applyVerified({
      generation,
      live: true,
      summary: verifiedSummary(activeCount, pendingCount),
    })

  // Generation A: explicit enable starts, and the native start is still pending.
  await controller.setSession(1, true)
  calls.length = 0
  apply(2, 0, 1)
  const enableA = controller.enable()
  await flush()
  assert.deepEqual(calls, [{ op: 'start', active: 2, pending: 0, verifiedAt: clock }])
  assert.equal(controller.getState().phase, 'starting')

  // Switch to B while A's start is still pending. setSession queues one stop for A.
  const retiredA = controller.setSession(2, true)
  // B verifies and enables before A's native start resolves.
  apply(1, 1, 2)
  const enableB = controller.enable()

  // A's start now resolves late, then its queued stop runs, then B's start runs.
  releaseA()
  assert.equal(await enableA, false)
  await retained(retiredA)
  assert.equal(await enableB, true)
  await flush()

  const ops = calls.map((call) => call.op)
  // Exact order: A start, A stop (queued by switch), B start. No second stop after B started.
  assert.deepEqual(ops, ['start', 'stop', 'start'])
  assert.deepEqual(calls[2], { op: 'start', active: 1, pending: 1, verifiedAt: clock })
  assert.equal(controller.getState().enabled, true)
  assert.equal(controller.getState().active, 1)
  assert.equal(controller.getState().pending, 1)

  // B stays live: a verified B update still updates and is never stopped by A.
  clock += 1_000
  apply(3, 0, 2)
  await flush()
  assert.deepEqual(calls.at(-1), { op: 'update', active: 3, pending: 0, verifiedAt: clock })
  assert.equal(controller.getState().enabled, true)
  assert.equal(calls.filter((call) => call.op === 'stop').length, 1)
});

/** Waits for a promise without requiring its result. */
const retained = (promise) => promise.catch(() => undefined)

test('a failed update or a vanished native activity turns the controller off, never recreates', async () => {
  const h = harness({ updateResult: false });
  await h.bind();
  h.apply(verifiedSummary(1, 0));
  await h.controller.enable();
  h.apply(verifiedSummary(2, 1));
  await flush();
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(h.controller.getState().error, 'update-failed');
  assert.equal(h.calls.filter((call) => call.op === 'start').length, 1);
  assert.equal(h.calls.at(-1).op, 'stop');
  assert.match(describeLiveActivityError('update-failed'), /ended or could not be updated/);
});

test('dispose ends the activity and retires late native results', async () => {
  const h = harness();
  await h.bind();
  h.apply(verifiedSummary(1, 1));
  await h.controller.enable();
  await h.controller.dispose();
  assert.equal(h.calls.at(-1).op, 'stop');
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(await h.controller.enable(), false);
});

test('StrictMode cleanup reset reuses the same controller across setup -> cleanup -> setup', async () => {
  const h = harness();
  await h.bind();
  h.apply(verifiedSummary(1, 1));
  await h.controller.enable();
  assert.equal(h.controller.getState().enabled, true);

  // StrictMode cleanup: stop and retire, not a permanent dispose.
  await h.controller.reset();
  assert.deepEqual(h.calls.at(-1), { op: 'stop' });
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(h.controller.getState().phase, 'off');

  // Setup again with the same generation: setSession is a no-op, the controller is live.
  assert.equal(await h.controller.setSession(7, true), true);
  // The snapshot dropped by cleanup cannot be reused to start without a fresh scan.
  assert.equal(await h.controller.enable(), false);
  h.apply(verifiedSummary(2, 1));
  assert.equal(await h.controller.enable(), true);
  assert.equal(h.controller.getState().enabled, true);
  assert.equal(h.calls.filter((call) => call.op === 'start').length, 2);
});

test('cleanup during an in-flight start retires it safely and still allows a later enable', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness({ startGate: gate });
  await h.bind();
  h.apply(verifiedSummary(2, 0));
  const first = h.controller.enable();
  await flush();
  // Real unmount or StrictMode cleanup while native start is still pending.
  const stopped = h.controller.reset();
  release();
  assert.equal(await first, false);
  await stopped;
  assert.equal(h.calls.at(-1).op, 'stop');
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(h.controller.getState().active, null);
  // Late native result never publishes and does not permanently close the controller.
  h.apply(verifiedSummary(1, 1));
  assert.equal(await h.controller.enable(), true);
  assert.equal(h.controller.getState().enabled, true);
  assert.equal(h.controller.getState().active, 1);
  assert.equal(h.calls.filter((call) => call.op === 'start').length, 2);
});

test('refresh invalidates the old snapshot, never starts from it, and never stops an enabled card', async () => {
  const h = harness();
  await h.bind();
  h.apply(verifiedSummary(2, 1));
  // Refresh starts: old verified data can no longer trigger an explicit start.
  h.controller.invalidateSnapshot();
  assert.equal(await h.controller.enable(), false);
  assert.equal(h.controller.getState().error, 'unverified');
  assert.deepEqual(h.calls, []);

  // Fresh scan after the refresh permits an explicit start.
  h.apply(verifiedSummary(1, 0));
  assert.equal(await h.controller.enable(), true);
  assert.deepEqual(h.calls.map((call) => call.op), ['start']);

  // A later ordinary refresh leaves the enabled card on: no stop, no flicker, no restart.
  h.controller.invalidateSnapshot();
  await flush();
  assert.equal(h.controller.getState().enabled, true);
  assert.equal(h.controller.getState().phase, 'on');
  assert.equal(h.controller.getState().active, 1);
  assert.deepEqual(h.calls.map((call) => call.op), ['start']);
  assert.equal(await h.controller.enable(), true, 'already on stays on without a new start');
  assert.deepEqual(h.calls.map((call) => call.op), ['start']);
});

test('refresh while start is pending retires the old start and stops it once', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness({ startGate: gate });
  await h.bind();
  h.apply(verifiedSummary(2, 1));
  const stale = h.controller.enable();
  await flush();
  assert.equal(h.controller.getState().phase, 'starting');
  assert.equal(h.controller.getState().enabled, false);

  // Ordinary list refresh arrives while the native start has not answered yet.
  h.controller.invalidateSnapshot();
  assert.equal(h.controller.getState().phase, 'off');
  assert.equal(h.controller.getState().enabled, false);
  release();
  assert.equal(await stale, false);
  await flush();
  assert.deepEqual(h.calls.map((call) => call.op), ['start', 'stop']);
  // Old counts never activate, and no stop is queued after the in-flight start settles.
  assert.equal(h.controller.getState().enabled, false);
  assert.equal(h.controller.getState().phase, 'off');
  assert.equal(h.controller.getState().active, null);
  assert.equal(h.controller.getState().pending, null);
  assert.equal(await h.controller.enable(), false);
  assert.equal(h.calls.filter((call) => call.op === 'stop').length, 1);

  // A fresh verified scan after the refresh can still explicitly start.
  h.apply(verifiedSummary(1, 0));
  assert.equal(await h.controller.enable(), true);
  assert.equal(h.controller.getState().enabled, true);
  assert.equal(h.controller.getState().active, 1);
  assert.deepEqual(h.calls.map((call) => call.op), ['start', 'stop', 'start']);
});

// -- shipped screen and native wiring ----------------------------------------

test('thread list wires the controller to the existing verified scan and keeps it opt-in', () => {
  const source = read('app/index.tsx');

  assert.match(source, /import \{[\s\S]*?NativeModules,[\s\S]*?\} from 'react-native'/);
  assert.match(source, /createLiveActivityController\(\{ bridge: resolveLiveBridge\(NativeModules\) \}\)/);
  assert.doesNotMatch(read('src/loom/live-activity.mjs'), /eslint-disable|require\('react-native'\)/);
  assert.match(source, /void live\.setSession\(generation, connection === 'live'\)/);
  // Cleanup uses reusable reset, never permanent dispose: StrictMode setup -> cleanup -> setup
  // reuses the same controller. Real unmount still stops native work and retires late starts.
  assert.match(source, /useEffect\(\(\) => \(\) => \{ void live\.reset\(\) \}, \[live\]\)/);
  assert.doesNotMatch(source, /live\.dispose\(\)/);
  // Refresh drops the old snapshot before awaiting the list; an on card is not reset/disabled.
  const load = source.slice(source.indexOf('const load = useCallback('), source.indexOf('const loadRef = useRef(load)'));
  assert.match(load, /if \(mode === 'refresh'\) \{\s*[^}]*liveRef\.current\.invalidateSnapshot\(\)/);
  const refresh = load.slice(load.indexOf("if (mode === 'refresh')"), load.indexOf('await client.listThreads('));
  assert.match(refresh, /liveRef\.current\.invalidateSnapshot\(\)/);
  assert.doesNotMatch(refresh, /liveRef\.current\.(reset|disable)\(\)/);
  // A retired scan's catch reports a lost session only while stillCurrent().
  const scan = source.slice(source.indexOf('const scanActivity = useCallback('), source.indexOf('const load = useCallback('));
  assert.match(scan, /if \(isSessionLost\(failure\) && stillCurrent\(\)\)/);
  assert.doesNotMatch(scan, /isSessionLost\(failure\) && startedGeneration === generationRef\.current/);
  // No polling was introduced for the card or the list.
  assert.doesNotMatch(source, /setInterval|setTimeout/);
  // The same verified summary that feeds the banners is handed to the controller.
  assert.match(source, /const s = summarizeActivity\(listed, Array\.from\(reads\.values\(\)\)\)/);
  assert.match(source, /liveRef\.current\.applyVerified\(\{\s*generation: startedGeneration/);
  // The user toggle is the only caller of enable; nothing auto-enables.
  assert.equal((source.match(/live\.enable\(\)/g) ?? []).length, 1);
  assert.match(source, /testID="live-activity-toggle"/);
  assert.match(source, /describeLiveActivityError\(liveState\.error\)/);
  // No title, thread id or arbitrary server text is passed to the bridge.
  assert.doesNotMatch(source, /live\.(enable|applyVerified)\([^)]*title/);
  // No background permission, push or native storage is requested from JS.
  assert.doesNotMatch(source, /UIBackgroundModes|NSSupportsLiveActivities|UserDefaults|pushToken/);

  // Failed or unreadable list verification for the current generation withdraws the
  // old snapshot and stops the Lock Screen: no path may clear summary without reset.
  assert.equal((load.match(/liveRef\.current\.reset\(\)/g) ?? []).length, 4, 'null client, unreadable list, session loss, list error all reset');
  for (const clear of ['setError(read.error)', "setError(describeError(failure, 'The thread list could not be read.'))", 'if (client === null) {', 'if (isSessionLost(failure)) {']) {
    const at = load.indexOf(clear);
    assert.ok(at >= 0, clear);
    assert.ok(load.indexOf('liveRef.current.reset()', at) > at, `${clear} resets the controller`);
  }
});

test('native sources: counts-only attributes, no push, no storage, no network', () => {
  const counts = read('ios-intents/LoomCounts.swift');
  const swift = read('ios-intents/LoomLiveBridge.swift');
  const objc = read('ios-intents/LoomLiveBridge.m');
  const card = read('ios-widgets/LoomLiveCard.swift');
  const widgets = read('ios-widgets/LoomWidgets.swift');

  assert.match(counts, /import ActivityKit/);
  assert.match(counts, /@available\(iOS 16\.2, \*\)\s*struct LoomCounts: ActivityAttributes/);
  assert.match(counts, /struct ContentState: Codable, Hashable/);
  const fields = [...counts.matchAll(/^\s*let (\w+):/gm)].map((match) => match[1]);
  assert.deepEqual(fields, ['active', 'pending', 'verifiedAt', 'expiresAt']);

  assert.match(swift, /@objc\(LoomLiveBridge\)/);
  assert.match(swift, /Activity<LoomCounts>\.request\(\s*attributes: LoomCounts\(\),\s*content: activityContent,\s*pushType: nil\s*\)/);
  assert.match(swift, /guard let current = activities\.first else \{ return false \}/);
  assert.match(swift, /await current\.update\(content\(input\)\)/);
  assert.match(swift, /dismissalPolicy: \.immediate/);
  assert.match(swift, /ActivityAuthorizationInfo\(\)\.areActivitiesEnabled/);
  assert.match(swift, /staleDate: input\.expiresAt/);
  assert.match(swift, /staleInterval: TimeInterval = 60/);
  assert.match(objc, /RCT_EXTERN_REMAP_MODULE\(LoomLive, LoomLiveBridge, NSObject\)/);
  for (const name of ['start', 'update', 'stop']) {
    assert.match(objc, new RegExp(`RCT_EXTERN_METHOD\\(${name}:`));
  }

  // Availability: declarations are @available; runtime guards are #available.
  assert.match(counts, /@available\(iOS 16\.2, \*\)\s*struct LoomCounts/);
  assert.match(swift, /guard #available\(iOS 16\.2, \*\) else \{ throw LoomLiveFailure\.unavailable \}/);
  assert.match(swift, /guard #available\(iOS 16\.2, \*\) else \{ return false \}/);
  assert.match(swift, /guard #available\(iOS 16\.2, \*\) else \{ return \}/);
  assert.equal((swift.match(/#available\(iOS 16\.2, \*\)/g) ?? []).length, 3);
  assert.match(swift, /@available\(iOS 16\.2, \*\)\s*static func content\(_ input: LoomVerifiedState\) -> ActivityContent<LoomCounts\.ContentState>/);
  assert.equal((card.match(/@available\(iOS 16\.2, \*\)/g) ?? []).length, 2);
  assert.doesNotMatch(card, /#available\(iOS 16\.2/);
  assert.match(card, /@available\(iOS 16\.2, \*\)\s*struct LoomLiveCountsView/);
  assert.match(card, /@available\(iOS 16\.2, \*\)\s*struct LoomLiveCard: Widget/);

  const code = {
    counts: codeOf(counts),
    bridge: codeOf(swift),
    card: codeOf(card),
  };

  assert.match(card, /#if LOOM_LIVE_ACTIVITY/);
  assert.match(card, /ActivityConfiguration\(for: LoomCounts\.self\)/);
  assert.match(card, /Text\("Active \\\(state\.active\) · Pending \\\(state\.pending\)"\)/);
  assert.match(card, /Updated \\\(state\.verifiedAt, style: \.time\)/);
  assert.match(card, /Expired — open LOOM and refresh\./);
  assert.doesNotMatch(code.card, /threadId|title|message|prompt|token|agentName|deepLink|bot|intent/i);

  // Stale or expired: lock screen, expanded, compactLeading/Trailing and minimal
  // must not render counts; every count text sits behind the stale/expiry guard.
  assert.match(card, /private var hidesCounts: Bool \{\s*stale \|\| Date\(\) >= state\.expiresAt\s*\}/);
  assert.match(card, /if hidesCounts \{[\s\S]*?Expired — open LOOM and refresh\.[\s\S]*?\} else \{[\s\S]*?Active \\\(state\.active\)/);
  assert.match(card, /LoomLiveCountsView\(state: context\.state, stale: context\.isStale\)/);
  assert.match(card, /stale: context\.isStale\s*\)/);
  const compactTrailing = code.card.slice(code.card.indexOf('compactTrailing: {'));
  const minimal = compactTrailing.slice(compactTrailing.indexOf('minimal: {'));
  for (const [name, surface] of [['compactTrailing', compactTrailing.slice(0, compactTrailing.indexOf('minimal: {'))], ['minimal', minimal]]) {
    const guard = surface.indexOf('if context.isStale || Date() >= context.state.expiresAt');
    const refresh = surface.indexOf('Text("Refresh")');
    const counts = surface.indexOf('context.state.active');
    assert.ok(guard >= 0, `${name} has a stale/expiry guard`);
    assert.ok(guard < refresh && refresh < counts, `${name} shows neutral hint before counts`);
    assert.ok(surface.indexOf('} else {', guard) < counts, `${name} counts are in the else branch`);
  }
  // Lock screen, expanded and dynamic island: every count view is stale-aware.
  assert.equal(guardedCountsOutside(code.card), 0, 'no unguarded count text outside compact/minimal else branches');
  const compactAt = card.indexOf('compactTrailing: {');
  const compactGuardAt = card.indexOf('context.isStale || Date() >= context.state.expiresAt', compactAt);
  assert.ok(compactAt >= 0 && compactGuardAt > compactAt, 'compactTrailing guard sits inside its own branch');
  const minimalAt = card.indexOf('minimal: {', compactAt);
  assert.ok(minimalAt > compactAt, 'minimal branch comes after compactTrailing');
  assert.ok(card.indexOf('context.isStale || Date() >= context.state.expiresAt', minimalAt) > minimalAt, 'minimal guard sits inside its own branch');
  assert.ok(minimalAt > compactGuardAt, 'compactTrailing guard is before minimal');
  assert.match(widgets, /#if LOOM_LIVE_ACTIVITY\s*if #available\(iOS 16\.2, \*\) \{\s*LoomLiveCard\(\)\s*\}\s*#endif/);

  // Serial actor chain: no blocking lock in any async/Task path, stop is serialized too.
  assert.match(swift, /private actor LoomLiveSerial/);
  assert.doesNotMatch(swift, /NSLock|tailLock|\.lock\(\)|\.unlock\(\)/);
  assert.match(swift, /let previous = tail\s*let task = Task \{ \(\) -> T in\s*_ = await previous\?\.result/);
  assert.match(swift, /await self\.serial\.run \{\s*await LoomLiveActivities\.stop\(\)/);
  assert.match(swift, /try await self\.serial\.run \{\s*try await LoomLiveActivities\.start\(input\)/);
  assert.match(swift, /self\.serial\.run \{\s*await LoomLiveActivities\.update\(input\)/);
  // Provenance: no invented rakazo commit; original bridge, RokBot named only as layout reference.
  for (const [name, source] of [['counts', counts], ['bridge', swift], ['objc', objc], ['card', card]]) {
    assert.doesNotMatch(source, /rakazo@018a2183/i, name);
  }
  assert.match(card, /rokbot@018a2183/);
  assert.match(card, /independent LOOM rewrite/);
  assert.match(swift, /Original LOOM implementation/);
  assert.match(objc, /Original LOOM implementation/);

  for (const [name, source] of Object.entries(code)) {
    assert.doesNotMatch(source, /URLSession|WKWebView|NWConnection|https?:\/\//, name);
    assert.doesNotMatch(source, /UserDefaults|AppStorage|suiteName/, name);
    assert.doesNotMatch(source, /pushType: \.token|UIBackgroundModes|BGTask/, name);
    assert.doesNotMatch(source, /threadId|payload|prompt|bearer/i, name);
  }
});

test('package and test config are untouched by this optional feature', () => {
  const pkg = JSON.parse(read('package.json'));
  for (const dep of ['expo-notifications', 'expo-task-manager', 'expo-background-task', 'expo-widgets']) {
    assert.equal(Boolean(pkg.dependencies?.[dep] ?? pkg.devDependencies?.[dep]), false, dep);
  }
  assert.doesNotMatch(read('app.config.ts'), /UIBackgroundModes|NSSupportsLiveActivities|LOOM_LIVE_ACTIVITY/);
});
