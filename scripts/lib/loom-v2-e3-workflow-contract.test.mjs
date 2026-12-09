import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const workflowFile = fileURLToPath(new URL('../../.github/workflows/loom-v2-e3-windows.yml', import.meta.url))
const workflow = readFileSync(workflowFile, 'utf8')
const sourcePackage = JSON.parse(readFileSync(new URL('../runtime/pi-source/package.json', import.meta.url), 'utf8'))
const sourceLock = JSON.parse(readFileSync(new URL('../runtime/pi-source/package-lock.json', import.meta.url), 'utf8'))

const PRODUCT_PROGRAMS = new Set(['loom', 'loom-core', 'loom-host', 'loom-server', 'loom-node', 'loom-pi-launcher'])

function assertProductExecutables (source, label) {
  const references = [...source.matchAll(/(?:target[\\/]debug|win-unpacked|resources[\\/]bin)[\\/]([A-Za-z0-9_.-]+\.exe)/gu)]
  for (const match of references) {
    const program = match[1].toLowerCase().replace(/\.exe$/u, '')
    assert.ok(PRODUCT_PROGRAMS.has(program), `${label}: unexpected executable ${match[1]}`)
  }
}

function uploadedPrograms (source) {
  return [...source.matchAll(/^\s{12}(?:\S*[\\/])?([A-Za-z0-9_.-]+\.exe)\s*$/gmu)].map((match) => match[1].toLowerCase()).sort()
}

function assertExecutableSet (source, allowed, label) {
  const names = [...source.matchAll(/\b([A-Za-z0-9_.-]+\.exe)\b/gu)].map((match) => match[1].toLowerCase())
  for (const name of names) assert.ok(allowed.has(name), `${label}: unexpected executable ${name}`)
}

test('V2 E3 Windows CI is opt-in/PR only with read-only repository access', () => {
  assert.match(workflow, /^on:\s*$/m)
  assert.match(workflow, /^  workflow_dispatch:\s*$/m)
  assert.match(workflow, /^  pull_request:\s*$/m)
  assert.doesNotMatch(workflow, /^  (?:push|schedule|release|workflow_run):/m)
  assert.match(workflow, /^permissions:\s*\r?\n  contents: read\s*\r?\n  actions: read\s*$/m)
  assert.doesNotMatch(workflow, /^  (?:contents|actions|packages|id-token): write\s*$/m)
  assert.match(workflow, /persist-credentials: false/)
  assert.doesNotMatch(workflow, /secrets\./)
  assert.match(workflow, /runs-on: windows-2022/)
})

test('V2 E3 runs the same-source managed workflow CLI owner without an optional skip', () => {
  const gate = workflow.split('      - name: Verify same-source managed workflow CLI through real processes')[1]?.split('      - name:')[0]
  assert.ok(gate, 'the real CLI owner must be a dedicated post-build gate')
  assert.ok(workflow.indexOf('cargo build --locked') < workflow.indexOf('name: Verify same-source managed workflow CLI through real processes'))
  // The gate names exactly the current user-visible workflow CLI program.
  assert.match(gate, /LOOM_MANAGED_WORKFLOW_CLI = \(Resolve-Path 'target\/debug\/loom\.exe' -ErrorAction Stop\)\.Path/)
  assertExecutableSet(gate, new Set(['loom.exe']), 'managed workflow CLI gate')
  assert.match(gate, /Remove-Item Env:LOOM_MANAGED_WORKFLOW_BASELINE_CLI -ErrorAction SilentlyContinue/)
  assert.match(gate, /node --test --test-reporter=tap scripts\/lib\/loom-workflow-cli\.test\.mjs/)
  assert.match(gate, /\$workflowCliExit -ne 0/)
  for (const count of ['# tests 1', '# pass 1', '# fail 0', '# skipped 0']) assert.ok(gate.includes(count))
  assert.doesNotMatch(gate, /continue-on-error|if:.*false/)
})

