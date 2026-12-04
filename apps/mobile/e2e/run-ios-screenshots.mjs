#!/usr/bin/env node
/** Wave3 D2 · iOS screenshot orchestrator (I01–I09) for `apps/mobile`.
 *
 * One command, on a macOS machine with Xcode and Maestro on `PATH`:
 *
 *   node apps/mobile/e2e/run-ios-screenshots.mjs \
 *     --app  <Release-iphonesimulator/LOOM.app> \
 *     --ipa  <LOOM-unsigned.ipa> \
 *     --out  <evidence output dir>
 *
 * Sequence: pick ONE simulator by exact UDID (iOS 17 runtime first, else the
 * newest >= 16.4; receipt `receipts/I-sim-runtime.txt`), record the I08/I09
 * receipts BEFORE the simulator is touched (they only read `--app`/`--ipa`, so
 * they survive a failed boot as well as a failed flow), boot/wait for that
 * UDID, install/launch the app, start the loopback mock Host (`./mock-host.mjs`,
 * port 3110 — 模拟 Host), record the screen while 01-password (I01/I02/I04) →
 * 02-thread (I05) → 02b-resume (I07) run, stop the recording (SIGINT, bounded
 * wait) and write `videos/I_flow.mp4` + chapters, then runner-driven deep
 * links 04/05 (I06), then 03-oauth (I03; runs last — it expects the list).
 * After the UI flow the runner replays the consumed ticket against the mock
 * Host's wire API itself: POST /api/v1/login-ticket must answer HTTP 401 with
 * `oauthRedemptions` still 1 (the flows do not assert the replay). Finally it
 * validates the exact required screenshot filenames, writes `manifest.json` +
 * `index.md` (every item labelled 模拟 Host) and the run status receipt. Any
 * failure keeps all receipts/logs/screenshots and exits nonzero. Nothing
 * deletes user data (a non-empty `--out` is never cleared — the run moves to
 * `<out>-run-<timestamp>`), and no bundle is ever altered to pass a check.
 *
 * Simulator choice is always by exact device UDID, never an ambiguous
 * "booted" device. The boot itself is `simctl boot` plus `simctl bootstatus
 * <udid> -b` streamed into `logs/sim-boot.log` with an 8-minute budget
 * (`SIM_BOOT_TIMEOUT_MS` overrides it in milliseconds). A cold iOS 26 runtime
 * on a GitHub `macos-26` runner needs 4–6 minutes, so the earlier 240 s
 * `execFile` budget killed a healthy boot and threw away the progress it had
 * printed; a failed wait now keeps the whole stdout+stderr log, adds `simctl
 * list devices` output to the error, and retries once after a clean `simctl
 * shutdown` (a wedged CoreSimulatorService survives a plain retry).
 *
 * Adapted from the rakazo iOS screenshot runner (MIT,
 * packages/testkit/src/screenshots/ios-app-screenshots.ts at commit
 * b6b3ec69b6dd5b1711437d86527082353c987982): simulator selection, safe-output
 * validation, Maestro invocation shape, failure description. See root
 * THIRD_PARTY_NOTICES.md section 13.
 */

import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { appendFile, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HOST_WEB_PROTOCOL_VERSION } from '../src/loom/client.mjs';

const E2E_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(E2E_DIR, '..');
const REPO_ROOT = path.resolve(E2E_DIR, '..', '..', '..');

const PORT = 3110;
const HOST_URL = `http://127.0.0.1:${PORT}`;
const FIXTURE_IDENTIFIER = 'ios@example.test';
const FIXTURE_PASSWORD = 'ios-screenshot-password';
// Fixture threads agreed with the wave3 mock-host worker (D2 contract).
export const THREAD_SECOND = 'ios-acceptance-02'; // Mock Host - Notes
export const DEEP_LINK_VALID_URL = `loom://thread/${THREAD_SECOND}`;
export const DEEP_LINK_INVALID_URL = 'loom://thread/not/valid';

const MIN_RUNTIME = '16.4';
const VIDEO_GRACE_MS = 10_000;
// 8 minutes: `bootstatus` for a never-booted runtime on macos-26 takes 4–6.
const DEFAULT_BOOT_TIMEOUT_MS = 480_000;
export const BOOT_TIMEOUT_ENV = 'SIM_BOOT_TIMEOUT_MS';

/**
 * The six contract flows (owned by the wave3 flows worker) in run order.
 * `03-oauth` runs last — it expects the signed-in thread list. `required`
 * names the exact screenshots the flow must produce; the flows pass these as
 * literal relative `takeScreenshot:` names and the runner points
 * `--test-output-dir` at `<out>/screenshots`, so Maestro 2.13.0 never sees a
 * path outside its output dir (it rejects those).
 */
const FLOWS = [
  { id: '01-password', file: '01-password.yaml', items: 'I01/I02/I04', chapter: 'I01–I04 password sign-in（模拟 Host）', required: ['I01-sign-in.png', 'I02-password-masked.png', 'I02-list.png', 'I04-list-last.png'] },
  { id: '02-thread', file: '02-thread.yaml', items: 'I05', chapter: 'I05 thread send + reply（模拟 Host）', required: ['I05-thread-reply.png'] },
  { id: '02b-resume', file: '02b-resume.yaml', items: 'I07', chapter: 'I07 background → foreground（模拟 Host）', required: ['I07-resume.png'] },
  { id: '04-deep-link-valid', file: '04-deep-link-valid.yaml', items: 'I06 valid', chapter: null, required: ['I06-valid.png'] },
  { id: '05-deep-link-invalid', file: '05-deep-link-invalid.yaml', items: 'I06 invalid', chapter: null, required: ['I06-invalid.png'] },
  { id: '03-oauth', file: '03-oauth.yaml', items: 'I03', chapter: null, required: ['I03-oauth-list.png'] },
];
/** The exact screenshot filenames the acceptance requires (I01–I09). */
export const REQUIRED_SCREENSHOTS = FLOWS.flatMap((flow) => flow.required);

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in ios-screenshots.test.mjs)
// ---------------------------------------------------------------------------

export function isRunningAsMain(importMetaUrl, argv1 = process.argv[1]) {
  return Boolean(argv1) && importMetaUrl === pathToFileURL(path.resolve(argv1)).href;
}

