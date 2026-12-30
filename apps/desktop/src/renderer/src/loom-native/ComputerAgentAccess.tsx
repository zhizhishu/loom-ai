import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { uiAttribute, useInterfaceLanguage } from '../interface-language'
import { presentErrorMessage } from '../error-message'
import type { ThreadClient } from '../camp-client'
import type { AgentProfile } from './types'
import type { ComputerAgentApproval, ComputerAgentGrant, ComputerAgentGrants, ComputerAgentMode, ComputerAgentPort, ComputerDevice, ComputerShareGrant, ComputerShareListing, ComputerShareScope, ComputerSharingPort } from './host-services'
import { COMPUTER_SHARE_SCOPES, computerShareCopy, hostFeatureError } from './host-services'
import { readMcpConnections } from './mcp-service'
import { Avatar } from './Avatar'
import { FormMessage, SurfaceDialog } from './Controls'
import { Icon } from './icons'
import './computer-agent-access.css'

// Device-bound grant presentation and the human-control pause state follow Mikka
// lib/computer/local-authority.ts + lib/computer/store.ts (MIT, commit 533d43cb) and
// Rokbot desktop/src/main/cua-driver.ts emergency-stop separation (MIT, commit 018a2183).
// Original LOOM implementation; no upstream code copied.

/** Additive fields the Host already reports in `public_grant`; older adapters may omit them. */
type ComputerAgentGrantView = ComputerAgentGrant & { visibleUntil?: number; cleanupPending?: boolean }

/** The real deadline of one grant: `LEAST(expiresAt, lease/share expiry)` when the Host reports
 *  `visibleUntil`, otherwise the grant's own expiry. */
export function computerAgentGrantDeadline(grant: ComputerAgentGrant): number {
  const view = grant as ComputerAgentGrantView
  return typeof view.visibleUntil === 'number' && Number.isFinite(view.visibleUntil)
    ? Math.min(grant.expiresAt, view.visibleUntil)
    : grant.expiresAt
}

/** A grant authorizes this computer only while it is active and before that real deadline. */
export function computerAgentGrantUsable(grant: ComputerAgentGrant, now: number): boolean {
  return grant.state === 'active' && computerAgentGrantDeadline(grant) > now
}

/** A grant covers exactly one assistant on exactly one computer: both the paired node (null for
 *  the Host's own screen / the built-in sandbox) and the device id must match. */
export function computerAgentGrantMatchesDevice(grant: ComputerAgentGrant, agentId: string | null | undefined, deviceId: string | null | undefined, nodeId: string | null | undefined): boolean {
  return !!agentId && !!deviceId && grant.assistantId === agentId && grant.deviceId === deviceId
    && (grant.nodeId ?? null) === (nodeId ?? null)
}

/** Only the Host's own isolated built-in desktop never touches this machine's pointer. A
 *  remote node reusing the id string is not isolated here, and an unknown device is never
 *  presented as one. */
export function isBuiltinCloudDesktop(deviceId: string | null | undefined, nodeId: string | null | undefined): boolean {
  return nodeId == null && deviceId === 'builtin:desktop'
}

/** What the confirmation actually asks for, in the Host's own terms: which assistant, which
 *  computer, which scope and how long the Host will allow at most. */
export type ComputerAgentGrantTarget = {
  assistantName: string; deviceLabel: string; deviceId: string | null; nodeId: string | null
  scope: 'view' | 'control'; maxSeconds: number
}

/** The longest duration this Host reports for one grant, or null when it publishes no usable
 *  positive ceiling — an absent limit is never replaced with an invented five-minute promise. */
export function computerAgentMaxGrantSeconds(limits: ComputerAgentGrants['limits'] | null | undefined): number | null {
  const seconds = limits?.maxGrantSeconds
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0) return null
  // An older or misconfigured endpoint must not expand the five-minute product limit.
  return Math.min(300, seconds)
}

/** Short, whole-second phrasing of a Host-supplied duration, shared by the confirmation and
 *  the live grant rows so both name the same ceiling. */
export function computerAgentDurationText(seconds: number): string {
  const whole = Math.max(1, Math.round(seconds))
  if (whole % 60 === 0) return uiAttribute('{0} 分钟', whole / 60)
  return uiAttribute('{0} 秒', whole)
}

/** A receipt is the Host's confirmation for this exact request. A receipt for another
 *  assistant, device, node or scope is never read as success. */
export function computerAgentGrantReceiptMatches(
  receipt: ComputerAgentGrant | null | undefined,
  target: { assistantId: string; deviceId: string; nodeId: string | null; scope: 'view' | 'control' }
): boolean {
  if (!receipt || typeof receipt.grantId !== 'string' || !receipt.grantId.trim() || !computerAgentGrantUsable(receipt, Date.now())) return false
  if (receipt.assistantId !== target.assistantId || receipt.deviceId !== target.deviceId || receipt.scope !== target.scope) return false
  return receipt.nodeId == null ? target.nodeId == null : receipt.nodeId === target.nodeId
}

/** One revoke receipt is a positive confirmation for this grant only; an absent or mismatched
 *  answer stays unconfirmed and is never replayed. */
export function computerAgentRevokeReceiptConfirms(receipt: { revoked?: unknown; grantId?: unknown } | null | undefined, grantId: string): boolean {
  return !!receipt && receipt.revoked === true && receipt.grantId === grantId
}

function computerAgentDeviceLabel(device: ComputerDevice | null, nodeId: string | null | undefined): string {
  if (!device) return uiAttribute('设备不可用')
  if (isBuiltinCloudDesktop(device.deviceId, nodeId)) return uiAttribute('内置云电脑（沙箱桌面）')
  return nodeId == null ? uiAttribute('这台电脑') : uiAttribute('远程设备')
}

/** 成员目录的一行（登录态、租户内部）：`tenantId` 就是设备共享 ACL 已经认的那个租户值，
 *  `username` 已由 Host 打码，可能缺失。邮箱、手机号、令牌等其余字段一概不在这里。 */
