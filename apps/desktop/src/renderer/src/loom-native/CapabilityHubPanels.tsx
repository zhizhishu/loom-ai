import './capability-hub-panels.css'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import type { ThreadClient } from '../camp-client'
import { uiAttribute, useUiText } from '../interface-language'
import { readErrorMessage } from '../error-message'
import { ConfirmDialog, FormMessage, SurfaceDialog } from './Controls'
import { deleteHubRow, listHubRows, readHubDraft, saveHubDraft, type HubDraft, type HubRow } from './capability-service'
import { Icon } from './icons'

export type CapabilityHubKind = 'skill' | 'rule' | 'hook'
type HubProps = {
  kind: CapabilityHubKind; client: ThreadClient; theme: 'day' | 'night'; onChanged: () => void
  /** 设置工具栏发起的一次新建请求；独立面板未传此属性时保留自带入口。 */
  createRequest?: { handled(): void } | null
}
type Editor = { row?: HubRow; draft: HubDraft }

const LABELS = {
  skill: { title: '技能总库', create: '新建技能', empty: '还没有技能' },
  rule: { title: '规则总库', create: '新建规则', empty: '还没有规则' },
  hook: { title: 'Hook 总库', create: '新建 Hook', empty: '还没有 Hook' }
} as const

export function CapabilityDraftFields({ kind, draft, onChange, busy }: {
  kind: CapabilityHubKind; draft: HubDraft; onChange(next: HubDraft): void; busy: boolean
}) {
  const t = useUiText()
  return <fieldset className="ln-form-stack" disabled={busy}>
    <label className="ln-field"><span>{t('名称')}</span><input required maxLength={120} value={draft.name}
      onChange={e => onChange({ ...draft, name: e.target.value })}/></label>
    <label className="ln-field"><span>{t('说明')}</span><input required={kind === 'skill'} maxLength={400} value={draft.description}
      onChange={e => onChange({ ...draft, description: e.target.value })}/></label>
    <label className="ln-field"><span>{kind === 'hook' ? t('事件和命令（JSON）') : t('正文')}</span>
      <textarea required rows={7} maxLength={kind === 'skill' ? 32768 : 8000} value={draft.body}
        onChange={e => onChange({ ...draft, body: e.target.value })}/></label>
    {kind === 'hook' && <p className="ln-native-help">{t('请核对触发事件、命令和运行位置。保存不会批准执行。')}</p>}
  </fieldset>
}

export function CapabilityHubPanel(props: HubProps): JSX.Element {
  return <HubContent key={props.kind} {...props}/>
}

