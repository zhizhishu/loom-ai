/** Wave3 D2 orchestrator unit tests.
 *
 * Node only, install-free:
 * `node --test apps/mobile/e2e/ios-screenshots.test.mjs`
 *
 * No simulator, no Maestro and no network is touched. These tests cover the
 * pure parts of run-ios-screenshots.mjs: the simulator choice, the boot budget
 * and its logged retry path, the safe (never destructive) output handling, the
 * exact flow variable and screenshot-name contracts, and the I09/chapters
 * validation helpers. The flows worker's YAML files are parsed with the
 * dependency-free strict subset parser in `flow-parse.mjs` (no `yaml` package,
 * nothing installed), so the flow contract is checked in every checkout instead
 * of being skipped; `flow-parse.test.mjs` owns the parser and the flow policy.
 *
 * Temporary files stay inside `apps/mobile/e2e/.tmp-e2e-test-*` (removed in
 * `after()`) — never outside the loom tree.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { parseFlow } from './flow-parse.mjs';

import {
  BOOT_TIMEOUT_ENV,
  DEEP_LINK_INVALID_URL,
  DEEP_LINK_VALID_URL,
  DIALOG_TITLE,
  REQUIRED_SCREENSHOTS,
  THREAD_SECOND,
  appIdentityFromExpoConfig,
  attemptDeepLinks,
  attemptFlowPlan,
  bootTimeoutMs,
  buildIndexText,
  chapterLine,
  chaptersText,
  checkMinimumOSVersion,
  chooseSimulator,
  collectRequiredShots,
  countCodeSignaturePaths,
  dialogCleanupFlowYaml,
  flowVariables,
  isAlreadyBooted,
  isRunningAsMain,
  isSafeScreenshotTarget,
  maestroArgs,
  nextFreshOutputDir,
  parseArgs,
  pickRuntime,
  preapproveScheme,
  runtimeVersionFromIdentifier,
  schemeApprovalPlan,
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

/** Windows refuses symlinks without Developer Mode; a directory junction does not need it. */
async function tryLink(type, target, linkPath) {
  try {
    await symlink(target, linkPath, type);
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'EINVAL'].includes(error.code)) return false;
    throw error;
  }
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

// -- required screenshot collection -------------------------------------------

test('collectRequiredShots keeps a direct shot and leaves the debug copy untouched', async () => {
  const base = path.join(TMP_ROOT, 'collect-direct');
  const workDir = path.join(base, 'flow');
  const shotsDir = path.join(base, 'screens');
  const debugShot = path.join(workDir, 'debug', 'D2 I01-I04 password sign-in', 'takeScreenshot', 'I01-sign-in.png');
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.dirname(debugShot), { recursive: true });
  await writeFile(path.join(shotsDir, 'I01-sign-in.png'), 'direct evidence\n');
  await writeFile(debugShot, 'debug evidence\n');

  assert.deepEqual(await collectRequiredShots({ shotsDir, names: ['I01-sign-in.png'], workDir }), ['I01-sign-in.png']);
  // The direct --test-output-dir shot wins and is never overwritten.
  assert.equal(await readFile(path.join(shotsDir, 'I01-sign-in.png'), 'utf8'), 'direct evidence\n');
  assert.equal(await readFile(debugShot, 'utf8'), 'debug evidence\n');
});

test('collectRequiredShots recovers the nested Maestro takeScreenshot file by copying it', async () => {
  const base = path.join(TMP_ROOT, 'collect-nested');
  const workDir = path.join(base, 'flow');
  const shotsDir = path.join(base, 'screens');
  // CI 47274736677: the shot lands under debug/<flow name>/takeScreenshot/.
  const debugShot = path.join(workDir, 'debug', 'D2 I05 thread send and mock reply', 'takeScreenshot', 'I05-thread-reply.png');
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.dirname(debugShot), { recursive: true });
  await writeFile(debugShot, 'nested maestro evidence\n');

  assert.deepEqual(await collectRequiredShots({ shotsDir, names: ['I05-thread-reply.png'], workDir }), ['I05-thread-reply.png']);
  assert.equal(await readFile(path.join(shotsDir, 'I05-thread-reply.png'), 'utf8'), 'nested maestro evidence\n');
  // Copy, not move: the original debug evidence must stay in place.
  assert.equal(await readFile(debugShot, 'utf8'), 'nested maestro evidence\n');
});

test('collectRequiredShots recovers a shot nested under the output dir screens/ tree', async () => {
  const base = path.join(TMP_ROOT, 'collect-output-nested');
  const workDir = path.join(base, 'work', 'maestro', '01-password');
  const shotsDir = path.join(base, 'screens');
  // Maestro 2.13 verified layout: a `takeScreenshot/` dir below the test-output dir.
  const outputShot = path.join(shotsDir, 'D2 I01-I04 password sign-in', 'takeScreenshot', 'I01-sign-in.png');
  await mkdir(workDir, { recursive: true });
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.dirname(outputShot), { recursive: true });
  await writeFile(outputShot, 'test-output nested evidence\n');

  assert.deepEqual(await collectRequiredShots({ shotsDir, names: ['I01-sign-in.png'], workDir }), ['I01-sign-in.png']);
  assert.equal(await readFile(path.join(shotsDir, 'I01-sign-in.png'), 'utf8'), 'test-output nested evidence\n');
  assert.equal(await readFile(outputShot, 'utf8'), 'test-output nested evidence\n');
});

