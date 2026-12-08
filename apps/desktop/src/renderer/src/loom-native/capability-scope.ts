// PiBot@6741737 web/src/bot-settings/BotSkillsPage.tsx:49-61 (visibilityScope), 结构对照。
// 三档标签：无参考，按用户定（2026-11-22 23:04）
import type { SkillVisibilityScope } from '@contracts'
export const DEFAULT_SKILL_SCOPE: SkillVisibilityScope = 'private'
// 首版只放出已实现的两档。assigned（指定助手）在后端还没有按助手分配，
// Core 也按 private 处理（member_capability/skill_visibility.rs），所以不能拿它当选项。
export const skillScopeChoices = [
  { value: 'private', label: '仅此助手' },
  { value: 'global', label: '所有助手' }
]
export const visibilityChoices = [
  { value: 'all', label: '全部可见范围' },
  ...skillScopeChoices
]
// 已经存成 assigned 的旧记录：如实显示它现在是什么，不能冒充「仅此助手」。
const assignedScope = { value: 'assigned', label: '指定助手（尚未开放）', disabled: true }
export function scopeLabel(scope: SkillVisibilityScope = DEFAULT_SKILL_SCOPE, owned = true): string {
  if (!owned) return '公共技能'
  if (scope === 'assigned') return assignedScope.label
  return visibilityChoices.find(item => item.value === scope)?.label ?? '仅此助手'
}
/** 改某一个技能的可见范围时用的选项：当前值已不可选时，把它作为一条只读项显示出来。 */
export function scopeChoicesFor(scope: SkillVisibilityScope | undefined): readonly { value: string; label: string; disabled?: boolean }[] {
  return scope === 'assigned' ? [assignedScope, ...skillScopeChoices] : skillScopeChoices
}
export function matchesVisibility(scope: SkillVisibilityScope | undefined, filter: string): boolean {
  return filter === 'all' || (scope ?? DEFAULT_SKILL_SCOPE) === filter
}