export function parseArgs(argv) {
  const parsed = {};
  const required = ['app', 'ipa', 'out'];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) throw new Error(`Unknown argument ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq > 2 ? arg.slice(2, eq) : arg.slice(2);
    const value = eq > 2 ? arg.slice(eq + 1) : argv[index + 1];
    if (value === undefined || (eq <= 2 && String(value).startsWith('--'))) throw new Error(`--${key} needs a value`);
    index += eq > 2 ? 0 : 1;
    if (!required.includes(key)) throw new Error(`Unknown argument --${key}`);
    if (!value) throw new Error(`--${key} must not be empty`);
    parsed[key] = value;
  }
  for (const key of required) {
    if (!parsed[key]) throw new Error(`--${key} is required (usage: --app <LOOM.app> --ipa <LOOM-unsigned.ipa> --out <dir>)`);
  }
  return parsed;
}

function toVersionParts(version) {
  return String(version).split('.').map((part) => {
    const n = parseInt(part, 10);
    return Number.isFinite(n) ? n : 0;
  });
}

export function versionCompare(a, b) {
  const left = toVersionParts(a);
  const right = toVersionParts(b);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta !== 0) return delta < 0 ? -1 : 1;
  }
  return 0;
}

export function runtimeVersionFromIdentifier(identifier) {
  const match = /iOS-(\d+)-(\d+)(?:-(\d+))?/.exec(identifier ?? '');
  return match ? match.slice(1).filter(Boolean).join('.') : null;
}

/** iOS 17 first, else the newest runtime >= 16.4; explicit error otherwise. */
export function pickRuntime(runtimes) {
  const available = (runtimes ?? []).filter((r) => r && r.version && r.isAvailable !== false);
  const eligible = available.filter((r) => versionCompare(r.version, MIN_RUNTIME) >= 0);
  if (eligible.length === 0) {
    throw new Error(`No iOS simulator runtime >= ${MIN_RUNTIME} found (available: ${available.map((r) => r.version).join(', ') || 'none'}). Install one with Xcode or \`xcodebuild -downloadPlatform iOS\`.`);
  }
  const seventeens = eligible.filter((r) => toVersionParts(r.version)[0] === 17);
  const pool = seventeens.length > 0 ? seventeens : eligible;
  return [...pool].sort((a, b) => versionCompare(b.version, a.version))[0];
}

/**
 * Exactly one device by exact UDID — never an ambiguous "booted" device.
 * Preference: the pickRuntime() runtime, then an already-booted device
 * (cheaper; the exact UDID is still passed everywhere), then iPhone-named
 * devices, then a deterministic name/udid order.
 */
export function chooseSimulator({ runtimes, devices, requestedUdid } = {}) {
  const versionByRuntime = new Map((runtimes ?? []).map((r) => [r.identifier, r.version]));
  const versionOf = (device) => versionByRuntime.get(device.runtime) ?? runtimeVersionFromIdentifier(device.runtime);
  if (requestedUdid) {
    const device = (devices ?? []).find((d) => d.udid === requestedUdid);
    if (!device) throw new Error(`SIM_UDID ${requestedUdid} does not match any simulator device.`);
    return { udid: device.udid, name: device.name, runtime: device.runtime, version: versionOf(device) ?? '?' };
  }
  const eligible = (devices ?? []).filter((device) => {
    const version = versionOf(device);
    return version && versionCompare(version, MIN_RUNTIME) >= 0;
  });
  if (eligible.length === 0) {
    const listed = (devices ?? []).map((d) => `${d.name} [${versionOf(d) ?? '?'}]`).join(', ') || 'none';
    throw new Error(`No available simulator device with runtime >= ${MIN_RUNTIME} (devices: ${listed}).`);
  }
  const preferred = pickRuntime(runtimes);
  const rank = (device) => [
    versionOf(device) === preferred.version ? 0 : 1,
    device.name.startsWith('iPhone') ? 0 : 1,
    device.state === 'Booted' ? 0 : 1,
  ];
  eligible.sort((a, b) => {
    const left = rank(a);
    const right = rank(b);
    for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return left[index] - right[index];
    return a.name.localeCompare(b.name) || a.udid.localeCompare(b.udid);
  });
  const device = eligible[0];
  return { udid: device.udid, name: device.name, runtime: device.runtime, version: versionOf(device) };
}

/**
 * The `simctl bootstatus` budget in milliseconds: 480_000 by default, and
 * `SIM_BOOT_TIMEOUT_MS` overrides it. A malformed override is an error rather
 * than a silent fallback — a typo must not shrink the budget again.
 */
export function bootTimeoutMs(env = process.env) {
  const raw = String(env?.[BOOT_TIMEOUT_ENV] ?? '').trim();
  if (!raw) return DEFAULT_BOOT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${BOOT_TIMEOUT_ENV} must be a positive whole number of milliseconds, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/** `simctl boot` on a booted (or booting) device is not a failure; anything else is. */
export function isAlreadyBooted(output) {
  return /already booted|current state: Booted/i.test(String(output ?? ''));
}

/**
 * Same safety idea as rakazo's assertSafeOutputDirectory, as a pure claim:
 * --out must not be a filesystem root, the home directory, the repository
 * root, or any ancestor of it.
 */
export function validateOutputDirClaim(resolved, { home, repoRoots = [] } = {}) {
  if (resolved === path.parse(resolved).root) throw new Error(`--out must not be a filesystem root: ${resolved}`);
  if (home && resolved === home) throw new Error(`--out must not be the home directory: ${resolved}`);
  for (const repo of repoRoots) {
    const rel = path.relative(resolved, repo);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) {
      throw new Error(`--out must not be ${repo} or one of its ancestors: ${resolved}`);
    }
  }
  return resolved;
}

/** No destructive deletion: an existing non-empty dir is never cleared. */
export function nextFreshOutputDir(out, { exists = false, isEmpty = true, timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) } = {}) {
  if (!exists || isEmpty) return out;
  return `${out}-run-${timestamp}`;
}

/** The exact variable set the wave3 flows contract defines. */
export function flowVariables({ appId, hostUrl = HOST_URL, fixtureIdentifier, fixturePassword, oauthTicket, outDir }) {
  if (!/^[A-Za-z0-9_.]+$/.test(appId ?? '')) throw new Error(`Suspicious app id: ${appId}`);
  if (!/^[a-f0-9]{64}$/i.test(oauthTicket ?? '')) throw new Error('oauth ticket must be 64 hex characters');
  return {
    APP_ID: appId,
    HOST_URL: hostUrl,
    FIXTURE_IDENTIFIER: fixtureIdentifier,
    FIXTURE_PASSWORD: fixturePassword,
    OUT_DIR: outDir,
    OAUTH_CALLBACK_URL: `${hostUrl}/#login-ticket=${oauthTicket}`,
  };
}

/** I09: exactly 16.4 or 16.1. The caller records the raw value BEFORE this. */
export function checkMinimumOSVersion(value) {
  if (typeof value !== 'string' || !/^\d+(\.\d+)*$/.test(value)) {
    return { ok: false, reason: `missing or malformed MinimumOSVersion: ${String(value)}` };
  }
  const allowed = ['16.4', '16.1'];
  const same = (a, b) => {
    const left = toVersionParts(a);
    const right = toVersionParts(b);
    return left.length === right.length && left.every((n, i) => n === right[i]);
  };
  return allowed.some((version) => same(value, version))
    ? { ok: true }
    : { ok: false, reason: `MinimumOSVersion ${value} is not one of ${allowed.join(' / ')}` };
}

