/** Loom mobile: the pending-approval scan behind the thread list.
 *
 * The navigation snapshot states no approval fact (`NavigationThreadItem.marker` is
 * only `'loading' | 'unread_completed' | 'none'`, and `'loading'` also covers Runs that
 * wait for recovery, not only for approval). A pending approval exists only in a
 * thread projection (`threads.open`), which `readThreadView` already reduces to its
 * `status: 'pending'` cards. This module owns two decisions: every listed id is read
 * once, in list order, one request at a time (the list is already finite, so a cap
 * would hide an older pending row) — and an unreadable thread is *unknown*, never
 * "no approvals". Ids are handed to `read` verbatim, and the caller alone decides
 * whether a result is still current.
 */

/**
 * The scan plan: each distinct non-empty id once, in list order.
 *
 * @param {unknown} threadIds the listed ids, in display order
 * @returns {string[]} ids handed on exactly as they arrived
 */
export function approvalScanPlan(threadIds) {
  if (!Array.isArray(threadIds)) return [];
  const plan = [];
  const seen = new Set();
  for (const candidate of threadIds) {
    // An id that is not a usable string is not a thread this app can ask about.
    if (typeof candidate !== 'string' || candidate.trim() === '') continue;
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    plan.push(candidate);
  }
  return plan;
}

/**
 * Reads the plan one thread at a time and reports which threads really list a
 * pending approval.
 *
 * `read` answers `{ ok: true, pendingApprovals: n }` once the caller has *verified*
 * the Host's projection, or `{ ok: false }` when it is unreadable; a throw is the same
 * answer as `{ ok: false }`. Only a non-negative integer count is an answer — a NaN,
 * negative or fractional count is a broken reply and counts as unknown, not as clear.
 *
 * `complete` is true only when every planned thread was read and verified.
 *
 * @param {unknown} threadIds the listed ids, in display order
 * @param {(threadId: string) => Promise<{ ok: true, pendingApprovals: number } | { ok: false }>} read
 * @returns {Promise<{ pending: string[], scanned: number, failed: number, total: number, complete: boolean }>}
 */
export async function scanPendingApprovals(threadIds, read) {
  const plan = approvalScanPlan(threadIds);
  const pending = [];
  let scanned = 0;
  let failed = 0;
  if (typeof read === 'function') {
    for (const threadId of plan) {
      let outcome = null;
      try {
        outcome = await read(threadId);
      } catch {
        // A read that rejects says nothing about this thread's approvals.
        outcome = null;
      }
      scanned += 1;
      const verified = outcome !== null && typeof outcome === 'object' && outcome.ok === true;
      const count = verified ? outcome.pendingApprovals : null;
      // A count that is not a non-negative integer is not an answer: the thread stays unknown.
      if (!verified || !Number.isInteger(count) || count < 0) failed += 1;
      else if (count > 0) pending.push(threadId);
    }
  }
  return { pending, scanned, failed, total: plan.length, complete: failed === 0 && scanned === plan.length };
}
