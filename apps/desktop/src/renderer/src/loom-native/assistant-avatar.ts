import {
  MEMBER_AVATAR_BOT_COLOR_PATTERN,
  botMemberAvatarRef,
  parseControlledMemberAvatarRef
} from '@contracts'
import { renderAvatarSvg } from 'open-bot-avatar'
import type { ThreadClient } from '../camp-client'
import { rasterizeMemberAvatarSvg } from '../member-avatar-image'
import {
  OPEN_BOT_AVATAR_COLORS,
  OPEN_BOT_AVATAR_SHAPES,
  openBotAvatarShape,
  type OpenBotAvatarShape
} from '../open-bot-avatar-catalog'

/** The same still edge the member avatar editor uses for a shape-backed PNG. */
const ASSISTANT_AVATAR_STILL_EDGE = 512

/**
 * Generic shape choices for a new assistant. A shape carries no name, role or
 * person; the assistant only ever gets the ref the user explicitly applies.
 * Keep the grid small enough to stay usable on a narrow first screen.
 */
export const ASSISTANT_AVATAR_SHAPES: readonly OpenBotAvatarShape[] =
  OPEN_BOT_AVATAR_SHAPES.slice(0, 8)

export const ASSISTANT_AVATAR_COLORS = OPEN_BOT_AVATAR_COLORS

/** Read back a bot ref into the picker's shape/colour state. */
export function assistantAvatarChoice(
  value: string | null
): { shapeId: string; color: string } | null {
  if (!value) return null
  const parsed = parseControlledMemberAvatarRef(value)
  return parsed?.kind === 'bot' && openBotAvatarShape(parsed.id)
    ? { shapeId: parsed.id, color: parsed.color }
    : null
}

/**
 * Draft recovery keeps every current controlled avatar and drops only refs that
 * the contract can no longer render (retired built-ins) or malformed values.
 * Clearing all saved avatars would also change the retry signature.
 */
export function restoredAssistantAvatarRef(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return parseControlledMemberAvatarRef(value)?.value ?? null
}

/**
 * Save the selected generic shape as a managed still PNG and return the bot
 * ref that renders it. This is the same asset path the member editor uses, so
 * an assistant avatar is an ordinary member avatar, never a built-in identity.
 */
export async function saveAssistantBotAvatar(
  client: Pick<ThreadClient, 'memberAvatars'>,
  shapeId: string,
  color: string
): Promise<string> {
  const shape = openBotAvatarShape(shapeId)
  if (!shape) throw new Error('这个头像外形不可用。')
  if (!MEMBER_AVATAR_BOT_COLOR_PATTERN.test(color)) throw new Error('头像颜色不可用。')
  const svg = renderAvatarSvg(shape.definition, {
    color,
    size: ASSISTANT_AVATAR_STILL_EDGE,
    reducedMotion: true
  })
  const png = await rasterizeMemberAvatarSvg(svg, ASSISTANT_AVATAR_STILL_EDGE)
  const saved = await client.memberAvatars.save({
    kind: 'image',
    source: png,
    sourceWidth: ASSISTANT_AVATAR_STILL_EDGE,
    sourceHeight: ASSISTANT_AVATAR_STILL_EDGE,
    crop: { centerX: 0.5, centerY: 0.5, size: 1 }
  })
  const managed = parseControlledMemberAvatarRef(saved.avatarRef)
  if (managed?.kind !== 'managed') throw new Error('头像保存未返回可用的图片资产。')
  return botMemberAvatarRef(shape.id, color, managed.assetId)
}
