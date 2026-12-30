/** Loom mobile activity-summary tests.
 *
 * Node only: `node --test apps/mobile/tests/activity-summary.test.mjs`.
 * No dependency is installed and nothing outside this process is touched.
 *
 * The cases pin the real Host v9 projection fields the screens rely on: active
 * work is only queued/running/waiting agentRuns, a missing agentRuns or unknown
 * run status is unknown (never exactly zero), approvals are owned independently
 * by readThreadView, finished runs never count and no message/approval content
 * leaks into the summary.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ACTIVE_RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  isActiveRunStatus,
  readThreadActivity,
  summarizeActivity,
} from '../src/loom/activity-summary.mjs';

const MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(MOBILE_ROOT, relative), 'utf8');

function projection(overrides = {}) {
  return {
    schemaVersion: 9,
    throughGlobalSequence: 42,
    thread: { id: 'thread-1', title: 'Real thread' },
    members: [
      { agentId: 'agent-a', displayName: 'Alice' },
      { agentId: 'agent-b', displayName: 'Bob' },
    ],
    messages: [
      {
        id: 'm1',
        body: 'SECRET BODY',
        sequence: 1,
        authorType: 'user',
        createdAt: '2026-01-01T00:00:00Z',
        withdrawn: false,
      },
    ],
    approvals: [],
    agentRuns: [
      { id: 'run-running', status: 'running', agentId: 'agent-a', purpose: 'SECRET PURPOSE' },
      { id: 'run-queued', status: 'queued', agentId: 'agent-b' },
      { id: 'run-waiting', status: 'waiting', agentId: 'unknown-agent' },
      { id: 'run-ok', status: 'succeeded', agentId: 'agent-a' },
      { id: 'run-fail', status: 'failed', agentId: 'agent-a' },
      { id: 'run-cancel', status: 'cancelled', agentId: 'agent-a' },
    ],
    ...overrides,
  };
}

test('active run statuses are the three unfinished Core states', () => {
  assert.deepEqual([...ACTIVE_RUN_STATUSES], ['queued', 'running', 'waiting']);
  assert.deepEqual([...TERMINAL_RUN_STATUSES], ['succeeded', 'failed', 'cancelled']);
  for (const status of ACTIVE_RUN_STATUSES) assert.equal(isActiveRunStatus(status), true);
  for (const status of [...TERMINAL_RUN_STATUSES, 'unknown', '', null, undefined, 1]) {
    assert.equal(isActiveRunStatus(status), false, String(status));
  }
});

test('readThreadActivity reads real v9 agentRuns and carries no content', () => {
  const result = readThreadActivity(projection());
  assert.equal(result.ok, true);
  assert.equal(result.value.threadId, 'thread-1');
  assert.equal(result.value.activeCount, 3);
  assert.deepEqual(result.value.activeRuns, [
    { id: 'run-running', status: 'running', agentId: 'agent-a', agentName: 'Alice' },
    { id: 'run-queued', status: 'queued', agentId: 'agent-b', agentName: 'Bob' },
    { id: 'run-waiting', status: 'waiting', agentId: 'unknown-agent', agentName: null },
  ]);

  const serialized = JSON.stringify(result);
  for (const secret of ['SECRET BODY', 'SECRET PURPOSE']) {
    assert.equal(serialized.includes(secret), false, `${secret} must not be carried`);
  }
  assert.equal(Object.hasOwn(result.value, 'messages'), false);
  assert.equal(Object.hasOwn(result.value, 'approvals'), false);
});

test('explicit empty agentRuns is zero active work; a missing field is unknown, not zero', () => {
  const empty = readThreadActivity(projection({ agentRuns: [] }));
  assert.equal(empty.ok, true);
  assert.equal(empty.value.activeCount, 0);
  assert.deepEqual(empty.value.activeRuns, []);

  // A non-v9/legacy projection cannot be read as "exactly zero work".
  for (const raw of [
    projection({ schemaVersion: 8 }),
    { schemaVersion: 8, throughGlobalSequence: 1, thread: { id: 't1', title: 'x' }, messages: [], approvals: [] },
    null,
    [],
  ]) {
    const result = readThreadActivity(raw);
    assert.equal(result.ok, false, JSON.stringify(raw));
  }
});

test('approvals shape is owned elsewhere and cannot break active-work parsing', () => {
  // Non-pending approvals may carry a future status shape; readThreadActivity
  // ignores approvals entirely, so real active work still decodes.
  const raw = projection({
    approvals: [
      { id: 'approval-1', status: 'pending' },
      { id: 'approval-future', status: 'interrupted' },
      { id: 'approval-nostatus' },
    ],
  });
  const result = readThreadActivity(raw);
  assert.equal(result.ok, true);
  assert.equal(result.value.activeCount, 3);
});

test('malformed projections fail closed instead of looking clear', () => {
  const cases = [
    null,
    [],
    projection({ schemaVersion: 8 }),
    projection({ throughGlobalSequence: Number.NaN }),
    projection({ thread: { id: ' ', title: 'x' } }),
    projection({ thread: { id: 'x', title: '' } }),
    projection({ agentRuns: undefined }),
    projection({ agentRuns: null }),
    projection({ agentRuns: {} }),
    projection({ agentRuns: [null] }),
    projection({ agentRuns: [{ id: 'run', status: 'paused' }] }),
    projection({ agentRuns: [{ status: 'running' }] }),
    projection({ agentRuns: [{ id: 'run', status: 'running', agentId: 7 }] }),
  ];
  for (const raw of cases) {
    const result = readThreadActivity(raw);
    assert.equal(result.ok, false, JSON.stringify(raw));
    assert.match(result.error, /cannot read the .* this server sent/);
  }
});

test('summarizeActivity keeps list order, dedupes, ignores unlisted reads and separates unknowns', () => {
  const listed = [
    { id: 't2', title: 'Two' },
    { id: 't1', title: 'One' },
    { id: 't2', title: 'Duplicate two' },
    { id: 't3', title: 'Three' },
  ];
  const t2 = readThreadActivity(projection({
    thread: { id: 't2', title: 'Two' },
    agentRuns: [{ id: 'run-2', status: 'running', agentId: 'agent-a' }],
  }));
  const t1 = readThreadActivity(projection({
    thread: { id: 't1', title: 'One' },
    agentRuns: [{ id: 'run-1', status: 'succeeded', agentId: 'agent-a' }],
  }));
  const extra = readThreadActivity(projection({
    thread: { id: 't4', title: 'Extra' },
    agentRuns: [{ id: 'run-4', status: 'running' }],
  }));
  const summary = summarizeActivity(listed, [
    { threadId: 't2', pendingApprovals: 0, activeRuns: t2.value.activeRuns },
    { threadId: 't1', pendingApprovals: 2, activeRuns: t1.value.activeRuns },
    { threadId: 't4', pendingApprovals: 1, activeRuns: extra.value.activeRuns },
  ]);

  assert.equal(summary.total, 3);
  assert.deepEqual(summary.active, [{ threadId: 't2', title: 'Two', activeCount: 1 }]);
  assert.deepEqual(summary.pending, [{ threadId: 't1', title: 'One', pendingApprovals: 2 }]);
  assert.deepEqual(summary.unknownActive, ['t3']);
  assert.deepEqual(summary.unknownPending, ['t3']);
});

test('a missing agentRuns leaves pending approvals working and active work unknown', () => {
  const listed = [{ id: 't1', title: 'One' }];
  const summary = summarizeActivity(listed, [
    { threadId: 't1', pendingApprovals: 1, activeRuns: null },
  ]);
  assert.deepEqual(summary.active, []);
  assert.deepEqual(summary.pending, [{ threadId: 't1', title: 'One', pendingApprovals: 1 }]);
  assert.deepEqual(summary.unknownActive, ['t1'], 'active work is unknown, not exactly zero');
  assert.deepEqual(summary.unknownPending, []);
});

test('missing or failed approvals stay unknown without hiding known active work', () => {
  const listed = [{ id: 't1', title: 'One' }, { id: 't2', title: 'Two' }];
  const summary = summarizeActivity(listed, [
    { threadId: 't1', pendingApprovals: null, activeRuns: [{ id: 'r1', status: 'running' }] },
  ]);
  assert.deepEqual(summary.active, [{ threadId: 't1', title: 'One', activeCount: 1 }]);
  assert.deepEqual(summary.pending, []);
  assert.deepEqual(summary.unknownPending, ['t1', 't2']);
  assert.deepEqual(summary.unknownActive, ['t2']);
});

test('unknown run statuses are never counted as zero or finished', () => {
  const summary = summarizeActivity([{ id: 't1', title: 'One' }], [
    { threadId: 't1', pendingApprovals: 0, activeRuns: [{ id: 'r1', status: 'paused' }] },
  ]);
  assert.deepEqual(summary.active, []);
  assert.deepEqual(summary.unknownActive, ['t1']);
});

// -- shipped screen wiring ---------------------------------------------------

test('screens use real v9 activity, protect thread identity and avoid focus/reconnect rescans', () => {
  const list = read('app/index.tsx');
  const thread = read('app/thread/[id].tsx');

  // The list uses the existing single threads.open scan for both approvals and activity.
  assert.match(list, /scanPendingApprovals\(/);
  assert.equal((list.match(/client\.openThread\(/g) ?? []).length, 1, 'one openThread read per listed thread, no duplicate scan');
  assert.match(list, /readThreadActivity\(raw\)/);
  assert.match(list, /activity\.ok && activity\.value\.threadId === threadId/);
  assert.match(list, /summarizeActivity\(listed/);
  assert.match(list, /testID="active-work"/);
  assert.match(list, /testID="pending-approvals"/);
  assert.match(list, /router\.push\(\{ pathname: '\/thread\/\[id\]', params: \{ id: leadingActive\.threadId \} \}\)/);
  assert.match(list, /router\.push\(\{ pathname: '\/thread\/\[id\]', params: \{ id: leadingPending\.threadId \} \}\)/);
  assert.match(list, /connection === 'live'/);
  assert.doesNotMatch(list, /useFocusEffect\(/);
  assert.doesNotMatch(list, /setInterval\(|setTimeout\(/);

  // The thread screen reads the same projection, keeps messages/approvals when
  // activity parsing fails, rejects only another threadId, and guards late replies
  // by generation + token.
  assert.match(thread, /readThreadActivity\(raw\)/);
  assert.match(thread, /activityRead\.ok && activityRead\.value\.threadId === threadId/);
  assert.match(thread, /testID="thread-active-work"/);
  assert.match(thread, /setView\(read\.value\)/);
  assert.match(thread, /liveRef\.current && activityKnown/);
  assert.match(thread, /The Host answered for a different thread/);
  assert.doesNotMatch(thread, /if \(!activityRead\.ok\)/);
  assert.match(thread, /live && liveView && view !== null/);
  assert.match(thread, /loadTokenRef/);
  assert.match(thread, /questionsTokenRef/);
  assert.match(thread, /generationRef\.current === startedAt/);
  assert.doesNotMatch(thread, /setInterval\(/);
  assert.doesNotMatch(thread, /useFocusEffect\(|wasLiveRef/);

  // This slice writes no widget/notification data and adds no background permission.
  for (const source of [list, thread]) {
    assert.doesNotMatch(source, /WidgetCenter|ActivityKit|ActivityConfiguration|UserDefaults|NSSupportsLiveActivities|UIBackgroundModes/);
  }
});
