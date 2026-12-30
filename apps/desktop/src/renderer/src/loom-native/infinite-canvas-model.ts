/**
 * Pure model for the infinite canvas workspace: board/card/arrow shapes, viewport
 * geometry, alignment, safe persistence and the PNG renderer's layout math.
 *
 * The alignment helpers (`computeAlignment`, `snapToLattice`) are adapted from
 * codeg's `components/canvas/canvas-model.ts` (MIT) — the dot lattice and element
 * guides keep the same semantics here.
 *
 * Nothing in this module reaches the Host. Cards carry only what the user drew;
 * credentials live in a separate renderer-local key and are stripped by the
 * whitelist-based serializer below, so an exported board can never contain them.
 */

export const CANVAS_STORAGE_KEY = 'loom.infinite-canvas.v1'
export const CANVAS_AI_STORAGE_KEY = 'loom.infinite-canvas.ai.v1'
export const CANVAS_DOCUMENT_VERSION = 1

/** The dot lattice every card snaps to, in world units. */
export const CANVAS_DOT_GAP = 24
export const CANVAS_MIN_ZOOM = 0.15
export const CANVAS_MAX_ZOOM = 3
export const CANVAS_DEFAULT_ZOOM = 1

export const CANVAS_MAX_BOARDS = 24
export const CANVAS_MAX_CARDS = 400
export const CANVAS_MAX_ARROWS = 600
export const CANVAS_MAX_COORD = 1_000_000
export const CANVAS_MIN_CARD_SIZE = 40
export const CANVAS_MAX_CARD_SIZE = 20_000
/** Base64 data URL characters for up to 16 MiB of decoded image bytes (`data:image/...;base64,`). */
export const CANVAS_MAX_IMAGE_CHARS = Math.ceil((16 * 1024 * 1024) / 3) * 4 + 64
/** Warn before the browser's usual ~5 MB localStorage budget is exhausted. */
export const CANVAS_STORAGE_WARN_CHARS = 3_600_000
/** Images larger than this are re-encoded before they reach the board document. */
export const CANVAS_IMAGE_COMPACT_CHARS = 900_000
export const CANVAS_IMAGE_COMPACT_EDGE = 1600
export const CANVAS_MAX_BOARD_NAME = 60
export const CANVAS_MAX_CARD_TITLE = 120
export const CANVAS_MAX_CARD_TEXT = 4000
export const CANVAS_MAX_ARROW_LABEL = 40
export const CANVAS_MAX_IMAGE_PROMPT = 1000
export const CANVAS_MAX_CONFIG_URL = 2048
export const CANVAS_MAX_CONFIG_KEY = 4096
export const CANVAS_MAX_MODEL_ID = 120

export const CANVAS_NOTE_SIZE = { width: 260, height: 170 } as const
export const CANVAS_GROUP_SIZE = { width: 420, height: 280 } as const
export const CANVAS_IMAGE_CARD_SIZE = { width: 320, height: 240 } as const
export const CANVAS_MIN_CARD_WIDTH = 120
export const CANVAS_MIN_CARD_HEIGHT = 80

export type CanvasColor = 'yellow' | 'pink' | 'blue' | 'green' | 'violet'
export const CANVAS_COLORS: readonly CanvasColor[] = ['yellow', 'pink', 'blue', 'green', 'violet']
export type CanvasSide = 'top' | 'right' | 'bottom' | 'left'
export const CANVAS_SIDES: readonly CanvasSide[] = ['top', 'right', 'bottom', 'left']

export type CanvasCardKind = 'note' | 'group' | 'image'

export interface CanvasPoint { x: number; y: number }
export interface CanvasRect { x: number; y: number; width: number; height: number }

export interface CanvasViewport { x: number; y: number; zoom: number }

interface CanvasCardBase extends CanvasRect {
  id: string
  kind: CanvasCardKind
}

export interface CanvasNoteCard extends CanvasCardBase {
  kind: 'note'
  title: string
  text: string
  color: CanvasColor
}

export interface CanvasGroupCard extends CanvasCardBase {
  kind: 'group'
  title: string
  color: CanvasColor
}

export interface CanvasImageCard extends CanvasCardBase {
  kind: 'image'
  /** A validated `data:image/...;base64,...` URL. Never a remote URL. */
  image: string
  prompt: string
}

export type CanvasCard = CanvasNoteCard | CanvasGroupCard | CanvasImageCard

export interface CanvasArrowEndpoint { cardId: string; side: CanvasSide }

export interface CanvasArrow {
  id: string
  from: CanvasArrowEndpoint
  to: CanvasArrowEndpoint
  label: string
}

export interface CanvasBoard {
  id: string
  name: string
  cards: CanvasCard[]
  arrows: CanvasArrow[]
  /** Each board keeps its own viewport so switching back restores the view. */
  viewport: CanvasViewport
}

export interface CanvasDocument {
  version: typeof CANVAS_DOCUMENT_VERSION
  boards: CanvasBoard[]
  activeBoardId: string
  viewport: CanvasViewport
}

/** Only these fields can be edited in place; everything else is structural. */
export interface CanvasCardPatch {
  title?: string
  text?: string
  color?: CanvasColor
  prompt?: string
}

export const CANVAS_IMAGE_SIZES = ['1024x1024', '1536x1024', '1024x1536'] as const
export type CanvasImageSize = (typeof CANVAS_IMAGE_SIZES)[number]
export const CANVAS_AI_MODEL_CHOICES = ['gpt-image-1', 'dall-e-3', 'flux-1-schnell'] as const
export const CANVAS_DEFAULT_AI_MODEL = 'gpt-image-1'
export const CANVAS_DEFAULT_BASE_URL = 'https://api.openai.com/v1'

export interface CanvasAiConfig {
  baseUrl: string
  apiKey: string
  model: string
  size: CanvasImageSize
}

export function defaultCanvasAiConfig(): CanvasAiConfig {
  return { baseUrl: '', apiKey: '', model: CANVAS_DEFAULT_AI_MODEL, size: '1024x1024' }
}

// ─── Basic geometry ───

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function clampZoom(zoom: number): number {
  return clamp(Number.isFinite(zoom) ? zoom : CANVAS_DEFAULT_ZOOM, CANVAS_MIN_ZOOM, CANVAS_MAX_ZOOM)
}

export function defaultViewport(): CanvasViewport {
  return { x: 0, y: 0, zoom: CANVAS_DEFAULT_ZOOM }
}

export function sanitizeViewport(value: unknown): CanvasViewport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return defaultViewport()
  const item = value as { x?: unknown; y?: unknown; zoom?: unknown }
  const x = typeof item.x === 'number' && Number.isFinite(item.x) ? clamp(item.x, -CANVAS_MAX_COORD, CANVAS_MAX_COORD) : 0
  const y = typeof item.y === 'number' && Number.isFinite(item.y) ? clamp(item.y, -CANVAS_MAX_COORD, CANVAS_MAX_COORD) : 0
  const zoom = typeof item.zoom === 'number' && Number.isFinite(item.zoom) ? item.zoom : CANVAS_DEFAULT_ZOOM
  return { x, y, zoom: clampZoom(zoom) }
}

