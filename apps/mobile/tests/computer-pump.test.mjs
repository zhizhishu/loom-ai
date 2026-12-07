/** Loom mobile frame pump: one capture at a time, and a stop that really stops.
 *
 * Node only: `node --test apps/mobile/tests/computer-pump.test.mjs`.
 *
 * The clock is injected, so every timer below is fired by the test and nothing waits on a
 * real millisecond. What is asserted is the behaviour a phone needs: a single flight, a
 * coalesced follow-up, the Host's own capture floor, and a `stop()` after which a reply that
 * is still on the wire cannot paint or schedule anything.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTROL_FRAME_INTERVAL_MS,
  MIN_FRAME_INTERVAL_MS,
  VIEW_FRAME_INTERVAL_MS,
  createFramePump,
  frameIntervalMs
} from '../src/loom/computer.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));

/** A hand-driven clock: `advance` fires every timer due in that window, in order. */
function manualClock(start = 1000) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimeout: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: current + Math.max(0, ms), callback });
      return id;
    },
    clearTimeout: id => { timers.delete(id); },
    pending: () => [...timers.values()].map(timer => timer.at - current).sort((left, right) => left - right),
    async advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((left, right) => left[1].at - right[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        current = due[1].at;
        due[1].callback();
        await flush();
      }
      current = target;
      await flush();
    }
  };
}

function deferred() {
  let settle;
  let fail;
  const promise = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
  return { promise, resolve: settle, reject: fail };
}

test('the pump reads one frame at a time and then keeps its own cadence', async () => {
  const clock = manualClock();
  const frames = [];
  const failures = [];
  const captures = [];
  const pump = createFramePump({
    capture: async () => {
      captures.push(clock.now());
      return { seq: captures.length };
    },
    onFrame: frame => frames.push(frame),
    onError: error => failures.push(error),
    interval: () => VIEW_FRAME_INTERVAL_MS,
    minIntervalMs: MIN_FRAME_INTERVAL_MS,
    clock
  });

  pump.start();
  await flush();
  assert.equal(captures.length, 1);
  assert.deepEqual(frames, [{ seq: 1 }]);
  assert.deepEqual(failures, []);
  // The next read is scheduled at the view cadence, not at the floor.
  assert.deepEqual(clock.pending(), [VIEW_FRAME_INTERVAL_MS]);

  await clock.advance(VIEW_FRAME_INTERVAL_MS);
  assert.equal(captures.length, 2);
  assert.deepEqual(frames, [{ seq: 1 }, { seq: 2 }]);
});

test('a wake during a read coalesces into exactly one follow-up', async () => {
  const clock = manualClock();
  const gate = deferred();
  const captures = [];
  const frames = [];
  const pump = createFramePump({
    capture: () => {
      captures.push(clock.now());
      return capture$();
    },
    onFrame: frame => frames.push(frame),
    onError: () => assert.fail('a ready capture must not fail'),
    interval: () => VIEW_FRAME_INTERVAL_MS,
    minIntervalMs: MIN_FRAME_INTERVAL_MS,
    clock
  });
  let pending = null;
  function capture$() {
    pending = deferred();
    return pending.promise;
  }

  pump.start();
  await flush();
  assert.equal(captures.length, 1);
  // Three taps while the first read is still on the wire: one coalesced follow-up, never a
  // second concurrent read.
  pump.wake();
  pump.wake();
  pump.wake();
  assert.equal(captures.length, 1);

  pending.resolve({ seq: 1 });
  await flush();
  assert.deepEqual(frames, [{ seq: 1 }]);
  // The follow-up waits out the Host floor measured from the completion.
  assert.deepEqual(clock.pending(), [MIN_FRAME_INTERVAL_MS]);
  await clock.advance(MIN_FRAME_INTERVAL_MS);
  assert.equal(captures.length, 2);
});

test('an immediate wake after a confirmed tap waits for the Host’s floor', async () => {
  const clock = manualClock();
  const captures = [];
  const pump = createFramePump({
    capture: async () => { captures.push(clock.now()); return { seq: captures.length }; },
    onFrame: () => undefined,
    onError: () => assert.fail('a ready capture must not fail'),
    interval: () => VIEW_FRAME_INTERVAL_MS,
    minIntervalMs: MIN_FRAME_INTERVAL_MS,
    clock
  });
  pump.start();
  await flush();
  assert.equal(captures.length, 1);
  // Nothing has elapsed: a wake now must not spend its one request on a throttle refusal.
  pump.wake();
  await flush();
  assert.equal(captures.length, 1);
  assert.deepEqual(clock.pending(), [MIN_FRAME_INTERVAL_MS]);
  await clock.advance(MIN_FRAME_INTERVAL_MS);
  assert.equal(captures.length, 2);
  assert.equal(captures[1] - captures[0], MIN_FRAME_INTERVAL_MS);
});

