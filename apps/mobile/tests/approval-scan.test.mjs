/** Loom mobile pending-approval scan + settings reconnect handler tests.
 *
 * Node only: `node --test apps/mobile/tests/approval-scan.test.mjs`.
 * No dependency is installed and nothing outside this process is touched.
 *
 * The scan cases pin the semantics the thread list depends on: every listed thread is
 * asked about (an older listed row is never skipped), a thread is marked pending only
 * after its own verified projection listed a pending approval, and an unreadable or
 * malformed answer stays *unknown* rather than "clear".
 *
 * The reconnect cases drive the REAL `reconnect()` from `app/settings.tsx`: its source
 * is lifted out of the component and evaluated with mock collaborators (the same
 * technique `ios-blockers.test.mjs` uses for `app/_layout.tsx`), so nothing here
 * restates the shipped decisions while expo/react-native stay out of the process.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { approvalScanPlan, scanPendingApprovals } from '../src/loom/approval-scan.mjs';

const MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** A reader that answers from a table; anything absent from it fails to read. */
function reader(table, journal) {
  return async (threadId) => {
    journal?.push(threadId);
    const answer = table[threadId];
    if (answer === undefined) return { ok: false };
    if (answer instanceof Error) throw answer;
    return answer;
  };
}

// -- the scan ---------------------------------------------------------------

test('the plan keeps list order, drops repeats and junk, and hands ids on verbatim', () => {
  assert.deepEqual(approvalScanPlan(['b', 'a', 'b', 'c']), ['b', 'a', 'c']);
  // The Host's spelling is the only spelling: no trim, no case folding.
  assert.deepEqual(approvalScanPlan([' t1', 'T1', 't1 ']), [' t1', 'T1', 't1 ']);
  assert.deepEqual(approvalScanPlan(['a', '', '   ', 'b', null, 7, {}, 'c']), ['a', 'b', 'c']);
  assert.deepEqual(approvalScanPlan('a'), []);
  assert.deepEqual(approvalScanPlan(undefined), []);
});

test('nothing listed is skipped: every row of a finite list is planned', () => {
  const listed = Array.from({ length: 12 }, (_, index) => `t${index + 1}`);
  assert.deepEqual(approvalScanPlan(listed), listed);
});

test('an older listed row is still read and still marked pending', async () => {
  const journal = [];
  const listed = ['t1', 't2', 't3', 't4', 't5', 't6', 't7'];
  const table = Object.fromEntries(listed.map((id) => [id, { ok: true, pendingApprovals: 0 }]));
  // Only the oldest row of the list is waiting for a decision.
  table.t7 = { ok: true, pendingApprovals: 1 };
  const result = await scanPendingApprovals(listed, reader(table, journal));
  assert.deepEqual(journal, listed);
  assert.deepEqual(result, { pending: ['t7'], scanned: 7, failed: 0, total: 7, complete: true });
});

test('only a verified projection with a pending approval marks a thread pending', async () => {
  const journal = [];
  const result = await scanPendingApprovals(
    ['approve-me', 'resolved-only', 'nothing'],
    reader(
      {
        // readThreadView keeps only `status: 'pending'` cards, so one card is one pending approval.
        'approve-me': { ok: true, pendingApprovals: 2 },
        // A resolved approval and an absent approval both arrive as zero cards.
        'resolved-only': { ok: true, pendingApprovals: 0 },
        nothing: { ok: true, pendingApprovals: 0 },
      },
      journal,
    ),
  );
  assert.deepEqual(journal, ['approve-me', 'resolved-only', 'nothing']);
  assert.deepEqual(result, { pending: ['approve-me'], scanned: 3, failed: 0, total: 3, complete: true });
});

