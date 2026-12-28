/** Loom mobile activity summary.
 *
 * Pure reader for the Host's real `threads.open` projection
 * (`ThreadOpenProjection`, schemaVersion 9, packages/contracts/src/index.ts) and
 * a list-level summary for the thread list.
 *
 * What is read, and why:
 * - `agentRuns[].status` is Core's own Run state. `queued`, `running` and
 *   `waiting` are active work; `succeeded`, `failed` and `cancelled` are finished
 *   and never shown as active.
 * - `members[].displayName` is used only to label a run that names a known
 *   member; a missing member leaves the name null rather than guessing one.
 *
 * What is deliberately not carried: message bodies, approval summaries/reasons,
 * canonical tool input, prompts or any other conversation content. Pending
 * approvals stay owned by `readThreadView`/`approval-scan`; this module reads
 * active work only, so a future approval shape can never make active work fail.
 *
 * Deliberate limits:
 * - Real v9 `ThreadOpenProjection` always serializes `agentRuns`. A missing or
 *   non-array `agentRuns` is unknown (`ok: false`), never "exactly zero work".
 *   This also fails closed when an older/newer Host omits the field instead of
 *   pretending the thread has no active work. The UI keeps messages/approvals
 *   and marks active work unknown instead.
 * - An unrecognized Run status is unknown too, never assumed finished or idle.
 * - A malformed projection fails the whole read instead of silently dropping a
 *   row. Arguments are never mutated.
 */

/** Core AgentRun statuses that are still active work. */
export const ACTIVE_RUN_STATUSES = Object.freeze(['queued', 'running', 'waiting']);

/** Core AgentRun statuses that are finished and never active. */
export const TERMINAL_RUN_STATUSES = Object.freeze(['succeeded', 'failed', 'cancelled']);

const RUN_STATUSES = new Set([...ACTIVE_RUN_STATUSES, ...TERMINAL_RUN_STATUSES]);

/** True only for a Core Run status that means unfinished work. */
export function isActiveRunStatus(status) {
  return typeof status === 'string' && ACTIVE_RUN_STATUSES.includes(status);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function unreadable(what) {
  return {
    ok: false,
    error: `This app cannot read the ${what} this server sent. Update the app or the Host.`,
  };
}

/**
 * One verified v9 projection reduced to its real active runs.
 *
 * @param {unknown} raw the Host's `ThreadOpenProjection` reply
 * @returns {{ ok: true, value: {
 *   threadId: string,
 *   activeRuns: { id: string, status: string, agentId: string | null, agentName: string | null }[],
 *   activeCount: number
 * } } | { ok: false, error: string }}
 */
export function readThreadActivity(raw) {
  if (!isRecord(raw)) return unreadable('thread activity');
  if (raw.schemaVersion !== 9) return unreadable('thread activity version');
  if (typeof raw.throughGlobalSequence !== 'number' || !Number.isFinite(raw.throughGlobalSequence)) {
    return unreadable('thread activity');
  }
  if (!isRecord(raw.thread)) return unreadable('thread activity');
  const threadId = nonEmptyText(raw.thread.id);
  const title = nonEmptyText(raw.thread.title);
  if (threadId === null || title === null) return unreadable('thread activity');

  // v9 always serializes agentRuns. Absence is unknown, not zero active work.
  if (!Array.isArray(raw.agentRuns)) return unreadable('agent run list');

  // Display names are optional labels from the same projection; an unknown or
  // malformed member row never invents a name and never hides real run state.
  const memberNames = new Map();
  if (Array.isArray(raw.members)) {
    for (const member of raw.members) {
      if (!isRecord(member)) continue;
      const agentId = nonEmptyText(member.agentId);
      const displayName = nonEmptyText(member.displayName);
      if (agentId === null || displayName === null || memberNames.has(agentId)) continue;
      memberNames.set(agentId, displayName);
    }
  }

  const activeRuns = [];
  for (const run of raw.agentRuns) {
    if (!isRecord(run)) return unreadable('agent run');
    const id = nonEmptyText(run.id);
    const status = nonEmptyText(run.status);
    if (id === null || status === null || !RUN_STATUSES.has(status)) return unreadable('agent run');
    let agentId = null;
    if (run.agentId !== undefined && run.agentId !== null) {
      agentId = nonEmptyText(run.agentId);
      if (agentId === null) return unreadable('agent run');
    }
    if (!ACTIVE_RUN_STATUSES.includes(status)) continue;
    activeRuns.push({
      id,
      status,
      agentId,
      agentName: agentId !== null && memberNames.has(agentId) ? memberNames.get(agentId) : null,
    });
  }

  return {
    ok: true,
    value: { threadId, activeRuns, activeCount: activeRuns.length },
  };
}

/**
 * Combine the listed threads with the per-thread reads made for exactly that list.
 *
 * Only ids in `listed` are considered, in list order, once each. Each read carries
 * the independently verified active work and pending approval count:
 * `{ threadId, pendingApprovals: number | null, activeRuns: object[] | null }`.
 * A null field is unknown (never zero); an absent read is unknown for both.
 *
 * @param {unknown} listed rows with `{ id, title }`, in display order
 * @param {unknown} reads per-thread verified reads
 * @returns {{
 *   active: { threadId: string, title: string, activeCount: number }[],
 *   pending: { threadId: string, title: string, pendingApprovals: number }[],
 *   unknownActive: string[], unknownPending: string[], total: number
 * }}
 */
export function summarizeActivity(listed, reads) {
  const rows = [];
  const seen = new Set();
  if (Array.isArray(listed)) {
    for (const row of listed) {
      if (!isRecord(row)) continue;
      const threadId = nonEmptyText(row.id);
      const title = nonEmptyText(row.title);
      if (threadId === null || title === null || seen.has(threadId)) continue;
      seen.add(threadId);
      rows.push({ threadId, title });
    }
  }

  const byThread = new Map();
  if (Array.isArray(reads)) {
    for (const read of reads) {
      if (!isRecord(read)) continue;
      const threadId = nonEmptyText(read.threadId);
      if (threadId === null) continue;
      byThread.set(threadId, read);
    }
  }

  const active = [];
  const pending = [];
  const unknownActive = [];
  const unknownPending = [];

  for (const row of rows) {
    const read = byThread.get(row.threadId);

    let activeCount = null;
    if (
      isRecord(read) &&
      Array.isArray(read.activeRuns) &&
      read.activeRuns.every(
        (run) => isRecord(run) && nonEmptyText(run.id) !== null && isActiveRunStatus(run.status),
      )
    ) {
      activeCount = read.activeRuns.length;
    }
    if (activeCount === null) unknownActive.push(row.threadId);
    else if (activeCount > 0) active.push({ threadId: row.threadId, title: row.title, activeCount });

    let pendingCount = null;
    if (isRecord(read) && Number.isInteger(read.pendingApprovals) && read.pendingApprovals >= 0) {
      pendingCount = read.pendingApprovals;
    }
    if (pendingCount === null) unknownPending.push(row.threadId);
    else if (pendingCount > 0) pending.push({ threadId: row.threadId, title: row.title, pendingApprovals: pendingCount });
  }

  return { active, pending, unknownActive, unknownPending, total: rows.length };
}
