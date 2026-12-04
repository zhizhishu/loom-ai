// T22c: dispatch a Run through the real (vendored) cospan job protocol.
//
// Owner of the contract: `LOOM-ACCEPTANCE` §4 T22c — "Codex、DSH 各一次 Run 经 cospan
// worker：observe ≤8 KiB 有进度，result 回收，continue 续同一会话，cancel 能停；改动文件差异
// 写进 Core 证据". This file owns the device side of that scenario: it drives the exact
// cospan CLI copy vendored in `third-party/cospan` (MIT, pinned in
// THIRD_PARTY_NOTICES.md §13) and asserts the job protocol, the native argv it builds
// for each target, the bounded observe/result payloads, the real working-tree diff and
// the session-id continuity of `continue`.
//
// Boundary — what is real and what is a fixture:
// * real: the vendored `bin/cospan.mjs` CLI, its detached worker, `state.json`,
//   `job-store` / `envelope` / `observation` / `process-tree` code paths, `git`, `ps`
//   and the temp Git workspace;
// * fixture: the `codex` / `dsh` executables. They are local mock executables that
//   speak each target's documented NDJSON dialect (`src/drivers/codex.mjs`,
//   `src/drivers/dsh.mjs`), record the argv/prompt/env they received, and finish only
//   when the test releases them — the only "live processes" this suite allows.
// * not proven here: a real model answer, a real `codex`/`dsh` binary, Core-side
//   evidence reconciliation, macOS/Windows behaviour, and any general 8 KiB bound on
//   `result` (cospan bounds `observe`, it does not bound the deliverable size).
//
// Isolation: private `HOME`, private `COSPAN_HOME`, private `TMPDIR`, a PATH that only
// contains the fixture bin dir plus the real `git`/`ps`/`node` dirs, no inherited
// provider credentials, no `NODE_TEST_CONTEXT`/`CI` shortcut, `updateCheck:false` pinned
// through an explicit `--config`, and a preload guard that trips (and logs) on any
// `fetch`/`http(s).request`/`net.connect`/`dns.lookup` attempt.
//
// Run: node --test scripts/lib/cospan-dispatch-t22c.test.mjs   (linux only)

