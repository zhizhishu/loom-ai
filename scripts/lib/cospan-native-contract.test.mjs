import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readExecSpec,verifyExecSpec,managedStreamProof,writeRawFinal,readRawFinal,sha256,FINAL_LIMIT } from '../../third-party/cospan/src/managed-contract.mjs';
const prompt='  text\r\n☀\n';
const make=(p,target='codex')=>({schema:'loom-cospan-exec-spec:v1',agentRunId:'run-42',executionEpoch:1,inputDigest:sha256(prompt),target,executablePath:p,executableSha256:sha256(fs.readFileSync(p))});
function fixture(t){const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'cospan-spec-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const ws=path.join(root,'repo'),home=path.join(root,'home'),specs=path.join(home,'specs');fs.mkdirSync(ws);fs.mkdirSync(specs,{recursive:true});return {root,ws,home,specs};}
test('frozen executable / exact stdin / private spec path reject overrides and drift',t=>{
 const {ws,home,specs,root}=fixture(t);const exe=path.join(root,'driver.mjs');fs.writeFileSync(exe,'// placeholder');const spec=make(exe), file=path.join(specs,randomUUID()+'.json');fs.writeFileSync(file,JSON.stringify(spec));const options={target:'codex',permissions:'restricted',workspace:ws,prompt};assert.deepEqual(verifyExecSpec(readExecSpec(file,home),options),spec);
 for(const other of [{...spec,args:[]},{...spec,env:{}},{...spec,nativeSessionId:'stale'},{...spec,executionEpoch:0}])assert.throws(()=>verifyExecSpec(other,options));
 assert.throws(()=>verifyExecSpec(spec,{...options,prompt:prompt.trim()})); assert.throws(()=>verifyExecSpec(spec,{...options,permissions:'unrestricted'}));assert.throws(()=>readExecSpec(exe,home));fs.appendFileSync(exe,'edited');assert.throws(()=>verifyExecSpec(spec,options));
});
test('well-formed private builtin paths do not widen unverifiable native policy',t=>{
 const {root,ws}=fixture(t), exe=path.join(root,'fixture.mjs'), dir=path.join(root,'builtin-tools',randomUUID()), runTmp=path.join(dir,'run-tmp'), contextPath=path.join(dir,'context.json');
 fs.mkdirSync(runTmp,{recursive:true});fs.writeFileSync(exe,'// fixture');fs.writeFileSync(contextPath,'{}');
 const options={target:'codex',workspace:ws,permissions:'restricted',prompt};
 assert.throws(()=>verifyExecSpec({...make(exe),builtinTool:{cliExecutable:exe,contextPath,runTmp}},options),/sandbox parity unavailable/);
 assert.throws(()=>verifyExecSpec({...make(exe),attachmentOutputRoot:ws},options),/invalid managed access path/);
});
test('native identity only from typed envelopes, never generic or nested ids',()=>{
 for(const target of ['codex','claude','dsh']){const seen=[];const p=managedStreamProof({target},'job',e=>seen.push(e));for(const event of [{type:'thread.started',thread_id:'s'},{type:'tool_call',id:'generic'},{type:'turn/end',id:'x',sessionId:'s'},{type:'assistant',session_id:'s',message:{id:'msg-1'}},{type:'tool_result',data:{turn_id:'x',session_id:'s'}}])p.event(event);assert.equal(seen.length,0);assert.throws(()=>p.final());}
 const seen=[];const p=managedStreamProof({target:'dsh',agentRunId:'r',executionEpoch:2,inputDigest:sha256(prompt)},'job',e=>seen.push(e));p.event({type:'turn/start',sessionId:'session',turnId:'turn'});assert.equal(seen[0].input_acceptance.native_turn_id,'turn');assert.throws(()=>p.event({type:'turn/end',sessionId:'different',turnId:'turn'}));
});
test('real-shaped Codex start without a native turn id stays job-correlated',()=>{
 const seen=[]; const p=managedStreamProof({target:'codex',nativeSessionId:'frozen-session'},'job1',e=>seen.push(e));
 p.event({type:'turn.started'}); assert.equal(seen.length,0);
 p.event({type:'thread.started',thread_id:'frozen-session'}); assert.equal(seen.length,0);
 p.event({type:'turn.started'}); assert.equal(seen.length,0);
 assert.equal(p.acceptance().proven,false);
 p.event({type:'item.completed',item:{id:'item_1',type:'agent_message',text:'actual\n'.trimEnd()}});p.event({type:'turn.completed'});assert.throws(()=>p.final(),/missing attested final/);
 const mismatch=managedStreamProof({target:'codex',nativeSessionId:'resume'},'job2',()=>{});assert.throws(()=>mismatch.event({type:'thread.started',thread_id:'different'}));
});
test('private bounded body round trip, integrity, never truncated',t=>{const {root}=fixture(t);const id='job1',b=Buffer.from('  raw\n\n');const j={id,status:'done',input_acceptance:{job_id:id},...writeRawFinal(root,id,b)};assert.deepEqual(readRawFinal(root,j),b);fs.writeFileSync(path.join(root,id+'.final'),'tampered');assert.throws(()=>readRawFinal(root,j));const zero={id:'zero',status:'done',input_acceptance:{job_id:'zero'},...writeRawFinal(root,'zero',Buffer.alloc(0))};assert.equal(zero.final_output_bytes,0);assert.equal(zero.final_output_sha256,sha256(''));assert.deepEqual(readRawFinal(root,zero),Buffer.alloc(0));assert.throws(()=>writeRawFinal(root,'huge',Buffer.alloc(FINAL_LIMIT+1)));});
test('real detached worker, synthetic native protocol, no PATH target or model remap',async t=>{
 const {root,ws,home,specs}=fixture(t);execFileSync('git',['init','-q'],{cwd:ws});const cli=fileURLToPath(new URL('../../third-party/cospan/bin/cospan.mjs',import.meta.url));
 const driver=path.join(root,'fixture.mjs'),reply=' summary  \r\n\n';
 fs.writeFileSync(driver,`import fs from 'node:fs'; import assert from 'node:assert/strict';assert.equal(fs.readFileSync(0,'utf8'),${JSON.stringify(prompt)});assert.ok(process.argv.includes('literal-model'));for(const e of [{type:'thread.started',thread_id:'native-s'},{type:'turn.started',turn_id:'native-t'},{type:'item.completed',item:{id:'item',type:'agent_message',text:${JSON.stringify(reply)}}},{type:'turn.completed',turn_id:'native-t'}])console.log(JSON.stringify(e));`);
 const file=path.join(specs,randomUUID()+'.json'),spec=make(driver);fs.writeFileSync(file,JSON.stringify(spec));const promptFile=path.join(home,'prompt'); fs.writeFileSync(promptFile,prompt);const config=path.join(home,'config.json');fs.writeFileSync(config,JSON.stringify({permissions:'restricted',updateCheck:false}));
 const env={PATH:process.env.PATH,HOME:home,USERPROFILE:home,COSPAN_HOME:home,COSPAN_CONFIG:config,COSPAN_LOOM_MANAGED:'1',COSPAN_NO_UPDATE_CHECK:'1',...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec}: {})};
 const run=async (...args)=>(await promisify(execFile)(process.execPath,[cli,...args],{cwd:ws,env,encoding:'utf8',timeout:30000})).stdout;
 const receipt=JSON.parse(await run('send','--to','codex','--restricted','--model','literal-model','--timeout','20s','--exec-spec',file,'--config',config,'--prompt-file',promptFile,'--json'));await run('wait',receipt.job_id,'--timeout','20s');const st=JSON.parse(await run('status',receipt.job_id));assert.equal(st.input_acceptance.native_turn_id,'native-t');assert.equal(st.input_acceptance.input_digest,spec.inputDigest);assert.equal(st.verified_executable_sha256,spec.executableSha256);assert.equal(st.final_output_bytes,Buffer.byteLength(reply));assert.equal(st.final_output_sha256,sha256(reply));assert.equal(await run('result',receipt.job_id,'--raw-final'),reply);
});

