/* 语义移植自 mikka-current@250d2451（Win11 loom\_artifacts\reference-repos\mikka-current，或 Bero /bundles/refs/mikka-current）：components/devices/devices-settings.tsx:15-27、lib/device-revocation.ts:10-37。
 * 跨栈移植（Next/Postgres → React/Rust JSON store），没有逐字节复制；设备身份以 Host 的登录设备登记为准，
 * 标签只作展示，不能当成物理设备指纹。撤销停止该设备的全部会话，不猜测较早登录的旧身份。 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { BusinessEnvironment } from '../business-environment'
import { FormMessage, SurfaceDialog } from './Controls'
import { Icon } from './icons'
import { hostFeatureError } from './host-services'

/** The Host's read-only login-device row, matching the Web client's optional
 * `PairedDevicesApi`. Desktop has no such provider, so the block stays absent. */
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

/** The optional provider `BusinessEnvironment` may carry on the Web boundary. */
export interface PairedDevicesPort {
  list(): Promise<PairedDevicesList | readonly PairedDeviceView[] | null | undefined>
  revoke(deviceId: string): Promise<PairedDeviceRevocation>
}

const DEVICE_ID = /^[a-f0-9]{64}$/
const MAX_LABEL = 60

function validRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readTime(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
  }
  return 0
}

function readDevice(value: unknown): PairedDeviceView | null {
  if (!validRecord(value)) return null
  const deviceId = typeof value.deviceId === 'string' ? value.deviceId : typeof value.id === 'string' ? value.id : ''
  if (!DEVICE_ID.test(deviceId)) return null
  const label = typeof value.label === 'string' ? value.label.trim().slice(0, MAX_LABEL) : ''
  const revokedAt = value.revokedAt === null || value.revokedAt === undefined ? null : readTime(value.revokedAt)
  return {
    deviceId,
    label: label || '未命名设备',
    cloudUserId: typeof value.cloudUserId === 'string' ? value.cloudUserId : '',
    pairedAt: readTime(value.pairedAt),
    lastUsedAt: readTime(value.lastUsedAt),
    revokedAt,
    ...(typeof value.online === 'boolean' ? { online: value.online } : {}),
    ...(typeof value.sessionCount === 'number' && Number.isSafeInteger(value.sessionCount) && value.sessionCount >= 0 ? { sessionCount: value.sessionCount } : {})
  }
}

function asPort(value: unknown): PairedDevicesPort | null {
  if (!validRecord(value)) return null
  return typeof value.list === 'function' && typeof value.revoke === 'function' ? value as unknown as PairedDevicesPort : null
}

/** Read the optional `BusinessEnvironment.devices` provider. Desktop injects
 * none, so the section renders nothing rather than inventing an empty account.
 * The provider is the authenticated Web boundary; this component never calls a
 * route or reads a credential on its own. */
export function pairedDevicesPort(environment: BusinessEnvironment): PairedDevicesPort | null {
  return asPort((environment as BusinessEnvironment & { devices?: unknown }).devices)
}

function devicesFromPage(page: PairedDevicesList | readonly PairedDeviceView[] | null | undefined): PairedDeviceView[] {
  const value: unknown = page
  const rows: readonly unknown[] = Array.isArray(value)
    ? value
    : validRecord(value) && Array.isArray(value.devices) ? value.devices : []
  return rows.map(readDevice).filter((row): row is PairedDeviceView => row !== null)
}

/** Host timestamps are milliseconds; a zero/missing value is not a 1970 login. */
export function formatDeviceTime(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) return '时间未知'
  return new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

export function deviceStateLabel(device: Pick<PairedDeviceView, 'revokedAt' | 'online' | 'sessionCount'>): string {
  if (device.revokedAt !== null) return '已撤销'
  if (device.online === true || (device.online === undefined && (device.sessionCount ?? 0) > 0)) return '在线'
  return '已配对'
}

/** One row is pure so the phone layout and revoked presentation can be checked
 * without a running Host. `data-device-state` is the E3 hook, not decoration. */
