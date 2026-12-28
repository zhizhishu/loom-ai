// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ActionApprovalView, AgentProfile, RuntimePermissionOptionView } from '@contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { changeInterfaceLanguage } from '../interface-language'
import { languageTestApi } from '../interface-language-test-api'
import { ApprovalDockBar, approvalFacts, approvalImpact } from './ApprovalDockBar'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const option = (id: string, kind: RuntimePermissionOptionView['kind'], label: string, consequence: string): RuntimePermissionOptionView =>
  ({ optionId: id, kind, label, consequence, nativeResponseDigest: 'digest-' + id })
const deny = option('core.deny', 'deny', '拒绝', '本操作不会执行。')
const once = option('core.allow_once', 'allow_once', '允许一次', '只允许这一次。')
const request = (id: string, patch: Partial<ActionApprovalView> = {}): ActionApprovalView => ({
  id, actionId: 'act-' + id, actionKind: 'file_write', actionSummary: '写入 ' + id,
  canonicalInput: { kind: 'file_write', path: 'C:/secret/should-not-appear' },
  reason: '保存更改', agentRunId: 'run', agentId: 'agent', adapterKind: 'claude-code-cli', nativeMethod: null, requestDigest: null,
  permissionSemantics: 'core_enforced_v1', options: [deny, once], status: 'pending', requestedForUserId: 'owner',
  resolvedByType: null, resolvedById: null, resolutionCode: null, version: 1,
  requestedAt: '2026-01-01T00:00:00Z', resolvedAt: null, ...patch
})
const agent = (over: Partial<AgentProfile> = {}): AgentProfile => ({
  agentId: 'agent', displayName: '小青', avatarRef: null, accent: null, teamRole: '', professionalResponsibilities: '',
  personalityTraits: [], workingPrinciples: '', growthTopic: '', defaultCapabilities: [], presence: 'present',
  runtimeConfiguration: null, runtimeReadiness: { status: 'ready', blockers: [] }, memberOrder: 0, version: 1,
  createdAt: '', updatedAt: '', removedAt: null, ...over
})
const remote = (over: Partial<AgentProfile> = {}) => agent({
  executionAvailability: {
    location: 'remote', configured: true, canLaunch: true, adapterKind: 'claude-code-cli',
    readiness: { status: 'ready', blockers: [] }, targetRevision: 1
  },
  ...over
})

describe('approval facts from existing projections', () => {
  it('uses explicit request device and honestly labels assistant device and runtime', () => {
    const explicit = approvalFacts(request('a', {
      actionKind: 'shell.command', actionSummary: '运行 npm test',
      canonicalInput: { kind: 'workspace_run', owner_node_id: 'node-request' }
    }), remote(), false)
    expect(explicit.map(fact => [fact.key, fact.label, fact.value])).toEqual([
      ['device', '设备', 'node-request'],
      ['runtime', '运行端', 'Claude Code'],
      ['impact', '影响', '执行命令']
    ])
    const current = approvalFacts(request('a', { actionKind: 'file.delete', actionSummary: '删除 a' }), remote(), false)
    expect(current.map(fact => [fact.key, fact.label, fact.value])).toEqual([
      ['device', '助手当前设备', '远程设备'],
      ['runtime', '运行端', 'Claude Code'],
      ['impact', '影响', '删除文件']
    ])
    expect(current.some(fact => fact.key === 'runtime' && fact.label === '应用')).toBe(false)
    const local = approvalFacts(request('a'), agent({
      executionAvailability: {
        location: 'local', configured: true, canLaunch: true, adapterKind: 'claude-code-cli',
        readiness: { status: 'ready', blockers: [] }, targetRevision: 1
      }
    }), false)
    expect(local.find(fact => fact.key === 'device')).toMatchObject({ label: '助手当前设备', value: '本机' })
    const named = remote()
    const withNode = approvalFacts(request('a'), { ...named, executionAvailability: { ...named.executionAvailability!, nodeId: 'node-a' } }, false)
    expect(withNode.find(fact => fact.key === 'device')).toMatchObject({ label: '助手当前设备', value: 'node-a' })
  })

  it('does not fabricate missing facts or read paths from raw canonicalInput', () => {
    const facts = approvalFacts(request('a', {
      actionKind: 'unknown_kind', actionSummary: '', adapterKind: 'unknown',
      canonicalInput: { kind: 'shell_command', argv: ['/bin/bash', '-lc', 'rm -rf /secret/path'], cwd: 'C:/secret/path' }
    }), agent(), false)
    expect(facts).toEqual([])
    expect(approvalImpact('unknown_kind', false)).toBeUndefined()
    expect(approvalImpact('shell.command', false)).toBe('执行命令')
    expect(approvalImpact('file.delete', false)).toBe('删除文件')
    expect(JSON.stringify(facts)).not.toContain('secret/path')
    expect(JSON.stringify(facts)).not.toContain('rm -rf')
  })

  it('localizes labels without translating user action text', async () => {
    await changeInterfaceLanguage(languageTestApi, 'en')
    try {
      const explicit = approvalFacts(request('a', {
        actionKind: 'shell_command', actionSummary: '运行 npm test',
        canonicalInput: { kind: 'workspace_run', owner_node_id: 'node-request' }
      }), remote(), true)
      expect(explicit.map(fact => [fact.label, fact.value])).toEqual([
        ['Device', 'node-request'],
        ['Runtime', 'Claude Code'],
        ['Impact', 'Runs a command']
      ])
      const current = approvalFacts(request('a', { actionKind: 'shell_command', actionSummary: '运行 npm test' }), remote(), true)
      expect(current.find(fact => fact.key === 'device')).toMatchObject({ label: 'Assistant current device', value: 'Remote device' })
    } finally {
      await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    }
  })
})