export type MemberDirectoryMember = { tenantId: string; userId: string; displayName: string; username: string | null }
/** 一页目录：`nextOffset` 为 `null` 表示没有更多。 */
export type MemberDirectoryPage = { items: MemberDirectoryMember[]; nextOffset: number | null }
/** 目录端口：只有搜索词、页大小与偏移；`HostWorkbench` 之外的 Web 适配层才提供。 */
export type MemberDirectoryPort = (input?: { q?: string; limit?: number; offset?: number }) => Promise<MemberDirectoryPage>

export function ComputerAgentModeControls({ mode, modeReady, busy, onChoose }: { mode: ComputerAgentMode; modeReady: boolean; busy: boolean; onChoose(mode: ComputerAgentMode): void }) {
  return <div className="ln-computer-mode" role="group" aria-label={uiAttribute('助手电脑操作模式')}><span>{uiAttribute('助手操作模式')}</span><button type="button" className={mode === 'ask' ? 'ln-action is-primary' : 'ln-action'} disabled={busy || !modeReady} onClick={() => onChoose('ask')}>{uiAttribute('每步先问我')}</button><button type="button" className={mode === 'full' ? 'ln-action is-primary' : 'ln-action'} disabled={busy || !modeReady} onClick={() => onChoose('full')}>{uiAttribute('全权限')}</button></div>
}

export function ComputerAgentApprovalCards({ approvals, busy, onDecide }: { approvals: ComputerAgentApproval[]; busy: boolean; onDecide(item: ComputerAgentApproval, decision: 'approve' | 'deny', scope: 'once' | 'run'): void }) {
  return <>{approvals.map(item => <section key={item.approvalId} className="ln-approval-request" aria-label={uiAttribute('等待批准电脑操作')}>
    <strong><Icon name="hand" size={16}/>{uiAttribute('助手请求操作电脑')}</strong>
    <p>{item.step || item.summary}</p>
    <small>{item.tool}{item.x != null && item.y != null ? ` · (${item.x}, ${item.y})` : ''} · {uiAttribute('不批准不会落到屏幕')}</small>
    <div><button type="button" disabled={busy} onClick={() => onDecide(item, 'approve', 'run')}>{uiAttribute('本任务内都允许')}</button><button type="button" disabled={busy} onClick={() => onDecide(item, 'deny', 'once')}>{uiAttribute('拒绝')}</button><button type="button" disabled={busy} onClick={() => onDecide(item, 'approve', 'once')}>{uiAttribute('允许这一步')}</button></div>
  </section>)}</>
}

/** Assistant control is a separate, explicit, revocable permission. Neither
 * looking at this panel nor starting a user screen view grants tools to a model. */
