// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile, MemberRuntimeConfiguration, ModelDescriptor } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { ComposerModelPicker, type RuntimeSaved } from './ComposerModelPicker'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const runtime: MemberRuntimeConfiguration = {
  adapterKind: 'pi', model: { mode: 'runtime_default' },
  permissions: { adapterKind: 'pi', schemaVersion: 1, values: { loom_file_access: 'workspace_read_only' } },
  piPurge: { mode: 'off', persona: '' }
}
const profile: AgentProfile = {
  agentId: 'nova', displayName: 'Nova', avatarRef: null, accent: null, teamRole: '',
  professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
  defaultCapabilities: [], presence: 'present', runtimeConfiguration: runtime,
  runtimeReadiness: { status: 'runtime_not_configured', blockers: [] },
  memberOrder: 0, version: 3, createdAt: '', updatedAt: '', removedAt: null
}
const model: ModelDescriptor = {
  id: 'provider/flash', displayName: 'Flash', isDefault: false, hidden: false, deprecated: false,
  options: [{ key: 'reasoning_effort', label: 'Reasoning effort', valueType: 'enum', scope: 'run',
    defaultValue: 'low', values: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }] }]
}
const catalog = { status: 'ready' as const, models: [model, { ...model, id: 'retired', deprecated: true }] }

let root: Root | undefined
let host: HTMLDivElement | undefined
afterEach(() => {
  if (root) act(() => { root!.unmount() })
  host?.remove(); root = undefined; host = undefined
})

async function mount(request: ReturnType<typeof vi.fn>, group = false, initial = profile, rows = catalog) {
  const client = { request } as unknown as ThreadClient
  const published = vi.fn()
  function Harness() {
    const [agent, setAgent] = useState(initial)
    const onSaved: RuntimeSaved = async (agentId, choice, version) => {
      published(agentId, choice, version)
      setAgent(prev => ({ ...prev, version, runtimeConfiguration: choice }))
    }
    return <ComposerModelPicker client={client} agent={agent} group={group} catalog={rows}
      onSaved={onSaved} onRetry={() => {}}/>
  }
  host = document.createElement('div'); document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => { root!.render(<Harness/>) })
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="composer-model"]')!
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' })) })
  return { trigger, published }
}
function item(text: string) {
  const target = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(el => el.textContent?.includes(text))
  if (!target) throw new Error('Missing menu item: ' + text)
  return target
}
const click = async (el: HTMLElement) => { await act(async () => { el.click() }) }
const applied = (version: number) => ({ status: 'applied', code: 'ok', payload: { version } })

describe('composer model selection through the actual menu and assistant save service', () => {
  it.each([[false, 'Nova · 模型'], [true, '主答助手：Nova · 模型']] as const)('names the single target in group=%s', async (group, title) => {
    const { trigger } = await mount(vi.fn(), group)
    expect(trigger.getAttribute('aria-label')).toBe(title)
    expect(document.querySelector('[role="menu"]')?.textContent).toContain(title)
    expect(item('跟随引擎默认').getAttribute('aria-checked')).toBe('true')
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain('retired')
  })

  it('waits for the Core receipt; reasoning uses the next revision and preserves policy and persona', async () => {
    let finish!: (result: ReturnType<typeof applied>) => void
    const request = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(applied(5)).mockResolvedValueOnce(applied(6))
    const { trigger, published } = await mount(request)
    await click(item('Flash'))
    expect(published).not.toHaveBeenCalled()
    expect(trigger.textContent).toContain('引擎默认')
    expect(request).toHaveBeenCalledWith('members.runtime.set', { commandId: expect.any(String), command: {
      agentId: 'nova', expectedVersion: 3, adapterKind: 'pi', model: { mode: 'explicit', modelId: model.id, options: { reasoning_effort: 'low' } },
      permissions: runtime.permissions, piPurge: runtime.piPurge
    } })
    await act(async () => { finish(applied(4)) })
    expect(trigger.textContent).toContain('flash')
    expect(item('Low').getAttribute('aria-checked')).toBe('true')
    await click(item('High'))
    expect(request.mock.calls[1][1].command).toMatchObject({ expectedVersion: 4, model: { modelId: model.id, options: { reasoning_effort: 'high' } } })
    expect(item('High').getAttribute('aria-checked')).toBe('true')
    await click(item('跟随引擎默认'))
    expect(request.mock.calls[2][1].command).toMatchObject({ expectedVersion: 5, model: { mode: 'runtime_default' } })
    expect(trigger.textContent).toContain('引擎默认')
    expect(document.querySelector('[aria-label="Reasoning effort"]')).toBeNull()
  })

  it('keeps the confirmed selection and displays the rejection instead of publishing success', async () => {
    const request = vi.fn().mockResolvedValue({ status: 'rejected', code: 'agent_profile.version_conflict', payload: {} })
    const { trigger, published } = await mount(request)
    await click(item('Flash'))
    expect(published).not.toHaveBeenCalled()
    expect(trigger.textContent).toContain('引擎默认')
    expect(item('跟随引擎默认').getAttribute('aria-checked')).toBe('true')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('重新载入')
  })

  it('keeps native and web catalog rows distinct when DSH reuses a model id', async () => {
    const dsh: MemberRuntimeConfiguration = { adapterKind: 'deepseek-harness', model: { mode: 'runtime_default' }, permissions: { adapterKind: 'deepseek-harness', schemaVersion: 1, values: {} } }
    const rows = ['native', 'web'].map(dshSource => ({ ...model, runtimeMetadata: { dshSource } }))
    const request = vi.fn().mockResolvedValue(applied(4))
    await mount(request, false, { ...profile, runtimeConfiguration: dsh }, { status: 'ready', models: rows })
    await click(item('web'))
    expect(request.mock.calls[0][1].command.model).toMatchObject({ modelId: model.id, dshSource: 'web' })
    expect(item('native').getAttribute('aria-checked')).toBe('false')
    expect(item('web').getAttribute('aria-checked')).toBe('true')
  })
})
