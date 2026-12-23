/* 登录设备（LOOM 设置页自有实现）。
 *
 * 这个文件只做一件事：把 Host 的登录设备登记投影成设置行，并把撤销写成一次显式的 Host 写入。
 * 分层是刻意的，四层之间只通过下面这些具名函数/组件相接，任一层都能单独读、单独验：
 *
 *   1. 事实（readDevice / devicesFromPage）：只接受 Host 原样给的字段——64 位 hex 的 deviceId、
 *      可选 label、毫秒时间戳、可选 online。缺的、异常的都不补：时间读不出就是 0（本仓既有的
 *      “时间未知”约定，0 不等于 1970 年登录），没有 Host 签发 id 的行整行丢弃。
 *   2. 展示（deviceStateLabel / deviceIdTail / deviceLabelNeedsTail / deviceLabelParts /
 *      deviceDisplayLabel / formatDeviceTime）：状态只从 revokedAt、online、sessionCount 三个
 *      Host 事实推出；label 只是标签，空标签、Host 默认标签或重名标签用 deviceId 末四位区分，
 *      不按序号、登录时间或 IP 猜设备。“本机”只在端口真的回传了这个 deviceId 时出现。
 *   3. 读写状态机（PairedDevicesSection）：一个 list 状态 + 一个写入互斥。第一次读不到只报错误
 *      并给重试，不画成空列表；之后的刷新失败保留上一批真值并单独说明；撤销成功后先按回执把
 *      这一行标成已撤销，再重新读 Host 自己的结果。卸载、StrictMode 重挂、迟到的响应都不写回。
 *   4. 确认（LoginDeviceList + SurfaceDialog）：单台与批量撤销都先确认，再逐台调用 revoke。
 *
 * 边界：不新增 RPC、字段、存储、迁移或权限模型，不猜硬件与版本；端口缺失时整块不渲染。
 * Host 侧的 Owner/Member 可见性与撤销准入由凭据登记表判定（成员只看到并能撤销自己的设备，
 * 越权与不存在返回同一个 NotFound），这里只如实显示失败并允许重试，不自行假设调用者权限。
 */
import './settings-primitives.css'
import './plan-a-devices.css'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { BusinessEnvironment } from '../business-environment'
import { uiAttribute } from '../interface-language'
import { FormMessage, SurfaceDialog } from './Controls'
import { Icon } from './icons'
import { hostFeatureError } from './host-services'

/** 一台 Host 登记的登录设备，字段与 Web 边界的 `PairedDeviceRecord` 一致：`deviceId` 是唯一的
 * 持久身份，`label` 只是展示辅助，`online` / `sessionCount` 只在 Host 真的给了才存在。 */
export interface PairedDeviceView {
  deviceId: string
  label: string
  cloudUserId: string
  pairedAt: number
  lastUsedAt: number
  revokedAt: number | null
  online?: boolean
  sessionCount?: number
}

export interface PairedDevicesList { devices: PairedDeviceView[] }
export interface PairedDeviceRevocation { deviceId: string; revokedAt: number }

/** `BusinessEnvironment` 可选携带的端口。Desktop 不注入，所以这块整块不出现；
 * `currentDeviceId` 保持可选：旧端口（或 Desktop 的桩）本来就不认识“本页是哪台设备”。 */
export interface PairedDevicesPort {
  list(): Promise<PairedDevicesList | readonly PairedDeviceView[] | null | undefined>
  revoke(deviceId: string): Promise<PairedDeviceRevocation>
  currentDeviceId?(): string | null
}

/** 只有 Host 签发的 id 才是身份：64 位小写 hex，和 Web 边界在调用 revoke 前校验的形状一致。 */
const DEVICE_ID = /^[a-f0-9]{64}$/
const MAX_LABEL = 60
/** `Web 设备` 是 Rust 侧的 `DEFAULT_DEVICE_LABEL`；`未命名设备` 是本文件给空标签留的占位。
 * 两者都不指向任何一台具体设备，所以都补 id 短尾。它们是行上的“值”，不是界面文案：必须保持
 * 字面稳定才能做默认标签判定，因此不经过语言目录。 */