export function ComputerAgentAccess({ port, client, agent, device, nodeId, onTarget, theme, allowModeChange = false, humanControl = false }: {
  // Only a paired node may need its own tenant-scoped route. The local policy
  // belongs to a single assistant's engine menu, not the screen grant controls.
  allowModeChange?: boolean; port?: ComputerAgentPort; client: ThreadClient; agent: AgentProfile | null
  device: ComputerDevice | null; theme: 'day' | 'night'; nodeId?: string | null
  /** A person currently holds the Host's human takeover lease; assistant input is refused
   *  at the physical boundary until that control is handed back. */
  humanControl?: boolean
  onTarget?(approval: ComputerAgentApproval | null): void
}) {
  const [catalog, setCatalog] = useState<ComputerAgentGrants | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [review, setReview] = useState<{ digest: string; scope: 'view' | 'control'; agentId: string; deviceId: string; nodeId: string | null; ttlSeconds: number } | null>(null)
  const [now, setNow] = useState(Date.now())
  const [notice, setNotice] = useState('')
  const [mode, setMode] = useState<ComputerAgentMode>('ask')
  const [modeReady, setModeReady] = useState(false)
  const [approvals, setApprovals] = useState<ComputerAgentApproval[]>([])
  const generation = useRef(0)
  const modeRead = useRef(0)
  const approvalsRead = useRef(0)
  const approvalsInFlight = useRef(0)
  // One gesture at a time, even before React paints the disabled buttons: two clicks in
  // the same tick must not send two grants or two revokes. A lock belongs to one lifecycle
  // run, so an answer from a previous computer never blocks its successor.
  const mutation = useRef<object | null>(null)
  // One identity/lifecycle object for the assistant, port and computer currently being
  // reviewed. Replacing it invalidates every in-flight answer from an earlier computer or
  // node, so a late result can never open a review or apply a notice to this screen.
  const identityKey = `${agent?.agentId ?? ''}\u0000${nodeId ?? ''}\u0000${device?.deviceId ?? ''}`
  const lifecycle = useRef({ identity: identityKey, port, client, revoked: new Set<string>() })
  if (lifecycle.current.identity !== identityKey || lifecycle.current.port !== port || lifecycle.current.client !== client) {
    lifecycle.current = { identity: identityKey, port, client, revoked: new Set<string>() }
  }
  const reload = useCallback(async () => {
    if (!port) return
    const run = lifecycle.current
    const ticket = ++generation.current
    try {
      const result = await port.list()
      if (run === lifecycle.current && ticket === generation.current) { setCatalog(result); setError('') }
    } catch (cause) { if (run === lifecycle.current && ticket === generation.current) setError(hostFeatureError(cause)) }
  }, [port])
  const reloadMode = useCallback(async () => {
    const ticket = ++modeRead.current
    if (!allowModeChange || !port?.modeStatus || !agent) { setModeReady(false); return }
    const run = lifecycle.current
    try {
      const result = await port.modeStatus(agent.agentId)
      if (ticket !== modeRead.current || run !== lifecycle.current) return
      if (result.assistantId === agent.agentId && (result.mode === 'ask' || result.mode === 'full')) { setMode(result.mode); setModeReady(true) }
    } catch { if (ticket === modeRead.current && run === lifecycle.current) setModeReady(false) }
  }, [port, agent?.agentId, allowModeChange])
  const reloadApprovals = useCallback(async () => {
    if (!port?.approvalsList || !agent) { approvalsRead.current++; setApprovals([]); return }
    const run = lifecycle.current
    const currentNode = nodeId ?? null
    // One poll at a time per identity: a slow response must not be voided by the next 2s tick.
    if (approvalsInFlight.current !== 0 && approvalsInFlight.current === approvalsRead.current) return
    const ticket = ++approvalsRead.current
    approvalsInFlight.current = ticket
    try {
      const result = await port.approvalsList(agent.agentId)
      if (ticket !== approvalsRead.current || run !== lifecycle.current) return
      const seen = new Set<string>()
      setApprovals(result.items.filter(item => {
        if (item.assistantId !== agent.agentId || item.status !== 'pending' || seen.has(item.approvalId)) return false
        if ((item.nodeId ?? null) !== currentNode) return false
        seen.add(item.approvalId)
        return true
      }))
    } catch { if (ticket === approvalsRead.current && run === lifecycle.current) setApprovals([]) }
    finally { if (approvalsInFlight.current === ticket) approvalsInFlight.current = 0 }
  }, [port, agent?.agentId, nodeId, device?.deviceId])
  useEffect(() => {
    // A new assistant, node or device re-reads both lists and invalidates every answer
    // that was in flight for the previous computer.
    setCatalog(null); setApprovals([])
    void reload(); void reloadApprovals()
    return () => { generation.current++; approvalsRead.current++ }
  }, [identityKey, client, reload, reloadApprovals, agent?.agentId])
  useEffect(() => {
    // A device switch discards the previous computer's allow dialog and transient state,
    // while the tenant approval queue keeps polling under its own single-flight gate.
    setReview(null); setNotice(''); setError(''); setBusy(false)
    setMode('ask'); setModeReady(false)
    void reloadMode()
    return () => { modeRead.current++ }
  }, [identityKey, client, allowModeChange, reloadMode])
  useEffect(() => {
    if (!port?.approvalsList || !agent) return
    const timer = setInterval(() => { void reloadApprovals() }, 2000)
    return () => clearInterval(timer)
  }, [port, agent?.agentId, reloadApprovals])
  useEffect(() => {
    const tick = () => setNow(Date.now())
    const clock = setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    return () => { clearInterval(clock); document.removeEventListener('visibilitychange', tick) }
  }, [])
  // A standing grant covers exactly one computer: both the paired node and the device id
  // must match, so a grant for another node with the same device id never blocks or appears
  // as authority over this computer.
  const owned = catalog?.grants.filter(grant => computerAgentGrantMatchesDevice(grant, agent?.agentId, device?.deviceId, nodeId))
    .map(grant => lifecycle.current.revoked.has(grant.grantId) && grant.state !== 'revoked'
      ? { ...grant, state: 'revoked' as const } : grant) ?? []
  // The queue spans the assistant's devices. Only a pending step bound to this exact
  // assistant, node, device and a still-usable grant is shown or can be decided here;
  // a different device under the same node never sees or approves it. The approval's own
  // expiresAt must also still be in the future: the Host caps it at the grant deadline
  // and refuses a decision after it, so a stale card is never offered or submitted.
  const matchesHere = (item: ComputerAgentApproval, at: number = now) =>
    item.assistantId === agent?.agentId &&
    (item.nodeId ?? null) === (nodeId ?? null) &&
    typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) && item.expiresAt > at &&
    owned.some(grant => grant.grantId === item.grantId && computerAgentGrantUsable(grant, at))
  const here = approvals.filter(item => item.status === 'pending' && matchesHere(item))
  const target = here[0] ?? null
  useLayoutEffect(() => {
    onTarget?.(target)
    return () => onTarget?.(null)
  }, [onTarget, target])
  const activeGrant = owned.find(grant => computerAgentGrantUsable(grant, now)) ?? null
  const active = activeGrant !== null
  const needsCleanup = owned.some(grant => {
    if (computerAgentGrantUsable(grant, now)) return false
    return grant.state !== 'revoked' || (grant as ComputerAgentGrantView).cleanupPending === true
  })
  const runtime = agent?.runtimeConfiguration?.adapterKind
  const runtimeSupported = !!runtime && !!catalog?.limits.runtimes.includes(runtime) && (runtime !== 'pi' || catalog.limits.piEnabled)
  const maxGrantSeconds = computerAgentMaxGrantSeconds(catalog?.limits)
  // A new grant needs the Host's own ceiling: an older adapter without it cannot promise a
  // real maximum, so the acknowledgement stays closed instead of inventing one.
  const ceilingReady = maxGrantSeconds !== null
  const prepare = async (scope: 'view' | 'control') => {
    if (!port || !agent || !device || busy || review || active || needsCleanup || !runtimeSupported || !catalog?.limits.configured || maxGrantSeconds === null) return
    const ttlSeconds = maxGrantSeconds
    const run = lifecycle.current
    if (mutation.current === run) return
    mutation.current = run
    const ticket = generation.current
    const selected = { agentId: agent.agentId, deviceId: device.deviceId, nodeId: nodeId ?? null, ttlSeconds }
    setBusy(true); setError(''); setNotice('')
    try {
      const config = await readMcpConnections(client)
      if (config.status !== 'ready') throw new Error(config.message)
      if (!config.configDigest.trim() || config.permissionIssue || config.fileIssue) throw new Error(uiAttribute('请先重新读取连接配置。'))
      if (run !== lifecycle.current || ticket !== generation.current) return
      // The reviewed ceiling is the one in effect when the confirmation opens; a later
      // refresh cannot silently change what the user is looking at.
      setReview({ digest: config.configDigest, scope, ...selected })
    } catch (cause) {
      if (run === lifecycle.current && ticket === generation.current) setError(hostFeatureError(cause))
    }
    finally {
      if (mutation.current === run) mutation.current = null
      if (run === lifecycle.current) setBusy(false)
    }
  }
  const grant = async () => {
    const selected = review
    if (!selected || !port || selected.agentId !== agent?.agentId || selected.deviceId !== device?.deviceId
      || (selected.nodeId ?? null) !== (nodeId ?? null) || busy || !runtimeSupported || !catalog?.limits.configured
      || active || needsCleanup || !ceilingReady || selected.ttlSeconds !== maxGrantSeconds) return
    const ttlSeconds = selected.ttlSeconds
    const run = lifecycle.current
    if (mutation.current === run) return
    mutation.current = run
    const ticket = generation.current
    setBusy(true); setError('')
    try {
      const result = await port.grant({
        assistantId: selected.agentId, deviceId: selected.deviceId, scope: selected.scope,
        expectedConfigDigest: selected.digest, ttlSeconds
      })
      if (run !== lifecycle.current || ticket !== generation.current) return
      if (!computerAgentGrantReceiptMatches(result, {
        assistantId: selected.agentId, deviceId: selected.deviceId, nodeId: selected.nodeId, scope: selected.scope
      })) {
        throw new Error(uiAttribute('授权结果与所选助手或电脑不一致，请刷新检查。'))
      }
      setReview(null)
      setNotice('已授权。下次发消息时，助手就能使用电脑工具。')
      await reload()
    } catch (cause) {
      if (run !== lifecycle.current || ticket !== generation.current) return
      setReview(null)
      setError(uiAttribute('暂时无法确认授权结果，请刷新后查看。{0}', hostFeatureError(cause)))
      // Reads reconcile unknown outcomes; mutations are never replayed here.
      try {
        const next = await port.list()
        if (run === lifecycle.current && ticket === generation.current) setCatalog(next)
      } catch { /* The original error is retained. */ }
    } finally {
      if (mutation.current === run) mutation.current = null
      if (run === lifecycle.current) setBusy(false)
    }
  }
  const revoke = async (item: ComputerAgentGrant) => {
    if (!port || busy || (item.state === 'revoked' && !(item as ComputerAgentGrantView).cleanupPending)) return
    const run = lifecycle.current
    if (mutation.current === run) return
    mutation.current = run
    const ticket = generation.current
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await port.revoke(item.grantId)
      if (run !== lifecycle.current || ticket !== generation.current) return
      if (!computerAgentRevokeReceiptConfirms(result, item.grantId)) throw new Error(uiAttribute('尚未确认权限已撤销，请刷新检查。'))
      // A stale list cannot reinstate the same grant during this session.
      run.revoked.add(item.grantId)
      setCatalog(current => current
        ? { ...current, grants: current.grants.map(grant => grant.grantId === item.grantId ? { ...grant, state: 'revoked' as const } : grant) }
        : current)
      setNotice('已撤销电脑权限。')
      await reload()
    } catch (cause) {
      if (run === lifecycle.current && ticket === generation.current) {
        setError(hostFeatureError(cause))
        // Reconciliation is a read only; a failed or uncertain revoke is never replayed.
        try {
          const next = await port.list()
          if (run === lifecycle.current && ticket === generation.current) setCatalog(next)
        } catch { /* The original error is retained. */ }
      }
    }
    finally {
      if (mutation.current === run) mutation.current = null
      if (run === lifecycle.current) setBusy(false)
    }
  }
  const chooseMode = async (next: ComputerAgentMode) => {
    if (!allowModeChange || !port?.setMode || !agent || !modeReady || busy || next === mode) return
    const run = lifecycle.current
    if (mutation.current === run) return
    mutation.current = run
    const ticket = ++modeRead.current
    setBusy(true); setError('')
    try {
      const result = await port.setMode(agent.agentId, next)
      if (ticket !== modeRead.current || run !== lifecycle.current) return
      if (result.assistantId !== agent.agentId || result.mode !== next) throw new Error(uiAttribute('审批模式尚未确认，请刷新检查。'))
      setMode(next); setModeReady(true)
    } catch (cause) {
      if (ticket === modeRead.current && run === lifecycle.current) setError(hostFeatureError(cause))
    }
    finally {
      if (mutation.current === run) mutation.current = null
      if (run === lifecycle.current) setBusy(false)
    }
  }
  const decide = async (item: ComputerAgentApproval, decision: 'approve' | 'deny', scope: 'once' | 'run') => {
    if (!port?.decideApproval || busy || !agent || item.status !== 'pending' || !matchesHere(item, Date.now())) return
    const run = lifecycle.current
    if (mutation.current === run) return
    mutation.current = run
    setBusy(true); setError('')
    try {
      const result = await port.decideApproval(item.approvalId, decision, scope, item.digest)
      if (run !== lifecycle.current) return
      const expected = decision === 'approve' ? 'approved' : 'denied'
      if (result.approvalId !== item.approvalId || result.status !== expected) throw new Error(uiAttribute('审批结果尚未确认，请刷新检查。'))
      ++approvalsRead.current // a poll started before this receipt cannot re-open the card
      setApprovals(current => current.filter(value => value.approvalId !== item.approvalId))
    } catch (cause) {
      if (run === lifecycle.current) { setError(hostFeatureError(cause)); void reloadApprovals() }
    }
    finally {
      if (mutation.current === run) mutation.current = null
      if (run === lifecycle.current) setBusy(false)
    }
  }
  if (!agent) return null
  let accessState: 'unavailable' | 'device-unavailable' | 'loading' | 'human-control' | 'approval' | 'control' | 'view' | 'cleanup' | 'idle'
  let statusTitle: string
  let statusDetail = ''
  if (!port || catalog?.limits.configured === false) {
    accessState = 'unavailable'; statusTitle = uiAttribute('这台电脑尚未启用助手操作。')
  } else if (!catalog) {
    accessState = 'loading'; statusTitle = uiAttribute('正在加载…')
  } else if (!device) {
    accessState = 'device-unavailable'; statusTitle = uiAttribute('设备不可用')
    statusDetail = uiAttribute('设备离线或桌面不可用，控制已停止。连接恢复后请重新授权。')
  } else if (humanControl) {
    accessState = 'human-control'; statusTitle = uiAttribute('由你控制')
    statusDetail = uiAttribute('助手输入已暂停；交还控制后才会恢复。')
  } else if (target) {
    accessState = 'approval'; statusTitle = uiAttribute('助手请求操作电脑')
    statusDetail = target.step || target.summary
  } else if (activeGrant) {
    accessState = activeGrant.scope === 'control' ? 'control' : 'view'
    statusTitle = activeGrant.scope === 'control' ? uiAttribute('查看与点击、输入') : uiAttribute('仅查看屏幕')
    statusDetail = uiAttribute("剩余约 {0} 秒", Math.max(0, Math.ceil((computerAgentGrantDeadline(activeGrant) - now) / 1000)))
  } else if (needsCleanup) {
    accessState = 'cleanup'; statusTitle = uiAttribute('已失效，可清理')
    statusDetail = uiAttribute('先撤销上方已过期的授权，再重新授权。')
  } else {
    accessState = 'idle'; statusTitle = uiAttribute('助手尚未获准访问这台电脑。')
    statusDetail = maxGrantSeconds !== null
      ? uiAttribute('单独授权后，助手才能使用电脑；每次最长 {0}，退出登录或撤销时结束。', computerAgentDurationText(maxGrantSeconds))
      : uiAttribute('单独授权后，助手才能使用电脑。请刷新读取当前连接公布的时长上限。')
  }
  const isolatedCloudDesktop = isBuiltinCloudDesktop(device?.deviceId, nodeId)
  const deviceOperationNote = isolatedCloudDesktop
    ? uiAttribute('这是隔离的云桌面（builtin:desktop）：本次授权只操作云桌面，不移动本机鼠标和键盘；本机电脑授权需另行单独授予，互不通用。')
    : nodeId == null
      ? uiAttribute('当前电脑不支持后台操作；助手操作会占用这台电脑的鼠标和键盘。本机授权与 builtin:desktop 云桌面授权分开，互不通用。')
      : uiAttribute('助手操作会占用所选设备的鼠标和键盘；不同设备与 builtin:desktop 云桌面的授权分开，互不通用。')
  const approvalTarget: ComputerAgentGrantTarget | null = review && device && review.agentId === agent.agentId
    && review.deviceId === device.deviceId && review.nodeId === (nodeId ?? null)
    ? {
      assistantName: agent.displayName, deviceLabel: computerAgentDeviceLabel(device, nodeId),
      deviceId: device?.deviceId ?? null, nodeId: nodeId ?? null, scope: review.scope, maxSeconds: review.ttlSeconds
    }
    : null
  const grantedNotice = notice === '已授权。下次发消息时，助手就能使用电脑工具。'
  // A grant-success notice is only true while a usable grant is actually standing; once it
  // expires or is gone, the status and rows say so instead of keeping the old success text.
  const visibleNotice = grantedNotice && !active ? '' : notice
  return <div className="ln-computer-agent-access" data-device-id={device?.deviceId ?? ''} data-node-id={nodeId ?? ''} data-access-state={accessState}>
    <header><Avatar agent={agent} size={25}/><strong>{uiAttribute('让 {0} 使用电脑', agent.displayName)}</strong><button type="button" className="ln-text-action" disabled={busy || !port} onClick={() => { void reload() }}>{uiAttribute('刷新')}</button></header>
    {maxGrantSeconds !== null && accessState !== 'idle' && accessState !== 'unavailable' && <p>{uiAttribute('单独授权后，助手才能使用电脑；每次最长 {0}，退出登录或撤销时结束。', computerAgentDurationText(maxGrantSeconds))}</p>}
    {error && <><FormMessage error>{uiAttribute(presentErrorMessage(error))}</FormMessage>{presentErrorMessage(error) !== error && <details><summary>{uiAttribute('诊断详情')}</summary><pre>{error}</pre></details>}</>}
    {visibleNotice && <FormMessage>{uiAttribute(visibleNotice)}</FormMessage>}
    {!port || catalog?.limits.configured === false ? <p className="ln-native-help">{uiAttribute('这台电脑尚未启用助手操作。')}</p> : <>
      <p className="ln-native-help" role="status" aria-live="polite" aria-label={`${computerAgentDeviceLabel(device, nodeId)} · ${statusTitle}`} data-state={accessState} data-device-id={device?.deviceId ?? ''} data-node-id={nodeId ?? ''}>
        <strong>{statusTitle}</strong> · {computerAgentDeviceLabel(device, nodeId)}{statusDetail && <> · <span aria-live={activeGrant ? 'off' : undefined}>{statusDetail}</span></>}
      </p>
      <p>{deviceOperationNote}</p>
      {owned.map(item => {
        const usable = computerAgentGrantUsable(item, now)
        const cleanupPending = (item as ComputerAgentGrantView).cleanupPending === true
        const rowState = usable ? 'active' : item.state === 'revoked' ? (cleanupPending ? 'cleanup' : 'revoked') : item.state === 'owner_session_closed' ? 'owner_session_closed' : 'expired'
        const stateText = usable ? uiAttribute("剩余约 {0} 秒", Math.max(0, Math.ceil((computerAgentGrantDeadline(item) - now) / 1000)))
          : item.state === 'revoked' ? (cleanupPending ? uiAttribute('清理未完成，请重试。') : uiAttribute('已撤销'))
            : item.state === 'owner_session_closed' ? uiAttribute('登录已失效，请重新连接。') : uiAttribute('已失效，可清理')
        return <div key={item.grantId} className="ln-computer-grant-row" data-state={rowState} data-scope={item.scope}>
          <span><strong>{item.scope === 'control' ? uiAttribute('查看与点击、输入') : uiAttribute('仅查看屏幕')}</strong><small>{stateText}</small></span>
          <button type="button" className="ln-action is-danger" data-action="revoke-grant" disabled={busy || rowState === 'revoked'} onClick={() => { void revoke(item) }}>{uiAttribute('撤销')}</button>
        </div>
      })}
      {allowModeChange && port.modeStatus && port.setMode && <ComputerAgentModeControls mode={mode} modeReady={modeReady} busy={busy} onChoose={next => { void chooseMode(next) }}/>}
      <ComputerAgentApprovalCards approvals={here} busy={busy} onDecide={(item, decision, scope) => { void decide(item, decision, scope) }}/>
      {!runtime && <p className="ln-native-help">{uiAttribute('先为助手选择 AI 引擎。')}</p>}
      {!!runtime && !runtimeSupported && <p className="ln-native-help">{uiAttribute('这个助手当前的 AI 引擎暂不支持电脑操作。')}</p>}
      {needsCleanup && <p className="ln-native-help">{uiAttribute('先撤销上方已过期的授权，再重新授权。')}</p>}
      {catalog && !ceilingReady && !active && <p className="ln-native-help">{uiAttribute('当前连接未公布最长授权时长，暂时无法发起授权。')}</p>}
      <div className="ln-computer-actions"><button type="button" className="ln-action" disabled={busy || !catalog?.limits.configured || !device || active || needsCleanup || !runtimeSupported || !ceilingReady} onClick={() => { void prepare('view') }}>{uiAttribute('授权查看')}</button><button type="button" className="ln-action" disabled={busy || !catalog?.limits.configured || !device || active || needsCleanup || !runtimeSupported || !ceilingReady} onClick={() => { void prepare('control') }}>{uiAttribute('授权电脑操作')}</button></div>
    </>}
    <SurfaceDialog open={approvalTarget !== null} title={review?.scope === 'control' ? uiAttribute('允许助手操作这台电脑？') : uiAttribute('允许助手查看这台电脑？')} theme={theme} onClose={() => { if (!busy) setReview(null) }} className="ln-room-dialog"><div className="ln-room-content">
      {approvalTarget && <section className="ln-review-card" data-confirm="grant" aria-label={uiAttribute('请确认这次授权')}>
        <h3>{uiAttribute('请确认这次授权')}</h3>
        <p data-confirm-field="assistant"><strong>{uiAttribute('助手')}</strong> · {approvalTarget.assistantName}</p>
        <p data-confirm-field="device"><strong>{uiAttribute('电脑')}</strong> · {approvalTarget.deviceLabel}{approvalTarget.nodeId && <> · {approvalTarget.nodeId}</>}{approvalTarget.deviceId && <> · <code>{approvalTarget.deviceId}</code></>}</p>
        <p data-confirm-field="scope"><strong>{uiAttribute('授权范围')}</strong> · {approvalTarget.scope === 'control' ? uiAttribute('查看与点击、输入') : uiAttribute('仅查看屏幕')}</p>
        <p data-confirm-field="duration"><strong>{uiAttribute('最长时长')}</strong> · {computerAgentDurationText(approvalTarget.maxSeconds)}</p>
      </section>}
      <p>{uiAttribute('{0} 将可以使用这台电脑的{1}工具。屏幕内容会随截图发送给这个助手使用的模型。', agent.displayName, review?.scope === 'control' ? uiAttribute('截图、点击、按键和文字输入') : uiAttribute('截图'))}</p>
      {isolatedCloudDesktop && <p className="ln-settings-copy">{uiAttribute('这是隔离的云桌面：本次授权不移动本机鼠标和键盘，也不代表获得本机电脑授权。')}</p>}
      {nodeId == null && device && !isolatedCloudDesktop && <p className="ln-settings-copy">{uiAttribute('这是本机屏幕：授权与 builtin:desktop 云桌面分开，操作会占用本机鼠标和键盘。')}</p>}
      {approvalTarget && <p className="ln-settings-copy">{uiAttribute('本次授权最长 {0}，可随时撤销。请先关闭不希望助手看到的内容，再发消息安排任务。', computerAgentDurationText(approvalTarget.maxSeconds))}</p>}
      <div className="ln-form-actions"><button type="button" className="ln-action" disabled={busy} onClick={() => setReview(null)}>{uiAttribute('取消')}</button><button type="button" className="ln-action is-primary" disabled={busy || !approvalTarget || approvalTarget.maxSeconds !== maxGrantSeconds || !runtimeSupported || !catalog?.limits.configured || active || needsCleanup} onClick={() => { void grant() }}>{busy ? uiAttribute('正在授权…') : uiAttribute('允许本次')}</button></div></div></SurfaceDialog>
  </div>
}

