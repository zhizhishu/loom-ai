import { describe, expect, it } from 'vitest'
import {
  createGroupCard,
  createImageCard,
  createNoteCard,
  createBoard,
  type CanvasArrow,
  type CanvasBoard
} from './infinite-canvas-model'
import {
  addCustomTeachStep,
  addTeachCandidate,
  adoptTeachRevision,
  buildTeachRevisionSuggestions,
  hasSuspectedCredential,
  updateTeachRevisionDetail,
  appendTeachNarration,
  canvasTeachCandidates,
  canvasTeachImageCount,
  createTeachDraft,
  createTeachRepracticeTarget,
  createTeachTrial,
  defaultTeachTitle,
  isTeachRepracticeCurrent,
  isTeachTrialCurrent,
  moveTeachStep,
  redoTeachHistory,
  removeTeachCandidate,
  recordTeachTrialStep,
  removeTeachStep,
  renderTeachSkillMarkdown,
  reverifyTeachTrialStep,
  sanitizeTeachText,
  setTeachDescription,
  setTeachTitle,
  setTeachTrialFailureNote,
  startTeachHistory,
  teachPreviewEntries,
  teachRepracticeStepViews,
  teachSkillSlug,
  teachTrialStepViews,
  undoTeachHistory,
  updateTeachStep
} from './canvas-teaching'

const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const LONG_BASE64 = 'A'.repeat(140)

function fixture(): { board: CanvasBoard; first: ReturnType<typeof createNoteCard>; second: ReturnType<typeof createNoteCard>; privateNote: ReturnType<typeof createNoteCard>; image: ReturnType<typeof createImageCard>; group: ReturnType<typeof createGroupCard>; arrow: CanvasArrow } {
  const first = createNoteCard({
    x: 0,
    y: 0,
    title: '打开设置',
    text: `第一步：打开设置\n地址 https://example.com/run?token=abc#frag\napiKey=sk-secret1234567890\n图片 https://cdn.example.com/pic.png?x=1\n内嵌 ${LONG_BASE64}`
  })
  const second = createNoteCard({ x: 300, y: 0, title: '打开设置', text: '第二步：同名便签' })
  const privateNote = createNoteCard({ x: 600, y: 0, title: '私有便签', text: '不应自动导出' })
  const image = createImageCard({ x: 0, y: 300, image: PNG_1X1, prompt: '秘密图片提示' })
  const group = createGroupCard({ x: 900, y: 0, title: '分组步骤' })
  const arrow: CanvasArrow = {
    id: 'arrow_1',
    from: { cardId: first.id, side: 'right' },
    to: { cardId: second.id, side: 'left' },
    label: '然后'
  }
  const board: CanvasBoard = {
    ...createBoard('教学板'),
    cards: [first, second, privateNote, image, group],
    arrows: [arrow]
  }
  return { board, first, second, privateNote, image, group, arrow }
}

describe('canvas teaching candidate collection', () => {
  it('lists only explicit selectable cards and arrows, skipping images and stripping secrets, queries and data', () => {
    const { board, first, second, privateNote, image, group, arrow } = fixture()
    const candidates = canvasTeachCandidates(board)
    expect(canvasTeachImageCount(board)).toBe(1)
    // Image cards are never candidates, so their bytes and prompts cannot enter a draft.
    expect(candidates.map(candidate => candidate.id)).toEqual([
      `card:${first.id}`,
      `card:${second.id}`,
      `card:${privateNote.id}`,
      `card:${group.id}`,
      `arrow:${arrow.id}`
    ])
    expect(candidates.some(candidate => candidate.id === `card:${image.id}`)).toBe(false)
    expect(JSON.stringify(candidates)).not.toContain('秘密图片提示')
    expect(JSON.stringify(candidates)).not.toContain('data:image')
    expect(JSON.stringify(candidates)).not.toContain('base64')

    const firstCandidate = candidates[0]
    expect(firstCandidate.title).toBe('打开设置')
    expect(firstCandidate.detail).toContain('https://example.com/run')
    expect(firstCandidate.detail).not.toContain('token=abc')
    expect(firstCandidate.detail).not.toContain('#frag')
    expect(firstCandidate.detail).not.toContain('sk-secret')
    expect(firstCandidate.detail).not.toContain('pic.png')
    expect(firstCandidate.detail).not.toContain(LONG_BASE64)
    expect(firstCandidate.detail).not.toContain('data:image')

    const arrowCandidate = candidates[candidates.length - 1]
    expect(arrowCandidate.title).toBe('然后')
    expect(arrowCandidate.detail).toBe('打开设置 → 打开设置')
    // Duplicate titles stay as separate candidates in canvas order.
    expect(candidates.filter(candidate => candidate.title === '打开设置')).toHaveLength(2)
  })
})

