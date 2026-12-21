import { useEffect, useRef, useState } from 'react'
import { useUiText } from '../interface-language'
import type { ChatProposalContext } from './AgentMarkdown'
import type { CapabilityProposal } from './capability-proposal'
import { putHook, putRule, readCapabilityCatalog, saveCapabilitySelections } from './capability-service'
import { createMcpConnection, readMcpConnections } from './mcp-service'

type Receipt = 'ready' | 'pending' | 'saved' | 'enabled' | 'partial' | 'unknown' | 'refused'

export function ChatCapabilityProposalCard({ proposal, context }: {
  proposal: CapabilityProposal; context: ChatProposalContext
}) {
  const t = useUiText()
  const [body, setBody] = useState(proposal.body)
  const [receipt, setReceipt] = useState<Receipt>('ready')
  const [target, setTarget] = useState('')
  // React may batch two clicks before updating disabled. Latch before the first await.
  const latched = useRef(false)
  const identity = useRef<object | null>(null)
  useEffect(() => {
    identity.current = {}
    return () => { identity.current = null }
  }, [context.client, context.agentId])
  const { kind, name, description } = proposal
  const editable = kind === 'skill' || kind === 'rule'
  const agent = context.agentName?.trim() || context.agentId
  const changed = () => { try { context.onApplied?.() } catch { /* A refresh is not a write receipt. */ } }

  async function apply(enable: boolean) {
    if (latched.current || !identity.current || (enable && (!editable || !context.agentId))
      || (editable && (!body.trim() || body.length > 8000))) return
    const token = identity.current
    const { client, agentId } = context
    latched.current = true
    setReceipt('pending')
    let created = false
    let writing = false
    try {
      if (proposal.kind === 'mcp') {
        const read = await readMcpConnections(client)
        if (identity.current !== token) { setReceipt('refused'); return }
        if (read.status !== 'ready' || read.fileIssue || read.permissionIssue) { setReceipt('refused'); return }
        const mcp = proposal.mcp
        const fields = mcp.transport === 'http'
          ? { ...mcp, name, headers: [], executionLocation: 'host' as const }
          : { ...mcp, name, env: [], executionLocation: 'node' as const }
        writing = true
        const result = await createMcpConnection(client, fields, read.configDigest)
        if (result.status !== 'applied') { setReceipt('refused'); return }
      } else {
        writing = true
        const saved = proposal.kind === 'skill'
          ? await client.request<{ id: string; skillId: string }>('skills.create', { name, description, body })
          : await (proposal.kind === 'rule' ? putRule : putHook)(client, { id: null, name, note: description, body, scope: 'cloud' })
        if (!saved || typeof saved.id !== 'string' || !saved.id.trim()
          || (proposal.kind === 'skill' ? !('skillId' in saved) || !saved.skillId || saved.id !== `library:${saved.skillId}`
            : !('kind' in saved) || saved.kind !== proposal.kind)) { setReceipt('unknown'); return }
        created = true
        if (enable && agentId) {
          setTarget(agent || agentId)
          if (identity.current !== token) { setReceipt('partial'); changed(); return }
          const catalog = await readCapabilityCatalog(client, agentId)
          const matches = catalog?.items?.filter(item => item.kind === kind && item.id === saved.id)
          if (identity.current !== token || catalog?.agentId !== agentId || matches?.length !== 1) {
            setReceipt('partial'); changed(); return
          }
          if (!matches[0].selected) {
            const draft = catalog.items.map(item => item === matches[0] ? { ...item, selected: true } : item)
            const updated = await saveCapabilitySelections(client, catalog, draft)
            if (updated?.agentId !== agentId || !updated.items?.some(item => item.kind === kind && item.id === saved.id && item.selected)) {
              setReceipt('partial'); changed(); return
            }
          }
          setReceipt('enabled'); changed(); return
        }
      }
      setReceipt('saved'); changed()
    } catch {
      setReceipt(created ? 'partial' : writing ? 'unknown' : 'refused')
      if (created) changed()
    }
  }

  const locked = receipt !== 'ready'
  const kindLabel = kind === 'skill' ? t('技能') : kind === 'rule' ? t('规则') : kind === 'hook' ? 'Hook' : 'MCP'
  return <section data-theme={context.theme} aria-label={t('能力提案')}
    style={{ boxSizing: 'border-box', minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', marginBlock: 12,
      padding: 14, border: '1px solid var(--ln-line, currentColor)', borderRadius: 12 }}>
    <small>{kindLabel} · {t('能力提案')}</small>
    <h4>{name}</h4><p>{description}</p>
    {editable && <details><summary>{t('查看或调整正文')}</summary>
      <label className="ln-field"><span>{t('提案正文')}</span><textarea value={body} maxLength={8000} rows={5}
        disabled={locked} onChange={e => setBody(e.target.value)}
        style={{ boxSizing: 'border-box', width: '100%', minWidth: 0, maxWidth: '100%', resize: 'vertical' }}/></label>
    </details>}
    {proposal.kind === 'mcp' && <>
      <small>{proposal.mcp.transport === 'http' ? t('HTTP · 云端主机') : t('标准输入输出 · 本机与设备')}</small>
      <code style={{ display: 'block', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', unicodeBidi: 'isolate' }}>{
        proposal.mcp.transport === 'http' ? proposal.mcp.url : JSON.stringify([proposal.mcp.command, ...proposal.mcp.args])
      }</code>
      <p>{t('请核对地址或命令。添加只会保存连接，不会启动程序、连接服务或分配给助手。')}</p>
    </>}
    {kind === 'hook' && <><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', unicodeBidi: 'isolate' }}>{body}</pre>
      <p>{t('Hook 可能执行命令。添加只会存入总库，启用前仍须审阅正文和运行范围。')}</p></>}
    {editable && agent && <small>{t('启用对象：{0}', agent)}</small>}
    {receipt === 'ready' ? <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
      {editable ? <>
        <button className="ln-action" type="button" disabled={!body.trim()} onClick={() => { void apply(false) }}>{t('仅存总库')}</button>
        <button className="ln-action is-primary" type="button" disabled={!context.agentId || !body.trim()} onClick={() => { void apply(true) }}>{t('保存并启用')}</button>
      </> : <button className="ln-action" type="button" onClick={() => { void apply(false) }}>{t('确认添加')}</button>}
    </div> : <p role="status">{receipt === 'pending' ? t('正在保存…')
      : receipt === 'enabled' ? t('已保存并启用给 {0}', target)
      : receipt === 'partial' ? t('已存总库，但未能确认给 {0} 启用。请到助手能力页核对，不必再次创建。', target)
      : receipt === 'refused' ? t('未能添加，请到能力总库核对配置和权限。')
      : receipt === 'unknown' ? t('无法确认是否已保存，请先查看总库，不要重复添加。')
      : kind === 'hook' ? t('已保存到总库，尚未批准执行')
      : kind === 'mcp' ? t('连接已保存，尚未启用') : t('已保存到总库')}</p>}
  </section>
}
