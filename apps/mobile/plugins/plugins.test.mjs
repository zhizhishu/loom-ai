/** Loom mobile iOS config-plugin and native-input tests.
 *
 * Node only: `node --test apps/mobile/plugins/plugins.test.mjs`.
 * Nothing is installed, generated, compiled or signed. Three kinds of case:
 *
 * - The pbxproj cases run against stub projects, including a full opt-in wiring run
 *   (`LOOM_APP_INTENTS=1`) that copies the real `ios-intents/` and `ios-widgets/` inputs
 *   into a temporary project directory, with `expo/config-plugins` replaced by a stub.
 *   The stub is why this suite needs no `node_modules`, and loading
 *   `with-app-intents.js` here is also the proof that its expo require stays inside a
 *   function.
 * - The native inputs (`ios-intents/LoomIntents.swift`, `ios-widgets/*`) are asserted as
 *   text: this suite cannot compile Swift, so it checks the properties the plugin and the
 *   notices depend on (the published scheme only, no capture, no network, no invented
 *   data, a valid widget extension point) and says nothing about them building.
 * - `src/ui/haptics.ts` is asserted statically too: it has no driver and nothing in this
 *   suite can make a device vibrate.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MOBILE_ROOT = path.join(HERE, '..')
const REPO_ROOT = path.join(MOBILE_ROOT, '..', '..')
const require = createRequire(import.meta.url)
const Module = require('node:module')

const withLoomAppIntents = require('./with-app-intents.js')
const { addPbxGroupWithOwnFiles, giveGroupOwnFiles } = require('./pbx-group.js')

const read = (relative) => fs.readFileSync(path.join(MOBILE_ROOT, relative), 'utf8')

/** Runs `run` with `expo/config-plugins` resolved to `stub`, then restores the loader. */
function withStubExpo(stub, run) {
  assert.equal(typeof Module._load, 'function', 'this Node cannot stub a require through Module._load')
  const original = Module._load
  Module._load = function load(request, parent, isMain) {
    if (request === 'expo/config-plugins') return stub
    return original.call(this, request, parent, isMain)
  }
  try {
    return run()
  } finally {
    Module._load = original
  }
}

/** Runs `run` with the pbxproj gate set to `value`, then restores the environment. */
function withGate(value, run) {
  const previous = process.env.LOOM_APP_INTENTS
  if (value === undefined) delete process.env.LOOM_APP_INTENTS
  else process.env.LOOM_APP_INTENTS = value
  try {
    return run()
  } finally {
    if (previous === undefined) delete process.env.LOOM_APP_INTENTS
    else process.env.LOOM_APP_INTENTS = previous
  }
}

/** Runs `run` with the optional Live Activity gate set to `value`, then restores it. */
function withLiveGate(value, run) {
  const previous = process.env.LOOM_LIVE_ACTIVITY
  if (value === undefined) delete process.env.LOOM_LIVE_ACTIVITY
  else process.env.LOOM_LIVE_ACTIVITY = value
  try {
    return run()
  } finally {
    if (previous === undefined) delete process.env.LOOM_LIVE_ACTIVITY
    else process.env.LOOM_LIVE_ACTIVITY = previous
  }
}

/** The two expo mod registrars plus the XcodeUtils calls the plugin makes. */
function stubExpo(sink) {
  return {
    withInfoPlist(config, action) {
      return { ...config, mods: { ...config.mods, ios: { ...config.mods?.ios, infoPlist: action } } }
    },
    withXcodeProject(config, action) {
      sink.xcodeProjectRequested = true
      return { ...config, mods: { ...config.mods, ios: { ...config.mods?.ios, xcodeProject: action } } }
    },
    IOSConfig: {
      XcodeUtils: {
        getProjectName: () => 'LOOM',
        addBuildSourceFileToGroup(args) {
          args.project.trackSource(args.filepath)
          sink.sourceFiles.push(args)
        },
      },
    },
  }
}

/** A pbxproj stub: only what `pbx-group.js` and the plugin's xcode mod ask for. */
function stubProject({ groups = {}, references = {} } = {}) {
  let counter = 0
  const addedGroups = []
  const project = {
    hash: { project: { objects: { PBXGroup: groups } } },
    pbxFileReferenceSection: () => references,
    generateUuid: () => `UUID-${++counter}`,
    addPbxGroup(files, name, groupPath) {
      addedGroups.push({ files, name, groupPath })
      const uuid = `GROUP-${++counter}`
      groups[uuid] = { isa: 'PBXGroup', children: files.map((value) => ({ value })) }
      for (const file of files) {
        references[file] ??= { isa: 'PBXFileReference', path: file }
      }
      return { uuid }
    },
  }
  return { project, groups, references, addedGroups }
}

/** A project big enough for the whole opt-in wiring run. */
function stubXcodeProject() {
  let counter = 0
  // The app target already owns an `Info.plist` reference, which is the case the
  // extension's own `Info.plist` has to be separated from.
  const groups = {
    MAIN: { isa: 'PBXGroup', children: [{ value: 'APP' }] },
    APP: { isa: 'PBXGroup', children: [{ value: 'REF-INFO' }] },
  }
  const references = {
    'REF-INFO': { isa: 'PBXFileReference', path: 'Info.plist' },
    'REF-INFO_comment': 'Info.plist',
  }
  const nativeTargets = {}
  const buildConfigurations = {}
  const addedFiles = new Set()
  const calls = { addTarget: [], addBuildPhase: [], addToPbxGroup: [], addPbxGroup: [] }
  const project = {
    hash: { project: { objects: { PBXGroup: groups } } },
    pbxFileReferenceSection: () => references,
    pbxNativeTargetSection: () => nativeTargets,
    pbxXCBuildConfigurationSection: () => buildConfigurations,
    generateUuid: () => `UUID-${++counter}`,
    trackSource: (filepath) => addedFiles.add(filepath),
    hasFile: (filepath) => addedFiles.has(filepath),
    pbxTargetByName: (name) =>
      Object.values(nativeTargets).find((target) => target.name.replaceAll('"', '') === name),
    addTarget(name, type, product, bundleId) {
      calls.addTarget.push({ name, type, product, bundleId })
      const uuid = `TARGET-${++counter}`
      // Keyed by uuid, as the xcode library's section is; the display name keeps its quotes.
      nativeTargets[uuid] = { name: `"${name}"`, productName: product, uuid }
      buildConfigurations[`CONFIG-${uuid}`] = { buildSettings: { PRODUCT_NAME: `"${name}"` } }
      return { uuid }
    },
    addPbxGroup(files, name, groupPath) {
      calls.addPbxGroup.push({ files: [...files], name, groupPath })
      const uuid = `GROUP-${++counter}`
      const children = files.map((file) => {
        // The xcode library reuses an existing reference with the same path, which is the
        // whole reason `pbx-group.js` exists; the stub has to reuse it too.
        const existing = Object.keys(references).find(
          (key) => !key.endsWith('_comment') && references[key]?.path === file,
        )
        if (existing) return { value: existing }
        references[file] = { isa: 'PBXFileReference', path: file }
        return { value: file }
      })
      groups[uuid] = { isa: 'PBXGroup', children }
      return { uuid }
    },
    addToPbxGroup(uuid, parent) {
      calls.addToPbxGroup.push({ uuid, parent })
    },
    getFirstProject: () => ({ firstProject: { mainGroup: 'MAIN' } }),
    addBuildPhase(files, isa, name, targetUuid) {
      calls.addBuildPhase.push({ files: [...files], isa, name, targetUuid })
      return { uuid: `PHASE-${++counter}` }
    },
  }
  return { project, groups, references, nativeTargets, buildConfigurations, calls }
}

