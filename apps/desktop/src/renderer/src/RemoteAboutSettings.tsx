// 远端/只读宿主上的「关于」：桌面宿主只读展示 app.info 的版本；Server 宿主把 Server 的更新快照
// 与本机 app.info 的真实版本合并（出处见 mergeServerUpdateSnapshot 的注释），不采用桌面安装包日志。
// 三种宿主形态都传同一份 bundled 发布源，是否采用始终由 app.info 的真实版本决定，不静态假装任何版本。
// PiBot@6741737b8c0f0bfc45b92f1dcb0bb4d074f28666 web/src/ClientUpdateSection.tsx:70-77（已读）：
// 当前版本/状态是独立事实行，一行读不到不抹掉另一行。
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type LazyExoticComponent } from 'react'
import type { AppUpdateSnapshot, AppUpdatesApi } from '@contracts'
import { useThreadClient } from './camp-client'
import { uiAttribute } from './interface-language'
import { useAppUpdates } from './useAppUpdates'
import { currentReleaseFromBundledSources, type BundledReleaseMetadata } from '../../shared/app-current-release'
import releaseNotes from '../../../../../build/release-notes.md?raw'
import releaseMetadata from '../../../../../build/release-metadata.json'

type AboutView = typeof import('./AboutUpdatesSettings').AboutUpdatesSettingsView
let cachedAbout: LazyExoticComponent<AboutView> | undefined
function loadAboutView() {
  return lazy<AboutView>(() => import('./AboutUpdatesSettings').then(module => ({ default: module.AboutUpdatesSettingsView }))
    .catch(error => { cachedAbout = undefined; throw error }))
}

export function RemoteAboutSettings({ updatesApi }: { updatesApi?: AppUpdatesApi }): React.JSX.Element {
  // SettingsPage's section boundary remounts this view on retry.
  const [AboutUpdatesSettingsView] = useState(() => cachedAbout ??= loadAboutView())
  const client = useThreadClient()
  const desktopHosted = Boolean(client.channels)
  const updates = useAppUpdates(desktopHosted ? null : updatesApi ?? null)
  const [current, setCurrent] = useState<AppUpdateSnapshot | null>(null)
  const [failed, setFailed] = useState(false)
  const [reading, setReading] = useState(true)
  // 只有最后一次读取能写回状态；卸载后任何回写都丢弃（和原先的 active 标志同一口径）。
  const generation = useRef(0)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const readInstalled = useCallback(async (): Promise<void> => {
    const ticket = ++generation.current
    setReading(true)
    try {
      const next = await readInstalledVersion(
        () => client.request<{ version: string }>('app.info'),
        desktopHosted ? { notes: releaseNotes, metadata: releaseMetadata } : {}
      )
      if (!mounted.current || ticket !== generation.current) return
      setCurrent(next)
      setFailed(false)
    } catch {
      // 读失败只标事实：保留上一次真实读到的版本，绝不用编造值填上。
      if (!mounted.current || ticket !== generation.current) return
      setFailed(true)
    } finally {
      if (mounted.current && ticket === generation.current) setReading(false)
    }
  }, [client, desktopHosted])
  useEffect(() => { void readInstalled() }, [readInstalled])
  const bridgeAvailable = updatesApi !== undefined
  const snapshot = desktopHosted ? current : mergeServerUpdateSnapshot(updates.snapshot, current, bridgeAvailable)
  // app.info 读取失败是独立事实：三种宿主形态都上报，绝不因为「没有更新桥接」被吞掉。
  const versionReadFailed = failed
  // loadError 只描述「更新状态」读不到，不含版本读取；两者互不覆盖。
  const loadError = desktopHosted ? false : bridgeAvailable && updates.loadError
  // 只读宿主的「重试」必须重读 app.info；desktopHosted 下 updates.check() 是空操作，不能接它。
  const retryRead = useCallback(() => { void readInstalled() }, [readInstalled])
  // 三形态的初读都以 app.info 为准：reading 未落定前不许把「版本未知/读取失败」当结论。
  const loading = remoteAboutLoading({ reading, desktopHosted, updatesLoading: updates.loading })
  return <Suspense fallback={<span role="status">{uiAttribute('正在加载…')}</span>}><AboutUpdatesSettingsView snapshot={snapshot} product={desktopHosted ? 'desktop' : 'server'} readOnly={desktopHosted}
    canUpdate={!desktopHosted && bridgeAvailable} loading={loading}
    loadError={loadError} actionError={desktopHosted ? null : updates.actionError}
    onRetryRead={retryRead}
    versionReadFailed={versionReadFailed}
    onSetAutoCheck={desktopHosted ? undefined : updates.setAutoCheck}
    onCheck={() => { void updates.check() }} onDownload={() => { void updates.download() }} onInstall={() => { void updates.install() }} /></Suspense>
}