describe('canvas teaching draft, history and export', () => {
  it('preserves repeated step order and duplicate names, and never exports unselected content or images', () => {
    const { board, first, second, privateNote, image, arrow } = fixture()
    const candidates = canvasTeachCandidates(board)
    const draft = createTeachDraft({
      boardId: board.id,
      candidates,
      selectedIds: [`card:${second.id}`, `card:${first.id}`, `card:${second.id}`, `arrow:${arrow.id}`],
      title: 'Export Report',
      description: '把明确选择的画布步骤整理成可复用技能草稿。'
    })
    expect(draft.steps.map(step => step.sourceId)).toEqual([`card:${second.id}`, `card:${first.id}`, `arrow:${arrow.id}`])
    expect(draft.steps.map(step => step.title)).toEqual(['打开设置', '打开设置', '然后'])

    const markdown = renderTeachSkillMarkdown(draft)
    expect(markdown.startsWith('---\nname: export-report\n')).toBe(true)
    const firstIndex = markdown.indexOf('1. **打开设置**')
    const secondIndex = markdown.indexOf('2. **打开设置**')
    const arrowIndex = markdown.indexOf('3. **然后**')
    expect(firstIndex).toBeGreaterThan(-1)
    expect(secondIndex).toBeGreaterThan(firstIndex)
    expect(arrowIndex).toBeGreaterThan(secondIndex)
    expect(markdown).toContain('https://example.com/run')
    expect(markdown).not.toContain('token=abc')
    expect(markdown).not.toContain('#frag')
    expect(markdown).not.toContain('sk-secret')
    expect(markdown).not.toContain('pic.png')
    expect(markdown).not.toContain('data:image')
    expect(markdown).not.toContain('base64')
    expect(markdown).not.toContain(LONG_BASE64)
    expect(markdown).not.toContain('秘密图片提示')
    expect(markdown).not.toContain('不应自动导出')
    expect(markdown).not.toContain(privateNote.id)
    expect(markdown).not.toContain(image.image)
    expect(markdown).toContain('未保存')
    expect(markdown).toContain('未授予')
    expect(markdown).toContain('不自动执行')
    expect(markdown).toContain('不修改助手指令')
    expect(markdown).toContain('不隐式录屏、不读取剪贴板、不上传')
  })

  it('supports undo/redo for text, narration, step edits and ordering without dropping duplicate steps', () => {
    const { board, first, second } = fixture()
    const candidates = canvasTeachCandidates(board)
    let history = startTeachHistory(createTeachDraft({ boardId: board.id, candidates, selectedIds: [] }))
    expect(history.present.title).toBe(defaultTeachTitle())

    history = addTeachCandidate(history, candidates[0])
    history = addTeachCandidate(history, candidates[1])
    const afterTwo = history
    // Adding the same source again is a no-op even though another step shares its title.
    history = addTeachCandidate(history, candidates[0])
    expect(history).toBe(afterTwo)
    expect(history.present.steps).toHaveLength(2)

    history = setTeachTitle(history, '新技能名')
    expect(history.present.title).toBe('新技能名')
    history = undoTeachHistory(history)
    expect(history.present.title).toBe(defaultTeachTitle())
    history = redoTeachHistory(history)
    expect(history.present.title).toBe('新技能名')

    history = setTeachDescription(history, '说明文字')
    history = undoTeachHistory(history)
    expect(history.present.description).toBe('')

    const firstStepId = history.present.steps[0].id
    history = updateTeachStep(history, firstStepId, { title: '改过的标题' })
    expect(history.present.steps[0].title).toBe('改过的标题')
    history = undoTeachHistory(history)
    expect(history.present.steps[0].title).toBe('打开设置')

    history = moveTeachStep(history, firstStepId, 1)
    expect(history.present.steps.map(step => step.sourceId)).toEqual([`card:${second.id}`, `card:${first.id}`])
    history = undoTeachHistory(history)
    expect(history.present.steps.map(step => step.sourceId)).toEqual([`card:${first.id}`, `card:${second.id}`])

    history = appendTeachNarration(history, '先点导出 sk-voice1234567890 https://voice.example/a?token=q')
    expect(history.present.narration).toContain('先点导出')
    expect(history.present.narration).toContain('https://voice.example/a')
    expect(history.present.narration).not.toContain('sk-voice')
    expect(history.present.narration).not.toContain('token=q')
    history = undoTeachHistory(history)
    expect(history.present.narration).toBe('')
    history = redoTeachHistory(history)
    expect(history.present.narration).toContain('先点导出')

    history = removeTeachCandidate(history, `card:${first.id}`)
    expect(history.present.steps.map(step => step.sourceId)).toEqual([`card:${second.id}`])
    history = undoTeachHistory(history)
    expect(history.present.steps).toHaveLength(2)

    history = removeTeachStep(history, firstStepId)
    expect(history.present.steps).toHaveLength(1)
    history = undoTeachHistory(history)
    expect(history.present.steps).toHaveLength(2)

    history = addCustomTeachStep(history)
    history = addCustomTeachStep(history)
    const custom = history.present.steps.filter(step => step.kind === 'custom')
    expect(custom).toHaveLength(2)
    expect(custom[0].title).toBe('手动步骤')
    expect(custom[1].title).toBe('手动步骤')
    expect(custom[0].id).not.toBe(custom[1].id)
    history = undoTeachHistory(history)
    expect(history.present.steps.filter(step => step.kind === 'custom')).toHaveLength(1)
  })

  it('builds a step-by-step preview including sanitized narration', () => {
    const { board, first, arrow } = fixture()
    const candidates = canvasTeachCandidates(board)
    let history = startTeachHistory(createTeachDraft({
      boardId: board.id,
      candidates,
      selectedIds: [`card:${first.id}`, `arrow:${arrow.id}`]
    }))
    history = appendTeachNarration(history, '口述：不要带上 password: hunter2')
    const entries = teachPreviewEntries(history.present)
    expect(entries.map(entry => entry.kind)).toEqual(['step', 'step', 'narration'])
    expect(entries[0].title).toBe('打开设置')
    expect(entries[0].detail).not.toContain('sk-secret')
    expect(entries[1].title).toBe('然后')
    expect(entries[2].detail).toContain('口述：不要带上')
    expect(entries[2].detail).not.toContain('hunter2')
  })

  it('sanitizes URLs, credentials, image markdown, data payloads and long base64 runs', () => {
    const text = sanitizeTeachText(
      'Bearer abc.def-123 https://user:pass@example.com/path?q=1#h ![图](https://cdn.example.com/a.webp?x=1) data:image/png;base64,AAAA password: hunter2 javascript:alert(1) ' + LONG_BASE64
    )
    expect(text).not.toContain('Bearer abc')
    expect(text).not.toContain('user:pass')
    expect(text).not.toContain('q=1')
    expect(text).not.toContain('#h')
    expect(text).not.toContain('a.webp')
    expect(text).not.toContain('data:image')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('javascript:')
    expect(text).not.toContain(LONG_BASE64)
    expect(text).toContain('https://example.com/path')
    expect(teachSlugSafe()).toBe(true)
  })
})