/** The issued scopes of one device, one badge each: seeing them side by side is the
 *  point, because no badge implies another. Anything that is not one of the three contract
 *  scopes is dropped — it is never drawn as "view". */
export function ComputerShareScopeBadges({ scopes, english }: { scopes: readonly ComputerShareScope[]; english: boolean }) {
  const copy = computerShareCopy(english)
  const known = (scope: ComputerShareScope): boolean => COMPUTER_SHARE_SCOPES.includes(scope)
  const issued = scopes.filter((scope, index) => known(scope) && scopes.indexOf(scope) === index)
  const text = (scope: ComputerShareScope): string => scope === 'computer.control' ? copy.control : scope === 'computer.agent_control' ? copy.agent : copy.view
  if (issued.length === 0) return null
  return <div className="ln-share-scopes" aria-label={copy.scopes}>
    {issued.map(scope => <span key={scope} className="ln-share-scope">{text(scope)}</span>)}
  </div>
}

/** One create round trip: the receipt must be a complete grant for the same device and
 *  tenant, still standing, carrying exactly the ticked scopes. The Host intersects — it
 *  never hands back more than was asked for — so a wider, narrower or shapeless receipt is
 *  refused rather than read as success. */
export async function createDeviceShare(
  sharing: ComputerSharingPort, nodeId: string, granteeTenantId: string, scopes: readonly ComputerShareScope[],
  unconfirmed: string
): Promise<ComputerShareGrant> {
  const grant = await sharing.create(nodeId, { granteeTenantId, scopes: scopes.slice() })
  if (!grant || typeof grant.grantId !== 'string' || !Array.isArray(grant.scopes) || grant.revokedAt !== null) throw new Error(unconfirmed)
  const sameScopes = grant.scopes.length === scopes.length && scopes.every(scope => grant.scopes.includes(scope))
  if (grant.nodeId !== nodeId || grant.granteeTenantId !== granteeTenantId || !sameScopes) throw new Error(unconfirmed)
  return grant
}

