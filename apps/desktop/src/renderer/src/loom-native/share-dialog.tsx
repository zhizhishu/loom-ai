// 分享弹窗与端口（线 S·S2）。交互状态机抄自 mikka-current@1cdc4575
// components/artifacts/artifact-share.tsx:16-101：创建失败 / 复制失败 / 停止未确认互相分开，
// 停止结果不明时提供「重新检查」读回真实状态，绝不把未知当成功。
// 过期档位与副本分享是 LOOM 新增（附录 R 标注「无参考」）；来源一律用既有授权类型
// OpenFilePreviewRequest（不收裸路径），副本模式可在会话工作区里换选文件或目录。
// 后端列表不回显来源（S1 合同）：所以「已有分享」只按 id 核对——重开弹窗时对记忆里的
// 链接按 id 重读一次列表，已撤销/已过期/查无此条就清掉缓存链接，绝不再展示旧地址。
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { ChoiceMenu, SurfaceDialog } from './Controls'
import { Icon } from './icons'
import { readErrorMessage } from '../error-message'
import { uiAttribute, useUiText } from '../interface-language'
import { writeClipboardText } from '../clipboard'
import { workspaceTreeLoader, type WorkspaceTreeModel } from '../WorkspaceProjectTree'
import {
  absoluteShareUrl, forgetShareCreation, rememberedShareCreation, rememberShareCreation,
  shareSourceMode, shareStatus, stableSourceKey,
  type ShareCreation, type ShareExpiryDays, type ShareSource, type SharesApi,
} from '../../../../../web/src/shares-client'
import './shares.css'

/** 打开弹窗的一次请求：来源是既有授权类型，title 是入口处已知的人话名字。 */
export interface ShareDialogRequest {
  source: ShareSource
  title: string
  mode: 'artifact' | 'copy'
  /** 副本模式里「换个文件或目录」要用的会话工作区；成果分享不需要。 */
  threadId?: string
}

const SharePortContext = createContext<SharesApi | null>(null)
const ShareOpenContext = createContext<((request: ShareDialogRequest) => void) | null>(null)

/** 深层组件（成果浮层、附件卡）用这个拿端口；端口不存在时分享入口一律不画。 */
export function useSharePort(): SharesApi | null {
  return useContext(SharePortContext)
}

export function useOpenShareDialog(): ((request: ShareDialogRequest) => void) | null {
  return useContext(ShareOpenContext)
}

/**
 * 端口提供者：LoomApp 挂一次。端口为 null（桌面版）时只透传 children，不注册打开回调，
 * 分享入口自然隐藏；弹窗实例全应用只有这一份，入口只负责调用 `open`。
 */
export function SharePortProvider({ port, theme, children }: {
  port: SharesApi | null
  theme: 'day' | 'night'
  children: ReactNode
}): React.JSX.Element {
  const [request, setRequest] = useState<ShareDialogRequest | null>(null)
  // 端口换了（重新登录/换绑/登出）就关掉旧弹窗：请求目标属于上一个会话。
  useEffect(() => { setRequest(null) }, [port])
  const open = (next: ShareDialogRequest): void => setRequest(next)
  return <SharePortContext.Provider value={port}>
    <ShareOpenContext.Provider value={port === null ? null : open}>
      {children}
      {port !== null && request !== null
        && <ShareDialog key={`${shareSourceMode(request.source)}:${stableSourceKey(request.source)}`}
          port={port} request={request} theme={theme} onClose={() => setRequest(null)} />}
    </ShareOpenContext.Provider>
  </SharePortContext.Provider>
}

/** 弹窗状态机（照 mikka artifact-share.tsx:17 的五态，加「已停止」后的可重建）。 */
type DialogMode = 'idle' | 'create-failed' | 'copy-failed' | 'stop-unconfirmed' | 'stopped'

function expiryFromChoice(value: string): ShareExpiryDays {
  if (value === 'never') return null
  const days = Number(value)
  return days === 1 || days === 7 || days === 30 ? days : null
}

/** 快照选择器选中后的显示名：取相对路径最后一段；选的是工作区根就直说（根入口当前不可选，防御保留）。 */
function pickedSourceTitle(source: ShareSource, fallback: string): string {
  if (source.kind === 'camp_workspace') {
    const trimmed = source.rawReference.replace(/\/+$/, '')
    const cut = trimmed.lastIndexOf('/')
    const name = cut < 0 ? trimmed : trimmed.slice(cut + 1)
    return name === '' ? uiAttribute('工作区根目录') : name
  }
  return fallback
}