test('the cadence switches with control without tearing down the read in flight', async () => {
  const clock = manualClock();
  let controlling = false;
  const pump = createFramePump({
    capture: async () => ({ seq: 1 }),
    onFrame: () => undefined,
    onError: () => assert.fail('a ready capture must not fail'),
    interval: () => frameIntervalMs(controlling),
    minIntervalMs: MIN_FRAME_INTERVAL_MS,
    clock
  });
  assert.equal(frameIntervalMs(false), VIEW_FRAME_INTERVAL_MS);
  assert.equal(frameIntervalMs(true), CONTROL_FRAME_INTERVAL_MS);
  assert.ok(CONTROL_FRAME_INTERVAL_MS >= MIN_FRAME_INTERVAL_MS);
  pump.start();
  await flush();
  assert.deepEqual(clock.pending(), [VIEW_FRAME_INTERVAL_MS]);
  // Taking control re-rates the *next* schedule only.
  controlling = true;
  pump.wake();
  await flush();
  assert.deepEqual(clock.pending(), [MIN_FRAME_INTERVAL_MS]);
  await clock.advance(MIN_FRAME_INTERVAL_MS);
  assert.deepEqual(clock.pending(), [CONTROL_FRAME_INTERVAL_MS]);
});

test('stop ends the loop: a reply still on the wire paints nothing and schedules nothing', async () => {
  const clock = manualClock();
  const pending = deferred();
  const frames = [];
  let captures = 0;
  const pump = createFramePump({
    capture: () => { captures += 1; return pending.promise; },
    onFrame: frame => frames.push(frame),
    onError: () => assert.fail('a stopped pump must not report the reply either'),
    interval: () => VIEW_FRAME_INTERVAL_MS,
    minIntervalMs: MIN_FRAME_INTERVAL_MS,
    clock
  });
  pump.start();
  await flush();
  assert.equal(captures, 1);
  pump.stop();
  assert.equal(pump.stopped(), true);
  // The bytes arrive after the user already stopped: they are dropped.
  pending.resolve({ seq: 1 });
  await flush();
  assert.deepEqual(frames, []);
  assert.deepEqual(clock.pending(), []);
  // And nothing can restart it, not even a tap that was queued behind the stop.
  pump.wake();
  await flush();
  assert.equal(captures, 1);
  assert.deepEqual(clock.pending(), []);
  // A second stop is harmless.
  pump.stop();
});

test('a failed read is reported once and never retried', async () => {
  const clock = manualClock();
  const failures = [];
  let captures = 0;
  const pump = createFramePump({
    capture: async () => { captures += 1; throw Object.assign(new Error('view expired'), { code: 'computer_view_expired' }); },
    onFrame: () => assert.fail('a failed read paints nothing'),
    onError: error => failures.push(error),
    interval: () => VIEW_FRAME_INTERVAL_MS,
    minIntervalMs: MIN_FRAME_INTERVAL_MS,
    clock
  });
  pump.start();
  await flush();
  assert.equal(captures, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, 'computer_view_expired');
  assert.deepEqual(clock.pending(), []);
  pump.wake();
  await flush();
  assert.equal(captures, 1);
});

test('an inactive pump reads nothing, and comes back on the next wake', async () => {
  const clock = manualClock();
  let visible = false;
  let captures = 0;
  const pump = createFramePump({
    capture: async () => { captures += 1; return { seq: captures }; },
    onFrame: () => undefined,
    onError: () => assert.fail('a ready capture must not fail'),
    interval: () => VIEW_FRAME_INTERVAL_MS,
    minIntervalMs: MIN_FRAME_INTERVAL_MS,
    active: () => visible,
    clock
  });
  pump.start();
  await flush();
  assert.equal(captures, 0);
  pump.wake();
  await flush();
  assert.equal(captures, 0);
  assert.deepEqual(clock.pending(), []);
  visible = true;
  pump.wake();
  await flush();
  assert.equal(captures, 1);
});
