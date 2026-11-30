/**
 * 设备推送设置（LOOM 自有实现）。
 *
 * 这一页只读 Host 回答的推送状态，并把用户的每一个动作都变成一次“问 Host 要新状态”的请求：
 * 订阅/退订浏览器推送、保存 Bark 凭据、生成或清除服务端自己保存的 VAPID 密钥对、发一条测试、
 * 看最近几条投递。凭据只有写入口——设备 key 只在这个组件的草稿里活着，保存成功后立刻从 DOM 掉；
 * VAPID 私钥没有任何读路径，这里连一个字段都不会为它画。
 *
 * 版式沿用 loom-native 的分区/行（SettingsSection/SettingRow），本页只补自己私有的
 * `.notification-push-*` 行内说明、VAPID 两行、Bark 字段与投递列表。状态组织集中在
 * `usePushSection`：一次只有一个操作在飞（`busy`），每个结果都先落到 Host 回答的快照上，再写
 * 一句“刚发生了什么”的提示；失败保留用户输入，重试就是再按一次同一个动作。
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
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
import { FormMessage } from './loom-native/Controls'
import { SettingRow, SettingsLoading, SettingsSection } from './loom-native/SettingsPrimitives'
import { UiText, uiAttribute } from './interface-language'
import './notification-push.css'

/** 同一次只有一个动作在飞：按钮按这一点禁用，落地的状态才知道该说哪句话。 */
type PushOperation = 'subscribe' | 'unsubscribe' | 'bark' | 'generate' | 'revoke' | 'test' | 'ledger'
type PushNotice = { tone: 'status' | 'error'; text: string }

const LEDGER_LIMIT = 5

/** Host 的投递事件词汇 → 人话。Map 而不是对象字面量：`constructor`、`__proto__` 这类键名
 * 只能查不到，不能从原型上拿回一个函数当标签。 */
const EVENT_LABELS: ReadonlyMap<string, string> = new Map<string, string>([
  ['approval_pending', '待你确认'],
  ['mission_needs_you', '待你确认'],
  ['turn_completed', '任务完成'],
  ['turn_failed', '出错'],
  ['test', '测试发送']
])

/** Host 的投递结果/详情同样只认已知的协议值，其余原样显示。 */
const DELIVERY_STATUS_LABELS: ReadonlyMap<string, string> = new Map<string, string>([
  ['queued', '已排队'],
  ['skipped', '已跳过'],
  ['failed', '发送失败'],
  ['delivered', '已送达']
])

const DETAIL_LABELS: ReadonlyMap<string, string> = new Map<string, string>([
  ['queued', '已排队'],
  ['push_not_configured', '未配置推送通道']
])

export function deliveryStatusLabel(status: string): string {
  const label = DELIVERY_STATUS_LABELS.get(status)
  return label === undefined ? status : uiAttribute(label)
}

export function detailLabel(detail: string | null): string | null {
  if (detail === null || detail === '') return null
  const label = DETAIL_LABELS.get(detail)
  return label === undefined ? detail : uiAttribute(label)
}

function channelLabel(channel: string | null): string {
  if (channel === 'webpush') return uiAttribute('浏览器推送')
  if (channel === 'bark') return uiAttribute('Bark')
  return channel || uiAttribute('推送服务')
}

