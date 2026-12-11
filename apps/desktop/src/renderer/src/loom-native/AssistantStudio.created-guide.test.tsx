// @vitest-environment happy-dom
/**
 * 新建 Bot 完成后的「下一步」直达入口与独立记忆 Tab 的接线：
 * - 引导条只提供已有去处（记忆 Tab / 能力 Tab / 调用方给的 RoomDialog 入口），没有后者就不画那个按钮；
 * - 记忆 Tab 真的注册在 Studio 的分区里，点开就按当前助手去读 memory.list。
 *
 * 静态形状用 `renderToStaticMarkup` 钉；点开分区必须真挂载，所以后半段用 `createRoot` + `act`
 * 在 happy-dom 里跑同一份 Studio（与 ThinkingBubble.test.tsx 同一做法）。
 */
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile, MemoryLibraryView, MemoryRecord } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { AssistantCreatedGuide, AssistantMemoryTab, AssistantStudio } from './AssistantStudio'

// 弹窗在 happy-dom 里走 radix portal；只留 children，避免测的是浮层实现而不是分区内容。
vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ children, open }: { children: ReactNode; open: boolean }) => (open ? children : null)
}))
// 头像走真实 MemberAvatar 会去读浏览器能力；引导条与记忆接线都不依赖头像实现。
vi.mock('../MemberAvatar', async () => {
  const { createElement: h } = await import('react')
  return { MemberAvatar: vi.fn((props: { displayName: string }) => h('span', { className: 'member-avatar' }, props.displayName)) }
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = '2026-12-01T10:00:00.000Z'
const bot: AgentProfile = {
  agentId: 'bot-a', displayName: 'Nova', avatarRef: null, accent: null, teamRole: '助手',
  professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
  defaultCapabilities: [], presence: 'present', runtimeConfiguration: null,
  runtimeReadiness: { status: 'runtime_not_configured', blockers: [] },
  memberOrder: 0, version: 1, createdAt: at, updatedAt: at, removedAt: null
}
const memory: MemoryRecord = {
  id: 'own-1', scope: 'companion', kind: 'preference', creationOrigin: 'agent',
  companionAgentId: 'bot-a', relationshipAgentIds: [], direction: null, directedActorAgentId: null,
  lifecycle: 'active', currentRevisionId: 'revision-1', currentBody: '这个助手自己的偏好', currentBodyUtf8Bytes: 12,
  currentRetrievalKeys: [], reviewAfter: null, reviewDue: false,
  outgoingSuccessorIds: [], incomingPredecessorIds: [],
  version: 3, createdAt: at, updatedAt: at, retiredAt: null, forgottenAt: null, revisions: []
}
const library: MemoryLibraryView = { memories: [memory], capacities: [] }

const mounted: Array<{ root: Root; host: HTMLElement }> = []
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => { root.unmount() })
    host.remove()
  }
})

describe('新建完成后的直达入口', () => {
  it('记忆与能力总是可达，建群只在调用方给了入口时才出现', () => {
    const withoutRoom = renderToStaticMarkup(createElement(AssistantCreatedGuide, { onOpen: () => {} }))
    expect(withoutRoom).toContain('data-testid="assistant-guide-memory"')
    expect(withoutRoom).toContain('data-testid="assistant-guide-capabilities"')
    expect(withoutRoom).not.toContain('data-testid="assistant-guide-room"')
    expect(withoutRoom).toContain('下一步')

    const withRoom = renderToStaticMarkup(createElement(AssistantCreatedGuide, { onOpen: () => {}, onCreateRoom: () => {} }))
    expect(withRoom).toContain('data-testid="assistant-guide-room"')
    expect(withRoom).toContain('记忆')
    expect(withRoom).toContain('能力')
    expect(withRoom).toContain('新建群聊')
  })

  it('没有选中助手时记忆 Tab 什么都不画，不去猜一个默认助手', () => {
    const environment = { client: { request: vi.fn() } } as unknown as BusinessEnvironment
    expect(renderToStaticMarkup(createElement(AssistantMemoryTab, { environment, agent: null }))).toBe('')
  })

  // SSR 只能证明按钮在；这里真挂载再点，钉住点击真的把调用方回调跑起来（与 LoomApp 将要接的 setNewRoom 一致）。
  it('建群按钮点击调用 onCreateRoom，记忆按钮走 onOpen(memory)', async () => {
    const onCreateRoom = vi.fn()
    const onOpen = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    mounted.push({ root, host })
    await act(async () => {
      root.render(createElement(AssistantCreatedGuide, { onOpen, onCreateRoom }))
      await flush()
    })
    const room = host.querySelector('[data-testid="assistant-guide-room"]')
    expect(room).not.toBeNull()
    await act(async () => {
      ;(room as HTMLElement).click()
      await flush()
    })
    expect(onCreateRoom).toHaveBeenCalledTimes(1)
    expect(onOpen).not.toHaveBeenCalled()
    await act(async () => {
      ;(host.querySelector('[data-testid="assistant-guide-memory"]') as HTMLElement).click()
      await flush()
    })
    expect(onOpen).toHaveBeenCalledWith('memory')
    expect(onCreateRoom).toHaveBeenCalledTimes(1)
  })
})

describe('Studio 的独立记忆分区', () => {
  it('分区里有「记忆」，点开就按当前 Bot 读 memory.list', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'runtime.installations.list') return []
      if (method === 'memory.list') return library
      return null
    })
    const environment = { client: { request } } as unknown as BusinessEnvironment
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    mounted.push({ root, host })
    await act(async () => {
      root.render(createElement(AssistantStudio, {
        open: true, environment, agents: [bot], theme: 'day', onClose: () => {}, onRefresh: async () => {}
      }))
      await flush()
    })
    const tab = host.querySelector('[data-testid="assistant-tab-memory"]')
    expect(tab?.textContent).toBe('记忆')
    expect(host.querySelector('[data-testid="assistant-created-guide"]')).toBeNull()
    expect(request.mock.calls.some(([method]) => method === 'memory.list')).toBe(false)
    await act(async () => {
      ;(tab as HTMLElement).click()
      await flush()
    })
    expect(request.mock.calls.some(([method]) => method === 'memory.list')).toBe(true)
    expect(host.textContent).toContain('这个助手自己的偏好')
  })

  it('合并后只留五个分区：人格在资料里、工作位置在引擎里', async () => {
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'runtime.installations.list') return []
      return null
    })
    const environment = { client: { request } } as unknown as BusinessEnvironment
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    mounted.push({ root, host })
    await act(async () => {
      root.render(createElement(AssistantStudio, {
        open: true, environment, agents: [bot], theme: 'day', onClose: () => {}, onRefresh: async () => {}
      }))
      await flush()
    })
    const tabs = [...host.querySelectorAll<HTMLElement>('[data-testid^="assistant-tab-"]')]
      .map(tab => [tab.dataset.testid, tab.textContent])
    expect(tabs).toEqual([
      ['assistant-tab-identity', '资料'],
      ['assistant-tab-capabilities', '能力'],
      ['assistant-tab-memory', '记忆'],
      ['assistant-tab-runtime', '引擎'],
      ['assistant-tab-learned', '学到']
    ])
    expect(host.querySelector('[data-testid="assistant-tab-persona"]')).toBeNull()
    expect(host.querySelector('[data-testid="assistant-tab-location"]')).toBeNull()
  })
})
