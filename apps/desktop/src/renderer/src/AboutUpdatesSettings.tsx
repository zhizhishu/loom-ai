// 关于页重建出处（2026 设置页原生化，工兵 C；只能引用实测过的 SHA 与行号）：
// - PiBot@6741737b8c0f0bfc45b92f1dcb0bb4d074f28666 web/src/ClientUpdateSection.tsx:70-77（已读）：
//   当前版本 / 状态 / 新版本是三条独立事实行，任何一行读不到都不抹掉其它真实值；本文件沿用
//   该「只报事实、不造假」的排法。
// - PiBot@6741737b8c0f0bfc45b92f1dcb0bb4d074f28666 web/src/ClientUpdateProvider.tsx:139-162（已读）：
//   自动检查是默认关、由用户开关控制的定期 check，不是后台静默下载/安装。
// - mikka-current@250d245159ca82b8879ffa5fc7b0c5a2d78e2f1d components/settings/primitives.tsx:55-73,
//   75-106（已读）与 components/ui/switch.tsx:6-33（已读）：分区不自带页头，开关只画控件，
//   标题/说明留在设置行。
// 标签「自动检查更新」以及「版本信息读取失败」这一事实行：Mikka/PiBot 快照无上游对应，本仓自定。
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AppUpdateRelease, AppUpdateSnapshot } from '@contracts'
import { currentReleaseFromBundledSources } from '../../shared/app-current-release'
import { displayReleaseNotes } from './release-notes-display'
import { SafeMarkdown } from './SafeMarkdown'
import { SettingRow, SettingsSection, SettingSwitch } from './loom-native/SettingsPrimitives'
import { LoomMark } from './loom-native/Avatar'
import { FormMessage } from './loom-native/Controls'
import type { AppUpdateActionError, AppUpdatesController } from './useAppUpdates'
import { UiText, uiAttribute, useInterfaceLanguage } from './interface-language'
import './loom-native/settings-page.css'
import './about-updates-settings.css'

export function AboutUpdatesSettings({
  updates
}: {
  updates: AppUpdatesController
}): React.JSX.Element {
  return (
    <AboutUpdatesSettingsView
      snapshot={updates.snapshot}
      canUpdate
      loading={updates.loading}
      loadError={updates.loadError}
      actionError={updates.actionError}
      onCheck={() => void updates.check()}
      onSetAutoCheck={updates.setAutoCheck}
      onDownload={() => void updates.download()}
      onInstall={() => void updates.install()}
      onDismissPrompt={updates.dismissPrompt}
    />
  )
}