export function screenToWorld(view: CanvasViewport, point: CanvasPoint): CanvasPoint {
  const zoom = view.zoom > 0 ? view.zoom : CANVAS_DEFAULT_ZOOM
  return { x: (point.x - view.x) / zoom, y: (point.y - view.y) / zoom }
}

export function worldToScreen(view: CanvasViewport, point: CanvasPoint): CanvasPoint {
  return { x: point.x * view.zoom + view.x, y: point.y * view.zoom + view.y }
}

/** Zoom while the world point under `point` stays under `point`. */
export function zoomViewportAt(view: CanvasViewport, point: CanvasPoint, nextZoom: number): CanvasViewport {
  const world = screenToWorld(view, point)
  const zoom = clampZoom(nextZoom)
  return { x: point.x - world.x * zoom, y: point.y - world.y * zoom, zoom }
}

export function panViewport(view: CanvasViewport, dx: number, dy: number): CanvasViewport {
  const safeDx = Number.isFinite(dx) ? dx : 0
  const safeDy = Number.isFinite(dy) ? dy : 0
  return {
    x: clamp(view.x + safeDx, -CANVAS_MAX_COORD, CANVAS_MAX_COORD),
    y: clamp(view.y + safeDy, -CANVAS_MAX_COORD, CANVAS_MAX_COORD),
    zoom: clampZoom(view.zoom)
  }
}

export function rectRight(rect: CanvasRect): number { return rect.x + rect.width }
export function rectBottom(rect: CanvasRect): number { return rect.y + rect.height }
export function rectCenter(rect: CanvasRect): CanvasPoint { return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } }

export function pointInRect(point: CanvasPoint, rect: CanvasRect): boolean {
  return point.x >= rect.x && point.x <= rectRight(rect) && point.y >= rect.y && point.y <= rectBottom(rect)
}

export function unionRects(rects: readonly CanvasRect[]): CanvasRect | null {
  if (rects.length === 0) return null
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (const rect of rects) {
    if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) continue
    left = Math.min(left, rect.x)
    top = Math.min(top, rect.y)
    right = Math.max(right, rectRight(rect))
    bottom = Math.max(bottom, rectBottom(rect))
  }
  if (!Number.isFinite(left) || !Number.isFinite(top)) return null
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
}

export function boardContentBounds(board: Pick<CanvasBoard, 'cards' | 'arrows'>): CanvasRect | null {
  const cardRects: CanvasRect[] = board.cards.map(({ x, y, width, height }) => ({ x, y, width, height }))
  const byId = new Map(board.cards.map(card => [card.id, card]))
  for (const arrow of board.arrows) {
    const from = byId.get(arrow.from.cardId), to = byId.get(arrow.to.cardId)
    if (!from || !to) continue
    const geometry = arrowGeometry(from, arrow.from.side, to, arrow.to.side)
    // The curve stays inside the convex hull of its control points, so the four
    // points' bounding box is a safe (slightly generous) curve bound.
    const curveBounds = unionRects([
      { x: geometry.start.x, y: geometry.start.y, width: 0, height: 0 },
      { x: geometry.c1.x, y: geometry.c1.y, width: 0, height: 0 },
      { x: geometry.c2.x, y: geometry.c2.y, width: 0, height: 0 },
      { x: geometry.end.x, y: geometry.end.y, width: 0, height: 0 }
    ])
    if (curveBounds) cardRects.push(curveBounds)
    if (arrow.label) cardRects.push({ x: geometry.label.x - 40, y: geometry.label.y - 14, width: 80, height: 28 })
  }
  return unionRects(cardRects)
}

/** Fit a rect into a viewport. "适应全图" never magnifies past 100%. */
export function fitViewport(bounds: CanvasRect | null, width: number, height: number, padding = 72): CanvasViewport {
  const viewWidth = Number.isFinite(width) && width > 0 ? width : 1280
  const viewHeight = Number.isFinite(height) && height > 0 ? height : 800
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return { x: viewWidth / 2, y: viewHeight / 2, zoom: 1 }
  const usableWidth = Math.max(160, viewWidth - padding * 2)
  const usableHeight = Math.max(160, viewHeight - padding * 2)
  const zoom = clampZoom(Math.min(usableWidth / bounds.width, usableHeight / bounds.height, 1))
  return {
    x: viewWidth / 2 - (bounds.x + bounds.width / 2) * zoom,
    y: viewHeight / 2 - (bounds.y + bounds.height / 2) * zoom,
    zoom
  }
}

/** Center one card at a comfortable zoom (used by the image card's 缩放 button). */
export function focusCardViewport(card: CanvasRect, width: number, height: number): CanvasViewport {
  const viewWidth = Number.isFinite(width) && width > 0 ? width : 1280
  const viewHeight = Number.isFinite(height) && height > 0 ? height : 800
  const zoom = clampZoom(Math.min((viewWidth - 160) / Math.max(card.width, 1), (viewHeight - 160) / Math.max(card.height, 1), 1.5))
  return {
    x: viewWidth / 2 - rectCenter(card).x * zoom,
    y: viewHeight / 2 - rectCenter(card).y * zoom,
    zoom
  }
}

export function snapToGrid(value: number, gap = CANVAS_DOT_GAP): number {
  if (!Number.isFinite(value) || !(gap > 0)) return 0
  return Math.round(value / gap) * gap
}

/** Cards whose center sits inside the group frame; groups can nest. */
export function cardsInsideGroup(group: CanvasRect & { id: string }, cards: readonly CanvasCard[]): CanvasCard[] {
  return cards.filter(card => card.id !== group.id && pointInRect(rectCenter(card), group))
}

export function moveCardsById(cards: readonly CanvasCard[], ids: ReadonlySet<string>, dx: number, dy: number): CanvasCard[] {
  if (ids.size === 0) return [...cards]
  return cards.map(card => ids.has(card.id) ? { ...card, x: card.x + dx, y: card.y + dy } : card)
}

/** A group moves its original contents by the same delta. Never save out-of-range coordinates. */
export function repositionCanvasCard(cards: readonly CanvasCard[], id: string, next: CanvasRect): CanvasCard[] | null {
  const primary = cards.find(row => row.id === id)
  if (!primary || !finiteInRange(next.x, -CANVAS_MAX_COORD, CANVAS_MAX_COORD)
    || !finiteInRange(next.y, -CANVAS_MAX_COORD, CANVAS_MAX_COORD)
    || !finiteInRange(next.width, Math.min(primary.width, CANVAS_MIN_CARD_WIDTH), CANVAS_MAX_CARD_SIZE)
    || !finiteInRange(next.height, Math.min(primary.height, CANVAS_MIN_CARD_HEIGHT), CANVAS_MAX_CARD_SIZE)) return null
  const moving = primary.kind === 'group' ? [primary, ...cardsInsideGroup(primary, cards)] : [primary]
  const dx = next.x - primary.x, dy = next.y - primary.y
  if (moving.some(card => !finiteInRange(card.x + dx, -CANVAS_MAX_COORD, CANVAS_MAX_COORD)
    || !finiteInRange(card.y + dy, -CANVAS_MAX_COORD, CANVAS_MAX_COORD))) return null
  const result = moveCardsById(cards, new Set(moving.map(row => row.id)), dx, dy)
  result[cards.indexOf(primary)] = { ...primary, x: next.x, y: next.y, width: next.width, height: next.height }
  return result
}