const DEFAULT_DEVICE_LABELS: ReadonlySet<string> = new Set(['Web 设备', '未命名设备'])
const UNNAMED_LABEL = '未命名设备'
/** 列表只是登录登记，不是实时在线状态；10 秒一次足够发现“在别的设备上登录/被撤销”。 */
const DEVICE_POLL_MS = 10_000

function validRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Host 的时间是毫秒。零、负数、解析不出的字符串一律回到 0（= 时间未知），不编一个时间。 */
function readTime(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
  }
  return 0
}

/** 一行只保留能证明的事实：没有 Host 签发 id 的行返回 null（既不能区分也不能撤销）。 */
function readDevice(value: unknown): PairedDeviceView | null {
  if (!validRecord(value)) return null
  const deviceId = typeof value.deviceId === 'string' ? value.deviceId : typeof value.id === 'string' ? value.id : ''
  if (!DEVICE_ID.test(deviceId)) return null
  const label = typeof value.label === 'string' ? value.label.trim().slice(0, MAX_LABEL) : ''
  const revokedAt = value.revokedAt === null || value.revokedAt === undefined ? null : readTime(value.revokedAt)
  return {
    deviceId,
    label: label || UNNAMED_LABEL,
    cloudUserId: typeof value.cloudUserId === 'string' ? value.cloudUserId : '',
    pairedAt: readTime(value.pairedAt),
    lastUsedAt: readTime(value.lastUsedAt),
    revokedAt,
    // online 只在 Host 真的给了布尔值时才存在；否则保持缺失，由展示层决定能不能说“在线”。
    ...(typeof value.online === 'boolean' ? { online: value.online } : {}),
    ...(typeof value.sessionCount === 'number' && Number.isSafeInteger(value.sessionCount) && value.sessionCount >= 0 ? { sessionCount: value.sessionCount } : {})
  }
}

function asPort(value: unknown): PairedDevicesPort | null {
  if (!validRecord(value)) return null
  return typeof value.list === 'function' && typeof value.revoke === 'function' ? value as unknown as PairedDevicesPort : null
}

/** 读可选的 `BusinessEnvironment.devices` 端口。Desktop 什么都不注入，于是这块不渲染，
 * 而不是画一个空账户。端口就是已登录的边界，本组件自己不发路由、不读凭据。 */
export function pairedDevicesPort(environment: BusinessEnvironment): PairedDevicesPort | null {
  return asPort((environment as BusinessEnvironment & { devices?: unknown }).devices)
}

/** `null` = 端口根本没给出可读列表：那是“这次读不到”，不是“没有设备”，交给调用方保留旧值并报错。 */
function devicesFromPage(page: PairedDevicesList | readonly PairedDeviceView[] | null | undefined): PairedDeviceView[] | null {
  const value: unknown = page
  const rows: readonly unknown[] | null = Array.isArray(value)
    ? value
    : validRecord(value) && Array.isArray(value.devices) ? value.devices : null
  if (!rows) return null
  return rows.map(readDevice).filter((row): row is PairedDeviceView => row !== null)
}

/** Host 时间戳是毫秒；零或缺失不是“1970 年登录”。 */
export function formatDeviceTime(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) return uiAttribute('时间未知')
  return new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

/** 状态只从 Host 的三个事实推出，顺序固定：已撤销 > 在线 > 已配对。
 * `online === false` 是 Host 的明确结论，不会被 `sessionCount` 翻成在线；Host 没给 `online`
 * （旧端口）时才看活动会话数；两者都没有就只说“已配对”，不猜在不在线。 */
export function deviceStateLabel(device: Pick<PairedDeviceView, 'revokedAt' | 'online' | 'sessionCount'>): string {
  if (device.revokedAt !== null) return uiAttribute('已撤销')
  if (device.online === true) return uiAttribute('在线')
  if (device.online === undefined && (device.sessionCount ?? 0) > 0) return uiAttribute('在线')
  return uiAttribute('已配对')
}

/** 设备 id 的末四位，写成 `····a1b2`。id 是这一行唯一的持久身份，所以两行标签相同或都是默认
 * 标签时，只靠这串短尾区分：不哈希、不改 label 本身，也不拿它当物理设备指纹。 */
