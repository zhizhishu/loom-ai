// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProfile, MemberRuntimeConfiguration, ModelDescriptor } from '@contracts'
import type { ComputerAgentPort } from './host-services'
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
  vi.useRealTimers()
})

async function mount(request: ReturnType<typeof vi.fn>, initial = profile, rows = catalog, first: 'model' | 'thinking' | 'closed' = 'model', permissions?: ComputerAgentPort) {
  const client = { request } as unknown as ThreadClient
  const published = vi.fn()
  function Harness() {
    const [agent, setAgent] = useState(initial)
    const onSaved: RuntimeSaved = async (agentId, choice, version) => {
      published(agentId, choice, version)
      setAgent(prev => ({ ...prev, version, runtimeConfiguration: choice }))
    }
    return <ComposerModelPicker client={client} agent={agent} permissions={permissions} catalog={rows}
      onSaved={onSaved} onRetry={() => {}}/>
  }
  host = document.createElement('div'); document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => { root!.render(<Harness/>) })
  const trigger = host.querySelector<HTMLButtonElement>('[data-testid="composer-model"]')!
  const thinking = host.querySelector<HTMLButtonElement>('[data-testid="composer-thinking"]')!
  if (first !== 'closed') await openMenu(first === 'thinking' ? thinking : trigger)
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
const filterInput = () => document.querySelector<HTMLInputElement>('[role="menu"] input')
const radioLabels = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).map(el => el.textContent?.trim() ?? '')
async function typeFilter(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function pressKey(target: EventTarget, key: string, flags: { isComposing?: boolean; keyCode?: number } = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  for (const [name, value] of Object.entries(flags)) Object.defineProperty(event, name, { value })
  await act(async () => { target.dispatchEvent(event) })
  return event
}

describe('composer model selection through the actual menu and assistant save service', () => {
  it('labels the engine without exposing an assistant name, retired models or transport IDs', async () => {
    const { trigger } = await mount(vi.fn())
    expect(trigger.getAttribute('aria-label')).toBe('模型 · 引擎默认')
    expect(item('跟随引擎默认').getAttribute('aria-checked')).toBe('true')
    expect(document.querySelector('[role="menu"]')?.textContent).not.toMatch(/retired|Nova|provider\/flash/)
  })

  it.each(['contextmenu', 'Shift+F10', 'long press'])('opens permissions without changing permissions or models: %s', async gesture => {
    const request = vi.fn(), setMode = vi.fn()
    const modeStatus = vi.fn().mockResolvedValue({ assistantId: 'nova', mode: 'ask' })
    const { trigger } = await mount(request, profile, catalog, 'closed', { modeStatus, setMode } as unknown as ComputerAgentPort)
    expect(host!.querySelector('.ln-permission-chip')).toBeNull()
    expect(modeStatus).not.toHaveBeenCalled()
    if (gesture === 'long press') {
      vi.useFakeTimers()
      const pointer = (type: string) => new PointerEvent(type, { pointerType: 'touch', pointerId: 3, bubbles: true, cancelable: true, button: 0 })
      await act(async () => { trigger.dispatchEvent(pointer('pointerdown')); vi.advanceTimersByTime(500) })
      expect(document.querySelector('[role="menu"]')).toBeNull()
      await act(async () => { trigger.dispatchEvent(pointer('pointerup')); trigger.click() })
    } else {
      const init = { bubbles: true, cancelable: true }
      await act(async () => { trigger.dispatchEvent(gesture === 'contextmenu'
        ? new MouseEvent('contextmenu', { ...init, button: 2 })
        : new KeyboardEvent('keydown', { ...init, shiftKey: true, key: 'F10' })) })
    }
    expect(modeStatus).toHaveBeenCalledWith('nova')
    expect(item('需审批').getAttribute('aria-checked')).toBe('true')
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain('跟随引擎默认')
    expect(request).not.toHaveBeenCalled()
    expect(setMode).not.toHaveBeenCalled()
  })

  it('a short touch opens models, not the permission menu', async () => {
    const modeStatus = vi.fn(), setMode = vi.fn()
    const { trigger } = await mount(vi.fn(), profile, catalog, 'closed', { modeStatus, setMode } as unknown as ComputerAgentPort)
    await act(async () => {
      for (const type of ['pointerdown', 'pointerup']) trigger.dispatchEvent(new PointerEvent(type,
        { pointerType: 'touch', pointerId: 2, button: 0, bubbles: true, cancelable: true }))
      trigger.click()
    })
    expect(item('跟随引擎默认')).toBeTruthy()
    expect(modeStatus).not.toHaveBeenCalled()
    expect(setMode).not.toHaveBeenCalled()
  })

  it('shows a single default option, never treats one of several Pi choices as the running model', async () => {
    const request = vi.fn()
    const rows = [{ ...model, id: 'pi://runtime-default', displayName: 'Pi native default', isDefault: true },
      ...['one', 'two'].map(id => ({ ...model, id: 'pi://model?provider=loom&id=' + id, displayName: id }))]
    const { trigger, thinking } = await mount(request, profile, { status: 'ready', models: rows })
    expect(trigger.textContent).toContain('引擎默认')
    expect(thinking.disabled).toBe(true)
    expect(document.querySelectorAll('[role="menuitemradio"]')).toHaveLength(3)
    expect(document.querySelector('[role="menu"]')?.textContent).not.toMatch(/pi:|Pi native default/)
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps all five Pi source routes distinguishable and sends the untouched selected ID', async () => {
    const providers = ['provider a', 'provider b', 'provider c', 'provider d', 'provider e']
    const rows = providers.map(provider => ({
      ...model, id: 'pi://model?' + new URLSearchParams({ provider, id: 'flash' }), displayName: 'Flash'
    }))
    const request = vi.fn().mockResolvedValue(applied(4))
    const { trigger, thinking } = await mount(request, profile, { status: 'ready', models: [
      { ...model, id: 'pi://runtime-default', displayName: 'Pi native default', isDefault: true }, ...rows
    ] })
    expect(thinking.disabled).toBe(true)
    expect(trigger.textContent).toContain('引擎默认')
    const menu = document.querySelector('[role="menu"]')!
    expect(menu.querySelectorAll('[role="menuitemradio"]')).toHaveLength(6)
    for (const provider of providers) expect(item(provider).textContent).toContain('Flash')
    expect(menu.textContent).not.toMatch(/pi:\/\/|provider\+/)
    expect(request).not.toHaveBeenCalled()
    await click(item('provider d'))
    expect(request).toHaveBeenCalledExactlyOnceWith('members.runtime.set', expect.objectContaining({
      command: expect.objectContaining({ model: { mode: 'explicit', modelId: rows[3].id, options: { reasoning_effort: 'low' } } })
    }))
    expect(item('provider d').getAttribute('aria-checked')).toBe('true')
    expect(item('provider b').getAttribute('aria-checked')).toBe('false')
    expect(trigger.textContent).toBe('Flash')
    expect(trigger.title).toContain('Flash · provider d')
  })

  it('distinguishes matching names within one Pi source without exposing the URI', async () => {
    const rows = ['flash/v1', 'flash/v2'].map(id => ({
      ...model, id: 'pi://model?' + new URLSearchParams({ provider: 'same source', id }), displayName: 'Flash'
    }))
    const request = vi.fn().mockResolvedValue(applied(4))
    const { trigger } = await mount(request, profile, { status: 'ready', models: rows })
    expect(item('flash/v1').textContent).toContain('same source')
    expect(item('flash/v2').textContent).toContain('same source')
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain('pi://')
    await click(item('flash/v2'))
    expect(request.mock.calls[0][1].command.model.modelId).toBe(rows[1].id)
    expect(trigger.textContent).toBe('Flash')
    expect(trigger.title).toContain('same source · flash/v2')
  })

  it.each([
    ['claude-code-cli', 'claude-code://runtime-default'],
    ['antigravity-app', 'antigravity://runtime-default'],
    ['cline-cli', 'cline-cli://runtime-default'],
    ['codex-cli', 'codex-cli://runtime-default']
  ] as const)('only removes %s internal default and preserves real route IDs', async (kind, sentinel) => {
    const config: MemberRuntimeConfiguration = {
      adapterKind: kind, model: { mode: 'explicit', modelId: sentinel, options: {} },
      permissions: { adapterKind: kind, schemaVersion: 1, values: {} }
    }
    const rows = [
      { ...model, id: sentinel, displayName: 'Internal default', isDefault: true, options: [] },
      { ...model, id: 'providerA/flash', displayName: 'providerA/flash' },
      { ...model, id: 'providerB/flash', displayName: 'providerB/flash' },
      { ...model, id: 'provider/runtime-default', displayName: 'provider/runtime-default' }
    ]
    const request = vi.fn().mockResolvedValue(applied(4))
    const { trigger } = await mount(request, { ...profile, runtimeConfiguration: config }, { status: 'ready', models: rows })
    expect(trigger.textContent).toContain('引擎默认')
    expect(item('跟随引擎默认').getAttribute('aria-checked')).toBe('true')
    expect(document.querySelectorAll('[role="menuitemradio"]')).toHaveLength(4)
    expect(document.querySelector('[role="menu"]')?.textContent).not.toMatch(/Internal default|provider[AB]\/flash/)
    expect(item('providerA').textContent).toContain('flash')
    expect(item('providerB').textContent).toContain('flash')
    expect(item('runtime-default').textContent).toContain('runtime-default')
    expect(request).not.toHaveBeenCalled()
    await click(item('providerB'))
    expect(request.mock.calls[0][1].command.model.modelId).toBe(rows[2].id)
    expect(item('providerB').getAttribute('aria-checked')).toBe('true')
  })

  it('distinguishes DSH providers inside web and preserves the whole JSON route and source', async () => {
    const dsh: MemberRuntimeConfiguration = { adapterKind: 'deepseek-harness', model: { mode: 'runtime_default' },
      permissions: { adapterKind: 'deepseek-harness', schemaVersion: 1, values: {} } }
    const rows = ['a/web', 'b/web'].map(provider => ({
      ...model, id: JSON.stringify([provider, 'flash']), displayName: 'Flash', runtimeMetadata: { dshSource: 'web' }
    }))
    const request = vi.fn().mockResolvedValue(applied(4))
    await mount(request, { ...profile, runtimeConfiguration: dsh }, { status: 'ready', models: rows })
    expect(item('a/web').textContent).toContain('web')
    expect(item('b/web').textContent).toContain('web')
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain(rows[1].id)
    await click(item('b/web'))
    expect(request.mock.calls[0][1].command.model).toMatchObject({ modelId: rows[1].id, dshSource: 'web' })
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
    expect(trigger.textContent).toBe('Flash')
    expect(trigger.title).toContain('Flash · provider')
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
    const { trigger, thinking } = await mount(request, { ...profile, runtimeConfiguration: dsh },
      { status: 'ready', models: [model, actual] }, 'thinking')
    expect(trigger.textContent).toContain('Flash')
    expect(thinking.textContent).toContain('思考：低')
    await click(item('高'))
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][1].command).toMatchObject({ agentId: 'nova', expectedVersion: 3, model: {
      mode: 'explicit', modelId: actual.id, dshSource: 'web', options: { reasoning_effort: 'high', format: 'plain' }
    } })
    expect(thinking.textContent).toContain('思考：高')
  })

  it('keeps the unsupported thinking pill present and explains why it is disabled', async () => {
    const { thinking } = await mount(vi.fn(), profile, { status: 'ready', models: [{ ...model, options: [] }] })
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
    const { trigger, thinking } = await mount(request, profile, { status: 'ready', models: [placeholder, piModel] }, 'thinking')
    expect(trigger.textContent).toContain('deepseek-v4.1-flash')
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
    await mount(request, { ...profile, runtimeConfiguration: dsh }, { status: 'ready', models: rows })
    await click(item('web'))
    expect(request.mock.calls[0][1].command.model).toMatchObject({ modelId: model.id, dshSource: 'web' })
    expect(item('native').getAttribute('aria-checked')).toBe('false')
    expect(item('web').getAttribute('aria-checked')).toBe('true')
  })

  it('saves runtime_default when the default row is clicked on an old explicit runtime-default placeholder', async () => {
    const config: MemberRuntimeConfiguration = {
      adapterKind: 'cline-cli', model: { mode: 'explicit', modelId: 'cline-cli://runtime-default', options: {} },
      permissions: { adapterKind: 'cline-cli', schemaVersion: 1, values: {} }
    }
    const rows = [{ ...model, id: 'cline-cli://runtime-default', displayName: 'Internal default', isDefault: true, options: [] }, model]
    const request = vi.fn().mockResolvedValue(applied(4))
    const { trigger } = await mount(request, { ...profile, runtimeConfiguration: config }, { status: 'ready', models: rows })
    expect(item('跟随引擎默认').getAttribute('aria-checked')).toBe('true')
    await click(item('跟随引擎默认'))
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][1].command.model).toEqual({ mode: 'runtime_default' })
    expect(trigger.textContent).toContain('引擎默认')
    await openMenu(trigger)
    await click(item('跟随引擎默认'))
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('treats an old DSH selection without dshSource as native, and clicking web saves web', async () => {
    const dsh: MemberRuntimeConfiguration = { adapterKind: 'deepseek-harness',
      model: { mode: 'explicit', modelId: model.id, options: {} },
      permissions: { adapterKind: 'deepseek-harness', schemaVersion: 1, values: {} } }
    const rows = ['web', 'native'].map(dshSource => ({ ...model, runtimeMetadata: { dshSource } }))
    const request = vi.fn().mockResolvedValue(applied(4))
    await mount(request, { ...profile, runtimeConfiguration: dsh }, { status: 'ready', models: rows })
    expect(item('native').getAttribute('aria-checked')).toBe('true')
    expect(item('web').getAttribute('aria-checked')).toBe('false')
    await click(item('web'))
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][1].command.model).toMatchObject({ modelId: model.id, dshSource: 'web' })
    expect(item('web').getAttribute('aria-checked')).toBe('true')
  })
  it('shows xhigh and max as 极高 and 最高 and saves the native token', async () => {
    const piModel: ModelDescriptor = {
      id: 'pi://model?provider=loom&id=deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash',
      isDefault: false, hidden: false, deprecated: false,
      options: [{ key: 'thinking_level', label: '思考强度', valueType: 'enum', scope: 'session', defaultValue: null,
        values: ['low', 'medium', 'high', 'xhigh', 'max'].map(value => ({ value, label: value })) }]
    }
    const config: MemberRuntimeConfiguration = {
      ...runtime, model: { mode: 'explicit', modelId: piModel.id, options: { thinking_level: 'xhigh' } }
    }
    const request = vi.fn().mockResolvedValue(applied(4))
    const { trigger, thinking } = await mount(request, { ...profile, runtimeConfiguration: config },
      { status: 'ready', models: [piModel] }, 'thinking')
    expect(trigger.textContent).toContain('deepseek-v4.1-flash')
    expect(thinking.textContent).toContain('思考：极高')
    expect(document.body.textContent).not.toContain('超高')
    expect(item('极高').getAttribute('aria-checked')).toBe('true')
    expect(item('最高')).toBeTruthy()
    await click(item('最高'))
    expect(request).toHaveBeenCalledExactlyOnceWith('members.runtime.set', expect.objectContaining({
      command: expect.objectContaining({ model: { mode: 'explicit', modelId: piModel.id, options: { thinking_level: 'max' } } })
    }))
    expect(thinking.textContent).toContain('思考：最高')
  })

  it('renders the local fallback menu off/low/high/max without minimal/medium/xhigh', async () => {
    const piModel: ModelDescriptor = {
      id: 'pi://model?provider=loom&id=deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash',
      isDefault: false, hidden: false, deprecated: false,
      options: [{ key: 'thinking_level', label: '思考强度', valueType: 'enum', scope: 'session', defaultValue: null,
        values: ['off', 'low', 'high', 'max'].map(value => ({ value, label: value })) }]
    }
    const config: MemberRuntimeConfiguration = {
      ...runtime, model: { mode: 'explicit', modelId: piModel.id, options: { thinking_level: 'high' } }
    }
    const request = vi.fn()
    const { thinking } = await mount(request, { ...profile, runtimeConfiguration: config },
      { status: 'ready', models: [piModel] }, 'thinking')
    expect(thinking.textContent).toContain('思考：高')
    expect(Array.from(document.querySelectorAll('[role="menuitemradio"]')).map(el => el.textContent?.trim()))
      .toEqual(['关', '低', '高', '最高'])
    expect(document.querySelector('[role="menu"]')?.textContent).not.toMatch(/极低|极高|中/)
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps full validation options while filtering the new menu to four levels and retaining old minimal', async () => {
    const piModel: ModelDescriptor = {
      id: 'pi://model?provider=loom&id=deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash',
      isDefault: false, hidden: false, deprecated: false,
      runtimeMetadata: { piThinkingLevels: ['off', 'low', 'high', 'max'] },
      options: [{ key: 'thinking_level', label: '思考强度', valueType: 'enum', scope: 'session', defaultValue: null,
        values: ['off', 'minimal', 'low', 'medium', 'high', 'max'].map(value => ({ value, label: value })) }]
    }
    const config: MemberRuntimeConfiguration = {
      ...runtime, model: { mode: 'explicit', modelId: piModel.id, options: { thinking_level: 'minimal' } }
    }
    const request = vi.fn().mockResolvedValue(applied(4))
    const { thinking } = await mount(request, { ...profile, runtimeConfiguration: config },
      { status: 'ready', models: [piModel] }, 'thinking')
    expect(thinking.textContent).toContain('思考：极低')
    expect(document.querySelector('[role="status"]')?.textContent).toBe('已保存 · 可用')
    expect(Array.from(document.querySelectorAll('[role="menuitemradio"]')).map(el => el.textContent?.trim()))
      .toEqual(['关', '低', '高', '最高'])
    await click(item('最高'))
    expect(request).toHaveBeenCalledExactlyOnceWith('members.runtime.set', expect.objectContaining({
      command: expect.objectContaining({ model: { mode: 'explicit', modelId: piModel.id, options: { thinking_level: 'max' } } })
    }))
  })

  it.each([['off', '关'], ['minimal', '极低'], ['xhigh', '极高'], ['max', '最高']])(
    'keeps old thinking level %s visible as %s instead of converting it', async (oldValue, label) => {
      const piModel: ModelDescriptor = {
        id: 'pi://model?provider=loom&id=deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash',
        isDefault: false, hidden: false, deprecated: false,
        options: [{ key: 'thinking_level', label: '思考强度', valueType: 'enum', scope: 'session', defaultValue: null,
          values: ['low', 'medium', 'high'].map(value => ({ value, label: value })) }]
      }
      const config: MemberRuntimeConfiguration = {
        ...runtime, model: { mode: 'explicit', modelId: piModel.id, options: { thinking_level: oldValue } }
      }
      const request = vi.fn().mockResolvedValue(applied(4))
      const { thinking } = await mount(request, { ...profile, runtimeConfiguration: config },
        { status: 'ready', models: [piModel] }, 'thinking')
      expect(thinking.textContent).toContain('思考：' + label)
      expect(request).not.toHaveBeenCalled()
      expect(document.querySelector('[role="status"]')?.textContent).toBe('已保存 · 当前不可用')
      expect(Array.from(document.querySelectorAll('[role="menuitemradio"]')).map(el => el.textContent?.trim())).toEqual(['低', '中', '高'])
      expect(item('高').getAttribute('aria-checked')).toBe('false')
      expect(item('低').getAttribute('aria-checked')).toBe('false')
      await click(item('中'))
      expect(request).toHaveBeenCalledExactlyOnceWith('members.runtime.set', expect.objectContaining({
        command: expect.objectContaining({ model: { mode: 'explicit', modelId: piModel.id, options: { thinking_level: 'medium' } } })
      }))
      expect(thinking.textContent).toContain('思考：中')
    })

  it('does not treat a stale catalog default as a saved old level', async () => {
    const placeholder: ModelDescriptor = {
      id: 'pi://runtime-default', displayName: 'Pi native default', isDefault: true, hidden: false, deprecated: false, options: []
    }
    const piModel: ModelDescriptor = {
      id: 'pi://model?provider=loom&id=deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash',
      isDefault: false, hidden: false, deprecated: false,
      options: [{ key: 'thinking_level', label: '思考强度', valueType: 'enum', scope: 'session', defaultValue: 'xhigh',
        values: ['low', 'medium', 'high'].map(value => ({ value, label: value })) }]
    }
    const request = vi.fn()
    const { thinking } = await mount(request, profile, { status: 'ready', models: [placeholder, piModel] }, 'thinking')
    expect(thinking.disabled).toBe(false)
    expect(thinking.textContent).toContain('思考')
    expect(thinking.textContent).not.toContain('思考：')
    expect(thinking.textContent).not.toContain('极高')
    expect(document.querySelector('[role="status"]')).toBeNull()
    expect(Array.from(document.querySelectorAll('[role="menuitemradio"]')).map(el => el.textContent?.trim())).toEqual(['低', '中', '高'])
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps the default thinking pill neutral when no explicit level is selected', async () => {
    const placeholder: ModelDescriptor = {
      id: 'pi://runtime-default', displayName: 'Pi native default', isDefault: true, hidden: false, deprecated: false, options: []
    }
    const piModel: ModelDescriptor = {
      id: 'pi://model?provider=loom&id=deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash',
      isDefault: false, hidden: false, deprecated: false,
      options: [{ key: 'thinking_level', label: '思考强度', valueType: 'enum', scope: 'session', defaultValue: null,
        values: ['off', 'low', 'high', 'max'].map(value => ({ value, label: value })) }]
    }
    const { trigger, thinking } = await mount(vi.fn(), profile,
      { status: 'ready', models: [placeholder, piModel] }, 'thinking')
    expect(trigger.textContent).toContain('deepseek-v4.1-flash')
    expect(thinking.disabled).toBe(false)
    expect(thinking.textContent).toContain('思考')
    expect(thinking.textContent).not.toContain('思考：')
    expect(item('最高').getAttribute('aria-checked')).toBe('false')
  })
})