export function AboutUpdatesSettingsView({
  snapshot,
  canUpdate,
  loading,
  loadError,
  actionError,
  onCheck,
  onDownload,
  onInstall,
  onDismissPrompt,
  onSetAutoCheck,
  onRetryRead,
  versionReadFailed = false,
  product = 'desktop',
  readOnly = false,
  webBuildCommit
}: {
  snapshot: AppUpdateSnapshot | null
  canUpdate: boolean
  loading: boolean
  loadError: boolean
  actionError: AppUpdateActionError
  onCheck(): void
  onDownload(): void
  onInstall(): void
  onDismissPrompt?(promptId: string): Promise<boolean>
  onSetAutoCheck?(enabled: boolean): Promise<boolean>
  /** 真正重读版本的入口：读 `app.info`，不是 `updates.check()`（读失败时唯一诚实的重试）。 */
  onRetryRead?(): void
  /** `app.info` 读失败：与「更新状态读取失败」（loadError）是两件事，不影响后者是否上报。 */
  versionReadFailed?: boolean
  product?: 'desktop' | 'server'
  readOnly?: boolean
  /** Web UI build commit (8 hex) injected at build time; only shown beside the Server version. */
  webBuildCommit?: string | null
}): React.JSX.Element {
  const language = useInterfaceLanguage()
  const webCommit = product === 'server'
    ? resolveWebBuildCommit(webBuildCommit === undefined ? injectedWebBuildCommit() : webBuildCommit)
    : null
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const changeAutoCheck = async (enabled: boolean) => {
    if (!onSetAutoCheck || saving) return
    setSaving(true)
    try { setSaveError(!await onSetAutoCheck(enabled)) }
    catch { setSaveError(true) }
    finally { setSaving(false) }
  }
  const [showCurrentForVersion, setShowCurrentForVersion] = useState<string | null>(null)
  const availableTabRef = useRef<HTMLButtonElement>(null)
  const currentTabRef = useRef<HTMLButtonElement>(null)
  const presentation = product === 'server' && snapshot?.failureReason === 'restart_unconfirmed'
    ? { tone: 'error', title:uiAttribute("还没确认服务器是否已重新连接"), detail:uiAttribute("请重试连接，仍然连不上时检查服务器所在的电脑") }
    : updatePresentation(snapshot, loading, loadError, actionError, canUpdate)
  const primaryAction = updatePrimaryAction(snapshot, loading, canUpdate)
  const availableRelease = snapshot?.availableRelease ?? null
  const currentVersion = snapshot?.currentVersion ?? ''
  const matchedCurrentRelease = snapshot?.currentRelease
    && sameVersion(snapshot.currentRelease.version, currentVersion)
    && (product === 'desktop' || displayReleaseNotes(snapshot.currentRelease, language) !== null)
    ? snapshot.currentRelease
    : null
  const currentRelease = matchedCurrentRelease
    ?? (snapshot && product === 'desktop'
      ? currentReleaseFromBundledSources(snapshot.currentVersion, null)
      : null)
  const showCurrent = currentRelease !== null && (!availableRelease || showCurrentForVersion === availableRelease.version)
  const versionOnlyRetry = product === 'server' && snapshot === null && !canUpdate && !loadError && !loading
  const release = showCurrent ? currentRelease : availableRelease
  const busy = isOperationBusy(snapshot?.status)
  const detail = presentation.tone !== 'error' && product === 'server' && snapshot?.status === 'installing'
    ? uiAttribute('服务器正在重启，页面会自动重连')
    : presentation.detail
  const downloading = snapshot?.status === 'downloading'
  const progress = downloading ? snapshot.downloadPercent ?? 0 : 0
  const showManualCheck = primaryAction.kind !== 'check'
  const showFallback = snapshot?.status === 'download_failed'
    || (snapshot?.status === 'check_failed' && snapshot.failureReason === 'updater_unavailable')
  const officialReleasesUrl = product === 'server'
    ? availableRelease
      ? `https://github.com/zhizhishu/loom-ai/releases/tag/${['0.4.0', '0.4.1'].includes(availableRelease.version) ? 'server-v' : 'v'}${encodeURIComponent(availableRelease.version)}`
      : 'https://github.com/zhizhishu/loom-ai/releases'
    : 'https://github.com/zhizhishu/loom-ai/releases/latest'

  useEffect(() => {
    setShowCurrentForVersion(null)
  }, [availableRelease?.version])

  useEffect(() => {
    const prompt = snapshot?.pendingPrompt
    if (!prompt || !onDismissPrompt || showCurrent || availableRelease?.version !== prompt.version) return undefined
    let secondFrame = 0
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        const section = document.querySelector<HTMLElement>('.about-release-section')
        if (section?.dataset.appUpdateReleaseVersion === prompt.version) {
          void onDismissPrompt(prompt.id)
        }
      })
    })
    return () => {
      window.cancelAnimationFrame(firstFrame)
      if (secondFrame) window.cancelAnimationFrame(secondFrame)
    }
  }, [snapshot?.pendingPrompt?.id, availableRelease?.version, showCurrent, onDismissPrompt])

  const selectRelease = (target: 'available' | 'current'): void => {
    if (!availableRelease) return
    setShowCurrentForVersion(target === 'current' ? availableRelease.version : null)
    const tabRef = target === 'current' ? currentTabRef : availableTabRef
    tabRef.current?.focus()
  }

  const onReleaseTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    target: 'available' | 'current'
  ): void => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      selectRelease(target === 'available' ? 'current' : 'available')
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      selectRelease(event.key === 'Home' ? 'available' : 'current')
    }
  }

  const runPrimary = (): void => {
    if (primaryAction.kind === 'download') onDownload()
    else if (primaryAction.kind === 'install') onInstall()
    else onCheck()
  }

  return (
    <div className="about-updates-settings" data-update-read-only={readOnly}>
      <div className="about-updates-body">
        <section className="ln-settings-rows ln-settings-inset" aria-label={uiAttribute("版本与更新")}>
          {/* 标识行只写产品名和真实版本：页头（分区标题）由设置页负责，这里不再画自己的 h1。 */}
          <div className="about-updates-topline">
            <div className="about-identity">
              {/* 品牌标识与 Sidebar 同源：loom-native Avatar.tsx:14 LoomMark（用户选定资产 loom-brand-user-approved-256.webp）。 */}
              <LoomMark />
              <div>
                <strong>LOOM{product === 'server' ? ' Server' : ''}</strong>
                <p><UiText zh={"当前版本 "} /><span data-installed-version>{snapshot?.currentVersion.trim() ? displayVersion(snapshot.currentVersion) : loading ? uiAttribute("读取中…") : uiAttribute("版本未知")}</span>{webCommit && <span data-web-build-commit={webCommit}> · <UiText zh={"网页构建"} /> {webCommit}</span>}</p>
              </div>
            </div>
            {!readOnly && !versionOnlyRetry && <div className="about-update-actions">
              {showManualCheck && (
                <button className="ln-action" type="button" disabled={!canUpdate || busy} onClick={onCheck}>
                  <UiText zh={"重新检查"} />
                </button>
              )}
              <button
                className="ln-action is-primary"
                type="button"
                disabled={primaryAction.disabled}
                aria-busy={busy || undefined}
                aria-describedby="about-update-status"
                onClick={runPrimary}
              >
                {busy && <span className="about-update-spinner" aria-hidden="true" />}
                {primaryAction.label}
              </button>
            </div>}
          </div>

          {/* 只读宿主（没有更新桥接）也必须能看见「版本读不到」：错误块不因 readOnly 消失，
              但只给重读入口，绝不给下载/安装/自动检查等更新动作。读取中先收起来，成功/失败各归各位。 */}
          {/* 版本读取失败与只读无关：三种宿主形态都如实显示 + 真实重试；只读仍不出现更新动作。 */}
          {versionReadFailed && !loading && <AboutReadError onRetry={onRetryRead}/>}

          {!readOnly && !versionOnlyRetry && <>
            <div
              id="about-update-status"
              className={`about-update-status is-${presentation.tone}`}
              data-update-status={snapshot?.status ?? 'unavailable'}
              role={presentation.tone === 'error' ? 'alert' : 'status'}
              aria-live="polite"
              aria-atomic="true"
            >
              <UpdateStatusIcon tone={presentation.tone} busy={busy} />
              <div><strong>{presentation.title}</strong>{detail && <p>{detail}</p>}</div>
            </div>
            {downloading && (
              <div className="about-download-progress" aria-label={uiAttribute("更新下载进度")}>
                <div className="about-download-progress-heading">
                  <span>{formatTransfer(snapshot.transferredBytes, snapshot.totalBytes)}</span>
                  <strong>{formatPercent(progress)}</strong>
                </div>
                <progress max="100" value={progress} aria-label={uiAttribute("已下载 {0}", formatPercent(progress))} />
                <span className="about-download-speed">{formatSpeed(snapshot.bytesPerSecond)}</span>
              </div>
            )}
            {showFallback && (
              <div className="about-update-fallback">
                <a href={officialReleasesUrl} target="_blank" rel="noreferrer noopener"><UiText zh={"官方下载页"} /></a>
                <a href="https://github.com/zhizhishu/loom-ai/issues" target="_blank" rel="noreferrer noopener"><UiText zh={"获取支持"} /></a>
              </div>
            )}
          </>}
        </section>

        {!readOnly && !versionOnlyRetry && <SettingsSection id="about-automatic-check" title={uiAttribute("自动检查")}>
          <SettingRow title={uiAttribute("自动检查更新")} description={uiAttribute("自动检查新版本，下载与安装由你决定。")}>
            <UpdateCheckControls autoCheck={snapshot?.autoCheck}
              disabled={typeof snapshot?.autoCheck !== 'boolean' || !onSetAutoCheck}
              busy={saving}
              onSetAutoCheck={changeAutoCheck}/>
          </SettingRow>
          {(saveError || actionError === 'save') && <FormMessage error><UiText zh="自动检查设置保存失败，请重试" /></FormMessage>}
        </SettingsSection>}

        {release && (
          <section
            className="ln-settings-rows ln-settings-inset about-release-section"
            aria-labelledby="about-release-notes-heading"
            data-app-update-release-version={release.version}
          >
            <div className="ln-panel-title about-release-heading">
              <h2 className="ln-settings-section-title" id="about-release-notes-heading" tabIndex={-1}><UiText zh={"更新日志"} /></h2>
              {availableRelease && currentRelease ? <div className="about-release-tabs" role="tablist" aria-label={uiAttribute("日志版本")}>
                <button ref={availableTabRef} type="button" role="tab" id="about-release-tab-available"
                  aria-controls="about-release-panel-available" aria-selected={!showCurrent} tabIndex={showCurrent ? -1 : 0}
                  data-app-update-release-tab="available"
                  onClick={() => selectRelease('available')}
                  onKeyDown={(event) => onReleaseTabKeyDown(event, 'available')}>
                  <UiText zh={"新版本"} /> <span>{displayVersion(availableRelease.version, 'release')}</span>
                </button>
                <button ref={currentTabRef} type="button" role="tab" id="about-release-tab-current"
                  aria-controls="about-release-panel-current" aria-selected={showCurrent} tabIndex={showCurrent ? 0 : -1}
                  data-app-update-release-tab="current"
                  onClick={() => selectRelease('current')}
                  onKeyDown={(event) => onReleaseTabKeyDown(event, 'current')}>
                  <UiText zh={"当前版本"} /> <span>{displayVersion(currentRelease?.version ?? snapshot?.currentVersion ?? '')}</span>
                </button>
              </div> : <span className="about-release-version">{displayVersion(release.version, showCurrent ? 'current' : 'release')}</span>}
            </div>
            {availableRelease && currentRelease ? <>
              <div id="about-release-panel-available" role="tabpanel" aria-labelledby="about-release-tab-available"
                className="about-release-panel" hidden={showCurrent}>
                <ReleaseNotesBody release={availableRelease} installed={false} />
              </div>
              <div id="about-release-panel-current" role="tabpanel" aria-labelledby="about-release-tab-current"
                className="about-release-panel" hidden={!showCurrent}>
                <ReleaseNotesBody release={currentRelease} installed />
              </div>
            </> : <ReleaseNotesBody release={release} installed={showCurrent} />}
          </section>
        )}

        {!readOnly && snapshot && (snapshot.checkedAt || snapshot.lastSuccessfulCheckAt) && (
          <details className="ln-native-source about-history">
            <summary><UiText zh={"检查记录"} /></summary>
            <dl className="about-facts" aria-label={uiAttribute("更新检查记录")}>
              <div><dt><UiText zh={"本次检查"} /></dt><dd>{formatCheckAttempt(snapshot)}</dd></div>
              <div><dt><UiText zh={"上次成功"} /></dt><dd>{formatTimestamp(snapshot.lastSuccessfulCheckAt)}</dd></div>
              <div><dt><UiText zh={"更新来源"} /></dt><dd><UiText zh={"LOOM 的 GitHub 发布页"} /></dd></div>
            </dl>
          </details>
        )}
      </div>
    </div>
  )
}

