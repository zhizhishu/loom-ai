/** LOOM iOS blockers: I06 invalid-deep-link fallback, I09 deployment-target pin, and the
 * `apps/mobile` pnpm-workspace exclusion.
 *
 * Node only, install-free: `node --test apps/mobile/tests/ios-blockers.test.mjs`.
 * No simulator, no Xcode and no dependency is touched.
 *
 * The I06 cases drive the REAL `visit()` handler from `app/_layout.tsx`: its source is
 * lifted out of the component, its two TypeScript-only tokens (`(url: string)` and
 * `as const`) are removed, and it is evaluated with the REAL `parseLoomDeepLink` /
 * `isAuthCallbackLink` and a mock router/session/location. The navigation decisions are
 * therefore the shipped ones — nothing here restates them — while the component's
 * `expo-router`/`react-native` imports stay out of the process.
 *
 * The I09 cases drive the plugin's helpers against realistic `hash.project.objects`
 * fixtures (one application target plus the `LoomWidgets` extension) and, separately,
 * through its registered `withXcodeProject` mod with `expo/config-plugins` stubbed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { isAuthCallbackLink, parseLoomDeepLink } from '../src/loom/deep-link.mjs';
import {
  DEEP_LINK_INVALID_URL,
  DEEP_LINK_VALID_URL,
  THREAD_SECOND,
  checkMinimumOSVersion,
} from '../e2e/run-ios-screenshots.mjs';

const require = createRequire(import.meta.url);
const MOBILE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(MOBILE_ROOT, '..', '..');
const read = (relative) => fs.readFileSync(path.join(MOBILE_ROOT, relative), 'utf8');

const plugin = require('../plugins/with-ios-deployment-target.js');
const appIntents = require('../plugins/with-app-intents.js');

// -- pnpm workspace -----------------------------------------------------------

test('workspace: apps/mobile is excluded from the root pnpm workspace', () => {
  const workspace = fs.readFileSync(path.join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8');
  const lines = workspace.split('\n').map((line) => line.trim());

  const included = lines.indexOf('- apps/*');
  assert.notEqual(included, -1, 'pnpm-workspace.yaml must still include apps/*');
  // The exclusion must be quoted: a leading `!` is a YAML tag otherwise.
  const excluded = lines.indexOf("- '!apps/mobile'");
  assert.notEqual(excluded, -1, "pnpm-workspace.yaml must list `- '!apps/mobile'` (quoted)");
  assert.ok(excluded > included, 'the exclusion must follow the apps/* include, as documented');
  assert.equal(
    lines.some((line) => line === '- !apps/mobile'),
    false,
    'an unquoted !apps/mobile is a YAML tag, not a package pattern',
  );
});

// -- I06: the real visit() handler --------------------------------------------

/** `const visit = …` from `app/_layout.tsx`, bounded by the next top-level statement. */
function visitSource() {
  const source = read('app/_layout.tsx');
  const start = source.indexOf('const visit = ');
  assert.notEqual(start, -1, 'app/_layout.tsx must keep `const visit = (url) => {…}`');
  assert.equal(source.indexOf('const visit = ', start + 1), -1, 'exactly one visit() is expected');

  // The handler is followed by the native URL wiring; that statement is the boundary.
  const end = source.indexOf('const sub = Linking.addEventListener(', start);
  assert.notEqual(end, -1, 'app/_layout.tsx must keep `const sub = Linking.addEventListener(` after visit()');
  assert.equal(
    source.indexOf('const sub = Linking.addEventListener(', end + 1),
    -1,
    'exactly one wiring boundary is expected',
  );

  const extracted = source.slice(start, end).trimEnd();
  assert.ok(extracted.startsWith('const visit = (url: string) => {'), 'the extraction must start at the handler');
  assert.ok(extracted.endsWith('}'), 'the extraction must end at the handler closing brace');
  return extracted;
}