const bridge=fileURLToPath(new URL('../../third-party/cospan/src/native-stdio.mjs',import.meta.url));
test('native stdio bridge rejects bad invocations without echoing arguments', async()=>{
  await assert.rejects(promisify(execFile)(process.execPath,[bridge,'bogus','test-input','not-a-hash','builtin'],{env:{}}), e=>e.stdout==='' && e.stderr==='managed native stdio launch refused\n');
});
test('Linux native exec preserves pid/stdio and exact fixed Codex arguments (local ELF fixture)', {skip:process.platform!=='linux'}, async t=>{
  assert.equal(typeof process.execve,'function','native stdio requires a supported Node execve runtime');
  const {root,ws}=fixture(t); const source=path.join(root,'protocol.c');const exe=path.join(root,'native-fixture');
  fs.writeFileSync(source, `#include <stdio.h>\n#include <unistd.h>\n#include <string.h>\nint main(int argc,char** argv) {const char* required[]={"-c","allow_login_shell=false","-c","features.shell_snapshot=false","-c","features.memories=false","-c","memories.generate_memories=false","-c","memories.use_memories=false","app-server","--listen","stdio://"}; if(argc!=14)return 2;for(int i=1;i<argc;i++)if(strcmp(argv[i],required[i-1]))return 3;char input[256];if(!fgets(input,sizeof(input),stdin) || strcmp(input,"native-request\\n"))return 4;printf("%d native-response\\n",getpid());return 0;}`);
  execFileSync('cc',['-o',exe,source]);const hash=sha256(fs.readFileSync(exe));
  await assert.rejects(promisify(execFile)(process.execPath,[bridge,'codex',exe,'0'.repeat(64),'builtin'],{cwd:ws,env:{}}));
  const {spawn}=await import('node:child_process');const child=spawn(process.execPath,[bridge,'codex',exe,hash,'builtin'],{cwd:ws,env:{},stdio:['pipe','pipe','pipe']});
  const closed=new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});const out=[],errors=[];child.stdout.on('data',c=>out.push(c));child.stderr.on('data',c=>errors.push(c));child.stdin.end('native-request\n');
  assert.equal(await closed,0,Buffer.concat(errors).toString());assert.equal(Buffer.concat(out).toString(),`${child.pid} native-response\n`);
});

