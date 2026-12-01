import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { OnboardingSnapshot } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { FirstRunFlow, piRuntimeModelIdentity, piWireBaseUrl } from './FirstRunOnboarding'
import { changeInterfaceLanguage } from '../interface-language'
import { languageTestApi } from '../interface-language-test-api'

function snapshot(step: 'welcome' | 'member' | 'runtime'): Extract<OnboardingSnapshot, { status: 'in_progress' }> {
  return {
    schemaVersion: 4,
    status: 'in_progress',
    step,
    selectedMemberRole: null,
    runtimeSelection: null,
    provisioning: null
  }
}

function environment(): BusinessEnvironment {
  return {
    client: { request: vi.fn() },
    desktop: {
      onboarding: {},
      desktopSession: {}
    }
  } as unknown as BusinessEnvironment
}

describe('first-run onboarding surface', () => {
  it('keeps the OpenAI-compatible gateway display root while saving Pi’s /v1 endpoint', () => {
    expect(piWireBaseUrl('https://oct.agent-ai.vip', 'openai-completions')).toBe('https://oct.agent-ai.vip/v1')
    expect(piWireBaseUrl('https://oct.agent-ai.vip/', 'openai-responses')).toBe('https://oct.agent-ai.vip/v1')
    expect(piWireBaseUrl('https://oct.agent-ai.vip/v1', 'openai-completions')).toBe('https://oct.agent-ai.vip/v1')
    expect(piWireBaseUrl('https://oct.agent-ai.vip', 'anthropic-messages')).toBe('https://oct.agent-ai.vip')
  })

  it('renders the welcome as the first focused step without skip or fake workspace chrome', () => {
    const markup = renderToStaticMarkup(createElement(FirstRunFlow, {
      environment: environment(), initialSnapshot: snapshot('welcome'), onComplete: () => undefined
    }))
    expect(markup).toContain('欢迎来到 LOOM')
    expect(markup).toContain('连接模型')
    expect(markup).toContain('第一个助手')
    expect(markup).toContain('第一条消息')
    expect(markup).toContain('Key 不写入仓库或日志')
    expect(markup).not.toContain('跳过引导')
  })

  it('prefills the requested OCT gateway and model while leaving the key blank', () => {
    const markup = renderToStaticMarkup(createElement(FirstRunFlow, {
      environment: environment(), initialSnapshot: snapshot('runtime'), onComplete: () => undefined
    }))
    expect(markup).toContain('连上网关，选好模型')
    expect(markup).toContain('value="https://oct.agent-ai.vip/v1"')
    expect(markup).toContain('value="deepseek-v4.1-flash"')
    expect(markup).toContain('type="password"')
    expect(markup).toContain('留空使用环境或已保存 Key')
  })
  it('initializes the built-in assistant name in Chinese or English for first install', async () => {
    await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    const chinese = renderToStaticMarkup(createElement(FirstRunFlow, {
      environment: environment(), initialSnapshot: snapshot('member'), onComplete: () => undefined
    }))
    expect(chinese).toContain('Pi 主助手')

    await changeInterfaceLanguage(languageTestApi, 'en')
    try {
      const english = renderToStaticMarkup(createElement(FirstRunFlow, {
        environment: environment(), initialSnapshot: snapshot('member'), onComplete: () => undefined
      }))
      expect(english).toContain('Pi primary assistant')
      expect(english).not.toContain('Pi 主助手')
    } finally {
      await changeInterfaceLanguage(languageTestApi, 'zh-CN')
    }
  })
})
