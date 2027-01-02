import { describe, expect, it, vi } from 'vitest'
import {
  botMemberAvatarRef,
  type MemberAvatarCrop,
  type SaveMemberAvatarAssetInput
} from '@contracts'
import type { ThreadClient } from '../camp-client'
import { OPEN_BOT_AVATAR_SHAPES, SPIRIT_AVATAR_SHAPE_IDS } from '../open-bot-avatar-catalog'
import {
  ASSISTANT_AVATAR_COLORS,
  ASSISTANT_AVATAR_SHAPES,
  assistantAvatarChoice,
  restoredAssistantAvatarRef,
  saveAssistantBotAvatar,
  saveAssistantUploadedAvatar
} from './assistant-avatar'

const ASSET_ID = '00000000-0000-4000-8000-000000000001'
const MANAGED_REF = `loom://member-avatar/managed/${ASSET_ID}`

// Canvas/Image are browser-only; the saves themselves are what these tests prove.
vi.mock('../member-avatar-image', () => ({
  rasterizeMemberAvatarSvg: vi.fn(async () => new Uint8Array([1, 2, 3])),
  deriveMemberAvatarIcon: vi.fn(async (source: { sourcePng: Uint8Array; width: number; height: number }, crop: MemberAvatarCrop) => ({
    ...source,
    iconPng: new Uint8Array([7, 8]),
    crop
  }))
}))

const { rasterizeMemberAvatarSvg } = await import('../member-avatar-image')
const mockedRasterize = vi.mocked(rasterizeMemberAvatarSvg)

function store(avatarRef = MANAGED_REF): {
  client: Pick<ThreadClient, 'memberAvatars'>
  save: ReturnType<typeof vi.fn>
} {
  const save = vi.fn(async (_input: SaveMemberAvatarAssetInput) => ({
    avatarRef,
    sourceWidth: 512,
    sourceHeight: 512,
    crop: { centerX: 0.5, centerY: 0.5, size: 1 }
  }))
  return {
    client: {
      memberAvatars: {
        save,
        selectSource: vi.fn(async () => null),
        read: vi.fn(async () => null)
      }
    } as unknown as Pick<ThreadClient, 'memberAvatars'>,
    save
  }
}

const still = { kind: 'raster' as const, sourcePng: new Uint8Array([4, 5, 6]), width: 480, height: 640 }
const animated = { kind: 'gif' as const, sourceGif: new Uint8Array([9, 9]), width: 300, height: 300 }
const crop = { centerX: 0.62, centerY: 0.35, size: 0.48 }

describe('assistant avatar library', () => {
  it('offers the nine spirits starting with a mint ghost and keeps all seven swatches', () => {
    expect(ASSISTANT_AVATAR_SHAPES.map(shape => shape.id)).toEqual(SPIRIT_AVATAR_SHAPE_IDS)
    expect(ASSISTANT_AVATAR_SHAPES[0]).toMatchObject({ id: 'ghost', defaultColor: '#14b3a5' })
    expect(ASSISTANT_AVATAR_COLORS).toEqual([
      '#14b3a5', '#ec4899', '#1f7cf2', '#f4c026', '#8b5cf6', '#f97316', '#1fbf68'
    ])
  })

  it('reads all 22 catalog shapes from saved refs, including those outside the grid', () => {
    expect(OPEN_BOT_AVATAR_SHAPES).toHaveLength(22)
    for (const { id } of OPEN_BOT_AVATAR_SHAPES) {
      const ref = botMemberAvatarRef(id, '#7a7a7a', ASSET_ID)
      expect(assistantAvatarChoice(ref)).toEqual({ shapeId: id, color: '#7a7a7a' })
    }
  })

  it('reads a saved bot ref back into shape and color, and ignores pictures', () => {
    expect(assistantAvatarChoice(botMemberAvatarRef('cat', '#F4C026', ASSET_ID))).toEqual({
      shapeId: 'cat',
      color: '#f4c026'
    })
    expect(assistantAvatarChoice(MANAGED_REF)).toBeNull()
    expect(assistantAvatarChoice(null)).toBeNull()
  })

  it('keeps only refs the contract can still render when a draft is recovered', () => {
    const bot = botMemberAvatarRef('star', '#f97316', ASSET_ID)
    expect(restoredAssistantAvatarRef(bot)).toBe(bot)
    expect(restoredAssistantAvatarRef(MANAGED_REF)).toBe(MANAGED_REF)
    expect(restoredAssistantAvatarRef('loom://member-avatar/builtin/builtin-1/v1')).toBeNull()
    expect(restoredAssistantAvatarRef(null)).toBeNull()
    expect(restoredAssistantAvatarRef(42)).toBeNull()
  })
})

describe('assistant avatar saving', () => {
  it.each(['cat', 'rocket', 'magnifier'])('saves %s as a managed still and returns its bot ref', async shapeId => {
    mockedRasterize.mockClear()
    const { client, save } = store()
    const ref = await saveAssistantBotAvatar(client, shapeId, '#f4c026')

    expect(ref).toBe(botMemberAvatarRef(shapeId, '#f4c026', ASSET_ID))
    expect(assistantAvatarChoice(ref)).toEqual({ shapeId, color: '#f4c026' })
    expect(mockedRasterize).toHaveBeenCalledTimes(1)
    const [svg, edge] = mockedRasterize.mock.calls[0] as unknown as [string, number]
    expect(svg).toContain('<svg')
    expect(svg.toLowerCase()).toContain('f4c026')
    expect(edge).toBe(512)

    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).toEqual({
      kind: 'image',
      source: new Uint8Array([1, 2, 3]),
      sourceWidth: 512,
      sourceHeight: 512,
      crop: { centerX: 0.5, centerY: 0.5, size: 1 }
    })
  })

  it('rejects an unknown shape or a non-canonical color before saving anything', async () => {
    const { client, save } = store()
    await expect(saveAssistantBotAvatar(client, 'not-a-shape', '#f4c026')).rejects.toThrow('外形')
    await expect(saveAssistantBotAvatar(client, 'cat', '#FFF')).rejects.toThrow('颜色')
    expect(save).not.toHaveBeenCalled()
  })

  it('saves the confirmed portrait source, matching icon and exact crop once', async () => {
    const { client, save } = store()
    const ref = await saveAssistantUploadedAvatar(client, still, crop)
    expect(ref).toBe(MANAGED_REF)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).toEqual({
      kind: 'raster',
      sourcePng: new Uint8Array([4, 5, 6]),
      iconPng: new Uint8Array([7, 8]),
      sourceWidth: 480,
      sourceHeight: 640,
      crop
    })
  })

  it('keeps an uploaded GIF animated instead of flattening it', async () => {
    const { client, save } = store()
    const ref = await saveAssistantUploadedAvatar(client, animated, crop)
    expect(ref).toBe(MANAGED_REF)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).toMatchObject({
      kind: 'gif',
      sourceGif: new Uint8Array([9, 9]),
      sourceWidth: 300,
      sourceHeight: 300,
      crop
    })
  })

  it('refuses a receipt that is not a managed asset', async () => {
    const { client } = store(botMemberAvatarRef('cat', '#f4c026', ASSET_ID))
    await expect(saveAssistantUploadedAvatar(client, still, crop)).rejects.toThrow('图片资产')
  })
})