/**
 * 版本读取失败是一条独立事实行，和「更新状态读取失败」互不吞并：
 * PiBot@6741737b8c0f0bfc45b92f1dcb0bb4d074f28666 `web/src/ClientUpdateSection.tsx:70-77`（已读）
 * 把当前版本与状态拆成两条事实行，读不到的那条只如实报读不到。这里只给「重读」入口，
 * 绝不给下载/安装/自动检查；desktopHosted / Server 有桥接 / Server 无桥接 三种形态共用。
 * （Mikka 快照无对应的「版本读取失败」实现，此行的措辞为本仓自定。）
 */
export function AboutReadError({ onRetry }: { onRetry?: () => void }): React.JSX.Element {
  return <div role="alert" data-update-read-error="true">
    <SettingRow title={uiAttribute("版本信息读取失败")} description={uiAttribute("暂时查不到当前版本，请重试")}>
      {onRetry && <button className="ln-action" type="button" onClick={onRetry}><UiText zh={"重试"} /></button>}
    </SettingRow>
  </div>
}

function ReleaseNotesBody({ release, installed }: {
  release: AppUpdateRelease
  installed: boolean
}): React.JSX.Element {
  const language = useInterfaceLanguage()
  const notes = useMemo(
    () => displayReleaseNotes(release, language),
    [release.version, release.releaseName, release.releaseNotes, language]
  )
  return <div className="about-release-body" data-notes-version={release.version}>
    <div className="about-release-header">
      <p>{release.releaseDate
        ? <><UiText zh={"发布日期："} /><time dateTime={release.releaseDate}>{formatReleaseDate(release.releaseDate)}</time></>
        : uiAttribute("发布日期暂未提供")}</p>
    </div>
    {notes
      ? <SafeMarkdown className="about-release-notes" rawHtmlPolicy="drop">{notes}</SafeMarkdown>
      : <p className="about-release-empty">{installed
        ? uiAttribute("这个版本没有附带更新日志")
        : uiAttribute("这个版本没有提供更新日志")}</p>}
  </div>
}

