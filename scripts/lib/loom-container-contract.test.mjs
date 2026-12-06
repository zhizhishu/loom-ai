import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const repo = new URL('../../', import.meta.url)
const read = relative => readFileSync(fileURLToPath(new URL(relative, repo)), 'utf8').replace(/\r\n/g, '\n')

const workflow = read('.github/workflows/loom-v2-container.yml')
const dockerfile = read('docker/Dockerfile')
const entrypoint = read('docker/entrypoint.sh')
const dockerignore = read('.dockerignore')
const readme = read('docker/README.md')

// This suite is a static contract only: it needs no Docker daemon, no network
// and no Server binary, so it can run before any build work is spent.

test('the container workflow checks main and candidate branches with opt-in dispatch publishing', () => {
  assert.match(workflow, /^on:\s*$/m)
  assert.match(workflow, /^  workflow_dispatch:\s*$/m)
  assert.match(workflow, /^  push:\s*$/m)
  const branches = workflow.match(/^    branches:\n((?:      - [^\n]+\n)+)/m)?.[1]
  assert.ok(branches, 'push must declare its branch allowlist')
  assert.deepEqual(branches.trim().split('\n').map(line => line.trim()), ['- main', "- 'cand/*'"])
  assert.match(workflow, /^    paths:\s*$/m)
  for (const path of ['docker/**', 'scripts/package-embedded-pi.mjs', 'scripts/runtime/pi-source/**', '.github/workflows/loom-v2-container.yml', '.github/workflows/loom-v2-e3-linux.yml', '.github/workflows/full-check.yml', 'scripts/lib/loom-container-contract.test.mjs']) {
    assert.ok(workflow.includes(`      - ${path}`), `push paths must include ${path}`)
  }
  assert.doesNotMatch(workflow, /^  (?:pull_request|pull_request_target|pull_request_review|merge_group|schedule|release|workflow_run|repository_dispatch|issues):/m)
  assert.match(workflow, /if \[ "\$GITHUB_EVENT_NAME" = workflow_dispatch \] && \[ "\$PUBLISH_INPUT" = true \]/)
  assert.match(workflow, /publish=false/)
  assert.equal((workflow.match(/if: steps\.publish\.outputs\.publish == 'true'/g) || []).length, 3)
})

