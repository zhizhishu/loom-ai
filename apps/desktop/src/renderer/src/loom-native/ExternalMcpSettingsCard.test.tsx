// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadClient } from '../camp-client'
import { ExternalMcpSettingsCard } from './ExternalMcpSettingsCard'

const CONFIG = 'memory.muse.embedding_config'
const LOG = 'memory.muse.log'
const CLEAR = 'memory.muse.clear_log'
const A = 'https://first.example.invalid/vectors'
const B = 'https://second.example.invalid/vectors'
const current = { enabled: true, endpointUrl: A, model: 'synthetic-model', hasApiKey: false }
const change = (id: string) => ({ id, op: 'drop', before: [{ text: 'synthetic fixture' }], after: null })
const preview = [change('synthetic-latest'), change('synthetic-older')]
type Config = typeof current & { allowUnmatched?: boolean }
type Handle = (method: string, params: Record<string, unknown>) => Promise<unknown>
let root: Root, host: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
})
afterEach(async () => {
  await act(async () => { root.unmount() }); host.remove(); vi.unstubAllGlobals()
})

function fixture(config: Config, clear: Handle = async () => ({ cleared: 120 })) {
  let saved = { ...config }, log = [...preview]
  return vi.fn<Handle>(async (method, patch) => {
    if (method === LOG) return log
    if (method === CONFIG) { saved = { ...saved, ...patch }; return { ...saved } }
    if (method === CLEAR) { const value = await clear(method, patch); log = []; return value }
    throw new Error('unexpected fixture method')
  })
}
async function mount(request: Handle) {
  const client = { request } as unknown as ThreadClient
  await act(async () => { root.render(createElement(ExternalMcpSettingsCard, { client })) })
  const panel = Array.from(host.querySelectorAll('details')).find(d => d.querySelector('summary')?.textContent === '随身记忆高级选项')!
  await act(async () => { panel.open = true; panel.dispatchEvent(new Event('toggle')) })
}
const findButton = (name: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === name)
const click = async (name: string) => { await act(async () => { findButton(name)!.click() }) }
const field = (label: string) => Array.from(host.querySelectorAll('label')).find(l => l.textContent === label)!.querySelector('input')!
const scope = () => field('允许发送关键词未命中的记忆，改善语义搜索')
const status = () => host.querySelector('[role="status"]')?.textContent ?? ''
async function typeEndpoint(value: string) {
  const input = field('向量接口地址')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('personal portable memory settings', () => {
  it('shows an absent grant off and warns that a legacy service cannot enforce it', async () => {
    const request = fixture(current)
    await mount(request)
    expect(scope().checked).toBe(false); expect(scope().disabled).toBe(true)
    expect(host.textContent).toContain('此服务不支持限制未命中记忆的外发')
    expect(findButton('保存')?.disabled).toBe(true)
    expect(request.mock.calls).toEqual([[CONFIG, {}], [LOG, {}]])
  })

  it('cannot grant while vector search is disabled or an enabled endpoint is still unsaved', async () => {
    const request = fixture({ ...current, enabled: false, allowUnmatched: false })
    await mount(request)
    expect(scope().disabled).toBe(true)
    await act(async () => { field('启用向量检索').click() })
    expect(scope().disabled).toBe(true)
    await click('保存')
    expect(request.mock.calls.at(-1)).toEqual([CONFIG, { enabled: true, endpointUrl: A, model: current.model }])
    expect(scope().disabled).toBe(false)
    expect(scope().checked).toBe(false)
  })

  it('drops the old grant on an endpoint change and grants only to the separately saved endpoint', async () => {
    const request = fixture({ ...current, allowUnmatched: true })
    await mount(request)
    expect(scope().checked).toBe(true)
    await typeEndpoint(B)
    expect(scope().checked).toBe(false); expect(scope().disabled).toBe(true)
    await click('保存')
    expect(request.mock.calls.at(-1)).toEqual([CONFIG, { enabled: true, endpointUrl: B, model: current.model, allowUnmatched: false }])
    expect(scope().checked).toBe(false); expect(scope().disabled).toBe(false)
    await act(async () => { scope().click() })
    expect(request.mock.calls.at(-1)).toEqual([CONFIG, { endpointUrl: B, allowUnmatched: true }])
    expect(scope().checked).toBe(true)
    await act(async () => { scope().click() })
    expect(request.mock.calls.at(-1)).toEqual([CONFIG, { allowUnmatched: false }])
    expect(scope().checked).toBe(false)
  })

  it('does not display a grant when the host does not acknowledge it for this endpoint', async () => {
    const request = vi.fn<Handle>(async method => method === LOG ? [] : { ...current, allowUnmatched: false })
    await mount(request)
    expect(scope().checked).toBe(false)
    await act(async () => { scope().click() })
    expect(request.mock.calls.at(-1)).toEqual([CONFIG, { endpointUrl: A, allowUnmatched: true }])
    expect(status()).toContain('无法确认向量授权状态')
    expect(findButton('重新读取设置')).toBeDefined()
    expect(host.querySelector('[type="checkbox"]')).toBeNull()
  })

  it('never reads personal history or offers mutations when the owner check fails', async () => {
    const request = vi.fn<Handle>(async () => { throw new Error('owner_required') })
    await mount(request)
    expect(request.mock.calls.every(([method]) => method === CONFIG)).toBe(true)
    expect(findButton('清空撤销历史')).toBeUndefined()
    expect(findButton('保存')).toBeUndefined()
    expect(host.querySelector('[type="checkbox"]')).toBeNull()
    expect(host.textContent).toContain('只有所有者')
  })

  it('does not send a clear request when the confirmation is opened or cancelled', async () => {
    const request = fixture({ ...current, allowUnmatched: false })
    await mount(request); await click('清空撤销历史')
    expect(host.textContent).toContain('所有撤销记录将永久清除，现存记忆不受影响。')
    expect(host.textContent).toContain('不会删除原聊天、备份或外部服务副本')
    expect(request.mock.calls).toEqual([[CONFIG, {}], [LOG, {}]])
    await click('取消')
    expect(findButton('确认清空撤销历史')).toBeUndefined()
    expect(request.mock.calls).toEqual([[CONFIG, {}], [LOG, {}]])
  })

  it('sends the visible head exactly once on a same-turn double click and refreshes after a receipt', async () => {
    let release!: (value: { cleared: number }) => void
    const request = fixture({ ...current, allowUnmatched: false }, () => new Promise(resolve => { release = resolve }))
    await mount(request); await click('清空撤销历史')
    const confirm = findButton('确认清空撤销历史')!
    await act(async () => { confirm.click(); confirm.click() })
    expect(request.mock.calls).toEqual([[CONFIG, {}], [LOG, {}], [CLEAR, { expectedLatestChangeId: preview[0].id }]])
    expect(status()).not.toContain('已清空')
    await act(async () => { release({ cleared: 120 }) })
    expect(request.mock.calls.at(-1)).toEqual([LOG, {}])
    expect(status()).toBe('已清空撤销历史。')
    expect(host.textContent).toContain('还没有整理记录'); expect(findButton('清空撤销历史')).toBeUndefined()
  })

  it('requires a fresh preview and a new confirmation after a conflict; never auto-retries', async () => {
    let stale = false
    const request = vi.fn<Handle>(async method => {
      if (method === CONFIG) return { ...current, allowUnmatched: false }
      if (method === LOG) return stale ? [change('synthetic-new-head')] : preview
      if (method === CLEAR) { stale = true; throw { code: 'CORE_REQUEST_FAILED', message: 'memory_log_changed' } }
      throw new Error('unexpected fixture method')
    })
    await mount(request); await click('清空撤销历史'); await click('确认清空撤销历史')
    expect(status()).toContain('撤销历史已变更'); expect(findButton('确认清空撤销历史')).toBeUndefined()
    expect(findButton('清空撤销历史')).toBeUndefined()
    await click('刷新记录'); await click('清空撤销历史')
    expect(request.mock.calls.filter(([m]) => m === CLEAR)).toEqual([[CLEAR, { expectedLatestChangeId: preview[0].id }]])
    await click('确认清空撤销历史')
    expect(request.mock.calls.at(-1)).toEqual([CLEAR, { expectedLatestChangeId: 'synthetic-new-head' }])
  })

  it.each(['operation_not_admitted', 'renderer_core_method_unsupported'])('reports unsupported clear (%s) without inventing success or falling back to undo', async code => {
    const request = fixture(current, async () => { throw Object.assign(new Error('synthetic private detail'), { code }) })
    await mount(request); await click('清空撤销历史'); await click('确认清空撤销历史')
    expect(status()).toBe('此服务不支持清空撤销历史，请升级服务后再试。')
    expect(host.textContent).not.toContain('synthetic private detail')
    expect(request.mock.calls).toEqual([[CONFIG, {}], [LOG, {}], [CLEAR, { expectedLatestChangeId: preview[0].id }]])
  })

  it.each([null, {}, { cleared: 0 }, { cleared: '120' }])('does not accept a malformed clear receipt: %j', async receipt => {
    const request = fixture({ ...current, allowUnmatched: false }, async () => receipt)
    await mount(request); await click('清空撤销历史'); await click('确认清空撤销历史')
    expect(status()).toContain('无法确认'); expect(findButton('刷新记录')).toBeDefined()
    expect(request.mock.calls.filter(([m]) => m === CLEAR)).toHaveLength(1)
  })
})

class HttpErrorFixture extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) { super(message) }
}

