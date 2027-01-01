import { describe, expect, it, vi } from 'vitest'

/* 账号页的表单契约：登录账号由人确认、解绑只传服务签发的凭据 id、提交体里没有旧密码。
 * 复用仓内既有手法（`scripts/acceptance/wave3/auth-ui.test.mjs`）：不引入 jsdom 或测试框架，
 * 用一个最小钩子壳直接调用组件函数，只读它返回的元素树；展示子件全部置为 `() => null`。 */
const shell = vi.hoisted(() => {
  let cursor = 0
  const values: unknown[] = []
  const effects: Array<() => void> = []
  const dependencies: unknown[][] = []
  return {
    begin(): void { cursor = 0 },
    reset(): void {
      cursor = 0
      values.length = 0
      effects.length = 0
      dependencies.length = 0
    },
    async flush(): Promise<void> {
      while (effects.length) effects.shift()!()
      await new Promise(resolve => setImmediate(resolve))
    },
    interpolate(text: string, values: unknown[]): string {
      return text.replace(/\{(\d+)\}/g, (match, index: string) => values[Number(index)] === undefined ? match : String(values[Number(index)]))
    },
    api: {
      useState(initial: unknown) {
        const index = cursor++
        if (!(index in values)) values[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
        return [values[index], (next: unknown): void => {
          values[index] = typeof next === 'function' ? (next as (current: unknown) => unknown)(values[index]) : next
        }]
      },
      useRef(initial: unknown) {
        const index = cursor++
        return values[index] ??= { current: initial }
      },
      useEffect(action: () => void, deps: unknown[]): void {
        const index = cursor++
        if (!dependencies[index] || deps.some((value, at) => value !== dependencies[index][at])) {
          dependencies[index] = deps
          effects.push(action)
        }
      },
      useId: () => 'device-group',
      useCallback: (callback: unknown) => callback
    }
  }
})

vi.mock('react', () => shell.api)
vi.mock('./auth-mail-copy', () => ({
  useAuthMailText: () => (text: string, ...values: unknown[]) => shell.interpolate(text, values),
  authMailError: () => '请求未完成，请稍后重试。'
}))
vi.mock('../../desktop/src/renderer/src/interface-language', () => ({
  uiAttribute: (text: string, ...values: unknown[]) => shell.interpolate(text, values),
  useUiText: () => (text: string, ...values: unknown[]) => shell.interpolate(text, values)
}))
vi.mock('../../desktop/src/renderer/src/loom-native/Controls', () => ({ FormMessage: () => null, SurfaceDialog: () => null }))
vi.mock('../../desktop/src/renderer/src/loom-native/SettingsPrimitives', () => ({
  SettingRow: () => null, SettingsLoading: () => null, SettingsSection: () => null
}))
vi.mock('../../desktop/src/renderer/src/loom-native/Avatar', () => ({ LoomMark: () => null }))

import { LoginDeviceList } from '../../desktop/src/renderer/src/loom-native/PairedDevicesSection'
import { AuthAccountSection, type AccountDevice, type AccountSnapshot, type AuthAccountPort } from './AuthAccountSection'

type Element = { type: unknown; props: Record<string, unknown> }

function walk(tree: unknown): Element[] {
  if (!tree || typeof tree !== 'object') return []
  const element = tree as Element
  if (!('type' in element) || !('props' in element)) return []
  const children = [element.props.children].flat(Infinity) as unknown[]
  return [element, ...children.flatMap(walk)]
}

const text = (element: Element): string =>
  ([element.props.children].flat(Infinity) as unknown[]).filter(child => typeof child === 'string').join(' ')

const allText = (tree: unknown): string => walk(tree).map(text).filter(Boolean).join(' ')

const button = (tree: unknown, label: string): Element => {
  const found = walk(tree).find(element => element.type === 'button' && text(element).includes(label))
  if (!found) throw new Error(`button ${label} not found`)
  return found
}

const passwordInputs = (tree: unknown): Element[] =>
  walk(tree).filter(element => element.type === 'input' && element.props.type === 'password')

const accountInput = (tree: unknown): Element => {
  const found = walk(tree).find(element => element.type === 'input' && element.props.type === undefined)
  if (!found) throw new Error('account input not found')
  return found
}

const snapshot = (credentials: AccountSnapshot['credentials'], account = ''): AccountSnapshot => ({
  user: { userId: 'u-1', account, displayName: '阿明', role: 'member', status: 'active' },
  credentials,
  devices: []
})

function render(port: AuthAccountPort, view?: 'security' | 'devices'): unknown {
  shell.begin()
  return AuthAccountSection(view ? { port, view } : { port })
}

const diagnostics = (tree: unknown): string =>
  walk(tree).filter(element => element.type === 'pre').map(text).join(' | ')

/** 正文：与 `diagnostics` 互补，不把 `<pre>` 里的原始诊断算进正文。 */
const bodyText = (tree: unknown): string => {
  const collect = (node: unknown): string[] => {
    if (typeof node === 'string') return [node]
    if (Array.isArray(node)) return node.flatMap(collect)
    if (!node || typeof node !== 'object') return []
    const element = node as Element
    if (element.type === 'pre') return []
    return collect(element.props.children)
  }
  return collect(tree).join(' ')
}

const type = (element: Element, value: string): void => {
  ;(element.props.onChange as (event: { target: { value: string } }) => void)({ target: { value } })
}

const click = (element: Element): void => {
  ;(element.props.onClick as (event?: unknown) => void)({})
}

const submit = async (tree: unknown): Promise<void> => {
  const form = walk(tree).find(element => element.type === 'form')
  await (form!.props.onSubmit as (event: { preventDefault(): void }) => Promise<void>)({ preventDefault: () => {} })
  await shell.flush()
}

describe('account views', () => {
  const devices = [
    { deviceId: 'b'.repeat(64), label: 'Phone', pairedAt: 1, lastUsedAt: 2, revokedAt: null },
    { deviceId: 'a'.repeat(64), label: 'Local', pairedAt: 1, lastUsedAt: 2, revokedAt: null, current: true }
  ]
  const port: AuthAccountPort = {
    load: async () => ({ ...snapshot([]), devices }), beginBind() {}, unbind: async () => {},
    setPassword: async () => {}, revokeDevice: async () => {}
  }
  const sections = (tree: unknown) => walk(tree).map(row => row.props.id).filter(Boolean)

  it('keeps the port-only view and separates security from the device list', async () => {
    shell.reset()
    render(port)
    await shell.flush()
    expect(sections(render(port))).toEqual(['settings-auth-account', 'settings-auth-devices'])
    const security = render(port, 'security')
    expect(sections(security)).toEqual(['settings-auth-account'])
    expect(walk(security).find(row => row.props.id === 'settings-auth-account')?.props.description).toContain('头像和显示名可在「个人资料」中修改')
    expect(button(security, '导出我的数据')).toBeDefined()
    const list = render(port, 'devices')
    expect(sections(list)).toEqual(['settings-auth-devices'])
    expect(walk(list).find(row => row.props.id === 'settings-auth-devices')?.props.title).toBeUndefined()
    expect(walk(render(port)).find(row => row.props.id === 'settings-auth-devices')?.props.title).toBe('登录设备')
    expect(walk(list).find(row => row.props.rows === devices)?.props.currentId).toBe(devices[1].deviceId)
    expect(allText(list)).not.toContain('设置密码')
  })

  it('describes the export scope without a table count and confirms before preparing files', async () => {
    shell.reset()
    const api = { ...port, prepareMyExport: vi.fn(async () => ({ url: 'blob:export', filename: 'data.gz', expiresAt: 10 })) }
    render(api, 'security')
    await shell.flush()
    const security = render(api, 'security')
    expect(walk(security).find(row => row.props.title === '导出我的数据')?.props.description).toBe('导出空间数据与文件清单，不含密码或登录凭据')
    click(button(security, '导出我的数据'))
    const confirm = render(api, 'security')
    expect(bodyText(confirm)).toContain('超过 4 MiB 的文件只列在清单中')
    expect(bodyText(confirm)).not.toContain('9 张数据表')
    click(button(confirm, '取消'))
    expect(api.prepareMyExport).not.toHaveBeenCalled()
  })

  it('confirms before signing out other devices and keeps only failures selected after refresh', async () => {
    shell.reset()
    const tablet = { ...devices[0], deviceId: 'c'.repeat(64), label: 'Tablet' }
    const writes: string[] = []
    const revoked = new Set<string>()
    const api: AuthAccountPort = {
      ...port,
      load: async () => ({ ...snapshot([]), devices: [...devices, tablet].map(row =>
        revoked.has(row.deviceId) ? { ...row, revokedAt: 3 } : row) }),
      revokeDevice: async id => {
        writes.push(id)
        if (id === tablet.deviceId && writes.length === 2) throw new Error('offline')
        revoked.add(id)
      }
    }
    const list = () => {
      const group = walk(render(api, 'devices')).find(element => element.type === LoginDeviceList)!
      return LoginDeviceList(group.props as Parameters<typeof LoginDeviceList<AccountDevice>>[0])
    }
    const dialog = () => walk(list()).find(element => element.props.open === true)!
    render(api, 'devices')
    await shell.flush()
    click(button(list(), '其他登录设备'))
    const opened = list()
    expect(button(opened, '撤销已选（0）').props.disabled).toBe(true)
    expect(walk(opened).find(row => row.props.className === 'ln-login-tools')?.props['data-selected']).toBe(false)
    expect(button(opened, '撤销登录').props['aria-label']).toBe('撤销 Local 的登录')
    click(button(opened, '退出其他全部设备'))
    expect(writes).toEqual([])
    click(button(dialog(), '撤销登录'))
    await shell.flush()
    const result = list()
    expect(writes).toEqual([devices[0].deviceId, tablet.deviceId])
    expect(allText(result)).toContain('已撤销 1 台设备的登录')
    expect(allText(result)).toContain('未能撤销：Tablet')
    expect(walk(result).filter(element => element.props.checked).map(element => element.props['aria-label'])).toEqual(['选择设备：Tablet'])
    expect(walk(result).find(row => row.props.className === 'ln-login-tools')?.props['data-selected']).toBe(true)
    expect(button(result, '撤销已选（1）').props.disabled).toBe(false)
    click(button(result, '撤销已选（1）'))
    click(button(dialog(), '撤销登录'))
    await shell.flush()
    expect(writes).toEqual([devices[0].deviceId, tablet.deviceId, tablet.deviceId])
    expect(walk(list()).filter(element => element.props.checked)).toEqual([])
  })

  it('does not mistake an unavailable device list for an empty one', async () => {
    shell.reset()
    const legacy = { ...port, load: async () => ({ user: snapshot([]).user, credentials: [] }) }
    render(legacy, 'devices')
    await shell.flush()
    expect(walk(render(legacy, 'devices')).some(row => row.props.title === '暂时无法查看登录设备')).toBe(true)
    expect(sections(render(legacy))).toEqual(['settings-auth-account'])
  })
})

describe('账号页表单：登录账号、凭据 id 与提交体', () => {
  it('以已有密码凭据的登录名预填，提交 {identifier, password} 且不送旧密码', async () => {
    shell.reset()
    const saved: unknown[] = []
    const port: AuthAccountPort = {
      load: async () => snapshot([{ kind: 'password', id: 'cred-p', bound: true, identifier: 'old@example.com' }]),
      beginBind: () => {},
      unbind: async () => {},
      setPassword: async input => { saved.push(input) }
    }
    render(port)
    await shell.flush()
    let tree = render(port)
    click(button(tree, '修改密码'))
    tree = render(port)

    // 预填只认密码凭据自己的登录名，不猜别的字段。
    expect(accountInput(tree).props.value).toBe('old@example.com')
    // 旧密码不在服务端契约里，表单也就不问。
    expect(walk(tree).filter(element => element.type === 'label' && text(element).includes('当前密码'))).toEqual([])

    type(accountInput(tree), '  new@example.com  ')
    tree = render(port)
    const inputs = passwordInputs(tree)
    expect(inputs).toHaveLength(2)
    type(inputs[0], 'correct horse battery')
    type(inputs[1], 'correct horse battery')
    tree = render(port)
    await submit(tree)

    // 精确对象断言：服务端 deny_unknown_fields，多一个字段就是 400。
    expect(saved).toEqual([{ identifier: 'new@example.com', password: 'correct horse battery' }])
  })

  it('没有密码凭据时不替人猜登录名：留空并要求填写，服务自报的账号才作为预填', async () => {
    shell.reset()
    const saved: unknown[] = []
    const port: AuthAccountPort = {
      load: async () => snapshot([{ kind: 'github', id: 'cred-g', bound: true }], ''),
      beginBind: () => {},
      unbind: async () => {},
      setPassword: async input => { saved.push(input) }
    }
    render(port)
    await shell.flush()
    let tree = render(port)
    click(button(tree, '设置密码'))
    tree = render(port)
    expect(accountInput(tree).props.value).toBe('')

    const inputs = passwordInputs(tree)
    type(inputs[0], 'correct horse battery')
    type(inputs[1], 'correct horse battery')
    tree = render(port)
    await submit(tree)
    expect(saved).toEqual([])
    expect(allText(render(port))).toContain('请输入登录账号')

    // 服务自己声明的非空账号是唯一第二种预填来源（新实例，重新开始钩子状态）。
    shell.reset()
    const named: AuthAccountPort = { ...port, load: async () => snapshot([], 'hosted-name') }
    render(named)
    await shell.flush()
    tree = render(named)
    click(button(tree, '设置密码'))
    expect(accountInput(render(named)).props.value).toBe('hosted-name')
  })

  it('解绑传服务签发的凭据 id，不按 provider 名拼路径', async () => {
    shell.reset()
    const unbound: string[] = []
    const port: AuthAccountPort = {
      load: async () => snapshot([{ kind: 'password', id: 'cred-p', bound: true, identifier: 'old@example.com' }, { kind: 'github', id: 'cred-g', bound: true }]),
      beginBind: () => {},
      unbind: async credentialId => { unbound.push(credentialId) },
      setPassword: async () => {}
    }
    render(port)
    await shell.flush()
    let tree = render(port)
    click(button(tree, '解绑'))
    tree = render(port)
    click(button(tree, '确认'))
    await shell.flush()
    expect(unbound).toEqual(['cred-g'])
  })

  it('保存密码被拒时正文给人话原因，原始 code 与状态只进诊断详情', async () => {
    shell.reset()
    const port: AuthAccountPort = {
      load: async () => snapshot([{ kind: 'password', id: 'cred-p', bound: true, identifier: 'old@example.com' }]),
      beginBind: () => {},
      unbind: async () => {},
      setPassword: async () => { throw Object.assign(new Error('这个登录账号已被其他账号使用，请换一个。'), { code: 'identity_credential_already_bound', status: 409 }) }
    }
    render(port)
    await shell.flush()
    let tree = render(port)
    click(button(tree, '修改密码'))
    tree = render(port)
    const inputs = passwordInputs(tree)
    type(inputs[0], 'correct horse battery')
    type(inputs[1], 'correct horse battery')
    tree = render(port)
    await submit(tree)
    tree = render(port)
    expect(bodyText(tree)).toContain('这个登录账号已被其他账号使用，请换一个。')
    expect(bodyText(tree)).not.toContain('identity_credential_already_bound')
    expect(diagnostics(tree)).toContain('identity_credential_already_bound · HTTP 409')
  })

  it('服务没交回凭据 id 时不画一个点了必然失败的解绑入口', async () => {
    shell.reset()
    const port: AuthAccountPort = {
      load: async () => snapshot([{ kind: 'github', bound: true }]),
      beginBind: () => {},
      unbind: async () => {},
      setPassword: async () => {}
    }
    render(port)
    await shell.flush()
    const tree = render(port)
    expect(walk(tree).find(element => element.type === 'button' && text(element) === '解绑')?.props.disabled).toBe(true)
    const row = walk(tree).find(element => element.props.title === '绑定 GitHub')
    expect(String(row?.props.description)).toContain('暂不支持解绑')
  })
})
