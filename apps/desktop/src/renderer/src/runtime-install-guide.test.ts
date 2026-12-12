import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RuntimeInstallationGuide } from './RuntimeInstallationGuide'
import { runtimeFailureMessage } from './RuntimeFailureNotice'
import { runtimeInstallGuide } from './runtime-install-guide'

describe('external CLI instructions', () => {
  it.each(['windows-x64', 'linux-x64', 'macos-arm64', 'macos-x64'] as const)('keeps npm and uses the right login flow on %s', platform => {
    for (const kind of ['pi', 'deepseek-harness'] as const) {
      const guide = runtimeInstallGuide(kind, platform)!
      expect(guide.command).toBe(kind === 'pi'
        ? 'npm install -g --ignore-scripts @earendil-works/pi-coding-agent'
        : 'npm install -g @deepseek-ai/dsh@latest')
      const login = renderToStaticMarkup(createElement(RuntimeInstallationGuide, {
        id: 'guide', label: kind, guide, mode: 'login', busy: false, checking: false, feedback: null, onCheck() {}
      }))
      expect(login).toContain(kind === 'pi' ? '/login' : 'dsh web')
      expect(login).not.toMatch(/\/connect|npm install/)
    }
  })

  it('keeps unknown hosts and Windows Codex docs-only; Linux Codex can use npm', () => {
    for (const kind of ['pi', 'deepseek-harness', 'claude-code-cli', 'codex-cli'] as const) {
      expect(runtimeInstallGuide(kind, null)?.command).toBeUndefined()
    }
    expect(runtimeInstallGuide('codex-cli', 'windows-x64')?.command).toBeUndefined()
    expect(runtimeInstallGuide('codex-cli', 'linux-x64')?.command).toBe('npm install -g @openai/codex')
  })

  it('identifies the actual login surface for DSH and Pi after an authentication failure', () => {
    const reason = (runtimeKind: 'deepseek-harness' | 'pi') => runtimeFailureMessage({
      runtimeKind, origin: 'runtime', phase: 'authentication', code: 'runtime_authentication_required',
      summary: 'auth required', detail: null, retryable: false
    })
    expect(reason('deepseek-harness')).toContain('dsh web')
    expect(reason('pi')).toContain('/login')
  })
})
