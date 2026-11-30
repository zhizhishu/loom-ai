import { describe, expect, it, vi } from 'vitest'
import {
  botMemberAvatarRef,
  type MemberAvatarSourceSelection,
  type SaveMemberAvatarAssetInput
} from '@contracts'
import type { ThreadClient } from '../camp-client'
import {
  ASSISTANT_AVATAR_COLORS,
  ASSISTANT_AVATAR_SHAPES,
  assistantAvatarChoice,
  restoredAssistantAvatarRef,
  saveAssistantBotAvatar,
  saveAssistantUploadedAvatar
} from './assistant-avatar'

const ASSET_ID = '00000000-0000-4000-8000-000000000001'
const MANAGED_REF = `rovai://member-avatar/managed/${ASSET_ID}`

// Canvas/Image are browser-only; the saves themselves are what these tests prove.
vi.mock('../member-avatar-image', () => ({
  rasterizeMemberAvatarSvg: vi.fn(async () => new Uint8Array([1, 2, 3])),
  normalizeMemberAvatarSource: vi.fn(async (selection: MemberAvatarSourceSelection) => (
    selection.mediaType === 'image/gif'
      ? { kind: 'gif', sourceGif: new Uint8Array([9, 9]), width: 300, height: 300 }
      : { kind: 'raster', sourcePng: new Uint8Array([4, 5, 6]), width: 640, height: 480 }
  )),
  deriveMemberAvatarIcon: vi.fn(async (source: { sourcePng: Uint8Array; width: number; height: number }) => ({
    ...source,
    iconPng: new Uint8Array([7, 8]),
    crop: { centerX: 0.5, centerY: 0.38, size: 0.72 }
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

const selection = (mediaType: 'image/png' | 'image/gif'): MemberAvatarSourceSelection => ({
  displayName: 'avatar.png',
  mediaType,
  bytes: new Uint8Array([1]),
  inspectedWidth: 640,
  inspectedHeight: 480,
  byteLength: 1,
  ...(mediaType === 'image/gif' ? { frameCount: 4, loopCount: 1 } : {})
})

describe('assistant avatar library', () => {
  it('offers the whole curated shape library and its palette', () => {
    expect(ASSISTANT_AVATAR_SHAPES.length).toBeGreaterThan(8)
    expect(ASSISTANT_AVATAR_SHAPES.map(shape => shape.id)).toContain('cat')
    expect(ASSISTANT_AVATAR_COLORS.length).toBeGreaterThan(3)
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
    expect(restoredAssistantAvatarRef('rovai://member-avatar/builtin/builtin-1/v1')).toBeNull()
    expect(restoredAssistantAvatarRef(null)).toBeNull()
    expect(restoredAssistantAvatarRef(42)).toBeNull()
  })
})

describe('assistant avatar saving', () => {
  it('saves a chosen preset as a managed still and returns the bot ref', async () => {
    mockedRasterize.mockClear()
    const { client, save } = store()
    const ref = await saveAssistantBotAvatar(client, 'cat', '#f4c026')

    expect(ref).toBe(botMemberAvatarRef('cat', '#f4c026', ASSET_ID))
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

  it('saves an uploaded still through the existing raster member avatar path', async () => {
    const { client, save } = store()
    const ref = await saveAssistantUploadedAvatar(client, selection('image/png'))
    expect(ref).toBe(MANAGED_REF)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).toEqual({
      kind: 'raster',
      sourcePng: new Uint8Array([4, 5, 6]),
      iconPng: new Uint8Array([7, 8]),
      sourceWidth: 640,
      sourceHeight: 480,
      crop: { centerX: 0.5, centerY: 0.38, size: 0.72 }
    })
  })

  it('keeps an uploaded GIF animated instead of flattening it', async () => {
    const { client, save } = store()
    const ref = await saveAssistantUploadedAvatar(client, selection('image/gif'))
    expect(ref).toBe(MANAGED_REF)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).toMatchObject({
      kind: 'gif',
      sourceGif: new Uint8Array([9, 9]),
      sourceWidth: 300,
      sourceHeight: 300
    })
  })

  it('refuses a receipt that is not a managed asset', async () => {
    const { client } = store(botMemberAvatarRef('cat', '#f4c026', ASSET_ID))
    await expect(saveAssistantUploadedAvatar(client, selection('image/png'))).rejects.toThrow('图片资产')
  })
})
