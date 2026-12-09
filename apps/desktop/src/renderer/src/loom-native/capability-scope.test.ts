import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SKILL_SCOPE,
  loadedSkillAssignments,
  matchesVisibility,
  scopeChoicesFor,
  scopeLabel,
  skillScopeChoices,
  skillScopePatch,
  visibilityChoices,
} from './capability-scope'

describe('skill visibility presentation', () => {
  it('defaults to private and keeps the legacy public label explicit', () => {
    expect(DEFAULT_SKILL_SCOPE).toBe('private')
    expect(scopeLabel()).toBe('仅此助手')
    expect(scopeLabel('assigned')).toBe('指定助手')
    expect(scopeLabel('global')).toBe('所有助手')
    expect(scopeLabel('private', false)).toBe('公共技能')
    expect(matchesVisibility(undefined, 'private')).toBe(true)
    expect(matchesVisibility(undefined, 'global')).toBe(false)
  })

  it('exposes all three selectable tiers including assigned', () => {
    expect(skillScopeChoices().map(choice => choice.value)).toEqual(['private', 'assigned', 'global'])
    expect(skillScopeChoices().every(choice => !choice.disabled)).toBe(true)
    expect(visibilityChoices().map(choice => choice.value)).toEqual(['all', 'private', 'assigned', 'global'])
    expect(scopeChoicesFor('private').map(choice => choice.value)).toEqual(['private', 'assigned', 'global'])
    expect(scopeChoicesFor('assigned').map(choice => choice.value)).toEqual(['private', 'assigned', 'global'])
  })

  it('distinguishes missing assignment metadata from an empty list and builds safe patches', () => {
    expect(loadedSkillAssignments(undefined)).toBeNull()
    expect(loadedSkillAssignments([])).toEqual([])
    expect(loadedSkillAssignments(['b', 'a', 123])).toEqual(['b', 'a'])
    expect(skillScopePatch('assigned', null)).toBeNull()
    expect(skillScopePatch('assigned', ['b', 'a', 'b'])).toEqual({
      visibilityScope: 'assigned',
      assignedAgentIds: ['a', 'b'],
    })
    expect(skillScopePatch('private', null)).toEqual({ visibilityScope: 'private' })
    expect(skillScopePatch('global', ['a'])).toEqual({ visibilityScope: 'global' })
  })

  it('filters each tier without widening it', () => {
    for (const scope of ['private', 'assigned', 'global'] as const) {
      expect(matchesVisibility(scope, 'all')).toBe(true)
      for (const other of ['private', 'assigned', 'global']) {
        expect(matchesVisibility(scope, other)).toBe(scope === other)
      }
    }
  })
})
