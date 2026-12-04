/** Wave3 D2 orchestrator unit tests.
 *
 * Node only, install-free:
 * `node --test apps/mobile/e2e/ios-screenshots.test.mjs`
 *
 * No simulator, no Maestro and no network is touched. These tests cover the
 * pure parts of run-ios-screenshots.mjs: the simulator choice, the boot budget
 * and its logged retry path, the safe (never destructive) output handling, the
 * exact flow variable and screenshot-name contracts, and the I09/chapters
 * validation helpers. When
 * the flows worker's YAML files are present, they are parsed with the yaml
 * package resolved from ancestor node_modules and checked against the
 * runner's variable contract.
 *
 * Temporary files stay inside `apps/mobile/e2e/.tmp-e2e-test-*` (removed in
 * `after()`) — never outside the loom tree.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import {
  BOOT_TIMEOUT_ENV,
  DEEP_LINK_INVALID_URL,
  DEEP_LINK_VALID_URL,
  REQUIRED_SCREENSHOTS,
  THREAD_SECOND,
  appIdentityFromExpoConfig,
  bootTimeoutMs,
  buildIndexText,
  chapterLine,
  chaptersText,
  checkMinimumOSVersion,
  chooseSimulator,
  countCodeSignaturePaths,
  flowVariables,
  isAlreadyBooted,
  isRunningAsMain,
  isSafeScreenshotTarget,
  maestroArgs,
  nextFreshOutputDir,
  parseArgs,
  pickRuntime,
  runtimeVersionFromIdentifier,
  spawnLogged,
  validateOutputDirClaim,
} from './run-ios-screenshots.mjs';

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.join(E2E_DIR, '.tmp-e2e-test');

/** The six contract flows in run order (03-oauth last: it needs the list). */
const CONTRACT_FLOWS = ['01-password.yaml', '02-thread.yaml', '02b-resume.yaml', '03-oauth.yaml', '04-deep-link-valid.yaml', '05-deep-link-invalid.yaml'];
const FLOWS_DIR = path.join(E2E_DIR, 'flows');

