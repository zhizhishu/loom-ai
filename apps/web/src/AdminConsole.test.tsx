import { describe, expect, it, vi } from 'vitest'

/* 管理台的错误展示：正文只给已知原因 + 下一步，原始 code 与 HTTP 状态进“诊断详情”。
 * 与 AuthAccountSection.test.tsx 同一手法：最小钩子壳 + 展示子件置空，不引入 jsdom 或新框架。 */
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
      useEffect: effect,
      useLayoutEffect: effect,
      useCallback(callback: unknown, deps: unknown[]) {
        const index = cursor++
        if (changed(index, deps)) values[index] = callback
        return values[index]
      },
      useMemo: (factory: () => unknown) => factory(),
      Component: class {}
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
vi.mock('../../desktop/src/renderer/src/loom-native/Controls', () => ({ FormMessage: () => null, ConfirmDialog: () => null }))
vi.mock('../../desktop/src/renderer/src/loom-native/SettingsSidebar', () => ({
  SETTINGS_NAV_PANEL_ID: 'ln-settings-sections', SettingsSidebar: () => null,
  usePhoneSettingsNav: () => false, useSettingsScrollHint: () => undefined
}))
vi.mock('../../desktop/src/renderer/src/loom-native/SettingsPersonal', () => ({}))
vi.mock('../../desktop/src/renderer/src/loom-native/SettingsMachine', () => ({}))
vi.mock('../../desktop/src/renderer/src/loom-native/Avatar', () => ({ Avatar: () => null }))
vi.mock('../../desktop/src/renderer/src/loom-native/SettingsPrimitives', () => ({
  SettingRow: () => null, SettingsLoading: () => null, SettingsSection: () => null
}))
vi.mock('../../desktop/src/renderer/src/loom-native/PairedDevicesSection', () => ({ formatDeviceTime: (value: number) => String(value) }))

import { AdminConsole, type AdminConsolePort } from './AdminConsole'
import { MailSettings, type AdminMailConfig, type MailDraftState } from './MailSettings'
import { SettingsPage, type SettingsLeaveGuard, type SettingsPageProps } from '../../desktop/src/renderer/src/loom-native/SettingsPage'
import { ConfirmDialog, type ConfirmDialogProps } from '../../desktop/src/renderer/src/loom-native/Controls'
import { SettingsSidebar } from '../../desktop/src/renderer/src/loom-native/SettingsSidebar'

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
  return AdminConsole({ port, onMailDraftChange() {}, onSwitch: leave => leave() })
}

const owner: AdminConsolePort['viewer'] = { userId: 'owner', role: 'owner' }
const member = { userId: 'u-1', account: 'm@example.com', displayName: '阿明', role: 'member' as const, status: 'active' as const, createdAt: 1 }

const config: AdminMailConfig = { source: 'stored', from: 'me@example.test', transport: 'smtp',
  smtp: { host: 'smtp.example.test', port: 587, user: 'me', security: 'starttls', passwordSet: true },
  mailEnabled: true, originReady: true }
const child = (element: Element) => (element.type as (props: unknown) => unknown)(element.props)
const field = (tree: unknown, label: string) => {
  const row = walk(tree).find(item => item.type === 'label' && bodyText(item) === label)
  return walk(row).find(item => item.type === 'input')!.props
}
const changeField = (tree: unknown, label: string, value: string) => {
  const change = field(tree, label).onChange as (event: { target: { value: string } }) => void
  change({ target: { value } })
}
const submit = (tree: unknown, index = 0) => {
  const send = walk(tree).filter(item => item.type === 'form')[index]!.props.onSubmit as (event: { preventDefault(): void }) => void
  send({ preventDefault() {} })
}

