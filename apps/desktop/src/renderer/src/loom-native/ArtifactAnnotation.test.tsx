// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ARTIFACT_ANNOTATION_DRAG_THRESHOLD,
  ArtifactAnnotation,
  annotationPointFromClient,
  annotationRegionFromPoints,
  centeredAnnotationRegion,
  moveAnnotationDraft,
  resizeAnnotationDraft,
  type ArtifactAnnotationDraft
} from './ArtifactAnnotation'
import { ArtifactQuoteChip, ArtifactQuoteLine } from './ArtifactQuote'
import { artifactAnnotationQuote, type ArtifactQuote } from './artifact-quote'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const box = (left = 0, top = 0, width = 200, height = 100): DOMRect => ({
  left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({})
}) as DOMRect

let root: Root | null = null
let host: HTMLDivElement | null = null

afterEach(async () => {
  if (root) await act(async () => { root!.unmount() })
  host?.remove()
  root = null
  host = null
  vi.restoreAllMocks()
})

const pointer = (type: string, init: {
  pointerId?: number
  clientX?: number
  clientY?: number
  pointerType?: string
  button?: number
} = {}): PointerEvent => new PointerEvent(type, {
  bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0, ...init
})

const fire = async (target: EventTarget, event: Event): Promise<void> => {
  await act(async () => { target.dispatchEvent(event) })
}

const key = async (target: EventTarget, name: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init })
  await fire(target, event)
  return event
}

const click = async (element: HTMLElement): Promise<void> => {
  await act(async () => { element.click() })
}

async function typeComment(value: string): Promise<void> {
  const area = host!.querySelector<HTMLTextAreaElement>('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, value)
    area.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const setImageReady = (image: HTMLImageElement, ready = true, rect: DOMRect = box()): void => {
  Object.defineProperty(image, 'complete', { configurable: true, get: () => ready })
  Object.defineProperty(image, 'naturalWidth', { configurable: true, get: () => ready ? 200 : 0 })
  Object.defineProperty(image, 'naturalHeight', { configurable: true, get: () => ready ? 100 : 0 })
  image.getBoundingClientRect = () => rect
}
const setRect = (overlay: HTMLElement, rect: DOMRect): void => {
  overlay.getBoundingClientRect = () => rect
  const image = host!.querySelector<HTMLImageElement>('img.ln-artifact-image')
  if (image) image.getBoundingClientRect = () => rect
}
const setPreviewGeometry = async (overlay: HTMLElement, image: HTMLImageElement, rect: DOMRect): Promise<void> => {
  setRect(overlay, rect)
  await fire(image, new Event('load'))
}

async function mount(overrides: Partial<Parameters<typeof ArtifactAnnotation>[0]> = {}) {
  const onQuote = vi.fn<(quote: ArtifactQuote) => void>()
  const onCancel = vi.fn()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const props = {
    artifactId: overrides.artifactId ?? 'art-1',
    version: overrides.version ?? 2,
    sha256: overrides.sha256 ?? 'a'.repeat(64),
    file: overrides.file ?? 'out/chart.png',
    onQuote: overrides.onQuote ?? onQuote,
    onCancel: overrides.onCancel ?? onCancel
  }
  await act(async () => {
    root!.render(createElement('div', { className: 'ln-artifact-ann-surface' },
      createElement('img', { className: 'ln-artifact-image' }),
      createElement(ArtifactAnnotation, props)))
  })
  const overlay = host.querySelector<HTMLDivElement>('[data-testid="artifact-annotation-overlay"]')!
  const image = host.querySelector<HTMLImageElement>('img.ln-artifact-image')!
  overlay.setPointerCapture = vi.fn()
  setImageReady(image, true, box())
  setRect(overlay, box())
  await act(async () => { image.dispatchEvent(new Event('load')) })
  return { onQuote, onCancel, overlay, image, props }
}

const editor = (): HTMLElement | null => host!.querySelector('[data-testid="artifact-annotation-editor"]')
const confirm = (): HTMLButtonElement => host!.querySelector<HTMLButtonElement>('[data-testid="artifact-annotation-confirm"]')!
const cancel = (): HTMLButtonElement => host!.querySelector<HTMLButtonElement>('[data-testid="artifact-annotation-cancel"]')!
const pin = (): Element | null => host!.querySelector('[data-testid="artifact-ann-pin"]')
const expectPinAt = (x: number, y: number): void => {
  const match = /^translate\(\s*([^\s)]+)\s+([^\s)]+)\s*\)$/u.exec(pin()?.getAttribute('transform') ?? '')
  expect(match).not.toBeNull()
  expect(Number(match![1])).toBeCloseTo(x, 10)
  expect(Number(match![2])).toBeCloseTo(y, 10)
}
const region = (): Element | null => host!.querySelector('[data-testid="artifact-ann-region"]')
const hint = (): Element | null => host!.querySelector('[data-testid="artifact-annotation-hint"]')

