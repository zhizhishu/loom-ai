import {
  OPEN_BOT_AVATAR_COLORS,
  OPEN_BOT_AVATAR_SHAPES,
  ORGANIC_AVATAR_COLORS,
  openBotAvatarShape,
  type OpenBotAvatarShape,
  type OrganicAvatar
} from './open-bot-avatar-catalog'

/** Legacy catalog fallback. Never reinterpret a user's saved cat as a LOOM face. */
export const BUILTIN_PRIMARY_BOT_AVATAR = {
  shapeId: 'cat',
  color: '#f4c026'
} as const

const SILHOUETTES = [
  'star', 'clover', 'flower', 'cloud', 'heart', 'teardrop', 'sparkle', 'pebble', 'gem', 'leaf',
  'blob', 'squircle', 'shield', 'dome', 'egg', 'hex', 'house', 'tablet', 'wedge', 'tile'
] as const

export interface DefaultBotAvatar {
  /** Legacy shape and color remain valid for consumers of the upstream engine. */
  shape: OpenBotAvatarShape
  color: string
  organic: OrganicAvatar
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

export function isBuiltinPrimaryAssistant(isBuiltinPiPrimary: boolean | null | undefined): boolean {
  return isBuiltinPiPrimary === true
}

/**
 * The animated shape and body color for an assistant that has no saved avatar.
 * Both come from the agentId, so one assistant looks the same in every surface
 * and across restarts. `null` means the shipped shape library is unusable: only
 * then does the caller fall back to the initials badge.
 */
export function defaultBotAvatar(
  agentId: string,
  isBuiltinPiPrimary?: boolean | null
): DefaultBotAvatar | null {
  const blinkDelay = (stableAvatarHash(`blink:${agentId}`) % 3200) / 1000
  if (isBuiltinPrimaryAssistant(isBuiltinPiPrimary)) {
    const primary = openBotAvatarShape(BUILTIN_PRIMARY_BOT_AVATAR.shapeId)
    if (primary) return { shape: primary, color: BUILTIN_PRIMARY_BOT_AVATAR.color,
      organic: { shape: 'loom', color: '#EC4899', blinkDelay } }
  }
  if (OPEN_BOT_AVATAR_SHAPES.length === 0) return null
  const shape = OPEN_BOT_AVATAR_SHAPES[
    stableAvatarHash(`shape:${agentId}`) % OPEN_BOT_AVATAR_SHAPES.length
  ]
  // Fold both halves so consecutive ids vary without sharing the palette's low-bit cycle.
  const seed = stableAvatarHash(`organic:${agentId}`)
  const silhouette = SILHOUETTES[((seed ^ (seed >>> 16)) >>> 0) % SILHOUETTES.length]
  const color = ORGANIC_AVATAR_COLORS[stableAvatarHash(`body:${agentId}`) % ORGANIC_AVATAR_COLORS.length]
  return { shape, color: defaultBotAvatarColor(agentId), organic: { shape: silhouette, color, blinkDelay } }
}

/** Match speaker accents to the generated face, not its legacy catalog swatch. */
export function botAccentColor(agentId: string, isBuiltinPiPrimary?: boolean | null): string {
  return defaultBotAvatar(agentId, isBuiltinPiPrimary)?.organic.color ?? defaultBotAvatarColor(agentId)
}

/** Legacy engine and resource-failure initial color, never written to the profile. */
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
  const channel = (n: number) => {
    const c = (n & 0xff) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const luminance = 0.2126 * channel(value >> 16) + 0.7152 * channel(value >> 8) + 0.0722 * channel(value)
  return luminance > 0.215 ? '#16181d' : '#ffffff'
}