function ShareDialog({ port, request, theme, onClose }: {
  port: SharesApi
  request: ShareDialogRequest
  theme: 'day' | 'night'
  onClose(): void
}): React.JSX.Element {
  const t = useUiText()
  const [source, setSource] = useState<ShareSource>(request.source)
  const [title, setTitle] = useState(request.title)
  // 链接记忆按端口隔离（WeakMap）：同一次登录会话内复用同一次创建，换账号后不可达。
  const [creation, setCreation] = useState<ShareCreation | null>(() => rememberedShareCreation(port, request.source))
  // 记忆链接先核对再展示：pending = 正在读列表；unknown = 读失败（给重试，不给旧链接）；
  // ok = 已按 id 对过表确认有效。刚创建的当场可信（ok）。
  const [check, setCheck] = useState<'pending' | 'ok' | 'unknown'>(
    () => rememberedShareCreation(port, request.source) !== null ? 'pending' : 'ok')
  const [expiry, setExpiry] = useState<ShareExpiryDays>(7)
  const [mode, setMode] = useState<DialogMode>('idle')
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  // 挂载（或换目标载入记忆链接）时按 id 对一次表：撤销/过期/查无此条 → 清缓存链接，不展示旧地址；
  // 读列表失败 = 状态未知，只标记 unknown 并给重试，绝不把读不到当有效。
  useEffect(() => {
    if (creation === null || check !== 'pending') return
    let live = true
    void port.list().then(rows => {
      if (!live) return
      const row = rows.find(item => item.id === creation.share.id) ?? null
      if (row !== null && shareStatus(row, Date.now()) === 'active') {
        setCreation({ share: row, url: creation.url })
        setCheck('ok')
      } else {
        forgetShareCreation(port, source)
        setCreation(null)
        setCheck('ok')
        setMode(row !== null && row.revokedAt !== null ? 'stopped' : 'idle')
      }
    }).catch(() => { if (live) setCheck('unknown') })
    return () => { live = false }
  }, [creation, check, port, source])

  const create = async (): Promise<void> => {
    if (busy) return
    setBusy(true); setMode('idle'); setNotice(null)
    try {
      const next = shareSourceMode(source) === 'artifact'
        ? await port.create(source, expiry)
        : await port.createCopy(source, expiry)
      rememberShareCreation(port, source, next)
      if (!mounted.current) return
      setCreation(next); setCheck('ok')
      const copied = await writeClipboardText(absoluteShareUrl(next.url, window.location.origin))
      if (!copied) setMode('copy-failed')
      else setNotice(t('已复制'))
    } catch (error) {
      setMode('create-failed')
      setNotice(readErrorMessage(error, t('链接创建失败，请重试。')))
    } finally {
      setBusy(false)
    }
  }

  const copyAgain = async (): Promise<void> => {
    // 停止结果未知时不允许被复制动作「洗白」成正常态（照 mikka：未知态不展示链接、不重置状态）。
    if (busy || creation === null || mode === 'stop-unconfirmed' || mode === 'stopped') return
    setBusy(true)
    try {
      const copied = await writeClipboardText(absoluteShareUrl(creation.url, window.location.origin))
      setMode(copied ? 'idle' : 'copy-failed')
      setNotice(copied ? t('已复制') : null)
    } finally {
      setBusy(false)
    }
  }

  const stop = async (): Promise<void> => {
    if (busy || creation === null) return
    setBusy(true); setMode('idle'); setNotice(null)
    try {
      await port.revoke(creation.share.id)
      forgetShareCreation(port, source)
      setCreation(null)
      setMode('stopped')
    } catch (error) {
      // 请求失败不代表什么都没发生：保持未确认态，用「重新检查」读回真实状态。
      setMode('stop-unconfirmed')
      setNotice(readErrorMessage(error, t('停止结果还没确认，请重新检查。')))
    } finally {
      setBusy(false)
    }
  }

  const recheck = async (): Promise<void> => {
    if (busy || creation === null) return
    setBusy(true)
    try {
      const rows = await port.list()
      const row = rows.find(item => item.id === creation.share.id) ?? null
      if (row !== null && shareStatus(row, Date.now()) === 'active') {
        setCreation({ share: row, url: creation.url })
        setMode('idle'); setNotice(t('分享仍然有效。'))
      } else {
        forgetShareCreation(port, source)
        setCreation(null)
        setMode('stopped')
      }
    } catch {
      // 连真实状态都读不回来：保持未确认，不当作已停止。
      setNotice(t('暂时读不到分享状态，请稍后重新检查。'))
    } finally {
      setBusy(false)
    }
  }

  const link = creation?.url ?? null
  // 链接只在核对为有效、且不在停止未确认/已停止态时展示（照 mikka artifact-share 的 showLink）。
  const showLink = link !== null && check === 'ok' && mode !== 'stop-unconfirmed' && mode !== 'stopped'
  const showCreate = creation === null && mode !== 'stop-unconfirmed'
  return <SurfaceDialog open theme={theme} onClose={onClose}
    title={shareSourceMode(source) === 'artifact' ? t('分享成果') : t('分享文件')}
    description={title} className="ln-share-dialog">
    <div className="ln-share-body">
      <p className="ln-share-mode" data-mode={shareSourceMode(source)}>
        {shareSourceMode(source) === 'artifact'
          ? t('成果分享：链接始终显示最新版本。')
          : t('副本分享：链接固定为分享那一刻的内容，之后对原件的修改不会影响副本。')}
      </p>
      {shareSourceMode(source) === 'copy' && request.threadId !== undefined && <>
        <div className="ln-share-target">
          <span className="ln-share-target-label">{t('当前目标')}</span>
          <span className="ln-share-target-name">{title}</span>
          <button type="button" className="ln-action" disabled={busy} onClick={() => setPicking(value => !value)}>
            {picking ? t('收起选择') : t('换个文件或目录')}
          </button>
        </div>
        {picking && <SnapshotPicker threadId={request.threadId} disabled={busy} onPicked={next => {
          // 创建进行中不接受换目标：响应回来只会落到发起时的那个来源上。
          if (busy) return
          setSource(next); setPicking(false)
          // 换目标：显示名跟着新目标走；载入记忆链接后先核对（pending）再展示。
          const remembered = rememberedShareCreation(port, next)
          setCreation(remembered)
          setCheck(remembered !== null ? 'pending' : 'ok')
          setTitle(pickedSourceTitle(next, request.title))
          setMode('idle'); setNotice(null)
        }} />}
      </>}
      {showLink && <div className="ln-share-link">
        <input readOnly value={absoluteShareUrl(link, window.location.origin)}
          data-testid="share-link" aria-label={t('分享链接')}
          onFocus={event => event.currentTarget.select()} />
        <button type="button" className="ln-action" disabled={busy} onClick={() => { void copyAgain() }}>{t('复制链接')}</button>
      </div>}
      {showLink && <p className="ln-share-hint">{t('请保存好链接。退出账号或刷新页面后，这里无法找回原链接。')}</p>}
      {creation !== null && check === 'pending' && <p className="ln-share-hint" role="status">{t('正在核对分享状态…')}</p>}
      {creation !== null && check === 'unknown' && <div className="ln-share-state" role="alert">
        <p>{t('暂时读不到分享状态，请稍后重新检查。')}</p>
        <div className="ln-share-actions">
          <button type="button" className="ln-action" onClick={() => setCheck('pending')}>{t('重新检查')}</button>
        </div>
      </div>}
      {mode === 'copy-failed' && <p className="ln-share-hint" role="status">{t('未能复制，请选中链接手动复制。')}</p>}
      {showCreate && <div className="ln-share-expiry">
        <span className="ln-share-target-label">{t('有效期')}</span>
        <ChoiceMenu disabled={busy} value={expiry === null ? 'never' : String(expiry)}
          choices={[
            { value: '1', label: t('1 天后失效') },
            { value: '7', label: t('7 天后失效') },
            { value: '30', label: t('30 天后失效') },
            { value: 'never', label: t('永不过期') },
          ]}
          onChange={value => setExpiry(expiryFromChoice(value))} label={t('有效期')} theme={theme}
          testId="share-expiry" />
      </div>}
      {mode === 'stopped' && <p className="ln-share-hint" role="status" data-testid="share-stopped">{t('分享已停止。')}</p>}
      {mode === 'stop-unconfirmed' && <div className="ln-share-state" role="alert">
        <p>{notice ?? t('停止结果还没确认，请重新检查。')}</p>
        <div className="ln-share-actions">
          <button type="button" className="ln-action" disabled={busy} onClick={() => { void recheck() }}>{t('重新检查')}</button>
          <button type="button" className="ln-action" disabled={busy} onClick={() => { void stop() }}>{t('重试停止')}</button>
        </div>
      </div>}
      {mode === 'create-failed' && notice !== null && <p className="ln-share-error" role="alert">{notice}</p>}
      {notice !== null && mode === 'idle' && <p className="ln-share-hint" role="status">{notice}</p>}
      {/* 停止按钮跟已核对的有效链接同在：刚创建完也能立刻停，不等关开弹窗。 */}
      {creation !== null && check === 'ok' && mode !== 'stop-unconfirmed' && <div className="ln-share-actions">
        <button type="button" className="ln-action" disabled={busy} data-testid="share-stop"
          onClick={() => { void stop() }}>{t('停止分享')}</button>
      </div>}
      {showCreate && <div className="ln-share-actions">
        <button type="button" className="ln-action is-primary" disabled={busy} data-testid="share-create"
          onClick={() => { void create() }}>{busy ? t('正在创建…') : t('创建链接')}</button>
      </div>}
    </div>
  </SurfaceDialog>
}