export function nearestSide(rect: CanvasRect, point: CanvasPoint): CanvasSide {
  const candidates: Array<{ side: CanvasSide; point: CanvasPoint }> = CANVAS_SIDES.map(side => ({ side, point: anchorPoint(rect, side) }))
  let best = candidates[0]
  let bestDistance = Infinity
  for (const candidate of candidates) {
    const distance = Math.hypot(candidate.point.x - point.x, candidate.point.y - point.y)
    if (distance < bestDistance) { best = candidate; bestDistance = distance }
  }
  return best.side
}

/** Foreground cards win over a group frame that happens to be later in the array. */
export function hitCard(cards: readonly CanvasCard[], point: CanvasPoint, excludeId?: string): CanvasCard | null {
  for (let index = cards.length - 1; index >= 0; index--) {
    const card = cards[index]
    if (card.id === excludeId || card.kind === 'group') continue
    if (pointInRect(point, card)) return card
  }
  for (let index = cards.length - 1; index >= 0; index--) {
    const card = cards[index]
    if (card.id === excludeId || card.kind !== 'group') continue
    if (pointInRect(point, card)) return card
  }
  return null
}

// ─── Alignment (adapted from codeg canvas-model, MIT) ───

export interface AlignmentGuide {
  /** `x` = a vertical line at `at`; `y` = a horizontal one. */
  axis: 'x' | 'y'
  at: number
  /** Span along the other axis, limited to the two boxes the guide relates. */
  from: number
  to: number
}

export interface AlignmentResult {
  dx: number
  dy: number
  guides: AlignmentGuide[]
}

const NO_ALIGNMENT: AlignmentResult = { dx: 0, dy: 0, guides: [] }

function edgesX(rect: CanvasRect): number[] { return [rect.x, rect.x + rect.width / 2, rectRight(rect)] }
function edgesY(rect: CanvasRect): number[] { return [rect.y, rect.y + rect.height / 2, rectBottom(rect)] }

/**
 * Figma-style edge/center alignment for a dragged rect. Each axis is decided
 * independently; the smallest correction wins. `gridGap` is the fallback when
 * an axis found no neighbour: snap the leading edge to the dot lattice, with a
 * capture zone capped at a quarter of the gap so a zoomed-out board still leaves
 * room between dots.
 */
export function computeAlignment(
  moving: CanvasRect,
  others: readonly CanvasRect[],
  tolerance: number,
  gridGap?: number
): AlignmentResult {
  if (!(tolerance > 0)) return NO_ALIGNMENT
  if (others.length === 0 && !(gridGap && gridGap > 0)) return NO_ALIGNMENT

  let bestX: { delta: number; at: number; other: CanvasRect } | null = null
  let bestY: { delta: number; at: number; other: CanvasRect } | null = null

  for (const other of others) {
    for (const from of edgesX(moving)) {
      for (const to of edgesX(other)) {
        const delta = to - from
        if (Math.abs(delta) > tolerance) continue
        if (!bestX || Math.abs(delta) < Math.abs(bestX.delta)) bestX = { delta, at: to, other }
      }
    }
    for (const from of edgesY(moving)) {
      for (const to of edgesY(other)) {
        const delta = to - from
        if (Math.abs(delta) > tolerance) continue
        if (!bestY || Math.abs(delta) < Math.abs(bestY.delta)) bestY = { delta, at: to, other }
      }
    }
  }

  const gridDx = gridGap && gridGap > 0 && !bestX
    ? snapToLattice(moving.x, gridGap, Math.min(tolerance, gridGap / 4))
    : 0
  const gridDy = gridGap && gridGap > 0 && !bestY
    ? snapToLattice(moving.y, gridGap, Math.min(tolerance, gridGap / 4))
    : 0

  const dx = bestX?.delta ?? gridDx
  const dy = bestY?.delta ?? gridDy
  const snapped: CanvasRect = { ...moving, x: moving.x + dx, y: moving.y + dy }
  const guides: AlignmentGuide[] = []
  if (bestX) {
    guides.push({
      axis: 'x',
      at: bestX.at,
      from: Math.min(snapped.y, bestX.other.y),
      to: Math.max(rectBottom(snapped), rectBottom(bestX.other))
    })
  }
  if (bestY) {
    guides.push({
      axis: 'y',
      at: bestY.at,
      from: Math.min(snapped.x, bestY.other.x),
      to: Math.max(rectRight(snapped), rectRight(bestY.other))
    })
  }
  return { dx, dy, guides }
}

function snapToLattice(value: number, gap: number, tolerance: number): number {
  if (!(tolerance > 0)) return 0
  const delta = Math.round(value / gap) * gap - value
  return Math.abs(delta) <= tolerance ? delta : 0
}

// ─── Arrows ───

const SIDE_NORMALS: Record<CanvasSide, CanvasPoint> = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 }
}

export interface ArrowGeometry {
  start: CanvasPoint
  end: CanvasPoint
  c1: CanvasPoint
  c2: CanvasPoint
  /** Point on the curve where a short label sits. */
  label: CanvasPoint
}

export function anchorPoint(rect: CanvasRect, side: CanvasSide): CanvasPoint {
  switch (side) {
    case 'top': return { x: rect.x + rect.width / 2, y: rect.y }
    case 'right': return { x: rectRight(rect), y: rect.y + rect.height / 2 }
    case 'bottom': return { x: rect.x + rect.width / 2, y: rectBottom(rect) }
    case 'left': return { x: rect.x, y: rect.y + rect.height / 2 }
  }
}

/** Directional cubic Bézier leaving each card along the anchor's outward normal. */
export function arrowGeometry(from: CanvasRect, fromSide: CanvasSide, to: CanvasRect, toSide: CanvasSide): ArrowGeometry {
  const start = anchorPoint(from, fromSide)
  const end = anchorPoint(to, toSide)
  const distance = Math.hypot(end.x - start.x, end.y - start.y)
  const handle = Math.min(Math.max(distance * 0.4, 36), 180)
  const normalFrom = SIDE_NORMALS[fromSide]
  const normalTo = SIDE_NORMALS[toSide]
  const c1 = { x: start.x + normalFrom.x * handle, y: start.y + normalFrom.y * handle }
  const c2 = { x: end.x + normalTo.x * handle, y: end.y + normalTo.y * handle }
  return { start, end, c1, c2, label: bezierPoint({ start, c1, c2, end }, 0.5) }
}

