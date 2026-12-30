// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import { CanvasTeaching } from './CanvasTeaching'
import { InfiniteCanvasWorkspace } from './InfiniteCanvasWorkspace'
import {
  createBoard,
  createImageCard,
  createNoteCard,
  type CanvasArrow,
  type CanvasBoard
} from './infinite-canvas-model'

const voice = vi.hoisted(() => ({ props: null as null | { onText(value: string): void; reply?: string; disabled?: boolean } }))
vi.mock('./VoiceDraft', async () => {
  const React = await import('react')
  return {
    VoiceDraft: (props: { onText(value: string): void; reply?: string; disabled?: boolean }) => {
      voice.props = props
      React.useEffect(() => () => {
        if (voice.props === props) voice.props = null
      }, [props])
      return React.createElement('div', { 'data-voice-draft': true, 'data-testid': 'voice-draft-mock' })
    }
  }
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

let host: HTMLDivElement
let root: Root
let restoreUrlStub: (() => void) | null = null

function makeBoard(): { board: CanvasBoard; a: ReturnType<typeof createNoteCard>; b: ReturnType<typeof createNoteCard>; priv: ReturnType<typeof createNoteCard>; image: ReturnType<typeof createImageCard>; arrow: CanvasArrow } {
  const a = createNoteCard({ x: 0, y: 0, title: '打开设置', text: '先打开设置 https://example.com/a?token=secret#x 密钥 sk-test1234567890' })
  const b = createNoteCard({ x: 300, y: 0, title: '打开设置', text: '同名第二步' })
  const priv = createNoteCard({ x: 600, y: 0, title: '私有便签', text: '私有内容不应出现' })
  const image = createImageCard({ x: 0, y: 300, image: PNG_1X1, prompt: '秘密图片提示' })
  const arrow: CanvasArrow = { id: 'arrow_c', from: { cardId: a.id, side: 'right' }, to: { cardId: b.id, side: 'left' }, label: '然后' }
  const board: CanvasBoard = { ...createBoard('教学板'), cards: [a, b, priv, image], arrows: [arrow] }
  return { board, a, b, priv, image, arrow }
}

function stubDownloadCapture(): { blobs: Blob[]; downloads: Array<{ download: string; href: string }>; clickSpy: { mockImplementation(fn: (this: HTMLAnchorElement) => unknown): unknown } } {
  const blobs: Blob[] = []
  const downloads: Array<{ download: string; href: string }> = []
  const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn((blob: Blob) => {
      blobs.push(blob)
      return 'blob:teach-test'
    })
  })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() })
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ download: this.download, href: this.href })
  })
  restoreUrlStub = () => {
    clickSpy.mockRestore()
    if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate)
    else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL
    if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke)
    else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL
    restoreUrlStub = null
  }
  return { blobs, downloads, clickSpy }
}

beforeEach(() => {
  localStorage.clear()
  voice.props = null
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  restoreUrlStub?.()
  host.remove()
  localStorage.clear()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function click(element: Element | null): Promise<void> {
  if (!element) throw new Error('missing element to click')
  await act(async () => { (element as HTMLElement).click() })
  await flush()
}

function buttonByText(text: string, container: ParentNode = document): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(element => element.textContent?.trim().includes(text))
  if (!found) throw new Error(`missing button ${text}; saw: ${container.textContent ?? ''}`)
  return found
}

function buttonByLabel(label: string, container: ParentNode = document): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  if (!found) throw new Error(`missing button labelled ${label}`)
  return found
}

function teachingDialog(): HTMLElement {
  const found = document.querySelector<HTMLElement>('[data-testid="canvas-teaching"]')
  if (!found) throw new Error('missing canvas teaching dialog')
  return found
}

