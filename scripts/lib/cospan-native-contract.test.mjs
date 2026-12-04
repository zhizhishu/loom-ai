import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readExecSpec,verifyExecSpec,managedStreamProof,writeRawFinal,readRawFinal,sha256,FINAL_LIMIT,isCodexAppServerArgs,managedLaunchDirectory,toolProjectionSha256 } from '../../third-party/cospan/src/managed-contract.mjs';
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

test('Codex app-server argv detection requires the exact target and suffix',()=>{
 const suffix=['app-server','--listen','stdio://'];
 assert.equal(isCodexAppServerArgs('codex',suffix),true);
 assert.equal(isCodexAppServerArgs('codex',['-c','approval_policy="never"',...suffix]),true);
 for (const [target,args] of [['dsh',suffix],['codex',null],['codex',{}],['codex',suffix.slice(1)],['codex',[...suffix,'-']],['codex',['app-server','--listen','stdio:']]]) assert.equal(isCodexAppServerArgs(target,args),false);
});
test('Codex RPC proof reads only native method/params envelopes and exact final text',()=>{
 const spec={target:'codex',runId:'rpc-run',executionEpoch:1,promptSha256:sha256(prompt)};
 for (const text of ['  完整 ☀\r\n\n','',' \t\n']) {
  const seen=[],p=managedStreamProof(spec,'job',e=>seen.push(e));
  p.event({method:'tool/result',params:{payload:{method:'turn/started',params:{threadId:'s',turn:{id:'nested'}}}}});
  p.event({method:'thread/started',params:{thread:{id:'native-s'}}});
  p.event({method:'turn/started',params:{threadId:'native-s',turn:{id:'native-t'},inputSha256:spec.promptSha256}});
  p.event({method:'item/completed',params:{threadId:'native-s',turnId:'native-t',item:{type:'agentMessage',text:'old'}}});
  p.event({method:'turn/completed',params:{threadId:'native-s',turn:{id:'native-t',status:'completed',items:[{type:'agentMessage',text:'earlier'},{type:'tool',text:'not final'},{type:'agentMessage',text}]}}});
  assert.equal(seen.length,1);assert.equal(seen[0].input_acceptance.evidence_event,'turn/start');assert.equal(seen[0].input_acceptance.native_turn_id,'native-t');assert.deepEqual(p.final(),Buffer.from(text));
 }
 const start=()=>{const p=managedStreamProof(spec,'job',()=>{});p.event({method:'thread/started',params:{thread:{id:'s'}}});return p;};
 for (const event of [
  {method:'turn/started',params:{threadId:'s',turn:{}}},
  {method:'turn/started',params:{threadId:'s',turn:{id:'invalid turn'}}},
  {method:'turn/started',turn_id_source:'job_correlated',params:{threadId:'s',turn:{id:'t'}}},
  {method:'turn/started',params:{threadId:'s',turn:{id:'t'},turnIdSource:'job_correlated'}},
 ]) {const p=start();p.event(event);assert.equal(p.acceptance().proven,false);assert.throws(()=>p.final(),{code:'UNATTESTED_FINAL'});}
 const p=start();assert.throws(()=>p.event({method:'turn/started',params:{threadId:'s',turn:{id:'t'},inputSha256:'wrong'}}),/accepted input digest mismatch/);
 for (const [event,message] of [
  [{method:'turn/started',params:{threadId:'other',turn:{id:'t'}}},/native session changed/],
  [{method:'item/completed',params:{threadId:'s',turnId:'other',item:{type:'agentMessage',text:''}}},/native item turn mismatch/],
  [{method:'turn/completed',params:{threadId:'s',turn:{id:'other',status:'completed'}}},/native terminal turn mismatch/],
  ...['failed','interrupted','inProgress',undefined].map(status=>[{method:'turn/completed',params:{threadId:'s',turn:{id:'t',status}}},/native terminal turn not completed/]),
 ]) {const proof=start();proof.event({method:'turn/started',params:{threadId:'s',turn:{id:'t'}}});assert.throws(()=>proof.event(event),message);}
});

