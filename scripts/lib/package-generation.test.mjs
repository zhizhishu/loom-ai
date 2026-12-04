import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import {
  CURRENT_PACKAGE_GENERATION,
  PACKAGE_GENERATIONS,
  PACKAGE_GENERATION_NAMES,
  appExecutablePath,
  bundledMacCorePath,
  bundledWindowsCorePath,
  generationProductNames,
  packageGenerationFromName,
  resolvePackageGeneration
} from './package-generation.mjs'

const repo = new URL('../../', import.meta.url)
const read = (relative) => readFileSync(fileURLToPath(new URL(relative, repo)), 'utf8').replace(/\r\n/g, '\n')

// Static contract only: no Electron, no App bundle, no network.

test('the current generation is the LOOM spelling and the baseline the Rovai one', () => {
  assert.equal(CURRENT_PACKAGE_GENERATION, 'loom')
  assert.deepEqual(PACKAGE_GENERATION_NAMES, ['loom', 'rovai'])
  assert.deepEqual(PACKAGE_GENERATIONS.loom, {
    macBundle: 'LOOM.app',
    macExecutable: 'LOOM',
    windowsExecutable: 'Loom.exe',
    core: 'loom-core',
    host: 'loom-host',
    cli: 'loom',
    productNames: ['LOOM', 'loom']
  })
  assert.equal(PACKAGE_GENERATIONS.rovai.windowsExecutable, 'Rovai-ai.exe')
  assert.equal(PACKAGE_GENERATIONS.rovai.macExecutable, 'Rovai AI')
})

test('the shipped package metadata agrees with the current generation', () => {
  const metadata = JSON.parse(read('package.json'))
  assert.equal(metadata.build.productName, PACKAGE_GENERATIONS.loom.macBundle.replace(/\.app$/u, ''))
  assert.equal(metadata.build.win.executableName, PACKAGE_GENERATIONS.loom.windowsExecutable.replace(/\.exe$/u, ''))
  // electron-builder derives CFBundleExecutable from the mac executableName when
  // one is set; LOOM.app runs Contents/MacOS/LOOM only while this stays unset.
  assert.equal(metadata.build.mac.executableName, undefined)
  assert.equal(
    metadata.build.mac.extendInfo.CFBundleDisplayName,
    PACKAGE_GENERATIONS.loom.productNames[0]
  )
})

test('program names are read from the App that is actually driven', () => {
  assert.equal(packageGenerationFromName('LOOM.app'), 'loom')
  assert.equal(packageGenerationFromName('LOOM'), 'loom')
  assert.equal(packageGenerationFromName('Loom.exe'), 'loom')
  assert.equal(packageGenerationFromName('Rovai AI.app'), 'rovai')
  assert.equal(packageGenerationFromName('Rovai-ai.exe'), 'rovai')
  // Nothing else is a generation, and nothing else may select one silently.
  assert.equal(packageGenerationFromName('Some App.app'), null)
  assert.equal(packageGenerationFromName(''), null)
  assert.throws(() => resolvePackageGeneration({ requested: 'rupay' }), /unknown package generation/)
  assert.throws(
    () => resolvePackageGeneration({ requested: 'loom', inferredFrom: 'Rovai AI.app' }),
    /contradicts/
  )
})

test('the generation decides the App image, the Core and the accepted product name', () => {
  assert.equal(
    appExecutablePath('/d/LOOM.app', { generation: 'loom', platform: 'darwin' }).split(/[\\/]/).slice(-3).join('/'),
    'Contents/MacOS/LOOM'
  )
  assert.equal(
    appExecutablePath('/d/Rovai AI.app', { generation: 'rovai', platform: 'darwin' }).split(/[\\/]/).slice(-2).join('/'),
    'MacOS/Rovai AI'
  )
  assert.equal(
    appExecutablePath('C:/d/Loom.exe', { generation: 'loom', platform: 'win32' }),
    'C:/d/Loom.exe'
  )
  assert.equal(
    bundledMacCorePath('/d/LOOM.app', { generation: 'loom' }).split(/[\\/]/).slice(-4).join('/'),
    'Contents/Resources/bin/loom-core'
  )
  assert.equal(
    bundledMacCorePath('/d/Rovai AI.app', { generation: 'rovai' }).split(/[\\/]/).slice(-4).join('/'),
    'Contents/Resources/bin/rovai-core'
  )
  assert.match(bundledWindowsCorePath('C:/d/Loom.exe', { generation: 'loom' }), /resources[\\/]bin[\\/]loom-core\.exe$/u)
  assert.match(bundledWindowsCorePath('C:/d/Rovai-ai.exe', { generation: 'rovai' }), /resources[\\/]bin[\\/]rovai-core\.exe$/u)
  assert.deepEqual(generationProductNames('loom'), ['LOOM', 'loom'])
  assert.deepEqual(generationProductNames('rovai'), ['Rovai AI'])
})

