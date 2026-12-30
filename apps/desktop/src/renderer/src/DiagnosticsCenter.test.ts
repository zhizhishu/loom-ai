// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { DiagnosticCheck } from '@contracts'
import { ThreadClientProvider, type ThreadClient } from './camp-client'
import { LegacyEnvironmentIssue } from './LegacyEnvironmentIssue'
import { safeErrorText } from './runtime-error-log'
import {
  DiagnosticsCenter,
  DiagnosticsOverview,
  RecentErrors,
  DiagnosticIssue,
  DiagnosticResultRow,
  diagnosticClipboardText,
  diagnosticActionForCheck,
  diagnosticCheckDetail,
  diagnosticChecksForFilter,
  diagnosticIssueCopy
} from './DiagnosticsCenter'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const testClient = {
  request: async () => { throw new Error('DiagnosticsCenter test client must not send requests') }
} as unknown as ThreadClient
const renderWithClient = (children: ReactNode): string => renderToStaticMarkup(
  createElement(ThreadClientProvider, { client: testClient, children })
)

const observedAt = '2026-08-09T08:00:00Z'

function check(overrides: Partial<DiagnosticCheck>): DiagnosticCheck {
  return {
    id: 'core',
    group: 'local_dependencies',
    subjectKind: 'core',
    subjectId: null,
    label: 'LOOM service',
    status: 'ok',
    code: 'core_ready',
    detail: 'Core is available.',
    observedAt,
    stale: false,
    facts: [],
    ...overrides
  }
}

