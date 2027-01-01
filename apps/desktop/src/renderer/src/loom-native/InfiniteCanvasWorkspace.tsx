import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import type { PiModelProviderSettings } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { useInterfaceLanguage, useUiText } from '../interface-language'
import * as Menu from '@radix-ui/react-dropdown-menu'
import { ChoiceMenu, ConfirmDialog, FormMessage, SurfaceDialog } from './Controls'
import { Icon } from './icons'
import { canvasImageData, generateCanvasImage } from './canvas-image-gen'
import { canvasNudgeDelta } from './canvas-nudge'
import './infinite-canvas.css'
import {
  CANVAS_AI_MODEL_CHOICES,
  CANVAS_DOT_GAP,
  CANVAS_GROUP_SIZE,
  CANVAS_IMAGE_SIZES,
  CANVAS_MAX_ARROW_LABEL,
  CANVAS_MAX_ARROWS,
  CANVAS_MAX_BOARDS,
  CANVAS_MAX_BOARD_NAME,
  CANVAS_MAX_CARDS,
  CANVAS_MAX_CARD_SIZE,
  CANVAS_MAX_COORD,
  CANVAS_MAX_CARD_TEXT,
  CANVAS_MAX_CARD_TITLE,
  CANVAS_MAX_IMAGE_PROMPT,
  CANVAS_MIN_CARD_HEIGHT,
  CANVAS_MIN_CARD_WIDTH,
  CANVAS_NOTE_SIZE,
  CANVAS_SIDES,
  CANVAS_STORAGE_WARN_CHARS,
  CANVAS_COLORS,
  arrowGeometry,
  arrowHeadPoints,
  arrowPathData,
  boardContentBounds,
  canvasLocalStorage,
  cardsInsideGroup,
  clampZoom,
  compactCanvasImageDataUrl,
  computeAlignment,
  createBoard,
  createGroupCard,
  createImageCard,
  createNoteCard,
  createStarterDocument,
  fitViewport,
  focusCardViewport,
  hitCard,
  isQuotaError,
  isSafeImageDataUrl,
  mergeImportedDocument,
  moveCardsById,
  nearestSide,
  newCanvasId,
  nextBoardName,
  panViewport,
  parseCanvasDocument,
  patchCanvasCard,
  rectCenter,
  repositionCanvasCard,
  readCanvasAiConfig,
  readCanvasDocument,
  renderCanvasBoardPng,
  sameEndpointOrigin,
  sanitizeViewport,
  screenToWorld,
  serializeCanvasDocument,
  snapToGrid,
  worldToScreen,
  writeCanvasAiConfig,
  writeCanvasDocument,
  zoomViewportAt,
  type AlignmentGuide,
  type CanvasAiConfig,
  type CanvasArrow,
  type CanvasBoard,
  type CanvasCard,
  type CanvasCardPatch,
  type CanvasColor,
  type CanvasImageCard,
  type CanvasImageSize,
  type CanvasPoint,
  type CanvasRect,
  type CanvasSide,
  type CanvasViewport
} from './infinite-canvas-model'

const CanvasTeaching = lazy(() => import('./CanvasTeaching').then(module => ({ default: module.CanvasTeaching })))

export type InfiniteCanvasTheme = 'day' | 'night'

export interface InfiniteCanvasWorkspaceProps {
  onBackToThreads?: () => void
  environment: Pick<BusinessEnvironment, 'client'>
  /** Same `day | night` union LoomApp and Controls use. */
  theme: InfiniteCanvasTheme
}

type CanvasTool = 'select' | 'hand'
type UiText = ReturnType<typeof useUiText>

interface WorkspaceState {
  boards: CanvasBoard[]
  activeBoardId: string
}

interface BootState {
  workspace: WorkspaceState
  viewport: CanvasViewport
}

interface Notice {
  tone: 'info' | 'error'
  text: string
}

interface Gesture {
  kind: 'pan' | 'drag' | 'resize' | 'arrow'
  pointerId: number
  startClient: CanvasPoint
  latest: CanvasPoint
  moved: boolean
  startViewport?: CanvasViewport
  cardId?: string
  movingIds?: Set<string>
  startRects?: Map<string, CanvasRect>
  fromSide?: CanvasSide
  offset?: CanvasPoint
  size?: { width: number; height: number }
}

interface TempArrow {
  fromCardId: string
  fromSide: CanvasSide
  point: CanvasPoint
  toCardId: string | null
  toSide: CanvasSide | null
}

const CANVAS_EMPTY_NOTE_TEXT = ''

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT'
}

function isButtonTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest('button, a, [role="button"]') != null
}

function colorLabel(t: UiText, color: CanvasColor): string {
  switch (color) {
    case 'yellow': return t('黄色')
    case 'pink': return t('粉色')
    case 'blue': return t('蓝色')
    case 'green': return t('绿色')
    case 'violet': return t('紫色')
  }
}

function sideLabel(t: UiText, side: CanvasSide): string {
  switch (side) {
    case 'top': return t('上')
    case 'right': return t('右')
    case 'bottom': return t('下')
    case 'left': return t('左')
  }
}

function bootCanvasWorkspace(t: UiText): BootState {
  const stored = readCanvasDocument(canvasLocalStorage())
  if (stored) {
    const activeBoard = stored.boards.find(board => board.id === stored.activeBoardId) ?? stored.boards[0]
    return {
      workspace: { boards: stored.boards, activeBoardId: activeBoard.id },
      // Each board remembered where it was left; the document-level viewport is
      // the fallback for documents written before per-board views existed.
      viewport: sanitizeViewport(activeBoard.viewport ?? stored.viewport)
    }
  }
  const starter = createStarterDocument({
    boardName: nextBoardName([], t('画板')),
    welcomeTitle: t('欢迎来到无限画布'),
    welcomeText: t('便签、分组和图片都可以随手摆。滚轮或触控板在光标处缩放，空格或抓手拖动整块画布。')
  })
  return { workspace: { boards: starter.boards, activeBoardId: starter.activeBoardId }, viewport: starter.viewport }
}

function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 60)
  return cleaned || 'canvas'
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
}

function downloadImageDataUrl(image: string, name: string): void {
  const extension = image.startsWith('data:image/jpeg') ? 'jpg' : image.startsWith('data:image/webp') ? 'webp' : 'png'
  const anchor = document.createElement('a')
  anchor.href = image
  anchor.download = `${safeFileName(name)}.${extension}`
  anchor.rel = 'noopener'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
}

interface CullBounds { left: number; top: number; right: number; bottom: number }

function canvasCullBounds(view: CanvasViewport, width: number, height: number): CullBounds {
  // Keep one screen-space tile of overscan; snap outwards so small pans usually
  // only update the world transform rather than rebuilding the visible projection.
  const tile = 128
  return {
    left: (Math.floor(-view.x / tile) - 1) * tile / view.zoom,
    top: (Math.floor(-view.y / tile) - 1) * tile / view.zoom,
    right: (Math.ceil((width - view.x) / tile) + 1) * tile / view.zoom,
    bottom: (Math.ceil((height - view.y) / tile) + 1) * tile / view.zoom
  }
}
function intersects(b: CullBounds, left: number, top: number, right: number, bottom: number): boolean {
  return left <= b.right && right >= b.left && top <= b.bottom && bottom >= b.top
}