test('pbx-group: a file shared with another group gets a reference of its own', () => {
  const { project, groups, references } = stubProject()
  references['FILE-INFO'] = { isa: 'PBXFileReference', path: 'Info.plist' }
  references['FILE-INFO_comment'] = 'Info.plist'
  groups.APP = { isa: 'PBXGroup', children: [{ value: 'FILE-INFO' }] }
  groups.WIDGET = { isa: 'PBXGroup', children: [{ value: 'FILE-INFO' }] }

  const created = giveGroupOwnFiles(project, 'WIDGET')

  assert.equal(created.length, 1)
  const uuid = created[0]
  assert.equal(groups.WIDGET.children[0].value, uuid)
  assert.notEqual(references[uuid], references['FILE-INFO'])
  assert.deepEqual(references[uuid], references['FILE-INFO'])
  assert.equal(references[`${uuid}_comment`], 'Info.plist')
  // The app target keeps the original reference, so Xcode sees one file per group.
  assert.equal(groups.APP.children[0].value, 'FILE-INFO')
})

test('pbx-group: an unshared file is left alone', () => {
  const { project, groups, references } = stubProject()
  references['FILE-A'] = { isa: 'PBXFileReference', path: 'A.swift' }
  groups.ONLY = { isa: 'PBXGroup', children: [{ value: 'FILE-A' }] }

  assert.deepEqual(giveGroupOwnFiles(project, 'ONLY'), [])
  assert.equal(groups.ONLY.children[0].value, 'FILE-A')
  assert.equal(Object.hasOwn(references, 'FILE-A_comment'), false)
})

test('pbx-group: a child that is a group, not a file, is never cloned', () => {
  const { project, groups, references } = stubProject()
  groups.APP = { isa: 'PBXGroup', children: [{ value: 'SUB' }] }
  groups.WIDGET = { isa: 'PBXGroup', children: [{ value: 'SUB' }] }
  groups.SUB = { isa: 'PBXGroup', children: [] }

  assert.deepEqual(giveGroupOwnFiles(project, 'WIDGET'), [])
  assert.equal(groups.WIDGET.children[0].value, 'SUB')
  // No empty file reference was invented for the subgroup.
  assert.deepEqual(references, {})
})

test('pbx-group: a missing group or a childless group is a no-op', () => {
  const { project, groups, references } = stubProject()
  groups.EMPTY = { isa: 'PBXGroup', children: [] }

  assert.deepEqual(giveGroupOwnFiles(project, 'MISSING'), [])
  const childless = stubProject()
  childless.groups.EMPTY = { isa: 'PBXGroup', children: [] }
  assert.deepEqual(giveGroupOwnFiles(childless.project, 'EMPTY'), [])
  assert.deepEqual(references, {})
})

test('pbx-group: addPbxGroupWithOwnFiles dedupes the group it just added', () => {
  const { project, groups, references, addedGroups } = stubProject()
  references['Info.plist'] = { isa: 'PBXFileReference', path: 'Info.plist' }
  groups.APP = { isa: 'PBXGroup', children: [{ value: 'Info.plist' }] }

  const group = addPbxGroupWithOwnFiles(project, ['Info.plist'], 'LoomWidgets', 'LoomWidgets')

  assert.deepEqual(addedGroups, [
    { files: ['Info.plist'], name: 'LoomWidgets', groupPath: 'LoomWidgets' },
  ])
  assert.equal(groups[group.uuid].children.length, 1)
  assert.notEqual(groups[group.uuid].children[0].value, 'Info.plist')
  assert.equal(groups.APP.children[0].value, 'Info.plist')
  // Two references, one path: the two groups no longer share a single reference.
  assert.equal(Object.keys(references).filter((k) => !k.endsWith('_comment')).length, 2)
})

test('with-app-intents: the default Info.plist effect is the scheme, and ATS is untouched', () => {
  const ats = { NSAllowsArbitraryLoads: false, NSAllowsLocalNetworking: true }
  const snapshot = JSON.parse(JSON.stringify(ats))
  const plist = { NSAppTransportSecurity: ats }

  const returned = withLoomAppIntents.loomInfoPlist(plist)

  assert.equal(returned, plist)
  assert.deepEqual(plist.NSAppTransportSecurity, snapshot)
  assert.deepEqual(plist.CFBundleURLTypes, [{ CFBundleURLSchemes: ['loom'] }])
  assert.deepEqual(Object.keys(plist).sort(), ['CFBundleURLTypes', 'NSAppTransportSecurity'])
})

test('with-app-intents: the scheme is added once and an existing entry is kept', () => {
  const plist = {}
  withLoomAppIntents.loomInfoPlist(plist)
  withLoomAppIntents.loomInfoPlist(plist)
  assert.deepEqual(plist.CFBundleURLTypes, [{ CFBundleURLSchemes: ['loom'] }])

  const existing = { CFBundleURLTypes: [{ CFBundleURLSchemes: ['loom', 'loom-dev'] }] }
  withLoomAppIntents.loomInfoPlist(existing)
  assert.deepEqual(existing.CFBundleURLTypes, [{ CFBundleURLSchemes: ['loom', 'loom-dev'] }])
})

test('with-app-intents: no background mode, activity key or default server is invented', () => {
  const plist = {}
  withLoomAppIntents.loomInfoPlist(plist)

  assert.equal(Object.hasOwn(plist, 'NSSupportsLiveActivities'), false)
  assert.equal(Object.hasOwn(plist, 'UIBackgroundModes'), false)
  assert.equal(Object.hasOwn(plist, 'LoomDefaultApiBase'), false)
  assert.equal(Object.hasOwn(plist, 'RakazoDefaultApiBase'), false)
  assert.equal(Object.hasOwn(plist, 'NSAppTransportSecurity'), false)
})

