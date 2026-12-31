import './runtime-failure-notice.css'
import type { RuntimeFailureView } from '@contracts'
import { uiAttribute } from './interface-language'
import { adapterLabel } from './runtime-products'

/**
 * New Chinese source keys this component needs in `locales/en.json` for A3. Keys that
 * already exist are reused instead: `诊断代码`, `阶段`, `AI 引擎`, `执行中`, `结束`,
 * `未知`, `未知智能体`, `{0} 返回错误`, `{0} 模型目录暂时不可用`,
 * `{0} 与当前 LOOM 版本不兼容`, `{0} 的本机运行环境不可用`, `{0} 未能完成运行`.
 *
 * The English targets are listed in the dispatch handoff; this array only keeps the
 * source list mechanically extractable without a second module.
 */
export const RUNTIME_FAILURE_SOURCE_COPY_KEYS = [
  '{0} 的账号认证未通过',
  '请重新登录 {0}，或更新它的访问凭据后重试。',
  '{0} 的账号没有完成这次操作的权限',
  '请确认这个账号能访问该模型或工作区，或换一个有权限的账号。',
  '{0} 的账户额度不足',
  '请检查订阅、账单或 Provider 额度，恢复后再重试。',
  '{0} 暂时限制了请求频率',
  '请稍等一会儿再重试，不要连续重发。',
  '与 {0} 的连接中断了',
  '请检查网络、代理或 VPN，然后重试。',
  '{0} 等待响应超时',
  '请稍后重试；如果反复超时，换一个模型或缩短输入。',
  '所选模型在 {0} 上不可用',
  '请换一个模型，或确认这个账号可以访问它。',
  '{0} 的服务暂时繁忙',
  '请等一两分钟再重试；这通常不是你的账号问题。',
  '{0} 的 Provider 返回了错误',
  '请稍后重试；如果持续失败，换一个模型或稍后再看 Provider 状态。',
  '技术诊断（已脱敏）',
  '启动',
  '认证',
  '模型目录',
  'LOOM 内部错误'
] as const

export function runtimeFailureTitle(failure: RuntimeFailureView): string {
  const runtimeLabel = publicRuntimeLabel(failure.runtimeKind)
  if (failure.phase === 'model_catalog') {
    return uiAttribute('{0} 模型目录暂时不可用', String(runtimeLabel))
  }
  const titles: Record<RuntimeFailureView['origin'], string> = {
    runtime: uiAttribute('{0} 返回错误', String(runtimeLabel)),
    compatibility: uiAttribute('{0} 与当前 LOOM 版本不兼容', String(runtimeLabel)),
    environment: uiAttribute('{0} 的本机运行环境不可用', String(runtimeLabel)),
    loom: uiAttribute('LOOM 内部错误'),
    unknown: uiAttribute('{0} 未能完成运行', String(runtimeLabel))
  }
  const title = titles[failure.origin]
  return typeof title === 'string' ? title : uiAttribute('{0} 未能完成运行', String(runtimeLabel))
}

type RuntimeFailureGuidance = { headline: string; nextStep: string }

/**
 * One stable Core code owns the user-facing words, following Mikka
 * `docs/design/decisions/2026-11-05-0330-error-causes.md`: what happened first,
 * then the next step. Raw provider prose never becomes the headline; it stays
 * under the collapsed diagnostics.
 */