/** One revoke round trip: the receipt must name the same grant and carry an epoch-ms
 *  revocation. An absent or non-numeric time is not a revocation. */
export async function revokeDeviceShare(sharing: ComputerSharingPort, nodeId: string, grantId: string, unconfirmed: string): Promise<ComputerShareGrant> {
  const grant = await sharing.revoke(nodeId, grantId)
  if (!grant || grant.grantId !== grantId || typeof grant.revokedAt !== 'number' || !Number.isSafeInteger(grant.revokedAt) || grant.revokedAt <= 0) throw new Error(unconfirmed)
  return grant
}

/** Owner-side device sharing: which tenant window holds which of the three independent
 *  scopes, until when, and what the Host last recorded about it. New grants start with the
 *  smallest scope on offer; ticking control never ticks assistant tools, and the Host's own
 *  intersection stays the authority for every request the other tenant makes.
 *
 *  `directory` is the optional member search of the Web adapter: picking a member fills the
 *  tenant field with that row's `tenantId` and nothing else, so the ACL, the receipt checks
 *  and the manual tenant input all stay exactly what they were. Desktop publishes no
 *  directory, so there the plain tenant field is the only door. */
const MEMBER_PAGE = 8
/** Bounded on screen: a search can never grow an unbounded list. */
const MEMBER_MAX = 24