function teachSlugSafe(): boolean {
  return teachSkillSlug('Export Report! 2026') === 'export-report-2026'
}

describe('canvas teaching manual trial run', () => {
  it('records real pass/fail, sanitizes failure notes, reverifies, and never fakes success on export', () => {
    const { board, first, second } = fixture()
    const candidates = canvasTeachCandidates(board)
    const draft = createTeachDraft({
      boardId: board.id,
      candidates,
      selectedIds: [`card:${first.id}`, `card:${second.id}`]
    })
    const [stepA, stepB] = draft.steps
    const initial = createTeachTrial(draft)
    expect(teachTrialStepViews(draft, initial).map(view => view.status)).toEqual(['pending', 'pending'])

    // Unconfirmed export must not claim any step passed.
    const untouched = renderTeachSkillMarkdown(draft, initial)
    expect(untouched).toContain('尚未手动试跑')
    expect(untouched).toContain('第 1 步 **打开设置**：未确认')
    expect(untouched).not.toContain('：通过')

    let trial = recordTeachTrialStep(draft, initial, stepA.id, 'passed')
    trial = recordTeachTrialStep(draft, trial, stepB.id, 'failed', '点了按钮没反应 password: hunter2 https://x.test/a?token=q')
    expect(teachTrialStepViews(draft, trial).map(view => view.status)).toEqual(['passed', 'failed'])
    const failedNote = teachTrialStepViews(draft, trial)[1].note
    expect(failedNote).toContain('点了按钮没反应')
    expect(failedNote).not.toContain('hunter2')
    expect(failedNote).not.toContain('token=q')

    // Editing a failure note keeps the failed status but stays sanitized.
    trial = setTeachTrialFailureNote(draft, trial, stepB.id, '仍失败 apiKey=sk-live1234567890')
    expect(teachTrialStepViews(draft, trial)[1]).toMatchObject({ status: 'failed' })
    expect(teachTrialStepViews(draft, trial)[1].note).not.toContain('sk-live')
    // Assigning a failure note to a passed step does not alter it.
    const unchanged = setTeachTrialFailureNote(draft, trial, stepA.id, '不应记录')
    expect(unchanged).toBe(trial)

    const markdown = renderTeachSkillMarkdown(draft, trial)
    expect(markdown).toContain('## 手动试跑核对记录')
    expect(markdown).toContain('第 1 步 **打开设置**：通过（手动确认）')
    expect(markdown).toContain('第 2 步 **打开设置**：失败（手动确认）')
    expect(markdown).toContain('失败说明：仍失败')
    expect(markdown).not.toContain('sk-live')
    expect(markdown).toContain('不自动执行：不会自动运行步骤、执行命令、操作界面或调用助手')

    // Re-verify clears the recorded result back to pending.
    trial = reverifyTeachTrialStep(draft, trial, stepB.id)
    expect(teachTrialStepViews(draft, trial).map(view => view.status)).toEqual(['passed', 'pending'])
    const afterReverify = renderTeachSkillMarkdown(draft, trial)
    expect(afterReverify).toContain('第 2 步 **打开设置**：未确认')
    expect(afterReverify).not.toContain('失败说明')
    // Marking a passed step as failed clears any previous note.
    trial = recordTeachTrialStep(draft, trial, stepA.id, 'failed')
    expect(teachTrialStepViews(draft, trial)[0]).toEqual({ stepId: stepA.id, status: 'failed', note: '' })
  })

  it('invalidates manual trial results after any draft edit or board switch and ignores foreign step ids', () => {
    const { board, first, second } = fixture()
    const candidates = canvasTeachCandidates(board)
    let history = startTeachHistory(createTeachDraft({
      boardId: board.id,
      candidates,
      selectedIds: [`card:${first.id}`, `card:${second.id}`]
    }))
    const [stepA, stepB] = history.present.steps
    let trial = recordTeachTrialStep(history.present, null, stepA.id, 'passed')
    trial = recordTeachTrialStep(history.present, trial, 'missing-step', 'passed')
    expect(trial && Object.keys(trial.records)).toEqual([stepA.id])
    expect(isTeachTrialCurrent(history.present, trial)).toBe(true)
    expect(reverifyTeachTrialStep(history.present, trial, 'missing-step')).toBe(trial)

    history = updateTeachStep(history, stepB.id, { title: '改稿后的第二步' })
    expect(isTeachTrialCurrent(history.present, trial)).toBe(false)
    expect(teachTrialStepViews(history.present, trial).map(view => view.status)).toEqual(['pending', 'pending'])
    const staleDraft = renderTeachSkillMarkdown(history.present, trial)
    expect(staleDraft).toContain('原试跑记录已失效')
    expect(staleDraft).not.toContain('：通过')
    expect(staleDraft).toContain('第 1 步 **打开设置**：未确认')

    const otherBoardDraft = { ...history.present, boardId: 'other-board' }
    expect(isTeachTrialCurrent(otherBoardDraft, trial)).toBe(false)
    expect(teachTrialStepViews(otherBoardDraft, trial).map(view => view.status)).toEqual(['pending', 'pending'])
  })
})

