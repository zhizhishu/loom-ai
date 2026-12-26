import { useEffect, useId, useMemo, useState } from 'react'
import type { AgentProfile } from '@contracts'
import { Icon, IconButton } from './icons'
import { useUiText } from '../interface-language'
import type { SettingsSectionId } from './settings-sections'
import {
  SETUP_CHECKLIST_DISMISSED_KEY,
  SETUP_CHECKLIST_ITEMS,
  SETUP_CHECKLIST_OPTIONAL_ITEMS,
  SETUP_ITEM_ACTIONS,
  setupChecklistRemaining,
  setupChecklistStates,
  type SetupChecklistItem
} from './setup-checklist'
import './first-run.css'

const ITEM_LABELS: Record<SetupChecklistItem, string> = {
  assistant: '建立一位助手',
  runtime: '为助手选择 AI 引擎',
  mcp: '连接外部工具',
  workspace: '设置默认工作目录'
}

const ITEM_DESCRIPTIONS: Partial<Record<SetupChecklistItem, string>> = {
  mcp: '比如 GitHub、浏览器，让助手能操作它们',
  workspace: '助手读写文件的默认位置'
}

const COMPACT_QUERY = '(max-width: 767px)'

/** Narrow windows start with the guide folded into one bar; desktop keeps the full checklist. */
function useCompactGuide() {
  const [compact, setCompact] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(COMPACT_QUERY).matches)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(COMPACT_QUERY)
    const update = () => setCompact(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return compact
}

/** Mikka setup-checklist 的首启引导：只读现有投影/本地工作区偏好，不发明后端事实；
 * 点项目深链到真实设置分区。关闭是本地展示偏好，不是完成状态。 */
export function SetupChecklist({ agents, hasWorkspaceDefault, hasMcpConnection, onOpenSettings, onCreateAssistant }: {
  agents: readonly AgentProfile[]
  hasWorkspaceDefault: boolean
  hasMcpConnection: boolean
  onOpenSettings(section: SettingsSectionId): void
  onCreateAssistant(): void
}) {
  const t = useUiText()
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(SETUP_CHECKLIST_DISMISSED_KEY) === '1' } catch { return false }
  })
  const [expanded, setExpanded] = useState(false)
  const compact = useCompactGuide()
  const listId = useId()
  const input = useMemo(() => ({ agents, hasWorkspaceDefault, hasMcpConnection }), [agents, hasWorkspaceDefault, hasMcpConnection])
  const states = setupChecklistStates(input)
  const remaining = setupChecklistRemaining(input)
  if (dismissed || remaining === 0) return null
  const dismiss = () => {
    try { localStorage.setItem(SETUP_CHECKLIST_DISMISSED_KEY, '1') } catch { /* storage may be disabled */ }
    setDismissed(true)
  }
  const showList = !compact || expanded
  return <section className="ln-setup-checklist" data-compact={compact || undefined} aria-label={t('开始前的准备')}>
    {compact
      ? <header>
        <button type="button" className="ln-setup-toggle" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(open => !open)}>
          <strong>{t('开始使用 LOOM')}</strong><span aria-hidden="true">·</span><span>{t('还剩 {0} 项', remaining)}</span>
          <Icon name={expanded ? 'up' : 'down'} size={16}/>
        </button>
        <IconButton icon="close" label={t('关闭引导')} onClick={dismiss}/>
      </header>
      : <header><strong>{t('开始使用 LOOM')}</strong><span>{t('还剩 {0} 项', remaining)}</span><IconButton icon="close" label={t('关闭引导')} onClick={dismiss}/></header>}
    {showList && <ol id={listId}>{SETUP_CHECKLIST_ITEMS.map(item => {
      const state = states[item]
      const done = state === 'done'
      const optional = SETUP_CHECKLIST_OPTIONAL_ITEMS.includes(item)
      const section = SETUP_ITEM_ACTIONS[item]
      const description = ITEM_DESCRIPTIONS[item]
      return <li key={item} data-state={state}>
        <Icon name={done ? 'check' : optional ? 'minus' : 'progress'} size={16}/>
        <span className="ln-setup-item">
          <strong>{t(ITEM_LABELS[item])}{optional && <em className="ln-setup-optional">{t('可选')}</em>}</strong>
          {description && <small>{t(description)}</small>}
        </span>
        {!done && (item === 'assistant'
          ? <button type="button" onClick={onCreateAssistant}>{t('新建助手')}</button>
          : section ? <button type="button" data-section={section} onClick={() => onOpenSettings(section)}>{item === 'runtime' ? t('选引擎') : item === 'mcp' ? t('连接') : t('选目录')}</button> : null)}
      </li>
    })}</ol>}
  </section>
}