import assert from 'node:assert/strict';
import { spawnSync, spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { readExecSpec, verifyExecSpec, managedStreamProof, writeRawFinal, readRawFinal, sha256, FINAL_LIMIT, toolProjectionSha256, managedLaunchDirectory, verifiedProjectedInvocation } from '../../third-party/cospan/src/managed-contract.mjs';
import { runStreaming, drainChildStreams, inspectExecutionProcesses, cleanupReceipt } from '../../third-party/cospan/src/stream-worker.mjs';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { stageCospanRuntime } from './server-cospan-runtime.mjs';
import { launchHost, within } from './host-test-client.mjs';
import { coreDataDirectoryArguments, removeEphemeralRuntimeCampFilesRoot } from './runtime-camp-files-root.mjs';
import { composerDocumentForAddress } from './create-configured-camp.mjs';

const REPOSITORY = resolve(import.meta.dirname, '../..');
const COSPAN_BIN = join(REPOSITORY, 'third-party', 'cospan', 'bin', 'cospan.mjs');
const LINUX = process.platform === 'linux';
// `src/observation.mjs` SNAPSHOT_MAX_BYTES and the T22c acceptance text: observe ≤ 8 KiB.
const OBSERVE_BUDGET_BYTES = 8192;
const STEP_DEADLINE_MS = 30_000;

const byteLength = (text) => Buffer.byteLength(String(text ?? ''), 'utf8');
const tail = (text, limit) => {
  const value = String(text ?? '');
  return value.length <= limit ? value : value.slice(value.length - limit);
};
const digest = (run) =>
  (run?.error ? `spawn error: ${run.error.message}\n` : '') +
  `status=${run?.status}\n--- stdout (tail) ---\n${tail(run?.stdout, 1500)}\n` +
  `--- stderr (tail) ---\n${tail(run?.stderr, 1500)}`;
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

// ---------------------------------------------------------------------------
// mock target executables
// ---------------------------------------------------------------------------

// Shared preflight: record what the cospan worker actually handed to the native CLI,
// then expose the release gate. Both mocks finish only after the test drops
// `<control>/release/<case-id>`, which keeps "job is running" a deterministic state.
const MOCK_PREFLIGHT = `
const fs = require('node:fs');
const path = require('node:path');
const LF = String.fromCharCode(10);
const controlRoot = process.env.T22C_CONTROL_DIR;
if (!controlRoot) {
  process.stderr.write('t22c mock: T22C_CONTROL_DIR is missing' + LF);
  process.exit(9);
}
const target = path.basename(process.argv[1] || 'mock');
const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === '--version') {
  process.stdout.write(target + ' 0.0.0-fixture' + LF);
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
const caseMatch = /T22C_CASE=([a-z0-9-]+)/.exec(prompt);
const caseId = caseMatch ? caseMatch[1] : null;
const receiptsDir = path.join(controlRoot, 'receipts');
fs.mkdirSync(receiptsDir, { recursive: true });
const receipt = {
  target,
  argv,
  cwd: process.cwd(),
  prompt,
  case_id: caseId,
  pid: process.pid,
  env: {
    HOME: process.env.HOME || null,
    COSPAN_HOME: process.env.COSPAN_HOME || null,
    COSPAN_CONFIG: process.env.COSPAN_CONFIG || null,
    COSPAN_NO_UPDATE_CHECK: process.env.COSPAN_NO_UPDATE_CHECK || null,
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT || null,
    CI: process.env.CI || null,
  },
};
fs.writeFileSync(
  path.join(receiptsDir, target + '-' + process.pid + '.json'),
  JSON.stringify(receipt, null, 2) + LF
);
if (!caseId) {
  process.stderr.write('t22c mock: prompt carries no T22C_CASE marker' + LF);
  process.exit(9);
}
const emit = (event) => {
  process.stdout.write(JSON.stringify(event) + LF);
};
const sleepSync = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
function waitForRelease(id) {
  const releaseFile = path.join(controlRoot, 'release', id);
  const deadline = Date.now() + 45_000;
  let ticks = 0;
  while (!fs.existsSync(releaseFile)) {
    if (Date.now() > deadline) {
      process.stderr.write('t22c mock: the test never released ' + id + LF);
      process.exit(8);
    }
    ticks += 1;
    emit({ type: 'fixture_hold', id: 'hold-' + ticks });
    sleepSync(250);
  }
}
`;

// Codex dialect: `thread.started` / `item.*` / `turn.completed`
// (see `third-party/cospan/src/drivers/codex.mjs`).
const CODEX_MOCK_BODY = `
const DEFAULT_THREAD = 'thread-t22c-codex-01';
const resumed = argv.indexOf('resume') >= 0;
const dashIndex = argv.lastIndexOf('-');
const inherited = resumed && dashIndex > 0 ? argv[dashIndex - 1] : null;
const threadId = inherited && inherited !== '-' ? inherited : DEFAULT_THREAD;
emit({ type: 'thread.started', thread_id: threadId });
for (let i = 0; i < 40; i += 1) {
  emit({
    type: 'item.completed',
    item: {
      id: 'progress-' + i,
      type: 'command_execution',
      command: 'fixture step ' + i,
      aggregated_output: 'step ' + i + ' ' + 'x'.repeat(160),
      exit_code: 0,
      status: 'completed',
    },
  });
}
emit({
  type: 'item.completed',
  item: {
    id: 'progress-note',
    type: 'agent_message',
    text: 'Status: DONE (progress only) ' + 'y'.repeat(3000),
    status: 'completed',
  },
});
waitForRelease(caseId);
const notes = path.join(process.cwd(), 'notes', 'plan.md');
fs.appendFileSync(notes, 'T22C_CODEX_WRITE ' + caseId + LF);
emit({
  type: 'item.completed',
  item: {
    id: 'write-1',
    type: 'file_change',
    changes: [{ path: 'notes/plan.md', kind: 'update' }],
    status: 'completed',
  },
});
emit({
  type: 'item.completed',
  item: {
    id: 'final',
    type: 'agent_message',
    text: 'Status: DONE: appended the fixture marker to notes/plan.md on session ' + threadId,
    status: 'completed',
  },
});
emit({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 8 } });
process.exitCode = 0;
`;

// DeepSeek Harness dialect: `text` / `tool_call` / `tool_result` / `final`
// (see `third-party/cospan/src/drivers/dsh.mjs`).
const DSH_MOCK_BODY = `
const DEFAULT_SESSION = 'sess-t22c-dsh-01';
const sessionFlag = argv.indexOf('--session-id');
const explicit = sessionFlag >= 0 ? argv[sessionFlag + 1] : null;
const sessionId = explicit || DEFAULT_SESSION;
emit({ type: 'text', sessionId: sessionId, delta: 'Status: starting fixture run ' + caseId });
for (let i = 0; i < 40; i += 1) {
  emit({
    type: 'tool_call',
    id: 'tool-' + i,
    name: i % 2 === 0 ? 'read_file' : 'write_file',
    input: { path: 'notes/plan.md', step: i },
  });
  emit({ type: 'tool_result', id: 'tool-' + i, output: 'fixture tool output ' + i + ' ' + 'z'.repeat(120) });
}
emit({ type: 'text', sessionId: sessionId, delta: 'Status: DONE (progress only) ' + 'w'.repeat(3000) });
waitForRelease(caseId);
const notes = path.join(process.cwd(), 'notes', 'plan.md');
fs.appendFileSync(notes, 'T22C_DSH_WRITE ' + caseId + LF);
emit({ type: 'tool_call', id: 'write-final', name: 'write_file', input: { path: 'notes/plan.md' } });
emit({ type: 'tool_result', id: 'write-final', output: 'appended' });
emit({
  type: 'final',
  sessionId: sessionId,
  text: 'Status: DONE: appended the fixture marker to notes/plan.md on session ' + sessionId,
});
process.exitCode = 0;
`;

const mockSource = (body) => `#!/usr/bin/env node\n${MOCK_PREFLIGHT}${body}`;

// Preload guard: proves that no child of this fixture ever tried to reach a socket,
// a resolver or the update-check endpoint. A deliberate probe in the first subtest
// shows the guard really trips, so an empty trip log is meaningful.
const NET_GUARD_SOURCE = `
'use strict';
const fs = require('node:fs');
const LF = String.fromCharCode(10);
const loadedLog = process.env.T22C_GUARD_LOADED;
const tripsLog = process.env.T22C_GUARD_TRIPS;
const note = (file, line) => {
  try {
    if (file) fs.appendFileSync(file, line + LF);
  } catch {}
};
note(loadedLog, 'loaded ' + process.pid);
const trip = (kind) => {
  note(tripsLog, kind + ' ' + process.pid);
  throw new Error('T22C network guard tripped: ' + kind);
};
const patch = (object, key, kind) => {
  try {
    object[key] = function () {
      return trip(kind);
    };
  } catch {}
};
patch(globalThis, 'fetch', 'fetch');
const net = require('node:net');
patch(net, 'connect', 'net.connect');
patch(net, 'createConnection', 'net.createConnection');
const http = require('node:http');
patch(http, 'request', 'http.request');
patch(http, 'get', 'http.get');
const https = require('node:https');
patch(https, 'request', 'https.request');
patch(https, 'get', 'https.get');
const dns = require('node:dns');
patch(dns, 'lookup', 'dns.lookup');
`;

// ---------------------------------------------------------------------------
// fixture
// ---------------------------------------------------------------------------

function toolDir(bin) {
  const found = spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' });
  const located = String(found.stdout || '').trim().split('\n')[0];
  if (found.status !== 0 || !located) throw new Error(`this fixture needs "${bin}" on PATH`);
  return dirname(located);
}

function processExited(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm can contain spaces and parentheses; state follows its final ')'.
    const state = stat[stat.lastIndexOf(')') + 2];
    return state === 'Z' || state === 'X';
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return true;
    throw error;
  }
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'loom-cospan-t22c-'));
  const paths = {
    root,
    home: join(root, 'home'),
    cospanHome: join(root, 'cospan-home'),
    bin: join(root, 'bin'),
    control: join(root, 'control'),
    receipts: join(root, 'control', 'receipts'),
    release: join(root, 'control', 'release'),
    temp: join(root, 'tmp'),
    workspace: join(root, 'workspace'),
    pinned: join(root, 'pinned-config.json'),
    guard: join(root, 'net-guard.cjs'),
    guardLoaded: join(root, 'guard-loaded.log'),
    guardTrips: join(root, 'guard-trips.log'),
  };
  for (const dir of [
    paths.home,
    paths.cospanHome,
    paths.bin,
    paths.receipts,
    paths.release,
    paths.temp,
    paths.workspace,
    join(paths.workspace, 'notes'),
    join(paths.workspace, '.cospan'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  paths.workspaceReal = realpathSync(paths.workspace);

  writeFileSync(paths.guard, NET_GUARD_SOURCE);
  // Keep extensionless mocks CommonJS even when TMPDIR is inside an ESM package.
  writeFileSync(join(paths.bin, 'package.json'), '{"type":"commonjs"}\n');
  for (const [name, body] of [
    ['codex', CODEX_MOCK_BODY],
    ['dsh', DSH_MOCK_BODY],
  ]) {
    const file = join(paths.bin, name);
    writeFileSync(file, mockSource(body));
    chmodSync(file, 0o755);
  }

  // Pinned explicit config: the only channel allowed to switch the update check off.
  // `permissions` is deliberately NOT pinned here, so the negation below is carried by
  // the `--restricted` CLI flag alone.
  writeFileSync(paths.pinned, `${JSON.stringify({ updateCheck: false }, null, 2)}\n`);

  const env = {
    HOME: paths.home,
    COSPAN_HOME: paths.cospanHome,
    TMPDIR: paths.temp,
    PATH: [
      paths.bin,
      dirname(process.execPath),
      toolDir('git'),
      toolDir('ps'),
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ].join(':'),
    CODEX_BIN: join(paths.bin, 'codex'),
    DSH_BIN: join(paths.bin, 'dsh'),
    AGY_BIN: join(paths.bin, 'absent-agy'),
    CLAUDE_BIN: join(paths.bin, 'absent-claude'),
    T22C_CONTROL_DIR: paths.control,
    T22C_GUARD_LOADED: paths.guardLoaded,
    T22C_GUARD_TRIPS: paths.guardTrips,
    NODE_OPTIONS: `--require ${paths.guard}`,
    LANG: 'C',
    TZ: 'UTC',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'LOOM T22c',
    GIT_AUTHOR_EMAIL: 't22c@example.invalid',
    GIT_COMMITTER_NAME: 'LOOM T22c',
    GIT_COMMITTER_EMAIL: 't22c@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };

  const spawnFor = (command, args, options = {}) =>
    spawnSync(command, args, {
      cwd: options.cwd ?? paths.workspace,
      env: options.env ?? env,
      encoding: 'utf8',
      timeout: options.timeout ?? 180_000,
      maxBuffer: 64 * 1024 * 1024,
    });

  const fixture = {
    paths,
    env,
    cospan: (args) => spawnFor(process.execPath, [COSPAN_BIN, ...args]),
    git: (args) => spawnFor('git', args),
    spawnFor,
  };

  // Baseline workspace: one tracked file the mocks append to, and `.cospan/` ignored so
  // the hostile workspace config never shows up as a working-tree change.
  writeFileSync(join(paths.workspace, 'notes', 'plan.md'), '# T22c plan\n\nbaseline: fixture workspace\n');
  writeFileSync(join(paths.workspace, 'README.md'), '# T22c fixture workspace\n\nTemporary Git repository.\n');
  writeFileSync(join(paths.workspace, '.gitignore'), '.cospan/\n');
  const init = fixture.git(['init', '-q']);
  assert.equal(init.status, 0, `git init failed: ${digest(init)}`);
  const add = fixture.git(['add', '-A']);
  assert.equal(add.status, 0, `git add failed: ${digest(add)}`);
  const commit = fixture.git(['commit', '-q', '-m', 't22c fixture baseline']);
  assert.equal(commit.status, 0, `git commit failed: ${digest(commit)}`);

  // Hostile workspace layer: it asks for full access and a live update check. It must
  // stay visible in the config chain (negative control) and still lose to `--restricted`
  // and to the pinned `--config` on every job.
  writeFileSync(
    join(paths.workspace, '.cospan', 'config.json'),
    `${JSON.stringify({ permissions: 'unrestricted', updateCheck: true }, null, 2)}\n`,
  );

  fixture.resetWorkspace = () => {
    const restore = fixture.git(['checkout', '--', '.']);
    assert.equal(restore.status, 0, `git checkout failed: ${digest(restore)}`);
    const clean = fixture.git(['clean', '-fdq']);
    assert.equal(clean.status, 0, `git clean failed: ${digest(clean)}`);
  };
  fixture.release = (caseId) => writeFileSync(join(paths.release, caseId), `${caseId}\n`);
  fixture.receipts = () =>
    readdirSync(paths.receipts)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(join(paths.receipts, name), 'utf8')));
  fixture.receipt = (target, caseId) => {
    const found = fixture.receipts().filter((r) => r.target === target && r.case_id === caseId);
    assert.equal(
      found.length,
      1,
      `expected exactly one ${target} receipt for ${caseId}, found ${found.length}`,
    );
    return found[0];
  };
  fixture.workspaceState = () => {
    const trajectories = join(paths.cospanHome, 'trajectories');
    const found = readdirSync(trajectories).map((name) => join(trajectories, name));
    assert.equal(found.length, 1, `expected a single cospan trajectory dir, found ${found.length}`);
    return JSON.parse(readFileSync(join(found[0], 'state.json'), 'utf8'));
  };
  fixture.jobs = (target) =>
    fixture.workspaceState().jobs.filter((entry) => entry.target === target);
  fixture.diagnostics = () => {
    const chunks = [];
    const trajectories = join(paths.cospanHome, 'trajectories');
    if (!existsSync(trajectories)) return '(no cospan trajectory dir yet)';
    for (const name of readdirSync(trajectories)) {
      const base = join(trajectories, name);
      const stateFile = join(base, 'state.json');
      if (existsSync(stateFile)) chunks.push(`--- state.json ---\n${tail(readFileSync(stateFile, 'utf8'), 4000)}`);
      const jobs = join(base, 'jobs');
      if (!existsSync(jobs)) continue;
      for (const log of readdirSync(jobs).filter((file) => file.endsWith('.log'))) {
        chunks.push(`--- ${log} ---\n${tail(readFileSync(join(jobs, log), 'utf8'), 2000)}`);
      }
    }
    return chunks.join('\n') || '(empty cospan trajectory dir)';
  };
  // Deterministic "the job is running" window: the mock holds until the test releases
  // it, so we can wait for real progress instead of racing a sleep.
  fixture.observeRunningWithProgress = async (jobId) => {
    const deadline = Date.now() + STEP_DEADLINE_MS;
    let last = null;
    while (Date.now() < deadline) {
      const run = fixture.cospan(['observe', jobId]);
      if (run.status !== 2) {
        throw new Error(
          `expected job ${jobId} to still be running, but observe exited ${run.status}\n` +
            `${digest(run)}\n${fixture.diagnostics()}`,
        );
      }
      let snapshot = null;
      try {
        snapshot = JSON.parse(run.stdout);
      } catch {}
      const rawOutput = snapshot?.details?.raw_output;
      const rawBytes = rawOutput && existsSync(rawOutput) ? statSync(rawOutput).size : 0;
      if (snapshot?.status === 'running' && snapshot.recent_activities?.length > 0) {
        if (rawBytes > OBSERVE_BUDGET_BYTES) return { run, snapshot, rawBytes };
      }
      last = { run, snapshot, rawBytes };
      await delay(50);
    }
    throw new Error(
      `job ${jobId} never published bounded progress within ${STEP_DEADLINE_MS}ms\n` +
        `${digest(last?.run)}\n${fixture.diagnostics()}`,
    );
  };
  fixture.waitDeadOrThrow = async (pid, label) => {
    const deadline = Date.now() + STEP_DEADLINE_MS;
    while (Date.now() < deadline) {
      if (processExited(pid)) return;
      await delay(50);
    }
    throw new Error(`${label} (pid ${pid}) is still alive after ${STEP_DEADLINE_MS}ms`);
  };
  fixture.dispose = () => {
    // Only this fixture's own mock processes may still be around; never touch anything
    // else. Identity is verified against the recorded pid before a signal is sent.
    for (const receipt of fixture.receipts()) {
      try {
        const cmdline = readFileSync(`/proc/${receipt.pid}/cmdline`, 'utf8');
        if (cmdline.includes(paths.bin)) process.kill(receipt.pid, 'SIGKILL');
      } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  };

  return fixture;
}

// Portable offline v2 contract fixtures; the original Linux T22c scenario below
// remains unchanged, including all assertions and its transparent native dialects.
function detachedFixture(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'cospan-v2-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const workspace=join(root,'repo'), home=join(root,'home'), exe=join(root,'fixture.mjs');
  mkdirSync(workspace); mkdirSync(join(home,'specs'),{recursive:true}); writeFileSync(exe,'// frozen fixture\n');
  const prompt='  输入\r\n☀\n';
  const spec={contractVersion:'cospan-managed-detached:v2',runId:'run-v2',executionEpoch:3,launchId:randomUUID(),target:'codex',workspace,promptSha256:sha256(prompt),model:'literal-model',executablePath:exe,executableSha256:sha256(readFileSync(exe)),toolProjection:{mode:'none'}};
  return {root,workspace,home,exe,prompt,spec,options:{target:'codex',permissions:'restricted',workspace,prompt,model:spec.model,home}};
}

function projectedFixture(f,target='codex') {
  const spec={...f.spec,target}, dir=managedLaunchDirectory(f.home,spec);
  const artifact=(name,value)=>{const file=join(dir,name);writeFileSync(file,JSON.stringify(value)+'\n');return file;};
  const profilePath=artifact('permission-profile.json',{adapterKind:target==='codex'?'codex-cli':'deepseek-harness',schemaVersion:1,values:{sandbox_mode:'workspace-write',approval_policy:'never'}});
  const configPath=artifact('native-config.json',{args:['native-config-only','--literal',f.workspace]});
  const builtin=join(f.root,'builtin');mkdirSync(builtin);
  const cli=join(builtin,'loom-cli'), context=join(builtin,'context.json'), runTmp=join(builtin,'run-tmp'), output=join(f.root,'output');
  writeFileSync(cli,'fixture');writeFileSync(context,'{}');mkdirSync(runTmp);mkdirSync(output);
  spec.builtinTools={cliExecutable:cli,contextPath:context,runTmp};spec.attachments={outputRoot:output};
  const manifest={schema:'cospan-native-projection:v1',target,runId:spec.runId,executionEpoch:spec.executionEpoch,launchId:spec.launchId,workspace:spec.workspace,toolDirs:[dirname(process.execPath)],permissionProfilePath:profilePath,permissionProfileSha256:sha256(readFileSync(profilePath)),nativeConfigPath:configPath,nativeConfigSha256:sha256(readFileSync(configPath)),skillExposureSha256:'a'.repeat(64),mcpProjectionSha256:'b'.repeat(64),builtinTools:spec.builtinTools,attachments:spec.attachments};
  const manifestPath=join(dir,'projection.json');
  const freeze=()=>{writeFileSync(manifestPath,JSON.stringify(manifest)+'\n');spec.toolProjection={mode:'verified_manifest',manifestPath,manifestSha256:sha256(readFileSync(manifestPath)),permissionProfileSha256:manifest.permissionProfileSha256};};
  freeze();return {spec,manifest,profilePath,configPath,freeze,dir};
}

test('packaging refuses missing native and managed entries before staging',t=>{
  const f=detachedFixture(t), repository=join(f.root,'source');
  const entries=['bin/cospan.mjs','src/native-stdio.mjs','src/dsh-native-stdio.mjs',
    'src/job-worker.mjs','src/managed-contract.mjs','src/stream-worker.mjs'];
  for (const entry of [...entries,'package.json','LICENSE']) {
    const file=join(repository,'third-party/cospan',entry);
    mkdirSync(dirname(file),{recursive:true});writeFileSync(file,entry+'\n');
  }
  for (const [index,entry] of entries.entries()) {
    const file=join(repository,'third-party/cospan',entry), destination=join(f.root,'missing-'+index);
    fs.unlinkSync(file);
    assert.throws(()=>stageCospanRuntime(repository,destination),{message:`cospan runtime is missing ${entry}`});
    assert.equal(existsSync(destination),false);
    writeFileSync(file,entry+'\n');
  }
  const destination=join(f.root,'complete');stageCospanRuntime(repository,destination);
  for (const entry of [...entries,'package.json','LICENSE'])
    assert.equal(readFileSync(join(destination,'runtime/cospan',entry),'utf8'),entry+'\n');
});

test('v2 frozen projection cross-language LF test vectors',()=>{
  assert.equal(toolProjectionSha256({mode:'none'}),'ccdb153ae09b5eb55ab35fc90fb1a63cb2257da8039ae472e6c484c7d89ce28e');
  assert.equal(toolProjectionSha256({mode:'verified_manifest',manifestSha256:'a'.repeat(64),permissionProfileSha256:'b'.repeat(64)}),'4f3d711a48d0ba16f4c274dd755cdcef5683335817096d78a5d8c9b46a77400b');
  assert.throws(()=>toolProjectionSha256({mode:'verified_manifest',manifestSha256:'A'.repeat(64),permissionProfileSha256:'b'.repeat(64)}));
});

test('v2 private frozen executable, workspace, model and manifest drift fail closed',t=>{
  const f=detachedFixture(t), file=join(f.home,'specs',randomUUID()+'.json');
  writeFileSync(file,JSON.stringify(f.spec));
  assert.deepEqual(verifyExecSpec(readExecSpec(file,f.home),f.options),f.spec);
  for (const patch of [{launchId:'bad/slash'},{launchId:'..'},{workspace:f.root},{model:'changed'},{promptSha256:'0'.repeat(64)},{target:'claude'}])
    assert.throws(()=>verifyExecSpec({...f.spec,...patch},f.options));
  for (const key of ['builtinTools','attachments']) {
    assert.throws(()=>verifyExecSpec({...f.spec,[key]:[]},f.options),/verified manifest required/);
    assert.throws(()=>verifyExecSpec(f.spec,{...f.options,[key]:[]}),/verified manifest required/);
  }
  const projected=projectedFixture(f).spec, projection=projected.toolProjection, manifest=projection.manifestPath;
  assert.deepEqual(verifyExecSpec(projected,f.options),projected);
  assert.throws(()=>verifyExecSpec({...projected,toolProjection:{...projection,permissionProfileSha256:'bad'}},f.options));
  writeFileSync(manifest,'tampered');assert.throws(()=>verifyExecSpec(projected,f.options),/manifest hash mismatch/);
  fs.unlinkSync(manifest);assert.throws(()=>verifyExecSpec(projected,f.options));
  fs.appendFileSync(f.exe,'tampered');assert.throws(()=>verifyExecSpec(f.spec,f.options),/executable hash mismatch/);
});

test('projected native argv, environment and bound artifacts fail closed',t=>{
  for (const target of ['codex','dsh']) {
    const f=detachedFixture(t), p=projectedFixture(f,target), options={...f.options,target};
    assert.deepEqual(verifyExecSpec(p.spec,options),p.spec);
    const inv=verifiedProjectedInvocation(p.spec,{home:f.home,env:{ISOLATED:'retained',PATH:'hostile'}});
    assert.deepEqual(inv.args,['native-config-only','--literal',f.workspace]);assert.equal(inv.cwd,f.workspace);
    assert.equal(inv.env.ISOLATED,'retained');assert.equal(inv.env.ROVAI_AGENT_CLI,p.spec.builtinTools.cliExecutable);
    assert.equal(inv.env.ROVAI_CLI_CONTEXT,p.spec.builtinTools.contextPath);assert.equal(inv.env.ROVAI_RUN_TMP,p.spec.builtinTools.runTmp);
    assert.equal(inv.env.PATH,[dirname(p.spec.builtinTools.cliExecutable),dirname(process.execPath)].join(process.platform==='win32'?';':':'));
    assert.throws(()=>verifyExecSpec(p.spec,{...options,readonly:true}),/fresh workspace-write/);
    assert.throws(()=>verifyExecSpec({...p.spec,nativeSessionId:'resume'},{...options,conversationId:'resume'}),/fresh workspace-write/);
    for (const key of ['target','runId','executionEpoch','launchId','workspace']) {
      const old=p.manifest[key];p.manifest[key]=key==='executionEpoch'?99:'wrong';p.freeze();
      assert.throws(()=>verifyExecSpec(p.spec,options),/mismatch/);p.manifest[key]=old;p.freeze();
    }
    const original=readFileSync(p.profilePath);
    for (const values of [{sandbox_mode:'read-only',approval_policy:'never'},{sandbox_mode:'workspace-write',approval_policy:'ask'},{sandbox_mode:'workspace-write',approval_policy:'never',unknown:true}]) {
      writeFileSync(p.profilePath,JSON.stringify({adapterKind:target==='codex'?'codex-cli':'deepseek-harness',schemaVersion:1,values}));
      p.manifest.permissionProfileSha256=sha256(readFileSync(p.profilePath));p.freeze();
      assert.throws(()=>verifyExecSpec(p.spec,options),/unsupported native permissions/);
    }
    writeFileSync(p.profilePath,original);p.manifest.permissionProfileSha256=sha256(original);p.freeze();
    const config=readFileSync(p.configPath);writeFileSync(p.configPath,'changed');assert.throws(()=>verifyExecSpec(p.spec,options),/native config hash mismatch/);writeFileSync(p.configPath,config);
    const outside=join(f.root,'outside-config');writeFileSync(outside,config);p.manifest.nativeConfigPath=outside;p.freeze();assert.throws(()=>verifyExecSpec(p.spec,options),/invalid native config artifact/);p.manifest.nativeConfigPath=p.configPath;p.freeze();
    const tools=p.manifest.builtinTools;p.manifest.builtinTools={...tools,contextPath:p.profilePath};p.freeze();assert.throws(()=>verifyExecSpec(p.spec,options),/projected builtinTools mismatch/);p.manifest.builtinTools=tools;p.freeze();
    // Core's frozen CustomApi connection identity: an optional bare digest on Codex only.
    p.manifest.nativeConnectionIdentity='c'.repeat(64);p.freeze();
    if (target==='codex') assert.deepEqual(verifyExecSpec(p.spec,options),p.spec);
    else assert.throws(()=>verifyExecSpec(p.spec,options),/invalid native connection identity/);
    delete p.manifest.nativeConnectionIdentity;p.freeze();
    // A legacy manifest without the field stays valid; other frozen digests stay unchanged.
    assert.deepEqual(verifyExecSpec(p.spec,options),p.spec);
    if (target==='codex') {
      for (const invalid of ['C'.repeat(64),'c'.repeat(63),'sha256:'+'c'.repeat(64),null,64]) {
        p.manifest.nativeConnectionIdentity=invalid;p.freeze();
        assert.throws(()=>verifyExecSpec(p.spec,options),/invalid native connection identity/);
      }
      delete p.manifest.nativeConnectionIdentity;
      // Unknown manifest keys are still rejected, not silently carried.
      p.manifest.nativeConnectionDigest='c'.repeat(64);p.freeze();
      assert.throws(()=>verifyExecSpec(p.spec,options),/invalid native projection schema/);
      delete p.manifest.nativeConnectionDigest;p.freeze();
    }
    if (target==='dsh') {
      const patch=join(p.dir,'native-patch.json');writeFileSync(patch,'[]');
      p.manifest.nativePatchPath=patch;p.manifest.nativePatchSha256=sha256('[]');
      writeFileSync(p.configPath,JSON.stringify({args:['--patch',patch]}));p.manifest.nativeConfigSha256=sha256(readFileSync(p.configPath));p.freeze();
      assert.deepEqual(verifiedProjectedInvocation(p.spec,{home:f.home}).args,['--patch',patch]);
      writeFileSync(patch,'[{}]');assert.throws(()=>verifyExecSpec(p.spec,options),/native patch hash mismatch/);
    }
  }
});

test('v2 rejects symlink projection artifacts', {skip:!LINUX && process.platform!=='darwin' ? 'symlink creation requires privileges on Windows' : false},t=>{
  const f=detachedFixture(t), p=projectedFixture(f), link=join(p.dir,'link');
  fs.symlinkSync(p.spec.toolProjection.manifestPath,link);
  assert.throws(()=>verifyExecSpec({...p.spec,toolProjection:{...p.spec.toolProjection,manifestPath:link}},f.options),/noncanonical file/);
});

test('only a typed native start with session and turn can attest input and final',()=>{
  for (const target of ['codex','dsh']) {
    const spec={target,runId:'run',executionEpoch:1,promptSha256:sha256('input')}, seen=[];
    const p=managedStreamProof(spec,'job',e=>seen.push(e));
    for (const e of [{type:'thread.started',thread_id:'s'},{type:'turn.started',turn_id:'fake-turn',turn_id_source:'job_correlated'},{type:'turn/start',sessionId:'s'}, {type:'log',text:'accepted input',turnId:'t'}, {type:'job_correlated',nativeSessionId:'s',nativeTurnId:'t'}, {type:'item.completed',item:{type:'agent_message',text:'not attested'}},{type:'turn.completed',turn_id:'t'}, {type:'final',text:'not attested'}]) p.event(e);
    assert.equal(seen.length,0);assert.equal(p.acceptance().proven,false);assert.throws(()=>p.final());
    p.event(target==='codex' ? {type:'turn.started',thread_id:'s',turn_id:'t'} : {type:'turn/start',sessionId:'s',turnId:'t'});
    assert.deepEqual(p.acceptance(),{proven:true,nativeSessionId:'s',nativeTurnId:'t',inputSha256:spec.promptSha256});
    assert.equal(seen[0].input_acceptance.turn_id_source,'provider');
    assert.throws(()=>p.final(),/missing attested final/);
    p.event(target==='codex' ? {type:'item.completed',item:{type:'agent_message',text:''}} : {type:'final',sessionId:'s',text:''});
    if (target==='codex') p.event({type:'turn.completed',turn_id:'t'});
    assert.deepEqual(p.final(),Buffer.alloc(0));
    assert.throws(()=>p.event(target==='codex' ? {type:'turn.started',turn_id:'t',inputSha256:sha256('other')} : {type:'turn/start',sessionId:'s',turnId:'t',inputSha256:sha256('other')}),/digest mismatch/);
  }
});

test('DSH final envelope cannot attest a different native turn',()=>{
  const p=managedStreamProof({target:'dsh',runId:'run',executionEpoch:1,promptSha256:sha256('input')},'job',()=>{});
  p.event({type:'turn/start',sessionId:'session',turnId:'accepted-turn'});
  assert.throws(()=>p.event({type:'final',sessionId:'session',turnId:'different-turn',text:'wrong response'}),/native terminal turn mismatch/);
  assert.throws(()=>p.final(),{code:'UNATTESTED_FINAL'});
  p.event({type:'final',sessionId:'session',turnId:'accepted-turn',text:'  full response\r\n\n'});
  assert.deepEqual(p.final(),Buffer.from('  full response\r\n\n'));
});

test('full UTF-8 bytes and legal empty final round trip; tampering and oversize are rejected',t=>{
  const f=detachedFixture(t);
  for (const [id,text] of [['utf8','  多字节 ☀\r\n\n'],['empty',''],['large','  完整'.repeat(4096)+'\r\n\n']]) {
    const p=managedStreamProof({...f.spec},id,()=>{});
    p.event({type:'thread.started',thread_id:'s'});p.event({type:'turn.started',turn_id:'t'});
    p.event({type:'item.completed',item:{type:'agent_message',text}});p.event({type:'turn.completed',turn_id:'t'});
    const bytes=p.final(), metadata=writeRawFinal(f.root,id,bytes), job={id,status:'done',input_acceptance:{job_id:id},...metadata};
    assert.deepEqual(readRawFinal(f.root,job),Buffer.from(text));assert.equal(metadata.final_output_sha256,sha256(Buffer.from(text)));
    assert.throws(()=>readRawFinal(f.root,{...job,input_acceptance:{job_id:id,turn_id_source:'job_correlated'}}));
    writeFileSync(join(f.root,id+'.final'),'tampered');assert.throws(()=>readRawFinal(f.root,job));
  }
  assert.equal(sha256(''),'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.throws(()=>writeRawFinal(f.root,'huge',Buffer.alloc(FINAL_LIMIT+1)),{code:'FINAL_TOO_LARGE'});
  assert.equal(existsSync(join(f.root,'huge.final')),false);
  const p=managedStreamProof(f.spec,'oversize',()=>{});
  assert.throws(()=>p.event({type:'item.completed',item:{type:'agent_message',text:'界'.repeat(Math.floor(FINAL_LIMIT/3)+1)}}),{code:'FINAL_TOO_LARGE'});
});

const protocolSource=text=>`for (const e of [{type:'thread.started',thread_id:'native-s'},{type:'turn.started',turn_id:'native-t'},{type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(text)}}},{type:'turn.completed',turn_id:'native-t'}]) console.log(JSON.stringify(e));`;
const fixtureDriver={id:'codex',displayName:'fixture',createStreamSession:()=>({acceptEvent:()=>false,warn:()=>{},writeStderr:()=>{},snapshot:()=>({warnings:[]}),finalize:()=>({payload:{response:'fixture'},native:{}})})};
async function streamFixture(f,source,extra={}) {
  const job={id:randomUUID(),events_file:join(f.root,randomUUID()+'.events'),progress_file:join(f.root,randomUUID()+'.progress')};
  const controller=extra.controller??new AbortController();
  return runStreaming({driver:fixtureDriver,binary:process.execPath,args:['-e',source],stdinText:f.prompt,cwd:f.workspace,job,budget:10000,signal:controller.signal,update:()=>{},managedProof:managedStreamProof(f.spec,job.id,()=>{}),...extra});
}

test('spawn-time hash recheck prevents execution after freeze drift',async t=>{
  const f=detachedFixture(t), marker=join(f.root,'spawned');writeFileSync(f.exe,'changed');
  await assert.rejects(streamFixture(f,`require('fs').writeFileSync(${JSON.stringify(marker)},'spawned')`,{beforeSpawn:()=>verifyExecSpec(f.spec,f.options)}),/executable hash mismatch/);
  assert.equal(existsSync(marker),false);
});

test('nonzero exit and absent acceptance preserve actual terminal and cleanup',async t=>{
  const f=detachedFixture(t);
  await assert.rejects(streamFixture(f,protocolSource('reply')+'process.exitCode=7;'),e=>{
    assert.equal(e.terminal.exitCode,7);assert.equal(e.terminal.signal,null);assert.equal(e.terminal.streamsDrained,true);assert.equal(e.terminal.errorCode,'NONZERO_EXIT');assert.ok(['proven','unproven'].includes(e.cleanup.status));return true;
  });
  await assert.rejects(streamFixture(f,"console.log(JSON.stringify({type:'turn.started'}));"),e=>{
    assert.match(e.message,/missing attested final/);assert.equal(e.terminal.exitCode,0);assert.equal(e.terminal.streamsDrained,true);assert.equal(e.terminal.errorCode,'UNATTESTED_FINAL');return true;
  });
});

test('signals and cancel retain signal terminal and prove real Linux reclamation', {skip:!LINUX ? 'Linux process identity/group fixture' : false},async t=>{
  const f=detachedFixture(t);
  await assert.rejects(streamFixture(f,protocolSource('reply')+"process.kill(process.pid,'SIGTERM');"),e=>{
    assert.equal(e.terminal.exitCode,null);assert.equal(e.terminal.signal,'SIGTERM');assert.equal(e.cleanup.status,'proven');return true;
  });
  const controller=new AbortController();
  await assert.rejects(streamFixture(f,"setInterval(()=>{},1000);",{controller,onSpawn:()=>setTimeout(()=>controller.abort(),200)}),e=>{
    assert.equal(e.reason,'canceled');assert.equal(e.terminal.exitCode,null);assert.ok(['SIGTERM','SIGKILL'].includes(e.terminal.signal));assert.equal(e.cleanup.status,'proven');assert.match(e.cleanup.processStartTime,/^\d+$/);return true;
  });
});

test('cleanup cannot be proven from terminal, unknown inspection, or a remaining process',()=>{
  assert.equal(cleanupReceipt(null,[],[]).status,'unproven');
  const root={pid:42,born:'100',group:42};
  assert.equal(cleanupReceipt(root,[],null).status,'unproven');
  assert.equal(cleanupReceipt({...root,born:'unknown'},[],[]).status,'unproven');
  assert.equal(cleanupReceipt(root,[],[root]).status,'unproven');
  assert.deepEqual(cleanupReceipt(root,[],[{pid:43,born:'101',group:42}]).remainingDescendants,1);
  assert.equal(cleanupReceipt(root,[{pid:43,born:'101'}],[{pid:43,born:'101',group:43}]).status,'unproven');
  // A reused PID is not the original process and must never be targeted as such.
  assert.equal(cleanupReceipt(root,[],[{pid:42,born:'200',group:42}]).status,'proven');
});

test('Linux cleanup receipt detects a real live leftover, then its actual exit', {skip:!LINUX ? 'Linux /proc starttime evidence' : false},async t=>{
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
  const closed=new Promise(resolve=>child.once('close',resolve));
  t.after(()=>{try {child.kill('SIGKILL');} catch {}});
  const root=inspectExecutionProcesses()?.find(row=>row.pid===child.pid);
  assert.ok(root);assert.match(root.born,/^\d+$/);
  assert.equal(cleanupReceipt(root,[],inspectExecutionProcesses()).status,'unproven');
  child.kill('SIGKILL');await closed;
  assert.equal(cleanupReceipt(root,[],inspectExecutionProcesses()).status,'proven');
});

test('500ms undrained pipe contract is portable and explicitly incomplete',async()=>{
  const child={stdout:new PassThrough(),stderr:new PassThrough()}, warnings=[],start=Date.now();
  assert.equal(await drainChildStreams(child,new Promise(()=>{}),{warn:w=>warnings.push(w)},'fixture'),false);
  assert.ok(Date.now()-start>=450);assert.equal(child.stdout.destroyed,true);assert.equal(child.stderr.destroyed,true);assert.equal(warnings.length,1);
});

test('500ms inherited output-pipe timeout reports undrained, never complete',{skip:!LINUX ? 'POSIX inherited descriptor fixture; portable timer contract tested separately' : false},async t=>{
  const f=detachedFixture(t), pidFile=join(f.root,'holder.pid');
  const source=`const {spawn}=require('node:child_process');const fs=require('fs');const c=spawn(process.execPath,['-e','setTimeout(()=>{},3000)'],{stdio:['ignore',1,2],detached:process.platform!=='win32'});fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref();`;
  const child=spawn(process.execPath,['-e',source],{stdio:['ignore','pipe','pipe']});
  t.after(()=>{try { process.kill(Number(readFileSync(pidFile,'utf8')),'SIGKILL'); } catch {}});
  const closed=new Promise(resolve=>child.once('close',resolve));
  await new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);});
  const warnings=[],started=Date.now();
  assert.equal(await drainChildStreams(child,closed,{warn:text=>warnings.push(text)},'fixture'),false);
  assert.ok(Date.now()-started>=450);assert.equal(warnings.length,1);
});

