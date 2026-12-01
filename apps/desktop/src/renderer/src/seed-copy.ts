import type { AgentProfile } from '@contracts'
import { uiAttribute } from './interface-language'
import englishCopy from './locales/en.json'

/** Core seed facts. Display localization never rewrites these persisted values. */
export const BUILTIN_PI_PRIMARY_DEFAULT_NAME = 'Pi 主助手'
export const BUILTIN_PI_PRIMARY_DEFAULT_ROLE = '内置主助手'
export const BUILTIN_PI_PRIMARY_DEFAULT_PURPOSE = '负责把用户目标拆解为可执行的成员任务，跟踪执行结果并如实回报，不代替用户接受成果。'
export const HOST_DEFAULT_ROOT_LABEL = '主机默认根'
export const CURRENT_USER_LABEL = '你'

type BuiltinSeedFields = Pick<AgentProfile,
  'isBuiltinPiPrimary' | 'displayName' | 'teamRole' | 'professionalResponsibilities'
>

const englishSeedCopy: Readonly<Record<string, string>> = englishCopy

function seedDisplayValues(stored: string): ReadonlySet<string> {
  return new Set([stored, englishSeedCopy[stored]].filter((value): value is string => typeof value === 'string' && value !== ''))
}

function builtin(agent: Pick<AgentProfile, 'isBuiltinPiPrimary'> | null | undefined): boolean {
  return agent?.isBuiltinPiPrimary === true
}

/** Display the seeded name in the current interface language only while Core still holds the exact default. */
export function displayAgentName(agent: BuiltinSeedFields | null | undefined): string {
  if (!agent) return ''
  return builtin(agent) && agent.displayName === BUILTIN_PI_PRIMARY_DEFAULT_NAME
    ? uiAttribute(BUILTIN_PI_PRIMARY_DEFAULT_NAME)
    : agent.displayName
}

/** Display the seeded role in the current interface language only while Core still holds the exact default. */
export function displayAgentRole(agent: BuiltinSeedFields | null | undefined): string {
  if (!agent) return ''
  return builtin(agent) && agent.teamRole === BUILTIN_PI_PRIMARY_DEFAULT_ROLE
    ? uiAttribute(BUILTIN_PI_PRIMARY_DEFAULT_ROLE)
    : agent.teamRole
}

/** Display the seeded responsibilities in the current interface language only while Core still holds the exact default. */
export function displayAgentPurpose(agent: BuiltinSeedFields | null | undefined): string {
  if (!agent) return ''
  return builtin(agent) && agent.professionalResponsibilities === BUILTIN_PI_PRIMARY_DEFAULT_PURPOSE
    ? uiAttribute(BUILTIN_PI_PRIMARY_DEFAULT_PURPOSE)
    : agent.professionalResponsibilities
}

export function displayAssistantFallback(agent: BuiltinSeedFields | null | undefined, fallback: string): string {
  return displayAgentName(agent) || uiAttribute(fallback)
}

/**
 * Convert a displayed default back to its stored seed value before an identity save.
 * This lets an English form present the default without persisting English over the
 * still-default Chinese record; any user-edited value passes through unchanged.
 */
export function storedAgentName(agent: BuiltinSeedFields, value: string): string {
  return builtin(agent) && agent.displayName === BUILTIN_PI_PRIMARY_DEFAULT_NAME && seedDisplayValues(BUILTIN_PI_PRIMARY_DEFAULT_NAME).has(value)
    ? BUILTIN_PI_PRIMARY_DEFAULT_NAME
    : value
}

export function storedAgentRole(agent: BuiltinSeedFields, value: string): string {
  return builtin(agent) && agent.teamRole === BUILTIN_PI_PRIMARY_DEFAULT_ROLE && seedDisplayValues(BUILTIN_PI_PRIMARY_DEFAULT_ROLE).has(value)
    ? BUILTIN_PI_PRIMARY_DEFAULT_ROLE
    : value
}

export function storedAgentPurpose(agent: BuiltinSeedFields, value: string): string {
  return builtin(agent) && agent.professionalResponsibilities === BUILTIN_PI_PRIMARY_DEFAULT_PURPOSE && seedDisplayValues(BUILTIN_PI_PRIMARY_DEFAULT_PURPOSE).has(value)
    ? BUILTIN_PI_PRIMARY_DEFAULT_PURPOSE
    : value
}

/** Render-safe copy used when an agent object is only read by a display surface. */
export function displayAgentCopy<T extends BuiltinSeedFields>(agent: T): T {
  return {
    ...agent,
    displayName: displayAgentName(agent),
    teamRole: displayAgentRole(agent),
    professionalResponsibilities: displayAgentPurpose(agent)
  }
}
