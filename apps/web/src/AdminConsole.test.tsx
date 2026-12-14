import { describe, expect, it, vi } from 'vitest'

/* 管理台的错误展示：正文只给已知原因 + 下一步，原始 code 与 HTTP 状态进“诊断详情”。
 * 与 AuthAccountSection.test.tsx 同一手法：最小钩子壳 + 展示子件置空，不引入 jsdom 或新框架。 */
const shell = vi.hoisted(() => {
  let cursor = 0
  const values: unknown[] = []
  const effects: Array<() => void> = []
  const dependencies: unknown[][] = []
  return {
    reset(): void {
      cursor = 0
      values.length = 0
      effects.length = 0
      dependencies.length = 0
    },
    begin(): void { cursor = 0 },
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
  useUiText: () => (text: string, ...values: unknown[]) => shell.interpolate(text, values)
}))
vi.mock('../../desktop/src/renderer/src/loom-native/Controls', () => ({ FormMessage: () => null }))
vi.mock('../../desktop/src/renderer/src/loom-native/SettingsPrimitives', () => ({
  SettingRow: () => null, SettingsLoading: () => null, SettingsSection: () => null
}))
vi.mock('../../desktop/src/renderer/src/loom-native/PairedDevicesSection', () => ({ formatDeviceTime: (value: number) => String(value) }))

import { AdminConsole, type AdminConsolePort } from './AdminConsole'
import { MailSettings, type AdminMailConfig } from './MailSettings'

type Element = { type: unknown; props: Record<string, unknown> }

function walk(tree: unknown): Element[] {
  if (!tree || typeof tree !== 'object') return []
  const element = tree as Element
  if (!('type' in element) || !('props' in element)) return []
  const children = [element.props.children].flat(Infinity) as unknown[]
  return [element, ...children.flatMap(walk)]
}

const directText = (element: Element): string =>
  ([element.props.children].flat(Infinity) as unknown[]).filter(child => typeof child === 'string').join(' ')

const click = (element: Element): void => {
  ;(element.props.onClick as (event?: unknown) => void)({})
}

const button = (tree: unknown, label: string): Element => {
  const found = walk(tree).find(element => element.type === 'button' && directText(element).includes(label))
  if (!found) throw new Error(`button ${label} not found`)
  return found
}

const diagnostics = (tree: unknown): string =>
  walk(tree).filter(element => element.type === 'pre').map(directText).join(' | ')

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

function render(port: AdminConsolePort): unknown {
  shell.begin()
  return AdminConsole({ port })
}

const owner: AdminConsolePort['viewer'] = { userId: 'owner', role: 'owner' }
const member = { userId: 'u-1', account: 'm@example.com', displayName: '阿明', role: 'member' as const, status: 'active' as const, createdAt: 1 }

const failed = (message: string, code: string, status: number): Error =>
  Object.assign(new Error(message), { code, status })

describe('管理台错误展示：原因 + 下一步进正文，原始 code 进诊断详情', () => {
  it('查看成员内容被拒时给出人话原因，并把原始 code 留在诊断详情', async () => {
    shell.reset()
    const port: AdminConsolePort = {
      viewer: owner,
      users: async () => [member],
      inspect: async () => { throw failed('输入无效，请检查后重试。', 'identity_invalid_input', 400) }
    }
    render(port)
    await shell.flush()
    let tree = render(port)
    click(button(tree, '查看成员内容'))
    await shell.flush()
    tree = render(port)
    expect(bodyText(tree)).toContain('输入无效，请检查后重试。')
    // 正文里不出现原始 code；原始 code 与状态只在诊断详情里。
    expect(bodyText(tree)).not.toContain('identity_invalid_input')
    expect(diagnostics(tree)).toContain('identity_invalid_input · HTTP 400')
  })

  it('读取用户失败时同样是原因 + 下一步，并保留重试入口与诊断详情', async () => {
    shell.reset()
    const port: AdminConsolePort = {
      viewer: owner,
      users: async () => { throw failed('服务连接已中断，请恢复连接后重试。', 'account_unavailable', 0) }
    }
    render(port)
    await shell.flush()
    const tree = render(port)
    const row = walk(tree).find(element => element.props.title === '管理数据读取失败')
    expect(row).toBeDefined()
    const description = row!.props.description
    expect(bodyText(description)).toContain('服务连接已中断，请恢复连接后重试。')
    expect(bodyText(description)).not.toContain('account_unavailable')
    expect(diagnostics(description)).toContain('account_unavailable')
    expect(walk(tree).some(element => element.type === 'button' && directText(element).includes('重新读取'))).toBe(true)
  })
})

