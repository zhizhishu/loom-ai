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
  appendTeachNarration,
  canvasTeachCandidates,
  canvasTeachImageCount,
  createTeachDraft,
  defaultTeachTitle,
  moveTeachStep,
  redoTeachHistory,
  removeTeachCandidate,
  removeTeachStep,
  renderTeachSkillMarkdown,
  sanitizeTeachText,
  setTeachDescription,
  setTeachTitle,
  startTeachHistory,
  teachPreviewEntries,
  teachSkillSlug,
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
