import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import { build } from 'vite'
import { launchAcceptanceBrowser } from './host-web-browser.mjs'

const root = resolve(import.meta.dirname, '../..')
const require = createRequire(import.meta.url)
const isReactEntry = id => /^(react|react-dom)(\/|$)/.test(id)
const settingsMachine = join(root, 'apps/desktop/src/renderer/src/loom-native/SettingsMachine.tsx')
const productCss = join(root, 'apps/desktop/src/renderer/src/loom-native/product.css')
const fixtureSource = join(root, 'scripts/fixtures/runtime-missing-hint')
const aliases = {
  '@contracts': join(root, 'packages/contracts/src/index.ts'),
  '@renderer': join(root, 'apps/desktop/src/renderer/src'),
  '@shared': join(root, 'apps/desktop/src/shared')
}

test('runtime cards hide unselected deployments and state missing installs', { timeout: 60_000 }, async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'loom-runtime-hint-component-'))
  try {
    await build({
      configFile: false,
      root,
      logLevel: 'error',
      plugins: [react()],
      resolve: { alias: aliases },
      build: {
        ssr: settingsMachine,
        outDir: join(fixture, 'helpers'),
        emptyOutDir: true,
        minify: false,
        // Hooks and the host SSR renderer must share one React dispatcher, not a bundled copy.
        rollupOptions: {
          external: isReactEntry,
          output: {
            entryFileNames: 'settings-machine.mjs',
            paths: id => isReactEntry(id) ? pathToFileURL(require.resolve(id)).href : id
          }
        }
      },
      ssr: { noExternal: true, target: 'node' }
    })
    const {
      RuntimeInstallHint,
      runtimeNeedsInstall,
      runtimeStateLabel,
      visibleRuntimeEntries
    } = await import(pathToFileURL(join(fixture, 'helpers/settings-machine.mjs')).href)

    const read = cards => ({ status: 'ready', cards })
    const cards = [
      { runtimeKind: 'claude-code-cli', deploymentSelected: false },
      { runtimeKind: 'codex-cli', deploymentSelected: true },
      { runtimeKind: 'deepseek-harness', deploymentSelected: false },
      { runtimeKind: 'pi', deploymentSelected: false }
    ]
    assert.deepEqual(visibleRuntimeEntries(read(cards)).map(entry => entry.value), ['codex-cli'],
      'an unselected deployment must not render a runtime card')
    assert.deepEqual(visibleRuntimeEntries(read(cards.map(card => ({ ...card, deploymentSelected: false })))), [],
      'no selected deployments means no runtime cards')

    const missing = { deploymentSelected: true, setupState: 'missing' }
    const installed = { deploymentSelected: true, setupState: 'verified' }
    assert.equal(runtimeNeedsInstall(missing), true)
    assert.equal(runtimeStateLabel(missing, true, false), '已启用·未安装')
    assert.equal(runtimeNeedsInstall(installed), false,
      'an installed deployment must not show the missing-install hint')
    assert.equal(runtimeStateLabel(installed, true, false), '检查通过')

    const hint = renderToStaticMarkup(createElement(RuntimeInstallHint, {
      runtimeKind: 'codex-cli',
      platform: 'macos-arm64'
    }))
    for (const copy of ['按官方指南安装', 'LOOM 不代为下载', '也不内置该引擎', '完成后点「重新发现」',
      'https://github.com/openai/codex', '打开官方安装指南', 'data-runtime-install-hint="codex-cli"',
      'curl -fsSL https://chatgpt.com/codex/install.sh | sh']) {
      assert.ok(hint.includes(copy), `install hint is missing: ${copy}`)
    }
    assert.ok(!hint.includes('<button'), 'the hint must not offer an install/download button')
    assert.ok(!hint.includes('立即下载'), 'the hint must not offer a download CTA')
    const windowsHint = renderToStaticMarkup(createElement(RuntimeInstallHint, {
      runtimeKind: 'codex-cli',
      platform: 'windows-x64'
    }))
    assert.ok(!windowsHint.includes('curl') && !windowsHint.includes('brew'),
      'a macOS command must not be shown on Windows')

    const css = await readFile(productCss, 'utf8')
    assert.match(css, /@media\(max-width:700px\)\{\.ln-runtime-install-hint[^}]*max-width:100%/,
      'the install hint needs narrow-screen width containment')
    assert.match(css, /\.ln-runtime-cards\{grid-template-columns:1fr/,
      'runtime cards must collapse to one column on a phone')
  } finally {
    await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
  }
})