// --- DSH (DeepSeek Harness) verified-bundle relay: cospan-dsh-native-stdio:v1 ---
// Core starts its approved Node with the trusted `src/dsh-native-stdio.mjs` entry, `dsh`, a
// canonical embedded-bundle root, the digests of the bundle manifest, launcher, node and JS
// entry, Core's own private `rovai.patch.json` and that file's digest. The relay re-hashes
// every one of them, requires the manifest ledger to still declare the same three members,
// refuses any `dsh-purge` row, keeps the verified node descriptor open across the ELF check
// and replaces itself with the *bundle's* node. PATH, shebangs, workspace-resident bundles
// and writable patches are never used. Bundle vocabulary is the frozen `loom-dsh-runtime`
// one (`dsh-runtime-bundle.json`, `node_modules/@deepseek-ai/dsh/lib/bin.js`), never a
// second spelling.
const dshBridge = fileURLToPath(new URL('../../third-party/cospan/src/dsh-native-stdio.mjs', import.meta.url));
// Same convention as the Codex relay above: skip outside Linux, and let a Linux runtime that lost
// `process.execve` fail the positive case loudly instead of skipping the evidence away.
const dshSkip = process.platform !== 'linux' ? 'requires Linux /proc/self/fd' : false;
const dshEntryName = 'node_modules/@deepseek-ai/dsh/lib/bin.js';
const dshRefusal = { code: 1, stdout: '', stderr: 'managed dsh native stdio launch refused\n' };
const dshDigest = name => sha256(fs.readFileSync(name));
// A verified bundle whose manifest is always consistent with the tree on disk, so a refusal
// can only come from the check a test is aiming at. `node/node` is the running Node binary
// (a real ELF, no compiler needed) hard-linked into each bundle.
function dshFixture(t) {
  const { root, ws } = fixture(t);
  const privateRoot = path.join(root, 'private');
  fs.mkdirSync(privateRoot);
  const patch = path.join(privateRoot, 'rovai.patch.json');
  fs.writeFileSync(patch, '[{"id":"rovai-model-configuration"}]\n');
  fs.chmodSync(patch, 0o600);
  const nodeTemplate = path.join(root, 'node-binary');
  fs.copyFileSync(process.execPath, nodeTemplate);
  fs.chmodSync(nodeTemplate, 0o755);
  const at = (bundleRoot = path.join(root, 'dsh-runtime')) => {
    const file = name => path.join(bundleRoot, name);
    fs.mkdirSync(path.dirname(file('node/node')), { recursive: true });
    fs.mkdirSync(path.dirname(file(dshEntryName)), { recursive: true });
    fs.linkSync(nodeTemplate, file('node/node'));
    fs.writeFileSync(file(dshEntryName), '// fixture DSH entry\n');
    fs.chmodSync(file(dshEntryName), 0o644);
    fs.writeFileSync(file('dsh'), '#!/bin/sh\nexec "$(dirname -- "$0")/node/node" "$@"\n');
    fs.chmodSync(file('dsh'), 0o755);
    const manifestPath = file('dsh-runtime-bundle.json');
    const ledger = () => [['dsh', file('dsh')], ['node/node', file('node/node')], [dshEntryName, file(dshEntryName)]]
      .map(([name, target]) => ({ path: name, bytes: fs.statSync(target).size, sha256: dshDigest(target) }));
    const accept = (overrides = {}) => {
      fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, kind: 'loom-dsh-runtime',
        platform: 'linux', arch: 'x86_64', nodeVersion: process.version, rootVersion: '0.2.0-rc.2',
        closureComplete: true, installScripts: false, launcher: 'dsh', node: 'node/node',
        entry: dshEntryName, files: ledger(), ...overrides }, null, 2) + '\n');
      return [bundleRoot, dshDigest(manifestPath), dshDigest(file('dsh')), dshDigest(file('node/node')),
        dshDigest(file(dshEntryName)), patch, dshDigest(patch)];
    };
    return { bundleRoot, manifest: manifestPath, launcher: file('dsh'), node: file('node/node'),
      entry: file(dshEntryName), ledger, accept };
  };
  return { root, ws, patch, nodeTemplate, at, bundle: at() };
}
async function dshRun(args, options = {}) {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [dshBridge, 'dsh', ...args], { cwd: options.cwd, env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  const out = [], errors = [];
  child.stdout.on('data', chunk => out.push(chunk));
  child.stderr.on('data', chunk => errors.push(chunk));
  child.stdin.end(options.input ?? '');
  return { child, code: await closed, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(errors).toString() };
}
// Fail closed, silent on stdout, and never echo one argument back to the caller.
async function dshRefuses(args, cwd) {
  const result = await dshRun(args, { cwd });
  assert.deepEqual({ code: result.code, stdout: result.stdout, stderr: result.stderr }, dshRefusal);
  return result;
}
test('dsh native stdio bridge refuses bad invocations on every platform without echoing arguments', async()=>{
  const digest = '0'.repeat(64);
  const good = ['dsh', '/tmp/dsh-bundle', digest, digest, digest, digest, '/tmp/rovai.patch.json', digest];
  for (const argv of [good, good.slice(0, 7), ['codex', ...good.slice(1)], ['dsh', ...good.slice(2)]]) {
    await assert.rejects(promisify(execFile)(process.execPath, [dshBridge, ...argv], { env: {} }), e => e.stdout === '' && e.stderr === dshRefusal.stderr);
  }
});
test('Linux dsh relay execs the verified bundle node with exact ACP argv, unchanged pid and passthrough stdio', { skip: dshSkip }, async t => {
  assert.equal(typeof process.execve, 'function', 'native stdio requires a supported Node execve runtime');
  const dsh = dshFixture(t);
  const request = 'dsh-native-request\n';
  // The bundle entry is a `.js` file in a tree without a `package.json`, so Node parses it as
  // CommonJS exactly as it would parse the real `lib/bin.js` closure.
  fs.writeFileSync(dsh.bundle.entry, [
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `assert.deepEqual(process.argv.slice(2), ${JSON.stringify(['--profile', 'acp', '--patch', dsh.patch])});`,
    `assert.equal(path.resolve(process.argv[1]), ${JSON.stringify(dsh.bundle.entry)});`,
    `assert.equal(fs.readFileSync(0, 'utf8'), ${JSON.stringify(request)});`,
    "process.stdout.write(process.pid + ' dsh-native-response\\n');",
    "process.stderr.write('dsh-native-stderr\\n');"
  ].join('\n'));
  const result = await dshRun(dsh.bundle.accept(), { cwd: dsh.ws, input: request });
  assert.equal(result.code, 0, result.stderr);
  // The printed pid is the pid Core spawned: the relay execs in place, with no wrapper shell
  // and no second process, and both stdio pipes reach the verified payload untouched.
  assert.equal(result.stdout, `${result.child.pid} dsh-native-response\n`);
  assert.equal(result.stderr, 'dsh-native-stderr\n');
});
test('Linux dsh relay refuses digest drift in the manifest, launcher, node, entry or patch', { skip: dshSkip }, async t => {
  const dsh = dshFixture(t);
  let args = dsh.bundle.accept();
  // The fixture itself must launch before drift can mean anything: an inert entry exits 0.
  assert.equal((await dshRun(args, { cwd: dsh.ws })).code, 0, 'the baseline bundle must launch before drift is introduced');
  for (const position of [1, 2, 3, 4, 6]) {
    await dshRefuses(args.map((value, index) => index === position ? '0'.repeat(64) : value), dsh.ws);
  }
  // The relay hashes the admitted bytes, so a payload rewritten behind unchanged digests is
  // refused as well: launcher, JS entry, patch and then the manifest itself.
  fs.appendFileSync(dsh.bundle.launcher, '# drift\n');
  await dshRefuses(args, dsh.ws);
  args = dsh.bundle.accept();
  fs.appendFileSync(dsh.bundle.entry, '// drift\n');
  await dshRefuses(args, dsh.ws);
  args = dsh.bundle.accept();
  fs.writeFileSync(dsh.patch, '[{"id":"drift"}]\n');
  await dshRefuses(args, dsh.ws);
  args = dsh.bundle.accept();
  fs.appendFileSync(dsh.bundle.manifest, '\n');
  await dshRefuses(args, dsh.ws);
  dsh.bundle.accept();
});
test('Linux dsh relay refuses incomplete or unofficial bundle manifests', { skip: dshSkip }, async t => {
  const dsh = dshFixture(t);
  const refusal = overrides => dshRefuses(dsh.bundle.accept(overrides), dsh.ws);
  // Any ledger row naming the [dsh-purge] sandbox bypass, and every policy field that says
  // this closure is not the official one.
  await refusal({ files: [...dsh.bundle.ledger(), { path: 'node_modules/dsh-purge/index.js', bytes: 1, sha256: '0'.repeat(64) }] });
  await refusal({ closureComplete: false });
  await refusal({ installScripts: true });
  await refusal({ kind: 'loom-pi-runtime' });
  await refusal({ platform: 'windows' });
  await refusal({ entry: 'node_modules/@deepseek-ai/dsh/bin/dsh.js' });
  // The launched members must still be exactly the files Core hashed: a ledger that names
  // another digest, or drops the row, cannot route the exec somewhere else.
  await refusal({ files: dsh.bundle.ledger().map(row => row.path === 'dsh' ? { ...row, sha256: dshDigest(dsh.bundle.node) } : row) });
  await refusal({ files: dsh.bundle.ledger().filter(row => row.path !== dshEntryName) });
});
test('Linux dsh relay refuses a script node, workspace inputs, redirection and a writable patch', { skip: dshSkip }, async t => {
  const dsh = dshFixture(t);
  // A shebang script whose size and digest the manifest already agrees with: only the ELF
  // check stands between it and an interpreter resolved from PATH.
  fs.renameSync(dsh.bundle.node, path.join(dsh.root, 'node-swapped'));
  fs.writeFileSync(dsh.bundle.node, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(dsh.bundle.node, 0o755);
  await dshRefuses(dsh.bundle.accept(), dsh.ws);
  fs.renameSync(path.join(dsh.root, 'node-swapped'), dsh.bundle.node);
  const args = dsh.bundle.accept();
  // A bundle inside the workspace is writable by the very agent it would launch.
  await dshRefuses(dsh.at(path.join(dsh.ws, 'dsh-runtime')).accept(), dsh.ws);
  // A bundle or patch reached through a symbolic link never becomes the spelling Core pinned.
  fs.symlinkSync(dsh.bundle.bundleRoot, path.join(dsh.root, 'dsh-link'), 'dir');
  await dshRefuses([path.join(dsh.root, 'dsh-link'), ...args.slice(1)], dsh.ws);
  fs.symlinkSync(dsh.patch, path.join(dsh.root, 'patch-link'));
  await dshRefuses([...args.slice(0, 5), path.join(dsh.root, 'patch-link'), args[6]], dsh.ws);
  // A workspace patch, and one Core did not make private (0o600): 0o644 exposes the
  // private patch to group/other readers, and 0o664/0o666 allow sibling accounts to rewrite it.
  const workspacePatch = path.join(dsh.ws, 'rovai.patch.json');
  fs.writeFileSync(workspacePatch, '[{"id":"workspace"}]\n');
  fs.chmodSync(workspacePatch, 0o600);
  await dshRefuses([...args.slice(0, 5), workspacePatch, dshDigest(workspacePatch)], dsh.ws);
  for (const mode of [0o644, 0o664, 0o666]) {
    fs.chmodSync(dsh.patch, mode);
    await dshRefuses(args, dsh.ws);
  }
  fs.chmodSync(dsh.patch, 0o600);
});
