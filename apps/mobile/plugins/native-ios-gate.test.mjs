/** Native iOS gate regression tests. No npm dependencies or Xcode required.
 * Python (python on Windows, python3 elsewhere) executes the workflow's exact validator;
 * the Xcode model is a stub, not evidence of a compiled or embedded native product.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const require = createRequire(import.meta.url)
const Module = require('node:module')
const plugin = require('./with-app-intents.js')
const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const workflow = fs.readFileSync(path.resolve(mobileRoot, '../../.github/workflows/loom-mobile-ios-unsigned.yml'), 'utf8')
const validatorMatch = workflow.match(/cat > "\$RUNNER_TEMP\/loom-native-ios-gate\.py" <<'PY'\r?\n([\s\S]*?)^          PY\r?$/m)
assert.ok(validatorMatch, 'Workflow must contain the shared artifact validator')
const validator = validatorMatch[1].split(/\r?\n/).map(line => line.replace(/^          /, '')).join('\n')

function python(code) {
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', code], { encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  return result.stdout
}

// Load definitions without invoking the workflow's command-line entry point.
const definitions = `scope = {"__name__": "native_ios_gate_test"}\nexec(${JSON.stringify(validator)}, scope)\n`

test('native gate: workflow enables intents, checks Xcode/embedding, and preserves unsigned Release flags', () => {
  assert.match(workflow, /LOOM_APP_INTENTS: '1'/)
  assert.doesNotMatch(workflow, /secrets\./)
  assert.match(workflow, /xcode_version=\$\(xcodebuild -version\)/)
  assert.match(workflow, /\[ "\$xcode_major" -lt 26 \]; then[\s\S]*?exit 1/)
  assert.match(workflow, /-configuration Release\s*\\\s*-sdk iphoneos[\s\S]*?CODE_SIGNING_ALLOWED=NO\s*\\\s*CODE_SIGNING_REQUIRED=NO\s*\\\s*DEVELOPMENT_TEAM=/)
  assert.match(workflow, /test -d "\$app\/PlugIns\/LoomWidgets\.appex"/)
  assert.match(workflow, /test -f "\$app\/PlugIns\/LoomWidgets\.appex\/Info\.plist"/)
  assert.match(workflow, /MinimumOSVersion/)
  assert.match(workflow, /_CodeSignature/)
  assert.match(workflow, /objects\.PBXCopyFilesBuildPhase/)
  assert.match(workflow, /assert\.equal\(embedPhases\.length, 1/)
  assert.match(workflow, /assert\.equal\(embedded\.length, 1/)
  const beforePack = workflow.indexOf('python3 "$RUNNER_TEMP/loom-native-ios-gate.py" "$app"')
  const pack = workflow.indexOf('/usr/bin/zip -qry')
  const unzip = workflow.indexOf('unzip -tq')
  const afterPack = workflow.indexOf('python3 "$RUNNER_TEMP/loom-native-ios-gate.py" "$RUNNER_TEMP/LOOM-unsigned.ipa"')
  assert.ok(beforePack > 0 && beforePack < pack && pack < unzip && unzip < afterPack)
  assert.match(validator, /import plistlib/)
  assert.match(validator, /import zipfile/)
  assert.match(validator, /sys\.exit\(1\)/)
  assert.doesNotMatch(validator, /write_bytes|write_text|plistlib\.dump|\.extract/)
})

for (const [value, allowed] of [
  ['16.1', true], ['16.4', true], ['17.0', true],
  ['17.0.1', false], ['17.1', false], ['18.0', false], ['26.0', false],
  ['', false], ['17..0', false], ['v17.0', false], ['17.0beta', false],
  [' 17.0', false], ['17.0\n', false], [null, false], [17, false],
]) {
  test(`native gate: actual Python version comparator ${allowed ? 'accepts' : 'rejects'} ${JSON.stringify(value)}`, () => {
    const output = python(definitions + `
import json
value = json.loads(${JSON.stringify(JSON.stringify(value))})
try:
    scope["minimum_os_version"](value)
    print("accepted")
except ValueError:
    print("rejected")
`)
    assert.equal(output.trim(), allowed ? 'accepted' : 'rejected')
  })
}

test('native gate: directory and IPA reject missing widgets, every incompatible extension, and signatures without mutation', () => {
  python(definitions + `
import pathlib, plistlib, tempfile, zipfile
validate = scope["validate_artifact"]
def info(version):
    return plistlib.dumps({"MinimumOSVersion": version})
base = {"Info.plist": info("17.0"), "PlugIns/LoomWidgets.appex/Info.plist": info("16.1")}
cases = [(base, True)]
for name in base:
    cases.append(({key: value for key, value in base.items() if key != name}, False))
for name in ["Info.plist", "PlugIns/LoomWidgets.appex/Info.plist", "PlugIns/Other.appex/Info.plist"]:
    for content in [info("17.0.1"), info("26.0"), info("broken"), plistlib.dumps({})]:
        cases.append(({**base, name: content}, False))
cases.append(({**base, "PlugIns/Other.appex/Info.plist": info("16.4")}, True))
cases.append(({**base, "PlugIns/Other.appex/executable": b"stub"}, False))
for name in ["_CodeSignature/CodeResources", "PlugIns/LoomWidgets.appex/_CodeSignature/CodeResources", "PlugIns/Other.appex/_CodeSignature/CodeResources"]:
    cases.append(({**base, name: b"signature"}, False))
for files, allowed in cases:
    with tempfile.TemporaryDirectory(prefix="loom-native-gate-") as temp:
        root = pathlib.Path(temp)
        app = root / "LOOM.app"
        app.mkdir()
        archive_path = root / "LOOM-unsigned.ipa"
        with zipfile.ZipFile(archive_path, "w") as archive:
            for name, content in files.items():
                entry = app / name
                entry.parent.mkdir(parents=True, exist_ok=True)
                entry.write_bytes(content)
                archive.writestr("Payload/LOOM.app/" + name, content)
        original_zip = archive_path.read_bytes()
        for artifact in [app, archive_path]:
            try:
                validate(artifact)
                accepted = True
            except ValueError:
                accepted = False
            assert accepted == allowed, (artifact, sorted(files), allowed)
        assert archive_path.read_bytes() == original_zip
        assert {entry.relative_to(app).as_posix(): entry.read_bytes() for entry in app.rglob("*") if entry.is_file()} == files
# Empty signature directories must also fail, including explicit ZIP directory entries.
with tempfile.TemporaryDirectory(prefix="loom-native-gate-") as temp:
    app = pathlib.Path(temp)
    for name, content in base.items():
        entry = app / name
        entry.parent.mkdir(parents=True, exist_ok=True)
        entry.write_bytes(content)
    (app / "_CodeSignature").mkdir()
    archive_path = app / "artifact.ipa"
    with zipfile.ZipFile(archive_path, "w") as archive:
        for name, content in base.items():
            archive.writestr("Payload/LOOM.app/" + name, content)
        archive.writestr("Payload/LOOM.app/PlugIns/LoomWidgets.appex/_CodeSignature/", b"")
    for artifact in [app, archive_path]:
        try:
            validate(artifact)
        except ValueError:
            pass
        else:
            raise AssertionError("Empty _CodeSignature/ accepted")
`)
})

test('native gate: LOOM_APP_INTENTS=1 repeats one target and library-owned embed phase at deployment 16.1', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-native-wiring-'))
  const previousGate = process.env.LOOM_APP_INTENTS
  const originalLoad = Module._load
  const objects = { PBXGroup: {}, PBXNativeTarget: {}, PBXCopyFilesBuildPhase: {} }
  const settings = {}
  const sources = new Set()
  const phases = []
  let targetsAdded = 0
  const project = {
    hash: { project: { objects } },
    hasFile: file => sources.has(file),
    pbxTargetByName: name => Object.values(objects.PBXNativeTarget).find(target => target.name.replaceAll('"', '') === name),
    pbxNativeTargetSection: () => objects.PBXNativeTarget,
    pbxXCBuildConfigurationSection: () => settings,
    pbxFileReferenceSection: () => ({}),
    getFirstProject: () => ({ firstProject: { mainGroup: 'MAIN' } }),
    addTarget(name, type) {
      assert.equal(type, 'app_extension')
      targetsAdded++
      objects.PBXNativeTarget.WIDGET = { name: `"${name}"` }
      settings.WIDGET = { buildSettings: { PRODUCT_NAME: `"${name}"` } }
      // Model xcode.addTarget's automatic phase, not plugin-owned embedding.
      objects.PBXCopyFilesBuildPhase.EMBED = {
        isa: 'PBXCopyFilesBuildPhase', name: '"Embed Foundation Extensions"',
        dstSubfolderSpec: 13, files: [{ value: 'WIDGET_PRODUCT' }],
      }
      return { uuid: 'WIDGET' }
    },
    addPbxGroup(files) {
      objects.PBXGroup.WIDGET = { children: files.map(value => ({ value })) }
      return { uuid: 'WIDGET' }
    },
    addToPbxGroup() {},
    addBuildPhase(files, isa, name, target) { phases.push({ files, isa, name, target }) },
  }
  try {
    fs.mkdirSync(path.join(root, 'LOOM'))
    process.env.LOOM_APP_INTENTS = '1'
    Module._load = function (request, parent, isMain) {
      if (request !== 'expo/config-plugins') return originalLoad.call(this, request, parent, isMain)
      return {
        withInfoPlist: config => config,
        withXcodeProject: (config, action) => ({ ...config, action }),
        IOSConfig: { XcodeUtils: {
          getProjectName: () => 'LOOM',
          addBuildSourceFileToGroup: ({ filepath }) => sources.add(filepath),
        } },
      }
    }
    const run = () => plugin({ ios: { bundleIdentifier: 'com.loom.mobile' } }).action({
      modResults: project,
      modRequest: { platformProjectRoot: root, projectRoot: mobileRoot },
    })
    run()
    const snapshot = JSON.stringify({ objects, settings, phases, sources: [...sources] })
    run()
    assert.equal(JSON.stringify({ objects, settings, phases, sources: [...sources] }), snapshot)
    assert.equal(targetsAdded, 1)
    assert.equal(Object.keys(objects.PBXCopyFilesBuildPhase).length, 1)
    assert.equal(phases.filter(phase => phase.isa === 'PBXCopyFilesBuildPhase').length, 0)
    assert.equal(phases.length, 3)
    assert.equal(settings.WIDGET.buildSettings.IPHONEOS_DEPLOYMENT_TARGET, '16.1')
    assert.equal(settings.WIDGET.buildSettings.CODE_SIGN_STYLE, 'Automatic')
    assert.equal(Object.hasOwn(settings.WIDGET.buildSettings, 'CODE_SIGNING_ALLOWED'), false)
    assert.equal(Object.hasOwn(settings.WIDGET.buildSettings, 'CODE_SIGNING_REQUIRED'), false)
    assert.equal(Object.hasOwn(settings.WIDGET.buildSettings, 'DEVELOPMENT_TEAM'), false)
  } finally {
    Module._load = originalLoad
    if (previousGate === undefined) delete process.env.LOOM_APP_INTENTS
    else process.env.LOOM_APP_INTENTS = previousGate
    fs.rmSync(root, { recursive: true, force: true })
  }
})
