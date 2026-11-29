import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile } from './types'
import type { AssistantRoleStarter } from './assistant-presets'
import { AssistantStudio } from './AssistantStudio'
import { SHOW_HIDDEN_PRESETS_STORAGE_KEY, setShowHiddenPresets } from './assistant-visibility'

// 弹窗在 SSR 里没有 portal；只留 children，好让名单直接进静态 HTML（先例 empty-panels-more.test.tsx）。
vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ children }: { children: ReactNode }) => children
}))
// 头像走真实 MemberAvatar 会去读浏览器能力；这里只验证名单与开关（Avatar.test.tsx 同款替身）。
vi.mock('../MemberAvatar', async () => {
  const { createElement: h } = await import('react')
  return { MemberAvatar: (props: { displayName: string }) => h('span', { className: 'member-avatar' }, props.displayName) }
})
// 职业起点由另一条工作线落进 assistant-presets.ts；本用例用契约形状的固定夹具钉住接线，
// 这样无论那份导出是否已合入，助手名单的投影行为都能单独验证。
const starters = vi.hoisted((): readonly AssistantRoleStarter[] => [
  { id: 'engineer', name: '实现工程师', role: '工程实现', purpose: '把目标做成可运行的东西。', style: ['直接'] },
  { id: 'reviewer', name: '独立审查员', role: '审查', purpose: '独立检查实现与风险。', style: ['严谨'] }
])
vi.mock('./assistant-presets', async original => ({
  ...await original<typeof import('./assistant-presets')>(),
  ASSISTANT_ROLE_STARTERS: starters
}))

const storage = (initial: Record<string, string> = {}) => {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) }
  }
}
const environment = { client: { request: vi.fn() } } as never

const live = (agentId: string, displayName: string, legacy = false) =>
  ({ agentId, displayName, teamRole: '助手', presence: 'present', removedAt: null, memberOrder: 0, isUnusedLegacyPreset: legacy }) as unknown as AgentProfile

const agents = [
  live('a-hanzi', 'Hanzi'),
  live('a-luoke', 'Luoke', true),
  live('a-muwa', 'Muwa', true),
  live('a-mianzhi', 'Mianzhi', true),
  live('a-qilu', 'Qilu', true),
  live('a-linxi', 'Linxi')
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

afterEach(() => {
  vi.stubGlobal('localStorage', storage())
  setShowHiddenPresets(false)
  vi.unstubAllGlobals()
})

describe('助手页默认隐藏未使用的旧预置', () => {
  it('名单只列可见成员，并给出「显示已隐藏的预置成员」开关', () => {
    vi.stubGlobal('localStorage', storage())
    const roster = rosterMarkup(renderStudio())
    expect(roster).toContain('Hanzi')
    expect(roster).toContain('Linxi')
    expect(roster).not.toContain('Luoke')
    expect(roster).not.toContain('Muwa')
    expect(roster).not.toContain('Mianzhi')
    expect(roster).not.toContain('Qilu')
    expect(roster).toContain('新建助手')
    expect(roster).toContain('role="switch"')
    expect(roster).toContain('aria-checked="false"')
    expect(roster).toContain('4 位从未使用，已隐藏')
  })

  it('开关打开后四位预置回到名单，开关仍可关回去', () => {
    vi.stubGlobal('localStorage', storage({ [SHOW_HIDDEN_PRESETS_STORAGE_KEY]: 'true' }))
    const roster = rosterMarkup(renderStudio())
    for (const name of ['Luoke', 'Muwa', 'Mianzhi', 'Qilu']) expect(roster).toContain(name)
    expect(roster).toContain('aria-checked="true"')
  })

  it('没有标记的成员时名单不变，也不摆空开关', () => {
    vi.stubGlobal('localStorage', storage())
    const html = renderToStaticMarkup(createElement(AssistantStudio, {
      open: true, environment, agents: [live('a-hanzi', 'Hanzi')], theme: 'day', onClose: () => {}, onRefresh: async () => {}
    }))
    expect(rosterMarkup(html)).toContain('Hanzi')
    expect(rosterMarkup(html)).not.toContain('role="switch"')
  })
})
