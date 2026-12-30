import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ComputerAgentApprovalCards, ComputerAgentModeControls, ComputerShareScopeBadges, computerAgentGrantDeadline, computerAgentGrantMatchesDevice, computerAgentGrantUsable, createDeviceShare, isBuiltinCloudDesktop, revokeDeviceShare } from './ComputerAgentAccess'
import type { ComputerAgentGrant, ComputerFrame, ComputerShareGrant, ComputerShareListing, ComputerShareScope, ComputerSharingPort, ComputerSharedNode } from './host-services'
import { COMPUTER_MIN_FRAME_INTERVAL_MS, ComputerPanel, computerFrameAgeText, computerFrameIntervalMs, createComputerFramePump } from './ComputerPanel'
import { SharedDeviceList, computerTarget, localComputerGate } from './ComputerWorkspace'

function frame(seq: number, capturedAt = Date.now()): ComputerFrame {
  return { blob: new Blob([]), bounds: { x: 0, y: 0, width: 1280, height: 720 }, width: 1280, height: 720, seq, capturedAt }
}

function deferredFrame(): { promise: Promise<ComputerFrame>; resolve(value: ComputerFrame): void; reject(error: unknown): void } {
  let resolve!: (value: ComputerFrame) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<ComputerFrame>((nextResolve, nextReject) => { resolve = nextResolve; reject = nextReject })
  return { promise, resolve, reject }
}

/** Fake timers advance the clock, not the promise queue: settle the pump's continuations
 * before asserting what it scheduled. */
