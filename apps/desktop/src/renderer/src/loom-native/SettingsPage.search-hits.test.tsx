// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import type { PairedDeviceView } from './PairedDevicesSection'
import { SettingsPage } from './SettingsPage'
import type { SettingsSectionId } from './settings-sections'

const phoneDevice: PairedDeviceView = {
  deviceId: 'a'.repeat(64), label: 'iPhone 浏览器', cloudUserId: 'owner', pairedAt: 1_780_000_000_000,
  lastUsedAt: 1_780_000_600_000, revokedAt: null, online: true
}
const devicesEnvironment = (devices: PairedDeviceView[] = [phoneDevice]) => ({
  nodes: { list: async () => ({ nodes: [] }) },
  devices: { list: async () => ({ devices }), revoke: async (deviceId: string) => ({ deviceId, revokedAt: 1_780_001_000_000 }) },
  client: {}
}) as unknown as BusinessEnvironment

describe('direct settings navigation', () => {
  let host: HTMLElement
  let root: Root
  const hit = (id: string) => host.querySelector<HTMLButtonElement>(`[data-slot="settings-search-hits"] [data-settings-hit="${id}"]`)
  const input = () => host.querySelector<HTMLInputElement>('.ln-settings-search input')!
  async function mount(environment: BusinessEnvironment) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    function Page() {
      const [section, setSection] = useState<SettingsSectionId>('devices')
      return <SettingsPage section={section} onSection={setSection} environment={environment} agents={[]} theme="day"
        onTheme={() => {}} onManageAssistants={() => {}} onStartWorkspace={() => {}} onChanged={() => {}}/>
    }
    await act(async () => root.render(<Page/>))
  }
  const typeQuery = (value: string) => act(async () => {
    const field = input()
    field.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const press = (key: string) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps filtered sections, navigates hits by keyboard and switches device tabs without generating a code', async () => {
    const environment = devicesEnvironment()
    await mount(environment)
    await typeQuery('审计')
    expect(host.querySelector('[data-slot="settings-search-hits"]')).toBeNull()
    await typeQuery('设备')
    const list = host.querySelector('[data-slot="settings-search-hits"]')!
    expect(list.previousElementSibling?.className).toBe('ln-settings-search')
    expect(host.querySelector('[data-settings-section="devices"]')).not.toBeNull()
    const buttons = list.querySelectorAll('button')
    expect(buttons.length).toBeGreaterThan(1)
    await press('ArrowUp')
    expect(document.activeElement).toBe(buttons[buttons.length - 1])
    await press('ArrowDown')
    expect(document.activeElement).toBe(input())
    await typeQuery('登录会话')
    expect(hit('sessions')?.querySelector('small')?.textContent).toBe('被控端')
    await press('ArrowDown')
    expect(document.activeElement).toBe(hit('sessions'))
    await press('Enter')
    expect(host.querySelector('.ln-paired-devices')).not.toBeNull()
    await vi.waitFor(() => expect(host.querySelector('#settings-sessions.is-search-highlight')).not.toBeNull())
    await typeQuery('peidui')
    await act(async () => hit('pair')!.click())
    await vi.waitFor(() => expect(host.querySelector('#settings-pair.is-search-highlight')).not.toBeNull())
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(input().value).toBe('')
  })

  it('enters an owner subtab from the phone drawer only on an explicit hit', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(media => ({
      media, matches: media === '(max-width:760px)', onchange: null, addListener() {}, removeListener() {},
      addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true
    }))
    const invites = vi.fn(async () => [])
    const environment = { ...devicesEnvironment(), admin: { viewer: { role: 'owner', userId: 'owner' }, invites } } as BusinessEnvironment
    await mount(environment)
    const panel = host.querySelector<HTMLElement>('[data-settings-panel]')!
    await act(async () => host.querySelector<HTMLButtonElement>('.ln-settings-toggle')!.click())
    await typeQuery('invite')
    expect(panel.hidden).toBe(false)
    expect(hit('invite')?.textContent).toContain('邀请链接')
    expect(invites).not.toHaveBeenCalled()
    await act(async () => hit('invite')!.click())
    expect(panel.hidden).toBe(true)
    expect(host.querySelector('h1')?.textContent).toBe('多用户管理')
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('邀请链接')
    expect(invites).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector('.ln-admin-invites.is-search-highlight')))
  })
})
