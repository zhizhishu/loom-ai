// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PiModelProviderSettings } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { InfiniteCanvasWorkspace } from './InfiniteCanvasWorkspace'
import { canvasImageData, generateCanvasImage } from './canvas-image-gen'
import {
  CANVAS_AI_STORAGE_KEY,
  CANVAS_DOT_GAP,
  CANVAS_MAX_ARROWS,
  CANVAS_MAX_CARDS,
  CANVAS_STORAGE_KEY,
  arrowGeometry,
  arrowHeadPoints,
  arrowPathData,
  boardContentBounds,
  cardsInsideGroup,
  clampZoom,
  computeAlignment,
  createBoard,
  createGroupCard,
  createImageCard,
  createNoteCard,
  createStarterDocument,
  defaultViewport,
  hitCard,
  isSafeImageDataUrl,
  mergeImportedDocument,
  parseCanvasDocument,
  sameEndpointOrigin,
  sanitizeCanvasDocument,
  screenToWorld,
  serializeCanvasDocument,
  zoomViewportAt,
  type CanvasArrow,
  type CanvasBoard,
  type CanvasDocument,
  type CanvasImageCard
} from './infinite-canvas-model'

vi.mock('./canvas-image-gen', () => ({
  generateCanvasImage: vi.fn(),
  canvasImageData: vi.fn()
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// A real 1×1 PNG (signature, IHDR, IDAT and IEND); the board validator checks the
// data URL shape, so a fabricated base64 blob would not exercise the same path.
const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function boardWithNote(): CanvasBoard {
  const note = createNoteCard({ x: 0, y: 0, title: '便签', text: '正文' })
  return { ...createBoard('画板 1'), cards: [note], viewport: { x: 1, y: 2, zoom: 1.5 } }
}

function documentWith(over: Partial<CanvasDocument> = {}): CanvasDocument {
  const board = boardWithNote()
  return { version: 1, boards: [board], activeBoardId: board.id, viewport: defaultViewport(), ...over }
}

type FakeClient = { calls: Array<{ method: string; params: unknown }>; request: <T>(method: string, params?: unknown) => Promise<T> }

function fakeClient(reply: (method: string) => unknown = () => { throw new Error('provider unavailable') }): FakeClient {
  const calls: FakeClient['calls'] = []
  const request = async <T,>(method: string, params?: unknown): Promise<T> => {
    calls.push({ method, params })
    return reply(method) as T
  }
  return { calls, request }
}

function environment(client: FakeClient): Pick<BusinessEnvironment, 'client'> {
  return { client: client as unknown as BusinessEnvironment['client'] }
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  localStorage.clear()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function mount(client: FakeClient = fakeClient()): Promise<FakeClient> {
  await act(async () => {
    root.render(createElement(InfiniteCanvasWorkspace, { environment: environment(client), theme: 'day' }))
  })
  await flush()
  return client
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

async function chooseMenu(trigger: HTMLButtonElement, prefix: string): Promise<void> {
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
  await flush()
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"],[role="menuitemradio"]'))
    .find(element => element.textContent?.trim().startsWith(prefix))
  if (!item) throw new Error(`missing menu item ${prefix}`)
  await click(item)
}

async function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set
  await act(async () => {
    setter?.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

describe('infinite canvas model', () => {
  it('aligns to element edges first and falls back to the 24px dot lattice', () => {
    const moving = { x: 100, y: 100, width: 100, height: 100 }
    const other = { x: 250, y: 95, width: 100, height: 100 }
    const aligned = computeAlignment(moving, [other], 10, CANVAS_DOT_GAP)
    // The y edge snaps to the neighbour; the free x axis lands on the lattice.
    expect(aligned.dy).toBe(-5)
    expect(aligned.guides.some(guide => guide.axis === 'y')).toBe(true)
    expect(aligned.dx).toBe(-4)

    const latticeOnly = computeAlignment({ x: 125, y: 0, width: 20, height: 20 }, [], 10, CANVAS_DOT_GAP)
    expect(latticeOnly.dx).toBe(-5)
    expect(latticeOnly.guides).toEqual([])

    // A NaN tolerance must never snap a card to the first candidate it sees.
    expect(computeAlignment(moving, [other], Number.NaN, CANVAS_DOT_GAP)).toEqual({ dx: 0, dy: 0, guides: [] })
  })

  it('zooms around the cursor and clamps the viewport to 15%–300%', () => {
    const view = { x: 10, y: 20, zoom: 1 }
    const cursor = { x: 100, y: 100 }
    const zoomed = zoomViewportAt(view, cursor, 2)
    const worldBefore = screenToWorld(view, cursor)
    const worldAfter = screenToWorld(zoomed, cursor)
    expect(worldAfter.x).toBeCloseTo(worldBefore.x)
    expect(worldAfter.y).toBeCloseTo(worldBefore.y)
    expect(clampZoom(0.01)).toBe(0.15)
    expect(clampZoom(9)).toBe(3)
    expect(zoomViewportAt(view, cursor, 0.01).zoom).toBe(0.15)
  })

  it('keeps the first-run welcome note visible on a 390px phone', () => {
    const starter = createStarterDocument({ boardName: '画板 1', welcomeTitle: '欢迎来到无限画布', welcomeText: '正文' })
    const note = starter.boards[0].cards[0]
    expect(note.kind).toBe('note')
    // The shell leaves 26 px either side, so the canvas stage itself is 338 px wide.
    expect(starter.viewport.x + note.x + note.width).toBeLessThanOrEqual(338)
    expect(starter.viewport.y + note.y + note.height).toBeLessThanOrEqual(700)
    expect(starter.boards[0].viewport).toEqual(starter.viewport)
  })

  it('round-trips a document with per-board viewports and never writes credentials', () => {
    const source = documentWith()
    const parsed = parseCanvasDocument(serializeCanvasDocument(source))
    expect(parsed.boards[0].viewport).toEqual({ x: 1, y: 2, zoom: 1.5 })

    const tampered = JSON.parse(serializeCanvasDocument(source)) as Record<string, unknown> & { boards: Array<Record<string, unknown> & { cards: Array<Record<string, unknown>> }> }
    tampered.apiKey = 'sk-secret'
    tampered.boards[0].apiKey = 'sk-secret'
    tampered.boards[0].cards[0].apiKey = 'sk-secret'
    const clean = serializeCanvasDocument(parseCanvasDocument(JSON.stringify(tampered)))
    expect(clean).not.toContain('sk-secret')
    expect(clean).not.toContain('apiKey')
  })

  it('rejects unsafe or impossible card data instead of rendering it', () => {
    const valid = serializeCanvasDocument(documentWith())
    const infinite = valid.replace('"x":0', '"x":1e999')
    expect(() => parseCanvasDocument(infinite)).toThrow('坐标不可用')
    expect(() => parseCanvasDocument('not json')).toThrow('有效的 JSON')

    const gifCard = createImageCard({ x: 0, y: 0, image: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' })
    const gifBoard: CanvasBoard = { ...createBoard('图片'), cards: [gifCard] }
    const gifDocument = serializeCanvasDocument({ boards: [gifBoard], activeBoardId: gifBoard.id, viewport: defaultViewport() })
    expect(() => parseCanvasDocument(gifDocument)).toThrow('安全的本地图片')

    const tooMany = documentWith()
    tooMany.boards[0].cards = Array.from({ length: CANVAS_MAX_CARDS + 1 }, (_, index) => createNoteCard({ x: index, y: 0 }))
    expect(() => sanitizeCanvasDocument(tooMany)).toThrow('卡片数量超出上限')
  })

  it('remaps ids when importing boards so arrows stay inside the imported board', () => {
    const first = createNoteCard({ x: 0, y: 0 })
    const second = createNoteCard({ x: 300, y: 0 })
    const arrow: CanvasArrow = { id: 'arrow_import', from: { cardId: first.id, side: 'right' }, to: { cardId: second.id, side: 'left' }, label: '关系' }
    const importedBoard: CanvasBoard = { ...createBoard('导入板'), cards: [first, second], arrows: [arrow] }
    const imported: CanvasDocument = { version: 1, boards: [importedBoard], activeBoardId: importedBoard.id, viewport: defaultViewport() }
    const current = { boards: [boardWithNote()], activeBoardId: 'board_a' }
    const merged = mergeImportedDocument(current, imported)
    expect(merged.added).toBe(1)
    const added = merged.boards[merged.boards.length - 1]
    expect(added.id).not.toBe(importedBoard.id)
    expect(added.cards.map(card => card.id)).not.toEqual([first.id, second.id])
    const from = added.cards.find(card => card.id === added.arrows[0].from.cardId)
    const to = added.cards.find(card => card.id === added.arrows[0].to.cardId)
    expect(from).toBeDefined()
    expect(to).toBeDefined()
  })

  it('treats foreground cards as arrow targets before an overlapping group frame', () => {
    const note = createNoteCard({ x: 120, y: 120, width: 200, height: 120 })
    const group = createGroupCard({ x: 80, y: 80, width: 420, height: 320 })
    // The group is later in paint order; a point inside both must still pick the note.
    expect(hitCard([note, group], { x: 150, y: 150 })?.id).toBe(note.id)
    expect(hitCard([note, group], { x: 90, y: 90 })?.id).toBe(group.id)
    expect(cardsInsideGroup(group, [note, group]).map(card => card.id)).toContain(note.id)
  })

  it('draws directional cubic arrows and bounds the curve for export', () => {
    const left = createNoteCard({ x: 0, y: 0, width: 100, height: 100 })
    const right = createNoteCard({ x: 300, y: 0, width: 100, height: 100 })
    const geometry = arrowGeometry(left, 'right', right, 'left')
    expect(geometry.start).toEqual({ x: 100, y: 50 })
    expect(geometry.end).toEqual({ x: 300, y: 50 })
    expect(geometry.c1.x).toBeGreaterThan(100)
    expect(geometry.c2.x).toBeLessThan(300)
    expect(arrowPathData(geometry)).toContain(' C ')
    const [tip] = arrowHeadPoints(geometry)
    expect(tip).toEqual(geometry.end)

    const board: CanvasBoard = {
      ...createBoard('箭头'),
      cards: [left, right],
      arrows: [{ id: 'arrow_1', from: { cardId: left.id, side: 'right' }, to: { cardId: right.id, side: 'left' }, label: '一条短标签' }]
    }
    const bounds = boardContentBounds(board)
    expect(bounds).not.toBeNull()
    expect(bounds!.width).toBeGreaterThanOrEqual(400)
    expect(bounds!.height).toBeGreaterThan(0)
  })

  it('treats credentials as endpoint-scoped and enforces arrow capacity', () => {
    expect(sameEndpointOrigin('https://a.example/v1', 'https://a.example/v2')).toBe(true)
    expect(sameEndpointOrigin('https://a.example/v1', 'https://b.example/v1')).toBe(false)
    const board = boardWithNote()
    board.arrows = Array.from({ length: CANVAS_MAX_ARROWS + 1 }, (_, index) => ({
      id: `arrow_${index}`,
      from: { cardId: board.cards[0].id, side: 'right' as const },
      to: { cardId: board.cards[0].id, side: 'left' as const },
      label: ''
    }))
    expect(() => sanitizeCanvasDocument({ boards: [board], activeBoardId: board.id, viewport: defaultViewport() })).toThrow('箭头数量超出上限')
  })
})

describe('infinite canvas surface', () => {
  it('returns to threads through both the callback and window event', async () => {
    const onBackToThreads = vi.fn(), listener = vi.fn()
    window.addEventListener('loom:open-threads', listener)
    try {
      await act(async () => { root.render(createElement(InfiniteCanvasWorkspace, { environment: environment(fakeClient()), theme: 'day', onBackToThreads })) })
      await click(buttonByLabel('返回对话', host))
      expect(onBackToThreads).toHaveBeenCalledTimes(1)
      expect(listener).toHaveBeenCalledTimes(1)
    } finally { window.removeEventListener('loom:open-threads', listener) }
  })
  it('opens with a welcome note and the floating dock', async () => {
    await mount()
    expect(host.querySelectorAll('.ln-canvas-card.is-note')).toHaveLength(1)
    const title = host.querySelector<HTMLInputElement>('.ln-canvas-card-title')
    expect(title?.value).toBe('欢迎来到无限画布')
    expect(host.querySelector('.ln-canvas-dock')).not.toBeNull()
    expect(buttonByLabel('新建便签', host)).toBeDefined()
  })

  it('adds and edits a note without snapping on a plain click', async () => {
    await mount()
    await click(buttonByLabel('新建便签', host))
    const notes = host.querySelectorAll('.ln-canvas-card.is-note')
    expect(notes).toHaveLength(2)
    const titles = host.querySelectorAll<HTMLInputElement>('.ln-canvas-card-title')
    await typeInto(titles[1], '新的想法')
    expect(titles[1].value).toBe('新的想法')
  })

  it('moves a focused card without stealing text arrows and applies a link and size together', async () => {
    await mount()
    await click(buttonByLabel('新建便签', host))
    const [first, second] = host.querySelectorAll<HTMLElement>('.ln-canvas-card')
    const key = async (element: HTMLElement, value: string) => {
      const event = new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })
      await act(async () => { element.focus(); element.dispatchEvent(event) })
      return event.defaultPrevented
    }
    const before = first.style.transform
    expect(await key(first, 'Delete')).toBe(false)
    expect(second.isConnected).toBe(true)
    expect(await key(first.querySelector('input')!, 'ArrowLeft')).toBe(false)
    expect(first.style.transform).toBe(before)
    expect(await key(first, 'ArrowLeft')).toBe(true)
    expect(first.classList.contains('is-selected')).toBe(true)
    expect(first.style.transform).not.toBe(before)
    expect(await key(first, 'Enter')).toBe(true)
    const form = document.querySelector<HTMLFormElement>('.ln-canvas-form')!
    await typeInto(form.querySelector<HTMLInputElement>('input[name=width]')!, '345')
    expect(form.querySelector('select')).toBeNull()
    await chooseMenu(buttonByLabel('添加连线到', form), '2 ·')
    await click(form.querySelector('button[type=submit]'))
    expect(first.style.width).toBe('345px')
    expect(host.querySelectorAll('.ln-canvas-arrow')).toHaveLength(1)
    await click(buttonByLabel('调整卡片', first))
    const cancel = document.querySelector<HTMLFormElement>('.ln-canvas-form')!
    await typeInto(cancel.querySelector<HTMLInputElement>('input[name=width]')!, '640')
    await click(buttonByText('取消', cancel))
    expect(first.style.width).toBe('345px')
    expect(host.querySelectorAll('.ln-canvas-arrow')).toHaveLength(1)
  })

  it('creates, renames and deletes boards through the centered confirm dialog', async () => {
    await mount()
    await click(buttonByLabel('新建画板', host))
    expect(host.querySelectorAll('.ln-canvas-board-tab')).toHaveLength(2)

    await chooseMenu(buttonByLabel('画板操作', host), '重命名画板')
    const nameField = document.querySelector<HTMLInputElement>('.ln-canvas-form input[aria-label="画板名称"]')
    expect(nameField).not.toBeNull()
    await typeInto(nameField!, '灵感板')
    await act(async () => {
      document.querySelector('.ln-canvas-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()
    expect(Array.from(host.querySelectorAll('.ln-canvas-board-tab')).some(tab => tab.textContent === '灵感板')).toBe(true)

    await chooseMenu(buttonByLabel('画板操作', host), '删除画板')
    const confirm = document.querySelector('.ln-confirm-dialog')
    expect(confirm).not.toBeNull()
    await click(buttonByText('删除画板', confirm!))
    expect(host.querySelectorAll('.ln-canvas-board-tab')).toHaveLength(1)
  })

  it('prefills the provider base URL once, generates an image and calls the adapter contract', async () => {
    vi.mocked(generateCanvasImage).mockResolvedValue(PNG_1X1)
    const client = fakeClient(method => {
      if (method === 'pi.modelProvider.get') return { baseUrl: 'https://gateway.example/v1' } as unknown as PiModelProviderSettings
      throw new Error(method)
    })
    await mount(client)
    await click(buttonByLabel('AI 生图', host))
    await flush()

    const baseUrl = document.querySelector<HTMLInputElement>('.ln-canvas-ai input[aria-label="服务地址"]')
    expect(baseUrl?.value).toBe('https://gateway.example/v1')
    expect(buttonByLabel('尺寸').textContent).toContain('1024x1024')
    expect(document.querySelector('.ln-canvas-ai select')).toBeNull()
    const key = document.querySelector<HTMLInputElement>('.ln-canvas-ai input[aria-label="API Key"]')
    await typeInto(key!, 'sk-test-key')
    const prompt = document.querySelector<HTMLTextAreaElement>('.ln-canvas-ai textarea[aria-label="画面描述"]')
    await typeInto(prompt!, '一只在画布上散步的猫')
    await click(document.querySelector('.ln-canvas-ai button[type="submit"]'))
    await flush()

    expect(generateCanvasImage).toHaveBeenCalledTimes(1)
    const options = vi.mocked(generateCanvasImage).mock.calls[0][0]
    expect(options).toMatchObject({
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'sk-test-key',
      model: 'gpt-image-1',
      size: '1024x1024',
      prompt: '一只在画布上散步的猫'
    })
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(host.querySelectorAll('.ln-canvas-card.is-image')).toHaveLength(1)
    expect(host.querySelector<HTMLImageElement>('.ln-canvas-image')?.src).toBe(PNG_1X1)
  })

  it('reads one provider snapshot per client even when the dialog is reopened', async () => {
    const client = fakeClient(method => {
      if (method === 'pi.modelProvider.get') return { baseUrl: 'https://gateway.example/v1' } as unknown as PiModelProviderSettings
      throw new Error(method)
    })
    await mount(client)
    await click(buttonByLabel('AI 生图', host))
    await flush()
    await click(document.querySelector('.ln-canvas-ai-dialog button[aria-label="关闭窗口"]') ?? document.querySelector('[data-testid="surface-dialog-close"]'))
    await click(buttonByLabel('AI 生图', host))
    await flush()
    expect(client.calls.filter(call => call.method === 'pi.modelProvider.get')).toHaveLength(1)
  })

  it('clears a Key immediately and keeps it cleared after an endpoint edit and provider reply', async () => {
    let resolveProvider: (value: PiModelProviderSettings) => void = () => undefined
    const client = fakeClient(() => new Promise(resolve => { resolveProvider = resolve as (value: PiModelProviderSettings) => void }))
    await mount(client)
    await click(buttonByLabel('AI 生图', host))
    const key = document.querySelector<HTMLInputElement>('.ln-canvas-ai input[aria-label="API Key"]')!
    await typeInto(key, 'sk-private')
    expect(key.value).toBe('sk-private')
    await click(document.querySelector('.ln-canvas-ai button[aria-label="清空 Key"]'))
    expect(document.querySelector<HTMLInputElement>('.ln-canvas-ai input[aria-label="API Key"]')!.value).toBe('')

    resolveProvider({ baseUrl: 'https://gateway.example/v1' } as unknown as PiModelProviderSettings)
    await flush()
    await typeInto(document.querySelector<HTMLInputElement>('.ln-canvas-ai input[aria-label="API Key"]')!, 'sk-another-service')
    const baseUrl = document.querySelector<HTMLInputElement>('.ln-canvas-ai input[aria-label="服务地址"]')!
    await typeInto(baseUrl, 'https://other.example/v1')
    // Moving the endpoint to another origin drops the old Key instead of posting it there.
    expect(document.querySelector<HTMLInputElement>('.ln-canvas-ai input[aria-label="API Key"]')!.value).toBe('')

    await click(document.querySelector('[data-testid="surface-dialog-close"]'))
    const saved = JSON.parse(localStorage.getItem(CANVAS_AI_STORAGE_KEY) ?? '{}') as { apiKey?: string; baseUrl?: string }
    expect(saved.apiKey).toBe('')
    expect(saved.baseUrl).toBe('https://other.example/v1')
  })

  it('imports an uploaded image through canvasImageData and reports unreadable ones', async () => {
    vi.mocked(canvasImageData).mockResolvedValue(PNG_1X1)
    await mount()
    const input = host.querySelectorAll<HTMLInputElement>('input[type="file"]')[0]
    const file = new File([new Uint8Array([1, 2, 3])], 'dot.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { configurable: true, value: [file] })
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
    await flush()
    expect(canvasImageData).toHaveBeenCalledWith(file)
    expect(host.querySelectorAll('.ln-canvas-card.is-image')).toHaveLength(1)

    vi.mocked(canvasImageData).mockRejectedValue(new Error('这张图片的格式不支持。'))
    const second = new File([new Uint8Array([4])], 'bad.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { configurable: true, value: [second] })
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
    await flush()
    expect(host.textContent).toContain('这张图片的格式不支持。')
  })

  it('surfaces a localStorage quota failure instead of pretending the board saved', async () => {
    const brokenStorage: Storage = {
      length: 0,
      clear: () => {},
      getItem: () => null,
      key: () => null,
      removeItem: () => {},
      setItem: () => {
        throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' })
      }
    }
    vi.stubGlobal('localStorage', brokenStorage)
    try {
      await mount()
      await click(buttonByLabel('新建便签', host))
      await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 450)) })
      expect(host.textContent).toContain('本机存储空间不足')
      expect(host.textContent).toContain('导出 JSON 备份')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('persists boards and their viewports under the canvas storage key', async () => {
    await mount()
    await click(buttonByLabel('新建便签', host))
    await click(buttonByLabel('新建画板', host))
    await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 400)) })
    const raw = localStorage.getItem(CANVAS_STORAGE_KEY)
    expect(raw).toBeTruthy()
    const stored = parseCanvasDocument(raw!)
    expect(stored.boards).toHaveLength(2)
    expect(stored.boards.every(board => Number.isFinite(board.viewport.zoom))).toBe(true)
  })
})

describe('canvas image adapter contract', () => {
  type Adapter = typeof import('./canvas-image-gen')

  const pngBlob = (): Blob => {
    const binary = atob(PNG_1X1.split(',')[1])
    return new Blob([Uint8Array.from(binary, character => character.charCodeAt(0))], { type: 'image/png' })
  }

  const jsonResponse = (payload: unknown): Response => {
    const text = JSON.stringify(payload)
    const bytes = new TextEncoder().encode(text)
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        }
      }),
      json: async () => payload,
      text: async () => text,
      arrayBuffer: async () => bytes.slice().buffer
    } as unknown as Response
  }

  const loadAdapter = async (): Promise<Adapter> => vi.importActual<Adapter>('./canvas-image-gen')

  const baseOptions = {
    baseUrl: 'https://gateway.example/v1',
    apiKey: 'sk-test-key',
    model: 'gpt-image-1',
    size: '1024x1024',
    prompt: '一只在画布上散步的猫',
    signal: new AbortController().signal
  }

  it('validates a real PNG upload and rejects a non-image blob without leaking the bytes elsewhere', async () => {
    const adapter = await loadAdapter()
    const dataUrl = await adapter.canvasImageData(pngBlob())
    expect(dataUrl).toMatch(/^data:image\/(png|jpeg|webp);base64,/)
    expect(isSafeImageDataUrl(dataUrl)).toBe(true)
    await expect(adapter.canvasImageData(new Blob(['not an image'], { type: 'text/plain' }))).rejects.toThrow()
  })

  it('posts the generation contract over fetch and returns only a safe data URL', async () => {
    const adapter = await loadAdapter()
    const fetchMock = vi.fn(async () => jsonResponse({ data: [{ b64_json: PNG_1X1.split(',')[1] }] }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await adapter.generateCanvasImage(baseOptions)
    expect(isSafeImageDataUrl(result)).toBe(true)
    // The Key stays in the request boundary; it never rides along with the image.
    expect(result).not.toContain('sk-test-key')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(String(url)).toContain('https://gateway.example/v1')
    const headers = new Headers(init.headers)
    const authorization = headers.get('authorization') ?? headers.get('x-api-key') ?? headers.get('api-key')
    expect(authorization).toContain('sk-test-key')
    expect(init.signal).toBeDefined()
    const body = init.body
    if (typeof body === 'string') {
      const parsed = JSON.parse(body) as { prompt?: string; model?: string; size?: string }
      expect(parsed.prompt).toBe(baseOptions.prompt)
      expect(parsed.model).toBe(baseOptions.model)
    } else if (body instanceof FormData) {
      expect(String(body.get('prompt'))).toBe(baseOptions.prompt)
    } else {
      throw new Error('generation request carried no inspectable body')
    }
  })

  it('sends an optional reference image as multipart form data', async () => {
    const adapter = await loadAdapter()
    const fetchMock = vi.fn(async () => jsonResponse({ data: [{ b64_json: PNG_1X1.split(',')[1] }] }))
    vi.stubGlobal('fetch', fetchMock)

    await adapter.generateCanvasImage({ ...baseOptions, reference: PNG_1X1 })
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.body).toBeInstanceOf(FormData)
    const form = init.body as FormData
    const entries = Array.from(form.entries())
    const filePart = entries.find(([, value]) => typeof value !== 'string' && (value as Blob).size >= 24)
    expect(filePart).toBeDefined()
    expect(entries.some(([name, value]) => name === 'prompt' || String(value) === baseOptions.prompt || name === 'model')).toBe(true)
  })

  it('rejects with an abort error when the caller cancels', async () => {
    const adapter = await loadAdapter()
    const abortError = (): Error => Object.assign(new Error('aborted'), { name: 'AbortError' })
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      if (init?.signal?.aborted) { reject(abortError()); return }
      init?.signal?.addEventListener('abort', () => reject(abortError()))
    })))
    const controller = new AbortController()
    const pending = adapter.generateCanvasImage({ ...baseOptions, signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toBeDefined()
  })
})
