import { describe,expect,it } from 'vitest'
import { DEFAULT_SKILL_SCOPE,matchesVisibility,scopeChoicesFor,scopeLabel,skillScopeChoices,visibilityChoices } from './capability-scope'
describe('skill visibility presentation',()=>{
  it('defaults to private and keeps the legacy public label explicit',()=>{
    expect(DEFAULT_SKILL_SCOPE).toBe('private');expect(scopeLabel()).toBe('仅此助手')
    expect(scopeLabel('global')).toBe('所有助手')
    expect(scopeLabel('private',false)).toBe('公共技能')
    expect(matchesVisibility(undefined,'private')).toBe(true)
    expect(matchesVisibility(undefined,'global')).toBe(false)
  })
  it('hides the unimplemented assigned tier from every selectable list',()=>{
    // 首版只放已实现的两档；Core 现在也把 assigned 当 private。
    expect(skillScopeChoices.map(choice=>choice.value)).toEqual(['private','global'])
    expect(visibilityChoices.map(choice=>choice.value)).toEqual(['all','private','global'])
    expect([...skillScopeChoices,...visibilityChoices].some(choice=>choice.value==='assigned')).toBe(false)
    expect(scopeChoicesFor('private').map(choice=>choice.value)).toEqual(['private','global'])
    expect(scopeChoicesFor(undefined).map(choice=>choice.value)).toEqual(['private','global'])
  })
  it('still tells the truth about a skill already saved as assigned',()=>{
    // 旧值不能冒充「仅此助手」，也不能假装它现在可选。
    expect(scopeLabel('assigned')).toBe('指定助手（尚未开放）')
    const choices=scopeChoicesFor('assigned')
    expect(choices.map(choice=>choice.value)).toEqual(['assigned','private','global'])
    expect(choices[0].disabled).toBe(true)
    expect(choices.slice(1).every(choice=>!choice.disabled)).toBe(true)
  })
  it('filters each tier without widening it',()=>{
    for(const scope of ['private','assigned','global'] as const){
      expect(matchesVisibility(scope,'all')).toBe(true)
      for(const other of ['private','assigned','global'])expect(matchesVisibility(scope,other)).toBe(scope===other)
    }
  })
})