export function UpdateCheckControls({ autoCheck, disabled, busy = false, onSetAutoCheck }: {
  autoCheck: boolean | undefined
  disabled: boolean
  /** 这次开关正在保存：控件仍可聚焦，但不再接受第二次点击（SettingSwitch 的 busy）。 */
  busy?: boolean
  onSetAutoCheck(enabled: boolean): Promise<void>
}): React.JSX.Element {
  return <SettingSwitch checked={autoCheck === true} disabled={disabled} busy={busy}
    label={uiAttribute("自动检查更新")} onChange={(enabled) => { void onSetAutoCheck(enabled) }}/>
}

function injectedWebBuildCommit(): string | null {
  return typeof __LOOM_WEB_BUILD_COMMIT__ === 'string' ? __LOOM_WEB_BUILD_COMMIT__ : null
}

export function resolveWebBuildCommit(value: string | null | undefined): string | null {
  return typeof value === 'string' && /^[0-9a-f]{8}$/u.test(value) ? value : null
}

function sameVersion(left: string, right: string): boolean {
  const normalizedLeft = left.trim().replace(/^v/iu, '')
  const normalizedRight = right.trim().replace(/^v/iu, '')
  return normalizedLeft.length > 0 && normalizedLeft === normalizedRight
}

function updatePrimaryAction(
  snapshot: AppUpdateSnapshot | null,
  loading: boolean,
  canUpdate: boolean
): { kind: 'check' | 'download' | 'install'; label: string; disabled: boolean } {
  if (loading) return { kind: 'check', label:uiAttribute("读取中…"), disabled: true }
  if (!snapshot) return { kind: 'check', label:uiAttribute("重试"), disabled: !canUpdate }
  if (snapshot.failureReason === 'restart_unconfirmed') return { kind: 'check', label:uiAttribute("重试连接"), disabled: !canUpdate }
  switch (snapshot.status) {
    case 'checking':
      return { kind: 'check', label:uiAttribute("正在检查…"), disabled: true }
    case 'available':
      return { kind: 'download', label:uiAttribute("下载更新"), disabled: !canUpdate }
    case 'downloading':
      return {
        kind: 'download',
        label: uiAttribute("下载中…"),
        disabled: true
      }
    case 'ready_to_install':
      return { kind: 'install', label:uiAttribute("安装并重启"), disabled: !canUpdate }
    case 'installing':
      return { kind: 'install', label:uiAttribute("正在安装…"), disabled: true }
    case 'install_failed':
      return { kind: 'install', label:uiAttribute("重试安装"), disabled: !canUpdate }
    case 'download_failed':
      return { kind: 'download', label:uiAttribute("重试下载"), disabled: !canUpdate }
    case 'up_to_date':
      return { kind: 'check', label:uiAttribute("重新检查"), disabled: !canUpdate }
    case 'check_failed':
      return { kind: 'check', label:uiAttribute("重新检查"), disabled: !canUpdate }
    case 'idle':
      return { kind: 'check', label:uiAttribute("检查更新"), disabled: !canUpdate }
  }
}