test('V2 E3 CI pins versions and isolates both native Host and managed Pi', () => {
  assert.match(workflow, /node-version: 24\.14\.1/)
  assert.match(workflow, /pnpm@11\.20\.0/)
  assert.match(workflow, /rustup toolchain install 1\.97\.1/)
  assert.match(workflow, /pnpm install --frozen-lockfile/)
  assert.match(workflow, /cargo build --locked -p loom-host -p loom-core -p loom-pi-launcher -p loom-node --bins --jobs 2/)
  assert.match(workflow, /pnpm build:web/)
  assert.equal(sourcePackage.dependencies['@earendil-works/pi-coding-agent'], '1.8.0')
  assert.match(workflow, /npm ci --prefix \$sourceRoot --ignore-scripts --no-audit --no-fund/)
  assert.match(workflow, /Pi source lock changed during installation/)
  assert.match(workflow, /package-embedded-pi\.mjs --source/)
  assert.match(workflow, /package-embedded-pi\.mjs --verify/)
  for (const line of workflow.split(/\r?\n/).filter(line => /\buses:/.test(line))) {
    assert.match(line.trim(), /^uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40}\s+# v\d+$/, line)
  }
})

test('V2 E3 CI fails on skip and cannot silently promote E3 to E4-E7', () => {
  assert.match(workflow, /loom-v2-official-host-electron-review\.test\.mjs/)
  assert.match(workflow, /--test-reporter=tap/)
  assert.match(workflow, /# tests 1/)
  assert.match(workflow, /# pass 1/)
  assert.match(workflow, /# fail 0/)
  assert.match(workflow, /# skipped 0/)
  assert.match(workflow, /humanClickedUI = \$false/)
  assert.match(workflow, /mockProvider = \$true/)
  assert.match(workflow, /realExternalProvider = \$false/)
  for (const gate of ['E4', 'E5', 'E6', 'E7']) assert.match(workflow, new RegExp(`\\b${gate} = 'NOT_RUN'`))
  assert.match(workflow, /dependencyTreeSourceLock = 'committed npm lockfile with registry integrity; npm ci --ignore-scripts'/)
  assert.match(workflow, /piManifestTreeSha256 = \$piManifest\.treeSha256/)
  assert.match(workflow, /piDependencyClosureSha256 = \$closureSha/)
  assert.match(workflow, /piSourceLockSha256 = \$sourceLockSha/)
})

test('Pi source dependency lock pins every package to public registry bytes', () => {
  assert.equal(sourceLock.lockfileVersion, 3)
  assert.equal(sourceLock.packages[''].dependencies['@earendil-works/pi-coding-agent'], '1.8.0')
  const packages = Object.entries(sourceLock.packages).filter(([path]) => path !== '')
  assert.ok(packages.length > 0)
  for (const [path, entry] of packages) {
    assert.ok(path.startsWith('node_modules/'), `unexpected lock path: ${path}`)
    assert.match(entry.version, /^\d+\.\d+\.\d+(?:[-+].*)?$/, path)
    assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]+=*$/, path)
    const source = new URL(entry.resolved)
    assert.equal(source.protocol, 'https:', path)
    assert.equal(source.hostname, 'registry.npmjs.org', path)
    assert.equal(source.username + source.password + source.search + source.hash, '', path)
    assert.equal(entry.link, undefined, path)
  }
})

// The Pi source closure, the Node packager and the runtime crate must pin one exact version.
test('embedded Pi version pin agrees across the source closure, packager and runtime crate', () => {
  const expected = sourcePackage.dependencies['@earendil-works/pi-coding-agent']
  const packager = readFileSync(new URL('../package-embedded-pi.mjs', import.meta.url), 'utf8')
  const crate = readFileSync(new URL('../../crates/loom-core/src/embedded_pi.rs', import.meta.url), 'utf8')
  assert.equal(/^export const EMBEDDED_PI_VERSION = '([^']+)'$/mu.exec(packager)?.[1], expected, 'scripts/package-embedded-pi.mjs')
  assert.equal(/^pub const EMBEDDED_PI_VERSION: &str = "([^"]+)";$/mu.exec(crate)?.[1], expected, 'crates/loom-core/src/embedded_pi.rs')
})