describe('composer model filter for larger catalogs', () => {
  const filterRoutes = [
    ['loom', 'a-001', 'Alpha'],
    ['provider b', 'beta', 'Beta'],
    ['provider c', 'gamma', 'Gamma'],
    ['provider d', 'route-4', 'Delta'],
    ['provider e', 'epsilon', 'Epsilon'],
    ['provider f', 'zeta', 'Zeta']
  ].map(([provider, id, displayName]) => ({
    ...model,
    id: 'pi://model?' + new URLSearchParams({ provider, id }),
    displayName
  }))

  it('shows the compact filter at six models and filters by display name, ID and provider without RPC', async () => {
    const request = vi.fn().mockResolvedValue(applied(4))
    const { trigger, thinking } = await mount(request, profile, { status: 'ready', models: filterRoutes })
    const input = filterInput()!
    expect(input).not.toBeNull()
    expect(input.getAttribute('aria-label')).toBe('搜索模型或输入 ID')
    expect(input.getAttribute('placeholder')).toBe('搜索模型或输入 ID…')
    expect(radioLabels()[0]).toContain('跟随引擎默认')
    expect(radioLabels()).toHaveLength(7)
    expect(request).not.toHaveBeenCalled()

    await typeFilter(input, 'Alpha')
    expect(radioLabels()).toHaveLength(2)
    expect(radioLabels()[0]).toContain('跟随引擎默认')
    expect(radioLabels()[1]).toContain('Alpha')

    await typeFilter(input, 'provider c')
    expect(radioLabels()).toHaveLength(2)
    expect(radioLabels()[1]).toContain('Gamma')

    await typeFilter(input, 'ROUTE-4')
    expect(radioLabels()).toHaveLength(2)
    expect(radioLabels()[1]).toContain('Delta')
    expect(request).not.toHaveBeenCalled()

    await typeFilter(input, 'provider c')
    await click(item('Gamma'))
    expect(request).toHaveBeenCalledExactlyOnceWith('members.runtime.set', expect.objectContaining({
      command: expect.objectContaining({ model: { mode: 'explicit', modelId: filterRoutes[2].id, options: { reasoning_effort: 'low' } } })
    }))
    expect(item('Gamma').getAttribute('aria-checked')).toBe('true')
    expect(trigger.textContent).toContain('Gamma')
    expect(thinking.disabled).toBe(false)

    await typeFilter(input, 'no-such-model')
    expect(radioLabels()).toEqual(['跟随引擎默认'])
    expect(document.querySelector('[role="menu"]')?.textContent).toContain('没有匹配的模型')
    expect(trigger.textContent).toContain('Gamma')
  })

  it('keeps the filter out of smaller model menus', async () => {
    await mount(vi.fn(), profile, { status: 'ready', models: filterRoutes.slice(0, 5) })
    expect(filterInput()).toBeNull()
    expect(radioLabels()).toHaveLength(6)
  })

  it('filters same-ID native and web sources without merging them', async () => {
    const dsh: MemberRuntimeConfiguration = { adapterKind: 'deepseek-harness', model: { mode: 'runtime_default' },
      permissions: { adapterKind: 'deepseek-harness', schemaVersion: 1, values: {} } }
    const rows = [
      ...['native', 'web'].map(dshSource => ({ ...model, runtimeMetadata: { dshSource } })),
      ...['one', 'two', 'three', 'four'].map(name => ({ ...model, id: 'provider/' + name, displayName: 'Model ' + name }))
    ]
    const request = vi.fn().mockResolvedValue(applied(4))
    await mount(request, { ...profile, runtimeConfiguration: dsh }, { status: 'ready', models: rows })
    const input = filterInput()!
    await typeFilter(input, 'web')
    expect(radioLabels()).toHaveLength(2)
    expect(radioLabels()[0]).toContain('跟随引擎默认')
    expect(radioLabels()[1]).toContain('web')
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain('native')
    await click(item('web'))
    expect(request).toHaveBeenCalledExactlyOnceWith('members.runtime.set', expect.objectContaining({
      command: expect.objectContaining({ model: { mode: 'explicit', modelId: model.id, options: { reasoning_effort: 'low' }, dshSource: 'web' } })
    }))
    await typeFilter(input, 'flash')
    expect(radioLabels()).toHaveLength(3)
    expect(radioLabels().filter(label => label.includes('native'))).toHaveLength(1)
    expect(radioLabels().filter(label => label.includes('web'))).toHaveLength(1)
  })

  it('keeps IME composition, Escape and arrow navigation working with original menu selection', async () => {
    const request = vi.fn().mockResolvedValue(applied(4))
    await mount(request, profile, { status: 'ready', models: filterRoutes })
    const input = filterInput()!
    await act(async () => { input.focus() })
    expect(document.activeElement).toBe(input)
    await act(async () => { input.dispatchEvent(new Event('compositionstart', { bubbles: true })) })
    await typeFilter(input, 'Beta')
    expect(radioLabels()).toHaveLength(7)
    await pressKey(input, 'Escape', { isComposing: true, keyCode: 229 })
    expect(input.value).toBe('Beta')
    expect(document.querySelector('[role="menu"]')).not.toBeNull()
    const imeArrow = await pressKey(input, 'ArrowDown', { isComposing: true, keyCode: 229 })
    expect(imeArrow.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(input)
    await act(async () => { input.dispatchEvent(new Event('compositionend', { bubbles: true })) })
    expect(radioLabels()).toHaveLength(2)
    expect(radioLabels()[1]).toContain('Beta')
    await pressKey(input, 'ArrowUp')
    expect(document.activeElement).toBe(item('Beta'))
    await act(async () => { input.focus() })
    const down = await pressKey(input, 'ArrowDown')
    expect(down.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(item('Beta'))
    await pressKey(document.activeElement!, 'Enter')
    expect(request).toHaveBeenCalledExactlyOnceWith('members.runtime.set', expect.objectContaining({
      command: expect.objectContaining({ model: expect.objectContaining({ modelId: filterRoutes[1].id }) })
    }))
    await act(async () => { input.focus() })
    const escape = await pressKey(input, 'Escape')
    expect(escape.defaultPrevented).toBe(true)
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })
})

describe('settings model review', () => {
  async function settings(request: ReturnType<typeof vi.fn>, initial = profile) {
    const client = { request } as unknown as ThreadClient
    const saved = vi.fn<RuntimeSaved>().mockResolvedValue(undefined), changed = vi.fn()
    host = document.createElement('div'); document.body.appendChild(host)
    root = createRoot(host)
    const render = async (agent: AgentProfile) => {
      await act(async () => { root!.render(<ComposerModelPicker surface="settings" client={client} agent={agent}
        catalog={catalog} onSaved={saved} onRetry={vi.fn()} onUnconfirmed={changed}/>) })
    }
    await render(initial)
    const trigger = (name = 'model') => host!.querySelector<HTMLButtonElement>(`[data-testid="settings-${name}"]`)!
    return { saved, changed, render, trigger }
  }

  const action = (text: string) => Array.from(document.querySelectorAll<HTMLElement>('button,[role="menuitem"]'))
    .find(node => node.textContent === text)!
  const alert = () => document.querySelector('[role="alert"]')?.textContent

  it('keeps the attempted level separate, blocks stale reads and only resaves a fresh configuration on reselect', async () => {
    const low = { mode: 'explicit' as const, modelId: model.id, options: { reasoning_effort: 'low' } }
    const initial = { ...profile, runtimeConfiguration: { ...runtime, model: low } }
    const fresh: MemberRuntimeConfiguration = {
      ...runtime, model: { ...low, options: { ...low.options, format: 'plain' } },
      permissions: { ...runtime.permissions, schemaVersion: 2, values: { loom_file_access: 'workspace_read_write' } },
      piPurge: { mode: 'append', persona: 'New persona from Core' }
    }
    const request = vi.fn().mockResolvedValueOnce({ status: 'rejected', code: 'agent_profile.version_conflict', payload: { version: 99 } })
      .mockResolvedValueOnce(initial).mockResolvedValueOnce({ ...profile, version: 5, runtimeConfiguration: fresh })
      .mockResolvedValueOnce(applied(6))
    const { trigger, saved, changed } = await settings(request, initial)
    await openMenu(trigger('thinking'))
    await click(item('高'))
    expect(alert()).toContain('本次未保存')
    expect(alert()).toContain('你的选择：Flash · 思考：高')
    expect(alert()).toContain('已知当前值：Flash · 思考：低')
    expect(item('低').getAttribute('aria-checked')).toBe('true')
    expect(changed).toHaveBeenCalledTimes(1)
    await click(item('高'))
    expect(request).toHaveBeenCalledTimes(1)
    await click(action('重新读取助手'))
    expect(alert()).toContain('未能读回最新配置')
    expect(item('高').getAttribute('aria-disabled')).toBe('true')
    await click(action('重新读取助手'))
    expect(request.mock.calls.slice(1)).toEqual([['members.get', { agentId: 'nova' }], ['members.get', { agentId: 'nova' }]])
    expect(alert()).toContain('请重新选择')
    expect(document.body.textContent).not.toContain('New persona')
    expect(saved).not.toHaveBeenCalled()
    await click(item('高'))
    expect(request.mock.calls[3][1].command).toEqual({ ...fresh, agentId: 'nova', expectedVersion: 5,
      model: { ...low, options: { reasoning_effort: 'high', format: 'plain' } } })
    expect(saved).toHaveBeenCalledTimes(1)
    expect(alert()).toBeUndefined()
  })

  it('keeps an accepted but unconfirmed choice outside the menu and ignores a read overtaken by the roster', async () => {
    let finish!: (value: AgentProfile) => void
    const request = vi.fn().mockResolvedValueOnce({ status: 'accepted', code: 'ok', payload: { version: 99 } })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { render, trigger, saved } = await settings(request)
    await openMenu(trigger()); await click(item('Flash'))
    await act(async () => { document.querySelector('[role="menu"]')!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })) })
    expect(host!.textContent).toContain('模型保存结果未确认')
    expect(alert()).toContain('你的选择：Flash')
    expect(alert()).toContain('已知当前值：跟随引擎默认')
    await click(action('重新读取助手'))
    const latest = { ...runtime, model: { mode: 'explicit' as const, modelId: model.id, options: { reasoning_effort: 'high' } } }
    await render({ ...profile, version: 6, runtimeConfiguration: latest })
    await act(async () => { finish({ ...profile, version: 4 }) })
    expect(alert()).toContain('已知当前值：Flash · 思考：高')
    await click(action('保留当前值'))
    expect(alert()).toBeUndefined()
    expect(trigger().textContent).toContain('Flash')
    expect(request.mock.calls.map(([method]) => method)).toEqual(['members.runtime.set', 'members.get'])
    expect(saved).not.toHaveBeenCalled()
  })

  it('reports an applied save separately from a failed refresh; rereading never resubmits it', async () => {
    const configuration = { ...runtime, model: { mode: 'explicit' as const, modelId: model.id, options: { reasoning_effort: 'low' } } }
    const request = vi.fn().mockResolvedValueOnce(applied(4)).mockResolvedValueOnce({ ...profile, version: 4, runtimeConfiguration: configuration })
    const { saved, changed, trigger } = await settings(request)
    saved.mockRejectedValueOnce(new Error('refresh failed'))
    await openMenu(trigger()); await click(item('Flash'))
    expect(alert()).toContain('模型已保存，刷新助手资料失败')
    expect(alert()).not.toContain('未确认')
    expect(trigger().textContent).toContain('Flash')
    expect(changed).not.toHaveBeenCalled()
    await click(action('重新读取助手'))
    expect(alert()).toBeUndefined()
    expect(saved).toHaveBeenCalledExactlyOnceWith('nova', configuration, 4)
    expect(request.mock.calls.map(([method]) => method)).toEqual(['members.runtime.set', 'members.get'])
  })

  it('drops a late receipt after switching assistants and back on the same client', async () => {
    let finish!: (value: ReturnType<typeof applied>) => void
    const request = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ status: 'rejected', code: 'version_conflict', payload: {} })
    const { render, trigger, saved, changed } = await settings(request)
    await openMenu(trigger()); await click(item('Flash'))
    await render({ ...profile, agentId: 'other' })
    await render(profile)
    await openMenu(trigger()); await click(item('Flash'))
    await act(async () => { finish(applied(4)) })
    expect(saved).not.toHaveBeenCalled()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(alert()).toContain('本次未保存')
    expect(trigger().textContent).toContain('引擎默认')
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
