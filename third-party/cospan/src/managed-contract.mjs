// Private Core-to-worker protocol. Standalone jobs never produce these authority fields.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { replaceFile } from './state-lock.mjs';
const fields = ['schema','agentRunId','executionEpoch','inputDigest','target','executablePath','executableSha256','nativeSessionId','builtinTool','attachmentOutputRoot'];
const v2Fields = ['contractVersion','runId','executionEpoch','launchId','target','workspace','promptSha256','model','executablePath','executableSha256','toolProjection','nativeSessionId','builtinTools','attachments'];
export const FINAL_LIMIT = 16 * 1024 * 1024;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const id = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(s);
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const launchId = s => typeof s==='string' && /^[A-Za-z0-9._-]{1,128}$/.test(s) && s!=='.' && s!=='..';
export function toolProjectionSha256(projection={mode:'none'}) {
  requireThat(['none','verified_manifest'].includes(projection.mode),'invalid tool projection mode');
  if (projection.mode==='none') return sha256('cospan-tool-projection:v2\nmode=none\n');
  requireThat(digest(projection.manifestSha256) && digest(projection.permissionProfileSha256),'invalid tool projection digests');
  return sha256(`cospan-tool-projection:v2\nmode=verified_manifest\nmanifest_sha256=${projection.manifestSha256}\npermission_profile_sha256=${projection.permissionProfileSha256}\n`);
}
export function managedLaunchDirectory(home,spec) {
  requireThat(typeof home==='string' && path.isAbsolute(home) && launchId(spec.launchId),'invalid launch path');
  const root=fs.realpathSync.native(home), launches=path.join(root,'launches'), dir=path.join(launches,spec.launchId);
  fs.mkdirSync(launches,{recursive:true,mode:0o700}); canonicalDirectory(launches);
  fs.mkdirSync(dir,{recursive:true,mode:0o700}); canonicalDirectory(dir);
  return dir;
}
export function preparedReceipt(spec,jobId) {
  return {...(spec.contractVersion==='cospan-managed-detached:v2' ? {contractVersion:'cospan-managed-detached:v2'} : {}),stage:'prepared',binding:{runId:spec.runId??spec.agentRunId,executionEpoch:spec.executionEpoch,launchId:spec.launchId??jobId,jobId,nativeSessionId:spec.nativeSessionId??null,nativeTurnId:null,executableSha256:spec.executableSha256,toolProjectionSha256:toolProjectionSha256(spec.toolProjection)},
    acceptance:{proven:false,reason:'missing native acceptance event'},cleanup:{status:'pending'}};
}
function requireThat(ok, message) { if (!ok) throw new Error(`managed cospan: ${message}`); }
function inside(root,p) { const rel=path.relative(root,p); return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel)); }
function canonicalFile(file) {
  requireThat(typeof file === 'string' && path.isAbsolute(file) && path.resolve(file) === fs.realpathSync.native(file) && fs.lstatSync(file).isFile(), 'noncanonical file');
}
function readBounded(file, max) {
  canonicalFile(file);
  const fd=fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat=fs.fstatSync(fd); requireThat(stat.isFile() && stat.size<=max,'file too large');
    const data=Buffer.alloc(stat.size+1); let used=0;
    while(used<data.length) { const n=fs.readSync(fd,data,used,data.length-used,null); if (!n) break; used+=n; }
    requireThat(used===stat.size,'file changed'); return data.subarray(0,used);
  } finally { fs.closeSync(fd); }
}
export function readExecSpec(file,home) {
  requireThat(typeof file==='string' && path.isAbsolute(file) && typeof home==='string' && path.isAbsolute(home),'private spec path required');
  const dir=path.join(fs.realpathSync.native(home),'specs');
  requireThat(fs.realpathSync.native(dir)===dir && path.dirname(file)===dir && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/i.test(path.basename(file)), 'spec outside private specs directory');
  return JSON.parse(readBounded(file,8192).toString('utf8'));
}
export function verifyExecSpec(s,{target,permissions,workspace,prompt,conversationId,model,builtinTools,attachments}) {
  const v2 = s?.contractVersion === 'cospan-managed-detached:v2';
  const v1 = s?.schema === 'loom-cospan-exec-spec:v1' || s?.contractVersion === 'cospan-managed-detached:v1';
  requireThat(s && Object.getPrototypeOf(s)===Object.prototype && (v2 || v1) && Object.keys(s).every(k=>(v2 ? v2Fields : [...fields,'contractVersion']).includes(k)), 'invalid exec spec schema');
  requireThat((v2 ? ['codex','dsh'] : ['codex','dsh','claude']).includes(target) && s.target===target && permissions==='restricted','invalid target or permissions');
  requireThat(id(v2 ? s.runId : s.agentRunId) && Number.isSafeInteger(s.executionEpoch) && s.executionEpoch>0,'invalid run binding');
  if (v2) {
    requireThat(launchId(s.launchId) && typeof s.workspace==='string' && s.workspace===fs.realpathSync.native(workspace), 'workspace or launch mismatch');
    requireThat((s.model===null || (typeof s.model==='string' && s.model.length>0)) && (model===undefined || (model??null)===s.model), 'model mismatch');
  }
  requireThat((s.nativeSessionId===undefined || id(s.nativeSessionId)) && (s.nativeSessionId??null)===(conversationId??null),'native session mismatch');
  const inputSha256 = v2 ? s.promptSha256 : s.inputDigest;
  requireThat(digest(inputSha256) && typeof prompt==='string' && sha256(Buffer.from(prompt,'utf8'))===inputSha256,'stdin digest mismatch');
  const root = fs.realpathSync.native(workspace);
  if (v2) {
    const projection = s.toolProjection;
    requireThat(projection && Object.getPrototypeOf(projection)===Object.prototype && Object.keys(projection).every(k=>['mode','manifestPath','manifestSha256','permissionProfileSha256'].includes(k)), 'invalid tool projection');
    requireThat(['none','verified_manifest'].includes(projection.mode), 'invalid tool projection mode');
    if (projection.mode==='verified_manifest') {
      requireThat(digest(projection.manifestSha256) && digest(projection.permissionProfileSha256), 'invalid tool projection digests');
      requireThat(sha256(readBounded(projection.manifestPath,FINAL_LIMIT))===projection.manifestSha256, 'tool projection manifest hash mismatch');
    } else {
      requireThat(Object.keys(projection).length===1, 'unexpected unverified projection fields');
    }
    if (s.builtinTools!==undefined || s.attachments!==undefined || builtinTools!==undefined || attachments!==undefined) {
      requireThat(projection.mode==='verified_manifest', 'managed native builtin/attachment sandbox parity unavailable: verified manifest required');
    }
    // This verifies Core's frozen projection artifact, not an effective CLI sandbox.
  } else if (builtinTools!==undefined || attachments!==undefined) {
    throw new Error('managed native builtin/attachment sandbox parity unavailable');
  }
  if (Object.hasOwn(s,'builtinTool') || Object.hasOwn(s,'attachmentOutputRoot')) {
    const external = (p,dir) => {
      requireThat(typeof p==='string' && path.isAbsolute(p) && fs.realpathSync.native(p)===p && !inside(root,p) && !inside(p,root), 'invalid managed access path');
      const stat=fs.lstatSync(p); requireThat(dir?stat.isDirectory():stat.isFile(),'invalid managed access type');
    };
    if (Object.hasOwn(s,'builtinTool')) {
      const tool=s.builtinTool;
      requireThat(tool && Object.getPrototypeOf(tool)===Object.prototype && Object.keys(tool).sort().join(',')==='cliExecutable,contextPath,runTmp','invalid builtin tool schema');
      external(tool.cliExecutable,false); external(tool.contextPath,false); external(tool.runTmp,true);
      const dir=path.dirname(tool.contextPath);
      requireThat(path.basename(path.dirname(dir))==='builtin-tools' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(path.basename(dir)) && path.basename(tool.contextPath)==='context.json' && tool.runTmp===path.join(dir,'run-tmp'),'invalid builtin process binding');
    }
    if(Object.hasOwn(s,'attachmentOutputRoot')) external(s.attachmentOutputRoot,true);
    // The current one-shot CLI protocols do not echo the effective filesystem policy.
    // Never pass a credential-bearing context, change PATH, or broaden writable roots
    // just because we could synthesize an equivalent-looking --add-dir argument.
    throw new Error('managed native builtin/attachment sandbox parity unavailable');
  }
  canonicalFile(s.executablePath);
  requireThat(!inside(fs.realpathSync.native(workspace), s.executablePath) && digest(s.executableSha256),'invalid frozen executable');
  const fd=fs.openSync(s.executablePath,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW||0));
  try {const h=createHash('sha256'); const b=Buffer.alloc(65536); let n;
    while ((n=fs.readSync(fd,b,0,b.length,null))) h.update(b.subarray(0,n));
    requireThat(h.digest('hex')===s.executableSha256,'executable hash mismatch');
  } finally {fs.closeSync(fd);}
  return s;
}

