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
      .catch(cause => { if (current) setError(cause instanceof Error ? cause.message : uiAttribute('助手名单读取失败，暂时不能保存指定助手。')) })
    return () => { current = false }
  }, [client])
  return { agents, error }
}

/** 可见范围选「指定助手」时的多选：名单来自已认证助手名册，保存由调用方按 expectedVersion 提交。 */
export function SkillAssignmentEditor({ skillName, agents, selected, disabled = false, onChange }: {
  skillName: string; agents: readonly SkillAssignmentAgent[] | null; selected: readonly string[] | null; disabled?: boolean
  onChange(next: readonly string[]): void
}) {
  if (agents === null) return <p className="ln-native-help">{<UiText zh={"正在读取助手名单…"} />}</p>
  if (selected === null) return <p className="ln-native-help">{<UiText zh={"还没读到已保存的指定助手名单，先刷新再改，避免把已有助手清空。"} />}</p>
  if (!agents.length) return <p className="ln-native-help">{<UiText zh={"还没有可指定的助手。先创建助手，再回来指定。"} />}</p>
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
