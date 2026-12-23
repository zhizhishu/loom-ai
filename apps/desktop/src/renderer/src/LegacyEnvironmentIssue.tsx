import './legacy-environment-issue.css'
import { useRef, useState } from 'react'
import type { AdapterKind, DiagnosticCheck } from '@contracts'
import { useThreadClient } from './camp-client'
import { Icon } from './loom-native/icons'
import { adapterLabel } from './runtime-products'
import { readErrorMessage } from './error-message'
import { useUiText } from './interface-language'
import './member-environment.css'

export function LegacyEnvironmentIssue({ check, disabled, onHandled }: { check: DiagnosticCheck; disabled: boolean; onHandled(): Promise<void> }): React.JSX.Element {
  const client = useThreadClient(), t = useUiText()
  const kind = check.subjectId as AdapterKind, handled = check.status === 'ok'
  const count = check.facts.find(fact => fact.key === 'variableCount')?.value ?? '0'
  const identity = check.facts.find(fact => fact.key === 'identity')?.value
  const [open, setOpen] = useState(false)
  const [values, setValues] = useState<Record<string,string> | null>(null)
  const [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false)
  const sequence = useRef(0)
  const read = async (): Promise<void> => {
    const request = ++sequence.current
    setError(null)
    try {
      const next = await client.request<Record<string,string>>('runtime.environmentLegacy.get', { runtimeKind: kind })
      if (request !== sequence.current) return
      setValues(next)
    } catch (error) { if (request === sequence.current) setError(readErrorMessage(error)) }
  }
  const acknowledge = async (): Promise<void> => {
    setBusy(true); setError(null)
    try { await client.request('runtime.environmentLegacy.acknowledge', { runtimeKind: kind, identity }); await onHandled() }
    catch (error) { setError(readErrorMessage(error)) } finally { setBusy(false) }
  }
  return <article className="diagnostics-issue legacy-environment-issue">
    <span className="diagnostics-issue-mark" aria-hidden="true"><Icon name="settings" /></span>
    <div className="diagnostics-issue-copy">
      <div><h3>{t('{0} 的旧环境变量', adapterLabel(kind))}</h3><span>{handled ? t('已处理') : t('待迁移')}</span></div>
      <p>{handled ? t('已保留 {0} 个旧变量，随时可以查看', count) : t('已停用 {0} 个旧变量，请把还要用的复制到对应助手的配置中并保存', count)}</p>
      {!handled && <small>{t('标记已处理不会自动迁移变量，也不会删除原值')}</small>}
    </div>
    {!handled && <div className="diagnostics-issue-action">
      <button type="button" className="ln-action" disabled={disabled || busy} onClick={() => void acknowledge()}>{busy ? t('正在标记…') : t('标记已处理')}</button>
    </div>}
    <details className="diagnostics-details legacy-environment-details" open={open} onToggle={event => {
      const expanded = event.currentTarget.open; setOpen(expanded)
      if (expanded) void read()
      else { sequence.current++; setValues(null) }
    }}><summary><span>{t('查看旧配置')}</span></summary>
      {open && <div className="legacy-json-view"><textarea readOnly aria-label={t('{0} 的旧环境变量（只读 JSON）', adapterLabel(kind))} rows={Math.min(Number(count) + 2, 12)} value={values ? JSON.stringify(values, null, 2) : ''} spellCheck={false}/><div><span>{t('只读')}</span></div></div>}
    </details>
    {error && <p className="environment-error legacy-error" role="alert">{error}</p>}
  </article>
}