async function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set
  await act(async () => {
    setter?.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

async function mountTeaching(board: CanvasBoard, initialSelectedIds?: string[], onClose = vi.fn()): Promise<void> {
  await act(async () => {
    root.render(createElement(CanvasTeaching, { open: true, theme: 'day', board, initialSelectedIds, onClose }))
  })
  await flush()
}

async function rerenderTeaching(board: CanvasBoard, initialSelectedIds: string[] = []): Promise<void> {
  await act(async () => {
    root.render(createElement(CanvasTeaching, { open: true, theme: 'day', board, initialSelectedIds, onClose: vi.fn() }))
  })
  await flush()
}

async function readBlob(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

async function settleLazy(): Promise<void> {
  for (let index = 0; index < 5; index++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await flush()
  }
}

async function adoptRevisionOnTwoSteps(onClose = vi.fn()): Promise<{ board: CanvasBoard; stepOne: ReturnType<typeof createNoteCard>; stepTwo: ReturnType<typeof createNoteCard> }> {
  const stepOne = createNoteCard({ x: 0, y: 0, title: '第一步', text: '原始说明' })
  const stepTwo = createNoteCard({ x: 200, y: 0, title: '第二步', text: '第二步说明' })
  const board: CanvasBoard = { ...createBoard('复练板'), cards: [stepOne, stepTwo], arrows: [] }
  await mountTeaching(board, [`card:${stepOne.id}`, `card:${stepTwo.id}`], onClose)
  await click(buttonByLabel('第 1 步标记通过', teachingDialog()))
  await click(buttonByLabel('第 2 步标记失败', teachingDialog()))
  await typeInto(teachingDialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="第 2 步失败说明"]')!, '按钮没反应')
  const revision = teachingDialog().querySelector<HTMLElement>('[data-testid="canvas-teach-revision"]')!
  await click(revision.querySelector('[data-teach-revision-step]'))
  await click(buttonByLabel('预览试跑修订建议', teachingDialog()))
  await click(buttonByLabel('采纳修订建议', teachingDialog()))
  return { board, stepOne, stepTwo }
}

describe('CanvasTeaching', () => {
  it('prefills only the explicitly selected canvas item and ignores a selected image card', async () => {
    const { board, a, image } = makeBoard()
    await mountTeaching(board, [`card:${a.id}`, `card:${image.id}`])
    const inputs = Array.from(teachingDialog().querySelectorAll<HTMLInputElement>('[data-teach-step] input'))
    expect(inputs.map(input => input.value)).toEqual(['打开设置'])
    expect(teachingDialog().querySelector(`[data-teach-candidate="card:${image.id}"]`)).toBeNull()
  })

  it('selects explicit current-board steps, keeps duplicate names and order, and previews step by step', async () => {
    const { board, a, b, priv, image, arrow } = makeBoard()
    await mountTeaching(board)
    const dialog = teachingDialog()
    expect(dialog.textContent).toContain('未保存')
    expect(dialog.textContent).toContain('未授予')
    expect(dialog.textContent).toContain('不自动执行')
    expect(dialog.textContent).toContain('不修改助手指令')
    expect(dialog.textContent).toContain('不会录屏、读取剪贴板或上传')
    expect(dialog.querySelector(`[data-teach-candidate="card:${image.id}"]`)).toBeNull()
    expect(dialog.textContent).not.toContain('秘密图片提示')
    expect(dialog.querySelector(`[data-teach-candidate="card:${priv.id}"]`)).not.toBeNull()

    await click(dialog.querySelector(`[data-teach-candidate="card:${a.id}"]`))
    await click(dialog.querySelector(`[data-teach-candidate="card:${b.id}"]`))
    await click(dialog.querySelector(`[data-teach-candidate="arrow:${arrow.id}"]`))

    const stepInputs = Array.from(teachingDialog().querySelectorAll<HTMLInputElement>('[data-teach-step] input'))
    expect(stepInputs.map(input => input.value)).toEqual(['打开设置', '打开设置', '然后'])
    expect(teachingDialog().textContent).toContain('第 1 / 3 步')
    const details = Array.from(teachingDialog().querySelectorAll<HTMLTextAreaElement>('[data-teach-step] textarea'))
    expect(details[0].value).toContain('https://example.com/a')
    expect(details[0].value).not.toContain('token=secret')
    expect(details[0].value).not.toContain('sk-test')
    expect(teachingDialog().querySelector(`[data-teach-candidate="card:${a.id}"]`)?.getAttribute('aria-pressed')).toBe('true')

    await click(buttonByLabel('下一步预演', teachingDialog()))
    expect(teachingDialog().textContent).toContain('第 2 / 3 步')
    await click(buttonByLabel('下一步预演', teachingDialog()))
    expect(teachingDialog().textContent).toContain('第 3 / 3 步')
    expect(teachingDialog().textContent).toContain('然后')
  })

  it('edits and undoes typed, step and voice input, and resets the draft when the board changes', async () => {
    const { board, a } = makeBoard()
    await mountTeaching(board)
    await click(teachingDialog().querySelector(`[data-teach-candidate="card:${a.id}"]`))

    const titleInput = teachingDialog().querySelector<HTMLInputElement>('input[aria-label="技能名称"]')!
    expect(titleInput.value).toBe('画布技能草稿')
    await typeInto(titleInput, '新技能')
    expect(teachingDialog().querySelector<HTMLInputElement>('input[aria-label="技能名称"]')!.value).toBe('新技能')
    await click(buttonByLabel('撤销编辑', teachingDialog()))
    expect(teachingDialog().querySelector<HTMLInputElement>('input[aria-label="技能名称"]')!.value).toBe('画布技能草稿')
    await click(buttonByLabel('重做编辑', teachingDialog()))
    expect(teachingDialog().querySelector<HTMLInputElement>('input[aria-label="技能名称"]')!.value).toBe('新技能')

    await typeInto(teachingDialog().querySelector<HTMLInputElement>('[data-teach-step] input')!, '改过的步骤')
    expect(teachingDialog().querySelector<HTMLInputElement>('[data-teach-step] input')!.value).toBe('改过的步骤')
    await click(buttonByLabel('撤销编辑', teachingDialog()))
    expect(teachingDialog().querySelector<HTMLInputElement>('[data-teach-step] input')!.value).toBe('打开设置')

    expect(voice.props).not.toBeNull()
    expect(teachingDialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="口述转写"]')!.value).toBe('')
    await act(async () => { voice.props!.onText('口述 sk-voice1234567890 https://v.example/p?token=q') })
    await flush()
    const narration = teachingDialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="口述转写"]')!
    expect(narration.value).toContain('口述')
    expect(narration.value).toContain('https://v.example/p')
    expect(narration.value).not.toContain('sk-voice')
    expect(narration.value).not.toContain('token=q')
    await click(buttonByLabel('撤销编辑', teachingDialog()))
    expect(teachingDialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="口述转写"]')!.value).toBe('')

    const other = createBoard('新画板')
    const otherNote = createNoteCard({ x: 0, y: 0, title: '新画板步骤', text: '新的内容' })
    other.cards.push(otherNote)
    await rerenderTeaching(other)
    expect(teachingDialog().querySelectorAll('[data-teach-step]')).toHaveLength(0)
    expect(teachingDialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="口述转写"]')!.value).toBe('')
    expect(teachingDialog().querySelector(`[data-teach-candidate="card:${otherNote.id}"]`)).not.toBeNull()
    expect(teachingDialog().textContent).not.toContain('打开设置')
  })

  it('requires confirmation before downloading SKILL.md and exports no secrets, images or unselected content', async () => {
    const { board, a, b, image } = makeBoard()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { blobs, downloads } = stubDownloadCapture()
    await mountTeaching(board)
    await click(teachingDialog().querySelector(`[data-teach-candidate="card:${a.id}"]`))
    await click(teachingDialog().querySelector(`[data-teach-candidate="card:${b.id}"]`))

    await click(buttonByLabel('导出 SKILL.md 草稿', teachingDialog()))
    const confirm = document.querySelector<HTMLElement>('.ln-confirm-dialog')
    expect(confirm).not.toBeNull()
    expect(downloads).toHaveLength(0)
    expect(blobs).toHaveLength(0)
    await click(buttonByText('取消', confirm!))
    expect(downloads).toHaveLength(0)
    expect(blobs).toHaveLength(0)

    await click(buttonByLabel('导出 SKILL.md 草稿', teachingDialog()))
    await click(buttonByText('确认导出', document.querySelector('.ln-confirm-dialog')!))
    expect(downloads).toEqual([{ download: 'SKILL.md', href: 'blob:teach-test' }])
    expect(blobs).toHaveLength(1)
    const markdown = await readBlob(blobs[0])
    expect(markdown).toContain('1. **打开设置**')
    expect(markdown).toContain('2. **打开设置**')
    expect(markdown).toContain('未保存')
    expect(markdown).toContain('未授予')
    expect(markdown).toContain('不自动执行')
    expect(markdown).toContain('不修改助手指令')
    expect(markdown).not.toContain('sk-test')
    expect(markdown).not.toContain('token=secret')
    expect(markdown).not.toContain('data:image')
    expect(markdown).not.toContain('base64')
    expect(markdown).not.toContain('私有内容不应出现')
    expect(markdown).not.toContain('秘密图片提示')
    expect(markdown).not.toContain(image.image)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(teachingDialog().textContent).toContain('已请求导出 SKILL.md 草稿')
    expect(teachingDialog().textContent).toContain('未保存到技能库')
  })

  it('reports every export failure, releases object URLs, and keeps the draft and manual trial record', async () => {
    const { board, a, b } = makeBoard()
    const { downloads, clickSpy } = stubDownloadCapture()
    await mountTeaching(board, [`card:${a.id}`, `card:${b.id}`])
    await click(buttonByLabel('第 1 步标记通过', teachingDialog()))
    await click(buttonByLabel('第 2 步标记失败', teachingDialog()))
    const revoke = URL.revokeObjectURL as unknown as ReturnType<typeof vi.fn>
    const create = URL.createObjectURL as unknown as ReturnType<typeof vi.fn>

    const attempt = async (): Promise<void> => {
      await click(buttonByLabel('导出 SKILL.md 草稿', teachingDialog()))
      await click(buttonByText('确认导出', document.querySelector('.ln-confirm-dialog')!))
      expect(teachingDialog().textContent).toContain('导出失败，请重试')
      expect(teachingDialog().textContent).not.toContain('已请求导出')
      expect(teachingDialog().querySelector('input[aria-label="技能名称"]')).not.toBeNull()
      expect(teachingDialog().querySelectorAll('[data-teach-step]')).toHaveLength(2)
      expect(teachingDialog().textContent).toContain('已确认 2 / 2 步')
      expect(teachingDialog().querySelector('[data-trial-status="passed"]')).not.toBeNull()
      expect(teachingDialog().querySelector('[data-trial-status="failed"]')).not.toBeNull()
      expect(document.querySelectorAll('a[download]')).toHaveLength(0)
    }

    delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL
    await attempt()
    expect(clickSpy).not.toHaveBeenCalled()

    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: vi.fn(() => '') })
    await attempt()
    expect(clickSpy).not.toHaveBeenCalled()
    expect(revoke).not.toHaveBeenCalled()

    const throwing = vi.fn(() => { throw new Error('create failed') })
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: throwing })
    await attempt()
    expect(throwing).toHaveBeenCalled()
    expect(clickSpy).not.toHaveBeenCalled()

    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: vi.fn(() => 'blob:teach-fail') })
    clickSpy.mockImplementation(() => { throw new Error('click blocked') })
    await attempt()
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith('blob:teach-fail')

    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: create })
    clickSpy.mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ download: this.download, href: this.href })
    })
    await click(buttonByLabel('导出 SKILL.md 草稿', teachingDialog()))
    await click(buttonByText('确认导出', document.querySelector('.ln-confirm-dialog')!))
    expect(downloads).toHaveLength(1)
    expect(teachingDialog().textContent).toContain('已请求导出 SKILL.md 草稿')
    expect(teachingDialog().textContent).not.toContain('导出失败')
  })

  it('guides manual trial verification with pass/fail notes and reverify, and exports only real confirmations', async () => {
    const { board, a, b } = makeBoard()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { blobs, downloads } = stubDownloadCapture()
    await mountTeaching(board, [`card:${a.id}`, `card:${b.id}`])
    const trialSection = (): HTMLElement => teachingDialog().querySelector<HTMLElement>('[data-testid="canvas-teach-trial"]')!
    expect(trialSection().textContent).toContain('不是自动运行')
    expect(teachingDialog().textContent).toContain('已确认 0 / 2 步')
    expect(trialSection().querySelector('[data-trial-status="pending"]')).not.toBeNull()

    // Without any confirmation, export records both steps as unconfirmed.
    await click(buttonByLabel('导出 SKILL.md 草稿', teachingDialog()))
    await click(buttonByText('确认导出', document.querySelector('.ln-confirm-dialog')!))
    const unconfirmed = await readBlob(blobs[0])
    expect(unconfirmed).toContain('尚未手动试跑')
    expect(unconfirmed).toContain('第 1 步 **打开设置**：未确认')
    expect(unconfirmed).toContain('第 2 步 **打开设置**：未确认')
    expect(unconfirmed).not.toContain('：通过')

    await click(buttonByLabel('第 1 步标记通过', teachingDialog()))
    await click(buttonByLabel('第 2 步标记失败', teachingDialog()))
    expect(trialSection().textContent).toContain('已确认 2 / 2 步')
    expect(buttonByLabel('第 1 步标记通过', teachingDialog()).getAttribute('aria-pressed')).toBe('true')
    const note = teachingDialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="第 2 步失败说明"]')!
    expect(note).not.toBeNull()
    await typeInto(note, '点击无响应 password: hunter2 https://x.test/a?token=q')
    expect(teachingDialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="第 2 步失败说明"]')!.value).toContain('点击无响应')

    await click(buttonByLabel('导出 SKILL.md 草稿', teachingDialog()))
    await click(buttonByText('确认导出', document.querySelector('.ln-confirm-dialog')!))
    expect(downloads).toHaveLength(2)
    const confirmed = await readBlob(blobs[1])
    expect(confirmed).toContain('第 1 步 **打开设置**：通过（手动确认）')
    expect(confirmed).toContain('第 2 步 **打开设置**：失败（手动确认）')
    expect(confirmed).toContain('失败说明：点击无响应')
    expect(confirmed).not.toContain('hunter2')
    expect(confirmed).not.toContain('token=q')
    expect(confirmed).toContain('不自动执行')
    expect(fetchMock).not.toHaveBeenCalled()

    // Re-verify clears the failure record and its note.
    await click(buttonByLabel('第 2 步重新验证', teachingDialog()))
    expect(trialSection().textContent).toContain('已确认 1 / 2 步')
    expect(teachingDialog().querySelector('textarea[aria-label="第 2 步失败说明"]')).toBeNull()
    expect(trialSection().querySelector('[data-teach-trial-step]')?.getAttribute('data-trial-status')).toBe('passed')
  })

  it('invalidates manual trial results when the draft is edited or the board switches', async () => {
    const { board, a, b } = makeBoard()
    const { blobs } = stubDownloadCapture()
    await mountTeaching(board, [`card:${a.id}`, `card:${b.id}`])
    await click(buttonByLabel('第 1 步标记通过', teachingDialog()))
    await click(buttonByLabel('第 2 步标记失败', teachingDialog()))
    expect(teachingDialog().textContent).toContain('已确认 2 / 2 步')

    await typeInto(teachingDialog().querySelector<HTMLInputElement>('[data-teach-step] input')!, '改稿后的第一步')
    expect(teachingDialog().textContent).toContain('已确认 0 / 2 步')
    expect(teachingDialog().querySelector('[data-trial-status="passed"]')).toBeNull()
    expect(teachingDialog().querySelector('[data-trial-status="failed"]')).toBeNull()
    await click(buttonByLabel('第 1 步标记通过', teachingDialog()))
    expect(teachingDialog().textContent).toContain('已确认 1 / 2 步')

    const other = createBoard('新画板')
    const otherNote = createNoteCard({ x: 0, y: 0, title: '新画板步骤', text: '新的内容' })
    other.cards.push(otherNote)
    await rerenderTeaching(other)
    expect(teachingDialog().textContent).toContain('已确认 0 / 0 步')
    expect(teachingDialog().querySelector('[data-trial-status]')).toBeNull()

    await click(teachingDialog().querySelector(`[data-teach-candidate="card:${otherNote.id}"]`))
    await click(buttonByLabel('第 1 步标记失败', teachingDialog()))
    await click(buttonByLabel('导出 SKILL.md 草稿', teachingDialog()))
    await click(buttonByText('确认导出', document.querySelector('.ln-confirm-dialog')!))
    const markdown = await readBlob(blobs[0])
    expect(markdown).toContain('第 1 步 **新画板步骤**：失败（手动确认）')
    expect(markdown).toContain('失败说明：（未填写失败说明）')
    expect(markdown).not.toContain('：通过')
    expect(markdown).not.toContain('打开设置')
  })

  it('previews feedback revision without editing, adopts only on confirmation, and undoes back while invalidating the old trial', async () => {
    const { board, a, b } = makeBoard()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await mountTeaching(board, [`card:${a.id}`, `card:${b.id}`])
    const revision = (): HTMLElement => teachingDialog().querySelector<HTMLElement>('[data-testid="canvas-teach-revision"]')!
    expect(revision().textContent).toContain('不会自动改稿或执行')
    expect(buttonByLabel('预览试跑修订建议', teachingDialog()).disabled).toBe(true)

    await click(buttonByLabel('第 1 步标记通过', teachingDialog()))
    await click(buttonByLabel('第 2 步标记失败', teachingDialog()))
    await typeInto(teachingDialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="第 2 步失败说明"]')!, '按钮没反应 password: ' + 'example')
    await click(revision().querySelector('[data-teach-revision-step]'))
    await click(buttonByLabel('预览试跑修订建议', teachingDialog()))
    expect(revision().querySelector('[data-testid="canvas-teach-revision-preview"]')).toBeNull()
    expect(revision().textContent).toContain('疑似包含凭据')
    expect(teachingDialog().textContent).toContain('已确认 2 / 2 步')

    await typeInto(teachingDialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="第 2 步失败说明"]')!, '按钮没反应，先确认开关已打开')
    expect(revision().querySelector<HTMLButtonElement>('[data-teach-revision-step]')?.getAttribute('aria-pressed')).toBe('true')
    await click(buttonByLabel('预览试跑修订建议', teachingDialog()))
    expect(revision().querySelector('[data-testid="canvas-teach-revision-preview"]')).not.toBeNull()
    const stepDetails = (): string[] => Array.from(teachingDialog().querySelectorAll<HTMLTextAreaElement>('[data-teach-step] textarea')).map(el => el.value)
    expect(stepDetails()[1]).toBe('同名第二步')
    expect(teachingDialog().textContent).toContain('尚未修改草稿')
    expect(teachingDialog().textContent).toContain('已确认 2 / 2 步')

    const proposal = revision().querySelector<HTMLTextAreaElement>('textarea[aria-label="第 2 步修订建议说明"]')!
    expect(proposal.value).toContain('按钮没反应')
    await typeInto(proposal, '同名第二步\n先确认开关已打开，再点击按钮。')
    await click(buttonByLabel('采纳修订建议', teachingDialog()))
    expect(stepDetails()[1]).toContain('先确认开关已打开')
    expect(stepDetails()[0]).toBe('先打开设置 https://example.com/a 密钥 [已移除敏感信息]')
    expect(teachingDialog().textContent).toContain('已确认 0 / 2 步')
    expect(teachingDialog().querySelector('[data-trial-status="passed"]')).toBeNull()
    expect(revision().querySelector('[data-testid="canvas-teach-revision-preview"]')).toBeNull()

    await click(buttonByLabel('撤销编辑', teachingDialog()))
    expect(stepDetails()[1]).toBe('同名第二步')
    expect(teachingDialog().textContent).toContain('已确认 0 / 2 步')
    await click(buttonByLabel('重做编辑', teachingDialog()))
    expect(stepDetails()[1]).toContain('先确认开关已打开')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows revised steps after adoption and enters explicit step-by-step re-practice without faking passes', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { blobs } = stubDownloadCapture()
    const { stepTwo } = await adoptRevisionOnTwoSteps()
    const stepTwoStepId = `step:card:${stepTwo.id}`
    const repractice = (): HTMLElement => teachingDialog().querySelector<HTMLElement>('[data-testid="canvas-teach-repractice"]')!
    expect(repractice()).not.toBeNull()
    expect(repractice().textContent).toContain('本次修订复练')
    const targets = Array.from(repractice().querySelectorAll<HTMLElement>('[data-repractice-target-step]'))
    expect(targets.map(element => element.getAttribute('data-repractice-target-step'))).toEqual([stepTwoStepId])
    expect(targets[0].textContent).toContain('第 2 步：第二步')
    expect(targets[0].getAttribute('data-repractice-target-status')).toBe('pending')
    expect(repractice().querySelector('[data-repractice-step]')).toBeNull()
    expect(teachingDialog().textContent).toContain('已确认 0 / 2 步')
    // The full trial remains available after adoption.
    expect(buttonByLabel('第 1 步标记通过', teachingDialog()).disabled).toBe(false)

    await click(buttonByLabel('复练修改步骤', teachingDialog()))
    const repracticeSteps = Array.from(repractice().querySelectorAll<HTMLElement>('[data-repractice-step]'))
    expect(repracticeSteps).toHaveLength(1)
    expect(repracticeSteps[0].getAttribute('data-repractice-step')).toBe(stepTwoStepId)
    expect(repracticeSteps[0].getAttribute('data-repractice-status')).toBe('pending')
    expect(repractice().textContent).toContain('待确认')
    expect(repractice().textContent).toContain('已确认 0 / 1 步')
    expect(teachingDialog().querySelector('[data-trial-status="passed"]')).toBeNull()

    await click(buttonByLabel('复练第 2 步标记通过', teachingDialog()))
    expect(repractice().querySelector('[data-repractice-step]')?.getAttribute('data-repractice-status')).toBe('passed')
    expect(repractice().textContent).toContain('已确认 1 / 1 步')
    // Re-practice writes the same real trial records; the untouched step stays pending.
    expect(teachingDialog().textContent).toContain('已确认 1 / 2 步')
    expect(teachingDialog().querySelectorAll('[data-trial-status="passed"]')).toHaveLength(1)
    expect(teachingDialog().querySelectorAll('[data-trial-status="pending"]')).toHaveLength(1)

    await click(buttonByLabel('导出 SKILL.md 草稿', teachingDialog()))
    await click(buttonByText('确认导出', document.querySelector('.ln-confirm-dialog')!))
    const markdown = await readBlob(blobs[0])
    expect(markdown).toContain('第 1 步 **第一步**：未确认')
    expect(markdown).toContain('第 2 步 **第二步**：通过（手动确认）')
    expect(markdown).not.toContain('第 1 步 **第一步**：通过')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('lets a failed re-practice step re-enter the existing revision flow', async () => {
    const { stepTwo } = await adoptRevisionOnTwoSteps()
    const stepTwoStepId = `step:card:${stepTwo.id}`
    const repractice = (): HTMLElement => teachingDialog().querySelector<HTMLElement>('[data-testid="canvas-teach-repractice"]')!
    const stepDetails = (): string[] => Array.from(teachingDialog().querySelectorAll<HTMLTextAreaElement>('[data-teach-step] textarea')).map(element => element.value)
    await click(buttonByLabel('复练修改步骤', teachingDialog()))
    await click(buttonByLabel('复练第 2 步标记失败', teachingDialog()))
    await typeInto(teachingDialog().querySelector<HTMLTextAreaElement>('textarea[aria-label="复练第 2 步失败说明"]')!, '还是没反应')
    expect(repractice().querySelector('[data-repractice-step]')?.getAttribute('data-repractice-status')).toBe('failed')
    expect(teachingDialog().textContent).toContain('已确认 1 / 2 步')

    const revision = teachingDialog().querySelector<HTMLElement>('[data-testid="canvas-teach-revision"]')!
    const failedStepButton = revision.querySelector('[data-teach-revision-step]')
    expect(failedStepButton?.getAttribute('data-teach-revision-step')).toBe(stepTwoStepId)
    await click(failedStepButton)
    await click(buttonByLabel('预览试跑修订建议', teachingDialog()))
    expect(revision.querySelector('[data-testid="canvas-teach-revision-preview"]')).not.toBeNull()
    await click(buttonByLabel('采纳修订建议', teachingDialog()))

    // The second adoption invalidates the trial and replaces the target, requiring explicit re-entry.
    expect(teachingDialog().textContent).toContain('已确认 0 / 2 步')
    expect(teachingDialog().querySelector('[data-repractice-step]')).toBeNull()
    const targets = Array.from(teachingDialog().querySelectorAll<HTMLElement>('[data-repractice-target-step]'))
    expect(targets.map(element => element.getAttribute('data-repractice-target-step'))).toEqual([stepTwoStepId])
    expect(targets[0].getAttribute('data-repractice-target-status')).toBe('pending')
    expect(stepDetails()[1]).toContain('还是没反应')
  })

  it('invalidates the re-practice target when the draft is edited', async () => {
    await adoptRevisionOnTwoSteps()
    expect(teachingDialog().querySelector('[data-testid="canvas-teach-repractice"]')).not.toBeNull()
    await typeInto(teachingDialog().querySelector<HTMLInputElement>('input[aria-label="技能名称"]')!, '改稿')
    expect(teachingDialog().querySelector('[data-testid="canvas-teach-repractice"]')).toBeNull()
  })

  it('invalidates the re-practice target on undo and does not resurrect it on redo', async () => {
    await adoptRevisionOnTwoSteps()
    const stepDetails = (): string[] => Array.from(teachingDialog().querySelectorAll<HTMLTextAreaElement>('[data-teach-step] textarea')).map(element => element.value)
    expect(teachingDialog().querySelector('[data-testid="canvas-teach-repractice"]')).not.toBeNull()
    await click(buttonByLabel('撤销编辑', teachingDialog()))
    expect(teachingDialog().querySelector('[data-testid="canvas-teach-repractice"]')).toBeNull()
    expect(stepDetails()[1]).toBe('第二步说明')
    await click(buttonByLabel('重做编辑', teachingDialog()))
    expect(stepDetails()[1]).toContain('按钮没反应')
    expect(teachingDialog().querySelector('[data-testid="canvas-teach-repractice"]')).toBeNull()
  })

  it('invalidates the re-practice target when the board switches', async () => {
    await adoptRevisionOnTwoSteps()
    expect(teachingDialog().querySelector('[data-testid="canvas-teach-repractice"]')).not.toBeNull()
    const other = createBoard('新画板')
    const otherNote = createNoteCard({ x: 0, y: 0, title: '新画板步骤', text: '新的内容' })
    other.cards.push(otherNote)
    await rerenderTeaching(other)
    expect(teachingDialog().querySelector('[data-testid="canvas-teach-repractice"]')).toBeNull()
    expect(teachingDialog().querySelector(`[data-teach-candidate="card:${otherNote.id}"]`)).not.toBeNull()
  })

  it('invalidates the re-practice target when closed', async () => {
    const onClose = vi.fn()
    await adoptRevisionOnTwoSteps(onClose)
    expect(teachingDialog().querySelector('[data-testid="canvas-teach-repractice"]')).not.toBeNull()
    await click(buttonByText('关闭', teachingDialog()))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(teachingDialog().querySelector('[data-testid="canvas-teach-repractice"]')).toBeNull()
  })

  it('opens from the canvas dock and isolates the draft when switching boards', async () => {
    const client = { calls: [] as unknown[], request: async () => { throw new Error('unused') } }
    const environment = { client } as unknown as Pick<BusinessEnvironment, 'client'>
    await act(async () => {
      root.render(createElement(InfiniteCanvasWorkspace, { environment, theme: 'day' }))
    })
    await flush()
    expect(document.querySelector('[data-testid="canvas-teaching"]')).toBeNull()
    expect(voice.props).toBeNull()

    await click(buttonByLabel('技能教学', host))
    await settleLazy()
    expect(document.querySelector('[data-testid="canvas-teaching"]')).not.toBeNull()
    expect(voice.props).not.toBeNull()
    const firstCandidate = document.querySelector<HTMLButtonElement>('[data-teach-candidate]')
    expect(firstCandidate).not.toBeNull()
    await click(firstCandidate)
    expect(document.querySelectorAll('[data-teach-step]')).toHaveLength(1)

    // A connection change must not expose a draft to a different signed-in session.
    const other = { client: { request: vi.fn() } } as unknown as Pick<BusinessEnvironment, 'client'>
    await act(async () => { root.render(createElement(InfiniteCanvasWorkspace, { environment: other, theme: 'day' })) })
    expect(document.querySelector('[data-testid="canvas-teaching"]')).toBeNull()
    await act(async () => { root.render(createElement(InfiniteCanvasWorkspace, { environment, theme: 'day' })) })
    expect(document.querySelector('[data-testid="canvas-teaching"]')).toBeNull()
    await click(buttonByLabel('技能教学', host))
    await settleLazy()
    expect(document.querySelectorAll('[data-teach-step]')).toHaveLength(0)
    await click(teachingDialog().querySelector('[data-teach-candidate]'))
    expect(document.querySelectorAll('[data-teach-step]')).toHaveLength(1)

    // Creating another board through the existing canvas control closes the draft.
    await click(buttonByLabel('新建画板', host))
    expect(document.querySelector('[data-testid="canvas-teaching"]')).toBeNull()
    expect(voice.props).toBeNull()

    await click(buttonByLabel('技能教学', host))
    await settleLazy()
    expect(document.querySelector('[data-testid="canvas-teaching"]')).not.toBeNull()
    expect(document.querySelectorAll('[data-teach-step]')).toHaveLength(0)
    expect(teachingDialog().textContent).toContain('当前画布没有可用的便签、分组或箭头')
  })
})
