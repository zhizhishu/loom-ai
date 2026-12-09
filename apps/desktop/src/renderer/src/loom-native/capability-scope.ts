// PiBot@6741737 web/src/bot-settings/BotSkillsPage.tsx:49-61 (visibilityScope), 结构对照。
// 三档标签：无参考，按用户定（2026-11-22 23:04）
import type { SkillVisibilityScope } from '@contracts'
import { uiAttribute } from '../interface-language'
export const DEFAULT_SKILL_SCOPE: SkillVisibilityScope = 'private'
export type SkillScopeChoice = { value: string; label: string; disabled?: boolean }
/** 三档现在都能选：「指定助手」由 Core 的 skill_agent_assignment 存名单。 */
export function skillScopeChoices(): readonly SkillScopeChoice[] {
  return [
    { value: 'private', label: uiAttribute('仅此助手') },
    { value: 'assigned', label: uiAttribute('指定助手') },
    { value: 'global', label: uiAttribute('所有助手') }
  ]
}
export function scopeChoicesFor(_scope?: SkillVisibilityScope): readonly SkillScopeChoice[] {
  return skillScopeChoices()
}
export function visibilityChoices(): readonly SkillScopeChoice[] {
  return [{ value: 'all', label: uiAttribute('全部可见范围') }, ...skillScopeChoices()]
}
export function scopeLabel(scope: SkillVisibilityScope = DEFAULT_SKILL_SCOPE, owned = true): string {
  if (!owned) return uiAttribute('公共技能')
  return skillScopeChoices().find(item => item.value === scope)?.label ?? uiAttribute('仅此助手')
}
export function matchesVisibility(scope: SkillVisibilityScope | undefined, filter: string): boolean {
  return filter === 'all' || (scope ?? DEFAULT_SKILL_SCOPE) === filter
}

/** 技能的指定助手名单；null 表示这次读取没拿到，不能当成空名单。 */
export type SkillAssignments = readonly string[] | null

/** 读到的名单才能用；空数组是「已读到，谁都没指定」，不是「没读到」。 */
export function loadedSkillAssignments(assignedAgentIds: unknown): SkillAssignments {
  return Array.isArray(assignedAgentIds) ? assignedAgentIds.filter((id): id is string => typeof id === 'string') : null
}

/** 改范围要提交的补丁：只有「指定助手」带名单；别的范围不顺带写名单，也不清空它。 */
export function skillScopePatch(scope: SkillVisibilityScope, assigned: SkillAssignments):
  { visibilityScope: SkillVisibilityScope; assignedAgentIds?: string[] } | null {
  if (scope !== 'assigned') return { visibilityScope: scope }
  if (assigned === null) return null
  return { visibilityScope: 'assigned', assignedAgentIds: [...new Set(assigned)].sort() }
}
