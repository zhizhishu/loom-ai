// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ActionApprovalView, AgentProfile, RuntimePermissionOptionView } from '@contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { changeInterfaceLanguage } from '../interface-language'
import { languageTestApi } from '../interface-language-test-api'
import { ApprovalDrawerPanel, type ApprovalGrant, type GrantScope } from './ApprovalDrawerPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const option = (id: string, kind: RuntimePermissionOptionView['kind'], label: string, consequence: string): RuntimePermissionOptionView =>
  ({ optionId: id, kind, label, consequence, nativeResponseDigest: 'digest-' + id })
const deny = option('core.deny', 'deny', '拒绝', '本操作不会执行。')
const once = option('core.allow_once', 'allow_once', '允许一次', '只允许这一次。')
const sessionGrant = option('native.session-x', 'allow_session', '本次会话', '仅当前会话内生效。')
const request = (id: string, patch: Partial<ActionApprovalView> = {}): ActionApprovalView => ({
  id, actionId: 'act-' + id, actionKind: 'file_write', actionSummary: '写入 ' + id,
  canonicalInput: { kind: 'shell_command', argv: ['/bin/bash', '-lc', 'rm -rf /secret/path'], cwd: '/secret/path' },
  reason: '保存更改', agentRunId: 'run', agentId: 'agent', adapterKind: 'claude-code-cli', nativeMethod: null, requestDigest: null,
  permissionSemantics: 'core_enforced_v1', options: [deny, once, sessionGrant], status: 'pending', requestedForUserId: 'owner',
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
const pass: ApprovalGrant = { id: 'g', threadId: 't', actionKind: 'file_write', target: null, scope: 'session', grantedAt: 12, expiresAt: null }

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
const resolve = vi.fn<(id: string, optionId: string) => void>()
const batch = vi.fn<(direction: 'approve' | 'reject', actionKind?: string) => void>()
const grant = vi.fn<(approval: ActionApprovalView, scope: GrantScope) => void>()
const revoke = vi.fn<(item: ApprovalGrant) => void>()
beforeEach(() => { resolve.mockClear(); batch.mockClear(); grant.mockClear(); revoke.mockClear() })

describe('approval card facts', () => {
  it('shows honest device/runtime, action and impact facts plus the risk badge, keeping raw input in disclosure', () => {
    const a = request('a', { actionKind: 'shell_command', actionSummary: '运行 npm test', reason: '这条命令会写入工作目录' })
    const html = renderToStaticMarkup(<ApprovalDrawerPanel approvals={[a]} agents={[remote()]} busy={false}
      onResolve={() => {}} onBatch={() => {}} onGrant={() => {}} grants={[]} onRevoke={() => {}}/>)
    expect(html).toContain('助手当前设备：远程设备')
    expect(html).toContain('运行端：Claude Code')
    expect(html).toContain('影响：执行命令')
    expect(html).not.toContain('应用：')
    expect(html).toContain('data-approval-fact="action">运行 npm test</h3>')
    expect(html).toContain('data-risk="sensitive"')
    expect(html).toContain('ln-review-risk')
    expect(html).toContain('>敏感</span>')
    expect(html).toContain('这条命令会写入工作目录')
    expect(html).not.toContain('/secret/path')
    expect(html).not.toContain('rm -rf')
  })

  it('marks unknown actions unclassified and does not fabricate facts or read raw input paths', () => {
    const a = request('a', { actionKind: 'unknown_kind', actionSummary: '自定义动作', adapterKind: 'unknown' })
    render(<ApprovalDrawerPanel approvals={[a]} agents={[agent()]} busy={false}
      onResolve={resolve} onBatch={batch} onGrant={grant} grants={[]} onRevoke={revoke}/>)
    expect(host.textContent).toContain('自定义动作')
    expect(host.textContent).not.toContain('设备：')
    expect(host.textContent).not.toContain('运行端：')
    expect(host.textContent).not.toContain('应用：')
    expect(host.textContent).not.toContain('影响：')
    const card = host.querySelector<HTMLElement>('.ln-review-item')!
    expect(card.getAttribute('data-risk')).toBe('unclassified')
    expect(card.querySelector('.ln-review-risk')?.textContent).toBe('未分类')
    expect(card.querySelector('.ln-review-risk')?.getAttribute('data-risk')).toBe('unclassified')
    expect(card.textContent).not.toContain('敏感')
    expect(host.textContent).not.toContain('/secret/path')
    expect(host.textContent).not.toContain('rm -rf')
    click(button('查看将执行的具体内容'))
    const detailsText = [...host.querySelectorAll('.ln-review-args pre')].map(pre => pre.textContent ?? '').join('\n')
    expect(detailsText).toContain('/secret/path')
    expect(detailsText).toContain('rm -rf')
    expect(host.querySelector('pre img, pre script')).toBeNull()
  })

  it('normalizes dotted action kinds for risk and never marks reads or networks safe', () => {
    const rows = [
      request('dot-delete', { actionKind: 'file.delete' }),
      request('dot-shell', { actionKind: 'shell.command' }),
      request('read', { actionKind: 'sensitive_read' }),
      request('write', { actionKind: 'file_write', canonicalInput: { kind: 'shell_command', argv: ['rm'], cwd: '/x' } }),
      request('net', { actionKind: 'network.access' }),
      request('unknown', { actionKind: 'custom.unknown' })
    ]
    render(<ApprovalDrawerPanel approvals={rows} agents={[agent()]} busy={false}
      onResolve={resolve} onBatch={batch} grants={[]}/>)
    const cards = [...host.querySelectorAll<HTMLElement>('.ln-review-item')]
    expect(cards.map(card => card.getAttribute('data-risk'))).toEqual(['sensitive', 'sensitive', 'sensitive', 'moderate', 'moderate', 'unclassified'])
    expect(cards.map(card => card.querySelector('.ln-review-risk')?.textContent)).toEqual(['敏感', '敏感', '敏感', '操作', '操作', '未分类'])
    expect(cards.some(card => card.querySelector('.ln-review-risk')?.getAttribute('data-risk') === 'safe')).toBe(false)
    expect(cards[3]?.querySelector('.ln-review-risk')?.getAttribute('data-risk')).toBe('moderate')
    expect(cards[5]?.querySelector('.ln-review-risk')?.getAttribute('data-risk')).toBe('unclassified')
  })

  it('hides a reason that only repeats the action after trimming whitespace', () => {
    const same = request('same', { actionSummary: '写入报告', reason: '  写入报告  ' })
    const extra = request('extra', { actionSummary: '写入报告', reason: '  会覆盖原文件  ' })
    render(<ApprovalDrawerPanel approvals={[same, extra]} agents={[agent()]} busy={false}
      onResolve={resolve} onBatch={batch} grants={[]}/>)
    expect(host.querySelectorAll('.ln-review-reason')).toHaveLength(1)
    expect(host.querySelector('.ln-review-reason')?.textContent).toBe('  会覆盖原文件  ')
  })

  it('localizes fact labels and keeps button meanings in English', async () => {
    await changeInterfaceLanguage(languageTestApi, 'en')
    try {
      const a = request('a', { actionKind: 'shell_command', actionSummary: '运行 npm test' })
      const html = renderToStaticMarkup(<ApprovalDrawerPanel approvals={[a]} agents={[remote()]} busy={false}
        onResolve={() => {}} onBatch={() => {}} onGrant={() => {}} grants={[]} onRevoke={() => {}}/>)
      expect(html).toContain('Assistant current device: Remote device')
      expect(html).toContain('Runtime: Claude Code')
      expect(html).toContain('Impact: Runs a command')
      expect(html).toContain('Sensitive')
      expect(html).toContain('Allow once')
      expect(html).toContain('Reject once')
      expect(html).toContain('aria-label="More approval options"')
      expect(html).toContain('data-approval-fact="action">运行 npm test</h3>')
    } finally {
      await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    }
  })
})

describe('approval card decisions', () => {
  it('puts one-time allow/reject first and keeps batch plus long-term grants in the secondary inline menu', () => {
    const a = request('a'), b = request('b')
    render(<ApprovalDrawerPanel approvals={[a, b]} agents={[agent()]} busy={false}
      onResolve={resolve} onBatch={batch} onGrant={grant} grants={[pass]} onRevoke={revoke}/>)
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(host.querySelector('.ln-review-menu')).toBeNull()
    expect(button('本会话始终允许「写入文件」')).toBeUndefined()
    expect(host.querySelector('.ln-review-actions .is-primary')?.textContent).toBe('允许本次')
    click(button('允许本次'))
    click(button('拒绝本次'))
    expect(resolve.mock.calls).toEqual([['a', 'core.allow_once'], ['a', 'core.deny']])

    const more = host.querySelector<HTMLButtonElement>('.ln-review-more')!
    more.focus()
    click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(button('同意当前全部「写入文件」(2 项)')).toBeTruthy()
    expect(button('拒绝当前全部「写入文件」(2 项)')).toBeTruthy()
    expect(button('本次会话')).toBeTruthy()
    expect(button('本会话始终允许「写入文件」')).toBeTruthy()
    expect(button('24 小时内允许「写入文件」')).toBeTruthy()

    click(button('本会话始终允许「写入文件」'))
    expect(grant.mock.calls).toEqual([[a, 'session']])
    expect(more.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.ln-review-menu')).toBeNull()
    expect(document.activeElement).toBe(more)

    click(more)
    click(button('24 小时内允许「写入文件」'))
    expect(grant.mock.calls).toEqual([[a, 'session'], [a, '24h']])
    expect(batch).not.toHaveBeenCalled()

    click(more)
    click(button('同意当前全部「写入文件」(2 项)'))
    click(more)
    click(button('拒绝当前全部「写入文件」(2 项)'))
    expect(batch.mock.calls).toEqual([['approve', 'file_write'], ['reject', 'file_write']])
    expect(grant).toHaveBeenCalledTimes(2)
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it('keeps grant access when the queue clears and never adds a second modal', () => {
    render(<ApprovalDrawerPanel approvals={[]} agents={[agent()]} busy={false}
      onResolve={resolve} onBatch={batch} onGrant={grant} grants={[pass]} onRevoke={revoke}/>)
    expect(host.textContent).toContain('没有待审核的请求。')
    expect(host.querySelector('summary')?.textContent).toContain('生效中的通行证 (1)')
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    click(host.querySelector('summary'))
    click(button('撤销'))
    expect(revoke).toHaveBeenCalledWith(pass)
  })
})