// Only inspect protocol envelopes, never recursively search tool payloads, rendered text or ids.
export function managedStreamProof(spec,jobId,publish) {
  let session=null, accepted=null, complete=false, final=null;
  const bind=s=>{if (!id(s)) return false; requireThat((!session || session===s) && (!spec.nativeSessionId || spec.nativeSessionId===s),'native session changed'); session=s;return true;};
  function accept(event,turn) {
    if (!session) return;
    // A start envelope with a real provider turn ID is acceptance evidence. A
    // completed turn, job correlation, log line or successful exit is not.
    if (!['turn.started','turn/start'].includes(event) || !id(turn)) return;
    if (accepted) { requireThat(accepted.native_turn_id===turn,'multiple native turns'); return; }
    const inputSha256 = spec.promptSha256 ?? spec.inputDigest;
    if (!digest(inputSha256)) return;
    complete=false; final=null;
    accepted={job_id:jobId,agent_run_id:spec.runId??spec.agentRunId,execution_epoch:spec.executionEpoch,input_digest:inputSha256,native_session_id:session,native_turn_id:turn,provider_turn_id:turn,turn_id_source:'provider',adapter_turn_correlation:null,evidence_event:event,accepted_at:new Date().toISOString()};
    publish({input_acceptance:accepted,conversation_id:session});
  }
  const capture=text=>{
    requireThat(typeof text==='string','invalid final body');
    if (Buffer.byteLength(text)>FINAL_LIMIT) throw Object.assign(new Error('managed final exceeds byte limit'),{code:'FINAL_TOO_LARGE'});
    final=text;
  };
  return {
    event(e) { if(!e || typeof e!=='object')return;
      if (e.turn_id_source==='job_correlated' || e.turnIdSource==='job_correlated') return;
      const suppliedHash = e.inputSha256 ?? e.input_sha256 ?? e.input_digest;
      if (['turn.started','turn/start'].includes(e.type) && suppliedHash!==undefined)
        requireThat(suppliedHash===(spec.promptSha256??spec.inputDigest),'accepted input digest mismatch');
      if(spec.target==='codex') {
        if(e.type==='thread.started')bind(e.thread_id);
        if(['turn.started','turn.completed'].includes(e.type)) { if(e.thread_id!==undefined && !bind(e.thread_id))return; const turn=e.turn_id??e.turn?.id; accept(e.type,turn); if(e.type==='turn.completed') { if (accepted && turn!==undefined) requireThat(turn===accepted.native_turn_id,'native terminal turn mismatch'); complete=true; } }
        if(e.type==='item.completed' && e.item?.type==='agent_message')capture(e.item.text);
      } else if(spec.target==='dsh') {
        if(['turn/start','turn/end'].includes(e.type)) {
          if(!bind(e.sessionId??e.session_id))return; accept(e.type,e.turnId??e.turn_id??e.turn?.id);
          if(e.type==='turn/end'){const turn=e.turnId??e.turn_id??e.turn?.id; if (accepted && turn!==undefined) requireThat(turn===accepted.native_turn_id,'native terminal turn mismatch'); complete=true; const t=e.text??e.result??e.response; if(typeof t==='string')capture(t);}
        }
        if(e.type==='final' && typeof e.text==='string'){if ((e.sessionId??e.session_id)!==undefined && !bind(e.sessionId??e.session_id)) return; complete=true;capture(e.text);}
      } else if(spec.target==='claude') {
        // No documented Claude turn identity in this stream format. Never synthesize one.
        if(e.type==='result' && e.subtype==='success' && !e.is_error && typeof e.result==='string'){complete=true;capture(e.result);}
      }
    },
    acceptance() { return accepted ? {proven:true,nativeSessionId:accepted.native_session_id,nativeTurnId:accepted.native_turn_id,inputSha256:accepted.input_digest} : {proven:false,reason:'missing native acceptance event'}; },
    bytes() { return final===null ? Buffer.alloc(0) : Buffer.from(final,'utf8'); },
    final() {requireThat(accepted && complete && final!==null,'missing attested final response');return Buffer.from(final,'utf8');}
  };
}
function canonicalDirectory(dir) {
  requireThat(fs.lstatSync(dir).isDirectory() && fs.realpathSync.native(dir)===path.resolve(dir),'noncanonical job directory');
}
export function writeManagedReceipt(dir,jobId,receipt,launchDir) {
  requireThat(id(jobId),'invalid job id');
  const jobDir=path.join(dir,jobId);
  fs.mkdirSync(jobDir,{recursive:true,mode:0o700});
  canonicalDirectory(jobDir);
  const file=path.join(jobDir,'managed-receipt.json'), tmp=`${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp,JSON.stringify(receipt)+'\n',{mode:0o600});
  if (launchDir) {
    canonicalDirectory(launchDir);
    const authority=path.join(launchDir,'managed-receipt.json'), next=`${authority}.tmp-${process.pid}`;
    fs.writeFileSync(next,JSON.stringify(receipt)+'\n',{mode:0o600});
    replaceFile(next,authority);
  }
  replaceFile(tmp,file);
  return launchDir ? path.join(launchDir,'managed-receipt.json') : file;
}
export function writeRawFinal(dir,jobId,bytes,launchDir) {
  requireThat(id(jobId) && Buffer.isBuffer(bytes),'invalid final bytes');
  if (bytes.length>FINAL_LIMIT) throw Object.assign(new Error('managed final exceeds byte limit'),{code:'FINAL_TOO_LARGE'});
  const jobDir=path.join(dir,jobId);
  fs.mkdirSync(jobDir,{recursive:true,mode:0o700});
  canonicalDirectory(jobDir);
  if (launchDir) {
    canonicalDirectory(launchDir);
    fs.writeFileSync(path.join(launchDir,'managed-final.bin'),bytes,{flag:'wx',mode:0o600});
  }
  fs.writeFileSync(path.join(jobDir,'managed-final.bin'),bytes,{flag:'wx',mode:0o600});
  // Retain the private v1 result reader's path and integrity checks.
  fs.writeFileSync(path.join(dir,`${jobId}.final`),bytes,{flag:'wx',mode:0o600});
  return {final_output_bytes:bytes.length,final_output_sha256:sha256(bytes)};
}
export function readRawFinal(dir,job) {
  requireThat(id(job.id) && job.status==='done' && job.input_acceptance?.job_id===job.id && job.input_acceptance.turn_id_source!=='job_correlated' && Number.isSafeInteger(job.final_output_bytes) && job.final_output_bytes>=0 && job.final_output_bytes<=FINAL_LIMIT,'no attested final');
  const b=readBounded(path.join(dir,`${job.id}.final`),FINAL_LIMIT);
  requireThat(b.length===job.final_output_bytes && sha256(b)===job.final_output_sha256,'final body mismatch');return b;
}
