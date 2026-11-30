// Renderer 侧的更新控制器：把一个 `AppUpdatesApi`（`@contracts`）包成只读快照 + 单个动作错误。
// 挂载时订阅一次 `onChanged` 并读一次 `get()`；拿到过事件就丢弃初读结果，不让旧快照盖住新状态。
// `check`/`download`/`install`/`dismissPrompt` 各自把结果归成 `AppUpdateActionError` 的一种，
// `setAutoCheck` 只在 API 真的提供自动检查时才存在（默认关）；本文件不排定任何定时器，也不改写
// 检查/下载/安装/重试的业务，哪些实现全在 Host 侧。
// 之前那行 rakazo 快照出处在本机核对不到（该 SHA/快照不存在），本文件不再引用它。
// PiBot@6741737 `web/src/ClientUpdateSection.tsx` / `web/src/ClientUpdateProvider.tsx`：同一块更新界面的结构参考。
import { useCallback, useEffect, useState } from 'react'
import type { AppUpdateSnapshot, AppUpdatesApi } from '@contracts'

export type AppUpdateActionError = 'check' | 'download' | 'install' | 'dismiss' | 'save' | null

export interface AppUpdatesController {
  snapshot: AppUpdateSnapshot | null
  loading: boolean
  loadError: boolean
  actionError: AppUpdateActionError
  check(): Promise<boolean>
  download(): Promise<boolean>
  install(): Promise<boolean>
  dismissPrompt(promptId: string): Promise<boolean>
  setAutoCheck?(enabled: boolean): Promise<boolean>
}

export function useAppUpdates(api?: AppUpdatesApi | null): AppUpdatesController {
  const resolvedApi = api === undefined ? (typeof window === 'undefined' ? null : window.rovai?.appUpdates) : api
  const [snapshot, setSnapshot] = useState<AppUpdateSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [actionError, setActionError] = useState<AppUpdateActionError>(null)
  const setAutoCheck = useCallback(async (enabled: boolean): Promise<boolean> => {
    if (!resolvedApi?.setAutoCheck) return false
    try {
      const next = await resolvedApi.setAutoCheck(enabled)
      setSnapshot(next)
      setActionError(null)
      return true
    } catch { setActionError('save'); return false }
  }, [resolvedApi])

  useEffect(() => {
    let active = true
    let receivedChange = false
    if (!resolvedApi) {
      setLoading(false)
      setLoadError(true)
      return () => { active = false }
    }
    const unsubscribe = resolvedApi.onChanged((next) => {
      if (!active) return
      receivedChange = true
      setSnapshot(next)
      setLoadError(false)
      setActionError(null)
    })
    void resolvedApi.get()
      .then((next) => {
        if (!active || receivedChange) return
        setSnapshot(next)
        setLoadError(false)
      })
      .catch(() => {
        if (active) setLoadError(true)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
      unsubscribe()
    }
  }, [resolvedApi])

  const runSnapshotAction = useCallback(async (
    kind: Exclude<AppUpdateActionError, 'install' | 'dismiss' | null>,
    action: (() => Promise<AppUpdateSnapshot>) | undefined,
    accepted: (snapshot: AppUpdateSnapshot) => boolean = () => true
  ): Promise<boolean> => {
    if (!action) return false
    setActionError(null)
    try {
      const next = await action()
      setSnapshot(next)
      setLoadError(false)
      const succeeded = accepted(next)
      if (!succeeded) setActionError(kind)
      return succeeded
    } catch {
      setActionError(kind)
      return false
    }
  }, [])

  const check = useCallback(() => runSnapshotAction(
    'check',
    resolvedApi ? () => resolvedApi.check() : undefined
  ), [resolvedApi, runSnapshotAction])

  const download = useCallback(() => runSnapshotAction(
    'download',
    resolvedApi ? () => resolvedApi.download() : undefined,
    (next) => next.status === 'downloading' || next.status === 'ready_to_install'
  ), [resolvedApi, runSnapshotAction])

  const install = useCallback(async (): Promise<boolean> => {
    if (!resolvedApi) return false
    setActionError(null)
    try {
      const accepted = await resolvedApi.install()
      if (!accepted) setActionError('install')
      return accepted
    } catch {
      setActionError('install')
      return false
    }
  }, [resolvedApi])

  const dismissPrompt = useCallback(async (promptId: string): Promise<boolean> => {
    if (!resolvedApi) return false
    setActionError(null)
    try {
      return await resolvedApi.dismissPrompt(promptId)
    } catch {
      setActionError('dismiss')
      return false
    }
  }, [resolvedApi])

  return {
    snapshot,
    loading,
    loadError,
    actionError,
    check,
    download,
    install,
    dismissPrompt,
    setAutoCheck
  }
}