function updatePresentation(
  snapshot: AppUpdateSnapshot | null,
  loading: boolean,
  loadError: boolean,
  actionError: AppUpdateActionError,
  canUpdate: boolean
): {
  tone: 'neutral' | 'info' | 'success' | 'attention' | 'error'
  pageLabel: string
  title: string
  detail: string
} {
  if (loading) return {
    tone: 'neutral', pageLabel:uiAttribute("读取中"), title:uiAttribute("正在读取当前版本"), detail:uiAttribute("还没开始检查更新")
  }
  if (loadError || !snapshot) {
    if (!snapshot && !loadError && !canUpdate) return {
      tone: 'neutral', pageLabel:uiAttribute("尚未检查"), title:uiAttribute("尚未检查更新"), detail: ''
    }
    return {
      tone: 'error',
      pageLabel:uiAttribute("读取失败"),
      title:uiAttribute("无法读取更新状态"),
      detail: canUpdate ?uiAttribute("请重试检查更新") :uiAttribute("请重新打开这个页面再试")
    }
  }
  if (actionError === 'check' || actionError === 'download' || actionError === 'install') return {
    tone: 'error',
    pageLabel:uiAttribute("操作未完成"),
    title: actionError === 'download'
      ?uiAttribute("还没确认下载是否开始")
      : actionError === 'install'
        ?uiAttribute("还没确认安装是否开始")
        :uiAttribute("更新操作未完成"),
    detail:uiAttribute("版本信息和应用状态已保留，请重试")
  }
  switch (snapshot.status) {
    case 'idle':
      return {
        tone: 'neutral', pageLabel:uiAttribute("尚未检查"), title:uiAttribute("尚未检查更新"),
        detail: ''
      }
    case 'checking':
      return {
        tone: 'info', pageLabel:uiAttribute("检查中"), title: snapshot.availableRelease
          ? uiAttribute("正在检查更新 · 上次发现 {0}", displayRelease(snapshot))
          : uiAttribute("正在检查更新"),
        detail: ''
      }
    case 'available':
      return {
        tone: 'attention', pageLabel:uiAttribute("更新可用"), title: uiAttribute("新版本 {0} 可用", displayRelease(snapshot)),
        detail: ''
      }
    case 'downloading':
      return {
        tone: 'info', pageLabel:uiAttribute("下载中"), title: uiAttribute("正在下载 {0}", String(displayRelease(snapshot))),
        detail: ''
      }
    case 'ready_to_install':
      return {
        tone: 'success', pageLabel:uiAttribute("可安装"), title: uiAttribute("{0} 已下载", displayRelease(snapshot)),
        detail: ''
      }
    case 'installing':
      return {
        tone: 'info', pageLabel:uiAttribute("正在重启"), title:uiAttribute("正在准备安装更新"),
        detail:uiAttribute("正在停止当前任务，随后安装更新并重启")
      }
    case 'up_to_date':
      return {
        tone: 'success', pageLabel:uiAttribute("已是最新"), title:uiAttribute("当前已是最新版本"),
        detail: ''
      }
    case 'check_failed':
      return checkFailure(snapshot)
    case 'download_failed':
      return {
        tone: 'error', pageLabel:uiAttribute("下载失败"), title:uiAttribute("更新下载中断"),
        detail:uiAttribute("新版本信息已保留，可以重新下载")
      }
    case 'install_failed':
      return {
        tone: 'error', pageLabel:uiAttribute("安装失败"), title:uiAttribute("更新未能开始安装"),
        detail:uiAttribute("仍可使用当前版本，也可以重试安装")
      }
  }
}

