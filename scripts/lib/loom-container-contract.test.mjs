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

test('the container workflow checks main pushes and opt-in dispatch publishing', () => {
  assert.match(workflow, /^on:\s*$/m)
  assert.match(workflow, /^  workflow_dispatch:\s*$/m)
  assert.match(workflow, /^  push:\s*$/m)
  const branches = workflow.match(/^    branches:\n((?:      - [^\n]+\n)+)/m)?.[1]
  assert.ok(branches, 'push must declare its branch allowlist')
  assert.deepEqual(branches.trim().split('\n').map(line => line.trim()), ['- main'])
  assert.match(workflow, /^    paths:\s*$/m)
  for (const path of ['docker/**', 'skills/**', 'scripts/loom-canvas/**', 'third-party/cospan/**', 'docs/development/server-preview.md', 'LICENSE', 'package.json', 'scripts/package-embedded-pi.mjs', 'scripts/runtime/pi-source/**', '.github/workflows/loom-v2-container.yml', '.github/workflows/loom-v2-e3-linux.yml', '.github/workflows/full-check.yml', 'scripts/lib/loom-container-contract.test.mjs']) {
    assert.ok(workflow.includes(`      - ${path}`), `push paths must include ${path}`)
  }
  assert.doesNotMatch(workflow, /^  (?:pull_request|pull_request_target|pull_request_review|merge_group|schedule|release|workflow_run|repository_dispatch|issues):/m)
})

test('publishing needs a main push or an explicit dispatch on main and nothing else', () => {
  const decide = workflow.slice(workflow.indexOf('      - name: Decide publish eligibility'), workflow.indexOf('      - name: Log in to GHCR'))
  assert.match(decide, /id: publish/)
  assert.match(decide, /echo "publish=\$publish" >> "\$GITHUB_OUTPUT"/)
  const defaulted = decide.indexOf('publish=false')
  const guarded = decide.indexOf('if [ "$GITHUB_REF" = refs/heads/main ]')
  assert.ok(defaulted >= 0 && guarded > defaulted, 'publish must default to false before the main-ref guard closes the door')
  // Both ways to publish sit inside that guard and nowhere else.
  const approvals = [...decide.matchAll(/^\s*publish=true$/gm)]
  assert.equal(approvals.length, 2)
  for (const approval of approvals) assert.ok(approval.index > guarded, 'publish=true may only be assigned inside the main-ref guard')
  const branch = decide.slice(guarded)
  assert.match(branch, /if \[ "\$GITHUB_EVENT_NAME" = push \]; then\n\s+publish=true/)
  assert.match(branch, /elif \[ "\$GITHUB_EVENT_NAME" = workflow_dispatch \] && \[ "\$PUBLISH_INPUT" = true \]; then\n\s+publish=true/)
  // Only the GHCR login, the existing-tag probe and the push itself read the decision.
  const gated = [...workflow.matchAll(/if: steps\.publish\.outputs\.publish == 'true'[^\n]*/g)].map(match => match[0])
  assert.deepEqual(gated, [
    "if: steps.publish.outputs.publish == 'true'",
    "if: steps.publish.outputs.publish == 'true'",
    "if: steps.publish.outputs.publish == 'true' && steps.existing.outputs.already_published != 'true'"
  ])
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
  assert.match(gate, /test -f \/opt\/loom\/runtime\/pi\/pi-bundle\.json/)
  assert.match(gate, /test -x \/opt\/loom\/runtime\/pi\/pi/)
  assert.match(gate, /test -x \/opt\/loom\/runtime\/pi\/node\/node/)
  assert.ok(gate.includes('test "$(command -v node)" = /usr/local/bin/node'))
  assert.ok(gate.includes('test "$(readlink -f /usr/local/bin/node)" = /opt/loom/runtime/pi/node/node'))
  assert.ok(gate.includes('test "$(node -p "process.versions.node.split(\\".\\")[0]")" -ge 22'))
  assert.match(gate, /node --check \/opt\/loom\/scripts\/loom-canvas\/compile-canvas\.mjs/)
  const forbiddenTools = gate.match(/for tool in ([^;]+); do/)?.[1].split(/\s+/)
  assert.deepEqual(forbiddenTools, ['npm', 'pnpm', 'cargo', 'rustc', 'python3'])
  assert.match(gate, /if command -v "\$tool" >\/dev\/null 2>&1; then[^\n]+exit 1; fi/)
  assert.doesNotMatch(workflow, /\/opt\/loom\/pi\b|Pi-free|no Node|no Pi bundle|! command -v node|test ! -[ex] [^\n]*\/node\b/)
})

