import { describe, expect, it } from 'vitest'
import {
  OPEN_BOT_AVATAR_COLORS, OPEN_BOT_AVATAR_SHAPES, ORGANIC_AVATAR_COLORS, ORGANIC_AVATAR_PATHS
} from './open-bot-avatar-catalog'
import {
  BUILTIN_PRIMARY_BOT_AVATAR,
  avatarInkFor,
  botAccentColor,
  defaultBotAvatar,
  defaultBotAvatarColor,
  isBuiltinPrimaryAssistant,
  stableAvatarHash
} from './default-bot-avatar'

describe('default bot avatar', () => {
  it('resolves the same animated shape and palette color for the same agent id', () => {
    const first = defaultBotAvatar('agent-stable')
    const second = defaultBotAvatar('agent-stable')
    expect(first).not.toBeNull()
    expect(second?.shape.id).toBe(first?.shape.id)
    expect(second?.color).toBe(first?.color)
    expect(second?.organic).toEqual(first?.organic)
    expect(botAccentColor('agent-stable', null)).toBe(first?.organic.color)
    // Only the shipped catalog may appear, and the color comes from its palette.
    expect(OPEN_BOT_AVATAR_SHAPES.map(shape => shape.id)).toContain(first?.shape.id)
    expect(OPEN_BOT_AVATAR_COLORS).toContain(first?.color)
    expect(defaultBotAvatarColor('agent-stable')).toBe(first?.color)
  })

  it('spreads different agents over more than one shape instead of one constant look', () => {
    const shapes = new Set(
      Array.from({ length: 40 }, (_, index) => defaultBotAvatar(`agent-${index}`)?.shape.id)
    )
    expect(shapes.size).toBeGreaterThan(3)
  })

  it('uses all 20 distinct non-primary silhouettes and 12 studio colors for generated faces', () => {
    const faces = Array.from({ length: 128 }, (_, index) => defaultBotAvatar(`agent-${index}`)!.organic)
    const silhouettes = new Set(faces.map(face => face.shape))
    // Square and tile share a path; loom is reserved for the primary.
    expect(silhouettes).toEqual(new Set(Object.keys(ORGANIC_AVATAR_PATHS).filter(id => id !== 'square' && id !== 'loom')))
    expect(silhouettes.size).toBe(20)
    const colors = new Set(faces.map(face => face.color))
    expect(colors).toEqual(new Set(ORGANIC_AVATAR_COLORS))
    expect(colors.size).toBe(12)
  })

  it('gives the primary a Sakura pink LOOM face while retaining the bright cat for the engine', () => {
    for (const agentId of ['agent-pi', 'agent-other']) {
      const avatar = defaultBotAvatar(agentId, true)
      expect(avatar?.shape.id).toBe('cat')
      expect(avatar?.shape.id).toBe(BUILTIN_PRIMARY_BOT_AVATAR.shapeId)
      expect(avatar?.color).toBe(BUILTIN_PRIMARY_BOT_AVATAR.color)
      expect(avatar?.color).toBe('#f4c026')
      expect(avatar?.organic).toMatchObject({ shape: 'loom', color: '#EC4899' })
      expect(botAccentColor(agentId, true)).toBe('#EC4899')
    }
    // The same agentId without a Pi runtime still resolves through its own hash,
    // so a saved or non-Pi assistant never silently becomes the primary.
    expect(isBuiltinPrimaryAssistant(true)).toBe(true)
    expect(isBuiltinPrimaryAssistant(false)).toBe(false)
    expect(isBuiltinPrimaryAssistant(null)).toBe(false)
    expect(isBuiltinPrimaryAssistant(undefined)).toBe(false)
  })

  it('hashes stably and differently per value', () => {
    expect(stableAvatarHash('agent-1')).toBe(stableAvatarHash('agent-1'))
    expect(stableAvatarHash('agent-1')).not.toBe(stableAvatarHash('agent-2'))
    expect(Number.isInteger(stableAvatarHash(''))).toBe(true)
    expect(stableAvatarHash('agent-1')).toBeGreaterThanOrEqual(0)
  })

  it('picks readable ink for every palette color, so no badge is a black square', () => {
    for (const color of OPEN_BOT_AVATAR_COLORS) {
      expect(['#ffffff', '#16181d']).toContain(avatarInkFor(color))
    }
    expect(avatarInkFor('#f4c026')).toBe('#16181d')
    expect(avatarInkFor('#1f7cf2')).toBe('#ffffff')
    expect(avatarInkFor('not-a-color')).toBe('#ffffff')
  })
})
