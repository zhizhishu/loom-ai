/**
 * Pure model for turning an explicit canvas selection into an editable,
 * previewable SKILL.md draft.
 *
 * Workflow inspired by RokBot's teach recorder (MIT, snapshot 018a2183):
 * packages/web-ui/src/components/chat/TeachRecorderPanel.tsx and
 * packages/host/src/kernel/teach.ts (editable draft + explicit confirm).
 * This is an original, local-only implementation: no screen capture, clipboard
 * access, upload, network request or assistant execution exists in this module.
 *
 * Copyright (c) 2026 rokbot contributors
 *
 * MIT License
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import type { CanvasBoard, CanvasCard } from './infinite-canvas-model'

export const CANVAS_TEACHING_SKILL_FILE = 'SKILL.md'
export const CANVAS_TEACHING_MAX_TITLE = 80
export const CANVAS_TEACHING_MAX_DESCRIPTION = 240
export const CANVAS_TEACHING_MAX_STEP_TITLE = 120
export const CANVAS_TEACHING_MAX_STEP_DETAIL = 1000
export const CANVAS_TEACHING_MAX_NARRATION = 4000
export const CANVAS_TEACHING_MAX_STEPS = 80
export const CANVAS_TEACHING_HISTORY_LIMIT = 60
export const CANVAS_TEACHING_MAX_FAILURE_NOTE = 600

const REDACTED_SECRET = '[已移除敏感信息]'
const REDACTED_DATA = '[已移除内嵌数据]'
const OMITTED_IMAGE_URL = '[已省略图片链接]'
const REMOVED_URL = '[已移除链接]'
const OMITTED_IMAGE = '[图片已省略]'
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{10,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/,
  /\bAKIA[0-9A-Z]{12,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/i,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd|authorization|cookie)\b\s*[:=：]\s*(?!\[已移除)\S+/i,
  /(?:密码|密钥|令牌)\s*[:=：]\s*(?!\[已移除)\S+/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bhttps?:\/\/[^\s/@]+:[^\s/@]*@/i,
  /\bhttps?:\/\/[^\s]*[?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|passwd|pwd|auth|authorization|sig|signature)=/i,
  /[A-Za-z0-9+/]{120,}={0,2}/
]

/** Conservative detector: uncertain credential material is excluded, never carried or executed. */
export function hasSuspectedCredential(value: unknown): boolean {
  if (typeof value !== 'string' || !value) return false
  return CREDENTIAL_PATTERNS.some(pattern => pattern.test(value))
}

export type TeachStepKind = 'note' | 'group' | 'arrow' | 'custom'

export interface TeachCandidate {
  /** Stable candidate identity: `card:<id>` or `arrow:<id>`. */
  id: string
  kind: Exclude<TeachStepKind, 'custom'>
  title: string
  detail: string
}

export interface TeachStep {
  id: string
  /** Candidate identity for canvas-derived steps; null for manual steps. */
  sourceId: string | null
  kind: TeachStepKind
  title: string
  detail: string
}

export interface TeachDraft {
  /** Only used to isolate drafts between boards; never exported. */
  boardId: string
  title: string
  description: string
  steps: TeachStep[]
  narration: string
}

export interface TeachHistory {
  past: TeachDraft[]
  present: TeachDraft
  future: TeachDraft[]
}

export interface TeachPreviewEntry {
  id: string
  kind: 'step' | 'narration'
  title: string
  detail: string
}

export type TeachTrialOutcome = 'passed' | 'failed'

export interface TeachTrialRecord {
  status: TeachTrialOutcome
  /** User-entered failure explanation; sanitized whenever read or exported. */
  note: string
}

/** Manual trial-run confirmations bound to one exact draft and board. */
export interface TeachTrial {
  boardId: string
  draftKey: string
  records: Record<string, TeachTrialRecord>
}

export interface TeachTrialStepView {
  stepId: string
  status: 'pending' | TeachTrialOutcome
  note: string
}

export interface TeachDraftInput {
  boardId: string
  candidates: readonly TeachCandidate[]
  selectedIds?: readonly string[]
  title?: string
  description?: string
  narration?: string
}