function HubContent({ kind, client, theme, onChanged, createRequest }: HubProps) {
  const t = useUiText()
  const [rows, setRows] = useState<HubRow[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editor, setEditor] = useState<Editor | null>(null)
  const [remove, setRemove] = useState<HubRow | null>(null)
  const generation = useRef(0)
  const scope = useRef(0)
  const lock = useRef(false)
  const label = LABELS[kind]
  const load = useCallback(async () => {
    const ticket = ++generation.current
    setLoading(true); setError('')
    try {
      const result = await listHubRows(client, kind)
      if (ticket === generation.current) setRows(result)
    } catch (cause) {
      if (ticket === generation.current) { setRows([]); setError(readErrorMessage(cause, uiAttribute('暂时读不到能力库，请重试。'))) }
    } finally { if (ticket === generation.current) setLoading(false) }
  }, [client, kind])
  useEffect(() => {
    setEditor(null); setRemove(null); setRows([]); setBusy(false); lock.current = false
    void load()
    return () => { generation.current++; scope.current++ }
  }, [load])
  const startCreate = useCallback(() => {
    if (lock.current) return
    setError(''); setEditor({ draft: { name: '', description: '', body: '' } })
  }, [])
  useEffect(() => {
    if (!createRequest) return
    startCreate()
    createRequest.handled()
  }, [createRequest, startCreate])
  const run = async (action: (current: () => boolean) => Promise<void>) => {
    if (lock.current) return
    const token = scope.current
    const current = () => token === scope.current
    lock.current = true; setBusy(true); setError('')
    try { await action(current) } catch (cause) {
      if (current()) setError(readErrorMessage(cause, t('未能保存更改，请重试。')))
    } finally { if (current()) { lock.current = false; setBusy(false) } }
  }
  const finish = async () => { setEditor(null); setRemove(null); await load(); onChanged() }
  const needle = query.trim().toLocaleLowerCase()
  const visible = rows.filter(row => (row.name + ' ' + row.description).toLocaleLowerCase().includes(needle))
  return <section className="ln-cap-block" aria-label={t(label.title)}>
    {createRequest === undefined && <div className="ln-panel-title"><h3>{t(label.title)}</h3>
      <button className="ln-action is-primary" type="button" disabled={busy} onClick={startCreate}>
        <Icon name="plus" size={14}/>{t(label.create)}
      </button></div>}
    <div className="ln-picker-filter"><label className="ln-cap-search"><Icon name="search" size={14}/>
      <input type="search" aria-label={t('搜索名称或说明')} placeholder={t('搜索名称或说明')} value={query} onChange={e => setQuery(e.target.value)}/></label>
      <button type="button" className="ln-action" disabled={loading || busy} onClick={() => void load()}>{t('刷新')}</button></div>
    {error && !editor && <FormMessage error>{error}</FormMessage>}
    {loading ? <p role="status">{t('正在读取能力…')}</p> : <div className="ln-cap-list">
      {visible.map(row => <article className="ln-review-card" key={row.id}>
        <h4>{row.name}</h4>{row.description && <p>{row.description}</p>}
        <small>{row.kind === 'skill' ? [
          row.editable ? t('自建') : row.skill.origin === 'official' ? t('内置') : t('已导入'),
          row.skill.lifecycleStatus === 'deleting' ? t('正在删除') : row.skill.enabled ? t('已启用') : t('已停用')
        ].join(' · ') : [t(row.snippet.source), t('已分配给 {0} 位助手', row.snippet.assignedCount),
          row.snippet.scope === 'project' ? t('当前项目') : t('总库')].join(' · ')}</small>
        {row.editable && <div className="ln-form-actions">
          <button className="ln-action" type="button" disabled={busy} onClick={() => void run(async current => {
            const draft = await readHubDraft(client, row); if (current()) setEditor({ row, draft })
          })}>{t('编辑')}</button>
          <button className="ln-action is-danger" type="button" disabled={busy} onClick={() => { setError(''); setRemove(row) }}>{t('删除')}</button>
        </div>}
      </article>)}
      {!visible.length && !error && <p className="ln-picker-empty">{needle ? t('没有匹配的能力') : t(label.empty)}</p>}
    </div>}
    <SurfaceDialog open={!!editor} title={t(editor?.row ? '编辑' : label.create)} theme={theme}
      onClose={() => { if (!busy) { setEditor(null); setError('') } }} className="ln-room-dialog ln-settings-dialog">
      {editor && <form className="ln-room-content" onSubmit={e => { e.preventDefault(); void run(async current => {
        await saveHubDraft(client, kind, editor.draft, editor.row); if (current()) await finish()
      }) }}>
        <CapabilityDraftFields kind={kind} draft={editor.draft} busy={busy} onChange={draft => setEditor({ ...editor, draft })}/>
        {error && <FormMessage error>{error}</FormMessage>}
        <footer className="ln-form-actions"><button className="ln-action" type="button" disabled={busy} onClick={() => { setEditor(null); setError('') }}>{t('取消')}</button>
          <button className="ln-action is-primary" type="submit" disabled={busy || !editor.draft.name.trim() || !editor.draft.body.trim() || (kind === 'skill' && !editor.draft.description.trim())}>{t('保存')}</button></footer>
      </form>}
    </SurfaceDialog>
    <ConfirmDialog open={!!remove} title={t('删除「{0}」？', remove?.name ?? '')} theme={theme} danger busy={busy}
      description={error || t('删除后，助手不能再从总库选择这项能力。')} confirmLabel={t('删除')}
      onCancel={() => { if (!busy) { setRemove(null); setError('') } }} onConfirm={() => { if (remove) void run(async current => {
        await deleteHubRow(client, remove); if (current()) await finish()
      }) }}/>
  </section>
}