export function bezierPoint(geometry: Pick<ArrowGeometry, 'start' | 'c1' | 'c2' | 'end'>, t: number): CanvasPoint {
  const clamped = clamp(t, 0, 1)
  const inverse = 1 - clamped
  const a = inverse * inverse * inverse
  const b = 3 * inverse * inverse * clamped
  const c = 3 * inverse * clamped * clamped
  const d = clamped * clamped * clamped
  return {
    x: a * geometry.start.x + b * geometry.c1.x + c * geometry.c2.x + d * geometry.end.x,
    y: a * geometry.start.y + b * geometry.c1.y + c * geometry.c2.y + d * geometry.end.y
  }
}

export function arrowPathData(geometry: ArrowGeometry): string {
  const { start, c1, c2, end } = geometry
  return `M ${round(start.x)} ${round(start.y)} C ${round(c1.x)} ${round(c1.y)}, ${round(c2.x)} ${round(c2.y)}, ${round(end.x)} ${round(end.y)}`
}

/** Three points of the arrow head at the end anchor: [tip, left, right]. */
export function arrowHeadPoints(geometry: ArrowGeometry, size = 11): [CanvasPoint, CanvasPoint, CanvasPoint] {
  const tangent = { x: geometry.end.x - geometry.c2.x, y: geometry.end.y - geometry.c2.y }
  const length = Math.hypot(tangent.x, tangent.y)
  const direction = length > 0.001 ? { x: tangent.x / length, y: tangent.y / length } : { x: 1, y: 0 }
  const normal = { x: -direction.y, y: direction.x }
  const base = { x: geometry.end.x - direction.x * size, y: geometry.end.y - direction.y * size }
  return [
    geometry.end,
    { x: base.x + normal.x * size * 0.46, y: base.y + normal.y * size * 0.46 },
    { x: base.x - normal.x * size * 0.46, y: base.y - normal.y * size * 0.46 }
  ]
}

function round(value: number): number { return Math.round(value * 100) / 100 }

// ─── Ids & factories ───

let idSequence = 0

export function newCanvasId(prefix: string): string {
  idSequence += 1
  const suffix = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
    : Math.random().toString(36).slice(2, 12)
  return `${prefix}_${suffix}${idSequence.toString(36)}`
}

export function createNoteCard(input: {
  x: number
  y: number
  width?: number
  height?: number
  title?: string
  text?: string
  color?: CanvasColor
}): CanvasNoteCard {
  return {
    id: newCanvasId('note'),
    kind: 'note',
    x: input.x,
    y: input.y,
    width: input.width ?? CANVAS_NOTE_SIZE.width,
    height: input.height ?? CANVAS_NOTE_SIZE.height,
    title: input.title ?? '',
    text: input.text ?? '',
    color: input.color ?? 'yellow'
  }
}

export function createGroupCard(input: {
  x: number
  y: number
  width?: number
  height?: number
  title?: string
  color?: CanvasColor
}): CanvasGroupCard {
  return {
    id: newCanvasId('group'),
    kind: 'group',
    x: input.x,
    y: input.y,
    width: input.width ?? CANVAS_GROUP_SIZE.width,
    height: input.height ?? CANVAS_GROUP_SIZE.height,
    title: input.title ?? '',
    color: input.color ?? 'blue'
  }
}

export function createImageCard(input: {
  x: number
  y: number
  width?: number
  height?: number
  image: string
  prompt?: string
}): CanvasImageCard {
  return {
    id: newCanvasId('image'),
    kind: 'image',
    x: input.x,
    y: input.y,
    width: input.width ?? CANVAS_IMAGE_CARD_SIZE.width,
    height: input.height ?? CANVAS_IMAGE_CARD_SIZE.height,
    image: input.image,
    prompt: input.prompt ?? ''
  }
}

export function createBoard(name: string): CanvasBoard {
  return { id: newCanvasId('board'), name, cards: [], arrows: [], viewport: defaultViewport() }
}

/** `画板 1`, `画板 2`… choosing the smallest unused ordinal. */
export function nextBoardName(boards: readonly CanvasBoard[], base: string): string {
  const used = new Set(boards.map(board => board.name))
  for (let index = 1; index < 10_000; index++) {
    const candidate = `${base} ${index}`
    if (!used.has(candidate)) return candidate
  }
  return `${base} ${boards.length + 1}`
}

export function createStarterDocument(input: {
  boardName: string
  welcomeTitle: string
  welcomeText: string
}): CanvasDocument {
  const board = createBoard(input.boardName)
  // The stage is 338 px wide on a 390 px phone (the shell leaves 26 px of margins),
  // so the note starts at x=0 and the viewport offsets it by 20: 20 + 300 = 320.
  board.viewport = { x: 20, y: 20, zoom: 1 }
  board.cards.push(createNoteCard({
    x: 0,
    y: 0,
    width: 300,
    height: 190,
    title: input.welcomeTitle,
    text: input.welcomeText,
    color: 'yellow'
  }))
  return {
    version: CANVAS_DOCUMENT_VERSION,
    boards: [board],
    activeBoardId: board.id,
    viewport: { x: 20, y: 20, zoom: 1 }
  }
}

export function patchCanvasCard(card: CanvasCard, patch: CanvasCardPatch): CanvasCard {
  if (card.kind === 'note') {
    return {
      ...card,
      title: patch.title !== undefined ? patch.title.slice(0, CANVAS_MAX_CARD_TITLE) : card.title,
      text: patch.text !== undefined ? patch.text.slice(0, CANVAS_MAX_CARD_TEXT) : card.text,
      color: patch.color ?? card.color
    }
  }
  if (card.kind === 'group') {
    return {
      ...card,
      title: patch.title !== undefined ? patch.title.slice(0, CANVAS_MAX_CARD_TITLE) : card.title,
      color: patch.color ?? card.color
    }
  }
  return {
    ...card,
    prompt: patch.prompt !== undefined ? patch.prompt.slice(0, CANVAS_MAX_IMAGE_PROMPT) : card.prompt
  }
}

// ─── Validation & persistence ───

const SAFE_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/

