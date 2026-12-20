// @vitest-environment happy-dom
/**
 * 一页新建助手：名字 + 头像 + AI 引擎，没有步骤条。
 * 静态形状用 `renderToStaticMarkup` 钉；引擎可用性要等真实读取，所以 Pi 预选用
 * `createRoot` + `act` 在 happy-dom 里挂载同一份表单（与 AssistantStudio.created-guide.test.tsx 同一做法）。
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdapterInstallation } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { QuickNewBotForm, type QuickNewBotFormProps } from './QuickNewBotForm'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const mounted: Array<{ root: Root; host: HTMLElement }> = []
afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => { root.unmount() })
    host.remove()
  }
})

const piInstallation = {
  id: 'installation-pi',
  adapterKind: 'pi',
  executablePath: '/usr/bin/pi',
  commandName: 'pi',
  installationClass: 'managed_default',
  source: 'known_location',
  authScope: 'default',
  enabled: true,
  generation: 1,
  pathState: 'valid',
  version: 1,
  referencedProfileCount: 1,
  permissionOptions: [],
  snapshot: { permissionSchemaVersion: 4, models: [], permissionOptions: [] },
  modelCatalog: null,
  memberRuntimeDefaults: {
    adapterKind: 'pi',
    model: { mode: 'runtime_default' },
    permissions: { adapterKind: 'pi', schemaVersion: 4, values: {} }
  },
  lastProbeAttempt: null,
  relocationHistory: [],
  createdAt: '2026-11-20T00:00:00.000Z',
  updatedAt: '2026-11-20T00:00:00.000Z'
} as unknown as AdapterInstallation

function environment(installations: AdapterInstallation[] = []): BusinessEnvironment {
  return {
    client: { request: vi.fn(async (method: string) => method === 'runtime.installations.list' ? installations : null) },
    selectWorkspaceDirectory: vi.fn(),
    preferences: { navigationPreferences: { get: vi.fn(), registerProjects: vi.fn(), removeProject: vi.fn() } }
  } as unknown as BusinessEnvironment
}

function render(props: Partial<QuickNewBotFormProps> = {}): string {
  return renderToStaticMarkup(createElement(QuickNewBotForm, {
    environment: environment(), agents: [], theme: 'day', onCreated: () => {}, ...props
  }))
}

describe('一页新建助手', () => {
  it('首屏只要名字，没有步骤条', () => {
    const html = render()
    expect(html).toContain('aria-label="新助手名称"')
    expect(html).toContain('maxLength="40"')
    expect(html).toContain('名字')
    for (const step of ['身份', '形象', '配置引擎', '选择能力', '工作区域', '准备完成']) {
      expect(html).not.toContain(step)
    }
  })

  it('只有一个主按钮：创建并开始对话', () => {
    const html = render()
    expect(html.split('is-primary').length - 1).toBe(1)
    expect(html).toContain('创建并开始对话')
  })

  it('人设与工作目录收在默认折叠的「更多选项」里', () => {
    const html = render()
    expect(html).toContain('更多选项（人设 / 工作目录）')
    expect(html).not.toContain('<details class="ln-qc-more" open')
    expect(html).toContain('工作目录：')
    expect(html).toContain('LOOM 自带目录')
  })

  it('读取引擎时只说一句正在读取', () => {
    const html = render()
    expect(html).toContain('正在读取 AI 引擎…')
    expect(html).toContain('aria-label="AI 引擎"')
  })
})

describe('AI 引擎预选', () => {
  it('Pi 可用时排第一并预选，未安装的引擎不可点', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    mounted.push({ root, host })
    await act(async () => {
      root.render(createElement(QuickNewBotForm, {
        environment: environment([piInstallation]), agents: [], theme: 'day', onCreated: () => {}
      }))
      await flush()
    })
    const cards = [...host.querySelectorAll<HTMLButtonElement>('.ln-qc-engine')]
    expect(cards.map(card => card.querySelector('strong')?.textContent)).toEqual(['Pi', 'Claude Code', 'Codex CLI', 'DSH'])
    expect(cards[0].getAttribute('aria-checked')).toBe('true')
    expect(cards[0].textContent).toContain('内置 · 就绪')
    // Claude / Codex / DSH 没有登记安装：卡片禁用并说明去哪里安装。
    for (const card of cards.slice(1)) {
      expect(card.disabled).toBe(true)
      expect(card.textContent).toContain('未安装，可在「设置 › AI 引擎」中安装')
    }
    expect(host.querySelector('.ln-qc-form')?.textContent).not.toContain('暂无可用 AI 引擎')
  })

  it('内置 Pi 的 elevated 权限选项不额外拦截一键创建', async () => {
    const elevatedPi = {
      ...piInstallation,
      permissionOptions: [{ key: 'loom_file_access', label: '文件权限', description: '', valueType: 'enum', choices: [], recommendedValue: 'workspace_workflow', scope: 'session', risk: 'elevated', supported: true, required: false, unsupportedReason: null }],
      snapshot: { permissionSchemaVersion: 4, models: [], permissionOptions: [{ key: 'loom_file_access', label: '文件权限', description: '', valueType: 'enum', choices: [], recommendedValue: 'workspace_workflow', scope: 'session', risk: 'elevated', supported: true, required: false, unsupportedReason: null }] }
    } as unknown as AdapterInstallation
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    mounted.push({ root, host })
    await act(async () => {
      root.render(createElement(QuickNewBotForm, {
        environment: environment([elevatedPi]), agents: [], theme: 'day', onCreated: () => {}
      }))
      await flush()
    })
    expect(host.querySelector('.ln-qc-check')).toBeNull()
  })

  it('a6_f32_1 内置 Pi 的 elevated 权限选项不额外拦截一键创建', async () => {
    const elevatedPi = {
      ...piInstallation,
      permissionOptions: [{ key: 'loom_file_access', label: '本地文件', description: '', valueType: 'enum', choices: [], recommendedValue: 'workspace_workflow', scope: 'session', risk: 'elevated', supported: true, required: false, unsupportedReason: null }],
      snapshot: { permissionSchemaVersion: 4, models: [], permissionOptions: [{ key: 'loom_file_access', label: '本地文件', description: '', valueType: 'enum', choices: [], recommendedValue: 'workspace_workflow', scope: 'session', risk: 'elevated', supported: true, required: false, unsupportedReason: null }] }
    } as unknown as AdapterInstallation
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    mounted.push({ root, host })
    await act(async () => {
      root.render(createElement(QuickNewBotForm, {
        environment: environment([elevatedPi]), agents: [], theme: 'day', onCreated: () => {}
      }))
      await flush()
    })
    expect(host.querySelector('.ln-qc-check')).toBeNull()
  })

  it('a6_f32_2 内置 Pi 的 elevated 权限选项不额外拦截一键创建', async () => {
    const elevatedPi = {
      ...piInstallation,
      permissionOptions: [{ key: 'loom_file_access', label: 'Files', description: '', valueType: 'enum', choices: [], recommendedValue: 'workspace_workflow', scope: 'session', risk: 'elevated', supported: true, required: false, unsupportedReason: null }],
      snapshot: { permissionSchemaVersion: 4, models: [], permissionOptions: [{ key: 'loom_file_access', label: 'Files', description: '', valueType: 'enum', choices: [], recommendedValue: 'workspace_workflow', scope: 'session', risk: 'elevated', supported: true, required: false, unsupportedReason: null }] }
    } as unknown as AdapterInstallation
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    mounted.push({ root, host })
    await act(async () => {
      root.render(createElement(QuickNewBotForm, {
        environment: environment([elevatedPi]), agents: [], theme: 'day', onCreated: () => {}
      }))
      await flush()
    })
    expect(host.querySelector('.ln-qc-check')).toBeNull()
  })

  it('a6_f32_0 内置 Pi 的 elevated 权限选项不额外拦截一键创建', async () => {
    const elevatedPi = {
      ...piInstallation,
      permissionOptions: [{ key: 'loom_file_access', label: '文件访问', description: '', valueType: 'enum', choices: [], recommendedValue: 'workspace_workflow', scope: 'session', risk: 'elevated', supported: true, required: false, unsupportedReason: null }],
      snapshot: { permissionSchemaVersion: 4, models: [], permissionOptions: [{ key: 'loom_file_access', label: '文件访问', description: '', valueType: 'enum', choices: [], recommendedValue: 'workspace_workflow', scope: 'session', risk: 'elevated', supported: true, required: false, unsupportedReason: null }] }
    } as unknown as AdapterInstallation
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    mounted.push({ root, host })
    await act(async () => {
      root.render(createElement(QuickNewBotForm, {
        environment: environment([elevatedPi]), agents: [], theme: 'day', onCreated: () => {}
      }))
      await flush()
    })
    expect(host.querySelector('.ln-qc-check')).toBeNull()
  })
})