describe('canvas teaching feedback-driven revision', () => {
  function fixture() {
    const { board, first, second } = (() => {
      const a = createNoteCard({ x: 0, y: 0, title: '第一步', text: '原始说明' })
      const b = createNoteCard({ x: 200, y: 0, title: '第二步', text: '第二步说明' })
      return { board: { ...createBoard('板'), cards: [a, b], arrows: [] } as CanvasBoard, first: a, second: b }
    })()
    const candidates = canvasTeachCandidates(board)
    let history = startTeachHistory(createTeachDraft({ boardId: board.id, candidates, selectedIds: [`card:${first.id}`, `card:${second.id}`] }))
    const [stepA, stepB] = history.present.steps
    let trial = recordTeachTrialStep(history.present, null, stepA.id, 'passed')
    const failed = recordTeachTrialStep(history.present, trial, stepB.id, 'failed', '按钮没有反应，需先确认开关已打开')
    if (!failed) throw new Error('trial fixture missing')
    trial = failed
    return { board, history, trial, stepA, stepB, first }
  }

  it('derives suggestions only from selected failed steps with feedback and sanitizes editable detail', () => {
    const { history, trial, stepA, stepB } = fixture()
    expect(buildTeachRevisionSuggestions(history.present, trial, [stepA.id])).toEqual([])
    const [suggestion] = buildTeachRevisionSuggestions(history.present, trial, [stepA.id, stepB.id])
    if (!suggestion) throw new Error('expected suggestion')
    expect(suggestion.stepId).toBe(stepB.id)
    expect(suggestion.proposedDetail).toContain('第二步说明')
    expect(suggestion.proposedDetail).toContain('按钮没有反应')
    const edited = updateTeachRevisionDetail(suggestion, 'x'.repeat(1200))
    expect(edited.proposedDetail).toHaveLength(1000)
    expect(updateTeachRevisionDetail(suggestion, 'password: example').proposedDetail).toBe('password: example')
    expect(adoptTeachRevision(history, trial, [updateTeachRevisionDetail(suggestion, 'password: example')])).toMatchObject({ adopted: false, reason: 'credential' })
  })

  it('excludes empty, stale, cross-board and credential-suspecting feedback', () => {
    const { board, history, trial, stepB } = fixture()
    const current = history.present
    const emptyTrial = recordTeachTrialStep(current, trial, stepB.id, 'failed', '   ')
    expect(buildTeachRevisionSuggestions(current, emptyTrial, [stepB.id])).toEqual([])
    const secretTrial = recordTeachTrialStep(current, trial, stepB.id, 'failed', 'password: example')
    expect(hasSuspectedCredential('password: example')).toBe(true)
    expect(hasSuspectedCredential('sk-' + 'example'.repeat(2))).toBe(true)
    expect(hasSuspectedCredential('https://x.test/a?token=q')).toBe(true)
    expect(hasSuspectedCredential('按钮没有反应')).toBe(false)
    expect(buildTeachRevisionSuggestions(current, secretTrial, [stepB.id])).toEqual([])
    const [good] = buildTeachRevisionSuggestions(current, trial, [stepB.id])
    if (!good) throw new Error('expected suggestion')
    expect(adoptTeachRevision(history, trial, [{ ...good, boardId: 'other-board' }])).toMatchObject({ adopted: false, reason: 'board' })
    expect(adoptTeachRevision(history, trial, [{ ...good, draftKey: 'stale-key' }])).toMatchObject({ adopted: false, reason: 'stale' })
    expect(adoptTeachRevision(history, trial, [{ ...good, proposedDetail: 'password: example' }])).toMatchObject({ adopted: false, reason: 'credential' })
    expect(adoptTeachRevision(history, trial, [{ ...good, proposedDetail: '   ' }])).toMatchObject({ adopted: false, reason: 'empty' })
    expect(adoptTeachRevision(history, null, [good])).toMatchObject({ adopted: false, reason: 'stale' })
    expect(adoptTeachRevision({ ...history, present: { ...current, boardId: 'other-board' } }, trial, [good]).adopted).toBe(false)
    const revised = adoptTeachRevision(history, trial, [good])
    expect(revised.adopted).toBe(true)
    expect(buildTeachRevisionSuggestions(revised.history.present, trial, [stepB.id])).toEqual([])
    expect(adoptTeachRevision(revised.history, trial, [good])).toMatchObject({ adopted: false, reason: 'stale' })
    expect(board.id).toBe(current.boardId)
  })

  it('keeps a full step intact and rejects feedback that changed after preview', () => {
    const { history, stepB } = fixture()
    const full = updateTeachStep(history, stepB.id, { detail: '保留'.repeat(500) })
    const trial = recordTeachTrialStep(full.present, null, stepB.id, 'failed', '先检查开关')
    const [revision] = buildTeachRevisionSuggestions(full.present, trial, [stepB.id])
    expect(revision.proposedDetail).toBe(full.present.steps[1].detail)
    expect(adoptTeachRevision(full, trial, [revision])).toMatchObject({ adopted: false, reason: 'unchanged' })
    const changed = setTeachTrialFailureNote(full.present, trial, stepB.id, '不同的说明')
    expect(adoptTeachRevision(full, changed, [revision])).toMatchObject({ adopted: false, reason: 'stale' })
  })

  it('adopts only on explicit call, is undoable/redoable, and invalidates the old passing trial', () => {
    const { history, trial, stepA, stepB } = fixture()
    const [suggestion] = buildTeachRevisionSuggestions(history.present, trial, [stepB.id])
    if (!suggestion) throw new Error('expected suggestion')
    expect(history.present.steps[1].detail).toBe('第二步说明')
    const outcome = adoptTeachRevision(history, trial, [{ ...suggestion, proposedDetail: '按钮没有反应，需先确认开关已打开' }])
    expect(outcome.adopted).toBe(true)
    expect(outcome.history.present.steps[1].detail).not.toBe('第二步说明')
    expect(outcome.history.present.steps[0].detail).toBe(history.present.steps[0].detail)
    expect(isTeachTrialCurrent(outcome.history.present, trial)).toBe(false)
    expect(teachTrialStepViews(outcome.history.present, trial).map(view => view.status)).toEqual(['pending', 'pending'])
    expect(buildTeachRevisionSuggestions(outcome.history.present, trial, [stepA.id, stepB.id])).toEqual([])
    const undone = undoTeachHistory(outcome.history)
    expect(undone.present).toEqual(history.present)
    expect(redoTeachHistory(undone).present).toEqual(outcome.history.present)
  })
})