export function deviceIdTail(deviceId: string): string {
  return `····${deviceId.trim().toLowerCase().slice(-4)}`
}

/** 只有标签本身分辨不了这一行时才补短尾：空标签、Host 的默认标签，或同一批里重名。
 * 重名按 deviceId 比较，同一行与自己做对照不算重复。 */
export function deviceLabelNeedsTail(
  device: Pick<PairedDeviceView, 'deviceId' | 'label'>,
  peers: readonly Pick<PairedDeviceView, 'deviceId' | 'label'>[] = []
): boolean {
  const label = device.label.trim()
  if (!label || DEFAULT_DEVICE_LABELS.has(label)) return true
  return peers.some(peer => peer.deviceId !== device.deviceId && peer.label.trim() === label)
}

/** 一行名字的两半：原样保留的 label，和“光看 label 分不开”时才出现的 id 短尾。
 * 行内展示、确认框标题和撤销按钮的无障碍名都读这一份结果，不会各说各的。 */
export function deviceLabelParts(
  device: Pick<PairedDeviceView, 'deviceId' | 'label'>,
  peers: readonly Pick<PairedDeviceView, 'deviceId' | 'label'>[] = []
): { label: string; tail: string | null } {
  return { label: device.label, tail: deviceLabelNeedsTail(device, peers) ? deviceIdTail(device.deviceId) : null }
}

/** 一行写不开两段的地方（确认框标题、无障碍名）用的单行名。 */
export function deviceDisplayLabel(
  device: Pick<PairedDeviceView, 'deviceId' | 'label'>,
  peers: readonly Pick<PairedDeviceView, 'deviceId' | 'label'>[] = []
): string {
  const { label, tail } = deviceLabelParts(device, peers)
  return tail ? `${label} ${tail}` : label
}

/** 这个页面自己登录的是哪台设备，只认端口给出的 Host deviceId：方法缺失、抛错、或返回值不是
 * Host 签发的 id 时一律 null，整张表都不标“本机”。标签、UA、IP 都不能顶替这个事实。 */
export function portCurrentDeviceId(port: PairedDevicesPort | null): string | null {
  try {
    const value = port?.currentDeviceId?.()
    return typeof value === 'string' && DEVICE_ID.test(value) ? value : null
  } catch {
    // 读不到就是不知道；不因此断言“不是本机”以外的任何结论。
    return null
  }
}

/** 只有同一份 Host id 且这台设备还没被撤销，才允许标“本机”：已撤销的登录不再是本页的会话。 */
export function deviceIsCurrent(
  device: Pick<PairedDeviceView, 'deviceId' | 'revokedAt'>,
  hostDeviceId: string | null
): boolean {
  return hostDeviceId !== null && device.deviceId === hostDeviceId && device.revokedAt === null
}

/** 一次读取的结果：成功给整份行，失败给一条已经翻成人话的错误。 */
type PairedDeviceRead = { ok: true; devices: PairedDeviceView[] } | { ok: false; message: string }
/** `devices === null` = 还没有任何 Host 答复落地。两个错误位分开是刻意的：第一次读不到时没有
 * 可保留的值（readError），之后的刷新失败必须保住上一批真值（refreshError）。 */
type PairedDeviceListState = { devices: PairedDeviceView[] | null; readError: string; refreshError: string }

const NO_DEVICES_READ: PairedDeviceListState = { devices: null, readError: '', refreshError: '' }

function applyDeviceRead(current: PairedDeviceListState, result: PairedDeviceRead): PairedDeviceListState {
  if (result.ok) return { devices: result.devices, readError: '', refreshError: '' }
  if (current.devices) return { devices: current.devices, readError: '', refreshError: result.message }
  return { devices: null, readError: result.message, refreshError: '' }
}

/** Host 撤销回执里的时间；回执没给可用值时沿用本仓的“时间未知”（0），不拿本机时钟冒充。 */
function hostRevokedAt(result: unknown): number {
  return readTime(validRecord(result) ? result.revokedAt : undefined)
}