export function isSafeImageDataUrl(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= CANVAS_MAX_IMAGE_CHARS && SAFE_IMAGE_DATA_URL.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function finiteInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function boundedString(value: unknown, max: number): string {
  if (typeof value !== 'string') throw new Error('画板里的文字内容不完整。')
  if (value.length > max) throw new Error('画板里的文字内容太长。')
  return value
}

function isCanvasColor(value: unknown): value is CanvasColor {
  return typeof value === 'string' && (CANVAS_COLORS as readonly string[]).includes(value)
}

function parseCard(value: unknown): CanvasCard {
  if (!isRecord(value)) throw new Error('画板里的卡片数据不完整。')
  const id = boundedString(value.id, 160)
  const kind = value.kind
  if (id.length === 0) throw new Error('画板里的卡片数据不完整。')
  if (!finiteInRange(value.x, -CANVAS_MAX_COORD, CANVAS_MAX_COORD)) throw new Error('画板里的卡片坐标不可用。')
  if (!finiteInRange(value.y, -CANVAS_MAX_COORD, CANVAS_MAX_COORD)) throw new Error('画板里的卡片坐标不可用。')
  if (!finiteInRange(value.width, CANVAS_MIN_CARD_SIZE, CANVAS_MAX_CARD_SIZE)) throw new Error('画板里的卡片尺寸不可用。')
  if (!finiteInRange(value.height, CANVAS_MIN_CARD_SIZE, CANVAS_MAX_CARD_SIZE)) throw new Error('画板里的卡片尺寸不可用。')
  if (!isCanvasColor(value.color) && kind !== 'image') throw new Error('画板里的卡片颜色不可用。')

  if (kind === 'note') {
    return {
      id,
      kind,
      x: value.x,
      y: value.y,
      width: value.width,
      height: value.height,
      title: boundedString(value.title, CANVAS_MAX_CARD_TITLE),
      text: boundedString(value.text, CANVAS_MAX_CARD_TEXT),
      color: value.color as CanvasColor
    }
  }
  if (kind === 'group') {
    return {
      id,
      kind,
      x: value.x,
      y: value.y,
      width: value.width,
      height: value.height,
      title: boundedString(value.title, CANVAS_MAX_CARD_TITLE),
      color: value.color as CanvasColor
    }
  }
  if (kind === 'image') {
    if (!isSafeImageDataUrl(value.image)) throw new Error('画板里的图片不是安全的本地图片。')
    const prompt = value.prompt === undefined ? '' : boundedString(value.prompt, CANVAS_MAX_IMAGE_PROMPT)
    return { id, kind, x: value.x, y: value.y, width: value.width, height: value.height, image: value.image, prompt }
  }
  throw new Error('画板里的卡片类型不可用。')
}

function parseArrow(value: unknown, cardIds: ReadonlySet<string>): CanvasArrow {
  if (!isRecord(value)) throw new Error('画板里的箭头数据不完整。')
  const id = boundedString(value.id, 160)
  if (id.length === 0) throw new Error('画板里的箭头数据不完整。')
  const parseEndpoint = (candidate: unknown): CanvasArrowEndpoint => {
    if (!isRecord(candidate)) throw new Error('画板里的箭头数据不完整。')
    const cardId = boundedString(candidate.cardId, 160)
    if (!cardIds.has(cardId)) throw new Error('画板里的箭头指向了不存在的卡片。')
    if (typeof candidate.side !== 'string' || !(CANVAS_SIDES as readonly string[]).includes(candidate.side)) {
      throw new Error('画板里的箭头方向不可用。')
    }
    return { cardId, side: candidate.side as CanvasSide }
  }
  return {
    id,
    from: parseEndpoint(value.from),
    to: parseEndpoint(value.to),
    label: value.label === undefined ? '' : boundedString(value.label, CANVAS_MAX_ARROW_LABEL)
  }
}

function parseBoard(value: unknown): CanvasBoard {
  if (!isRecord(value)) throw new Error('画板数据不完整。')
  const id = boundedString(value.id, 160)
  const name = boundedString(value.name, CANVAS_MAX_BOARD_NAME).trim()
  if (id.length === 0 || name.length === 0) throw new Error('画板名称不可用。')
  if (!Array.isArray(value.cards) || value.cards.length > CANVAS_MAX_CARDS) throw new Error('画板里的卡片数量超出上限。')
  if (!Array.isArray(value.arrows) || value.arrows.length > CANVAS_MAX_ARROWS) throw new Error('画板里的箭头数量超出上限。')
  const cards = value.cards.map(parseCard)
  const cardIds = new Set<string>()
  for (const card of cards) {
    if (cardIds.has(card.id)) throw new Error('画板里有重复的卡片。')
    cardIds.add(card.id)
  }
  const arrows = value.arrows.map(arrow => parseArrow(arrow, cardIds))
  const arrowIds = new Set<string>()
  for (const arrow of arrows) {
    if (arrowIds.has(arrow.id)) throw new Error('画板里有重复的箭头。')
    arrowIds.add(arrow.id)
  }
  return { id, name, cards, arrows, viewport: sanitizeViewport(value.viewport) }
}

/** Strict, whitelist-based document parser shared by storage reads and JSON import. */
export function parseCanvasDocument(raw: string): CanvasDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('画板文件不是有效的 JSON。')
  }
  if (!isRecord(parsed) || parsed.version !== CANVAS_DOCUMENT_VERSION) throw new Error('画板文件版本不受支持。')
  if (!Array.isArray(parsed.boards) || parsed.boards.length === 0) throw new Error('画板文件里没有可用的画板。')
  if (parsed.boards.length > CANVAS_MAX_BOARDS) throw new Error('画板数量超出上限。')
  const boards = parsed.boards.map(parseBoard)
  const boardIds = new Set<string>()
  for (const board of boards) {
    if (boardIds.has(board.id)) throw new Error('画板文件里有重复的画板。')
    boardIds.add(board.id)
  }
  const activeBoardId = typeof parsed.activeBoardId === 'string' && boardIds.has(parsed.activeBoardId) ? parsed.activeBoardId : boards[0].id
  return { version: CANVAS_DOCUMENT_VERSION, boards, activeBoardId, viewport: sanitizeViewport(parsed.viewport) }
}

/** Rebuild every value explicitly: unknown fields (including stray credentials) never survive.
 * Capacity limits are rejected here, never trimmed: silently dropping a board or
 * card would look like data loss to the person exporting it. */
