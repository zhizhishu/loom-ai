import { useEffect, useMemo, useRef, useState } from 'react'
import type { SkillImportInspection } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { createCapabilityPort, setSkillMetadata, type LibrarySkillView } from './capability-service'
import { ChoiceMenu, FormMessage, SurfaceDialog, UnsavedNotice } from './Controls'
import { Icon } from './icons'
import { readMcpConnections, type McpConnectionRead } from './mcp-service'
import { hookRiskWarning } from './native-source-presentation'
import type { CapabilityCatalog } from '../member-catalog-model'
import { loadedSkillAssignments, matchesVisibility, scopeChoicesFor, scopeLabel, skillScopePatch, visibilityChoices } from './capability-scope'
import { SkillAssignmentEditor, useSkillAssignmentAgents } from './SkillAssignmentEditor'
import { UiText, uiAttribute } from '../interface-language'

type McpSummary = Pick<McpConnectionRead, 'serverId' | 'name' | 'enabled' | 'executionLocation'>

// 助手目录的 scope 是可见范围，不是 MCP 运行位置。只按 serverId 关联 LOOM 的连接清单。
export function useManagedMcp(client: BusinessEnvironment['client'], visible: boolean, catalog?: CapabilityCatalog | null) {
  const [rows, setRows] = useState<Map<string, McpSummary> | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    setRows(null)
    setError('')
    if (!visible) return
    let active = true
    void readMcpConnections(client).then(result => {
      if (!active) return
      if (result.status === 'error') { setError(result.message); return }
      if (result.fileIssue) { setError(uiAttribute('读不到 MCP 配置，请到「已连接 MCP」检查。')); return }
      const next = new Map<string, McpSummary>()
      for (const { serverId, name, enabled, executionLocation } of result.connections) {
        next.set(serverId, { serverId, name, enabled, executionLocation })
      }
      setRows(next)
    })
    return () => { active = false }
  }, [client, visible, catalog])
  return { rows, error }
}

export function McpBadges({ connection }: { connection?: McpSummary | undefined }) {
  if (!connection) return null
  return <span style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
    <span className="ln-run-badge">{connection.executionLocation === 'host' ? uiAttribute('云端主机') : uiAttribute('本机与设备')}</span>
    <span className="ln-run-badge">{uiAttribute('LOOM 托管')}</span>
    <span className="ln-run-badge">{connection.enabled ? uiAttribute('已启用') : uiAttribute('已停用')}</span>
  </span>
}