test('proof and summary agree with the embedded Pi image without claiming model qualification', () => {
  assert.match(workflow, /agentRuntimeBundled: true/)
  assert.match(workflow, /piBundled: true/)
  assert.match(workflow, /Pi runtime: \*\*bundled\*\*/)
  assert.match(workflow, /No model call or agent execution qualification is claimed/)
  for (const content of [workflow, readme]) {
    assert.doesNotMatch(content, /piBundled: false|agentRuntimeBundled: false|Pi(?: runtime)?[^\n]*NOT bundled|Pi-free|packages no Pi assets/i)
  }
  assert.match(readme, /\/opt\/loom\/runtime\/pi\//)
  assert.match(readme, /LOOM_PI_RUNTIME_DIR/)
  assert.match(readme, /release-profile/)
})

test('the candidate tag is commit-addressed, immutable, idempotent and never latest', () => {
  assert.doesNotMatch(workflow, /:latest/)
  assert.match(workflow, /tag="sha-\$GITHUB_SHA"/)
  assert.match(workflow, /docker manifest inspect "\$LOOM_IMAGE:\$tag"/)
  assert.match(workflow, /the immutable tag is reused and never overwritten/)
  assert.match(workflow, /if existing=\$\(docker manifest inspect/)
  assert.match(workflow, /manifest\\ unknown\*\|\*no\\ such\\ manifest/)
  assert.match(workflow, /Registry response did not prove tag absence/)
  assert.match(workflow, /Existing tag \$tag did not resolve to \$LOOM_IMAGE@sha256/)
  assert.match(workflow, /LOOM_PUSHED_DIGEST=\$digest/)
  // A rerun of the same commit records the published digest and skips docker tag/push.
  assert.match(workflow, /id: existing/)
  assert.match(workflow, /docker pull "\$LOOM_IMAGE:\$tag"/)
  assert.match(workflow, /"\$LOOM_IMAGE@sha256:"\*\)/)
  assert.match(workflow, /echo "LOOM_ALREADY_PUBLISHED=true" >> "\$GITHUB_ENV"/)
  assert.match(workflow, /echo "already_published=true" >> "\$GITHUB_OUTPUT"/)
  assert.match(workflow, /echo "already_published=false" >> "\$GITHUB_OUTPUT"/)
  assert.match(workflow, /alreadyPublished: process\.env\.LOOM_ALREADY_PUBLISHED === "true",/)
  const detect = workflow.slice(workflow.indexOf('      - name: Detect an already published immutable tag'), workflow.indexOf('      - name: Push the immutable candidate tag'))
  assert.match(detect, /if existing=\$\(docker manifest inspect "\$LOOM_IMAGE:\$tag" 2>&1\); then/)
  assert.match(detect, /exit 0/)
  assert.doesNotMatch(detect, /docker push/)
  const push = workflow.slice(workflow.indexOf('      - name: Push the immutable candidate tag'), workflow.indexOf('      - name: Record the sanitized build proof'))
  assert.match(push, /if: steps\.publish\.outputs\.publish == 'true' && steps\.existing\.outputs\.already_published != 'true'/)
  assert.match(push, /docker tag "\$LOOM_LOCAL_IMAGE" "\$LOOM_IMAGE:\$tag"/)
  assert.match(push, /docker push "\$LOOM_IMAGE:\$tag"/)
})

test('the sanitized proof reads the publish flag as a quoted JS string inside the shell single quotes', () => {
  const proof = workflow.slice(workflow.indexOf('      - name: Record the sanitized build proof'), workflow.indexOf('      - name: Summarize the candidate'))
  assert.ok(proof.includes("node -e '"))
  assert.ok(proof.includes('alreadyPublished: process.env.LOOM_ALREADY_PUBLISHED === "true",'),
    'an env var is never the JS boolean true, so the field must compare to the string "true"')
  assert.doesNotMatch(proof, /===\s*true\b/)
  // The body sits between shell single quotes: one ' inside it would close the
  // shell string, drop the JS quotes and leave `=== true`, which is always false.
  const body = proof.slice(proof.indexOf("node -e '") + "node -e '".length, proof.lastIndexOf("'"))
  assert.ok(body.length > 0, 'the node -e body must be extractable between the shell quotes')
  assert.doesNotMatch(body, /'/, 'a single quote inside the node -e body ends the surrounding shell string')
})

test('the pinned Pi Purge source and its upstream MIT LICENSE ship inside the package and image', () => {
  const fetch = workflow.slice(workflow.indexOf('      - name: Fetch the pinned optional Pi Purge source outside the checkout'), workflow.indexOf('      - name: Stage and verify the native Linux Pi bundle'))
  // Same repository, commit and relative layout as the E3 Linux job.
  assert.match(fetch, /commit=d0196ccfd773b0ed342bd2f25372aff65f1a4a53/)
  assert.match(read('.github/workflows/loom-v2-e3-linux.yml'), /ref: d0196ccfd773b0ed342bd2f25372aff65f1a4a53/)
  // An anonymous shallow read of that one public commit, rooted in RUNNER_TEMP.
  assert.match(fetch, /purge="\$RUNNER_TEMP\/reference\/pi-purge-current"/)
  assert.match(fetch, /export GIT_TERMINAL_PROMPT=0/)
  assert.match(fetch, /git -C "\$purge" init --quiet/)
  assert.match(fetch, /git -C "\$purge" config core\.autocrlf false/)
  assert.match(fetch, /git -C "\$purge" fetch --quiet --depth 1 --no-tags https:\/\/github\.com\/ZiChuanLan\/pi-purge\.git "\$commit"/)
  assert.match(fetch, /git -C "\$purge" checkout --quiet --detach "\$commit"/)
  assert.match(fetch, /test "\$\(git -C "\$purge" rev-parse HEAD\)" = "\$commit"/)
  assert.match(fetch, /test -f "\$purge\/extensions\/pi-purge\.ts"/)
  // The upstream attribution text travels with the third-party source.
  assert.match(fetch, /test -f "\$purge\/LICENSE"/)
  // No credential, no checkout action and no write into this source tree.
  assert.doesNotMatch(fetch, /uses:/)
  assert.doesNotMatch(fetch, /x-access-token|github\.token|secrets\.|GH_TOKEN|persist-credentials/)
  assert.doesNotMatch(fetch, /source=reference\/pi-purge-current|cp "\$source|rm -rf "\$source/)
  assert.match(fetch, /::error::the workspace is not clean before Server packaging/)
  assert.match(workflow, /LOOM_PI_PURGE_FILE: \$\{\{ runner\.temp \}\}\/reference\/pi-purge-current\/extensions\/pi-purge\.ts/)
  assert.ok(workflow.includes('"runtime/extensions/pi-purge/upstream/extensions/pi-purge.ts"'))
  assert.ok(workflow.includes('"runtime/extensions/pi-purge/upstream/LICENSE"'))
  assert.match(workflow, /test -f \/opt\/loom\/runtime\/extensions\/pi-purge\/upstream\/extensions\/pi-purge\.ts/)
  assert.match(workflow, /test -f \/opt\/loom\/runtime\/extensions\/pi-purge\/upstream\/LICENSE/)
  const builder = read('scripts/build-server.mjs')
  // One pin, one normalization: the personal packager and this builder cannot drift.
  const pin = '983a3c3cc3011928a33805d84414060729fd2aa81822bc7ba94008943a65d71d'
  assert.ok(builder.includes(`const PI_PURGE_SOURCE_SHA256 = '${pin}'`))
  assert.ok(read('scripts/package-linux-personal.mjs').includes(`const PI_PURGE_SOURCE_SHA256 = '${pin}'`))
  assert.ok(builder.includes("readFileSync(source, 'utf8').replace(/\\r\\n/g, '\\n').replace(/\\n/g, '\\r\\n')"),
    'the staged bytes must be CRLF-normalized before the pin is checked')
  assert.match(builder, /Pi Purge source byte pin mismatch/)
  assert.ok(builder.includes("'--pi-purge-file'"))
  assert.match(builder, /--pi-purge-file requires the pinned pi-purge\.ts path/)
  assert.match(builder, /process\.env\.LOOM_PI_PURGE_FILE/)
  assert.match(builder, /Pi Purge source is missing:/)
  assert.match(builder, /Pi Purge extension skipped:/)
  assert.match(builder, /join\(repository, 'reference\/pi-purge-current\/extensions\/pi-purge\.ts'\)/)
  assert.ok(builder.includes("const PI_PURGE_PACKAGE_PATH = 'runtime/extensions/pi-purge/upstream/extensions/pi-purge.ts'"))
  // No silently unlicensed copy: a missing or truncated LICENSE fails the build.
  assert.ok(builder.includes("const PI_PURGE_LICENSE_PATH = 'runtime/extensions/pi-purge/upstream/LICENSE'"))
  assert.match(builder, /Pi Purge attribution is missing:/)
  assert.ok(builder.includes('/^MIT License\\s*$/m'))
  assert.ok(builder.includes("licenseText.includes('ZiChuanLan')"))
  assert.ok(builder.includes("licenseText.includes('Permission is hereby granted')"))
  assert.match(builder, /Pi Purge LICENSE does not carry the pinned MIT attribution/)
  // The same three facts the existing optional-extension stager asserts.
  const stager = read('scripts/loom-v2-pi-purge-stage.mjs')
  assert.ok(stager.includes("PI_PURGE_COPY_SET = Object.freeze(['package.json', 'LICENSE', 'extensions/pi-purge.ts'])"))
  assert.match(stager, /function assertLockedLicense/)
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
    'Fetch the pinned optional Pi Purge source outside the checkout',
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
  assert.match(dockerfile, /test -x \/opt\/loom\/runtime\/pi\/node\/node/)
  assert.match(dockerfile, /test -f \/opt\/loom\/runtime\/pi\/pi-bundle\.json/)
  assert.match(dockerfile, /ln -s \/opt\/loom\/runtime\/pi\/node\/node \/usr\/local\/bin\/node/)
  assert.match(dockerfile, /&& command -v node/)
  assert.doesNotMatch(dockerfile, /! command -v node/)
  assert.match(dockerfile, /node --check \/opt\/loom\/scripts\/loom-canvas\/compile-canvas\.mjs/)
  assert.match(dockerfile, /test -f \/opt\/loom\/node_modules\/esbuild\/package\.json/)
  assert.match(dockerfile, /LOOM_EMBEDDED_PI_ROOT=\/opt\/loom\/runtime\/pi/)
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
  assert.match(entrypoint, /program=\/opt\/loom\/loom-server/)
  assert.match(entrypoint, /exec "\$program" "\$@"/)
  assert.match(entrypoint, /refusing \$name: this image has no automatic authentication/)
  assert.match(entrypoint, /LOOM_TOKEN LOOM_SERVER_TOKEN LOOM_WEB_TOKEN ADMIN_TOKEN/)
  assert.match(entrypoint, /--allow-insecure-lan/)
  assert.match(entrypoint, /localhost\|127\.\*\|::1/)
  // The token must never be echoed or defaulted anywhere in the entrypoint.
  assert.doesNotMatch(entrypoint, /echo[^\n]*token/i)
  assert.doesNotMatch(entrypoint, /TOKEN=\S/)
})

test('the container acceptance publishes the same port the Server listens on', () => {
  // loom-web allows only its own displayed origins (Host + Origin must match the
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
