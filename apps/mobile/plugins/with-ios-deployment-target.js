/** LOOM iOS deployment-target pin (I09): the main application compiles for iOS 16.4.
 *
 * What this writes: `IPHONEOS_DEPLOYMENT_TARGET` on the build configurations that belong
 * to the one native application target of the generated project, and nothing else. The
 * project-level configurations, the `LoomWidgets` extension and every other target are
 * left exactly as they were, so the extension keeps `with-app-intents.js`'s own `16.1`
 * (`loomWidgetBuildSettings`) and no unrelated target inherits a different minimum here.
 *
 * Why a preflight instead of a blind write: pinning a value *below* a framework's real
 * requirement does not make that framework supported, and overriding a *higher* declared
 * minimum would lower a requirement. So every application build configuration's effective
 * setting (its own value, else the same-named project-level value) is compared with 16.4
 * BEFORE anything is written. A value above 16.4, or one that is not a plain version
 * (for example an unresolved `$(...)` expression), refuses the config with a precise
 * message and no partial mutation. A missing declaration is not a requirement to lower,
 * so it is pinned. Nothing here writes a plist, a Podfile, a lockfile or the artifact
 * gate: a build or pod failure caused by a higher framework floor stays a real failure.
 *
 * `expo/config-plugins` is required inside the function, never at module scope, so
 * `tests/ios-blockers.test.mjs` can load this file and drive the helpers with no
 * installed `node_modules`.
 */

const { WIDGET_TARGET } = require('./with-app-intents')

/** The only value this plugin pins into the application target. */
const APP_DEPLOYMENT_TARGET = '16.4'
/** Xcode's product type for the app bundle itself (the extension is `-app-extension`). */
const APPLICATION_PRODUCT_TYPE = 'com.apple.product-type.application'
/** One spelling of the build setting, used for reads, comparisons and the single write. */
const DEPLOYMENT_KEY = 'IPHONEOS_DEPLOYMENT_TARGET'
/** A plain dotted version is the only comparable form; `$(...)` and friends are not. */
const PLAIN_VERSION = /^\d+(?:\.\d+)*$/

/** Raised when the project has no single application target/configuration set to pin. */
class IosDeploymentTargetUnavailable extends Error {
  constructor(message) {
    super(message)
    this.name = 'IosDeploymentTargetUnavailable'
  }
}

/** Raised when pinning would override a higher or unreadable existing requirement. */
class IosDeploymentTargetIncompatible extends Error {
  constructor(message) {
    super(message)
    this.name = 'IosDeploymentTargetIncompatible'
  }
}

/** The xcode project's raw `hash.project.objects`, or a named refusal. */
function projectObjects(project) {
  const objects = project?.hash?.project?.objects
  if (!objects || typeof objects !== 'object') {
    throw new IosDeploymentTargetUnavailable(
      'The generated Xcode project has no hash.project.objects, so the application target ' +
        `cannot be identified and ${DEPLOYMENT_KEY} was not pinned.`,
    )
  }
  return objects
}

/** `"LoomWidgets"` and `LoomWidgets` are the same name once the pbxproj quoting is off. */
function unquote(value) {
  return String(value ?? '').replaceAll('"', '')
}

/** Configuration ids of one `XCConfigurationList`, resolved to `{ uuid, name, entry }`. */
function configurationsOf(objects, listUuid, label) {
  const lists = objects.XCConfigurationList
  const list = listUuid ? lists?.[listUuid] : undefined
  if (!list || typeof list !== 'object' || !Array.isArray(list.buildConfigurations)) {
    throw new IosDeploymentTargetUnavailable(
      `The ${label} configuration list is missing or malformed, so ${DEPLOYMENT_KEY} was ` +
        'not pinned.',
    )
  }
  const entries = objects.XCBuildConfiguration
  const resolved = list.buildConfigurations.map((reference) => {
    const uuid = typeof reference === 'string' ? reference : reference?.value
    const entry = uuid ? entries?.[uuid] : undefined
    if (!entry || typeof entry !== 'object') {
      throw new IosDeploymentTargetUnavailable(
        `The ${label} configuration list names ${String(uuid)}, which is not a build ` +
          `configuration, so ${DEPLOYMENT_KEY} was not pinned.`,
      )
    }
    return { uuid, name: String(entry.name ?? ''), entry }
  })
  if (resolved.length === 0) {
    throw new IosDeploymentTargetUnavailable(
      `The ${label} configuration list has no build configurations, so ${DEPLOYMENT_KEY} ` +
        'was not pinned.',
    )
  }
  return resolved
}

