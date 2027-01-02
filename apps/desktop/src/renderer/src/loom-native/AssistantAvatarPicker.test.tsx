import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { botMemberAvatarRef } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { AssistantAvatarPicker } from './AssistantAvatarPicker'
import { ASSISTANT_AVATAR_COLORS, ASSISTANT_AVATAR_SHAPES } from './assistant-avatar'

vi.mock('../use-managed-avatar', () => ({
  useManagedAvatarUrl: (ref: string | null) => ({ url: ref ? 'blob:managed-icon' : null, image: null, loading: false })
}))

const ASSET_ID = '00000000-0000-4000-8000-000000000001'

const client = {
  memberAvatars: {
    save: vi.fn(async () => ({ avatarRef: '', sourceWidth: 0, sourceHeight: 0, crop: { centerX: 0, centerY: 0, size: 0 } })),
    selectSource: vi.fn(async () => null),
    read: vi.fn(async () => null)
  }
} as unknown as Pick<ThreadClient, 'memberAvatars'>

function picker(value: string | null, disabled = false): string {
  return renderToStaticMarkup(createElement(AssistantAvatarPicker, {
    client, value, disabled, onChange: () => undefined
  }))
}

describe('assistant avatar picker', () => {
  it('offers every preset shape, the palette and a picture upload', () => {
    const html = picker(null)
    expect(html).toContain('aria-label="助手头像"')
    expect(html).toContain('aria-label="头像外形"')
    for (const shape of ASSISTANT_AVATAR_SHAPES) expect(html).toContain(`aria-label="${shape.name}"`)
    expect(html).toContain('aria-label="头像颜色"')
    for (const color of ASSISTANT_AVATAR_COLORS) expect(html).toContain(`aria-label="${color}"`)
    expect(html).toContain('使用这个外形')
    expect(html).toContain('上传图片')
  })

  it('always offers the automatic quick option with the LOOM mark at the top', () => {
    const states = [
      picker(null),
      picker(botMemberAvatarRef('cat', '#f4c026', ASSET_ID)),
      picker(`loom://member-avatar/managed/${ASSET_ID}`)
    ]
    for (const html of states) {
      expect(html).toContain('class="ln-assistant-avatar-auto"')
      expect(html).toContain('class="ln-brand-mark"')
      expect(html).toContain('alt="LOOM"')
      expect(html).toContain('灵动本命默认（自动匹配樱花粉/多彩灵动体与眼神追踪）')
      const body = html.indexOf('class="ln-assistant-avatar-body"')
      const quick = html.indexOf('class="ln-assistant-avatar-auto"')
      expect(quick).toBeGreaterThan(body)
      expect(quick).toBeLessThan(html.indexOf('class="ln-assistant-avatar-shapes"'))
    }
  })

  it('shows the saved shape and color as the pressed choice', () => {
    const html = picker(botMemberAvatarRef('cat', '#f4c026', ASSET_ID))
    expect(html).toContain('aria-pressed="true" aria-label="Cat"')
    expect(html).toContain('aria-pressed="true" aria-label="#f4c026"')
    // 已保存头像时可以退回自动头像，未保存时不出现这个动作。
    expect(html).toContain('恢复自动头像')
    expect(picker(null)).not.toContain('恢复自动头像')
  })

  it('previews the uploaded icon instead of implying a selected shape', () => {
    const html = picker(`loom://member-avatar/managed/${ASSET_ID}`)
    expect(html).toContain('src="blob:managed-icon"')
    expect(html).toContain('恢复自动头像')
    expect(html).not.toContain('aria-pressed="true"')
    expect(client.memberAvatars.save).not.toHaveBeenCalled()
  })

  it('disables every control while the caller is saving', () => {
    const enabled = picker(null)
    expect(enabled).toMatch(/<button(?![^>]*disabled)[^>]*class="ln-assistant-avatar/)
    expect(enabled).toMatch(/<button(?![^>]*disabled)[^>]*class="ln-assistant-avatar-auto"/)
    const html = picker(null, true)
    expect(html).not.toMatch(/<button(?![^>]*disabled)[^>]*class="ln-assistant-avatar/)
    expect(html).toMatch(/<button[^>]*class="ln-assistant-avatar-auto"[^>]*disabled=""/)
  })
})
