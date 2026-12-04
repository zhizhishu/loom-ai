// Private Core-to-worker protocol. Standalone jobs never produce these authority fields.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { replaceFile } from './state-lock.mjs';
const fields = ['schema','agentRunId','executionEpoch','inputDigest','target','executablePath','executableSha256','nativeSessionId','builtinTool','attachmentOutputRoot'];
const v2Fields = ['contractVersion','runId','executionEpoch','launchId','target','workspace','promptSha256','model','executablePath','executableSha256','toolProjection','nativeSessionId','builtinTools','attachments'];
export const FINAL_LIMIT = 16 * 1024 * 1024;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function isCodexAppServerArgs(target,args) {
  return target==='codex' && Array.isArray(args) && args.length>=3 &&
    args[args.length-3]==='app-server' && args[args.length-2]==='--listen' && args[args.length-1]==='stdio://';
}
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
export function verifyExecSpec(s,{target,permissions,workspace,prompt,conversationId,model,builtinTools,attachments,home=process.env.COSPAN_HOME,readonly=false}) {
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
      verifiedProjectedInvocation(s,{home,readonly});
    } else {
      requireThat(Object.keys(projection).length===1, 'unexpected unverified projection fields');
    }
    if (s.builtinTools!==undefined || s.attachments!==undefined || builtinTools!==undefined || attachments!==undefined) {
      requireThat(projection.mode==='verified_manifest', 'managed native builtin/attachment sandbox parity unavailable: verified manifest required');
    }
    // Only Core's private, bound native configuration can supply projected argv.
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