function checkFailure(snapshot: AppUpdateSnapshot): {
  tone: 'error'
  pageLabel: string
  title: string
  detail: string
} {
  if (snapshot.failureReason === 'release_unpublished') return {
    tone: 'error', pageLabel:uiAttribute("尚未发布"), title:uiAttribute("服务器版暂无正式更新"),
    detail:uiAttribute("安装包还没发布，请稍后再检查")
  }
  if (snapshot.failureReason === 'install_failed') return {
    tone: 'error', pageLabel:uiAttribute("安装未完成"), title:uiAttribute("上次更新未完成"),
    detail: uiAttribute("仍在使用 {0}，可以重新检查更新", String(displayVersion(snapshot.currentVersion)))
  }
  const retained = snapshot.availableRelease
    ? uiAttribute("已保留 {0} 的版本信息", String(displayRelease(snapshot)))
    : ''
  if (snapshot.failureReason === 'network') {
    return {
      tone: 'error', pageLabel:uiAttribute("检查失败"), title:uiAttribute("无法连接更新服务"),
      detail: [uiAttribute("请检查网络后重试"), retained].filter(Boolean).join(' · ')
    }
  }
  if (snapshot.failureReason === 'invalid_release') {
    return {
      tone: 'error', pageLabel:uiAttribute("信息无效"), title:uiAttribute("发布信息暂不可用"),
      detail: [uiAttribute("LOOM 不会安装未经验证的更新，请稍后再检查"), retained].filter(Boolean).join(' · ')
    }
  }
  return {
    tone: 'error', pageLabel:uiAttribute("自动更新不可用"), title:uiAttribute("此版本无法使用自动更新"),
    detail: [uiAttribute("请到官方下载页手动更新"), retained].filter(Boolean).join(' · ')
  }
}

