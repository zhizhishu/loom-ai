// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { StartupProgress, WebErrorBoundary } from './StartupNotice'

let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  vi.useRealTimers(); vi.unstubAllGlobals()
})

it.each(['render', 'effect'])('keeps a reload action after a %s crash without showing exception details', async phase => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  function Broken() {
    useEffect(() => { throw new Error('private diagnostics') }, [])
    if (phase === 'render') throw new Error('private diagnostics')
    return <p>workspace</p>
  }
  const host = document.createElement('div')
  root = createRoot(host, { onCaughtError: vi.fn() })
  await act(async () => root!.render(<WebErrorBoundary><Broken /></WebErrorBoundary>))
  expect(host.querySelector('[role="alert"] button')?.textContent).toBe('重新加载')
  expect(host.textContent).not.toContain('private diagnostics')
})

it('shows progress immediately and offers a reload during a prolonged startup', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const host = document.createElement('div')
  root = createRoot(host)
  await act(async () => root!.render(<StartupProgress message="正在恢复登录…" />))
  expect(host.querySelector('[role="status"]')?.textContent).toBe('正在恢复登录…')
  act(() => { vi.advanceTimersByTime(30_000) })
  expect(host.querySelector('button')?.textContent).toBe('重新加载')
})

it('ships a retry link inside the unmounted root even when no module can run', () => {
  const html = readFileSync(resolve(import.meta.dirname, '../index.html'), 'utf8')
  expect(html).toMatch(/<div id="root">[\s\S]*页面未能启动[\s\S]*<a href="">重新加载<\/a>[\s\S]*<\/div>/)
  expect(html).not.toMatch(/\bon(?:click|error)=/i)
})

it('reloads the page when retrying a failed share chunk', () => {
  const entry = readFileSync(resolve(import.meta.dirname, 'main.tsx'), 'utf8')
  const retry = entry.match(/function RetryShare\(\) \{[\s\S]*?\n  \}/)?.[0]
  expect(retry).toBeTruthy()
  expect(retry).toContain('onClick={() => window.location.reload()}')
  expect(retry).not.toContain('renderShare(')
})