describe('canvas teaching targeted re-practice', () => {
  function adoptedFixture() {
    const first = createNoteCard({ x: 0, y: 0, title: '第一步', text: '原始说明' })
    const second = createNoteCard({ x: 200, y: 0, title: '第二步', text: '第二步说明' })
    const board: CanvasBoard = { ...createBoard('复练板'), cards: [first, second], arrows: [] }
    const candidates = canvasTeachCandidates(board)
    const history = startTeachHistory(createTeachDraft({
      boardId: board.id,
      candidates,
      selectedIds: [`card:${first.id}`, `card:${second.id}`]
    }))
    const [stepA, stepB] = history.present.steps
    let trial = recordTeachTrialStep(history.present, null, stepA.id, 'passed')
    trial = recordTeachTrialStep(history.present, trial, stepB.id, 'failed', '按钮没有反应')
    if (!trial) throw new Error('trial fixture missing')
    const [suggestion] = buildTeachRevisionSuggestions(history.present, trial, [stepB.id])
    if (!suggestion) throw new Error('expected suggestion')
    const outcome = adoptTeachRevision(history, trial, [suggestion])
    if (!outcome.adopted) throw new Error('expected adoption')
    return { history, trial, outcome, stepA, stepB }
  }

  it('binds re-practice to the adopted draft and keeps unverified steps pending', () => {
    const { history, trial, outcome, stepA, stepB } = adoptedFixture()
    const next = outcome.history.present
    expect(createTeachRepracticeTarget(next, [])).toBeNull()
    expect(createTeachRepracticeTarget(next, ['missing-step'])).toBeNull()
    expect(createTeachRepracticeTarget(next, [stepB.id, stepB.id, 'missing-step', stepA.id])?.stepIds)
      .toEqual([stepA.id, stepB.id])

    const target = createTeachRepracticeTarget(next, [stepB.id])
    if (!target) throw new Error('expected re-practice target')
    expect(target.stepIds).toEqual([stepB.id])
    expect(isTeachRepracticeCurrent(next, target)).toBe(true)
    // The pre-adoption trial is stale; re-practice starts pending, never auto-passed.
    expect(teachRepracticeStepViews(next, trial, target).map(view => view.status)).toEqual(['pending'])
    expect(teachTrialStepViews(next, trial).map(view => view.status)).toEqual(['pending', 'pending'])

    // Re-practice reuses the existing manual trial structure and never verifies other steps.
    let repracticeTrial = recordTeachTrialStep(next, null, stepB.id, 'passed')
    expect(teachRepracticeStepViews(next, repracticeTrial, target).map(view => view.status)).toEqual(['passed'])
    expect(teachTrialStepViews(next, repracticeTrial).map(view => view.status)).toEqual(['pending', 'passed'])
    expect(teachRepracticeStepViews(next, null, target).map(view => view.status)).toEqual(['pending'])

    // A failure recorded during re-practice can re-enter the existing revision flow.
    repracticeTrial = recordTeachTrialStep(next, repracticeTrial, stepB.id, 'failed', '还是没反应')
    const [again] = buildTeachRevisionSuggestions(next, repracticeTrial, [stepB.id])
    expect(again?.stepId).toBe(stepB.id)
    expect(again?.note).toBe('还是没反应')
    if (!again) throw new Error('expected second suggestion')
    const second = adoptTeachRevision(outcome.history, repracticeTrial, [again])
    expect(second.adopted).toBe(true)
    const nextTarget = createTeachRepracticeTarget(second.history.present, [stepB.id])
    expect(nextTarget?.stepIds).toEqual([stepB.id])
    expect(isTeachRepracticeCurrent(second.history.present, nextTarget)).toBe(true)
    expect(isTeachRepracticeCurrent(second.history.present, target)).toBe(false)
    const preAdoptionTarget = createTeachRepracticeTarget(history.present, [stepB.id])
    expect(isTeachRepracticeCurrent(next, preAdoptionTarget)).toBe(false)
  })

  it('expires the re-practice target on draft edits, undo, removal and board changes', () => {
    const { outcome, stepB } = adoptedFixture()
    const next = outcome.history.present
    const target = createTeachRepracticeTarget(next, [stepB.id])
    if (!target) throw new Error('expected re-practice target')
    expect(isTeachRepracticeCurrent(next, target)).toBe(true)
    expect(isTeachRepracticeCurrent(next, null)).toBe(false)

    const edited = updateTeachStep(outcome.history, stepB.id, { detail: '再次修改' })
    expect(isTeachRepracticeCurrent(edited.present, target)).toBe(false)
    expect(teachRepracticeStepViews(edited.present, null, target)).toEqual([])

    const undone = undoTeachHistory(outcome.history)
    expect(isTeachRepracticeCurrent(undone.present, target)).toBe(false)
    expect(teachRepracticeStepViews(undone.present, null, target)).toEqual([])

    const removed = removeTeachStep(outcome.history, stepB.id)
    expect(isTeachRepracticeCurrent(removed.present, target)).toBe(false)

    const otherBoard = { ...next, boardId: 'other-board' }
    expect(isTeachRepracticeCurrent(otherBoard, target)).toBe(false)
    expect(teachRepracticeStepViews(otherBoard, null, target)).toEqual([])
  })
})