async function settlePromises(): Promise<void> {
  for (let step = 0; step < 8; step += 1) await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('computer takeover UI', () => {
  it('shows the two assistant operation modes', () => {
    const html = renderToStaticMarkup(createElement(ComputerAgentModeControls, { mode: 'ask', modeReady: true, busy: false, onChoose: () => {} }))
    expect(html).toContain('助手操作模式')
    expect(html).toContain('每步先问我')
    expect(html).toContain('全权限')
  })

  it('shows one approval card per pending assistant computer step', () => {
    const html = renderToStaticMarkup(createElement(ComputerAgentApprovalCards, {
      busy: false,
      onDecide: () => {},
      approvals: [{ approvalId: 'a1', assistantId: 'agent', grantId: 'grant', digest: 'd'.repeat(64), tool: 'computer.input', summary: '点击屏幕中央', createdAt: 1, expiresAt: 2, status: 'pending' }]
    }))
    expect(html).toContain('助手请求操作电脑')
    expect(html).toContain('点击屏幕中央')
    expect(html).toContain('不批准不会落到屏幕')
    expect(html).toContain('允许这一步')
    expect(html).toContain('本任务内都允许')
    expect(html).toContain('拒绝')
  })

  it('explains that one screen click starts takeover', () => {
    const html = renderToStaticMarkup(createElement(ComputerPanel, {}))
    expect(html).toContain('点一下画面立即接管鼠标和键盘')
    expect(html).toContain('所选电脑屏幕；点击接管')
  })

  // No DOM harness in this suite, so the stale-ACK guard is pinned where it lives.
  it('reads a fresh frame for a confirmed input only while that session is still live', () => {
    const source = readFileSync(new URL('./ComputerPanel.tsx', import.meta.url), 'utf8')
    const send = source.slice(source.indexOf('const send = useCallback('), source.indexOf('}, [port, dropControl])'))
    expect(send).toContain("if (ticket === epoch.current && controlRef.current?.controlId === id && document.visibilityState === 'visible') wakeFrame.current?.()")
    expect(send.split('wakeFrame.current?.').length - 1).toBe(1)
  })
})

describe('device-bound assistant permissions', () => {
  it('matches grants by assistant, node and device, and uses the real visible deadline', () => {
    const base: ComputerAgentGrant = { grantId: 'g', assistantId: 'solo', deviceId: 'screen', nodeId: 'node-a',
      serverId: null, scope: 'view', expiresAt: 1000, validForSeconds: 1, state: 'active' }
    expect(computerAgentGrantMatchesDevice(base, 'solo', 'screen', 'node-a')).toBe(true)
    expect(computerAgentGrantMatchesDevice(base, 'solo', 'screen', 'node-b')).toBe(false)
    expect(computerAgentGrantMatchesDevice(base, 'solo', 'other', 'node-a')).toBe(false)
    expect(computerAgentGrantMatchesDevice({ ...base, nodeId: null }, 'solo', 'screen', undefined)).toBe(true)
    expect(computerAgentGrantDeadline({ ...base, visibleUntil: 500 } as ComputerAgentGrant)).toBe(500)
    expect(computerAgentGrantUsable({ ...base, visibleUntil: 500 } as ComputerAgentGrant, 499)).toBe(true)
    expect(computerAgentGrantUsable({ ...base, visibleUntil: 500 } as ComputerAgentGrant, 500)).toBe(false)
    expect(computerAgentGrantUsable({ ...base, state: 'revoked' }, 1)).toBe(false)
  })

  it('keeps revoke, stop-this-session and human handback distinct, with no fake background mode', () => {
    const panel = readFileSync(new URL('./ComputerPanel.tsx', import.meta.url), 'utf8')
    const access = readFileSync(new URL('./ComputerAgentAccess.tsx', import.meta.url), 'utf8')
    expect(panel).toContain('data-action="emergency-stop"')
    expect(panel).toContain('data-action="handback"')
    expect(panel).toContain('humanControl={control !== null}')
    expect(access).toContain('data-action="revoke-grant"')
    expect(access).toContain('当前电脑不支持后台操作')
    expect(panel).toContain('data-action="takeover"')
    expect(panel).toContain('onTarget={setPendingApproval}')
    expect(isBuiltinCloudDesktop('builtin:desktop', undefined)).toBe(true)
    expect(isBuiltinCloudDesktop('builtin:desktop', 'node-a')).toBe(false)
    expect(isBuiltinCloudDesktop('screen', undefined)).toBe(false)
    expect(panel).not.toContain('backgroundMode')
    expect(access).not.toContain('backgroundMode')
  })
})

describe('local computer availability', () => {
  // A Member session may not use the Host's own screen. These two decisions are pure, so the
  // page's whole local-404 story is pinned without a DOM harness.
  it('opens the Host computer only on an explicit yes from an authenticated answer', () => {
    // No capability port at all (Desktop): today's behaviour, unchanged.
    expect(localComputerGate(false, undefined)).toBe('absent')
    expect(localComputerGate(false, { canAccessLocalComputer: false })).toBe('absent')
    // With the port, only a literal true opens it; loading, a failed read, a missing field,
    // a string or a number all stay closed — unknown never fails open.
    expect(localComputerGate(true, { canAccessLocalComputer: true })).toBe('granted')
    for (const reply of [{ canAccessLocalComputer: false }, { canAccessLocalComputer: 'true' }, { canAccessLocalComputer: 1 }, {}, null, undefined, 'yes', [], 0])
      expect(localComputerGate(true, reply)).toBe('denied')
  })

  it('never falls back to a local target this session may not use', () => {
    // A Member with one online desktop device lands on that device.
    expect(computerTarget('local', false, 'node_a')).toBe('node_a')
    // With none, nothing is selected: the empty state, never a local request.
    expect(computerTarget('local', false, '')).toBe('')
    // The Owner keeps the Host computer, exactly as before.
    expect(computerTarget('local', true, 'node_a')).toBe('local')
    // An explicit pick of a real device is never silently replaced.
    expect(computerTarget('node_b', false, 'node_a')).toBe('node_b')
  })

  it('mounts no local port and lists no local choice while the answer is unknown', () => {
    const workspace = readFileSync(new URL('./ComputerWorkspace.tsx', import.meta.url), 'utf8')
    expect(workspace).toContain("const localAllowed=localGate==='absent'||localGate==='granted'")
    expect(workspace).toContain("if(nodeId==='local')return localAllowed?workbench?.computer:undefined")
    // The local choice is built only when the gate allows it, and the target row (and so the
    // panel under it) waits for the answer instead of painting a local default first.
    expect(workspace).toContain("[...(localAllowed?[{value:'local'")
    expect(workspace).toContain("{localGate==='loading'?<p className=\"ln-native-help\">")
  })
})

describe('computer frame cadence', () => {
  it('polls fast while a person holds control and slowly while only viewing', () => {
    const control = computerFrameIntervalMs(true)
    const view = computerFrameIntervalMs(false)
    expect(control).toBeGreaterThanOrEqual(250)
    expect(control).toBeLessThanOrEqual(300)
    expect(view).toBeGreaterThanOrEqual(900)
    expect(view).toBeLessThanOrEqual(1000)
    expect(view).toBeGreaterThan(control)
    expect(COMPUTER_MIN_FRAME_INTERVAL_MS).toBe(200)
  })

  it('writes the frame age in whichever language the interface already shows', () => {
    expect(computerFrameAgeText(false, 0)).toBe('刚刚')
    expect(computerFrameAgeText(false, 4)).toBe('4 秒前')
    expect(computerFrameAgeText(true, 0)).toBe('Just now')
    expect(computerFrameAgeText(true, 4)).toBe('4s ago')
  })
})

describe('single-flight frame pump', () => {
  it('coalesces every confirmed input in flight into one follow-up frame', async () => {
    vi.useFakeTimers()
    const first = deferredFrame()
    const capture = vi.fn<() => Promise<ComputerFrame>>(() => Promise.resolve(frame(2)))
    capture.mockImplementationOnce(() => first.promise)
    const frames: number[] = []
    const errors: unknown[] = []
    const pump = createComputerFramePump({
      capture,
      onFrame: value => { frames.push(value.seq) },
      onError: cause => { errors.push(cause) },
      interval: () => computerFrameIntervalMs(true),
      minIntervalMs: COMPUTER_MIN_FRAME_INTERVAL_MS
    })

    pump.start()
    expect(capture).toHaveBeenCalledTimes(1)
    pump.wake()
    pump.wake()
    expect(capture).toHaveBeenCalledTimes(1)

    first.resolve(frame(1))
    await settlePromises()
    expect(frames).toEqual([1])
    expect(capture).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(COMPUTER_MIN_FRAME_INTERVAL_MS - 1)
    expect(capture).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(2)
    expect(frames).toEqual([1, 2])
    expect(errors).toEqual([])
  })

  it('keeps an immediate refresh after a confirmed input behind the Host minimum', async () => {
    vi.useFakeTimers()
    const capture = vi.fn<() => Promise<ComputerFrame>>(() => Promise.resolve(frame(1)))
    const pump = createComputerFramePump({
      capture,
      onFrame: () => {},
      onError: () => {},
      interval: () => computerFrameIntervalMs(true),
      minIntervalMs: COMPUTER_MIN_FRAME_INTERVAL_MS
    })

    pump.start()
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(1)
    pump.wake()
    expect(capture).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(COMPUTER_MIN_FRAME_INTERVAL_MS)
    expect(capture).toHaveBeenCalledTimes(2)
  })

  it('re-rates the next frame from the control interval to the view interval', async () => {
    vi.useFakeTimers()
    let controlling = true
    const capture = vi.fn<() => Promise<ComputerFrame>>(() => Promise.resolve(frame(1)))
    const pump = createComputerFramePump({
      capture,
      onFrame: () => {},
      onError: () => {},
      interval: () => computerFrameIntervalMs(controlling),
      minIntervalMs: COMPUTER_MIN_FRAME_INTERVAL_MS
    })

    pump.start()
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(1)
    controlling = false
    await vi.advanceTimersByTimeAsync(computerFrameIntervalMs(true))
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(computerFrameIntervalMs(false) - 1)
    expect(capture).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(3)
  })

  it('stops reading after one failed frame instead of retrying it', async () => {
    vi.useFakeTimers()
    const failure = new Error('computer_throttled')
    const capture = vi.fn<() => Promise<ComputerFrame>>(() => Promise.reject(failure))
    const errors: unknown[] = []
    const pump = createComputerFramePump({
      capture,
      onFrame: () => {},
      onError: cause => { errors.push(cause) },
      interval: () => computerFrameIntervalMs(true),
      minIntervalMs: COMPUTER_MIN_FRAME_INTERVAL_MS
    })

    pump.start()
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(1)
    expect(errors).toEqual([failure])
    await vi.advanceTimersByTimeAsync(computerFrameIntervalMs(false) * 3)
    pump.wake()
    await settlePromises()
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it('stops reading frames once consent is withdrawn and stays parked while hidden', async () => {
    vi.useFakeTimers()
    let visible = false
    const capture = vi.fn<() => Promise<ComputerFrame>>(() => Promise.resolve(frame(1)))
    const pump = createComputerFramePump({
      capture,
      onFrame: () => {},
      onError: () => {},
      interval: () => computerFrameIntervalMs(true),
      minIntervalMs: COMPUTER_MIN_FRAME_INTERVAL_MS,
      active: () => visible
    })

    pump.start()
    pump.wake()
    expect(capture).toHaveBeenCalledTimes(0)
    visible = true
    pump.wake()
    expect(capture).toHaveBeenCalledTimes(1)
    pump.stop()
    await vi.advanceTimersByTimeAsync(computerFrameIntervalMs(false))
    expect(capture).toHaveBeenCalledTimes(1)
  })
})

const OWNER_TENANT = 'auth::CLOUD_OWNER_ID'

function shareGrant(overrides: Partial<ComputerShareGrant> = {}): ComputerShareGrant {
  return {
    grantId: 'grant-1', nodeId: 'node_a', ownerTenantId: OWNER_TENANT, granteeTenantId: 'tenant-b',
    scopes: ['computer.view'], expiresAt: null, revokedAt: null, revision: 1, grantedBy: OWNER_TENANT,
    createdAt: 1767225600000, ...overrides
  }
}

/** Only the four port methods, so a call has exactly one place to be recorded. */
function sharingPort(overrides: Partial<ComputerSharingPort> = {}): ComputerSharingPort & { calls: string[] } {
  const calls: string[] = []
  const port: ComputerSharingPort & { calls: string[] } = {
    calls,
    sharedNodes: async () => { calls.push('sharedNodes'); return [] },
    list: async nodeId => { calls.push(`list:${nodeId}`); return { shares: [], audit: [] } },
    create: async (nodeId, input) => {
      calls.push(`create:${nodeId}:${input.granteeTenantId}:${input.scopes.join('+')}`)
      return shareGrant({ nodeId, granteeTenantId: input.granteeTenantId, scopes: [...input.scopes] })
    },
    revoke: async (nodeId, grantId) => {
      calls.push(`revoke:${nodeId}:${grantId}`)
      return shareGrant({ grantId, nodeId, revokedAt: 1767225700000, revision: 2 })
    },
    ...overrides
  }
  return port
}

describe('device sharing in the computer panel', () => {
  it('shows one badge per issued scope and never one for a scope that was not issued', () => {
    const view = renderToStaticMarkup(createElement(ComputerShareScopeBadges, { scopes: ['computer.view'], english: false }))
    expect(view).toContain('查看')
    expect(view).not.toContain('人工控制')
    expect(renderToStaticMarkup(createElement(ComputerShareScopeBadges, { scopes: ['computer.control'], english: false })))
      .toContain('人工控制')
    expect(renderToStaticMarkup(createElement(ComputerShareScopeBadges, { scopes: ['computer.control'], english: false })))
      .not.toContain('助手控屏')
    expect(renderToStaticMarkup(createElement(ComputerShareScopeBadges, { scopes: ['computer.agent_control'], english: false })))
      .not.toContain('人工控制')
    expect(renderToStaticMarkup(createElement(ComputerShareScopeBadges, { scopes: [], english: false }))).toBe('')
    // An unknown scope is dropped, never drawn as the view badge.
    expect(renderToStaticMarkup(createElement(ComputerShareScopeBadges, { scopes: ['computer.root'] as unknown as ComputerShareScope[], english: false }))).toBe('')
    expect(renderToStaticMarkup(createElement(ComputerShareScopeBadges, { scopes: ['computer.view', 'computer.view'], english: false }))
      .match(/>查看<\/span>/g)).toHaveLength(1)
  })

  it('lists devices other tenants shared under the product label, with their scopes', () => {
    const nodes: ComputerSharedNode[] = [
      { nodeId: 'node_shared', displayName: '机房电脑', status: 'online', os: 'linux', computerProtocolVersions: [1], shared: true, ownerTenantId: 'tenant-a', scopes: ['computer.view'] }
    ]
    const html = renderToStaticMarkup(createElement(SharedDeviceList, { nodes, english: false }))
    expect(html).toContain('共享给我的设备')
    expect(html).toContain('机房电脑')
    expect(html).toContain('tenant-a')
    expect(html).toContain('查看')
    expect(html).not.toContain('人工控制')
    expect(renderToStaticMarkup(createElement(SharedDeviceList, { nodes: [], english: false }))).toContain('还没有共享给我的设备。')
  })

  it('revokes a real grant through the port, once, and requires a revoked receipt', async () => {
    const port = sharingPort()
    const item = shareGrant()
    await expect(revokeDeviceShare(port, 'node_a', item.grantId, '未确认')).resolves.toMatchObject({ grantId: 'grant-1', revokedAt: 1767225700000 })
    expect(port.calls).toEqual(['revoke:node_a:grant-1'])
    // A receipt that does not say this grant is revoked is not a success.
    const stale = sharingPort({ revoke: async () => shareGrant({ revokedAt: null }) })
    await expect(revokeDeviceShare(stale, 'node_a', item.grantId, '未确认')).rejects.toThrow('未确认')
    // A receipt for another grant is not this grant either.
    const other = sharingPort({ revoke: async () => shareGrant({ grantId: 'grant-2', revokedAt: 1767225700000 }) })
    await expect(revokeDeviceShare(other, 'node_a', item.grantId, '未确认')).rejects.toThrow('未确认')
    // A receipt without a revocation time (the desktop bridge used to hand back whatever
    // Main passed through) is not a success either.
    for (const receipt of [{}, { grantId: 'grant-1' }, { ...shareGrant(), revokedAt: undefined }, { ...shareGrant(), revokedAt: 0 }] as unknown[]) {
      const shapeless = sharingPort({ revoke: async () => receipt as ComputerShareGrant })
      await expect(revokeDeviceShare(shapeless, 'node_a', item.grantId, '未确认')).rejects.toThrow('未确认')
    }
  })

  it('creates a grant with exactly the ticked scopes and refuses a receipt that widens or drops one', async () => {
    const port = sharingPort()
    await createDeviceShare(port, 'node_a', 'tenant-b', ['computer.view', 'computer.control'], '未确认')
    expect(port.calls).toEqual(['create:node_a:tenant-b:computer.view+computer.control'])
    // The Host intersects: a receipt that hands back an extra scope is not this request.
    const widened = sharingPort({ create: async () => shareGrant({ scopes: ['computer.view', 'computer.control', 'computer.agent_control'] }) })
    await expect(createDeviceShare(widened, 'node_a', 'tenant-b', ['computer.view', 'computer.control'], '未确认')).rejects.toThrow('未确认')
    const dropped = sharingPort({ create: async () => shareGrant({ scopes: [] }) })
    await expect(createDeviceShare(dropped, 'node_a', 'tenant-b', ['computer.view'], '未确认')).rejects.toThrow('未确认')
    const elsewhere = sharingPort({ create: async () => shareGrant({ nodeId: 'node_b' }) })
    await expect(createDeviceShare(elsewhere, 'node_a', 'tenant-b', ['computer.view'], '未确认')).rejects.toThrow('未确认')
    const anotherTenant = sharingPort({ create: async () => shareGrant({ granteeTenantId: 'tenant-c' }) })
    await expect(createDeviceShare(anotherTenant, 'node_a', 'tenant-b', ['computer.view'], '未确认')).rejects.toThrow('未确认')
    // A shapeless receipt is refused before any field is read off it.
    const shapeless = sharingPort({ create: async () => ({}) as ComputerShareGrant })
    await expect(createDeviceShare(shapeless, 'node_a', 'tenant-b', ['computer.view'], '未确认')).rejects.toThrow('未确认')
  })

  // No DOM harness here, so the things a click could break are pinned where they live:
  // a read-only share keeps a disabled takeover button, the sharing port keeps one
  // identity per workbench, and the list follows the connection identity (which includes
  // the client and built-in computer) without re-fetching on every render. Every late
  // answer is tagged with the connection and ticket that asked for it.
  it('renders a disabled takeover button for a read-only share instead of hiding it', () => {
    const panel = readFileSync(new URL('./ComputerPanel.tsx', import.meta.url), 'utf8')
    expect(panel).toContain('<button type="button" className="ln-action" disabled aria-disabled="true">{copy.takeoverReadOnly}</button>')
    expect(panel).toContain('const access = computerShareAccess(scopes)')
    expect(panel).toContain('if (!port || !access.control || !viewRef.current || busy) return')
    const workspace = readFileSync(new URL('./ComputerWorkspace.tsx', import.meta.url), 'utf8')
    expect(workspace).toContain('const sharing=useMemo(()=>workbench?.sharing??desktopComputerSharing(),[workbench])')
    expect(workspace).toContain('const connection=useMemo<ConnectionScope>(()=>({workbench,sharing}),[workbench,sharing,client,workbench?.builtinComputer])')
    expect(workspace).toContain('},[workbench,sharing,connection])')
    expect(workspace).toContain('useEffect(()=>{void load();return ()=>{loadTicket.current++}},[load])')
    expect(workspace).toContain('const ticket=++loadTicket.current')
    expect(workspace).toContain('const scope=connection')
    expect(workspace).toContain("const base=current?.scope===scope?current:{scope,nodes:[],shared:[],loading:false,error:'',sharedError:''}")
    expect(workspace.split('if(ticket!==loadTicket.current)return').length - 1).toBe(4)
    // The port memo keeps one identity for its target inputs: local only when allowed,
    // nothing for the sandbox or an unusable target, and the node-scoped port for a shared
    // device so it reaches the node-scoped assistant routes, not the Owner-only ones.
    expect(workspace).toContain("if(nodeId==='local')return localAllowed?workbench?.computer:undefined")
    expect(workspace).toContain('if(nodeId===builtinId||!allowed)return undefined')
    expect(workspace).toContain('if(sharedSelected)return desktopRemoteComputer(nodeId)??workbench?.remoteComputer?.(nodeId)')
    expect(workspace).toContain('return workbench?.remoteComputer?.(nodeId)')
    expect(workspace).toContain('},[workbench,nodeId,allowed,localAllowed,sharedSelected])')
  })
})
