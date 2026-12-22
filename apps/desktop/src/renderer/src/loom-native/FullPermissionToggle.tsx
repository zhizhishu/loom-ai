import { useInterfaceLanguage } from '../interface-language'
import { Icon } from './icons'
import './approval-dock.css'

type ToggleProps = {
  mode: 'full' | 'ask' | null
  ready: boolean
  busy: boolean
  error: boolean
  agentName: string
  onToggle: () => void
  onRetry: () => void
}

export function FullPermissionToggle(props: ToggleProps): React.JSX.Element {
  // A grant confirmation is never carried across an assistant or a mode transition.
  return <PermissionChip key={JSON.stringify([props.agentName, props.mode, props.ready, props.error, props.busy])} {...props}/>
}

function PermissionChip({ mode, ready, busy, error, agentName, onToggle, onRetry }: ToggleProps): React.JSX.Element {
  const en = useInterfaceLanguage() === 'en'
  const known = ready && mode !== null && !error
  const state = busy ? 'busy' : error ? 'error' : !known ? 'loading' : mode
  const label = {
    busy: en ? 'Updating access…' : '正在更改权限…',
    error: en ? 'Unknown · Retry' : '状态未知 · 重试',
    loading: en ? 'Reading access…' : '正在读取权限…',
    ask: en ? 'Approval required' : '需审批',
    full: en ? 'Full access on' : '全权限已开'
  }[state ?? 'loading']
  const hint = state === 'ask'
    ? (en ? `Approval required for ${agentName}. Click to enable full access.` : `当前需审批。点击为${agentName}开启全权限自动放行。`)
    : state === 'full'
      ? (en ? `Full access enabled for ${agentName}. Actions, workspace runs and file sharing proceed automatically. Click to switch back to approval mode.` : `已为${agentName}开启全权限：操作、工作区执行与文件分享将自动放行。点击切回审批模式。`)
      : state === 'error' ? (en ? 'Retry reading the current mode' : '重新读取实际权限，不会修改设置') : label
  return <span className="ln-permission-wrap">
    <button type="button" className="ln-permission-chip" data-mode={state}
      aria-pressed={known && !busy ? mode === 'full' : undefined} aria-busy={state === 'busy' || state === 'loading'}
      disabled={busy || (!known && !error)} title={hint} aria-label={agentName + ' · ' + label}
      onClick={() => { if (error) onRetry(); else if (known) onToggle() }}>
      {state === 'full' ? <i aria-hidden="true" className="ln-permission-dot"/> :
        state === 'ask' ? <Shield/> : <Icon name={state === 'error' ? 'refresh' : 'progress'} size={14}/>}
      {label}
    </button>
  </span>
}

export function Shield(): React.JSX.Element {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
    <path d="M10 2 17 5v4.7c0 4.1-3.3 6.8-7 8.3-3.7-1.5-7-4.2-7-8.3V5z"/><path d="M10 6v5m0 2v1"/>
  </svg>
}