/** 撤销成功后先按回执标这一行：状态由 revokedAt 决定，`online`/`sessionCount` 留给下一次
 * Host 列表覆盖，本文件不替 Host 推断会话数。 */
function applyRevocation(current: PairedDeviceListState, deviceId: string, revokedAt: number): PairedDeviceListState {
  if (!current.devices) return current
  return {
    ...current,
    devices: current.devices.map(row => row.deviceId === deviceId ? { ...row, revokedAt } : row)
  }
}

type LoginDevice = Pick<PairedDeviceView, 'deviceId' | 'label' | 'revokedAt'>

/** Never guess the local session. Recheck it before each write; keep failed IDs for retry. */
export async function revokeOtherDevices(targets: readonly LoginDevice[], currentId: () => string | null,
  revoke: (deviceId: string) => Promise<void>): Promise<string[]> {
  const failed: string[] = []
  for (const { deviceId, revokedAt } of targets) {
    const local = currentId()
    if (!local || deviceId === local || revokedAt !== null) { failed.push(deviceId); continue }
    try { await revoke(deviceId) } catch { failed.push(deviceId) }
  }
  return failed
}

/** Shared fold, selection and confirmation. Each port retains its own write lock and refresh path. */
export function LoginDeviceList<T extends LoginDevice>({ rows, currentId, busy: locked, theme, defaultOpen = false, onBatch, renderRow }: {
  rows: readonly T[]
  currentId: string | null
  busy: boolean
  theme?: 'day' | 'night'
  defaultOpen?: boolean
  onBatch?(targets: T[]): Promise<string[] | undefined>
  renderRow(device: T, current: boolean, checkbox: ReactNode): ReactNode
}) {
  const id = useId()
  const [expanded, setExpanded] = useState<boolean | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [pending, setPending] = useState<string[]>([])
  const [batching, setBatching] = useState(false)
  const busy = locked || batching
  const [report, setReport] = useState<{ count: number; failed: string[] } | null>(null)
  const open = expanded ?? defaultOpen
  const local = rows.find(row => deviceIsCurrent(row, currentId))
  const others = rows.filter(row => !deviceIsCurrent(row, currentId))
  const eligible = currentId && onBatch ? others.filter(row => row.revokedAt === null) : []
  const chosen = eligible.filter(row => selected.includes(row.deviceId))
  const all = chosen.length === eligible.length
  // Polling may remove targets while the dialog is open. Never add newly arrived devices.
  const targets = eligible.filter(row => pending.includes(row.deviceId))
  const submit = async () => {
    if (!onBatch || !targets.length || busy) return
    setPending([])
    setReport(null)
    setBatching(true)
    const failed = await onBatch(targets).finally(() => setBatching(false))
    if (!failed) return
    setSelected(failed)
    setReport({ count: targets.length - failed.length,
      failed: targets.filter(row => failed.includes(row.deviceId)).map(row => deviceDisplayLabel(row, rows)) })
  }
  return <>
    {local && renderRow(local, true, null)}
    {batching && <p className="ln-login-result" role="status">{uiAttribute('撤销中…')}</p>}
    {report && <p className="ln-login-result" role="status">
      {uiAttribute('已撤销 {0} 台设备的登录', report.count)}
      {report.failed.length > 0 && <strong> {uiAttribute('未能撤销：{0}', report.failed.join(' / '))}</strong>}
    </p>}
    {others.length > 0 && <>
      <button type="button" className="ln-login-fold" aria-expanded={open} aria-controls={id} onClick={() => setExpanded(!open)}>
        {currentId ? uiAttribute('其他登录设备（{0} 台）', others.length) : uiAttribute('登录设备（{0} 台）', others.length)}
      </button>
      <div id={id} className="ln-collapse" data-open={open} inert={!open}>
        <div>
          {!currentId && onBatch && <p className="ln-native-help">{uiAttribute('无法识别本机，请逐台撤销登录')}</p>}
          {eligible.length > 0 && <div className="ln-login-tools" data-selected={chosen.length > 0}>
            <button type="button" className="ln-action" disabled={busy}
              onClick={() => setSelected(all ? [] : eligible.map(row => row.deviceId))}>{all ? uiAttribute('取消全选') : uiAttribute('全选')}</button>
            <button type="button" className="ln-action ln-login-revoke" disabled={busy || !chosen.length}
              onClick={() => setPending(chosen.map(row => row.deviceId))}>{uiAttribute('撤销已选（{0}）', chosen.length)}</button>
            <button type="button" className="ln-text-action" disabled={busy}
              onClick={() => setPending(eligible.map(row => row.deviceId))}>{uiAttribute('退出其他全部设备')}</button>
          </div>}
          {others.map(row => renderRow(row, false, eligible.includes(row) ? <label className="ln-login-check">
            <input type="checkbox" aria-label={uiAttribute('选择设备：{0}', deviceDisplayLabel(row, rows))}
              disabled={busy} checked={selected.includes(row.deviceId)}
              onChange={event => {
                const checked = event.currentTarget.checked
                setSelected(ids => checked ? [...ids, row.deviceId] : ids.filter(value => value !== row.deviceId))
              }}/>
          </label> : null))}
        </div>
      </div>
    </>}
    <SurfaceDialog open={targets.length > 0} theme={theme} className="ln-room-dialog ln-login-dialog" onClose={() => setPending([])}
      title={uiAttribute('撤销这 {0} 台设备的登录？', targets.length)} description={uiAttribute('这些设备需要重新登录，本机会保持登录')}>
      <div className="ln-room-content">
        <p className="ln-login-targets">{targets.map(row => deviceDisplayLabel(row, rows)).join(' / ')}</p>
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" onClick={() => setPending([])}>{uiAttribute('取消')}</button>
          <button type="button" className="ln-action is-danger" disabled={busy} onClick={() => { void submit() }}>{uiAttribute('撤销登录')}</button>
        </footer>
      </div>
    </SurfaceDialog>
  </>
}

