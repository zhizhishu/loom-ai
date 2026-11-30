import {
  OPEN_BOT_AVATAR_COLORS,
  OPEN_BOT_AVATAR_SHAPES,
  openBotAvatarShape,
  type OpenBotAvatarShape
} from './open-bot-avatar-catalog'

/**
 * The assistant a caller already knows to be LOOM's built-in primary: Core seeds
 * it on the Pi runtime and binds Pi to it at startup (assistant-service.ts:40).
 */
const BUILTIN_PRIMARY_RUNTIME_KIND = 'pi'

/**
 * The built-in primary assistant keeps one recognizable face: the catalog cat in
 * a bright body color. Nothing is stored — the display layer only decides what an
 * assistant without a saved avatar looks like.
 */
export const BUILTIN_PRIMARY_BOT_AVATAR = {
  shapeId: 'cat',
  color: '#f4c026'
} as const

export interface DefaultBotAvatar {
  shape: OpenBotAvatarShape
  color: string
}

/** FNV-1a over code points: the same agentId always lands on the same avatar. */
export function stableAvatarHash(value: string): number {
  let hash = 0x811c9dc5
  for (const character of value) {
    hash ^= character.codePointAt(0) ?? 0
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export function isBuiltinPrimaryAssistant(runtimeKind: string | null | undefined): boolean {
  return runtimeKind === BUILTIN_PRIMARY_RUNTIME_KIND
}

/**
 * The animated shape and body color for an assistant that has no saved avatar.
 * Both come from the agentId, so one assistant looks the same in every surface
 * and across restarts. `null` means the shipped shape library is unusable: only
 * then does the caller fall back to the initials badge.
 */
export function defaultBotAvatar(
  agentId: string,
  runtimeKind?: string | null
): DefaultBotAvatar | null {
  if (isBuiltinPrimaryAssistant(runtimeKind)) {
    const primary = openBotAvatarShape(BUILTIN_PRIMARY_BOT_AVATAR.shapeId)
    if (primary) return { shape: primary, color: BUILTIN_PRIMARY_BOT_AVATAR.color }
  }
  if (OPEN_BOT_AVATAR_SHAPES.length === 0) return null
  const shape = OPEN_BOT_AVATAR_SHAPES[
    stableAvatarHash(`shape:${agentId}`) % OPEN_BOT_AVATAR_SHAPES.length
  ]
  return { shape, color: defaultBotAvatarColor(agentId) }
}

/** Body color from the same palette and the same agentId hash. */
export function defaultBotAvatarColor(agentId: string): string {
  return OPEN_BOT_AVATAR_COLORS[
    stableAvatarHash(`color:${agentId}`) % OPEN_BOT_AVATAR_COLORS.length
  ]
}

/** White ink on dark bodies, near-black on bright ones, so any letter stays legible. */
export function avatarInkFor(color: string): string {
  const match = /^#([0-9a-f]{6})$/i.exec(color)
  if (!match) return '#ffffff'
  const value = Number.parseInt(match[1], 16)
  const luminance = (
    0.299 * ((value >> 16) & 0xff)
    + 0.587 * ((value >> 8) & 0xff)
    + 0.114 * (value & 0xff)
  ) / 255
  return luminance > 0.62 ? '#16181d' : '#ffffff'
}