// Freeze a real projected invocation, then drive the public detached worker CLI.
// The temporary native fixture speaks the documented app-server protocol, not exec events.
async function detachedAppServer(t,{mode='ok',text='  完整 ☀\r\n\n'}={}) {
 const f=fixture(t), {root,ws,home,specs}=f;
 execFileSync('git',['init','-q'],{cwd:ws});
 const exe=path.join(root,'app-server.mjs'),marker=path.join(root,'turn-started');
 const args=['-c','allow_login_shell=false','-c','features.shell_snapshot=false','-c','features.memories=false','-c','memories.generate_memories=false','-c','memories.use_memories=false','-c','approval_policy="never"','app-server','--listen','stdio://'];
 fs.writeFileSync(exe,`import fs from 'node:fs';import assert from 'node:assert/strict';import readline from 'node:readline';
 const mode=${JSON.stringify(mode)},text=${JSON.stringify(text)};assert.deepEqual(process.argv.slice(2),${JSON.stringify(args)});
 const emit=e=>console.log(JSON.stringify(e)),reply=(id,result)=>emit({id,result}),notice=(method,params)=>emit({method,params});
 const fail=id=>emit({id,error:{code:-32000,message:'fixture RPC failure'}});
 const terminal=()=>{notice('item/completed',{threadId:'native-s',turnId:mode==='item-mismatch'?'other':'native-t',item:{id:'item',type:'agentMessage',text}});if(mode==='truncate'){setTimeout(()=>process.exit(0),25);return;}notice('turn/completed',{threadId:'native-s',turn:{...(mode==='missing-turn'?{}:{id:mode==='terminal-mismatch'?'other':'native-t'}),status:mode==='failed'?'failed':'completed',items:mode==='terminal-empty'?[{type:'agentMessage',text:''}]:[]}});};
 let initialized=false;
 const lines=readline.createInterface({input:process.stdin});
 lines.on('line',line=>{const r=JSON.parse(line);
  if(r.method==='initialize'){assert.equal(r.id,1);assert.deepEqual(r.params,{clientInfo:{name:'rovai',title:'LOOM',version:'0.1.0'},capabilities:{experimentalApi:true}});if(mode==='rpc-initialize')fail(r.id);else reply(r.id,{});}
  else if(r.method==='initialized'){assert.deepEqual(r.params,{});initialized=true;}
  else if(r.method==='thread/start'){assert.ok(initialized);assert.equal(r.id,2);assert.deepEqual(r.params,{cwd:${JSON.stringify(ws)},approvalPolicy:'never',approvalsReviewer:'user',sandbox:'workspace-write',ephemeral:true,model:'literal-model'});if(mode==='rpc-thread'){fail(r.id);return;}if(mode==='missing-thread'){reply(r.id,{thread:{}});return;}reply(r.id,{thread:{id:'native-s'}});notice('thread/started',{thread:{id:'native-s'}});}
  else if(r.method==='turn/start'){fs.writeFileSync(${JSON.stringify(marker)},String(process.pid));assert.equal(r.id,3);assert.deepEqual(r.params,{threadId:'native-s',input:[{type:'text',text:${JSON.stringify(prompt)},text_elements:[]}]});if(mode==='rpc-turn'){fail(r.id);return;}reply(r.id,{turn:mode==='missing-turn'?{}:{id:'native-t'}});notice('turn/started',{threadId:'native-s',turn:mode==='missing-turn'?{}:{id:'native-t'}});if(mode==='cancel'){setInterval(()=>{},1000);return;}if(mode==='server-request'){emit({id:99,method:'item/commandExecution/requestApproval',params:{}});return;}terminal();}
  else if(r.id===99){assert.deepEqual(r,{id:99,error:{code:-32601,message:'unsupported managed detached request'}});terminal();}
  else assert.fail('unexpected managed RPC');
 });
 process.stdin.on('end',()=>process.exit(0));
 `);
 const spec={contractVersion:'cospan-managed-detached:v2',runId:'rpc-run',executionEpoch:1,launchId:randomUUID(),target:'codex',workspace:ws,promptSha256:sha256(prompt),model:'literal-model',executablePath:exe,executableSha256:sha256(fs.readFileSync(exe))};
 const dir=managedLaunchDirectory(home,spec),artifact=(name,value)=>{const file=path.join(dir,name);fs.writeFileSync(file,JSON.stringify(value)+'\n');return file;};
 const profile=artifact('permission-profile.json',{adapterKind:'codex-cli',schemaVersion:1,values:{sandbox_mode:'workspace-write',approval_policy:'never'}}),configPath=artifact('native-config.json',{args});
 const builtin=path.join(root,'builtin');fs.mkdirSync(builtin);const cli=path.join(builtin,'loom-cli'),context=path.join(builtin,'context.json'),runTmp=path.join(builtin,'run-tmp'),output=path.join(root,'output');fs.writeFileSync(cli,'fixture');fs.writeFileSync(context,'{}');fs.mkdirSync(runTmp);fs.mkdirSync(output);
 spec.builtinTools={cliExecutable:cli,contextPath:context,runTmp};spec.attachments={outputRoot:output};
 const manifest={schema:'cospan-native-projection:v1',target:'codex',runId:spec.runId,executionEpoch:spec.executionEpoch,launchId:spec.launchId,workspace:ws,toolDirs:[path.dirname(process.execPath)],permissionProfilePath:profile,permissionProfileSha256:sha256(fs.readFileSync(profile)),nativeConfigPath:configPath,nativeConfigSha256:sha256(fs.readFileSync(configPath)),skillExposureSha256:'a'.repeat(64),mcpProjectionSha256:'b'.repeat(64),builtinTools:spec.builtinTools,attachments:spec.attachments};
 const manifestPath=artifact('projection.json',manifest);spec.toolProjection={mode:'verified_manifest',manifestPath,manifestSha256:sha256(fs.readFileSync(manifestPath)),permissionProfileSha256:manifest.permissionProfileSha256};
 const file=path.join(specs,randomUUID()+'.json');fs.writeFileSync(file,JSON.stringify(spec));const promptFile=path.join(home,'prompt');fs.writeFileSync(promptFile,prompt);const config=path.join(home,'config.json');fs.writeFileSync(config,JSON.stringify({permissions:'restricted',updateCheck:false}));
 const env={PATH:process.env.PATH,HOME:home,USERPROFILE:home,COSPAN_HOME:home,COSPAN_CONFIG:config,COSPAN_LOOM_MANAGED:'1',COSPAN_NO_UPDATE_CHECK:'1',...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec}: {})};
 const cospan=fileURLToPath(new URL('../../third-party/cospan/bin/cospan.mjs',import.meta.url));
 const run=async(...argv)=>(await promisify(execFile)(process.execPath,[cospan,...argv],{cwd:ws,env,encoding:'utf8',timeout:30000})).stdout;
 const sent=JSON.parse(await run('send','--to','codex','--restricted','--model',spec.model,'--timeout','20s','--exec-spec',file,'--config',config,'--prompt-file',promptFile,'--json'));
 return {...f,spec,dir,marker,run,jobId:sent.job_id,receipt:()=>JSON.parse(fs.readFileSync(path.join(dir,'managed-receipt.json'),'utf8'))};
}
test('real detached app-server RPC preserves UTF8, empty and terminal-empty exact bytes',async t=>{
 for (const [mode,text,expected] of [['ok','  真实 ☀\r\n\n','  真实 ☀\r\n\n'],['ok','',''],['terminal-empty','earlier',''],['server-request','rejected approval\n','rejected approval\n']]) await t.test(`${mode}:${JSON.stringify(text)}`,async t=>{
  const f=await detachedAppServer(t,{mode,text});await f.run('wait',f.jobId,'--timeout','20s');const receipt=f.receipt();
  assert.equal(receipt.stage,'terminal');assert.equal(receipt.acceptance.proven,true);assert.equal(receipt.acceptance.nativeSessionId,'native-s');assert.equal(receipt.acceptance.nativeTurnId,'native-t');assert.equal(receipt.binding.toolProjectionSha256,toolProjectionSha256(f.spec.toolProjection));assert.equal(receipt.terminal.exitCode,0);assert.equal(receipt.terminal.signal,null);assert.equal(receipt.terminal.streamsDrained,true);assert.equal(receipt.terminal.errorCode,undefined);assert.equal(receipt.terminal.finalByteLength,Buffer.byteLength(expected));assert.equal(receipt.terminal.finalSha256,sha256(expected));assert.deepEqual(fs.readFileSync(receipt.terminal.finalBytesPath),Buffer.from(expected));assert.equal(await f.run('result',f.jobId,'--raw-final'),expected);
 });
});
test('real detached app-server RPC refuses missing identity, mismatches, truncation and RPC failures',async t=>{
 for (const [mode,code,accepted] of [['missing-turn','UNATTESTED_FINAL',false],['item-mismatch','STREAM_ERROR',true],['terminal-mismatch','STREAM_ERROR',true],['truncate','UNATTESTED_FINAL',true],['failed','STREAM_ERROR',true],['rpc-initialize','RPC_ERROR',false],['rpc-thread','RPC_ERROR',false],['missing-thread','RPC_ERROR',false],['rpc-turn','RPC_ERROR',false]]) await t.test(mode,async t=>{
  const f=await detachedAppServer(t,{mode});await assert.rejects(f.run('wait',f.jobId,'--timeout','20s'));const receipt=f.receipt();
  assert.equal(receipt.stage,'terminal');assert.equal(receipt.terminal.errorCode,code);assert.equal(receipt.acceptance.proven,accepted);assert.equal(receipt.terminal.streamsDrained,true);assert.equal(receipt.terminal.truncated,false);if(['missing-turn','truncate'].includes(mode))assert.equal(receipt.terminal.exitCode,0);await assert.rejects(f.run('result',f.jobId,'--raw-final'));
 });
});
test('Linux detached app-server cancellation retains native identity cleanup evidence',{skip:process.platform!=='linux'?'Linux native identity/process-group cleanup requires Linux':false},async t=>{
 const f=await detachedAppServer(t,{mode:'cancel'}),deadline=Date.now()+10000;
 while(!fs.existsSync(f.marker)){assert.ok(Date.now()<deadline,'native turn/start did not arrive');await new Promise(r=>setTimeout(r,25));}
 const pid=Number(fs.readFileSync(f.marker,'utf8'));await f.run('cancel',f.jobId);
 while(f.receipt().stage!=='terminal'){assert.ok(Date.now()<deadline,'canceled worker did not settle');await new Promise(r=>setTimeout(r,25));}
 const receipt=f.receipt();assert.equal(receipt.acceptance.proven,true);assert.equal(receipt.cleanup.pid,pid);assert.equal(receipt.cleanup.status,'proven');assert.match(receipt.cleanup.processStartTime,/^\d+$/);assert.equal(receipt.terminal.errorCode,'CANCELED');assert.ok(receipt.terminal.exitCode===0 || ['SIGTERM','SIGKILL'].includes(receipt.terminal.signal));assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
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