test('V2 E3 CI uploads only validated, short-lived text evidence', () => {
  const upload = workflow.split('      - name: Upload only validated candidate E3 evidence (no build binaries)')[1]?.split('      - name:')[0]
  assert.ok(upload, 'the validated E3 evidence upload must exist')
  assert.match(upload, /^ {8}if: success\(\)$/m)
  assert.doesNotMatch(workflow, /if: always\(\)/)
  assert.match(upload, /^ {10}retention-days: 7$/m)
  assert.match(upload, /if-no-files-found: error/)
  assert.match(upload, /e3-tap\.txt/)
  assert.match(upload, /e3-manifest\.json/)
  assert.match(workflow, /Potential credential-shaped output in TAP/)
  assert.doesNotMatch(workflow, /^\s+(?:docker\s+(?:push|login)|gh\s+release|git\s+push)/m)
})

test('compiler outputs stay explicitly unaccepted and omit runtime state', () => {
  assert.match(workflow, /qualification = 'compile-only-development-candidate'/)
  assert.match(workflow, /embeddedPiIncluded = \$false/)
  assert.match(workflow, /E3 = 'NOT_RUN'/)
  assert.match(workflow, /Same-source Core\/helper binaries missing/)
  const upload = workflow.split('name: loom-v2-compile-only-windows-')[1]?.split('      - name:')[0]
  assert.ok(upload)
  assert.match(upload, /^ {10}retention-days: 3$/m)
  for (const path of ['loom-host.exe', 'loom-core.exe', 'loom.exe', 'compile-only-manifest.json', 'out/web/']) assert.ok(upload.includes(path))
  // The compile-only upload contains the exact current program set and nothing else.
  assert.deepEqual(uploadedPrograms(upload), ['loom-core.exe', 'loom-host.exe', 'loom-node.exe', 'loom-pi-launcher.exe', 'loom-server.exe', 'loom.exe'])
  assertProductExecutables(upload, 'compile-only upload')
  assert.doesNotMatch(upload, /(?:auth\.json|models\.json|\.env|_artifacts|userData|\.sqlite|\.db|sessions\/)/)
  assert.ok(workflow.indexOf('compile-only-development-candidate') < workflow.indexOf('Test real guarded Pi + official Host'))
})

test('complete preview is assembled after E3 without claiming real-provider or Owner acceptance', () => {
  const assembly = workflow.indexOf('name: Assemble isolated personal preview only after E3 passes')
  const acceptance = workflow.indexOf('name: Test real guarded Pi + official Host')
  assert.ok(assembly > acceptance && acceptance > 0)
  const section = workflow.slice(assembly, workflow.indexOf('name: Upload only validated candidate E3 evidence'))
  assert.match(section, /if: success\(\)/)
  assert.match(section, /package-embedded-pi\.mjs --verify --destination/)
  assert.match(section, /realProviderVerified = \$false/)
  assert.match(section, /ownerAccepted = \$false/)
  assert.match(section, /dailyDataIncluded = \$false/)
  assert.match(section, /Get-ChildItem -LiteralPath \$kit -File -Recurse -Force/)
  const launcher = readFileSync(new URL('../start-loom-personal.cmd', import.meta.url), 'utf8')
  assert.match(launcher, /setlocal EnableExtensions/)
  assert.match(launcher, /if not exist "%~dp0Manage-Loom\.ps1"/)
  assert.match(launcher, /-Action Portable -PackageDirectory/)
  assert.doesNotMatch(launcher, /--data-dir/)
  assertExecutableSet(launcher, new Set(['powershell.exe']), 'personal launcher')
  const manager = readFileSync(new URL('../manage-loom-personal.ps1', import.meta.url), 'utf8')
  assert.match(manager, /Join-Path \$env:LOCALAPPDATA 'LOOM\\personal-preview-20261116'/)
  assert.match(manager, /--data-dir \$DataRoot --listen "127\.0\.0\.1:\$ListenPort"/)
  assert.match(manager, /\$env:LOOM_EMBEDDED_PI_ROOT = Join-Path \$Root 'runtime\\pi'/)
  assert.doesNotMatch(launcher, /(?:taskkill|setx|schtasks|sc\.exe|--allow-insecure-lan)/i)
})

