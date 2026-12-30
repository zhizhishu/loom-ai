import { describe, expect, it, vi } from 'vitest'

/* 发信表单凭据回归：最小钩子壳直接驱动 MailSettings，不引入 jsdom 或新框架。
 * 只使用合成字段值，不输出、不落盘任何真实凭据。 */
const shell = vi.hoisted(() => {
  let cursor = 0
  const values: unknown[] = []
  const effects: Array<() => void> = []
  const dependencies: unknown[][] = []
  const cleanups: Array<(() => void) | undefined> = []
  function changed(index: number, deps: unknown[]) {
    const previous = dependencies[index]
    dependencies[index] = deps
    return !previous || deps.length !== previous.length || deps.some((value, at) => value !== previous[at])
  }
  function effect(action: () => void | (() => void), deps: unknown[]) {
    const index = cursor++
    if (changed(index, deps)) effects.push(() => {
      cleanups[index]?.()
      const cleanup = action()
      cleanups[index] = typeof cleanup === 'function' ? cleanup : undefined
    })
  }
  return {
    reset(): void {
      cleanups.splice(0).forEach(cleanup => cleanup?.())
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
      useEffect: effect,
      useLayoutEffect: effect
    }
  }
})

vi.mock('react', () => shell.api)
vi.mock('./auth-mail-copy', () => ({
  useAuthMailText: () => (text: string) => text,
  authMailError: () => '请求未完成，请稍后重试。'
}))
vi.mock('../../desktop/src/renderer/src/loom-native/Controls', () => ({ FormMessage: () => null }))
vi.mock('../../desktop/src/renderer/src/loom-native/SettingsPrimitives', () => ({ SettingsLoading: () => null }))

import { MailSettings, type AdminMailConfig } from './MailSettings'
import type { AdminConsolePort } from './AdminConsole'

type Element = { type: unknown; props: Record<string, unknown> }

function walk(tree: unknown): Element[] {
  if (!tree || typeof tree !== 'object') return []
  const element = tree as Element
  if (!('type' in element) || !('props' in element)) return []
  const children = [element.props.children].flat(Infinity) as unknown[]
  return [element, ...children.flatMap(walk)]
}

const bodyText = (node: unknown): string => typeof node === 'string' ? node
  : Array.isArray(node) ? node.map(bodyText).filter(Boolean).join(' ')
    : node && typeof node === 'object' ? bodyText((node as Element).props.children) : ''

const child = (element: Element) => (element.type as (props: unknown) => unknown)(element.props)

const button = (tree: unknown, label: string): Element => {
  const found = walk(tree).find(item => item.type === 'button' && bodyText(item).includes(label))
  if (!found) throw new Error(`button ${label} not found`)
  return found
}

const click = (element: Element): void => { (element.props.onClick as () => void)() }

/** 只取 label 里 span 的正文，避免 select 的选项文本混进字段名匹配。 */
const fieldProps = (tree: unknown, label: string): Record<string, unknown> => {
  const row = walk(tree).find(item => item.type === 'label'
    && bodyText(walk(item).find(node => node.type === 'span') ?? item) === label)
  if (!row) throw new Error(`field ${label} not found`)
  const control = walk(row).find(item => item.type === 'input' || item.type === 'select')
  if (!control) throw new Error(`control ${label} not found`)
  return control.props
}

const changeField = (tree: unknown, label: string, value: string): void => {
  ;(fieldProps(tree, label).onChange as (event: { target: { value: string } }) => void)({ target: { value } })
}