/** Evaluates the shipped visit() with the real helpers and injected collaborators. */
function visitFromLayout({ router, session, location, active = true }) {
  const stripped = visitSource()
    .replace('(url: string)', '(url)')
    .replaceAll(' as const', '');
  assert.doesNotMatch(stripped, /: string|as const/, 'the extracted handler must be plain JavaScript');

  const factory = new Function(
    'parseLoomDeepLink',
    'isAuthCallbackLink',
    'router',
    'session',
    'location',
    'active',
    `${stripped}\n  return visit`,
  );
  return factory(parseLoomDeepLink, isAuthCallbackLink, router, session, location, active);
}

/** The detail screen the acceptance run is already parked on when a link arrives. */
const PREVIOUS_THREAD = '/thread/previous-thread';

/** One visit() run: the replace calls, the recorded pathname and any OAuth hand-off. */
function runVisit(url, { from = PREVIOUS_THREAD, status = 'signed-in', active = true } = {}) {
  const calls = [];
  const handled = [];
  const location = { current: from };
  const session = status === 'signed-in'
    ? { status }
    : { status, handleAuthCallback: (raw) => handled.push(raw) };
  const visit = visitFromLayout({
    router: { replace: (...args) => calls.push(args) },
    session,
    location,
    active,
  });
  visit(url);
  return { calls, handled, location };
}

test('I06: a valid loom thread link still replaces the route with that thread', () => {
  assert.equal(parseLoomDeepLink(DEEP_LINK_VALID_URL).kind, 'thread');
  const { calls, location } = runVisit(DEEP_LINK_VALID_URL);

  assert.deepEqual(calls, [[{ pathname: '/thread/[id]', params: { id: THREAD_SECOND } }]]);
  assert.equal(location.current, `/thread/${THREAD_SECOND}`);
});

test('I06-invalid: an invalid thread path from the detail screen actually goes home', () => {
  assert.equal(parseLoomDeepLink(DEEP_LINK_INVALID_URL).kind, 'invalid');
  const { calls, location } = runVisit(DEEP_LINK_INVALID_URL);

  // The shipped handler calls router.replace('/'), not a no-op: the app leaves the detail.
  assert.deepEqual(calls, [['/']]);
  assert.equal(location.current, '/');
});

test('I06-invalid: invalid ids and malformed loom routes fall back the same way', () => {
  for (const url of [
    'loom://thread/',
    'loom://thread',
    'loom://thread/..',
    'loom://thread/%2e%2e',
    'loom://thread/a/b',
    'loom://thread/t1?x=1',
    'loom://thread/t1#frag',
    'loom://not-a-route',
  ]) {
    assert.equal(parseLoomDeepLink(url).kind, 'invalid', url);
    const { calls, location } = runVisit(url);
    assert.deepEqual(calls, [['/']], url);
    assert.equal(location.current, '/', url);
  }
});

test('I06-invalid: landing on home twice is a no-op, not a second navigation', () => {
  const { calls } = runVisit(DEEP_LINK_INVALID_URL, { from: '/' });
  assert.deepEqual(calls, []);
});

test('I06: auth and OAuth callbacks are consumed out of band and never routed', () => {
  const ticket = 'a'.repeat(64);
  for (const url of [`loom://auth-ticket#${ticket}`, `http://127.0.0.1:3110/#login-ticket=${ticket}`]) {
    assert.equal(isAuthCallbackLink(url), true, url);
    const signedOut = runVisit(url, { status: 'signed-out' });
    assert.deepEqual(signedOut.handled, [url], url);
    assert.deepEqual(signedOut.calls, [], url);

    // Signed in, the credentials are still not routed anywhere.
    const signedIn = runVisit(url, { status: 'signed-in' });
    assert.deepEqual(signedIn.handled, [], url);
    assert.deepEqual(signedIn.calls, [], url);
  }
});