async function loadForm(port: AdminConsolePort, onDraftChange?: (state: MailDraftState) => void) {
  shell.reset()
  MailSettings({ port, onDraftChange })
  await shell.flush()
  shell.begin()
  const form = MailSettings({ port, onDraftChange }) as unknown as Element
  shell.reset()
  return () => { shell.begin(); return child(form) }
}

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
    tree = render(port)
    expect(walk(tree).some(item => item.props.title === '管理数据读取失败')).toBe(false)
    const audit = walk(tree).find(item => item.props.id === 'settings-admin-global-audit')
    expect(audit).toBeDefined()
    expect(audit?.props.title).toBeUndefined()
    expect(walk(tree).filter(item => directText(item) === '审计日志')).toHaveLength(1)
    expect(walk(tree).some(item => item.props.title === '暂无审计记录')).toBe(true)
  })

  it('撤销会话失败只回查一次，核对期间保持互斥，回读的登录策略不代表会话已退出', async () => {
    shell.reset()
    let finish!: (value: { allowMemberLogin: boolean }) => void
    const pending = new Promise<{ allowMemberLogin: boolean }>(resolve => { finish = resolve })
    const settings = vi.fn(() => pending).mockResolvedValueOnce({ allowMemberLogin: true })
    const saveSettings = vi.fn(async () => { throw failed('操作未完成', 'session_revocation_failed', 503) })
    const port: AdminConsolePort = { viewer: owner, settings, saveSettings }
    render(port); await shell.flush()
    click(walk(render(port)).find(item => item.props.role === 'switch')!)
    const dialog = render(port)
    expect(bodyText(dialog)).not.toContain('所有成员会立即退出')
    const confirm = button(dialog, '确认')
    click(confirm); await shell.flush()
    expect(settings).toHaveBeenCalledTimes(2)
    expect(button(render(port), '邀请链接').props.disabled).toBe(true)
    click(confirm)
    finish({ allowMemberLogin: false }); await shell.flush()
    const tree = render(port)
    expect(walk(tree).find(item => item.props.role === 'switch')?.props).toMatchObject({ 'aria-checked': false, disabled: false })
    expect(bodyText(tree)).toContain('成员会话撤销未完成')
    expect(bodyText(tree)).not.toContain('session_revocation_failed')
    expect(diagnostics(tree)).toContain('session_revocation_failed · HTTP 503')
    expect(saveSettings).toHaveBeenCalledWith({ allowMemberLogin: false })
    expect(saveSettings).toHaveBeenCalledTimes(1)
    expect(settings).toHaveBeenCalledTimes(2)
  })

  it.each([['audit_unavailable', '审计记录未完成'], ['account_unavailable', '保存结果尚未确认']])(
    '%s 后回查失败不再提供旧开关，手动重新读取也不重发保存', async (code, message) => {
      shell.reset()
      const settings = vi.fn(async () => ({ allowMemberLogin: false }))
        .mockResolvedValueOnce({ allowMemberLogin: true }).mockRejectedValueOnce(new Error('offline'))
      const saveSettings = vi.fn(async () => { throw failed('操作未完成', code, 503) })
      const port: AdminConsolePort = { viewer: owner, settings, saveSettings }
      render(port); await shell.flush()
      click(walk(render(port)).find(item => item.props.role === 'switch')!)
      click(button(render(port), '确认')); await shell.flush()
      const tree = render(port)
      expect(bodyText(tree)).toContain(message)
      expect(bodyText(tree)).toContain('当前登录策略尚未确认')
      expect(walk(tree).some(item => item.props.role === 'switch')).toBe(false)
      expect(settings).toHaveBeenCalledTimes(2)
      click(button(tree, '重新读取')); await shell.flush()
      const reloaded = render(port)
      expect(bodyText(reloaded)).toContain('仅管理员可以登录')
      expect(bodyText(reloaded)).toContain(message)
      expect(settings).toHaveBeenCalledTimes(3)
      expect(saveSettings).toHaveBeenCalledTimes(1)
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
    const port: AdminConsolePort = { viewer: owner, testMail: vi.fn(), adminMailConfig: async () => config, saveAdminMailConfig: vi.fn() }
    const draw = await loadForm(port)
    const tree = draw()
    expect(bodyText(tree)).toContain('发一封测试邮件')
    const change = walk(tree).find(item => item.type === 'input')!.props.onChange as (event: { target: { value: string } }) => void
    change({ target: { value: 'other@example.test' } })
    expect(bodyText(draw())).toContain('先保存发信配置后再测试')
    expect(bodyText(draw())).not.toContain('发一封测试邮件')
  })

  it('同一份草稿拦住管理子标签、外部分区和宿主离开；取消保留，确认才切换', async () => {
    shell.reset()
    const port: AdminConsolePort = { viewer: owner, adminMailConfig: async () => config, saveAdminMailConfig: vi.fn(), listAudit: vi.fn(async () => []) }
    const host: { guard?: SettingsLeaveGuard | null } = {}
    const props: SettingsPageProps = {
      section: 'users', onSection: vi.fn(), environment: { admin: port } as unknown as SettingsPageProps['environment'],
      agents: [], theme: 'day', onTheme() {}, onManageAssistants() {}, onStartWorkspace() {}, onChanged() {},
      onLeaveGuard: guard => { host.guard = guard }
    }
    // 顺序展开真实的页面、管理台和表单，展示组件只读事件，不替换导航逻辑。
    const draw = async () => {
      shell.begin()
      const page = walk(SettingsPage(props))
      const dialog = page.find(item => item.type === ConfirmDialog)!.props as unknown as ConfirmDialogProps
      const select = page.find(item => item.type === SettingsSidebar)!.props.onSelect as (id: string) => void
      const admin = child(page.find(item => item.type === AdminConsole)!)
      const mail = walk(admin).find(item => item.type === MailSettings)
      const form = mail && child(child(mail) as Element)
      await shell.flush()
      return { admin, form, dialog, select }
    }
    click(button((await draw()).admin, '发信邮箱'))
    await draw()
    changeField((await draw()).form, '发件人', 'draft@example.test')
    await draw()
    click(button((await draw()).admin, '发信邮箱'))
    expect((await draw()).dialog.open).toBe(false)
    click(button((await draw()).admin, '审计日志'))
    let view = await draw()
    expect(view.dialog).toMatchObject({ open: true, title: '放弃未保存的发信设置？' })
    expect(port.listAudit).not.toHaveBeenCalled()
    view.dialog.onCancel()
    view = await draw()
    expect(field(view.form, '发件人').value).toBe('draft@example.test')
    view.select('account')
    view = await draw()
    expect(view.dialog.open).toBe(true)
    expect(props.onSection).not.toHaveBeenCalled()
    view.dialog.onCancel()
    const leave = vi.fn(), keep = vi.fn()
    host.guard!(leave, keep)
    ;(await draw()).dialog.onCancel()
    expect(keep).toHaveBeenCalledTimes(1)
    expect(leave).not.toHaveBeenCalled()
    click(button((await draw()).admin, '审计日志'))
    ;(await draw()).dialog.onConfirm()
    expect((await draw()).form).toBeUndefined()
    expect(port.listAudit).toHaveBeenCalledTimes(1)
    expect(port.saveAdminMailConfig).not.toHaveBeenCalled()
  })

  it('保存和测试各自同步去重，失败保留编辑，只有 Host 回执能清掉草稿', async () => {
    const save = vi.fn(async () => ({ ...config, from: 'accepted@example.test' })).mockRejectedValueOnce(new Error('offline'))
    const testMail = vi.fn(async () => undefined)
    const report = vi.fn()
    const draw = await loadForm({ viewer: owner, adminMailConfig: async () => config, saveAdminMailConfig: save, testMail }, report)
    changeField(draw(), '发件人', 'draft@example.test')
    changeField(draw(), '密码或授权码', 'edited')
    const edited = draw()
    submit(edited); submit(edited)
    expect(save).toHaveBeenCalledTimes(1)
    expect(bodyText(draw())).toContain('正在保存…')
    await shell.flush()
    expect(report).toHaveBeenLastCalledWith({ dirty: true, busy: true })
    const failed = draw()
    await shell.flush()
    expect(report).toHaveBeenLastCalledWith({ dirty: true, busy: false })
    expect(field(failed, '发件人').value).toBe('draft@example.test')
    expect(field(failed, '密码或授权码').value).toBe('edited')
    expect(bodyText(failed)).not.toContain('已保存')
    submit(failed)
    await shell.flush()
    const saved = draw()
    await shell.flush()
    expect(field(saved, '发件人').value).toBe('accepted@example.test')
    expect(field(saved, '密码或授权码').value).toBe('')
    expect(report).toHaveBeenLastCalledWith({ dirty: false, busy: false })
    changeField(saved, '收件邮箱', 'recipient@example.test')
    const ready = draw()
    submit(ready, 1); submit(ready, 1)
    expect(testMail).toHaveBeenCalledTimes(1)
    expect(bodyText(draw())).toContain('正在发送…')
    await shell.flush()
    expect(report).toHaveBeenLastCalledWith({ dirty: false, busy: true })
    expect(bodyText(draw())).toContain('已提交测试邮件')
    await shell.flush()
    expect(report).toHaveBeenLastCalledWith({ dirty: false, busy: false })
  })

  it('换端口或同一端口换用户立即隐藏上次读取，成员不请求；卸载后的写回执作废', async () => {
    const first: AdminConsolePort = { viewer: owner, adminMailConfig: async () => config }
    const next: AdminConsolePort = { viewer: owner, adminMailConfig: vi.fn(async () => ({ ...config, from: 'next@example.test' })) }
    const read = (port: AdminConsolePort) => { shell.begin(); return MailSettings({ port }) as Element | null }
    shell.reset()
    read(first); await shell.flush()
    expect(read(first)?.props.initial).toEqual(config)
    expect(read(next)?.props.initial).toBeUndefined()
    await shell.flush()
    expect(read(next)?.props.initial).toMatchObject({ from: 'next@example.test' })
    next.viewer = { role: 'owner', userId: 'other' }
    expect(read(next)?.props.initial).toBeUndefined()
    await shell.flush()
    next.viewer = { role: 'member', userId: 'other' }
    expect(read(next)).toBeNull()
    await shell.flush()
    expect(next.adminMailConfig).toHaveBeenCalledTimes(2)

    let finish!: (value: AdminMailConfig) => void
    const report = vi.fn()
    const old = await loadForm({ ...first, saveAdminMailConfig: () => new Promise<AdminMailConfig>(resolve => { finish = resolve }) }, report)
    changeField(old(), '发件人', 'old@example.test')
    submit(old())
    old(); await shell.flush()
    const current = await loadForm({ ...first, adminMailConfig: async () => ({ ...config, from: 'new@example.test' }) })
    expect(report).toHaveBeenLastCalledWith({ dirty: false, busy: false })
    current()
    finish(config); await shell.flush()
    expect(field(current(), '发件人').value).toBe('new@example.test')
    expect(bodyText(current())).not.toContain('已保存')
  })
})

