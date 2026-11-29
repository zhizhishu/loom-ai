import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantVisibilityToggle } from './AssistantVisibilityToggle'
import { SHOW_HIDDEN_PRESETS_STORAGE_KEY, setShowHiddenPresets } from './assistant-visibility'

const storage = (initial: Record<string, string> = {}) => {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) }
  }
}
const render = (props: { hiddenCount: number; variant?: 'row' | 'compact'; disabled?: boolean }) =>
  renderToStaticMarkup(createElement(AssistantVisibilityToggle, props))

afterEach(() => {
  vi.stubGlobal('localStorage', storage())
  setShowHiddenPresets(false)
  vi.unstubAllGlobals()
})

describe('共享开关默认关闭（隐藏预置成员）', () => {
  it('渲染一个复用 ln-toggle 的 switch，说明默认隐藏', () => {
    vi.stubGlobal('localStorage', storage())
    const html = render({ hiddenCount: 4 })
    expect(html.match(/role="switch"/g)).toHaveLength(1)
    expect(html).toContain('aria-label="显示已隐藏的预置成员"')
    expect(html).toContain('aria-checked="false"')
    expect(html).toContain('ln-toggle')
    expect(html).toContain('显示已隐藏的预置成员')
    expect(html).toContain('4 位从未使用过的预置助手默认隐藏')
    expect(html).toContain('data-slot="assistant-visibility"')
  })

  it('存储已经是 true 时显示成已打开', () => {
    vi.stubGlobal('localStorage', storage({ [SHOW_HIDDEN_PRESETS_STORAGE_KEY]: 'true' }))
    expect(render({ hiddenCount: 2 })).toContain('aria-checked="true"')
  })

  it('没有可恢复的成员时不摆空开关', () => {
    vi.stubGlobal('localStorage', storage())
    expect(render({ hiddenCount: 0 })).toBe('')
    expect(render({ hiddenCount: -1 })).toBe('')
  })
})

describe('紧凑形态只留一句短说明', () => {
  it('助手名单栏/右栏用同一份文案与同一个开关', () => {
    vi.stubGlobal('localStorage', storage())
    const html = render({ hiddenCount: 3, variant: 'compact' })
    expect(html.match(/role="switch"/g)).toHaveLength(1)
    expect(html).toContain('显示已隐藏的预置成员')
    expect(html).toContain('3 位从未使用，已隐藏')
    expect(html).toContain('is-compact')
  })
})