/** Counts file AND directory entries named `_CodeSignature` (empty dirs too). */
export function countCodeSignaturePaths(entries) {
  return entries.filter((entry) => String(entry).split('/').includes('_CodeSignature')).length;
}

export function chapterLine(offsetMs, title) {
  const ms = Math.max(0, Math.floor(offsetMs));
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}.${pad(ms % 1000, 3)} ${title}`;
}

export function chaptersText(milestones) {
  const sorted = [...milestones].sort((a, b) => a.offsetMs - b.offsetMs);
  return `${sorted.map((m) => chapterLine(m.offsetMs, m.title)).join('\n')}\n`;
}

/**
 * Maestro 2.13.0 rejects a `takeScreenshot` target outside `--test-output-dir`
 * ("... is outside --test-output-dir"), so an absolute or variable path fails
 * the run. A safe target is a literal, relative, separator-free basename: no
 * `${VAR}` expansion, no leading `/`, no `..`, no nested directory.
 */
export function isSafeScreenshotTarget(target) {
  const value = String(target ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) return false;
  // Maestro appends `.png` itself, so an explicit extension would double it.
  if (/\.png$/i.test(value)) return false;
  return !value.includes('..') && !value.includes('/') && !value.includes('\\');
}

/** Maestro invocation shape, identical to rakazo's capture() call. */
export function maestroArgs({ udid, flowPath, debugDir, testOutputDir, env }) {
  return [
    '--udid', udid,
    'test',
    '--no-ansi',
    '--flatten-debug-output',
    '--debug-output', debugDir,
    '--test-output-dir', testOutputDir,
    ...Object.entries(env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    flowPath,
  ];
}

export function appIdentityFromExpoConfig(config) {
  const expo = config?.expo ?? {};
  const appId = expo.ios?.bundleIdentifier ?? expo.android?.package;
  const appName = expo.name ?? 'LOOM';
  if (typeof appId !== 'string' || !/^[A-Za-z0-9_.]+$/.test(appId)) {
    throw new Error(`apps/mobile/app.json has no usable iOS bundleIdentifier (found: ${String(appId)})`);
  }
  if (!/^[A-Za-z0-9_]+$/.test(appName)) {
    throw new Error(`apps/mobile/app.json expo.name is not Xcode-safe: ${appName}`);
  }
  return { appId, appName };
}

/** Every indexed item is labelled 模拟 Host; missing evidence says so. */
export function buildIndexText({ appId, sim, present = new Set(), videoNote = '', problems = [] } = {}) {
  const shot = (name) => (present.has(name) ? `screenshots/${name}` : `screenshots/${name} (missing)`);
  const lines = [
    '# wave3 D2 · iOS 截图索引（I01–I09）— 全程模拟 Host',
    '',
    '模拟 Host: http://127.0.0.1:3110 loopback mock（模拟 Host，无真实服务）',
    `App: ${appId}；模拟器: ${sim ? `${sim.name} (${sim.version}, ${sim.udid})` : '未选择'}`,
    '',
    '| 项目 | 内容 | 证据 |',
    '|---|---|---|',
    `| I01 | 登录页（模拟 Host） | ${shot('I01-sign-in.png')} |`,
    `| I02 | 服务器地址 + 密码登录（模拟 Host，密码打码） | ${shot('I02-password-masked.png')}、${shot('I02-list.png')} |`,
    `| I03 | OAuth 同源票据交接（模拟 Host，票据一次性） | ${shot('I03-oauth-list.png')} + receipts/I03-oauth-ticket.txt |`,
    `| I04 | 会话列表至少 3 个会话可滚动（模拟 Host） | ${shot('I04-list-last.png')} |`,
    `| I05 | 会话详情发消息收到回复（模拟 Host） | ${shot('I05-thread-reply.png')} |`,
    `| I06 | 合法 deep link 打开 ${THREAD_SECOND}（模拟 Host） | ${shot('I06-valid.png')} |`,
    `| I06 | 非法 deep link 回首页（模拟 Host；如当前 App 不满足，如实记失败） | ${shot('I06-invalid.png')} |`,
    `| I07 | 后台再回前台不掉登录（模拟 Host） | ${shot('I07-resume.png')} |`,
    '| I08 | 小组件（模拟 Host，尽力而为） | receipts/I08-widget-check.txt（.appex 存在证据回退） |',
    '| I09 | IPA 包信息校验 | receipts/I09-ipa-check.txt |',
    '',
    `录屏: videos/I_flow.mp4 + videos/I_flow.chapters.txt（${videoNote || 'simctl h264 录屏'}）`,
    `夹具: ${FIXTURE_IDENTIFIER}；会话 ios-acceptance-01 'Mock Host - Planning' / ${THREAD_SECOND} 'Mock Host - Notes' / ios-acceptance-12 'Mock Host - Archive'；发送 'Hello from iOS' → 'Mock Host reply: Hello from iOS'（模拟 Host）`,
    `问题清单: ${problems.length ? problems.join('; ') : '无'}`,
    '',
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

function exec(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: opts.timeout, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function pushTail(tail, chunk) {
  tail.push(chunk);
  while (tail.length > 0 && tail.join('').length > 8_000) tail.shift();
}

/** Run a child with stdout/stderr appended to a log file; keep a small tail.
 * Exported for the spawn smoke test; the child inherits `process.env`.
 * `timeoutMs` stops an overrunning child (SIGTERM, then SIGKILL after 5 s) and
 * rejects with the logged tail, so a timed-out `simctl bootstatus` still reports
 * every line it printed, on stdout and stderr alike. The rejection deliberately
 * carries only that tail: a caller that needs the whole log awaits the returned
 * `log` stream and reads `logPath` back (`startSimulator` does exactly that). */
export function spawnLogged(cmd, args, { logPath, group = false, timeoutMs } = {}) {
  const log = createWriteStream(logPath);
  // `detached` puts maestro/xcrun in their own process group so the signal
  // handler can stop everything they spawned, not just the top process.
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: group });
  const tail = [];
  // A non-detached child is not a process-group leader: signalling `-pid` could
  // reach an unrelated group, so it only ever gets its own pid.
  const stopChild = (signal) => {
    try {
      if (group && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch { /* already gone */ }
  };
  let timedOut = false;
  let killer = null;
  const timer = timeoutMs ? setTimeout(() => {
    timedOut = true;
    const note = `\n[runner] ${cmd} exceeded ${timeoutMs}ms — stopping it now\n`;
    log.write(note);
    pushTail(tail, note);
    stopChild('SIGTERM');
    killer = setTimeout(() => stopChild('SIGKILL'), 5_000);
  }, timeoutMs) : null;
  child.stdout?.on('data', (chunk) => { log.write(chunk); pushTail(tail, chunk); });
  child.stderr?.on('data', (chunk) => { log.write(chunk); pushTail(tail, chunk); });
  const done = new Promise((resolve, reject) => {
    const stopTimers = () => {
      if (timer) clearTimeout(timer);
      if (killer) clearTimeout(killer);
    };
    child.on('error', (error) => { stopTimers(); log.end(); reject(error); });
    child.on('close', (code) => {
      stopTimers();
      log.end();
      const detail = tail.join('').slice(-2_000);
      if (timedOut) reject(new Error(`${cmd} timed out after ${timeoutMs}ms; see ${logPath}\n${detail}`));
      else if (code === 0) resolve({ code });
      else reject(new Error(`${cmd} exited with ${code}; see ${logPath}\n${detail}`));
    });
  });
  return { child, done, logPath, log };
}

/** Kill the child's whole process group (maestro spawns helpers of its own). */
function killTree(child) {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch { /* already gone */ }
}

function exitWithin(child, ms) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), ms);
    child.once('exit', () => { clearTimeout(timer); resolve(true); });
  });
}

/** Recording stops on SIGINT with a bounded wait; SIGKILL only as last resort. */
async function stopRecording(child, graceMs = 10_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return 'already-stopped';
  child.kill('SIGINT');
  if (await exitWithin(child, graceMs)) return 'sigint';
  child.kill('SIGKILL');
  await exitWithin(child, 5_000);
  return 'sigkill';
}

// ---------------------------------------------------------------------------
// Filesystem / artifact helpers
// ---------------------------------------------------------------------------

async function dirIsEmpty(dir) {
  try {
    return (await readdir(dir)).length === 0;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

async function resolveOutputPath(dir) {
  try {
    return await realpath(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(await resolveOutputPath(path.dirname(dir)), path.basename(dir));
  }
}

/** Relative paths of every file AND directory below `dir` (posix-style). */
async function relativeEntries(dir, base = dir) {
  const found = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const rel = path.relative(base, path.join(dir, entry.name)).split(path.sep).join('/');
    found.push(rel);
    if (entry.isDirectory()) found.push(...(await relativeEntries(path.join(dir, entry.name), base)));
  }
  return found;
}

async function statSize(file) {
  return stat(file).then((s) => s.size, () => 0);
}

async function lstatOrNull(file) {
  try {
    return await lstat(file);
  } catch {
    return null;
  }
}

/** A regular, non-empty file. `lstat` means a symlink never counts as one. */
async function isPositiveRegularFile(file) {
  const info = await lstatOrNull(file);
  return Boolean(info?.isFile()) && info.size > 0;
}

/**
 * Positive regular files directly inside a directory named exactly
 * `takeScreenshot`, anywhere below the current flow's Maestro debug dir. That
 * exact parent is the whole contract: CI 47274736677 put the shots in
 * `debug/<flow name>/takeScreenshot/` instead of `--test-output-dir`. Directory
 * and file symlinks are never followed, so a link cannot contribute another
 * flow's or an old run's evidence.
 */
async function takeScreenshotFiles(debugDir) {
  const found = [];
  // The debug root itself must be a real directory, not a link to one.
  const root = await lstatOrNull(debugDir);
  if (!root?.isDirectory()) return found;
  const visit = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (path.basename(dir) === 'takeScreenshot' && await isPositiveRegularFile(full)) found.push(full);
    }
  };
  await visit(debugDir);
  return found;
}

/**
 * Every `required` screenshot of the flow must be a regular, non-empty file at
 * exactly `<out>/screenshots/<name>` before the flow counts as complete. An
 * existing direct shot always wins (the direct `--test-output-dir` layout), so
 * the debug scan is lazy and cached: a flow whose direct shots are all valid
 * never reads its debug dir. When Maestro 2.13.0 writes a missing shot to
 * `<workDir>/debug/<flow name>/takeScreenshot/<name>` instead, that ONE nested
 * file is copied into place — copy, never move, so the debug dir keeps the
 * original evidence. Only the current flow's debug dir is searched, only under
 * a parent named exactly `takeScreenshot`, and only an exact basename match
 * counts; `step-*.png` diagnostics and arbitrary nesting never do. Two
 * candidates for one name are refused instead of first-picked. The supplied
 * `shotsDir` (always) and `workDir` (once the fallback is needed) must be real
 * directories: a symlinked or junctioned scope root is rejected, not traversed.
 * Anything still missing is reported with both dirs' contents (the old
 * behaviour only noticed at the very end of a long macOS run).
 */
export async function collectRequiredShots({ shotsDir, names, workDir }) {
  const shotsRoot = await lstatOrNull(shotsDir);
  if (!shotsRoot?.isDirectory()) {
    throw new Error(`screenshots dir must be a real directory (missing, file or symlink): ${shotsDir}`);
  }
  let debugShots;
  const scanDebugShots = async () => {
    if (debugShots) return debugShots;
    const workRoot = await lstatOrNull(workDir);
    if (!workRoot?.isDirectory()) {
      throw new Error(`flow work dir must be a real directory (missing, file or symlink): ${workDir}`);
    }
    debugShots = await takeScreenshotFiles(path.join(workDir, 'debug'));
    return debugShots;
  };
  const debugDir = path.join(workDir, 'debug');
  const missing = [];
  for (const name of names) {
    const target = path.join(shotsDir, name);
    if (await isPositiveRegularFile(target)) continue;
    const candidates = (await scanDebugShots()).filter((file) => path.basename(file) === name);
    if (candidates.length === 0) {
      missing.push(name);
      continue;
    }
    if (candidates.length > 1) {
      throw new Error(`ambiguous takeScreenshot output for ${name} in ${debugDir}: ${candidates.join(', ')} — refusing to pick one; remove the stale duplicate and rerun the flow`);
    }
    if ((await lstatOrNull(target))?.isSymbolicLink()) {
      throw new Error(`refusing to copy ${candidates[0]} over symlink ${target}`);
    }
    await copyFile(candidates[0], target);
  }
  if (missing.length > 0) {
    const present = [];
    for await (const file of walkFiles(shotsDir)) present.push(path.relative(shotsDir, file));
    const debugFound = (debugShots ?? []).map((file) => path.relative(debugDir, file));
    throw new Error(`takeScreenshot output missing or empty in ${shotsDir}: ${missing.join(', ')} (present: ${present.join(', ') || 'none'}; takeScreenshot files in ${debugDir}: ${debugFound.join(', ') || 'none'})`);
  }
  return names;
}

async function assertSimulatorApp(appPath, appName) {
  if (path.basename(appPath) !== `${appName}.app`) {
    throw new Error(`--app must be the simulator product ${appName}.app, got ${path.basename(appPath)}`);
  }
  await stat(path.join(appPath, 'Info.plist'));
  const plugIns = path.join(appPath, 'PlugIns');
  const appex = (await readdir(plugIns).catch(() => [])).filter((name) => name.endsWith('.appex'));
  if (appex.length === 0) throw new Error(`--app has no embedded widget: ${plugIns}/*.appex is missing`);
  for (const name of appex) await stat(path.join(plugIns, name, 'Info.plist'));
  return appex;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

async function listSimulators() {
  const runtimesJson = JSON.parse((await exec('xcrun', ['simctl', 'list', 'runtimes', '-j'])).stdout);
  const devicesJson = JSON.parse((await exec('xcrun', ['simctl', 'list', 'devices', 'available', '-j'])).stdout);
  const runtimes = (runtimesJson.runtimes ?? [])
    .filter((r) => /iOS/i.test(r.identifier ?? r.name ?? ''))
    .map((r) => ({ identifier: r.identifier, version: r.version, name: r.name, isAvailable: r.isAvailable }));
  const devices = Object.entries(devicesJson.devices ?? {}).flatMap(([runtime, list]) =>
    (list ?? []).filter((d) => d.isAvailable !== false).map((d) => ({ udid: d.udid, name: d.name, state: d.state, runtime })));
  return { runtimes, devices };
}

async function simctlBoot(udid) {
  try {
    await exec('xcrun', ['simctl', 'boot', udid], { timeout: 120_000 });
    return true;
  } catch (error) {
    if (!isAlreadyBooted(`${String(error.stderr ?? '')}\n${String(error.message ?? '')}`)) throw error;
    return false;
  }
}

/**
 * Boot `udid` and wait for it, streaming `bootstatus` into `logs/sim-boot.log`
 * (the retry uses `logs/sim-boot-retry.log`). `-b` stays because bootstatus is
 * then also the safety net if the explicit `simctl boot` lost a race. A failed
 * wait keeps the whole log, adds `simctl list devices` output and is retried
 * once after a clean `simctl shutdown` — the CoreSimulator state a plain retry
 * does not clear. Every later step uses the SAME exact UDID.
 */
