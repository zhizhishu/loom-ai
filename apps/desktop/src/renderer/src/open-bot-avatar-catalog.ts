import { examples, validateAvatar, type AvatarDefinition } from 'open-bot-avatar'
import book from './assets/open-bot-avatar/book.json'
import brain from './assets/open-bot-avatar/brain.json'
import bull from './assets/open-bot-avatar/bull.json'
import bunny from './assets/open-bot-avatar/bunny.json'
import camera from './assets/open-bot-avatar/camera.json'
import cat from './assets/open-bot-avatar/cat.json'
import cloud from './assets/open-bot-avatar/cloud.json'
import ghost from './assets/open-bot-avatar/ghost.json'
import magnifier from './assets/open-bot-avatar/magnifier.json'
import paintBrush from './assets/open-bot-avatar/paint-brush.json'
import palette from './assets/open-bot-avatar/palette.json'
import rocket from './assets/open-bot-avatar/rocket.json'
import shield from './assets/open-bot-avatar/shield.json'
import star from './assets/open-bot-avatar/star.json'
import witchHat from './assets/open-bot-avatar/witch-hat.json'
import paletteColors from './assets/open-bot-avatar/colors.json'

export interface OpenBotAvatarShape {
  id: string
  name: string
  /** Curated body color used when a ref does not carry one. */
  defaultColor: string
  definition: AvatarDefinition
}

const RAW_DEFINITIONS: readonly unknown[] = [
  // Official engine examples first (controller, mug, sprout, …), then the
  // vendored gallery; duplicates and invalid entries are dropped below.
  ...examples,
  book,
  brain,
  bull,
  bunny,
  camera,
  cat,
  cloud,
  ghost,
  magnifier,
  paintBrush,
  palette,
  rocket,
  shield,
  star,
  witchHat
]

const DEFAULT_COLOR = '#f97316'
const COLORS = paletteColors as Readonly<Record<string, string>>

/**
 * The curated, offline shape library. Definitions ship as data and are
 * validated locally, so a broken or duplicated entry is dropped instead of
 * reaching the renderer. Only these ids may appear in a bot avatar ref.
 */
export const OPEN_BOT_AVATAR_SHAPES: readonly OpenBotAvatarShape[] = (() => {
  const shapes: OpenBotAvatarShape[] = []
  const seen = new Set<string>()
  for (const raw of RAW_DEFINITIONS) {
    const result = validateAvatar(raw)
    if (!result.ok) continue
    const { id, name } = result.value
    if (seen.has(id)) continue
    seen.add(id)
    shapes.push({
      id,
      name,
      defaultColor: COLORS[id] ?? DEFAULT_COLOR,
      definition: result.value as AvatarDefinition
    })
  }
  return shapes
})()

const SHAPES_BY_ID = new Map(OPEN_BOT_AVATAR_SHAPES.map(shape => [shape.id, shape]))

export function openBotAvatarShape(id: string): OpenBotAvatarShape | null {
  return SHAPES_BY_ID.get(id) ?? null
}

/** Existing saved choices must still have a selected swatch in the engine picker. */
export const OPEN_BOT_AVATAR_COLORS = [
  '#1f7cf2', '#f97316', '#ec4899', '#8b5cf6', '#1fbf68', '#14b3a5', '#f4c026'
] as const

/** Matte studio palette for generated faces only. */
export const ORGANIC_AVATAR_COLORS = [
  '#4a8af4', '#6f61e8', '#36b36c', '#f27a34', '#25b5c7', '#ea4f8b',
  '#2a2d34', '#977255', '#e45757', '#f0b62b', '#2db9cb', '#8a8f98'
] as const

// Compact Bézier silhouettes in RokBot's 100-unit design box. These are display
// defaults, not additional ids in the persisted open-bot-avatar protocol.
export const ORGANIC_AVATAR_PATHS = {
  squircle: 'M50 6C82 6 94 18 94 50C94 82 82 94 50 94C18 94 6 82 6 50C6 18 18 6 50 6Z',
  pebble: 'M46 10C74 8 92 24 91 50C90 76 72 91 46 90C20 89 8 73 9 50C10 26 20 12 46 10Z',
  cloud: 'M11 55C1 27 24 7 49 13C63 6 76 12 82 26C105 35 104 67 76 77C68 88 55 93 42 87C21 97 1 77 11 55Z',
  flower: 'M17 25C21 1 46 -5 58 14C76 3 93 20 85 36C106 44 101 69 83 76C76 100 53 104 42 86C24 98 7 78 16 64C-5 56 -1 33 17 25Z',
  clover: 'M38 14C53 -5 86 11 83 37C109 53 95 94 62 86C46 106 12 90 17 63C-10 44 5 6 38 14Z',
  sparkle: 'M44 2Q56 0 69 28Q98 33 98 47Q98 59 75 71Q70 96 55 98Q42 99 30 73Q2 67 2 53Q2 41 25 29Q30 5 44 2Z',
  tile: 'M13 19L60 6Q72 2 77 14L96 57Q103 74 85 81L39 94Q28 98 22 85L4 44Q-3 26 13 19Z',
  blob: 'M49 4C77 4 95 24 95 49C95 76 73 96 48 95C19 94 4 76 4 49C4 20 24 4 49 4Z',
  loom: 'M8 43C8 18 25 5 46 5C58 5 64 11 73 9Q89 6 91 23L94 51C96 79 76 95 50 95C22 95 3 78 6 55Z'
} as const
export type OrganicAvatarShape = keyof typeof ORGANIC_AVATAR_PATHS
export type OrganicAvatar = { shape: OrganicAvatarShape; color: string; blinkDelay: number }