function UpdateStatusIcon({ tone, busy }: { tone: string; busy: boolean }): React.JSX.Element {
  return <svg className="about-update-status-icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
    {tone === 'error' ? <path d="M8 2 14 13H2ZM8 6v3m0 2h.01" />
      : tone === 'success' ? <path d="m3 8 3 3 7-7" />
        : busy ? <path d="M8 2a6 6 0 1 1-5.2 3M2 2v4h4" />
          : tone === 'attention' ? <path d="M8 2v8m0 0 3-3m-3 3L5 7M3 13h10" />
            : <><circle cx="8" cy="8" r="6" /><path d="M8 5v3l2 1" /></>}
  </svg>
}

function displayRelease(snapshot: AppUpdateSnapshot): string {
  return displayVersion(snapshot.availableRelease?.version ?? '', 'release')
}

/**
 * A version is only ever a real version. When the value is empty, say what is actually
 * missing instead of inventing a name: the installed version is unknown, while an empty
 * *release* version is just "the new version" (PiBot `ClientUpdateSection.tsx:62-70`
 * keeps 当前版本/新版本 as separate fact lines and never fills one in from the other).
 */
function displayVersion(value: string, empty: 'current' | 'release' = 'current'): string {
  const trimmed = value.trim().replace(/^v/i, '')
  if (trimmed) return `v${trimmed}`
  return empty === 'release' ? uiAttribute('新版本') : uiAttribute('版本未知')
}

function formatPercent(value: number): string {
  return `${Math.round(Math.min(100, Math.max(0, value)))}%`
}

function formatTransfer(transferred: number | null, total: number | null): string {
  if (transferred === null && total === null) return uiAttribute("正在准备下载…")
  if (total === null) return uiAttribute("已下载 {0}", String(formatBytes(transferred ?? 0)))
  return `${formatBytes(transferred ?? 0)} / ${formatBytes(total)}`
}

function formatSpeed(bytesPerSecond: number | null): string {
  return bytesPerSecond === null ?uiAttribute("正在计算速度…") : `${formatBytes(bytesPerSecond)}/s`
}

function formatBytes(bytes: number): string {
  const value = Math.max(0, bytes)
  if (value < 1024) return `${Math.round(value)} B`
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`
  return `${(value / 1024 ** 3).toFixed(1)} GB`
}

function formatReleaseDate(value: string): string {
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime())) return uiAttribute("日期暂不可用")
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: 'long', day: 'numeric'
  }).format(parsed)
}

function formatTimestamp(value: string | null): string {
  if (!value) return uiAttribute("尚无")
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime())) return uiAttribute("时间暂不可用")
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
  }).format(parsed)
}

function formatCheckAttempt(snapshot: AppUpdateSnapshot): string {
  const source = snapshot.lastCheckSource === 'startup'
    ?uiAttribute("启动时检查")
    : snapshot.lastCheckSource === 'interval'
      ?uiAttribute("定时检查")
      : snapshot.lastCheckSource === 'manual'
        ?uiAttribute("手动")
        :uiAttribute("来源未知")
  return `${formatTimestamp(snapshot.checkedAt)} · ${source}`
}

function isOperationBusy(status: AppUpdateSnapshot['status'] | undefined): boolean {
  return status === 'checking' || status === 'downloading' || status === 'installing'
}
