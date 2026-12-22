// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile, MemberRuntimeConfiguration, ModelDescriptor } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { sendThreadMessage, LoomCommandRejected } from './service'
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

async function mount(request: ReturnType<typeof vi.fn>, group = false, initial = profile, rows = catalog, first: 'model' | 'thinking' = 'model') {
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
  const thinking = host.querySelector<HTMLButtonElement>('[data-testid="composer-thinking"]')!
  await openMenu(first === 'thinking' ? thinking : trigger)
  return { trigger, thinking, published }
}
async function openMenu(button: HTMLButtonElement) {
  const key = (name: string) => new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: name })
  const menu = document.querySelector('[role="menu"]')
  if (menu) await act(async () => { menu.dispatchEvent(key('Escape')) })
  await act(async () => { button.dispatchEvent(key('Enter')) })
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
    const { trigger, thinking, published } = await mount(request)
    await click(item('Flash'))
    expect(published).not.toHaveBeenCalled()
    expect(trigger.textContent).toContain('引擎默认')
    expect(request).toHaveBeenCalledWith('members.runtime.set', { commandId: expect.any(String), command: {
      agentId: 'nova', expectedVersion: 3, adapterKind: 'pi', model: { mode: 'explicit', modelId: model.id, options: { reasoning_effort: 'low' } },
      permissions: runtime.permissions, piPurge: runtime.piPurge
    } })
    await act(async () => { finish(applied(4)) })
    expect(trigger.textContent).toContain('flash')
    await openMenu(thinking)
    expect(item('低').getAttribute('aria-checked')).toBe('true')
    await click(item('高'))
    expect(request.mock.calls[1][1].command).toMatchObject({ expectedVersion: 4, model: { modelId: model.id, options: { reasoning_effort: 'high' } } })
    expect(item('高').getAttribute('aria-checked')).toBe('true')
    await openMenu(trigger)
    await click(item('跟随引擎默认'))
    expect(request.mock.calls[2][1].command).toMatchObject({ expectedVersion: 5, model: { mode: 'runtime_default' } })
    expect(trigger.textContent).toContain('引擎默认')
    expect(document.querySelector('[aria-label="Reasoning effort"]')).toBeNull()
  })

  it('saves the effective default from the independent thinking pill, with its source and other options', async () => {
    const dsh: MemberRuntimeConfiguration = { adapterKind: 'deepseek-harness', model: { mode: 'runtime_default' },
      permissions: { adapterKind: 'deepseek-harness', schemaVersion: 1, values: {} } }
    const actual = { ...model, isDefault: true, id: 'default/model', runtimeMetadata: { dshSource: 'web' },
      options: [...model.options, { ...model.options[0], key: 'format', label: 'Format', defaultValue: 'plain', values: [{ value: 'plain', label: 'Plain' }] }] }
    const request = vi.fn().mockResolvedValue(applied(4))
    const { trigger, thinking } = await mount(request, false, { ...profile, runtimeConfiguration: dsh },
      { status: 'ready', models: [model, actual] }, 'thinking')
    expect(trigger.textContent).toContain('引擎默认')
    expect(thinking.textContent).toContain('思考：低')
    await click(item('高'))
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][1].command).toMatchObject({ agentId: 'nova', expectedVersion: 3, model: {
      mode: 'explicit', modelId: actual.id, dshSource: 'web', options: { reasoning_effort: 'high', format: 'plain' }
    } })
    expect(thinking.textContent).toContain('思考：高')
  })

  it('keeps the unsupported thinking pill present and explains why it is disabled', async () => {
    const { thinking } = await mount(vi.fn(), false, profile, { status: 'ready', models: [{ ...model, options: [] }] })
    expect(thinking.disabled).toBe(true)
    expect(thinking.title).toBe('当前模型不支持调节思考等级')
  })

  it('resolves thinking levels past an empty pi://runtime-default placeholder when model is runtime_default', async () => {
    const placeholder: ModelDescriptor = {
      id: 'pi://runtime-default', displayName: 'Pi native default', isDefault: true, hidden: false, deprecated: false, options: []
    }
    const piModel: ModelDescriptor = {
      id: 'pi://model?provider=loom&id=deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash',
      isDefault: false, hidden: false, deprecated: false,
      options: [{ key: 'thinking_level', label: '思考强度', valueType: 'enum', scope: 'session', defaultValue: null,
        values: [{ value: 'off', label: 'off' }, { value: 'low', label: 'low' }, { value: 'high', label: 'high' }] }]
    }
    const request = vi.fn().mockResolvedValue(applied(4))
    const { trigger, thinking } = await mount(request, false, profile, { status: 'ready', models: [placeholder, piModel] }, 'thinking')
    expect(trigger.textContent).toContain('引擎默认')
    expect(thinking.disabled).toBe(false)
    await click(item('高'))
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][1].command).toMatchObject({
      agentId: 'nova', expectedVersion: 3,
      model: { mode: 'explicit', modelId: piModel.id, options: { thinking_level: 'high' } }
    })
    expect(thinking.textContent).toContain('思考：高')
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

describe('composer steer delivery', () => {
  const steerTargets = [{ agentRunId: 'run-17', executionEpoch: 2 }]

  it('sends the addressed run only once and leaves a Core rejection visible', async () => {
    const request = vi.fn().mockResolvedValue({ commandResult: { status: 'rejected', code: 'auth.forbidden', payload: {} } })
    const enqueue = vi.fn()
    await expect(sendThreadMessage({ request } as unknown as ThreadClient, {
      threadId: 'steer-denied', text: '补充一句', files: [], recipients: { steerTargets }
    }, enqueue)).rejects.toBeInstanceOf(LoomCommandRejected)
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('thread.messages.send', expect.objectContaining({ deliveryMode: 'steer', steerTargets }))
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('never changes an unconfirmed steer into a new start when the run disappears', async () => {
    const request = vi.fn().mockRejectedValueOnce(Object.assign(new Error('disconnected'), { code: 'transport.unavailable' }))
      .mockResolvedValueOnce({ commandResult: { status: 'applied', code: 'ok', payload: { threadMessageId: 'm17' } } })
    const client = { request } as unknown as ThreadClient
    const message = { threadId: 'steer-unconfirmed', text: '补充一句', files: [] }
    const enqueue = vi.fn()
    await expect(sendThreadMessage(client, { ...message, steerTargets }, enqueue)).rejects.toThrow('disconnected')
    expect(request).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ state: 'unconfirmed', params: expect.objectContaining({ deliveryMode: 'steer', steerTargets }) }))
    // Explicit user retry, after the next snapshot no longer advertises that run.
    await expect(sendThreadMessage(client, message, enqueue)).resolves.toEqual({ threadMessageId: 'm17' })
    expect(request.mock.calls[1]).toEqual(request.mock.calls[0])
  })
})
