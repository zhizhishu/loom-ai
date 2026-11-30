// 出处只引用本机真核对过的 PiBot@6741737b8c0f0bfc45b92f1dcb0bb4d074f28666（web/src/ClientUpdateSection.tsx:70-77）
// 与 Mikka@250d245159ca82b8879ffa5fc7b0c5a2d78e2f1d；无上游对应的行为（如自动检查标签、版本读取失败行）本仓自定。
import { languageTestApi } from './interface-language-test-api'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppUpdateRelease, AppUpdateSnapshot, GeneralPreferencesApi } from '@contracts'
import { changeInterfaceLanguage } from './interface-language'
import { AboutReadError, AboutUpdatesSettingsView, UpdateCheckControls } from './AboutUpdatesSettings'
import { mergeServerUpdateSnapshot, readInstalledVersion, remoteAboutLoading } from './RemoteAboutSettings'
import { displayReleaseNotes } from './release-notes-display'
import { SafeMarkdown } from './SafeMarkdown'
import type { AppUpdateActionError } from './useAppUpdates'

const release: AppUpdateRelease = {
  version: '0.0.3',
  releaseName: 'LOOM 0.0.3',
  releaseDate: '2026-08-24T08:00:00.000Z',
  releaseNotes: '### 修复\n\n- 更可靠的更新流程'
}

function snapshot(overrides: Partial<AppUpdateSnapshot> = {}): AppUpdateSnapshot {
  return {
    currentVersion: '0.0.2',
    currentRelease: {
      version: '0.0.2',
      releaseName: 'LOOM v0.0.2',
      releaseDate: '2026-08-22T08:00:00.000Z',
      releaseNotes: '# LOOM v0.0.2\n\n- 已安装版本日志'
    },
    status: 'idle',
    availableRelease: null,
    lastCheckSource: null,
    checkedAt: null,
    lastSuccessfulCheckAt: null,
    downloadPercent: null,
    transferredBytes: null,
    totalBytes: null,
    bytesPerSecond: null,
    failureReason: null,
    pendingPrompt: null,
    ...overrides
  }
}

function render(value: AppUpdateSnapshot | null, options: {
  loading?: boolean
  loadError?: boolean
  actionError?: AppUpdateActionError
  readOnly?: boolean
  product?: 'desktop' | 'server'
  canUpdate?: boolean
  onRetryRead?: () => void
  versionReadFailed?: boolean
} = {}): string {
  return renderToStaticMarkup(createElement(AboutUpdatesSettingsView, {
    snapshot: value,
    canUpdate: options.canUpdate ?? true,
    loading: options.loading ?? false,
    loadError: options.loadError ?? false,
    actionError: options.actionError ?? null,
    readOnly: options.readOnly ?? false,
    product: options.product ?? 'desktop',
    onRetryRead: options.onRetryRead,
    versionReadFailed: options.versionReadFailed,
    onCheck: () => undefined,
    onSetAutoCheck: async () => true,
    onDownload: () => undefined,
    onInstall: () => undefined
  }))
}

type TestElement = { type?: unknown; props?: Record<string, unknown> }

/** 递归在元素树里找第一个满足条件的节点（只用来断言交互接线，不做渲染）。 */
function findElement(node: unknown, match: (element: TestElement) => boolean): TestElement | null {
  if (node === null || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, match)
      if (hit) return hit
    }
    return null
  }
  const element = node as TestElement
  if (match(element)) return element
  return findElement(element.props?.children, match)
}

const languageApi = languageTestApi

afterEach(async () => { await changeInterfaceLanguage(languageApi, 'zh-CN') })