const RUNTIME_FAILURE_GUIDANCE: Partial<Record<string, (runtimeLabel: string) => RuntimeFailureGuidance>> = {
  runtime_executable_unavailable: runtimeLabel => ({
    headline: uiAttribute('找不到可用的 {0} 程序', runtimeLabel),
    nextStep: uiAttribute('请在「AI 引擎」里重新发现程序，或在连接设置里指定路径。')
  }),
  runtime_executable_fingerprint_changed: runtimeLabel => ({
    headline: uiAttribute('{0} 的程序文件变了', runtimeLabel),
    nextStep: uiAttribute('如果刚刚更新过，请在「AI 引擎」里重新检查。否则请先确认程序来源。')
  }),
  runtime_authentication_required: runtimeLabel => ({
    headline: uiAttribute('{0} 的账号认证未通过', runtimeLabel),
    nextStep: uiAttribute('请重新登录 {0}，或更新它的访问凭据后重试。', runtimeLabel)
  }),
  runtime_permission_denied: runtimeLabel => ({
    headline: uiAttribute('{0} 的账号没有完成这次操作的权限', runtimeLabel),
    nextStep: uiAttribute('请确认这个账号能访问该模型或工作区，或换一个有权限的账号。')
  }),
  runtime_quota_exceeded: runtimeLabel => ({
    headline: uiAttribute('{0} 的账户额度不足', runtimeLabel),
    nextStep: uiAttribute('请检查订阅、账单或 Provider 额度，恢复后再重试。')
  }),
  runtime_rate_limited: runtimeLabel => ({
    headline: uiAttribute('{0} 暂时限制了请求频率', runtimeLabel),
    nextStep: uiAttribute('请稍等一会儿再重试，不要连续重发。')
  }),
  runtime_network_interrupted: runtimeLabel => ({
    headline: uiAttribute('与 {0} 的连接中断了', runtimeLabel),
    nextStep: uiAttribute('请检查网络、代理或 VPN，然后重试。')
  }),
  runtime_timeout: runtimeLabel => ({
    headline: uiAttribute('{0} 等待响应超时', runtimeLabel),
    nextStep: uiAttribute('请稍后重试；如果反复超时，换一个模型或缩短输入。')
  }),
  runtime_model_unavailable: runtimeLabel => ({
    headline: uiAttribute('所选模型在 {0} 上不可用', runtimeLabel),
    nextStep: uiAttribute('请换一个模型，或确认这个账号可以访问它。')
  }),
  runtime_server_overloaded: runtimeLabel => ({
    headline: uiAttribute('{0} 的服务暂时繁忙', runtimeLabel),
    nextStep: uiAttribute('请等一两分钟再重试；这通常不是你的账号问题。')
  }),
  runtime_provider_error: runtimeLabel => ({
    headline: uiAttribute('{0} 的 Provider 返回了错误', runtimeLabel),
    nextStep: uiAttribute('请稍后重试；如果持续失败，换一个模型或稍后再看 Provider 状态。')
  })
}

/**
 * Full human-readable failure notice. The live AgentRun surfaces currently consume
 * `runtimeFailureMessage()` only (`ConversationView.RunFailure`, `RunningActivity`),
 * where it supplies the same what-happened plus next-step sentence; mounting this
 * component there is the remaining integration step.
 */
export function RuntimeFailureNotice({
  failure,
  presentation = 'default'
}: {
  failure: RuntimeFailureView
  presentation?: 'default' | 'agent-run'
}): React.JSX.Element {
  const guidance = runtimeFailureGuidance(failure)
  const title = guidance?.headline ?? runtimeFailureTitle(failure)
  const body = guidance?.nextStep ?? readableRuntimeSummary(failure)
  const diagnostics = (
    <RuntimeFailureDiagnostics
      failure={failure}
      className={presentation === 'agent-run' ? 'runtime-failure-diagnostics ln-run-failure-code' : 'runtime-failure-diagnostics'}
    />
  )
  if (presentation === 'agent-run') {
    return (
      <section
        className="runtime-failure-notice agent-run-runtime-failure"
        aria-label={title}
        role="status"
      >
        <p className="runtime-failure-reason ln-run-failure-reason">{title}</p>
        {body.length > 0 && body !== title && <p className="runtime-failure-next-step">{body}</p>}
        {diagnostics}
      </section>
    )
  }
  return (
    <section
      className={`runtime-failure-notice origin-${failure.origin}`}
      aria-label={title}
      role="status"
    >
      <strong>{title}</strong>
      {body.length > 0 && body !== title && <p className="runtime-failure-next-step">{body}</p>}
      {diagnostics}
    </section>
  )
}

export function runtimeFailureMessage(failure: RuntimeFailureView): string {
  const guidance = runtimeFailureGuidance(failure)
  if (!guidance) return readableRuntimeSummary(failure)
  const separator = /[。！？；]$/u.test(guidance.headline) ? '' : '。'
  return `${guidance.headline}${separator}${guidance.nextStep}`
}

function RuntimeFailureDiagnostics({
  failure,
  className = 'runtime-failure-diagnostics'
}: {
  failure: RuntimeFailureView
  className?: string
}): React.JSX.Element {
  const detailLines = readableRuntimeDetail(failure)
    .split('\n')
    .filter(line => line.trim().length > 0)
  return (
    <details className={className}>
      <summary>{uiAttribute('技术诊断（已脱敏）')}</summary>
      <dl className="runtime-failure-facts">
        <dt>{uiAttribute('诊断代码')}</dt>
        <dd><code>{readableDiagnosticCode(failure.code)}</code></dd>
        <dt>{uiAttribute('阶段')}</dt>
        <dd>{runtimeFailurePhaseLabel(failure.phase)}</dd>
        <dt>{uiAttribute('AI 引擎')}</dt>
        <dd>{publicRuntimeLabel(failure.runtimeKind)}</dd>
      </dl>
      {detailLines.map((line, index) => (
        <p className="runtime-failure-detail" key={`runtime-failure-detail-${index}`}>{line}</p>
      ))}
    </details>
  )
}