describe('annotation geometry helpers clamp and stay in bounds', () => {
  it('maps client coordinates to normalized points and clamps out-of-bounds input', () => {
    expect(annotationPointFromClient(box(10, 20, 200, 100), 110, 70)).toEqual({ x: 50, y: 50 })
    expect(annotationPointFromClient(box(10, 20, 200, 100), -100, 500)).toEqual({ x: 0, y: 100 })
    expect(annotationPointFromClient(box(0, 0, 0, 0), 0, 0)).toEqual({ x: 0, y: 0 })
    for (const [width, height] of [[320, 568], [390, 844], [844, 390]]) {
      expect(annotationPointFromClient(box(0, 0, width, height), width / 2, height / 2)).toEqual({ x: 50, y: 50 })
      expect(annotationPointFromClient(box(0, 0, width, height), width * 2, height * 2)).toEqual({ x: 100, y: 100 })
    }
  })

  it('turns two points into a normalized region and rejects a tiny drag', () => {
    expect(annotationRegionFromPoints({ x: 10, y: 10 }, { x: 40, y: 50 })).toEqual({ x: 10, y: 10, width: 30, height: 40 })
    expect(annotationRegionFromPoints({ x: 40, y: 50 }, { x: 10, y: 10 })).toEqual({ x: 10, y: 10, width: 30, height: 40 })
    expect(annotationRegionFromPoints({ x: 10, y: 10 }, { x: 10.2, y: 10.2 })).toBeNull()
    expect(centeredAnnotationRegion({ x: 95, y: 5 })).toEqual({ x: 80, y: 0, width: 20, height: 20 })
  })

  it('moves and resizes drafts without crossing 0-100 or shrinking below the minimum', () => {
    const pinDraft: ArtifactAnnotationDraft = { anchor: { x: 95, y: 5 }, comment: '' }
    expect(moveAnnotationDraft(pinDraft, 10, -10).anchor).toEqual({ x: 100, y: 0 })
    const regionDraft: ArtifactAnnotationDraft = {
      anchor: { x: 90, y: 90 }, region: { x: 80, y: 80, width: 20, height: 20 }, comment: ''
    }
    expect(moveAnnotationDraft(regionDraft, 30, 30)).toMatchObject({
      anchor: { x: 90, y: 90 }, region: { x: 80, y: 80, width: 20, height: 20 }
    })
    expect(moveAnnotationDraft(regionDraft, -200, -200)).toMatchObject({
      anchor: { x: 10, y: 10 }, region: { x: 0, y: 0, width: 20, height: 20 }
    })
    expect(resizeAnnotationDraft(regionDraft, 30, -200)).toMatchObject({
      anchor: { x: 90, y: 80.5 }, region: { x: 80, y: 80, width: 20, height: 1 }
    })
  })
})

