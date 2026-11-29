import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AgentProfile } from './types'
import type { AssistantRoleStarter } from './assistant-starters'
import { AssistantStudio } from './AssistantStudio'

// 弹窗在 SSR 里没有 portal；只留 children，好让名单直接进静态 HTML（先例 empty-panels-more.test.tsx）。
vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ children }: { children: ReactNode }) => children
}))
// 头像走真实 MemberAvatar 会去读浏览器能力；这里只验证名单（Avatar.test.tsx 同款替身）。
vi.mock('../MemberAvatar', async () => {
  const { createElement: h } = await import('react')
  return { MemberAvatar: (props: { displayName: string }) => h('span', { className: 'member-avatar' }, props.displayName) }
})
// 职业起点由另一条工作线落进 assistant-starters.ts；本用例用契约形状的固定夹具钉住接线，
// 这样无论那份导出是否已合入，助手名单的行为都能单独验证。
const starters = vi.hoisted((): readonly AssistantRoleStarter[] => [
  { id: 'engineer', name: '实现工程师', role: '工程实现', purpose: '把目标做成可运行的东西。', style: ['直接'] },
  { id: 'reviewer', name: '独立审查员', role: '审查', purpose: '独立检查实现与风险。', style: ['严谨'] }
])
vi.mock('./assistant-starters', async original => ({
  ...await original<typeof import('./assistant-starters')>(),
  ASSISTANT_ROLE_STARTERS: starters
}))

const environment = { client: { request: vi.fn() } } as never

const live = (agentId: string, displayName: string) =>
  ({ agentId, displayName, teamRole: '助手', presence: 'present', removedAt: null, memberOrder: 0 }) as unknown as AgentProfile

// 助手名单直接使用调用方给的当前成员；已移除成员不进入名单。
const agents = [
  live('a-nova', 'Nova'),
  live('a-iris', 'Iris'),
  { ...live('a-retired', 'Retired'), presence: 'removed', removedAt: '2026-01-01' } as unknown as AgentProfile
]

const renderStudio = () => renderToStaticMarkup(createElement(AssistantStudio, {
  open: true, environment, agents, theme: 'day', onClose: () => {}, onRefresh: async () => {}
}))

/** 只截助手名单那一块，避免与创建向导里的模板文案混在一起。 */
const rosterMarkup = (html: string): string => {
  const start = html.indexOf('ln-studio-roster')
  const end = html.indexOf('ln-studio-main')
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return html.slice(start, end)
}

describe('助手页直接使用传入的名单', () => {
  it('lists every live agent plus the create entry', () => {
    const roster = rosterMarkup(renderStudio())
    expect(roster).toContain('Nova')
    expect(roster).toContain('Iris')
    expect(roster).toContain('新建助手')
  })

  it('已移除成员不进入名单，Core 给多少就显示多少', () => {
    const roster = rosterMarkup(renderStudio())
    expect(roster).not.toContain('Retired')
    expect(roster.match(/ln-studio-person/g)).toHaveLength(3)
  })
})
