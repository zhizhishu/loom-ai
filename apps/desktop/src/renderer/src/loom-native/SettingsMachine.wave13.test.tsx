// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import { ConnectionsSection, RuntimeSection } from './SettingsMachine'

vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null
}))
vi.mock('./CapabilityHubPanels', () => ({
  CapabilityHubPanel: ({ kind }: { kind: string }) => <section data-hub={kind}/>
}))

const request = vi.fn()
const catalog = vi.fn()
const setHome = vi.fn()
const environment = { client: { request }, workbench: { catalog, setNativeDiscoveryHome: setHome } } as unknown as BusinessEnvironment
const props = { environment, theme: 'day' as const, onChanged() {}, onDirtyChange() {} }
const empty = { protocolVersion: 1, programs: [], items: [], errors: [], home: { root: '/fixture/home', admitted: true }, truncated: { limitHit: false, visited: 0, visitedItems: 0, depth: 0 } }
let host: HTMLElement
let root: Root

function button(label: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll('button')).find(item => item.textContent === label)
  if (!found) throw Error('missing button: ' + label)
  return found
}
const click = async (element: HTMLElement) => act(async () => { element.click() })

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  catalog.mockReset().mockResolvedValue(empty)
  setHome.mockReset()
  request.mockReset().mockRejectedValue(new Error('offline'))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('opens Skills without a filesystem scan and switches global libraries in place', async () => {
  await act(async () => root.render(<ConnectionsSection {...props}/>))
  const tabs = Array.from(host.querySelectorAll('[data-testid^="plugins-"]'))
  expect(tabs.map(tab => tab.getAttribute('data-testid'))).toEqual([
    'plugins-skill', 'plugins-mcp', 'plugins-rule', 'plugins-hook', 'plugins-market', 'plugins-import'
  ])
  expect(host.querySelector('[data-hub="skill"]')).not.toBeNull()
  for (const kind of ['rule', 'hook']) {
    await click(host.querySelector<HTMLButtonElement>(`[data-testid="plugins-${kind}"]`)!)
    expect(host.querySelector(`[data-hub="${kind}"]`)).not.toBeNull()
  }
  expect(catalog).not.toHaveBeenCalled()
})

it('keeps a rejected home change editable; only a confirmed change triggers a rescan', async () => {
  await act(async () => root.render(<ConnectionsSection {...props} initialRuntime="codex-cli"/>))
  expect(catalog).toHaveBeenCalledTimes(1)
  await click(button('设置目录'))
  setHome.mockRejectedValueOnce({ code: 'discovery_home_invalid' })
  await click(button('使用此目录'))
  expect(setHome).toHaveBeenCalledWith('/fixture/home')
  expect(host.querySelector('[role="dialog"] input')).not.toBeNull()
  expect(host.querySelector('[role="status"]')?.textContent).toContain('绝对目录')
  expect(catalog).toHaveBeenCalledTimes(1)
  setHome.mockResolvedValueOnce({ root: '/fixture/auto', mode: 'auto', admitted: true })
  await click(button('恢复自动识别'))
  expect(setHome).toHaveBeenLastCalledWith(null)
  expect(host.querySelector('[role="dialog"]')).toBeNull()
  expect(catalog).toHaveBeenCalledTimes(2)
})

it('shows quiet recovery controls on a catalog failure and does not call it an empty library', async () => {
  catalog.mockRejectedValue({ code: 'discovery_home_required' })
  await act(async () => root.render(<ConnectionsSection {...props} initialRuntime="pi"/>))
  expect(host.querySelector('.ln-discovery-note')).not.toBeNull()
  expect(host.textContent).not.toContain('没找到这类能力')
  expect(button('设置目录').disabled).toBe(false)
  await click(button('重新扫描'))
  expect(catalog).toHaveBeenCalledTimes(2)
})

it('shows no tutorials, shell commands or install links in the settings runtime page', async () => {
  await act(async () => root.render(<RuntimeSection {...props} onManageAssistants={() => {}} onConnections={() => {}}/>))
  const rows = host.querySelector('[data-testid="runtime-external"]')!
  expect(rows.querySelectorAll('[data-runtime]')).toHaveLength(4)
  expect(rows.querySelector('a,code,[data-runtime-install-hint],[role="alert"]')).toBeNull()
  expect(host.querySelector('[data-testid="runtime-check-pi"]')).not.toBeNull()
  expect(button('扫描目录').disabled).toBe(false)
  expect(setHome).not.toHaveBeenCalled()
})