// The static public icon must pass the real authenticated Host boundary, not only Vite.
test('candidate CI validates real Host brand routes and retains the same-source device Node', () => {
  assert.match(workflow, /name: Test exact public brand routes over real Host HTTP/)
  assert.match(workflow, /--test-name-pattern="Desktop and Web share one Core" scripts\/lib\/host-web\.test\.mjs/)
  assert.match(workflow, /Same-source device Node missing/)
  assert.match(workflow, /target\/debug\/loom-node\.exe/)
  const assembly = workflow.slice(workflow.indexOf('name: Assemble isolated personal preview only after E3 passes'))
  assert.match(assembly, /'loom-host', 'loom-server', 'loom-core', 'loom', 'loom-node'/)
})

// The node channel is the other half of E3: it must pair over a real TLS hop against the
// Host this job built, keep its TAP inside the uploaded evidence directory, and never be
// able to read as a pass through a skip, an ignored exit code or a tolerated step failure.
test('candidate runs the node pairing TLS acceptance fail-closed after the real Host brand gate', () => {
  const steps = workflow.split(/\r?\n(?= {6}- name: )/)
  const indexOfStep = prefix => steps.findIndex(entry => entry.startsWith(`      - name: ${prefix}`))
  // The gate belongs to the single E3 job; a second job could run it with other semantics.
  const jobsSection = workflow.split(/^jobs:\r?\n/m)[1] ?? ''
  assert.deepEqual((jobsSection.match(/^ {2}[a-z][\w-]*:\r?\n/gm) ?? []).map(line => line.trim()), ['e3-windows:'])

  const stepName = 'Verify the node pairing channel over a real TLS termination'
  // The gate must exist exactly once and at job-step indentation, so it cannot be shadowed
  // by, or hidden inside, a neighbouring step.
  const declaredSteps = (workflow.match(/^ {6}- name: .*$/gm) ?? []).map(line => line.replace(/^ {6}- name: /, '').trim())
  assert.deepEqual(declaredSteps.filter(name => name === stepName), [stepName],
    'the node pairing TLS gate must be declared exactly once as a job step')

  const build = indexOfStep('Fresh official Host and native Pi launcher')
  const brand = indexOfStep('Test exact public brand routes over real Host HTTP')
  const pairing = indexOfStep(stepName)
  const piStaging = indexOfStep('Stage exact pinned Pi into isolated repository runtime directory')
  const acceptance = indexOfStep('Test real guarded Pi + official Host + production Web Electron (E3 only)')
  assert.ok(build > 0 && brand > build, 'the brand gate must consume the Host built by this job')
  assert.ok(pairing > brand, 'the node pairing TLS gate must run after the real Host brand routes')
  assert.ok(piStaging > pairing, 'the node pairing TLS gate must run before Pi is staged')
  assert.ok(acceptance > piStaging, 'the node pairing TLS gate must run before the E3 Electron acceptance')

  const step = steps[pairing]
  assert.match(step, /^ {6}- name: Verify the node pairing channel over a real TLS termination\r?\n {8}shell: pwsh\r?\n {8}run: \|\r?\n/m)
  // A step-level condition would let the whole gate be skipped without a TAP.
  assert.doesNotMatch(step, /^ {8}if:/m)
  assert.match(step, /^ {10}\$ErrorActionPreference = 'Stop'$/m)
  // Fail closed on missing inputs: no silent fallback path, no inherited TAP directory.
  assert.match(step, /^ {10}if \(!\(Test-Path -LiteralPath 'target\/debug\/loom-host\.exe' -PathType Leaf\)\) \{ throw /m)
  // The env var name stays LOOM_HOST_BIN; only the executable is loom-named.
  assert.match(step, /^ {10}\$env:LOOM_HOST_BIN = \(Resolve-Path 'target\/debug\/loom-host\.exe'\)\.Path$/m)
  assertExecutableSet(step, new Set(['loom-host.exe']), 'node pairing TLS gate')
  assert.match(step, /^ {10}if \(\[string\]::IsNullOrWhiteSpace\(\$env:RUNNER_TEMP\)\) \{ throw /m)
  // Exact command, reporter and budget: a different timeout is a different gate.
  assert.match(step, /^ {10}node --test --test-force-exit --test-reporter=tap --test-timeout=420000 scripts\/lib\/loom-v2-node-pair-tls\.test\.mjs 2>&1 \| Tee-Object -FilePath \$tapFile$/m)
  const evidenceDirectory = /Join-Path \$env:RUNNER_TEMP '([^']+)'/.exec(step)?.[1]
  const tapName = /Join-Path \$evidence '([^']+)'/.exec(step)?.[1]
  assert.equal(evidenceDirectory, 'loom-v2-e3')
  assert.equal(tapName, 'node-pair-tls-tap.txt')
  assert.match(step, /^ {10}\$tapFile = Join-Path \$evidence 'node-pair-tls-tap\.txt'$/m)
  // The TAP reaches the console and the file, and a non-zero exit ends the step here.
  assert.match(step, /^ {10}\$exit = \$LASTEXITCODE$/m)
  assert.match(step, /^ {10}if \(\$exit -ne 0\) \{ throw /m)
  assert.match(step, /^ {10}if \(!\(Test-Path -LiteralPath \$tapFile -PathType Leaf\) -or \(Get-Item -LiteralPath \$tapFile\)\.Length -eq 0\) \{ throw 'Node pairing TLS TAP evidence was not written' \}$/m)
  // The summary is matched literally, so a skip or a substring cannot satisfy it.
  assert.match(step, /^ {10}\$tap = Get-Content -LiteralPath \$tapFile -Raw$/m)
  assert.match(step, /^ {10}if \(\$tap -notmatch '\(\?m\)\^# fail 0\\s\*\$'\) \{ throw 'Node pairing TLS TAP summary is missing or reports a failure' \}$/m)
  assert.doesNotMatch(step, /continue-on-error|\$LASTEXITCODE *= *0|\$exit *= *0/)

  const uploadIndex = indexOfStep('Upload only validated candidate E3 evidence (no build binaries)')
  assert.ok(uploadIndex > pairing, 'the pairing TAP must be retained by the existing E3 evidence upload')
  const upload = steps[uploadIndex]
  assert.match(upload, /^ {8}if: success\(\)$/m)
  assert.match(upload, /^ {8}uses: actions\/upload-artifact@[0-9a-f]{40} # v4$/m)
  assert.match(upload, /^ {10}name: loom-v2-e3-win-\$\{\{ env\.LOOM_SOURCE_COMMIT \}\}$/m)
  assert.match(upload, /^ {10}retention-days: 7$/m)
  assert.match(upload, /^ {10}path: \|$/m)
  // The upload path block must admit the exact TAP file this step wrote, exactly once.
  const tapPath = '${{ runner.temp }}/' + evidenceDirectory + '/' + tapName
  const uploadedPaths = (upload.split(/^ {10}path: \|\r?\n/m)[1] ?? '')
    .split(/\r?\n/)
    .filter(line => line.startsWith('            '))
    .map(line => line.trim())
  assert.equal(uploadedPaths.filter(entry => entry === tapPath).length, 1,
    'the uploaded evidence paths must carry the exact TAP this step wrote exactly once')
  assert.match(upload, /if-no-files-found: error/)
  assert.doesNotMatch(upload, /continue-on-error|if: always\(\)/)
})

