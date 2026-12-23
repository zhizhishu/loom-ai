import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AdapterInstallation, AgentProfile, OnboardingSnapshot, PiModelProviderSettings } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { readErrorMessage } from '../error-message'
import { uiAttribute, useInterfaceLanguage, useUiText } from '../interface-language'
import type { ProductRuntimeCheckResult } from '../runtime-check'
import { provisionFirstRun } from '../onboarding-provisioning'
import { BUILTIN_PI_PRIMARY_DEFAULT_NAME, displayAgentName } from '../seed-copy'
import { FIRST_RUN_CAMP_TITLE } from '../camp-title'
import { runtimeEditorInstallation } from '../runtime-installation-selection'
import { sendThreadMessage } from './service'
import { Icon } from './icons'
import { LoomMark } from './Avatar'
import './native.css'
import './first-run.css'

const DEFAULT_GATEWAY = 'https://oct.agent-ai.vip/v1'
const DEFAULT_MODEL = 'deepseek-v4.1-flash'
const DEFAULT_MESSAGE = '你好，从今天开始我们一起工作。先介绍一下你自己，再告诉我接下来可以怎样协作。'

type Step = 'welcome' | 'connect' | 'assistant' | 'message'
type InProgress = Extract<OnboardingSnapshot, { status: 'in_progress' }>

const STEPS: readonly { id: Step; label: string }[] = [
  { id: 'welcome', label: '欢迎' },
  { id: 'connect', label: '连接模型' },
  { id: 'assistant', label: '第一个助手' },
  { id: 'message', label: '第一条消息' }
]

function stepIndex(step: Step): number {
  return STEPS.findIndex(item => item.id === step)
}

export function piRuntimeModelIdentity(modelId: string): string {
  return `pi://model?${new URLSearchParams({ provider: 'loom', id: modelId.trim() }).toString()}`
}

/**
 * The first assistant's name for the card: Core's built-in Pi name rendered in the live
 * interface language, so English → Chinese restores Chinese. A name Core already holds
 * that is not the seed default is user data and stays exactly as stored.
 */
export function firstRunAssistantName(member: AgentProfile | null): string {
  return member ? displayAgentName(member) : uiAttribute(BUILTIN_PI_PRIMARY_DEFAULT_NAME)
}

export function piWireBaseUrl(input: string, api: string): string {
  const trimmed = input.trim().replace(/\/+$/, '')
  if (api.startsWith('openai') && !trimmed.endsWith('/v1')) return `${trimmed}/v1`
  return trimmed
}

/** Mounts the native workspace only after the durable first-run checkpoint is complete. */
function firstRunTheme(): 'day' | 'night' {
  return typeof document !== 'undefined' && document.documentElement.dataset.theme === 'night' ? 'night' : 'day'
}

export function FirstRunGate({ environment, children }: { environment: BusinessEnvironment; children: ReactNode }) {
  const t = useUiText()
  const onboarding = environment.desktop?.onboarding
  const [snapshot, setSnapshot] = useState<OnboardingSnapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [finished, setFinished] = useState(false)

  useEffect(() => {
    if (!onboarding) return undefined
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    const read = async (attempt = 0): Promise<void> => {
      try {
        const next = await onboarding.get()
        if (!alive) return
        // Main initializes the checkpoint after Core authority is current. The
        // brief uninitialized state is startup, not a missing guide.
        if (next.status === 'uninitialized' && attempt < 40) {
          timer = setTimeout(() => void read(attempt + 1), 250)
          return
        }
        setSnapshot(next)
        setLoadError(null)
      } catch (error) {
        if (!alive) return
        setLoadError(readErrorMessage(error))
        if (attempt < 40) timer = setTimeout(() => void read(attempt + 1), 500)
      }
    }
    void read()
    return () => { alive = false; if (timer) clearTimeout(timer) }
  }, [onboarding])

  if (!onboarding || finished || snapshot?.status === 'completed') return <>{children}</>
  if (!snapshot || snapshot.status === 'uninitialized') {
    return <div className="ln-app ln-first-run" data-theme={firstRunTheme()}>
      <main className="ln-fr-stage" aria-busy="true"><div className="ln-fr-card ln-fr-loading"><span className="ln-fr-orb"><LoomMark/></span><h1>{loadError ? t('首次引导暂时无法读取') : t('正在准备首次引导')}</h1><p>{loadError ?? t('正在确认这台电脑上的工作区状态。')}</p></div></main>
    </div>
  }
  return <FirstRunFlow environment={environment} initialSnapshot={snapshot} onComplete={() => setFinished(true)} />
}

