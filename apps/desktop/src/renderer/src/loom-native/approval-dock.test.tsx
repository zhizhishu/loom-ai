// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ActionApprovalView, AgentProfile, RuntimePermissionOptionView } from '@contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApprovalDockBar, batchDenyOption, decisionsForApprovals, type BatchDirection } from './ApprovalDockBar'
import { grantPendingApproval } from './LoomApp'
import { ApprovalDrawerPanel, type ApprovalGrant, type GrantScope } from './ApprovalDrawerPanel'
import * as Menu from '@radix-ui/react-dropdown-menu'
import type { ComputerAgentPort } from './host-services'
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
const submitted = vi.fn<(direction: BatchDirection, actionKind?: string) => void>()
const resolve = vi.fn<(id: string, option: string) => void>()
const add = vi.fn<(approval: ActionApprovalView, scope: GrantScope) => void>()
const revoke = vi.fn<(grant: ApprovalGrant) => void>()
const close = vi.fn<() => void>()
const pass: ApprovalGrant = { id: 'g', threadId: 't', actionKind: 'file_write', target: null, scope: 'session', grantedAt: 12, expiresAt: null }
beforeEach(() => { submitted.mockClear(); resolve.mockClear(); add.mockClear(); revoke.mockClear(); close.mockClear() })

function Queue({ approvals, busy = false, grants = [] }: { approvals: ActionApprovalView[]; busy?: boolean; grants?: ApprovalGrant[] }) {
  const common = { agents, approvals, busy }
  return <>
    <ApprovalDockBar {...common} expanded={false} onToggleExpand={close}
      onBatchApprove={() => submitted('approve')} onBatchReject={() => submitted('reject')}/>
    <ApprovalDrawerPanel {...common} onResolve={resolve} onBatch={submitted} onGrant={add} grants={grants} onRevoke={revoke}/>
  </>
}

describe('assistant permissions in the engine context menu', () => {
  const open = async (port: ComputerAgentPort, agentId = 'a') => {
    await act(async () => { root.render(<Menu.Root open>
      <Menu.Trigger>模型</Menu.Trigger><Menu.Content>
        <FullPermissionToggle key={agentId} port={port} agentId={agentId}/>
      </Menu.Content></Menu.Root>) })
  }
  const optionFor = (name: string) => [...host.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    .find(row => row.textContent?.includes(name))!
  const choose = async (name: string) => { await act(async () => { optionFor(name).click() }) }

  it('only marks a mode after confirmation and blocks duplicate writes', async () => {
    let finish!: (v: { assistantId: string; mode: string }) => void
    const setMode = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ assistantId: 'a', mode: 'ask' })
    const port = { modeStatus: vi.fn().mockResolvedValue({ assistantId: 'a', mode: 'ask' }), setMode } as unknown as ComputerAgentPort
    await open(port)
    expect(optionFor('需审批').getAttribute('aria-checked')).toBe('true')
    await choose('全权限')
    expect(optionFor('全权限').hasAttribute('data-disabled')).toBe(true)
    expect(host.textContent).toContain('正在更改权限…')
    await choose('全权限')
    expect(setMode).toHaveBeenCalledTimes(1)
    expect(setMode).toHaveBeenCalledWith('a', 'full')
    await act(async () => { finish({ assistantId: 'a', mode: 'full' }) })
    expect(optionFor('全权限').getAttribute('aria-checked')).toBe('true')
    await choose('需审批')
    expect(setMode).toHaveBeenLastCalledWith('a', 'ask')
    expect(optionFor('需审批').getAttribute('aria-checked')).toBe('true')
  })
  it('never reuses stale status and only rereads after a mismatched write receipt', async () => {
    let slow!: (v: { assistantId: string; mode: string }) => void
    const modeStatus = vi.fn().mockImplementationOnce(() => new Promise(resolve => { slow = resolve }))
      .mockResolvedValue({ assistantId: 'b', mode: 'ask' })
    const setMode = vi.fn().mockResolvedValue({ assistantId: 'a', mode: 'full' })
    const port = { modeStatus, setMode } as unknown as ComputerAgentPort
    await open(port)
    expect(host.textContent).toContain('正在读取权限…')
    expect(optionFor('全权限')).toBeUndefined()
    await open(port, 'b')
    await act(async () => { slow({ assistantId: 'a', mode: 'full' }) })
    expect(optionFor('需审批').getAttribute('aria-checked')).toBe('true')
    await choose('全权限')
    expect(setMode).toHaveBeenCalledWith('b', 'full')
    expect(host.textContent).toContain('权限状态未知，重新读取')
    await act(async () => { host.querySelector<HTMLElement>('[role="menuitem"]')!.click() })
    expect(modeStatus).toHaveBeenCalledTimes(3)
    expect(modeStatus).toHaveBeenLastCalledWith('b')
    expect(setMode).toHaveBeenCalledTimes(1)
    expect(optionFor('需审批').getAttribute('aria-checked')).toBe('true')
  })
  it('reconciles a write that finished after the menu closed and reopened', async () => {
    let finish!: (v: { assistantId: string; mode: string }) => void
    let saved = 'ask'
    const modeStatus = vi.fn(async () => ({ assistantId: 'a', mode: saved }))
    const setMode = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const port = { modeStatus, setMode } as unknown as ComputerAgentPort
    const closed = async () => { await act(async () => { root.render(<Menu.Root open={false}><Menu.Trigger>模型</Menu.Trigger></Menu.Root>) }) }
    await open(port)
    await choose('全权限')
    await closed()
    await open(port)
    expect(host.textContent).toContain('正在读取权限…')
    await act(async () => { saved = 'full'; finish({ assistantId: 'a', mode: 'full' }) })
    expect(optionFor('全权限').getAttribute('aria-checked')).toBe('true')
    await choose('需审批')
    expect(setMode).toHaveBeenLastCalledWith('a', 'ask')
  })
})

