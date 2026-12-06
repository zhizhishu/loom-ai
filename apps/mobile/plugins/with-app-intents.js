/** LOOM iOS config plugin: `loom://` URL scheme, an ATS refusal, and opt-in App Intents
 * / widget-extension project wiring.
 *
 * Adapted for LOOM from rakazo@c9baf18b `apps/mobile/plugins/with-app-intents.js` (MIT;
 * see `../THIRD_PARTY_NOTICES.md` §4). Two rules shape what is left of it:
 *
 * 1. Swift sources live in ios-intents/ and ios-widgets/. Xcode project wiring is
 *    opt-in via `LOOM_APP_INTENTS=1`; missing inputs are named in
 *    `LoomAppIntentsIncomplete` before any project mutation.
 * 2. Transport security is never relaxed. The plugin does not write
 *    `NSAppTransportSecurity`; if it finds `NSAllowsArbitraryLoads: true` it refuses
 *    the config instead of shipping a widened policy.
 *
 * `expo/config-plugins` is required inside functions, never at module scope, so
 * `plugins.test.mjs` can load this file and test the pure helpers with no installed
 * `node_modules`.
 */

const fs = require('node:fs')
const path = require('node:path')
const { addPbxGroupWithOwnFiles } = require('./pbx-group')

/** The scheme `app.config.ts` publishes; the URL type below must match it. */
const LOOM_SCHEME = 'loom'
/** The widget extension target name; it is also the group and directory name. */
const WIDGET_TARGET = 'LoomWidgets'
/** `apps/mobile`, the root these plugin inputs are resolved against. */
const MOBILE_ROOT = path.join(__dirname, '..')
/** App Intents must be compiled into the app target for Shortcuts to find them. */
const APP_INTENTS_DIR = 'ios-intents'
/** Widget extension sources and assets, relative to `apps/mobile`. */
const WIDGETS_DIR = 'ios-widgets'
/** Sources copied into the app target. */
const APP_TARGET_SOURCES = ['LoomIntents.swift']
/** Sources plus assets the extension target needs before it can be created. */
const WIDGET_TARGET_SOURCES = ['LoomWidgets.swift']
const WIDGET_TARGET_ASSETS = ['Info.plist', 'Assets.xcassets']
/** Set to `1` only after the inputs below exist; then the pbxproj is touched. */
const PBX_GATE_ENV = 'LOOM_APP_INTENTS'

/** Raised when the pbxproj gate is on but its inputs are not in the tree. */
class LoomAppIntentsIncomplete extends Error {
  constructor(missing) {
    super(
      `${PBX_GATE_ENV} is on, but ${missing.length} App Intents input(s) do not exist, so no ` +
        `Xcode target was touched: ${missing.join(', ')}. Create these files under apps/mobile ` +
        `first, or unset ${PBX_GATE_ENV} to generate an iOS project without them.`,
    )
    this.name = 'LoomAppIntentsIncomplete'
    this.missing = missing
  }
}

