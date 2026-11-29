import { useCallback, useEffect, useRef, useState } from 'react'
import { readErrorMessage } from './error-message'
import {
  barkServerFromInput,
  vapidFromEnvironment,
  vapidGeneratable,
  vapidGenerateLabel,
  vapidRevocable,
  type PushDeliveryEntry,
  type PushNotificationPort,
  type PushStatusSnapshot,
  type PushTestOutcome
} from './push-notification-contract'
import { UiText, uiAttribute } from './interface-language'
import './notification-push.css'

type PushBusy = 'subscribe' | 'unsubscribe' | 'bark' | 'generate' | 'revoke' | 'test' | 'ledger'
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

/** Who owns the VAPID triple right now, and therefore whether clearing it can work. */
function vapidKeyLabel(status: PushStatusSnapshot): string {
  if (vapidFromEnvironment(status)) return uiAttribute('服务端已由环境变量配置推送密钥')
  if (status.webPushEnabled) return uiAttribute('服务端已保存推送密钥（非环境变量）')
  return uiAttribute('服务端尚未配置推送密钥')
}

/**
 * The VAPID generation row: the owner's one gesture for the Host's own key pair.
 *
 * Hook-free and exported like [`VapidRevokeRow`], so every Host state renders to
 * static markup. A caller the Host did not call the owner is offered no button at
 * all — the Host would refuse the gesture, so showing it would be a promise the
 * section cannot keep.
 */
export function VapidGenerateRow({ status, busy, onGenerate }: {
  status: PushStatusSnapshot
  busy: boolean
  onGenerate: () => void
}): React.JSX.Element | null {
  if (!vapidGeneratable(status)) return null
  const replacing = status.vapidStored
  return (
    <div className="notification-push-vapid">
      <div className="notification-push-copy">
        <strong><UiText zh={"生成推送密钥"} /></strong>
        <small>
          {replacing
            ? <UiText zh={"已生成过服务端推送密钥，可重新生成。"} />
            : <UiText zh={"由这台机器生成 Web Push 所需的 VAPID 密钥对。"} />}
        </small>
      </div>
      <div className="notification-push-actions">
        <button type="button" className="quiet-button compact notification-push-generate"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={onGenerate}>
          {vapidGenerateLabel(status)}
        </button>
      </div>
      <p className="notification-push-note">
        {vapidFromEnvironment(status)
          ? <UiText zh={"当前推送密钥来自环境变量，环境变量完整时仍然优先；这里生成的是服务端自己保存的副本，环境变量移除后才会生效。"} />
          : replacing
            ? <UiText zh={"重新生成会换掉这对密钥：已经订阅的设备必须重新订阅，否则浏览器推送会失败。"} />
            : <UiText zh={"私钥只在服务端生成并以密文保存，不会显示、返回或写入日志；这里只显示公钥。"} />}
      </p>
    </div>
  )
}

/**
 * The VAPID revoke row: the one gesture the section can offer for a Host secret.
 *
 * Deliberately hook-free and exported, so its markup for every Host state is
testable with `renderToStaticMarkup` — no DOM, no injected hook state. The
section decides `busy`/`onRevoke`; this row only says what the user sees.
 */
export function VapidRevokeRow({ status, busy, onRevoke }: {
  status: PushStatusSnapshot
  busy: boolean
  onRevoke: () => void
}): React.JSX.Element {
  const revocable = vapidRevocable(status)
  return (
    <div className="notification-push-vapid">
      <div className="notification-push-copy">
        <strong><UiText zh={"服务端推送密钥"} /></strong>
        <small>{vapidKeyLabel(status)}</small>
      </div>
      <div className="notification-push-actions">
        <button type="button" className="quiet-button compact notification-push-revoke"
          disabled={busy || !revocable}
          aria-busy={busy || undefined}
          onClick={onRevoke}>
          <UiText zh={"清除服务端推送密钥"} />
        </button>
      </div>
      <p className="notification-push-note">
        {revocable
          ? <UiText zh={"撤销服务端保存的 VAPID 密钥：之后重启若没有环境变量，浏览器推送将不可用，重新配置后需要再次订阅。这里看不到也填不了私钥，只能请求服务端删除它保存的副本。"} />
          : vapidFromEnvironment(status)
            ? <UiText zh={"当前推送密钥来自环境变量，服务端无法从设置页删除：清空只能移除服务端自己保存的副本，环境变量完整时仍会优先使用，浏览器推送仍然可用。"} />
            : <UiText zh={"服务端尚未保存推送密钥，无需清除；如需启用，请由管理员在环境变量中配置完整的 VAPID 三元组。"} />}
      </p>
    </div>
  )
}

/**
 * Device push settings: browser subscription (Web Push) and the Bark channel.
 * The Bark key is a write-only field — it lives in this component's state only
 * for the save gesture, is never stored in the Renderer and is never echoed back
 * by the Host. The Host seals it into its encrypted slot, so it survives a
 * restart, while an operator environment still wins over the stored copy.
 *
 * The VAPID triple is a Host secret with no read path at all: the section has no
 * field for it and can only ask the Host to forget the copy it stored. A complete
 * operator environment keeps answering after that, so the copy says so instead of
 * pretending Web Push is gone.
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

  const generateVapid = (): void => {
    if (busy || !status) return
    // The Host answers whether this replaced a triple, so the notice states what
    // actually happened instead of a generic "done".
    setBusy('generate')
    setNotice(null)
    void port.generateVapid()
      .then((next) => {
        applyStatus(next)
        setTestOutcome(null)
        setNotice({
          kind: 'status',
          text: next.resubscribeRequired
            ? uiAttribute('已重新生成服务端推送密钥，已经订阅的设备需要重新订阅。')
            : uiAttribute('已生成服务端推送密钥。')
        })
      })
      .catch((error: unknown) => setNotice({ kind: 'error', text: readErrorMessage(error) }))
      .finally(() => setBusy(null))
  }

  const revokeVapid = (): void => {
    if (busy || !status) return
    // One gesture, no dialog: the revoke only drops what the Host stored for the
    // section, and the refreshed status is what tells the user the outcome.
    void run('revoke', () => port.revokeVapid(), '已清除服务端保存的推送密钥（VAPID）。')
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

          <VapidGenerateRow
            status={status}
            busy={busy === 'generate'}
            onGenerate={generateVapid}
          />

          <VapidRevokeRow status={status} busy={busy !== null} onRevoke={revokeVapid} />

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
              <UiText zh={"key 由服务端加密保存（落盘即密文，不存明文、不写日志、保存后也不会读回），重启后仍然可用；环境变量配置的 key 依然优先。撤销或清除后，旧密文会一并删除。"} />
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