describe('placing a pin or dragging a region produces one explicit element quote', () => {
  it('places a pin, keeps confirm disabled until a comment exists, and never auto-sends', async () => {
    const { overlay, onQuote, onCancel } = await mount()
    await fire(overlay, pointer('pointerdown', { clientX: 100, clientY: 50 }))
    expect(editor()).toBeNull()
    await fire(overlay, pointer('pointerup', { clientX: 100, clientY: 50 }))
    expect(editor()).not.toBeNull()
    expectPinAt(50, 50)
    expect(region()).toBeNull()
    expect(confirm().disabled).toBe(true)
    expect(host!.querySelector('textarea')?.maxLength).toBe(1000)
    expect(onQuote).not.toHaveBeenCalled()

    await typeComment('请把这里放大')
    expect(confirm().disabled).toBe(false)
    // Enter in the comment textarea adds a newline; only the explicit button hands over the quote.
    await key(host!.querySelector('textarea')!, 'Enter')
    expect(onQuote).not.toHaveBeenCalled()

    await click(confirm())
    expect(onQuote).toHaveBeenCalledTimes(1)
    expect(onQuote).toHaveBeenCalledWith({
      artifactId: 'art-1', version: 2, kind: 'element', text: '请把这里放大',
      selector: 'point:50,50', file: 'out/chart.png', anchor: { x: 50, y: 50 }
    })
    expect(onCancel).not.toHaveBeenCalled()
    expect(editor()).toBeNull()
  })

  it('quotes image-relative coordinates when the image is offset inside the overlay', async () => {
    const { overlay, image, onQuote } = await mount()
    setRect(overlay, box(0, 0, 200, 100))
    setImageReady(image, true, box(50, 20, 100, 50))
    await fire(image, new Event('load'))
    await fire(overlay, pointer('pointerdown', { clientX: 75, clientY: 45 }))
    await fire(overlay, pointer('pointerup', { clientX: 75, clientY: 45 }))
    expectPinAt(37.5, 45)
    await typeComment('偏移图片上的图钉')
    await click(confirm())
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'element', selector: 'point:25,50', file: 'out/chart.png', anchor: { x: 25, y: 50 }
    }))
  })

  it('drags a normalized region and saves its box, center anchor and version', async () => {
    const { overlay, onQuote } = await mount()
    await fire(overlay, pointer('pointerdown', { clientX: 20, clientY: 20 }))
    await fire(overlay, pointer('pointermove', { clientX: 120, clientY: 80 }))
    expect(region()?.getAttribute('x')).toBe('10')
    expect(region()?.getAttribute('y')).toBe('20')
    expect(region()?.getAttribute('width')).toBe('50')
    expect(region()?.getAttribute('height')).toBe('60')
    await fire(overlay, pointer('pointerup', { clientX: 120, clientY: 80 }))
    expectPinAt(35, 50)
    await typeComment('这块区域要重做')
    await click(confirm())
    expect(onQuote).toHaveBeenCalledWith({
      artifactId: 'art-1', version: 2, kind: 'element', text: '这块区域要重做',
      selector: 'rect:10,20,50,60', file: 'out/chart.png',
      anchor: { x: 35, y: 50 }, region: { x: 10, y: 20, width: 50, height: 60 }
    })
  })

  it('clamps a drag that leaves the preview instead of writing out-of-range geometry', async () => {
    const { overlay, onQuote } = await mount()
    await fire(overlay, pointer('pointerdown', { clientX: 20, clientY: 20 }))
    await fire(overlay, pointer('pointermove', { clientX: 900, clientY: 900 }))
    await fire(overlay, pointer('pointerup', { clientX: 900, clientY: 900 }))
    expectPinAt(55, 60)
    await typeComment('越界也要夹住')
    await click(confirm())
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      region: { x: 10, y: 20, width: 90, height: 80 },
      anchor: { x: 55, y: 60 },
      selector: 'rect:10,20,90,80'
    }))
  })

  it('cancels through the button and Escape without emitting a quote', async () => {
    const { overlay, onQuote, onCancel } = await mount()
    await fire(overlay, pointer('pointerdown', { clientX: 100, clientY: 50 }))
    await fire(overlay, pointer('pointerup', { clientX: 100, clientY: 50 }))
    await typeComment('还没决定')
    await click(cancel())
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onQuote).not.toHaveBeenCalled()
    expect(editor()).toBeNull()
    expect(pin()).toBeNull()

    await fire(overlay, pointer('pointerdown', { clientX: 100, clientY: 50 }))
    await fire(overlay, pointer('pointerup', { clientX: 100, clientY: 50 }))
    const escape = await key(overlay, 'Escape')
    expect(escape.defaultPrevented).toBe(true)
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(onQuote).not.toHaveBeenCalled()
    expect(editor()).toBeNull()
  })

  it('cancels with Escape from the comment field without emitting a quote', async () => {
    const { overlay, onQuote, onCancel } = await mount()
    await key(overlay, 'Enter')
    expect(editor()).not.toBeNull()
    const escape = await key(host!.querySelector('textarea')!, 'Escape')
    expect(escape.defaultPrevented).toBe(true)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onQuote).not.toHaveBeenCalled()
    expect(editor()).toBeNull()
  })

  it('keeps a confirmed drag draft after lostpointercapture and confirms once with version 2', async () => {
    const { overlay, onQuote } = await mount({ version: 2 })
    await fire(overlay, pointer('pointerdown', { clientX: 20, clientY: 20 }))
    await fire(overlay, pointer('pointermove', { clientX: 120, clientY: 80 }))
    await fire(overlay, pointer('pointerup', { clientX: 120, clientY: 80 }))
    expect(editor()).not.toBeNull()
    await fire(overlay, pointer('lostpointercapture', { pointerId: 1 }))
    expect(editor()).not.toBeNull()
    expect(region()).not.toBeNull()
    await typeComment('拖拽完成后仍可确认')
    await click(confirm())
    expect(onQuote).toHaveBeenCalledTimes(1)
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      version: 2, selector: 'rect:10,20,50,60', region: { x: 10, y: 20, width: 50, height: 60 }
    }))
  })

  it('keeps narrow tall phone previews usable with clamped pins', async () => {
    const { overlay, image, onQuote } = await mount()
    await setPreviewGeometry(overlay, image, box(0, 0, 320, 568))
    await fire(overlay, pointer('pointerdown', { clientX: 160, clientY: 284 }))
    await fire(overlay, pointer('pointerup', { clientX: 160, clientY: 284 }))
    expect(editor()).not.toBeNull()
    expect(confirm()).not.toBeNull()
    expect(cancel()).not.toBeNull()
    await typeComment('窄屏批注')
    await click(confirm())
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ anchor: { x: 50, y: 50 }, selector: 'point:50,50' }))
  })

  it('keeps long file names and comments complete on narrow previews', async () => {
    const file = `out/${'很长目录'.repeat(20)}/chart.png`
    const { overlay, image, onQuote } = await mount({ file })
    await setPreviewGeometry(overlay, image, box(0, 0, 320, 568))
    await fire(overlay, pointer('pointerdown', { clientX: 160, clientY: 284 }))
    await fire(overlay, pointer('pointerup', { clientX: 160, clientY: 284 }))
    const long = `批注 ${'内容'.repeat(300)}`
    await typeComment(long)
    await click(confirm())
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({ file, text: long }))
  })
})