describe('多用户管理', () => {
  it('先读登录开关与成员，按页读取邀请与审计，某页失败不挡其他页', async () => {
    shell.reset()
    const port: AdminConsolePort = {
      viewer: owner, settings: async () => ({ allowMemberLogin: false }), users: async () => [member],
      invites: vi.fn(async () => { throw new Error('offline') }), listAudit: vi.fn(async () => []),
    }
    render(port)
    await shell.flush()
    let tree = render(port)
    expect(bodyText(tree)).toContain('允许成员登录')
    expect(walk(tree).filter(item => item.props.role === 'tab').map(directText)).toEqual(['成员', '邀请链接', '发信邮箱', '审计日志'])
    expect(port.invites).not.toHaveBeenCalled()
    expect(port.listAudit).not.toHaveBeenCalled()
    click(walk(tree).find(item => item.props.role === 'switch')!)
    expect(bodyText(render(port))).toContain('开启后')
    click(button(tree, '邀请链接'))
    render(port)
    await shell.flush()
    tree = render(port)
    expect(port.invites).toHaveBeenCalled()
    expect(walk(tree).some(item => item.props.title === '管理数据读取失败')).toBe(true)
    click(button(tree, '审计日志'))
    render(port)
    await shell.flush()
    expect(port.listAudit).toHaveBeenCalled()
    expect(walk(render(port)).some(item => item.props.title === '管理数据读取失败')).toBe(false)
  })

  it('只允许撤销待使用的链接；生成链接不带设置页参数，切页清除', async () => {
    shell.reset()
    const invite = { inviteId: 'pending', note: 'design', createdAt: 1, expiresAt: null, usedAt: null, revokedAt: null }
    const port: AdminConsolePort = {
      viewer: owner, revokeInvite: vi.fn(async () => undefined),
      invites: async () => [invite, { ...invite, inviteId: 'a', revokedAt: 1 },
        { ...invite, inviteId: 'b', usedAt: 3 }, { ...invite, inviteId: 'c', expiresAt: 4 }],
      createInvite: vi.fn(async () => ({ invite, inviteToken: 'test+/=' }))
    }
    vi.stubGlobal('location', new URL('https://loom.example/?section=users'))
    try {
      click(button(render(port), '邀请链接'))
      render(port)
      await shell.flush()
      const tree = render(port)
      for (const status of ['已撤销', '已使用', '已过期', '待使用']) expect(bodyText(tree)).toContain(status)
      expect(walk(tree).filter(item => item.type === 'button' && directText(item) === '撤销邀请')).toHaveLength(1)
      const fields = walk(tree).filter(item => item.type === 'input')
      expect(fields[1]!.props.value).toBe('72')
      const change = (index: number, value: string) => {
        const handler = fields[index]!.props.onChange as (event: { target: { value: string } }) => void
        handler({ target: { value } })
      }
      change(0, 'design'); change(2, 'designer')
      const submit = walk(render(port)).find(item => item.type === 'form')!.props.onSubmit as (event: { preventDefault(): void }) => void
      submit({ preventDefault() {} })
      await shell.flush()
      expect(port.createInvite).toHaveBeenCalledWith({ note: 'design', expiresInHours: 72, allowedGithubLogin: 'designer' })
      const issued = render(port)
      expect(walk(issued).find(item => item.type === 'a')?.props.href).toBe('https://loom.example/#invite=test%2B%2F%3D')
      click(button(issued, '审计日志'))
      click(button(render(port), '邀请链接'))
      expect(bodyText(render(port))).not.toContain('#invite=')
    } finally { vi.unstubAllGlobals() }
  })

  it('只有已保存并启用的发信配置能发测试邮件，编辑后隐藏发送入口', async () => {
    const config: AdminMailConfig = { source: 'stored', from: 'me@example.test', transport: 'smtp',
      smtp: { host: 'smtp.example.test', port: 587, user: 'me', security: 'starttls', passwordSet: true },
      mailEnabled: true, originReady: true }
    const port: AdminConsolePort = { viewer: owner, testMail: vi.fn(), adminMailConfig: async () => config, saveAdminMailConfig: vi.fn() }
    shell.reset()
    MailSettings({ port })
    await shell.flush()
    shell.begin()
    const form = MailSettings({ port }) as unknown as Element
    shell.reset()
    const draw = () => { shell.begin(); return (form.type as (props: unknown) => unknown)(form.props) }
    const tree = draw()
    expect(bodyText(tree)).toContain('发一封测试邮件')
    const change = walk(tree).find(item => item.type === 'input')!.props.onChange as (event: { target: { value: string } }) => void
    change({ target: { value: 'other@example.test' } })
    expect(bodyText(draw())).toContain('先保存发信配置后再测试')
    expect(bodyText(draw())).not.toContain('发一封测试邮件')
  })
})