test('an unreadable thread is unknown, never "no approvals"', async () => {
  const refused = await scanPendingApprovals(
    ['refused', 'approved', 'threw'],
    reader({
      refused: { ok: false },
      approved: { ok: true, pendingApprovals: 1 },
      threw: new Error('the Host answered with an unreadable projection'),
    }),
  );
  assert.deepEqual(refused.pending, ['approved']);
  assert.equal(refused.failed, 2);
  assert.equal(refused.scanned, 3);
  // The list can say "could not be checked" instead of claiming these are clear.
  assert.equal(refused.complete, false);

  const allFailed = await scanPendingApprovals(['a', 'b'], async () => {
    throw new Error('offline');
  });
  assert.deepEqual(allFailed.pending, []);
  assert.equal(allFailed.failed, 2);
  assert.equal(allFailed.complete, false);
});

test('an answer without a usable count is a failure, not an empty verdict', async () => {
  const result = await scanPendingApprovals(['shape'], async () => ({ pendingApprovals: 3 }));
  assert.deepEqual(result.pending, []);
  assert.equal(result.failed, 1);
  assert.equal(result.complete, false);
});

test('a count that is not a non-negative integer is unknown, not clear', async () => {
  // A NaN, negative, fractional, infinite or non-numeric count is a broken reply: it
  // cannot be read as "this thread has nothing pending".
  for (const count of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, '1', null, undefined]) {
    const result = await scanPendingApprovals(['shape'], async () => ({ ok: true, pendingApprovals: count }));
    assert.deepEqual(result.pending, [], `pending for ${String(count)}`);
    assert.equal(result.failed, 1, `failed for ${String(count)}`);
    assert.equal(result.complete, false, `complete for ${String(count)}`);
  }
  // Zero is a real answer and the only one that means "nothing pending".
  const cleared = await scanPendingApprovals(['shape'], async () => ({ ok: true, pendingApprovals: 0 }));
  assert.deepEqual(cleared, { pending: [], scanned: 1, failed: 0, total: 1, complete: true });
});

test('one list is read one thread at a time, in list order', async () => {
  const ids = ['t1', 't2', 't3', 't4', 't5', 't6', 't7'];
  let inFlight = 0;
  let overlapped = false;
  const seen = [];
  const result = await scanPendingApprovals(ids, async (threadId) => {
    inFlight += 1;
    if (inFlight > 1) overlapped = true;
    seen.push(threadId);
    await new Promise((resolve) => setImmediate(resolve));
    inFlight -= 1;
    return { ok: true, pendingApprovals: threadId === 't5' ? 1 : 0 };
  });

  assert.equal(overlapped, false, 'reads must not overlap');
  assert.deepEqual(seen, ids);
  assert.deepEqual(result, { pending: ['t5'], scanned: 7, failed: 0, total: 7, complete: true });
});

test('a missing reader plans the work but verifies nothing', async () => {
  const result = await scanPendingApprovals(['t1'], undefined);
  assert.deepEqual(result, { pending: [], scanned: 0, failed: 0, total: 1, complete: false });
  const nothingListed = await scanPendingApprovals([], reader({}));
  assert.deepEqual(nothingListed, { pending: [], scanned: 0, failed: 0, total: 0, complete: true });
});

// -- the shipped settings reconnect handler ---------------------------------

/** `async function reconnect() {…}` from app/settings.tsx, bounded by the next handler. */
function reconnectSource() {
  const source = fs.readFileSync(path.join(MOBILE_ROOT, 'app/settings.tsx'), 'utf8');
  const declaration = 'async function reconnect() {';
  const nextDeclaration = 'async function switchServer() {';
  const start = source.indexOf(`  ${declaration}`);
  assert.notEqual(start, -1, 'app/settings.tsx must keep `async function reconnect() {`');
  assert.equal(source.indexOf(declaration, start + declaration.length), -1, 'exactly one reconnect() is expected');
  const end = source.indexOf(`  ${nextDeclaration}`, start + declaration.length);
  assert.notEqual(end, -1, 'app/settings.tsx must keep switchServer() after reconnect()');
  assert.equal(source.indexOf(nextDeclaration, end + nextDeclaration.length), -1, 'exactly one switchServer() is expected');
  const extracted = source.slice(start, end).trimEnd();
  assert.doesNotMatch(extracted, /: number|as const|: string/, 'the extracted handler must be plain JavaScript');
  return extracted;
}

