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
 p.event({type:'turn.started'}); const a=seen[0].input_acceptance;
 assert.equal(a.native_turn_id,null); assert.equal(a.provider_turn_id,null); assert.equal(a.turn_id_source,'job_correlated'); assert.equal(a.adapter_turn_correlation,'codex:job1'); assert.equal(a.native_session_id,'frozen-session');
 p.event({type:'item.completed',item:{id:'item_1',type:'agent_message',text:'actual\n'.trimEnd()}});p.event({type:'turn.completed'});assert.equal(p.final().toString(),'actual');
 const mismatch=managedStreamProof({target:'codex',nativeSessionId:'resume'},'job2',()=>{});assert.throws(()=>mismatch.event({type:'thread.started',thread_id:'different'}));
});
test('private bounded body round trip, integrity, never truncated',t=>{const {root}=fixture(t);const id='job1',b=Buffer.from('  raw\n\n');const j={id,status:'done',input_acceptance:{job_id:id},...writeRawFinal(root,id,b)};assert.deepEqual(readRawFinal(root,j),b);fs.writeFileSync(path.join(root,id+'.final'),'tampered');assert.throws(()=>readRawFinal(root,j));assert.throws(()=>writeRawFinal(root,'zero',Buffer.alloc(0)));assert.throws(()=>writeRawFinal(root,'huge',Buffer.alloc(FINAL_LIMIT+1)));});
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