export function sanitizeCanvasDocument(document: Pick<CanvasDocument, 'boards' | 'activeBoardId' | 'viewport'>): CanvasDocument {
  if (document.boards.length > CANVAS_MAX_BOARDS) throw new Error('画板数量超出上限。')
  const boards = document.boards.map(board => {
    if (board.cards.length > CANVAS_MAX_CARDS) throw new Error('画板里的卡片数量超出上限。')
    if (board.arrows.length > CANVAS_MAX_ARROWS) throw new Error('画板里的箭头数量超出上限。')
    return {
      id: board.id,
      name: board.name.slice(0, CANVAS_MAX_BOARD_NAME),
      cards: board.cards.map(card => {
        if (card.kind === 'note') {
          return {
            id: card.id, kind: 'note' as const, x: card.x, y: card.y, width: card.width, height: card.height,
            title: card.title.slice(0, CANVAS_MAX_CARD_TITLE), text: card.text.slice(0, CANVAS_MAX_CARD_TEXT), color: card.color
          }
        }
        if (card.kind === 'group') {
          return {
            id: card.id, kind: 'group' as const, x: card.x, y: card.y, width: card.width, height: card.height,
            title: card.title.slice(0, CANVAS_MAX_CARD_TITLE), color: card.color
          }
        }
        return {
          id: card.id, kind: 'image' as const, x: card.x, y: card.y, width: card.width, height: card.height,
          image: card.image, prompt: card.prompt.slice(0, CANVAS_MAX_IMAGE_PROMPT)
        }
      }) as CanvasCard[],
      arrows: board.arrows.map(arrow => ({
        id: arrow.id,
        from: { cardId: arrow.from.cardId, side: arrow.from.side },
        to: { cardId: arrow.to.cardId, side: arrow.to.side },
        label: arrow.label.slice(0, CANVAS_MAX_ARROW_LABEL)
      })),
      viewport: sanitizeViewport(board.viewport)
    }
  })
  const activeBoardId = boards.some(board => board.id === document.activeBoardId) ? document.activeBoardId : boards[0]?.id ?? ''
  return { version: CANVAS_DOCUMENT_VERSION, boards, activeBoardId, viewport: sanitizeViewport(document.viewport) }
}

export function serializeCanvasDocument(document: Pick<CanvasDocument, 'boards' | 'activeBoardId' | 'viewport'>, pretty = false): string {
  const clean = sanitizeCanvasDocument(document)
  return pretty ? JSON.stringify(clean, null, 2) : JSON.stringify(clean)
}

/** Safe read: anything unreadable is treated as "no saved workspace", never as a crash. */
export function readCanvasDocument(storage: Pick<Storage, 'getItem'> | null): CanvasDocument | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(CANVAS_STORAGE_KEY)
    return raw ? parseCanvasDocument(raw) : null
  } catch {
    return null
  }
}

/** Throws on quota/unavailable storage so the surface can explain what happened.
 * Returns the serialized size so the caller can warn before the budget is gone. */
export function writeCanvasDocument(storage: Pick<Storage, 'setItem'> | null, document: Pick<CanvasDocument, 'boards' | 'activeBoardId' | 'viewport'>): number {
  if (!storage) throw new Error('本机存储不可用，画板改动没有保存。')
  const serialized = serializeCanvasDocument(document)
  storage.setItem(CANVAS_STORAGE_KEY, serialized)
  return serialized.length
}

export function canvasLocalStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown }
  return candidate.name === 'QuotaExceededError'
    || candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || candidate.code === 22
    || candidate.code === 1014
}

/**
 * Import appends boards instead of replacing the user's workspace. Ids are
 * remapped so imported arrows keep pointing at their own cards and nothing can
 * collide with an existing board.
 */
export function mergeImportedDocument(
  current: Pick<CanvasDocument, 'boards' | 'activeBoardId'>,
  imported: Pick<CanvasDocument, 'boards'>
): { boards: CanvasBoard[]; activeBoardId: string; added: number } {
  const room = Math.max(0, CANVAS_MAX_BOARDS - current.boards.length)
  const accepted = imported.boards.slice(0, room)
  const added = accepted.map(board => {
    const cardIdMap = new Map<string, string>()
    const cards = board.cards.map(card => {
      const id = newCanvasId(card.kind)
      cardIdMap.set(card.id, id)
      return { ...card, id }
    })
    const arrows = board.arrows.flatMap(arrow => {
      const from = cardIdMap.get(arrow.from.cardId)
      const to = cardIdMap.get(arrow.to.cardId)
      if (!from || !to) return []
      return [{ ...arrow, id: newCanvasId('arrow'), from: { ...arrow.from, cardId: from }, to: { ...arrow.to, cardId: to } }]
    })
    return { id: newCanvasId('board'), name: board.name, cards, arrows, viewport: sanitizeViewport(board.viewport) }
  })
  const boards = [...current.boards, ...added]
  return { boards, activeBoardId: added[0]?.id ?? current.activeBoardId, added: added.length }
}

// ─── AI configuration (separate from the board) ───

function boundedConfigString(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length <= max ? value : null
}

export function readCanvasAiConfig(storage: Pick<Storage, 'getItem'> | null): CanvasAiConfig {
  const fallback = defaultCanvasAiConfig()
  if (!storage) return fallback
  try {
    const raw = storage.getItem(CANVAS_AI_STORAGE_KEY)
    if (!raw) return fallback
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return fallback
    const baseUrl = boundedConfigString(parsed.baseUrl, CANVAS_MAX_CONFIG_URL)
    const apiKey = boundedConfigString(parsed.apiKey, CANVAS_MAX_CONFIG_KEY)
    const model = boundedConfigString(parsed.model, CANVAS_MAX_MODEL_ID)
    const size = typeof parsed.size === 'string' && (CANVAS_IMAGE_SIZES as readonly string[]).includes(parsed.size)
      ? parsed.size as CanvasImageSize
      : fallback.size
    return {
      baseUrl: baseUrl ?? fallback.baseUrl,
      apiKey: apiKey ?? '',
      model: model && model.trim() ? model : fallback.model,
      size
    }
  } catch {
    return fallback
  }
}

export function writeCanvasAiConfig(storage: Pick<Storage, 'setItem'> | null, config: CanvasAiConfig): void {
  if (!storage) return
  storage.setItem(CANVAS_AI_STORAGE_KEY, JSON.stringify({
    baseUrl: config.baseUrl.slice(0, CANVAS_MAX_CONFIG_URL),
    apiKey: config.apiKey.slice(0, CANVAS_MAX_CONFIG_KEY),
    model: config.model.slice(0, CANVAS_MAX_MODEL_ID),
    size: (CANVAS_IMAGE_SIZES as readonly string[]).includes(config.size) ? config.size : '1024x1024'
  }))
}

/** Two endpoints share credentials only when scheme, host and port match. */
export function sameEndpointOrigin(left: string, right: string): boolean {
  const origin = (value: string): string => {
    try {
      const url = new URL(value.trim())
      return `${url.protocol}//${url.host}`
    } catch {
      return ''
    }
  }
  const a = origin(left), b = origin(right)
  return a !== '' && a === b
}

/**
 * Re-encode a large image before it enters the board document. localStorage is a
 * few megabytes for the whole origin, so a couple of generated PNGs can exhaust
 * it; keeping the visible copy at a useful edge length leaves room for more
 * cards while the exported PNG still renders at the card's real size. Falls back
 * to the original URL when the browser cannot decode or encode it.
 */