test('390x844 runtime cards cover none, missing, installed and disabled deployment states', { timeout: 120_000 }, async t => {
  const chrome = await findChrome()
  if (!chrome) {
    t.skip('Chrome is not installed; 390x844 runtime card acceptance did not run')
    return
  }
  const fixture = await mkdtemp(join(tmpdir(), 'loom-runtime-hint-phone-'))
  const renderer = join(fixture, 'renderer')
  let browser
  let server
  try {
    await build({
      configFile: false,
      root: fixtureSource,
      base: './',
      logLevel: 'error',
      plugins: [react()],
      resolve: { alias: aliases },
      build: { outDir: renderer, minify: false }
    })
    server = createServer(async (request, response) => {
      const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
      const path = resolve(renderer, '.' + pathname)
      if (path !== renderer && !path.startsWith(renderer + sep)) {
        response.writeHead(403).end()
        return
      }
      try {
        const body = await readFile(path)
        const type = path.endsWith('.js') ? 'text/javascript'
          : path.endsWith('.css') ? 'text/css'
            : path.endsWith('.html') ? 'text/html' : 'application/octet-stream'
        response.setHeader('Content-Type', type)
        response.end(body)
      } catch {
        response.writeHead(404).end()
      }
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}`

    browser = await launchAcceptanceBrowser({
      executable: chrome,
      args: [
        '--headless=new',
        `--user-data-dir=${join(fixture, 'chrome')}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--remote-debugging-port=0',
        ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
        'about:blank'
      ]
    })
    await browser.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true
    })
    await browser.send('Emulation.setTouchEmulationEnabled', { enabled: true })

    const open = async scenario => {
      await browser.send('Page.navigate', { url: `${origin}/index.html?scenario=${scenario}` })
      await browser.wait(`window.runtimeHintFixture?.scenario === ${JSON.stringify(scenario)}`)
    }
    const text = selector => `document.querySelector(${JSON.stringify(selector)})?.textContent?.trim() ?? ''`

    const externalStates = `Object.fromEntries([...document.querySelectorAll('.ln-external-row')].map(row => [row.getAttribute('data-runtime'), { text: row.querySelector('.ln-external-state')?.textContent?.trim() ?? '', connected: row.querySelector('.ln-external-state')?.classList.contains('is-connected') ?? false }]))`
    const measurePhone = `(() => {
      const section = document.querySelector('[data-testid="runtime-external"]')
      const rows = [...document.querySelectorAll('.ln-external-row')].map(row => {
        const rect = row.getBoundingClientRect()
        return {
          runtime: row.getAttribute('data-runtime'),
          left: rect.left,
          right: rect.right,
          width: rect.width,
          clientWidth: row.clientWidth,
          scrollWidth: row.scrollWidth
        }
      })
      const s = section?.getBoundingClientRect()
      return {
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        section: s && { left: s.left, right: s.right, width: s.width, clientWidth: section.clientWidth, scrollWidth: section.scrollWidth },
        rows
      }
    })()`

    await open('none')
    await browser.wait(`window.runtimeHintFixture.reads >= 2 && document.querySelectorAll('.ln-external-row').length === 4 && [...document.querySelectorAll('.ln-external-row .ln-external-state')].every(e => e.textContent?.trim() === '未连接')`)
    assert.equal(await browser.evaluate(`document.querySelectorAll('.ln-runtime-card').length`), 0)
    assert.equal(await browser.evaluate(`document.querySelectorAll('[data-runtime-install-hint]').length`), 0)
    const noneStates = await browser.evaluate(externalStates)
    for (const kind of ['claude-code-cli', 'codex-cli', 'deepseek-harness', 'pi']) {
      assert.deepEqual(noneStates[kind], { text: '未连接', connected: false },
        `unselected deployment must stay 未连接: ${kind}`)
    }

    await open('missing')
    await browser.wait(`window.runtimeHintFixture.reads >= 2 && document.querySelectorAll('.ln-external-row').length === 4 && [...document.querySelectorAll('.ln-external-row .ln-external-state')].every(e => e.textContent?.trim() === '未连接')`)
    assert.equal(await browser.evaluate(`document.querySelectorAll('[data-runtime-install-hint]').length`), 0,
      'minimalist external engine rows must not render install guide bloat')
    const missingStates = await browser.evaluate(externalStates)
    assert.deepEqual(missingStates['codex-cli'], { text: '未连接', connected: false })
    const externalText = await browser.evaluate(text('[data-testid="runtime-external"]'))
    for (const forbidden of ['按官方指南安装', '打开官方安装指南', 'npm install', 'curl ']) {
      assert.ok(!externalText.includes(forbidden), `minimalist AI engines section must not show: ${forbidden}`)
    }
    const geometry = await browser.evaluate(measurePhone)
    assert.equal(geometry.innerWidth, 390)
    assert.ok(geometry.scrollWidth <= 390, `document overflowed at 390px: ${geometry.scrollWidth}`)
    assert.ok(geometry.section && geometry.section.left >= 0 && geometry.section.right <= 390,
      `external engines section left the phone viewport: ${JSON.stringify(geometry.section)}`)
    assert.ok(geometry.section.scrollWidth <= geometry.section.clientWidth + 1,
      `external engines section overflowed: ${JSON.stringify(geometry.section)}`)
    assert.equal(geometry.rows.length, 4)
    for (const row of geometry.rows) {
      assert.ok(row.left >= 0 && row.right <= 390, `external row left phone viewport: ${JSON.stringify(row)}`)
      assert.ok(row.scrollWidth <= row.clientWidth + 1, `external row overflowed: ${JSON.stringify(row)}`)
    }

    await open('installed')
    await browser.wait(`window.runtimeHintFixture.reads >= 2 && document.querySelector('[data-runtime="codex-cli"] .ln-external-state.is-connected')?.textContent?.trim() === '已连接'`)
    const installedStates = await browser.evaluate(externalStates)
    assert.deepEqual(installedStates['codex-cli'], { text: '已连接', connected: true })
    assert.ok((await browser.evaluate(text('[data-runtime="codex-cli"]'))).includes('0.101.0'),
      'connected external engine row should show reported version')
    for (const kind of ['claude-code-cli', 'deepseek-harness', 'pi']) {
      assert.deepEqual(installedStates[kind], { text: '未连接', connected: false })
    }
    assert.equal(await browser.evaluate(`document.querySelectorAll('[data-runtime-install-hint]').length`), 0,
      'an installed deployment must not show the install hint')

    await open('disabled')
    await browser.wait(`window.runtimeHintFixture.reads >= 2 && document.querySelectorAll('.ln-external-row').length === 4 && [...document.querySelectorAll('.ln-external-row .ln-external-state')].every(e => e.textContent?.trim() === '未连接')`)
    const disabledStates = await browser.evaluate(externalStates)
    assert.deepEqual(disabledStates['claude-code-cli'], { text: '未连接', connected: false },
      'a selected but admission-disabled deployment must not report connected')
    assert.equal(await browser.evaluate(`document.querySelectorAll('[data-runtime-install-hint]').length`), 0,
      'a selected but admission-disabled deployment must not show any install hint')
    const disabledGeometry = await browser.evaluate(measurePhone)
    assert.equal(disabledGeometry.innerWidth, 390)
    assert.ok(disabledGeometry.scrollWidth <= 390, `document overflowed at 390px: ${disabledGeometry.scrollWidth}`)
    for (const row of disabledGeometry.rows) {
      assert.ok(row.left >= 0 && row.right <= 390, `disabled row left phone viewport: ${JSON.stringify(row)}`)
      assert.ok(row.scrollWidth <= row.clientWidth + 1, `disabled row overflowed: ${JSON.stringify(row)}`)
    }
  } finally {
    if (browser) await browser.close()
    if (server) await new Promise(resolve => server.close(resolve))
    await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
  }
})

async function findChrome() {
  const candidates = [
    process.env.LOOM_TEST_CHROME,
    process.env.CHROME_PATH,
    ...(process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : []),
    ...(process.env.PATH ?? '').split(delimiter).flatMap(directory => [
      join(directory, 'google-chrome'),
      join(directory, 'google-chrome-stable'),
      join(directory, 'chromium'),
      join(directory, 'chromium-browser')
    ]),
    '/usr/bin/google-chrome',
    '/usr/local/bin/google-chrome',
    '/home/ubuntu/.local/bin/google-chrome'
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (await access(candidate).then(() => true, () => false)) return candidate
  }
  return null
}