test('the container workflow cannot release, merge or widen repository access', () => {
  assert.match(workflow, /^permissions:\s*\n  contents: read\s*$/m)
  assert.match(workflow, /^    permissions:\s*\n      contents: read\n      packages: write\s*$/m)
  assert.doesNotMatch(workflow, /contents: write/)
  assert.doesNotMatch(workflow, /gh release|--draft|release-tag\.txt|server-channel\.txt|git push|git merge/)
  assert.doesNotMatch(workflow, /secrets\./)
  assert.match(workflow, /GHCR_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(workflow, /docker login ghcr\.io --username "\$\{\{ github\.actor \}\}" --password-stdin/)
  for (const line of workflow.split(/\r?\n/).filter(line => /\buses:/.test(line))) {
    assert.match(line.trim(), /^uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40}\s+# v\d+$/, line)
  }
})

test('the container workflow pins the toolchain and builds a release-profile candidate', () => {
  assert.match(workflow, /runs-on: ubuntu-22\.04/)
  assert.match(workflow, /LOOM_RUST_VERSION: 1\.97\.1/)
  assert.match(workflow, /LOOM_NODE_VERSION: 24\.14\.1/)
  assert.match(workflow, /LOOM_PNPM_VERSION: 11\.20\.0/)
  assert.match(workflow, /^          version: 11\.20\.0$/m)
  assert.match(workflow, /rustup toolchain install "\$LOOM_RUST_VERSION" --profile minimal/)
  assert.match(workflow, /node-version: \$\{\{ env\.LOOM_NODE_VERSION \}\}/)
  assert.match(workflow, /^        run: node scripts\/build-server\.mjs --target-key linux-x64$/m)
  assert.doesNotMatch(workflow, /build-server\.mjs[^\n]*--debug/)
  assert.match(workflow, /manifest\.profile !== "release"/)
  assert.equal((workflow.match(/--build-arg BUILD_PROFILE=release/g) || []).length, 2)
  assert.match(workflow, /manifest\.dirty !== false/)
  assert.match(dockerfile, /^ARG BUILD_PROFILE=release$/m)
  assert.match(workflow, /run: node --test[^\n]*scripts\/lib\/server-pi-runtime\.test\.mjs/)
})

test('the container stages a locked native Pi bundle outside the checkout before Server packaging', () => {
  const stage = workflow.slice(workflow.indexOf('      - name: Stage and verify the native Linux Pi bundle'), workflow.indexOf('      - name: Refuse a dirty or mismatched package manifest'))
  assert.match(stage, /source="\$RUNNER_TEMP\/loom-pi-source"/)
  assert.match(stage, /bundle="\$RUNNER_TEMP\/loom-pi-runtime"/)
  assert.match(stage, /cp scripts\/runtime\/pi-source\/package\.json scripts\/runtime\/pi-source\/package-lock\.json "\$source\/"/)
  assert.match(stage, /\(cd "\$source" && npm ci --ignore-scripts --no-audit --no-fund\)/)
  assert.match(stage, /cargo build --locked -p loom-pi-launcher --release/)
  assert.match(stage, /--source "\$source\/node_modules\/@earendil-works\/pi-coding-agent"/)
  assert.match(stage, /--node "\$\(readlink -f "\$\(command -v node\)"\)"/)
  assert.match(stage, /--launcher-built target\/release\/loom-pi-launcher/)
  assert.match(stage, /--destination "\$bundle"/)
  assert.match(stage, /node scripts\/package-embedded-pi\.mjs --verify --destination "\$bundle"/)
  assert.match(stage, /LOOM_PI_RUNTIME_DIR: \$\{\{ runner\.temp \}\}\/loom-pi-runtime/)
  assert.doesNotMatch(stage, /resources\/runtime\/pi|out\/pi-source/)
  for (const file of ['runtime/pi/pi-bundle.json', 'runtime/pi/pi', 'runtime/pi/node/node', 'scripts/loom-canvas/compile-canvas.mjs']) {
    assert.ok(workflow.includes(`"${file}"`), `package manifest gate must require ${file}`)
  }
})

test('Linux personal packaging verifies out-of-checkout Pi before the Server and later dirty staging', () => {
  const personal = read('.github/workflows/loom-v2-e3-linux.yml')
  const stageStart = personal.indexOf('      - name: Install pinned Pi source')
  const build = personal.indexOf('run: node scripts/build-server.mjs --target-key linux-x64 --debug')
  const verify = personal.indexOf('node scripts/package-embedded-pi.mjs --verify')
  assert.ok(stageStart >= 0 && stageStart < verify && verify < build)
  for (const later of ['Stage portable Linux office runtime', 'Checkout pinned optional Pi Purge source', 'Build Linux LOOM helper binaries']) {
    assert.ok(personal.indexOf(later) > build, `${later} must follow Server packaging`)
  }
  const stage = personal.slice(stageStart, build)
  assert.match(stage, /npm ci --ignore-scripts --no-audit --no-fund/)
  assert.match(stage, /LOOM_PI_RUNTIME_DIR: \$\{\{ runner\.temp \}\}\/loom-pi-runtime/)
  assert.match(stage, /pi_source="\$RUNNER_TEMP\/loom-pi-source"/)
  assert.match(stage, /pi_runtime="\$RUNNER_TEMP\/loom-pi-runtime"/)
  assert.match(stage, /--source "\$RUNNER_TEMP\/loom-pi-source\/node_modules\/@earendil-works\/pi-coding-agent"/)
  assert.match(stage, /--destination "\$pi_runtime"/)
  assert.match(stage, /--launcher-built target\/debug\/loom-pi-launcher/)
  assert.match(stage, /--node "\$\(readlink -f "\$\(command -v node\)"\)"/)
  assert.doesNotMatch(stage, /rm -rf/)
  assert.doesNotMatch(personal, /--destination resources\/runtime\/pi|out\/pi-source/)
  assert.match(personal, /--pi-dir "\$RUNNER_TEMP\/loom-pi-runtime"/)
})

test('full-check pre-stages verified Pi for every native Server matrix leg', () => {
  const full = read('.github/workflows/full-check.yml')
  const native = full.slice(full.indexOf('  server-native:'), full.indexOf('  server-linux-os:'))
  const launcher = native.indexOf('cargo build --locked -p loom-pi-launcher --bins')
  const unix = native.indexOf('      - name: Stage the native Pi runtime outside the checkout')
  const windows = native.indexOf('      - name: Stage the native Pi runtime outside the checkout (Windows)')
  const build = native.indexOf('      - name: Build native matching Host and WebUI package')
  assert.ok(launcher >= 0 && launcher < unix && unix < windows && windows < build)
  const bash = native.slice(unix, windows)
  const pwsh = native.slice(windows, build)
  assert.match(bash, /if: matrix\.target != 'windows-x64'/)
  assert.match(pwsh, /if: matrix\.target == 'windows-x64'/)
  assert.match(bash, /source_root="\$RUNNER_TEMP\/loom-pi-source"/)
  assert.match(bash, /runtime="\$RUNNER_TEMP\/loom-pi-runtime"/)
  assert.match(bash, /npm ci --ignore-scripts --no-audit --no-fund/)
  assert.match(bash, /--launcher-built target\/debug\/loom-pi-launcher/)
  assert.match(bash, /package-embedded-pi\.mjs --verify --destination "\$runtime"/)
  assert.match(pwsh, /Join-Path \$env:RUNNER_TEMP 'loom-pi-source'/)
  assert.match(pwsh, /Join-Path \$env:RUNNER_TEMP 'loom-pi-runtime'/)
  assert.match(pwsh, /npm ci --prefix \$sourceRoot --ignore-scripts --no-audit --no-fund/)
  assert.match(pwsh, /target\/debug\/loom-pi-launcher\.exe/)
  assert.match(pwsh, /package-embedded-pi\.mjs --verify --destination \$runtime/)
  assert.equal((pwsh.match(/if \(\$LASTEXITCODE -ne 0\)/g) || []).length, 3)
  assert.match(native.slice(build), /LOOM_PI_RUNTIME_DIR: \$\{\{ runner\.temp \}\}\/loom-pi-runtime/)
  assert.doesNotMatch(bash + pwsh, /rm -rf|Remove-Item/)
})

test('the runtime image gate requires embedded Pi and Node but still rejects build toolchains', () => {
  const gate = workflow.slice(workflow.indexOf('      - name: Assert the runtime image'), workflow.indexOf('      - name: Container HTTP,'))
  assert.match(gate, /uid=\$\(docker run --rm --entrypoint \/usr\/bin\/id "\$LOOM_LOCAL_IMAGE" -u\)/)
  assert.match(gate, /\[ "\$uid" = 10001 \]/)
  assert.match(gate, /test -f \/opt\/rovai\/runtime\/pi\/pi-bundle\.json/)
  assert.match(gate, /test -x \/opt\/rovai\/runtime\/pi\/pi/)
  assert.match(gate, /test -x \/opt\/rovai\/runtime\/pi\/node\/node/)
  assert.ok(gate.includes('test "$(command -v node)" = /usr/local/bin/node'))
  assert.ok(gate.includes('test "$(readlink -f /usr/local/bin/node)" = /opt/rovai/runtime/pi/node/node'))
  assert.ok(gate.includes('test "$(node -p "process.versions.node.split(\\".\\")[0]")" -ge 22'))
  assert.match(gate, /node --check \/opt\/rovai\/scripts\/loom-canvas\/compile-canvas\.mjs/)
  const forbiddenTools = gate.match(/for tool in ([^;]+); do/)?.[1].split(/\s+/)
  assert.deepEqual(forbiddenTools, ['npm', 'pnpm', 'cargo', 'rustc', 'python3'])
  assert.match(gate, /if command -v "\$tool" >\/dev\/null 2>&1; then[^\n]+exit 1; fi/)
  assert.doesNotMatch(workflow, /\/opt\/rovai\/pi\b|Pi-free|no Node|no Pi bundle|! command -v node|test ! -[ex] [^\n]*\/node\b/)
})

test('proof and summary agree with the embedded Pi image without claiming model qualification', () => {
  assert.match(workflow, /agentRuntimeBundled: true/)
  assert.match(workflow, /piBundled: true/)
  assert.match(workflow, /Pi runtime: \*\*bundled\*\*/)
  assert.match(workflow, /No model call or agent execution qualification is claimed/)
  for (const content of [workflow, readme]) {
    assert.doesNotMatch(content, /piBundled: false|agentRuntimeBundled: false|Pi(?: runtime)?[^\n]*NOT bundled|Pi-free|packages no Pi assets/i)
  }
  assert.match(readme, /\/opt\/rovai\/runtime\/pi\//)
  assert.match(readme, /LOOM_PI_RUNTIME_DIR/)
  assert.match(readme, /release-profile/)
})

test('the candidate tag is commit-addressed, immutable and never latest', () => {
  assert.doesNotMatch(workflow, /:latest/)
  assert.match(workflow, /tag="sha-\$GITHUB_SHA"/)
  assert.match(workflow, /docker manifest inspect "\$LOOM_IMAGE:\$tag"/)
  assert.match(workflow, /candidate tags are immutable and are never overwritten/)
  assert.match(workflow, /if existing=\$\(docker manifest inspect/)
  assert.match(workflow, /manifest\\ unknown\*\|\*no\\ such\\ manifest/)
  assert.match(workflow, /Registry response did not prove tag absence/)
  assert.match(workflow, /LOOM_PUSHED_DIGEST=\$digest/)
})

test('the base image is resolved to a digest and recorded with the source commit', () => {
  assert.match(dockerfile, /^ARG BASE_IMAGE=ubuntu:22\.04$/m)
  assert.match(workflow, /docker inspect --format '\{\{index \.RepoDigests 0\}\}' ubuntu:22\.04/)
  assert.match(workflow, /ubuntu@sha256:\*/)
  assert.match(workflow, /--build-arg BASE_IMAGE="\$LOOM_BASE_IMAGE"/)
  assert.match(workflow, /--build-arg SOURCE_COMMIT="\$GITHUB_SHA"/)
  assert.match(workflow, /baseImage: process\.env\.LOOM_BASE_IMAGE/)
  assert.match(workflow, /sourceCommit: process\.env\.GITHUB_SHA/)
})

test('every gate runs before the push step', () => {
  const order = [
    'node --test scripts/lib/loom-container-contract.test.mjs',
    'cargo build --locked -p loom-pi-launcher --release',
    'node scripts/package-embedded-pi.mjs --verify --destination "$bundle"',
    'run: node scripts/build-server.mjs --target-key linux-x64',
    'Refuse a dirty or mismatched package manifest',
    'node --test --test-concurrency=1 scripts/lib/host-lifecycle.test.mjs',
    'scripts/lib/server-install.test.mjs',
    'Run the repository Gate A smoke as uid 10001 inside the image',
    'Assert the runtime image is unprivileged,',
    'SIGTERM stop exited',
    'docker manifest inspect "$LOOM_IMAGE:$tag"',
    'docker push "$LOOM_IMAGE:$tag"'
  ]
  let previous = -1
  for (const marker of order) {
    const index = workflow.indexOf(marker)
    assert.ok(index > previous, `${marker} must appear after the previous gate`)
    previous = index
  }
})

test('the Dockerfile ships unprivileged Host+Web with bundled Pi, Canvas and Office tools', () => {
  assert.match(dockerfile, /^FROM \$\{BASE_IMAGE\} AS runtime$/m)
  assert.match(dockerfile, /^FROM runtime AS verify$/m)
  assert.match(dockerfile, /--uid 10001/)
  assert.match(dockerfile, /^USER 10001:10001$/m)
  assert.match(dockerfile, /^EXPOSE 8767$/m)
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m)
  assert.match(dockerfile, /^ENTRYPOINT \["\/usr\/local\/bin\/loom-entrypoint"\]$/m)
  assert.match(dockerfile, /^ENV HOME=\/home\/loom \\$/m)
  assert.match(dockerfile, /^VOLUME \["\/data"\]$/m)
  assert.match(dockerfile, /dev\.loom\.bundle\.pi="bundled"/)
  assert.match(dockerfile, /dev\.loom\.build\.profile="\$\{BUILD_PROFILE\}"/)
  assert.match(dockerfile, /test -x \/opt\/rovai\/runtime\/pi\/node\/node/)
  assert.match(dockerfile, /test -f \/opt\/rovai\/runtime\/pi\/pi-bundle\.json/)
  assert.match(dockerfile, /ln -s \/opt\/rovai\/runtime\/pi\/node\/node \/usr\/local\/bin\/node/)
  assert.match(dockerfile, /&& command -v node/)
  assert.doesNotMatch(dockerfile, /! command -v node/)
  assert.match(dockerfile, /node --check \/opt\/rovai\/scripts\/loom-canvas\/compile-canvas\.mjs/)
  assert.match(dockerfile, /test -f \/opt\/rovai\/node_modules\/esbuild\/package\.json/)
  assert.match(dockerfile, /ROVAI_EMBEDDED_PI_ROOT=\/opt\/rovai\/runtime\/pi/)
  for (const tool of ['libreoffice', 'pdftoppm']) {
    assert.ok(dockerfile.includes(`&& command -v ${tool}`))
  }
  for (const tool of ['pnpm', 'cargo']) {
    assert.ok(dockerfile.includes(`&& ! command -v ${tool}`))
  }
  for (const pkg of ['libreoffice-writer', 'libreoffice-impress', 'libreoffice-calc', 'poppler-utils', 'fonts-noto-cjk']) {
    assert.ok(dockerfile.includes(pkg), `Office runtime must include ${pkg}`)
  }
  assert.doesNotMatch(dockerfile, /apt-get install[^\n]*\bnode(js)?\b/)
  assert.doesNotMatch(dockerfile, /:latest/)
  // python3 exists only in the verification stage.
  const [runtimeStage, verifyStage] = dockerfile.split('FROM runtime AS verify')
  assert.doesNotMatch(runtimeStage, /python3/)
  assert.match(verifyStage, /python3/)
})

test('Dockerfile COPY sources match the workflow staging directory exactly', () => {
  const copies = [...dockerfile.matchAll(/^COPY --chown=root:root (\S+) (\S+)$/gm)].map(match => match[1])
  assert.deepEqual(copies.sort(), ['entrypoint.sh', 'healthcheck.sh', 'package/', 'smoke-linux-server.py'])
  assert.match(workflow, /cp -a out\/server\/linux-x64 "\$ctx\/package"/)
  assert.match(workflow, /cp docker\/Dockerfile "\$ctx\/Dockerfile"/)
  assert.match(workflow, /cp docker\/entrypoint\.sh "\$ctx\/entrypoint\.sh"/)
  assert.match(workflow, /cp docker\/healthcheck\.sh "\$ctx\/healthcheck\.sh"/)
  assert.match(dockerfile, /CMD \["\/usr\/local\/bin\/loom-healthcheck"\]/)
  assert.match(workflow, /cp scripts\/smoke-linux-server\.py "\$ctx\/smoke-linux-server\.py"/)
  assert.match(workflow, /-f "\$ctx\/Dockerfile" "\$ctx"/)
  // No checkout, .git or credential may be staged into the build context.
  assert.match(workflow, /staged context contains \$unwanted/)
  assert.doesNotMatch(workflow, /cp -a \. "\$ctx/)
})

test('the entrypoint execs the native Server and refuses implicit credentials', () => {
  assert.match(entrypoint, /^set -eu$/m)
  assert.match(entrypoint, /^umask 077$/m)
  assert.match(entrypoint, /program=\/opt\/rovai\/loom-server/)
  assert.match(entrypoint, /exec "\$program" "\$@"/)
  assert.match(entrypoint, /refusing \$name: this image has no automatic authentication/)
  assert.match(entrypoint, /ROVAI_TOKEN ROVAI_SERVER_TOKEN ROVAI_WEB_TOKEN ADMIN_TOKEN/)
  assert.match(entrypoint, /--allow-insecure-lan/)
  assert.match(entrypoint, /localhost\|127\.\*\|::1/)
  // The token must never be echoed or defaulted anywhere in the entrypoint.
  assert.doesNotMatch(entrypoint, /echo[^\n]*token/i)
  assert.doesNotMatch(entrypoint, /TOKEN=\S/)
})

test('the container acceptance publishes the same port the Server listens on', () => {
  // rovai-web allows only its own displayed origins (Host + Origin must match the
  // listen port), so a translated host port would fail closed with 403 instead of
  // the 200/401 results this gate asserts.
  assert.match(workflow, /^  LOOM_SMOKE_PORT: '8767'$/m)
  assert.match(workflow, /-p "127\.0\.0\.1:\$\{LOOM_SMOKE_PORT\}:8767"/)
  assert.match(workflow, /origin="http:\/\/127\.0\.0\.1:\$\{LOOM_SMOKE_PORT\}"/)
  assert.match(workflow, /origin_not_allowed/)
})

test('the container documentation retains manual authentication and candidate non-claims', () => {
  assert.match(readme, /no automatic authentication|No automatic authentication/)
  assert.match(readme, /127\.0\.0\.1:\d+:8767/)
  assert.match(readme, /candidate/i)
})

test('the repository-level dockerignore excludes everything by default', () => {
  const patterns = dockerignore.split(/\r?\n/).filter(line => line.trim() !== '' && !line.trim().startsWith('#'))
  assert.equal(patterns[0], '*', 'the first pattern must exclude everything')
  for (const forbidden of ['.git', '_artifacts', 'root_artifacts', 'node_modules', 'target']) {
    assert.doesNotMatch(dockerignore, new RegExp(`^!${forbidden}`, 'm'), `${forbidden} must never be re-included`)
  }
})


test('native package smoke preserves release default and the workflow selects release acceptance', () => {
  const smoke = read('scripts/smoke-linux-server.py')
  assert.match(smoke, /--expected-profile.*choices=\('release', 'debug'\), default='release'/)
  assert.match(smoke, /manifest\['profile'\] == args.expected_profile/)
  assert.match(smoke, /'releaseProfileVerified': manifest\['profile'\] == 'release'/)
  assert.match(workflow, /--expected-profile release/)
  assert.doesNotMatch(workflow, /--expected-profile debug/)
})
