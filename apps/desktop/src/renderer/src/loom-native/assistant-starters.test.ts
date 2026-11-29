import { describe, expect, it } from 'vitest'
import { ASSISTANT_ROLE_STARTERS } from './assistant-starters'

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
  })
})