/**
 * 只读宿主上「当前版本」的唯一读取入口：`app.info` 读失败就抛，由调用方如实显示错误并允许
 * 重试，绝不编造版本号（PiBot `ClientUpdateSection.tsx:70-77` 把当前版本与状态拆成独立事实行）。
 * 复用方式：同一个函数挂载时读一次、用户点「重试」时再读一次，读到的永远是同一个形状。
 * `bundled` 只由桌面宿主传入；Server 宿主不传，合并时不会采用这里的桌面日志。
 */
export async function readInstalledVersion(
  requestAppInfo: () => Promise<{ version: string }>,
  bundled: { notes?: string | null; metadata?: BundledReleaseMetadata | null } = {}
): Promise<AppUpdateSnapshot> {
  const info = await requestAppInfo()
  return {
    currentVersion: info.version,
    status: 'idle',
    currentRelease: currentReleaseFromBundledSources(info.version, bundled.notes ?? null, bundled.metadata ?? null),
    availableRelease: null,
    lastCheckSource: null, checkedAt: null, lastSuccessfulCheckAt: null,
    downloadPercent: null, transferredBytes: null, totalBytes: null, bytesPerSecond: null,
    failureReason: null, pendingPrompt: null
  }
}

/**
 * 「关于」页的 loading 推导（三形态单一事实源）：
 * - desktopHosted：只等 `app.info`（没有更新桥接，`updates` 永远是空操作）；
 * - Server 有/无 updatesApi：`app.info` 与更新快照谁没落定都要等，先到者不得提前宣布「版本未知/失败」。
 * 单独导出是为了在无 DOM 的测试里直接验证 wrapper 的推导（而不是给 View 手塞 loading）。
 */
export function remoteAboutLoading(input: {
  reading: boolean
  desktopHosted: boolean
  updatesLoading: boolean
}): boolean {
  return input.reading || (!input.desktopHosted && input.updatesLoading)
}

/**
 * `app.info` 给出的版本是真实事实，因此「更新状态读不到」不得把它抹掉。
 * PiBot@6741737b8c0f0bfc45b92f1dcb0bb4d074f28666 `web/src/ClientUpdateSection.tsx:70-77`（已读）把
 * 当前版本 / 状态 / 新版本画成三条独立事实行，一行读不到不影响其它行；这里沿用同一口径：
 *
 * - Server 已回报更新快照：只采用 Server 自己回报的 currentRelease，且其 version 与采纳的
 *   currentVersion 归一化后（去掉前导 v）必须相等；桌面安装包的 bundled notes/metadata 与
 *   installed.currentRelease 一律不回填，同号也不混装，缺失时如实保持 null，由 View 不画空面板。
 *   Server 的 availableRelease 原样保留。
 * - 本 Host 没有更新桥接：保留真实版本，并如实说「这里不能用自动更新」（check_failed ·
 *   updater_unavailable），绝不说「版本暂不可用」，也绝不编造版本号；
 * - 桥接存在但首次读取失败：保留真实版本，状态留空，由 `loadError` 走诚实的错误 + 重试。
 */
export function mergeServerUpdateSnapshot(
  server: AppUpdateSnapshot | null,
  installed: AppUpdateSnapshot | null,
  bridgeAvailable: boolean
): AppUpdateSnapshot | null {
  if (server) {
    const currentVersion = server.currentVersion.trim() ? server.currentVersion : installed?.currentVersion ?? ''
    const normalizedVersion = normalizeVersion(currentVersion)
    const serverRelease = server.currentRelease ?? null
    const releaseVersion = serverRelease ? normalizeVersion(serverRelease.version) : ''
    return {
      ...server,
      currentVersion,
      currentRelease: serverRelease && normalizedVersion && releaseVersion === normalizedVersion
        ? serverRelease
        : null,
      availableRelease: server.availableRelease ?? null
    }
  }
  if (!installed) return null
  const host = { ...installed, currentRelease: null }
  return bridgeAvailable
    ? { ...host, status: 'idle', failureReason: null }
    : { ...host, status: 'check_failed', failureReason: 'updater_unavailable' }
}

function normalizeVersion(value: string): string {
  return value.trim().replace(/^v/iu, '')
}