test('collectRequiredShots reads the fresh flow work dir (Maestro cwd) but never the repo cwd', async () => {
  const base = path.join(TMP_ROOT, 'collect-work-cwd');
  const workDir = path.join(base, 'work', 'maestro', '02-thread');
  const shotsDir = path.join(base, 'screens');
  await mkdir(shotsDir, { recursive: true });
  // (a) a direct cwd-root artifact
  await mkdir(workDir, { recursive: true });
  await writeFile(path.join(workDir, 'I05-thread-reply.png'), 'cwd root evidence\n');
  assert.deepEqual(await collectRequiredShots({ shotsDir, names: ['I05-thread-reply.png'], workDir }), ['I05-thread-reply.png']);
  assert.equal(await readFile(path.join(shotsDir, 'I05-thread-reply.png'), 'utf8'), 'cwd root evidence\n');

  // (b) the cwd's own takeScreenshot/ dir
  const baseTwo = path.join(TMP_ROOT, 'collect-work-cwd-two');
  const workDirTwo = path.join(baseTwo, 'work', 'maestro', '02b-resume');
  const shotsDirTwo = path.join(baseTwo, 'screens');
  const cwdShot = path.join(workDirTwo, 'takeScreenshot', 'I07-resume.png');
  await mkdir(shotsDirTwo, { recursive: true });
  await mkdir(path.dirname(cwdShot), { recursive: true });
  await writeFile(cwdShot, 'cwd takeScreenshot evidence\n');
  assert.deepEqual(await collectRequiredShots({ shotsDir: shotsDirTwo, names: ['I07-resume.png'], workDir: workDirTwo }), ['I07-resume.png']);
  assert.equal(await readFile(path.join(shotsDirTwo, 'I07-resume.png'), 'utf8'), 'cwd takeScreenshot evidence\n');
});

test('collectRequiredShots keeps the legacy screenshots/ dir as a source', async () => {
  const base = path.join(TMP_ROOT, 'collect-legacy');
  const workDir = path.join(base, 'work', 'maestro', '03-oauth');
  const shotsDir = path.join(base, 'screens');
  const legacyShot = path.join(base, 'screenshots', 'I03-oauth-list.png');
  await mkdir(workDir, { recursive: true });
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.dirname(legacyShot), { recursive: true });
  await writeFile(legacyShot, 'legacy evidence\n');

  assert.deepEqual(await collectRequiredShots({ shotsDir, names: ['I03-oauth-list.png'], workDir }), ['I03-oauth-list.png']);
  assert.equal(await readFile(path.join(shotsDir, 'I03-oauth-list.png'), 'utf8'), 'legacy evidence\n');
});

test('collectRequiredShots refuses the same name from two different source roots', async () => {
  const base = path.join(TMP_ROOT, 'collect-cross-root');
  const workDir = path.join(base, 'work', 'maestro', '01-password');
  const shotsDir = path.join(base, 'screens');
  const cwdShot = path.join(workDir, 'takeScreenshot', 'I02-list.png');
  const debugShot = path.join(workDir, 'debug', 'D2 I01-I04 password sign-in', 'takeScreenshot', 'I02-list.png');
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.dirname(cwdShot), { recursive: true });
  await mkdir(path.dirname(debugShot), { recursive: true });
  await writeFile(cwdShot, 'cwd evidence\n');
  await writeFile(debugShot, 'debug evidence\n');

  await assert.rejects(
    collectRequiredShots({ shotsDir, names: ['I02-list.png'], workDir }),
    (error) => {
      assert.match(error.message, /ambiguous takeScreenshot output for I02-list\.png/);
      assert.ok(error.message.includes(cwdShot) && error.message.includes(debugShot), 'both source roots are named');
      return true;
    },
  );
  assert.equal(existsSync(path.join(shotsDir, 'I02-list.png')), false);
});

test('collectRequiredShots rejects missing and empty shots in screens and debug', async () => {
  const base = path.join(TMP_ROOT, 'collect-empty');
  const workDir = path.join(base, 'flow');
  const shotsDir = path.join(base, 'screens');
  const takeScreenshotDir = path.join(workDir, 'debug', 'D2 I01-I04 password sign-in', 'takeScreenshot');
  await mkdir(shotsDir, { recursive: true });
  await mkdir(takeScreenshotDir, { recursive: true });
  await writeFile(path.join(shotsDir, 'I01-sign-in.png'), '');
  await writeFile(path.join(takeScreenshotDir, 'I02-list.png'), '');

  await assert.rejects(
    collectRequiredShots({ shotsDir, names: ['I01-sign-in.png', 'I02-list.png'], workDir }),
    (error) => {
      assert.match(error.message, /missing or empty in .*I01-sign-in\.png, I02-list\.png/);
      assert.match(error.message, /takeScreenshot files: none/);
      return true;
    },
  );
  // Neither empty file was claimed or overwritten.
  assert.equal(await stat(path.join(shotsDir, 'I01-sign-in.png')).then((s) => s.size, () => -1), 0);
  assert.equal(await stat(path.join(takeScreenshotDir, 'I02-list.png')).then((s) => s.size, () => -1), 0);
});

test('collectRequiredShots claims only exact takeScreenshot children of the current flow', async () => {
  const base = path.join(TMP_ROOT, 'collect-wrong');
  const workDir = path.join(base, 'work', 'maestro', '02-thread');
  const shotsDir = path.join(base, 'screens');
  const flowDebug = path.join(workDir, 'debug', 'D2 I05 thread send and mock reply');
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.join(flowDebug, 'screenshots'), { recursive: true }); // wrong parent name
  await mkdir(path.join(flowDebug, 'takeScreenshot'), { recursive: true });
  await writeFile(path.join(flowDebug, 'screenshots', 'I05-thread-reply.png'), 'wrong dir\n');
  await writeFile(path.join(flowDebug, 'takeScreenshot', 'step-1.png'), 'diagnostic step screen\n');
  await writeFile(path.join(flowDebug, 'takeScreenshot', 'I05-thread-reply-old.png'), 'wrong name\n');
  // Another flow's debug dir is never searched.
  const oldFlowShot = path.join(base, 'work', 'maestro', '01-password', 'debug', 'D2 I01-I04 password sign-in', 'takeScreenshot', 'I05-thread-reply.png');
  await mkdir(path.dirname(oldFlowShot), { recursive: true });
  await writeFile(oldFlowShot, 'old flow evidence\n');

  await assert.rejects(collectRequiredShots({ shotsDir, names: ['I05-thread-reply.png'], workDir }), /missing or empty in .*I05-thread-reply\.png/);
  assert.equal(existsSync(path.join(shotsDir, 'I05-thread-reply.png')), false);
  // Rejected files stay where they are: diagnostics are evidence too.
  assert.equal(await readFile(oldFlowShot, 'utf8'), 'old flow evidence\n');
});

