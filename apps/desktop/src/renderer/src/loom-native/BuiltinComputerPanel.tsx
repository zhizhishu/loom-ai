import { useCallback, useEffect, useRef, useState } from 'react'
import { uiAttribute } from '../interface-language'
import type { ThreadClient } from '../camp-client'
import type { AgentProfile } from './types'
import type { BuiltinComputerPort, BuiltinComputerStatus, ComputerAgentPort, ComputerDevice } from './host-services'
import { ComputerAgentAccess } from './ComputerAgentAccess'
import { RfbViewport } from './RfbViewport'

export const BUILTIN_COMPUTER_DEVICE_ID = 'builtin:desktop'

export function BuiltinComputerPanel({ port, initialStatus, agentPort, client, agent, theme, onStatusChange }: {
  port: BuiltinComputerPort; agentPort?: ComputerAgentPort; client?: ThreadClient; agent: AgentProfile | null; theme: 'day'|'night'
  /** A read-only status the workspace already made; when present the panel reuses it
   *  instead of asking the port a second time on mount. */
  initialStatus?: BuiltinComputerStatus
  /** Read-only status observation for the workspace; never starts, stops or grants. */
  onStatusChange?: (status: BuiltinComputerStatus | null, failed?: boolean) => void
}) {
  const [status,setStatus] = useState<BuiltinComputerStatus|null>(initialStatus ?? null)
  const [busy,setBusy] = useState(!initialStatus)
  const [error,setError] = useState(false)
  const [stopPending,setStopPending] = useState(false)
  const epoch = useRef(0)
  const flight = useRef(false)
  const statusListener = useRef(onStatusChange)
  statusListener.current = onStatusChange
  const run = useCallback(async(op: 'status'|'start'|'stop')=>{
    if (flight.current) return
    flight.current = true
    const id = ++epoch.current
    setBusy(true); setError(false)
    if (op === 'stop') setStopPending(true)
    try {
      const next = await port[op]()
      if (epoch.current === id) { setStatus(next); setStopPending(false); statusListener.current?.(next, false) }
    } catch {
      if (epoch.current === id) { setError(true); setStatus(null); statusListener.current?.(null, true) }
    } finally { if (epoch.current === id) { flight.current = false; setBusy(false) } }
  },[port])
  useEffect(()=>{
    if(initialStatus){ setStatus(initialStatus); setBusy(false); return ()=>{ ++epoch.current; flight.current = false } }
    setStatus(null); void run('status')
    return ()=>{ ++epoch.current; flight.current = false }
  },[run, port])
  useEffect(()=>{
    if (status?.state !== 'starting' || busy) return
    const timer = setTimeout(()=>{ void run('status') },1500)
    return ()=>clearTimeout(timer)
  },[status,busy,run])
  const refreshOnClose = useCallback(()=>{ void run('status') },[run])
  const live = status?.state === 'running' && status.running === true && !stopPending
  const builtinDevice: ComputerDevice | null = live && status
    ? { deviceId: BUILTIN_COMPUTER_DEVICE_ID, platform: 'linux', bounds: { x: 0, y: 0, width: status.resolution.width, height: status.resolution.height } }
    : null
  return <section className="ln-computer-panel" aria-label={uiAttribute("内置云电脑（沙箱桌面）")}>
    <div className="ln-computer-title"><strong>{uiAttribute("内置云电脑（沙箱桌面）")}</strong></div>
    {error || status?.state === 'unavailable' ? <p role="status">{uiAttribute("内置桌面不可用。")}</p> : null}
    {live && status ? <>
      <RfbViewport port={port} canControl={status.canControl === true} onDisconnect={refreshOnClose}/>
      <div className="ln-computer-actions"><button type="button" className="ln-action" disabled={busy} onClick={()=>void run('stop')}>{uiAttribute("关闭")}</button></div>
      {client && <ComputerAgentAccess key={agent?.agentId} port={agentPort} client={client} agent={agent} device={builtinDevice} theme={theme}/>}
    </> : <>
      {status?.state==='stopped'&&<p className="ln-computer-scope">{uiAttribute("默认关闭不占内存，闲置 {0} 分钟自动休眠。", Math.round(status.idleTimeoutSeconds/60 * 10)/10)}</p>}
      <div className="ln-computer-actions">
        {status?.available && status.state==='stopped'
          ? <button type="button" className="ln-action is-primary" disabled={busy} onClick={()=>void run('start')}>{uiAttribute("启动内置云电脑")}</button>
          : <button type="button" className="ln-action" disabled={busy} onClick={()=>void run('status')}>{uiAttribute(busy || status?.state==='starting'?'正在加载…':'刷新')}</button>}
      </div>
    </>}
  </section>
}
