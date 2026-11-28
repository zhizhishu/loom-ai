import { useCallback, useEffect, useRef, useState } from 'react'
import { readErrorMessage } from './error-message'
import {
  barkServerFromInput,
  type PushDeliveryEntry,
  type PushNotificationPort,
  type PushStatusSnapshot,
  type PushTestOutcome
} from './push-notification-contract'
import { UiText, uiAttribute } from './interface-language'
import './notification-push.css'

type PushBusy = 'subscribe' | 'unsubscribe' | 'bark' | 'test' | 'ledger'
type PushNotice = { kind: 'status' | 'error'; text: string }

const LEDGER_LIMIT = 5

/** Host ledger vocabulary (`push_delivery` semantics) → the three user-visible classes. */
const EVENT_LABELS: Readonly<Record<string, string>> = {
  approval_pending: '待你确认',
  mission_needs_you: '待你确认',
  turn_completed: '任务完成',
  turn_failed: '出错',
  test: '测试发送'
}

/** Host detail codes that would otherwise reach the user as a machine word. */
const DETAIL_LABELS: Readonly<Record<string, string>> = {
  queued: '已排队',
  push_not_configured: '未配置推送通道'
}

function detailLabel(detail: string | null): string | null {
  if (detail === null || detail === '') return null
  return detail in DETAIL_LABELS ? uiAttribute(DETAIL_LABELS[detail]) : detail
}

function channelLabel(channel: string | null): string {
  if (channel === 'webpush') return uiAttribute('浏览器推送')
  if (channel === 'bark') return uiAttribute('Bark')
  return uiAttribute('推送服务')
}

function eventLabel(event: string): string {
  const key = event.toLowerCase()
  return key in EVENT_LABELS ? uiAttribute(EVENT_LABELS[key]) : event
}

function timeLabel(at: string): string {
  const value = new Date(at)
  return Number.isNaN(value.getTime()) ? at : value.toLocaleString()
}

function subscriptionLabel(status: PushStatusSnapshot): string {
  if (!status.browserSupportsPush) return uiAttribute('此浏览器不支持推送')
  if (!status.webPushEnabled) return uiAttribute('服务端尚未开启推送')
  return status.thisDeviceSubscribed ? uiAttribute('已订阅此设备') : uiAttribute('尚未订阅此设备')
}

/**
 * Device push settings: browser subscription (Web Push) and the Bark channel.
 * The Bark key is a write-only field — it lives in this component's state for the
 * save gesture, is never stored locally and is never echoed back by the Host.
 */