// The Windows E3 job only protects the branch when a PR actually re-runs it. The TLS gate
// lives in `scripts/lib/loom-v2-*`, but the modules it imports directly (the loopback proxy
// and the Camp files root helper) do not match that glob, so each dependency needs its own
// exact entry. Widening the filter to all of `scripts/lib` would fire a 90 minute Windows
// job for unrelated tooling.
test('candidate PR paths re-trigger the E3 job for the node pairing TLS test and its proxy module', () => {
  const prBlock = (workflow.split(/^  pull_request:\r?\n/m)[1] ?? '').split(/^permissions:/m)[0]
  assert.ok(prBlock, 'the pull_request trigger block must exist')
  const pathsBlock = prBlock.split(/^ {4}paths:\r?\n/m)[1]
  assert.ok(pathsBlock, 'the pull_request trigger must declare an explicit paths filter')
  const entries = pathsBlock.split(/\r?\n/).filter(line => line.startsWith('      - ')).map(line => line.slice(8).trim())
  assert.ok(entries.length > 10, 'the trigger filter must list explicit repository paths')
  assert.deepEqual(entries, [...new Set(entries)], 'the trigger paths must not be duplicated')
  assert.ok(entries.includes('.github/workflows/loom-v2-e3-windows.yml'), 'editing this workflow must re-trigger it')
  assert.ok(entries.includes('scripts/lib/loom-v2-*'), 'the TLS test itself must stay a trigger path')
  assert.ok(entries.includes('scripts/lib/loom-node-tls-proxy.mjs'),
    'the proxy module the TLS test imports must be an explicit trigger path')
  assert.ok(entries.includes('scripts/lib/runtime-camp-files-root.mjs'),
    'the Camp files root helper the TLS test imports must be an explicit trigger path')
  const widening = new Set(['scripts', 'scripts/**', 'scripts/*', 'scripts/lib', 'scripts/lib/**', 'scripts/lib/*'])
  for (const entry of entries) {
    assert.ok(!entry.startsWith('/') && !entry.includes('..'), `trigger paths must stay inside the repository: ${entry}`)
    assert.ok(!widening.has(entry), `the trigger filter must not widen to every script: ${entry}`)
  }
  const covered = path => entries.some(entry => {
    const prefix = entry.replace(/\*\*?$/, '')
    return entry.includes('*') ? path.startsWith(prefix) : path === entry
  })
  assert.ok(covered('scripts/lib/loom-v2-node-pair-tls.test.mjs'), 'the TLS test must re-trigger the job')
  assert.ok(covered('scripts/lib/loom-node-tls-proxy.mjs'), 'the TLS proxy module must re-trigger the job')
  assert.ok(covered('scripts/lib/runtime-camp-files-root.mjs'),
    'the Camp files root helper must re-trigger the job')
  // Those exact entries are only meaningful while the TLS test really imports those modules.
  const tlsTest = readFileSync(new URL('./loom-v2-node-pair-tls.test.mjs', import.meta.url), 'utf8')
  assert.match(tlsTest, /^import \{ coreDataDirectoryArguments, removeEphemeralRuntimeCampFilesRoot \} from '\.\/runtime-camp-files-root\.mjs'$/m)
  assert.match(tlsTest, /^import \{ isLoopbackAddress, startLoopbackTlsProxy \} from '\.\/loom-node-tls-proxy\.mjs'$/m)
})