test('I06: unrelated schemes are not routed at all', () => {
  for (const url of [
    'https://thread/t1',
    'https://evil.example/thread/t1',
    'http://127.0.0.1:3110/thread/t1',
    'mailto:someone@example.test',
    'exp://127.0.0.1:8081/--/thread/t1',
    'loomx://thread/t1',
    'loom:thread/t1',
  ]) {
    assert.equal(isAuthCallbackLink(url), false, url);
    const { calls, handled, location } = runVisit(url);
    assert.deepEqual(calls, [], url);
    assert.deepEqual(handled, [], url);
    assert.equal(location.current, PREVIOUS_THREAD, url);
  }
});

test('I06: a signed-out visit still lands on sign-in, and an inactive visit does nothing', () => {
  const signedOut = runVisit(DEEP_LINK_INVALID_URL, { status: 'signed-out' });
  assert.deepEqual(signedOut.calls, [['/sign-in']]);

  const inactive = runVisit(DEEP_LINK_INVALID_URL, { active: false });
  assert.deepEqual(inactive.calls, []);
  assert.equal(inactive.location.current, PREVIOUS_THREAD);
});

test('I06: the handler stays wired to native URL delivery', () => {
  const source = read('app/_layout.tsx');
  assert.match(source, /Linking\.addEventListener\('url', \(\{ url \}\) => \{ consumedInitial\.current = true; visit\(url\) \}\)/);
  assert.match(source, /Linking\.getInitialURL\(\)/);
});

// -- I09: the deployment-target pin -------------------------------------------

/** A realistic generated-project fixture: one app target, one widget extension. */
function projectFixture({ app = '15.1', projectLevel = '15.1', widget = '16.1' } = {}) {
  const appSettings = { PRODUCT_NAME: 'LOOM', INFOPLIST_FILE: 'LOOM/Info.plist' };
  if (app !== null) appSettings.IPHONEOS_DEPLOYMENT_TARGET = app;
  const projectSettings = {};
  if (projectLevel !== null) projectSettings.IPHONEOS_DEPLOYMENT_TARGET = projectLevel;
  const objects = {
    PBXProject: {
      PROJECT: { isa: 'PBXProject', buildConfigurationList: 'PROJECT_CONFIGS', mainGroup: 'MAIN', targets: [{ value: 'APP_TARGET' }] },
    },
    XCConfigurationList: {
      PROJECT_CONFIGS: {
        isa: 'XCConfigurationList',
        buildConfigurations: [{ value: 'PROJECT_DEBUG' }, { value: 'PROJECT_RELEASE' }],
      },
      APP_CONFIGS: {
        isa: 'XCConfigurationList',
        buildConfigurations: [{ value: 'APP_DEBUG' }, { value: 'APP_RELEASE' }],
      },
      WIDGET_CONFIGS: {
        isa: 'XCConfigurationList',
        buildConfigurations: [{ value: 'WIDGET_DEBUG' }, { value: 'WIDGET_RELEASE' }],
      },
    },
    XCBuildConfiguration: {
      PROJECT_DEBUG: { isa: 'XCBuildConfiguration', name: 'Debug', buildSettings: { ...projectSettings } },
      PROJECT_RELEASE: { isa: 'XCBuildConfiguration', name: 'Release', buildSettings: { ...projectSettings } },
      APP_DEBUG: { isa: 'XCBuildConfiguration', name: 'Debug', buildSettings: { ...appSettings } },
      APP_RELEASE: { isa: 'XCBuildConfiguration', name: 'Release', buildSettings: { ...appSettings } },
      WIDGET_DEBUG: {
        isa: 'XCBuildConfiguration',
        name: 'Debug',
        buildSettings: { PRODUCT_NAME: `"${plugin.WIDGET_TARGET}"`, IPHONEOS_DEPLOYMENT_TARGET: widget },
      },
      WIDGET_RELEASE: {
        isa: 'XCBuildConfiguration',
        name: 'Release',
        buildSettings: { PRODUCT_NAME: `"${plugin.WIDGET_TARGET}"`, IPHONEOS_DEPLOYMENT_TARGET: widget },
      },
    },
    PBXNativeTarget: {
      APP_TARGET: {
        isa: 'PBXNativeTarget',
        name: 'LOOM',
        productType: plugin.APPLICATION_PRODUCT_TYPE,
        buildConfigurationList: 'APP_CONFIGS',
      },
      WIDGET_TARGET: {
        isa: 'PBXNativeTarget',
        name: `"${plugin.WIDGET_TARGET}"`,
        productType: 'com.apple.product-type.app-extension',
        buildConfigurationList: 'WIDGET_CONFIGS',
      },
    },
  };
  return { hash: { project: { objects } }, objects };
}