describe('邀请链接到期边界刷新', () => {
  const inviteCard = (tree: unknown, note: string): Element => {
    const found = walk(tree).find(item => item.type === 'article' && bodyText(item).includes(note))
    if (!found) throw new Error(`invite ${note} not found`)
    return found
  }

  const inviteBadge = (card: Element): Element => {
    const found = walk(card).find(item => item.props.className === 'ln-admin-badge')
    if (!found) throw new Error('invite badge not found')
    return found
  }

  const hasRevokeButton = (card: Element): boolean =>
    walk(card).some(item => item.type === 'button' && directText(item) === '撤销邀请')

  async function openInvitesTab(port: AdminConsolePort): Promise<unknown> {
    render(port)
    await shell.flush()
    click(button(render(port), '邀请链接'))
    render(port)
    await shell.flush()
    const tree = render(port)
    await shell.flush()
    return tree
  }

  function createFakeDocument(initialState: 'visible' | 'hidden' = 'visible') {
    const listeners = new Set<() => void>()
    const doc = {
      visibilityState: initialState as 'visible' | 'hidden',
      addEventListener: vi.fn((type: string, listener: () => void) => {
        if (type === 'visibilitychange') listeners.add(listener)
      }),
      removeEventListener: vi.fn((type: string, listener: () => void) => {
        if (type === 'visibilitychange') listeners.delete(listener)
      })
    }
    const dispatchVisibilityChange = () => {
      for (const listener of [...listeners]) listener()
    }
    return { doc, listeners, dispatchVisibilityChange }
  }

  it('到期前保持待使用，跨过最近 expiresAt 自动变更为已过期并隐藏撤销按钮', async () => {
    shell.reset()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(100_000)
    try {
      const port: AdminConsolePort = {
        viewer: owner,
        revokeInvite: vi.fn(async () => undefined),
        invites: async () => [
          { inviteId: 'later', note: '较晚到期', createdAt: 1, expiresAt: 120_000, usedAt: null, revokedAt: null },
          { inviteId: 'sooner', note: '较早到期', createdAt: 2, expiresAt: 105_000, usedAt: null, revokedAt: null },
          { inviteId: 'forever', note: '永久有效', createdAt: 3, expiresAt: null, usedAt: null, revokedAt: null }
        ]
      }
      let tree = await openInvitesTab(port)
      expect(vi.getTimerCount()).toBe(1)

      vi.advanceTimersByTime(4_999)
      tree = render(port)
      await shell.flush()
      expect(vi.getTimerCount()).toBe(1)
      expect(directText(inviteBadge(inviteCard(tree, '较早到期')))).toBe('待使用')
      expect(inviteBadge(inviteCard(tree, '较早到期')).props['data-active']).toBe(true)
      expect(hasRevokeButton(inviteCard(tree, '较早到期'))).toBe(true)
      expect(directText(inviteBadge(inviteCard(tree, '较晚到期')))).toBe('待使用')
      expect(hasRevokeButton(inviteCard(tree, '较晚到期'))).toBe(true)

      vi.advanceTimersByTime(1)
      tree = render(port)
      await shell.flush()
      expect(directText(inviteBadge(inviteCard(tree, '较早到期')))).toBe('已过期')
      expect(inviteBadge(inviteCard(tree, '较早到期')).props['data-active']).toBe(false)
      expect(hasRevokeButton(inviteCard(tree, '较早到期'))).toBe(false)
      expect(directText(inviteBadge(inviteCard(tree, '较晚到期')))).toBe('待使用')
      expect(hasRevokeButton(inviteCard(tree, '较晚到期'))).toBe(true)
      expect(vi.getTimerCount()).toBe(1)

      vi.advanceTimersByTime(15_000)
      tree = render(port)
      await shell.flush()
      expect(directText(inviteBadge(inviteCard(tree, '较晚到期')))).toBe('已过期')
      expect(inviteBadge(inviteCard(tree, '较晚到期')).props['data-active']).toBe(false)
      expect(hasRevokeButton(inviteCard(tree, '较晚到期'))).toBe(false)
      expect(directText(inviteBadge(inviteCard(tree, '永久有效')))).toBe('待使用')
      expect(hasRevokeButton(inviteCard(tree, '永久有效'))).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      shell.reset()
      vi.useRealTimers()
    }
  })

  it('已撤销与已使用的邀请不设定时器，跨过 expiresAt 后状态不受影响', async () => {
    shell.reset()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(100_000)
    try {
      const port: AdminConsolePort = {
        viewer: owner,
        revokeInvite: vi.fn(async () => undefined),
        invites: async () => [
          { inviteId: 'revoked', note: '已撤销邀请', createdAt: 1, expiresAt: 105_000, usedAt: null, revokedAt: 90_000 },
          { inviteId: 'used', note: '已使用邀请', createdAt: 2, expiresAt: 102_000, usedAt: 95_000, revokedAt: null },
          { inviteId: 'expired', note: '原本过期', createdAt: 3, expiresAt: 99_000, usedAt: null, revokedAt: null },
          { inviteId: 'forever', note: '无期限', createdAt: 4, expiresAt: null, usedAt: null, revokedAt: null }
        ]
      }
      await openInvitesTab(port)
      expect(vi.getTimerCount()).toBe(0)

      vi.advanceTimersByTime(10_000)
      const tree = render(port)
      await shell.flush()
      expect(directText(inviteBadge(inviteCard(tree, '已撤销邀请')))).toBe('已撤销')
      expect(hasRevokeButton(inviteCard(tree, '已撤销邀请'))).toBe(false)
      expect(directText(inviteBadge(inviteCard(tree, '已使用邀请')))).toBe('已使用')
      expect(hasRevokeButton(inviteCard(tree, '已使用邀请'))).toBe(false)
      expect(directText(inviteBadge(inviteCard(tree, '原本过期')))).toBe('已过期')
      expect(directText(inviteBadge(inviteCard(tree, '无期限')))).toBe('待使用')
      expect(hasRevokeButton(inviteCard(tree, '无期限'))).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      shell.reset()
      vi.useRealTimers()
    }
  })

  it('标签页从后台切回可见时重算到期状态并清理过期定时器', async () => {
    shell.reset()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(100_000)
    const { doc, listeners, dispatchVisibilityChange } = createFakeDocument('hidden')
    vi.stubGlobal('document', doc)
    try {
      const port: AdminConsolePort = {
        viewer: owner,
        revokeInvite: vi.fn(async () => undefined),
        invites: async () => [
          { inviteId: 'pending', note: '后台过期', createdAt: 1, expiresAt: 105_000, usedAt: null, revokedAt: null }
        ]
      }
      await openInvitesTab(port)
      expect(vi.getTimerCount()).toBe(1)
      expect(listeners.size).toBe(1)

      vi.setSystemTime(110_000)
      dispatchVisibilityChange()
      render(port)
      await shell.flush()
      expect(vi.getTimerCount()).toBe(1)
      expect(listeners.size).toBe(1)

      doc.visibilityState = 'visible'
      dispatchVisibilityChange()
      const tree = render(port)
      await shell.flush()
      expect(directText(inviteBadge(inviteCard(tree, '后台过期')))).toBe('已过期')
      expect(inviteBadge(inviteCard(tree, '后台过期')).props['data-active']).toBe(false)
      expect(hasRevokeButton(inviteCard(tree, '后台过期'))).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      expect(listeners.size).toBe(0)
    } finally {
      shell.reset()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('切换离开邀请链接页签或组件卸载时彻底清理定时器与可见性监听', async () => {
    shell.reset()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(100_000)
    const { doc, listeners } = createFakeDocument('visible')
    vi.stubGlobal('document', doc)
    try {
      const port: AdminConsolePort = {
        viewer: owner,
        listAudit: async () => [],
        invites: async () => [
          { inviteId: 'pending', note: '即将过期', createdAt: 1, expiresAt: 105_000, usedAt: null, revokedAt: null }
        ]
      }
      const tree = await openInvitesTab(port)
      expect(vi.getTimerCount()).toBe(1)
      expect(listeners.size).toBe(1)

      click(button(tree, '审计日志'))
      render(port)
      await shell.flush()
      expect(vi.getTimerCount()).toBe(0)
      expect(listeners.size).toBe(0)

      click(button(render(port), '邀请链接'))
      render(port)
      await shell.flush()
      render(port)
      await shell.flush()
      expect(vi.getTimerCount()).toBe(1)
      expect(listeners.size).toBe(1)

      shell.reset()
      expect(vi.getTimerCount()).toBe(0)
      expect(listeners.size).toBe(0)
    } finally {
      shell.reset()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})
