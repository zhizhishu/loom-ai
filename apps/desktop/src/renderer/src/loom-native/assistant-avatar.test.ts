import { describe, expect, it, vi } from 'vitest'
import { botMemberAvatarRef, managedMemberAvatarRef } from '@contracts'
import {
  ASSISTANT_AVATAR_SHAPES,
  assistantAvatarChoice,
  restoredAssistantAvatarRef,
  saveAssistantBotAvatar
} from './assistant-avatar'

const mocks = vi.hoisted(() => ({ rasterize: vi.fn(), render: vi.fn() }))
vi.mock('../member-avatar-image', () => ({ rasterizeMemberAvatarSvg: mocks.rasterize }))
vi.mock('open-bot-avatar', async original => ({
  ...await original<typeof import('open-bot-avatar')>(),
  renderAvatarSvg: mocks.render
}))

const assetId = '00000000-0000-4000-8000-000000000001'

describe('assistant avatar choice', () => {
  it('reads a saved generic shape back into the picker state', () => {
    const shape = ASSISTANT_AVATAR_SHAPES[0]
    expect(assistantAvatarChoice(botMemberAvatarRef(shape.id, '#f97316', assetId)))
      .toEqual({ shapeId: shape.id, color: '#f97316' })
  })

  it('does not treat a name badge or an uploaded picture as a shape choice', () => {
    expect(assistantAvatarChoice(null)).toBeNull()
    expect(assistantAvatarChoice(managedMemberAvatarRef(assetId))).toBeNull()
  })
})

describe('assistant avatar draft recovery', () => {
  it('keeps current bot and managed references intact', () => {
    const bot = botMemberAvatarRef(ASSISTANT_AVATAR_SHAPES[0].id, '#f97316', assetId)
    expect(restoredAssistantAvatarRef(bot)).toBe(bot)
    expect(restoredAssistantAvatarRef(managedMemberAvatarRef(assetId)))
      .toBe(managedMemberAvatarRef(assetId))
  })

  it('drops retired built-in and malformed references instead of restoring them', () => {
    expect(restoredAssistantAvatarRef('rovai://member-avatar/builtin/builtin-1/v1')).toBeNull()
    expect(restoredAssistantAvatarRef('builtin://camp-companions/legacy/v1')).toBeNull()
    expect(restoredAssistantAvatarRef('file:///tmp/avatar.png')).toBeNull()
    expect(restoredAssistantAvatarRef(null)).toBeNull()
    expect(restoredAssistantAvatarRef(undefined)).toBeNull()
    expect(restoredAssistantAvatarRef(42)).toBeNull()
  })
})

describe('assistant avatar save', () => {
  it('saves one managed still and returns the bot reference that renders it', async () => {
    const shape = ASSISTANT_AVATAR_SHAPES[0]
    const save = vi.fn().mockResolvedValue({ avatarRef: managedMemberAvatarRef(assetId) })
    mocks.rasterize.mockResolvedValue(new Uint8Array([1, 2, 3]))
    mocks.render.mockReturnValue('<svg/>')
    const ref = await saveAssistantBotAvatar({ memberAvatars: { save } } as never, shape.id, '#f97316')
    expect(ref).toBe(botMemberAvatarRef(shape.id, '#f97316', assetId))
    expect(mocks.render).toHaveBeenCalledWith(shape.definition, { color: '#f97316', size: 512, reducedMotion: true })
    expect(mocks.rasterize).toHaveBeenCalledWith('<svg/>', 512)
    expect(save).toHaveBeenCalledWith({
      kind: 'image', source: new Uint8Array([1, 2, 3]),
      sourceWidth: 512, sourceHeight: 512,
      crop: { centerX: 0.5, centerY: 0.5, size: 1 }
    })
  })

  it('refuses an unknown shape or an off-spec colour before saving', async () => {
    const save = vi.fn()
    await expect(saveAssistantBotAvatar({ memberAvatars: { save } } as never, 'missing-shape', '#f97316'))
      .rejects.toThrow('外形')
    await expect(saveAssistantBotAvatar({ memberAvatars: { save } } as never, ASSISTANT_AVATAR_SHAPES[0].id, 'orange'))
      .rejects.toThrow('颜色')
    expect(save).not.toHaveBeenCalled()
  })
})
