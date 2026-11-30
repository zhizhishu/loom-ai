/**
 * ShortcutSettings 的录制器断言。
 *
 * 现行测试环境只有 `react-dom/server`（package.json 未安装 jsdom / happy-dom /
 * @testing-library），所以这里覆盖的是录制判定、候选写入、冲突、重置、焦点目标和
 * 录制对话框的 SSR 输出；真实焦点陷阱、保存后/Esc 后的 `document.activeElement`
 * 以及原生鼠标侧键回调只能由浏览器/打包验收覆盖，下面在相关用例里注明。
 */
import { createElement, createRef } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ShortcutPreferences } from '@contracts'
import type { ShortcutKeyEvent } from '../../shared/shortcuts'
import { shortcutDefaults } from '../../shared/shortcuts'
import {
  ShortcutRecorderContent,
  shortcutConflictRow,
  shortcutFocusSelector,
  shortcutPreferencesWithCandidate,
  shortcutRecorderAction,
  shortcutResetPreferences
} from './ShortcutSettings'

type RecorderProps = Parameters<typeof ShortcutRecorderContent>[0]
type KeyEvent = ShortcutKeyEvent & { keyCode?: number }

function key(overrides: Partial<KeyEvent> = {}): KeyEvent {
  return {
    key: 'K',
    code: 'KeyK',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 75,
    ...overrides
  }
}

function recorder(overrides: Partial<RecorderProps> = {}): string {
  const props: RecorderProps = {
    recorder: createRef<HTMLDivElement>(),
    name: '打开设置',
    candidate: null,
    platform: 'win32',
    invalid: false,
    failure: null,
    note: null,
    busy: false,
    saveLabel: '保存',
    canSave: false,
    onKeyDown: () => undefined,
    onCancel: () => undefined,
    onSave: () => undefined,
    ...overrides
  }
  return renderToStaticMarkup(createElement(ShortcutRecorderContent, props))
}

function saveButton(markup: string): string {
  const match = markup.match(/<button[^>]*class="ln-action is-primary"[^>]*>/)
  if (!match) throw new Error('recorder did not render its primary save button')
  return match[0]
}

describe('shortcut recorder key handling', () => {
  it('records the real platform combination instead of a synthetic label', () => {
    expect(shortcutRecorderAction(key({ ctrlKey: true }), 'win32')).toEqual({
      kind: 'candidate',
      candidate: { kind: 'keyboard', binding: 'Mod+K' },
      error: null
    })
    expect(shortcutRecorderAction(key({ metaKey: true }), 'darwin')).toEqual({
      kind: 'candidate',
      candidate: { kind: 'keyboard', binding: 'Mod+K' },
      error: null
    })
    expect(shortcutRecorderAction(key({ code: 'BracketLeft', key: '[', ctrlKey: true }), 'win32')).toEqual({
      kind: 'candidate',
      candidate: { kind: 'keyboard', binding: 'Mod+[' },
      error: null
    })
  })

  it('marks invalid and reserved combinations as unsavable', () => {
    expect(shortcutRecorderAction(key(), 'win32')).toMatchObject({
      kind: 'candidate',
      candidate: { kind: 'keyboard', binding: 'K' },
      error: '请搭配 Ctrl 或 Alt 使用。'
    })
    expect(shortcutRecorderAction(key({ metaKey: true }), 'win32')).toMatchObject({
      candidate: { kind: 'keyboard', binding: 'Meta+K' },
      error: '暂不支持 Win 组合，请使用 Ctrl 或 Alt。'
    })
    expect(shortcutRecorderAction(key({ altKey: true, key: 'F4', code: 'F4' }), 'win32')).toMatchObject({
      candidate: { kind: 'keyboard', binding: 'Alt+F4' },
      error: '这个组合由系统使用，请换一个。'
    })
    expect(shortcutRecorderAction(key({ ctrlKey: true, key: 'Enter', code: 'Enter' }), 'win32')).toMatchObject({
      candidate: { kind: 'keyboard', binding: 'Mod+Enter' },
      error: '请在「发送消息」中设置发送方式。'
    })
  })

  it('keeps Tab in the dialog focus order and commits or cancels with Enter and Escape', () => {
    expect(shortcutRecorderAction(key({ key: 'Tab', code: 'Tab' }), 'win32')).toEqual({ kind: 'skip' })
    expect(shortcutRecorderAction(key({ key: 'Tab', code: 'Tab', ctrlKey: true }), 'win32')).toMatchObject({
      kind: 'candidate',
      candidate: { kind: 'keyboard', binding: 'Mod+Tab' },
      error: '这个组合由系统使用，请换一个。'
    })
    expect(shortcutRecorderAction(key({ key: 'Enter', code: 'Enter' }), 'win32')).toEqual({ kind: 'commit' })
    expect(shortcutRecorderAction(key({ key: 'Escape', code: 'Escape' }), 'win32')).toEqual({ kind: 'cancel' })
  })

  it('ignores modifier-only, composing, repeating and already-busy keys', () => {
    expect(shortcutRecorderAction(key({ key: 'Control', code: 'ControlLeft', ctrlKey: true }), 'win32'))
      .toEqual({ kind: 'ignored' })
    expect(shortcutRecorderAction(key({ isComposing: true }), 'win32')).toEqual({ kind: 'skip' })
    expect(shortcutRecorderAction(key({ repeat: true }), 'win32')).toEqual({ kind: 'skip' })
    expect(shortcutRecorderAction(key({ keyCode: 229 }), 'win32')).toEqual({ kind: 'skip' })
    expect(shortcutRecorderAction(key({ ctrlKey: true }), 'win32', true)).toEqual({ kind: 'skip' })
  })
})