async function startSimulator(udid, { logsDir, timeoutMs }) {
  const failures = [];
  for (const attempt of [1, 2]) {
    const logPath = path.join(logsDir, attempt === 1 ? 'sim-boot.log' : 'sim-boot-retry.log');
    try {
      const weBooted = await simctlBoot(udid);
      const invocation = spawnLogged('xcrun', ['simctl', 'bootstatus', udid, '-b'], { logPath, timeoutMs });
      try {
        await invocation.done;
      } catch (error) {
        // The rejection only carries the last ~2 kB of the child's output; a cold
        // boot explains itself over minutes, so wait for the log to flush and put
        // ALL of it into the failure instead of a tail. The flush is bounded (5 s)
        // so a stuck write cannot outlive the failure either.
        const flushed = finished(invocation.log).catch(() => { /* read whatever landed */ });
        const deadline = new Promise((resolve) => { setTimeout(resolve, 5_000).unref(); });
        await Promise.race([flushed, deadline]);
        const complete = await readFile(logPath, 'utf8').catch(() => '');
        throw new Error(`${error.message}\n--- ${path.basename(logPath)} (complete) ---\n${complete.trimEnd()}`);
      }
      return { weBooted, logPath, attempt };
    } catch (error) {
      failures.push(`attempt ${attempt} — ${error.message}`);
      await exec('xcrun', ['simctl', 'shutdown', udid], { timeout: 120_000 }).catch(() => { /* nothing to shut down */ });
    }
  }
  // Diagnostics must never outlive the failure: a wedged CoreSimulatorService is
  // exactly the case that reaches this line, so the dump is bounded too.
  const devices = await exec('xcrun', ['simctl', 'list', 'devices', 'available'], { timeout: 30_000 })
    .then((result) => result.stdout.trim(), (error) => `simctl diagnostics unavailable (${error.message.split('\n')[0]})`);
  throw new Error(`${udid} did not finish booting (2 attempts, ${timeoutMs}ms each):\n${failures.join('\n')}\nsimctl list devices available:\n${devices}`);
}

