import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { DiagnosticCheck } from '@contracts'
import { safeErrorText } from './runtime-error-log'
import {
  DiagnosticsCenter,
  DiagnosticsOverview,
  RecentErrors,
  diagnosticClipboardText,
  diagnosticActionForCheck,
  diagnosticCheckDetail,
  diagnosticChecksForFilter,
  diagnosticIssueCopy
} from './DiagnosticsCenter'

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
    const markup = renderToStaticMarkup(createElement(DiagnosticsCenter, { onNavigate: () => undefined }))
    // 分区标题由设置页画；本区的层级/动作/加载态全部由 loom-native 原语给出。
    expect(markup).not.toContain('settings-page-heading')
    expect(markup).not.toContain('<h1')
    expect(markup).toContain('class="ln-settings-section" aria-labelledby="diagnostics-summary"')
    expect(markup).toContain('class="ln-settings-section-title"')
    expect(markup).toContain('健康总览')
    expect(markup).toContain('class="ln-settings-section-action"')
    expect(markup).toMatch(/class="ln-action is-primary" type="button"[^>]*>重新检测</)
    expect(markup).toMatch(/disabled[^>]*>复制排障摘要</)
    expect(markup).toContain('导出诊断包')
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
    for (const label of ['服务核心状态', '数据库完整性', '数据目录与磁盘空间', 'AI 引擎与扩展']) expect(html).toContain(label)
    expect(html).toContain('可用 5 GB / 共 100 GB')
    expect(html).toContain('可用空间不足 10%')
    expect(html).toContain('<progress')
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
    }))).toEqual({ kind: 'cleanup_legacy_skill', label: '清理旧版残留技能入口' })

    expect(diagnosticIssueCopy(check({
      id: 'legacy-skill-entries',
      group: 'managed_content',
      status: 'attention',
      code: 'legacy_skill_entries_recorded',
      facts: [{ key: 'entryCount', value: '24' }]
    }))).toEqual({
      title: '旧版残留技能入口待清理',
      reason: '项目中还留有旧版技能入口。',
      impact: '会跳过使用中或来源不明的入口。'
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
      .toContain('找不到所选的 AI 引擎。 · 版本 1.8.0')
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
    expect(render()).toContain('4 项正常，0 项需要处理，0 项暂时无法确认。')
    checks.push(check({
      id: 'runtime:trae-cn-cli', subjectKind: 'runtime', group: 'agent_runtimes', subjectId: 'trae-cn-cli',
      status: 'attention', facts: [{ key: 'usedByMemberCount', value: '1' }]
    }), check({ id: 'mcp-config', group: 'managed_content', status: 'unknown' }))
    expect(render()).toContain('4 项正常，1 项需要处理，1 项暂时无法确认。')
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
    expect(clear).toContain('近期无崩溃或致命错误')
    expect(clear).not.toContain('<details')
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