export async function compactCanvasImageDataUrl(source: string): Promise<string> {
  if (source.length <= CANVAS_IMAGE_COMPACT_CHARS || typeof document === 'undefined') return source
  const image = await loadCanvasImage(source)
  if (!image || image.naturalWidth <= 0 || image.naturalHeight <= 0) return source
  const scale = Math.min(1, CANVAS_IMAGE_COMPACT_EDGE / Math.max(image.naturalWidth, image.naturalHeight))
  const width = Math.max(1, Math.round(image.naturalWidth * scale))
  const height = Math.max(1, Math.round(image.naturalHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return source
  // No opaque background: PNG/WebP alpha is part of the image the user sees.
  ctx.drawImage(image, 0, 0, width, height)
  try {
    // WebP keeps transparency and compresses photos far better than PNG. If the
    // browser cannot encode it, the original bytes stay untouched.
    const compact = canvas.toDataURL('image/webp', 0.86)
    return isSafeImageDataUrl(compact) && compact.length < source.length ? compact : source
  } catch {
    return source
  }
}

// ─── Native canvas PNG export ───

export interface CanvasPngPalette {
  background: string
  dot: string
  ink: string
  muted: string
  line: string
  groupFill: string
  labelFill: string
}

export const CANVAS_CARD_PALETTE: Record<CanvasColor, { fill: string; border: string; ink: string }> = {
  yellow: { fill: '#fff4c2', border: '#e9c94a', ink: '#5e4a00' },
  pink: { fill: '#ffe3ea', border: '#f0a4b8', ink: '#6d2337' },
  blue: { fill: '#e3f0ff', border: '#84b6ef', ink: '#123a66' },
  green: { fill: '#e4f7e8', border: '#86c794', ink: '#1c4d28' },
  violet: { fill: '#f0e7ff', border: '#b79aef', ink: '#3d246e' }
}

export function canvasPngPalette(theme: 'day' | 'night'): CanvasPngPalette {
  return theme === 'night'
    ? { background: '#1d1e21', dot: '#3b3e45', ink: '#f2f2f3', muted: '#a4a5a8', line: '#8e949f', groupFill: 'rgba(120,132,150,0.18)', labelFill: '#2b2d33' }
    : { background: '#f7f7f5', dot: '#d9dad6', ink: '#161616', muted: '#707070', line: '#5b6470', groupFill: 'rgba(140,152,168,0.12)', labelFill: '#ffffff' }
}

function roundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2))
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + width - r, y)
  ctx.arcTo(x + width, y, x + width, y + r, r)
  ctx.lineTo(x + width, y + height - r)
  ctx.arcTo(x + width, y + height, x + width - r, y + height, r)
  ctx.lineTo(x + r, y + height)
  ctx.arcTo(x, y + height, x, y + height - r, r)
  ctx.lineTo(x, y + r)
  ctx.arcTo(x, y, x + r, y, r)
  ctx.closePath()
}

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const lines: string[] = []
  const characters = Array.from(text)
  let index = 0
  let current = ''
  while (index < characters.length && lines.length < maxLines) {
    const character = characters[index]
    if (character === '\n') {
      lines.push(current)
      current = ''
      index += 1
      continue
    }
    const candidate = current + character
    if (current && ctx.measureText(candidate).width > maxWidth) {
      lines.push(current)
      current = ''
      continue
    }
    current = candidate
    index += 1
  }
  if (index < characters.length) {
    // Text remains after the final allowed line: ellipsize only that line. When
    // the text ends exactly on the last line, nothing is removed.
    if (lines.length < maxLines && current) lines.push(current)
    const lastIndex = Math.max(0, Math.min(lines.length, maxLines) - 1)
    let last = lines[lastIndex] ?? ''
    while (last.length > 0 && ctx.measureText(`${last}…`).width > maxWidth) last = last.slice(0, -1)
    lines[lastIndex] = `${last}…`
  } else if (current) {
    lines.push(current)
  }
  return lines.slice(0, maxLines)
}

function loadCanvasImage(source: string): Promise<HTMLImageElement | null> {
  return new Promise(resolve => {
    if (typeof Image === 'undefined') { resolve(null); return }
    const image = new Image()
    image.decoding = 'async'
    image.onload = () => resolve(image)
    image.onerror = () => resolve(null)
    image.src = source
  })
}

function drawImageCover(ctx: CanvasRenderingContext2D, image: HTMLImageElement, rect: CanvasRect): void {
  // Match the card's object-fit: contain, so the exported PNG never crops an image
  // the user can see in full on the canvas.
  const scale = Math.min(rect.width / Math.max(image.naturalWidth, 1), rect.height / Math.max(image.naturalHeight, 1))
  const width = image.naturalWidth * scale
  const height = image.naturalHeight * scale
  ctx.save()
  roundedRectPath(ctx, rect.x, rect.y, rect.width, rect.height, 10)
  ctx.clip()
  ctx.drawImage(image, rect.x + (rect.width - width) / 2, rect.y + (rect.height - height) / 2, width, height)
  ctx.restore()
}

function drawNoteCard(ctx: CanvasRenderingContext2D, card: CanvasNoteCard): void {
  const palette = CANVAS_CARD_PALETTE[card.color]
  ctx.save()
  roundedRectPath(ctx, card.x, card.y, card.width, card.height, 14)
  ctx.fillStyle = palette.fill
  ctx.fill()
  ctx.strokeStyle = palette.border
  ctx.lineWidth = 1.5
  ctx.stroke()
  ctx.clip()
  ctx.fillStyle = palette.ink
  ctx.font = '600 17px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif'
  ctx.fillText(card.title || ' ', card.x + 16, card.y + 28)
  ctx.fillStyle = palette.ink
  ctx.globalAlpha = 0.82
  ctx.font = '13px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif'
  const lines = wrapCanvasText(ctx, card.text, card.width - 32, Math.max(1, Math.floor((card.height - 52) / 20)))
  lines.forEach((line, index) => ctx.fillText(line, card.x + 16, card.y + 54 + index * 20))
  ctx.restore()
}

function drawGroupCard(ctx: CanvasRenderingContext2D, card: CanvasGroupCard, theme: 'day' | 'night'): void {
  const palette = CANVAS_CARD_PALETTE[card.color]
  ctx.save()
  roundedRectPath(ctx, card.x, card.y, card.width, card.height, 18)
  ctx.fillStyle = theme === 'night' ? 'rgba(255,255,255,0.04)' : 'rgba(255,255,255,0.55)'
  ctx.fill()
  ctx.strokeStyle = palette.border
  ctx.lineWidth = 2
  ctx.stroke()
  roundedRectPath(ctx, card.x, card.y, card.width, Math.min(42, card.height), 18)
  ctx.fillStyle = palette.fill
  ctx.fill()
  ctx.fillStyle = palette.ink
  ctx.font = '600 15px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif'
  ctx.fillText(card.title || ' ', card.x + 16, card.y + 27)
  ctx.restore()
}