/** Import the mock worker's module (contract: apps/mobile/e2e/mock-host.mjs). */
async function startMockHost() {
  let module;
  try {
    module = await import('./mock-host.mjs');
  } catch (error) {
    throw new Error(`mock-host.mjs not found or not importable next to run-ios-screenshots.mjs (wave3 mock worker owns it): ${error.message}`);
  }
  if (typeof module.startMockHost !== 'function') {
    throw new Error('mock-host.mjs must export an async startMockHost({ port }) (wave3 D2 contract)');
  }
  const host = await module.startMockHost({ port: PORT });
  if (typeof host?.receipts !== 'function' || typeof host?.close !== 'function') {
    throw new Error('startMockHost() must return { url, receipts(), close() } (wave3 D2 contract)');
  }
  if (typeof module.FIXTURE?.oauthTicket !== 'string') {
    throw new Error('mock-host.mjs must export FIXTURE with a string oauthTicket (wave3 D2 contract)');
  }
  return { ...host, FIXTURE: module.FIXTURE };
}

/** Adapted from rakazo's describeFailure: failing step + last screenshot. */
async function describeFailure(workDir) {
  let step = '';
  let screen = '';
  for await (const file of walkFiles(workDir)) {
    const name = path.basename(file);
    if (name === 'commands.json') {
      // A crashed run can leave this file cut short; the screenshot still helps.
      const commands = await readFile(file, 'utf8').then(JSON.parse).catch(() => []);
      const failed = commands.find((entry) => entry?.metadata?.status === 'FAILED');
      if (failed) step = `${Object.keys(failed.command ?? {})[0] ?? 'step'}: ${failed.metadata?.error?.message ?? 'failed'}`;
    } else if (name.startsWith('step-') && name.endsWith('.png') && file > screen) {
      screen = file;
    }
  }
  return [step || 'flow failed', screen && `last screen: ${screen}`].filter(Boolean).join('\n');
}

