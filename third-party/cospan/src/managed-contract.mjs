// Private Core-to-worker protocol. Standalone jobs never produce these authority fields.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
const fields = ['schema','agentRunId','executionEpoch','inputDigest','target','executablePath','executableSha256','nativeSessionId','builtinTool','attachmentOutputRoot'];
export const FINAL_LIMIT = 2 * 1024 * 1024;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const id = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(s);
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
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
export function verifyExecSpec(s,{target,permissions,workspace,prompt,conversationId}) {
  requireThat(s && Object.getPrototypeOf(s)===Object.prototype && Object.keys(s).every(k=>fields.includes(k)) && s.schema==='loom-cospan-exec-spec:v1','invalid exec spec schema');
  requireThat(['codex','dsh','claude'].includes(target) && s.target===target && permissions==='restricted','invalid target or permissions');
  requireThat(id(s.agentRunId) && Number.isSafeInteger(s.executionEpoch) && s.executionEpoch>0,'invalid run binding');
  requireThat((s.nativeSessionId===undefined || id(s.nativeSessionId)) && (s.nativeSessionId??null)===(conversationId??null),'native session mismatch');
  requireThat(digest(s.inputDigest) && sha256(Buffer.from(prompt,'utf8'))===s.inputDigest,'stdin digest mismatch');
  const root = fs.realpathSync.native(workspace);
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
    const turnStart = event === 'turn.started' || event === 'turn/start';
    // Malformed or generic identities are not the same as an absent native ID.
    if (turn !== undefined && !id(turn)) return;
    if (turn === undefined && !turnStart) return;
    if (accepted) {
      if (turn === undefined || accepted.provider_turn_id === turn) return;
      requireThat(accepted.provider_turn_id === null,'multiple native turns');
    }
    const provider = turn ?? null;
    accepted={job_id:jobId,agent_run_id:spec.agentRunId,execution_epoch:spec.executionEpoch,input_digest:spec.inputDigest,native_session_id:session,native_turn_id:provider,provider_turn_id:provider,turn_id_source:provider?'provider':'job_correlated',adapter_turn_correlation:provider?null:`${spec.target}:${jobId}`,evidence_event:event,accepted_at:new Date().toISOString()};
    publish({input_acceptance:accepted,conversation_id:session});
  }
  const capture=text=>{requireThat(typeof text==='string' && Buffer.byteLength(text)<=FINAL_LIMIT,'invalid final body'); final=text;};
  return {
    event(e) { if(!e || typeof e!=='object')return;
      if(spec.target==='codex') {
        if(e.type==='thread.started')bind(e.thread_id);
        if(['turn.started','turn.completed'].includes(e.type)) { if(e.thread_id!==undefined && !bind(e.thread_id))return; accept(e.type,e.turn_id??e.turn?.id); if(e.type==='turn.completed')complete=true; }
        if(e.type==='item.completed' && e.item?.type==='agent_message')capture(e.item.text);
      } else if(spec.target==='dsh') {
        if(['turn/start','turn/end'].includes(e.type)) {
          if(!bind(e.sessionId??e.session_id))return; accept(e.type,e.turnId??e.turn_id??e.turn?.id);
          if(e.type==='turn/end'){complete=true; const t=e.text??e.result??e.response; if(typeof t==='string')capture(t);}
        }
        if(e.type==='final' && typeof e.text==='string'){complete=true;capture(e.text);}
      } else if(spec.target==='claude') {
        // No documented Claude turn identity in this stream format. Never synthesize one.
        if(e.type==='result' && e.subtype==='success' && !e.is_error && typeof e.result==='string'){complete=true;capture(e.result);}
      }
    },
    final() {requireThat(accepted && complete && final!==null && final.length>0,'missing attested final response');return Buffer.from(final,'utf8');}
  };
}
export function writeRawFinal(dir,jobId,bytes) {
  requireThat(id(jobId) && Buffer.isBuffer(bytes) && bytes.length>0 && bytes.length<=FINAL_LIMIT,'invalid final bytes');
  fs.writeFileSync(path.join(dir,`${jobId}.final`),bytes,{flag:'wx',mode:0o600});
  return {final_output_bytes:bytes.length,final_output_sha256:sha256(bytes)};
}
export function readRawFinal(dir,job) {
  requireThat(id(job.id) && job.status==='done' && job.input_acceptance?.job_id===job.id && Number.isSafeInteger(job.final_output_bytes) && job.final_output_bytes>0 && job.final_output_bytes<=FINAL_LIMIT,'no attested final');
  const b=readBounded(path.join(dir,`${job.id}.final`),FINAL_LIMIT);
  requireThat(b.length===job.final_output_bytes && sha256(b)===job.final_output_sha256,'final body mismatch');return b;
}