test('Linux streaming terminal marks escaped inherited pipes incomplete', {skip:!LINUX ? 'Linux inherited-pipe/process-group fixture' : false},async t=>{
  const f=detachedFixture(t), pidFile=join(f.root,'escaped.pid');
  const source=protocolSource('reply')+`const {spawn}=require('node:child_process');const fs=require('fs');const c=spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{stdio:['ignore',1,2],detached:true});fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref();`;
  t.after(()=>{try {process.kill(Number(readFileSync(pidFile,'utf8')),'SIGKILL');} catch {}});
  await assert.rejects(streamFixture(f,source),e=>{
    assert.equal(e.terminal.exitCode,0);assert.equal(e.terminal.streamsDrained,false);assert.equal(e.terminal.errorCode,'STREAM_DRAIN_TIMEOUT');return true;
  });
});

test('v2 detached worker deterministic launch recovery receipt and exact final bytes (including empty)',async t=>{
  const f=detachedFixture(t), config=join(f.home,'config.json');
  await promisify(execFile)('git',['-C',f.workspace,'init','-q']);
  writeFileSync(config,JSON.stringify({permissions:'restricted',updateCheck:false}));
  const env={PATH:process.env.PATH,HOME:f.home,USERPROFILE:f.home,COSPAN_HOME:f.home,COSPAN_CONFIG:config,COSPAN_LOOM_MANAGED:'1',...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec}: {})};
  const run=async (...args)=>(await promisify(execFile)(process.execPath,[COSPAN_BIN,...args],{cwd:f.workspace,env,encoding:'utf8',timeout:30000})).stdout;
  const promptFile=join(f.home,'prompt');writeFileSync(promptFile,f.prompt);
  for (const [text,projected] of [['  真实 ☀\r\n\n',false],['',false],['  projected 完整'.repeat(2048)+'\r\n\n',true]]) {
    const p=projected ? projectedFixture(f) : null;
    writeFileSync(f.exe,(projected ? `import assert from 'node:assert/strict';import fs from 'node:fs';assert.deepEqual(process.argv.slice(2),['--projected-only']);assert.equal(fs.readFileSync(0,'utf8'),${JSON.stringify(f.prompt)});assert.equal(process.env.ROVAI_CLI_CONTEXT,${JSON.stringify(p.spec.builtinTools.contextPath)});assert.equal(process.cwd(),${JSON.stringify(f.workspace)});` : '')+protocolSource(text));
    if (p) {writeFileSync(p.configPath,JSON.stringify({args:['--projected-only']}));p.manifest.nativeConfigSha256=sha256(readFileSync(p.configPath));p.freeze();}
    const spec={...(p?.spec??f.spec),...(!projected ? {launchId:randomUUID()} : {}),executableSha256:sha256(readFileSync(f.exe))}, file=join(f.home,'specs',randomUUID()+'.json');writeFileSync(file,JSON.stringify(spec));
    // We can locate the authority before receiving any dispatch reply.
    const launchDir=managedLaunchDirectory(f.home,spec), authority=join(launchDir,'managed-receipt.json');
    const sent=JSON.parse(await run('send','--to','codex','--restricted','--model',spec.model,'--timeout','20s','--exec-spec',file,'--config',config,'--prompt-file',promptFile,'--json'));
    assert.ok(existsSync(authority));
    try { await run('wait',sent.job_id,'--timeout','20s'); }
    catch(error) {
      const status=JSON.parse(await run('status',sent.job_id).catch(e=>e.stdout||'{}'));
      assert.fail(`${error.stdout??error.message}\nreceipt: ${readFileSync(authority,'utf8')}\nlog: ${status.log_file && existsSync(status.log_file) ? readFileSync(status.log_file,'utf8') : '(unavailable)'}`);
    }
    const receipt=JSON.parse(readFileSync(authority,'utf8'));
    assert.equal(receipt.contractVersion,'cospan-managed-detached:v2');
    assert.equal(receipt.stage,'terminal');assert.deepEqual(receipt.binding,{runId:spec.runId,executionEpoch:spec.executionEpoch,launchId:spec.launchId,jobId:sent.job_id,nativeSessionId:'native-s',nativeTurnId:'native-t',executableSha256:spec.executableSha256,toolProjectionSha256:toolProjectionSha256(spec.toolProjection)});
    assert.deepEqual(receipt.acceptance,{proven:true,nativeSessionId:'native-s',nativeTurnId:'native-t',inputSha256:spec.promptSha256});
    assert.equal(receipt.terminal.exitCode,0);assert.equal(receipt.terminal.signal,null);assert.equal(receipt.terminal.streamsDrained,true);assert.equal(receipt.terminal.truncated,false);assert.equal(receipt.terminal.finalByteLength,Buffer.byteLength(text));assert.equal(receipt.terminal.finalSha256,sha256(text));assert.equal(receipt.terminal.finalBytesPath,join(launchDir,'managed-final.bin'));
    assert.deepEqual(readFileSync(receipt.terminal.finalBytesPath),Buffer.from(text));
    assert.ok(['proven','unproven'].includes(receipt.cleanup.status));if(LINUX) assert.equal(receipt.cleanup.status,'proven');
    assert.equal(await run('result',sent.job_id,'--raw-final'),text);
  }
  for (const [label,source,expected] of [
    ['nonzero',protocolSource('failed raw reply')+'process.exitCode=7;','NONZERO_EXIT'],
    ['unaccepted',"console.log(JSON.stringify({type:'thread.started',thread_id:'s'})); console.log(JSON.stringify({type:'turn.started'})); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'unaccepted'}})); console.log(JSON.stringify({type:'turn.completed'}));",'UNATTESTED_FINAL'],
    ['oversize',"console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'x'.repeat(16*1024*1024+1)}}));",'FINAL_TOO_LARGE'],
  ]) {
    writeFileSync(f.exe,source);
    const spec={...f.spec,launchId:randomUUID(),executableSha256:sha256(readFileSync(f.exe))}, file=join(f.home,'specs',randomUUID()+'.json');writeFileSync(file,JSON.stringify(spec));
    const sent=JSON.parse(await run('send','--to','codex','--restricted','--model',spec.model,'--timeout','20s','--exec-spec',file,'--config',config,'--prompt-file',promptFile,'--json'));
    await assert.rejects(run('wait',sent.job_id,'--timeout','20s'));
    const authority=join(f.home,'launches',spec.launchId,'managed-receipt.json'), receipt=JSON.parse(readFileSync(authority,'utf8'));
    assert.equal(receipt.contractVersion,'cospan-managed-detached:v2');
    assert.equal(receipt.stage,'terminal',label);assert.equal(receipt.terminal.errorCode,expected,label);
    assert.equal(receipt.terminal.truncated,label==='oversize');
    assert.equal(receipt.acceptance.proven,label==='nonzero');
    assert.equal(receipt.terminal.exitCode,label==='nonzero' ? 7 : label==='unaccepted' ? 0 : receipt.terminal.exitCode);
    assert.ok(['proven','unproven'].includes(receipt.cleanup.status));
    assert.equal(sha256(readFileSync(receipt.terminal.finalBytesPath)),receipt.terminal.finalSha256);
  }
});