describe('ApprovalDockBar', () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
  afterEach(async () => {
    act(() => root.unmount())
    host.remove()
    await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    vi.restoreAllMocks()
  })
  const render = (node: React.JSX.Element) => act(() => { root.render(node) })
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === label)
  const click = (el?: HTMLElement | null) => { if (!el) throw Error('Missing control'); act(() => { el.click() }) }

  it('summarizes the first pending request with real facts and keeps resolved rows out', () => {
    const html = renderToStaticMarkup(createElement(ApprovalDockBar, {
      approvals: [request('old', { status: 'approved' }), request('a', { actionKind: 'shell_command', actionSummary: '运行 npm test' }), request('b')],
      agents: [remote()], busy: false, expanded: false,
      onToggleExpand: () => {}, onBatchApprove: () => {}, onBatchReject: () => {}
    }))
    expect(html).toContain('待审核 · 2 项')
    expect(html).toContain('小青 · 运行 npm test')
    expect(html).not.toContain('执行命令')
    expect(html).not.toContain('写入 old')
    expect(html).not.toContain('secret/should-not-appear')
    expect(html).toContain('aria-label="待审核操作"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('role="dialog"')
  })

  it('omits missing facts and does not invent risk labels', () => {
    const html = renderToStaticMarkup(createElement(ApprovalDockBar, {
      approvals: [request('a', { actionKind: 'unknown_kind', actionSummary: '自定义动作', adapterKind: 'unknown' })],
      agents: [agent()], busy: false, expanded: false,
      onToggleExpand: () => {}, onBatchApprove: () => {}
    }))
    expect(html).toContain('小青 · 自定义动作')
    expect(html).not.toContain('设备：')
    expect(html).not.toContain('应用：')
    expect(html).not.toContain('影响：')
    expect(html).not.toContain('敏感')
    expect(html).not.toContain('data-risk')
  })

  it('keeps one-time batch controls, busy disable and no extra dialog', () => {
    const toggle = vi.fn(), approve = vi.fn(), reject = vi.fn()
    render(createElement(ApprovalDockBar, {
      approvals: [request('a'), request('b')], agents: [agent()], busy: false, expanded: true,
      onToggleExpand: toggle, onBatchApprove: approve, onBatchReject: reject
    }))
    const open = host.querySelector<HTMLButtonElement>('.ln-review-open')!
    expect(open.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(host.textContent).not.toContain('本会话始终允许')
    click(open)
    click(button('批量同意 (2)'))
    click(button('全部拒绝'))
    expect(toggle).toHaveBeenCalledOnce()
    expect(approve).toHaveBeenCalledOnce()
    expect(reject).toHaveBeenCalledOnce()

    render(createElement(ApprovalDockBar, {
      approvals: [request('a'), request('b')], agents: [agent()], busy: true, expanded: false,
      onToggleExpand: toggle, onBatchApprove: approve, onBatchReject: reject
    }))
    expect(button('批量同意 (2)')?.disabled).toBe(true)
    expect(button('全部拒绝')?.disabled).toBe(true)
    expect(host.querySelector('.ln-review-dock')?.getAttribute('aria-busy')).toBe('true')
  })
})