test('with-app-intents: a widened ATS policy is refused, not shipped', () => {
  const widened = { NSAppTransportSecurity: { NSAllowsArbitraryLoads: true } }
  assert.throws(
    () => withLoomAppIntents.loomInfoPlist(widened),
    (error) => error instanceof Error && /NSAllowsArbitraryLoads/.test(error.message),
  )
  assert.deepEqual(widened, { NSAppTransportSecurity: { NSAllowsArbitraryLoads: true } })
})

test('with-app-intents: the pbxproj gate is off unless it is asked for', () => {
  assert.equal(withLoomAppIntents.PBX_GATE_ENV, 'LOOM_APP_INTENTS')
  assert.equal(withLoomAppIntents.pbxWiringEnabled({}), false)
  assert.equal(withLoomAppIntents.pbxWiringEnabled({ LOOM_APP_INTENTS: '' }), false)
  assert.equal(withLoomAppIntents.pbxWiringEnabled({ LOOM_APP_INTENTS: '0' }), false)
  assert.equal(withLoomAppIntents.pbxWiringEnabled({ LOOM_APP_INTENTS: 'false' }), false)
  assert.equal(withLoomAppIntents.pbxWiringEnabled({ LOOM_APP_INTENTS: '1' }), true)
  assert.equal(withLoomAppIntents.pbxWiringEnabled({ LOOM_APP_INTENTS: ' TRUE ' }), true)
})

// Negative fixture, kept deliberately: the gate must refuse an incomplete input set and
// name every missing path, whatever the tree happens to contain. The injected `exists`
// makes this independent of the files that are present today.
test('with-app-intents: the gate names every missing input instead of referencing it', () => {
  const expected = [
    path.join('/mobile', 'ios-intents', 'LoomIntents.swift'),
    path.join('/mobile', 'ios-widgets', 'LoomWidgets.swift'),
    path.join('/mobile', 'ios-widgets', 'Info.plist'),
    path.join('/mobile', 'ios-widgets', 'Assets.xcassets'),
  ]
  assert.deepEqual(withLoomAppIntents.pbxInputs('/mobile'), expected)
  assert.deepEqual(withLoomAppIntents.missingPbxInputs('/mobile', () => false), expected)

  assert.equal(withLoomAppIntents.assertPbxInputs('/mobile', () => true), true)

  assert.throws(
    () => withLoomAppIntents.assertPbxInputs('/mobile', () => false),
    (error) => {
      assert.equal(error.name, 'LoomAppIntentsIncomplete')
      assert.deepEqual(error.missing, expected)
      for (const file of expected) assert.ok(error.message.includes(file), file)
      return true
    },
  )
})

test('with-app-intents: every input the gate names exists in this tree', () => {
  assert.deepEqual(withLoomAppIntents.missingPbxInputs(), [])
  assert.equal(withLoomAppIntents.assertPbxInputs(), true)
  for (const input of withLoomAppIntents.pbxInputs()) {
    const stat = fs.statSync(input)
    assert.ok(stat.isFile() || stat.isDirectory(), input)
  }
})

test('with-app-intents: the extension build settings follow the app version', () => {
  const settings = withLoomAppIntents.loomWidgetBuildSettings({
    version: '0.2.0',
    ios: { buildNumber: '7' },
  })
  assert.equal(settings.INFOPLIST_FILE, 'LoomWidgets/Info.plist')
  assert.equal(settings.CURRENT_PROJECT_VERSION, '7')
  assert.equal(settings.MARKETING_VERSION, '0.2.0')
  assert.equal(settings.IPHONEOS_DEPLOYMENT_TARGET, '16.1')
  assert.equal(settings.APPLICATION_EXTENSION_API_ONLY, 'YES')
  assert.equal(settings.GENERATE_INFOPLIST_FILE, 'NO')
  assert.equal(settings.TARGETED_DEVICE_FAMILY, '"1,2"')

  const bare = withLoomAppIntents.loomWidgetBuildSettings(undefined)
  assert.equal(bare.CURRENT_PROJECT_VERSION, '1')
  assert.equal(bare.MARKETING_VERSION, '1.0')
})

test('with-app-intents: loads with no expo installed, so its require is function-scoped', () => {
  assert.equal(typeof withLoomAppIntents, 'function')
  assert.equal(typeof withLoomAppIntents.loomInfoPlist, 'function')

  const source = read('plugins/with-app-intents.js')
  const offending = source
    .split('\n')
    .filter((line) => line.includes('expo/config-plugins'))
    .filter((line) => /^(const|let|var|require|module|exports)/.test(line))
  assert.deepEqual(offending, [])
})

test('with-app-intents: gate off touches Info.plist only and never opens the project', () => {
  const sink = { xcodeProjectRequested: false, sourceFiles: [] }
  const applied = withStubExpo(stubExpo(sink), () =>
    withGate(undefined, () =>
      withLoomAppIntents({
        name: 'LOOM',
        slug: 'loom',
        version: '0.1.0',
        ios: { bundleIdentifier: 'com.loom.mobile', buildNumber: '1' },
      }),
    ),
  )

  assert.equal(sink.xcodeProjectRequested, false)
  assert.equal(applied.mods?.ios?.xcodeProject, undefined)
  const plist = {}
  applied.mods.ios.infoPlist({ modRequest: {}, modResults: plist })
  assert.deepEqual(plist, { CFBundleURLTypes: [{ CFBundleURLSchemes: ['loom'] }] })
  assert.deepEqual(sink.sourceFiles, [])
})