test('I09: the pin writes 16.4 on the application target only, widget keeps 16.1', () => {
  assert.equal(plugin.APP_DEPLOYMENT_TARGET, '16.4');
  assert.equal(plugin.WIDGET_TARGET, appIntents.WIDGET_TARGET, 'the widget name must not be restated here');
  assert.equal(appIntents.loomWidgetBuildSettings(undefined).IPHONEOS_DEPLOYMENT_TARGET, '16.1');

  const project = projectFixture();
  const result = plugin.pinApplicationDeploymentTarget(project);
  const configurations = project.objects.XCBuildConfiguration;

  assert.equal(result.targetName, 'LOOM');
  assert.deepEqual(result.pinned.map((entry) => entry.configuration).sort(), ['Debug', 'Release']);
  assert.deepEqual(result.pinned.map((entry) => entry.from), ['15.1', '15.1']);
  assert.deepEqual(result.pinned.map((entry) => entry.to), ['16.4', '16.4']);
  for (const name of ['APP_DEBUG', 'APP_RELEASE']) {
    assert.equal(configurations[name].buildSettings.IPHONEOS_DEPLOYMENT_TARGET, '16.4', name);
  }
  // Untouched: the extension, the project defaults and every other setting.
  for (const name of ['WIDGET_DEBUG', 'WIDGET_RELEASE']) {
    assert.equal(configurations[name].buildSettings.IPHONEOS_DEPLOYMENT_TARGET, '16.1', name);
  }
  assert.deepEqual(result.pinned.map((entry) => entry.uuid).sort(), ['APP_DEBUG', 'APP_RELEASE']);
  assert.deepEqual(result.pinned.map((entry) => entry.configuration).sort(), ['Debug', 'Release']);
  assert.equal(configurations.PROJECT_DEBUG.buildSettings.IPHONEOS_DEPLOYMENT_TARGET, '15.1');
  assert.equal(configurations.PROJECT_RELEASE.buildSettings.IPHONEOS_DEPLOYMENT_TARGET, '15.1');
  assert.equal(configurations.APP_DEBUG.buildSettings.PRODUCT_NAME, 'LOOM');
  assert.equal(configurations.WIDGET_DEBUG.buildSettings.PRODUCT_NAME, `"${plugin.WIDGET_TARGET}"`);
});

test('I09: a quoted productType (a target added in memory) is still the application', () => {
  const project = projectFixture();
  project.objects.PBXNativeTarget.APP_TARGET.productType = `"${plugin.APPLICATION_PRODUCT_TYPE}"`;
  const result = plugin.pinApplicationDeploymentTarget(project);

  assert.equal(result.targetName, 'LOOM');
  assert.equal(project.objects.XCBuildConfiguration.APP_DEBUG.buildSettings.IPHONEOS_DEPLOYMENT_TARGET, '16.4');
});