async function* walkFiles(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkFiles(full);
    else if (entry.isFile()) yield full;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { appId, appName } = appIdentityFromExpoConfig(JSON.parse(await readFile(path.join(APP_DIR, 'app.json'), 'utf8')));
  const appPath = path.resolve(args.app);
  const ipaPath = path.resolve(args.ipa);

  const appex = await assertSimulatorApp(appPath, appName);
  await stat(ipaPath);

  const home = await realpath(homedir());
  const repoRoot = await realpath(REPO_ROOT);
  const claim = validateOutputDirClaim(await resolveOutputPath(path.resolve(args.out)), { home, repoRoots: [repoRoot] });
  const outDir = nextFreshOutputDir(claim, {
    exists: await stat(claim).then(() => true, () => false),
    isEmpty: await dirIsEmpty(claim),
  });
  await mkdir(path.join(outDir, 'receipts'), { recursive: true });
  await mkdir(path.join(outDir, 'screenshots'), { recursive: true });
  await mkdir(path.join(outDir, 'videos'), { recursive: true });
  await mkdir(path.join(outDir, 'logs'), { recursive: true });
  const workDir = path.join(outDir, 'work');
  await mkdir(workDir, { recursive: true });

  const journal = [];
  const milestones = [];
  const flowResults = [];
  const maestroChildren = new Set();
  const startedAt = new Date();
  let recording = null;
  let mock = null;
  let sim = null;
  let weBooted = false;
  let stepFailed = false;

  const signal = (code) => {
    for (const child of maestroChildren) killTree(child);
    recording?.child?.kill('SIGINT');
    const force = setTimeout(() => process.exit(code), 2_000);
    if (typeof force.unref === 'function') force.unref();
  };
  process.on('SIGINT', () => signal(130));
  process.on('SIGTERM', () => signal(130));

  const step = async (name, fn) => {
    try {
      const detail = await fn();
      journal.push(`ok    ${name}${detail ? ` — ${detail}` : ''}`);
      console.log(`[ok] ${name}`);
      return detail;
    } catch (error) {
      journal.push(`FAIL  ${name} — ${error.message}`);
      console.error(`[FAIL] ${name}: ${error.message}`);
      throw error;
    }
  };

  const runFlow = (flow) => step(`maestro ${flow.file}`, async () => {
    const work = path.join(workDir, 'maestro', flow.id);
    const debugDir = path.join(work, 'debug');
    const shotsDir = path.join(outDir, 'screenshots');
    await mkdir(debugDir, { recursive: true });
    if (flow.chapter && recording) milestones.push({ offsetMs: Date.now() - recording.startedAt, title: flow.chapter });
    const invocation = spawnLogged('maestro', maestroArgs({
      udid: sim.udid,
      flowPath: path.join(E2E_DIR, 'flows', flow.file),
      debugDir,
      testOutputDir: shotsDir,
      env: flow.variables,
    }), { logPath: path.join(outDir, 'logs', `${flow.id}.log`), group: true });
    maestroChildren.add(invocation.child);
    try {
      await invocation.done;
    } catch (error) {
      error.message = `${error.message}\n${await describeFailure(work)}`;
      throw error;
    } finally {
      maestroChildren.delete(invocation.child);
    }
    const shots = await collectRequiredShots({ shotsDir, names: flow.required, workDir: work });
    flowResults.push({ id: flow.id, file: flow.file, shots });
    return `${shots.length} screenshot(s) present`;
  });

  const finalizeRecording = async () => {
    if (!recording || recording.finalized) return;
    recording.finalized = true;
    const stopKind = await stopRecording(recording.child);
    await recording.done.catch(() => { /* the SIGINT exit is expected */ });
    journal.push(`${stopKind === 'sigint' || stopKind === 'already-stopped' ? 'ok  ' : 'warn'} recording stopped (${stopKind})`);
    const finalPath = path.join(outDir, 'videos', 'I_flow.mp4');
    let ffmpegReady = true;
    try {
      await exec('ffmpeg', ['-version'], { timeout: 20_000 });
    } catch {
      ffmpegReady = false;
    }
    if (ffmpegReady) {
      try {
        await exec('ffmpeg', ['-y', '-i', recording.rawPath, '-c', 'copy', finalPath], { timeout: 300_000 });
        await rm(recording.rawPath, { force: true });
        recording.note = 'ffmpeg remux (-c copy) of the simctl h264 recording';
      } catch (error) {
        await rename(recording.rawPath, finalPath).catch(() => {});
        recording.note = `ffmpeg remux failed, raw mp4 kept as-is (${error.message.split('\n')[0]})`;
      }
    } else {
      await rename(recording.rawPath, finalPath).catch(() => {});
      recording.note = 'ffmpeg not on PATH — raw simctl h264 mp4 kept as-is';
    }
    milestones.push({ offsetMs: Date.now() - recording.startedAt, title: 'recording stop（模拟 Host）' });
    await writeFile(path.join(outDir, 'videos', 'I_flow.chapters.txt'), chaptersText(milestones));
  };

  try {
    sim = await step('choose simulator (exact UDID, receipt first)', async () => {
      const { runtimes, devices } = await listSimulators();
      const chosen = chooseSimulator({ runtimes, devices, requestedUdid: process.env.SIM_UDID?.trim() || undefined });
      const lines = [
        'I-sim-runtime — chosen simulator for the wave3 D2 capture（模拟 Host）',
        `udid: ${chosen.udid}`,
        `device: ${chosen.name} [runtime ${chosen.runtime} ${chosen.version}]`,
        `app: ${appId} (${appName}.app)`,
        `requested SIM_UDID: ${process.env.SIM_UDID?.trim() || '(unset)'}`,
        'iOS runtimes seen (version — identifier):',
        ...runtimes.map((r) => `  ${r.version} — ${r.identifier}${r.isAvailable === false ? ' (unavailable)' : ''}`),
        `generated: ${new Date().toISOString()}`,
      ];
      await writeFile(path.join(outDir, 'receipts', 'I-sim-runtime.txt'), `${lines.join('\n')}\n`);
      return chosen;
    });

    // Independent of the flows AND of the simulator, so both receipts survive a
    // failed or slow boot (a cold iOS 26 runtime needs minutes on macos-26).
    await step('I08 widget .appex evidence (accepted fallback)', async () => {
      const lines = [
        'I08 — widget evidence（模拟 Host run；.appex 存在证据是验收接受的回退形式）',
        `app bundle: ${appPath}`,
        `embedded extensions: ${appex.join(', ')}`,
        ...appex.map((name) => `  PlugIns/${name}/Info.plist present`),
        'widget screen capture: not attempted — no widget flow ships in this acceptance; the .appex receipt is the contract fallback',
        `generated: ${new Date().toISOString()}`,
      ];
      await writeFile(path.join(outDir, 'receipts', 'I08-widget-check.txt'), `${lines.join('\n')}\n`);
      return appex.join(', ');
    });

    // Independent of the flows and of the simulator too: it only unpacks --ipa.
    await step('I09 IPA artifact check (record, then enforce)', async () => {
      const unpack = path.join(workDir, 'ipa-unpack');
      await exec('unzip', ['-q', ipaPath, '-d', unpack], { timeout: 300_000 });
      const payloadDir = path.join(unpack, 'Payload');
      const apps = (await readdir(payloadDir)).filter((name) => name.endsWith('.app'));
      if (apps.length !== 1 || apps[0] !== `${appName}.app`) {
        throw new Error(`IPA Payload must contain exactly one ${appName}.app, found: ${apps.join(', ') || 'none'}`);
      }
      const appDir = path.join(payloadDir, apps[0]);
      // Record EVERYTHING before enforcing — a failing I09 still leaves its receipt.
      const rawApp = (await exec('plutil', ['-extract', 'MinimumOSVersion', 'raw', path.join(appDir, 'Info.plist')])).stdout.trim();
      const entries = await relativeEntries(appDir);
      const appexPlists = entries.filter((entry) => /^PlugIns\/[^/]+\.appex\/Info\.plist$/.test(entry));
      const rawWidgets = [];
      for (const plist of appexPlists) {
        rawWidgets.push(`${plist}: ${(await exec('plutil', ['-extract', 'MinimumOSVersion', 'raw', path.join(appDir, plist)])).stdout.trim()}`);
      }
      const codeSignatureEntries = countCodeSignaturePaths(entries);
      const sha256 = (await exec('shasum', ['-a', '256', ipaPath])).stdout.trim().split(/\s+/)[0];
      const sumsPath = path.join(path.dirname(ipaPath), 'SHA256SUMS');
      let sumsCrossCheck = { state: 'absent', detail: 'no adjacent SHA256SUMS file (local run)' };
      try {
        const sums = await readFile(sumsPath, 'utf8');
        const match = new RegExp(`([0-9a-fA-F]{64})\\s+\\*?${appName}-unsigned\\.ipa\\s*$`, 'm').exec(sums);
        if (!match) sumsCrossCheck = { state: 'no-line', detail: 'SHA256SUMS has no line for the IPA' };
        else if (match[1].toLowerCase() === sha256.toLowerCase()) sumsCrossCheck = { state: 'match', detail: `match (${match[1].toLowerCase()})` };
        else sumsCrossCheck = { state: 'mismatch', detail: `MISMATCH (SHA256SUMS says ${match[1].toLowerCase()})` };
      } catch { /* absent is fine for local runs */ }
      const ipaBytes = (await stat(ipaPath)).size;
      const lines = [
        'I09 — IPA artifact check（模拟 Host run；bundle 绝不为了通过而被改动）',
        `ipa: ${ipaPath} (${ipaBytes} bytes)`,
        `payload: Payload/${appName}.app`,
        `sha256: ${sha256}`,
        `SHA256SUMS cross-check: ${sumsCrossCheck.detail}`,
        `MinimumOSVersion app (raw, recorded before validation): ${rawApp}`,
        ...rawWidgets.map((line) => `MinimumOSVersion widget (raw): ${line}`),
        `_CodeSignature entries (files and dirs): ${codeSignatureEntries}`,
        `embedded extensions: ${appexPlists.join(', ') || 'none'}`,
        `generated: ${new Date().toISOString()}`,
      ];
      await writeFile(path.join(outDir, 'receipts', 'I09-ipa-check.txt'), `${lines.join('\n')}\n`);
      // Artifact GATE only: a wrong MinimumOSVersion or a stray signature must
      // not prevent the rest of the capture — the receipt is already written,
      // so mark the run failed and keep going (final verdict stays FAILED).
      // Only errors up to this point (unzip/plutil) abort the run.
      try {
        const mos = checkMinimumOSVersion(rawApp);
        if (!mos.ok) throw new Error(`I09: ${mos.reason} (recorded in receipts/I09-ipa-check.txt; bundle not altered)`);
        for (const line of rawWidgets) {
          const value = line.split(': ').pop();
          const widgetMos = checkMinimumOSVersion(value);
          if (!widgetMos.ok) throw new Error(`I09: widget ${widgetMos.reason} (recorded; bundle not altered)`);
        }
        if (codeSignatureEntries !== 0) throw new Error(`I09: expected 0 _CodeSignature entries, found ${codeSignatureEntries} (recorded; bundle not altered)`);
        if (sumsCrossCheck.state === 'mismatch') throw new Error(`I09: SHA256SUMS cross-check failed: ${sumsCrossCheck.detail}`);
        if (sumsCrossCheck.state === 'no-line') journal.push(`warn  I09: ${sumsCrossCheck.detail}`);
      } catch (error) {
        stepFailed = true;
        journal.push(`FAIL  I09 artifact gate — ${error.message}`);
        console.error(`[FAIL] I09 artifact gate: ${error.message}`);
        return `receipt recorded; artifact gate FAILED — capture continues (${error.message.split('\n')[0]})`;
      }
      return `sha256=${sha256.slice(0, 12)}… MinimumOSVersion=${rawApp} _CodeSignature=${codeSignatureEntries}`;
    });

    // The one simulator wait. Its UDID is the UDID chosen above; the I08/I09
    // receipts are already on disk, so even a failed boot leaves them behind.
    await step('boot simulator (exact UDID, logged bootstatus)', async () => {
      const timeoutMs = bootTimeoutMs();
      const startedAt = Date.now();
      const boot = await startSimulator(sim.udid, { logsDir: path.join(outDir, 'logs'), timeoutMs });
      weBooted = boot.weBooted;
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      await appendFile(
        path.join(outDir, 'receipts', 'I-sim-runtime.txt'),
        `boot: ok after ${seconds}s (attempt ${boot.attempt}/2, ${timeoutMs}ms budget per attempt, ${boot.weBooted ? 'booted by this run' : 'was already booted'}; log ${path.relative(outDir, boot.logPath)})\n`,
      );
      return `${sim.name} ${sim.udid} ready in ${seconds}s (attempt ${boot.attempt}/2)`;
    });

    await step('install + launch app', async () => {
      await exec('xcrun', ['simctl', 'install', sim.udid, appPath], { timeout: 300_000 });
      await exec('xcrun', ['simctl', 'launch', sim.udid, appId]);
      return appId;
    });

    mock = await step('start 模拟 Host (mock, port 3110)', () => startMockHost());
    const variables = flowVariables({
      appId,
      hostUrl: HOST_URL,
      fixtureIdentifier: FIXTURE_IDENTIFIER,
      fixturePassword: FIXTURE_PASSWORD,
      oauthTicket: mock.FIXTURE.oauthTicket,
      outDir,
    });
    if (mock.oauthCallbackUrl !== variables.OAUTH_CALLBACK_URL) {
      throw new Error(`mock host callback ${mock.oauthCallbackUrl} does not match the runner-built ${variables.OAUTH_CALLBACK_URL} (same-origin binding is part of the contract)`);
    }
    for (const flow of FLOWS) flow.variables = variables;
    journal.push(`ok    flow variables: ${Object.keys(variables).join(', ')}`);

    recording = await step('start screen recording', () => {
      const rawPath = path.join(workDir, 'I_flow-raw.mp4');
      const { child, done } = spawnLogged(
        'xcrun',
        ['simctl', 'io', sim.udid, 'recordVideo', '--codec', 'h264', '--force', rawPath],
        { logPath: path.join(outDir, 'logs', 'recordVideo.log') },
      );
      done.catch(() => { /* reaped by finalizeRecording; never unhandled */ });
      milestones.push({ offsetMs: 0, title: 'wave3 D2 iOS capture start（模拟 Host）' });
      return { child, done, rawPath, startedAt: Date.now(), finalized: false, note: '' };
    });

    // Recording spans I01 → I05 → I07 (the three recorded flows, in order).
    await runFlow(FLOWS[0]);
    await runFlow(FLOWS[1]);
    await runFlow(FLOWS[2]);
    await step('stop recording → videos/I_flow.mp4 + chapters', finalizeRecording);

    await step('I06 deep links (runner-driven openurl)', async () => {
      await exec('xcrun', ['simctl', 'openurl', sim.udid, DEEP_LINK_VALID_URL]);
      journal.push(`ok    openurl ${DEEP_LINK_VALID_URL} (second fixture thread ${THREAD_SECOND})`);
      await runFlow(FLOWS[3]);
      await exec('xcrun', ['simctl', 'openurl', sim.udid, DEEP_LINK_INVALID_URL]);
      journal.push(`ok    openurl ${DEEP_LINK_INVALID_URL} (invalid, opened from the Notes detail screen 04 left)`);
      await runFlow(FLOWS[4]);
      return 'valid + invalid captured';
    });

    await step('I03 ticket consumed once + replay refused (runner check)', async () => {
      await runFlow(FLOWS[5]);
      const receipts = mock.receipts();
      if (receipts.oauthRedemptions !== 1) {
        throw new Error(`the UI must consume the predefined OAuth ticket exactly once, mock receipts report oauthRedemptions=${String(receipts.oauthRedemptions)}`);
      }
      // The flow does not assert the replay; the runner does, on the wire API:
      // the same ticket POSTed again must be refused with HTTP 401.
      const replay = await fetch(`${HOST_URL}/api/v1/login-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ protocolVersion: HOST_WEB_PROTOCOL_VERSION, ticket: mock.FIXTURE.oauthTicket }),
      });
      const replayBody = await replay.json().catch(() => ({}));
      if (replay.status !== 401) throw new Error(`the replayed ticket must be refused with HTTP 401, got ${replay.status}`);
      const after = mock.receipts();
      if (after.oauthRedemptions !== 1) throw new Error(`redemption count changed after the replay: ${after.oauthRedemptions}`);
      const lines = [
        'I03 — OAuth same-origin ticket handoff（模拟 Host）',
        'oauth_ticket: (redacted — mock fixture, 64 hex; never printed)',
        `oauth_redemptions: ${receipts.oauthRedemptions} — the UI consumed the predefined ticket exactly once`,
        `replay: POST ${HOST_URL}/api/v1/login-ticket (protocolVersion ${HOST_WEB_PROTOCOL_VERSION}) → HTTP ${replay.status} (${replayBody?.error?.code ?? replayBody?.code ?? 'no code'})`,
        `redemptions after replay: ${after.oauthRedemptions}`,
        `rejected ticket attempts: ${after.rejectedTicketAttempts}`,
        `host receipts: ${JSON.stringify(after)}`,
        `generated: ${new Date().toISOString()}`,
      ];
      await writeFile(path.join(outDir, 'receipts', 'I03-oauth-ticket.txt'), `${lines.join('\n')}\n`);
      return `redemptions=1, replay HTTP ${replay.status}`;
    });
  } catch (error) {
    stepFailed = true;
    journal.push(`FAIL  run aborted — ${error.message}`);
    console.error(`[FAIL] run aborted: ${error.message}`);
  } finally {
    try { await finalizeRecording(); } catch (error) { journal.push(`warn  recording finalize: ${error.message.split('\n')[0]}`); }
    if (mock) {
      try { await mock.close(); journal.push('ok    模拟 Host closed'); } catch (error) { journal.push(`warn  mock host close: ${error.message}`); }
    }
    if (sim?.udid && weBooted) await exec('xcrun', ['simctl', 'shutdown', sim.udid]).catch(() => {});
  }

  // Output validation first, THEN the final verdict — the status receipt must
  // never claim GREEN when the validation below fails.
  const problems = [];
  for (const flow of FLOWS) {
    if (!flowResults.some((r) => r.id === flow.id)) problems.push(`flow ${flow.file} never completed (see logs/${flow.id}.log)`);
  }
  const present = new Set();
  for (const name of REQUIRED_SCREENSHOTS) {
    const ok = await stat(path.join(outDir, 'screenshots', name)).then((s) => s.size > 0, () => false);
    if (ok) present.add(name);
    else problems.push(`screenshots/${name} missing or empty`);
  }
  for (const receipt of ['I-sim-runtime.txt', 'I03-oauth-ticket.txt', 'I08-widget-check.txt', 'I09-ipa-check.txt']) {
    if (!(await stat(path.join(outDir, 'receipts', receipt)).then((s) => s.size > 0, () => false))) problems.push(`receipts/${receipt} missing or empty`);
  }
  const videoBytes = await statSize(path.join(outDir, 'videos', 'I_flow.mp4'));
  if (videoBytes <= 0) problems.push('videos/I_flow.mp4 missing or empty');
  const chaptersBytes = await statSize(path.join(outDir, 'videos', 'I_flow.chapters.txt'));
  if (chaptersBytes <= 0) problems.push('videos/I_flow.chapters.txt missing or empty');

  const verdict = stepFailed || problems.length > 0 ? 'FAILED' : 'GREEN';
  const i09 = await readFile(path.join(outDir, 'receipts', 'I09-ipa-check.txt'), 'utf8').catch(() => '');
  const manifest = {
    run: 'wave3 D2 iOS capture — I01–I09（模拟 Host）',
    simulated: true,
    host: `${HOST_URL} loopback mock（模拟 Host）`,
    app_id: appId,
    sim,
    flows: flowResults,
    receipts: ['I-sim-runtime.txt', 'I03-oauth-ticket.txt', 'I08-widget-check.txt', 'I09-ipa-check.txt', 'I-run-status.txt'],
    video: { file: 'videos/I_flow.mp4', bytes: videoBytes, chapters: 'videos/I_flow.chapters.txt', note: recording?.note ?? '' },
    i09_receipt: i09.split('\n').filter((line) => /sha256|MinimumOSVersion|_CodeSignature/.test(line)),
    steps: journal,
    problems,
    verdict,
  };
  await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(outDir, 'index.md'), buildIndexText({ appId, sim, present, videoNote: recording?.note ?? '', problems }));
  const statusLines = [
    `wave3 D2 iOS capture status（模拟 Host）— ${verdict}`,
    `started: ${startedAt.toISOString()}`,
    `finished: ${new Date().toISOString()}`,
    `out: ${outDir}`,
    '',
    ...journal,
    '',
    ...(problems.length > 0 ? ['missing outputs:', ...problems.map((p) => `  - ${p}`)] : ['all required outputs present']),
  ];
  await writeFile(path.join(outDir, 'receipts', 'I-run-status.txt'), `${statusLines.join('\n')}\n`);
  for (const line of statusLines) console.log(line);
  process.exitCode = verdict === 'FAILED' ? 1 : 0;
}

if (isRunningAsMain(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exit(1);
  });
}