describe('review queue', () => {
  it('has one toolbar, clear all-actions and no selection controls', () => {
    render(<Queue approvals={[request('old', { status: 'approved' }), request('a'), request('b')]}/>)
    expect(host.textContent).toContain('共 2 项待审核')
    expect(host.textContent).not.toContain('写入 old')
    expect(host.textContent).not.toContain('勾选以批量拒绝')
    expect(host.textContent).not.toContain('拒绝勾选项')
    expect(host.querySelector('input[type=checkbox], .ln-review-heading')).toBeNull()
    click(button('批量同意 (2)')); click(button('全部同意 (2)'))
    for (const el of host.querySelectorAll<HTMLButtonElement>('.ln-batch-reject')) { expect(el.textContent).toBe('全部拒绝'); click(el) }
    expect(submitted.mock.calls).toEqual([['approve'], ['approve'], ['reject'], ['reject']])
    click(host.querySelector('.ln-review-open')); expect(close).toHaveBeenCalledOnce()
    render(<Queue approvals={[request('single')]}/>); expect(button('同意')).toBeTruthy()
  })
  it('dispatches native option IDs, preserving extra native choices and treating inputs as text', () => {
    const html = '<img src="bad" onerror="bad()">'
    render(<Queue approvals={[request('one', { canonicalInput:{ nested: html }, options: [deny, once, grant] })]}/>)
    click(button('查看将执行的具体内容')); expect(host.querySelector('pre')?.textContent).toContain('<img')
    expect(host.querySelector('img')).toBeNull()
    click(button('允许本次')); click(button('拒绝本次')); click(button('▾')); click(button('本次会话'))
    expect(resolve.mock.calls).toEqual([['one', 'core.allow_once'], ['one', 'core.deny'], ['one', 'native.session-x']])
  })
  it('separates a one-time group decision from explicitly allowing future requests of this kind', () => {
    const a = request('a'), b = request('b'), c = request('c', { actionKind: 'shell_command' })
    render(<Queue approvals={[a, b, c]}/>)
    click(button('▾')); click(button('同意当前全部「写入文件」(2 项)'))
    click(button('▾')); click(button('拒绝当前全部「写入文件」(2 项)'))
    expect(submitted.mock.calls).toEqual([['approve', 'file_write'], ['reject', 'file_write']])
    click(button('▾')); expect(host.textContent).toContain('本对话后续同类操作自动放行（所有对象）')
    click(button('本会话始终允许「写入文件」')); click(button('▾')); click(button('24 小时内允许「写入文件」'))
    expect(add.mock.calls).toEqual([[a, 'session'], [a, '24h']])
    expect(resolve).not.toHaveBeenCalled()
  })
  it('keeps active passes accessible and revocable after the queue clears', () => {
    render(<Queue approvals={[]} grants={[pass]}/>)
    expect(host.querySelector('.ln-review-dock')).toBeNull(); expect(host.textContent).toContain('没有待审核')
    expect(host.querySelector('summary')?.textContent).toContain('生效中的通行证 (1)')
    click(host.querySelector('summary')); click(button('撤销')); expect(revoke).toHaveBeenCalledWith(pass)
  })
  it('filters by direction, pending status and kind, excluding bad options and duplicate IDs', () => {
    const a = request('a'), b = request('b', { actionKind:'shell_command' }), dup = request('dup')
    const queue = [a,b,dup,dup,request('old',{status:'approved'}),request('empty',{options:[]}),
      request('bad',{options:[once, {...deny, optionId:once.optionId}]})]
    expect(decisionsForApprovals(queue, 'approve', 'file_write')).toEqual([{ approvalId:'a', optionId:once.optionId }])
    expect(decisionsForApprovals(queue, 'reject')).toEqual([a,b].map(row => ({ approvalId:row.id, optionId:deny.optionId })))
    expect(batchDenyOption(request('fake', {options:[{...once,optionId:'core.deny'}]}))).toBeUndefined()
    render(<Queue approvals={[a, a]}/>); expect(button('允许本次')?.disabled).toBe(true); expect(button('全部拒绝')?.disabled).toBe(true)
    render(<Queue approvals={[b]} busy/>); expect(button('▾')?.disabled).toBe(true); expect(button('拒绝本次')?.disabled).toBe(true)
  })
})