describe('touch, multi-pointer and cancellation stay isolated', () => {
  it('ignores a second pointer while the first touch drag is active', async () => {
    const { overlay, onQuote } = await mount()
    await fire(overlay, pointer('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 20, clientY: 20 }))
    await fire(overlay, pointer('pointerdown', { pointerId: 2, pointerType: 'touch', clientX: 180, clientY: 80 }))
    await fire(overlay, pointer('pointermove', { pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 10 }))
    await fire(overlay, pointer('pointerup', { pointerId: 2, pointerType: 'touch', clientX: 180, clientY: 80 }))
    expect(editor()).toBeNull()
    await fire(overlay, pointer('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 120, clientY: 80 }))
    await fire(overlay, pointer('pointerup', { pointerId: 1, pointerType: 'touch', clientX: 120, clientY: 80 }))
    expect(editor()).not.toBeNull()
    expect(region()?.getAttribute('width')).toBe('50')
    await typeComment('单指拖选')
    await click(confirm())
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      selector: 'rect:10,20,50,60', region: { x: 10, y: 20, width: 50, height: 60 }
    }))
  })

  it('drops the drag on pointercancel and leaves no draft or quote behind', async () => {
    const { overlay, onQuote } = await mount()
    await fire(overlay, pointer('pointerdown', { pointerId: 7, pointerType: 'touch', clientX: 20, clientY: 20 }))
    await fire(overlay, pointer('pointermove', { pointerId: 7, pointerType: 'touch', clientX: 120, clientY: 80 }))
    expect(region()).not.toBeNull()
    await fire(overlay, pointer('pointercancel', { pointerId: 7, pointerType: 'touch', clientX: 120, clientY: 80 }))
    expect(region()).toBeNull()
    expect(editor()).toBeNull()
    await fire(overlay, pointer('pointerup', { pointerId: 7, pointerType: 'touch', clientX: 120, clientY: 80 }))
    expect(editor()).toBeNull()
    expect(onQuote).not.toHaveBeenCalled()
  })

  it('ignores drags shorter than the movement threshold and treats them as a pin', async () => {
    const { overlay } = await mount()
    await fire(overlay, pointer('pointerdown', { clientX: 100, clientY: 50 }))
    await fire(overlay, pointer('pointermove', { clientX: 100 + ARTIFACT_ANNOTATION_DRAG_THRESHOLD - 1, clientY: 50 }))
    expect(region()).toBeNull()
    await fire(overlay, pointer('pointerup', { clientX: 100 + ARTIFACT_ANNOTATION_DRAG_THRESHOLD - 1, clientY: 50 }))
    expect(editor()).not.toBeNull()
    expect(region()).toBeNull()
    expect(pin()).not.toBeNull()
  })
})

describe('keyboard placement, DOM readiness and version switches', () => {
  it('places and moves a pin with the keyboard', async () => {
    const { overlay } = await mount()
    await key(overlay, 'Enter')
    expectPinAt(50, 50)
    await key(overlay, 'ArrowRight')
    expectPinAt(51, 50)
    await key(overlay, 'ArrowRight', { shiftKey: true })
    expectPinAt(56, 50)
  })

  it('creates and resizes a region with the keyboard and confirms it explicitly', async () => {
    const { overlay, onQuote } = await mount({ file: 'out/chart.png' })
    await key(overlay, 'Enter', { shiftKey: true })
    expect(region()?.getAttribute('x')).toBe('40')
    expect(region()?.getAttribute('y')).toBe('40')
    expect(region()?.getAttribute('width')).toBe('20')
    expect(region()?.getAttribute('height')).toBe('20')
    await key(overlay, 'ArrowRight', { altKey: true })
    expect(region()?.getAttribute('width')).toBe('21')
    await typeComment('键盘区域')
    await click(confirm())
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'element', selector: 'rect:40,40,21,20', file: 'out/chart.png',
      region: { x: 40, y: 40, width: 21, height: 20 }
    }))
  })

  it('clears the draft when the artifact version, file or SHA changes', async () => {
    const { overlay, onQuote, onCancel } = await mount()
    await fire(overlay, pointer('pointerdown', { clientX: 100, clientY: 50 }))
    await fire(overlay, pointer('pointerup', { clientX: 100, clientY: 50 }))
    await typeComment('旧版本的批注')
    expect(editor()).not.toBeNull()
    await act(async () => {
      root!.render(createElement('div', { className: 'ln-artifact-ann-surface' },
        createElement('img', { className: 'ln-artifact-image' }),
        createElement(ArtifactAnnotation, {
          artifactId: 'art-1', version: 3, sha256: 'a'.repeat(64), file: 'out/chart.png', onQuote, onCancel
        })))
    })
    expect(editor()).toBeNull()
    expect(pin()).toBeNull()
    expect(onQuote).not.toHaveBeenCalled()

    const image = host!.querySelector<HTMLImageElement>('img.ln-artifact-image')!
    setImageReady(image, true, box())
    setRect(overlay, box())
    await fire(overlay, pointer('pointerdown', { clientX: 100, clientY: 50 }))
    await fire(overlay, pointer('pointerup', { clientX: 100, clientY: 50 }))
    expect(editor()).not.toBeNull()
    await act(async () => {
      root!.render(createElement('div', { className: 'ln-artifact-ann-surface' },
        createElement('img', { className: 'ln-artifact-image' }),
        createElement(ArtifactAnnotation, {
          artifactId: 'art-1', version: 3, sha256: 'b'.repeat(64), file: 'out/chart.png', onQuote, onCancel
        })))
    })
    expect(editor()).toBeNull()
    expect(pin()).toBeNull()
    expect(onQuote).not.toHaveBeenCalled()
  })

  it('waits for real loaded image dimensions and invalidates the draft when the preview rect changes', async () => {
    const onQuote = vi.fn<(quote: ArtifactQuote) => void>()
    const onCancel = vi.fn()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    await act(async () => {
      root!.render(createElement('div', { className: 'ln-artifact-ann-surface' },
        createElement('img', { className: 'ln-artifact-image' }),
        createElement(ArtifactAnnotation, {
          artifactId: 'art-1', version: 2, sha256: 'a'.repeat(64), file: 'out/chart.png', onQuote, onCancel
        })
      ))
    })
    const overlay = host.querySelector<HTMLDivElement>('[data-testid="artifact-annotation-overlay"]')!
    const image = host.querySelector<HTMLImageElement>('img.ln-artifact-image')!
    overlay.setPointerCapture = vi.fn()
    overlay.hasPointerCapture = vi.fn(() => false)
    overlay.releasePointerCapture = vi.fn()
    setRect(overlay, box(0, 0, 200, 100))
    setImageReady(image, false, box(0, 0, 200, 100))
    await fire(overlay, pointer('pointerdown', { clientX: 100, clientY: 50 }))
    expect(editor()).toBeNull()
    expect(hint()?.textContent).toContain('预览尚未就绪。')

    setImageReady(image, true, box(0, 0, 200, 100))
    await fire(overlay, pointer('pointerdown', { clientX: 100, clientY: 50 }))
    await fire(overlay, pointer('pointerup', { clientX: 100, clientY: 50 }))
    expect(editor()).not.toBeNull()
    await typeComment('尺寸就绪后再确认')
    setImageReady(image, true, box(0, 0, 300, 100))
    await click(confirm())
    expect(onQuote).not.toHaveBeenCalled()
    expect(editor()).toBeNull()
    expect(hint()?.textContent).toContain('预览已变化，请重新框选。')
  })

  it('leaves no half drag when pointer capture fails', async () => {
    const { overlay, onQuote } = await mount()
    overlay.setPointerCapture = vi.fn(() => { throw new DOMException('Lost touch', 'NotFoundError') })
    await fire(overlay, pointer('pointerdown', { clientX: 100, clientY: 50 }))
    await fire(overlay, pointer('pointerup', { clientX: 100, clientY: 50 }))
    expect(editor()).toBeNull()
    expect(pin()).toBeNull()
    expect(region()).toBeNull()
    expect(onQuote).not.toHaveBeenCalled()
  })

  it('falls back to a pin when a drag returns to its origin before pointerup', async () => {
    const { overlay, onQuote } = await mount()
    await fire(overlay, pointer('pointerdown', { clientX: 20, clientY: 20 }))
    await fire(overlay, pointer('pointermove', { clientX: 120, clientY: 80 }))
    expect(region()).not.toBeNull()
    await fire(overlay, pointer('pointermove', { clientX: 20, clientY: 20 }))
    expect(region()).toBeNull()
    await fire(overlay, pointer('pointerup', { clientX: 20, clientY: 20 }))
    expect(region()).toBeNull()
    expect(pin()).not.toBeNull()
    await typeComment('回到原点按图钉')
    await click(confirm())
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      anchor: { x: 10, y: 20 }, selector: 'point:10,20'
    }))
  })

  it('rejects an old confirmation after a late load/source change and allows a fresh box', async () => {
    const { overlay, image, onQuote } = await mount()
    await fire(overlay, pointer('pointerdown', { clientX: 100, clientY: 50 }))
    await fire(overlay, pointer('pointerup', { clientX: 100, clientY: 50 }))
    await typeComment('旧框批注')
    expect(editor()).not.toBeNull()
    image.src = 'blob:next-source'
    setImageReady(image, true, box(0, 0, 300, 100))
    setRect(overlay, box(0, 0, 300, 100))
    await act(async () => { image.dispatchEvent(new Event('load')) })
    expect(editor()).toBeNull()
    expect(onQuote).not.toHaveBeenCalled()
    expect(hint()?.textContent).toContain('预览已变化，请重新框选。')

    await fire(overlay, pointer('pointerdown', { clientX: 150, clientY: 50 }))
    await fire(overlay, pointer('pointerup', { clientX: 150, clientY: 50 }))
    expect(editor()).not.toBeNull()
    await typeComment('新框批注')
    await click(confirm())
    expect(onQuote).toHaveBeenCalledTimes(1)
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      anchor: { x: 50, y: 50 }, selector: 'point:50,50'
    }))
  })

  it('keeps the complete region and comment readable in quote chip and line', () => {
    const long = `请保留完整批注 ${'字'.repeat(400)}`
    const quote = artifactAnnotationQuote({
      artifactId: 'art-1', version: 2, file: 'out/chart.png', text: long,
      region: { x: 10, y: 20, width: 30, height: 40 }
    })!
    expect(quote.label).toBeUndefined()
    expect(quote.text).toBe(long)
    const chip = renderToStaticMarkup(createElement(ArtifactQuoteChip, { quote, onRemove: () => {} }))
    expect(chip).toContain('区域 10% · 20% · 30% × 40%')
    expect(chip).toContain(long)
    expect(chip).toContain('out/chart.png')
    const line = renderToStaticMarkup(createElement(ArtifactQuoteLine, { quote }))
    expect(line).toContain('区域 10% · 20% · 30% × 40%')
    expect(line).toContain(long)
  })
})