/** The project-level configurations, used only to read what the app currently inherits. */
function projectConfigurations(objects) {
  const projects = objects.PBXProject
  const first = projects && typeof projects === 'object' ? Object.values(projects)[0] : undefined
  if (!first || typeof first !== 'object' || !first.buildConfigurationList) return []
  const lists = objects.XCConfigurationList
  const list = lists?.[first.buildConfigurationList]
  if (!list || !Array.isArray(list.buildConfigurations)) return []
  const entries = objects.XCBuildConfiguration ?? {}
  return list.buildConfigurations
    .map((reference) => {
      const uuid = typeof reference === 'string' ? reference : reference?.value
      const entry = uuid ? entries[uuid] : undefined
      return entry && typeof entry === 'object' ? { uuid, name: String(entry.name ?? ''), entry } : undefined
    })
    .filter(Boolean)
}

/** The single native application target, or a named refusal (never the widget). */
function applicationTarget(objects) {
  const targets = objects.PBXNativeTarget
  if (!targets || typeof targets !== 'object') {
    throw new IosDeploymentTargetUnavailable(
      'The generated Xcode project has no PBXNativeTarget section, so the application ' +
        `target cannot be identified and ${DEPLOYMENT_KEY} was not pinned.`,
    )
  }
  // `xcode` hands back a parsed project unquoted, but a target it added in memory can
  // still carry pbxproj quoting, so the product type is compared without quotes.
  const applications = Object.entries(targets).filter(
    ([, target]) =>
      target && typeof target === 'object' && unquote(target.productType) === APPLICATION_PRODUCT_TYPE,
  )
  if (applications.length !== 1) {
    const names = applications.map(([, target]) => unquote(target.name) || '(unnamed)')
    throw new IosDeploymentTargetUnavailable(
      `Expected exactly one ${APPLICATION_PRODUCT_TYPE} target to carry the ${DEPLOYMENT_KEY} ` +
        `pin, found ${applications.length}${names.length > 0 ? ` (${names.join(', ')})` : ''}. ` +
        'Refusing to guess which target is the app.',
    )
  }
  const [uuid, target] = applications[0]
  const name = unquote(target.name ?? target.productName)
  if (name === WIDGET_TARGET) {
    throw new IosDeploymentTargetUnavailable(
      `The only application target is named ${WIDGET_TARGET}, which is the widget extension ` +
        `(${DEPLOYMENT_KEY} 16.1 is owned by with-app-intents). Refusing to pin it.`,
    )
  }
  return { uuid, target, name }
}

/** `-1`/`0`/`1` for two plain dotted versions, with missing parts read as `0`. */
function compareVersions(left, right) {
  const a = String(left).split('.').map(Number)
  const b = String(right).split('.').map(Number)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0)
    if (delta !== 0) return delta < 0 ? -1 : 1
  }
  return 0
}

/** What the app target currently builds for: its own setting, else the project's. */
function effectiveDeploymentTarget(configuration, inherited) {
  const own = configuration.entry.buildSettings?.[DEPLOYMENT_KEY]
  if (own !== undefined) return { value: own, source: `its own ${configuration.name} setting` }
  const sibling = inherited.find((candidate) => candidate.name === configuration.name)
  const fromProject = sibling?.entry.buildSettings?.[DEPLOYMENT_KEY]
  if (fromProject !== undefined) {
    return { value: fromProject, source: `the project-level ${configuration.name} setting it inherits` }
  }
  return { value: undefined, source: 'no declared setting' }
}

/**
 * Reads and checks every application build configuration. Throws before the caller writes
 * anything, so a refused project is never left half-pinned.
 */