export function CapabilityLibrary({ open, environment, theme = 'day', onClose, onChanged }: {
  open: boolean; environment: BusinessEnvironment; theme?: 'day' | 'night'; onClose(): void; onChanged(): void
}) {
  const port = useMemo(() => createCapabilityPort(environment.client), [environment.client])
  const [tab, setTab] = useState<'skills' | 'mcp' | 'rule' | 'hook'>('skills')
  const mcp = useManagedMcp(environment.client, open && tab === 'mcp')
  const [path, setPath] = useState('')
  const [visibility,setVisibility] = useState('all')
  const [inspection, setInspection] = useState<SkillImportInspection | null>(null)
  const [library, setLibrary] = useState<readonly LibrarySkillView[]>([])
  const { agents: assignmentAgents, error: assignmentAgentsError } = useSkillAssignmentAgents(environment.client)
  const [name, setName] = useState('')
  const [body, setBody] = useState('')
  const [hookEvent, setHookEvent] = useState('Stop')
  const [hookCommand, setHookCommand] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [discard, setDiscard] = useState(false)
  const [reviewHook, setReviewHook] = useState(false)
  const [pendingRegistration, setPendingRegistration] = useState<string | null>(null)
  const commits = useRef(new Map<string,string>())
  const snippetId = useRef<string | null>(null)
  const generation = useRef(0)
  const dirty = !!name || !!body || !!hookCommand
  useEffect(() => {
    if (!open) return
    const ticket = ++generation.current
    setError(''); setNotice(''); setDiscard(false)
    void port.listLibrary().then(value => { if (ticket === generation.current) setLibrary(value) })
      .catch(cause => { if (ticket === generation.current) setError(cause instanceof Error ? cause.message : uiAttribute('暂时读不到技能库，请稍后重试。')) })
    return () => { generation.current++ }
  }, [port,open])
  const execute = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try { await action() } catch (cause) { setError(cause instanceof Error ? cause.message : uiAttribute('保存失败，请重试。')) } finally { setBusy(false) }
  }
  const inspect = () => execute(async () => {
    const result = await port.inspectSkill(path)
    setInspection(result)
  })
  const register = (id: string) => execute(async () => {
    await port.registerSkill(id); setPendingRegistration(null)
    setNotice(uiAttribute('已加入能力库。到助手的能力页勾选并保存后生效。')); onChanged()
  })
  const commit = (candidateName: string) => execute(async () => {
    if (!inspection) return
    const candidate = inspection.candidates.find(item => item.name === candidateName)
    if (!candidate) return
    const identity = `${inspection.stagingToken}:${candidateName}:${candidate.contentDigest}`
    if (!commits.current.has(identity)) commits.current.set(identity,crypto.randomUUID())
    const result = await port.commitSkill(inspection, { candidateName, expectedSkillVersion: candidate.existingSkillVersion,
      confirmUpdate: candidate.importAction === 'update', commandId: commits.current.get(identity)! })
    if (result.status !== 'applied') throw new Error(result.message || uiAttribute('无法导入这个技能。'))
    if (!result.skillId) throw new Error(uiAttribute('导入后没拿到技能编号。请先刷新能力库，别重复导入。'))
    setPendingRegistration(result.skillId)
    await port.registerSkill(result.skillId); setPendingRegistration(null)
    setNotice(uiAttribute('已加入能力库，还没有分配给助手。')); onChanged()
    setLibrary(await port.listLibrary())
  })
  const hookBody = JSON.stringify({ hooks: { [hookEvent]: [{ hooks: [{ type:'command', command:hookCommand, timeout:30 }] }] } },null,2)
  const create = () => execute(async () => {
    if (tab !== 'rule' && tab !== 'hook') return
    if (!name.trim() || !(tab === 'hook' ? hookCommand.trim() : body.trim())) throw new Error(uiAttribute('请填写名称和内容。'))
    const id = snippetId.current ??= `user-${crypto.randomUUID()}`
    if (tab === 'rule') await port.putRule({ id, name:name.trim(), body, scope:'cloud' })
    else await port.putHook({ id, name:name.trim(), body:hookBody, scope:'cloud', note:`${hookEvent} · 需确认后启用` })
    snippetId.current = null; setName(''); setBody(''); setHookCommand(''); setReviewHook(false)
    setNotice(uiAttribute('已加入能力库，还没有分配给助手。')); onChanged()
  })
  return <SurfaceDialog open={open} title={uiAttribute("能力库")} description={uiAttribute("在这里管理技能、工具和规则，再选给需要的助手。")} theme={theme} onClose={() => { if (!busy) { if (dirty) setDiscard(true); else onClose() } }} className="ln-room-dialog"><div className="ln-room-content">
    <nav className="ln-segment-tabs" aria-label={uiAttribute("能力类型")} style={{marginBottom:20}}>
      {(['skills','mcp','rule','hook'] as const).map(value => <button type="button" key={value} className={tab === value ? 'is-selected' : ''}
        aria-pressed={tab === value} disabled={busy} onClick={() => { setTab(value); setError(''); setNotice('') }}>
        {value === 'skills' ? 'Skills' : value === 'mcp' ? uiAttribute('工具（MCP）') : value === 'rule' ? uiAttribute('规则') : 'Hooks'}
      </button>)}
    </nav>
    {tab === 'mcp' ? <>
      <p className="ln-native-help">{uiAttribute('在「设置 › 插件与扩展」管理连接，启用后再为助手勾选。')}</p>
      {mcp.error ? <FormMessage error>{mcp.error}</FormMessage>
        : !mcp.rows ? <p role="status">{uiAttribute('正在读取 MCP 连接…')}</p>
        : !mcp.rows.size ? <p className="ln-picker-empty">{uiAttribute('还没有 MCP 连接')}</p>
        : [...mcp.rows.values()].map(row => <article className="ln-cap-item" key={row.serverId} data-mcp-id={row.serverId}>
          <div className="ln-cap-main"><Icon name="globe" size={18}/>
            <div className="ln-cap-copy"><strong>{row.name}</strong><McpBadges connection={row}/></div>
          </div>
        </article>)}
    </> : tab === 'skills' ? <>
      <label className="ln-field"><span>{<UiText zh={"Skill 文件夹"} />}</span><input value={path} aria-label={uiAttribute("Skill 文件夹路径")} onChange={event => { setPath(event.target.value); setInspection(null) }} placeholder={uiAttribute("连接电脑上的技能文件夹路径")} disabled={busy}/><small>{<UiText zh={"请输入连接电脑上的路径。检查只会读取文件，不会导入或运行。"} />}</small></label>
      <button type="button" className="ln-action" disabled={busy || !path.trim()} onClick={() => { void inspect() }}><Icon name="search" size={14}/>{busy ? uiAttribute('处理中…') : uiAttribute('检查文件夹')}</button>
      {inspection && <div style={{marginTop:16}}>{inspection.candidates.map(candidate => <article className="ln-cap-item" key={candidate.name}><div className="ln-cap-main"><Icon name="bulb" size={20}/><div className="ln-cap-copy"><strong>{candidate.name}</strong><p>{candidate.description}</p><p>{candidate.fileCount} {<UiText zh={"个文件 ·"} />} {candidate.totalBytes} {<UiText zh={"字节"} />}</p></div><button type="button" className="ln-action" disabled={busy || !!pendingRegistration || candidate.importAction === 'official_conflict'} onClick={() => { void commit(candidate.name) }}>{candidate.importAction === 'update' ? uiAttribute('确认更新') : candidate.importAction === 'official_conflict' ? uiAttribute('与内置技能重名') : uiAttribute('导入')}</button></div><details className="ln-cap-detail"><summary>{<UiText zh={"来源与检查结果"} />}</summary><p>{candidate.sourcePath}</p><pre>{JSON.stringify(candidate.riskSummary,null,2)}</pre></details></article>)}{inspection.rejectedCandidates.map((candidate,index) => <FormMessage error key={index}>{candidate.message}</FormMessage>)}</div>}
      {pendingRegistration && <div className="ln-review-card"><p>{<UiText zh={"技能已导入，但还不能选给助手。点下方按钮重试，不用重新导入。"} />}</p><button type="button" className="ln-action" disabled={busy} onClick={() => { void register(pendingRegistration) }}>{<UiText zh={"重试加入能力库"} />}</button></div>}
      <div className="ln-panel-title" style={{marginTop:24}}><h3>{<UiText zh={"已有技能"} />}</h3><small>{library.length} {<UiText zh={"项"} />}</small></div>
      <ChoiceMenu label={uiAttribute("技能可见范围")} value={visibility} onChange={setVisibility} theme={theme} choices={visibilityChoices()}/>
      {assignmentAgentsError && <FormMessage error>{assignmentAgentsError}</FormMessage>}
      {library.filter(skill => matchesVisibility(skill.visibilityScope,visibility) && skill.lifecycleStatus === 'active' && skill.managementPolicy !== 'system_required').map(skill => {
        const assigned = loadedSkillAssignments(skill.assignedAgentIds)
        return <article className="ln-cap-item" key={skill.id}><div className="ln-cap-main"><Icon name="bulb" size={18}/><div className="ln-cap-copy"><strong>{skill.name}</strong><p>{<UiText zh={"库内版本"} />} {skill.version} · {scopeLabel(skill.visibilityScope,!!skill.learned)}</p>
      {skill.learned && <ChoiceMenu label={uiAttribute('{0} 的可见范围', skill.name)} value={skill.visibilityScope??'private'} theme={theme} choices={scopeChoicesFor(skill.visibilityScope)} onChange={value=>{const scope=value as import('@contracts').SkillVisibilityScope;const patch=skillScopePatch(scope,assigned);if(!patch){setError(uiAttribute('暂时读不到已选的助手，请先刷新再修改。'));return}void execute(async()=>{await setSkillMetadata(environment.client,skill.id,skill.version,patch);setLibrary(await port.listLibrary());onChanged()})}}/>}
      {skill.learned && skill.visibilityScope === 'assigned' && <SkillAssignmentEditor skillName={skill.name} agents={assignmentAgents} selected={assigned} disabled={busy} onChange={next=>{void execute(async()=>{await setSkillMetadata(environment.client,skill.id,skill.version,{visibilityScope:'assigned',assignedAgentIds:[...next]});setLibrary(await port.listLibrary());setNotice(uiAttribute('指定助手已保存。'));onChanged()})}}/>}</div><button type="button" className="ln-action" disabled={busy} onClick={() => { void register(skill.id) }}>{<UiText zh={"添加到能力库"} />}</button></div></article>
      })}
    </> : <>
      <label className="ln-field"><span>{<UiText zh={"名称"} />}</span><input value={name} maxLength={120} aria-label={uiAttribute("能力名称")} placeholder={tab === 'rule' ? uiAttribute('例如：前端代码约定') : uiAttribute('例如：任务结束后检查')} onChange={event => setName(event.target.value)}/></label>
      {tab === 'rule' ? <label className="ln-field"><span>{<UiText zh={"规则正文"} />}</span><textarea value={body} rows={6} maxLength={8000} aria-label={uiAttribute("规则正文")} placeholder={uiAttribute("描述可执行的工作约定，例如使用 pnpm、修改后运行类型检查。")} onChange={event => setBody(event.target.value)}/><small>{<UiText zh={"规则是给助手的指引，不会获得额外文件或账号权限。"} />}</small></label>
        : <><label className="ln-field"><span>{<UiText zh={"触发时机"} />}</span><ChoiceMenu label={uiAttribute("Hook 触发时机")} theme={theme} value={hookEvent} onChange={setHookEvent} choices={[{value:'Stop',label:uiAttribute('本轮结束时')},{value:'SessionStart',label:uiAttribute('会话开始时')},{value:'PostToolUse',label:uiAttribute('工具完成后')}]}/></label><label className="ln-field"><span>{<UiText zh={"执行命令"} />}</span><textarea value={hookCommand} aria-label={uiAttribute("Hook 执行命令")} rows={3} onChange={event => setHookCommand(event.target.value)} placeholder={uiAttribute("例如：pnpm typecheck")}/><small>{<UiText zh={"保存不会运行命令。分配给助手前，请核对命令和执行范围。"} />}</small></label></>}
      <footer className="ln-form-actions"><small>{<UiText zh={"保存后不会自动分配。"} />}</small><button type="button" className="ln-action is-primary" disabled={busy || !name.trim() || !(tab === 'hook' ? hookCommand.trim() : body.trim())} onClick={() => { if (tab === 'hook') setReviewHook(true); else void create() }}>{<UiText zh={"添加到能力库"} />}</button></footer>
    </>}
    {error && <FormMessage error>{error}</FormMessage>}{notice && <FormMessage>{notice}</FormMessage>}
  </div>{discard && <UnsavedNotice onKeep={() => setDiscard(false)} onDiscard={() => { setName(''); setBody(''); setHookCommand(''); setDiscard(false); onClose() }}/>}
  <SurfaceDialog open={reviewHook} title={uiAttribute("核对 Hook 命令")} description={uiAttribute("这里只保存命令，不会运行或授权给助手。")} theme={theme} onClose={() => { if (!busy) setReviewHook(false) }} className="ln-room-dialog"><div className="ln-room-content"><FormMessage error>{hookRiskWarning()}</FormMessage><div className="ln-review-card"><h3>{name}</h3><pre>{hookBody}</pre></div>{error && <FormMessage error>{error}</FormMessage>}<footer className="ln-form-actions"><button type="button" className="ln-action" onClick={() => setReviewHook(false)} disabled={busy}>{<UiText zh={"返回修改"} />}</button><button type="button" className="ln-action is-primary" disabled={busy} onClick={() => { void create() }}>{<UiText zh={"保存定义，不执行"} />}</button></footer></div></SurfaceDialog>
  </SurfaceDialog>
}