export function NotificationPushSettings({ port }: { port: PushNotificationPort }): React.JSX.Element {
  const [status, setStatus] = useState<PushStatusSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<PushBusy | null>(null)
  const [notice, setNotice] = useState<PushNotice | null>(null)
  const [server, setServer] = useState('')
  const [serverError, setServerError] = useState<string | null>(null)
  const [barkKey, setBarkKey] = useState('')
  const [testOutcome, setTestOutcome] = useState<PushTestOutcome | null>(null)
  const [ledger, setLedger] = useState<readonly PushDeliveryEntry[] | null>(null)
  const generation = useRef(0)

  const applyStatus = useCallback((next: PushStatusSnapshot): void => {
    setStatus(next)
    setServer(current => (current === '' ? next.bark.server ?? '' : current))
  }, [])

  const load = useCallback(async (): Promise<void> => {
    const current = ++generation.current
    setLoading(true)
    setNotice(null)
    try {
      const next = await port.status()
      if (current === generation.current) applyStatus(next)
    } catch (error) {
      if (current === generation.current) setNotice({ kind: 'error', text: readErrorMessage(error) })
    } finally {
      if (current === generation.current) setLoading(false)
    }
  }, [applyStatus, port])

  useEffect(() => {
    void load()
    return () => { generation.current += 1 }
  }, [load])

  const run = async (
    operation: PushBusy,
    action: () => Promise<PushStatusSnapshot>,
    success: string
  ): Promise<void> => {
    if (busy) return
    setBusy(operation)
    setNotice(null)
    try {
      applyStatus(await action())
      setTestOutcome(null)
      setNotice({ kind: 'status', text: uiAttribute(success) })
    } catch (error) {
      setNotice({ kind: 'error', text: readErrorMessage(error) })
    } finally {
      setBusy(null)
    }
  }

  const saveBark = (): void => {
    if (busy) return
    const parsed = barkServerFromInput(server)
    setServerError(parsed.error)
    if (parsed.error) return
    const key = barkKey.trim()
    setBusy('bark')
    setNotice(null)
    const normalizedServer = parsed.server ?? ''
    void port.saveBark({ server: normalizedServer, key: key === '' ? null : key })
      .then((next) => {
        applyStatus(next)
        setServer(normalizedServer)
        // Drop the secret from the DOM the moment the Host owns it.
        setBarkKey('')
        setNotice({ kind: 'status', text: uiAttribute('Bark 配置已保存。') })
      })
      .catch((error: unknown) => setNotice({ kind: 'error', text: readErrorMessage(error) }))
      .finally(() => setBusy(null))
  }

  const sendTest = async (): Promise<void> => {
    if (busy) return
    setBusy('test')
    setNotice(null)
    try {
      setTestOutcome(await port.sendTest())
      setLedger(null)
    } catch (error) {
      setNotice({ kind: 'error', text: readErrorMessage(error) })
    } finally {
      setBusy(null)
    }
  }

  const toggleLedger = async (): Promise<void> => {
    if (ledger) { setLedger(null); return }
    if (busy) return
    setBusy('ledger')
    setNotice(null)
    try {
      setLedger(await port.ledger(LEDGER_LIMIT))
    } catch (error) {
      setNotice({ kind: 'error', text: readErrorMessage(error) })
    } finally {
      setBusy(null)
    }
  }

  const subscribed = status?.thisDeviceSubscribed === true
  const canSubscribe = status !== null && status.browserSupportsPush && status.webPushEnabled

  return (
    <section className="section-block notification-push" aria-label={uiAttribute("设备推送设置")} aria-busy={busy !== null || loading}>
      <div className="notification-push-heading">
        <h2><UiText zh={"设备推送"} /></h2>
        <p><UiText zh={"任务完成、待你确认或出错时，推送到这台设备的浏览器通知和 Bark。"} /></p>
      </div>

      {loading && !status && (
        <p className="notification-push-state" role="status"><UiText zh={"正在读取推送状态…"} /></p>
      )}
      {!loading && !status && (
        <div className="notification-push-state" role="alert">
          <span>{notice?.text ?? uiAttribute("推送状态暂时不可用。")}</span>
          <button type="button" className="quiet-button compact" onClick={() => void load()}><UiText zh={"重试"} /></button>
        </div>
      )}

      {status && (
        <>
          <div className="notification-push-row">
            <div className="notification-push-copy">
              <strong><UiText zh={"浏览器推送"} /></strong>
              <small>{subscriptionLabel(status)}</small>
            </div>
            {subscribed ? (
              <button type="button" className="quiet-button compact" disabled={busy !== null}
                aria-busy={busy === 'unsubscribe' || undefined}
                onClick={() => void run('unsubscribe', () => port.unsubscribe(), '已取消此设备的推送订阅。')}>
                <UiText zh={"取消订阅"} />
              </button>
            ) : (
              <button type="button" className="quiet-button compact" disabled={busy !== null || !canSubscribe}
                aria-busy={busy === 'subscribe' || undefined}
                onClick={() => void run('subscribe', () => port.subscribe(), '已订阅这台设备的浏览器推送。')}>
                <UiText zh={"订阅此设备"} />
              </button>
            )}
          </div>
          {!canSubscribe && !subscribed && (
            <p className="notification-push-note">
              <UiText zh={"浏览器推送需要 HTTPS、站点通知权限，且服务端已配置推送密钥。"} />
            </p>
          )}

          <div className="notification-push-bark">
            <div className="notification-push-copy">
              <strong><UiText zh={"Bark"} /></strong>
              <small>
                {status.bark.keyConfigured
                  ? uiAttribute("已保存 key；服务器地址不变时留空即可保留原值。")
                  : uiAttribute("填写自建或官方 Bark 服务器与设备 key。")}
              </small>
            </div>
            <div className="notification-push-field">
              <label htmlFor="notification-push-bark-server"><UiText zh={"服务器地址"} /></label>
              <input id="notification-push-bark-server" type="url" inputMode="url" autoComplete="off"
                spellCheck={false} placeholder="https://api.day.app" value={server}
                aria-invalid={serverError ? true : undefined} disabled={busy !== null}
                onChange={(event) => { setServer(event.target.value); setServerError(null) }} />
            </div>
            <div className="notification-push-field">
              <label htmlFor="notification-push-bark-key"><UiText zh={"设备 key"} /></label>
              <input id="notification-push-bark-key" type="password" autoComplete="off" spellCheck={false}
                placeholder={status.bark.keyConfigured ? uiAttribute("已保存，留空表示不修改") : uiAttribute("从 Bark 应用复制")}
                value={barkKey} disabled={busy !== null}
                onChange={(event) => setBarkKey(event.target.value)} />
            </div>
            {serverError && <p className="notification-push-error" role="alert">{serverError}</p>}
            <p className="notification-push-note">
              <UiText zh={"key 只在这次保存时提交给服务端，存放在服务端进程内存中（不落盘、不写日志、保存后也不会读回）；服务端重启后需要重新填写。"} />
            </p>
            <div className="notification-push-actions">
              <button type="button" className="quiet-button compact" disabled={busy !== null}
                aria-busy={busy === 'bark' || undefined} onClick={saveBark}>
                <UiText zh={"保存 Bark"} />
              </button>
            </div>
          </div>

          <div className="notification-push-actions">
            <button type="button" className="quiet-button compact" disabled={busy !== null}
              aria-busy={busy === 'test' || undefined} onClick={() => void sendTest()}>
              <UiText zh={"测试发送"} />
            </button>
            <button type="button" className="quiet-button compact" disabled={busy !== null}
              aria-expanded={ledger !== null} onClick={() => void toggleLedger()}>
              {ledger === null ? <UiText zh={"最近投递"} /> : <UiText zh={"收起最近投递"} />}
            </button>
          </div>
          {testOutcome && (
            <ul className="notification-push-list" aria-label={uiAttribute("测试发送结果")}>
              {testOutcome.results.map((result, index) => (
                <li key={`${result.channel ?? 'push'}-${index}`}>
                  <span>{channelLabel(result.channel)}</span>
                  <small>{result.skipped
                    ? uiAttribute("已跳过")
                    : result.ok ? uiAttribute("已发送") : uiAttribute("发送失败")}</small>
                  {detailLabel(result.detail) && <small className="notification-push-detail">{detailLabel(result.detail)}</small>}
                </li>
              ))}
            </ul>
          )}
          {ledger && (
            ledger.length === 0
              ? <p className="notification-push-state" role="status"><UiText zh={"最近没有投递记录。"} /></p>
              : <ul className="notification-push-list" aria-label={uiAttribute("最近投递记录")}>
                {ledger.map((entry, index) => (
                  <li key={`${entry.at}-${index}`}>
                    <span>{eventLabel(entry.event)}</span>
                    <small>{channelLabel(entry.channel)} · {entry.status}</small>
                    <small className="notification-push-detail">{timeLabel(entry.at)}{entry.detail ? ` · ${entry.detail}` : ''}</small>
                  </li>
                ))}
              </ul>
          )}
        </>
      )}

      {notice && (
        <p className={`notification-push-state ${notice.kind === 'error' ? 'is-error' : ''}`}
          role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</p>
      )}
    </section>
  )
}