/** 一行是纯的：手机版式与“已撤销”呈现都能在没有 Host 的情况下读出来。
 * `data-device-state` 是既有脚本钩子；`data-device-current` 只在 Host 说这台设备就是本页时出现。 */
export function PairedDeviceRow({ device, busy, locked = false, current = false, peers = [], checkbox, onRevoke }: {
  checkbox?: ReactNode
  locked?: boolean
  device: PairedDeviceView
  busy: boolean
  /** 只有 `port.currentDeviceId()` 回的正是这一行的 id 时才为 true。 */
  current?: boolean
  /** 同一批其他行：默认/重名标签靠它们判断要不要补 id 短尾。 */
  peers?: readonly PairedDeviceView[]
  onRevoke(device: PairedDeviceView): void
}) {
  const { label, tail } = deviceLabelParts(device, peers)
  const name = tail ? `${label} ${tail}` : label
  const revoked = device.revokedAt !== null
  const state = deviceStateLabel(device)
  return <article className="ln-settings-row ln-paired-device" data-device-id={device.deviceId} data-device-state={revoked ? 'revoked' : 'active'} data-device-current={current ? 'true' : undefined}>
    <div className="ln-paired-device-copy">
      <div className="ln-paired-device-name">
        <strong>{label}{tail && <span className="ln-paired-device-tail">{tail}</span>}</strong>
        {current && <span className="ln-paired-device-current">{uiAttribute('本机')}</span>}
      </div>
      <p>{state} · {uiAttribute('最近使用')} {formatDeviceTime(device.lastUsedAt)}</p>
      <small>{uiAttribute('配对时间')} {formatDeviceTime(device.pairedAt)}</small>
    </div>
    <div className="ln-settings-row-control">{checkbox}
    {/* 已撤销是真的不能再撤销（原生 disabled）；正在撤销只是这一次请求还在飞，用 aria-disabled
        保住焦点和 Tab 顺序，点击由组件外的互斥位丢弃。 */}
    <button type="button" className="ln-action" disabled={revoked} aria-disabled={busy || locked || undefined} aria-label={uiAttribute('撤销 {0} 的登录', name)}
      onClick={() => { if (revoked || busy || locked) return; onRevoke(device) }}>{revoked ? uiAttribute('已撤销') : busy ? uiAttribute('撤销中…') : uiAttribute('撤销登录')}</button>
    </div>
  </article>
}