test('with-app-intents: gate on copies the real inputs into a stub project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mobile-pbx-'))
  fs.mkdirSync(path.join(root, 'LOOM'))
  try {
    const sink = { xcodeProjectRequested: false, sourceFiles: [] }
    const stub = stubXcodeProject()
    const config = {
      name: 'LOOM',
      slug: 'loom',
      version: '0.1.0',
      ios: { bundleIdentifier: 'com.loom.mobile', buildNumber: '3' },
    }
    const run = () =>
      withLoomAppIntents(config).mods.ios.xcodeProject({
        modRequest: { platformProjectRoot: root, projectRoot: MOBILE_ROOT },
        modResults: stub.project,
      })
    const applied = withStubExpo(stubExpo(sink), () => withGate('1', run))

    assert.equal(sink.xcodeProjectRequested, true)
    assert.equal(applied.modResults, stub.project)

    // Real inputs, byte for byte, in the target layout the plugin describes.
    for (const [source, target] of [
      ['ios-intents/LoomIntents.swift', path.join(root, 'LOOM', 'LoomIntents.swift')],
      ['ios-widgets/LoomWidgets.swift', path.join(root, 'LoomWidgets', 'LoomWidgets.swift')],
      ['ios-widgets/Info.plist', path.join(root, 'LoomWidgets', 'Info.plist')],
      [
        'ios-widgets/Assets.xcassets/Contents.json',
        path.join(root, 'LoomWidgets', 'Assets.xcassets', 'Contents.json'),
      ],
    ]) {
      assert.deepEqual(
        fs.readFileSync(target),
        fs.readFileSync(path.join(MOBILE_ROOT, source)),
        source,
      )
    }

    // One extension target, named and identified as LOOM's.
    assert.deepEqual(stub.calls.addTarget, [
      {
        name: 'LoomWidgets',
        type: 'app_extension',
        product: 'LoomWidgets',
        bundleId: 'com.loom.mobile.widgets',
      },
    ])
    assert.deepEqual(
      stub.calls.addBuildPhase.map((phase) => phase.isa),
      ['PBXSourcesBuildPhase', 'PBXResourcesBuildPhase', 'PBXFrameworksBuildPhase'],
    )
    // The plist is consumed through INFOPLIST_FILE, not copied as a resource.
    assert.deepEqual(stub.calls.addBuildPhase[1].files, ['Assets.xcassets'])
    assert.equal(stub.calls.addToPbxGroup.length, 1)
    assert.equal(stub.calls.addToPbxGroup[0].parent, 'MAIN')

    // The app's own Info.plist reference survives; the extension gets a separate one.
    const infoRefs = Object.entries(stub.references).filter(
      ([key, value]) => !key.endsWith('_comment') && value?.path === 'Info.plist',
    )
    assert.equal(infoRefs.length, 2)
    assert.ok(stub.references['REF-INFO'])
    assert.ok(Object.keys(stub.references).some((key) => key.startsWith('UUID-') && key.endsWith('_comment')))

    // Sources join the right target groups (LoomWidgets group sets `path = LoomWidgets`).
    assert.equal(sink.sourceFiles[0].filepath, 'LOOM/LoomIntents.swift')
    assert.equal(sink.sourceFiles[0].groupName, 'LOOM')
    assert.equal(sink.sourceFiles[1].filepath, 'LoomWidgets.swift')
    assert.equal(sink.sourceFiles[1].groupName, 'LoomWidgets')
    assert.equal(sink.sourceFiles[1].targetUuid, Object.values(stub.nativeTargets)[0].uuid)

    const widgetSettings = Object.values(stub.buildConfigurations)[0].buildSettings
    assert.equal(widgetSettings.INFOPLIST_FILE, 'LoomWidgets/Info.plist')
    assert.equal(widgetSettings.CURRENT_PROJECT_VERSION, '3')
    assert.equal(widgetSettings.MARKETING_VERSION, '0.1.0')
    assert.equal(widgetSettings.IPHONEOS_DEPLOYMENT_TARGET, '16.1')
    assert.equal(widgetSettings.APPLICATION_EXTENSION_API_ONLY, 'YES')

    // The guarded app source is not re-added; widget sources are delegated to Expo.
    withStubExpo(stubExpo(sink), () => withGate('1', run))
    assert.equal(sink.sourceFiles.filter((call) => call.groupName === 'LOOM').length, 1)
    assert.equal(stub.calls.addTarget.length, 1)
    assert.equal(stub.calls.addPbxGroup.length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('with-app-intents: live activity gate needs both switches and is off by default', () => {
  assert.equal(withLoomAppIntents.LIVE_ENV, 'LOOM_LIVE_ACTIVITY')
  assert.equal(withLoomAppIntents.liveActivityEnabled({}), false)
  assert.equal(withLoomAppIntents.liveActivityEnabled({ LOOM_APP_INTENTS: '1' }), false)
  assert.equal(withLoomAppIntents.liveActivityEnabled({ LOOM_LIVE_ACTIVITY: '1' }), false)
  assert.equal(withLoomAppIntents.liveActivityEnabled({ LOOM_APP_INTENTS: '1', LOOM_LIVE_ACTIVITY: 'true' }), false)
  assert.equal(withLoomAppIntents.liveActivityEnabled({ LOOM_APP_INTENTS: '1', LOOM_LIVE_ACTIVITY: '0' }), false)
  assert.equal(withLoomAppIntents.liveActivityEnabled({ LOOM_APP_INTENTS: '1', LOOM_LIVE_ACTIVITY: '1' }), true)

  const off = {}
  withLoomAppIntents.loomInfoPlist(off)
  assert.equal(Object.hasOwn(off, 'NSSupportsLiveActivities'), false)
  const on = {}
  withLoomAppIntents.loomInfoPlist(on, true)
  assert.equal(on.NSSupportsLiveActivities, true)
  assert.doesNotMatch(withLoomAppIntents.loomInfoPlist.toString(), /UIBackgroundModes/)
})

test('with-app-intents: live inputs are named only when the live gate is asked for', () => {
  const expected = [
    path.join('/mobile', 'ios-intents', 'LoomCounts.swift'),
    path.join('/mobile', 'ios-intents', 'LoomLiveBridge.swift'),
    path.join('/mobile', 'ios-intents', 'LoomLiveBridge.m'),
    path.join('/mobile', 'ios-widgets', 'LoomLiveCard.swift'),
  ]
  assert.deepEqual(withLoomAppIntents.livePbxInputs('/mobile'), expected)
  assert.deepEqual(withLoomAppIntents.missingLiveInputs('/mobile', () => false), expected)
  assert.equal(withLoomAppIntents.assertLiveInputs('/mobile', () => true), true)
  assert.equal(withLoomAppIntents.missingLiveInputs().length, 0)
  assert.throws(
    () => withLoomAppIntents.assertLiveInputs('/mobile', () => false),
    (error) => {
      assert.equal(error.name, 'LoomAppIntentsIncomplete')
      assert.deepEqual(error.missing, expected)
      return true
    },
  )
})

test('with-app-intents: live gate off keeps the plist and project free of Live Activity wiring', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mobile-live-off-'))
  fs.mkdirSync(path.join(root, 'LOOM'))
  try {
    const sink = { xcodeProjectRequested: false, sourceFiles: [] }
    const stub = stubXcodeProject()
    const applied = withStubExpo(stubExpo(sink), () =>
      withGate('1', () =>
        withLiveGate(undefined, () =>
          withLoomAppIntents({
            name: 'LOOM',
            slug: 'loom',
            version: '0.1.0',
            ios: { bundleIdentifier: 'com.loom.mobile', buildNumber: '1' },
          }),
        ),
      ),
    )
    const plist = {}
    applied.mods.ios.infoPlist({ modRequest: {}, modResults: plist })
    assert.deepEqual(plist, { CFBundleURLTypes: [{ CFBundleURLSchemes: ['loom'] }] })
    applied.mods.ios.xcodeProject({
      modRequest: { platformProjectRoot: root, projectRoot: MOBILE_ROOT },
      modResults: stub.project,
    })
    assert.deepEqual(sink.sourceFiles.map((call) => call.filepath), ['LOOM/LoomIntents.swift', 'LoomWidgets.swift'])
    assert.equal(fs.existsSync(path.join(root, 'LoomWidgets', 'LoomLiveCard.swift')), false)
    assert.equal(fs.existsSync(path.join(root, 'LOOM', 'LoomCounts.swift')), false)
    const widgetOnly = stub.buildConfigurations[`CONFIG-${Object.values(stub.nativeTargets)[0].uuid}`].buildSettings
    assert.equal(Object.hasOwn(widgetOnly, 'SWIFT_ACTIVE_COMPILATION_CONDITIONS'), false)
    assert.equal(widgetOnly.IPHONEOS_DEPLOYMENT_TARGET, '16.1')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('with-app-intents: both gates wire Live Activity into the app, widget and plist', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mobile-live-on-'))
  fs.mkdirSync(path.join(root, 'LOOM'))
  try {
    const sink = { xcodeProjectRequested: false, sourceFiles: [] }
    const stub = stubXcodeProject()
    const applied = withStubExpo(stubExpo(sink), () =>
      withGate('1', () =>
        withLiveGate('1', () =>
          withLoomAppIntents({
            name: 'LOOM',
            slug: 'loom',
            version: '0.1.0',
            ios: { bundleIdentifier: 'com.loom.mobile', buildNumber: '1' },
          }),
        ),
      ),
    )
    const plist = {}
    applied.mods.ios.infoPlist({ modRequest: {}, modResults: plist })
    assert.equal(plist.NSSupportsLiveActivities, true)
    assert.equal(Object.hasOwn(plist, 'UIBackgroundModes'), false)
    assert.equal(Object.hasOwn(plist, 'NSAppTransportSecurity'), false)

    applied.mods.ios.xcodeProject({
      modRequest: { platformProjectRoot: root, projectRoot: MOBILE_ROOT },
      modResults: stub.project,
    })
    for (const [source, target] of [
      ['ios-intents/LoomCounts.swift', path.join(root, 'LOOM', 'LoomCounts.swift')],
      ['ios-intents/LoomLiveBridge.swift', path.join(root, 'LOOM', 'LoomLiveBridge.swift')],
      ['ios-intents/LoomLiveBridge.m', path.join(root, 'LOOM', 'LoomLiveBridge.m')],
      ['ios-intents/LoomCounts.swift', path.join(root, 'LoomWidgets', 'LoomCounts.swift')],
      ['ios-widgets/LoomLiveCard.swift', path.join(root, 'LoomWidgets', 'LoomLiveCard.swift')],
    ]) {
      assert.deepEqual(fs.readFileSync(target), fs.readFileSync(path.join(MOBILE_ROOT, source)), target)
    }
    assert.equal(fs.existsSync(path.join(root, 'LoomWidgets', 'LoomLiveBridge.swift')), false)
    assert.equal(fs.existsSync(path.join(root, 'LoomWidgets', 'LoomLiveBridge.m')), false)

    const widgetUuid = Object.values(stub.nativeTargets)[0].uuid
    const appCalls = sink.sourceFiles.filter((call) => call.groupName === 'LOOM').map((call) => call.filepath)
    assert.deepEqual(appCalls, [
      'LOOM/LoomIntents.swift',
      'LOOM/LoomCounts.swift',
      'LOOM/LoomLiveBridge.swift',
      'LOOM/LoomLiveBridge.m',
    ])
    const widgetCalls = sink.sourceFiles.filter((call) => call.groupName === 'LoomWidgets')
    assert.deepEqual(widgetCalls.map((call) => call.filepath), [
      'LoomWidgets.swift',
      'LoomCounts.swift',
      'LoomLiveCard.swift',
    ])
    for (const call of widgetCalls) assert.equal(call.targetUuid, widgetUuid)
    for (const call of sink.sourceFiles.filter((entry) => entry.groupName === 'LOOM')) {
      assert.equal(call.targetUuid, undefined, 'app sources are not added to the extension')
    }

    const widgetSettings = stub.buildConfigurations[`CONFIG-${widgetUuid}`].buildSettings
    assert.equal(widgetSettings.SWIFT_ACTIVE_COMPILATION_CONDITIONS, '"LOOM_LIVE_ACTIVITY"')
    assert.equal(widgetSettings.IPHONEOS_DEPLOYMENT_TARGET, '16.1')
    // Signing and background permissions are not touched by the live wiring.
    assert.equal(Object.hasOwn(widgetSettings, 'CODE_SIGNING_ALLOWED'), false)
    assert.equal(Object.hasOwn(widgetSettings, 'DEVELOPMENT_TEAM'), false)
    assert.equal(Object.hasOwn(widgetSettings, 'UIBackgroundModes'), false)

    // The card must be copied from ios-widgets, the shared attributes from ios-intents.
    assert.equal(
      withLoomAppIntents.liveSourcePath('LoomLiveCard.swift'),
      path.join(MOBILE_ROOT, 'ios-widgets', 'LoomLiveCard.swift'),
    )
    assert.equal(
      withLoomAppIntents.liveSourcePath('LoomCounts.swift'),
      path.join(MOBILE_ROOT, 'ios-intents', 'LoomCounts.swift'),
    )
    assert.equal(
      withLoomAppIntents.liveSourcePath('LoomLiveBridge.swift'),
      path.join(MOBILE_ROOT, 'ios-intents', 'LoomLiveBridge.swift'),
    )

    // A repeated wiring run keeps one app registration per live source and one flag.
    applied.mods.ios.xcodeProject({
      modRequest: { platformProjectRoot: root, projectRoot: MOBILE_ROOT },
      modResults: stub.project,
    })
    assert.deepEqual(
      sink.sourceFiles
        .filter((call) => call.groupName === 'LOOM')
        .map((call) => call.filepath),
      appCalls,
    )
    assert.equal(
      sink.sourceFiles.filter(
        (call) => call.filepath === 'LoomCounts.swift' || call.filepath === 'LoomLiveCard.swift',
      ).length,
      2,
    )
    assert.equal(widgetSettings.SWIFT_ACTIVE_COMPILATION_CONDITIONS, '"LOOM_LIVE_ACTIVITY"')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('with-app-intents: non-clean live on -> off removes only its flag and refuses dirty residue', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mobile-live-toggle-'))
  fs.mkdirSync(path.join(root, 'LOOM'))
  const config = {
    name: 'LOOM',
    slug: 'loom',
    version: '0.1.0',
    ios: { bundleIdentifier: 'com.loom.mobile', buildNumber: '1' },
  }
  try {
    // Dirty tree left by a previous live run: live files exist on disk.
    const dirtySink = { xcodeProjectRequested: false, sourceFiles: [] }
    const dirty = stubXcodeProject()
    const liveApplied = withStubExpo(stubExpo(dirtySink), () =>
      withGate('1', () => withLiveGate('1', () => withLoomAppIntents(config))),
    )
    liveApplied.mods.ios.xcodeProject({
      modRequest: { platformProjectRoot: root, projectRoot: MOBILE_ROOT },
      modResults: dirty.project,
    })
    assert.equal(fs.existsSync(path.join(root, 'LoomWidgets', 'LoomLiveCard.swift')), true)

    // Non-clean off: the one owned build flag is removed, files stay untouched, and
    // the plugin refuses with a precise clean-regeneration instruction.
    const offSink = { xcodeProjectRequested: false, sourceFiles: [] }
    const offApplied = withStubExpo(stubExpo(offSink), () =>
      withGate('1', () => withLiveGate(undefined, () => withLoomAppIntents(config))),
    )
    const nativeTarget = Object.values(dirty.nativeTargets).find((t) => t.name.replaceAll('"', '') === 'LoomWidgets')
    assert.ok(nativeTarget, 'live on created the widget target')
    const widgetKey = `CONFIG-${nativeTarget.uuid}`
    dirty.buildConfigurations[widgetKey] = {
      buildSettings: {
        PRODUCT_NAME: '"LoomWidgets"',
        SWIFT_ACTIVE_COMPILATION_CONDITIONS: '"EXISTING_FLAG LOOM_LIVE_ACTIVITY"',
      },
    }
    dirty.buildConfigurations['CONFIG-APP'] = {
      buildSettings: { PRODUCT_NAME: '"LOOM"', SWIFT_ACTIVE_COMPILATION_CONDITIONS: '"KEEP_ME"' },
    }
    const plist = { NSSupportsLiveActivities: true, CFBundleURLTypes: [{ CFBundleURLSchemes: ['loom'] }] }
    offApplied.mods.ios.infoPlist({ modRequest: {}, modResults: plist })
    // plist: only the owned activity key is gone; scheme and other keys untouched.
    assert.equal(Object.hasOwn(plist, 'NSSupportsLiveActivities'), false)
    assert.deepEqual(plist.CFBundleURLTypes, [{ CFBundleURLSchemes: ['loom'] }])
    assert.throws(
      () => offApplied.mods.ios.xcodeProject({
        modRequest: { platformProjectRoot: root, projectRoot: MOBILE_ROOT },
        modResults: dirty.project,
      }),
      (error) => {
        assert.equal(error.name, 'LoomLiveCleanRequired')
        assert.ok(error.residue.includes('LoomWidgets/LoomLiveCard.swift') || error.residue.includes('LoomLiveCard.swift'))
        assert.ok(error.residue.includes('LOOM/LoomLiveBridge.swift'))
        assert.match(error.message, /expo prebuild --clean/)
        return true
      },
    )
    // The only owned key on the widget is the Live Activity flag; unrelated flags stay.
    assert.equal(
      dirty.buildConfigurations[widgetKey].buildSettings.SWIFT_ACTIVE_COMPILATION_CONDITIONS,
      '"EXISTING_FLAG"',
    )
    assert.equal(
      dirty.buildConfigurations['CONFIG-APP'].buildSettings.SWIFT_ACTIVE_COMPILATION_CONDITIONS,
      '"KEEP_ME"',
    )
    // The refusal left the generated files in place for inspection; nothing was unlinked.
    assert.equal(fs.existsSync(path.join(root, 'LoomWidgets', 'LoomLiveCard.swift')), true)

    // A clean tree (no live files, no live references) turns off with no refusal.
    const cleanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mobile-live-clean-'))
    fs.mkdirSync(path.join(cleanRoot, 'LOOM'))
    try {
      const cleanSink = { xcodeProjectRequested: false, sourceFiles: [] }
      const clean = stubXcodeProject()
      const cleanApplied = withStubExpo(stubExpo(cleanSink), () =>
        withGate('1', () => withLiveGate(undefined, () => withLoomAppIntents(config))),
      )
      cleanApplied.mods.ios.xcodeProject({
        modRequest: { platformProjectRoot: cleanRoot, projectRoot: MOBILE_ROOT },
        modResults: clean.project,
      })
      const cleanWidget = Object.values(clean.buildConfigurations)[0].buildSettings
      assert.equal(Object.hasOwn(cleanWidget, 'SWIFT_ACTIVE_COMPILATION_CONDITIONS'), false)
      assert.equal(fs.existsSync(path.join(cleanRoot, 'LoomWidgets', 'LoomLiveCard.swift')), false)
    } finally {
      fs.rmSync(cleanRoot, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('with-app-intents: double-off refuses a non-clean generated project instead of returning early', () => {
  const config = {
    name: 'LOOM',
    slug: 'loom',
    version: '0.1.0',
    ios: { bundleIdentifier: 'com.loom.mobile', buildNumber: '1' },
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mobile-live-residue-'))
  try {
    // The residue scanner itself: live files by name, and pbxproj mentions by text.
    const ios = path.join(root, 'ios')
    fs.mkdirSync(path.join(ios, 'LOOM', 'LOOM.xcodeproj'), { recursive: true })
    fs.mkdirSync(path.join(ios, 'LoomWidgets'), { recursive: true })
    fs.writeFileSync(path.join(ios, 'LOOM', 'LoomLiveBridge.swift'), '// stale bridge')
    fs.writeFileSync(path.join(ios, 'LOOM', 'LoomLiveBridge.m'), '// stale export')
    fs.writeFileSync(path.join(ios, 'LOOM', 'LoomCounts.swift'), '// stale counts')
    fs.writeFileSync(path.join(ios, 'LoomWidgets', 'LoomLiveCard.swift'), '// stale card')
    fs.writeFileSync(path.join(ios, 'LoomWidgets', 'LoomCounts.swift'), '// stale counts')
    fs.writeFileSync(
      path.join(ios, 'LOOM', 'LOOM.xcodeproj', 'project.pbxproj'),
      'SWIFT_ACTIVE_COMPILATION_CONDITIONS = "EXISTING LOOM_LIVE_ACTIVITY"; LoomLiveBridge.swift',
    )
    const residue = withLoomAppIntents.generatedLiveResidue(ios)
    for (const expected of [
      'LOOM/LoomLiveBridge.swift',
      'LOOM/LoomLiveBridge.m',
      'LOOM/LoomCounts.swift',
      'LoomWidgets/LoomLiveCard.swift',
      'LoomWidgets/LoomCounts.swift',
      'LOOM_LIVE_ACTIVITY',
    ]) {
      assert.ok(residue.includes(expected), expected)
    }
    assert.deepEqual(withLoomAppIntents.generatedLiveResidue(path.join(root, 'absent')), [])
    const cleanIos = path.join(root, 'clean-ios')
    fs.mkdirSync(path.join(cleanIos, 'LOOM'), { recursive: true })
    fs.writeFileSync(path.join(cleanIos, 'LOOM', 'LoomIntents.swift'), '// intents')
    fs.writeFileSync(path.join(cleanIos, 'LOOM', 'project.pbxproj'), 'SWIFT_VERSION = 5.0;')
    assert.deepEqual(withLoomAppIntents.generatedLiveResidue(cleanIos), [])

    // Both gates off over a dirty generated ios/ tree: the plugin refuses before any
    // mod is registered, naming the residue; nothing is unlinked or bypassed.
    const originalExists = fs.existsSync
    const originalReaddir = fs.readdirSync
    const fakeIos = path.join(MOBILE_ROOT, 'ios')
    const fakeTree = {
      [fakeIos]: [{ name: 'LOOM', isDirectory: () => true }],
      [path.join(fakeIos, 'LOOM')]: [{ name: 'LoomLiveBridge.swift', isDirectory: () => false }],
    }
    fs.existsSync = (target) => (String(target) === fakeIos ? true : originalExists(target))
    fs.readdirSync = (target, options) => {
      const entries = fakeTree[String(target)]
      return entries ?? originalReaddir(target, options)
    }
    try {
      assert.throws(
        () => withStubExpo(stubExpo({ xcodeProjectRequested: false, sourceFiles: [] }), () =>
          withGate(undefined, () => withLiveGate(undefined, () => withLoomAppIntents(config))),
        ),
        (error) => {
          assert.equal(error.name, 'LoomLiveCleanRequired')
          assert.ok(error.residue.includes('LOOM/LoomLiveBridge.swift'))
          assert.match(error.message, /expo prebuild --clean/)
          return true
        },
      )
      // Only App Intents on, live off, still over the same dirty tree: also refused.
      assert.throws(
        () => withStubExpo(stubExpo({ xcodeProjectRequested: false, sourceFiles: [] }), () =>
          withGate('1', () => withLiveGate(undefined, () => withLoomAppIntents(config))),
        ),
        (error) => error.name === 'LoomLiveCleanRequired',
      )
    } finally {
      fs.existsSync = originalExists
      fs.readdirSync = originalReaddir
    }

    // Ordinary default (no ios/ residue, no env): unchanged config, no Xcode mod.
    const sink = { xcodeProjectRequested: false, sourceFiles: [] }
    const applied = withStubExpo(stubExpo(sink), () =>
      withGate(undefined, () => withLiveGate(undefined, () => withLoomAppIntents(config))),
    )
    assert.equal(sink.xcodeProjectRequested, false)
    assert.equal(applied.mods?.ios?.xcodeProject, undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('intents: quick-open uses the published scheme and nothing else', () => {
  const source = read('ios-intents/LoomIntents.swift')

  assert.match(source, /import AppIntents/)
  assert.match(source, /struct OpenLoomIntent: AppIntent/)
  assert.match(source, /static var openAppWhenRun: Bool \{ true \}/)
  assert.match(source, /UIApplication\.shared\.open\(/)
  assert.match(source, /struct LoomAppShortcuts: AppShortcutsProvider/)

  // Every URL the file can open is the app's own scheme.
  const urls = [...source.matchAll(/URL\(string: "([^"]*)"\)/g)].map((match) => match[1])
  assert.ok(urls.length > 0)
  assert.deepEqual([...new Set(urls)], ['loom://'])

  // The scheme here must be the one `app.config.ts` publishes.
  assert.match(read('app.config.ts'), /scheme: 'loom'/)
})

test('intents and widget: no capture, no network, no Live Activity, no stored preference', () => {
  for (const [name, source] of [
    ['intents', read('ios-intents/LoomIntents.swift')],
    ['widget', read('ios-widgets/LoomWidgets.swift')],
  ]) {
    assert.doesNotMatch(source, /URLSession|NSURLSession|WKWebView|NWConnection|https?:\/\//, name)
    assert.doesNotMatch(source, /AVFoundation|AVAudio|audio|microphone|Microphone/, name)
    assert.doesNotMatch(source, /ActivityConfiguration|NSSupportsLiveActivities/, name)
    assert.doesNotMatch(source, /UserDefaults|AppStorage|suiteName/, name)
  }
})

test('widget: one static card, no data path, and a timeline that never reloads', () => {
  const source = read('ios-widgets/LoomWidgets.swift')

  assert.match(source, /import WidgetKit/)
  assert.match(source, /struct LoomWidgetProvider: TimelineProvider/)
  assert.match(source, /policy: \.never/)
  assert.match(source, /@main\nstruct LoomWidgetsBundle: WidgetBundle/)
  assert.match(source, /widgetURL\(LoomWidgetLink\.open\)/)
  assert.match(source, /StaticConfiguration\(kind: kind/)

  // The entry carries a date and nothing else, so no Host value can be invented for it.
  const entry = source.match(/struct LoomWidgetEntry: TimelineEntry \{([\s\S]*?)\n\}/)
  assert.ok(entry)
  const fields = entry[1].split('\n').filter((line) => line.trim().startsWith('let '))
  assert.equal(fields.length, 1)
  assert.match(fields[0], /let date: Date/)

  const urls = [...source.matchAll(/URL\(string: "([^"]*)"\)/g)].map((match) => match[1])
  assert.deepEqual([...new Set(urls)], ['loom://'])
})

test('widget Info.plist: the widgetkit extension point and no transport policy', () => {
  const source = read('ios-widgets/Info.plist')

  assert.match(source, /^<\?xml version="1\.0" encoding="UTF-8"\?>/)
  assert.match(
    source,
    /<key>NSExtensionPointIdentifier<\/key>\s*<string>com\.apple\.widgetkit-extension<\/string>/,
  )
  assert.match(source, /<string>XPC!<\/string>/)
  assert.match(source, /\$\(PRODUCT_BUNDLE_IDENTIFIER\)/)
  assert.match(source, /\$\(MARKETING_VERSION\)/)
  assert.match(source, /\$\(CURRENT_PROJECT_VERSION\)/)

  // An extension carries no transport policy of its own; the app's ATS decision stays in
  // `app.config.ts`.
  assert.doesNotMatch(source, /NSAppTransportSecurity|NSAllowsArbitraryLoads|NSAllowsLocalNetworking/)
  assert.doesNotMatch(source, /NSSupportsLiveActivities|UIBackgroundModes/)

  for (const tag of ['dict', 'key', 'string']) {
    const open = (source.match(new RegExp(`<${tag}>`, 'g')) ?? []).length
    const close = (source.match(new RegExp(`</${tag}>`, 'g')) ?? []).length
    assert.equal(open, close, `unbalanced <${tag}>`)
  }
})

test('widget assets: a valid catalogue with no invented asset', () => {
  const catalogDir = path.join(MOBILE_ROOT, 'ios-widgets', 'Assets.xcassets')
  assert.deepEqual(JSON.parse(read('ios-widgets/Assets.xcassets/Contents.json')), {
    info: { author: 'xcode', version: 1 },
  })

  // Any asset that is added later must be readable JSON with an info block.
  for (const entry of fs.readdirSync(catalogDir)) {
    if (entry === 'Contents.json') continue
    const parsed = JSON.parse(fs.readFileSync(path.join(catalogDir, entry, 'Contents.json'), 'utf8'))
    assert.ok(parsed.info, entry)
  }
})

test('widget: iOS 17 thread card is additive and keeps the original home card', () => {
  const source = read('ios-widgets/LoomWidgets.swift')

  // The original static home card remains unconditional and still opens `loom://`.
  assert.match(source, /struct LoomWidget: Widget \{[\s\S]*?StaticConfiguration\(kind: kind/)
  assert.match(source, /\.widgetURL\(LoomWidgetLink\.open\)/)
  assert.ok(source.indexOf('LoomWidget()') < source.indexOf('LoomThreadWidget()'))

  // The configurable thread card is iOS 17+ only and availability-gated in the bundle.
  assert.match(source, /if #available\(iOS 17\.0, \*\) \{\s*LoomThreadWidget\(\)\s*\}/)
  assert.match(source, /@available\(iOS 17\.0, \*\)\s*struct LoomThreadWidgetIntent: WidgetConfigurationIntent/)
  assert.match(source, /@available\(iOS 17\.0, \*\)\s*struct LoomThreadProvider: AppIntentTimelineProvider/)
  assert.match(source, /@available\(iOS 17\.0, \*\)\s*struct LoomThreadWidget: Widget/)
  assert.match(
    source,
    /AppIntentConfiguration\(kind: kind, intent: LoomThreadWidgetIntent\.self, provider: LoomThreadProvider\(\)\)/,
  )
  assert.match(source, /@Parameter\(title: "Thread ID"\)\s*var threadId: String\?/)
  // No Host value or configured id is drawn; the view has only fixed copy.
  assert.doesNotMatch(source, /Text\([^)]*threadId/)
  assert.match(source, /Text\("Open this thread in LOOM\."\)/)
  assert.match(source, /Text\("Set a thread ID in the widget settings\."\)/)
  // No transport or stored preference is added by the new card.
  assert.doesNotMatch(source, /URLSession|NSURLSession|WKWebView|NWConnection|https?:\/\//)
  assert.doesNotMatch(source, /UserDefaults|AppStorage|suiteName/)
})

test('widget: thread ids mirror the closed deep-link grammar and only the thread route', () => {
  const source = read('ios-widgets/LoomWidgets.swift')
  const grammar = read('src/loom/deep-link.mjs')

  // Same bound and character classes as `parseLoomDeepLink`.
  assert.match(grammar, /MAX_THREAD_ID_LENGTH = 128/)
  assert.match(grammar, /\^\[A-Za-z0-9\]\[A-Za-z0-9\._\-\]\{0,127\}\$/)
  assert.match(source, /static let maxLength = 128/)
  assert.doesNotMatch(source, /trimmingCharacters|removingPercentEncoding/)
  assert.match(source, /case 48\.\.\.57, 65\.\.\.90, 97\.\.\.122: return true/)
  assert.match(source, /value != 46 && value != 95 && value != 45/)

  // The only constructed non-home route is the existing `thread/<id>` route.
  assert.match(source, /static func thread\(_ rawId: String\?\) -> URL\?/)
  assert.match(source, /URL\(string: scheme \+ "thread\/" \+ id\)/)
  assert.match(source, /threadURL \?\? LoomWidgetLink\.open/)
  const literals = [...source.matchAll(/URL\(string: "([^"]*)"\)/g)].map((match) => match[1])
  assert.deepEqual([...new Set(literals)], ['loom://'])
})

test('app.config.ts: transport security stays as restricted as it was', () => {
  const source = read('app.config.ts')
  assert.match(source, /NSAllowsArbitraryLoads:\s*false/)
  assert.match(source, /NSAllowsLocalNetworking:\s*true/)
  assert.doesNotMatch(source, /NSAllowsArbitraryLoads:\s*true/)
  assert.match(source, /scheme:\s*'loom'/)
  assert.match(source, /com\.loom\.mobile/)
  assert.match(source, /'\.\/plugins\/with-app-intents'/)
})

test('src/ui/haptics.ts: a seam with no driver and no invented dependency', () => {
  const source = read('src/ui/haptics.ts')
  const pkg = JSON.parse(read('package.json'))

  assert.equal(Boolean(pkg.dependencies?.['expo-haptics']), false)
  assert.equal(Boolean(pkg.devDependencies?.['expo-haptics']), false)
  assert.doesNotMatch(source, /from 'expo-haptics'/)
  assert.doesNotMatch(source, /require\('expo-haptics'\)/)
  assert.doesNotMatch(source, /^\s*import /m)
  assert.match(source, /export interface LoomHaptics/)
  assert.match(source, /export function createNoopHaptics/)
  assert.match(source, /export function resolveHaptics/)
  assert.match(source, /available: false/)
})

test('ci template: the iOS workflow stays inert and needs no credential', () => {
  const templatePath = path.join(MOBILE_ROOT, 'ci', 'ios-macos15-build.yml')
  const source = fs.readFileSync(templatePath, 'utf8')

  // GitHub only runs workflows from `.github/workflows`; this one must not be there.
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, '.github', 'workflows', path.basename(templatePath))),
    false,
  )
  assert.match(source, /workflow_dispatch:/)
  assert.doesNotMatch(source, /^\s{2}push:/m)
  assert.doesNotMatch(source, /^\s{2}pull_request:/m)
  assert.doesNotMatch(source, /^\s{2}schedule:/m)
  assert.match(source, /permissions:\n\s+contents: read/)
  assert.match(source, /CODE_SIGNING_ALLOWED=NO/)
  assert.doesNotMatch(source, /secrets\./)
  assert.doesNotMatch(source, /--publish|npm publish|gh release/)
  // The install is gated on a lockfile that belongs to apps/mobile, not on the repo root.
  assert.match(source, /apps\/mobile\/package-lock\.json/)
  assert.match(source, /apps\/mobile\/pnpm-lock\.yaml/)
})