// Consume Core's native config, not workspace config or a second JS TOML generator.
export function verifiedProjectedInvocation(spec,{home=process.env.COSPAN_HOME,readonly=false,env=process.env}={}) {
  requireThat(spec.contractVersion==='cospan-managed-detached:v2' && spec.toolProjection?.mode==='verified_manifest', 'verified projection required');
  requireThat(!readonly && !spec.nativeSessionId,'projected execution supports fresh workspace-write only');
  requireThat(typeof home==='string' && path.isAbsolute(home) && launchId(spec.launchId),'private projection home required');
  const launch=path.join(fs.realpathSync.native(home),'launches',spec.launchId);
  canonicalDirectory(launch);
  const artifact=(file,hash,label)=>{
    requireThat(typeof file==='string' && inside(launch,file) && digest(hash),`invalid ${label} artifact`);
    const bytes=readBounded(file,FINAL_LIMIT);
    requireThat(sha256(bytes)===hash,`${label} hash mismatch`);
    return bytes;
  };
  const projection=spec.toolProjection;
  const manifest=JSON.parse(artifact(projection.manifestPath,projection.manifestSha256,'tool projection manifest'));
  const keys=['schema','target','runId','executionEpoch','launchId','workspace','toolDirs','permissionProfilePath','permissionProfileSha256','nativeConfigPath','nativeConfigSha256','skillExposureSha256','mcpProjectionSha256','builtinTools','attachments','nativePatchPath','nativePatchSha256','nativeConnectionIdentity'];
  requireThat(manifest && Object.getPrototypeOf(manifest)===Object.prototype && Object.keys(manifest).every(k=>keys.includes(k)) && manifest.schema==='cospan-native-projection:v1','invalid native projection schema');
  for (const key of ['target','runId','executionEpoch','launchId','workspace'])
    requireThat(manifest[key]===spec[key],`native projection ${key} mismatch`);
  requireThat(['codex','dsh'].includes(spec.target) && digest(manifest.skillExposureSha256) && digest(manifest.mcpProjectionSha256),'invalid native projection identity');
  requireThat(manifest.permissionProfileSha256===projection.permissionProfileSha256,'permission profile binding mismatch');
  const profile=JSON.parse(artifact(manifest.permissionProfilePath,manifest.permissionProfileSha256,'permission profile'));
  requireThat(profile && Object.keys(profile).sort().join(',')==='adapterKind,schemaVersion,values' && profile.adapterKind===(spec.target==='codex'?'codex-cli':'deepseek-harness') && profile.schemaVersion===1,'invalid permission profile');
  const values=profile.values;
  // Both native adapters currently advertise these two permission keys only.
  requireThat(values && Object.keys(values).sort().join(',')==='approval_policy,sandbox_mode' && values.sandbox_mode==='workspace-write' && values.approval_policy==='never','unsupported native permissions');
  requireThat(Array.isArray(manifest.toolDirs) && manifest.toolDirs.length>0,'missing trusted tool directories');
  for (const dir of manifest.toolDirs) { requireThat(typeof dir==='string' && path.isAbsolute(dir) && !inside(spec.workspace,dir),'workspace-owned tool directory'); canonicalDirectory(dir); }
  const external=(file,directory)=>{
    requireThat(typeof file==='string' && path.isAbsolute(file) && !inside(spec.workspace,file) && !inside(file,spec.workspace),'workspace-owned native access path');
    if (directory) canonicalDirectory(file); else canonicalFile(file);
  };
  requireThat(spec.builtinTools && spec.attachments,'projected builtin tools and attachments required');
  let builtinEnv={};
  for (const [key,members] of [['builtinTools',['cliExecutable','contextPath','runTmp']],['attachments',['outputRoot']]]) {
    const frozen=spec[key], actual=manifest[key];
    requireThat(frozen && actual && Object.keys(frozen).sort().join(',')===members.slice().sort().join(',') && Object.keys(actual).sort().join(',')===members.slice().sort().join(','),`invalid projected ${key}`);
    for (const member of members) {
      requireThat(actual[member]===frozen[member],`projected ${key} mismatch`);
      external(actual[member],member==='runTmp'||member==='outputRoot');
    }
    if (key==='builtinTools') builtinEnv={ROVAI_AGENT_CLI:actual.cliExecutable,ROVAI_CLI_CONTEXT:actual.contextPath,ROVAI_RUN_TMP:actual.runTmp};
  }
  const config=JSON.parse(artifact(manifest.nativeConfigPath,manifest.nativeConfigSha256,'native config'));
  requireThat(config && Object.keys(config).join(',')==='args' && Array.isArray(config.args) && config.args.length>0 && config.args.every(arg=>typeof arg==='string' && !arg.includes('\0')),'invalid native argv');
  if (manifest.nativePatchPath!==undefined || manifest.nativePatchSha256!==undefined) {
    requireThat(spec.target==='dsh','unexpected native patch');
    artifact(manifest.nativePatchPath,manifest.nativePatchSha256,'native patch');
    requireThat(config.args.some((arg,index)=>arg==='--patch' && config.args[index+1]===manifest.nativePatchPath),'native patch argv mismatch');
  }
  // Core proves a CustomApi connection before freezing the projection; the identity is
  // only a normalized digest, and Codex is the only frozen native connection today.
  if (manifest.nativeConnectionIdentity !== undefined) {
    requireThat(spec.target === 'codex' && digest(manifest.nativeConnectionIdentity), 'invalid native connection identity');
  }
  const dirs=[...(spec.builtinTools?[path.dirname(spec.builtinTools.cliExecutable)]:[]),...manifest.toolDirs];
  return {args:config.args,cwd:spec.workspace,env:{...env,...builtinEnv,PATH:dirs.join(path.delimiter)}};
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
        if (typeof e.method==='string' && e.params && typeof e.params==='object') {
          const p=e.params;
          if (p.turn_id_source==='job_correlated' || p.turnIdSource==='job_correlated') return;
          if (e.method==='thread/started') bind(p.thread?.id);
          if (e.method==='turn/started') {
            if (p.threadId!==undefined && !bind(p.threadId)) return;
            for (const envelope of [e,p]) for (const key of ['inputSha256','input_sha256','input_digest'])
              if (envelope[key]!==undefined) requireThat(envelope[key]===(spec.promptSha256??spec.inputDigest),'accepted input digest mismatch');
            accept('turn/start',p.turn?.id);
          }
          if (e.method==='item/completed' && p.item?.type==='agentMessage' && typeof p.item.text==='string') {
            if (p.threadId!==undefined && !bind(p.threadId)) return;
            if (accepted && p.turnId!==undefined) requireThat(p.turnId===accepted.native_turn_id,'native item turn mismatch');
            capture(p.item.text);
          }
          if (e.method==='turn/completed') {
            if (p.threadId!==undefined && !bind(p.threadId)) return;
            if (accepted && p.turn?.id!==undefined) requireThat(p.turn.id===accepted.native_turn_id,'native terminal turn mismatch');
            requireThat(p.turn?.status==='completed','native terminal turn not completed');
            if (Array.isArray(p.turn.items)) {
              for (const item of p.turn.items) if (item?.type==='agentMessage' && typeof item.text==='string') capture(item.text);
            }
            complete=true;
          }
        }
        if(e.type==='thread.started')bind(e.thread_id);
        if(['turn.started','turn.completed'].includes(e.type)) { if(e.thread_id!==undefined && !bind(e.thread_id))return; const turn=e.turn_id??e.turn?.id; accept(e.type,turn); if(e.type==='turn.completed') { if (accepted && turn!==undefined) requireThat(turn===accepted.native_turn_id,'native terminal turn mismatch'); complete=true; } }
        if(e.type==='item.completed' && e.item?.type==='agent_message')capture(e.item.text);
      } else if(spec.target==='dsh') {
        if(e.type==='session') bind(e.sessionId??e.session_id);
        if(e.type==='status' && ['turn_start','turn_end'].includes(e.phase)) {
          const rawTurn=e.turnId??e.turn_id??e.turn?.id??(Number.isSafeInteger(e.turn)&&e.turn>0?String(e.turn):undefined);
          if((e.sessionId??e.session_id)!==undefined && !bind(e.sessionId??e.session_id))return;
          if(e.phase==='turn_start') accept('turn/start',rawTurn);
          if(e.phase==='turn_end') { if (accepted && rawTurn!==undefined) requireThat(rawTurn===accepted.native_turn_id,'native terminal turn mismatch'); complete=true; const t=e.text??e.result??e.response; if(typeof t==='string')capture(t); }
        }
        if(['turn/start','turn/end'].includes(e.type)) {
          if(!bind(e.sessionId??e.session_id))return; accept(e.type,e.turnId??e.turn_id??e.turn?.id);
          if(e.type==='turn/end'){const turn=e.turnId??e.turn_id??e.turn?.id; if (accepted && turn!==undefined) requireThat(turn===accepted.native_turn_id,'native terminal turn mismatch'); complete=true; const t=e.text??e.result??e.response; if(typeof t==='string')capture(t);}
        }
        if(e.type==='final' && typeof e.text==='string') {
          if ((e.sessionId??e.session_id)!==undefined && !bind(e.sessionId??e.session_id)) return;
          const turn=e.turnId??e.turn_id??e.turn?.id;
          if (accepted && turn!==undefined) requireThat(turn===accepted.native_turn_id,'native terminal turn mismatch');
          complete=true;capture(e.text);
        }
      } else if(spec.target==='claude') {
        // No documented Claude turn identity in this stream format. Never synthesize one.
        if(e.type==='result' && e.subtype==='success' && !e.is_error && typeof e.result==='string'){complete=true;capture(e.result);}
      }
    },
    acceptance() { return accepted ? {proven:true,nativeSessionId:accepted.native_session_id,nativeTurnId:accepted.native_turn_id,inputSha256:accepted.input_digest} : {proven:false,reason:'missing native acceptance event'}; },
    bytes() { return final===null ? Buffer.alloc(0) : Buffer.from(final,'utf8'); },
    final() {
      if (!accepted || !complete || final===null)
        throw Object.assign(new Error('managed cospan: missing attested final response'),{code:'UNATTESTED_FINAL'});
      return Buffer.from(final,'utf8');
    }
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