test('formal Core RPC dispatch collects a projected native terminal and full output', {
  skip:!LINUX ? 'real Core detached execution requires the Linux Colab runner' : false,
  timeout:120000,
},async t=>{
  const binary=process.env.ROVAI_CORE_BIN??join(REPOSITORY,'target/debug/loom-core');
  assert.ok(existsSync(binary),`build the real Core first: cargo build -p loom-core --bins (${binary})`);
  assert.ok(existsSync(join(dirname(binary),'loom')),'build the real builtin CLI too: cargo build -p loom-core --bins');
  const f=detachedFixture(t), data=join(f.root,'core-data'), bin=join(f.root,'bin');mkdirSync(bin);
  // This separate extensionless mock also needs its own CommonJS package scope.
  writeFileSync(join(bin,'package.json'),'{"type":"commonjs"}\n');
  await promisify(execFile)('git',['-C',f.workspace,'init','-q']);
  // 14,403 chars / 26,403 UTF-8 bytes: >3x cospan's 8 KiB excerpt limit and within LOOM's 32 KiB camp_message limit.
  const reply='  Core完整输出 ☀'.repeat(1200)+'\r\n\n';
  // Only the native executable is synthetic; Core startup, RPC, authorization,
  // scheduler, detached worker, settlement and snapshot are real.
  //
  // One binary, two imported dialects:
  // * app-server RPC — discovery (initialize/account/read/model/list) and the official
  //   managed turn (initialize → thread/start → turn/start → notifications) the detached
  //   worker drives over a stdin it keeps open until turn/completed (stream-worker.mjs:
  //   224-333). The turn answers in the pinned v2 envelopes the proof reads, and exits 0
  //   on stdin EOF, so the worker owns the shutdown order.
  // * legacy `exec` NDJSON — the pre-RPC path, unchanged, for the same terminal.
  // Either dialect must produce the SAME full reply.
  const executable=join(bin,'codex');
  writeFileSync(executable,`#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2);
if(args.includes('--version')){console.log('codex-cli 0.100.0');process.exit(0);}
if(args.includes('--help')){console.log('exec --json --sandbox --config --model app-server');process.exit(0);}
if(args.includes('generate-json-schema')){const path=require('node:path');const out=args[args.indexOf('--out')+1];fs.mkdirSync(path.join(out,'v2'),{recursive:true});for(const [name,tokens] of Object.entries({'ClientRequest.json':['model/list','thread/start','thread/resume','runtimeWorkspaceRoots','turn/start','turn/interrupt'],'ServerNotification.json':['item/agentMessage/delta','turn/completed'],'ServerRequest.json':['item/commandExecution/requestApproval','item/fileChange/requestApproval']}))fs.writeFileSync(path.join(out,name),JSON.stringify(tokens));for(const name of ['ThreadStartResponse.json','TurnStartResponse.json','ItemStartedNotification.json'])fs.writeFileSync(path.join(out,'v2',name),'{}');process.exit(0);}
const REPLY=${JSON.stringify(reply)};
if(args.includes('app-server')){
  const readline=require('node:readline');
  const sandboxTypes={'read-only':'readOnly','workspace-write':'workspaceWrite','danger-full-access':'dangerFullAccess'};
  const threadId='native-s',turnId='native-t';
  const emit=message=>process.stdout.write(JSON.stringify(message)+'\\n');
  const notify=(method,params)=>emit({method,params});
  const lines=readline.createInterface({input:process.stdin});
  // The worker keeps stdin open until turn/completed and then closes it: exit 0 on EOF.
  lines.on('close',()=>process.exit(0));
  lines.on('line',line=>{
    const request=JSON.parse(line);
    if(request.id===undefined)return;
    const reply=result=>emit({id:request.id,result});
    if(request.method==='initialize')return reply({userAgent:'fixture'});
    if(request.method==='account/read')return reply({account:null,requiresOpenaiAuth:false});
    if(request.method==='model/list')return reply({data:[{id:'fixture-model',model:'fixture-model',displayName:'Fixture',isDefault:true,supportedReasoningEfforts:[]}],nextCursor:null});
    if(request.method==='thread/start'){
      if(!process.env.ROVAI_AGENT_CLI||!process.env.ROVAI_CLI_CONTEXT||!process.env.ROVAI_RUN_TMP){process.stderr.write('t22c mock: the managed dispatch did not project ROVAI_AGENT_CLI/ROVAI_CLI_CONTEXT/ROVAI_RUN_TMP\\n');process.exit(9);}
      const requested=(request.params&&request.params.sandbox)||'workspace-write';
      reply({thread:{id:threadId},sandbox:{type:sandboxTypes[requested]||'workspaceWrite'}});
      return notify('thread/started',{thread:{id:threadId}});
    }
    if(request.method==='turn/start'){
      reply({turn:{id:turnId}});
      notify('turn/started',{threadId,turn:{id:turnId}});
      notify('item/completed',{threadId,turnId,item:{id:'fixture-final',type:'agentMessage',text:REPLY}});
      return notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[{id:'fixture-final',type:'agentMessage',text:REPLY}]}});
    }
    return emit({id:request.id,error:{code:-32601,message:'unsupported T22c app-server request: '+String(request.method)}});
  });
}else{
  if(!args.includes('exec'))process.exit(8);
  if(!process.env.ROVAI_AGENT_CLI||!process.env.ROVAI_CLI_CONTEXT||!process.env.ROVAI_RUN_TMP)process.exit(9);
  fs.readFileSync(0,'utf8');
  ${protocolSource(reply)}
}
`);chmodSync(executable,0o755);
  const environment={HOME:f.home,USERPROFILE:f.home,TMPDIR:tmpdir(),PATH:[bin,dirname(process.execPath),'/usr/bin','/bin'].join(':'),ROVAI_CODEX_BIN:executable,CODEX_BIN:executable,LOOM_COSPAN_DISPATCH:'1',LOOM_COSPAN_TRANSPORT:'detached_managed',LOOM_COSPAN_NODE:process.execPath,LOOM_COSPAN_ENTRY:COSPAN_BIN,LOOM_COSPAN_TOOL_DIRS:[realpathSync(dirname(process.execPath)),realpathSync('/usr/bin')].join(':'),LANG:'C',TZ:'UTC'};
  const host=launchHost(binary,[...coreDataDirectoryArguments(data,{homeDirectory:f.home}),'--skill-library-root',join(data,'skills'),'--mcp-config-path',join(data,'mcp.json')],{cwd:f.root,env:environment,requestTimeoutMs:60000});
  try {
    await within(host.ready,60000,'Core startup');
    await host.request('runtime.discovery.rescan',{interactiveShell:false});
    await host.request('runtime.product.check',{runtimeKind:'codex-cli'});
    const deadline=Date.now()+30000;
    while (!(await host.request('runtime.installations.list')).some(row=>row.adapterKind==='codex-cli' && row.snapshot?.probeStatus==='ready')) {
      assert.ok(Date.now()<deadline,'synthetic native executable did not pass real Core discovery');await delay(100);
    }
    const created=await host.request('members.create',{commandId:randomUUID(),command:{displayName:'C3 Core native fixture',teamRole:'Builder',professionalResponsibilities:'Exercise detached native receipt collection.',personalityTraits:['Careful'],workingPrinciples:'Keep complete evidence.',growthTopic:''}});
    assert.equal(created.status,'applied',JSON.stringify(created));
    const agentId=created.payload.agentId, profile=await host.request('members.get',{agentId});
    const configured=await host.request('members.runtime.set',{commandId:randomUUID(),command:{agentId,expectedVersion:profile.version,adapterKind:'codex-cli',model:{mode:'runtime_default',options:{}},permissions:{adapterKind:'codex-cli',schemaVersion:1,values:{sandbox_mode:'workspace-write',approval_policy:'never'}}}});
    assert.equal(configured.status,'applied',JSON.stringify(configured));
    const camp=await host.request('camps.create',{commandId:randomUUID(),name:'C3 formal detached fixture',workspace:{projectPath:f.workspace},memberAgentIds:[agentId],defaultLeadAgentId:agentId,collaborationMode:'peer'});
    assert.equal(camp.status,'applied',JSON.stringify(camp));const threadId=camp.payload.threadId;
    const sent=await host.request('camp.messages.send',{commandId:randomUUID(),threadId,content:composerDocumentForAddress({mode:'default'},'Return the native fixture response.'),sourceAttachments:[],quotes:[],replyToThreadMessageId:null,execution:{taskId:null,purpose:'C3 formal entry',completionRole:'required'}});
    assert.notEqual(sent.commandResult.status,'rejected',JSON.stringify(sent));
    let snapshot;const terminalDeadline=Date.now()+60000;
    do {
      snapshot=await host.request('camps.snapshot',{threadId});
      if(snapshot.agentRuns?.some(run=>['succeeded','failed','canceled'].includes(run.status)))break;
      assert.ok(Date.now()<terminalDeadline,`Core Run did not settle: ${JSON.stringify(snapshot.agentRuns)}\n${host.stderr()}`);await delay(100);
    }while(true);
    const run=snapshot.agentRuns.find(run=>run.agentId===agentId);assert.ok(run);assert.equal(run.status,'succeeded',JSON.stringify(run));
    const message=snapshot.messages.find(message=>message.sourceAgentRunId===run.id);
    assert.ok(message,'Core must publish the native final output');assert.equal(message.body,reply);
    const evidence=snapshot.executionEvidence.find(e=>e.agentRunId===run.id && e.payload?.kind==='cospan_managed_terminal' && e.payload?.sourceAuthority==='core');
    assert.ok(evidence,'Core-owned managed terminal evidence missing');
    const output=typeof evidence.payload.output==='string'?JSON.parse(evidence.payload.output):evidence.payload.output;
    assert.equal(output.runId,run.id);assert.equal(output.terminal.finalByteLength,Buffer.byteLength(reply));
    assert.equal(output.terminal.finalSha256,sha256(reply));assert.equal(output.terminal.cleanup.status,'proven');
  } finally {
    await host.close();await removeEphemeralRuntimeCampFilesRoot(data,{temporaryDirectory:f.root,homeDirectory:f.home});
  }
});

