/** Loom mobile takeover seat: who holds the control lease and how it ends.
 *
 * Node only: `node --test apps/mobile/tests/computer-seat.test.mjs`.
 *
 * These are the four exits a screen must never get wrong, driven against a recording
 * transport: hand-back, App background, unmount, and a connection that went away — plus the
 * two race outcomes that otherwise leak a lease (an `acquire` that answers after the screen
 * already left, and a `startView` that answers the same way).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SEAT_EXITS, SeatContractError, createControlSeat } from '../src/loom/computer-seat.mjs';

const VIEW = 'view-1';
const LEASE = { viewId: VIEW, controlId: 'control-1', generation: 2, expiresAt: 30_000, totalDeadline: 90_000 };
const OTHER = { viewId: VIEW, controlId: 'control-2', generation: 3, expiresAt: 30_000, totalDeadline: 90_000 };

/** A seat wired to two recorders; `failRelease` makes the Host refuse the hand-back. */
function harness({ now = 1000, failRelease = false } = {}) {
  const releases = [];
  const stops = [];
  const clock = { value: now };
  const seat = createControlSeat({
    release: async identity => {
      releases.push({ ...identity });
      if (failRelease) throw Object.assign(new Error('session_required'), { code: 'session_required' });
      return { released: true };
    },
    stopView: async viewId => {
      stops.push(viewId);
      return { stopped: true };
    },
    now: () => clock.value
  });
  return { seat, releases, stops, clock };
}

test('leaving hands control back once and closes the view once', async () => {
  const { seat, releases, stops } = harness();
  assert.equal(seat.attachView(VIEW, 1000), true);
  assert.equal(seat.hold(LEASE, 1000), true);
  assert.deepEqual(seat.held(), { viewId: VIEW, controlId: 'control-1', generation: 2, expiresAt: 30_000, totalDeadline: 90_000 });

  const result = await seat.leave('stop_view');
  assert.deepEqual(result, { reason: 'stop_view', released: 'ok', stopped: 'ok' });
  assert.deepEqual(releases, [{ viewId: VIEW, controlId: 'control-1', generation: 2 }]);
  assert.deepEqual(stops, [VIEW]);
  assert.equal(seat.lastFailure(), null, 'a confirmed exit has nothing to report');
  assert.equal(seat.held(), null);
  assert.equal(seat.view(), null);
  assert.equal(seat.closed(), true);
});

test('the same tick can never produce two releases', async () => {
  const { seat, releases, stops } = harness();
  seat.attachView(VIEW, 1000);
  seat.hold(LEASE, 1000);
  // App-background and unmount, or a stop button and a disconnect: same tick, one seat.
  const first = seat.leave('background');
  const second = seat.leave('unmount');
  assert.equal(first, second);
  await Promise.all([first, second]);
  assert.equal(releases.length, 1);
  assert.equal(stops.length, 1);
  // A third call after it settled stays memoised: still one wire call each.
  assert.deepEqual(await seat.leave('offline'), { reason: 'background', released: 'ok', stopped: 'ok' });
  assert.equal(releases.length, 1);
  assert.equal(stops.length, 1);
});

test('a lease that answers after the screen left is handed straight back', async () => {
  const { seat, releases } = harness();
  seat.attachView(VIEW, 1000);
  await seat.leave('background');
  assert.equal(releases.length, 0);
  // The acquire() reply lands here, after the exit.
  assert.equal(seat.hold(LEASE), false);
  // The release has already been called; only its promise is detached.
  assert.deepEqual(releases, [{ viewId: VIEW, controlId: 'control-1', generation: 2 }]);
  assert.equal(seat.held(), null);
});

test('a view that answers after the screen left is stopped', async () => {
  const { seat, stops } = harness();
  await seat.leave('unmount');
  assert.equal(seat.attachView('late-view', 1000), false);
  assert.deepEqual(stops, ['late-view']);
  assert.equal(seat.view(), null);
});

test('a refused hand-back is reported as unconfirmed and never retried', async () => {
  const { seat, releases, stops } = harness({ failRelease: true });
  seat.attachView(VIEW, 1000);
  seat.hold(LEASE, 1000);
  const result = await seat.leave('offline');
  assert.deepEqual(result, { reason: 'offline', released: 'unconfirmed', stopped: 'ok' });
  assert.deepEqual(stops, [VIEW]);
  // The cause is kept, so a screen can tell a dead Session from a Host that stayed quiet.
  assert.equal(seat.lastFailure().code, 'session_required');
  // No second attempt: the Host's own TTL and input deadman end what this app could not.
  await seat.leave('offline');
  assert.equal(releases.length, 1);
});

test('a view without control still closes, and never claims a release', async () => {
  const { seat, releases, stops } = harness();
  seat.attachView(VIEW, 1000);
  const result = await seat.leave('stop_view');
  assert.deepEqual(result, { reason: 'stop_view', released: 'none', stopped: 'ok' });
  assert.equal(releases.length, 0);
  assert.deepEqual(stops, [VIEW]);
});

