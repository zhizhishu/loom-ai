import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { botMemberAvatarRef } from '@contracts'
import { MemberAvatar } from './MemberAvatar'
import { BUILTIN_PRIMARY_BOT_AVATAR, defaultBotAvatar, defaultBotAvatarColor } from './default-bot-avatar'
import { OPEN_BOT_AVATAR_COLORS } from './open-bot-avatar-catalog'

const ASSET_ID = '00000000-0000-4000-8000-000000000001'

// The upstream engine owns the animation; this file proves which shape and color
// the member avatar hands it, and what happens when a rendition is unusable.
vi.mock('./OpenBotAvatar', async () => {
  const { createElement: h } = await import('react')
  return {
    OpenBotAvatar: (props: { definition: { id: string }; color: string }) =>
      h('span', {
        className: 'open-bot-avatar member-avatar-bot',
        'data-shape': props.definition.id,
        'data-color': props.color
      })
  }
})
vi.mock('./use-managed-avatar', () => ({
  useManagedAvatarUrl: vi.fn(() => ({ loading: false, url: null, image: null }))
}))

const { useManagedAvatarUrl } = await import('./use-managed-avatar')
const mockedManaged = vi.mocked(useManagedAvatarUrl)

const render = (props: Partial<Parameters<typeof MemberAvatar>[0]> = {}): string =>
  renderToStaticMarkup(createElement(MemberAvatar, {
    agentId: 'agent-1',
    avatarRef: null,
    displayName: 'Nova',
    ...props
  }))

function attribute(markup: string, name: string): string | null {
  const match = new RegExp(`${name}="([^"]*)"`).exec(markup)
  return match ? match[1] : null
}

describe('member avatar default bot shape', () => {
  it('renders the animated catalog avatar when the member has no avatar ref', () => {
    const markup = render()
    const expected = defaultBotAvatar('agent-1')
    expect(markup).toContain('class="open-bot-avatar member-avatar-bot"')
    expect(attribute(markup, 'data-shape')).toBe(expected?.shape.id)
    expect(attribute(markup, 'data-color')).toBe(expected?.color)
    // No black name badge: the initials only appear when a rendition fails.
    expect(markup).not.toContain('class="member-avatar-fallback"')
  })

  it('keeps one assistant on the same avatar everywhere it is rendered', () => {
    expect(render()).toBe(render())
    expect(attribute(render({ agentId: 'agent-2' }), 'data-shape')).toBe(
      defaultBotAvatar('agent-2')?.shape.id
    )
  })

  it('gives the built-in Pi primary the fixed cat instead of a hash', () => {
    const markup = render({ agentId: 'agent-pi', builtinPiPrimary: true })
    expect(attribute(markup, 'data-shape')).toBe('cat')
    expect(attribute(markup, 'data-color')).toBe(BUILTIN_PRIMARY_BOT_AVATAR.color)
    // Another runtime keeps its own hashed shape, not the primary's cat.
    expect(attribute(render({ agentId: 'agent-pi', builtinPiPrimary: false }), 'data-shape'))
      .toBe(defaultBotAvatar('agent-pi')?.shape.id)
  })

  it('renders a saved bot ref exactly as stored', () => {
    const markup = render({
      avatarRef: botMemberAvatarRef('star', '#f97316', ASSET_ID),
      builtinPiPrimary: true
    })
    expect(attribute(markup, 'data-shape')).toBe('star')
    expect(attribute(markup, 'data-color')).toBe('#f97316')
  })

  it('renders a managed picture and keeps the initials out of the way', () => {
    mockedManaged.mockReturnValue({ loading: false, url: 'blob:member-avatar', image: null })
    const markup = render({ avatarRef: `rovai://member-avatar/managed/${ASSET_ID}` })
    expect(markup).toContain('class="member-avatar-image"')
    expect(markup).toContain('src="blob:member-avatar"')
    expect(markup).not.toContain('open-bot-avatar')
    expect(markup).not.toContain('class="member-avatar-fallback"')
    mockedManaged.mockReturnValue({ loading: false, url: null, image: null })
  })

  it('falls back to the initial only when the rendition resource is unusable, on a palette color', () => {
    const unknownShape = render({
      avatarRef: `rovai://member-avatar/bot/retired-shape/abcdef/${ASSET_ID}/v1`
    })
    expect(unknownShape).toContain('member-avatar-fallback')
    expect(unknownShape).toContain('>N<')
    expect(unknownShape).not.toContain('open-bot-avatar')
    const style = /--member-avatar-fallback:(#[0-9a-f]{6})/.exec(unknownShape)
    expect(OPEN_BOT_AVATAR_COLORS).toContain(style?.[1])
    expect(style?.[1]).toBe(defaultBotAvatarColor('agent-1'))
    expect(style?.[1]).not.toBe('#252525')
    // White ink was the old badge; the ink now follows the palette color.
    expect(unknownShape).toMatch(/--member-avatar-fallback-ink:(#ffffff|#16181d)/)
  })
})