const taskPrompt = (caseId) =>
  `T22C_CASE=${caseId}\nAppend one fixture line to notes/plan.md and report Status: DONE.\n`;

// ---------------------------------------------------------------------------
// the scenario
// ---------------------------------------------------------------------------

test(
  'T22c cospan dispatch: codex and dsh runs, bounded observe, real diff, session continuity, cancel',
  { skip: LINUX ? false : 'the T22c fixture drives POSIX mock executables, git and ps (linux only)' },
  async (t) => {
    assert.ok(
      existsSync(COSPAN_BIN),
      `the vendored cospan CLI is missing at ${COSPAN_BIN}; T22c must run against the pinned copy`,
    );
    const fixture = createFixture();
    t.after(() => fixture.dispose());
    const { paths } = fixture;

    await t.test('the fixture is isolated, offline by pinned config, and its hostile config is real', () => {
      const version = fixture.cospan(['--version']);
      assert.equal(version.status, 0, digest(version));
      assert.match(version.stdout.trim(), /^cospan \d+\.\d+\.\d+$/u);

      // Nothing has been written into the private HOME/COSPAN_HOME before the first job.
      assert.deepEqual(readdirSync(paths.home), []);
      assert.deepEqual(readdirSync(paths.cospanHome), []);
      // The hostile workspace layer is ignored by git, so it can never be mistaken for
      // the run's own evidence.
      const status = fixture.git(['status', '--porcelain']);
      assert.equal(status.stdout.trim(), '', `fixture workspace must start clean:\n${digest(status)}`);

      // Negative control: the hostile workspace layer really is part of the config chain
      // and really asks for full access — resolving it without `--restricted` WOULD
      // escalate. Only the CLI flag and the pinned explicit layer keep it closed.
      const configRun = fixture.cospan(['config', '--json', '--config', paths.pinned]);
      assert.equal(configRun.status, 0, digest(configRun));
      const payload = JSON.parse(configRun.stdout);
      assert.equal(payload.home_dir, paths.cospanHome, 'cospan state must live in the fixture home');
      assert.equal(payload.effective_config.updateCheck, false, 'pinned --config must win over the workspace layer');
      assert.equal(
        payload.effective_config.permissions,
        'unrestricted',
        'the hostile workspace layer must be genuinely loaded, otherwise this test proves nothing',
      );
      const workspaceLayer = payload.sources.find((source) => source.scope === 'workspace');
      assert.ok(workspaceLayer, 'the hostile workspace config must appear in the resolution chain');
      assert.deepEqual(workspaceLayer.keys.sort(), ['permissions', 'updateCheck']);
      assert.equal(payload.overrides.permissions.scope, 'workspace');
      assert.equal(payload.overrides.updateCheck.scope, 'explicit');
      assert.equal(payload.overrides.updateCheck.value, false);
      assert.equal(existsSync(join(paths.cospanHome, 'update-check.json')), false, 'no update check may be cached');

      // The offline guard is not vacuous: a deliberate fetch trips it and is logged.
      const probeTrips = join(paths.root, 'guard-probe.log');
      const probe = fixture.spawnFor(
        process.execPath,
        ['-e', "let threw = false; try { fetch('http://127.0.0.1:1/') } catch { threw = true } process.exit(threw ? 0 : 4)"],
        { cwd: paths.root, env: { ...fixture.env, T22C_GUARD_TRIPS: probeTrips } },
      );
      assert.equal(probe.status, 0, `the network guard did not trip on a fetch probe: ${digest(probe)}`);
      assert.match(readFileSync(probeTrips, 'utf8'), /^fetch \d+$/mu);

      // Exercise --offline on its own: the workspace layer enables update checks,
      // and the fixture does not pass the disabling config or request a model ping.
      const doctor = fixture.cospan(['doctor', '--offline', '--json']);
      assert.equal(doctor.status, 0, digest(doctor));
      const report = JSON.parse(doctor.stdout);
      assert.equal(report.update.skipped, true);
      assert.equal(report.update.reason, 'offline');
      assert.equal(report.targets.codex.binary, join(paths.bin, 'codex'));
      assert.equal(report.targets.dsh.binary, join(paths.bin, 'dsh'));
      assert.equal(report.targets.agy.installed, false);
      assert.equal(report.targets.claude.installed, false);
      assert.equal(Object.hasOwn(report, 'pings'), false);
      assert.equal(existsSync(join(paths.cospanHome, 'update-check.json')), false);
      assert.equal(existsSync(paths.guardTrips), false, 'no fixture child may touch the network before any job starts');
    });

    await t.test('codex: send → observe ≤ 8 KiB with progress → wait → result with a real diff → continue on the same session id', async () => {
      fixture.resetWorkspace();
      const send = fixture.cospan([
        'send',
        '--to',
        'codex',
        '--restricted',
        '--config',
        paths.pinned,
        '--json',
        '--prompt',
        taskPrompt('codex-send'),
      ]);
      assert.equal(send.status, 0, `codex send failed:\n${digest(send)}\n${fixture.diagnostics()}`);
      assert.ok(byteLength(send.stdout) <= OBSERVE_BUDGET_BYTES, `send printed ${byteLength(send.stdout)} bytes`);
      const job = JSON.parse(send.stdout);
      assert.equal(job.target, 'codex');
      assert.equal(job.status, 'running');
      assert.equal(job.readonly, false);
      assert.equal(job.permissions, 'restricted', 'the hostile workspace layer must not leak into the job record');

      const running = await fixture.observeRunningWithProgress(job.job_id);
      assert.equal(running.run.status, 2, `observe of a running job must exit 2:\n${digest(running.run)}`);
      assert.ok(
        byteLength(running.run.stdout) <= OBSERVE_BUDGET_BYTES,
        `observe printed ${byteLength(running.run.stdout)} bytes while the raw event stream was ${running.rawBytes} bytes`,
      );
      assert.ok(running.snapshot.recent_activities.length > 0, 'observe must carry progress');
      assert.ok(
        running.rawBytes > OBSERVE_BUDGET_BYTES,
        `the fixture must flood far beyond 8 KiB to exercise the bound, saw ${running.rawBytes}`,
      );

      fixture.release('codex-send');
      const waited = fixture.cospan(['wait', job.job_id, '--timeout', '90s']);
      assert.equal(waited.status, 0, `codex wait failed:\n${digest(waited)}\n${fixture.diagnostics()}`);
      assert.ok(byteLength(waited.stdout) <= OBSERVE_BUDGET_BYTES, `wait printed ${byteLength(waited.stdout)} bytes`);
      assert.match(waited.stdout, /^# Job /mu);
      assert.match(waited.stdout, /Status: DONE: appended the fixture marker to notes\/plan\.md/u);
      assert.match(waited.stdout, /\[cospan workspace delta\]/u);
      assert.match(waited.stdout, /- M notes\/plan\.md/u);

      const result = fixture.cospan(['result', job.job_id]);
      assert.equal(result.status, 0, digest(result));
      assert.ok(byteLength(result.stdout) <= OBSERVE_BUDGET_BYTES, `result printed ${byteLength(result.stdout)} bytes`);
      assert.match(result.stdout, /\[cospan workspace delta\]/u);

      // Device record vs. actual worktree: the diff is real, not just claimed.
      const worktreeStatus = fixture.git(['status', '--porcelain']);
      assert.equal(worktreeStatus.stdout.trim(), 'M notes/plan.md', digest(worktreeStatus));
      const numstat = fixture.git(['diff', '--numstat']);
      assert.equal(numstat.stdout.trim(), '1\t0\tnotes/plan.md', `unexpected diff size:\n${digest(numstat)}`);
      const diff = fixture.git(['diff']);
      assert.match(diff.stdout, /^\+T22C_CODEX_WRITE codex-send$/mu);

      const done = JSON.parse(fixture.cospan(['status', job.job_id]).stdout);
      assert.equal(done.status, 'done');
      assert.equal(done.permissions, 'restricted');
      assert.equal(done.conversation_id, 'thread-t22c-codex-01');

      // continue: same session id, handed back to the same native CLI.
      const cont = fixture.cospan([
        'continue',
        '--id',
        job.job_id,
        '--restricted',
        '--config',
        paths.pinned,
        '--json',
        '--prompt',
        taskPrompt('codex-continue'),
      ]);
      assert.equal(cont.status, 0, `codex continue failed:\n${digest(cont)}\n${fixture.diagnostics()}`);
      const contJob = JSON.parse(cont.stdout);
      assert.equal(contJob.continued_from, job.job_id);
      assert.equal(contJob.conversation_id, done.conversation_id);
      assert.equal(contJob.permissions, 'restricted');
      assert.equal(contJob.target, 'codex');

      const contRunning = await fixture.observeRunningWithProgress(contJob.job_id);
      assert.equal(contRunning.run.status, 2, digest(contRunning.run));
      assert.ok(byteLength(contRunning.run.stdout) <= OBSERVE_BUDGET_BYTES);

      fixture.release('codex-continue');
      const contWaited = fixture.cospan(['wait', contJob.job_id, '--timeout', '90s']);
      assert.equal(contWaited.status, 0, `codex continue wait failed:\n${digest(contWaited)}\n${fixture.diagnostics()}`);
      assert.ok(byteLength(contWaited.stdout) <= OBSERVE_BUDGET_BYTES);
      assert.match(contWaited.stdout, /Status: DONE: appended the fixture marker to notes\/plan\.md/u);

      const contDone = JSON.parse(fixture.cospan(['status', contJob.job_id]).stdout);
      assert.equal(contDone.status, 'done');
      assert.equal(contDone.permissions, 'restricted');
      assert.equal(contDone.conversation_id, done.conversation_id, 'continue must keep the exact session id');

      const sendReceipt = fixture.receipt('codex', 'codex-send');
      assert.deepEqual(sendReceipt.argv.slice(0, 5), ['exec', '--json', '-C', paths.workspaceReal, '--skip-git-repo-check']);
      assert.deepEqual(sendReceipt.argv.slice(5, 9), ['-s', 'workspace-write', '-c', 'approval_policy="never"']);
      assert.equal(sendReceipt.argv.at(-1), '-', 'the prompt must arrive on stdin');
      assert.equal(sendReceipt.cwd, paths.workspaceReal);
      assert.match(sendReceipt.prompt, /\[cospan delegation context\]/u);
      assert.match(sendReceipt.prompt, /- Access mode: WRITABLE/u);
      assert.equal(sendReceipt.env.HOME, paths.home);
      assert.equal(sendReceipt.env.COSPAN_HOME, paths.cospanHome);
      assert.equal(sendReceipt.env.COSPAN_CONFIG, null);
      assert.equal(sendReceipt.env.COSPAN_NO_UPDATE_CHECK, null, 'offline-ness must come from the pinned config, not the env');
      assert.equal(sendReceipt.env.NODE_TEST_CONTEXT, null);
      assert.equal(sendReceipt.env.CI, null);

      const contReceipt = fixture.receipt('codex', 'codex-continue');
      assert.deepEqual(contReceipt.argv.slice(0, 4), ['exec', 'resume', '--json', '--skip-git-repo-check']);
      assert.deepEqual(contReceipt.argv.slice(4, 8), ['-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"']);
      assert.equal(
        contReceipt.argv[contReceipt.argv.lastIndexOf('-') - 1],
        done.conversation_id,
        'the native CLI must be resumed with the exact same session id',
      );
      assert.equal(contReceipt.argv.includes('-C'), false, 'codex exec resume rejects -C');
      assert.equal(contReceipt.argv.includes('-s'), false, 'codex exec resume rejects -s');
      assert.match(contReceipt.prompt, /\[cospan follow-up \| mode: writable/u);

      // Both completed workers are gone; the job cache lives outside the workspace.
      const codexJobs = fixture.jobs('codex');
      assert.equal(codexJobs.length, 2, 'codex must have exactly one send job and one continue job');
      assert.deepEqual(codexJobs.map((entry) => entry.status), ['done', 'done']);
      assert.deepEqual(codexJobs.map((entry) => entry.permissions), ['restricted', 'restricted']);
      assert.equal(existsSync(join(paths.workspace, '.cospan', 'state.json')), false);
      for (const entry of codexJobs) await fixture.waitDeadOrThrow(entry.pid, `codex worker ${entry.id}`);
    });

    await t.test('dsh: send → observe ≤ 8 KiB with progress → wait → result with a real diff → continue on the same session id', async () => {
      fixture.resetWorkspace();
      const send = fixture.cospan([
        'send',
        '--to',
        'dsh',
        '--restricted',
        '--config',
        paths.pinned,
        '--json',
        '--prompt',
        taskPrompt('dsh-send'),
      ]);
      assert.equal(send.status, 0, `dsh send failed:\n${digest(send)}\n${fixture.diagnostics()}`);
      assert.ok(byteLength(send.stdout) <= OBSERVE_BUDGET_BYTES);
      const job = JSON.parse(send.stdout);
      assert.equal(job.target, 'dsh');
      assert.equal(job.status, 'running');
      assert.equal(job.permissions, 'restricted');

      const running = await fixture.observeRunningWithProgress(job.job_id);
      assert.equal(running.run.status, 2, digest(running.run));
      assert.ok(
        byteLength(running.run.stdout) <= OBSERVE_BUDGET_BYTES,
        `observe printed ${byteLength(running.run.stdout)} bytes while the raw event stream was ${running.rawBytes} bytes`,
      );
      assert.ok(running.snapshot.recent_activities.length > 0, 'observe must carry progress');
      assert.ok(running.rawBytes > OBSERVE_BUDGET_BYTES);

      fixture.release('dsh-send');
      const waited = fixture.cospan(['wait', job.job_id, '--timeout', '90s']);
      assert.equal(waited.status, 0, `dsh wait failed:\n${digest(waited)}\n${fixture.diagnostics()}`);
      assert.ok(byteLength(waited.stdout) <= OBSERVE_BUDGET_BYTES);
      assert.match(waited.stdout, /Status: DONE: appended the fixture marker to notes\/plan\.md/u);
      assert.match(waited.stdout, /\[cospan workspace delta\]/u);
      assert.match(waited.stdout, /- M notes\/plan\.md/u);

      const result = fixture.cospan(['result', job.job_id]);
      assert.equal(result.status, 0, digest(result));
      assert.ok(byteLength(result.stdout) <= OBSERVE_BUDGET_BYTES);
      assert.match(result.stdout, /\[cospan workspace delta\]/u);

      const worktreeStatus = fixture.git(['status', '--porcelain']);
      assert.equal(worktreeStatus.stdout.trim(), 'M notes/plan.md', digest(worktreeStatus));
      const numstat = fixture.git(['diff', '--numstat']);
      assert.equal(numstat.stdout.trim(), '1\t0\tnotes/plan.md', `unexpected diff size:\n${digest(numstat)}`);
      const diff = fixture.git(['diff']);
      assert.match(diff.stdout, /^\+T22C_DSH_WRITE dsh-send$/mu);

      const done = JSON.parse(fixture.cospan(['status', job.job_id]).stdout);
      assert.equal(done.status, 'done');
      assert.equal(done.conversation_id, 'sess-t22c-dsh-01');

      const cont = fixture.cospan([
        'continue',
        '--id',
        job.job_id,
        '--restricted',
        '--config',
        paths.pinned,
        '--json',
        '--prompt',
        taskPrompt('dsh-continue'),
      ]);
      assert.equal(cont.status, 0, `dsh continue failed:\n${digest(cont)}\n${fixture.diagnostics()}`);
      const contJob = JSON.parse(cont.stdout);
      assert.equal(contJob.continued_from, job.job_id);
      assert.equal(contJob.conversation_id, done.conversation_id);
      assert.equal(contJob.permissions, 'restricted');

      const contRunning = await fixture.observeRunningWithProgress(contJob.job_id);
      assert.equal(contRunning.run.status, 2, digest(contRunning.run));
      assert.ok(byteLength(contRunning.run.stdout) <= OBSERVE_BUDGET_BYTES);

      fixture.release('dsh-continue');
      const contWaited = fixture.cospan(['wait', contJob.job_id, '--timeout', '90s']);
      assert.equal(contWaited.status, 0, `dsh continue wait failed:\n${digest(contWaited)}\n${fixture.diagnostics()}`);
      assert.ok(byteLength(contWaited.stdout) <= OBSERVE_BUDGET_BYTES);
      assert.match(contWaited.stdout, /Status: DONE: appended the fixture marker to notes\/plan\.md/u);

      const contDone = JSON.parse(fixture.cospan(['status', contJob.job_id]).stdout);
      assert.equal(contDone.status, 'done');
      assert.equal(contDone.conversation_id, done.conversation_id, 'continue must keep the exact session id');

      const sendReceipt = fixture.receipt('dsh', 'dsh-send');
      assert.deepEqual(sendReceipt.argv, [
        '--profile',
        'headless',
        '--json',
        '--permission-mode',
        'workspace-write',
        '--approval-policy',
        'never',
        '-',
      ]);
      assert.equal(sendReceipt.cwd, paths.workspaceReal);
      assert.match(sendReceipt.prompt, /\[cospan delegation context\]/u);
      assert.equal(sendReceipt.env.HOME, paths.home);
      assert.equal(sendReceipt.env.COSPAN_HOME, paths.cospanHome);

      const contReceipt = fixture.receipt('dsh', 'dsh-continue');
      assert.deepEqual(contReceipt.argv, [
        '--profile',
        'headless',
        '--json',
        '--session-id',
        done.conversation_id,
        '--permission-mode',
        'workspace-write',
        '--approval-policy',
        'never',
        '-',
      ]);
      assert.match(contReceipt.prompt, /\[cospan follow-up \| mode: writable/u);

      const dshJobs = fixture.jobs('dsh');
      assert.equal(dshJobs.length, 2, 'dsh must have exactly one send job and one continue job');
      assert.deepEqual(dshJobs.map((entry) => entry.status), ['done', 'done']);
      assert.deepEqual(dshJobs.map((entry) => entry.permissions), ['restricted', 'restricted']);
      for (const entry of dshJobs) await fixture.waitDeadOrThrow(entry.pid, `dsh worker ${entry.id}`);
    });

    await t.test('cancel stops a long-running mock target and leaves no live process behind', async () => {
      fixture.resetWorkspace();
      const send = fixture.cospan([
        'send',
        '--to',
        'codex',
        '--restricted',
        '--config',
        paths.pinned,
        '--json',
        '--prompt',
        taskPrompt('codex-cancel-hold'),
      ]);
      assert.equal(send.status, 0, `cancel-case send failed:\n${digest(send)}\n${fixture.diagnostics()}`);
      const job = JSON.parse(send.stdout);

      // The mock is still holding: it has recorded a receipt and published progress.
      const running = await fixture.observeRunningWithProgress(job.job_id);
      const receipt = fixture.receipt('codex', 'codex-cancel-hold');
      const statusRun = fixture.cospan(['status', job.job_id]);
      assert.equal(statusRun.status, 2, digest(statusRun));
      const record = JSON.parse(statusRun.stdout);
      assert.equal(record.target_pid, receipt.pid, 'the job record must name the process the fixture started');
      assert.equal(record.permissions, 'restricted');
      assert.equal(
        processExited(receipt.pid),
        false,
        `the long-running mock target must be alive before cancel (observe saw ${running.rawBytes} bytes)`,
      );

      const canceled = fixture.cospan(['cancel', job.job_id]);
      assert.equal(canceled.status, 0, `cancel failed:\n${digest(canceled)}\n${fixture.diagnostics()}`);
      assert.ok(canceled.stdout.includes(job.job_id), digest(canceled));
      assert.match(canceled.stdout, /^Canceled job \S+ \(pid \d+\)\.$/mu);

      await fixture.waitDeadOrThrow(receipt.pid, 'mock target after cancel');
      await fixture.waitDeadOrThrow(record.pid, 'cospan worker after cancel');

      const finalRun = fixture.cospan(['status', job.job_id]);
      assert.equal(finalRun.status, 4, `a canceled job must exit 4 from status:\n${digest(finalRun)}`);
      const finalRecord = JSON.parse(finalRun.stdout);
      assert.equal(finalRecord.status, 'canceled');
      assert.equal(finalRecord.permissions, 'restricted');

      const observed = fixture.cospan(['observe', job.job_id]);
      assert.equal(observed.status, 4, digest(observed));
      assert.ok(byteLength(observed.stdout) <= OBSERVE_BUDGET_BYTES);
      assert.equal(JSON.parse(observed.stdout).status, 'canceled');

      const collected = fixture.cospan(['result', job.job_id]);
      assert.equal(collected.status, 0, digest(collected));
      assert.match(collected.stdout, /Job failed:/u);
      assert.match(collected.stdout, /Execution canceled\./u);
      // Cancellation must not have mutated the workspace.
      const status = fixture.git(['status', '--porcelain']);
      assert.equal(status.stdout.trim(), '', `a canceled run must not write:\n${digest(status)}`);
    });

    await t.test('no run ever carried an escalation flag and nothing outlived the fixture', async () => {
      const receipts = fixture.receipts();
      assert.deepEqual(
        receipts.map((receipt) => `${receipt.target}/${receipt.case_id}`).sort(),
        ['codex/codex-cancel-hold', 'codex/codex-continue', 'codex/codex-send', 'dsh/dsh-continue', 'dsh/dsh-send'],
        'every cospan job must have launched exactly one native target process',
      );
      for (const receipt of receipts) {
        const invocation = [receipt.target, ...receipt.argv].join(' ');
        assert.doesNotMatch(invocation, /dangerously-bypass-approvals-and-sandbox/u, invocation);
        assert.doesNotMatch(invocation, /danger-full-access/u, invocation);
        assert.doesNotMatch(invocation, /bypassPermissions|--yolo|--full-access/u, invocation);
        assert.doesNotMatch(invocation, /approval_policy="(on-request|untrusted|on-failure)"/u, invocation);
        await fixture.waitDeadOrThrow(receipt.pid, `mock target ${receipt.case_id}`);
      }

      // The update check never ran: no cache file, no network attempt, and the guard was
      // provably loaded in every child that could have made one.
      assert.equal(existsSync(join(paths.cospanHome, 'update-check.json')), false);
      const trips = existsSync(paths.guardTrips) ? readFileSync(paths.guardTrips, 'utf8') : '';
      assert.equal(trips, '', `a fixture child touched the network:\n${trips}`);
      const guardLoads = readFileSync(paths.guardLoaded, 'utf8').trim().split('\n').filter(Boolean);
      assert.ok(guardLoads.length >= 5, `the network guard must be loaded in the CLI/worker/mock processes, saw ${guardLoads.length}`);
    });
  },
);