function truncateText(text: string, maxLength: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxLength) return text
  return chars.slice(0, Math.max(0, maxLength - 1)).join('') + '…'
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function sanitizeUrlToken(raw: string): string {
  const match = /^(.*?)([.,;:!?]+)?$/u.exec(raw)
  const core = match?.[1] ?? raw
  const suffix = match?.[2] ?? ''
  try {
    const url = new URL(core)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return REMOVED_URL + suffix
    if (/\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)$/iu.test(url.pathname)) return OMITTED_IMAGE_URL + suffix
    url.search = ''
    url.hash = ''
    url.username = ''
    url.password = ''
    return url.toString() + suffix
  } catch {
    return REMOVED_URL + suffix
  }
}

/**
 * Strip credentials, URL query/fragment, image URLs, data/base64 payloads and
 * control characters before canvas text is shown as a step or exported.
 */
export function sanitizeTeachText(value: unknown, maxLength = CANVAS_TEACHING_MAX_STEP_DETAIL): string {
  if (typeof value !== 'string') return ''
  let text = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')

  // Inline data URLs are never step content.
  text = text.replace(/data:[^\s,;]+(?:;[^\s,;]+)*;base64,[A-Za-z0-9+/=]*/gi, REDACTED_DATA)
  text = text.replace(/data:[^\s]+/gi, REDACTED_DATA)
  // Markdown images and bare image links are dropped, not exported.
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, OMITTED_IMAGE)
  // URLs keep only scheme/host/path; query, fragment and credentials disappear.
  text = text.replace(/https?:\/\/[^\s<>"'`）)\]】，。；：、]+/gi, match => sanitizeUrlToken(match))
  text = text.replace(/\b(?:blob|file|javascript|vbscript):[^\s]+/gi, REMOVED_URL)

  // Common credential shapes and assignments.
  text = text.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, REDACTED_SECRET)
  text = text.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, REDACTED_SECRET)
  text = text.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, REDACTED_SECRET)
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, REDACTED_SECRET)
  text = text.replace(/\bAKIA[0-9A-Z]{12,}\b/g, REDACTED_SECRET)
  text = text.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED_SECRET)
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED_SECRET}`)
  text = text.replace(
    /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd|authorization|cookie)\b\s*[:=：]\s*[^\s,;，；]+/gi,
    REDACTED_SECRET
  )
  text = text.replace(/(?:密码|密钥|令牌)\s*[:=：]\s*[^\s,;，；]+/gu, REDACTED_SECRET)
  // Long opaque base64-like runs are never exported as prose.
  text = text.replace(/[A-Za-z0-9+/]{120,}={0,2}/g, REDACTED_DATA)

  text = text
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim()
  return truncateText(text, Math.max(1, maxLength))
}

function cardLabel(card: CanvasCard): string {
  if (card.kind === 'image') return '图片'
  const title = singleLine(sanitizeTeachText(card.title, CANVAS_TEACHING_MAX_STEP_TITLE))
  if (title) return title
  return card.kind === 'group' ? '分组' : '便签'
}

function cardDetail(card: CanvasCard): string {
  if (card.kind !== 'note') return ''
  return sanitizeTeachText(card.text, CANVAS_TEACHING_MAX_STEP_DETAIL)
}

/**
 * List only explicitly selectable canvas content from the active board.
 * Image cards are excluded completely; their bytes and prompts never enter a draft.
 */
export function canvasTeachCandidates(board: Pick<CanvasBoard, 'cards' | 'arrows'>): TeachCandidate[] {
  const candidates: TeachCandidate[] = []
  const byId = new Map(board.cards.map(card => [card.id, card]))
  for (const card of board.cards) {
    if (card.kind === 'image') continue
    if (card.kind === 'note') {
      const body = cardDetail(card)
      const firstLine = body.split('\n').find(line => line.trim()) ?? ''
      const title = singleLine(sanitizeTeachText(card.title, CANVAS_TEACHING_MAX_STEP_TITLE))
        || truncateText(singleLine(firstLine), CANVAS_TEACHING_MAX_STEP_TITLE)
        || '便签'
      candidates.push({ id: `card:${card.id}`, kind: 'note', title, detail: body })
    } else {
      candidates.push({
        id: `card:${card.id}`,
        kind: 'group',
        title: singleLine(sanitizeTeachText(card.title, CANVAS_TEACHING_MAX_STEP_TITLE)) || '分组',
        detail: ''
      })
    }
  }
  for (const arrow of board.arrows) {
    const from = byId.get(arrow.from.cardId)
    const to = byId.get(arrow.to.cardId)
    if (!from || !to) continue
    const connection = `${cardLabel(from)} → ${cardLabel(to)}`
    const label = singleLine(sanitizeTeachText(arrow.label, CANVAS_TEACHING_MAX_STEP_TITLE))
    candidates.push({
      id: `arrow:${arrow.id}`,
      kind: 'arrow',
      title: label || truncateText(connection, CANVAS_TEACHING_MAX_STEP_TITLE),
      detail: label ? truncateText(connection, CANVAS_TEACHING_MAX_STEP_DETAIL) : ''
    })
  }
  return candidates
}

/** Number of image cards on the board that teaching deliberately never includes. */
export function canvasTeachImageCount(board: Pick<CanvasBoard, 'cards'>): number {
  return board.cards.reduce((count, card) => count + (card.kind === 'image' ? 1 : 0), 0)
}

export function defaultTeachTitle(): string {
  return '画布技能草稿'
}

export function createTeachDraft(input: TeachDraftInput): TeachDraft {
  const byId = new Map(input.candidates.map(candidate => [candidate.id, candidate]))
  const steps: TeachStep[] = []
  const seen = new Set<string>()
  for (const id of input.selectedIds ?? []) {
    if (seen.has(id) || steps.length >= CANVAS_TEACHING_MAX_STEPS) continue
    const candidate = byId.get(id)
    if (!candidate) continue
    seen.add(id)
    steps.push({
      id: `step:${candidate.id}`,
      sourceId: candidate.id,
      kind: candidate.kind,
      title: singleLine(sanitizeTeachText(candidate.title, CANVAS_TEACHING_MAX_STEP_TITLE)) || '步骤',
      detail: sanitizeTeachText(candidate.detail, CANVAS_TEACHING_MAX_STEP_DETAIL)
    })
  }
  return {
    boardId: input.boardId,
    title: singleLine(sanitizeTeachText(input.title ?? defaultTeachTitle(), CANVAS_TEACHING_MAX_TITLE)) || defaultTeachTitle(),
    description: singleLine(sanitizeTeachText(input.description ?? '', CANVAS_TEACHING_MAX_DESCRIPTION)),
    steps,
    narration: sanitizeTeachText(input.narration ?? '', CANVAS_TEACHING_MAX_NARRATION)
  }
}

// ─── Editable history (undo / redo) ───

export function startTeachHistory(present: TeachDraft): TeachHistory {
  return { past: [], present, future: [] }
}

function sameTeachDraft(left: TeachDraft, right: TeachDraft): boolean {
  if (left === right) return true
  if (left.boardId !== right.boardId || left.title !== right.title || left.description !== right.description || left.narration !== right.narration) return false
  if (left.steps.length !== right.steps.length) return false
  return left.steps.every((step, index) => {
    const other = right.steps[index]
    return step.id === other.id && step.sourceId === other.sourceId && step.kind === other.kind && step.title === other.title && step.detail === other.detail
  })
}

export function editTeachHistory(history: TeachHistory, mutate: (draft: TeachDraft) => TeachDraft): TeachHistory {
  const next = mutate(history.present)
  if (sameTeachDraft(next, history.present)) return history
  return {
    past: [...history.past, history.present].slice(-CANVAS_TEACHING_HISTORY_LIMIT),
    present: next,
    future: []
  }
}

export function undoTeachHistory(history: TeachHistory): TeachHistory {
  if (history.past.length === 0) return history
  const previous = history.past[history.past.length - 1]
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future].slice(0, CANVAS_TEACHING_HISTORY_LIMIT)
  }
}

export function redoTeachHistory(history: TeachHistory): TeachHistory {
  if (history.future.length === 0) return history
  const next = history.future[0]
  return {
    past: [...history.past, history.present].slice(-CANVAS_TEACHING_HISTORY_LIMIT),
    present: next,
    future: history.future.slice(1)
  }
}

export function setTeachTitle(history: TeachHistory, value: string): TeachHistory {
  return editTeachHistory(history, draft => ({
    ...draft,
    title: value.slice(0, CANVAS_TEACHING_MAX_TITLE)
  }))
}

export function setTeachDescription(history: TeachHistory, value: string): TeachHistory {
  return editTeachHistory(history, draft => ({
    ...draft,
    description: value.slice(0, CANVAS_TEACHING_MAX_DESCRIPTION)
  }))
}

export function setTeachNarration(history: TeachHistory, value: string): TeachHistory {
  return editTeachHistory(history, draft => ({
    ...draft,
    narration: value.slice(0, CANVAS_TEACHING_MAX_NARRATION)
  }))
}

export function appendTeachNarration(history: TeachHistory, value: string): TeachHistory {
  const segment = sanitizeTeachText(value, CANVAS_TEACHING_MAX_NARRATION)
  if (!segment) return history
  return editTeachHistory(history, draft => {
    const combined = draft.narration.trim() ? `${draft.narration.trimEnd()}\n${segment}` : segment
    return { ...draft, narration: truncateText(combined, CANVAS_TEACHING_MAX_NARRATION) }
  })
}

let customStepSequence = 0

function newCustomStepId(): string {
  customStepSequence += 1
  return `teach-custom-${customStepSequence.toString(36)}`
}

export function addTeachCandidate(history: TeachHistory, candidate: TeachCandidate): TeachHistory {
  return editTeachHistory(history, draft => {
    if (draft.steps.some(step => step.sourceId === candidate.id)) return draft
    if (draft.steps.length >= CANVAS_TEACHING_MAX_STEPS) return draft
    const step: TeachStep = {
      id: `step:${candidate.id}`,
      sourceId: candidate.id,
      kind: candidate.kind,
      title: singleLine(sanitizeTeachText(candidate.title, CANVAS_TEACHING_MAX_STEP_TITLE)) || '步骤',
      detail: sanitizeTeachText(candidate.detail, CANVAS_TEACHING_MAX_STEP_DETAIL)
    }
    return { ...draft, steps: [...draft.steps, step] }
  })
}

export function removeTeachCandidate(history: TeachHistory, sourceId: string): TeachHistory {
  return editTeachHistory(history, draft => {
    if (!draft.steps.some(step => step.sourceId === sourceId)) return draft
    return { ...draft, steps: draft.steps.filter(step => step.sourceId !== sourceId) }
  })
}

export function addCustomTeachStep(history: TeachHistory): TeachHistory {
  return editTeachHistory(history, draft => {
    if (draft.steps.length >= CANVAS_TEACHING_MAX_STEPS) return draft
    return {
      ...draft,
      steps: [...draft.steps, {
        id: newCustomStepId(),
        sourceId: null,
        kind: 'custom',
        title: '手动步骤',
        detail: ''
      }]
    }
  })
}

export function updateTeachStep(history: TeachHistory, stepId: string, patch: { title?: string; detail?: string }): TeachHistory {
  return editTeachHistory(history, draft => {
    let changed = false
    const steps = draft.steps.map(step => {
      if (step.id !== stepId) return step
      const title = patch.title !== undefined ? patch.title.slice(0, CANVAS_TEACHING_MAX_STEP_TITLE) : step.title
      const detail = patch.detail !== undefined ? patch.detail.slice(0, CANVAS_TEACHING_MAX_STEP_DETAIL) : step.detail
      if (title === step.title && detail === step.detail) return step
      changed = true
      return { ...step, title, detail }
    })
    return changed ? { ...draft, steps } : draft
  })
}

export function removeTeachStep(history: TeachHistory, stepId: string): TeachHistory {
  return editTeachHistory(history, draft => {
    if (!draft.steps.some(step => step.id === stepId)) return draft
    return { ...draft, steps: draft.steps.filter(step => step.id !== stepId) }
  })
}

export function moveTeachStep(history: TeachHistory, stepId: string, direction: -1 | 1): TeachHistory {
  return editTeachHistory(history, draft => {
    const index = draft.steps.findIndex(step => step.id === stepId)
    const target = index + direction
    if (index < 0 || target < 0 || target >= draft.steps.length) return draft
    const steps = [...draft.steps]
    const item = steps[index]
    if (!item) return draft
    steps.splice(index, 1)
    steps.splice(target, 0, item)
    return { ...draft, steps }
  })
}

// ─── Manual trial run (user-confirmed, never auto-executed) ───

function teachDraftFingerprint(draft: TeachDraft): string {
  return JSON.stringify([
    draft.boardId,
    draft.title,
    draft.description,
    draft.narration,
    draft.steps.map(step => [step.id, step.sourceId, step.kind, step.title, step.detail])
  ])
}

export function createTeachTrial(draft: TeachDraft): TeachTrial {
  return {
    boardId: draft.boardId,
    draftKey: teachDraftFingerprint(draft),
    records: {}
  }
}

/** A trial stays valid only for the same board and exactly the same draft content. */
export function isTeachTrialCurrent(draft: TeachDraft, trial: TeachTrial | null | undefined): trial is TeachTrial {
  if (!trial) return false
  return trial.boardId === draft.boardId && trial.draftKey === teachDraftFingerprint(draft)
}

export function recordTeachTrialStep(
  draft: TeachDraft,
  trial: TeachTrial | null | undefined,
  stepId: string,
  outcome: TeachTrialOutcome,
  note = ''
): TeachTrial | null {
  if (!draft.steps.some(step => step.id === stepId)) return trial ?? null
  const base = isTeachTrialCurrent(draft, trial) ? trial : createTeachTrial(draft)
  const record: TeachTrialRecord = outcome === 'failed'
    ? { status: 'failed', note: typeof note === 'string' ? note.slice(0, CANVAS_TEACHING_MAX_FAILURE_NOTE) : '' }
    : { status: 'passed', note: '' }
  return { ...base, records: { ...base.records, [stepId]: record } }
}

export function setTeachTrialFailureNote(
  draft: TeachDraft,
  trial: TeachTrial | null | undefined,
  stepId: string,
  note: string
): TeachTrial | null {
  if (!isTeachTrialCurrent(draft, trial)) return null
  const existing = trial.records[stepId]
  if (!existing || existing.status !== 'failed') return trial
  const nextNote = typeof note === 'string' ? note.slice(0, CANVAS_TEACHING_MAX_FAILURE_NOTE) : ''
  if (nextNote === existing.note) return trial
  return { ...trial, records: { ...trial.records, [stepId]: { ...existing, note: nextNote } } }
}

/** Roll a failed (or passed) check back to unconfirmed before verifying again. */
export function reverifyTeachTrialStep(
  draft: TeachDraft,
  trial: TeachTrial | null | undefined,
  stepId: string
): TeachTrial | null {
  if (!isTeachTrialCurrent(draft, trial)) return null
  if (!trial.records[stepId]) return trial
  const records = { ...trial.records }
  delete records[stepId]
  return { ...trial, records }
}

/** Only draft steps are ever represented; stale or foreign records are ignored. */
export function teachTrialStepViews(draft: TeachDraft, trial: TeachTrial | null | undefined): TeachTrialStepView[] {
  const current = isTeachTrialCurrent(draft, trial) ? trial : null
  return draft.steps.map(step => {
    const record = current?.records[step.id]
    if (!record) return { stepId: step.id, status: 'pending', note: '' }
    return {
      stepId: step.id,
      status: record.status,
      note: record.status === 'failed'
        ? sanitizeTeachText(record.note, CANVAS_TEACHING_MAX_FAILURE_NOTE)
        : ''
    }
  })
}

// ─── Feedback-driven revision (explicit preview + adopt, never auto-executed) ───

export type TeachRevisionBlockReason = 'empty' | 'stale' | 'board' | 'credential' | 'unchanged'

export interface TeachRevisionSuggestion {
  boardId: string
  draftKey: string
  stepId: string
  /** Sanitized feedback that produced this suggestion. */
  note: string
  originalTitle: string
  originalDetail: string
  /** The only editable/exportable part; always bounded and sanitized. */
  proposedDetail: string
}

export interface TeachRevisionAdoption {
  history: TeachHistory
  adopted: boolean
  reason?: TeachRevisionBlockReason
}

function revisionProposedDetail(originalDetail: string, note: string): string {
  const addition = note.trim()
  if (!originalDetail) return truncateText(addition, CANVAS_TEACHING_MAX_STEP_DETAIL)
  // Never truncate existing instructions to make room for new feedback.
  const room = CANVAS_TEACHING_MAX_STEP_DETAIL - Array.from(originalDetail).length - 1
  return room >= Array.from(addition).length ? `${originalDetail}\n${addition}` : originalDetail
}

/**
 * Derive bounded suggestions only from user-selected steps that currently failed
 * with usable feedback on this exact draft and board. Empty, stale, foreign-board
 * and credential-suspecting feedback is skipped; nothing is changed or executed.
 */
export function buildTeachRevisionSuggestions(
  draft: TeachDraft,
  trial: TeachTrial | null | undefined,
  selectedStepIds: readonly string[]
): TeachRevisionSuggestion[] {
  if (!isTeachTrialCurrent(draft, trial)) return []
  const draftKey = trial.draftKey
  const selected = new Set(selectedStepIds)
  const suggestions: TeachRevisionSuggestion[] = []
  for (const step of draft.steps) {
    if (!selected.has(step.id)) continue
    const record = trial.records[step.id]
    if (!record || record.status !== 'failed') continue
    if (hasSuspectedCredential(record.note)) continue
    const note = sanitizeTeachText(record.note, CANVAS_TEACHING_MAX_FAILURE_NOTE)
    if (!note || hasSuspectedCredential(note)) continue
    const originalDetail = sanitizeTeachText(step.detail, CANVAS_TEACHING_MAX_STEP_DETAIL)
    const proposedDetail = revisionProposedDetail(originalDetail, note)
    if (!proposedDetail || hasSuspectedCredential(proposedDetail)) continue
    suggestions.push({
      boardId: draft.boardId,
      draftKey,
      stepId: step.id,
      note,
      originalTitle: singleLine(sanitizeTeachText(step.title, CANVAS_TEACHING_MAX_STEP_TITLE)) || '步骤',
      originalDetail,
      proposedDetail
    })
  }
  return suggestions
}

/** Editable text stays bounded; sanitization and credential blocking happen on preview and adoption. */
export function updateTeachRevisionDetail(suggestion: TeachRevisionSuggestion, value: string): TeachRevisionSuggestion {
  if (typeof value !== 'string') return suggestion
  const proposedDetail = Array.from(value).slice(0, CANVAS_TEACHING_MAX_STEP_DETAIL).join('')
  if (proposedDetail === suggestion.proposedDetail) return suggestion
  return { ...suggestion, proposedDetail }
}

/**
 * Adopt all previewed suggestions in one undoable history entry. Any empty,
 * stale, cross-board or credential-suspect entry rejects the whole batch, so
 * original trial passes can never survive the edit.
 */
export function adoptTeachRevision(
  history: TeachHistory,
  trial: TeachTrial | null | undefined,
  suggestions: readonly TeachRevisionSuggestion[]
): TeachRevisionAdoption {
  const draft = history.present
  if (suggestions.length === 0) return { history, adopted: false, reason: 'empty' }
  if (!isTeachTrialCurrent(draft, trial)) return { history, adopted: false, reason: 'stale' }
  const draftKey = trial.draftKey
  const replacements = new Map<string, string>()
  for (const suggestion of suggestions) {
    if (suggestion.boardId !== draft.boardId) return { history, adopted: false, reason: 'board' }
    if (suggestion.draftKey !== draftKey) return { history, adopted: false, reason: 'stale' }
    if (replacements.has(suggestion.stepId)) return { history, adopted: false, reason: 'stale' }
    const step = draft.steps.find(item => item.id === suggestion.stepId)
    if (!step) return { history, adopted: false, reason: 'stale' }
    const record = trial.records[step.id]
    if (!record || record.status !== 'failed') return { history, adopted: false, reason: 'stale' }
    if (hasSuspectedCredential(record.note) || hasSuspectedCredential(suggestion.note)) {
      return { history, adopted: false, reason: 'credential' }
    }
    const currentNote = sanitizeTeachText(record.note, CANVAS_TEACHING_MAX_FAILURE_NOTE)
    if (!currentNote) return { history, adopted: false, reason: 'empty' }
    if (suggestion.note !== currentNote) return { history, adopted: false, reason: 'stale' }
    if (hasSuspectedCredential(suggestion.proposedDetail)) return { history, adopted: false, reason: 'credential' }
    const proposedDetail = sanitizeTeachText(suggestion.proposedDetail, CANVAS_TEACHING_MAX_STEP_DETAIL)
    if (!proposedDetail) return { history, adopted: false, reason: 'empty' }
    if (proposedDetail === step.detail) return { history, adopted: false, reason: 'unchanged' }
    replacements.set(step.id, proposedDetail)
  }
  const next = editTeachHistory(history, current => ({
    ...current,
    steps: current.steps.map(step => {
      const detail = replacements.get(step.id)
      return detail === undefined ? step : { ...step, detail }
    })
  }))
  if (next === history) return { history, adopted: false, reason: 'unchanged' }
  return { history: next, adopted: true }
}

// ─── Targeted re-practice after an adopted revision ───

/** Steps changed by one adopted revision, bound to the exact draft adoption produced. */
export interface TeachRepracticeTarget {
  boardId: string
  draftKey: string
  stepIds: string[]
}

/**
 * Build a re-practice target for the exact post-adoption draft. Unknown or
 * duplicate step ids are ignored; an empty target is never created.
 */
export function createTeachRepracticeTarget(
  draft: TeachDraft,
  stepIds: readonly string[]
): TeachRepracticeTarget | null {
  const wanted = new Set(stepIds)
  const ordered = draft.steps.filter(step => wanted.has(step.id)).map(step => step.id)
  if (ordered.length === 0) return null
  return { boardId: draft.boardId, draftKey: teachDraftFingerprint(draft), stepIds: ordered }
}

/** A re-practice target expires when the board or any draft content changes. */
export function isTeachRepracticeCurrent(
  draft: TeachDraft,
  target: TeachRepracticeTarget | null | undefined
): target is TeachRepracticeTarget {
  if (!target) return false
  if (target.boardId !== draft.boardId) return false
  if (target.draftKey !== teachDraftFingerprint(draft)) return false
  return target.stepIds.length > 0 && target.stepIds.every(id => draft.steps.some(step => step.id === id))
}

/** Only current targets yield views; statuses reuse the existing manual trial records. */
export function teachRepracticeStepViews(
  draft: TeachDraft,
  trial: TeachTrial | null | undefined,
  target: TeachRepracticeTarget | null | undefined
): TeachTrialStepView[] {
  if (!isTeachRepracticeCurrent(draft, target)) return []
  const wanted = new Set(target.stepIds)
  return teachTrialStepViews(draft, trial).filter(view => wanted.has(view.stepId))
}

// ─── Preview and export ───

export function teachPreviewEntries(draft: TeachDraft): TeachPreviewEntry[] {
  const entries: TeachPreviewEntry[] = draft.steps.map(step => ({
    id: step.id,
    kind: 'step',
    title: singleLine(sanitizeTeachText(step.title, CANVAS_TEACHING_MAX_STEP_TITLE)) || '步骤',
    detail: sanitizeTeachText(step.detail, CANVAS_TEACHING_MAX_STEP_DETAIL)
  }))
  const narration = sanitizeTeachText(draft.narration, CANVAS_TEACHING_MAX_NARRATION)
  if (narration) {
    entries.push({ id: 'narration', kind: 'narration', title: '口述转写', detail: narration })
  }
  return entries
}

export function teachSkillSlug(title: string): string {
  const slug = sanitizeTeachText(title, 160)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || 'canvas-teaching-draft'
}

export function renderTeachSkillMarkdown(draft: TeachDraft, trial?: TeachTrial | null): string {
  const title = singleLine(sanitizeTeachText(draft.title, CANVAS_TEACHING_MAX_TITLE)) || defaultTeachTitle()
  const description = singleLine(sanitizeTeachText(draft.description, CANVAS_TEACHING_MAX_DESCRIPTION))
    || '从当前画布明确选择的步骤、箭头和口述整理出的可复用技能草稿。'
  const steps = draft.steps.map(step => ({
    title: singleLine(sanitizeTeachText(step.title, CANVAS_TEACHING_MAX_STEP_TITLE)) || '步骤',
    detail: sanitizeTeachText(step.detail, CANVAS_TEACHING_MAX_STEP_DETAIL)
  }))
  const lines: string[] = [
    '---',
    `name: ${teachSkillSlug(title)}`,
    `description: ${JSON.stringify(description)}`,
    '---',
    '',
    `# ${title}`,
    '',
    '> 草稿边界：仅导出为 SKILL.md 草稿，未保存到技能库，未授予任何权限，也不会自动执行；本文件不修改助手指令。',
    '',
    '## 步骤',
    ''
  ]
  if (steps.length === 0) {
    lines.push('1. （还没有选择步骤）')
  } else {
    steps.forEach((step, index) => {
      lines.push(`${index + 1}. **${step.title}**`)
      if (step.detail) {
        for (const line of step.detail.split('\n')) lines.push(`   ${line}`)
      }
    })
  }
  const narration = sanitizeTeachText(draft.narration, CANVAS_TEACHING_MAX_NARRATION)
  if (narration) {
    lines.push('', '## 口述补充', '')
    for (const line of narration.split('\n')) {
      if (line.trim()) lines.push(`- ${line}`)
    }
  }
  const trialCurrent = isTeachTrialCurrent(draft, trial)
  const trialStale = Boolean(trial) && !trialCurrent
  const trialViews = teachTrialStepViews(draft, trial)
  lines.push('', '## 手动试跑核对记录', '')
  if (trialStale) {
    lines.push('> 原试跑记录已失效：草稿已修改或画板已切换，以下步骤均未确认。', '')
  } else if (!trialCurrent || trialViews.every(view => view.status === 'pending')) {
    lines.push('> 尚未手动试跑：以下步骤均未确认，不代表已通过。', '')
  } else {
    lines.push('> 以下仅记录用户手动核对的真实结果；未确认步骤不代表通过，也不是自动执行结果。', '')
  }
  if (trialViews.length === 0) {
    lines.push('- （没有可核对的步骤）')
  } else {
    trialViews.forEach((view, index) => {
      const stepTitle = singleLine(sanitizeTeachText(draft.steps[index]?.title ?? '', CANVAS_TEACHING_MAX_STEP_TITLE)) || '步骤'
      if (view.status === 'passed') {
        lines.push(`- 第 ${index + 1} 步 **${stepTitle}**：通过（手动确认）`)
      } else if (view.status === 'failed') {
        lines.push(`- 第 ${index + 1} 步 **${stepTitle}**：失败（手动确认）`)
        const note = singleLine(sanitizeTeachText(view.note, CANVAS_TEACHING_MAX_FAILURE_NOTE))
        lines.push(`  - 失败说明：${note || '（未填写失败说明）'}`)
      } else {
        lines.push(`- 第 ${index + 1} 步 **${stepTitle}**：未确认`)
      }
    })
  }
  lines.push(
    '',
    '## 导出边界',
    '',
    '- 未保存：仅下载 SKILL.md 草稿，不写入技能库。',
    '- 未授予：不授予工具、文件、网络或屏幕权限。',
    '- 不自动执行：不会自动运行步骤、执行命令、操作界面或调用助手；试跑记录只来自用户手动确认。',
    '- 不修改助手指令：不会改写助手的系统提示或人设。',
    '- 不隐式录屏、不读取剪贴板、不上传；内容仅来自本次明确选择与输入。'
  )
  return lines.join('\n') + '\n'
}