const submit = (tree: unknown): void => {
  const form = walk(tree).find(item => item.type === 'form')
  if (!form) throw new Error('form not found')
  ;(form.props.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
}

async function loadForm(port: AdminConsolePort) {
  shell.reset()
  MailSettings({ port })
  await shell.flush()
  shell.begin()
  const form = MailSettings({ port }) as unknown as Element
  shell.reset()
  return () => { shell.begin(); return child(form) }
}

const owner: AdminConsolePort['viewer'] = { userId: 'owner', role: 'owner' }

const smtpTarget = { host: 'smtp.example.test', port: 587, security: 'starttls' as const, user: 'user' }
const httpTarget = { url: 'https://api.example.test/send' }
const retainSmtp = { ...smtpTarget, password: { action: 'retain' } }
const clearSmtp = { ...smtpTarget, password: { action: 'clear' } }
const retainHttp = { ...httpTarget, key: { action: 'retain' } }
const clearHttp = { ...httpTarget, key: { action: 'clear' } }

const autoConfig = (overrides: Partial<AdminMailConfig> = {}): AdminMailConfig => ({
  source: 'stored', transport: 'auto', from: 'sender@example.test',
  smtp: { ...smtpTarget, passwordSet: true }, http: { ...httpTarget, keySet: true },
  originReady: true, mailEnabled: true, ...overrides
})

describe('发信表单凭据不随目标复用', () => {
  it('改目标会清掉对应未保存凭据，保存时清除旧目标凭据且不误伤另一目标', async () => {
    const cases = [
      { label: 'SMTP 服务器', value: 'smtp2.example.test', typed: '密码或授权码', other: 'API 密钥',
        smtp: { ...clearSmtp, host: 'smtp2.example.test' }, http: retainHttp },
      { label: '端口', value: '2525', typed: '密码或授权码', other: 'API 密钥',
        smtp: { ...clearSmtp, port: 2525 }, http: retainHttp },
      { label: '用户名', value: 'other-user', typed: '密码或授权码', other: 'API 密钥',
        smtp: { ...clearSmtp, user: 'other-user' }, http: retainHttp },
      { label: '加密方式', value: 'ssl', typed: '密码或授权码', other: 'API 密钥',
        smtp: { ...clearSmtp, port: 465, security: 'ssl' }, http: retainHttp },
      { label: 'API 地址', value: 'https://api2.example.test/send', typed: 'API 密钥', other: '密码或授权码',
        smtp: retainSmtp, http: { ...clearHttp, url: 'https://api2.example.test/send' } },
    ]
    for (const item of cases) {
      const save = vi.fn(async () => autoConfig())
      const draw = await loadForm({ viewer: owner, adminMailConfig: async () => autoConfig(), saveAdminMailConfig: save })
      changeField(draw(), item.typed, 'synthetic-secret')
      changeField(draw(), item.label, item.value)
      expect(fieldProps(draw(), item.typed).value).toBe('')
      expect(fieldProps(draw(), item.typed).placeholder).toBe('')
      expect(fieldProps(draw(), item.other).placeholder).toBe('留空则不更改')
      submit(draw())
      await shell.flush()
      expect(save).toHaveBeenCalledWith({
        transport: 'auto', from: 'sender@example.test', smtp: item.smtp, http: item.http
      })
    }
  })

  it('切换传输方式会清掉未保存凭据，保存时不保留旧凭据', async () => {
    const cases = [
      { mode: 'SMTP 邮箱', typed: '密码或授权码',
        payload: { transport: 'smtp', from: 'sender@example.test', smtp: clearSmtp } },
      { mode: 'HTTP API', typed: 'API 密钥',
        payload: { transport: 'http', from: 'sender@example.test', http: clearHttp } },
    ]
    for (const item of cases) {
      const save = vi.fn(async () => autoConfig())
      const draw = await loadForm({ viewer: owner, adminMailConfig: async () => autoConfig(), saveAdminMailConfig: save })
      changeField(draw(), item.typed, 'synthetic-secret')
      click(button(draw(), item.mode))
      expect(fieldProps(draw(), item.typed).value).toBe('')
      expect(fieldProps(draw(), item.typed).placeholder).toBe('')
      submit(draw())
      await shell.flush()
      expect(save).toHaveBeenCalledWith(item.payload)
    }
  })

  it('只改发件人不会清掉已填或已保存凭据', async () => {
    const cases = [
      { typed: '密码或授权码', value: 'synthetic-pass',
        smtp: { ...smtpTarget, password: { action: 'replace', value: 'synthetic-pass' } }, http: retainHttp },
      { typed: 'API 密钥', value: 'synthetic-key',
        smtp: retainSmtp, http: { ...httpTarget, key: { action: 'replace', value: 'synthetic-key' } } },
      { typed: '', value: '', smtp: retainSmtp, http: retainHttp },
    ]
    for (const item of cases) {
      const save = vi.fn(async () => autoConfig({ from: 'other@example.test' }))
      const draw = await loadForm({ viewer: owner, adminMailConfig: async () => autoConfig(), saveAdminMailConfig: save })
      if (item.typed) {
        changeField(draw(), item.typed, item.value)
        changeField(draw(), '发件人', 'other@example.test')
        expect(fieldProps(draw(), item.typed).value).toBe(item.value)
      } else {
        changeField(draw(), '发件人', 'other@example.test')
        expect(fieldProps(draw(), '密码或授权码').placeholder).toBe('留空则不更改')
        expect(fieldProps(draw(), 'API 密钥').placeholder).toBe('留空则不更改')
      }
      submit(draw())
      await shell.flush()
      expect(save).toHaveBeenCalledWith({
        transport: 'auto', from: 'other@example.test', smtp: item.smtp, http: item.http
      })
    }
  })
})