test('collectRequiredShots refuses duplicate candidates instead of picking one', async () => {
  const base = path.join(TMP_ROOT, 'collect-duplicate');
  const workDir = path.join(base, 'flow');
  const shotsDir = path.join(base, 'screens');
  const first = path.join(workDir, 'debug', 'D2 I07 background and resume', 'takeScreenshot', 'I07-resume.png');
  const second = path.join(workDir, 'debug', 'rerun', 'takeScreenshot', 'I07-resume.png');
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.dirname(first), { recursive: true });
  await mkdir(path.dirname(second), { recursive: true });
  await writeFile(first, 'first candidate\n');
  await writeFile(second, 'second candidate\n');

  await assert.rejects(
    collectRequiredShots({ shotsDir, names: ['I07-resume.png'], workDir }),
    (error) => {
      assert.match(error.message, /ambiguous takeScreenshot output for I07-resume\.png/);
      assert.ok(error.message.includes(first) && error.message.includes(second), 'both candidates are named');
      return true;
    },
  );
  assert.equal(existsSync(path.join(shotsDir, 'I07-resume.png')), false);
  assert.equal(await readFile(first, 'utf8'), 'first candidate\n');
  assert.equal(await readFile(second, 'utf8'), 'second candidate\n');
});

test('collectRequiredShots never follows symlinked shots, takeScreenshot dirs or debug roots', async (t) => {
  const base = path.join(TMP_ROOT, 'collect-links');
  const shotsDir = path.join(base, 'screens');
  const realShot = path.join(base, 'elsewhere', 'takeScreenshot', 'I06-valid.png');
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.dirname(realShot), { recursive: true });
  await writeFile(realShot, 'linked evidence\n');

  // Each case gets its own flow workDir; a link that IS followed would claim
  // realShot. The junction/symlink type is the OS-portable one for directories.
  const linkedWorkDirs = [];
  const fileWork = path.join(base, 'file', 'flow');
  const fileTakeScreenshot = path.join(fileWork, 'debug', 'D2 I06 valid thread deep link', 'takeScreenshot');
  await mkdir(fileTakeScreenshot, { recursive: true });
  if (await tryLink('file', realShot, path.join(fileTakeScreenshot, 'I06-valid.png'))) linkedWorkDirs.push(fileWork);
  else t.diagnostic('file symlinks need macOS/Linux or Windows Developer Mode; the directory cases still run');

  const dirWork = path.join(base, 'dir', 'flow');
  await mkdir(path.join(dirWork, 'debug', 'D2 I06 valid thread deep link'), { recursive: true });
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  if (await tryLink(dirLinkType, path.dirname(realShot), path.join(dirWork, 'debug', 'D2 I06 valid thread deep link', 'takeScreenshot'))) linkedWorkDirs.push(dirWork);

  const realDebug = path.join(base, 'root', 'real-debug');
  const rootShot = path.join(realDebug, 'D2 I06 valid thread deep link', 'takeScreenshot', 'I06-valid.png');
  await mkdir(path.dirname(rootShot), { recursive: true });
  await writeFile(rootShot, 'root-linked evidence\n');
  const rootWork = path.join(base, 'root', 'flow');
  await mkdir(rootWork, { recursive: true });
  if (await tryLink(dirLinkType, realDebug, path.join(rootWork, 'debug'))) linkedWorkDirs.push(rootWork);

  if (linkedWorkDirs.length === 0) {
    t.skip('this OS refuses both file symlinks and directory junctions');
    return;
  }
  t.diagnostic(`link cases exercised: ${linkedWorkDirs.length}/3 (file symlink, takeScreenshot dir link, debug root link)`);
  for (const workDir of linkedWorkDirs) {
    await assert.rejects(collectRequiredShots({ shotsDir, names: ['I06-valid.png'], workDir }), /missing or empty/, workDir);
  }
  assert.equal(existsSync(path.join(shotsDir, 'I06-valid.png')), false);
});

test('collectRequiredShots lets a direct shot win over duplicate debug candidates', async () => {
  const base = path.join(TMP_ROOT, 'collect-direct-duplicates');
  const workDir = path.join(base, 'flow');
  const shotsDir = path.join(base, 'screens');
  const first = path.join(workDir, 'debug', 'D2 I05 thread send and mock reply', 'takeScreenshot', 'I05-thread-reply.png');
  const second = path.join(workDir, 'debug', 'rerun', 'takeScreenshot', 'I05-thread-reply.png');
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.dirname(first), { recursive: true });
  await mkdir(path.dirname(second), { recursive: true });
  await writeFile(path.join(shotsDir, 'I05-thread-reply.png'), 'direct evidence\n');
  await writeFile(first, 'duplicate a\n');
  await writeFile(second, 'duplicate b\n');

  // The direct shot is complete, so the debug dir is never consulted — even
  // its duplicate candidates cannot turn this into an ambiguity failure.
  assert.deepEqual(await collectRequiredShots({ shotsDir, names: ['I05-thread-reply.png'], workDir }), ['I05-thread-reply.png']);
  assert.equal(await readFile(path.join(shotsDir, 'I05-thread-reply.png'), 'utf8'), 'direct evidence\n');
  assert.equal(await readFile(first, 'utf8'), 'duplicate a\n');
  assert.equal(await readFile(second, 'utf8'), 'duplicate b\n');
});

test('collectRequiredShots refuses to copy over a symlinked direct target', async (t) => {
  const base = path.join(TMP_ROOT, 'collect-target-link');
  const workDir = path.join(base, 'flow');
  const shotsDir = path.join(base, 'screens');
  const external = path.join(base, 'external', 'keep.txt');
  const fallback = path.join(workDir, 'debug', 'D2 I05 thread send and mock reply', 'takeScreenshot', 'I05-thread-reply.png');
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.dirname(external), { recursive: true });
  await mkdir(path.dirname(fallback), { recursive: true });
  await writeFile(external, 'external evidence\n');
  await writeFile(fallback, 'fallback evidence\n');
  const target = path.join(shotsDir, 'I05-thread-reply.png');
  if (!(await tryLink('file', external, target))) {
    t.skip('this OS/user cannot create file symlinks (no Developer Mode); linked-root junction cases still run');
    return;
  }

  // A valid fallback exists, but copying onto the link would overwrite the file
  // it points at, so the link itself is refused and keeps pointing there.
  await assert.rejects(collectRequiredShots({ shotsDir, names: ['I05-thread-reply.png'], workDir }), /refusing to copy .* over symlink/);
  assert.equal((await lstat(target)).isSymbolicLink(), true);
  assert.equal(await readFile(external, 'utf8'), 'external evidence\n');
  assert.equal(await readFile(fallback, 'utf8'), 'fallback evidence\n');
});

