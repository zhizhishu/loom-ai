import { useCallback, useEffect, useRef, useState } from 'react'
import type { RuntimeStatus } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { ThreadClientProvider } from '../camp-client'
import { RuntimeStartupSettings, type RuntimeStartupLeaveGuard } from '../RuntimeStartupSettings'
import { ASSISTANT_RUNTIME_REGISTRY, type AssistantRuntimeKind } from './assistant-service'
import { SurfaceDialog, FormMessage } from './Controls'
import { useUiText } from '../interface-language'
import './runtime-settings.css'

/** Expose the existing private configuration editor through the personal UI. */
export function RuntimeConnectionSettings({ environment, runtimeKind, theme, onClose }: {
  environment: BusinessEnvironment
  runtimeKind: AssistantRuntimeKind
  theme: 'day' | 'night'
  onClose(): void
}) {
  const t = useUiText()
  const [health, setHealth] = useState<RuntimeStatus | null>(null)
  const [readError, setReadError] = useState(false)
  const leaveGuard = useRef<RuntimeStartupLeaveGuard | null>(null)
  const alive = useRef(true)
  const registerGuard = useCallback((guard: RuntimeStartupLeaveGuard | null) => { leaveGuard.current = guard }, [])
  useEffect(() => {
    alive.current = true
    let active = true
    setHealth(null); setReadError(false)
    void environment.client.request<RuntimeStatus>('runtime.status.get').then(value => {
      if (active) setHealth(value)
    }).catch(() => { if (active) setReadError(true) })
    return () => { active = false; alive.current = false }
  }, [environment.client, runtimeKind])
  const close = async () => {
    // A close or Escape must use the editor's existing busy/draft guard.
    const guard = leaveGuard.current
    if ((!guard || await guard()) && alive.current) onClose()
  }
  return <SurfaceDialog open title={t('{0} 连接设置', ASSISTANT_RUNTIME_REGISTRY[runtimeKind].label)} description={runtimeKind === 'pi' ? t('要用自己的 Pi，可在「高级选项」里选择程序路径') : t('程序路径和环境变量只在 LOOM 中生效，不改客户端设置')} theme={theme} onClose={() => { void close() }} className="ln-runtime-settings" closeButtonClassName="runtime-startup-back">
    <div className="ln-room-content">
      {readError && <FormMessage error>{t('暂时读不到引擎状态，仍可查看连接设置')}</FormMessage>}
      <ThreadClientProvider client={environment.client}>
        <RuntimeStartupSettings key={runtimeKind} runtimeKind={runtimeKind} health={health} nativeTheme={theme} onLeaveGuardChange={registerGuard}/>
      </ThreadClientProvider>
    </div>
  </SurfaceDialog>
}
