// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { AgentProfile, MemberRuntimeConfiguration, ModelDescriptor } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { AssistantStudio } from './AssistantStudio'
import { explicitModelSelection } from './ComposerModelPicker'

vi.mock('../MemberAvatar', () => ({ MemberAvatar: () => null }))
vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) =>
    open ? <section role="dialog" aria-label={title}>{children}</section> : null
}))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('Assistant Studio model routes', () => {
  it('shares readable disambiguation and the single engine default, saves the original routed ID', async () => {
    const descriptor = (id: string, displayName: string, isDefault = false): ModelDescriptor =>
      ({ id, displayName, isDefault, hidden: false, deprecated: false, options: [] })
    const rows = [
      descriptor('claude-code://runtime-default', 'Internal default', true),
      descriptor('providerA/flash', 'providerA/flash'),
      descriptor('providerB/flash', 'providerB/flash'),
      descriptor('provider/runtime-default', 'Explicit real model'),
      { ...descriptor('provider/legacy', 'Legacy model'), hidden: true, deprecated: true,
        options: [{ key: 'effort', label: 'Effort', valueType: 'enum', scope: 'run', defaultValue: 'low',
          values: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }] }] } satisfies ModelDescriptor
    ]
    const defaults: MemberRuntimeConfiguration = {
      adapterKind: 'claude-code-cli', model: { mode: 'runtime_default' },
      permissions: { adapterKind: 'claude-code-cli', schemaVersion: 1, values: {} }
    }
    const agent: AgentProfile = {
      agentId: 'solo', displayName: 'Solo', avatarRef: null, accent: null, teamRole: '',
      professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
      defaultCapabilities: [], presence: 'present', runtimeReadiness: { status: 'ready', blockers: [] },
      memberOrder: 0, version: 1, createdAt: '', updatedAt: '', removedAt: null, runtimeConfiguration: defaults
    }
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'runtime.installations.list') return [{
        adapterKind: 'claude-code-cli', installationClass: 'managed_default', authScope: 'default', enabled: true,
        pathState: 'valid', memberRuntimeDefaults: defaults, snapshot: { models: rows, permissionOptions: [], permissionSchemaVersion: 1 }
      }]
      if (method === 'members.executionTarget.get') return { memberId: (_params as { memberId: string }).memberId, revision: 1, selection: null, availableWorkspaces: [], runtimeDescriptors: [] }
      if (method === 'members.runtime.set') return { status: 'applied', payload: { version: 2 } }
      throw new Error('Unexpected RPC: ' + method)
    })
    const environment = { client: { request } } as unknown as BusinessEnvironment
    const onRuntimeSaved = vi.fn(async () => {})
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => root.render(<AssistantStudio open agents={[agent]} initialAgentId="solo"
        environment={environment} onClose={() => {}} onRefresh={async () => {}} onRuntimeSaved={onRuntimeSaved}/>))
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="assistant-tab-runtime"]')!.click())
      const trigger = host.querySelector<HTMLButtonElement>('[aria-label="助手模型"]')!
      expect(trigger.textContent).toContain('使用引擎默认模型')
      await act(async () => trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' })))
      const radios = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
      expect(radios).toHaveLength(4)
      expect(radios.map(radio => radio.querySelector('strong')?.textContent)).toEqual([
        '使用引擎默认模型', 'flash · providerA', 'flash · providerB', 'Explicit real model'
      ])
      expect(document.querySelector('[role="menu"]')?.textContent).not.toMatch(/provider[AB]\/flash|Internal default/)
      await act(async () => radios[2].click())
      expect(trigger.textContent).toContain('flash · providerB')
      expect(request.mock.calls.filter(([method]) => method === 'members.runtime.set')).toEqual([])
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="assistant-save-runtime"]')!.click())
      expect(request.mock.calls.filter(([method]) => method === 'members.runtime.set')).toEqual([['members.runtime.set', expect.objectContaining({
        command: expect.objectContaining({ agentId: 'solo', model: { mode: 'explicit', modelId: rows[2].id, options: {} } })
      })]])
      expect(onRuntimeSaved).toHaveBeenCalledWith('solo', expect.objectContaining({
        model: { mode: 'explicit', modelId: rows[2].id, options: {} }
      }), 2)
      expect(host.querySelector('[aria-label="Solo · 模型"]')?.textContent).toContain('flash · providerB')

      // A retired explicit model is not a new choice, but its saved options remain editable.
      const legacy: AgentProfile = { ...agent, agentId: 'legacy', displayName: 'Legacy',
        runtimeConfiguration: { ...defaults, model: { mode: 'explicit', modelId: rows[4].id, options: { effort: 'low' } } } }
      await act(async () => root.render(<AssistantStudio open agents={[legacy]} initialAgentId="legacy"
        environment={environment} onClose={() => {}} onRefresh={async () => {}} onRuntimeSaved={onRuntimeSaved}/>))
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="assistant-tab-runtime"]')!.click())
      expect(host.querySelector('[aria-label="Legacy · 模型"]')?.textContent).toContain('legacy')
      const effort = host.querySelector<HTMLButtonElement>('[aria-label="Effort"]')!
      expect(effort.textContent).toContain('Low')
      expect(host.querySelector<HTMLButtonElement>('[data-testid="assistant-save-runtime"]')!.disabled).toBe(true)
      expect(request.mock.calls.filter(([method]) => method === 'members.runtime.set')).toHaveLength(1)
      await act(async () => effort.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' })))
      const high = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(radio => radio.textContent === 'High')!
      await act(async () => high.click())
      expect(request.mock.calls.filter(([method]) => method === 'members.runtime.set')).toHaveLength(1)
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="assistant-save-runtime"]')!.click())
      const writes = request.mock.calls.filter(([method]) => method === 'members.runtime.set')
      expect(writes).toHaveLength(2)
      expect(writes[1]).toEqual(['members.runtime.set', expect.objectContaining({
        command: expect.objectContaining({ agentId: 'legacy', model: { mode: 'explicit', modelId: rows[4].id, options: { effort: 'high' } } })
      })])

    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('filters Pi thinking levels, keeps hidden saved values, and omits hidden defaults for new selection', async () => {
    const piModel: ModelDescriptor = {
      id: 'pi://model?provider=loom&id=deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash', isDefault: false, hidden: false, deprecated: false,
      runtimeMetadata: { piThinkingLevels: ['off', 'low', 'high', 'max'] },
      options: [{ key: 'thinking_level', label: '思考强度', valueType: 'enum', scope: 'session', defaultValue: 'medium',
        values: ['off', 'minimal', 'low', 'medium', 'high', 'max'].map(value => ({ value, label: value })) }]
    }
    const config: MemberRuntimeConfiguration = {
      adapterKind: 'pi', model: { mode: 'explicit', modelId: piModel.id, options: { thinking_level: 'medium' } },
      permissions: { adapterKind: 'pi', schemaVersion: 1, values: {} }, piPurge: { mode: 'off', persona: '' }
    }
    const agent: AgentProfile = {
      agentId: 'pi', displayName: 'Pi', avatarRef: null, accent: null, teamRole: '',
      professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
      defaultCapabilities: [], presence: 'present', runtimeReadiness: { status: 'ready', blockers: [] },
      memberOrder: 0, version: 1, createdAt: '', updatedAt: '', removedAt: null, runtimeConfiguration: config
    }
    const request = vi.fn(async (method: string) => {
      if (method === 'runtime.installations.list') return [{ adapterKind: 'pi', installationClass: 'managed_default', authScope: 'default', enabled: true,
        pathState: 'valid', memberRuntimeDefaults: config, snapshot: { models: [piModel], permissionOptions: [], permissionSchemaVersion: 1 } }]
      if (method === 'members.executionTarget.get') return { memberId: 'pi', revision: 1, selection: null, availableWorkspaces: [], runtimeDescriptors: [] }
      throw new Error('Unexpected RPC: ' + method)
    })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => root.render(<AssistantStudio open agents={[agent]} initialAgentId="pi"
        environment={{ client: { request } } as unknown as BusinessEnvironment} onClose={() => {}} onRefresh={async () => {}}/>))
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="assistant-tab-runtime"]')!.click())
      const thinking = host.querySelector<HTMLButtonElement>('[aria-label="思考强度"]')!
      expect(thinking.textContent).toContain('中')
      await act(async () => thinking.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' })))
      const radios = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
      expect(radios.map(radio => radio.textContent)).toEqual(['中 · 已保存', '关', '低', '高', '最高'])
      expect(radios[0].getAttribute('aria-disabled')).toBe('true')
      // Hidden default is not copied into a newly selected model's options; non-Pi defaults stay.
      expect(explicitModelSelection(piModel, 'pi').options).toEqual({})
      expect(explicitModelSelection({ ...piModel, options: [{ key: 'effort', label: 'Effort', valueType: 'enum', scope: 'run', defaultValue: 'low', values: [{ value: 'low', label: 'Low' }] }] }, 'claude-code-cli').options).toEqual({ effort: 'low' })
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })
})