describe('DiagnosticsCenter projections', () => {
  it('keeps the production actions inside the native settings composition', () => {
    const markup = renderWithClient(createElement(DiagnosticsCenter, { onNavigate: () => undefined }))
    // 分区标题由设置页画；本区的层级/动作/加载态全部由 loom-native 原语给出。
    expect(markup).not.toContain('settings-page-heading')
    expect(markup).not.toContain('<h1')
    expect(markup).toContain('aria-labelledby="diagnostics-summary"')
    expect(markup).toMatch(/<h2[^>]*id="diagnostics-summary"[^>]*>健康总览<\/h2>/)
    expect(markup).toContain('class="ln-settings-section-title"')
    expect(markup).toContain('健康总览')
    expect(markup).toContain('class="ln-settings-section-action"')
    expect(markup).toMatch(/class="ln-action is-primary" type="button"[^>]*>重新检测</)
    expect(markup).toMatch(/disabled[^>]*>复制排障摘要</)
    expect(markup).toMatch(/>导出诊断包<.*>复制排障摘要<.*>重新检测</)
    expect(markup).toContain('data-loading-placeholder="" role="status" aria-label="正在读取诊断结果"')
  })

  it('shows measured disk space, never invents capacity, and distinguishes low space from read-only', () => {
    function render(facts: DiagnosticCheck['facts']) {
      return renderToStaticMarkup(createElement(DiagnosticsOverview, { report: {
        schemaVersion: 1, checkedAt: observedAt, summary: { ok: 0, attention: 1, unknown: 0 },
        checks: [check({ id: 'data-directory', code: 'data_directory_low_space', status: 'attention', facts })]
      } }))
    }
    const html = render([{ key: 'freeBytes', value: '5000000000' }, { key: 'totalBytes', value: '100000000000' }])
    for (const label of ['LOOM 服务', '数据库完整性', '数据目录与磁盘', 'AI 引擎与扩展']) expect(html).toContain(label)
    expect(html).toContain('可用 5 GB / 共 100 GB')
    expect(html).toContain('可用空间不足 10%')
    expect(html).toMatch(/<progress[^>]*aria-label="磁盘已用空间"/)
    expect(html).toContain('value="95000000000"')
    expect(html).toContain('max="100000000000"')
    expect(render([])).not.toContain('<progress')
  })

  it('copies every check, original detail and all facts including paths verbatim', () => {
    const checks = [
      check({ facts: [{ key: 'version', value: '0.4.1' }] }),
      check({ id: 'data-directory', label: '数据目录', status: 'unknown', code: 'not_ready',
        detail: 'line one\nline two', facts: [
          { key: 'path', value: 'C:\\Users\\example\\LOOM' }, { key: 'freeBytes', value: '1234567890' }
        ] })
    ]
    const text = diagnosticClipboardText({
      schemaVersion: 1, checkedAt: observedAt, summary: { ok: 1, attention: 0, unknown: 1 }, checks
    })
    expect(text).toContain(observedAt)
    expect(text).toContain('1 项正常，0 项需要处理，1 项暂时无法确认。')
    for (const check of checks) {
      for (const raw of [check.label, check.status, check.code, check.detail]) expect(text).toContain(raw)
      for (const fact of check.facts) expect(text).toContain(`${fact.key}: ${fact.value}`)
    }
  })

  it('offers only explicitly supported next steps', () => {
    expect(diagnosticActionForCheck(check({
      id: 'legacy-skill-entries',
      group: 'managed_content',
      status: 'attention',
      code: 'legacy_skill_entries_recorded',
      facts: [{ key: 'entryCount', value: '24' }]
    }))).toEqual({ kind: 'cleanup_legacy_skill', label: '清理旧入口' })

    expect(diagnosticIssueCopy(check({
      id: 'legacy-skill-entries',
      group: 'managed_content',
      status: 'attention',
      code: 'legacy_skill_entries_recorded',
      facts: [{ key: 'entryCount', value: '24' }]
    }))).toEqual({
      title: '有旧技能入口可清理',
      reason: '这些入口来自旧版 LOOM',
      impact: '正在使用或来源不明的入口会保留'
    })

    expect(diagnosticActionForCheck(check({
      id: 'legacy-skill-entries',
      group: 'managed_content',
      status: 'ok',
      code: 'legacy_skill_entries_clear'
    }))).toBeNull()

    expect(diagnosticActionForCheck(check({
      id: 'mcp-config',
      group: 'managed_content',
      status: 'attention',
      code: 'mcp_config_permissions_too_broad'
    }))).toEqual({ kind: 'repair_mcp', label: '修复权限' })

    expect(diagnosticActionForCheck(check({
      id: 'database',
      status: 'attention',
      code: 'database_integrity_issue'
    }))).toEqual({ kind: 'export', label: '导出诊断包' })
    expect(diagnosticActionForCheck(check({
      id: 'database',
      status: 'unknown',
      code: 'database_quick_check_failed'
    }))).toEqual({ kind: 'export', label: '导出诊断包' })
  })

  it('separates unavailable and inconclusive Runtime actions', () => {
    const runtime = {
      id: 'runtime:codex-cli',
      group: 'agent_runtimes' as const,
      subjectKind: 'runtime',
      subjectId: 'codex-cli',
      label: 'Codex CLI'
    }
    expect(diagnosticActionForCheck(check({
      ...runtime,
      status: 'attention',
      code: 'runtime_missing'
    }))).toEqual({
      kind: 'open_runtime',
      label: '前往 AI 引擎',
      runtimeKind: 'codex-cli'
    })
    expect(diagnosticActionForCheck(check({
      ...runtime,
      status: 'unknown',
      code: 'runtime_check_incomplete'
    }))).toEqual({
      kind: 'retry_runtime',
      label: '重新检测',
      runtimeKind: 'codex-cli'
    })
  })

  it('does not turn an unused missing Runtime into an issue', () => {
    const unused = check({
      id: 'runtime:gemini-cli',
      group: 'agent_runtimes',
      subjectKind: 'runtime',
      subjectId: 'gemini-cli',
      label: 'Gemini CLI',
      status: 'ok',
      code: 'runtime_not_in_use',
      facts: [{ key: 'availabilityStatus', value: 'missing' }]
    })
    expect(diagnosticActionForCheck(unused)).toBeNull()
    expect(diagnosticCheckDetail(unused)).toBe('暂未使用')
  })

  it('shows a single runtime status followed by the version or an actionable reason', () => {
    const pi = check({
      id: 'runtime:pi', group: 'agent_runtimes', subjectKind: 'runtime', subjectId: 'pi',
      status: 'unknown', code: 'runtime_check_incomplete',
      facts: [{ key: 'reportedVersion', value: '1.8.0' }]
    })
    expect(diagnosticCheckDetail(pi)).toBe('版本 1.8.0')
    expect(diagnosticCheckDetail({ ...pi, facts: [] })).toContain('重新检测')
    expect(diagnosticCheckDetail({ ...pi, status: 'attention', code: 'runtime_missing' }))
      .toContain('找不到所选的 AI 引擎 · 版本 1.8.0')
    expect(diagnosticCheckDetail({ ...pi, status: 'ok', code: 'runtime_bundled_ready' }))
      .toBe('内置引擎已就绪 · 版本 1.8.0')
  })

  it('counts the four product engines, extensions and only selected legacy engines', () => {
    const checks = ['pi', 'claude-code-cli', 'codex-cli', 'deepseek-harness', 'copilot-cli', 'opencode-cli']
      .map(subjectId => check({
        id: 'runtime:' + subjectId, subjectKind: 'runtime', group: 'agent_runtimes', subjectId,
        facts: [{ key: 'usedByMemberCount', value: '0' }]
      }))
    const render = () => renderToStaticMarkup(createElement(DiagnosticsOverview, { report: {
      schemaVersion: 1, checkedAt: observedAt, checks, summary: { ok: 6, attention: 0, unknown: 0 }
    } }))
    expect(render()).toContain('4 项正常，0 项需要处理，0 项暂时无法确认')
    checks.push(check({
      id: 'runtime:trae-cn-cli', subjectKind: 'runtime', group: 'agent_runtimes', subjectId: 'trae-cn-cli',
      status: 'attention', facts: [{ key: 'usedByMemberCount', value: '1' }]
    }), check({ id: 'mcp-config', group: 'managed_content', status: 'unknown' }))
    expect(render()).toContain('4 项正常，1 项需要处理，1 项暂时无法确认')
  })

  it('expands recent errors and copies both local sources without leaking credentials', () => {
    const crash = check({
      id: 'recent-errors', subjectKind: 'crash_log', status: 'attention', code: 'recent_errors',
      facts: [{ key: observedAt, value: 'loom-host · panic · main.rs:7:2\nworker' }]
    })
    const errors = [{
      time: observedAt, kind: 'error' as const,
      message: safeErrorText('failed: Bearer tiny'), stack: safeErrorText('view.ts:4:2\ntoken=hidden')
    }]
    const html = renderToStaticMarkup(createElement(RecentErrors, { check: crash, errors }))
    expect(html).toContain('最近错误与崩溃日志')
    expect(html).toMatch(/<details[^>]*open/)
    expect(html).toContain('<span class="ln-error-count">2</span>')
    expect(html).toContain('<strong>loom-host</strong>')
    expect(html).toContain('<strong>界面</strong>')
    expect(html).toContain('<p>panic · main.rs:7:2</p>')
    expect(html).toContain('<details class="ln-error-trace"><summary>技术细节</summary><code>worker</code>')
    const text = diagnosticClipboardText({
      schemaVersion: 1, checkedAt: observedAt, checks: [crash], summary: { ok: 0, attention: 1, unknown: 0 }
    }, errors)
    for (const result of [html, text]) {
      expect(result).toContain('main.rs:7:2')
      expect(result).toContain('view.ts:4:2')
      expect(result).toContain('[REDACTED]')
      expect(result).not.toMatch(/tiny|hidden/)
    }
    const clear = renderToStaticMarkup(createElement(RecentErrors, {
      check: { ...crash, status: 'ok', facts: [] }, errors: []
    }))
    expect(clear).toContain('最近没有崩溃或致命错误')
    expect(clear).not.toContain('<details')
  })

  it('keeps separators in interface messages and only offers a disclosure for a trace', () => {
    const html = renderToStaticMarkup(createElement(RecentErrors, {
      check: check({ id: 'recent-errors', facts: [{ key: observedAt, value: 'Older message' }] }),
      errors: [{ time: '2026-08-09T09:00:00Z', kind: 'error' as const, message: 'Save · disconnected', stack: '' }]
    }))
    expect(html).toContain('<p>Save · disconnected</p>')
    expect(html).toContain('<p>Older message</p>')
    expect(html.indexOf('Save · disconnected')).toBeLessThan(html.indexOf('Older message'))
    expect(html).not.toContain('技术细节')
  })

  it('explains what marking old variables does and keeps their values closed by default', () => {
    const render = (status: DiagnosticCheck['status']) => renderWithClient(createElement(LegacyEnvironmentIssue, {
      check: check({ subjectKind: 'legacy_runtime_environment', subjectId: 'codex-cli', status,
        facts: [{ key: 'variableCount', value: '3' }] }),
      disabled: false,
      onHandled: async () => {}
    }))
    const pending = render('attention')
    expect(pending).toContain('已停用 3 个旧变量')
    expect(pending).toContain('标记已处理不会自动迁移变量，也不会删除原值')
    expect(pending).toContain('>标记已处理</button>')
    expect(pending).not.toContain('<textarea')
    const reviewed = render('ok')
    expect(reviewed).toContain('已保留 3 个旧变量，随时可以查看')
    expect(reviewed).not.toContain('>标记已处理</button>')
    expect(reviewed).not.toContain('<textarea')
  })

  it('keeps row controls fixed and opens technical details as a full-width block below them', () => {
    const issue = check({
      id: 'mcp-config', group: 'managed_content', status: 'attention', code: 'mcp_config_permissions_too_broad',
      detail: '权限过宽', facts: [{ key: 'path', value: 'C:\\Users\\example\\' + 'x'.repeat(120) }]
    })
    const html = renderToStaticMarkup(createElement(DiagnosticIssue, {
      check: issue,
      action: { kind: 'repair_mcp', label: '修复权限' },
      busy: false, disabled: false, onAction() {}, legacyCleanupResult: null
    }))
    const control = html.indexOf('ln-settings-row-control')
    const toggle = html.indexOf('aria-controls=')
    expect(html).toMatch(/<button type="button" class="ln-action" aria-expanded="false" aria-controls="([^"]+)">/)
    const id = html.match(/aria-controls="([^"]+)"/)?.[1]
    expect(id).toBeTruthy()
    expect(control).toBeGreaterThan(-1)
    expect(toggle).toBeGreaterThan(control)
    expect(html).toContain('<span>技术细节</span></button>')
    expect(html).toMatch(/<svg[^>]*width="14"[^>]*height="14"/)
    // 详情是行的独立子块，不在右侧控件容器里；开合不会推动图标、导出与按钮。
    expect(html).toContain(`</button></div><div id="${id}" class="ln-native-source diagnostics-details" hidden="">`)
    expect(html).toContain('ln-diag-status-icon')
    for (const copy of ['修复权限', 'mcp_config_permissions_too_broad', '检查详情：', issue.detail]) expect(html).toContain(copy)
  })

  it('keeps each row independently expandable and preserves the existing hidden-details cases', () => {
    const issue = check({ id: 'mcp-config', group: 'managed_content', status: 'attention', code: 'mcp_config_permissions_too_broad' })
    const html = renderToStaticMarkup(createElement('div', null,
      createElement(DiagnosticIssue, { check: issue, action: null, busy: false, disabled: false, onAction() {}, legacyCleanupResult: null }),
      createElement(DiagnosticResultRow, { check: issue, disabled: false, busy: false, onAction() {} })
    ))
    const ids = [...html.matchAll(/aria-controls="([^"]+)"/g)].map(match => match[1])
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(2)
    const legacy = renderToStaticMarkup(createElement(DiagnosticIssue, {
      check: check({ id: 'legacy-skill-entries', group: 'managed_content', status: 'attention', code: 'legacy_skill_entries_recorded' }),
      action: null, busy: false, disabled: false, onAction() {}, legacyCleanupResult: null
    }))
    expect(legacy).not.toContain('技术细节')
    const recent = renderToStaticMarkup(createElement(DiagnosticResultRow, {
      check: check({ id: 'recent-errors', subjectKind: 'crash_log', status: 'ok', code: 'recent_errors' }),
      disabled: false, busy: false, onAction() {}
    }))
    expect(recent).not.toContain('技术细节')
  })

  it('toggles one row from a real DOM click and keeps its button, focus and icon box stable', async () => {
    const issueA = check({
      id: 'mcp-config', group: 'managed_content', status: 'attention', code: 'mcp_config_permissions_too_broad',
      detail: '权限过宽', facts: [{ key: 'path', value: 'C:\\Users\\example\\' + 'x'.repeat(120) }]
    })
    const issueB = check({ id: 'data-directory', group: 'local_dependencies', status: 'attention', code: 'data_directory_unwritable', detail: '无法写入' })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement('div', null,
          createElement(DiagnosticIssue, { check: issueA, action: { kind: 'repair_mcp', label: '修复权限' }, busy: false, disabled: false, onAction() {}, legacyCleanupResult: null }),
          createElement(DiagnosticIssue, { check: issueB, action: { kind: 'export', label: '导出诊断包' }, busy: false, disabled: false, onAction() {}, legacyCleanupResult: null })
        ))
      })
      const toggles = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).filter(button => button.textContent?.includes('技术细节'))
      expect(toggles).toHaveLength(2)
      const [first, second] = toggles
      const action = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent === '修复权限')!
      expect(first.tagName).toBe('BUTTON')
      expect(first.type).toBe('button')
      const firstId = first.getAttribute('aria-controls')!
      const secondId = second.getAttribute('aria-controls')!
      expect(firstId).not.toBe(secondId)
      const firstPanel = document.getElementById(firstId) as HTMLElement
      const secondPanel = document.getElementById(secondId) as HTMLElement
      expect(firstPanel.hidden).toBe(true)
      expect(secondPanel.hidden).toBe(true)
      expect(firstPanel.closest('.ln-settings-row-control')).toBeNull()
      expect(first.closest('.ln-settings-row-control')?.nextElementSibling).toBe(firstPanel)
      expect(first.querySelector('svg')?.getAttribute('width')).toBe('14')
      expect(first.querySelector('svg')?.getAttribute('height')).toBe('14')
      const closedIcon = first.querySelector('svg')?.querySelector('path')?.getAttribute('d')
      first.focus()
      expect(document.activeElement).toBe(first)
      await act(async () => { first.click() })
      expect(host.querySelector(`button[aria-controls="${firstId}"]`)).toBe(first)
      expect(document.activeElement).toBe(first)
      expect(first.getAttribute('aria-expanded')).toBe('true')
      expect(firstPanel.hidden).toBe(false)
      expect(action.nextElementSibling).toBe(first)
      expect(first.querySelector('svg')?.getAttribute('width')).toBe('14')
      expect(first.querySelector('svg')?.getAttribute('height')).toBe('14')
      expect(first.querySelector('svg')?.querySelector('path')?.getAttribute('d')).not.toBe(closedIcon)
      expect(second.getAttribute('aria-expanded')).toBe('false')
      expect(secondPanel.hidden).toBe(true)
      await act(async () => { first.click() })
      expect(host.querySelector(`button[aria-controls="${firstId}"]`)).toBe(first)
      expect(document.activeElement).toBe(first)
      expect(first.getAttribute('aria-expanded')).toBe('false')
      expect(firstPanel.hidden).toBe(true)
      expect(first.querySelector('svg')?.querySelector('path')?.getAttribute('d')).toBe(closedIcon)
      second.focus()
      await act(async () => { second.click() })
      expect(document.activeElement).toBe(second)
      expect(second.getAttribute('aria-expanded')).toBe('true')
      expect(secondPanel.hidden).toBe(false)
      expect(first.getAttribute('aria-expanded')).toBe('false')
      expect(firstPanel.hidden).toBe(true)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })

  it('keeps diagnostic details full-width below the row with right-aligned actions and no stale summary branches', () => {
    const css = readFileSync(resolve(process.cwd(), 'apps/desktop/src/renderer/src/diagnostics-avatar.css'), 'utf8')
    expect(css).not.toMatch(/\.ln-settings-row-control:has\(/)
    expect(css).not.toContain('.diagnostics-details > summary')
    expect(css).not.toContain('.diagnostics-details summary')
    expect(css).not.toMatch(/diagnostics-details[^\n{]*\[open\]/)
    expect(css).toMatch(/\.ln-diagnostics \.diagnostics-details\s*\{[^}]*flex:\s*1 1 100%[^}]*min-width:\s*0/)
    expect(css).toMatch(/\.ln-diagnostics \.diagnostics-details\s*\{[^}]*overflow-wrap:\s*anywhere/)
    expect(css).toMatch(/\.ln-diagnostics \.ln-settings-row-control\s*\{[^}]*margin-inline-start:\s*auto/)
    expect(css).toMatch(/\.ln-diagnostics \.ln-settings-row-control\s*\{[^}]*justify-content:\s*flex-end/)
    expect(css).toContain(':is(.ln-recent-errors, .ln-error-trace) > summary')
  })

  it('filters unknown separately from actionable issues', () => {
    const checks = [
      check({ id: 'ok', status: 'ok' }),
      check({ id: 'attention', status: 'attention' }),
      check({ id: 'unknown', status: 'unknown' })
    ]
    expect(diagnosticChecksForFilter(checks, 'attention').map(({ id }) => id)).toEqual(['attention'])
    expect(diagnosticChecksForFilter(checks, 'unknown').map(({ id }) => id)).toEqual(['unknown'])
    expect(diagnosticChecksForFilter(checks, 'all')).toHaveLength(3)
  })
})
