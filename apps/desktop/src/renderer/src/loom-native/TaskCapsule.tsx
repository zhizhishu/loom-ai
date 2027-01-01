// Adapted from RokBot TaskCapsule.tsx (MIT), © 2026 rokbot contributors. See THIRD_PARTY_NOTICES.md.
import { useEffect, useId, useRef, useState } from 'react'
import { uiAttribute, useInterfaceLanguage } from '../interface-language'
import { runProgressRows, type RunProgressSource } from './RunningActivity'
import './task-capsule.css'

function elapsed(start: number, now: number): string {
  if (!Number.isFinite(start)) return '—'
  const seconds = Math.max(0, Math.floor((now - start) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h${String(minutes % 60).padStart(2, '0')}m` : `${Math.floor(hours / 24)}d${hours % 24}h`
}

/** Local clock only. Reading/controlling a task uses the current conversation's existing run projection. */
export function TaskCapsule(source: RunProgressSource) {
  const en = useInterfaceLanguage() === 'en'
  const panelId = useId()
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let timer: number | undefined
    const tick = () => setNow(Date.now())
    const sync = () => {
      window.clearInterval(timer)
      if (document.hidden) return
      tick()
      timer = window.setInterval(tick, 1000)
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', sync) }
  }, [])
  useEffect(() => {
    if (!open) return
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])

  const rows = runProgressRows(source)
  if (!rows.length) return null
  const pending = rows.some(row => row.state.blocker !== null)
  const assistants = new Set(rows.map(row => row.run.agentId)).size
  const label = pending ? (en ? 'Needs your input' : '待你确认')
    : rows.every(row => row.state.kind === 'stopping') ? uiAttribute('正在停止…')
    : rows.every(row => row.state.kind === 'queued') ? uiAttribute('排队中')
    : rows.every(row => row.state.kind === 'waiting') ? uiAttribute('等待处理')
    : assistants > 1 ? (en ? `${assistants} assistants working together` : `${assistants} 位助手协同中`)
    : en ? 'Working · Chat ready' : '正在处理 · 可继续聊'
  const start = rows.reduce((first, { run }) => {
    const at = Date.parse(run.startedAt ?? run.createdAt)
    return Number.isFinite(at) ? Math.min(first, at) : first
  }, Infinity)
  const duration = elapsed(start, now)
  return <div className="ln-task-capsule" ref={root} data-pending={pending || undefined}>
    <button type="button" className="ln-task-capsule-trigger" data-testid="chat-task-capsule" ref={trigger}
      aria-label={`${label} · ${duration}`} title={label} aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={() => setOpen(value => !value)}>
      <span className="ln-task-capsule-dot" aria-hidden="true"/>
      <span className="ln-task-capsule-label">{label}</span>
      <span className="ln-task-capsule-clock">{duration}</span>
    </button>
    {open && <section id={panelId} className="ln-task-capsule-popover" data-testid="chat-task-capsule-popover" aria-label={label}>
      <strong>{label}</strong>
      <ul>{rows.map(({ run, name, state, canStop }) => <li key={run.id}>
        <span className="ln-task-capsule-who"><strong>{name}</strong><small>{state.label}</small></span>
        <span className="ln-task-capsule-clock">{elapsed(Date.parse(run.startedAt ?? run.createdAt), now)}</span>
        {canStop && source.onStopRun && <button type="button" className="ln-task-capsule-stop" data-testid="capsule-stop-btn"
          data-run-id={run.id} aria-label={uiAttribute('停止：{0}', name)} disabled={state.kind === 'stopping'}
          onClick={() => { setOpen(false); trigger.current?.focus(); source.onStopRun?.(run) }}>
          {state.kind === 'stopping' ? uiAttribute('正在停止…') : uiAttribute('停止')}
        </button>}
      </li>)}</ul>
      <p>{pending ? (en ? 'Review the pending request in the conversation.' : '请在对话中确认待处理的请求。')
        : en ? 'Tasks run in the background. You can ask another question in the main composer.' : '后台执行中，主输入框可随时插话提问。'}</p>
    </section>}
  </div>
}