describe('AboutUpdatesSettingsView', () => {
  it('shows loading rather than unknown for an empty provider version while app.info is pending', () => {
    for (const currentVersion of ['', '  ']) {
      const markup = render(snapshot({ currentVersion, currentRelease: null }), { loading: true })
      expect(markup).toContain('data-installed-version="true">读取中…</span>')
    }
    const settled = render(snapshot({ currentVersion: '', currentRelease: null }))
    expect(settled).toContain('data-installed-version="true">版本未知</span>')
  })

  it('keeps a real installed version visible during a refresh', () => {
    const markup = render(snapshot({ currentVersion: '0.0.2' }), { loading: true })
    expect(markup).toMatch(/data-installed-version="true">v?0\.0\.2<\/span>/)
  })

  it('toggles the saved setting and checks manually with automatic checks off', () => {
    const onCheck = vi.fn(), onSetAutoCheck = vi.fn(async () => undefined)
    const controls = UpdateCheckControls({autoCheck:false,disabled:false,checkDisabled:false,onCheck,onSetAutoCheck})
    // 开关是 SettingsPrimitives 的 SettingSwitch：它只报 checked 变化，保存由调用方负责。
    const [toggle, check] = controls.props.children
    toggle.props.onChange(true)
    expect(onSetAutoCheck).toHaveBeenCalledWith(true)
    expect(check.props.disabled).toBe(false)
    check.props.onClick()
    expect(onCheck).toHaveBeenCalledOnce()
  })
  it('renders an accessible default-off switch and an independent check-now action', () => {
    expect(render(snapshot({autoCheck:false}))).toContain('aria-checked="false"')
    const enabled=render(snapshot({autoCheck:true}))
    expect(enabled).toContain('role="switch"')
    expect(enabled).toContain('aria-label="自动检查更新"')
    expect(enabled).toContain('aria-checked="true"')
    expect(render(snapshot({autoCheck:false}))).toContain('立即检查')
    expect(render(snapshot(),{actionError:'save'})).toContain('保存失败')
  })
  it('shows an honest read error with a real retry on a read-only host', () => {
    const onRetryRead = vi.fn()
    const failed = render(null, { readOnly: true, versionReadFailed: true, onRetryRead })
    // 版本读不到就说版本未知，不伪造版本号；错误块不因只读被隐藏。
    expect(failed).toContain('data-installed-version="true">版本未知</span>')
    expect(failed).toContain('data-update-read-error="true"')
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('版本信息读取失败')
    expect(failed).toContain('>重试</button>')
    // 只读错误态里只有「重读」这一颗按钮：没有下载/安装/自动检查。
    expect(failed.match(/<button/g)).toHaveLength(1)

    // 错误块自己的契约：重试按钮调的是调用方给的真实重读回调（不是 updates.check()）。
    const button = findElement(AboutReadError({ onRetry: onRetryRead }), element => element.type === 'button')
    expect(button).toBeTruthy()
    ;(button!.props as { onClick(): void }).onClick()
    expect(onRetryRead).toHaveBeenCalledOnce()

    // 重读中：错误块收起、版本行回到「读取中…」（loading 态随重读翻转）。
    const retrying = render(null, { readOnly: true, versionReadFailed: true, loading: true, onRetryRead })
    expect(retrying).not.toContain('data-update-read-error')
    expect(retrying).toContain('data-installed-version="true">读取中…</span>')

    // 读成功：显示真实版本，错误块消失。
    const recovered = render(snapshot({ currentVersion: '0.4.2' }), { readOnly: true, versionReadFailed: false, onRetryRead })
    expect(recovered).toContain('data-installed-version="true">v0.4.2</span>')
    expect(recovered).not.toContain('data-update-read-error')
  })

  it('keeps a read-only host free of every update action', () => {
    const markup = render(snapshot({ status: 'up_to_date', autoCheck: true }), { readOnly: true })
    expect(markup).toContain('class="about-updates-settings" data-update-read-only="true"')
    expect(markup).not.toContain('class="about-update-actions"')
    expect(markup).not.toContain('id="about-update-status"')
    expect(markup).not.toContain('role="switch"')
    for (const action of ['立即检查', '自动检查更新', '下载更新', '安装并重启', '检查更新', '重新检查']) {
      expect(markup).not.toContain(action)
    }
    // 只读页仍展示真实版本与内置日志，但没有任何可触发的更新入口。
    expect(markup).toContain('data-installed-version="true">v0.0.2</span>')
    expect(markup).toContain('已安装版本日志')
  })

  it('re-reads app.info after a failed read instead of inventing a version', async () => {
    const attempts: string[] = []
    let failing = true
    const request = async (): Promise<{ version: string }> => {
      attempts.push(failing ? 'fail' : 'ok')
      if (failing) throw new Error('app.info failed')
      return { version: '0.4.2' }
    }
    await expect(readInstalledVersion(request)).rejects.toThrow('app.info failed')
    expect(render(null, { readOnly: true, versionReadFailed: true, onRetryRead: () => undefined }))
      .toContain('data-installed-version="true">版本未知</span>')
    failing = false
    const recovered = await readInstalledVersion(request)
    expect(attempts).toEqual(['fail', 'ok'])
    expect(recovered.currentVersion).toBe('0.4.2')
    expect(recovered.status).toBe('idle')
    expect(render(recovered, { readOnly: true, versionReadFailed: false, onRetryRead: () => undefined }))
      .toContain('data-installed-version="true">v0.4.2</span>')
  })

  it('keeps the wrapper loading until app.info settles in every host form', () => {
    // wrapper 的 loading 推导（不是给 View 手塞 true）：app.info 未落定就先等着。
    // ① server 无 updatesApi：updates.loading 早已 false，但 app.info 仍 pending → 仍 loading。
    expect(remoteAboutLoading({ reading: true, desktopHosted: false, updatesLoading: false })).toBe(true)
    // ② server 有 updatesApi：更新快照先落定、app.info 仍未回 → 仍 loading；反之亦然。
    expect(remoteAboutLoading({ reading: true, desktopHosted: false, updatesLoading: true })).toBe(true)
    expect(remoteAboutLoading({ reading: false, desktopHosted: false, updatesLoading: true })).toBe(true)
    // ③ desktopHosted：只看 app.info。
    expect(remoteAboutLoading({ reading: true, desktopHosted: true, updatesLoading: false })).toBe(true)
    // 两边都落定后才允许下结论。
    expect(remoteAboutLoading({ reading: false, desktopHosted: false, updatesLoading: false })).toBe(false)
    expect(remoteAboutLoading({ reading: false, desktopHosted: true, updatesLoading: true })).toBe(false)

    // 用 wrapper 推导出来的值喂 View：server 无 updatesApi + app.info pending 时不得出现版本未知/错误。
    const serverPending = remoteAboutLoading({ reading: true, desktopHosted: false, updatesLoading: false })
    const pendingMarkup = render(null, {
      product: 'server', canUpdate: false, loading: serverPending, loadError: false, versionReadFailed: false
    })
    expect(pendingMarkup).toContain('data-installed-version="true">读取中…</span>')
    expect(pendingMarkup).not.toContain('版本未知')
    expect(pendingMarkup).not.toContain('data-update-read-error')
  })

  it('reports a failed version read on a Server host without an update bridge', async () => {
    // server 无 updatesApi：loadError 只管「更新状态」，app.info 的失败必须独立可见。
    const attempts: string[] = []
    let failing = true
    let last: AppUpdateSnapshot | null = null
    const request = async (): Promise<{ version: string }> => {
      attempts.push(failing ? 'fail' : 'ok')
      if (failing) throw new Error('app.info failed')
      return { version: '0.4.2' }
    }
    // 与 RemoteAboutSettings.readInstalled 同形：读路径自己吞掉拒绝（不产生未处理拒绝）。
    const readOnce = (): void => { void readInstalledVersion(request).then((next) => { last = next }, () => undefined) }
    const onRetryRead = vi.fn(readOnce)
    readOnce()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(attempts).toEqual(['fail'])
    expect(last).toBeNull()

    const failed = render(null, {
      product: 'server', loadError: false, canUpdate: false, versionReadFailed: true, onRetryRead
    })
    expect(failed).toContain('data-update-read-error="true"')
    expect(failed).toContain('role="alert"')
    expect(failed).toContain('版本信息读取失败')
    expect(failed).toContain('>重试</button>')
    expect(failed).toContain('data-installed-version="true">版本未知</span>')

    // 初读 loading 期间：先不下「失败/版本未知」的结论。
    const loading = render(null, {
      product: 'server', loadError: false, canUpdate: false, loading: true, versionReadFailed: true, onRetryRead
    })
    expect(loading).not.toContain('data-update-read-error')
    expect(loading).not.toContain('版本未知')
    expect(loading).toContain('data-installed-version="true">读取中…</span>')

    // 点重试 → 真实 app.info 重读：第一次失败、第二次成功，成功后显示真实版本。
    const retry = findElement(AboutReadError({ onRetry: onRetryRead }), element => element.type === 'button')
    expect(retry).toBeTruthy()
    failing = false
    ;(retry!.props as { onClick(): void }).onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(attempts).toEqual(['fail', 'ok'])
    expect(onRetryRead).toHaveBeenCalledOnce()
    expect(last!.currentVersion).toBe('0.4.2')
    const recovered = render(last, { product: 'server', loadError: false, canUpdate: false, versionReadFailed: false, onRetryRead })
    expect(recovered).toContain('data-installed-version="true">v0.4.2</span>')
    expect(recovered).not.toContain('data-update-read-error')
  })

  it('keeps the update-status error and the version-read error independent', () => {
    // server 有桥接但更新状态读不到：updatePresentation 的错误照旧，不被版本读取状态吞掉。
    const both = render(null, {
      product: 'server', canUpdate: true, loadError: true, versionReadFailed: true, onRetryRead: () => undefined
    })
    expect(both).toContain('无法读取更新状态')
    expect(both).toContain('data-update-read-error="true"')
    expect(both).toContain('role="alert"')
    // desktopHosted（只读）同理：两个事实各说各的，且仍然没有任何更新动作。
    const readOnlyBoth = render(null, {
      readOnly: true, canUpdate: false, loadError: true, versionReadFailed: true, onRetryRead: () => undefined
    })
    expect(readOnlyBoth).toContain('data-update-read-error="true"')
    expect(readOnlyBoth).toContain('role="alert"')
    expect(readOnlyBoth).not.toContain('class="about-update-actions"')
    for (const action of ['下载更新', '安装并重启', '自动检查更新', '立即检查']) {
      expect(readOnlyBoth).not.toContain(action)
    }
  })

  it('keeps the host version when the Server update status is missing or unreadable', () => {
    const installed = snapshot({ currentVersion: '0.9.9', status: 'idle' })
    // 没有更新桥接：版本照常，状态如实说“这里不能用自动更新”。
    const noBridge = mergeServerUpdateSnapshot(null, installed, false)!
    expect(noBridge.currentVersion).toBe('0.9.9')
    expect(noBridge.status).toBe('check_failed')
    expect(noBridge.failureReason).toBe('updater_unavailable')
    expect(render(noBridge, { product: 'server', canUpdate: false })).toContain('data-installed-version="true">v0.9.9</span>')
    expect(render(noBridge, { product: 'server', canUpdate: false })).toContain('此版本无法使用自动更新')
    // 桥接存在但快照读失败：版本照常，状态留空，由 loadError 走错误 + 重试。
    const unread = mergeServerUpdateSnapshot(null, installed, true)!
    expect(unread.currentVersion).toBe('0.9.9')
    expect(unread.status).toBe('idle')
    expect(unread.failureReason).toBeNull()
    expect(render(unread, { product: 'server', loadError: true })).toContain('data-installed-version="true">v0.9.9</span>')
    // Server 已回报快照：原样保留，只在缺版本时用真实版本兜底。
    const server = mergeServerUpdateSnapshot(snapshot({ currentVersion: '' }), installed, true)!
    expect(server.currentVersion).toBe('0.9.9')
    expect(mergeServerUpdateSnapshot(null, null, false)).toBeNull()
  })

  it('只在本机日志的版本与采纳的 currentVersion 相等时回填', () => {
    const installed = snapshot({
      currentVersion: '0.1.0',
      currentRelease: {
        version: '0.1.0',
        releaseName: 'LOOM v0.1.0',
        releaseDate: null,
        releaseNotes: '# LOOM v0.1.0\n\n- 0.1.0 日志'
      }
    })
    // (a) 匹配回填：server 快照没给 currentRelease、版本同为 0.1.0 → 采用本机带版本的真实日志。
    const matched = mergeServerUpdateSnapshot(
      snapshot({ currentVersion: '0.1.0', currentRelease: null }), installed, true
    )!
    expect(matched.currentVersion).toBe('0.1.0')
    expect(matched.currentRelease).toEqual(installed.currentRelease)
    // 带前导 v 的 currentVersion 与不带前缀的日志版本同口径归一化（同 AboutUpdatesSettings 的 /^v/iu）。
    const prefixed = mergeServerUpdateSnapshot(
      snapshot({ currentVersion: 'v0.1.0', currentRelease: null }), installed, true
    )!
    expect(prefixed.currentVersion).toBe('v0.1.0')
    expect(prefixed.currentRelease).toEqual(installed.currentRelease)
    // (b) 不匹配不回填：server 报 0.1.1，本机日志是 0.1.0 → currentRelease 诚实缺席。
    const mismatched = mergeServerUpdateSnapshot(
      snapshot({ currentVersion: '0.1.1', currentRelease: null }), installed, true
    )!
    expect(mismatched.currentVersion).toBe('0.1.1')
    expect(mismatched.currentRelease).toBeNull()
    // server 回报的 currentRelease 仍然优先，不受本机日志版本影响。
    const serverRelease: AppUpdateRelease = {
      version: '0.1.1', releaseName: 'Server 0.1.1', releaseDate: null, releaseNotes: null
    }
    expect(mergeServerUpdateSnapshot(
      snapshot({ currentVersion: '0.1.1', currentRelease: serverRelease }), installed, true
    )!.currentRelease).toEqual(serverRelease)
  })

  it('never turns an unknown installed version into a new version', () => {
    const unknown = render(snapshot({ currentVersion: '', currentRelease: null }))
    expect(unknown).toContain('data-installed-version="true">版本未知</span>')
    expect(unknown).not.toContain('>新版本 v')
    // 新版本行仍可用“新版本”，但要有真实版本号才有 vX。
    const available = render(snapshot({ status: 'available', availableRelease: release }))
    expect(available).toContain('新版本 v0.0.3 可用')
  })

  it('links Server update fallback to the exact bridge or unified release tag', () => {
    const markup = render(snapshot({
      status: 'download_failed',
      availableRelease: release,
      failureReason: 'network'
    }), { product: 'server' })
    expect(markup).toContain('https://github.com/zhizhishu/loom-ai/releases/tag/v0.0.3')
    const bridge = render(snapshot({
      status: 'download_failed',
      availableRelease: { ...release, version: '0.4.1' },
      failureReason: 'network'
    }), { product: 'server' })
    expect(bridge).toContain('https://github.com/zhizhishu/loom-ai/releases/tag/server-v0.4.1')
  })
  it('always shows the installed version and keeps all update mutations user initiated', () => {
    const markup = render(snapshot())
    expect(markup).toContain('class="about-updates-settings" data-update-read-only="false"')
    expect(markup).toContain('data-update-status="idle" role="status"')
    // 分区标题由设置页画（工兵 A 已去掉 selfTitled），本组件不再自带 h1/页头。
    expect(markup).not.toContain('<h1')
    expect(markup).not.toContain('settings-page-heading')
    expect(markup).toContain('data-installed-version="true">v0.0.2</span>')
    expect(markup).toContain('>检查更新</button>')
    expect(markup).toContain('下载与安装由你决定')
    expect(markup).toContain('更新日志</h2>')
    expect(markup).toContain('已安装版本日志')
    expect(markup).toContain('发布日期：<time dateTime="2026-08-22T08:00:00.000Z">2026年8月22日</time>')
    expect(markup).toContain('<span class="about-release-version">v0.0.2</span>')
    expect(markup).not.toContain('role="tablist"')
    expect(markup).not.toContain('官方 Releases')
  })

  it('shows an available release without starting the download', () => {
    const markup = render(snapshot({
      status: 'available',
      availableRelease: release,
      lastCheckSource: 'startup',
      checkedAt: '2026-08-24T08:00:00.000Z',
      lastSuccessfulCheckAt: '2026-08-24T08:00:01.000Z',
      pendingPrompt: { id: 'prompt-1', version: '0.0.3' }
    }))
    expect(markup).toContain('>下载更新</button>')
    expect(markup).toContain('>重新检查</button>')
    expect(markup).toContain('新版本 v0.0.3 可用')
    expect(markup).toContain('data-app-update-release-version="0.0.3"')
    expect(markup).toContain('role="tablist" aria-label="日志版本"')
    expect(markup).toContain('aria-selected="true" tabindex="0" data-app-update-release-tab="available"')
    expect(markup).toContain('id="about-release-panel-current" role="tabpanel"')
    expect(markup).toContain('v0.0.3')
    expect(markup).toContain('2026年8月24日')
    expect(markup).toContain('启动自动')
    expect(markup.indexOf('检查记录')).toBeGreaterThan(markup.indexOf('更新日志</h2>'))
    expect(markup).not.toContain('官方 Releases')
  })

  it('retains known release facts while a new check is in progress', () => {
    const markup = render(snapshot({
      status: 'checking',
      availableRelease: release,
      lastCheckSource: 'manual',
      checkedAt: '2026-08-25T08:00:00.000Z',
      lastSuccessfulCheckAt: '2026-08-24T08:00:00.000Z'
    }))
    expect(markup).toContain('正在检查更新 · 已知 v0.0.3')
    expect(markup).toContain('disabled="" aria-busy="true"')
    expect(markup).toContain('手动')
    expect(markup).toContain('data-app-update-release-version="0.0.3"')
  })

  it('shows stable download progress and transfer detail', () => {
    const markup = render(snapshot({
      status: 'downloading',
      availableRelease: release,
      downloadPercent: 42.3,
      transferredBytes: 42_340_000,
      totalBytes: 100_000_000,
      bytesPerSecond: 5_000_000
    }))
    expect(markup).toContain('下载中…</button>')
    expect(markup).not.toContain('正在下载 42%')
    expect(markup.match(/>42%</g)).toHaveLength(1)
    expect(markup).toContain('data-update-status="downloading"')
    expect(markup).toContain('<progress max="100" value="42.3"')
    expect(markup).toContain('40.4 MB / 95.4 MB')
    expect(markup).toContain('4.8 MB/s')
    expect(markup).toContain('正在下载 v0.0.3')
  })

  it('marks a read-only host without rendering update actions', () => {
    const markup = render(snapshot({ status: 'up_to_date' }), { readOnly: true })
    expect(markup).toContain('class="about-updates-settings" data-update-read-only="true"')
    expect(markup).not.toContain('class="about-update-actions"')
    expect(markup).not.toContain('id="about-update-status"')
    expect(markup).toContain('已安装版本日志')
  })

  it('offers installation only after the update is downloaded', () => {
    const ready = render(snapshot({ status: 'ready_to_install', availableRelease: release }))
    expect(ready).toContain('>安装并重启</button>')
    expect(ready).toContain('v0.0.3 已下载')
    expect(ready).not.toContain('<progress')

    const installing = render(snapshot({ status: 'installing', availableRelease: release }))
    expect(installing).toContain('正在安装…')
    expect(installing).toContain('正在结束当前执行')
  })

  it('distinguishes current, check, download, and install failure recovery', () => {
    const current = render(snapshot({ status: 'up_to_date' }))
    expect(current).toContain('当前已是最新版本')
    expect(current).toContain('>重新检查</button>')

    const retainedCheckFailure = render(snapshot({
      status: 'check_failed',
      availableRelease: release,
      failureReason: 'network'
    }))
    expect(retainedCheckFailure).toContain('无法连接更新服务')
    expect(retainedCheckFailure).toContain('已知的 v0.0.3 信息仍然保留')
    expect(retainedCheckFailure).not.toContain('官方 Releases')

    const unavailable = render(snapshot({
      status: 'check_failed',
      failureReason: 'updater_unavailable'
    }))
    expect(unavailable).toContain('官方 Releases')
    expect(unavailable).toContain('获取支持')

    const invalid = render(snapshot({ status: 'check_failed', failureReason: 'invalid_release' }))
    expect(invalid).toContain('不会引导安装未经验证的包')
    expect(invalid).not.toContain('官方 Releases')

    const downloadFailed = render(snapshot({
      status: 'download_failed',
      availableRelease: release,
      failureReason: 'download_failed'
    }))
    expect(downloadFailed).toContain('>重试下载</button>')
    expect(downloadFailed).toContain('官方 Releases')

    const installFailed = render(snapshot({
      status: 'install_failed',
      availableRelease: release,
      failureReason: 'install_failed'
    }))
    expect(installFailed).toContain('>重试安装</button>')
    expect(installFailed).toContain('当前应用仍可使用，可重试安装')
    expect(installFailed).not.toContain('官方 Releases')
  })

  it('retains Server restart recovery and disables mutations when the bridge is unavailable', () => {
    const installing = render(snapshot({ status: 'installing', availableRelease: release }), { product: 'server' })
    expect(installing).toContain('LOOM Server')
    expect(installing).toContain('Server 正在重启，页面会自动恢复连接。')
    const requestFailed = render(snapshot({ status: 'installing', availableRelease: release }), { product: 'server', actionError: 'install' })
    expect(requestFailed).toContain('安装请求未完成')
    expect(requestFailed).toContain('已知版本信息和当前 App 状态没有被清除')
    expect(requestFailed).not.toContain('Server 正在重启')
    const failed = render(snapshot({ status: 'check_failed', failureReason: 'restart_unconfirmed' }), { product: 'server' })
    expect(failed).toContain('尚未确认 Server 恢复连接')
    expect(failed).toContain('>重试连接</button>')
    expect(failed).not.toContain('官方 Releases')
    for (const status of ['available', 'ready_to_install', 'check_failed'] as const) {
      const markup = render(snapshot({ status, availableRelease: release }), { canUpdate: false })
      // 主操作保留 primary 语义，但用原生 .ln-action is-primary，而不是旧壳 primary-button。
      expect(markup).toMatch(/class="ln-action is-primary" type="button" disabled=""/)
    }
  })

  it('renders empty and untrusted release notes through the safe markdown boundary', () => {
    const empty = render(snapshot({
      status: 'available',
      availableRelease: { ...release, releaseNotes: null }
    }))
    expect(empty).toContain('此版本没有提供更新日志')

    const unsafe = render(snapshot({
      status: 'available',
      availableRelease: {
        ...release,
        releaseNotes: '<script>alert(1)</script>\n\n[危险](javascript:alert(1)) ![像素](https://example.com/pixel.png) [说明](https://example.com/notes)'
      }
    }))
    expect(unsafe).not.toContain('<script')
    // 页面本身的品牌标识（loom-native LoomMark）是合法 <img>；这里断言的是不可信日志里的图片被丢弃。
    expect(unsafe).not.toContain('pixel.png')
    expect(unsafe).not.toContain('https://example.com/pixel')
    expect(unsafe).not.toContain('href="javascript:')
    expect(unsafe).toContain('class="markdown-inert-link"')
    expect(unsafe).toContain('href="https://example.com/notes"')
    expect(unsafe).not.toContain('alert(1)&lt;/script&gt;')

    const fallback = render(snapshot({ status: 'available', availableRelease: {
      ...release, releaseNotes: '<!-- lang:en -->\n\nFirst\n\n<!-- lang:en -->\n\nSecond'
    } }))
    expect(fallback).toContain('First')
    expect(fallback).toContain('Second')
    expect(fallback).not.toContain('lang:en')
  })

  it('removes only a matching leading release title from the displayed copy', () => {
    const titled = render(snapshot({
      status: 'available',
      availableRelease: {
        ...release,
        releaseNotes: '# LOOM v0.0.3\n\n本版摘要\n\n# Other title'
      }
    }))
    expect(titled).toContain('本版摘要')
    expect(titled).toContain('Other title')
    expect(titled).not.toContain('data-markdown-heading="LOOM v0.0.3"')

    const differentTitle = render(snapshot({
      status: 'available',
      availableRelease: { ...release, releaseNotes: '# Thread 改进\n\n本版摘要' }
    }))
    expect(differentTitle).toContain('data-markdown-heading="Thread 改进"')

    const fencedSource = '```md\n# LOOM v0.0.3\n```\n\n本版摘要'
    expect(displayReleaseNotes({ ...release, releaseNotes: fencedSource }, 'zh-CN')).toBe(fencedSource)
  })

  it('中英文界面仅渲染对应正文，当前版本与新版本共用规则且原文不变', async () => {
    const notes = '# LOOM v0.0.3\n\n<!-- lang:en -->\n\nEnglish release notes\n\n<!-- lang:zh-CN -->\n\n中文更新说明'
    const value = snapshot({
      status: 'available',
      availableRelease: { ...release, releaseNotes: notes },
      currentRelease: { ...release, version: '0.0.2', releaseNotes: notes.replaceAll('0.0.3', '0.0.2') }
    })
    const chinese = render(value)
    expect(chinese.match(/中文更新说明/g)).toHaveLength(2)
    expect(chinese).not.toContain('English release notes')
    expect(chinese).not.toContain('lang:')
    await changeInterfaceLanguage(languageApi, 'en')
    const english = render(value)
    expect(english.match(/English release notes/g)).toHaveLength(2)
    expect(english).not.toContain('中文更新说明')
    expect(english).not.toContain('lang:')
    expect(value.availableRelease?.releaseNotes).toBe(notes)
  })

  it('语言选择先于标题去重，保留不匹配标题和参考链接', () => {
    const source = '<!-- lang:en -->\n\n# LOOM v0.0.3\n\nRead [guide][docs].\n\n<!-- lang:zh-CN -->\n\n# 更新重点\n\n中文\n\n[docs]: https://example.com/guide'
    const value = { ...release, releaseNotes: source }
    expect(displayReleaseNotes(value, 'en')).not.toContain('# LOOM v0.0.3')
    expect(displayReleaseNotes(value, 'zh-CN')).toContain('# 更新重点')
    const english = displayReleaseNotes(value, 'en')
    expect(english).toContain('[docs]: https://example.com/guide')
  })

  it.each([
    '# LOOM v0.0.3',
    'LOOM v0.0.3\n===',
    '# v0.0.3\n\n<!-- Coming soon -->',
    '# LOOM 0.0.3\n\n> <!-- Coming soon -->'
  ])('匹配语言去除版本标题后无正文时展示英文回退：%s', (title) => {
    const source = `<!-- lang:en -->\n\nEnglish fallback\n\n<!-- lang:zh-CN -->\n\n${title}\n`
    const value = { ...release, releaseNotes: source }
    expect(displayReleaseNotes(value, 'zh-CN')).toContain('English fallback')
    const markup = render(snapshot({ status: 'available', availableRelease: value }))
    expect(markup).toContain('<p>English fallback</p>')
    expect(markup).not.toContain('class="about-release-empty"')
    expect(value.releaseNotes).toBe(source)
  })

  it('跳过多个仅版本标题的语言段，优先同语种且保留跨段引用定义', () => {
    const source = '<!-- lang:zh-CN -->\n\n# LOOM v0.0.3\n\n[docs]: https://example.com/guide\n\n<!-- lang:zh -->\n\n# v0.0.3\n\n<!-- lang:zh-TW -->\n\n閱讀[指南][docs]。\n\n<!-- lang:en -->\n\nEnglish fallback'
    const value = { ...release, releaseNotes: source }
    const markup = render(snapshot({ status: 'available', availableRelease: value }))
    expect(markup).toContain('閱讀')
    expect(markup).toContain('href="https://example.com/guide"')
    expect(markup).not.toContain('English fallback')
  })

  it('英文段去除版本标题后无正文时回退到首个可用语言', () => {
    const source = '<!-- lang:en -->\n\n# LOOM v0.0.3\n\n<!-- lang:zh-CN -->\n\n中文回退'
    expect(displayReleaseNotes({ ...release, releaseNotes: source }, 'en')).toContain('中文回退')
  })

  it.each(['# LOOM v0.0.3\n', ' \n\t', '# LOOM v0.0.3\n\n[docs]: https://example.com/guide'])
  ('最终没有可见正文时显示明确空态：%s', (source) => {
    const value = { ...release, releaseNotes: source }
    expect(displayReleaseNotes(value, 'zh-CN')).toBeNull()
    const markup = render(snapshot({ status: 'available', availableRelease: value }))
    expect(markup).toContain('此版本没有提供更新日志')
  })

  it.each([
    '中文\n\n[docs]: https://example.com/guide',
    '中文\n\n> [docs]: https://example.com/guide',
    '中文\n\n- [docs]: https://example.com/guide'
  ])('跨语言定义不被代码中的同文示例遮蔽，且保留嵌套定义：%s', (chinese) => {
    const source = '# LOOM v0.0.3\n\n<!-- lang:en -->\n\nRead [guide][docs].\n\n```md\n[docs]: https://example.com/guide\n```\n\n<!-- lang:zh-CN -->\n\n' + chinese
    const notes = displayReleaseNotes({ ...release, releaseNotes: source }, 'en')!
    const markup = renderToStaticMarkup(createElement(SafeMarkdown, { children: notes, mode: 'document' }))
    expect(markup).toContain('href="https://example.com/guide"')
    expect(markup).not.toContain('Read [guide][docs]')
    expect(markup).not.toContain('中文')
    expect(markup).not.toContain('data-markdown-heading="LOOM v0.0.3"')
  })

  it('重复引用定义保持原文的大小写与空白归一化 first-wins 目标', () => {
    const source = '# LOOM v0.0.3\n\n<!-- lang:en -->\n\nEnglish\n\n[Guide Docs]: https://example.com/first\n\n<!-- lang:zh-CN -->\n\n阅读[指南][guide docs]。\n\n[GUIDE  DOCS]: https://example.com/second'
    const renderNotes = (notes: string) => renderToStaticMarkup(createElement(SafeMarkdown, { children: notes, mode: 'document' }))
    const original = renderNotes(source)
    const localized = renderNotes(displayReleaseNotes({ ...release, releaseNotes: source }, 'zh-CN')!)
    expect(original).toContain('href="https://example.com/first"')
    expect(localized).toContain('href="https://example.com/first"')
    expect(localized).not.toContain('href="https://example.com/second"')
    expect(localized).not.toContain('English')
    expect(localized).not.toContain('data-markdown-heading="LOOM v0.0.3"')
  })

  it('跨语言 GFM 脚注保留所有段落，并继续去除冗余首标题', () => {
    const source = '# LOOM v0.0.3\n\n<!-- lang:en -->\n\nRead[^details].\n\n<!-- lang:zh-CN -->\n\n中文\n\n[^details]: First paragraph\n\n    Second paragraph\n'
    const notes = displayReleaseNotes({ ...release, releaseNotes: source }, 'en')!
    const markup = renderToStaticMarkup(createElement(SafeMarkdown, { children: notes, mode: 'document' }))
    expect(markup).toContain('data-footnotes="true"')
    expect(markup).toContain('<p>First paragraph</p>')
    expect(markup).toContain('<p>Second paragraph')
    expect(markup).not.toContain('中文')
    expect(markup).not.toContain('data-markdown-heading="LOOM v0.0.3"')
  })

  it('重复脚注中的全局链接定义不会随被覆盖脚注丢失', () => {
    const source = '# LOOM v0.0.3\n\n<!-- lang:en -->\n\nRead [guide][docs].[^outer]\n\n[^outer]: First footnote\n\n<!-- lang:zh-CN -->\n\n中文\n\n[^outer]: Duplicate footnote\n\n    [docs]: https://example.com/guide\n'
    const renderNotes = (notes: string) => renderToStaticMarkup(createElement(SafeMarkdown, { children: notes, mode: 'document' }))
    const original = renderNotes(source)
    const localized = renderNotes(displayReleaseNotes({ ...release, releaseNotes: source }, 'en')!)
    expect(original).toContain('href="https://example.com/guide"')
    expect(localized).toContain('href="https://example.com/guide"')
    expect(localized).toContain('First footnote')
    expect(localized).not.toContain('Duplicate footnote')
    expect(localized).not.toContain('中文')
    expect(localized).not.toContain('data-markdown-heading="LOOM v0.0.3"')
  })

  it('匹配段只有隐藏引用内容时，展示英文回退而不是空白', () => {
    const source = '# LOOM v0.0.3\n\n<!-- lang:en -->\n\nEnglish fallback\n\n<!-- lang:zh-CN -->\n\n> <!-- Coming soon -->'
    const markup = render(snapshot({ status: 'available', availableRelease: { ...release, releaseNotes: source } }))
    expect(markup).toContain('English fallback')
    expect(markup).not.toContain('Coming soon')
  })

  it('keeps renderer action failures recoverable without discarding the snapshot', () => {
    const markup = render(snapshot({ status: 'available', availableRelease: release }), {
      actionError: 'download'
    })
    expect(markup).toContain('下载请求未完成')
    expect(markup).toContain('已知版本信息和当前 App 状态没有被清除')
    expect(markup).toContain('data-app-update-release-version="0.0.3"')
  })

  it('allows an in-page retry when the initial snapshot read fails', () => {
    const markup = render(null, { loadError: true })
    expect(markup).toContain('可以直接重试检查')
    expect(markup).toContain('>重试</button>')
  })
})