async function renderCard(request: Handle) {
  const client = { request } as unknown as ThreadClient
  await act(async () => { root.render(createElement(ExternalMcpSettingsCard, { client })) })
}

beforeEach(() => {
  const view = window as unknown as { happyDOM?: { setURL?: (url: string) => void } }
  view.happyDOM?.setURL?.('http://localhost:3000/')
})

describe('owner-only outward tools', () => {
  it('does not offer token creation or copy commands when the Web token route returns 403 mcp_token_denied', async () => {
    const request = vi.fn<Handle>(async method => {
      if (method === 'mcp.external.tokens.create') throw new HttpErrorFixture(403, 'mcp_token_denied', '未获准管理外部令牌')
      throw new Error('unexpected fixture method')
    })
    await renderCard(request)
    expect(findButton('生成访问令牌')).toBeDefined()
    await click('生成访问令牌')
    expect(request.mock.calls).toEqual([['mcp.external.tokens.create', { name: 'CLI' }]])
    expect(host.textContent).toContain('请用已登录的所有者网页管理外部令牌。')
    expect(findButton('生成访问令牌')).toBeUndefined()
    expect(host.querySelector('input[readonly]')).toBeNull()
    expect(host.textContent).not.toContain('lom_')
  })

  it('hides the token panel when listing issued tokens returns 403 mcp_token_denied', async () => {
    const request = vi.fn<Handle>(async method => {
      if (method === 'mcp.external.tokens.list') throw new HttpErrorFixture(403, 'mcp_token_denied', '未获准管理外部令牌')
      throw new Error('unexpected fixture method')
    })
    await renderCard(request)
    const panel = Array.from(host.querySelectorAll('details')).find(d => d.querySelector('summary')?.textContent === '已签发的访问令牌')!
    await act(async () => { panel.open = true; panel.dispatchEvent(new Event('toggle')) })
    expect(request.mock.calls).toEqual([['mcp.external.tokens.list', {}]])
    expect(host.textContent).toContain('请用已登录的所有者网页管理外部令牌。')
    expect(findButton('生成访问令牌')).toBeUndefined()
    expect(findButton('吊销')).toBeUndefined()
  })

  it('lets an owner create, hide and revoke a one-time token without listing personal history', async () => {
    const token = 'lom_' + 'a'.repeat(64)
    const request = vi.fn<Handle>(async method => {
      if (method === 'mcp.external.tokens.create') return { token, entry: { id: 'token-1', name: 'CLI', createdAt: 1, lastUsed: null } }
      if (method === 'mcp.external.tokens.revoke') return { revoked: true }
      throw new Error('unexpected fixture method')
    })
    await renderCard(request)
    await click('生成访问令牌')
    expect(request.mock.calls).toEqual([['mcp.external.tokens.create', { name: 'CLI' }]])
    const secretField = host.querySelector<HTMLInputElement>('input[readonly]')
    expect(secretField?.value).toBe(token)
    expect(host.textContent).not.toContain(token)
    expect(findButton('收起令牌')).toBeDefined()
    await click('收起令牌')
    expect(host.querySelector('input[readonly]')).toBeNull()
    expect(host.textContent).not.toContain(token)
    expect(Array.from(host.querySelectorAll('input')).some(input => input.value.includes(token))).toBe(false)
    expect(findButton('吊销')).toBeDefined()
    await click('吊销')
    expect(request.mock.calls).toEqual([
      ['mcp.external.tokens.create', { name: 'CLI' }],
      ['mcp.external.tokens.revoke', { id: 'token-1' }]
    ])
    expect(findButton('吊销')).toBeUndefined()
    expect(host.textContent).not.toContain(token)
    expect(Array.from(host.querySelectorAll('input')).some(input => input.value.includes(token))).toBe(false)
  })
})
