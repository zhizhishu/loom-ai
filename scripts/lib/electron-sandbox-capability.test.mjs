import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import {
  ELECTRON_INTEGRATION_REQUIRED_ENV,
  admitElectronIntegrationTest,
  classifyMacOsSandboxProbe
} from './electron-sandbox-capability.mjs'

const nestedSandboxProbe = {
  status: 71,
  signal: null,
  stderr: 'sandbox-exec: sandbox_apply: Operation not permitted\n'
}

const electronFixtureImport = /from ['"]electron['"]/
const admissionImport = /from ['"]\.\/electron-sandbox-capability\.mjs['"]/
// The guard is a semantic shape rather than a layout: any whitespace and any JavaScript
// identifier are admissible, as long as the shared admission is negated and short-circuits
// with a `return` statement rather than an identifier call. The terminator is matched
// positively (whitespace, `;`, `}` or end of input): a negative `[\w$]` exclusion is
// ASCII-only and would accept `return值()`; it would also accept `return\u0056alue()`
// because the backslash is outside `[\w$]`, even though that lexes as `returnValue()`.
const admissionGuard = /if\s*\(\s*!admitElectronIntegrationTest\(\s*[A-Za-z_$][\w$]*\s*\)\s*\)\s*return(?=[\s;}]|$)/

function sandboxAdmissionViolation(source, file) {
  if (!electronFixtureImport.test(source)) return null
  if (!admissionImport.test(source)) return `${file} must import the shared admission`
  const admission = source.match(admissionGuard)
  if (admission === null) return `${file} must run the shared admission`
  const fixtureOffset = source.indexOf('mkdtemp(')
  if (fixtureOffset !== -1 && !(admission.index < fixtureOffset)) {
    return `${file} must run the shared admission before fixture setup`
  }
  return null
}

test('every real Electron fixture uses the shared sandbox capability admission', async () => {
  const files = (await readdir(import.meta.dirname))
    .filter((file) => file.endsWith('.test.mjs'))
    .sort()
  const sources = await Promise.all(files.map(async (file) => ({
    file,
    source: await readFile(join(import.meta.dirname, file), 'utf8')
  })))
  const electronFixtures = sources.filter(({ source }) => electronFixtureImport.test(source))

  assert.ok(electronFixtures.length > 0, 'expected at least one real Electron fixture')
  for (const { file, source } of electronFixtures) {
    const violation = sandboxAdmissionViolation(source, file)
    assert.equal(violation, null, violation)
  }
})

test('the admission guard is recognized regardless of whitespace and fixture identifier', () => {
  for (const guard of [
    'if(!admitElectronIntegrationTest(t))return',
    'if (!admitElectronIntegrationTest(context)) return',
    'if (!admitElectronIntegrationTest( context ))\n  return'
  ]) {
    assert.match(guard, admissionGuard)
  }
})

// Counter-example for the relaxed shape: importing both modules is not enough.
// Without the negated admission the fixture would run in the sandbox, so the scan must reject it.
test('an Electron fixture without the admission guard is still rejected', () => {
  const electronModule = 'electron'
  const unguarded = [
    `import electron from '${electronModule}'`,
    "import { mkdtemp } from 'node:fs/promises'",
    "import { admitElectronIntegrationTest } from './electron-sandbox-capability.mjs'",
    '',
    "test('unguarded Electron fixture', async () => {",
    "  const root = await mkdtemp('/tmp/unguarded-electron-')",
    '  assert.ok(electron)',
    '})'
  ].join('\n')

  assert.equal(
    sandboxAdmissionViolation(unguarded, 'unguarded.test.mjs'),
    'unguarded.test.mjs must run the shared admission'
  )
})

test('an Electron fixture that admits only after fixture setup is still rejected', () => {
  const electronModule = 'electron'
  const lateAdmission = [
    `import electron from '${electronModule}'`,
    "import { mkdtemp } from 'node:fs/promises'",
    "import { admitElectronIntegrationTest } from './electron-sandbox-capability.mjs'",
    '',
    "test('late admission', async (context) => {",
    "  const root = await mkdtemp('/tmp/late-admission-')",
    '  if(!admitElectronIntegrationTest(context))return',
    '  assert.ok(electron)',
    '})'
  ].join('\n')

  assert.equal(
    sandboxAdmissionViolation(lateAdmission, 'late-admission.test.mjs'),
    'late-admission.test.mjs must run the shared admission before fixture setup'
  )
})

// Counter-example for the identifier shape: `0` is not a JavaScript identifier, so the
// apparent guard could never receive the test context and must not be admitted.
test('an Electron fixture that passes a numeric admission argument is still rejected', () => {
  const electronModule = 'electron'
  const numericArgument = [
    `import electron from '${electronModule}'`,
    "import { mkdtemp } from 'node:fs/promises'",
    "import { admitElectronIntegrationTest } from './electron-sandbox-capability.mjs'",
    '',
    "test('numeric admission argument', async () => {",
    '  if (!admitElectronIntegrationTest(0)) return',
    "  const root = await mkdtemp('/tmp/numeric-admission-')",
    '  assert.ok(electron)',
    '})'
  ].join('\n')

  assert.equal(
    sandboxAdmissionViolation(numericArgument, 'numeric-argument.test.mjs'),
    'numeric-argument.test.mjs must run the shared admission'
  )
})

// Counter-example for the return boundary: `returnValue()` is a call, not a short-circuit
// return, so the guard-looking prefix must not admit the fixture.
test('an Electron fixture that calls returnValue instead of returning is still rejected', () => {
  const electronModule = 'electron'
  const returnValueCall = [
    `import electron from '${electronModule}'`,
    "import { mkdtemp } from 'node:fs/promises'",
    "import { admitElectronIntegrationTest } from './electron-sandbox-capability.mjs'",
    '',
    "test('returnValue instead of return', async (context) => {",
    '  if (!admitElectronIntegrationTest(context)) returnValue()',
    "  const root = await mkdtemp('/tmp/return-value-admission-')",
    '  assert.ok(electron)',
    '})'
  ].join('\n')

  assert.equal(
    sandboxAdmissionViolation(returnValueCall, 'return-value.test.mjs'),
    'return-value.test.mjs must run the shared admission'
  )
})

// Counter-example for Unicode identifiers after `return`: `return值()` is a call to an
// identifier whose name merely starts with `return`, not a bare `return` statement.
test('an Electron fixture that calls a Unicode identifier after return is still rejected', () => {
  const electronModule = 'electron'
  const unicodeReturnCall = [
    `import electron from '${electronModule}'`,
    "import { mkdtemp } from 'node:fs/promises'",
    "import { admitElectronIntegrationTest } from './electron-sandbox-capability.mjs'",
    '',
    "test('unicode identifier after return', async (context) => {",
    '  if (!admitElectronIntegrationTest(context)) return值()',
    "  const root = await mkdtemp('/tmp/unicode-return-admission-')",
    '  assert.ok(electron)',
    '})'
  ].join('\n')

  assert.equal(
    sandboxAdmissionViolation(unicodeReturnCall, 'unicode-return.test.mjs'),
    'unicode-return.test.mjs must run the shared admission'
  )
})

// Counter-example for an escaped identifier after `return`: the source contains a
// backslash, which is outside `[\w$]`, yet it lexes as the identifier `returnValue`.
test('an Electron fixture that escapes returnValue after return is still rejected', () => {
  const electronModule = 'electron'
  const escapedReturnCall = [
    `import electron from '${electronModule}'`,
    "import { mkdtemp } from 'node:fs/promises'",
    "import { admitElectronIntegrationTest } from './electron-sandbox-capability.mjs'",
    '',
    "test('escaped identifier after return', async (context) => {",
    '  if (!admitElectronIntegrationTest(context)) return\\u0056alue()',
    "  const root = await mkdtemp('/tmp/escaped-return-admission-')",
    '  assert.ok(electron)',
    '})'
  ].join('\n')

  assert.equal(
    sandboxAdmissionViolation(escapedReturnCall, 'escaped-return.test.mjs'),
    'escaped-return.test.mjs must run the shared admission'
  )
})

// Positive regression for the terminator change: a legal bare `return` must still be
// recognized when followed by a newline, a semicolon, a closing brace or end of input.
test('a bare return terminator is accepted after whitespace, semicolon, brace or end of input', () => {
  for (const guard of [
    'if (!admitElectronIntegrationTest(t)) return\n  assert.ok(true)',
    'if (!admitElectronIntegrationTest(t)) return;',
    'if (!admitElectronIntegrationTest(t)) return}',
    'if (!admitElectronIntegrationTest(t)) return'
  ]) {
    assert.match(guard, admissionGuard)
  }
})

test('the macOS sandbox probe recognizes only the known nested-sandbox denial', () => {
  assert.deepEqual(classifyMacOsSandboxProbe(nestedSandboxProbe), {
    kind: 'blocked',
    reason: 'nested_macos_sandbox'
  })
  assert.deepEqual(classifyMacOsSandboxProbe({
    status: 1,
    signal: null,
    stderr: 'sandbox-exec: profile syntax error\n'
  }), {
    kind: 'failed',
    status: 1,
    signal: null,
    stderr: 'sandbox-exec: profile syntax error'
  })
})

test('non-macOS Electron integration does not invoke the macOS probe', () => {
  let probed = false
  const admitted = admitElectronIntegrationTest({ skip: () => assert.fail('must not skip') }, {
    platform: 'linux',
    environment: {},
    runProbe: () => {
      probed = true
      return nestedSandboxProbe
    }
  })

  assert.equal(admitted, true)
  assert.equal(probed, false)
})

test('an available macOS sandbox runs the Electron integration assertion', () => {
  const admitted = admitElectronIntegrationTest({ skip: () => assert.fail('must not skip') }, {
    platform: 'darwin',
    environment: {},
    runProbe: () => ({ status: 0, signal: null, stderr: '' })
  })

  assert.equal(admitted, true)
})

test('a nested macOS sandbox is an explicit local skip rather than a product failure', () => {
  const skipped = []
  const admitted = admitElectronIntegrationTest({
    skip: (reason) => skipped.push(reason)
  }, {
    platform: 'darwin',
    environment: {},
    runProbe: () => nestedSandboxProbe
  })

  assert.equal(admitted, false)
  assert.equal(skipped.length, 1)
  assert.match(skipped[0], /BLOCKED: nested macOS sandbox/)
  assert.match(skipped[0], /business assertions did not run/)
})

test('required and CI Electron integration reject the same environment block', () => {
  for (const environment of [
    { [ELECTRON_INTEGRATION_REQUIRED_ENV]: '1' },
    { CI: 'true' }
  ]) {
    assert.throws(() => admitElectronIntegrationTest({
      skip: () => assert.fail('required integration must not skip')
    }, {
      platform: 'darwin',
      environment,
      runProbe: () => nestedSandboxProbe
    }), /Electron integration is required.*nested macOS sandbox/)
  }
})

test('an unexpected sandbox probe failure remains a test failure', () => {
  assert.throws(() => admitElectronIntegrationTest({
    skip: () => assert.fail('unknown failures must not skip')
  }, {
    platform: 'darwin',
    environment: {},
    runProbe: () => ({
      status: null,
      signal: 'SIGKILL',
      stderr: 'unexpected probe failure'
    })
  }), /macOS sandbox capability probe failed.*SIGKILL.*unexpected probe failure/)
})