/** `takeScreenshot:` targets of a flow file, quotes stripped. */
async function takeScreenshotTargets(file) {
  const raw = await readFile(path.join(FLOWS_DIR, file), 'utf8');
  return [...raw.matchAll(/takeScreenshot:\s*(.+?)\s*$/gm)].map((match) => match[1].replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1'));
}

after(async () => {
  await rm(TMP_ROOT, { recursive: true, force: true });
});

// -- parsing -----------------------------------------------------------------

test('parseArgs accepts exactly the three documented inputs', () => {
  assert.deepEqual(parseArgs(['--app', 'LOOM.app', '--ipa', 'LOOM-unsigned.ipa', '--out', 'out']), { app: 'LOOM.app', ipa: 'LOOM-unsigned.ipa', out: 'out' });
  assert.deepEqual(parseArgs(['--out=x', '--app=a', '--ipa=b']), { app: 'a', ipa: 'b', out: 'x' });
});

test('parseArgs rejects missing, empty, flag-like and unknown arguments', () => {
  assert.throws(() => parseArgs(['--app', 'a']), /--ipa is required/);
  assert.throws(() => parseArgs(['--app', 'a', '--ipa', 'b']), /--out is required/);
  assert.throws(() => parseArgs(['--app', '', '--ipa', 'b', '--out', 'c']), /must not be empty/);
  assert.throws(() => parseArgs(['--app', 'a', '--ipa', 'b', '--out']), /needs a value/);
  assert.throws(() => parseArgs(['--app', '--ipa', 'b', '--out', 'c']), /needs a value/);
  assert.throws(() => parseArgs(['--app', 'a', '--ipa', 'b', '--out', 'c', '--destroy', 'x']), /Unknown argument --destroy/);
  assert.throws(() => parseArgs(['positional']), /Unknown argument/);
});

// -- simulator choice --------------------------------------------------------

test('pickRuntime prefers iOS 17 over newer runtimes and rejects all-17-less sets', () => {
  const mk = (version) => ({ identifier: `com.apple.CoreSimulator.SimRuntime.iOS-${version.replaceAll('.', '-')}`, version });
  assert.equal(pickRuntime([mk('16.1'), mk('16.4'), mk('17.5'), mk('18.2')]).version, '17.5');
  assert.equal(pickRuntime([mk('17.2'), mk('17.5')]).version, '17.5');
  // No 17.x anywhere: fall back to the newest eligible runtime.
  assert.equal(pickRuntime([mk('16.1'), mk('16.4'), mk('26.2')]).version, '26.2');
  // 16.1 alone is not eligible (>= 16.4 required).
  assert.throws(() => pickRuntime([mk('15.5'), mk('16.1')]), /No iOS simulator runtime >= 16\.4/);
  assert.throws(() => pickRuntime([]), /available: none/);
  // Unavailable runtimes are excluded even when they would win.
  assert.throws(() => pickRuntime([
    { identifier: 'a', version: '17.5', isAvailable: false },
    { identifier: 'b', version: '18.0', isAvailable: false },
    mk('16.1'),
  ]), /No iOS simulator runtime >= 16\.4/);
});

test('runtimeVersionFromIdentifier reads simctl runtime keys', () => {
  assert.equal(runtimeVersionFromIdentifier('com.apple.CoreSimulator.SimRuntime.iOS-17-5'), '17.5');
  assert.equal(runtimeVersionFromIdentifier('com.apple.CoreSimulator.SimRuntime.iOS-26-2'), '26.2');
  assert.equal(runtimeVersionFromIdentifier('watchOS-10-0'), null);
});

function deviceList() {
  return {
    runtimes: [
      { identifier: 'rt-16-4', version: '16.4' },
      { identifier: 'rt-17-5', version: '17.5' },
      { identifier: 'rt-18-2', version: '18.2' },
    ],
    devices: [
      { udid: 'u-ipad-18', name: 'iPad Pro', state: 'Shutdown', runtime: 'rt-18-2' },
      { udid: 'u-old-16', name: 'iPhone SE', state: 'Shutdown', runtime: 'rt-16-4' },
      { udid: 'u-17-a', name: 'iPhone 14', state: 'Shutdown', runtime: 'rt-17-5' },
      { udid: 'u-17-b', name: 'iPhone 15', state: 'Booted', runtime: 'rt-17-5' },
      { udid: 'u-18', name: 'iPhone 16', state: 'Shutdown', runtime: 'rt-18-2' },
    ],
  };
}

test('chooseSimulator prefers the iOS 17 runtime and is deterministic', () => {
  const { runtimes, devices } = deviceList();
  const chosen = chooseSimulator({ runtimes, devices });
  // Two iOS 17 iPhones exist; the booted one is cheaper, so it wins first.
  assert.equal(chosen.udid, 'u-17-b');
  assert.equal(chosen.version, '17.5');
  // Shutdown iOS 17 devices still win over a newer 18.2 iPhone.
  const no17 = chooseSimulator({
    runtimes: runtimes.filter((r) => r.version !== '17.5'),
    devices: devices.filter((d) => d.runtime !== 'rt-17-5'),
  });
  assert.equal(no17.udid, 'u-18');
  // iPhone-named devices are preferred over an iPad on the same runtime.
  const ipadFirst = chooseSimulator({
    runtimes: runtimes.filter((r) => r.version === '17.5'),
    devices: [
      { udid: 'u-ipad', name: 'iPad mini', state: 'Booted', runtime: 'rt-17-5' },
      { udid: 'u-phone', name: 'iPhone 13', state: 'Shutdown', runtime: 'rt-17-5' },
    ],
  });
  assert.equal(ipadFirst.udid, 'u-phone');
});

test('chooseSimulator honours an exact requested UDID and refuses unknown ones', () => {
  const { runtimes, devices } = deviceList();
  assert.equal(chooseSimulator({ runtimes, devices, requestedUdid: 'u-18' }).udid, 'u-18');
  assert.throws(() => chooseSimulator({ runtimes, devices, requestedUdid: 'nope' }), /does not match any simulator/);
  // A device on an unknown runtime is still allowed when requested explicitly.
  const forced = chooseSimulator({
    runtimes,
    devices: [{ udid: 'u-16', name: 'iPhone SE', state: 'Shutdown', runtime: 'rt-old' }],
    requestedUdid: 'u-16',
  });
  assert.equal(forced.udid, 'u-16');
  assert.throws(() => chooseSimulator({ runtimes, devices: [] }), /No available simulator device/);
});

// -- simulator boot ----------------------------------------------------------

test('bootTimeoutMs defaults to 8 minutes and takes SIM_BOOT_TIMEOUT_MS', () => {
  assert.equal(BOOT_TIMEOUT_ENV, 'SIM_BOOT_TIMEOUT_MS');
  // A cold, never-booted iOS 26 runtime needs 4–6 minutes; the old 240 s
  // budget killed a healthy boot.
  assert.equal(bootTimeoutMs({}), 480_000);
  assert.equal(bootTimeoutMs({ [BOOT_TIMEOUT_ENV]: '' }), 480_000);
  assert.equal(bootTimeoutMs({ [BOOT_TIMEOUT_ENV]: '900000' }), 900_000);
  assert.equal(bootTimeoutMs({ [BOOT_TIMEOUT_ENV]: ' 600000 ' }), 600_000);
  // A typo must fail loudly instead of quietly shrinking the budget again.
  for (const bad of ['0', '-1', '12.5', 'ten', 'NaN']) {
    assert.throws(() => bootTimeoutMs({ [BOOT_TIMEOUT_ENV]: bad }), /SIM_BOOT_TIMEOUT_MS must be a positive whole number/, bad);
  }
});

test('isAlreadyBooted forgives only the "device is booted" answer of simctl boot', () => {
  // The exact wording `xcrun simctl boot` uses on an already-booted device.
  assert.equal(isAlreadyBooted('An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=2):\nUnable to boot device in current state: Booted'), true);
  assert.equal(isAlreadyBooted('device already booted'), true);
  assert.equal(isAlreadyBooted(''), false);
  assert.equal(isAlreadyBooted(undefined), false);
  assert.equal(isAlreadyBooted('Unable to boot device because it cannot be located on disk'), false);
});

// -- output safety (never destructive) ---------------------------------------

test('validateOutputDirClaim rejects roots, home, repo roots and their ancestors', () => {
  const guard = { home: '/Users/echo', repoRoots: ['/work/loom'] };
  // The filesystem-root check is platform-specific: only the current parser's
  // root form can ever match.
  assert.throws(() => validateOutputDirClaim(path.parse(process.cwd()).root, guard), /filesystem root/);
  if (process.platform === 'win32') {
    assert.throws(() => validateOutputDirClaim('C:\\', guard), /filesystem root/);
  }
  assert.throws(() => validateOutputDirClaim('/Users/echo', guard), /home directory/);
  assert.throws(() => validateOutputDirClaim('/work/loom', guard), /ancestors/);
  assert.throws(() => validateOutputDirClaim('/work', guard), /ancestors/);
  // A directory inside the repo is fine (that is the default layout), and so
  // is a sibling elsewhere.
  assert.equal(validateOutputDirClaim('/work/loom/test-report/ios', guard), '/work/loom/test-report/ios');
  assert.equal(validateOutputDirClaim('/tmp-elsewhere/loom-out', guard), '/tmp-elsewhere/loom-out');
});

test('nextFreshOutputDir never deletes: an existing non-empty dir is left untouched', async () => {
  const base = path.join(TMP_ROOT, 'fresh');
  await mkdir(path.join(base, 'receipts'), { recursive: true });
  const sentinel = path.join(base, 'receipts', 'keep-me.txt');
  await writeFile(sentinel, 'previous run evidence\n');

  assert.equal(nextFreshOutputDir(base, { exists: false }), base);
  assert.equal(nextFreshOutputDir(base, { exists: true, isEmpty: true }), base);

  const isEmpty = (await readdir(base)).length === 0;
  assert.equal(isEmpty, false);
  const moved = nextFreshOutputDir(base, { exists: true, isEmpty, timestamp: '2026-12-03T10-00-00' });
  assert.match(moved, /-run-2026-12-03T10-00-00$/);
  // The previous run's files must survive untouched.
  assert.equal(await stat(sentinel).then((s) => s.size > 0, () => false), true);
});

// -- flow variable contract ---------------------------------------------------

test('flowVariables produces exactly the six contract variables', () => {
  const vars = flowVariables({
    appId: 'com.loom.mobile',
    fixtureIdentifier: 'ios@example.test',
    fixturePassword: 'ios-screenshot-password',
    oauthTicket: 'a'.repeat(64),
    outDir: '/out',
  });
  assert.deepEqual(Object.keys(vars).sort(), ['APP_ID', 'FIXTURE_IDENTIFIER', 'FIXTURE_PASSWORD', 'HOST_URL', 'OAUTH_CALLBACK_URL', 'OUT_DIR']);
  assert.equal(vars.APP_ID, 'com.loom.mobile');
  assert.equal(vars.HOST_URL, 'http://127.0.0.1:3110');
  assert.equal(vars.FIXTURE_IDENTIFIER, 'ios@example.test');
  assert.equal(vars.FIXTURE_PASSWORD, 'ios-screenshot-password');
  assert.equal(vars.OUT_DIR, '/out');
  assert.equal(vars.OAUTH_CALLBACK_URL, `http://127.0.0.1:3110/#login-ticket=${'a'.repeat(64)}`);
});

test('flowVariables refuses a malformed app id or ticket', () => {
  const base = { appId: 'com.loom.mobile', fixtureIdentifier: 'x', fixturePassword: 'y', oauthTicket: 'a'.repeat(64), outDir: '/out' };
  assert.throws(() => flowVariables({ ...base, appId: 'bad id' }), /Suspicious app id/);
  assert.throws(() => flowVariables({ ...base, oauthTicket: 'short' }), /64 hex/);
});

test('the runner-driven deep links target the second fixture thread and a malformed id', () => {
  assert.equal(DEEP_LINK_VALID_URL, `loom://thread/${THREAD_SECOND}`);
  assert.equal(THREAD_SECOND, 'ios-acceptance-02');
  assert.equal(DEEP_LINK_INVALID_URL, 'loom://thread/not/valid');
});

// -- I03/I09 checks -----------------------------------------------------------

test('checkMinimumOSVersion accepts exactly 16.4 or 16.1', () => {
  assert.deepEqual(checkMinimumOSVersion('16.4'), { ok: true });
  assert.deepEqual(checkMinimumOSVersion('16.1'), { ok: true });
  for (const bad of ['17.0', '16.0', '16.5', '16', '26.2', '', null, undefined, '16.4.0']) {
    const result = checkMinimumOSVersion(bad);
    assert.equal(result.ok, false, String(bad));
    assert.match(result.reason, /MinimumOSVersion|malformed/);
  }
});

test('countCodeSignaturePaths counts file and directory entries, empty dirs too', () => {
  assert.equal(countCodeSignaturePaths([]), 0);
  assert.equal(countCodeSignaturePaths(['Info.plist', 'PlugIns/LoomWidgets.appex/Info.plist']), 0);
  assert.equal(countCodeSignaturePaths(['_CodeSignature/CodeResources']), 1);
  // An EMPTY _CodeSignature directory is still a signature entry.
  assert.equal(countCodeSignaturePaths(['_CodeSignature']), 1);
  assert.equal(countCodeSignaturePaths(['PlugIns/LoomWidgets.appex/_CodeSignature']), 1);
  assert.equal(countCodeSignaturePaths(['PlugIns/LoomWidgets.appex/_CodeSignature/CodeResources']), 1);
  // A similarly named file is not a signature directory.
  assert.equal(countCodeSignaturePaths(['_CodeSignature.txt']), 0);
  assert.equal(countCodeSignaturePaths(['A/_CodeSignature/B', 'C/_CodeSignature/D']), 2);
});

// -- recording bookkeeping ------------------------------------------------------

test('chapter lines carry millisecond offsets and sort monotonically', () => {
  assert.equal(chapterLine(0, 'start'), '00:00:00.000 start');
  assert.equal(chapterLine(3661500, 'x'), '01:01:01.500 x');
  assert.equal(chapterLine(-5, 'clamp'), '00:00:00.000 clamp');
  const text = chaptersText([
    { offsetMs: 120_000, title: 'I05（模拟 Host）' },
    { offsetMs: 0, title: 'I01（模拟 Host）' },
    { offsetMs: 240_000, title: 'I07（模拟 Host）' },
  ]);
  const lines = text.trimEnd().split('\n');
  assert.deepEqual(lines.map((l) => l.split(' ')[0]), ['00:00:00.000', '00:02:00.000', '00:04:00.000']);
  assert.match(text, /模拟 Host/);
  assert.match(text, /I07/);
});

test('isSafeScreenshotTarget accepts only literal relative names Maestro 2.13.0 keeps inside --test-output-dir', () => {
  for (const good of ['I01-sign-in', 'I02-password-masked', 'I03-oauth-list', 'I06-valid']) {
    assert.equal(isSafeScreenshotTarget(good), true, good);
  }
  for (const bad of [
    '${OUT_DIR}/screenshots/I01-sign-in', // the rejected macOS-26 run
    '/tmp/out/screenshots/I01-sign-in',
    'screenshots/I01-sign-in',
    '../I01-sign-in',
    'I01-sign-in.png',
    '',
    null,
    undefined,
  ]) {
    assert.equal(isSafeScreenshotTarget(bad), false, String(bad));
  }
});

test('maestroArgs keeps the rakazo invocation shape with -e pairs before the flow', () => {
  const args = maestroArgs({
    udid: 'UDID',
    flowPath: '/flows/01-password.yaml',
    debugDir: '/work/debug',
    testOutputDir: '/work/out',
    env: { APP_ID: 'com.loom.mobile', HOST_URL: 'http://127.0.0.1:3110' },
  });
  assert.deepEqual(args, [
    '--udid', 'UDID',
    'test',
    '--no-ansi',
    '--flatten-debug-output',
    '--debug-output', '/work/debug',
    '--test-output-dir', '/work/out',
    '-e', 'APP_ID=com.loom.mobile',
    '-e', 'HOST_URL=http://127.0.0.1:3110',
    '/flows/01-password.yaml',
  ]);
});

test('spawnLogged runs a real child, appends its stdout to the log, and rejects on nonzero exit', async () => {
  const logDir = path.join(TMP_ROOT, 'spawn-log');
  await mkdir(logDir, { recursive: true });

  const good = spawnLogged(process.execPath, ['-e', "console.log('captured-line')"], { logPath: path.join(logDir, 'good.log') });
  const result = await good.done;
  assert.equal(result.code, 0);
  // log.end() flushes asynchronously — give it a beat before reading.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.match(await readFile(path.join(logDir, 'good.log'), 'utf8'), /captured-line/);

  const bad = spawnLogged(process.execPath, ['-e', 'process.exit(3)'], { logPath: path.join(logDir, 'bad.log') });
  await assert.rejects(bad.done, (error) => {
    assert.match(error.message, /exited with 3/);
    assert.match(error.message, /bad\.log/);
    return true;
  });
});

test('spawnLogged keeps stderr and stops an overrunning child with its output attached', async () => {
  const logDir = path.join(TMP_ROOT, 'spawn-timeout');
  await mkdir(logDir, { recursive: true });

  // A failing simctl prints on stderr; that text must reach the log, not vanish.
  const noisy = spawnLogged(process.execPath, ['-e', "console.error('stderr-line'); console.log('stdout-line')"], { logPath: path.join(logDir, 'noisy.log') });
  await noisy.done;
  // The boot failure path waits on this before reading the log back, so the whole
  // attempt lands in the error: `finished(stream)` must resolve after `done`.
  await finished(noisy.log);
  const noisyLog = await readFile(path.join(logDir, 'noisy.log'), 'utf8');
  assert.match(noisyLog, /stdout-line/);
  assert.match(noisyLog, /stderr-line/);

  // The regression this guards: a stuck `simctl bootstatus` used to be killed
  // by execFile and reported as a bare "Command failed" with no boot log.
  const started = Date.now();
  const hung = spawnLogged(process.execPath, ['-e', "process.stdout.write('still booting\\n'); setInterval(() => {}, 1_000)"], {
    logPath: path.join(logDir, 'hung.log'),
    timeoutMs: 300,
  });
  await assert.rejects(hung.done, (error) => {
    assert.match(error.message, /timed out after 300ms/);
    assert.match(error.message, /hung\.log/);
    assert.match(error.message, /still booting/);
    return true;
  });
  assert.ok(Date.now() - started < 20_000, 'a timeout must not wait for the child to finish');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.match(await readFile(path.join(logDir, 'hung.log'), 'utf8'), /exceeded 300ms/);
});

// -- identity + index ----------------------------------------------------------

test('app identity comes from apps/mobile/app.json (com.loom.mobile / LOOM)', async () => {
  const config = JSON.parse(await readFile(path.join(E2E_DIR, '..', 'app.json'), 'utf8'));
  const identity = appIdentityFromExpoConfig(config);
  assert.deepEqual(identity, { appId: 'com.loom.mobile', appName: 'LOOM' });
  assert.throws(() => appIdentityFromExpoConfig({ expo: {} }), /bundleIdentifier/);
  assert.throws(() => appIdentityFromExpoConfig({ expo: { name: 'bad name', ios: { bundleIdentifier: 'x' } } }), /Xcode-safe/);
});

test('REQUIRED_SCREENSHOTS is the exact nine-shot I01–I09 acceptance set', () => {
  assert.deepEqual(REQUIRED_SCREENSHOTS, [
    'I01-sign-in.png',
    'I02-password-masked.png',
    'I02-list.png',
    'I04-list-last.png',
    'I05-thread-reply.png',
    'I07-resume.png',
    'I06-valid.png',
    'I06-invalid.png',
    'I03-oauth-list.png',
  ]);
});

test('the index labels every I-item as 模拟 Host and marks missing shots', () => {
  const text = buildIndexText({
    appId: 'com.loom.mobile',
    sim: { name: 'iPhone 15', version: '17.5', udid: 'UDID' },
    present: new Set(REQUIRED_SCREENSHOTS.slice(0, 8)), // I03-oauth-list.png missing
    videoNote: 'ffmpeg remux (-c copy)',
    problems: ['screenshots/I03-oauth-list.png missing or empty'],
  });
  for (const item of ['I01', 'I02', 'I03', 'I04', 'I05', 'I06', 'I07', 'I08', 'I09']) {
    assert.ok(text.includes(`| ${item} |`), item);
  }
  assert.ok((text.match(/模拟 Host/g) ?? []).length >= 9);
  assert.match(text, new RegExp(THREAD_SECOND));
  assert.match(text, /Mock Host - Notes/);
  assert.match(text, /receipts\/I08-widget-check\.txt/);
  assert.match(text, /receipts\/I09-ipa-check\.txt/);
  assert.match(text, /I03-oauth-list\.png \(missing\)/);
  assert.match(text, /screenshots\/I01-sign-in\.png/);
  assert.match(text, /问题清单.*I03-oauth-list\.png missing/s);
});

test('the runner records I08/I09 before it touches the simulator, and logs the boot', async () => {
  const source = await readFile(path.join(E2E_DIR, 'run-ios-screenshots.mjs'), 'utf8');
  const at = (needle) => {
    const index = source.indexOf(needle);
    assert.ok(index > 0, `missing step marker: ${needle}`);
    return index;
  };
  const choose = at("await step('choose simulator (exact UDID, receipt first)'");
  const i08 = at("await step('I08 widget .appex evidence (accepted fallback)'");
  const i09 = at("await step('I09 IPA artifact check (record, then enforce)'");
  const boot = at("await step('boot simulator (exact UDID, logged bootstatus)'");
  // I08/I09 depend only on --app and --ipa, so they survive a failed boot.
  assert.ok(choose < i08 && i08 < i09 && i09 < boot, 'order must be choose → I08 → I09 → boot');
  // `bootstatus` must be the logged, timeout-capable path — never a silent exec.
  assert.match(source, /spawnLogged\('xcrun', \['simctl', 'bootstatus'/);
  assert.doesNotMatch(source, /exec\('xcrun', \['simctl', 'bootstatus'/);
  assert.match(source, /sim-boot\.log/);
  // One clean shutdown + retry, then simctl diagnostics in the error.
  assert.match(source, /\['simctl', 'shutdown', udid\]/);
  assert.match(source, /\['simctl', 'list', 'devices', 'available'\]/);
});

test('a failed boot keeps the WHOLE attempt log and the diagnostic dump is bounded', async () => {
  const source = await readFile(path.join(E2E_DIR, 'run-ios-screenshots.mjs'), 'utf8');
  // spawnLogged only puts the last ~2 kB into a rejection; a cold boot explains
  // itself over minutes, so the failure path must flush and re-read the log.
  assert.match(source, /finished\(invocation\.log\)/);
  assert.match(source, /Promise\.race\(\[flushed, deadline\]\)/);
  assert.match(source, /readFile\(logPath, 'utf8'\)/);
  assert.match(source, /\(complete\) ---/);
  // `simctl list devices` on a wedged CoreSimulatorService must not outlive the
  // failure and swallow the receipts, so that dump carries its own timeout.
  assert.match(source, /\['simctl', 'list', 'devices', 'available'\], \{ timeout: 30_000 \}/);
  assert.match(source, /simctl diagnostics unavailable/);
});

// -- main-guard ------------------------------------------------------------------

test('importing the runner never starts the orchestrator, and the main guard is exact', () => {
  // argv[1] names THIS test file, so the runner's own URL never matches it.
  const runnerUrl = new URL('./run-ios-screenshots.mjs', import.meta.url).href;
  assert.equal(isRunningAsMain(runnerUrl, process.argv[1]), false);
  // The exact guard: resolving a module's own path must match its own URL.
  assert.equal(isRunningAsMain(import.meta.url, fileURLToPath(import.meta.url)), true);
});

// -- flows contract (checked once the flows worker's files are in this tree) ------

test('contract flows parse as multi-document YAML and use only runner variables', { skip: skipFlowsCheck() }, async () => {
  const yaml = createRequire(import.meta.url)('yaml');
  const files = CONTRACT_FLOWS;
  const allowed = new Set(['APP_ID', 'HOST_URL', 'FIXTURE_IDENTIFIER', 'FIXTURE_PASSWORD', 'OUT_DIR', 'OAUTH_CALLBACK_URL']);
  for (const file of files) {
    const raw = await readFile(path.join(E2E_DIR, 'flows', file), 'utf8');
    // Maestro flows are two YAML documents: appId/name frontmatter + commands.
    const docs = yaml.parseAllDocuments(raw);
    for (const doc of docs) assert.ok(!doc.errors.length, `${file}: ${doc.errors.map((e) => e.message).join('; ')}`);
    assert.ok(docs.length >= 1 && docs.every((doc) => doc.toJS() !== null), `${file} must be valid YAML`);
    const refs = [...raw.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1]);
    assert.deepEqual(refs.filter((name) => !allowed.has(name)), [], `${file} references variables the runner does not provide`);
  }
});

// iOS 26 / Maestro 2.13.0 cannot reliably hide the keyboard via the driver.
// Keep this guard active even in a bare checkout without the YAML dependency.
test('no acceptance flow depends on Maestro hideKeyboard', async () => {
  for (const file of CONTRACT_FLOWS) {
    const raw = await readFile(path.join(FLOWS_DIR, file), 'utf8');
    assert.doesNotMatch(raw, /^\s*-\s*hideKeyboard\b/m, `${file}: use the app's Done or header dismissal instead`);
  }
});

test('text entry dismisses and settles the keyboard before the next flow action', { skip: skipFlowsCheck() }, async () => {
  const yaml = createRequire(import.meta.url)('yaml');
  let entries = 0;
  for (const file of CONTRACT_FLOWS) {
    const raw = await readFile(path.join(FLOWS_DIR, file), 'utf8');
    const commands = yaml.parseAllDocuments(raw)[1].toJS();
    for (let i = 0; i < commands.length; i += 1) {
      if (!Object.hasOwn(commands[i], 'inputText')) continue;
      entries += 1;
      const dismissal = file === '02-thread.yaml' ? { tapOn: { id: 'thread-title' } } : { pressKey: 'Enter' };
      assert.deepEqual(commands[i + 1], dismissal, `${file}: text entry must use the app's dismissal action`);
      assert.ok(commands[i + 2]?.waitForAnimationToEnd, `${file}: settle the keyboard inset before the next tap/assertion`);
    }
  }
  assert.equal(entries, 6, 'password x3, thread x1, OAuth x2');

  const oauth = yaml.parseAllDocuments(await readFile(path.join(FLOWS_DIR, '03-oauth.yaml'), 'utf8'))[1].toJS();
  const submit = oauth.findIndex((command) => command.tapOn === 'Sign in with the link');
  assert.equal(oauth[submit - 1]?.scrollUntilVisible?.element, 'Sign in with the link', 'reveal submit after the focused ticket field moves the viewport');
});

test('sign-in Done dismisses without authenticating and thread Enter stays multiline', async () => {
  const signIn = await readFile(path.join(E2E_DIR, '..', 'app', 'sign-in.tsx'), 'utf8');
  const inputs = [...signIn.matchAll(/<TextInput\b[\s\S]*?\/>/g)].map((match) => match[0]);
  assert.equal(inputs.length, 5, 'server, identifier, password, token and ticket');
  for (const input of inputs) {
    assert.match(input, /returnKeyType="done"/);
    assert.match(input, /submitBehavior="blurAndSubmit"/);
    assert.match(input, /onSubmitEditing=\{Keyboard\.dismiss\}/, 'Done only dismisses; auth still requires the explicit button');
  }
  assert.match(signIn, /keyboardShouldPersistTaps="handled"/);
  assert.match(signIn, /<Text onPress=\{Keyboard\.dismiss\}[^>]*>LOOM<\/Text>/);

  const thread = await readFile(path.join(E2E_DIR, '..', 'app', 'thread', '[id].tsx'), 'utf8');
  assert.match(thread, /<Text testID="thread-title" onPress=\{Keyboard\.dismiss\}/);
  const composer = thread.match(/<TextInput\b[\s\S]*?\/>/)?.[0];
  assert.ok(composer);
  assert.match(composer, /testID="thread-composer"/);
  assert.match(composer, /\bmultiline\b/);
  assert.doesNotMatch(composer, /onSubmitEditing|blurOnSubmit|submitBehavior|returnKeyType/, 'thread Return must keep inserting newlines, not submit or dismiss');
});

// No yaml package needed: the screenshot contract holds even in a bare checkout.
test('every takeScreenshot target is a literal relative name and the nine required shots are exact', async () => {
  const shotNames = [];
  for (const file of CONTRACT_FLOWS) {
    if (!existsSync(path.join(FLOWS_DIR, file))) continue;
    for (const target of await takeScreenshotTargets(file)) {
      assert.equal(isSafeScreenshotTarget(target), true, `${file}: ${JSON.stringify(target)} resolves outside --test-output-dir (Maestro 2.13.0 rejects it)`);
      shotNames.push(`${target}.png`);
    }
  }
  assert.deepEqual(shotNames.sort(), [...REQUIRED_SCREENSHOTS].sort());
  assert.equal(shotNames.length, 9, 'exactly nine screenshots (I01, I02 x2, I03, I04, I05, I06 x2, I07)');
});

test('the runner writes the shots to the exact required path and verifies each flow before completing it', async () => {
  const source = await readFile(path.join(E2E_DIR, 'run-ios-screenshots.mjs'), 'utf8');
  // Direct output dir: --test-output-dir IS <out>/screenshots, so a relative
  // `takeScreenshot: I01-sign-in` lands at <out>/screenshots/I01-sign-in.png.
  assert.match(source, /testOutputDir: shotsDir/);
  assert.match(source, /const shotsDir = path\.join\(outDir, 'screenshots'\)/);
  // The per-flow Maestro debug dir stays unique and is retained for evidence.
  assert.match(source, /const debugDir = path\.join\(work, 'debug'\)/);
  assert.match(source, /debugDir,/);
  assert.match(source, /path\.join\(workDir, 'maestro', flow\.id\)/);
  // Each flow's own shots must be regular, non-empty files BEFORE the flow is
  // recorded as complete (no silent gap discovered at the end of the run).
  assert.match(source, /collectRequiredShots\(\{ shotsDir, names: flow\.required, workDir: work \}\)/);
  assert.match(source, /stat\(target\)\.then\(\(s\) => s\.isFile\(\) && s\.size > 0/);
  // The regression: no screenshot path is ever built from OUT_DIR.
  assert.doesNotMatch(source, /OUT_DIR\}\/screenshots/);
});

function skipFlowsCheck() {
  try {
    // Throws when neither apps/mobile nor ancestor node_modules carry yaml
    // (e.g. a bare checkout without the parent install).
    createRequire(import.meta.url).resolve('yaml');
  } catch {
    return 'yaml is not resolvable from ancestor node_modules (parent YAML check skipped)';
  }
  // The flows worker owns apps/mobile/e2e/flows; until its files land in this
  // tree there is nothing to check.
  const flowsDir = path.join(E2E_DIR, 'flows');
  if (!existsSync(flowsDir) || !existsSync(path.join(flowsDir, '01-password.yaml'))) {
    return 'contract flows not present in this tree yet (flows worker owns them)';
  }
  return false;
}