describe('shortcut candidate application', () => {
  it('transfers an explicit keyboard replacement and leaves a defensive copy of the input', () => {
    const before = shortcutDefaults()
    const next = shortcutPreferencesWithCandidate(before, 'execution', { kind: 'keyboard', binding: 'Mod+K' })

    expect(next.bindings.execution).toBe('Mod+K')
    // 默认 Mod+K 属于“跳转到对话”：换过来后旧动作留空，而不是两条都指向同一个键。
    expect(next.bindings.jump).toBeNull()
    expect(next.bindings.members).toBe('Mod+2')
    expect(before.bindings.execution).toBe('Mod+1')
    expect(before.bindings.jump).toBe('Mod+K')
  })

  it('moves only the pressed mouse side and keeps keyboard bindings intact', () => {
    const before = shortcutDefaults()
    const next = shortcutPreferencesWithCandidate(before, 'execution', { kind: 'mouse', side: 'side1' })

    expect(next.mouse).toEqual({ side1: 'execution', side2: null })
    expect(next.bindings).toEqual(before.bindings)
    expect(before.mouse).toEqual({ side1: null, side2: null })
  })

  it('clears the restored action sides only when the recording is an explicit restore intent', () => {
    const before = shortcutDefaults()
    before.mouse.side1 = 'execution'
    before.mouse.side2 = 'jump'

    const replaced = shortcutPreferencesWithCandidate(before, 'execution', { kind: 'keyboard', binding: 'Mod+1' })
    expect(replaced.mouse).toEqual({ side1: 'execution', side2: 'jump' })

    const restored = shortcutPreferencesWithCandidate(before, 'execution', { kind: 'keyboard', binding: 'Mod+1' }, true)
    expect(restored.mouse).toEqual({ side1: null, side2: 'jump' })
  })

  it('reports the row that already owns the candidate and respects disabled task capability', () => {
    const preferences = shortcutDefaults()
    expect(shortcutConflictRow(preferences, 'execution', { kind: 'keyboard', binding: 'Mod+K' }, true)?.id)
      .toBe('jump')
    expect(shortcutConflictRow(preferences, 'execution', { kind: 'keyboard', binding: 'Mod+4' }, true)?.id)
      .toBe('tasks')
    expect(shortcutConflictRow(preferences, 'execution', { kind: 'keyboard', binding: 'Mod+4' }, false))
      .toBeNull()
    preferences.mouse.side1 = 'jump'
    expect(shortcutConflictRow(preferences, 'execution', { kind: 'mouse', side: 'side1' }, true)?.id)
      .toBe('jump')
  })

  it('returns the complete defaults for the reset action, including side buttons and send mode', () => {
    const customized: ShortcutPreferences = shortcutDefaults()
    customized.bindings.execution = 'Mod+Alt+1'
    customized.mouse.side1 = 'execution'
    customized.sendMode = 'primary-enter'

    expect(shortcutResetPreferences()).toEqual(shortcutDefaults())
    expect(shortcutResetPreferences().mouse).toEqual({ side1: null, side2: null })
    expect(shortcutResetPreferences().sendMode).toBe('enter')
  })

  it('maps focus return to the edited row, send select or nowhere after reset', () => {
    // 真实焦点只在浏览器里验证；这里锁定保存成功/Esc 关闭后“回原行”的目标选择。
    expect(shortcutFocusSelector('execution')).toBe('[data-edit="execution"]')
    expect(shortcutFocusSelector('send')).toBe('#shortcut-send-mode')
    expect(shortcutFocusSelector('reset')).toBeNull()
  })
})

