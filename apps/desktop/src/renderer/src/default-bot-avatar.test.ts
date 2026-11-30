import { describe, expect, it } from 'vitest'
import { OPEN_BOT_AVATAR_COLORS, OPEN_BOT_AVATAR_SHAPES } from './open-bot-avatar-catalog'
import {
  BUILTIN_PRIMARY_BOT_AVATAR,
  avatarInkFor,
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

  it('keeps the built-in Pi primary on the bright cat', () => {
    for (const agentId of ['agent-pi', 'agent-other']) {
      const avatar = defaultBotAvatar(agentId, 'pi')
      expect(avatar?.shape.id).toBe('cat')
      expect(avatar?.shape.id).toBe(BUILTIN_PRIMARY_BOT_AVATAR.shapeId)
      expect(avatar?.color).toBe(BUILTIN_PRIMARY_BOT_AVATAR.color)
      expect(avatar?.color).toBe('#f4c026')
    }
    // The same agentId without a Pi runtime still resolves through its own hash,
    // so a saved or non-Pi assistant never silently becomes the primary.
    expect(isBuiltinPrimaryAssistant('pi')).toBe(true)
    expect(isBuiltinPrimaryAssistant('codex-cli')).toBe(false)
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