/** Whether the operator asked for the pbxproj mutations. Off by default. */
function pbxWiringEnabled(env = process.env) {
  const raw = String(env?.[PBX_GATE_ENV] ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

/**
 * Refuses a widened App Transport Security policy. The only admitted exception in this
 * app is `NSAllowsLocalNetworking`, for a loopback Host on the same machine.
 */
function assertAtsRestricted(plist) {
  if (plist?.NSAppTransportSecurity?.NSAllowsArbitraryLoads === true) {
    throw new Error(
      'NSAllowsArbitraryLoads: true is refused for LOOM mobile. Arbitrary cleartext stays off; ' +
        'the only admitted exception is NSAllowsLocalNetworking for a loopback Host.',
    )
  }
  return plist
}

/** Adds `loom` to the bundle URL types in place, once. Returns the same plist. */
function ensureLoomUrlScheme(plist) {
  if (!Array.isArray(plist.CFBundleURLTypes)) plist.CFBundleURLTypes = []
  const present = plist.CFBundleURLTypes.some(
    (entry) => Array.isArray(entry?.CFBundleURLSchemes) && entry.CFBundleURLSchemes.includes(LOOM_SCHEME),
  )
  if (!present) plist.CFBundleURLTypes.push({ CFBundleURLSchemes: [LOOM_SCHEME] })
  return plist
}

/**
 * The whole default (gate-off) effect on Info.plist: keep ATS restricted, guarantee the
 * `loom` scheme. It deliberately adds no background mode, no Live Activity key and no
 * compiled-in default server: each of those belongs to code that does not exist yet.
 */
function loomInfoPlist(plist) {
  assertAtsRestricted(plist)
  ensureLoomUrlScheme(plist)
  return plist
}

/** Every input the opt-in pbxproj wiring needs, as absolute paths. */
function pbxInputs(mobileRoot = MOBILE_ROOT) {
  return [
    ...APP_TARGET_SOURCES.map((file) => path.join(mobileRoot, APP_INTENTS_DIR, file)),
    ...WIDGET_TARGET_SOURCES.map((file) => path.join(mobileRoot, WIDGETS_DIR, file)),
    ...WIDGET_TARGET_ASSETS.map((file) => path.join(mobileRoot, WIDGETS_DIR, file)),
  ]
}

/** The subset of `pbxInputs` that is absent; `exists` is injectable for tests. */
function missingPbxInputs(mobileRoot = MOBILE_ROOT, exists = fs.existsSync) {
  return pbxInputs(mobileRoot).filter((file) => !exists(file))
}

/** Throws `LoomAppIntentsIncomplete` unless every pbxproj input is present. */
function assertPbxInputs(mobileRoot = MOBILE_ROOT, exists = fs.existsSync) {
  const missing = missingPbxInputs(mobileRoot, exists)
  if (missing.length > 0) throw new LoomAppIntentsIncomplete(missing)
  return true
}

/** Build settings the extension target needs, matching the app's version numbers. */
function loomWidgetBuildSettings(config) {
  return {
    APPLICATION_EXTENSION_API_ONLY: 'YES',
    CODE_SIGN_STYLE: 'Automatic',
    CURRENT_PROJECT_VERSION: config?.ios?.buildNumber ?? '1',
    GENERATE_INFOPLIST_FILE: 'NO',
    INFOPLIST_FILE: `${WIDGET_TARGET}/Info.plist`,
    // The widget sources support iOS 16.1; newer rendering APIs are availability-gated.
    IPHONEOS_DEPLOYMENT_TARGET: '16.1',
    MARKETING_VERSION: config?.version ?? '1.0',
    SWIFT_VERSION: '5.0',
    TARGETED_DEVICE_FAMILY: '"1,2"',
  }
}

/** The widget target's id. Targets the xcode library adds keep their names in quotes. */
function widgetTargetUuid(project) {
  const targets = project.pbxNativeTargetSection()
  const uuid = Object.keys(targets).find(
    (key) => targets[key]?.name?.replaceAll?.('"', '') === WIDGET_TARGET,
  )
  if (!uuid) throw new Error(`The ${WIDGET_TARGET} target is missing.`)
  return uuid
}

/** Every run, so the extension's version keeps matching the app's. */
function setWidgetBuildSettings(config, project) {
  const settings = loomWidgetBuildSettings(config)
  for (const entry of Object.values(project.pbxXCBuildConfigurationSection())) {
    // Quoted when the target was just added, bare when read back from an existing project.
    const product = entry?.buildSettings?.PRODUCT_NAME?.replaceAll?.('"', '')
    if (product !== WIDGET_TARGET) continue
    Object.assign(entry.buildSettings, settings)
  }
}

function addWidgetTarget(config, project) {
  // addTarget makes the app depend on the extension, which needs these sections.
  const objects = project.hash.project.objects
  objects.PBXTargetDependency ??= {}
  objects.PBXContainerItemProxy ??= {}
  const bundleId = `${config.ios?.bundleIdentifier ?? 'com.loom.mobile'}.widgets`
  const target = project.addTarget(WIDGET_TARGET, 'app_extension', WIDGET_TARGET, bundleId)
  // The sources join the group and this phase below, as on an existing project.
  const group = addPbxGroupWithOwnFiles(project, WIDGET_TARGET_ASSETS, WIDGET_TARGET, WIDGET_TARGET)
  project.addToPbxGroup(group.uuid, project.getFirstProject().firstProject.mainGroup)
  project.addBuildPhase([], 'PBXSourcesBuildPhase', 'Sources', target.uuid)
  // Only the asset catalogue: `Info.plist` is consumed through `INFOPLIST_FILE`, and a
  // second copy in the resources phase would ship a stale plist next to the built one.
  project.addBuildPhase(['Assets.xcassets'], 'PBXResourcesBuildPhase', 'Resources', target.uuid)
  project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', target.uuid)
}

/**
 * Registers the plugin. With the gate off, which is the default, the only change is to
 * Info.plist (`loomInfoPlist`); nothing is copied and the Xcode project is not opened.
 */
function withLoomAppIntents(config) {
  const { IOSConfig, withInfoPlist, withXcodeProject } = require('expo/config-plugins')

  config = withInfoPlist(config, (mod) => {
    loomInfoPlist(mod.modResults)
    return mod
  })

  if (!pbxWiringEnabled()) return config

  // Checked before the mod runs, so a missing Swift tree cannot produce a project that
  // points at files nobody wrote.
  assertPbxInputs()

  return withXcodeProject(config, (mod) => {
    const project = mod.modResults
    const root = mod.modRequest.platformProjectRoot
    const name = IOSConfig.XcodeUtils.getProjectName(mod.modRequest.projectRoot)

    for (const file of APP_TARGET_SOURCES) {
      fs.copyFileSync(path.join(MOBILE_ROOT, APP_INTENTS_DIR, file), path.join(root, name, file))
      const filepath = `${name}/${file}`
      if (!project.hasFile(filepath)) {
        IOSConfig.XcodeUtils.addBuildSourceFileToGroup({ filepath, groupName: name, project })
      }
    }

    const widgetDir = path.join(root, WIDGET_TARGET)
    for (const file of [...WIDGET_TARGET_SOURCES, ...WIDGET_TARGET_ASSETS]) {
      fs.cpSync(path.join(MOBILE_ROOT, WIDGETS_DIR, file), path.join(widgetDir, file), {
        recursive: true,
      })
    }
    if (!project.pbxTargetByName(WIDGET_TARGET)) addWidgetTarget(config, project)

    // Also on an existing project, so a source added since its prebuild joins the widget.
    // The LoomWidgets PBXGroup already sets `path = LoomWidgets`, so source paths are
    // relative to that group (unlike the app's root group, which omits `path`).
    const widget = widgetTargetUuid(project)
    for (const file of WIDGET_TARGET_SOURCES) {
      IOSConfig.XcodeUtils.addBuildSourceFileToGroup({
        filepath: file,
        groupName: WIDGET_TARGET,
        project,
        targetUuid: widget,
      })
    }
    setWidgetBuildSettings(config, project)
    return mod
  })
}

module.exports = withLoomAppIntents
module.exports.APP_INTENTS_DIR = APP_INTENTS_DIR
module.exports.APP_TARGET_SOURCES = APP_TARGET_SOURCES
module.exports.LOOM_SCHEME = LOOM_SCHEME
module.exports.LoomAppIntentsIncomplete = LoomAppIntentsIncomplete
module.exports.MOBILE_ROOT = MOBILE_ROOT
module.exports.PBX_GATE_ENV = PBX_GATE_ENV
module.exports.WIDGETS_DIR = WIDGETS_DIR
module.exports.WIDGET_TARGET = WIDGET_TARGET
module.exports.WIDGET_TARGET_ASSETS = WIDGET_TARGET_ASSETS
module.exports.WIDGET_TARGET_SOURCES = WIDGET_TARGET_SOURCES
module.exports.assertAtsRestricted = assertAtsRestricted
module.exports.assertPbxInputs = assertPbxInputs
module.exports.ensureLoomUrlScheme = ensureLoomUrlScheme
module.exports.loomInfoPlist = loomInfoPlist
module.exports.loomWidgetBuildSettings = loomWidgetBuildSettings
module.exports.missingPbxInputs = missingPbxInputs
module.exports.pbxInputs = pbxInputs
module.exports.pbxWiringEnabled = pbxWiringEnabled
module.exports.setWidgetBuildSettings = setWidgetBuildSettings