export function PairedDeviceRow({ device, busy, onRevoke }: {
  device: PairedDeviceView
  busy: boolean
  onRevoke(device: PairedDeviceView): void
}) {
  const state = deviceStateLabel(device)
  return <article className="ln-native-resource ln-paired-device" data-device-id={device.deviceId} data-device-state={device.revokedAt === null ? 'active' : 'revoked'}>
    <span className="ln-native-type"><Icon name="globe" size={19}/></span>
    <div className="ln-native-resource-copy">
      <strong>{device.label}</strong>
      <p>{state} · 最近使用 {formatDeviceTime(device.lastUsedAt)}</p>
      <small>配对于 {formatDeviceTime(device.pairedAt)}</small>
    </div>
    <button type="button" className="ln-action" disabled={busy || device.revokedAt !== null} aria-label={`撤销 ${device.label} 的登录`} onClick={() => onRevoke(device)}>{device.revokedAt !== null ? '已撤销' : busy ? '撤销中…' : '撤销登录'}</button>
  </article>
}

/** 登录设备: browser and phone logins registered by the Host's Web boundary.
 * This is deliberately separate from 执行节点 above: a device can hold an
 * authenticated session without running any agent work. */
export function PairedDevicesSection({ environment, theme }: { environment: BusinessEnvironment; theme: 'day' | 'night' }) {
  const port = useMemo(() => pairedDevicesPort(environment), [environment])
  const [devices, setDevices] = useState<PairedDeviceView[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<PairedDeviceView | null>(null)

  const load = useCallback(async () => {
    if (!port) return
    try {
      setDevices(devicesFromPage(await port.list()))
      setError('')
    } catch (cause) {
      setError(hostFeatureError(cause))
    }
  }, [port])

  useEffect(() => {
    if (!port) return
    let alive = true
    const read = async () => {
      try {
        const rows = devicesFromPage(await port.list())
        if (!alive) return
        setDevices(rows)
        setError('')
      } catch (cause) {
        if (alive) setError(hostFeatureError(cause))
      }
    }
    void read()
    const timer = setInterval(() => { void read() }, 10_000)
    return () => { alive = false; clearInterval(timer) }
  }, [port])

  const revoke = async () => {
    if (!port || !confirm || busy) return
    const device = confirm
    setBusy(device.deviceId)
    setError('')
    try {
      const result = await port.revoke(device.deviceId)
      const revokedAt = Number.isSafeInteger(result?.revokedAt) && result.revokedAt >= 0 ? result.revokedAt : Date.now()
      setDevices(current => current?.map(row => row.deviceId === device.deviceId ? { ...row, revokedAt, online: false, sessionCount: 0 } : row) ?? current)
      setConfirm(null)
      await load()
    } catch (cause) {
      setError(hostFeatureError(cause))
    } finally {
      setBusy(null)
    }
  }

  if (!port) return null
  return <section className="ln-settings-block ln-paired-devices" aria-label="登录设备">
    <div className="ln-panel-title"><div><h3>登录设备</h3><small>这些浏览器或手机使用你的账号登录过本机 Host。撤销只停止这台设备的登录，不影响其他设备。</small></div></div>
    {error && <FormMessage error>{error}</FormMessage>}
    {devices === null
      ? <p className="ln-native-help" aria-busy="true">正在读取登录设备…</p>
      : devices.length === 0
        ? <div className="ln-native-empty"><Icon name="globe" size={28}/><strong>还没有登录设备记录</strong><p>用手机扫码配对，或用浏览器登录后，这里会显示每台设备最近使用的时间。</p></div>
        : devices.map(device => <PairedDeviceRow key={device.deviceId} device={device} busy={busy === device.deviceId} onRevoke={setConfirm}/>)}
    <p className="ln-native-help">设备列表来自 Host 的登录登记，不是物理设备指纹。清空浏览器存储后重新登录会登记为新设备，旧行保留“已撤销”或最近使用记录。</p>
    <SurfaceDialog open={confirm !== null} title="撤销这台设备的登录？" description="该设备上的会话会立即失效；它需要重新登录，或在 Desktop 重新扫码配对。这个操作不能恢复原来的登录。" theme={theme} className="ln-room-dialog" onClose={() => { if (!busy) setConfirm(null) }}>
      <div className="ln-room-content">{confirm && <><div className="ln-review-card"><h3>{confirm.label}</h3><p>最近使用 {formatDeviceTime(confirm.lastUsedAt)}</p><small>配对于 {formatDeviceTime(confirm.pairedAt)}</small></div>{error && <FormMessage error>{error}</FormMessage>}<footer className="ln-form-actions"><button type="button" className="ln-action" disabled={Boolean(busy)} onClick={() => setConfirm(null)}>取消</button><button type="button" className="ln-action is-danger" disabled={Boolean(busy)} onClick={() => { void revoke() }}>{busy ? '撤销中…' : '撤销登录'}</button></footer></>}</div>
    </SurfaceDialog>
  </section>
}
