import { createElement } from 'react'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { HostPlatformKey } from '@contracts'
import {
  RuntimeInstallHint,
  RUNTIMES,
  runtimeNeedsInstall,
  runtimeStateLabel,
  visibleRuntimeEntries
} from './SettingsMachine'
import type { ProductRuntimeKind, RuntimeSetupRead } from './runtime-setup-service'

type CardFacts = Pick<import('./runtime-setup-service').RuntimeProgramCard, 'deploymentSelected' | 'setupState'>

function ready(cards: {
  runtimeKind: ProductRuntimeKind
  deploymentSelected: boolean
  setupState?: import('./runtime-setup-service').RuntimeSetupState
}[]): RuntimeSetupRead {
  return { status: 'ready', cards } as unknown as RuntimeSetupRead
}

const hint = (runtimeKind: ProductRuntimeKind, platform: HostPlatformKey): string =>
  renderToStaticMarkup(createElement(RuntimeInstallHint, { runtimeKind, platform }))

describe('runtime cards after a successful read', () => {
  it('does not render engines Core did not select for deployment', () => {
    expect(visibleRuntimeEntries(ready([
      { runtimeKind: 'claude-code-cli', deploymentSelected: false },
      { runtimeKind: 'codex-cli', deploymentSelected: true },
      { runtimeKind: 'deepseek-harness', deploymentSelected: false },
      { runtimeKind: 'pi', deploymentSelected: false }
    ])).map(entry => entry.value)).toEqual(['codex-cli'])
    expect(visibleRuntimeEntries(ready(RUNTIMES.map(entry => ({ runtimeKind: entry.value, deploymentSelected: false }))))).toEqual([])
  })

  it('keeps the four known engines while the read has not succeeded', () => {
    expect(visibleRuntimeEntries(null).map(entry => entry.value)).toEqual(RUNTIMES.map(entry => entry.value))
    expect(visibleRuntimeEntries({ status: 'error', code: 'x', message: 'x' }).map(entry => entry.value))
      .toEqual(RUNTIMES.map(entry => entry.value))
  })

  it('states both facts for a selected but missing engine', () => {
    const missing = { deploymentSelected: true, setupState: 'missing' } as CardFacts
    expect(runtimeNeedsInstall(missing)).toBe(true)
    expect(runtimeStateLabel(missing, true, false)).toBe('已启用·未安装')
    expect(runtimeStateLabel({ deploymentSelected: false, setupState: 'missing' } as CardFacts, true, false)).toBe('未安装')
    expect(runtimeStateLabel({ deploymentSelected: true, setupState: 'verified' } as CardFacts, true, false)).toBe('检查通过')
    expect(runtimeNeedsInstall({ deploymentSelected: false, setupState: 'missing' } as CardFacts)).toBe(false)
  })
})

describe('four deployment selection states', () => {
  it('does not show an engine that is not selected for deployment', () => {
    expect(visibleRuntimeEntries(ready([
      { runtimeKind: 'codex-cli', deploymentSelected: false, setupState: 'missing' }
    ]))).toEqual([])
  })

  it('shows selected policy-disabled and platform-unsupported engines with their original status and no install hint', () => {
    const policy = { deploymentSelected: true, setupState: 'policy_disabled' } as CardFacts
    const platform = { deploymentSelected: true, setupState: 'platform_unsupported' } as CardFacts
    expect(visibleRuntimeEntries(ready([
      { runtimeKind: 'claude-code-cli', deploymentSelected: true, setupState: 'policy_disabled' },
      { runtimeKind: 'codex-cli', deploymentSelected: true, setupState: 'platform_unsupported' }
    ])).map(entry => entry.value)).toEqual(['claude-code-cli', 'codex-cli'])
    expect(runtimeStateLabel(policy, false, false)).toBe('已禁用')
    expect(runtimeStateLabel(platform, false, false)).toBe('当前平台不支持')
    expect(runtimeNeedsInstall(policy)).toBe(false)
    expect(runtimeNeedsInstall(platform)).toBe(false)
  })

  it('shows selected missing exactly as enabled but not installed, with the install hint', () => {
    const missing = { deploymentSelected: true, setupState: 'missing' } as CardFacts
    expect(runtimeStateLabel(missing, false, false)).toBe('已启用·未安装')
    expect(runtimeNeedsInstall(missing)).toBe(true)
  })

  it('shows selected verified as a normal verified engine, without the install hint', () => {
    const verified = { deploymentSelected: true, setupState: 'verified' } as CardFacts
    expect(runtimeStateLabel(verified, true, false)).toBe('检查通过')
    expect(runtimeNeedsInstall(verified)).toBe(false)
  })
})

describe('missing runtime installation hint', () => {
  it('points macOS users at the official guide and its command without offering a download', () => {
    const html = hint('codex-cli', 'macos-arm64')
    expect(html).toContain('按官方指南安装')
    expect(html).toContain('LOOM 不代为下载')
    expect(html).toContain('也不内置该引擎')
    expect(html).toContain('完成后点「重新发现」')
    expect(html).toContain('https://github.com/openai/codex')
    expect(html).toContain('打开官方安装指南')
    expect(html).toContain('ln-runtime-install-command')
    expect(html).toContain('curl -fsSL https://chatgpt.com/codex/install.sh | sh')
    expect(html).not.toContain('<button')
    expect(html).not.toContain('立即下载')
  })

  it('never shows a macOS shell command on another platform', () => {
    const html = hint('codex-cli', 'windows-x64')
    expect(html).toContain('https://github.com/openai/codex')
    expect(html).not.toContain('curl')
    expect(html).not.toContain('brew')
    expect(html).not.toContain('ln-runtime-install-command')
  })

  it('uses one official guide for every engine Core can select', () => {
    for (const runtimeKind of ['claude-code-cli', 'codex-cli', 'deepseek-harness', 'pi'] as const) {
      const html = hint(runtimeKind, 'windows-x64')
      expect(html).toContain('打开官方安装指南')
      expect(html).toContain('按官方指南安装')
      expect(html).toContain(`data-runtime-install-hint="${runtimeKind}"`)
    }
  })

  it('wraps long hints at 390px without widening the card', () => {
    const css = readFileSync(new URL('./settings-machine.css', import.meta.url), 'utf8')
    const base = css.match(/\.ln-runtime-install-hint\{[^}]*\}/)?.[0] ?? ''
    expect(base).toContain('overflow-wrap:anywhere')
    expect(base).toContain('min-width:0')
    expect(base).toContain('max-width:100%')
    expect(css).toMatch(/\.ln-runtime-install-hint p\{[^}]*overflow-wrap:anywhere[^}]*\}/)
    expect(css).toMatch(/\.ln-runtime-install-hint \.ln-runtime-install-command>code\{[^}]*overflow-wrap:anywhere[^}]*\}/)
    const narrow = css.match(/@media\(max-width:700px\)\{\.ln-runtime-install-hint[^}]*\}/)?.[0] ?? ''
    expect(narrow).toContain('overflow-wrap:anywhere')
  })
})
