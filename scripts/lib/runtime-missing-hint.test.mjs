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
  const fixture = await mkdtemp(join(tmpdir(), 'rovai-runtime-hint-component-'))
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
  const fixture = await mkdtemp(join(tmpdir(), 'rovai-runtime-hint-phone-'))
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

    await open('none')
    await browser.wait(`window.runtimeHintFixture.reads >= 2 && document.querySelectorAll('.ln-runtime-card').length === 0`)
    assert.equal(await browser.evaluate(`document.querySelectorAll('[data-runtime-install-hint]').length`), 0)
    assert.equal(await browser.evaluate(`document.querySelectorAll('.ln-runtime-card h3').length`), 0,
      'unselected deployments must not leave empty runtime cards')

    await open('missing')
    await browser.wait(`window.runtimeHintFixture.reads >= 2 && document.querySelectorAll('.ln-runtime-card').length === 1 && document.querySelector('[data-runtime-install-hint="codex-cli"]') !== null`)
    assert.equal(await browser.evaluate(`document.querySelectorAll('.ln-runtime-card h3')[0]?.textContent`), 'Codex')
    assert.equal(await browser.evaluate(text('.ln-runtime-state')), '已启用·未安装')
    const hintText = await browser.evaluate(text('[data-runtime-install-hint="codex-cli"]'))
    for (const copy of ['按官方指南安装', 'LOOM 不代为下载', '也不内置该引擎', '完成后点「重新发现」',
      '打开官方安装指南', 'curl -fsSL https://chatgpt.com/codex/install.sh | sh']) {
      assert.ok(hintText.includes(copy), `phone install hint is missing: ${copy}`)
    }
    const guideLink = await browser.evaluate(`(() => {
      const link = document.querySelector('[data-runtime-install-hint="codex-cli"] a')
      return { text: link?.textContent?.trim() ?? '', href: link?.href ?? '' }
    })()`)
    assert.ok(guideLink.text.includes('打开官方安装指南'))
    assert.equal(guideLink.href, 'https://github.com/openai/codex')
    const geometry = await browser.evaluate(`(() => {
      const card = document.querySelector('.ln-runtime-card')
      const hint = document.querySelector('[data-runtime-install-hint="codex-cli"]')
      const cards = document.querySelector('.ln-runtime-cards')
      const c = card?.getBoundingClientRect()
      const h = hint?.getBoundingClientRect()
      return {
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        card: c && { left: c.left, right: c.right, width: c.width, clientWidth: card.clientWidth, scrollWidth: card.scrollWidth },
        hint: h && { left: h.left, right: h.right, width: h.width, clientWidth: hint.clientWidth, scrollWidth: hint.scrollWidth },
        columns: cards ? getComputedStyle(cards).gridTemplateColumns.split(/\\s+/).length : null
      }
    })()`)
    assert.equal(geometry.innerWidth, 390)
    assert.ok(geometry.scrollWidth <= 390, `document overflowed at 390px: ${geometry.scrollWidth}`)
    assert.ok(geometry.card && geometry.card.left >= 0 && geometry.card.right <= 390,
      `runtime card left the phone viewport: ${JSON.stringify(geometry.card)}`)
    assert.ok(geometry.card.scrollWidth <= geometry.card.clientWidth + 1,
      `runtime card content overflowed: ${JSON.stringify(geometry.card)}`)
    assert.ok(geometry.hint && geometry.hint.right <= geometry.card.right + 0.5,
      `install hint widened the runtime card: ${JSON.stringify(geometry.hint)}`)
    assert.ok(geometry.hint.scrollWidth <= geometry.hint.clientWidth + 1,
      `install hint content overflowed: ${JSON.stringify(geometry.hint)}`)
    assert.equal(geometry.columns, 1, 'runtime cards must use a single column at 390px')

    await open('installed')
    await browser.wait(`window.runtimeHintFixture.reads >= 2 && document.querySelectorAll('.ln-runtime-card').length === 1 && document.querySelectorAll('[data-runtime-install-hint]').length === 0`)
    assert.equal(await browser.evaluate(text('.ln-runtime-state')), '检查通过')
    assert.ok(!(await browser.evaluate(text('.ln-runtime-card'))).includes('已启用·未安装'),
      'an installed deployment must not claim it is missing')
    assert.equal(await browser.evaluate(`document.querySelectorAll('[data-runtime-install-hint]').length`), 0,
      'an installed deployment must not show the install hint')

    await open('disabled')
    await browser.wait(`window.runtimeHintFixture.reads >= 2 && document.querySelectorAll('.ln-runtime-card').length === 1 && document.querySelector('[data-runtime-install-hint]') === null && document.querySelector('.ln-runtime-state')?.textContent?.trim() === '已禁用'`)
    assert.equal(await browser.evaluate(`document.querySelectorAll('.ln-runtime-card h3')[0]?.textContent`), 'Claude Code')
    assert.equal(await browser.evaluate(text('.ln-runtime-state')), '已禁用')
    const disabledCard = await browser.evaluate(text('.ln-runtime-card'))
    assert.ok(!disabledCard.includes('已启用·未安装'),
      'a selected but admission-disabled deployment must not claim it is missing')
    assert.ok(!disabledCard.includes('按官方指南安装'),
      'a selected but admission-disabled deployment must not show the install hint')
    assert.equal(await browser.evaluate(`document.querySelectorAll('[data-runtime-install-hint]').length`), 0,
      'a selected but admission-disabled deployment must not show any install hint')
    const disabledGeometry = await browser.evaluate(`(() => {
      const card = document.querySelector('.ln-runtime-card')
      const cards = document.querySelector('.ln-runtime-cards')
      const c = card?.getBoundingClientRect()
      return {
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        card: c && { left: c.left, right: c.right, width: c.width, clientWidth: card.clientWidth, scrollWidth: card.scrollWidth },
        columns: cards ? getComputedStyle(cards).gridTemplateColumns.split(/\\s+/).length : null
      }
    })()`)
    assert.equal(disabledGeometry.innerWidth, 390)
    assert.ok(disabledGeometry.scrollWidth <= 390, `document overflowed at 390px: ${disabledGeometry.scrollWidth}`)
    assert.ok(disabledGeometry.card && disabledGeometry.card.left >= 0 && disabledGeometry.card.right <= 390,
      `disabled runtime card left the phone viewport: ${JSON.stringify(disabledGeometry.card)}`)
    assert.ok(disabledGeometry.card.scrollWidth <= disabledGeometry.card.clientWidth + 1,
      `disabled runtime card content overflowed: ${JSON.stringify(disabledGeometry.card)}`)
    assert.equal(disabledGeometry.columns, 1, 'runtime cards must use a single column at 390px')
  } finally {
    if (browser) await browser.close()
    if (server) await new Promise(resolve => server.close(resolve))
    await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
  }
})

async function findChrome() {
  const candidates = [
    process.env.ROVAI_TEST_CHROME,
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