test('uploaded preview preserves hidden dependencies and is independently downloaded and verified', () => {
  const upload = workflow.indexOf('name: Upload complete non-release personal preview')
  const download = workflow.indexOf('name: Download the actual uploaded preview for delivery verification')
  const verify = workflow.indexOf('name: Verify the delivered preview byte for byte including hidden dependencies')
  assert.ok(upload > 0 && download > upload && verify > download)
  const section = workflow.slice(upload, download)
  assert.match(section, /include-hidden-files: true/)
  assert.match(section, /path: \$\{\{ runner.temp \}\}\/loom-personal-preview\//)
  assert.match(workflow.slice(download, verify), /actions\/download-artifact@[0-9a-f]{40}/)
  assert.match(section, /id: upload_preview/)
  assert.match(section, /\$attempt -lt 6/)
  assert.match(section, /artifact\.workflow_run\.id/)
  assert.match(section, /delivery verification remains blocked/)
  const retrieved = workflow.slice(download, verify)
  assert.match(retrieved, /artifact-ids: \$\{\{ steps\.upload_preview\.outputs\.artifact-id \}\}/)
  assert.match(retrieved, /github-token: \$\{\{ github\.token \}\}/)
  assert.match(retrieved, /merge-multiple: true/)
  assert.doesNotMatch(retrieved, /continue-on-error/)
  const verification = workflow.slice(verify)
  assert.match(verification, /Delivered package omitted/)
  assert.match(verification, /Delivered package hash mismatch/)
  assert.match(verification, /package-embedded-pi\.mjs --verify/)
  assert.match(verification, /Get-ChildItem -LiteralPath \$kit -File -Recurse -Force/)
  assert.match(verification, /delivery-manifest\.json/)
})

test('candidate ships a pinned inactive Pi Purge closure and verifies it after download', () => {
  const source = workflow.indexOf('name: Checkout pinned optional Pi Purge source')
  const check = workflow.indexOf('name: Verify Pi Purge source and managed adapter without a model')
  const build = workflow.indexOf('name: Fresh official Host and native Pi launcher')
  assert.ok(source > 0 && check > source && build > check)
  const checkout = workflow.slice(source, check)
  assert.match(checkout, /repository: ZiChuanLan\/pi-purge/)
  assert.match(checkout, /ref: d0196ccfd773b0ed342bd2f25372aff65f1a4a53/)
  assert.match(checkout, /persist-credentials: false/)
  assert.match(workflow.slice(check, build), /983a3c3cc3011928a33805d84414060729fd2aa81822bc7ba94008943a65d71d/)
  assert.match(workflow.slice(check, build), /loom-v2-pi-purge-extension\.test\.mjs/)
  const assembly = workflow.slice(workflow.indexOf('name: Assemble isolated personal preview only after E3 passes'))
  assert.match(assembly, /runtime\/extensions\/pi-purge/)
  assert.match(assembly, /piPurgeDefaultEnabled = \$false/)
  assert.match(assembly, /piPurgeCoreUiBindingVerified = \$false/)
  assert.match(assembly, /Delivered optional Pi Purge closed manifest verification failed/)
  assert.match(assembly, /Optional Pi Purge has an invalid delivery qualification/)
})

test('candidate verifies native Codex effective-policy test execution rather than an empty filter', () => {
  assert.match(workflow, /name: Reject native Codex sandbox disagreement before model dispatch/)
  assert.match(workflow, /codex::native_policy_tests::effective_sandbox_readback_matches_the_requested_mode_or_fails_closed -- --exact/)
  assert.match(workflow, /Native Codex policy regression did not execute exactly once/)
  assert.match(workflow, /CARGO_PROFILE_TEST_DEBUG: '0'/)
})

// The node Hub unit tests live under `nodes::tests`, which the computer-filtered cargo
// invocations never reach. They must actually run on Windows and stay fail-closed: a
// swallowed exit code, a missing result summary or a tolerated failure must end the step.
test('candidate runs the loom-web node unit tests fail-closed in the computer safety step', () => {
  const steps = workflow.split(/\r?\n(?= {6}- name: )/)
  const step = steps[steps.findIndex(entry => entry.startsWith('      - name: Verify computer consent and assistant revocation'))]
  assert.ok(step, 'the computer consent/revocation step must exist')
  assert.match(step, /^ {8}shell: pwsh\r?$/m)
  assert.match(step, /^ {10}\$log = Join-Path \$env:RUNNER_TEMP 'loom-computer-safety-tests\.log'\r?$/m)
  // Exact command: a different package, filter or thread setting is a different gate.
  const command = 'cargo test --locked -p loom-web --lib nodes::tests:: -- --test-threads=1 *> $log'
  assert.equal(step.split(/\r?\n/).filter(line => line.trim() === command).length, 1,
    'the node unit tests must run exactly once with the exact package, filter and thread setting')
  // The gate belongs to this step and must stay after both existing computer gates.
  const manualComputer = step.indexOf('cargo test --locked -p loom-web --lib computer::tests::')
  const nodeTests = step.indexOf(command)
  assert.ok(manualComputer > 0 && nodeTests > manualComputer,
    'the node unit tests must run after the existing computer gates in the same step')
  // Fail closed on the reused log: exit code, tail, throw and the exact result summary.
  const block = step.slice(nodeTests)
  assert.match(block, /^ {10}\$code = \$LASTEXITCODE\r?$/m)
  assert.match(block, /^ {10}Get-Content -LiteralPath \$log -Tail [1-9][0-9]*\r?$/m)
  assert.match(block, /^ {10}if \(\$code -ne 0\) \{ throw '[^']+' \}\r?$/m)
  assert.match(block, /^ {10}\$text = Get-Content -LiteralPath \$log -Raw\r?$/m)
  const resultLine = block.split(/\r?\n/).find(line => line.includes('$text -notmatch'))
  assert.ok(resultLine, 'the node tests need an explicit test-result assertion')
  assert.ok(resultLine.includes("'test result: ok\\. [1-9][0-9]* passed; 0 failed; 0 ignored;'"),
    'the node result assertion must require a non-empty pass with zero failures and zero ignores')
  assert.ok(/\{ throw '[^']+' \}$/.test(resultLine), 'a missing node result summary must throw')
  assert.doesNotMatch(step, /continue-on-error/)
  assert.doesNotMatch(block, /\$LASTEXITCODE *= *0|\$code *= *0/)
})

test('candidate builds and re-verifies the private Hook closure with one provenance digest', () => {
  const staging = workflow.indexOf('name: Stage the fixed private DSH Hook executor')
  const acceptance = workflow.indexOf('name: Test real guarded Pi + official Host')
  const assembly = workflow.indexOf('name: Assemble isolated personal preview')
  const download = workflow.indexOf('name: Verify the delivered preview byte for byte')
  assert.ok(staging > 0 && acceptance > staging && assembly > acceptance && download > assembly)
  const stage = workflow.slice(staging, acceptance)
  assert.match(stage, /node scripts\/package-dsh-hook-executor\.mjs\s/)
  assert.match(stage, /package-dsh-hook-executor\.mjs --verify/)
  assert.match(stage, /accept-local-hook-executor\.mjs --bundle resources\/runtime\/dsh-hook-executor --node resources\/runtime\/pi\/node\/node\.exe/)
  assert.match(stage, /\$hookProof\.checks\.Count -ne 5/)
  assert.match(stage, /PASS_PRIVATE_EXECUTOR_ONLY/)
  assert.doesNotMatch(stage, /--source|AppData|_artifacts/)
  const pack = workflow.slice(assembly, download)
  assert.match(pack, /Copy-Item resources\/runtime\/dsh-hook-executor/)
  assert.match(pack, /dshHookExecutor = \[ordered\]@\{[^}]*manifestSha256 = \$hookManifestSha/)
  assert.match(pack, /lockSha256 = \$hookBundle\.lockSha256/)
  assert.match(pack, /package-dsh-hook-executor\.mjs --verify --destination/)
  const delivered = workflow.slice(download)
  assert.match(delivered, /package-dsh-hook-executor\.mjs --verify --destination/)
  assert.match(delivered, /\$manifest\.dshHookExecutor\.manifestSha256 -cne \$deliveredHookSha/)
  assert.match(delivered, /Delivered Hook provenance does not match the candidate manifest/)
  assert.match(delivered, /loom-hook-executor-evidence\.json/)
})

// The delivered Windows program names and environment contract are LOOM. Every
// product executable reference in the workflow and upload manifests must be one
// of the six current programs; unknown program names fail this gate.
test('candidate workflow references only loom-named executables', () => {
  assertProductExecutables(workflow, 'workflow')
  const buildStep = workflow.split('      - name: Fresh official Host and native Pi launcher')[1]?.split('      - name:')[0]
  assert.ok(buildStep, 'the native build step must exist')
  for (const name of ['loom-host', 'loom-server', 'loom-core', 'loom', 'loom-node', 'loom-pi-launcher']) {
    assert.ok(buildStep.includes(`target/debug/${name}.exe`), `the build step must produce ${name}.exe`)
  }
  // Current contracts: crate/package names, LOOM_* environment variables and
  // the loom.sqlite data path are the only accepted spellings.
  assert.match(workflow, /cargo build --locked -p loom-host -p loom-core -p loom-pi-launcher -p loom-node --bins --jobs 2/)
  assert.match(workflow, /\$env:LOOM_HOST_BIN = /)
  assert.match(workflow, /crates\/loom-core\/src\/db\.rs/)
  // The personal-preview assembly copies exactly the five top-level LOOM
  // programs (loom-pi-launcher is packaged inside runtime/pi/pi.exe).
  const assembly = workflow.split('      - name: Assemble isolated personal preview only after E3 passes')[1]?.split('      - name:')[0]
  assert.ok(assembly, 'the personal preview assembly step must exist')
  assert.match(assembly, /@\('loom-host', 'loom-server', 'loom-core', 'loom', 'loom-node'\)/)
  assertProductExecutables(assembly, 'personal preview assembly')
})
