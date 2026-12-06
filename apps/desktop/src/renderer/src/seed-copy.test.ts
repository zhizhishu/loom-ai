import { describe, expect, it } from 'vitest'
import type { AgentProfile } from '@contracts'
import {
  BUILTIN_PI_PRIMARY_DEFAULT_NAME,
  BUILTIN_PI_PRIMARY_DEFAULT_PURPOSE,
  BUILTIN_PI_PRIMARY_DEFAULT_ROLE,
  displayAgentCopy,
  displayAgentName,
  displayAgentPurpose,
  displayAgentRole
} from './seed-copy'
import { changeInterfaceLanguage } from './interface-language'
import { languageTestApi } from './interface-language-test-api'

function agent(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    agentId: 'agent_builtin',
    displayName: BUILTIN_PI_PRIMARY_DEFAULT_NAME,
    avatarRef: null,
    accent: null,
    teamRole: BUILTIN_PI_PRIMARY_DEFAULT_ROLE,
    professionalResponsibilities: BUILTIN_PI_PRIMARY_DEFAULT_PURPOSE,
    personalityTraits: [],
    workingPrinciples: '',
    growthTopic: '',
    defaultCapabilities: [],
    presence: 'present',
    runtimeConfiguration: null,
    isBuiltinPiPrimary: true,
    runtimeReadiness: { status: 'runtime_not_configured', blockers: [] },
    memberOrder: 0,
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    removedAt: null,
    ...overrides
  }
}

describe('built-in Pi primary seed display copy', () => {
  it('keeps the Chinese defaults byte-for-byte in Chinese', async () => {
    await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    const seeded = agent()
    expect(displayAgentName(seeded)).toBe('Pi 主助手')
    expect(displayAgentRole(seeded)).toBe('内置主助手')
    expect(displayAgentPurpose(seeded)).toBe('负责把用户目标拆解为可执行的成员任务，跟踪执行结果并如实回报，不代替用户接受成果。')
  })

  it('uses natural English only for the exact built-in defaults', async () => {
    await changeInterfaceLanguage(languageTestApi, 'en')
    try {
      const seeded = agent()
      expect(displayAgentName(seeded)).toBe('Pi primary assistant')
      expect(displayAgentRole(seeded)).toBe('Built-in primary assistant')
      expect(displayAgentPurpose(seeded)).toBe("Breaks user goals into executable member tasks, tracks actual results, and reports truthfully without accepting artifacts on the user's behalf.")
    } finally {
      await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    }
  })

  it('never translates user-customized identity or another assistant with the same text', async () => {
    await changeInterfaceLanguage(languageTestApi, 'en')
    try {
      expect(displayAgentName(agent({ displayName: 'Pi 主助手', isBuiltinPiPrimary: false }))).toBe('Pi 主助手')
      expect(displayAgentName(agent({ displayName: '我的助手' }))).toBe('我的助手')
      expect(displayAgentRole(agent({ teamRole: '我的职责' }))).toBe('我的职责')
      expect(displayAgentPurpose(agent({ professionalResponsibilities: '用户写过的职责' }))).toBe('用户写过的职责')
    } finally {
      await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    }
  })

  it('keeps display copy render-safe without rewriting the stored record', async () => {
    await changeInterfaceLanguage(languageTestApi, 'en')
    try {
      const seeded = agent()
      const shown = displayAgentCopy(seeded)
      expect(shown).toMatchObject({ displayName: 'Pi primary assistant', teamRole: 'Built-in primary assistant' })
      // Core 继续持有中文种子；显示副本只活在这一帧。
      expect(seeded.displayName).toBe(BUILTIN_PI_PRIMARY_DEFAULT_NAME)
      expect(seeded.teamRole).toBe(BUILTIN_PI_PRIMARY_DEFAULT_ROLE)
      expect(seeded.professionalResponsibilities).toBe(BUILTIN_PI_PRIMARY_DEFAULT_PURPOSE)
    } finally {
      await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    }
  })
})