/** The shipped handler with mock collaborators; every call it makes is recorded. */
function reconnectHarness({ listThreads, isStale = () => false, isLost }) {
  const journal = [];
  const notes = [];
  const errors = [];
  const busy = [];
  const reported = [];
  const reconnect = new Function(
    'client',
    'busy',
    'generationRef',
    'start',
    'stale',
    'isSessionLost',
    'session',
    'describeError',
    'setNote',
    'setError',
    'setBusy',
    `${reconnectSource()}
  return reconnect`,
  )(
    {
      listThreads: async (params) => {
        journal.push(['listThreads', params]);
        return listThreads();
      },
      // Present but must never be called: reconnect is a read, not a renewal.
      renew: async () => {
        journal.push(['renew']);
        return true;
      },
    },
    null,
    { current: 7 },
    (next) => busy.push(next),
    () => isStale(),
    (error) => (isLost === undefined ? error?.code === 'session_required' : isLost(error)),
    { reportSessionLost: (message) => reported.push(message) },
    (error, fallback) => (error instanceof Error && error.message ? error.message : fallback),
    (note) => notes.push(note),
    (error) => errors.push(error),
    (value) => busy.push(value),
  );
  return { run: reconnect, journal, notes, errors, busy, reported };
}

test('reconnect makes exactly one Host read and reports that answer', async () => {
  const harness = reconnectHarness({ listThreads: async () => ({ schemaVersion: 3 }) });
  await harness.run();
  assert.deepEqual(harness.journal, [['listThreads', {}]]);
  assert.deepEqual(harness.notes, ['The Host answered a thread-list request just now.']);
  assert.doesNotMatch(harness.notes[0], /renew/i);
  assert.deepEqual(harness.errors, []);
  assert.deepEqual(harness.busy, ['reconnect', null]);
});

test('the report comes from the Host read alone', async () => {
  const harness = reconnectHarness({
    listThreads: async () => {
      throw new Error('no route to host');
    },
  });
  await harness.run();
  assert.deepEqual(harness.journal, [['listThreads', {}]]);
  assert.deepEqual(harness.notes, []);
  assert.deepEqual(harness.errors, ['no route to host']);
});

test('a lost session during reconnect is reported, not shown as an error box', async () => {
  const lost = Object.assign(new Error('The session has ended.'), { code: 'session_required' });
  const harness = reconnectHarness({
    listThreads: async () => {
      throw lost;
    },
  });
  await harness.run();
  assert.deepEqual(harness.reported, ['The session has ended.']);
  assert.deepEqual(harness.notes, []);
  assert.deepEqual(harness.errors, []);
});

test('a stale answer is dropped, and busy is still released', async () => {
  const answered = reconnectHarness({ listThreads: async () => ({}), isStale: () => true });
  await answered.run();
  assert.deepEqual(answered.notes, []);
  assert.deepEqual(answered.errors, []);
  assert.deepEqual(answered.busy, ['reconnect', null]);

  const failed = reconnectHarness({
    listThreads: async () => {
      throw new Error('offline');
    },
    isStale: () => true,
  });
  await failed.run();
  assert.deepEqual(failed.errors, []);
  assert.deepEqual(failed.busy, ['reconnect', null]);
});

test('a stale session_required is never reported onto the newer session', async () => {
  const lost = Object.assign(new Error('The session has ended.'), { code: 'session_required' });
  const harness = reconnectHarness({
    listThreads: async () => {
      throw lost;
    },
    isStale: () => true,
  });
  await harness.run();
  // The answer belongs to a session that is gone: reporting it would end the new one.
  assert.deepEqual(harness.reported, []);
  assert.deepEqual(harness.notes, []);
  assert.deepEqual(harness.errors, []);
  assert.deepEqual(harness.busy, ['reconnect', null]);
});