describe('issuing a pass', () => {
  const a = request('a'), b = request('b')
  const port = {} as Parameters<typeof grantPendingApproval>[5]
  it('issues for the frozen card and batches only the clicked same-kind snapshot under that pass', async () => {
    const requestRpc = vi.fn().mockResolvedValueOnce({grant:pass}).mockResolvedValueOnce({
      resolved:[{approvalId:'a',status:'approved'},{approvalId:'b',status:'approved'}], failed:[]
    }), batch = vi.fn()
    const client = {request:requestRpc,resolveApprovalsBatch:batch} as unknown as Parameters<typeof grantPendingApproval>[4]
    const queue = [a, b, request('other', {actionKind:'shell_command'}), request('already', {status:'denied'})]
    const action = grantPendingApproval('t', queue, a, 'session', client, port)
    queue.push(request('later'))
    await action
    expect(requestRpc.mock.calls).toEqual([
      ['action.grants.add', {threadId:'t',approvalId:'a',expectedVersion:1,scope:'session',target:null}],
      ['action.approval.resolve_batch', {threadId:'t',grantId:'g',decisions:[
        {approvalId:'a',optionId:once.optionId,expectedVersion:1},{approvalId:'b',optionId:once.optionId,expectedVersion:1}]}]
    ])
    expect(batch).not.toHaveBeenCalled()
  })
  it('never approves on a rejected grant, a narrower receipt, wrong thread, or ambiguous request', async () => {
    const requestRpc = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce({grant:{...pass,target:'digest'}})
      .mockResolvedValueOnce({grant:{...pass,threadId:'elsewhere'}}), batch = vi.fn()
    const client = {request:requestRpc,resolveApprovalsBatch:batch} as unknown as Parameters<typeof grantPendingApproval>[4]
    await expect(grantPendingApproval('t', [a], a, 'session', client, port)).rejects.toThrow('denied')
    await expect(grantPendingApproval('t', [a], a, 'session', client, port)).rejects.toThrow('回执')
    await expect(grantPendingApproval('t', [a], a, 'session', client, port)).rejects.toThrow('回执')
    await grantPendingApproval('t', [a,a], a, 'session', client, port)
    expect(requestRpc.mock.calls.map(c => c[0])).toEqual(['action.grants.add','action.grants.add','action.grants.add'])
    expect(batch).not.toHaveBeenCalled()
  })
  it('never retries via ordinary approval when the grant-checked resolver is unavailable', async () => {
    const requestRpc = vi.fn().mockResolvedValueOnce({grant:pass}).mockRejectedValueOnce({code:-32601})
    const batch = vi.fn(), single = vi.fn()
    const client = {request:requestRpc,resolveApprovalsBatch:batch} as unknown as Parameters<typeof grantPendingApproval>[4]
    await expect(grantPendingApproval('t', [a], a, 'session', client, {request:single} as unknown as typeof port)).rejects.toThrow('通行证已创建')
    expect(requestRpc).toHaveBeenCalledTimes(2); expect(batch).not.toHaveBeenCalled(); expect(single).not.toHaveBeenCalled()
  })
})