export function DeviceSharing({ sharing, nodeId, displayName, directory }: { sharing?: ComputerSharingPort; nodeId: string; displayName: string; directory?: MemberDirectoryPort }) {
  const english = useInterfaceLanguage() === 'en'
  const copy = computerShareCopy(english)
  const [listing, setListing] = useState<ComputerShareListing | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [grantee, setGrantee] = useState('')
  const [scopes, setScopes] = useState<ComputerShareScope[]>(['computer.view'])
  const [memberQuery, setMemberQuery] = useState('')
  const [members, setMembers] = useState<MemberDirectoryMember[]>([])
  const [memberNext, setMemberNext] = useState<number | null>(null)
  const [memberBusy, setMemberBusy] = useState(false)
  const [memberError, setMemberError] = useState('')
  const memberTicket = useRef(0)
  const generation = useRef(0)
  const reload = useCallback(async () => {
    if (!sharing) return
    const ticket = ++generation.current
    try {
      const next = await sharing.list(nodeId)
      if (ticket === generation.current) { setListing(next); setError('') }
    } catch (cause) {
      if (ticket === generation.current) setError(hostFeatureError(cause))
    }
  }, [sharing, nodeId])
  useEffect(() => {
    setListing(null); setNotice('')
    void reload()
    return () => { generation.current++ }
  }, [reload])
  // One search round trip per settled keyword. The ticket is what makes a late answer (from a
  // keyword the user already replaced) harmless, and changing the keyword discards the page.
  useEffect(() => {
    if (!directory) return
    const term = memberQuery.trim().slice(0, 64)
    const ticket = ++memberTicket.current
    if (!term) { setMembers([]); setMemberNext(null); setMemberError(''); setMemberBusy(false); return }
    setMemberBusy(true); setMemberError('')
    const timer = setTimeout(() => {
      directory({ q: term, limit: MEMBER_PAGE }).then(page => {
        if (ticket !== memberTicket.current) return
        setMembers(page.items.slice(0, MEMBER_MAX)); setMemberNext(page.nextOffset); setMemberBusy(false)
      }, cause => {
        if (ticket !== memberTicket.current) return
        setMembers([]); setMemberNext(null); setMemberBusy(false); setMemberError(hostFeatureError(cause))
      })
    }, 250)
    return () => { clearTimeout(timer); memberTicket.current++ }
  }, [directory, memberQuery])
  if (!sharing) return null
  // One narrowed binding for the closures below, so no callback has to re-check the port.
  const port = sharing
  const now = Date.now()
  const toggle = (scope: ComputerShareScope, checked: boolean): void => {
    setScopes(current => checked ? current.includes(scope) ? current : [...current, scope] : current.filter(value => value !== scope))
  }
  const create = async () => {
    const tenant = grantee.trim()
    if (busy || !tenant || scopes.length === 0) return
    setBusy(true); setError(''); setNotice('')
    try {
      // Exactly the ticked scopes, in contract order; nothing is added on the caller's behalf.
      await createDeviceShare(port, nodeId, tenant, scopes, copy.unconfirmed)
      setGrantee('')
      setNotice(copy.grantCreated)
      await reload()
    } catch (cause) {
      setError(cause instanceof Error && cause.message === copy.unconfirmed ? copy.unconfirmed : hostFeatureError(cause))
      // Reads reconcile an unknown outcome; the write itself is never replayed here.
      try { setListing(await port.list(nodeId)) } catch { /* The first failure stays on screen. */ }
    } finally { setBusy(false) }
  }
  const revoke = async (item: ComputerShareGrant) => {
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try {
      await revokeDeviceShare(port, nodeId, item.grantId, copy.unconfirmed)
      setNotice(copy.grantRevoked)
      await reload()
    } catch (cause) {
      setError(cause instanceof Error && cause.message === copy.unconfirmed ? copy.unconfirmed : hostFeatureError(cause))
    } finally { setBusy(false) }
  }
  // A member row only ever hands over its own `tenantId`: the username is a label, never a
  // tenant value, and an empty id selects nothing.
  const chooseMember = (row: MemberDirectoryMember): void => {
    if (busy || !row.tenantId) return
    setGrantee(row.tenantId)
  }
  const moreMembers = async (): Promise<void> => {
    const term = memberQuery.trim().slice(0, 64)
    if (!directory || memberNext === null || memberBusy || !term) return
    const ticket = ++memberTicket.current
    setMemberBusy(true); setMemberError('')
    try {
      const page = await directory({ q: term, limit: MEMBER_PAGE, offset: memberNext })
      if (ticket !== memberTicket.current) return
      setMembers(current => [...current, ...page.items].slice(0, MEMBER_MAX))
      setMemberNext(page.nextOffset)
    } catch (cause) {
      if (ticket === memberTicket.current) setMemberError(hostFeatureError(cause))
    } finally {
      if (ticket === memberTicket.current) setMemberBusy(false)
    }
  }
  const shares = listing?.shares ?? []
  const audit = listing?.audit ?? []
  return <section className="ln-device-sharing" aria-label={`${copy.deviceSharing} · ${displayName}`}>
    <header><span><strong>{copy.deviceSharing}</strong><small>{displayName}</small></span><button type="button" className="ln-text-action" disabled={busy} onClick={() => { void reload() }}>{copy.refresh}</button></header>
    <p className="ln-native-help">{copy.independent}</p>
    {error && <><FormMessage error>{uiAttribute(presentErrorMessage(error))}</FormMessage>{presentErrorMessage(error) !== error && <details><summary>{uiAttribute('诊断详情')}</summary><pre>{error}</pre></details>}</>}
    {notice && <FormMessage>{notice}</FormMessage>}
    {shares.length === 0 ? <p className="ln-native-help">{copy.noGrants}</p> : <div className="ln-share-rows">{shares.map(item => {
      const expired = item.expiresAt !== null && item.expiresAt <= now
      const state = item.revokedAt !== null ? copy.revoked : expired ? copy.expired : copy.active
      return <div key={item.grantId} className="ln-device-share-row">
        <span><strong>{item.granteeTenantId}</strong><small>{copy.tenant} · {item.expiresAt === null ? copy.noExpiry : new Date(item.expiresAt).toLocaleString()}</small></span>
        <ComputerShareScopeBadges scopes={item.scopes} english={english}/>
        <small className={`ln-device-share-status${item.revokedAt === null && !expired ? ' is-active' : ''}`}>{state}</small>
        {item.revokedAt === null && <button type="button" className="ln-action is-danger" disabled={busy} onClick={() => { void revoke(item) }}>{copy.revoke}</button>}
      </div>
    })}</div>}
    <div className="ln-share-new">
      {directory && <div className="ln-share-members" role="group" aria-label={uiAttribute('搜索队员')}>
        <label className="ln-field"><span>{uiAttribute('搜索队员')}</span><input value={memberQuery} onChange={event => setMemberQuery(event.target.value)} maxLength={64} autoComplete="off" placeholder={uiAttribute('搜索队员…')} disabled={busy}/></label>
        {memberBusy && <p className="ln-native-help">{uiAttribute('搜索中…')}</p>}
        {memberError && <FormMessage error>{uiAttribute(presentErrorMessage(memberError))}</FormMessage>}
        {!memberBusy && !memberError && memberQuery.trim() !== '' && members.length === 0 && <p className="ln-native-help">{uiAttribute('没有匹配的队员。')}</p>}
        {members.length > 0 && <div className="ln-share-member-list">{members.map(row => {
          const selected = row.tenantId === grantee.trim()
          return <button key={row.userId} type="button" className="ln-share-member" aria-pressed={selected} disabled={busy} onClick={() => chooseMember(row)}><Icon name="user" size={20}/><span><strong>{row.displayName}</strong>{row.username && row.username !== row.displayName && <small>{row.username}</small>}</span>{selected && <Icon name="check" size={16}/>}</button>
        })}</div>}
        {memberNext !== null && members.length > 0 && members.length < MEMBER_MAX && <button type="button" className="ln-text-action" disabled={busy || memberBusy} onClick={() => { void moreMembers() }}>{uiAttribute('加载更多')}</button>}
      </div>}
      <label className="ln-field"><span>{copy.tenantId}</span><input value={grantee} onChange={event => setGrantee(event.target.value)} maxLength={128} autoComplete="off" placeholder={copy.tenantId} disabled={busy}/></label>
      <fieldset className="ln-share-choices" aria-label={copy.selectedScopes}>
        {([['computer.view', copy.view], ['computer.control', copy.control], ['computer.agent_control', copy.agent]] as ReadonlyArray<readonly [ComputerShareScope, string]>).map(([scope, label]) => <label key={scope}><input type="checkbox" checked={scopes.includes(scope)} disabled={busy} onChange={event => toggle(scope, event.target.checked)}/><span>{label}</span></label>)}
      </fieldset>
      <button type="button" className="ln-action is-primary" disabled={busy || !grantee.trim() || scopes.length === 0} onClick={() => { void create() }}>{copy.newGrant}</button>
    </div>
    <details className="ln-share-audit"><summary>{copy.recentAudit}</summary>
      <ul>{audit.slice(0, 5).map(row => <li key={`${row.grantId}:${row.revision}:${row.timestamp}`}><strong>{row.action}</strong><small>{row.result} · {new Date(row.timestamp).toLocaleString()} · {row.actorTenantId}</small></li>)}</ul>
    </details>
  </section>
}