test('I09: a quoted setting is read as its version, and a quoted higher one is still refused', () => {
  const quoted = projectFixture({ app: '"16.0"', projectLevel: '"16.0"' });
  const result = plugin.pinApplicationDeploymentTarget(quoted);

  assert.deepEqual(result.pinned.map((entry) => entry.from), ['16.0', '16.0']);
  assert.equal(result.pinned[0].effectiveSource, 'its own Debug setting');
  assert.equal(quoted.objects.XCBuildConfiguration.APP_DEBUG.buildSettings.IPHONEOS_DEPLOYMENT_TARGET, '16.4');

  const high = projectFixture({ app: '"17.0"', projectLevel: '"15.1"' });
  const before = JSON.stringify(high.objects);
  assert.throws(
    () => plugin.pinApplicationDeploymentTarget(high),
    (error) => {
      assert.equal(error.name, 'IosDeploymentTargetIncompatible');
      assert.match(error.message, /= 17\.0 in its own Debug setting/);
      assert.match(error.message, /higher than 16\.4/);
      assert.match(error.message, /The project was not modified/);
      return true;
    },
  );
  // A quoted allowed/incompatible pair is still decided before any write.
  assert.equal(JSON.stringify(high.objects), before);

  // Dequoting must not turn an expression into a version.
  const expression = projectFixture({ app: '"$(RECOMMENDED_IPHONEOS_DEPLOYMENT_TARGET)"', projectLevel: '15.1' });
  assert.throws(() => plugin.pinApplicationDeploymentTarget(expression), /unresolved expression/);
});

test('I09: a missing own setting is pinned, an inherited lower one is not lowering', () => {
  const undeclared = plugin.pinApplicationDeploymentTarget(projectFixture({ app: null, projectLevel: null }));
  assert.deepEqual(undeclared.pinned.map((entry) => entry.from), [null, null]);
  assert.equal(undeclared.pinned[0].effectiveSource, 'no declared setting');

  const inherited = plugin.pinApplicationDeploymentTarget(projectFixture({ app: null, projectLevel: '15.1' }));
  assert.deepEqual(inherited.pinned.map((entry) => entry.from), ['15.1', '15.1']);
  assert.match(inherited.pinned[0].effectiveSource, /project-level Debug setting it inherits/);

  const inheritedWidgetFloor = plugin.pinApplicationDeploymentTarget(projectFixture({ app: null, projectLevel: '16.1' }));
  assert.deepEqual(inheritedWidgetFloor.pinned.map((entry) => entry.from), ['16.1', '16.1']);
});

test('I09: repeating the pin is idempotent for a project already at 16.4', () => {
  const project = projectFixture({ app: '16.4', projectLevel: '16.4' });
  plugin.pinApplicationDeploymentTarget(project);
  const once = JSON.stringify(project.objects);
  const second = plugin.pinApplicationDeploymentTarget(project);

  assert.equal(JSON.stringify(project.objects), once);
  assert.deepEqual(second.pinned.map((entry) => entry.from), ['16.4', '16.4']);
  assert.deepEqual(second.pinned.map((entry) => entry.to), ['16.4', '16.4']);
});

test('I09: a declared floor above 16.4 is a blocker and the project is not mutated', () => {
  for (const options of [
    { app: '17.0', projectLevel: '17.0' },
    { app: '16.5', projectLevel: '15.1' },
    { app: null, projectLevel: '17.0' }, // inherited from the project level
    { app: '26.0', projectLevel: '26.0' },
  ]) {
    const project = projectFixture(options);
    const before = JSON.stringify(project.objects);
    assert.throws(
      () => plugin.pinApplicationDeploymentTarget(project),
      (error) => {
        assert.equal(error.name, 'IosDeploymentTargetIncompatible', JSON.stringify(options));
        assert.match(error.message, /higher than 16\.4/);
        assert.match(error.message, /LOOM/);
        assert.match(error.message, /not modified/);
        return true;
      },
      JSON.stringify(options),
    );
    // Atomic: nothing was written before the refusal.
    assert.equal(JSON.stringify(project.objects), before, JSON.stringify(options));
  }
});

test('I09: an unresolved deployment expression is a blocker, not a silent override', () => {
  for (const unresolved of ['$(RECOMMENDED_IPHONEOS_DEPLOYMENT_TARGET)', '${TARGET}', '']) {
    const project = projectFixture({ app: unresolved, projectLevel: '15.1' });
    const before = JSON.stringify(project.objects);
    assert.throws(
      () => plugin.pinApplicationDeploymentTarget(project),
      (error) => {
        assert.equal(error.name, 'IosDeploymentTargetIncompatible');
        assert.match(error.message, /unresolved expression/);
        assert.match(error.message, /cannot be compared with 16\.4/);
        return true;
      },
      JSON.stringify(unresolved),
    );
    assert.equal(JSON.stringify(project.objects), before, JSON.stringify(unresolved));
  }
});