function eventLabel(event: string): string {
  const label = EVENT_LABELS.get(event.toLowerCase())
  return label === undefined ? event : uiAttribute(label)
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

/** 订阅按钮能不能用：浏览器有 Push API，Host 也已经能发。 */
function canOfferSubscribe(status: PushStatusSnapshot): boolean {
  return status.browserSupportsPush && status.webPushEnabled
}

/** 服务端这对密钥现在由谁回答，以及“清除”到底能不能把它拿走。 */
function vapidKeyLabel(status: PushStatusSnapshot): string {
  if (vapidFromEnvironment(status)) return uiAttribute('服务端已由环境变量配置推送密钥')
  if (status.webPushEnabled) return uiAttribute('服务端已保存推送密钥（非环境变量）')
  return uiAttribute('服务端尚未配置推送密钥')
}

/**
 * 本页动作行的骨架：左边是被改的东西和它现在的真实状态，右边是那一个动作，说明另起一行。
 *
 * 两行 VAPID 与页面其余动作共用这一个骨架，所以“名称 / 状态 / 动作 / 说明”的次序只有一处，
 * 不会某一行把说明挤到动作右边去。
 */
function PushActionRow({ name, summary, note, children }: {
  name: ReactNode
  summary: ReactNode
  note: ReactNode
  children: ReactNode
}): React.JSX.Element {
  return (
    <div className="notification-push-row notification-push-vapid">
      <div className="notification-push-copy">
        <strong>{name}</strong>
        <small>{summary}</small>
      </div>
      <div className="notification-push-actions">{children}</div>
      <p className="notification-push-note">{note}</p>
    </div>
  )
}

/**
 * 生成服务端推送密钥：Host 自己那对 VAPID 密钥的唯一入口。
 *
 * 没有 Hook，Host 的每种状态都能直接渲染成静态标记。Host 没把这个调用者当所有者时干脆不画
 * 按钮——Host 会拒绝，画出来就是空头承诺。
 */
export function VapidGenerateRow({ status, busy, onGenerate }: {
  status: PushStatusSnapshot
  busy: boolean
  onGenerate: () => void
}): React.JSX.Element | null {
  if (!vapidGeneratable(status)) return null
  const replacing = status.vapidStored
  const note = vapidFromEnvironment(status)
    ? <UiText zh={"当前推送密钥来自环境变量，环境变量完整时仍然优先；这里生成的是服务端自己保存的副本，环境变量移除后才会生效。"} />
    : replacing
      ? <UiText zh={"重新生成会换掉这对密钥：已经订阅的设备必须重新订阅，否则浏览器推送会失败。"} />
      : <UiText zh={"私钥只在服务端生成并以密文保存，不会显示、返回或写入日志；这里只显示公钥。"} />

  return (
    <PushActionRow
      name={<UiText zh={"生成推送密钥"} />}
      summary={replacing
        ? <UiText zh={"已生成过服务端推送密钥，可重新生成。"} />
        : <UiText zh={"由这台机器生成 Web Push 所需的 VAPID 密钥对。"} />}
      note={note}
    >
      <button type="button" className="ln-action notification-push-generate"
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={onGenerate}>
        {vapidGenerateLabel(status)}
      </button>
    </PushActionRow>
  )
}

/**
 * 清除服务端保存的推送密钥：这一页能对 Host 密钥做的另一件事，也是唯一的一件事。
 *
 * 同样无 Hook 且导出，任何 Host 状态都能用 `renderToStaticMarkup` 断言用户实际看到什么。
 * `busy`/`onRevoke` 由分区决定，这一行只负责说实话。
 */
export function VapidRevokeRow({ status, busy, onRevoke }: {
  status: PushStatusSnapshot
  busy: boolean
  onRevoke: () => void
}): React.JSX.Element {
  const revocable = vapidRevocable(status)
  const note = revocable
    ? <UiText zh={"撤销服务端保存的 VAPID 密钥：之后重启若没有环境变量，浏览器推送将不可用，重新配置后需要再次订阅。这里看不到也填不了私钥，只能请求服务端删除它保存的副本。"} />
    : vapidFromEnvironment(status)
      ? <UiText zh={"当前推送密钥来自环境变量，服务端无法从设置页删除：清空只能移除服务端自己保存的副本，环境变量完整时仍会优先使用，浏览器推送仍然可用。"} />
      : <UiText zh={"服务端尚未保存推送密钥，无需清除；如需启用，请由管理员在环境变量中配置完整的 VAPID 三元组。"} />

  return (
    <PushActionRow
      name={<UiText zh={"服务端推送密钥"} />}
      summary={vapidKeyLabel(status)}
      note={note}
    >
      <button type="button" className="ln-action notification-push-revoke"
        disabled={busy || !revocable}
        aria-busy={busy || undefined}
        onClick={onRevoke}>
        <UiText zh={"清除服务端推送密钥"} />
      </button>
    </PushActionRow>
  )
}

interface PushSection {
  status: PushStatusSnapshot | null
  loading: boolean
  busy: PushOperation | null
  notice: PushNotice | null
  /** Bark 服务器地址草稿：只在读到状态时用 Host 的值初始化一次，之后归用户。 */
  server: string
  serverError: string | null
  /** 设备 key 草稿：保存成功后立刻清空，Host 从不回读它。 */
  barkKey: string
  testOutcome: PushTestOutcome | null
  ledger: readonly PushDeliveryEntry[] | null
  load(): Promise<void>
  subscribe(): Promise<void>
  unsubscribe(): Promise<void>
  changeServer(value: string): void
  changeBarkKey(value: string): void
  saveBark(): void
  generateVapid(): void
  revokeVapid(): void
  sendTest(): Promise<void>
  toggleLedger(): Promise<void>
}

/**
 * 推送分区的读写模型。
 *
 * 每次请求都带一个读取代号：页面重挂载或重新读取之后，旧回答只会被丢掉，不会把更旧的状态
 * 盖回屏幕上。动作共用 `run`，于是一次只有一个在飞，成功提示只描述 Host 刚刚回答的那件事。
 */
function usePushSection(port: PushNotificationPort): PushSection {
  const [status, setStatus] = useState<PushStatusSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<PushOperation | null>(null)
  const [notice, setNotice] = useState<PushNotice | null>(null)
  const [server, setServer] = useState('')
  const [serverError, setServerError] = useState<string | null>(null)
  const [barkKey, setBarkKey] = useState('')
  const [testOutcome, setTestOutcome] = useState<PushTestOutcome | null>(null)
  const [ledger, setLedger] = useState<readonly PushDeliveryEntry[] | null>(null)
  const generation = useRef(0)

  const applyStatus = useCallback((next: PushStatusSnapshot): void => {
    setStatus(next)
    // 只补空草稿：用户已经改过的地址不会被一次状态刷新抢走。
    setServer(current => (current === '' ? next.bark.server ?? '' : current))
  }, [])

  const load = useCallback(async (): Promise<void> => {
    const ticket = ++generation.current
    setLoading(true)
    setNotice(null)
    try {
      const next = await port.status()
      if (ticket === generation.current) applyStatus(next)
    } catch (error) {
      if (ticket === generation.current) setNotice({ tone: 'error', text: readErrorMessage(error) })
    } finally {
      if (ticket === generation.current) setLoading(false)
    }
  }, [applyStatus, port])

  useEffect(() => {
    void load()
    return () => { generation.current += 1 }
  }, [load])

  const run = async (
    operation: PushOperation,
    action: () => Promise<PushStatusSnapshot>,
    success: string
  ): Promise<void> => {
    if (busy) return
    setBusy(operation)
    setNotice(null)
    try {
      applyStatus(await action())
      setTestOutcome(null)
      setNotice({ tone: 'status', text: uiAttribute(success) })
    } catch (error) {
      setNotice({ tone: 'error', text: readErrorMessage(error) })
    } finally {
      setBusy(null)
    }
  }

  const saveBark = (): void => {
    if (busy) return
    const parsed = barkServerFromInput(server)
    setServerError(parsed.error)
    if (parsed.error) return
    const normalizedServer = parsed.server ?? ''
    const key = barkKey.trim()
    setBusy('bark')
    setNotice(null)
    void port.saveBark({ server: normalizedServer, key: key === '' ? null : key })
      .then((next) => {
        applyStatus(next)
        setServer(normalizedServer)
        // Host 接手的那一刻，密钥就不再留在 DOM 里。
        setBarkKey('')
        setNotice({ tone: 'status', text: uiAttribute('Bark 配置已保存。') })
      })
      .catch((error: unknown) => setNotice({ tone: 'error', text: readErrorMessage(error) }))
      .finally(() => setBusy(null))
  }

  const generateVapid = (): void => {
    if (busy || !status) return
    setBusy('generate')
    setNotice(null)
    // Host 会回答这一次是不是换掉了旧密钥，提示因此说的是真发生过的事，不是笼统的“完成”。
    void port.generateVapid()
      .then((next) => {
        applyStatus(next)
        setTestOutcome(null)
        setNotice({
          tone: 'status',
          text: next.resubscribeRequired
            ? uiAttribute('已重新生成服务端推送密钥，已经订阅的设备需要重新订阅。')
            : uiAttribute('已生成服务端推送密钥。')
        })
      })
      .catch((error: unknown) => setNotice({ tone: 'error', text: readErrorMessage(error) }))
      .finally(() => setBusy(null))
  }

  // 一个动作，一个确认对话框都不需要：清除只拿走 Host 替本页保存的副本，刷新回来的状态就是结果。
  const revokeVapid = (): void => {
    if (busy || !status) return
    void run('revoke', () => port.revokeVapid(), '已清除服务端保存的推送密钥（VAPID）。')
  }

  const sendTest = async (): Promise<void> => {
    if (busy) return
    setBusy('test')
    setNotice(null)
    try {
      // 测试结果按通道逐条落地；之前的投递列表已经过期，收起来。
      setTestOutcome(await port.sendTest())
      setLedger(null)
    } catch (error) {
      setNotice({ tone: 'error', text: readErrorMessage(error) })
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
      setNotice({ tone: 'error', text: readErrorMessage(error) })
    } finally {
      setBusy(null)
    }
  }

  return {
    status,
    loading,
    busy,
    notice,
    server,
    serverError,
    barkKey,
    testOutcome,
    ledger,
    load,
    subscribe: () => run('subscribe', () => port.subscribe(), '已订阅这台设备的浏览器推送。'),
    unsubscribe: () => run('unsubscribe', () => port.unsubscribe(), '已取消此设备的推送订阅。'),
    changeServer: (value) => { setServer(value); setServerError(null) },
    changeBarkKey: setBarkKey,
    saveBark,
    generateVapid,
    revokeVapid,
    sendTest,
    toggleLedger
  }
}

/**
 * 设备推送分区：浏览器订阅、服务端密钥两行、Bark 凭据、测试发送与最近投递。
 *
 * 分区自己的 `aria-label` 说明这一块是什么，`aria-busy` 只反映“正在读”或“有动作在飞”；
 * 还没读到 Host 状态之前不画任何凭据字段。
 */
export function NotificationPushSettings({ port }: { port: PushNotificationPort }): React.JSX.Element {
  const push = usePushSection(port)

  return (
    <section className="notification-push" aria-label={uiAttribute("设备推送设置")} aria-busy={push.busy !== null || push.loading}>
      <SettingsSection
        id="settings-push"
        title={uiAttribute("设备推送")}
        description={uiAttribute("任务完成、待你确认或出错时，推送到这台设备的浏览器通知和 Bark。")}
      >
        {push.loading && !push.status && (
          <SettingsLoading label={uiAttribute("正在读取推送状态…")} rows={4} />
        )}
        {!push.loading && !push.status && (
          <div className="ln-settings-row">
            <FormMessage error>{push.notice?.text ?? uiAttribute("推送状态暂时不可用。")}</FormMessage>
            <div className="ln-settings-row-control">
              <button type="button" className="ln-action" onClick={() => void push.load()}><UiText zh={"重试"} /></button>
            </div>
          </div>
        )}
        {push.status && (
          <PushStatus push={push} status={push.status} />
        )}
        {push.status && push.notice && (
          <FormMessage error={push.notice.tone === 'error'}>{push.notice.text}</FormMessage>
        )}
      </SettingsSection>
    </section>
  )
}

/** 读到状态之后的全部行：一条路径画完，不再分“首屏 / 之后”两套标记。 */
function PushStatus({ push, status }: { push: PushSection; status: PushStatusSnapshot }): React.JSX.Element {
  const subscribed = status.thisDeviceSubscribed
  const canSubscribe = canOfferSubscribe(status)

  return (
    <>
      <SettingRow title={uiAttribute("浏览器推送")} description={subscriptionLabel(status)}>
        {subscribed ? (
          <button type="button" className="ln-action" disabled={push.busy !== null}
            aria-busy={push.busy === 'unsubscribe' || undefined}
            onClick={() => void push.unsubscribe()}>
            <UiText zh={"取消订阅"} />
          </button>
        ) : (
          <button type="button" className="ln-action" disabled={push.busy !== null || !canSubscribe}
            aria-busy={push.busy === 'subscribe' || undefined}
            onClick={() => void push.subscribe()}>
            <UiText zh={"订阅此设备"} />
          </button>
        )}
      </SettingRow>
      {!canSubscribe && !subscribed && (
        <p className="notification-push-note">
          <UiText zh={"浏览器推送需要 HTTPS、站点通知权限，且服务端已配置推送密钥。"} />
        </p>
      )}

      <VapidGenerateRow status={status} busy={push.busy === 'generate'} onGenerate={push.generateVapid} />
      <VapidRevokeRow status={status} busy={push.busy !== null} onRevoke={push.revokeVapid} />

      <SettingRow
        title={uiAttribute("Bark")}
        description={status.bark.keyConfigured
          ? uiAttribute("已保存 key；服务器地址不变时留空即可保留原值。")
          : uiAttribute("填写自建或官方 Bark 服务器与设备 key。")}
      />

      <div className="notification-push-bark">
        <div className="notification-push-field">
          <label htmlFor="notification-push-bark-server"><UiText zh={"服务器地址"} /></label>
          <input id="notification-push-bark-server" type="url" inputMode="url" autoComplete="off"
            spellCheck={false} placeholder="https://api.day.app" value={push.server}
            aria-invalid={push.serverError ? true : undefined} disabled={push.busy !== null}
            onChange={(event) => push.changeServer(event.target.value)} />
        </div>
        <div className="notification-push-field">
          <label htmlFor="notification-push-bark-key"><UiText zh={"设备 key"} /></label>
          <input id="notification-push-bark-key" type="password" autoComplete="off" spellCheck={false}
            placeholder={status.bark.keyConfigured ? uiAttribute("已保存，留空表示不修改") : uiAttribute("从 Bark 应用复制")}
            value={push.barkKey} disabled={push.busy !== null}
            onChange={(event) => push.changeBarkKey(event.target.value)} />
        </div>
        {push.serverError && <FormMessage error>{push.serverError}</FormMessage>}
        <p className="notification-push-note">
          <UiText zh={"key 由服务端加密保存（落盘即密文，不存明文、不写日志、保存后也不会读回），重启后仍然可用；环境变量配置的 key 依然优先。撤销或清除后，旧密文会一并删除。"} />
        </p>
        <div className="notification-push-actions">
          <button type="button" className="ln-action" disabled={push.busy !== null}
            aria-busy={push.busy === 'bark' || undefined} onClick={push.saveBark}>
            <UiText zh={"保存 Bark"} />
          </button>
        </div>
      </div>

      <div className="notification-push-row notification-push-actions-row">
        <div className="notification-push-actions">
          <button type="button" className="ln-action" disabled={push.busy !== null}
            aria-busy={push.busy === 'test' || undefined} onClick={() => void push.sendTest()}>
            <UiText zh={"测试发送"} />
          </button>
          <button type="button" className="ln-action" disabled={push.busy !== null}
            aria-expanded={push.ledger !== null} onClick={() => void push.toggleLedger()}>
            {push.ledger === null ? <UiText zh={"最近投递"} /> : <UiText zh={"收起最近投递"} />}
          </button>
        </div>
      </div>

      {push.testOutcome && <TestResultList outcome={push.testOutcome} />}
      {push.ledger && <DeliveryLedger entries={push.ledger} />}
    </>
  )
}

/** 测试发送的逐通道结果：跳过/已发送/失败都照 Host 的说法写，不合并成一个总成败。 */
function TestResultList({ outcome }: { outcome: PushTestOutcome }): React.JSX.Element {
  return (
    <ul className="notification-push-list" aria-label={uiAttribute("测试发送结果")}>
      {outcome.results.map((result, index) => (
        <li key={`${result.channel ?? 'push'}-${index}`}>
          <span>{channelLabel(result.channel)}</span>
          <small>{result.skipped
            ? uiAttribute("已跳过")
            : result.ok ? uiAttribute("已发送") : uiAttribute("发送失败")}</small>
          {detailLabel(result.detail) && <small className="notification-push-detail">{detailLabel(result.detail)}</small>}
        </li>
      ))}
    </ul>
  )
}

/** 最近投递：真实的时间、事件、通道与结果；空列表说实话，不画占位行。 */
function DeliveryLedger({ entries }: { entries: readonly PushDeliveryEntry[] }): React.JSX.Element {
  if (entries.length === 0) {
    return <p className="notification-push-note"><UiText zh={"最近没有投递记录。"} /></p>
  }
  return (
    <ul className="notification-push-list" aria-label={uiAttribute("最近投递记录")}>
      {entries.map((entry, index) => (
        <li key={`${entry.at}-${index}`}>
          <span>{eventLabel(entry.event)}</span>
          <small>{channelLabel(entry.channel)} · {deliveryStatusLabel(entry.status)}</small>
          <small className="notification-push-detail">
            {timeLabel(entry.at)}{detailLabel(entry.detail) ? ` · ${detailLabel(entry.detail)}` : ''}
          </small>
        </li>
      ))}
    </ul>
  )
}
