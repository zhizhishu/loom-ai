import {
  MEMBER_AVATAR_BOT_COLOR_PATTERN,
  botMemberAvatarRef,
  parseControlledMemberAvatarRef,
  type MemberAvatarSourceSelection
} from '@contracts'
import { renderAvatarSvg } from 'open-bot-avatar'
import type { ThreadClient } from '../camp-client'
import { defaultAvatarCrop } from '../member-avatar-crop'
import {
  deriveMemberAvatarIcon,
  normalizeMemberAvatarSource,
  rasterizeMemberAvatarSvg
} from '../member-avatar-image'
import {
  OPEN_BOT_AVATAR_COLORS,
  OPEN_BOT_AVATAR_SHAPES,
  openBotAvatarShape,
  type OpenBotAvatarShape
} from '../open-bot-avatar-catalog'

export class AssistantAvatarMessageError extends Error {
  readonly key: string
  constructor(key: string) {
    super(key)
    this.name = 'AssistantAvatarMessageError'
    this.key = key
  }
}
export function assistantAvatarErrorKey(cause: unknown): string | null {
  return cause instanceof AssistantAvatarMessageError ? cause.key : null
}

/** The same still edge the managed member avatar path already accepts. */
const ASSISTANT_AVATAR_STILL_EDGE = 512

/**
 * The whole curated upstream shape library plus its palette. A shape carries no
 * name, role or person: applying one only writes the ref the user picked.
 */
export const ASSISTANT_AVATAR_SHAPES: readonly OpenBotAvatarShape[] = OPEN_BOT_AVATAR_SHAPES
export const ASSISTANT_AVATAR_COLORS = OPEN_BOT_AVATAR_COLORS

type AvatarStore = Pick<ThreadClient, 'memberAvatars'>

/** Read a saved bot ref back into the picker's shape/color state. */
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
 * Draft recovery keeps every current controlled avatar and drops only refs the
 * contract can no longer render (retired built-ins) or malformed values.
 */
export function restoredAssistantAvatarRef(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return parseControlledMemberAvatarRef(value)?.value ?? null
}

/**
 * Save the selected shape as an ordinary managed still PNG and return the bot ref
 * that renders it. This is the same asset path an uploaded picture uses, so an
 * assistant avatar is a member avatar, never a built-in identity.
 */
export async function saveAssistantBotAvatar(
  client: AvatarStore,
  shapeId: string,
  color: string
): Promise<string> {
  const shape = openBotAvatarShape(shapeId)
  if (!shape) throw new AssistantAvatarMessageError('这个头像外形不可用。')
  if (!MEMBER_AVATAR_BOT_COLOR_PATTERN.test(color)) throw new AssistantAvatarMessageError('头像颜色不可用。')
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
  if (managed?.kind !== 'managed') throw new AssistantAvatarMessageError('头像保存未返回可用的图片资产。')
  return botMemberAvatarRef(shape.id, color, managed.assetId)
}

/**
 * Save a picture the user chose through the existing Core member avatar IPC.
 * Animated GIFs stay animated (Core derives the frame-accurate icon); a still is
 * normalized and cropped through the same helpers the profile editor uses.
 */
export async function saveAssistantUploadedAvatar(
  client: AvatarStore,
  selection: MemberAvatarSourceSelection
): Promise<string> {
  const normalized = await normalizeMemberAvatarSource(selection)
  const crop = defaultAvatarCrop(normalized.width, normalized.height)
  if (normalized.kind === 'gif') {
    const saved = await client.memberAvatars.save({
      kind: 'gif',
      sourceGif: normalized.sourceGif,
      sourceWidth: normalized.width,
      sourceHeight: normalized.height,
      crop
    })
    return managedAvatarRef(saved.avatarRef)
  }
  const asset = await deriveMemberAvatarIcon(normalized, crop)
  const saved = await client.memberAvatars.save({
    kind: 'raster',
    sourcePng: asset.sourcePng,
    iconPng: asset.iconPng,
    sourceWidth: asset.width,
    sourceHeight: asset.height,
    crop: asset.crop
  })
  return managedAvatarRef(saved.avatarRef)
}

function managedAvatarRef(avatarRef: string): string {
  const parsed = parseControlledMemberAvatarRef(avatarRef)
  if (parsed?.kind !== 'managed') throw new AssistantAvatarMessageError('头像保存未返回可用的图片资产。')
  return parsed.value
}