test('I09: a project without exactly one application target is refused, not guessed', () => {
  const noTargets = projectFixture();
  noTargets.objects.PBXNativeTarget = {};
  assert.throws(() => plugin.pinApplicationDeploymentTarget(noTargets), /found 0/);

  const twoApps = projectFixture();
  twoApps.objects.PBXNativeTarget.OTHER = {
    isa: 'PBXNativeTarget',
    name: 'LOOMShare',
    productType: plugin.APPLICATION_PRODUCT_TYPE,
    buildConfigurationList: 'APP_CONFIGS',
  };
  assert.throws(() => plugin.pinApplicationDeploymentTarget(twoApps), /found 2 \(LOOM, LOOMShare\)/);

  const noConfigurations = projectFixture();
  delete noConfigurations.objects.XCConfigurationList.APP_CONFIGS;
  assert.throws(() => plugin.pinApplicationDeploymentTarget(noConfigurations), /configuration list is missing or malformed/);

  const noObjects = { hash: { project: {} } };
  assert.throws(() => plugin.pinApplicationDeploymentTarget(noObjects), /no hash\.project\.objects/);

  const widgetOnly = projectFixture();
  widgetOnly.objects.PBXNativeTarget = {
    WIDGET_TARGET: {
      isa: 'PBXNativeTarget',
      name: `"${plugin.WIDGET_TARGET}"`,
      productType: plugin.APPLICATION_PRODUCT_TYPE,
      buildConfigurationList: 'WIDGET_CONFIGS',
    },
  };
  assert.throws(() => plugin.pinApplicationDeploymentTarget(widgetOnly), /is the widget extension/);
});

test('I09: the registered mod pins through withXcodeProject with expo stubbed out', () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  let registered = null;
  Module._load = function load(request, parent, isMain) {
    if (request !== 'expo/config-plugins') return originalLoad.call(this, request, parent, isMain);
    return {
      withXcodeProject: (config, action) => {
        registered = action;
        return { ...config, action };
      },
    };
  };
  try {
    const configured = plugin({ name: 'LOOM', slug: 'loom' });
    assert.equal(typeof configured.action, 'function');
    assert.equal(registered, configured.action);

    const project = projectFixture();
    const mod = configured.action({
      modResults: project,
      modRequest: { projectRoot: MOBILE_ROOT, platformProjectRoot: path.join(MOBILE_ROOT, 'ios') },
    });
    assert.equal(mod.modResults, project);
    assert.equal(project.objects.XCBuildConfiguration.APP_DEBUG.buildSettings.IPHONEOS_DEPLOYMENT_TARGET, '16.4');
    assert.equal(project.objects.XCBuildConfiguration.WIDGET_DEBUG.buildSettings.IPHONEOS_DEPLOYMENT_TARGET, '16.1');
  } finally {
    Module._load = originalLoad;
  }
});

test('I09: the plugin is registered in app.json and the intents plugin still runs', () => {
  const config = JSON.parse(read('app.json'));
  assert.ok(
    config.expo.plugins.includes('./plugins/with-ios-deployment-target'),
    'app.json must register ./plugins/with-ios-deployment-target',
  );
  // app.config.ts (not writable) appends the intents plugin, so both mods are in the chain.
  assert.match(read('app.config.ts'), /'\.\/plugins\/with-app-intents'/);
});

test('I09: the pinned value is the one the real artifact gate accepts', () => {
  assert.deepEqual(checkMinimumOSVersion(plugin.APP_DEPLOYMENT_TARGET), { ok: true });
  assert.deepEqual(checkMinimumOSVersion('16.1'), { ok: true });
  for (const rejected of ['16.0', '16.5', '17.0', '26.0', '']) {
    assert.equal(checkMinimumOSVersion(rejected).ok, false, rejected);
  }
});
