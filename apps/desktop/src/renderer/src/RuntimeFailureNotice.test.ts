import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { RuntimeFailureOrigin, RuntimeFailureView } from '@contracts'
import {
  RUNTIME_FAILURE_SOURCE_COPY_KEYS,
  RuntimeFailureNotice,
  redactRuntimeCredentials,
  runtimeFailureMessage,
  runtimeFailureTitle
} from './RuntimeFailureNotice'

function renderFailure(
  failure: RuntimeFailureView,
  presentation: 'default' | 'agent-run' = 'default'
): string {
  return renderToStaticMarkup(createElement(RuntimeFailureNotice, { failure, presentation }))
}

function humanPart(markup: string): string {
  return markup.split('<details')[0]
}

function technicalPart(markup: string): string {
  return markup.slice(markup.indexOf('<details'))
}

describe('RuntimeFailureNotice', () => {
  it.each([
    ['runtime', 'Claude Code 返回错误'],
    ['compatibility', 'Claude Code 与当前 LOOM 版本不兼容'],
    ['environment', 'Claude Code 的本机运行环境不可用'],
    ['unknown', 'Claude Code 未能完成运行']
  ] satisfies Array<[RuntimeFailureOrigin, string]>)(
    'attributes Claude Code %s failures without calling them LOOM internal errors',
    (origin, title) => {
      const failure = runtimeFailure({ origin })
      expect(runtimeFailureTitle(failure)).toBe(title)
      expect(renderFailure(failure)).not.toContain('LOOM 内部错误')
    }
  )

  it('names Antigravity and keeps its provider detail collapsed', () => {
    const failure = runtimeFailure({ runtimeKind: 'antigravity-app' })
    const markup = renderFailure(failure)

    expect(humanPart(markup)).toContain('Antigravity 的账户额度不足')
    expect(humanPart(markup)).toContain('请检查订阅、账单或 Provider 额度，恢复后再重试。')
    expect(humanPart(markup)).not.toContain('请检查 Provider 额度后重试。')
    expect(technicalPart(markup)).toContain('请检查 Provider 额度后重试。')
  })

  it('uses the LOOM internal title only when Core explicitly attributes the origin to LOOM', () => {
    const failure = runtimeFailure({ origin: 'loom' })
    expect(runtimeFailureTitle(failure)).toBe('LOOM 内部错误')
    failure.phase = 'model_catalog'
    failure.code = 'runtime_probe_frame_capacity_exceeded'
    failure.summary = 'LOOM 探测读取容量不足'
    expect(runtimeFailureTitle(failure)).toBe('Claude Code 模型目录暂时不可用')
    const markup = renderFailure(failure)
    expect(humanPart(markup)).toContain('Claude Code 模型目录暂时不可用')
    expect(humanPart(markup)).toContain('LOOM 探测读取容量不足')
    expect(humanPart(markup)).not.toContain('Claude Code 返回错误')
  })

  it.each([
    [
      'runtime_authentication_required',
      'Claude Code 的账号认证未通过',
      '请重新登录 Claude Code，或更新它的访问凭据后重试。'
    ],
    [
      'runtime_permission_denied',
      'Claude Code 的账号没有完成这次操作的权限',
      '请确认这个账号能访问该模型或工作区，或换一个有权限的账号。'
    ],
    [
      'runtime_quota_exceeded',
      'Claude Code 的账户额度不足',
      '请检查订阅、账单或 Provider 额度，恢复后再重试。'
    ],
    [
      'runtime_rate_limited',
      'Claude Code 暂时限制了请求频率',
      '请稍等一会儿再重试，不要连续重发。'
    ],
    [
      'runtime_network_interrupted',
      '与 Claude Code 的连接中断了',
      '请检查网络、代理或 VPN，然后重试。'
    ],
    [
      'runtime_timeout',
      'Claude Code 等待响应超时',
      '请稍后重试；如果反复超时，换一个模型或缩短输入。'
    ],
    [
      'runtime_model_unavailable',
      '所选模型在 Claude Code 上不可用',
      '请换一个模型，或确认这个账号可以访问它。'
    ],
    [
      'runtime_server_overloaded',
      'Claude Code 的服务暂时繁忙',
      '请等一两分钟再重试；这通常不是你的账号问题。'
    ],
    [
      'runtime_provider_error',
      'Claude Code 的 Provider 返回了错误',
      '请稍后重试；如果持续失败，换一个模型或稍后再看 Provider 状态。'
    ]
  ] satisfies Array<[string, string, string]>)(
    'turns %s into what happened plus the next step',
    (code, headline, nextStep) => {
      const failure = runtimeFailure({
        code,
        detail: 'Selected model is at capacity. Please try a different model.'
      })
      const markup = renderFailure(failure)

      expect(humanPart(markup)).toContain(headline)
      expect(humanPart(markup)).toContain(nextStep)
      expect(humanPart(markup)).not.toContain('Selected model is at capacity')
      expect(technicalPart(markup)).toContain('Selected model is at capacity')
      expect(markup).toContain(`aria-label="${headline}"`)
      expect(runtimeFailureMessage(failure)).toBe(`${headline}。${nextStep}`)
    }
  )

  it('keeps the Core summary out of the human headline for a mapped code', () => {
    const markup = renderFailure(runtimeFailure())
    expect(humanPart(markup)).toContain('Claude Code 的账户额度不足')
    expect(humanPart(markup)).not.toContain('模型额度不足')
  })

  it('collapses diagnostics but retains status, model, URL, code and stack', () => {
    const failure = runtimeFailure({
      code: 'runtime_rate_limited',
      phase: 'execution',
      detail: [
        'POST https://api.anthropic.com/v1/messages -> HTTP 429 rate_limit_exceeded (model claude-sonnet-4)',
        'at ClaudeClient.request (/srv/app/client.js:42:13)'
      ].join('\n')
    })
    const markup = renderFailure(failure)
    const technical = technicalPart(markup)

    expect(markup).toContain('<details class="runtime-failure-diagnostics">')
    expect(markup).toContain('<summary>技术诊断（已脱敏）</summary>')
    expect(markup).not.toMatch(/<details[^>]*\sopen(?:=|>)/u)
    expect(humanPart(markup)).not.toContain('HTTP 429')
    expect(technical).toContain('runtime_rate_limited')
    expect(technical).toContain('HTTP 429')
    expect(technical).toContain('claude-sonnet-4')
    expect(technical).toContain('https://api.anthropic.com/v1/messages')
    expect(technical).toContain('/srv/app/client.js:42:13')
    expect(technical).toContain('执行中')
    expect(markup.indexOf('<summary>技术诊断（已脱敏）</summary>')).toBeGreaterThan(markup.indexOf('<strong>'))
  })

  it('renders the same human copy and collapsed diagnostics for AgentRun rows', () => {
    const failure = runtimeFailure({
      code: 'runtime_authentication_required',
      detail: 'Selected model is at capacity. Please try a different model.'
    })
    const markup = renderFailure(failure, 'agent-run')

    expect(markup).toContain('agent-run-runtime-failure')
    expect(humanPart(markup)).toContain('Claude Code 的账号认证未通过')
    expect(humanPart(markup)).toContain('请重新登录 Claude Code，或更新它的访问凭据后重试。')
    expect(humanPart(markup)).not.toContain('Selected model is at capacity')
    expect(technicalPart(markup)).toContain('Selected model is at capacity')
    expect(markup).toContain('aria-label="Claude Code 的账号认证未通过"')
    expect(markup).toContain('role="status"')
  })

  it('keeps the Core summary readable when the code is not mapped', () => {
    const failure = runtimeFailure({
      code: 'runtime_not_configured',
      summary: 'Claude Code 还没有可用的模型连接。',
      detail: null
    })

    expect(runtimeFailureMessage(failure)).toBe('Claude Code 还没有可用的模型连接。')
    const markup = renderFailure(failure)
    expect(humanPart(markup)).toContain('Claude Code 返回错误')
    expect(humanPart(markup)).toContain('Claude Code 还没有可用的模型连接。')
    expect(technicalPart(markup)).toContain('runtime_not_configured')
  })

  it('never uses provider detail as the AgentRun message', () => {
    expect(runtimeFailureMessage(runtimeFailure({
      code: 'runtime_model_unavailable',
      detail: 'Selected model is at capacity. Please try a different model.'
    }))).toBe('所选模型在 Claude Code 上不可用。请换一个模型，或确认这个账号可以访问它。')
    expect(runtimeFailureMessage(runtimeFailure({
      code: 'runtime_not_configured',
      summary: 'Claude Code 还没有可用的模型连接。',
      detail: 'HTTP 500 hidden provider body'
    }))).toBe('Claude Code 还没有可用的模型连接。')
  })

  it('falls back to the readable summary for inherited object keys', () => {
    const failure = runtimeFailure({
      code: '__proto__',
      summary: 'Claude Code 还没有可用的模型连接。'
    })
    const markup = renderFailure(failure)

    expect(humanPart(markup)).toContain('Claude Code 还没有可用的模型连接。')
    expect(technicalPart(markup)).toContain('__proto__')
  })

  it('removes credential forms from diagnostics while keeping technical evidence', () => {
    const secret = 'sk-ant-oat01-super-secret-value'
    const github = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl'
    const failure = runtimeFailure({
      code: 'runtime_authentication_required',
      detail: [
        'HTTP 401 invalid_api_key for model claude-sonnet-4',
        `Authorization: Bearer ${secret}`,
        'api_key=plain-secret-value',
        `github token ${github}`,
        `jwt ${jwt}`,
        'at ClaudeClient.request (/srv/app/client.js:42:13)'
      ].join('\n')
    })
    const markup = renderFailure(failure)

    expect(markup).not.toContain(secret)
    expect(markup).not.toContain('plain-secret-value')
    expect(markup).not.toContain(github)
    expect(markup).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(markup).toContain('[redacted]')
    expect(markup).toContain('HTTP 401')
    expect(markup).toContain('claude-sonnet-4')
    expect(markup).toContain('/srv/app/client.js:42:13')
  })

  it('masks credentials that reach the human headline through a fallback summary', () => {
    const failure = runtimeFailure({
      code: 'runtime_not_configured',
      summary: '连接失败 Authorization: Bearer sk-ant-summary-secret',
      detail: null
    })
    const markup = renderFailure(failure)

    expect(markup).not.toContain('sk-ant-summary-secret')
    expect(humanPart(markup)).toContain('[redacted]')
    expect(markup).toContain('aria-label="Claude Code 返回错误"')
  })

  it('keeps the left separator and rejects embedded matches without lookbehind', () => {
    const github = 'ghp_abcdefghijklmnop'
    const jwt = 'eyJabcdefgh.abcdefgh.abcdefgh'
    expect(redactRuntimeCredentials(`${github},${github} (${jwt})`)).toBe('[redacted],[redacted] ([redacted])')
    expect(redactRuntimeCredentials(`${jwt} / ${jwt}`)).toBe('[redacted] / [redacted]')
    expect(redactRuntimeCredentials(`x${github} _${jwt} -${jwt}`)).toBe(`x${github} _${jwt} -${jwt}`)
  })

  it('keeps stable error codes and prose that only look like credential markers', () => {
    const text = 'HTTP 500 provider_error token_expired session_timeout; retry after 30s'
    expect(redactRuntimeCredentials(text)).toBe(text)
    expect(redactRuntimeCredentials('api_key: xyz')).toContain('[redacted]')
  })

  it('exports the exact new English-catalog keys A3 must append', () => {
    const source = readFileSync(new URL('./RuntimeFailureNotice.tsx', import.meta.url), 'utf8')

    expect(RUNTIME_FAILURE_SOURCE_COPY_KEYS).toHaveLength(23)
    expect(new Set(RUNTIME_FAILURE_SOURCE_COPY_KEYS).size).toBe(RUNTIME_FAILURE_SOURCE_COPY_KEYS.length)
    for (const key of RUNTIME_FAILURE_SOURCE_COPY_KEYS) {
      expect(source).toContain(`uiAttribute('${key}'`)
    }
  })
})

function runtimeFailure(over: Partial<RuntimeFailureView> = {}): RuntimeFailureView {
  return {
    runtimeKind: 'claude-code-cli',
    origin: 'runtime',
    phase: 'terminal',
    code: 'runtime_quota_exceeded',
    summary: '模型额度不足',
    detail: '请检查 Provider 额度后重试。',
    retryable: false,
    ...over
  }
}
