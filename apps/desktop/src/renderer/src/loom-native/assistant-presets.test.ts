import { describe, expect, it } from 'vitest'
import { parseControlledMemberAvatarRef } from '@contracts'
import { ASSISTANT_AVATAR_CHOICES, ASSISTANT_ROLE_STARTERS, DEFAULT_ASSISTANT_AVATAR } from './assistant-presets'

const LEGACY_NAMES = ['Hanzi', 'Yezi', 'Linxi', 'Beichen', 'Qinghe', 'Muyu', 'Anyu', 'Xinghe']

describe('assistant role starters', () => {
  it('offers six to eight roles that describe work instead of naming a person', () => {
    expect(ASSISTANT_ROLE_STARTERS.length).toBeGreaterThanOrEqual(6)
    expect(ASSISTANT_ROLE_STARTERS.length).toBeLessThanOrEqual(8)
    expect(new Set(ASSISTANT_ROLE_STARTERS.map(row => row.id)).size).toBe(ASSISTANT_ROLE_STARTERS.length)
    for (const starter of ASSISTANT_ROLE_STARTERS) {
      // 起点只有 id/name/role/purpose/style：没有头像、没有运行端、没有权限。
      expect(Object.keys(starter).sort()).toEqual(['id', 'name', 'purpose', 'role', 'style'])
      expect(starter.name.trim()).toBe(starter.name)
      expect(starter.name).toMatch(/^[\u4e00-\u9fa5]+$/)
      expect(starter.role.trim()).toBe(starter.role)
      expect(starter.purpose.length).toBeGreaterThan(20)
      expect(starter.style.length).toBeGreaterThan(0)
    }
    const serialized = JSON.stringify(ASSISTANT_ROLE_STARTERS)
    for (const legacy of LEGACY_NAMES) expect(serialized).not.toContain(legacy)
  })
})

describe('assistant avatar choices', () => {
  it('starts from "no avatar" and then offers only LOOM-owned builtin portraits', () => {
    expect(ASSISTANT_AVATAR_CHOICES[0].avatarRef).toBeNull()
    expect(DEFAULT_ASSISTANT_AVATAR).toBeNull()
    const refs = ASSISTANT_AVATAR_CHOICES.slice(1).map(choice => choice.avatarRef)
    expect(refs).toEqual([
      'rovai://member-avatar/builtin/luoke/v1',
      'rovai://member-avatar/builtin/muwa/v1',
      'rovai://member-avatar/builtin/mianzhi/v1',
      'rovai://member-avatar/builtin/qilu/v1'
    ])
    for (const ref of refs) {
      expect(parseControlledMemberAvatarRef(ref!)).toMatchObject({ kind: 'builtin', version: 1 })
    }
    expect(new Set(ASSISTANT_AVATAR_CHOICES.map(choice => choice.id)).size).toBe(ASSISTANT_AVATAR_CHOICES.length)
    // 品牌标记属于 LOOM 自己，不拿来当用户助手的头像候选。
    for (const choice of ASSISTANT_AVATAR_CHOICES) expect(choice.label).not.toContain('LOOM')
  })
})
