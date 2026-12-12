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
    void environment.client.request<RuntimeStatus>('runtime.status.get').then(value => {
      if (active) setHealth(value)
    }).catch(() => { if (active) setReadError(true) })
    return () => { active = false; alive.current = false }
  }, [environment.client, runtimeKind])
  const close = async () => {
    // A close or Escape must use the editor's existing busy/draft guard.
    if (!leaveGuard.current) return
    if (await leaveGuard.current() && alive.current) onClose()
  }
  return <SurfaceDialog open title={t('{0} 连接设置', ASSISTANT_RUNTIME_REGISTRY[runtimeKind].label)} description={runtimeKind === 'pi' ? t('在这里连接模型服务。想改用外部 Pi，可在「高级选项」里选择程序路径。') : t('为 LOOM 选择程序路径和环境变量，不会修改客户端配置。')} theme={theme} onClose={() => { void close() }} className="ln-runtime-settings">
    <div className="ln-room-content">
      {readError && <FormMessage error>{t('暂时无法读取 AI 引擎状态，仍可查看连接设置。')}</FormMessage>}
      <ThreadClientProvider client={environment.client}>
        <RuntimeStartupSettings key={runtimeKind} runtimeKind={runtimeKind} health={health} nativeTheme={theme} backLabel={t('返回 AI 引擎')} onBack={onClose} onLeaveGuardChange={registerGuard}/>
      </ThreadClientProvider>
    </div>
  </SurfaceDialog>
}
