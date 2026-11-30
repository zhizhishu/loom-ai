import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import type { AgentProfile } from './types'
import { initializeInterfaceLanguage } from '../interface-language'
import { AssistantCreateWizard } from './AssistantCreateWizard'

vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ children }: { children: ReactNode }) => children
}))

const { AssistantStudio } = await import('./AssistantStudio')

const agent: AgentProfile = {
  agentId: 'agent-nova', displayName: 'Nova', avatarRef: null, accent: null, teamRole: 'Engineer',
  professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
  defaultCapabilities: [], presence: 'present', runtimeConfiguration: null,
  runtimeReadiness: { status: 'runtime_not_configured', blockers: [] },
  memberOrder: 0, version: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', removedAt: null
}
const environment = { client: { request: vi.fn() } } as unknown as BusinessEnvironment
const visibleText = (html: string): string => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

describe('assistant studio English copy', () => {
  initializeInterfaceLanguage({ interfaceLanguagePreference: 'en', interfaceLanguage: 'en', systemLanguage: 'en', languageRevision: 1, readError: null })

  it('renders AssistantStudio without CJK interface copy', () => {
    const html = renderToStaticMarkup(createElement(AssistantStudio, {
      open: true, environment, agents: [agent], initialAgentId: agent.agentId, threadId: 'thread-1', theme: 'day',
      onClose: () => undefined, onRefresh: async () => undefined
    }))
    expect(visibleText(html)).not.toMatch(/[\u3400-\u9fff]/u)
  })

  it('renders AssistantCreateWizard without CJK interface copy', () => {
    const html = renderToStaticMarkup(<AssistantCreateWizard environment={environment} agents={[agent]} theme="day" onCreated={() => undefined} onDirtyChange={() => undefined} onBusyChange={() => undefined} />)
    expect(visibleText(html)).not.toMatch(/[\u3400-\u9fff]/u)
  })
})
