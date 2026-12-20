import { describe, expect, it, vi } from 'vitest'
import {
  isMemberAvatarSourceLowQuality,
  normalizedMemberAvatarDimensions,
  rotateNormalizedAvatarSource,
  validateDecodedMemberAvatarDimensions,
  validateGifMemberAvatarSource
} from './member-avatar-image'
import { MEMBER_AVATAR_LIMITS } from '@contracts'

describe('member avatar image limits', () => {
  it('normalizes without upsampling and caps the longest edge', () => {
    expect(normalizedMemberAvatarDimensions(1024, 1600)).toEqual({
      width: 1024,
      height: 1600
    })
    expect(normalizedMemberAvatarDimensions(4000, 3000)).toEqual({
      width: 2048,
      height: 1536
    })
    expect(normalizedMemberAvatarDimensions(3000, 4000)).toEqual({
      width: 1536,
      height: 2048
    })
  })

  it('a6_f34_0 normalizes without upsampling and caps the longest edge', () => {
    expect(normalizedMemberAvatarDimensions(1024, 1600)).toEqual({
      width: 1024,
      height: 1600
    })
    expect(normalizedMemberAvatarDimensions(3200, 2400)).toEqual({
      width: 2048,
      height: 1536
    })
    expect(normalizedMemberAvatarDimensions(3000, 4000)).toEqual({
      width: 1536,
      height: 2048
    })
  })

  it('a6_f34_2 normalizes without upsampling and caps the longest edge', () => {
    expect(normalizedMemberAvatarDimensions(1024, 1600)).toEqual({
      width: 1024,
      height: 1600
    })
    expect(normalizedMemberAvatarDimensions(4096, 3072)).toEqual({
      width: 2048,
      height: 1536
    })
    expect(normalizedMemberAvatarDimensions(3000, 4000)).toEqual({
      width: 1536,
      height: 2048
    })
  })

  it('a6_f34_1 normalizes without upsampling and caps the longest edge', () => {
    expect(normalizedMemberAvatarDimensions(1024, 1600)).toEqual({
      width: 1024,
      height: 1600
    })
    expect(normalizedMemberAvatarDimensions(3600, 2700)).toEqual({
      width: 2048,
      height: 1536
    })
    expect(normalizedMemberAvatarDimensions(3000, 4000)).toEqual({
      width: 1536,
      height: 2048
    })
  })

  it('rejects invalid, oversized and excessive-area dimensions', () => {
    for (const [width, height] of [
      [0, 512],
      [Number.NaN, 512],
      [8193, 512],
      [512, 8193],
      [8000, 5000]
    ]) {
      expect(() => validateDecodedMemberAvatarDimensions(width, height)).toThrow()
    }
  })

  it('warns below 512px while accepting small valid images', () => {
    expect(isMemberAvatarSourceLowQuality(64, 128)).toBe(true)
    expect(isMemberAvatarSourceLowQuality(256, 1024)).toBe(true)
    expect(isMemberAvatarSourceLowQuality(511, 800)).toBe(true)
    expect(isMemberAvatarSourceLowQuality(512, 512)).toBe(false)
  })

  it('validates animated GIF frame and cumulative decode limits', () => {
    expect(() => validateGifMemberAvatarSource(256, 256, 1)).not.toThrow()
    expect(() =>
      validateGifMemberAvatarSource(256, 256, MEMBER_AVATAR_LIMITS.maximumGifFrames)
    ).not.toThrow()
    expect(() =>
      validateGifMemberAvatarSource(256, 256, MEMBER_AVATAR_LIMITS.maximumGifFrames + 1)
    ).toThrow('200 帧')
    expect(() => validateGifMemberAvatarSource(0, 256, 1)).toThrow('尺寸无效')
    expect(() => validateGifMemberAvatarSource(255, 256, 1)).not.toThrow()
    expect(() => validateGifMemberAvatarSource(4096, 4096, 10)).toThrow('显示预算')
    expect(() => validateGifMemberAvatarSource(256, 256, 0)).toThrow('帧数无效')
  })
})

describe('avatar pixel rotation', () => {
  const still = { kind: 'raster' as const, sourcePng: new Uint8Array([1]), width: 640, height: 480 }

  it('rotates pixels onto a transposed canvas and returns the encoded source', async () => {
    const bitmap = { close: vi.fn() }
    const ctx = { setTransform: vi.fn(), drawImage: vi.fn() }
    const canvas = {
      width: 0, height: 0, getContext: () => ctx,
      toBlob: (done: (blob: Blob) => void) => done(new Blob([new Uint8Array([8])]))
    }
    vi.stubGlobal('createImageBitmap', async () => bitmap)
    vi.stubGlobal('document', { createElement: () => canvas })
    try {
      const rotated = await rotateNormalizedAvatarSource(still, 1)
      expect(ctx.setTransform).toHaveBeenCalledWith(0, 1, -1, 0, 480, 0)
      expect(ctx.drawImage).toHaveBeenCalledWith(bitmap, 0, 0)
      expect(rotated).toEqual({ ...still, width: 480, height: 640, sourcePng: new Uint8Array([8]) })
      await rotateNormalizedAvatarSource(still, -1)
      expect(ctx.setTransform).toHaveBeenLastCalledWith(0, -1, 1, 0, 0, 640)
      expect(bitmap.close).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('retains original bytes on a full turn and never flattens GIFs', async () => {
    const gif = { kind: 'gif' as const, sourceGif: new Uint8Array([7]), width: 128, height: 128 }
    expect(await rotateNormalizedAvatarSource(still, 4)).toBe(still)
    expect(await rotateNormalizedAvatarSource(gif, 1)).toBe(gif)
  })
})