/** 登录设备：Host 的 Web 边界登记的浏览器与手机登录。故意和执行节点分开——
 * 一台设备可以只有登录会话，完全不执行任何助手工作。 */
export function PairedDevicesSection({ environment, theme }: { environment: BusinessEnvironment; theme: 'day' | 'night' }) {
  const port = useMemo(() => pairedDevicesPort(environment), [environment])
  const [list, setList] = useState<PairedDeviceListState>(NO_DEVICES_READ)
  const [confirm, setConfirm] = useState<PairedDeviceView | null>(null)
  const [revoking, setRevoking] = useState<string | null>(null)
  const [revokeError, setRevokeError] = useState('')
  const alive = useRef(true)
  // 撤销是真实写入：一个互斥位保证一次只有一个 Host 写入，写的时候也不再发新的 list。
  const writing = useRef(false)
  // 只有最新一次读取能落回 state；撤销成功推进 epoch，把撤销前发出的响应整条作废。
  const ticket = useRef(0)
  const epoch = useRef(0)

  const read = useCallback(async () => {
    if (!port || writing.current) return
    const mine = ++ticket.current
    const at = epoch.current
    const settle = (result: PairedDeviceRead): void => {
      // 卸载后、或这条响应已被更新的读取/撤销超过时，整条丢弃。
      if (!alive.current || mine !== ticket.current || at !== epoch.current) return
      setList(current => applyDeviceRead(current, result))
    }
    try {
      const devices = devicesFromPage(await port.list())
      // 端口答不出列表：这是读失败，不是“没有登录设备”。
      if (devices) settle({ ok: true, devices })
      else settle({ ok: false, message: hostFeatureError(undefined) })
    } catch (cause) {
      settle({ ok: false, message: hostFeatureError(cause) })
    }
  }, [port])

  // StrictMode 的 setup-cleanup-setup 是安全的：每次 setup 先把 alive 置回 true，cleanup 只关
  // 自己那轮的定时器与监听；上一轮的迟到响应被 ticket/alive 两道判断挡在外面。
  useEffect(() => {
    if (!port) return
    alive.current = true
    void read()
    const timer = setInterval(() => { if (typeof document === 'undefined' || !document.hidden) void read() }, DEVICE_POLL_MS)
    const wake = (): void => { if (typeof document === 'undefined' || !document.hidden) void read() }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', wake)
    return () => {
      alive.current = false
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', wake)
    }
  }, [port, read])

  const choose = useCallback((device: PairedDeviceView) => {
    // 写入在飞时不再开第二个确认：这次撤销还没有结论。
    if (writing.current) return
    setRevokeError('')
    setConfirm(device)
  }, [])

  const revoke = useCallback(async () => {
    const device = confirm
    if (!port || !device || writing.current) return
    writing.current = true
    setRevoking(device.deviceId)
    setRevokeError('')
    try {
      const result = await port.revoke(device.deviceId)
      if (!alive.current) return
      if (result.deviceId !== device.deviceId) throw new Error('device_id_mismatch')
      // Host 已经受理：先按回执把这一行标出来，再让下一次 list 用 Host 自己的结果覆盖它。
      epoch.current++
      setList(current => applyRevocation(current, device.deviceId, hostRevokedAt(result)))
      setConfirm(null)
    } catch (cause) {
      // 失败留在确认框里：已确认的对象还在，用户看到的不是“成功”，列表也保持上一批真值。
      if (alive.current) setRevokeError(hostFeatureError(cause))
      return
    } finally {
      writing.current = false
      if (alive.current) setRevoking(null)
    }
    // 只有真的撤销成功才重读；失败保持原样，等用户自己决定重试还是取消。
    void read()
  }, [confirm, port, read])

  if (!port) return null
  const hostDeviceId = portCurrentDeviceId(port)
  const rows = list.devices ?? []
  const busy = revoking !== null
  const revokeBatch = async (targets: PairedDeviceView[]) => {
    if (writing.current) return
    writing.current = true
    epoch.current++
    try {
      return await revokeOtherDevices(targets, () => alive.current ? portCurrentDeviceId(port) : null, async id => {
        setRevoking(id)
        const result = await port.revoke(id)
        if (result.deviceId !== id) throw new Error('device_id_mismatch')
        if (alive.current) setList(current => applyRevocation(current, id, hostRevokedAt(result)))
      })
    } finally {
      writing.current = false
      if (alive.current) { setRevoking(null); void read() }
    }
  }
  // 确认框跟最新的 Host 行走（标签、时间可能刚被刷新），找不到就退回开框时的快照。
  const target = confirm ? (rows.find(row => row.deviceId === confirm.deviceId) ?? confirm) : null
  return <section className="ln-settings-rows ln-paired-devices" aria-label={uiAttribute('登录设备')}>
    <div className="ln-settings-inset"><h3 className="ln-settings-section-title">{uiAttribute('登录设备')}</h3><small>{uiAttribute('发现陌生设备？撤销登录就能让它退出')}</small></div>
    {list.refreshError && <FormMessage error>{uiAttribute('刷新失败，仍显示上次的设备列表')} · {list.refreshError}</FormMessage>}
    {list.devices === null
      ? list.readError
        ? <div className="ln-native-empty" role="alert">
          <Icon name="globe" size={28}/>
          <strong>{uiAttribute('无法加载登录设备')}</strong>
          <p>{list.readError}</p>
          <button type="button" className="ln-action" aria-disabled={busy || undefined} onClick={() => { if (!busy) void read() }}>{uiAttribute('重试')}</button>
        </div>
        : <p className="ln-native-help" aria-busy="true">{uiAttribute('正在加载登录设备…')}</p>
      : rows.length === 0
        ? <div className="ln-native-empty"><Icon name="globe" size={28}/><strong>{uiAttribute('暂无登录记录')}</strong><p>{uiAttribute('用手机扫码配对或在浏览器登录后，就能在这里查看设备')}</p></div>
        : <LoginDeviceList rows={rows} currentId={hostDeviceId} busy={busy} theme={theme} defaultOpen={rows.length <= 2}
          onBatch={revokeBatch} renderRow={(device, current, checkbox) =>
            <PairedDeviceRow key={device.deviceId} device={device} peers={rows} current={current} checkbox={checkbox}
              busy={revoking === device.deviceId} locked={busy} onRevoke={choose}/>}/>}
    {revokeError && target === null && <FormMessage error>{revokeError}</FormMessage>}
    <p className="ln-native-help">{uiAttribute('清除浏览器数据后再登录，会多一条设备记录。原来的记录仍会保留。')}</p>
    <SurfaceDialog open={target !== null} title={uiAttribute('撤销这台设备的登录？')} description={uiAttribute('这台设备会立即退出，无法撤回。要继续使用，请重新登录或扫描桌面端的配对码。')} theme={theme} className="ln-room-dialog ln-login-dialog" onClose={() => { if (!writing.current) setConfirm(null) }}>
      <div className="ln-room-content">{target && <>
        <div className="ln-review-card">
          <h3>{deviceDisplayLabel(target, rows)}</h3>
          <p>{uiAttribute('最近使用')} {formatDeviceTime(target.lastUsedAt)}</p>
          <small>{uiAttribute('配对时间')} {formatDeviceTime(target.pairedAt)}</small>
          {deviceIsCurrent(target, hostDeviceId) && <small>{uiAttribute('本机')}</small>}
        </div>
        {target.revokedAt !== null && <FormMessage>{uiAttribute('已撤销')}</FormMessage>}
        {revokeError && <FormMessage error>{revokeError}</FormMessage>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" aria-disabled={busy || undefined} onClick={() => { if (!busy) setConfirm(null) }}>{uiAttribute('取消')}</button>
          <button type="button" className="ln-action is-danger" disabled={target.revokedAt !== null} aria-disabled={busy || undefined} onClick={() => { void revoke() }}>{busy ? uiAttribute('撤销中…') : uiAttribute('撤销登录')}</button>
        </footer>
      </>}</div>
    </SurfaceDialog>
  </section>
}