function parentOf(relative: string): string {
  const withoutTrailing = relative.endsWith('/') ? relative.slice(0, -1) : relative
  const cut = withoutTrailing.lastIndexOf('/')
  return cut < 0 ? '' : withoutTrailing.slice(0, cut + 1)
}

/** 副本快照选择器：在会话工作区里选一个文件或目录；来源用 camp_workspace 授权引用，不收裸路径。
 *  busy（创建进行中）时全部选择动作禁用：响应只会落到发起时的那个来源上。 */
function SnapshotPicker({ threadId, disabled, onPicked }: {
  threadId: string
  disabled: boolean
  onPicked(source: ShareSource): void
}): React.JSX.Element {
  const t = useUiText()
  const [relative, setRelative] = useState('')
  const [model, setModel] = useState<WorkspaceTreeModel | null>(null)
  const [failed, setFailed] = useState(false)
  const [epoch, setEpoch] = useState(0)
  useEffect(() => {
    const loader = workspaceTreeLoader()
    if (loader === null) { setFailed(true); return }
    let live = true
    setModel(null); setFailed(false)
    void loader(threadId, relative)
      .then(next => { if (live) { setModel(next); setFailed(next === null) } })
      .catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [threadId, relative, epoch])
  const entries = model?.status === 'ready' ? model.entries : []
  return <div className="ln-share-picker" role="group" aria-label={t('选择文件或目录')} data-testid="share-picker">
    <div className="ln-share-picker-path">
      {relative !== '' && <button type="button" className="ln-action" disabled={disabled}
        onClick={() => setRelative(current => parentOf(current))}>{t('返回上一级')}</button>}
      <span className="ln-share-picker-cwd" data-testid="share-picker-cwd">
        {relative === '' ? t('工作区根目录') : relative}
      </span>
    </div>
    {failed || model?.status === 'error' || model?.status === 'offline' || model?.status === 'loading'
      ? <p className="ln-share-hint" role="alert">{model?.message ?? (model?.status === 'loading' ? t('请稍后刷新') : t('目录读取失败'))}
          <button type="button" className="ln-action" onClick={() => setEpoch(value => value + 1)}>{t('重试')}</button>
        </p>
      : model === null
        ? <p className="ln-share-hint" role="status">{t('正在读取目录…')}</p>
        : entries.length === 0
          ? <p className="ln-share-hint">{t('这里没有可选内容。')}</p>
          : <ul className="ln-share-picker-list">
              {entries.map(entry => <li key={entry.name}>
                <button type="button" className="ln-action ln-share-picker-entry" disabled={disabled} onClick={() => {
                  const path = `${relative}${entry.name}`
                  if (entry.kind === 'dir') setRelative(`${path}/`)
                  else onPicked({ kind: 'camp_workspace', threadId, rawReference: path })
                }}>
                  <Icon name={entry.kind === 'dir' ? 'files' : 'file'} size={14} />
                  <span>{entry.name}</span>
                </button>
              </li>)}
            </ul>}
    {relative !== '' && !failed && model?.relative === relative && (model.status === 'ready' || model.status === 'empty') && <button type="button" className="ln-action is-primary" disabled={disabled}
      onClick={() => onPicked({ kind: 'camp_workspace', threadId, rawReference: relative })}>
      {t('分享当前目录')}
    </button>}
  </div>
}
