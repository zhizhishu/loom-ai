import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AgentProfile } from './types'
import { MemberAvatar } from '../MemberAvatar'
import { GroupAvatar, STACKED_MEMBERS } from './GroupAvatar'

vi.mock('../MemberAvatar', async () => {
  const { createElement: h } = await import('react')
  return {
    MemberAvatar: vi.fn((props: { agentId: string }) =>
      h('span', { className: 'member-avatar', 'data-agent': props.agentId }))
  }
})

const mockedMemberAvatar = vi.mocked(MemberAvatar)
const member = (agentId: string): AgentProfile => ({
  agentId, displayName: agentId, avatarRef: null
} as unknown as AgentProfile)

// 群头像照抄 Mikka `components/nav/group-avatar.tsx:22,29-35`：成员头像横向重叠、
// 最多三个；没有成员才退回标题首字母（旧 bug：「0.9.5 发版群」读成「0」）。
describe('group avatar stacks members instead of the title letter', () => {
  it('stacks at most three member avatars', () => {
    mockedMemberAvatar.mockClear()
    const html = renderToStaticMarkup(createElement(GroupAvatar, {
      title: '发版群', members: [member('a1'), member('a2'), member('a3'), member('a4'), member('a5')]
    }))
    expect(STACKED_MEMBERS).toBe(3)
    expect(mockedMemberAvatar).toHaveBeenCalledTimes(3)
    expect(mockedMemberAvatar.mock.calls.map(call => call[0].agentId)).toEqual(['a1', 'a2', 'a3'])
    expect(html).toContain('ln-group-avatar')
    expect(html).not.toContain('ln-avatar-fallback')
  })

  it('falls back to the title letter when the roster is empty or still unread', () => {
    mockedMemberAvatar.mockClear()
    for (const members of [undefined, null, [] as AgentProfile[]]) {
      const html = renderToStaticMarkup(createElement(GroupAvatar, { title: '发版群', members }))
      expect(html).toContain('ln-avatar-fallback')
      expect(html).toContain('>发<')
      expect(html).not.toContain('ln-group-avatar')
    }
    // 挂一行绝不因为画头像去读成员名单：这里一次成员头像请求都没有。
    expect(mockedMemberAvatar).not.toHaveBeenCalled()
  })

  it('keeps a single member visible as that member instead of inventing a stack', () => {
    mockedMemberAvatar.mockClear()
    const html = renderToStaticMarkup(createElement(GroupAvatar, { title: '发版群', members: [member('a1')] }))
    expect(html).toContain('ln-group-avatar')
    expect(mockedMemberAvatar).toHaveBeenCalledTimes(1)
  })
})

describe('group avatar composite variant', () => {
  it('overlaps a custom badge with just the first member when there is no primary', () => {
    mockedMemberAvatar.mockClear()
    const html = renderToStaticMarkup(createElement(GroupAvatar, {
      title: '发版群', members: [member('a1'), member('a2')], variant: 'composite', badgeText: 'EC'
    }))
    expect(html).toContain('class="ln-group-avatar is-composite" aria-hidden="true"')
    expect(html).toContain('--ln-avatar-size:34px;width:34px;height:34px')
    expect(html).toContain('class="ln-group-composite-disc" style="font-size:10px">EC</span>')
    expect(html).toContain('class="ln-group-composite-bot"')
    expect(html).toContain('--ln-avatar-size:22px')
    expect(mockedMemberAvatar.mock.calls.map(call => call[0].agentId)).toEqual(['a1'])
  })

  it('finds the primary beyond the stack limit without reordering the default stack', () => {
    const members = [member('a1'), member('a2'), member('a3'), { ...member('a4'), isBuiltinPiPrimary: true }]
    mockedMemberAvatar.mockClear()
    renderToStaticMarkup(createElement(GroupAvatar, { title: '群', members, variant: 'composite' }))
    expect(mockedMemberAvatar).toHaveBeenCalledTimes(1)
    expect(mockedMemberAvatar.mock.calls[0][0]).toMatchObject({ agentId: 'a4', builtinPiPrimary: true })

    mockedMemberAvatar.mockClear()
    const stack = renderToStaticMarkup(createElement(GroupAvatar, { title: '群', members, variant: 'stack' }))
    expect(stack).not.toContain('is-composite')
    expect(mockedMemberAvatar.mock.calls.map(call => call[0].agentId)).toEqual(['a1', 'a2', 'a3'])
  })

  it.each([
    { title: '👩🏽‍💻 developer', initial: '👩🏽‍💻', size: 56, font: 16, bot: 37 },
    { title: '发版群', initial: '发', size: 24, font: 9, bot: 16 },
    { title: '', initial: 'G', size: 34, font: 10, bot: 22 }
  ])('sizes the lead and uses the first grapheme or G for “$title”', ({ title, initial, size, font, bot }) => {
    const html = renderToStaticMarkup(createElement(GroupAvatar, {
      title, size, members: [member('a1')], variant: 'composite', badgeText: ''
    }))
    expect(html).toContain(`class="ln-group-composite-disc" style="font-size:${font}px">${initial}</span>`)
    expect(html).toContain(`--ln-avatar-size:${bot}px`)
  })

  it('keeps the title fallback instead of drawing a partial composite for an unread or empty roster', () => {
    mockedMemberAvatar.mockClear()
    for (const members of [undefined, null, [] as AgentProfile[]]) {
      const html = renderToStaticMarkup(createElement(GroupAvatar, {
        title: '发版群', members, variant: 'composite', badgeText: 'EC'
      }))
      expect(html).toContain('ln-avatar-fallback')
      expect(html).toContain('>发<')
      expect(html).not.toContain('ln-group-avatar')
    }
    expect(mockedMemberAvatar).not.toHaveBeenCalled()
  })
})