test('the onboarding acceptance asserts the welcome heading of the driven generation', () => {
  const driver = read('scripts/accept-onboarding-ui.mjs')
  // The heading is an exact prefix + product name pair, never a free substring.
  assert.match(driver, /function welcomeTitleAssertion\(prefix\)/)
  assert.match(driver, /\$\{prefix\} \$\{name\}/)
  assert.match(driver, /textContent === \$\{JSON\.stringify\(text\)\}/)
  assert.match(driver, /welcomeTitleAssertion\('Welcome to'\)/)
  assert.match(driver, /welcomeTitleAssertion\('欢迎来到'\)/)
  assert.match(driver, /generationProductNames\(packageGeneration\.generation\)/)
  // No hard-coded heading and no fixed program name survive.
  assert.doesNotMatch(driver, /'Welcome to LOOM'/)
  assert.doesNotMatch(driver, /'欢迎来到 LOOM'/)
  assert.doesNotMatch(driver, /'MacOS', 'LOOM'\)/)
  assert.doesNotMatch(driver, /'bin', 'loom-core\.exe'\)/)
  // Data, env and protocol names are generation-independent and unchanged.
  for (const name of [
    'ROVAI_ONBOARDING_ACCEPT_FIXTURE_ROOT',
    'ROVAI_ONBOARDING_ACCEPT_OUTPUT_DIR',
    'ROVAI_ONBOARDING_ACCEPT_WINDOWS_CORE',
    'ROVAI_ALLOW_ISOLATED_INSTANCE'
  ]) assert.match(driver, new RegExp(name))
  assert.match(driver, /window\.rovai/)
})

test('the installer acceptance passes the laid-out generation explicitly', () => {
  const installer = read('scripts/accept-windows-installation.mjs')
  assert.match(installer, /'scripts', 'accept-onboarding-ui\.mjs'\)/)
  assert.match(installer, /'--generation', baselineLayout\.generation/)
  assert.match(installer, /ROVAI_ONBOARDING_ACCEPT_WINDOWS_CORE: baselinePreparerPath/)
})

test('the planned-shutdown acceptance starts the App image of the driven generation', () => {
  const planned = read('scripts/accept-planned-shutdown.mjs')
  assert.match(planned, /join\(root, 'dist', 'win-unpacked', 'Loom\.exe'\)/)
  assert.match(planned, /join\(root, 'dist', 'mac-arm64', 'LOOM\.app'\)/)
  assert.match(planned, /appExecutablePath\(appPath, \{ generation: packageGeneration\.generation \}\)/)
  assert.match(planned, /bundledMacCorePath\(appPath/)
  assert.match(planned, /bundledWindowsCorePath\(appPath/)
  assert.doesNotMatch(planned, /'MacOS', 'Rovai AI'\)/)
  assert.doesNotMatch(planned, /bin', 'rovai-core/)
  assert.doesNotMatch(planned, /'Rovai-ai\.exe'\)/)
  // The shutdown protocol line the packaged App prints is Core output, not brand
  // copy, and the fixture keeps the historical data root.
  assert.match(planned, /\[rovai-core\] controlled shutdown result/)
  assert.match(planned, /'rovai\.sqlite'/)
})

test('the App updates acceptance accepts the product name and keeps durable identity', () => {
  const updates = read('scripts/accept-app-updates-ui.mjs')
  assert.match(updates, /join\(root, 'dist', 'mac-arm64', 'LOOM\.app'\)/)
  // The product assertion is an exact membership test over the driven
  // generation's own name list, not a substring or truthiness check.
  assert.match(updates, /assert\(aboutProductNames\.includes\(state\.product\)/)
  assert.doesNotMatch(updates, /state\.product\.(?:includes|length)/)
  assert.match(updates, /appExecutablePath\(appPath, \{ generation: packageGeneration\.generation \}\)/)
  assert.doesNotMatch(updates, /state\.product === 'Rovai AI'/)
  assert.doesNotMatch(updates, /'MacOS', 'Rovai AI'\)/)
  // The repeated release title is read from the live snapshot instead of a
  // hard-coded historical release name.
  assert.match(updates, /updaterSnapshot\.currentRelease\.releaseName/)
  assert.doesNotMatch(updates, /data-markdown-heading="Rovai AI v/)
  // Durable identity: the isolated data root keeps the historical database name,
  // and the appId/name that the updater feeds on is never re-derived here.
  assert.match(updates, /'rovai\.sqlite'/)
  assert.doesNotMatch(updates, /app\.setName\(|app\.getPath\(|getAppId\(/)
})

test('the Linux Server smoke drives the entry program the package ships', () => {
  const smoke = read('scripts/smoke-linux-server.py')
  assert.match(smoke, /SERVER_GENERATIONS = \{/)
  assert.match(smoke, /CURRENT_SERVER_GENERATION = 'loom'/)
  assert.match(smoke, /'server': 'loom-server'/)
  assert.match(smoke, /'server': 'rovai-server'/)
  assert.match(smoke, /def detect_server_layout\(package\):/)
  assert.match(smoke, /server_generation, server_layout = detect_server_layout\(package\)/)
  assert.match(smoke, /binary = str\(package \/ server_layout\['server'\]\)/)
  assert.match(smoke, /server_layout\['database'\]/)
  // No fixed entry program and no fixed database name survive in the body.
  assert.doesNotMatch(smoke, /package \/ 'rovai-server'/)
  assert.doesNotMatch(smoke, /data \/ 'rovai\.sqlite'\)\.is_file/)
  // The gate's data root, environment and protocol are unchanged.
  assert.match(smoke, /'--data-dir', str\(data\), '--listen', '127\.0\.0\.1:0'/)
  assert.match(smoke, /environment = \{'HOME': str\(home\), 'PATH': str\(isolated_path\), 'LANG': 'C\.UTF-8'\}/)
  assert.match(smoke, /'protocolVersion': 5/)
})
