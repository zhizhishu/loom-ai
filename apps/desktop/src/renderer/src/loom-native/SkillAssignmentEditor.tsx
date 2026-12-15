import { useEffect, useState } from 'react'
import type { ThreadClient } from '../camp-client'
import { listAssignmentAgents, type SkillAssignmentAgent } from './capability-service'
import { UiText, uiAttribute } from '../interface-language'

/** 已有助手名册；null 表示还没读到，不能当成「没有助手」。 */
export function useSkillAssignmentAgents(client: Pick<ThreadClient, 'request'>): { agents: readonly SkillAssignmentAgent[] | null; error: string } {
  const [agents, setAgents] = useState<readonly SkillAssignmentAgent[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    setAgents(null); setError('')
    void listAssignmentAgents(client)
      .then(rows => { if (current) setAgents(rows) })
      .catch(cause => { if (current) setError(cause instanceof Error ? cause.message : uiAttribute('没能加载助手列表，暂时无法保存选择')) })
    return () => { current = false }
  }, [client])
  return { agents, error }
}

/** 可见范围选「指定助手」时的多选：名单来自已认证助手名册，保存由调用方按 expectedVersion 提交。 */
export function SkillAssignmentEditor({ skillName, agents, selected, disabled = false, onChange }: {
  skillName: string; agents: readonly SkillAssignmentAgent[] | null; selected: readonly string[] | null; disabled?: boolean
  onChange(next: readonly string[]): void
}) {
  if (agents === null) return <p className="ln-native-help"><UiText zh={"正在加载助手…"} /></p>
  if (selected === null) return <p className="ln-native-help"><UiText zh={"暂时看不到已选助手，请刷新后再改"} /></p>
  if (!agents.length) return <p className="ln-native-help"><UiText zh={"先创建助手，再为它分配技能"} /></p>
  return <div className="ln-skill-assignments" role="group" aria-label={uiAttribute('{0} 的指定助手', skillName)}>
    {agents.map(agent => {
      const checked = selected.includes(agent.agentId)
      return <label className={`ln-picker-row${checked ? ' is-selected' : ''}`} key={agent.agentId}>
        <input type="checkbox" checked={checked} disabled={disabled} onChange={() => onChange(checked ? selected.filter(id => id !== agent.agentId) : [...selected, agent.agentId])} />
        <span><strong>{agent.displayName}</strong></span>
      </label>
    })}
  </div>
}
