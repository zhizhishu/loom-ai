import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { botMemberAvatarRef } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { AssistantCreateWizard, assistantWizardBusy, recoverAssistantDraft } from './AssistantCreateWizard'
import { ASSISTANT_AVATAR_SHAPES } from './assistant-avatar'
import { setupSignature, type AssistantSetupDraft } from './assistant-onboarding'
import { ASSISTANT_ROLE_STARTERS } from './assistant-starters'

const DRAFT_KEY = 'loom.assistant.onboarding.v1'
const ATTEMPT_KEY = 'loom.assistant.onboarding.attempt.v1'
const ASSET_ID = '00000000-0000-4000-8000-000000000001'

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
function renderWizard(): string {
  return renderToStaticMarkup(<AssistantCreateWizard environment={{ client: {} } as BusinessEnvironment} agents={[]} theme="day" onCreated={() => {}} onDirtyChange={() => {}} onBusyChange={() => {}} />)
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
    expect(html).toContain('继续配置')
    expect(html).toContain('创建助手')
    // 运行端、能力、工作区都只在可选步骤里，首屏不出现它们的读取结果或错误。
    expect(html).not.toContain('选择执行引擎')
    expect(html).not.toContain('运行端读取失败')
  })

  it('uses the name badge by default and offers an optional generic avatar picker', () => {
    const html = firstScreen()
    expect(html).toContain('member-avatar-fallback')
    expect(html).toContain('open-bot-avatar')
    expect(html).toContain('ln-assistant-avatar')
    expect(html).toContain('aria-label="新助手头像"')
    expect(html).toContain('aria-label="头像外形"')
    expect(html).toContain('aria-label="头像颜色"')
    expect(html).toContain('使用这个外形')
    expect(html).not.toContain('data-avatar-ref')
    expect(html).not.toContain('ln-avatar-choice')
  })

  it('keeps role starters quiet and unselected', () => {
    const html = firstScreen()
    // 起点收在闭合的 details 里，默认一个都不选。
    expect(html).toContain('<details class="ln-wizard-permissions ln-wizard-persona">')
    expect(html).toContain('角色与人格')
    expect(html).toContain('ln-starter-grid')
    for (const starter of ASSISTANT_ROLE_STARTERS) expect(html).toContain(starter.name)
    expect(html).not.toContain('is-selected')
    for (const label of ['身份', '运行方式', '选择能力', '工作区域', '准备完成']) expect(html).toContain(label)
  })

  it('keeps the primary action disabled until a name exists, while 继续配置 stays open', () => {
    const html = firstScreen()
    expect(buttonTag(html, '创建助手')).toContain('disabled')
    expect(buttonTag(html, '继续配置')).not.toContain('disabled')
  })
})

describe('assistant wizard draft recovery', () => {
  it('keeps a legal avatar and its replay attempt instead of creating a duplicate', () => {
    const avatarRef = botMemberAvatarRef(ASSISTANT_AVATAR_SHAPES[0].id, '#f97316', ASSET_ID)
    const saved = draft({ avatarRef, identityOnly: true, openConversation: false })
    storedSession(saved, {
      signature: setupSignature(saved),
      createCommandId: 'create-1', runtimeCommandId: 'runtime-1', roomCommandId: 'room-1'
    })
    const html = renderWizard()
    // 恢复出的草稿仍带合法头像，签名与原来的重试凭据一致，因此保持锁定。
    expect(html).toContain('member-avatar-bot')
    expect(inputTag(html, '新助手名称')).toContain('disabled')
    // 锁定不是禁用重试：用户仍可用原 commandId 继续完成同一次创建。
    expect(buttonTag(html, '继续完成创建')).not.toContain('disabled')
  })

  it('drops retired built-in avatar refs from older drafts', () => {
    expect(recoverAssistantDraft(draft({ avatarRef: 'rovai://member-avatar/builtin/builtin-1/v1' }))?.avatarRef).toBeNull()
  })
})

describe('assistant wizard save gate', () => {
  it('blocks navigation and submission while an avatar save is in flight', () => {
    expect(assistantWizardBusy({ busy: false, importBusy: false, avatarBusy: true })).toBe(true)
    expect(assistantWizardBusy({ busy: true, importBusy: false, avatarBusy: false })).toBe(true)
    expect(assistantWizardBusy({ busy: false, importBusy: true, avatarBusy: false })).toBe(true)
    expect(assistantWizardBusy({ busy: false, importBusy: false, avatarBusy: false })).toBe(false)
  })
})