function runtimeFailureGuidance(failure: RuntimeFailureView): RuntimeFailureGuidance | null {
  if (failure.code === 'runtime_authentication_required') {
    if (failure.runtimeKind === 'deepseek-harness') return {
      headline: uiAttribute('DSH 无法验证模型服务的密钥'),
      nextStep: uiAttribute('请在运行 DSH 的电脑上打开 dsh web，检查所选模型和 API 密钥。')
    }
    if (failure.runtimeKind === 'pi') return {
      headline: uiAttribute('Pi 需要重新连接模型服务'),
      nextStep: uiAttribute('请在「AI 引擎」里检查 Pi 的连接设置。使用外部 Pi 时，也可以在 Pi 里输入 /login。')
    }
  }
  if (!Object.hasOwn(RUNTIME_FAILURE_GUIDANCE, failure.code)) return null
  const build = RUNTIME_FAILURE_GUIDANCE[failure.code]
  return typeof build === 'function' ? build(publicRuntimeLabel(failure.runtimeKind)) : null
}

function runtimeFailurePhaseLabel(phase: RuntimeFailureView['phase']): string {
  const labels: Record<RuntimeFailureView['phase'], string> = {
    spawn: uiAttribute('启动'),
    authentication: uiAttribute('认证'),
    model_catalog: uiAttribute('模型目录'),
    execution: uiAttribute('执行中'),
    terminal: uiAttribute('结束')
  }
  const label = labels[phase]
  return typeof label === 'string' ? label : uiAttribute('未知')
}

function readableRuntimeSummary(failure: RuntimeFailureView): string {
  const summary = typeof failure.summary === 'string' ? failure.summary.trim() : ''
  return redactRuntimeCredentials(summary) || runtimeFailureTitle(failure)
}

function readableRuntimeDetail(failure: RuntimeFailureView): string {
  return redactRuntimeCredentials(typeof failure.detail === 'string' ? failure.detail.trim() : '')
}

function readableDiagnosticCode(code: RuntimeFailureView['code']): string {
  return redactRuntimeCredentials(typeof code === 'string' ? code.trim() : '') || '—'
}

function publicRuntimeLabel(runtimeKind: RuntimeFailureView['runtimeKind']): string {
  const label = adapterLabel(runtimeKind)
  return typeof label === 'string' && label.length > 0 ? label : uiAttribute('未知智能体')
}

const REDACTED = '[redacted]'

/**
 * Thin, precision-only credential defense for text Core already sanitized
 * (`crates/loom-core/src/runtime_failure.rs:441`). Adapted from Mikka,
 * Copyright (c) 2026 Aspectly Labs and Mikka contributors, MIT
 * (`legal/licenses/mikka/LICENSE`), snapshot
 * `a7d2d4c8932a09993ccf1daa88065df73b000746`:
 * - `lib/secrets/mask.ts:71-74` GitHub tokens and JWTs;
 * - `packages/protocol/src/run-failure.ts:247-250` Bearer/Basic values,
 *   api-key/token/secret assignments and provider key prefixes.
 *
 * Deliberately narrower than `run-failure.ts:243-255`: whole-URL, domain, email, IP,
 * base64-blob, path, JSON/quote and stack-marker redaction is not ported because it
 * would erase the BASE_URL, model, HTTP status, path and stack this surface must keep.
 * The `token`/`key`/`session` prefixes are also omitted so stable codes such as
 * `token_expired` and `session_timeout` stay readable. Core remains authoritative;
 * this layer only guards values that could still cross IPC or persistence.
 */
const CREDENTIAL_REDACTIONS: ReadonlyArray<[RegExp, string]> = [
  [/\b(authorization)\s*([:=])\s*(?:(?:Bearer|Basic)\s+)?(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, `$1$2 ${REDACTED}`],
  [/\b(api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|cookie|credential|password|secret|token)\s*([:=])\s*("[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, `$1$2 ${REDACTED}`],
  [/\b(Bearer|Basic)\s+[^\s,;]+/gi, `$1 ${REDACTED}`],
  [/(^|[^A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9_.-]{16,}|github_pat_[A-Za-z0-9_]{20,})/g, `$1${REDACTED}`],
  [/(^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, `$1${REDACTED}`],
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|xox[baprs])[-_][A-Za-z0-9_.-]{8,}/gi, REDACTED]
]

export function redactRuntimeCredentials(text: string): string {
  const source = typeof text === 'string' ? text : ''
  return CREDENTIAL_REDACTIONS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), source)
}
