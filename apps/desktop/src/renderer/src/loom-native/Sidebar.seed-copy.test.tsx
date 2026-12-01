import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AgentProfile, MissionRecord, NavigationSnapshot } from '@contracts'
import type { ConversationItem } from './types'
import { Sidebar } from './Sidebar'
import { conversationItems } from './service'
import { changeInterfaceLanguage } from '../interface-language'
import { languageTestApi } from '../interface-language-test-api'

// 头像走真实 MemberAvatar 会去读浏览器能力；这里只验证列表内容。
vi.mock('../MemberAvatar', async () => {
  const { createElement: h } = await import('react')
  return { MemberAvatar: (props: { displayName: string }) => h('span', { className: 'member-avatar' }, props.displayName) }
})

const PI = 'Pi 主助手'
const PI_ROLE = '内置主助手'

const pi = {
  agentId: 'agent_pi', displayName: PI, teamRole: PI_ROLE,
  professionalResponsibilities: '负责把用户目标拆解为可执行的成员任务，跟踪执行结果并如实回报，不代替用户接受成果。',
  presence: 'present', removedAt: null, memberOrder: 0, isBuiltinPiPrimary: true
} as unknown as AgentProfile
const nova = {
  agentId: 'a-nova', displayName: 'Nova', teamRole: '开发者',
  presence: 'present', removedAt: null, memberOrder: 1
} as unknown as AgentProfile

function navigation(): NavigationSnapshot {
  return {
    schemaVersion: 3,
    throughGlobalSequence: 4,
    quickChat: {
      totalCount: 1,
      recentThreads: [{
        id: 'thread-lead', title: '早间同步', activationState: 'active', projectBindingKind: 'bound',
        projectPath: '/w/loom-demo', defaultLead: { agentId: 'agent_pi', displayName: PI },
        marker: 'read', lastActivityAt: '2026-12-01T02:00:00.000Z',
        lastActivityGlobalSequence: 2, latestCompletionGlobalSequence: 0, version: 1
      }]
    },
    projects: []
  } as unknown as NavigationSnapshot
}

/** 使命标题正好等于内置 Pi 的种子名：它是用户数据，任何语言下都必须原样显示。 */
function missions(): MissionRecord[] {
  return [{
    missionId: 'mission-equal', threadId: 'thread-mission', title: PI, description: PI,
    defaultLeadAgentId: 'agent_pi', hasUnread: false, runningAgentIds: [], updatedAt: '2026-12-01T01:00:00.000Z'
  } as unknown as MissionRecord]
}

function render(items: ConversationItem[], agents: AgentProfile[]): string {
  return renderToStaticMarkup(createElement(Sidebar, {
    agents, items, selectedId: null, loading: false, onSelect: () => {}, onCreate: () => {}, onCollapse: () => {}
  }))
}

describe('会话列表的种子副本只在渲染期本地化', () => {
  it('keeps raw subtitles with an explicit origin and never caches a translation', async () => {
    await changeInterfaceLanguage(languageTestApi, 'en')
    try {
      const items = conversationItems([pi, nova], navigation(), missions())
      const missionRow = items.find(item => item.id === 'thread-mission')!
      const leadRow = items.find(item => item.id === 'thread-lead')!
      expect(missionRow).toMatchObject({ subtitle: PI, subtitleOrigin: 'mission' })
      expect(leadRow).toMatchObject({ subtitle: PI, subtitleOrigin: 'lead-name' })
      expect(items.find(item => item.id === 'agent:a-nova')).toMatchObject({ subtitle: '开发者', subtitleOrigin: 'lead-role' })
    } finally {
      await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    }
  })

  it('localizes the Pi lead row in English, keeps the equal mission title, and restores Chinese afterwards', async () => {
    await changeInterfaceLanguage(languageTestApi, 'en')
    const items = conversationItems([pi, nova], navigation(), missions())
    let english = ''
    try {
      english = render(items, [pi, nova])
      // 主助手会话的副标题按当前语言显示……
      expect(english).toContain('Pi primary assistant')
      // ……但使命标题与使命副标题都是用户数据，哪怕字面等于种子名也原样保留。
      expect(english).toContain(`<strong>${PI}</strong>`)
      expect(english).toContain(`<span>${PI}</span>`)
    } finally {
      await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    }
    const chinese = render(items, [pi, nova])
    expect(chinese).not.toContain('Pi primary assistant')
    expect(chinese).toContain(`<span>${PI}</span>`)
  })

  it('keeps the built-in hero name and role on the live language', async () => {
    // Pi 没有自己的会话行：它作为 hero 出现，副标题就是它的职责字段。
    const items = conversationItems([pi, nova], { ...navigation(), quickChat: { totalCount: 0, recentThreads: [] } } as unknown as NavigationSnapshot, [])
    await changeInterfaceLanguage(languageTestApi, 'en')
    let english = ''
    try {
      english = render(items, [pi, nova])
      expect(english).toContain('ln-primary-hero')
      expect(english).toContain('Pi primary assistant')
      expect(english).toContain('Built-in primary assistant')
    } finally {
      await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    }
    const chinese = render(items, [pi, nova])
    expect(chinese).toContain('ln-primary-hero')
    expect(chinese).toContain(PI)
    expect(chinese).toContain(PI_ROLE)
    expect(chinese).not.toContain('Built-in primary assistant')
  })
})