test('collectRequiredShots rejects a linked shotsDir root instead of traversing it', async (t) => {
  const base = path.join(TMP_ROOT, 'collect-shots-root-link');
  const realShots = path.join(base, 'real-screens');
  const linkedShots = path.join(base, 'scope', 'screens');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await mkdir(realShots, { recursive: true });
  await mkdir(path.dirname(linkedShots), { recursive: true });
  await writeFile(path.join(realShots, 'I01-sign-in.png'), 'real shots evidence\n');
  if (!(await tryLink(linkType, realShots, linkedShots))) {
    t.skip('this OS refuses directory symlinks/junctions');
    return;
  }

  // The direct shot is visible only through the link; it must not be claimed.
  await assert.rejects(
    collectRequiredShots({ shotsDir: linkedShots, names: ['I01-sign-in.png'], workDir: path.join(base, 'flow') }),
    /screens dir must be a real directory/,
  );
  assert.equal((await lstat(linkedShots)).isSymbolicLink(), true);
  assert.equal(await readFile(path.join(realShots, 'I01-sign-in.png'), 'utf8'), 'real shots evidence\n');
});

test('collectRequiredShots rejects a linked workDir root only when the fallback is needed', async (t) => {
  const base = path.join(TMP_ROOT, 'collect-work-root-link');
  const realWork = path.join(base, 'real-work');
  const linkedWork = path.join(base, 'scope', 'flow');
  const shotsDir = path.join(base, 'screens');
  const realShot = path.join(realWork, 'debug', 'D2 I07 background and resume', 'takeScreenshot', 'I07-resume.png');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await mkdir(shotsDir, { recursive: true });
  await mkdir(path.dirname(realShot), { recursive: true });
  await mkdir(path.dirname(linkedWork), { recursive: true });
  await writeFile(realShot, 'linked work evidence\n');
  if (!(await tryLink(linkType, realWork, linkedWork))) {
    t.skip('this OS refuses directory symlinks/junctions');
    return;
  }

  // No direct shot: the fallback would import another tree's evidence, so the
  // linked workDir is refused and nothing is written.
  await assert.rejects(
    collectRequiredShots({ shotsDir, names: ['I07-resume.png'], workDir: linkedWork }),
    /flow work dir must be a real directory/,
  );
  assert.equal(existsSync(path.join(shotsDir, 'I07-resume.png')), false);
  assert.equal(await readFile(realShot, 'utf8'), 'linked work evidence\n');

  // A complete direct shot needs no fallback, so the linked workDir is not read.
  await writeFile(path.join(shotsDir, 'I07-resume.png'), 'direct evidence\n');
  assert.deepEqual(await collectRequiredShots({ shotsDir, names: ['I07-resume.png'], workDir: linkedWork }), ['I07-resume.png']);
  assert.equal(await readFile(path.join(shotsDir, 'I07-resume.png'), 'utf8'), 'direct evidence\n');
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

test('the deep-link scheme is pre-approved in the simulator LaunchServices plist before every openurl', () => {
  const udid = 'C231B9E7-0AAD-424B-AE62-E5FDB90E8C57';
  const home = path.join(path.sep, 'Users', 'runner');
  const plan = schemeApprovalPlan({ udid, url: DEEP_LINK_VALID_URL, bundleId: 'com.loom.mobile', home });
  assert.equal(plan.supported, true);
  assert.equal(plan.scheme, 'loom');
  assert.equal(plan.key, 'com.apple.CoreSimulator.CoreSimulatorBridge-->loom');
  assert.equal(plan.plistPath, path.join(home, 'Library', 'Developer', 'CoreSimulator', 'Devices', udid, 'data', 'Library', 'Preferences', 'com.apple.launchservices.schemeapproval.plist'));
  // The exact PlistBuddy invocations: Add creates, Set repairs, Print reads back.
  assert.deepEqual(plan.addArgs, ['-c', 'Add :com.apple.CoreSimulator.CoreSimulatorBridge-->loom string com.loom.mobile', plan.plistPath]);
  assert.deepEqual(plan.setArgs, ['-c', 'Set :com.apple.CoreSimulator.CoreSimulatorBridge-->loom com.loom.mobile', plan.plistPath]);
  assert.deepEqual(plan.printArgs, ['-c', 'Print :com.apple.CoreSimulator.CoreSimulatorBridge-->loom', plan.plistPath]);
  // Both fixture links share the one scheme entry.
  assert.equal(schemeApprovalPlan({ udid, url: DEEP_LINK_INVALID_URL, bundleId: 'com.loom.mobile', home }).key, plan.key);
  // Best-effort skips: a reason, never a half-built write and never a throw.
  const skips = [
    { udid, url: 'not-a-url', bundleId: 'com.loom.mobile' },
    { udid: 'booted', url: DEEP_LINK_VALID_URL, bundleId: 'com.loom.mobile' },
    { udid, url: DEEP_LINK_VALID_URL, bundleId: '../../etc/passwd' },
  ];
  for (const skip of skips) {
    const unsupported = schemeApprovalPlan({ ...skip, home });
    assert.equal(unsupported.supported, false);
    assert.match(unsupported.reason, /not an absolute scheme URL|not a simulator UDID|unusable bundle id/);
    assert.equal(unsupported.addArgs, undefined, 'a skipped plan never carries a PlistBuddy command');
  }
});

test('the stale-dialog cleanup flow cancels twice, conditionally, and gates on the dialog being gone', async () => {
  const source = dialogCleanupFlowYaml({ appId: 'com.loom.mobile' });
  const { header, commands } = parseFlow(source);
  assert.equal(header.appId, 'com.loom.mobile');
  const cancel = {
    runFlow: { when: { visible: DIALOG_TITLE }, commands: [{ tapOn: { text: '^Cancel$', retryTapIfNoChange: true } }] },
  };
  // Same focus-only hazard as `Open`: one tap can merely move focus, so the
  // cleanup retries once and then REQUIRES the dialog to be gone. A cleanup that
  // still sees the dialog fails (warn, never a claimed cancellation).
  assert.deepEqual(commands, [
    { waitForAnimationToEnd: { timeout: 3000 } },
    cancel,
    { waitForAnimationToEnd: { timeout: 3000 } },
    cancel,
    { waitForAnimationToEnd: { timeout: 3000 } },
    { extendedWaitUntil: { notVisible: DIALOG_TITLE, timeout: 15000 } },
  ], 'two conditional Cancel taps with settles, then a mandatory notVisible gate');
  assert.doesNotMatch(source, /\^Open\$/, 'the cleanup must never confirm the STALE link');
  assert.throws(() => dialogCleanupFlowYaml({ appId: 'com.loom mobile' }), /unusable app id/);
  // One selector, byte for byte, shared by the runner and the chapters.
  const flow = await readFile(path.join(FLOWS_DIR, '04-deep-link-valid.yaml'), 'utf8');
  assert.ok(flow.includes(`'${DIALOG_TITLE}'`), 'the generated cleanup and the flows use the same dialog selector');
});

test('scheme pre-approval is best effort: platform skip, Add, Set fallback, failure and read-back', async () => {
  const journal = [];
  const calls = [];
  const okExec = (stdout) => async (command, args) => {
    calls.push({ command, args });
    return { stdout, stderr: '' };
  };
  const base = {
    udid: 'C231B9E7-0AAD-424B-AE62-E5FDB90E8C57',
    url: DEEP_LINK_VALID_URL,
    bundleId: 'com.loom.mobile',
    journal,
    home: path.join(path.sep, 'Users', 'runner'),
  };
  const verbs = () => calls.map(({ args }) => args[1].split(' ')[0]);

  // Non-macOS: logged, and PlistBuddy is never spawned.
  assert.equal(await preapproveScheme({ ...base, exec: okExec(''), platform: 'win32' }), 'skipped-platform');
  assert.match(journal.at(-1), /^warn {2}scheme approval prewrite skipped on win32/);
  assert.deepEqual(verbs(), [], 'a non-macOS host never shells out');

  journal.length = 0; calls.length = 0;
  assert.equal(await preapproveScheme({ ...base, exec: okExec('com.loom.mobile'), platform: 'darwin' }), 'written');
  assert.deepEqual(verbs(), ['Add', 'Print'], 'Add creates the entry, then the read-back confirms it');
  assert.equal(calls[0].command, '/usr/libexec/PlistBuddy');
  assert.match(journal.at(-1), /^ok {4}scheme approval prewrite \(Add\): .*read-back confirmed\)$/);

  // An entry an earlier attempt created: Add fails, Set repairs, read-back confirms.
  journal.length = 0; calls.length = 0;
  const addFails = async (command, args) => {
    calls.push({ command, args });
    if (args[1].startsWith('Add ')) throw Object.assign(new Error('Command failed'), { stderr: 'Entry Already Exists\n' });
    return { stdout: 'com.loom.mobile', stderr: '' };
  };
  assert.equal(await preapproveScheme({ ...base, exec: addFails, platform: 'darwin' }), 'written');
  assert.deepEqual(verbs(), ['Add', 'Set', 'Print']);
  assert.match(journal.at(-1), /^ok {4}scheme approval prewrite \(Set\)/);

  // Tool failure: one warning, no throw, no read-back.
  journal.length = 0;
  const alwaysFails = async () => { throw Object.assign(new Error('Command failed'), { stderr: "File Doesn't Exist\n" }); };
  assert.equal(await preapproveScheme({ ...base, exec: alwaysFails, platform: 'darwin' }), 'failed');
  assert.equal(journal.length, 1, 'a tool failure produces exactly one warning and no read-back');
  assert.match(journal[0], /^warn {2}scheme approval prewrite failed .*File Doesn't Exist/);

  // A write whose read-back is missing or different is UNCONFIRMED, never "ok".
  journal.length = 0;
  const printFails = async (command, args) => {
    if (args[1].startsWith('Print ')) throw new Error('Print: Entry, ":com.apple..." Does Not Exist');
    return { stdout: '', stderr: '' };
  };
  assert.equal(await preapproveScheme({ ...base, exec: printFails, platform: 'darwin' }), 'unverified');
  assert.match(journal.at(-1), /^warn {2}scheme approval prewrite unconfirmed: .*Print failed/);
  assert.equal(journal.some((line) => line.startsWith('ok')), false, 'an unconfirmed write is never logged as ok');

  journal.length = 0; calls.length = 0;
  assert.equal(await preapproveScheme({ ...base, exec: okExec('com.other.app'), platform: 'darwin' }), 'unverified');
  assert.match(journal.at(-1), /reads back "com\.other\.app" instead of com\.loom\.mobile/);
  assert.equal(journal.some((line) => line.startsWith('ok')), false);

  // An unusable URL is skipped before any tool call.
  journal.length = 0; calls.length = 0;
  assert.equal(await preapproveScheme({ ...base, url: 'not-a-url', exec: okExec(''), platform: 'darwin' }), 'skipped');
  assert.match(journal.at(-1), /skipped — not an absolute scheme URL/);
  assert.deepEqual(verbs(), []);
});

test('scheme pre-approval normalises a synchronous throw and a non-Error rejection', async () => {
  // A production `execFile` rejects, but an injected/replaced executable can
  // throw before returning a promise, or reject with a plain value. Neither may
  // escape as a rejection, and a non-Error rejection must not be mistaken for
  // success output (it used to bypass `instanceof Error`).
  const base = {
    udid: 'C231B9E7-0AAD-424B-AE62-E5FDB90E8C57',
    url: DEEP_LINK_VALID_URL,
    bundleId: 'com.loom.mobile',
    home: path.join(path.sep, 'Users', 'runner'),
    platform: 'darwin',
  };

  // 1. Synchronous throw (non-async executable) → one warn, no rejection.
  const syncJournal = [];
  const syncThrow = () => { throw 'PlistBuddy: not available'; };
  await assert.doesNotReject(() => preapproveScheme({ ...base, journal: syncJournal, exec: syncThrow }));
  assert.equal(await preapproveScheme({ ...base, journal: syncJournal, exec: syncThrow }), 'failed');
  assert.equal(syncJournal.filter((line) => line.startsWith('warn')).length, 2, 'each call warns once (Add then Set)');
  assert.equal(syncJournal.some((line) => line.startsWith('ok')), false);
  assert.match(syncJournal.at(-1), /^warn {2}scheme approval prewrite failed .*PlistBuddy: not available/);

  // 2. Non-Error rejection on Add, success on Set: the string is a FAILURE, and
  //    the Set fallback still writes and is confirmed by the read-back.
  const stringJournal = [];
  const stringReject = async (command, args) => {
    if (args[1].startsWith('Add ')) throw 'denied';
    return { stdout: args[1].startsWith('Print ') ? 'com.loom.mobile' : '', stderr: '' };
  };
  await assert.doesNotReject(() => preapproveScheme({ ...base, journal: stringJournal, exec: stringReject }));
  assert.equal(await preapproveScheme({ ...base, journal: stringJournal, exec: stringReject }), 'written');
  assert.match(stringJournal.at(-1), /^ok {4}scheme approval prewrite \(Set\): .*read-back confirmed\)$/);

  // 3. A plain object rejection is normalised too; its `code` keeps the detail.
  const objectJournal = [];
  const objectReject = async () => { throw { code: 'EPERM' }; };
  assert.equal(await preapproveScheme({ ...base, journal: objectJournal, exec: objectReject }), 'failed');
  assert.equal(objectJournal.length, 1);
  assert.match(objectJournal[0], /^warn {2}scheme approval prewrite failed .*EPERM; continuing/);

  // 4. A valueless rejection still produces a readable warning, never `Promise`.
  const emptyJournal = [];
  const emptyReject = async () => { throw undefined; };
  assert.equal(await preapproveScheme({ ...base, journal: emptyJournal, exec: emptyReject }), 'failed');
  assert.match(emptyJournal[0], /non-Error PlistBuddy failure/);
  assert.doesNotMatch(emptyJournal[0], /\[object |Promise\b|\{ \}/);
});

test('a successful 04 cancels nothing, a failed 04 cancels before 05, and the failure is preserved', async () => {
  // run 47649793568 regression guard: `flowCompleted()` cannot answer this
  // inside the batch (recordFlowOutcomes runs only after the whole batch), so a
  // successful 04 must not trigger a cleanup that would Cancel a live dialog.
  const run = async (validLinkFails) => {
    const calls = [];
    const batch = await attemptDeepLinks([
      { id: '04-deep-link-valid' },
      { id: '05-deep-link-invalid', cancelStaleFrom: '04-deep-link-valid' },
    ], async (entry, { cancelStale }) => {
      calls.push(`${entry.id}:cancel=${cancelStale}`);
      if (entry.id === '04-deep-link-valid' && validLinkFails) throw new Error('maestro exited with 1');
      return { shots: [] };
    });
    return { calls, batch };
  };
  const good = await run(false);
  assert.deepEqual(good.calls, ['04-deep-link-valid:cancel=false', '05-deep-link-invalid:cancel=false'],
    'a successful 04 must NOT trigger the cleanup');
  assert.deepEqual(good.batch.outcomes.map((outcome) => outcome.ok), [true, true]);
  assert.equal(good.batch.lastFailed, false);

  const bad = await run(true);
  assert.deepEqual(bad.calls, ['04-deep-link-valid:cancel=false', '05-deep-link-invalid:cancel=true'],
    'a failed 04 is cancelled BEFORE 05 runs');
  assert.deepEqual(bad.batch.outcomes.map((outcome) => outcome.ok), [false, true], '04 stays failed and 05 is still attempted');
  assert.match(bad.batch.outcomes[0].error.message, /exited with 1/);
  assert.equal(bad.batch.lastFailed, false, '05 succeeded → nothing to cancel before 03');

  const lastFails = await attemptDeepLinks([{ id: '04' }, { id: '05', cancelStaleFrom: '04' }], async (entry) => {
    throw new Error(`${entry.id} failed`);
  });
  assert.equal(lastFails.lastFailed, true, 'a failed 05 triggers the pre-03 cleanup');
  assert.deepEqual(lastFails.outcomes.map((outcome) => outcome.ok), [false, false]);

  // The 05 decision happens only after 04's attempt has fully ended.
  const order = [];
  await attemptDeepLinks([{ id: '04' }, { id: '05', cancelStaleFrom: '04' }], async (entry) => {
    order.push(`${entry.id}-start`);
    await new Promise((resolve) => setTimeout(resolve, entry.id === '04' ? 25 : 0));
    order.push(`${entry.id}-end`);
    if (entry.id === '04') throw new Error('boom');
    return {};
  });
  assert.deepEqual(order, ['04-start', '04-end', '05-start', '05-end'], 'no cleanup or link can race the previous attempt');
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

test('spawnLogged runs the child in the given cwd so relative Maestro output stays in the flow work dir', async () => {
  const cwd = path.join(TMP_ROOT, 'spawn-cwd');
  await mkdir(cwd, { recursive: true });
  const logPath = path.join(cwd, 'cwd.log');
  const child = spawnLogged(process.execPath, ['-e', 'process.stdout.write(process.cwd())'], { logPath, cwd });
  await child.done;
  await finished(child.log);
  const printed = (await readFile(logPath, 'utf8')).trim();
  assert.equal(await realpath(printed), await realpath(cwd));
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
    problems: ['screens/I03-oauth-list.png missing or empty'],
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
  assert.match(text, /screens\/I01-sign-in\.png/);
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

// -- flows contract (the flow files ship with this tree) -------------------------

test('contract flows parse as two YAML documents and use only runner variables', async () => {
  const allowed = new Set(['APP_ID', 'HOST_URL', 'FIXTURE_IDENTIFIER', 'FIXTURE_PASSWORD', 'OUT_DIR', 'OAUTH_CALLBACK_URL']);
  for (const file of CONTRACT_FLOWS) {
    const raw = await readFile(path.join(E2E_DIR, 'flows', file), 'utf8');
    // Maestro flows are exactly two YAML documents: appId/name + commands.
    const { documents, commands } = parseFlow(raw);
    assert.equal(documents.length, 2, `${file} must be appId/name + commands`);
    assert.ok(documents.every((document) => document !== null && Object.keys(document).length > 0), `${file} must be non-empty`);
    assert.ok(commands.length > 0, `${file} must have commands`);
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

test('text entry dismisses and settles the keyboard before the next flow action', async () => {
  let entries = 0;
  for (const file of CONTRACT_FLOWS) {
    const raw = await readFile(path.join(FLOWS_DIR, file), 'utf8');
    const commands = parseFlow(raw).commands;
    for (let i = 0; i < commands.length; i += 1) {
      if (!Object.hasOwn(commands[i], 'inputText')) continue;
      entries += 1;
      const dismissal = file === '02-thread.yaml' ? { tapOn: { id: 'thread-title' } } : { pressKey: 'Enter' };
      assert.deepEqual(commands[i + 1], dismissal, `${file}: text entry must use the app's dismissal action`);
      assert.ok(commands[i + 2]?.waitForAnimationToEnd, `${file}: settle the keyboard inset before the next tap/assertion`);
    }
  }
  assert.equal(entries, 6, 'password x3, thread x1, OAuth x2');

  const oauth = parseFlow(await readFile(path.join(FLOWS_DIR, '03-oauth.yaml'), 'utf8')).commands;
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

test('the runner writes the shots to the exact screens path and verifies each flow before completing it', async () => {
  const source = await readFile(path.join(E2E_DIR, 'run-ios-screenshots.mjs'), 'utf8');
  // Direct output dir: --test-output-dir IS <out>/screens, so a relative
  // `takeScreenshot: I01-sign-in` lands at <out>/screens/I01-sign-in.png.
  assert.match(source, /testOutputDir: shotsDir/);
  assert.match(source, /const shotsDir = path\.join\(outDir, 'screens'\)/);
  // Every flow runs in its own fresh work dir, which is also Maestro's cwd.
  assert.match(source, /const work = path\.join\(workDir, 'maestro', flow\.id\)/);
  assert.match(source, /cwd: work/);
  assert.match(source, /const debugDir = path\.join\(work, 'debug'\)/);
  assert.match(source, /debugDir,/);
  // Each flow's own shots must be regular, non-empty files BEFORE the flow is
  // recorded as complete (no silent gap discovered at the end of the run).
  assert.match(source, /collectRequiredShots\(\{ shotsDir, names: flow\.required, workDir: work \}\)/);
  assert.match(source, /isPositiveRegularFile\(target\)/);
  // Missing shots are recovered only from exact takeScreenshot children of
  // this run's own dirs, and by copy (the source file stays).
  assert.match(source, /async function takeScreenshotFiles\(root\)/);
  assert.match(source, /path\.basename\(dir\) === 'takeScreenshot'/);
  assert.match(source, /copyFile\(candidates\[0\]\.file, target\)/);
  assert.match(source, /candidates\.length > 1/);
  assert.doesNotMatch(source, /rename\(source, target\)/);
  // The scan is lazy and cached: a complete direct shot never reads a
  // fallback root, and the repository cwd is never a source.
  assert.match(source, /scans\.has\(root\)/);
  assert.doesNotMatch(source, /process\.cwd\(\)/);
  assert.match(source, /legacy screenshots dir/);
  // Linked scope roots are refused rather than traversed.
  assert.match(source, /screens dir must be a real directory/);
  assert.match(source, /flow work dir must be a real directory/);
  // The regression: no screenshot path is ever built from OUT_DIR.
  assert.doesNotMatch(source, /OUT_DIR\}\/(?:screenshots|screens)/);
});

test('the next deep link is only attempted after the previous flow child closed', async () => {
  // The runner delivers a link inside its attempt callback, and attemptFlowPlan
  // awaits that callback; runFlow awaits spawnLogged's `done`, which resolves on
  // the child's `close` event. So no openurl can race the previous flow's driver
  // and no extra "is it really finished?" wait is needed.
  const dir = path.join(TMP_ROOT, 'flow-order');
  await mkdir(dir, { recursive: true });
  const marker = path.join(dir, 'flow-04-exited.txt');
  const logPath = path.join(dir, 'flow-04.log');
  const states = [];
  let child = null;
  const outcomes = await attemptFlowPlan([{ id: 'flow-04' }, { id: 'flow-05' }], async (entry) => {
    if (entry.id === 'flow-04') {
      const script = `const fs = require('node:fs'); process.on('exit', () => fs.writeFileSync(${JSON.stringify(marker)}, 'exited')); console.log('flow-04 running'); setTimeout(() => {}, 120);`;
      const invocation = spawnLogged(process.execPath, ['-e', script], { logPath });
      child = invocation.child;
      await invocation.done;
      return { shots: [] };
    }
    // This is the point where the invalid deep link would be delivered.
    states.push({ exitCode: child.exitCode, signal: child.signalCode, exitHandlerRan: existsSync(marker) });
    return { shots: [] };
  });
  assert.deepEqual(outcomes.map((outcome) => outcome.ok), [true, true]);
  assert.deepEqual(states, [{ exitCode: 0, signal: null, exitHandlerRan: true }],
    'the previous flow had exited (its exit handler ran) before the next attempt started');
});

test('the runner attempts EVERY flow even after a failure and still fails the run', async () => {
  const source = await readFile(path.join(E2E_DIR, 'run-ios-screenshots.mjs'), 'utf8');
  // One shared attempt-all helper drives every batch: its declaration, the call
  // inside attemptDeepLinks (which owns the 04→05 previous-outcome decision) and
  // the two remaining direct batches (01/02/02b and 03). No batch may bypass it.
  assert.equal((source.match(/attemptFlowPlan\(/g) ?? []).length, 4, 'declaration + attemptDeepLinks + two direct batches');
  assert.match(source, /recordFlowOutcomes\(await attemptFlowPlan\(/);
  assert.match(source, /const deepLinkBatch = await attemptDeepLinks\(/);
  assert.match(source, /recordFlowOutcomes\(deepLinkBatch\.outcomes\)/);
  assert.match(source, /status: 'failed'/);
  assert.match(source, /status: 'ok'/);
  assert.match(source, /stepFailed = true/);
  // A failed flow never skips the recording stop or the later batches.
  assert.match(source, /await attemptStep\('stop recording/);
  assert.doesNotMatch(source, /await runFlow\(FLOWS/);
  // Missing shots are still a real failure at the end of the run.
  assert.match(source, /screens\/\$\{name\} missing or empty/);
  assert.match(source, /const verdict = stepFailed \|\| problems\.length > 0 \? 'FAILED' : 'GREEN'/);
});

test('the runner pre-approves the scheme before each openurl and only cancels a stale dialog after a failure', async () => {
  const source = await readFile(path.join(E2E_DIR, 'run-ios-screenshots.mjs'), 'utf8');
  // PlistBuddy first, THEN the link: SpringBoard's dialog cannot be activated by
  // a Maestro tap (run 47649793568), so the approval has to exist up front.
  const prewrite = source.indexOf('await preapproveScheme({ udid: sim.udid, url, bundleId: appId, journal });');
  const deliver = source.indexOf("await exec('xcrun', ['simctl', 'openurl', sim.udid, url]);");
  assert.ok(prewrite !== -1, 'openUrl pre-approves the scheme');
  assert.ok(deliver !== -1 && prewrite < deliver, 'the pre-approval is immediately before the openurl');
  // Best effort: platform/tool errors are journalled, never thrown.
  assert.match(source, /platform !== 'darwin'/);
  assert.match(source, /return 'skipped-platform'/);
  assert.match(source, /return 'failed'/);
  assert.match(source, /return 'unverified'/);
  assert.match(source, /plistBuddy\(plan\.setArgs\)/);
  assert.match(source, /plistBuddy\(plan\.printArgs\)/);
  assert.match(source, /journal\.push\(`warn  scheme approval prewrite failed/);
  assert.match(source, /journal\.push\(`warn  scheme approval prewrite unconfirmed/);
  // Cleanup is gated on the PREVIOUS attempt's real outcome (a local flag from
  // attemptDeepLinks) — never on flowCompleted(), which cannot answer inside the
  // batch because recordFlowOutcomes() runs only afterwards.
  assert.match(source, /async \(\{ flow, openUrl: url, note \}, \{ cancelStale \}\) => \{/);
  assert.match(source, /if \(cancelStale\) \{\s*await clearStaleDialog\(flow/);
  assert.match(source, /if \(deepLinkBatch\.lastFailed\) \{\s*\/\/[\s\S]*?await clearStaleDialog\(FLOWS\[5\]/);
  assert.doesNotMatch(source, /cancelStaleFrom && !flowCompleted/);
  assert.doesNotMatch(source, /if \(!flowCompleted\(FLOWS\[4\]\.id\)\)/);
  assert.match(source, /dialogCleanupFlowYaml\(\{ appId \}\)/);
  const cleanupStart = source.indexOf('const clearStaleDialog');
  const cleanup = source.slice(cleanupStart, source.indexOf('const deepLinkBatch', cleanupStart));
  assert.ok(cleanup.length > 0, 'the cleanup helper is where the deep-link batch expects it');
  assert.doesNotMatch(cleanup, /simctl/, 'the cleanup never resets, relaunches or navigates the app');
  assert.doesNotMatch(cleanup, /DEEP_LINK/, 'the cleanup never re-delivers a deep link');
  assert.doesNotMatch(cleanup, /flowResults\.push/, 'the failing flow keeps its FAILED status');
  assert.match(cleanup, /dialog-cleanup-\$\{flow\.id\}\.log/);
  // Warn-only must cover setup too: rm/mkdir/writeFile/spawn/await are guarded,
  // otherwise a cleanup failure could abort the flow that comes next.
  const guard = cleanup.indexOf('try {');
  assert.ok(guard !== -1, 'the helper body is wrapped in try/catch');
  for (const call of ['await rm(work', 'await mkdir(debugDir', 'await writeFile(flowPath', 'spawnLogged(', 'await invocation.done']) {
    assert.ok(cleanup.indexOf(call) > guard, `${call} runs inside the guarded block`);
  }
  // The catch normalises anything thrown (a non-Error value included) before it
  // is journalled, so a cleanup problem can only ever produce a warning.
  assert.match(cleanup, /catch \(error\) \{\s*const detail = String\(error\?\.message \?\? error\)\.split\('\\n'\)\[0\];\s*journal\.push\(`warn  dialog cleanup before/);
  // The success line only claims the flow completed (its own notVisible gate).
  assert.match(cleanup, /dialog cleanup flow completed before/);
  assert.doesNotMatch(cleanup, /stale dialog cancelled/, 'no unwarranted cancellation claim');
});

// -- attempt-all behaviour ---------------------------------------------------

test('attemptFlowPlan attempts every entry and keeps the failure instead of throwing', async () => {
  const calls = [];
  const outcomes = await attemptFlowPlan([
    { id: '01-password' },
    { id: '02-thread' },
    { id: '02b-resume' },
  ], async (entry) => {
    calls.push(entry.id);
    if (entry.id === '01-password') throw new Error('maestro exited with 1');
    return { shots: [`${entry.id}.png`] };
  });
  assert.deepEqual(calls, ['01-password', '02-thread', '02b-resume']);
  assert.deepEqual(outcomes.map((outcome) => outcome.ok), [false, true, true]);
  assert.match(outcomes[0].error.message, /exited with 1/);
  assert.deepEqual(outcomes[1].value.shots, ['02-thread.png']);
});