export function FirstRunFlow({ environment, initialSnapshot, onComplete }: {
  environment: BusinessEnvironment
  initialSnapshot: InProgress
  onComplete(): void
}) {
  const client = environment.client
  const desktop = environment.desktop!
  const t = useUiText()
  const language = useInterfaceLanguage()
  const [step, setStep] = useState<Step>(() => initialSnapshot.step === 'welcome' ? 'welcome' : initialSnapshot.step === 'member' ? 'assistant' : initialSnapshot.provisioning ? 'message' : 'connect')
  const [snapshot, setSnapshot] = useState<InProgress>(initialSnapshot)
  const [api, setApi] = useState('openai-completions')
  const [baseUrl, setBaseUrl] = useState(DEFAULT_GATEWAY)
  const [modelId, setModelId] = useState(DEFAULT_MODEL)
  const [apiKey, setApiKey] = useState('')
  const [provider, setProvider] = useState<PiModelProviderSettings | null>(null)
  const [connectionSaved, setConnectionSaved] = useState(Boolean(initialSnapshot.runtimeSelection))
  const [assistantMember, setAssistantMember] = useState<AgentProfile | null>(null)
  // 预填的第一条消息跟随当前界面语言；用户改过就保留原话，绝不回写翻译。
  const [messageDraft, setMessageDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState<'save' | 'assistant' | 'finish' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const sequence = useRef(0)
  const assistantName = firstRunAssistantName(assistantMember)
  const message = messageDraft ?? t(DEFAULT_MESSAGE)

  useEffect(() => {
    const ticket = ++sequence.current
    void client.request<PiModelProviderSettings>('pi.modelProvider.get', {}).then(next => {
      if (sequence.current !== ticket) return
      setProvider(next)
      if (next.baseUrl) setBaseUrl(next.baseUrl)
      if (next.modelId) setModelId(next.modelId)
      if (next.api) setApi(next.api)
    }).catch(() => undefined)
  }, [client])

  useEffect(() => {
    if (step !== 'assistant') return
    void client.request<AgentProfile[]>('members.list').then(members => {
      // 只存 Core 的原值：显示名在每次渲染时按当前语言得出，不缓存翻译结果。
      setAssistantMember(members.find(agent => agent.isBuiltinPiPrimary === true) ?? null)
    }).catch(() => undefined)
  }, [client, step])

  const canSaveConnection = baseUrl.trim().length > 0 && modelId.trim().length > 0 && busy === null
  const theme = firstRunTheme()
  const keyHint = provider?.keyConfigured
    ? t('已保存 Key；留空表示继续沿用。')
    : t('留空时使用本机环境中的 OCT_API_KEY；填入则只保存进本机加密存储。')

  const saveConnection = async (): Promise<void> => {
    if (!canSaveConnection) return
    setBusy('save'); setError(null)
    try {
      const current = await client.request<PiModelProviderSettings>('pi.modelProvider.get', {})
      const saved = await client.request<PiModelProviderSettings>('pi.modelProvider.save', {
        baseUrl: piWireBaseUrl(baseUrl, api),
        modelId: modelId.trim(),
        api,
        keyRevision: current.keyRevision,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {})
      })
      setProvider(saved)
      if (!saved.keyConfigured) throw new Error(t('还没有可用 Key。请先补充 Key；运行检查不代表鉴权已通过。'))
      const check = await client.request<ProductRuntimeCheckResult>('runtime.product.check', { runtimeKind: 'pi' })
      if (!check.ready) {
        throw new Error(check.outcome === 'deferred'
          ? t('Pi 运行检查暂时被推迟（{0}）。请稍后重试。', check.outcome)
          : t('Pi 运行检查未通过（{0}）。请检查本机 Pi 与配置后重试。', check.outcome))
      }
      setApiKey('')
      const selection = { adapterKind: 'pi' as const, model: { mode: 'explicit' as const, modelId: piRuntimeModelIdentity(modelId), options: {} } }
      const next = await desktop.onboarding.setRuntimeSelection(selection)
      if (next.status !== 'in_progress') throw new Error(t('首次引导状态不完整。'))
      setSnapshot(next)
      setConnectionSaved(true)
      setStep('assistant')
    } catch (nextError) {
      setError(readErrorMessage(nextError))
    } finally {
      setBusy(null)
    }
  }

  const finish = async (): Promise<void> => {
    const text = message.trim()
    if (!text) {
      setError(t('先写一条真的要发给助手的消息。'))
      return
    }
    setBusy('finish'); setError(null)
    try {
      let current = await desktop.onboarding.get()
      if (current.status !== 'in_progress') throw new Error(t('首次引导状态不完整。'))
      if (!current.runtimeSelection) {
        const selection = { adapterKind: 'pi' as const, model: { mode: 'explicit' as const, modelId: piRuntimeModelIdentity(modelId), options: {} } }
        current = await desktop.onboarding.setRuntimeSelection(selection)
        if (current.status !== 'in_progress') throw new Error(t('首次引导状态不完整。'))
      }
      let installations = await client.request<AdapterInstallation[]>('runtime.installations.list')
      if (!runtimeEditorInstallation(installations, 'pi')?.memberRuntimeDefaults) {
        await client.request('runtime.discovery.rescan', { interactiveShell: true }).catch(() => undefined)
        installations = await client.request<AdapterInstallation[]>('runtime.installations.list')
      }
      const result = await provisionFirstRun(
        { request: client.request, onboarding: desktop.onboarding, desktopSession: desktop.desktopSession },
        current,
        installations,
        checkpoint => { if (checkpoint.status === 'in_progress') setSnapshot(checkpoint) },
        language,
        async ({ quickChatThreadId }) => {
          await sendThreadMessage(client, { threadId: quickChatThreadId, text, files: [] })
        }
      )
      if (result.snapshot.status !== 'completed') throw new Error(t('首次引导完成状态不完整。'))
      onComplete()
    } catch (nextError) {
      setError(readErrorMessage(nextError))
    } finally {
      setBusy(null)
    }
  }

  const content = useMemo(() => {
    if (step === 'welcome') return <section className="ln-fr-page" aria-labelledby="ln-fr-welcome-title">
      <div className="ln-fr-hero"><span className="ln-fr-orb large"><LoomMark/></span></div>
      <h1 id="ln-fr-welcome-title">{t('欢迎来到 LOOM')}</h1>
      <p className="ln-fr-lead">{t('先接通一个模型，再让第一个助手开始第一件工作。')}</p>
      <div className="ln-fr-promises">
        <span><Icon name="lock" size={15}/>{t('Key 不写入仓库或日志')}</span>
        <span><Icon name="computer" size={15}/>{t('运行在本机工作区')}</span>
        <span><Icon name="chat" size={15}/>{t('第一条消息真实发送')}</span>
      </div>
      <button type="button" className="ln-fr-primary" onClick={() => {
        setError(null)
        void desktop.onboarding.completeWelcome().then(next => {
          if (next.status === 'in_progress') setSnapshot(next)
          setStep('connect')
        }).catch(nextError => setError(readErrorMessage(nextError)))
      }}>{t('开始')}<Icon name="right" size={15}/></button>
    </section>

    if (step === 'connect') return <section className="ln-fr-page" aria-labelledby="ln-fr-connect-title">
      <span className="ln-fr-eyebrow"><Icon name="globe" size={15}/>{t('模型连接')}</span>
      <h1 id="ln-fr-connect-title">{t('连上网关，选好模型')}</h1>
      <p className="ln-fr-lead">{t('默认已经填好 OCT 网关和 deepseek-v4.1-flash；Key 只在本机保存或从环境读取。')}</p>
      <div className="ln-fr-form">
        <label>{t('接口协议')}
          <select value={api} disabled={busy !== null} onChange={event => setApi(event.target.value)}>
            <option value="openai-completions">{t('OpenAI 兼容（Chat Completions）')}</option>
            <option value="anthropic-messages">{t('Anthropic Messages')}</option>
          </select>
        </label>
        <label>{t('网关地址')}
          <input value={baseUrl} disabled={busy !== null} spellCheck={false} autoComplete="off" onChange={event => setBaseUrl(event.target.value)} placeholder={DEFAULT_GATEWAY}/>
        </label>
        <label>{t('模型')}
          <input value={modelId} disabled={busy !== null} spellCheck={false} autoComplete="off" onChange={event => setModelId(event.target.value)} placeholder={DEFAULT_MODEL}/>
        </label>
        <label>{t('API Key')}
          <input value={apiKey} disabled={busy !== null} type="password" spellCheck={false} autoComplete="off" onChange={event => setApiKey(event.target.value)} placeholder={t('留空使用环境或已保存 Key')}/>
        </label>
        <p className="ln-fr-note">{keyHint}{api.startsWith('openai') ? ` ${t('OpenAI 兼容请求会使用 /v1 入口。')}` : ''}</p>
      </div>
      <div className="ln-fr-actions">
        <button type="button" className="ln-fr-secondary" disabled={busy !== null} onClick={() => setStep('welcome')}>{t('返回')}</button>
        <button type="button" className="ln-fr-primary" disabled={!canSaveConnection} onClick={() => void saveConnection()}>{busy === 'save' ? t('正在保存…') : t('保存并继续')}<Icon name="right" size={15}/></button>
      </div>
    </section>

    if (step === 'assistant') return <section className="ln-fr-page" aria-labelledby="ln-fr-assistant-title">
      <span className="ln-fr-eyebrow"><Icon name="user" size={15}/>{t('第一个助手')}</span>
      <h1 id="ln-fr-assistant-title">{t('从 {0} 开始', assistantName)}</h1>
      <p className="ln-fr-lead">{t('LOOM 会把 Pi 和你刚选的模型绑定到这个内置主助手，不复制预设团队。')}</p>
      <div className="ln-fr-assistant-card">
        <span className="ln-fr-assistant-mark">Pi</span>
        <div><strong>{assistantName}</strong><p>{t('内置主助手 · Pi Coding Agent')}</p><small>{modelId.trim() || DEFAULT_MODEL}</small></div>
        <Icon name="check" size={19}/>
      </div>
      <div className="ln-fr-actions">
        <button type="button" className="ln-fr-secondary" disabled={busy !== null} onClick={() => setStep('connect')}>{t('返回')}</button>
        <button type="button" className="ln-fr-primary" disabled={busy !== null || !connectionSaved} onClick={() => setStep('message')}>{t('确认助手')}<Icon name="right" size={15}/></button>
      </div>
    </section>

    return <section className="ln-fr-page" aria-labelledby="ln-fr-message-title">
      <span className="ln-fr-eyebrow"><Icon name="chat" size={15}/>{t('第一条消息')}</span>
      <h1 id="ln-fr-message-title">{t('把第一句话交给它')}</h1>
      <p className="ln-fr-lead">{t('点击发送后，LOOM 会创建「{0}」，配置助手，并真实发出这条消息。', t(FIRST_RUN_CAMP_TITLE))}</p>
      <label className="ln-fr-message-box">{t('第一条消息')}
        <textarea value={message} disabled={busy !== null} rows={6} onChange={event => setMessageDraft(event.target.value)}/>
      </label>
      <div className="ln-fr-actions">
        <button type="button" className="ln-fr-secondary" disabled={busy !== null || Boolean(snapshot.provisioning)} onClick={() => setStep('assistant')}>{t('返回')}</button>
        <button type="button" className="ln-fr-primary" disabled={busy !== null || !message.trim()} onClick={() => void finish()}>{busy === 'finish' ? t('正在创建并发送…') : t('发送并进入 LOOM')}<Icon name="right" size={15}/></button>
      </div>
    </section>
  }, [step, assistantName, api, baseUrl, modelId, apiKey, busy, canSaveConnection, connectionSaved, keyHint, message, snapshot.provisioning, desktop.onboarding, t])

  return <div className="ln-app ln-first-run" data-theme={theme}>
    <main className="ln-fr-stage">
      <aside className="ln-fr-progress" aria-label={t('首次引导进度')}>
        <div className="ln-fr-brand"><span className="ln-fr-orb"><LoomMark/></span><strong>LOOM</strong></div>
        {STEPS.map((item, index) => <div key={item.id} className={`ln-fr-step ${index === stepIndex(step) ? 'is-current' : index < stepIndex(step) ? 'is-done' : ''}`}>
          <i>{index < stepIndex(step) ? <Icon name="check" size={12}/> : index + 1}</i><span>{t(item.label)}</span>
        </div>)}
      </aside>
      <div className="ln-fr-card">
        {content}
        {error && <p className="ln-fr-error" role="alert">{error}</p>}
      </div>
    </main>
  </div>
}
