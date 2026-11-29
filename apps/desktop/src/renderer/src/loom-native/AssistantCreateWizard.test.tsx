import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import { AssistantCreateWizard } from './AssistantCreateWizard'
import { ASSISTANT_AVATAR_CHOICES, ASSISTANT_ROLE_STARTERS } from './assistant-presets'

const LEGACY_NAMES = ['Hanzi', 'Yezi', 'Linxi', 'Beichen', 'Qinghe', 'Muyu', 'Anyu', 'Xinghe']

function firstScreen(): string {
  return renderToStaticMarkup(<AssistantCreateWizard environment={{ client: {} } as BusinessEnvironment} agents={[]} theme="day" onCreated={() => {}} onDirtyChange={() => {}} onBusyChange={() => {}} />)
}
/** 取某个按钮的完整开始标签，用于断言 disabled / is-selected，不依赖属性顺序。 */
function buttonTag(html: string, label: string): string {
  const end = html.indexOf(`>${label}</button>`)
  expect(end).toBeGreaterThan(-1)
  return html.slice(html.lastIndexOf('<button', end), end + 1)
}
function avatarTag(html: string, ref: string): string {
  const at = html.indexOf(`data-avatar-ref="${ref}"`)
  expect(at).toBeGreaterThan(-1)
  return html.slice(html.lastIndexOf('<button', at), html.indexOf('>', at) + 1)
}

describe('assistant wizard first screen', () => {
  it('asks only for a name and an avatar, leaving every other setting for later', () => {
    const html = firstScreen()
    expect(html).toContain('创建你的助手')
    expect(html).toContain('给它一个名字和头像')
    expect(html).toContain('aria-label="新助手名称"')
    // 名字默认为空，由用户自己写；不由向导预填任何人名。
    expect(html).not.toMatch(/aria-label="新助手名称"[^>]*value="[^"]/)
    expect(html).toContain('继续配置')
    expect(html).toContain('创建助手')
    // 运行端、能力、工作区都只在可选步骤里，首屏不出现它们的读取结果或错误。
    expect(html).not.toContain('选择执行引擎')
    expect(html).not.toContain('运行端读取失败')
  })

  it('renders real animated draft avatars with stable identities, before creating any Core member', () => {
    const html = firstScreen()
    expect(html).toContain('ln-wizard-avatar-row')
    for (const choice of ASSISTANT_AVATAR_CHOICES) expect(html).toContain(`data-avatar-ref="${choice.avatarRef ?? 'none'}"`)
    // 默认「暂不设置」：首屏是名字徽标，四个内置角色头像只是候选。
    expect(avatarTag(html, 'none')).toContain('is-selected')
    expect(html).toContain('member-avatar-fallback')
    expect(html).toContain('open-bot-avatar')
    expect(html).not.toContain('叮叮')
    expect(html).not.toContain('undefined的头像')
  })

  it('never offers a preset person name, and keeps role starters quiet and unselected', () => {
    const html = firstScreen()
    for (const name of LEGACY_NAMES) expect(html).not.toContain(name)
    // 起点收在闭合的 details 里，默认一个都不选：全页只有默认头像这一处 is-selected。
    expect(html).toContain('<details class="ln-wizard-permissions ln-wizard-persona">')
    expect(html).toContain('角色与人格')
    expect(html).toContain('ln-starter-grid')
    for (const starter of ASSISTANT_ROLE_STARTERS) expect(html).toContain(starter.name)
    expect(html.match(/is-selected/g)).toHaveLength(1)
    for (const label of ['身份', '运行方式', '选择能力', '工作区域', '准备完成']) expect(html).toContain(label)
  })

  it('keeps the primary action disabled until a name exists, while 继续配置 stays open', () => {
    const html = firstScreen()
    expect(buttonTag(html, '创建助手')).toContain('disabled')
    expect(buttonTag(html, '继续配置')).not.toContain('disabled')
  })
})