test('handing control back first does not release twice when the screen closes later', async () => {
  const { seat, releases, stops } = harness();
  seat.attachView(VIEW, 1000);
  seat.hold(LEASE, 1000);
  assert.equal(await seat.releaseHeld(), 'ok');
  assert.equal(await seat.releaseHeld(), 'ok');
  assert.equal(releases.length, 1);
  const result = await seat.leave('unmount');
  assert.deepEqual(result, { reason: 'unmount', released: 'ok', stopped: 'ok' });
  assert.equal(releases.length, 1);
  assert.deepEqual(stops, [VIEW]);
});

test('a lease offered while another is held is released, and the fenced one stays', async () => {
  const { seat, releases } = harness();
  seat.attachView(VIEW, 1000);
  assert.equal(seat.hold(LEASE, 1000), true);
  assert.equal(seat.hold(OTHER, 1000), false);
  assert.deepEqual(releases, [{ viewId: VIEW, controlId: 'control-2', generation: 3 }]);
  assert.equal(seat.held().controlId, 'control-1');
  await seat.leave('stop_view');
  assert.deepEqual(releases.map(item => item.controlId), ['control-2', 'control-1']);
});

test('the deadline is LEAST(expiry, total) on this phone clock', () => {
  const { seat, clock } = harness({ now: 1000 });
  seat.attachView(VIEW, 1_000_000); // the Host said "my clock is 1_000_000", so skew is +999_000
  seat.hold({ ...LEASE, expiresAt: 1_030_000, totalDeadline: 1_200_000 }, 1_000_000);
  assert.equal(seat.skewMs(), 999_000);
  assert.equal(seat.deadlineLocal(), 31_000); // the expiry, not the later ceiling
  assert.equal(seat.expired(30_999), false);
  assert.equal(seat.expired(31_000), true);
  clock.value = 31_000;
  assert.equal(seat.expired(), true);
  // No lease, no deadline: an ended seat is not "expired forever".
  return seat.leave('deadline').then(() => {
    assert.equal(seat.deadlineLocal(), null);
    assert.equal(seat.expired(9e15), false);
  });
});

test('a heartbeat refreshes the same lease deadline and never re-holds or releases it', () => {
  const { seat, releases } = harness({ now: 1000 });
  seat.attachView(VIEW, 1_000_000); // skew +999_000
  seat.hold({ ...LEASE, expiresAt: 1_030_000, totalDeadline: 1_200_000 }, 1_000_000);
  assert.equal(seat.deadlineLocal(), 31_000);

  // The Host's heartbeat extends the TTL. Without this the seat would release a lease the
  // Host has just renewed, thirty seconds after the takeover began.
  assert.equal(seat.extend({ viewId: VIEW, controlId: 'control-1', generation: 2, expiresAt: 1_060_000, totalDeadline: 1_200_000 }), true);
  assert.equal(seat.deadlineLocal(), 61_000);
  assert.equal(seat.expired(31_000), false);
  assert.equal(seat.expired(61_000), true);
  assert.equal(releases.length, 0, 'a refresh is not a release');
  assert.equal(seat.held().controlId, 'control-1');

  // A reply for another control is neither adopted nor released.
  assert.equal(seat.extend({ viewId: VIEW, controlId: 'control-9', generation: 3, expiresAt: 1_090_000, totalDeadline: 1_200_000 }), false);
  assert.equal(seat.deadlineLocal(), 61_000);
  assert.equal(releases.length, 0);

  // A reply that claims a later ceiling cannot move the one the user consented to.
  assert.equal(seat.extend({ viewId: VIEW, controlId: 'control-1', generation: 2, expiresAt: 3_000_000, totalDeadline: 9_000_000 }), true);
  assert.equal(seat.deadlineLocal(), 201_000);
});

test('an offline exit before the view arrived releases a late lease and stops a late view', async () => {
  const { seat, releases, stops } = harness();
  // `startView` is still on the wire when the connection drops: no view id is known yet.
  await seat.leave('offline');
  assert.equal(seat.hold(LEASE), false);
  assert.equal(seat.attachView('late-view'), false);
  assert.deepEqual(releases, [{ viewId: VIEW, controlId: 'control-1', generation: 2 }]);
  assert.deepEqual(stops, ['late-view']);
});

test('an unknown exit label is normalised, and a seat without a port is refused', async () => {
  const { seat } = harness();
  assert.deepEqual(await seat.leave('whatever'), { reason: 'stop_view', released: 'none', stopped: 'none' });
  for (const reason of ['hand_back', 'stop_view', 'blur', 'background', 'unmount', 'offline', 'session_changed', 'deadline', 'input_failed']) {
    assert.ok(SEAT_EXITS.includes(reason), reason);
  }
  assert.throws(() => createControlSeat({}), error => error instanceof SeatContractError);
  assert.throws(() => createControlSeat({ release: async () => undefined }), error => error instanceof SeatContractError);
  assert.throws(() => createControlSeat(null), error => error instanceof SeatContractError);
});
