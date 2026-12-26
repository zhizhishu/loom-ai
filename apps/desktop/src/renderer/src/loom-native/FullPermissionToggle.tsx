import { useEffect, useRef, useState } from 'react'
import * as Menu from '@radix-ui/react-dropdown-menu'
import { useUiText } from '../interface-language'
import type { ComputerAgentMode, ComputerAgentPort } from './host-services'
import { Icon } from './icons'
import './approval-dock.css'

// Writes outlive the menu that started them: a reopened menu waits for the same
// assistant's pending write before reading, so it never shows the pre-write mode.
const pendingWrites = new Map<string, Promise<unknown>>()

/** Only mounted inside the engine's context menu. Read the current assistant's
 * saved policy on each open, including changes made in the computer pane. */
export function FullPermissionToggle({ port, agentId }: { port: ComputerAgentPort; agentId: string }) {
  const t = useUiText()
  const [mode, setMode] = useState<ComputerAgentMode | null>(null)
  const [error, setError] = useState(false)
  const [revision, refresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const generation = useRef(0)

  useEffect(() => {
    const ticket = ++generation.current
    pending.current = false
    setMode(null); setError(false); setBusy(false)
    if (!port.modeStatus) return
    const read = async () => {
      await pendingWrites.get(agentId)?.catch(() => {})
      return port.modeStatus!(agentId)
    }
    void read().then(result => {
      if (ticket !== generation.current) return
      if (result.assistantId !== agentId || (result.mode !== 'full' && result.mode !== 'ask')) throw Error('mode mismatch')
      setMode(result.mode)
    }).catch(() => { if (ticket === generation.current) setError(true) })
    return () => { ++generation.current }
  }, [agentId, port, revision])

  async function choose(next: ComputerAgentMode) {
    if (!port.setMode || !mode || error || pending.current || next === mode) return
    const ticket = generation.current
    pending.current = true; setBusy(true)
    try {
      const write = port.setMode(agentId, next)
      pendingWrites.set(agentId, write)
      void write.catch(() => {}).then(() => { if (pendingWrites.get(agentId) === write) pendingWrites.delete(agentId) })
      const result = await write
      if (ticket !== generation.current) return
      if (result.assistantId !== agentId || result.mode !== next) throw Error('mode mismatch')
      setMode(next)
    } catch {
      if (ticket === generation.current) { setMode(null); setError(true) }
    } finally {
      if (ticket === generation.current) { pending.current = false; setBusy(false) }
    }
  }

  if (error) return <Menu.Item className="ln-choice-item" onSelect={event => {
    event.preventDefault(); refresh(value => value + 1)
  }}>{t('权限状态未知，重新读取')}</Menu.Item>
  if (!mode) return <Menu.Item className="ln-choice-item" disabled>{t('正在读取权限…')}</Menu.Item>
  return <Menu.RadioGroup value={mode} aria-label={t('助手操作模式')} aria-busy={busy}>
    {(['ask', 'full'] as const).map(value => <Menu.RadioItem key={value} className="ln-choice-item ln-permission-chip"
      value={value} disabled={busy} onSelect={event => {
        if (mode !== value) { event.preventDefault(); void choose(value) }
      }}>
      <span><strong>{value === 'ask' ? t('需审批') : t('全权限')}</strong>
        {value === 'full' && <small>{t('自动放行此助手可执行的操作')}</small>}</span>
      <Menu.ItemIndicator className="ln-choice-check"><Icon name="check" size={14}/></Menu.ItemIndicator>
    </Menu.RadioItem>)}
    {busy && <small role="status">{t('正在更改权限…')}</small>}
  </Menu.RadioGroup>
}

export function Shield(): React.JSX.Element {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M10 2 17 5v4.7c0 4.1-3.3 6.8-7 8.3-3.7-1.5-7-4.2-7-8.3V5z"/><path d="M10 6v5m0 2v1"/>
  </svg>
}