function preflight(objects, deploymentTarget = APP_DEPLOYMENT_TARGET) {
  const { uuid, target, name } = applicationTarget(objects)
  const appConfigurations = configurationsOf(objects, target.buildConfigurationList, `application target ${name}`)
  const inherited = projectConfigurations(objects)
  const planned = []
  for (const configuration of appConfigurations) {
    const effective = effectiveDeploymentTarget(configuration, inherited)
    if (effective.value === undefined) {
      // Nothing is declared to override, so pinning cannot lower a requirement.
      planned.push({ configuration, from: null, effectiveSource: effective.source })
      continue
    }
    // A parsed pbxproj can hand back a valid setting still carrying its quotes (`"16.0"`),
    // so the same dequoting the target names use applies before the value is compared.
    const text = unquote(effective.value).trim()
    if (!PLAIN_VERSION.test(text)) {
      throw new IosDeploymentTargetIncompatible(
        `${name} (${configuration.name}) has ${DEPLOYMENT_KEY} = ${JSON.stringify(
          effective.value,
        )} in ${effective.source} — an unresolved expression, so the current minimum cannot ` +
          `be compared with ${deploymentTarget}. Resolve it in the config chain instead of ` +
          'being pinned over here.',
      )
    }
    if (compareVersions(text, deploymentTarget) > 0) {
      throw new IosDeploymentTargetIncompatible(
        `${name} (${configuration.name}) declares ${DEPLOYMENT_KEY} = ${text} in ` +
          `${effective.source}, which is higher than ${deploymentTarget}. Pinning ` +
          `${deploymentTarget} would lower a real requirement, so the project is refused: the ` +
          'framework and the acceptance requirement have to be reconciled (accept the higher ' +
          'minimum, or remove the dependency that needs it) instead of being overridden here. ' +
          'The project was not modified.',
      )
    }
    planned.push({ configuration, from: text, effectiveSource: effective.source })
  }
  return { targetUuid: uuid, targetName: name, planned }
}

/**
 * Pins `IPHONEOS_DEPLOYMENT_TARGET` on the application target's build configurations.
 * Returns what was pinned where; throws (with no write) when the project cannot be pinned
 * or would be lowered.
 */
function pinApplicationDeploymentTarget(project, deploymentTarget = APP_DEPLOYMENT_TARGET) {
  const objects = projectObjects(project)
  const { targetUuid, targetName, planned } = preflight(objects, deploymentTarget)
  const pinned = []
  for (const { configuration, from, effectiveSource } of planned) {
    if (!configuration.entry.buildSettings || typeof configuration.entry.buildSettings !== 'object') {
      configuration.entry.buildSettings = {}
    }
    configuration.entry.buildSettings[DEPLOYMENT_KEY] = deploymentTarget
    pinned.push({ uuid: configuration.uuid, configuration: configuration.name, from, effectiveSource, to: deploymentTarget })
  }
  return { targetUuid, targetName, pinned }
}

/** Registers the pin as one `withXcodeProject` mod; the widget is never touched. */
function withIosDeploymentTarget(config) {
  const { withXcodeProject } = require('expo/config-plugins')

  return withXcodeProject(config, (mod) => {
    pinApplicationDeploymentTarget(mod.modResults)
    return mod
  })
}

module.exports = withIosDeploymentTarget
module.exports.APP_DEPLOYMENT_TARGET = APP_DEPLOYMENT_TARGET
module.exports.APPLICATION_PRODUCT_TYPE = APPLICATION_PRODUCT_TYPE
module.exports.DEPLOYMENT_KEY = DEPLOYMENT_KEY
module.exports.IosDeploymentTargetIncompatible = IosDeploymentTargetIncompatible
module.exports.IosDeploymentTargetUnavailable = IosDeploymentTargetUnavailable
module.exports.WIDGET_TARGET = WIDGET_TARGET
module.exports.compareVersions = compareVersions
module.exports.pinApplicationDeploymentTarget = pinApplicationDeploymentTarget
module.exports.preflight = preflight