export function InfiniteCanvasWorkspace({ environment, theme, onBackToThreads }: InfiniteCanvasWorkspaceProps) {
  const t = useUiText()
  const tRef = useRef(t)
  tRef.current = t
  const storage = useMemo(() => canvasLocalStorage(), [])
  const bootRef = useRef<BootState | null>(null)
  const boot: BootState = bootRef.current ?? (bootRef.current = bootCanvasWorkspace(t))

  const [workspace, setWorkspace] = useState<WorkspaceState>(boot.workspace)
  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace
  const board = workspace.boards.find(item => item.id === workspace.activeBoardId) ?? workspace.boards[0]
  const boardRef = useRef(board)
  boardRef.current = board
  const cardsRef = useRef(board.cards)
  cardsRef.current = board.cards

  const viewportRef = useRef<CanvasViewport>(boot.viewport)
  const stageSize = useRef({ width: typeof window === 'undefined' ? 1280 : window.innerWidth,
    height: typeof window === 'undefined' ? 800 : window.innerHeight })
  const [bounds, setBounds] = useState(() => canvasCullBounds(boot.viewport, stageSize.current.width, stageSize.current.height))
  const [focusedCardId, setFocusedCardId] = useState<string | null>(null)
  const [movingCards, setMovingCards] = useState<ReadonlySet<string> | null>(null)
  const [showAll, setShowAll] = useState(false)
  const showAllLabel = useInterfaceLanguage() === 'en' ? 'Show all cards and connections' : '显示全部卡片和连线'
  const [zoomPercent, setZoomPercent] = useState(() => Math.round(boot.viewport.zoom * 100))
  const [tool, setTool] = useState<CanvasTool>('select')
  const [spaceHeld, setSpaceHeld] = useState(false)
  const [panning, setPanning] = useState(false)
  const [guides, setGuides] = useState<AlignmentGuide[]>([])
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null)
  const [selectedArrowId, setSelectedArrowId] = useState<string | null>(null)
  const [tempArrow, setTempArrow] = useState<TempArrow | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [dropActive, setDropActive] = useState(false)
  const [exporting, setExporting] = useState(false)

  const [renameOpen, setRenameOpen] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const [deleteBoardOpen, setDeleteBoardOpen] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const [teaching, setTeaching] = useState<{ client: BusinessEnvironment['client']; ids: string[] } | null>(null)
  const teachingOpen = !!teaching && teaching.client === environment.client
  useEffect(() => { if (teaching && !teachingOpen) setTeaching(null) }, [teaching, teachingOpen])
  const [referenceCard, setReferenceCard] = useState<CanvasImageCard | null>(null)
  const [previewCard, setPreviewCard] = useState<CanvasImageCard | null>(null)
  const [editingLayout, setEditingLayout] = useState<{ boardId: string; id: string } | null>(null)
  const layoutCard = editingLayout?.boardId === board.id && board.cards.find(item => item.id === editingLayout.id)
  useEffect(() => { if (editingLayout && !layoutCard) setEditingLayout(null) }, [editingLayout, layoutCard])
  const [menu, setMenu] = useState<'boards' | 'files' | null>(null)
  const overlayOpen = !!menu || renameOpen || deleteBoardOpen || aiOpen || teachingOpen || previewCard !== null || !!layoutCard
  const overlayOpenRef = useRef(overlayOpen)
  overlayOpenRef.current = overlayOpen

  const rootRef = useRef<HTMLElement | null>(null)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const worldRef = useRef<HTMLDivElement | null>(null)
  const uploadInputRef = useRef<HTMLInputElement | null>(null)
  const jsonInputRef = useRef<HTMLInputElement | null>(null)

  const gestureRef = useRef<Gesture | null>(null)
  const touchRef = useRef<{ pointers: Map<number, CanvasPoint>; pinch: { distance: number; midpoint: CanvasPoint; viewport: CanvasViewport } | null }>({
    pointers: new Map(),
    pinch: null
  })
  const paintFrameRef = useRef(0)
  const dragFrameRef = useRef(0)
  const arrowFrameRef = useRef(0)
  const pendingArrowRef = useRef<{ point: CanvasPoint; toCardId: string | null; toSide: CanvasSide | null } | null>(null)
  const persistTimerRef = useRef<number | null>(null)
  const suppressClickRef = useRef(false)

  // ─── Viewport ───

  const paintViewport = useCallback(() => {
    paintFrameRef.current = 0
    const view = viewportRef.current
    const world = worldRef.current
    if (world) {
      world.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.zoom})`
      world.style.setProperty('--ic-inv-zoom', String(1 / view.zoom))
    }
    const surface = surfaceRef.current
    if (surface) {
      const next = canvasCullBounds(view, stageSize.current.width, stageSize.current.height)
      setBounds(prev => prev.left === next.left && prev.top === next.top && prev.right === next.right && prev.bottom === next.bottom ? prev : next)
      surface.style.setProperty('--ic-dot-gap', `${CANVAS_DOT_GAP * view.zoom}px`)
      surface.style.setProperty('--ic-dot-x', `${view.x}px`)
      surface.style.setProperty('--ic-dot-y', `${view.y}px`)
    }
    const percent = Math.round(view.zoom * 100)
    setZoomPercent(previous => (previous === percent ? previous : percent))
  }, [])

  const drawViewport = useCallback(() => {
    if (paintFrameRef.current) return
    paintFrameRef.current = window.requestAnimationFrame(paintViewport)
  }, [paintViewport])

  const applyViewport = useCallback((next: CanvasViewport) => {
    viewportRef.current = next
    drawViewport()
  }, [drawViewport])

  const surfaceSize = useCallback((): { width: number; height: number } => {
    const surface = surfaceRef.current
    const width = surface?.clientWidth || (typeof window === 'undefined' ? 1280 : window.innerWidth) || 1280
    const height = surface?.clientHeight || (typeof window === 'undefined' ? 800 : window.innerHeight) || 800
    return { width, height }
  }, [])

  const viewportCenterWorld = useCallback((): CanvasPoint => {
    const size = surfaceSize()
    return screenToWorld(viewportRef.current, { x: size.width / 2, y: size.height / 2 })
  }, [surfaceSize])

  const worldPointFromClient = useCallback((client: CanvasPoint): CanvasPoint => {
    const rect = surfaceRef.current?.getBoundingClientRect()
    return screenToWorld(viewportRef.current, { x: client.x - (rect?.left ?? 0), y: client.y - (rect?.top ?? 0) })
  }, [])

  // ─── Persistence ───

  const saveNow = useCallback(() => {
    persistTimerRef.current = null
    const current = workspaceRef.current
    const boards = current.boards.map(item => (item.id === current.activeBoardId ? { ...item, viewport: viewportRef.current } : item))
    try {
      const size = writeCanvasDocument(storage, {
        boards,
        activeBoardId: current.activeBoardId,
        viewport: viewportRef.current
      })
      if (size > CANVAS_STORAGE_WARN_CHARS) {
        setNotice(existing => existing ?? {
          tone: 'info',
          text: tRef.current('画板已接近本机存储上限，建议先导出 JSON 备份。')
        })
      }
    } catch (error) {
      setNotice({
        tone: 'error',
        text: tRef.current(isQuotaError(error)
          ? '本机存储空间不足，画板改动没有保存。请导出 JSON 备份并清理空间。'
          : error instanceof Error ? error.message : '画板改动暂时无法保存到本机。')
      })
    }
  }, [storage])

  const scheduleSave = useCallback(() => {
    if (persistTimerRef.current !== null) window.clearTimeout(persistTimerRef.current)
    persistTimerRef.current = window.setTimeout(saveNow, 350)
  }, [saveNow])

  useEffect(() => { scheduleSave() }, [workspace, scheduleSave])
  useLayoutEffect(() => {
    const surface = surfaceRef.current
    const measure = () => {
      // Only read layout when the stage changes size, not after every pan transform.
      stageSize.current = { width: surface?.clientWidth || window.innerWidth, height: surface?.clientHeight || window.innerHeight }
    }
    measure()
    paintViewport()
    const resized = () => { measure(); drawViewport() }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resized)
    if (surface && observer) observer.observe(surface)
    window.addEventListener('resize', resized)
    return () => { observer?.disconnect(); window.removeEventListener('resize', resized) }
  }, [paintViewport, drawViewport])
  // The canvas receives space/delete/paste straight away, without stealing focus
  // from a dialog or another app surface that opened later.
  useEffect(() => {
    try { rootRef.current?.focus({ preventScroll: true }) } catch { rootRef.current?.focus() }
  }, [])
  useEffect(() => () => {
    if (persistTimerRef.current !== null) window.clearTimeout(persistTimerRef.current)
    if (paintFrameRef.current) window.cancelAnimationFrame(paintFrameRef.current)
    if (dragFrameRef.current) window.cancelAnimationFrame(dragFrameRef.current)
    if (arrowFrameRef.current) window.cancelAnimationFrame(arrowFrameRef.current)
    // Flush the last board state; failures on teardown get no UI because the surface is gone.
    try {
      const current = workspaceRef.current
      const boards = current.boards.map(item => (item.id === current.activeBoardId ? { ...item, viewport: viewportRef.current } : item))
      writeCanvasDocument(storage, { boards, activeBoardId: current.activeBoardId, viewport: viewportRef.current })
    } catch {
      /* the next mount reads the last successful save */
    }
  }, [storage])

  // ─── Board & card mutations ───

  const updateActiveBoard = useCallback((mutate: (board: CanvasBoard) => CanvasBoard) => {
    const activeId = workspaceRef.current.activeBoardId
    setWorkspace(previous => ({
      ...previous,
      boards: previous.boards.map(item => (item.id === activeId ? mutate(item) : item))
    }))
  }, [])

  const addCardToBoard = useCallback((card: CanvasCard) => {
    if (cardsRef.current.length >= CANVAS_MAX_CARDS) {
      setNotice({ tone: 'error', text: tRef.current('这个画板的卡片数量已达上限。') })
      return
    }
    updateActiveBoard(current => ({ ...current, cards: [...current.cards, card] }))
    setSelectedCardId(card.id)
    setSelectedArrowId(null)
  }, [updateActiveBoard])

  const updateCard = useCallback((id: string, patch: CanvasCardPatch) => {
    updateActiveBoard(current => ({ ...current, cards: current.cards.map(card => (card.id === id ? patchCanvasCard(card, patch) : card)) }))
  }, [updateActiveBoard])

  const deleteCard = useCallback((id: string) => {
    updateActiveBoard(current => ({
      ...current,
      cards: current.cards.filter(card => card.id !== id),
      arrows: current.arrows.filter(arrow => arrow.from.cardId !== id && arrow.to.cardId !== id)
    }))
    setSelectedCardId(current => (current === id ? null : current))
  }, [updateActiveBoard])

  const duplicateCard = useCallback((id: string) => {
    const source = boardRef.current.cards.find(card => card.id === id)
    if (!source) return
    const offset = CANVAS_DOT_GAP
    let copy: CanvasCard
    if (source.kind === 'note') {
      copy = { ...source, id: newCanvasId('note'), x: source.x + offset, y: source.y + offset }
    } else if (source.kind === 'group') {
      copy = { ...source, id: newCanvasId('group'), x: source.x + offset, y: source.y + offset }
    } else {
      copy = { ...source, id: newCanvasId('image'), x: source.x + offset, y: source.y + offset }
    }
    addCardToBoard(copy)
  }, [addCardToBoard])

  const addArrow = useCallback((arrow: CanvasArrow) => {
    if (boardRef.current.arrows.length >= CANVAS_MAX_ARROWS) {
      setNotice({ tone: 'error', text: tRef.current('这个画板的箭头数量已达上限。') })
      return
    }
    updateActiveBoard(current => ({ ...current, arrows: [...current.arrows, arrow] }))
    setSelectedArrowId(arrow.id)
    setSelectedCardId(null)
  }, [updateActiveBoard])

  const deleteArrow = useCallback((id: string) => {
    updateActiveBoard(current => ({ ...current, arrows: current.arrows.filter(arrow => arrow.id !== id) }))
    setSelectedArrowId(current => (current === id ? null : current))
  }, [updateActiveBoard])

  const updateArrowLabel = useCallback((id: string, label: string) => {
    updateActiveBoard(current => ({
      ...current,
      arrows: current.arrows.map(arrow => (arrow.id === id ? { ...arrow, label: label.slice(0, CANVAS_MAX_ARROW_LABEL) } : arrow))
    }))
  }, [updateActiveBoard])

  const addNote = useCallback(() => {
    const center = viewportCenterWorld()
    addCardToBoard(createNoteCard({
      x: snapToGrid(center.x - CANVAS_NOTE_SIZE.width / 2),
      y: snapToGrid(center.y - CANVAS_NOTE_SIZE.height / 2),
      title: '',
      text: CANVAS_EMPTY_NOTE_TEXT,
      color: 'yellow'
    }))
  }, [addCardToBoard, viewportCenterWorld])

  const addGroup = useCallback(() => {
    const center = viewportCenterWorld()
    addCardToBoard(createGroupCard({
      x: snapToGrid(center.x - CANVAS_GROUP_SIZE.width / 2),
      y: snapToGrid(center.y - CANVAS_GROUP_SIZE.height / 2),
      title: tRef.current('新分组'),
      color: 'blue'
    }))
  }, [addCardToBoard, viewportCenterWorld])

  const addImageAt = useCallback((image: string, prompt: string, point: CanvasPoint) => {
    if (!isSafeImageDataUrl(image)) {
      setNotice({ tone: 'error', text: tRef.current('只支持 PNG、JPEG 或 WebP 图片。') })
      return
    }
    addCardToBoard(createImageCard({
      x: snapToGrid(point.x),
      y: snapToGrid(point.y),
      image,
      prompt: prompt.slice(0, CANVAS_MAX_IMAGE_PROMPT)
    }))
  }, [addCardToBoard])

  const addImageFiles = useCallback(async (files: readonly File[], dropPoint?: CanvasPoint) => {
    if (files.length === 0) return
    const center = dropPoint ?? viewportCenterWorld()
    let index = 0
    for (const file of files.slice(0, 8)) {
      try {
        const raw = await canvasImageData(file)
        if (!isSafeImageDataUrl(raw)) throw new Error('只支持 PNG、JPEG 或 WebP 图片。')
        const image = await compactCanvasImageDataUrl(raw)
        addImageAt(image, '', { x: center.x - 160 + index * 28, y: center.y - 120 + index * 28 })
        index += 1
      } catch (error) {
        setNotice({
          tone: 'error',
          text: tRef.current(error instanceof Error ? error.message : '这张图片无法读取，请换一张试试。')
        })
        return
      }
    }
  }, [addImageAt, viewportCenterWorld])

  // ─── Board switching ───

  const switchBoard = useCallback((boardId: string) => {
    const current = workspaceRef.current
    const target = current.boards.find(item => item.id === boardId)
    if (!target || target.id === current.activeBoardId) return
    const boards = current.boards.map(item => (item.id === current.activeBoardId ? { ...item, viewport: viewportRef.current } : item))
    setWorkspace({ boards, activeBoardId: boardId })
    viewportRef.current = sanitizeViewport(target.viewport)
    paintViewport()
    setSelectedCardId(null)
    setSelectedArrowId(null)
    setRenameOpen(false)
    setTeaching(null)
    scheduleSave()
  }, [paintViewport, scheduleSave])

  const createNewBoard = useCallback(() => {
    const current = workspaceRef.current
    if (current.boards.length >= CANVAS_MAX_BOARDS) {
      setNotice({ tone: 'error', text: tRef.current('画板数量已达上限，删掉一个再新建吧。') })
      return
    }
    const boards = current.boards.map(item => (item.id === current.activeBoardId ? { ...item, viewport: viewportRef.current } : item))
    const boardToAdd = createBoard(nextBoardName(current.boards, tRef.current('画板')))
    setWorkspace({ boards: [...boards, boardToAdd], activeBoardId: boardToAdd.id })
    viewportRef.current = sanitizeViewport(boardToAdd.viewport)
    paintViewport()
    setSelectedCardId(null)
    setSelectedArrowId(null)
    setTeaching(null)
    scheduleSave()
  }, [paintViewport, scheduleSave])

  const openRenameBoard = useCallback(() => {
    setRenameDraft(boardRef.current.name)
    setRenameOpen(true)
  }, [])

  const confirmRenameBoard = useCallback(() => {
    const name = renameDraft.trim().slice(0, CANVAS_MAX_BOARD_NAME)
    if (name) {
      updateActiveBoard(current => ({ ...current, name }))
    }
    setRenameOpen(false)
  }, [renameDraft, updateActiveBoard])

  const confirmDeleteBoard = useCallback(() => {
    const current = workspaceRef.current
    const activeId = current.activeBoardId
    const remaining = current.boards.filter(item => item.id !== activeId)
    const nextBoards = remaining.length > 0
      ? remaining
      : [createBoard(nextBoardName([], tRef.current('画板')))]
    const nextBoard = nextBoards[0]
    setWorkspace({ boards: nextBoards, activeBoardId: nextBoard.id })
    viewportRef.current = sanitizeViewport(nextBoard.viewport)
    paintViewport()
    setDeleteBoardOpen(false)
    setTeaching(null)
    setSelectedCardId(null)
    setSelectedArrowId(null)
    scheduleSave()
  }, [paintViewport, scheduleSave])

  // ─── Zoom controls ───

  const zoomTo = useCallback((next: number) => {
    const size = surfaceSize()
    applyViewport(zoomViewportAt(viewportRef.current, { x: size.width / 2, y: size.height / 2 }, next))
    scheduleSave()
  }, [applyViewport, scheduleSave, surfaceSize])

  const fitAll = useCallback(() => {
    const size = surfaceSize()
    applyViewport(fitViewport(boardContentBounds(boardRef.current), size.width, size.height))
    scheduleSave()
  }, [applyViewport, scheduleSave, surfaceSize])

  const focusImageCard = useCallback((card: CanvasImageCard) => {
    const size = surfaceSize()
    applyViewport(focusCardViewport(card, size.width, size.height))
    scheduleSave()
  }, [applyViewport, scheduleSave, surfaceSize])

  const openPreview = useCallback((card: CanvasImageCard) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    setPreviewCard(card)
  }, [])

  const refineImage = useCallback((card: CanvasImageCard) => {
    setReferenceCard(card)
    setAiOpen(true)
  }, [])

  const downloadCardImage = useCallback((card: CanvasImageCard) => {
    downloadImageDataUrl(card.image, card.prompt || tRef.current('AI 图片'))
  }, [])

  // ─── Wheel zoom (native listener so preventDefault works) ───

  useEffect(() => {
    const surface = surfaceRef.current
    if (!surface) return
    const onWheel = (event: WheelEvent) => {
      if (overlayOpenRef.current) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.ln-canvas-dock, .ln-canvas-topbar')) return
      event.preventDefault()
      const rect = surface.getBoundingClientRect()
      const point = { x: event.clientX - rect.left, y: event.clientY - rect.top }
      // Trackpad pinch reports ctrlKey + small deltas; wheel deltas are larger.
      const factor = Math.exp(-event.deltaY * (event.ctrlKey ? 0.012 : 0.0022))
      applyViewport(zoomViewportAt(viewportRef.current, point, viewportRef.current.zoom * factor))
      scheduleSave()
    }
    surface.addEventListener('wheel', onWheel, { passive: false })
    return () => surface.removeEventListener('wheel', onWheel)
  }, [applyViewport, scheduleSave])

  // ─── Gesture plumbing ───

  const capturePointer = useCallback((pointerId: number) => {
    try {
      surfaceRef.current?.setPointerCapture(pointerId)
    } catch {
      /* pointer capture is a progressive enhancement; the window listeners are not used */
    }
  }, [])

  const releasePointer = useCallback((pointerId: number) => {
    try {
      if (surfaceRef.current?.hasPointerCapture(pointerId)) surfaceRef.current.releasePointerCapture(pointerId)
    } catch {
      /* already released */
    }
  }, [])

  const cardElement = useCallback((id: string): HTMLElement | null =>
    surfaceRef.current?.querySelector<HTMLElement>(`[data-card-id="${id}"]`) ?? null, [])

  const runDragFrame = useCallback(() => {
    dragFrameRef.current = 0
    const gesture = gestureRef.current
    if (!gesture) return
    const zoom = viewportRef.current.zoom || 1
    const dx = (gesture.latest.x - gesture.startClient.x) / zoom
    const dy = (gesture.latest.y - gesture.startClient.y) / zoom
    // A press that has not travelled is a click, not a drag: do not snap it to
    // the lattice behind the user's back.
    if (!gesture.moved) {
      const travel = Math.abs(gesture.latest.x - gesture.startClient.x) + Math.abs(gesture.latest.y - gesture.startClient.y)
      if (travel <= 4) {
        if (gesture.kind === 'drag') gesture.offset = { x: 0, y: 0 }
        return
      }
      gesture.moved = true
    }
    if (gesture.kind === 'drag' && gesture.startRects && gesture.movingIds && gesture.cardId) {
      const primary = gesture.startRects.get(gesture.cardId)
      if (!primary) return
      const movingRect = { x: primary.x + dx, y: primary.y + dy, width: primary.width, height: primary.height }
      const others = cardsRef.current.filter(card => !gesture.movingIds?.has(card.id))
      // A fixed screen-space tolerance is converted to world units so the snap feels
      // equally magnetic at every zoom level.
      const alignment = computeAlignment(movingRect, others, 8 / zoom, CANVAS_DOT_GAP)
      const finalDx = dx + alignment.dx
      const finalDy = dy + alignment.dy
      gesture.offset = { x: finalDx, y: finalDy }
      for (const [id, rect] of gesture.startRects) {
        const element = cardElement(id)
        if (element) element.style.transform = `translate3d(${rect.x + finalDx}px, ${rect.y + finalDy}px, 0)`
      }
      setGuides(alignment.guides)
    } else if (gesture.kind === 'resize' && gesture.startRects && gesture.cardId) {
      const start = gesture.startRects.get(gesture.cardId)
      if (!start) return
      const width = Math.max(CANVAS_MIN_CARD_WIDTH, Math.round(start.width + dx))
      const height = Math.max(CANVAS_MIN_CARD_HEIGHT, Math.round(start.height + dy))
      gesture.size = { width, height }
      const element = cardElement(gesture.cardId)
      if (element) {
        element.style.width = `${width}px`
        element.style.height = `${height}px`
      }
    }
  }, [cardElement])

  const scheduleDragFrame = useCallback(() => {
    if (!dragFrameRef.current) dragFrameRef.current = window.requestAnimationFrame(runDragFrame)
  }, [runDragFrame])

  const stagePoint = useCallback((client: CanvasPoint): CanvasPoint => {
    const rect = surfaceRef.current?.getBoundingClientRect()
    return { x: client.x - (rect?.left ?? 0), y: client.y - (rect?.top ?? 0) }
  }, [])

  const restoreGestureDom = useCallback((gesture: Gesture) => {
    if (gesture.kind === 'drag' && gesture.startRects) {
      for (const [id, rect] of gesture.startRects) {
        const element = cardElement(id)
        if (element) element.style.transform = `translate3d(${rect.x}px, ${rect.y}px, 0)`
      }
    }
    if (gesture.kind === 'resize' && gesture.startRects && gesture.cardId) {
      const rect = gesture.startRects.get(gesture.cardId)
      const element = cardElement(gesture.cardId)
      if (rect && element) {
        element.style.width = `${rect.width}px`
        element.style.height = `${rect.height}px`
      }
    }
  }, [cardElement])

  const cancelActiveGesture = useCallback(() => {
    const gesture = gestureRef.current
    if (gesture) restoreGestureDom(gesture)
    setMovingCards(null)
    gestureRef.current = null
    pendingArrowRef.current = null
    setTempArrow(null)
    setGuides([])
  }, [restoreGestureDom])

  const beginPan = (event: ReactPointerEvent<HTMLElement>) => {
    const surface = surfaceRef.current
    if (!surface) return
    capturePointer(event.pointerId)
    gestureRef.current = {
      kind: 'pan',
      pointerId: event.pointerId,
      startClient: { x: event.clientX, y: event.clientY },
      latest: { x: event.clientX, y: event.clientY },
      moved: false,
      startViewport: { ...viewportRef.current }
    }
    setPanning(true)
  }

  const beginTouch = (event: ReactPointerEvent<HTMLElement>) => {
    const surface = surfaceRef.current
    if (!surface) return
    capturePointer(event.pointerId)
    touchRef.current.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (touchRef.current.pointers.size === 1) {
      gestureRef.current = {
        kind: 'pan',
        pointerId: event.pointerId,
        startClient: { x: event.clientX, y: event.clientY },
        latest: { x: event.clientX, y: event.clientY },
        moved: false,
        startViewport: { ...viewportRef.current }
      }
      touchRef.current.pinch = null
    } else {
      cancelActiveGesture()
      const points = [...touchRef.current.pointers.values()]
      const [first, second] = points
      touchRef.current.pinch = {
        distance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
        // Midpoints use stage-local coordinates, the same space the viewport uses.
        midpoint: stagePoint({ x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 }),
        viewport: { ...viewportRef.current }
      }
    }
    setPanning(true)
  }

  const updateTouch = (event: ReactPointerEvent<HTMLElement>) => {
    const touch = touchRef.current
    if (!touch.pointers.has(event.pointerId)) return
    touch.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (touch.pointers.size >= 2 && touch.pinch) {
      const points = [...touch.pointers.values()]
      const [first, second] = points
      const distance = Math.max(1, Math.hypot(second.x - first.x, second.y - first.y))
      const midpoint = stagePoint({ x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 })
      const zoom = clampZoom(touch.pinch.viewport.zoom * (distance / touch.pinch.distance))
      const next = zoomViewportAt(touch.pinch.viewport, touch.pinch.midpoint, zoom)
      applyViewport({
        x: next.x + (midpoint.x - touch.pinch.midpoint.x),
        y: next.y + (midpoint.y - touch.pinch.midpoint.y),
        zoom
      })
      return
    }
    const gesture = gestureRef.current
    if (gesture?.kind === 'pan' && gesture.startViewport) {
      applyViewport(panViewport(gesture.startViewport, event.clientX - gesture.startClient.x, event.clientY - gesture.startClient.y))
    }
  }

  const onSurfacePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (overlayOpenRef.current) return
    const target = event.target as HTMLElement
    // Chrome owns its presses even while the hand tool, space pan or a touch
    // gesture is armed. Card handles and tool buttons stop propagation first.
    if (target.closest('button, input, textarea, select, a, [data-no-pan], .ln-canvas-dock, .ln-canvas-topbar, .ln-canvas-arrow-editor, [role="menu"], [role="dialog"]')) return
    if (event.pointerType === 'touch') {
      if (touchRef.current.pointers.size > 0) {
        beginTouch(event)
        return
      }
      if (tool === 'select' && target.closest('.ln-canvas-card')) return
      beginTouch(event)
      return
    }
    const panButton = event.button === 1 || event.button === 2
    if (panButton || tool === 'hand' || spaceHeld) {
      event.preventDefault()
      event.stopPropagation()
      try { rootRef.current?.focus({ preventScroll: true }) } catch { rootRef.current?.focus() }
      beginPan(event)
      return
    }
    if (event.button === 0) {
      try { rootRef.current?.focus({ preventScroll: true }) } catch { rootRef.current?.focus() }
      if (!target.closest('.ln-canvas-card')) {
        setSelectedCardId(null)
        setSelectedArrowId(null)
      }
    }
  }

  const scheduleArrowPreview = (gesture: Gesture) => {
    const point = worldPointFromClient(gesture.latest)
    const target = hitCard(cardsRef.current, point, gesture.cardId)
    pendingArrowRef.current = {
      point,
      toCardId: target?.id ?? null,
      toSide: target ? nearestSide(target, point) : null
    }
    if (arrowFrameRef.current) return
    arrowFrameRef.current = window.requestAnimationFrame(() => {
      arrowFrameRef.current = 0
      const pending = pendingArrowRef.current
      const current = gestureRef.current
      if (!pending || current?.kind !== 'arrow') return
      setTempArrow({
        fromCardId: current.cardId ?? '',
        fromSide: current.fromSide ?? 'right',
        point: pending.point,
        toCardId: pending.toCardId,
        toSide: pending.toSide
      })
    })
  }

  const onSurfacePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current
    if (gesture && gesture.pointerId === event.pointerId) {
      gesture.latest = { x: event.clientX, y: event.clientY }
      if (gesture.kind === 'pan' && gesture.startViewport) {
        applyViewport(panViewport(gesture.startViewport, event.clientX - gesture.startClient.x, event.clientY - gesture.startClient.y))
        return
      }
      if (gesture.kind === 'drag' || gesture.kind === 'resize') {
        scheduleDragFrame()
        return
      }
      if (gesture.kind === 'arrow') {
        scheduleArrowPreview(gesture)
        return
      }
    }
    if (event.pointerType === 'touch') updateTouch(event)
  }

  const restartTouchPan = () => {
    const entries = [...touchRef.current.pointers.entries()]
    if (entries.length === 0) {
      touchRef.current.pinch = null
      setPanning(false)
      return
    }
    const [pointerId, point] = entries[0]
    gestureRef.current = {
      kind: 'pan',
      pointerId,
      startClient: { ...point },
      latest: { ...point },
      moved: false,
      startViewport: { ...viewportRef.current }
    }
    touchRef.current.pinch = null
    setPanning(true)
  }

  const finishTouchPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const touch = touchRef.current
    touch.pointers.delete(event.pointerId)
    releasePointer(event.pointerId)
    touch.pinch = null
    if (touch.pointers.size === 0) {
      gestureRef.current = null
      setPanning(false)
      scheduleSave()
      return
    }
    restartTouchPan()
  }

  const finishGesture = (event: ReactPointerEvent<HTMLDivElement>): boolean => {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return false
    gesture.latest = { x: event.clientX, y: event.clientY }
    if (gesture.kind === 'drag') {
      runDragFrame()
      if (gesture.moved && gesture.offset) {
        const ids = gesture.movingIds ?? new Set<string>()
        const offset = gesture.offset
        updateActiveBoard(current => ({ ...current, cards: moveCardsById(current.cards, ids, offset.x, offset.y) }))
        suppressClickRef.current = cardsRef.current.find(card => card.id === gesture.cardId)?.kind === 'image'
      }
      setGuides([])
    } else if (gesture.kind === 'resize') {
      // Flush the final frame before committing: a fast release can land between rAFs.
      runDragFrame()
      if (gesture.moved && gesture.size && gesture.cardId) {
        const size = gesture.size
        updateActiveBoard(current => ({
          ...current,
          cards: current.cards.map(card => (card.id === gesture.cardId ? { ...card, width: size.width, height: size.height } : card))
        }))
        suppressClickRef.current = cardsRef.current.find(card => card.id === gesture.cardId)?.kind === 'image'
      }
    } else if (gesture.kind === 'arrow') {
      const point = worldPointFromClient(gesture.latest)
      const target = hitCard(cardsRef.current, point, gesture.cardId)
      if (target && gesture.cardId && gesture.fromSide) {
        addArrow({
          id: newCanvasId('arrow'),
          from: { cardId: gesture.cardId, side: gesture.fromSide },
          to: { cardId: target.id, side: nearestSide(target, point) },
          label: ''
        })
      }
      setTempArrow(null)
    } else if (gesture.kind === 'pan') {
      scheduleSave()
    }
    gestureRef.current = null
    setMovingCards(null)
    pendingArrowRef.current = null
    releasePointer(event.pointerId)
    setPanning(false)
    if (arrowFrameRef.current) {
      window.cancelAnimationFrame(arrowFrameRef.current)
      arrowFrameRef.current = 0
    }
    return true
  }

  const onSurfacePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') touchRef.current.pointers.delete(event.pointerId)
    if (finishGesture(event)) {
      if (event.pointerType === 'touch') restartTouchPan()
      return
    }
    if (event.pointerType === 'touch') finishTouchPointer(event)
  }

  const onSurfacePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch') touchRef.current.pointers.delete(event.pointerId)
    cancelActiveGesture()
    touchRef.current.pinch = null
    setPanning(false)
    releasePointer(event.pointerId)
    if (event.pointerType === 'touch' && touchRef.current.pointers.size > 0) restartTouchPan()
  }

  const beginCardDrag = useCallback((event: ReactPointerEvent<HTMLElement>, card: CanvasCard) => {
    if (event.button !== 0 || tool !== 'select' || spaceHeld || overlayOpen) return
    const target = event.target as HTMLElement
    if (target.closest('input, textarea, button, select, a, [data-no-drag]')) return
    event.stopPropagation()
    event.preventDefault()
    event.currentTarget.focus({ preventScroll: true })
    setSelectedCardId(card.id)
    setSelectedArrowId(null)
    if (event.pointerType === 'touch') touchRef.current.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    capturePointer(event.pointerId)
    const moving = card.kind === 'group' ? [card, ...cardsInsideGroup(card, cardsRef.current)] : [card]
    const movingIds = new Set(moving.map(item => item.id))
    setMovingCards(movingIds)
    gestureRef.current = {
      kind: 'drag',
      pointerId: event.pointerId,
      startClient: { x: event.clientX, y: event.clientY },
      latest: { x: event.clientX, y: event.clientY },
      moved: false,
      cardId: card.id,
      movingIds,
      startRects: new Map(moving.map(item => [item.id, { x: item.x, y: item.y, width: item.width, height: item.height }]))
    }
    try { rootRef.current?.focus({ preventScroll: true }) } catch { rootRef.current?.focus() }
  }, [capturePointer, overlayOpen, spaceHeld, tool])

  const beginCardResize = useCallback((event: ReactPointerEvent<HTMLElement>, card: CanvasCard) => {
    if (event.button !== 0 || tool !== 'select' || spaceHeld || overlayOpen) return
    event.stopPropagation()
    event.preventDefault()
    setSelectedCardId(card.id)
    setSelectedArrowId(null)
    if (event.pointerType === 'touch') touchRef.current.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    capturePointer(event.pointerId)
    setMovingCards(new Set([card.id]))
    gestureRef.current = {
      kind: 'resize',
      pointerId: event.pointerId,
      startClient: { x: event.clientX, y: event.clientY },
      latest: { x: event.clientX, y: event.clientY },
      moved: false,
      cardId: card.id,
      startRects: new Map([[card.id, { x: card.x, y: card.y, width: card.width, height: card.height }]])
    }
  }, [capturePointer, overlayOpen, spaceHeld, tool])

  const beginArrow = useCallback((event: ReactPointerEvent<HTMLElement>, card: CanvasCard, side: CanvasSide) => {
    if (event.button !== 0 || tool !== 'select' || spaceHeld || overlayOpen) return
    event.stopPropagation()
    event.preventDefault()
    setSelectedCardId(card.id)
    setSelectedArrowId(null)
    if (event.pointerType === 'touch') touchRef.current.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    capturePointer(event.pointerId)
    const point = worldPointFromClient({ x: event.clientX, y: event.clientY })
    gestureRef.current = {
      kind: 'arrow',
      pointerId: event.pointerId,
      startClient: { x: event.clientX, y: event.clientY },
      latest: { x: event.clientX, y: event.clientY },
      moved: false,
      cardId: card.id,
      fromSide: side
    }
    setTempArrow({ fromCardId: card.id, fromSide: side, point, toCardId: null, toSide: null })
  }, [capturePointer, overlayOpen, spaceHeld, tool, worldPointFromClient])

  // ─── Canvas keyboard & paste (scoped to this surface, never window-wide) ───

  const openLayout = useCallback((id: string) => {
    if (gestureRef.current || overlayOpenRef.current || !cardsRef.current.some(card => card.id === id)) return
    setSpaceHeld(false)
    setSelectedCardId(id); setSelectedArrowId(null)
    setEditingLayout({ boardId: boardRef.current.id, id })
  }, [])

  const onRootKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (overlayOpenRef.current || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (isEditableTarget(event.target)) return
    const target = event.target instanceof HTMLElement ? event.target : null
    if (!target || !event.currentTarget.contains(target)) return
    const focused = target.matches('.ln-canvas-card') ? target.dataset.cardId : undefined
    const cardId = focused ?? (target === rootRef.current ? selectedCardId : null)
    if (cardId && !gestureRef.current && !touchRef.current.pinch && !spaceHeld && tool === 'select') {
      if (focused && event.code === 'Space' && !event.altKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault()
        setSelectedCardId(focused); setSelectedArrowId(null)
        return
      }
      if (event.key === 'Enter' && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault()
        openLayout(cardId)
        return
      }
      const delta = canvasNudgeDelta(event)
      if (delta) {
        event.preventDefault()
        setSelectedCardId(cardId); setSelectedArrowId(null)
        updateActiveBoard(current => {
          const item = current.cards.find(row => row.id === cardId)
          if (!item) return current
          const cards = repositionCanvasCard(current.cards, cardId, { ...item, x: item.x + delta.x, y: item.y + delta.y })
          return cards ? { ...current, cards } : current
        })
        return
      }
    }
    if (event.code === 'Space') {
      if (isButtonTarget(event.target)) return
      event.preventDefault()
      setSpaceHeld(true)
      return
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      // Tabbing to a different card must never delete the previous selection.
      if (isButtonTarget(event.target) || gestureRef.current || (focused && focused !== selectedCardId) || event.repeat) return
      if (selectedArrowId) {
        event.preventDefault()
        deleteArrow(selectedArrowId)
        return
      }
      if (selectedCardId) {
        event.preventDefault()
        deleteCard(selectedCardId)
      }
      return
    }
    if (event.key === 'Escape') {
      if (focused) rootRef.current?.focus({ preventScroll: true })
      setSelectedCardId(null)
      setSelectedArrowId(null)
    }
  }

  const onRootKeyUp = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.code === 'Space') setSpaceHeld(false)
  }

  const onRootPaste = (event: ReactClipboardEvent<HTMLElement>) => {
    // Dialogs live in document.body portals and inputs own their own paste; only an
    // image pasted onto a focused canvas surface becomes a card.
    if (overlayOpenRef.current || isEditableTarget(event.target)) return
    const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'))
    if (files.length === 0) return
    event.preventDefault()
    void addImageFiles(files)
  }

  const onUploadChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []).filter(file => file.type.startsWith('image/'))
    event.target.value = ''
    void addImageFiles(files)
  }

  const onDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDropActive(false)
    const files = Array.from(event.dataTransfer?.files ?? []).filter(file => file.type.startsWith('image/'))
    if (files.length === 0) return
    void addImageFiles(files, worldPointFromClient({ x: event.clientX, y: event.clientY }))
  }

  // ─── Board file export/import ───

  const exportPng = useCallback(() => {
    if (exporting) return
    setExporting(true)
    const current = boardRef.current
    void renderCanvasBoardPng(current, theme, { imagePlaceholder: tRef.current('图片未能加载') })
      .then(blob => downloadBlob(blob, `${safeFileName(current.name)}.png`))
      .catch((error: unknown) => setNotice({
        tone: 'error',
        text: tRef.current(error instanceof Error ? error.message : '导出图片失败，请稍后再试。')
      }))
      .finally(() => setExporting(false))
  }, [exporting, theme])

  const exportJson = useCallback(() => {
    try {
      const current = workspaceRef.current
      // The active board's stored viewport can lag the live one between saves;
      // export the view the user is actually looking at.
      const boards = current.boards.map(item => (item.id === current.activeBoardId ? { ...item, viewport: viewportRef.current } : item))
      const text = serializeCanvasDocument({
        boards,
        activeBoardId: current.activeBoardId,
        viewport: viewportRef.current
      }, true)
      downloadBlob(new Blob([text], { type: 'application/json' }), 'infinite-canvas.json')
      setNotice({ tone: 'info', text: tRef.current('已导出画板 JSON，可作为本机备份。') })
    } catch {
      setNotice({ tone: 'error', text: tRef.current('导出画板 JSON 失败，请稍后再试。') })
    }
  }, [])

  const onJsonChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > 32 * 1024 * 1024) {
      setNotice({ tone: 'error', text: tRef.current('画板文件太大，无法导入。') })
      return
    }
    void file.text().then(text => {
      try {
        const imported = parseCanvasDocument(text)
        const merged = mergeImportedDocument(workspaceRef.current, imported)
        if (merged.added === 0) {
          setNotice({ tone: 'error', text: tRef.current('画板数量已达上限，没有导入新的画板。') })
          return
        }
        // Keep the view the user was already looking at; an import must not
        // yank the canvas to a different part of the world.
        const boards = merged.boards.map(board => (board.id === merged.activeBoardId ? { ...board, viewport: viewportRef.current } : board))
        setWorkspace({ boards, activeBoardId: merged.activeBoardId })
        paintViewport()
        setSelectedCardId(null)
        setSelectedArrowId(null)
        setTeaching(null)
        setNotice({
          tone: merged.added < imported.boards.length ? 'error' : 'info',
          text: merged.added < imported.boards.length
            ? tRef.current('画板数量已达上限，只导入了 {0} 个画板。', merged.added)
            : tRef.current('已导入 {0} 个画板。', merged.added)
        })
      } catch (error) {
        setNotice({
          tone: 'error',
          text: tRef.current(error instanceof Error ? error.message : '画板文件无法导入。')
        })
      }
    }).catch(() => setNotice({ tone: 'error', text: tRef.current('画板文件无法读取。') }))
  }

  const openTeaching = useCallback(() => {
    const ids: string[] = []
    if (selectedCardId) ids.push(`card:${selectedCardId}`)
    if (selectedArrowId) ids.push(`arrow:${selectedArrowId}`)
    setTeaching({ client: environment.client, ids })
  }, [environment.client, selectedArrowId, selectedCardId])

  const selectedArrow = board.arrows.find(arrow => arrow.id === selectedArrowId) ?? null
  const cardById = useMemo(() => new Map(board.cards.map(card => [card.id, card])), [board.cards])
  const visibleCards = useMemo(() => showAll ? board.cards : board.cards.filter(card =>
    card.id === selectedCardId || card.id === focusedCardId || movingCards?.has(card.id) ||
    card.id === tempArrow?.fromCardId || card.id === tempArrow?.toCardId ||
    card.id === selectedArrow?.from.cardId || card.id === selectedArrow?.to.cardId ||
    card.id === previewCard?.id || card.id === referenceCard?.id ||
    intersects(bounds, card.x, card.y, card.x + card.width, card.y + card.height)
  ), [board.cards, bounds, focusedCardId, movingCards, previewCard?.id, referenceCard?.id, selectedArrow,
    selectedCardId, showAll, tempArrow?.fromCardId, tempArrow?.toCardId])
  // Endpoint visibility alone is insufficient: a curve or its label can cross
  // the viewport while BOTH cards are offscreen. Hulls are conservative.
  const arrowShapes = useMemo(() => board.arrows.flatMap(arrow => {
    const from = cardById.get(arrow.from.cardId)
    const to = cardById.get(arrow.to.cardId)
    if (!from || !to) return []
    const geometry = arrowGeometry(from, arrow.from.side, to, arrow.to.side)
    const { start, c1, c2, end } = geometry
    return [{
      arrow, geometry,
      left: Math.min(start.x, c1.x, c2.x, end.x) - 16,
      right: Math.max(start.x, c1.x, c2.x, end.x) + 16,
      top: Math.min(start.y, c1.y, c2.y, end.y) - 16,
      bottom: Math.max(start.y, c1.y, c2.y, end.y) + 16
    }]
  }), [board.arrows, cardById])
  const visibleArrows = useMemo(() => showAll ? arrowShapes : arrowShapes.filter(shape => {
    const { arrow, geometry: { label } } = shape
    return arrow.id === selectedArrowId || intersects(bounds, shape.left, shape.top, shape.right, shape.bottom) ||
      (!!arrow.label && intersects(bounds, label.x - arrow.label.length * 16, label.y - 16,
        label.x + arrow.label.length * 16, label.y + 16))
  }), [arrowShapes, bounds, selectedArrowId, showAll])
  const selectedArrowGeometry = useMemo(() => {
    if (!selectedArrow) return null
    const from = cardById.get(selectedArrow.from.cardId)
    const to = cardById.get(selectedArrow.to.cardId)
    return from && to ? arrowGeometry(from, selectedArrow.from.side, to, selectedArrow.to.side) : null
  }, [selectedArrow, cardById])
  const selectedArrowLabelPosition = selectedArrowGeometry ? worldToScreen(viewportRef.current, selectedArrowGeometry.label) : null

  const cardHandlers = useMemo(() => ({
    onLayout: openLayout,
    onStartDrag: beginCardDrag,
    onStartResize: beginCardResize,
    onStartArrow: beginArrow,
    onUpdate: updateCard,
    onCopy: duplicateCard,
    onDelete: deleteCard,
    onPreview: openPreview,
    onDownload: downloadCardImage,
    onRefine: refineImage,
    onFocus: focusImageCard
  }), [beginArrow, beginCardDrag, beginCardResize, deleteCard, downloadCardImage, duplicateCard, focusImageCard, openLayout, openPreview, refineImage, updateCard])

  return (
    <section
      ref={rootRef}
      className="ln-canvas"
      data-theme={theme}
      data-tool={tool}
      data-connecting={tempArrow ? 'true' : undefined}
      data-panning={panning ? 'true' : undefined}
      data-space={spaceHeld ? 'true' : undefined}
      data-drop-active={dropActive ? 'true' : undefined}
      tabIndex={0}
      aria-label={t('无限画布')}
      onPointerDownCapture={() => { suppressClickRef.current = false }}
      onKeyDown={onRootKeyDown}
      onKeyUp={onRootKeyUp}
      onBlur={() => setSpaceHeld(false)}
      onPaste={onRootPaste}
    >
      <header className="ln-canvas-topbar">
        <button type="button" className="ln-canvas-back" aria-label={t('返回对话')} onClick={() => {
          onBackToThreads?.()
          window.dispatchEvent(new CustomEvent('loom:open-threads'))
        }}><span aria-hidden="true">←</span>{t('对话')}</button>
        <div className="ln-canvas-identity">
          <span className="ln-canvas-mark" aria-hidden="true"><Icon name="canvas" size={17} /></span>
          <strong>{t('无限画布')}</strong>
        </div>
        <div className="ln-canvas-boards" role="tablist" aria-label={t('画板')}>
          {workspace.boards.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              className="ln-canvas-board-tab"
              aria-selected={item.id === board.id}
              onClick={() => switchBoard(item.id)}
              onDoubleClick={() => { switchBoard(item.id); setRenameDraft(item.name); setRenameOpen(true) }}
            >
              {item.name}
            </button>
          ))}
        </div>
        <button type="button" className="ln-canvas-board-add" aria-label={t('新建画板')} title={t('新建画板')} onClick={createNewBoard}>
          <Icon name="plus" size={15} />
        </button>
        <div className="ln-canvas-board-actions">
          <Menu.Root open={menu === 'boards'} onOpenChange={open => setMenu(open ? 'boards' : null)}>
            <Menu.Trigger asChild><button type="button" className="ln-canvas-quiet" aria-label={t('画板操作')}><Icon name="more" size={17}/></button></Menu.Trigger>
            <Menu.Portal><div className="ln-portal" data-theme={theme}>
              <Menu.Content className="ln-choice-menu" align="end" sideOffset={6} collisionPadding={8}>
                <Menu.Item className="ln-choice-item" onSelect={openRenameBoard}>{t('重命名画板')}</Menu.Item>
                <Menu.CheckboxItem className="ln-choice-item" checked={showAll} onCheckedChange={checked => setShowAll(checked === true)}>
                  {showAllLabel}<Menu.ItemIndicator><Icon name="check" size={14}/></Menu.ItemIndicator>
                </Menu.CheckboxItem>
                <Menu.Item className="ln-choice-item is-danger" onSelect={() => setDeleteBoardOpen(true)}>{t('删除画板')}</Menu.Item>
              </Menu.Content>
            </div></Menu.Portal>
          </Menu.Root>
        </div>
      </header>

      <div
        ref={surfaceRef}
        onFocusCapture={event => setFocusedCardId(event.target.closest<HTMLElement>('[data-card-id]')?.dataset.cardId ?? null)}
        onBlurCapture={() => setFocusedCardId(null)}
        className="ln-canvas-stage"
        data-panning={panning ? 'true' : undefined}
        data-drop-active={dropActive ? 'true' : undefined}
        onPointerDown={onSurfacePointerDown}
        onPointerMove={onSurfacePointerMove}
        onPointerUp={onSurfacePointerUp}
        onPointerCancel={onSurfacePointerCancel}
        onAuxClick={event => event.preventDefault()}
        onContextMenu={event => event.preventDefault()}
        onDragOver={event => { event.preventDefault(); setDropActive(true) }}
        onDragLeave={() => setDropActive(false)}
        onDrop={onDrop}
      >
        <div ref={worldRef} className="ln-canvas-world" style={{ transform: `translate3d(${boot.viewport.x}px, ${boot.viewport.y}px, 0) scale(${boot.viewport.zoom})` }}>
          {visibleCards.map(card => (
            <CardView
              key={card.id}
              card={card}
              selected={card.id === selectedCardId}
              arrowTarget={tempArrow?.toCardId === card.id}
              {...cardHandlers}
            />
          ))}
          <svg className="ln-canvas-arrows" width="1" height="1" aria-hidden="true">
            {visibleArrows.map(({ arrow, geometry }) => {
              const path = arrowPathData(geometry)
              const selected = arrow.id === selectedArrowId
              return (
                <g
                  key={arrow.id}
                  className="ln-canvas-arrow"
                  data-selected={selected ? 'true' : undefined}
                  onPointerDown={event => {
                    if (event.button !== 0) return
                    event.stopPropagation()
                    setSelectedArrowId(arrow.id)
                    setSelectedCardId(null)
                  }}
                >
                  <path d={path} className="ln-canvas-arrow-hit" aria-hidden="true" />
                  <path d={path} className="ln-canvas-arrow-line" aria-hidden="true" />
                  <polygon className="ln-canvas-arrow-head" points={arrowHeadPoints(geometry).map(point => `${point.x},${point.y}`).join(' ')} aria-hidden="true" />
                  {arrow.label && <text className="ln-canvas-arrow-label" x={geometry.label.x} y={geometry.label.y}>{arrow.label}</text>}
                </g>
              )
            })}
            {tempArrow && (() => {
              const from = cardById.get(tempArrow.fromCardId)
              if (!from) return null
              const target = tempArrow.toCardId ? cardById.get(tempArrow.toCardId) : null
              const path = target && tempArrow.toSide
                ? arrowPathData(arrowGeometry(from, tempArrow.fromSide, target, tempArrow.toSide))
                : `M ${from.x + from.width / 2} ${from.y + from.height / 2} L ${tempArrow.point.x} ${tempArrow.point.y}`
              return <path className="ln-canvas-arrow-temp" d={path} aria-hidden="true" />
            })()}
          </svg>
          <svg className="ln-canvas-overlay" width="1" height="1" aria-hidden="true">
            {guides.map((guide, index) => (
              guide.axis === 'x'
                ? <line key={index} className="ln-canvas-guide" x1={guide.at} y1={guide.from} x2={guide.at} y2={guide.to} />
                : <line key={index} className="ln-canvas-guide" x1={guide.from} y1={guide.at} x2={guide.to} y2={guide.at} />
            ))}
          </svg>
        </div>

        {selectedArrow && selectedArrowLabelPosition && !panning && (
          <div
            className="ln-canvas-arrow-editor"
            style={{ left: selectedArrowLabelPosition.x, top: selectedArrowLabelPosition.y }}
            onPointerDown={event => event.stopPropagation()}
          >
            <input
              className="ln-canvas-arrow-input"
              aria-label={t('箭头标签')}
              placeholder={t('加个短标签')}
              maxLength={CANVAS_MAX_ARROW_LABEL}
              value={selectedArrow.label}
              onChange={event => updateArrowLabel(selectedArrow.id, event.target.value)}
            />
            <button type="button" className="ln-canvas-arrow-delete" aria-label={t('删除箭头')} title={t('删除箭头')} onClick={() => deleteArrow(selectedArrow.id)}>
              <Icon name="close" size={13} />
            </button>
          </div>
        )}

        {notice && (
          <div className={`ln-canvas-notice is-${notice.tone}`} role={notice.tone === 'error' ? 'alert' : 'status'}>
            <span>{notice.text}</span>
            <button type="button" aria-label={t('关闭提示')} onClick={() => setNotice(null)}><Icon name="close" size={13} /></button>
          </div>
        )}

        {dropActive && <div className="ln-canvas-drop-hint" aria-hidden="true">{t('松开即可把图片放到画布上')}</div>}

        <div className="ln-canvas-dock" role="toolbar" aria-label={t('画布工具')}>
          <button type="button" className="ln-canvas-tool" aria-label={t('选择')} aria-pressed={tool === 'select'} data-active={tool === 'select'} onClick={() => setTool('select')}>
            <span className="ln-canvas-tool-glyph" aria-hidden="true">↖</span><span className="ln-canvas-tool-label">{t('选择')}</span>
          </button>
          <button type="button" className="ln-canvas-tool" aria-label={t('抓手')} aria-pressed={tool === 'hand'} data-active={tool === 'hand'} onClick={() => setTool('hand')}>
            <Icon name="hand" size={16} /><span className="ln-canvas-tool-label">{t('抓手')}</span>
          </button>
          <span className="ln-canvas-dock-divider" aria-hidden="true" />
          <button type="button" className="ln-canvas-tool" onClick={addNote} aria-label={t('新建便签')}>
            <Icon name="plus" size={16} /><span className="ln-canvas-tool-label">{t('便签')}</span>
          </button>
          <button type="button" className="ln-canvas-tool" onClick={addGroup} aria-label={t('新建分组')}>
            <Icon name="board" size={16} /><span className="ln-canvas-tool-label">{t('分组')}</span>
          </button>
          <button type="button" className="ln-canvas-tool" onClick={() => uploadInputRef.current?.click()} aria-label={t('上传图片')}>
            <Icon name="image" size={16} /><span className="ln-canvas-tool-label">{t('传图')}</span>
          </button>
          <button type="button" className="ln-canvas-tool is-accent" onClick={() => { setReferenceCard(null); setAiOpen(true) }} aria-label={t('AI 生图')}>
            <Icon name="sparkle" size={16} /><span className="ln-canvas-tool-label">{t('AI 生图')}</span>
          </button>
          <span className="ln-canvas-dock-divider" aria-hidden="true" />
          <button type="button" className="ln-canvas-tool is-square" aria-label={t('缩小')} onClick={() => zoomTo(viewportRef.current.zoom / 1.25)}>
            <Icon name="minus" size={15} />
          </button>
          <button type="button" className="ln-canvas-tool is-zoom" aria-label={t('重置为 100%')} title={t('重置为 100%')} onClick={() => zoomTo(1)}>
            {t('{0}%', zoomPercent)}
          </button>
          <button type="button" className="ln-canvas-tool is-square" aria-label={t('放大')} onClick={() => zoomTo(viewportRef.current.zoom * 1.25)}>
            <Icon name="plus" size={15} />
          </button>
          <button type="button" className="ln-canvas-tool" onClick={fitAll} aria-label={t('适应全图')}>
            <Icon name="expand" size={15} /><span className="ln-canvas-tool-label">{t('适应全图')}</span>
          </button>
          <button type="button" className="ln-canvas-tool" onClick={openTeaching} aria-label={t('技能教学')}>
            <Icon name="bulb" size={16} /><span className="ln-canvas-tool-label">{t('教学')}</span>
          </button>
          <span className="ln-canvas-dock-divider" aria-hidden="true" />
          <Menu.Root open={menu === 'files'} onOpenChange={open => setMenu(open ? 'files' : null)}>
            <Menu.Trigger asChild><button type="button" className="ln-canvas-tool is-square" aria-label={t('更多操作')}><Icon name="more" size={17}/></button></Menu.Trigger>
            <Menu.Portal><div className="ln-portal" data-theme={theme}>
              <Menu.Content className="ln-choice-menu" side="top" align="end" sideOffset={8} collisionPadding={8}>
                <Menu.Item className="ln-choice-item" onSelect={exportPng} disabled={exporting}><Icon name="download" size={15}/>{t('下载高清 PNG')}</Menu.Item>
                <Menu.Item className="ln-choice-item" onSelect={exportJson}><Icon name="download" size={15}/>{t('导出画板 JSON')}</Menu.Item>
                <Menu.Item className="ln-choice-item" onSelect={() => jsonInputRef.current?.click()}><Icon name="attach" size={15}/>{t('导入画板 JSON')}</Menu.Item>
              </Menu.Content>
            </div></Menu.Portal>
          </Menu.Root>
        </div>
      </div>

      <input ref={uploadInputRef} className="ln-canvas-hidden-input" type="file" accept="image/*" multiple onChange={onUploadChange} aria-hidden="true" tabIndex={-1} />
      <input ref={jsonInputRef} className="ln-canvas-hidden-input" type="file" accept="application/json,.json" onChange={onJsonChange} aria-hidden="true" tabIndex={-1} />

      {layoutCard && <CardLayoutDialog key={layoutCard.id} theme={theme} board={board} card={layoutCard}
        onClose={() => setEditingLayout(null)} onApply={(cards, arrow) => {
          updateActiveBoard(current => current.id !== board.id || current.cards !== board.cards || current.arrows !== board.arrows
            ? current : { ...current, cards, arrows: arrow ? [...current.arrows, arrow] : current.arrows })
          const moved = cards.find(item => item.id === layoutCard.id)
          if (moved) {
            const size = surfaceSize(), point = worldToScreen(viewportRef.current, rectCenter(moved))
            if (point.x < 0 || point.x > size.width || point.y < 0 || point.y > size.height) {
              applyViewport(focusCardViewport(moved, size.width, size.height))
            }
          }
          setEditingLayout(null)
        }}/>}

      <ConfirmDialog
        open={deleteBoardOpen}
        theme={theme}
        title={t('删除画板')}
        description={t('“{0}”里的所有卡片和箭头都会删除，且无法撤销。', board.name)}
        danger
        confirmLabel={t('删除画板')}
        onCancel={() => setDeleteBoardOpen(false)}
        onConfirm={confirmDeleteBoard}
      />

      <SurfaceDialog open={renameOpen} theme={theme} title={t('重命名画板')} onClose={() => setRenameOpen(false)}>
        <form className="ln-canvas-form" onSubmit={event => { event.preventDefault(); confirmRenameBoard() }}>
          <label className="ln-canvas-field">
            <span>{t('画板名称')}</span>
            <input
              data-dialog-initial-focus aria-label={t('画板名称')}
              value={renameDraft}
              maxLength={CANVAS_MAX_BOARD_NAME}
              autoFocus
              onChange={event => setRenameDraft(event.target.value)}
            />
          </label>
          <footer className="ln-canvas-form-actions">
            <button type="button" className="ln-canvas-quiet" onClick={() => setRenameOpen(false)}>{t('取消')}</button>
            <button type="submit" className="ln-canvas-primary">{t('保存')}</button>
          </footer>
        </form>
      </SurfaceDialog>

      {teachingOpen && (
        <Suspense fallback={null}>
          <CanvasTeaching
            key={board.id}
            open
            theme={theme}
            board={board}
            initialSelectedIds={teaching.ids}
            onClose={() => setTeaching(null)}
          />
        </Suspense>
      )}

      {previewCard && (
        <SurfaceDialog
          open
          theme={theme}
          title={t('查看图片')}
          description={previewCard.prompt || undefined}
          onClose={() => setPreviewCard(null)}
          className="ln-canvas-preview-dialog"
        >
          <div className="ln-canvas-preview-media">
            <img src={previewCard.image} alt={previewCard.prompt || t('画布图片')} />
          </div>
          <footer className="ln-canvas-form-actions">
            <button type="button" className="ln-canvas-quiet" onClick={() => downloadCardImage(previewCard)}>{t('下载')}</button>
            <button type="button" className="ln-canvas-quiet" onClick={() => { setPreviewCard(null); refineImage(previewCard) }}>{t('以此图微调')}</button>
            <button type="button" className="ln-canvas-quiet" onClick={() => { setPreviewCard(null); focusImageCard(previewCard) }}>{t('缩放到这张图')}</button>
            <button type="button" className="ln-canvas-primary" onClick={() => setPreviewCard(null)}>{t('关闭窗口')}</button>
          </footer>
        </SurfaceDialog>
      )}

      {aiOpen && (
        <CanvasAiDialog
          key={referenceCard?.id ?? 'new-image'}
          theme={theme}
          client={environment.client}
          reference={referenceCard}
          onClose={() => setAiOpen(false)}
          onGenerated={(image, prompt) => {
            const center = viewportCenterWorld()
            addImageAt(image, prompt, { x: center.x - 160, y: center.y - 120 })
            setAiOpen(false)
            setReferenceCard(null)
            setNotice({ tone: 'info', text: t('图片已放到画布中央。') })
          }}
        />
      )}
    </section>
  )
}

// ─── Card surface ───

function CardLayoutDialog({ theme, board, card, onClose, onApply }: {
  theme: InfiniteCanvasTheme; board: CanvasBoard; card: CanvasCard
  onClose(): void; onApply(cards: CanvasCard[], arrow?: CanvasArrow): void
}) {
  const t = useUiText()
  const [error, setError] = useState('')
  const [targetId, setTargetId] = useState('')
  const fields = [
    ['x', t('横坐标'), -CANVAS_MAX_COORD, CANVAS_MAX_COORD], ['y', t('纵坐标'), -CANVAS_MAX_COORD, CANVAS_MAX_COORD],
    ['width', t('卡片宽度'), Math.min(card.width, CANVAS_MIN_CARD_WIDTH), CANVAS_MAX_CARD_SIZE],
    ['height', t('卡片高度'), Math.min(card.height, CANVAS_MIN_CARD_HEIGHT), CANVAS_MAX_CARD_SIZE]
  ] as const
  return <SurfaceDialog open theme={theme} title={t('调整卡片')} description={cardAriaLabel(t, card)}
    className="ln-canvas-ai-dialog" onClose={onClose}>
    <form className="ln-canvas-form" onSubmit={event => {
      event.preventDefault()
      const values = new FormData(event.currentTarget)
      const number = (name: string) => Number(values.get(name) || Number.NaN)
      const cards = repositionCanvasCard(board.cards, card.id, {
        x: number('x'), y: number('y'), width: number('width'), height: number('height')
      })
      if (!cards) { setError(t('位置或尺寸超出画板范围')); return }
      const to = targetId
      if (!to) { onApply(cards); return }
      const from = cards.find(row => row.id === card.id)!
      const target = cards.find(row => row.id === to && row.id !== card.id)
      if (!target) { setError(t('请选择另一张卡片')); return }
      if (board.arrows.length >= CANVAS_MAX_ARROWS) { setError(t('这个画板的箭头数量已达上限。')); return }
      onApply(cards, { id: newCanvasId('arrow'), label: '',
        from: { cardId: from.id, side: nearestSide(from, rectCenter(target)) },
        to: { cardId: target.id, side: nearestSide(target, rectCenter(from)) } })
    }}>
      <div className="ln-canvas-coordinates">
        {fields.map(([key, label, min, max]) => <label key={key} className="ln-canvas-field">
          <span>{label}</span><input data-dialog-initial-focus={key === 'x' ? true : undefined} type="number" name={key} defaultValue={card[key]} min={min} max={max} step="any" required/>
        </label>)}
      </div>
      {board.cards.length > 1 && <div className="ln-canvas-field">
        <span>{t('添加连线到')}</span>
        <ChoiceMenu theme={theme} label={t('添加连线到')} value={targetId} onChange={setTargetId}
          choices={[{ value: '', label: t('不添加连线') }, ...board.cards.flatMap((item, index) => item.id === card.id
            ? [] : [{ value: item.id, label: `${index + 1} · ${cardAriaLabel(t, item)}` }])]}/>
      </div>}
      {error && <FormMessage error>{error}</FormMessage>}
      <footer className="ln-canvas-form-actions">
        <button type="button" className="ln-canvas-quiet" onClick={onClose}>{t('取消')}</button>
        <button type="submit" className="ln-canvas-primary">{t('保存')}</button>
      </footer>
    </form>
  </SurfaceDialog>
}

interface CardViewProps {
  onLayout(id: string): void
  card: CanvasCard
  selected: boolean
  arrowTarget: boolean
  onStartDrag(event: ReactPointerEvent<HTMLElement>, card: CanvasCard): void
  onStartResize(event: ReactPointerEvent<HTMLElement>, card: CanvasCard): void
  onStartArrow(event: ReactPointerEvent<HTMLElement>, card: CanvasCard, side: CanvasSide): void
  onUpdate(id: string, patch: CanvasCardPatch): void
  onCopy(id: string): void
  onDelete(id: string): void
  onPreview(card: CanvasImageCard): void
  onDownload(card: CanvasImageCard): void
  onRefine(card: CanvasImageCard): void
  onFocus(card: CanvasImageCard): void
}

const CardView = memo(function CardView(props: CardViewProps) {
  const { card, selected, arrowTarget } = props
  const t = useUiText()
  const style: CSSProperties = {
    transform: `translate3d(${card.x}px, ${card.y}px, 0)`,
    width: card.width,
    height: card.height
  }
  return (
    <article
      className={`ln-canvas-card is-${card.kind}${selected ? ' is-selected' : ''}${arrowTarget ? ' is-arrow-target' : ''}`}
      data-card-id={card.id}
      tabIndex={0}
      aria-description={t('方向键移动，按住 Shift 加大步长，回车调整位置、大小或连线')}
      data-kind={card.kind}
      data-color={'color' in card ? card.color : undefined}
      style={style}
      onPointerDown={event => props.onStartDrag(event, card)}
      aria-label={cardAriaLabel(t, card)}
    >
      {card.kind === 'group' && (
        <div className="ln-canvas-card-head">
          <input
            className="ln-canvas-card-title"
            aria-label={t('分组标题')}
            placeholder={t('分组')}
            value={card.title}
            maxLength={CANVAS_MAX_CARD_TITLE}
            onChange={event => props.onUpdate(card.id, { title: event.target.value })}
          />
        </div>
      )}
      {card.kind === 'note' && (
        <>
          <div className="ln-canvas-card-head">
            <input
              className="ln-canvas-card-title"
              aria-label={t('便签标题')}
              placeholder={t('标题')}
              value={card.title}
              maxLength={CANVAS_MAX_CARD_TITLE}
              onChange={event => props.onUpdate(card.id, { title: event.target.value })}
            />
          </div>
          <textarea
            className="ln-canvas-note-text"
            aria-label={t('便签正文')}
            placeholder={t('写点什么…')}
            value={card.text}
            maxLength={CANVAS_MAX_CARD_TEXT}
            onChange={event => props.onUpdate(card.id, { text: event.target.value })}
          />
        </>
      )}
      {card.kind === 'image' && (
        <>
          <img
            className="ln-canvas-image"
            src={card.image}
            alt={card.prompt || t('画布图片')}
            draggable={false}
            onClick={() => props.onPreview(card)}
          />
          <div className="ln-canvas-image-bar">
            <span className="ln-canvas-image-prompt" title={card.prompt}>{card.prompt || t('AI 图片')}</span>
            <div className="ln-canvas-image-tools">
              <button type="button" aria-label={t('查看大图')} title={t('查看大图')} onClick={() => props.onPreview(card)}><Icon name="image" size={14} /></button>
              <button type="button" aria-label={t('下载图片')} title={t('下载图片')} onClick={() => props.onDownload(card)}><Icon name="download" size={14} /></button>
              <button type="button" aria-label={t('以此图微调')} title={t('以此图微调')} onClick={() => props.onRefine(card)}><Icon name="sparkle" size={14} /></button>
              <button type="button" aria-label={t('缩放到这张图')} title={t('缩放到这张图')} onClick={() => props.onFocus(card)}><Icon name="expand" size={14} /></button>
              <button type="button" aria-label={t('删除图片')} title={t('删除图片')} onClick={() => props.onDelete(card.id)}><Icon name="close" size={14} /></button>
            </div>
          </div>
        </>
      )}
      {selected && 'color' in card && (
        <div className="ln-canvas-colors" role="group" aria-label={t('颜色')}>
          {CANVAS_COLORS.map(color => (
            <button
              key={color}
              type="button"
              className="ln-canvas-color"
              data-color={color}
              aria-label={colorLabel(t, color)}
              aria-pressed={card.color === color}
              onClick={() => props.onUpdate(card.id, { color })}
            />
          ))}
        </div>
      )}
      {selected && (
        <div className="ln-canvas-card-actions">
          <button type="button" aria-label={t('调整卡片')} title={t('调整卡片')} onClick={() => props.onLayout(card.id)}><Icon name="settings" size={14} /></button>
          <button type="button" aria-label={t('复制卡片')} title={t('复制卡片')} onClick={() => props.onCopy(card.id)}><Icon name="copy" size={14} /></button>
          <button type="button" aria-label={t('删除卡片')} title={t('删除卡片')} onClick={() => props.onDelete(card.id)}><Icon name="close" size={14} /></button>
        </div>
      )}
      {CANVAS_SIDES.map(side => (
        <button
          key={side}
          type="button"
          className="ln-canvas-anchor"
          data-side={side}
          aria-label={t('从{0}边拉出箭头', sideLabel(t, side))}
          title={t('拖到另一张卡片上连一条线')}
          onPointerDown={event => props.onStartArrow(event, card, side)}
          onClick={event => { if (event.detail === 0) props.onLayout(card.id) }}
        />
      ))}
      <button
        type="button"
        className="ln-canvas-resize"
        aria-label={t('调整卡片大小')}
        title={t('拖动调整大小')}
        onPointerDown={event => props.onStartResize(event, card)}
        onClick={event => { if (event.detail === 0) props.onLayout(card.id) }}
      />
    </article>
  )
})

function cardAriaLabel(t: UiText, card: CanvasCard): string {
  if (card.kind === 'note') return card.title ? t('便签：{0}', card.title) : t('便签')
  if (card.kind === 'group') return card.title ? t('分组：{0}', card.title) : t('分组')
  return card.prompt ? t('图片：{0}', card.prompt.slice(0, 40)) : t('图片')
}

// ─── AI surface ───

interface CanvasAiDialogProps {
  theme: InfiniteCanvasTheme
  client: BusinessEnvironment['client']
  reference: CanvasImageCard | null
  onClose(): void
  onGenerated(image: string, prompt: string): void
}

/** One provider read per client object, shared across dialog remounts (StrictMode included). */
const providerBaseUrlCache = new WeakMap<object, Promise<string>>()
function providerBaseUrlFor(client: BusinessEnvironment['client']): Promise<string> {
  const cached = providerBaseUrlCache.get(client)
  if (cached) return cached
  const request = client.request<PiModelProviderSettings>('pi.modelProvider.get', {})
    .then(next => next.baseUrl ?? '')
    .catch(() => '')
  providerBaseUrlCache.set(client, request)
  return request
}

function CanvasAiDialog({ theme, client, reference, onClose, onGenerated }: CanvasAiDialogProps) {
  const t = useUiText()
  const tRef = useRef(t)
  tRef.current = t
  const storage = useMemo(() => canvasLocalStorage(), [])
  const [config, setConfig] = useState<CanvasAiConfig>(() => readCanvasAiConfig(storage))
  const configRef = useRef(config)
  configRef.current = config
  const [prompt, setPrompt] = useState('')
  const [referenceImage, setReferenceImage] = useState<string | null>(reference?.image ?? null)
  const [showKey, setShowKey] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const baseUrlTouchedRef = useRef(false)
  const providerRequestedRef = useRef(false)
  const abortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  const latestConfigRef = useRef(config)
  latestConfigRef.current = config
  const referenceInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
      // A panel closed within the debounce window still keeps the typed config.
      try { writeCanvasAiConfig(storage, latestConfigRef.current) } catch { /* best effort */ }
    }
  }, [storage])

  // Persist only the AI form (never the board) after the user pauses typing.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        writeCanvasAiConfig(storage, config)
      } catch {
        setError(tRef.current('本机存储空间不足，AI 配置没有保存。'))
      }
    }, 300)
    return () => window.clearTimeout(timer)
  }, [config, storage])

  // First open reads the provider's display base URL. Failure is deliberately quiet.
  // This path never writes a Key: a cleared Key must stay cleared, and an endpoint
  // edit must not inherit credentials from a previous target.
  useEffect(() => {
    if (providerRequestedRef.current) return
    providerRequestedRef.current = true
    void providerBaseUrlFor(client).then(baseUrl => {
      if (!mountedRef.current || !baseUrl || baseUrlTouchedRef.current) return
      setConfig(current => (current.baseUrl.trim() ? current : { ...current, baseUrl }))
    })
  }, [client])

  const clearKey = () => {
    const next: CanvasAiConfig = { ...configRef.current, apiKey: '' }
    setShowKey(false)
    setConfig(next)
    try {
      writeCanvasAiConfig(storage, next)
    } catch {
      setError(tRef.current('本机存储空间不足，AI 配置没有保存。'))
    }
  }

  const changeBaseUrl = (value: string) => {
    baseUrlTouchedRef.current = true
    setConfig(current => ({
      ...current,
      baseUrl: value,
      // Credentials belong to one endpoint. Editing the endpoint to another origin
      // clears the old Key instead of sending it to a new service.
      apiKey: sameEndpointOrigin(current.baseUrl, value) ? current.apiKey : ''
    }))
    setError(null)
  }

  const addReferenceFile = async (file: File | null) => {
    if (!file) return
    try {
      const raw = await canvasImageData(file)
      if (!isSafeImageDataUrl(raw)) throw new Error('只支持 PNG、JPEG 或 WebP 图片。')
      setReferenceImage(await compactCanvasImageDataUrl(raw))
      setError(null)
    } catch (nextError) {
      setError(tRef.current(nextError instanceof Error ? nextError.message : '参考图无法读取，请换一张试试。'))
    }
  }

  const generate = async () => {
    if (busy) return
    const current = configRef.current
    const baseUrl = current.baseUrl.trim()
    const model = current.model.trim()
    const trimmedPrompt = prompt.trim()
    if (!baseUrl) { setError(tRef.current('先填写可用的服务地址。')); return }
    if (!model) { setError(tRef.current('先填写模型名称。')); return }
    if (!trimmedPrompt) { setError(tRef.current('先写下想生成的画面。')); return }
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    setError(null)
    try {
      const image = await generateCanvasImage({
        baseUrl,
        apiKey: current.apiKey.trim(),
        model,
        size: current.size,
        prompt: trimmedPrompt,
        ...(referenceImage ? { reference: referenceImage } : {}),
        signal: controller.signal
      })
      if (!mountedRef.current) return
      try { writeCanvasAiConfig(storage, current) } catch { /* the board still receives the image */ }
      onGenerated(image, trimmedPrompt)
    } catch (nextError) {
      if (!mountedRef.current) return
      const aborted = nextError instanceof Error && nextError.name === 'AbortError'
      setError(aborted ? tRef.current('已取消生成。') : tRef.current(nextError instanceof Error ? nextError.message : '生成失败，请稍后再试。'))
    } finally {
      if (mountedRef.current) setBusy(false)
      if (abortRef.current === controller) abortRef.current = null
    }
  }

  const close = () => {
    abortRef.current?.abort()
    onClose()
  }

  return (
    <SurfaceDialog
      open
      theme={theme}
      title={t('AI 生图')}
      description={t('用你自己的服务生成图片，配置只留在这台设备。')}
      onClose={close}
      className="ln-canvas-ai-dialog"
    >
      <form className="ln-canvas-ai" onSubmit={event => { event.preventDefault(); void generate() }}>
        <fieldset className="ln-canvas-ai-section" disabled={busy}>
          <legend>{t('连接')}</legend>
          <label className="ln-canvas-field">
            <span>{t('服务地址')}</span>
            <input
              data-dialog-initial-focus aria-label={t('服务地址')}
              value={config.baseUrl}
              spellCheck={false}
              autoComplete="off"
              placeholder="https://api.openai.com/v1"
              onChange={event => changeBaseUrl(event.target.value)}
            />
          </label>
          <label className="ln-canvas-field">
            <span>{t('API Key')}</span>
            <div className="ln-canvas-key-row">
              <input
                aria-label={t('API Key')}
                type={showKey ? 'text' : 'password'}
                value={config.apiKey}
                spellCheck={false}
                autoComplete="off"
                placeholder={t('粘贴 Key')}
                onChange={event => { const value = event.target.value; setConfig(current => ({ ...current, apiKey: value })); setError(null) }}
              />
              <button
                type="button"
                className="ln-canvas-quiet ln-canvas-eye"
                aria-label={showKey ? t('隐藏 Key') : t('显示 Key')}
                title={showKey ? t('隐藏 Key') : t('显示 Key')}
                onClick={() => setShowKey(value => !value)}
              >
                {showKey ? (
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m3 3 18 18M10.6 10.6a2 2 0 0 0 2.8 2.8" />
                    <path d="M9.4 5.3A10 10 0 0 1 12 5c5 0 9 4 10 7-.5 1.5-1.6 3-3 4.2M6.1 6.1C4.5 7.4 3.2 9.2 2 12c1 3 5 7 10 7 1.4 0 2.7-.3 3.9-.8" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>
              <button type="button" className="ln-canvas-quiet" aria-label={t('清空 Key')} onClick={clearKey}>
                {t('清空')}
              </button>
            </div>
          </label>
          <p className="ln-canvas-ai-hint">{t('Key 只保存在这台设备，不会写进画板或导出的文件；更换服务地址会自动清空。')}</p>
        </fieldset>

        <fieldset className="ln-canvas-ai-section" disabled={busy}>
          <legend>{t('图片')}</legend>
          <label className="ln-canvas-field">
            <span>{t('模型')}</span>
            <input
              aria-label={t('模型')}
              value={config.model}
              list="ln-canvas-ai-models"
              spellCheck={false}
              autoComplete="off"
              placeholder={t('模型名称')}
              onChange={event => { const value = event.target.value; setConfig(current => ({ ...current, model: value })); setError(null) }}
            />
            <datalist id="ln-canvas-ai-models">
              {CANVAS_AI_MODEL_CHOICES.map(model => <option key={model} value={model} />)}
            </datalist>
          </label>
          <div className="ln-canvas-field">
            <span>{t('尺寸')}</span>
            <ChoiceMenu theme={theme} disabled={busy} label={t('尺寸')} value={config.size}
              choices={CANVAS_IMAGE_SIZES.map(size => ({ value: size, label: size }))}
              onChange={value => { setConfig(current => ({ ...current, size: value as CanvasImageSize })); setError(null) }}/>
          </div>
          <label className="ln-canvas-field">
            <span>{t('画面描述')}</span>
            <textarea
              aria-label={t('画面描述')}
              value={prompt}
              maxLength={CANVAS_MAX_IMAGE_PROMPT}
              rows={4}
              placeholder={t('描述想生成的画面、风格和构图…')}
              onChange={event => { setPrompt(event.target.value); setError(null) }}
            />
          </label>
          <div className="ln-canvas-field">
            <span>{t('参考图（可选）')}</span>
            <div className="ln-canvas-ai-reference">
              {referenceImage
                ? <img src={referenceImage} alt={t('参考图')} />
                : <span className="ln-canvas-ai-reference-empty">{t('从画布上的图片微调，或选一张本地图片')}</span>}
              <div className="ln-canvas-ai-reference-actions">
                <button type="button" className="ln-canvas-quiet" onClick={() => referenceInputRef.current?.click()}>{t('选择参考图')}</button>
                {referenceImage && <button type="button" className="ln-canvas-quiet" onClick={() => setReferenceImage(null)}>{t('移除')}</button>}
              </div>
              <input
                ref={referenceInputRef}
                className="ln-canvas-hidden-input"
                type="file"
                accept="image/*"
                aria-hidden="true"
                tabIndex={-1}
                onChange={event => { const file = event.target.files?.[0] ?? null; event.target.value = ''; void addReferenceFile(file) }}
              />
            </div>
          </div>
        </fieldset>

        {error && <FormMessage error>{error}</FormMessage>}
        <footer className="ln-canvas-form-actions">
          <button type="button" className="ln-canvas-quiet" onClick={close}>{t('取消')}</button>
          {busy
            ? <button type="button" className="ln-canvas-primary" onClick={() => abortRef.current?.abort()}>{t('停止生成')}</button>
            : <button type="submit" className="ln-canvas-primary">{t('生成图片')}</button>}
        </footer>
      </form>
    </SurfaceDialog>
  )
}
