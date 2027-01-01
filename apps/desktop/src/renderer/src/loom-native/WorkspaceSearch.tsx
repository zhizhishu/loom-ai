import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { useInterfaceLanguage, useUiText } from '../interface-language'
import type { ArtifactSelection, ConversationItem, WorkItem } from './types'
import { searchWorkspaceDestinations, type WorkspaceDestination } from './workspace-destinations'
import type { WorkspaceSearchResults } from './workspace-search'
import { Avatar } from './Avatar'
import { Icon, type IconName } from './icons'
import './quick-ask.css'

type SearchRow = { key: string; title: string; detail?: string; leading: ReactNode; open(): void }
const glyph = (name: IconName) => <span className="ln-search-kind"><Icon name={name} size={18}/></span>

export function WorkspaceSearch({ inputRef, results, query, onQuery, onClose, onDestination, onConversation, onAssistant, onWork, onArtifact }: {
  inputRef?: Ref<HTMLInputElement>; results: WorkspaceSearchResults; query: string; onQuery(query: string): void; onClose(): void
  onDestination(destination: WorkspaceDestination): void
  onConversation(item: ConversationItem): void; onAssistant(agentId: string): void
  onWork(item: WorkItem): void; onArtifact(selection: ArtifactSelection): void
}) {
  const t = useUiText()
  const quickOpen = useInterfaceLanguage() === 'en' ? 'Quick open' : '快速打开'
  const listId = useId()
  const optionId = (key: string) => `${listId}-${encodeURIComponent(key)}`
  const activeRef = useRef<HTMLButtonElement>(null)
  const [cursor, setCursor] = useState<{ query: string; key: string } | null>(null)
  const destinations = searchWorkspaceDestinations(query, t)
  const destinationRow = (hit: WorkspaceDestination): SearchRow => ({
    key: `${hit.kind}:${hit.id}`, title: t(hit.title), leading: glyph(hit.icon), open: () => onDestination(hit)
  })
  const groups: { label: string; rows: SearchRow[] }[] = [
    { label: t('页面'), rows: destinations.filter(hit => hit.kind === 'page').map(destinationRow) },
    { label: t('设置'), rows: destinations.filter(hit => hit.kind === 'settings').map(destinationRow) },
    { label: t('对话'), rows: results.conversations.map(item => ({
      key: 'thread:' + item.id, title: item.title, detail: item.subtitle || t('打开这段对话'),
      leading: glyph('chat'), open: () => onConversation(item)
    })) },
    { label: t('助手'), rows: results.assistants.map(agent => ({
      key: 'assistant:' + agent.agentId, title: agent.displayName, detail: t('查看助手资料和能力'),
      leading: <Avatar agent={agent} size={32}/>, open: () => onAssistant(agent.agentId)
    })) },
    { label: t('工作'), rows: results.work.map(item => ({
      key: 'work:' + item.task.taskId, title: item.task.title, detail: item.mission.title,
      leading: glyph('board'), open: () => onWork(item)
    })) },
    { label: t('成果'), rows: results.artifacts.map(selection => ({
      key: 'artifact:' + selection.artifact.artifactId, title: selection.artifact.relativePath.split(/[\\/]/).pop() || selection.artifact.relativePath,
      detail: `${selection.bundle.mission.title} · ${selection.artifact.relativePath}`, leading: glyph('file'), open: () => onArtifact(selection)
    })) }
  ]

  // Selection follows a result's identity across live projection refreshes, not a stale array index.
  const rows = groups.flatMap(group => group.rows)
  const index = cursor?.query === query ? Math.max(0, rows.findIndex(row => row.key === cursor.key)) : 0
  const active = rows[index]
  const total = destinations.length + results.total // Includes projection hits beyond their display caps.
  useEffect(() => { activeRef.current?.scrollIntoView?.({ block: 'nearest' }) }, [active?.key, index])
  const choose = (row: SearchRow) => {
    onClose() // A leave confirmation, if needed, must be the foreground dialog.
    row.open()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
    switch (event.key) {
      case 'ArrowUp':
      case 'ArrowDown': {
        event.preventDefault()
        const next = rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]
        if (next) setCursor({ query, key: next.key })
        break
      }
      case 'Enter':
        event.preventDefault()
        if (active) choose(active)
        break
      case 'Escape':
        event.preventDefault()
        onClose()
        break
    }
  }

  return <>
    <div className="ln-search-field ln-spotlight-search"><Icon name="search"/><input ref={inputRef} type="search" autoFocus data-dialog-initial-focus role="combobox" aria-label={t('全局搜索')}
      aria-autocomplete="list" aria-expanded={true} aria-controls={listId} aria-activedescendant={active && optionId(active.key)}
      placeholder={t('搜对话、助手、设置或文件…')} value={query} onKeyDown={onKeyDown}
      onChange={event => { setCursor(null); onQuery(event.target.value) }}/>
      {query && <button type="button" className="ln-qa-circle" aria-label={t('清空搜索')} onClick={event => {
        setCursor(null); onQuery(''); event.currentTarget.parentElement?.querySelector('input')?.focus()
      }}><Icon name="close" size={12}/></button>}
    </div>
    <div className="ln-global-search-results">
      <p className="ln-search-summary" role="status">{query.trim()
        ? total ? t('找到 {0} 项', total) : t('没找到相关内容')
        : quickOpen}</p>
      <div role="listbox" id={listId} aria-label={t('搜索结果')}>
        {groups.map(group => group.rows.length > 0 && <section key={group.label} role="group" aria-label={group.label} className="ln-global-search-group">
          <h3 aria-hidden="true">{group.label}</h3>
          {group.rows.map(row => <button key={row.key} id={optionId(row.key)} ref={row === active ? activeRef : undefined}
            type="button" role="option" tabIndex={-1} aria-selected={row === active} className="ln-global-search-hit"
            onMouseMove={() => { if (row !== active) setCursor({ query, key: row.key }) }}
            onMouseDown={event => event.preventDefault()} onClick={() => choose(row)}>
            {row.leading}<span><strong>{row.title}</strong>{row.detail && <small>{row.detail}</small>}</span><Icon name="right" size={14}/>
          </button>)}
        </section>)}
      </div>
      {!rows.length && <div className="ln-search-empty"><Icon name="search" size={28}/><p>{t('试试页面名称、设置或文件名')}</p></div>}
    </div>
  </>
}