async function drawImageCard(ctx: CanvasRenderingContext2D, card: CanvasImageCard, theme: 'day' | 'night', imagePlaceholder: string): Promise<void> {
  const colors = canvasPngPalette(theme)
  ctx.save()
  roundedRectPath(ctx, card.x, card.y, card.width, card.height, 14)
  ctx.fillStyle = theme === 'night' ? '#26282d' : '#ffffff'
  ctx.fill()
  ctx.strokeStyle = colors.dot
  ctx.lineWidth = 1.5
  ctx.stroke()
  ctx.restore()
  const image = await loadCanvasImage(card.image)
  const media = { x: card.x + 6, y: card.y + 6, width: Math.max(1, card.width - 12), height: Math.max(1, card.height - 44) }
  if (image) {
    drawImageCover(ctx, image, media)
  } else {
    // Never drop an image silently: leave a visible placeholder so the exported
    // picture shows that this card's bytes could not be decoded.
    ctx.save()
    roundedRectPath(ctx, media.x, media.y, media.width, media.height, 10)
    ctx.fillStyle = theme === 'night' ? '#31343a' : '#ececec'
    ctx.fill()
    ctx.fillStyle = colors.muted
    ctx.font = '600 13px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    if (imagePlaceholder) ctx.fillText(imagePlaceholder, media.x + media.width / 2, media.y + media.height / 2, Math.max(40, media.width - 20))
    else ctx.fillText('!', media.x + media.width / 2, media.y + media.height / 2)
    ctx.restore()
  }
  if (card.prompt) {
    ctx.save()
    roundedRectPath(ctx, card.x, card.y, card.width, card.height, 14)
    ctx.clip()
    ctx.fillStyle = colors.muted
    ctx.font = '12px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif'
    ctx.fillText(card.prompt.slice(0, 120), card.x + 10, card.y + card.height - 14)
    ctx.restore()
  }
}

function drawArrow(ctx: CanvasRenderingContext2D, arrow: CanvasArrow, cards: ReadonlyMap<string, CanvasCard>, theme: 'day' | 'night'): void {
  const from = cards.get(arrow.from.cardId), to = cards.get(arrow.to.cardId)
  if (!from || !to) return
  const colors = canvasPngPalette(theme)
  const geometry = arrowGeometry(from, arrow.from.side, to, arrow.to.side)
  ctx.save()
  ctx.strokeStyle = colors.line
  ctx.fillStyle = colors.line
  ctx.lineWidth = 2.2
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.moveTo(geometry.start.x, geometry.start.y)
  ctx.bezierCurveTo(geometry.c1.x, geometry.c1.y, geometry.c2.x, geometry.c2.y, geometry.end.x, geometry.end.y)
  ctx.stroke()
  const [tip, left, right] = arrowHeadPoints(geometry)
  ctx.beginPath()
  ctx.moveTo(tip.x, tip.y)
  ctx.lineTo(left.x, left.y)
  ctx.lineTo(right.x, right.y)
  ctx.closePath()
  ctx.fill()
  if (arrow.label) {
    ctx.font = '600 12px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif'
    const width = Math.min(220, Math.max(36, ctx.measureText(arrow.label).width + 20))
    const x = geometry.label.x - width / 2
    const y = geometry.label.y - 13
    roundedRectPath(ctx, x, y, width, 26, 13)
    ctx.fillStyle = colors.labelFill
    ctx.fill()
    ctx.strokeStyle = colors.line
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.fillStyle = colors.ink
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(arrow.label.slice(0, 30), geometry.label.x, geometry.label.y + 1, width - 14)
  }
  ctx.restore()
}

/**
 * Draw every card, arrow, label and embedded image with the native HTML canvas,
 * then encode a real PNG. Density adapts to the content: 2× when it fits, and a
 * smaller scale for far-flung cards so nothing is cropped. Returns a Blob; the
 * surface owns the download gesture.
 */
export async function renderCanvasBoardPng(board: CanvasBoard, theme: 'day' | 'night', labels: { imagePlaceholder?: string } = {}): Promise<Blob> {
  if (typeof document === 'undefined') throw new Error('当前环境无法导出画板图片。')
  const bounds = boardContentBounds(board) ?? { x: 0, y: 0, width: 960, height: 640 }
  const padding = 72
  const spanWidth = bounds.width + padding * 2
  const spanHeight = bounds.height + padding * 2
  const MAX_EDGE = 8192
  const MAX_PIXELS = 24_000_000
  const scale = Math.min(
    2,
    MAX_EDGE / Math.max(spanWidth, 1),
    MAX_EDGE / Math.max(spanHeight, 1),
    Math.sqrt(MAX_PIXELS / Math.max(spanWidth * spanHeight, 1))
  )
  if (!(scale > 0) || !Number.isFinite(scale)) throw new Error('画板图片生成失败，请稍后再试。')
  const pixelWidth = Math.max(1, Math.ceil(spanWidth * scale))
  const pixelHeight = Math.max(1, Math.ceil(spanHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = pixelWidth
  canvas.height = pixelHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('画板图片生成失败，请稍后再试。')
  const colors = canvasPngPalette(theme)

  ctx.setTransform(scale, 0, 0, scale, (padding - bounds.x) * scale, (padding - bounds.y) * scale)
  ctx.fillStyle = colors.background
  ctx.fillRect(bounds.x - padding, bounds.y - padding, spanWidth, spanHeight)

  // Dense lattices on a far-zoomed board are both slow and visually noise; skip
  // them once the dot count stops being a background texture.
  const dotColumns = Math.floor(spanWidth / CANVAS_DOT_GAP) + 1
  const dotRows = Math.floor(spanHeight / CANVAS_DOT_GAP) + 1
  if (dotColumns * dotRows <= 20_000) {
    ctx.fillStyle = colors.dot
    const startX = Math.floor((bounds.x - padding) / CANVAS_DOT_GAP) * CANVAS_DOT_GAP
    const startY = Math.floor((bounds.y - padding) / CANVAS_DOT_GAP) * CANVAS_DOT_GAP
    for (let x = startX; x <= bounds.x + bounds.width + padding; x += CANVAS_DOT_GAP) {
      for (let y = startY; y <= bounds.y + bounds.height + padding; y += CANVAS_DOT_GAP) {
        ctx.beginPath()
        ctx.arc(x, y, 1.1, 0, Math.PI * 2)
        ctx.fill()
      }
    }
  }

  const groups = board.cards.filter((card): card is CanvasGroupCard => card.kind === 'group')
  const images = board.cards.filter((card): card is CanvasImageCard => card.kind === 'image')
  const notes = board.cards.filter((card): card is CanvasNoteCard => card.kind === 'note')
  for (const card of groups) drawGroupCard(ctx, card, theme)
  for (const card of notes) drawNoteCard(ctx, card)
  for (const card of images) await drawImageCard(ctx, card, theme, labels.imagePlaceholder ?? '')
  const byId = new Map(board.cards.map(card => [card.id, card]))
  for (const arrow of board.arrows) drawArrow(ctx, arrow, byId, theme)

  const blob = await new Promise<Blob | null>(resolve => {
    if (typeof canvas.toBlob !== 'function') { resolve(null); return }
    canvas.toBlob(resolve, 'image/png')
  })
  if (!blob) throw new Error('画板图片生成失败，请稍后再试。')
  return blob
}