describe('shortcut recorder markup', () => {
  it('renders a real candidate with keycaps and keeps Enter/Esc guidance visible', () => {
    const markup = recorder({
      candidate: { kind: 'keyboard', binding: 'Mod+Shift+B' },
      note: createElement('p', { className: 'shortcut-record-valid' }, 'Enter 保存 · Esc 取消'),
      canSave: true
    })

    expect(markup).toContain('shortcut-recorder')
    expect(markup).toContain('aria-describedby="shortcut-recorder-result"')
    expect(markup).toContain('<kbd>Ctrl</kbd>')
    expect(markup).toContain('<kbd>Shift</kbd>')
    expect(markup).toContain('<kbd>B</kbd>')
    expect(markup).toContain('Enter 保存 · Esc 取消')
    expect(saveButton(markup)).not.toContain('disabled')
  })

  it('keeps an invalid combination visible but disables saving', () => {
    const markup = recorder({
      candidate: { kind: 'keyboard', binding: 'K' },
      invalid: true,
      failure: createElement('p', { className: 'ln-form-message is-error', role: 'alert' }, '请搭配 Ctrl 或 Alt 使用。'),
      canSave: false
    })

    expect(markup).toContain('shortcut-recorder is-invalid')
    expect(markup).toContain('aria-invalid="true"')
    expect(markup).toContain('请搭配 Ctrl 或 Alt 使用。')
    expect(saveButton(markup)).toContain('disabled=""')
  })

  it('keeps the candidate when saving fails and shows the replacement copy in the dialog', () => {
    const markup = recorder({
      candidate: { kind: 'keyboard', binding: 'Mod+K' },
      failure: createElement('p', { className: 'ln-form-message is-error', role: 'alert' },
        '已用于「新建对话」 仅替换这个组合键，侧键绑定保留。'),
      note: createElement('p', { className: 'shortcut-record-valid' }, 'Enter 保存 · Esc 取消'),
      saveLabel: '替换并保存',
      canSave: true
    })

    // 保存失败时 editing 仍保留：候选键与失败说明同时留在录制对话框里。
    expect(markup).toContain('<kbd>Ctrl</kbd>')
    expect(markup).toContain('<kbd>K</kbd>')
    expect(markup).toContain('已用于「新建对话」 仅替换这个组合键，侧键绑定保留。')
    expect(markup).toContain('替换并保存')
    expect(saveButton(markup)).not.toContain('disabled')
    // 真实焦点保持在对话框内由 SurfaceDialog 的焦点陷阱承载，只能在浏览器验收中确认。
  })

  it('renders a mouse side candidate without inventing a keyboard keycap', () => {
    const markup = recorder({
      candidate: { kind: 'mouse', side: 'side1' },
      note: createElement('p', { className: 'shortcut-record-valid' }, 'Enter 保存 · Esc 取消'),
      canSave: true
    })

    expect(markup).toContain('侧键 1')
    expect(markup).not.toContain('<kbd>')
    expect(saveButton(markup)).not.toContain('disabled')
  })

  it('starts with an explicit press-a-shortcut prompt and no savable candidate', () => {
    const markup = recorder()

    expect(markup).toContain('请按下快捷键')
    expect(markup).toContain('录制「打开设置」的按键')
    expect(saveButton(markup)).toContain('disabled=""')
    expect(markup).not.toContain('<kbd>')
  })
})
