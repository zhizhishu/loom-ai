/** Loom mobile computer scrolling, and the guard that keeps a swipe from becoming a click.
 *
 * Node only: `node --test apps/mobile/tests/computer-scroll.test.mjs`.
 * No dependency is installed and nothing is contacted: every case drives the real builders
 * with plain objects, so what is asserted is the behaviour the phone will have.
 *
 * The wire shape is the Host's closed `wheel` event (`crates/loom-web/src/computer.rs`,
 * `eventBody` below), the detent convention is the desktop's own `wheelDetent`
 * (apps/desktop/src/renderer/src/loom-native/host-services.ts:181-190) as ComputerPanel.tsx
 * uses it (one gesture, one bounded notch — never a pixel distance), and the coordinates go
 * through the same `screenPoint` mapping a tap already uses.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TAP_SLOP_PX,
  eventBody,
  latchSwipe,
  screenPoint,
  scrollDetent,
  scrollWheelEvent,
  startScreenTouch,
  tapWithinSlop
} from '../src/loom/computer.mjs';

const MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// A 16:10 picture inside a taller phone box: the desktop is letterboxed top and bottom.
const PAINTED = { left: 0, top: 87.5, width: 400, height: 225 };
const BOUNDS = { x: 0, y: 0, width: 1920, height: 1080 };

test('a scroll button sends one bounded detent in the desktop’s own direction', () => {
  // Scrolling down is one notch toward the user, exactly like `deltaY > 0` on the desktop.
  assert.equal(scrollDetent('down'), -1);
  assert.equal(scrollDetent('up'), 1);
  // A direction this screen does not offer carries no scroll at all.
  for (const bad of ['left', 'right', '', null, undefined, -1, 0]) assert.equal(scrollDetent(bad), 0);
});

test('the notch is a closed wheel event at the middle of the picture', () => {
  const down = scrollWheelEvent(PAINTED, BOUNDS, 'down');
  assert.deepEqual(down, { kind: 'wheel', x: 960, y: 540, delta: -1 });
  // The event is the Host's own closed shape: nothing else rides along.
  assert.deepEqual(eventBody(down), down);
  assert.deepEqual(Object.keys(down).sort(), ['delta', 'kind', 'x', 'y']);

  assert.deepEqual(scrollWheelEvent(PAINTED, BOUNDS, 'up'), { kind: 'wheel', x: 960, y: 540, delta: 1 });
  // Non-origin bounds and a wider box still map through the painted rectangle.
  assert.deepEqual(
    scrollWheelEvent({ left: 200, top: 0, width: 400, height: 225 }, { x: -1920, y: 120, width: 1920, height: 1080 }, 'down'),
    { kind: 'wheel', x: -960, y: 660, delta: -1 }
  );
  // The middle of the picture is exactly what a tap at that point sends.
  assert.deepEqual(screenPoint(PAINTED, BOUNDS, 200, 87.5 + 112.5), { x: 960, y: 540 });

  // No rectangle to aim at, or a direction with no detent: no event is invented.
  assert.equal(scrollWheelEvent(PAINTED, BOUNDS, 'sideways'), null);
  assert.equal(scrollWheelEvent(null, BOUNDS, 'down'), null);
  assert.equal(scrollWheelEvent({ left: 0, top: 0, width: 0, height: 200 }, BOUNDS, 'down'), null);
  assert.equal(scrollWheelEvent(PAINTED, { x: 0, y: 0, width: 0, height: 1080 }, 'down'), null);
  assert.equal(scrollWheelEvent(PAINTED, { x: 0, y: 0, width: 1920, height: Number.NaN }, 'down'), null);
});

test('a press that travelled past the slop is a swipe, not a tap', () => {
  const start = { x: 100, y: 200 };
  assert.equal(tapWithinSlop(start, { x: 100, y: 200 }), true);
  assert.equal(tapWithinSlop(start, { x: 101, y: 201 }), true);
  // Exactly the slop is still a tap; one pixel past it is not.
  assert.equal(tapWithinSlop(start, { x: 100 + TAP_SLOP_PX, y: 200 }), true);
  assert.equal(tapWithinSlop(start, { x: 100 + TAP_SLOP_PX + 1, y: 200 }), false);
  // A vertical swipe of the size a page scroll has is never a click.
  assert.equal(tapWithinSlop(start, { x: 100, y: 260 }), false);
  assert.equal(tapWithinSlop(start, { x: 160, y: 200 }), false);
  // A hand-rolled slop is honoured, and a broken one falls back to the phone's own.
  assert.equal(tapWithinSlop(start, { x: 104, y: 200 }, 2), false);
  assert.equal(tapWithinSlop(start, { x: 104, y: 200 }, 8), true);
  assert.equal(tapWithinSlop(start, { x: 104, y: 200 }, Number.NaN), true);
  // A press with nothing measurable to compare is not called a tap.
  assert.equal(tapWithinSlop(null, { x: 100, y: 200 }), false);
  assert.equal(tapWithinSlop(start, null), false);
  assert.equal(tapWithinSlop(start, { x: Number.NaN, y: 200 }), false);
  assert.equal(tapWithinSlop(undefined, undefined), false);
});

test('a gesture that went out and came back still latches as a swipe', () => {
  // The production latch a touch gesture carries: its start point plus one sticky flag.
  const touch = { x: 100, y: 200, swiped: false };
  assert.equal(latchSwipe(touch, { x: 102, y: 201 }), false);
  // Out past the slop latches immediately, on the move itself; no release is needed.
  assert.equal(latchSwipe(touch, { x: 100, y: 260 }), true);
  assert.equal(touch.swiped, true);
  // Coming back to the exact start point never clears it: this is still the same scroll.
  assert.equal(latchSwipe(touch, { x: 100, y: 200 }), true);
  assert.equal(latchSwipe(touch, { x: 100, y: 199 }), true);
  // Only the next gesture's own start resets it.
  const next = { x: 100, y: 200, swiped: false };
  assert.equal(latchSwipe(next, { x: 101, y: 200 }), false);
  // A gesture with no start point is never reported as a scroll.
  assert.equal(latchSwipe(null, { x: 1, y: 1 }), false);
  assert.equal(latchSwipe(undefined, { x: 1, y: 1 }), false);
  // A point that cannot be measured latches: not sending a click is the safe direction.
  const broken = { x: 100, y: 200, swiped: false };
  assert.equal(latchSwipe(broken, { x: Number.NaN, y: 200 }), true);
});

test('a release past the tap limit and an extra finger both cancel the click', () => {
  const first = { pageX: 40, pageY: 20, touches: [{ identifier: 1 }] };
  const second = { ...first, touches: [...first.touches, { identifier: 2 }] };
  assert.equal(latchSwipe(startScreenTouch(first), { x: 51, y: 20 }), true);
  assert.equal(latchSwipe(startScreenTouch(second), { x: 40, y: 20 }), true);
  assert.equal(latchSwipe(startScreenTouch(first), { x: 50, y: 20 }), false);
});

test('the screen sends scrolls through the shared builder and guards its own taps', () => {
  const source = fs.readFileSync(path.join(MOBILE_ROOT, 'app/computer.tsx'), 'utf8');
  // Both scroll buttons exist and go through `scroll()`, never a hand-built event.
  assert.match(source, /testID="computer-scroll-up"/);
  assert.match(source, /testID="computer-scroll-down"/);
  assert.match(source, /onPress=\{\(\) => scroll\('up'\)\}/);
  assert.match(source, /onPress=\{\(\) => scroll\('down'\)\}/);
  assert.match(source, /scrollWheelEvent\(painted, picture\.bounds, direction\)/);
  // The wheel event is built in exactly one place, and it is the shared builder.
  assert.doesNotMatch(source, /kind: 'wheel'/);

  // A swipe sends nothing: the gesture latches on its own touch moves, and the press reads
  // that latch directly — never onPressOut-before-onPress ordering.
  assert.match(source, /onTouchStart=\{event => \{/);
  assert.match(source, /onTouchMove=\{event => \{/);
  assert.match(source, /latchSwipe\(touchRef\.current, \{ x: event\.nativeEvent\.pageX, y: event\.nativeEvent\.pageY \}\)/);
  assert.match(source, /touchRef\.current = startScreenTouch\(event\.nativeEvent\)/);
  assert.match(source, /const swiped = latchSwipe\(touchRef\.current, \{ x: event\.nativeEvent\.pageX, y: event\.nativeEvent\.pageY \}\)/);
  assert.match(source, /if \(swiped\) return/);
  assert.doesNotMatch(source, /onPressOut=/);
  // No fake drag: this screen never sends a pointer move, and has no drag gesture at all.
  assert.doesNotMatch(source, /action: 'move'/);
  assert.doesNotMatch(source, /PanResponder|drag|onLongPress/);
});
