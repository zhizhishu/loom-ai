import { readFileSync } from 'node:fs'
import * as ts from 'typescript'
import english from '../locales/en.json'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import { AssistantCreateWizard, assistantWizardBusy, recoverAssistantDraft } from './AssistantCreateWizard'
import type { AssistantSetupDraft } from './assistant-onboarding'

const DRAFT_KEY = 'loom.assistant.onboarding.v1'
const ATTEMPT_KEY = 'loom.assistant.onboarding.attempt.v1'

function draft(overrides: Partial<AssistantSetupDraft> = {}): AssistantSetupDraft {
  return {
    identity: { name: 'Nova', role: '', purpose: '', style: [] },
    avatarRef: null,
    runtime: null,
    capabilityKeys: [],
    workspace: null,
    openConversation: true,
    ...overrides
  }
}
function storedSession(saved: AssistantSetupDraft, attempt?: unknown): void {
  const values = new Map<string, string>([[DRAFT_KEY, JSON.stringify(saved)]])
  if (attempt !== undefined) values.set(ATTEMPT_KEY, JSON.stringify(attempt))
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) }
  })
}
function renderWizard(agents: Array<{ displayName: string }> = []): string {
  return renderToStaticMarkup(<AssistantCreateWizard environment={{ client: {} } as BusinessEnvironment} agents={agents as never} theme="day" onCreated={() => {}} onDirtyChange={() => {}} onBusyChange={() => {}} />)
}

afterEach(() => vi.unstubAllGlobals())

function firstScreen(): string {
  return renderWizard()
}
/** 取某个按钮的完整开始标签，用于断言 disabled / is-selected，不依赖属性顺序。 */
function buttonTag(html: string, label: string): string {
  const end = html.indexOf(`>${label}</button>`)
  expect(end).toBeGreaterThan(-1)
  return html.slice(html.lastIndexOf('<button', end), end + 1)
}
function inputTag(html: string, label: string): string {
  const at = html.indexOf(`aria-label="${label}"`)
  expect(at).toBeGreaterThan(-1)
  return html.slice(html.lastIndexOf('<input', at), html.indexOf('>', at) + 1)
}

describe('assistant wizard first screen', () => {
  it('asks only for a name, leaving every other setting for later', () => {
    const html = firstScreen()
    expect(html).toContain('创建你的助手')
    expect(html).toContain('给它一个名字')
    expect(html).toContain('aria-label="新助手名称"')
    // 名字默认为空，由用户自己写；不由向导预填任何人名。
    expect(html).not.toMatch(/aria-label="新助手名称"[^>]*value="[^"]/)
    expect(html).toContain('继续')
    expect(html).not.toContain('继续配置')
    expect(html).not.toContain('创建助手</button>')
    // 运行端、能力、工作区都只在后续步骤里，首屏不出现它们的读取结果或错误。
    expect(html).not.toContain('选择 AI 引擎')
    expect(html).not.toContain('无法读取 AI 引擎')
  })

  it('keeps avatar picking out of the first decision', () => {
    const html = firstScreen()
    // 首屏不做形象决定；头像选择移到“形象”步骤。
    expect(html).not.toContain('open-bot-avatar member-avatar-bot')
    expect(html).not.toContain('ln-settings-card ln-wizard-avatar-open')
    expect(html).not.toContain('aria-label="助手头像"')
    expect(html).not.toContain('上传图片')
    expect(html).toContain('<span>形象</span>')
  })

  it('keeps role starters out of the first decision and shows the full path', () => {
    const html = firstScreen()
    expect(html).not.toContain('ln-settings-card ln-wizard-persona-open')
    expect(html).not.toContain('角色与人格')
    expect(html).not.toContain('ln-starter-grid')
    for (const label of ['身份', '形象', '配置引擎', '选择能力', '工作区域', '准备完成']) expect(html).toContain(label)
  })

  it('keeps one primary action, disabled until a name exists', () => {
    const html = firstScreen()
    expect((html.match(/<button/g) ?? []).length).toBe(1)
    expect(buttonTag(html, '继续')).toContain('disabled')
    expect(buttonTag(html, '继续')).toContain('is-primary')
  })

  it('keeps the first decision disabled for a duplicate assistant name', () => {
    storedSession(draft({ identity: { name: 'Pi', role: '', purpose: '', style: [] } }))
    const html = renderWizard([{ displayName: 'Pi' }])
    expect(buttonTag(html, '继续')).toContain('disabled')
    expect(html).toContain('这个名字已被使用，请换一个名字。')
  })
})

describe('assistant wizard draft recovery', () => {
  it('drops retired built-in avatar refs from older drafts', () => {
    expect(recoverAssistantDraft(draft({ avatarRef: 'rovai://member-avatar/builtin/builtin-1/v1' }))?.avatarRef).toBeNull()
    expect(recoverAssistantDraft(draft({ avatarRef: 'rovai://member-avatar/bot/shape/%23fff/asset/v1' }))?.avatarRef).toBeNull()
  })

  it('keeps a controlled avatar the user already picked', () => {
    const bot = 'rovai://member-avatar/bot/cat/f4c026/00000000-0000-4000-8000-000000000001/v1'
    expect(recoverAssistantDraft(draft({ avatarRef: bot }))?.avatarRef).toBe(bot)
  })
})

describe('approved page English terminology', () => {
  it('keeps active catalog values free of internal execution terms', () => {
    const files = ['AssistantCreateWizard.tsx', 'AssistantStudio.tsx', 'assistant-onboarding.ts', 'assistant-service.ts', 'assistant-starters.ts', 'BotBoard.tsx', 'ComputerPanel.tsx', 'ComputerWorkspace.tsx', 'ComputerUnavailableHint.tsx', 'ComputerAgentAccess.tsx', 'Sidebar.tsx', 'SettingsMachine.tsx', 'settings-sections.ts', 'PairedDevicesSection.tsx']
    const entries: Record<string, string> = english
    const violations: string[] = []
    for (const file of files) {
      const text = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
      const visit = (node: ts.Node): void => {
        if (ts.isStringLiteralLike(node)) {
          const value = entries[node.text.trim()]
          if (value && /\b(?:host|core|node|runtimes?)\b/i.test(value)) {
            violations.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${value}`)
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(violations).toEqual([])
  })
})

describe('assistant wizard diagnostic boundary', () => {
  it('presents translated setup errors before showing raw messages in collapsed details', () => {
    const source = readFileSync(new URL('./AssistantCreateWizard.tsx', import.meta.url), 'utf8')
    expect(source).toContain('uiAttribute(presentErrorMessage(error))')
    expect(source).toContain("<details><summary>{uiAttribute('诊断详情')}</summary><pre>{error}</pre></details>")
    expect(source).toContain("<details><summary>{uiAttribute('诊断详情')}</summary><code>pi_purge_requires_file_grant</code></details>")
    expect(source).not.toContain('<FormMessage error>{error}</FormMessage>')
  })
})

describe('assistant wizard save gate', () => {
  it('blocks navigation and submission while writes are in flight', () => {
    expect(assistantWizardBusy({ busy: true, importBusy: false })).toBe(true)
    expect(assistantWizardBusy({ busy: false, importBusy: true })).toBe(true)
    expect(assistantWizardBusy({ busy: false, importBusy: false, avatarBusy: true })).toBe(true)
    expect(assistantWizardBusy({ busy: false, importBusy: false })).toBe(false)
  })
})
