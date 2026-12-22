// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ActionApprovalView, AgentProfile, RuntimePermissionOptionView } from '@contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApprovalDockBar, ApprovalSelectionContext, batchDenyOption, useApprovalSelection, type BatchDecision } from './ApprovalDockBar'
import { ApprovalDrawerPanel } from './ApprovalDrawerPanel'
import { FullPermissionToggle } from './FullPermissionToggle'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const option = (id: string, kind: RuntimePermissionOptionView['kind'], label: string, consequence: string): RuntimePermissionOptionView =>
  ({ optionId: id, kind, label, consequence, nativeResponseDigest: 'digest-' + id })
const deny = option('core.deny', 'deny', '拒绝', '本操作不会执行。')
const once = option('core.allow_once', 'allow_once', '允许一次', '只允许这一次。')
const grant = option('native.session-x', 'allow_session', '本次会话', '仅当前会话内生效。')
const request = (id: string, patch: Partial<ActionApprovalView> = {}): ActionApprovalView => ({
  id, actionId: 'act-' + id, actionKind: 'file_write', actionSummary: '写入 ' + id, canonicalInput: { kind: 'file_write', path: id },
  reason: '保存更改', agentRunId: 'run', agentId: 'agent', adapterKind: 'unknown', nativeMethod: null, requestDigest: null,
  permissionSemantics: 'core_enforced_v1', options: [deny, once], status: 'pending', requestedForUserId: 'owner',
  resolvedByType: null, resolvedById: null, resolutionCode: null, version: 1,
  requestedAt: '2026-01-01T00:00:00Z', resolvedAt: null, ...patch
})
const agents = [{ agentId: 'agent', displayName: '小青' }] as AgentProfile[]
let host: HTMLDivElement, root: Root
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks() })
const render = (node: React.JSX.Element) => act(() => { root.render(node) })
const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
const click = (el?: HTMLElement | null) => { if (!el) throw Error('Missing control'); act(() => { el.click() }) }
const checks = () => [...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')]
const submitted = vi.fn<(batch: BatchDecision[]) => void>()
const resolve = vi.fn<(id: string, option: string) => void>()
const approve = vi.fn<() => void>()
const close = vi.fn<() => void>()
beforeEach(() => { submitted.mockClear(); resolve.mockClear(); approve.mockClear(); close.mockClear() })

function Queue({ approvals, thread = 'thread', busy = false }: { approvals: ActionApprovalView[]; thread?: string; busy?: boolean }) {
  const s = useApprovalSelection(thread, approvals)
  const reject = () => { submitted(s.decisions('reject')); s.clear() }
  const common = { agents, approvals, busy, onBatchApprove: approve, onBatchReject: reject }
  return <ApprovalSelectionContext.Provider value={s}>
    <ApprovalDockBar {...common} expanded={false} onToggleExpand={close}/>
    <ApprovalDrawerPanel {...common} onResolve={resolve} onClose={close}/>
  </ApprovalSelectionContext.Provider>
}

describe('real permission modes', () => {
  const toggle = vi.fn(), retry = vi.fn()
  const props = { ready: true, busy: false, error: false, agentName: '小青', onToggle: toggle, onRetry: retry }
  beforeEach(() => { toggle.mockClear(); retry.mockClear() })
  it('shows unambiguous labels and toggles cleanly in one click', () => {
    render(<FullPermissionToggle {...props} mode="ask"/>)
    expect(button('需审批')?.getAttribute('aria-pressed')).toBe('false')
    click(button('需审批')); expect(toggle).toHaveBeenCalledTimes(1)
    render(<FullPermissionToggle {...props} mode="full"/>)
    expect(button('全权限已开')?.getAttribute('aria-pressed')).toBe('true')
    click(button('全权限已开')); expect(toggle).toHaveBeenCalledTimes(2)
  })
  it('disables while loading/busy and retries on error without toggling', () => {
    render(<FullPermissionToggle {...props} mode={null} ready={false}/>); expect(button('正在读取权限…')?.disabled).toBe(true)
    render(<FullPermissionToggle {...props} mode="full" busy/>); expect(button('正在更改权限…')?.disabled).toBe(true)
    render(<FullPermissionToggle {...props} mode="full" error/>); click(button('状态未知 · 重试'))
    expect(retry).toHaveBeenCalledTimes(1); expect(toggle).not.toHaveBeenCalled()
  })
})

describe('review surfaces and batch approve/reject', () => {
  it('shows only pending approvals, risk badge, expand toggle, and batch approve', () => {
    render(<Queue approvals={[request('old', {status:'approved'}), request('report.md'), request('cmd.sh', {actionKind:'shell_command'})]}/>)
    expect(host.querySelector('.ln-review-dock')?.textContent).toContain('待审核 · 2 项')
    expect(host.textContent).not.toContain('写入 old')
    expect(host.textContent).toContain('操作'); expect(host.textContent).toContain('敏感')
    expect(host.querySelector('.ln-review-dock .ln-batch-approve')?.textContent).toContain('批量同意 (2)')
    expect(host.querySelector('.ln-review-toolbar .ln-batch-approve')?.textContent).toContain('全部同意 (2)')
    click(host.querySelector('.ln-review-dock .ln-batch-approve'))
    click(host.querySelector('.ln-review-toolbar .ln-batch-approve'))
    expect(approve).toHaveBeenCalledTimes(2)
    click(host.querySelector('.ln-review-open')); click(host.querySelector('.ln-review-close'))
    expect(close).toHaveBeenCalledTimes(2)
    render(<Queue approvals={[]}/>); expect(host.querySelector('.ln-review-dock')).toBeNull()
    expect(host.textContent).toContain('没有待审核')
  })
  it('reveals exact inputs as inert text and dispatches exact native options cleanly', () => {
    const html = '<img src="bad" onerror="bad()">'
    render(<Queue approvals={[request('one', {canonicalInput:{ nested: { script: html } }, options: [deny, once, grant]})]}/>)
    click(button('查看将执行的具体内容')); expect(host.querySelector('pre')?.textContent).toContain('<img')
    expect(host.querySelector('img')).toBeNull()
    click(button('允许一次')); expect(resolve).toHaveBeenCalledWith('one', 'core.allow_once')
    click(button('查看持续授权范围')); click(button('本次会话'))
    expect(resolve).toHaveBeenLastCalledWith('one', 'native.session-x')
  })
  it('disables item actions while busy', () => {
    const a = request('one')
    render(<Queue approvals={[a]} busy/>); expect(button('允许一次')?.disabled).toBe(true)
  })
  it('never presumes batch rejections: arrivals remain unchecked and submit only chosen denials', () => {
    const a = request('a'), b = request('b'), c = request('c')
    render(<Queue approvals={[a,b]}/>)
    expect(checks().map(x => x.checked)).toEqual([false,false]); expect(button('拒绝勾选项 (0)')?.disabled).toBe(true)
    click(checks()[1]); render(<Queue approvals={[c,b,a]}/>)
    expect(checks().map(x => x.checked)).toEqual([false,true,false])
    click(host.querySelector('.ln-review-dock .ln-batch-reject')); expect(submitted.mock.calls).toEqual([[[{approvalId:'b',optionId:'core.deny'}]]])
    expect(checks().some(x => x.checked)).toBe(false)
    click(checks()[0]); click(host.querySelector('.ln-review-toolbar .ln-batch-reject'))
    expect(submitted).toHaveBeenLastCalledWith([{approvalId:'c',optionId:'core.deny'}])
  })
  it('forgets selections on resolution, scope changes, request mutation or ambiguous duplicates', () => {
    const a = request('a')
    render(<Queue approvals={[a]}/>); click(checks()[0]); render(<Queue approvals={[{...a,version:2}]}/>)
    expect(checks()[0]?.checked).toBe(false)
    click(checks()[0]); render(<Queue approvals={[a]} thread="other"/>); expect(checks()[0]?.checked).toBe(false)
    render(<Queue approvals={[a]}/>); expect(checks()[0]?.checked).toBe(false)
    click(checks()[0]); render(<Queue approvals={[]}/>); render(<Queue approvals={[a]}/>); expect(checks()[0]?.checked).toBe(false)
    click(checks()[0]); render(<Queue approvals={[a,{...a}]}/>); expect(checks()).toHaveLength(0)
    expect(button('允许一次')?.disabled).toBe(true); expect(submitted).not.toHaveBeenCalled()
  })
  it('handles non-deniable or malformed approvals safely without crashing', () => {
    const bad: ActionApprovalView[] = [
      request('old',{status:'denied'}),
      request('fake',{options:[{...once,optionId:'core.deny'}]}),
      request('duplicates',{options:[deny,deny]}),
      request('empty',{options:[]})
    ]
    expect(bad.map(batchDenyOption).every(o => !o)).toBe(true)
    render(<Queue approvals={bad}/>); expect(checks()).toHaveLength(0); expect(host.querySelector('.ln-batch-reject')).toBeNull()
  })
})
