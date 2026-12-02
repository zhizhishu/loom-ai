import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeThreadMessages as merge, applySseMessageFrame as apply } from '../src/loom/thread-state.mjs';

test('page overlap replaces by id without changing either page', () => {
  const old = Object.freeze({ id: 'a', sequence: 2 });
  const changed = Object.freeze({ ...old, text: 'updated' });
  const page = Object.freeze([old]);
  assert.deepEqual(merge(page, [changed, { id: 'b', sequence: 1 }]), [{ id: 'b', sequence: 1 }, changed]);
  assert.deepEqual(page, [old]);
});
test('mixed positions have a consistent total order irrespective of delivery order', () => {
  const rows = [{ id: 'z', sequence: 3 }, { id: 'a', sequence: 3 }, { id: 'd', createdAt: '2026-02-02T00:00:00Z' }, { id: 'c', createdAt: '2026-01-02T00:00:00Z' }];
  for (const input of [rows, [...rows].reverse()]) assert.deepEqual(merge([], input).map(r => r.id), ['a', 'z', 'c', 'd']);
});
test('decoded message frames merge; bad rows cannot replace valid data', () => {
  const existing = [{ id: 'a', sequence: 2 }];
  const data = JSON.stringify({ messages: [{ id: 'a', sequence: null }, { id: 'b', sequence: 1 }] });
  assert.deepEqual(apply(existing, { event: 'message', data }), [{ id: 'b', sequence: 1 }, ...existing]);
  for (const frame of [null, { event: 'message', data: '{' }, { event: 'invalidate', data }, { event: 'resync', data }, { event: 'other', data }, { messages: [{ id: ' ', sequence: 2 }, { id: 'b', createdAt: 'invalid' }] }]) assert.equal(apply(existing, frame), existing);
});
