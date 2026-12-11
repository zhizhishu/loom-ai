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
import { SettingsSection } from '../../desktop/src/renderer/src/loom-native/SettingsPrimitives'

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

describe('用户与权限的页面顺序', () => {
  it('先名册与选中成员，再邀请，最后才是总闸、测试邮件与审计', async () => {
    shell.reset()
    const port: AdminConsolePort = {
      viewer: owner,
      users: async () => [member],
      testMail: async () => undefined,
      listAudit: async () => []
    }
    render(port)
    await shell.flush()
    const tree = render(port)
    // 两种分区写法（普通 section + SettingsSection）按 DOM 出现顺序取标题。
    const order = walk(tree).flatMap(element => {
      if (element.type === SettingsSection) return [String(element.props.title ?? '')]
      return element.type === 'section' && typeof element.props['aria-label'] === 'string' ? [element.props['aria-label']] : []
    })
    expect(order).toEqual(['用户', '邀请', '成员登录', '发一封测试邮件', '审计日志'])
    expect(order).not.toContain('实例管理台')
  })
})
